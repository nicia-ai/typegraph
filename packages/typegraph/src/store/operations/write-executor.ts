/**
 * The one sanctioned caller of `runInWriteTransaction` /
 * `runHookedWriteOperation`.
 *
 * What the executor owns is small and complete: thread the plan's constraint
 * probe into the option `write-transaction.ts` already owns, acquire the
 * identity lock when the plan declares participation, mint the session, and
 * hand row work the read projection. Everything else — whether the per-graph
 * write lock is taken, whether the schema fence is taken, the lock ORDER —
 * stays with the module that owns the state those locks guard. The executor
 * re-spells none of it.
 *
 * Row work therefore cannot run before the locks: `runInWriteTransaction`
 * takes positions 1-2, this takes position 3, and `rowWork` is called after
 * both.
 */
import { deriveBackend } from "../../backend/derive-backend";
import { type Operation } from "../../backend/statements";
import { type GraphBackend } from "../../backend/types";
import { requireDefined } from "../../utils/presence";
import {
  type OperationEntry,
  operationEntryBackend,
  type OperationScoped,
  scopeWriteFrameTarget,
  type StatementBackend,
} from "../operation-scope";
import {
  type GraphWriteLock,
  uncapturedGraphWriteLock,
} from "../recorded-capture/clock";
import { withEntryOperation } from "../statements";
import {
  type OperationHookContext,
  type OperationOutcomeFacts,
} from "../types";
import { AutocommitWriteRequiresTransaction } from "./autocommit-single-statement";
import { type RowWorkKind, type WritePlan } from "./write-plan";
import {
  createWriteSession,
  type WriteSession,
  type WriteSessionContext,
  type WriteSessionFor,
  type WriteTarget,
} from "./write-session";
import {
  type FrameRevisionAdvance,
  type HookedWriteOperationContext,
  runHookedWriteOperation,
  runInWriteTransaction,
  type WriteFrame,
  type WriteTransactionContext,
  type WriteTransactionMode,
  type WriteTransactionOptions,
} from "./write-transaction";

/**
 * What a plan-driven write needs beyond the transaction context: the graph's
 * kind registry (the session's step modules resolve schemas and constraints
 * through it) and HOW this caller acquires the identity lock.
 *
 * `identityLock` is absent when the graph has no identity configured — in
 * which case plan builders derive `requiresIdentityLock: false`, so a declared
 * participation with no acquirer is a wiring bug. The executor asserts on it
 * rather than silently skipping the lock: no user-stated option can produce
 * that state, so it is an internal invariant, not a public refusal.
 */
export type WritePlanContext = WriteTransactionContext &
  WriteSessionContext &
  Readonly<{
    identityLock?: (target: StatementBackend) => Promise<void>;
  }>;

/** The hooked variant's context: the above plus the hook wrapper. */
export type HookedWritePlanContext = WritePlanContext &
  HookedWriteOperationContext;

/**
 * The transaction options a plan caller may still state.
 *
 * `fencesConstraintProbe` is subtracted because the executor OWNS it — it
 * comes from `plan.constraintProbe` and nowhere else. Subtracting the key
 * makes a doubly-spelled probe a type error at the call site instead of a
 * value the executor's spread silently discards, which is the same
 * "accepted then dropped" failure that deleted the lock-plan field. Written as
 * an `Omit` of the existing options type rather than a fresh literal, so an
 * option added to `WriteTransactionOptions` reaches plan callers on its own;
 * today the residue is `didWrite` plus the private first-statement schema
 * fence marker used by the qualifying insert paths.
 */
export type WritePlanOptions<T> = Omit<
  WriteTransactionOptions<T>,
  "fencesConstraintProbe"
> &
  Readonly<{
    /**
     * What this operation learned while it ran, folded onto the context
     * `onOperationEnd` receives ({@link OperationOutcomeFacts}). Read from
     * the row work's own result, so a fact the write did not produce cannot
     * be reported: the node delete's composition `cascadedParts` is the one
     * caller today. Hook-only — {@link planTransactionOptions} strips it
     * before the transaction layer, which has no notion of hooks.
     */
    operationFacts?: (result: T) => OperationOutcomeFacts | undefined;
  }>;

/** Classifies a successful command whose contract guarantees a mutation. */
export function writeResultAlwaysChanges(): boolean {
  return true;
}

/**
 * Selects the optimistic update budget without duplicating singleton routing.
 *
 * A one-row update gets two more chances than a bulk partition. Eligible
 * remote roots no longer hold a write transaction across the read and write,
 * where latency makes a race more likely but another singleton retry remains
 * cheap. Bulk partitions keep their smaller budget so contention cannot
 * multiply that cost by an arbitrarily large row set.
 */
export function atomicResolvedUpdateAttemptBudget(
  entryCount: number,
  bulkAttemptBudget: number,
): number {
  return entryCount === 1 ? 4 : bulkAttemptBudget;
}

/**
 * Mints a second session for THIS write frame over a READ OVERLAY of its
 * target: the frame's own handle, answering some reads from a pending-aware
 * cache and delegating everything else, which is what
 * `createNodeBatchValidationSeams` describes.
 *
 * It exists because a fused step reads and writes through ONE handle.
 * Interchange import's batched slice has to route the uniqueness pre-check
 * inside `reviseNode` through the overlay — so a key an unflushed create
 * earlier in the same slice already reserved degrades to a per-row error
 * instead of colliding at flush — while the write itself lands on the real
 * backend, which is precisely what that overlay does. Handing the leg the
 * frame's session over the raw target would silently drop the pending state,
 * and re-checking uniqueness outside the step would be a second spelling of a
 * decision the step owns.
 *
 * What this TAKES is the reads to answer, not a backend to write through. Row
 * work holds the read-only {@link WriteTarget}, so it cannot produce a
 * writable overlay without widening the very projection this seam exists to
 * keep narrow; the EXECUTOR owns the decoration, over the raw target it
 * already has. `Partial<WriteTarget>` is the exact bound that follows: an
 * overlay may redirect any read row work can see, and no write member at all.
 *
 * What this hands out is the CAPABILITY, not the evidence: the frame's
 * {@link GraphWriteLock} stays inside the executor, so row work still cannot
 * reach a step module directly. All it can obtain is another fused session,
 * whose methods apply the same sidecars and the same fences as the first.
 */
type WriteTargetReadOverlay = Partial<WriteTarget>;

export type OverlaidSessionMint<K extends RowWorkKind = RowWorkKind> = (
  reads: WriteTargetReadOverlay,
) => WriteSessionFor<K>;

/**
 * Row work: the only place a plan-driven write may read or write rows.
 * `frame` is the entry the frame runs under; a whole managed write row work
 * composes is handed it (through `nestedManagedWriteTarget`), so that write
 * joins this frame's transaction session.
 */
export type WriteRowWork<K extends RowWorkKind, T> = (
  session: WriteSessionFor<K>,
  target: OperationScoped<WriteTarget>,
  overlaidSession: OverlaidSessionMint<K>,
  lock: GraphWriteLock,
  transactionMode: WriteTransactionMode,
  frame: OperationEntry,
  revisionAdvance: FrameRevisionAdvance | undefined,
) => Promise<T>;

/**
 * The frame both entry points run: acquire position 3 when the plan declares
 * identity participation, then call row work with the session and the read
 * projection.
 *
 * ONE spelling, shared. A hooked write and a plain one differ only in what
 * wraps the transaction, so the identity decision — and the moment in the
 * frame it is taken at — must not be written twice.
 */
function planFrame<K extends RowWorkKind, T>(
  ctx: WritePlanContext,
  plan: WritePlan<K>,
  rowWork: WriteRowWork<K, T>,
): WriteFrame<T> {
  return async (
    _operation: Operation,
    lock: GraphWriteLock,
    transactionMode: WriteTransactionMode,
    frame: OperationEntry,
    revisionAdvance: FrameRevisionAdvance | undefined,
  ): Promise<T> => {
    const target = operationEntryBackend(frame);
    if (plan.requiresIdentityLock) {
      const acquireIdentityLock = requireDefined(
        ctx.identityLock,
        "write plan declares identity participation with no acquirer",
      );
      await acquireIdentityLock(target);
    }
    // ONE spelling of "mint a session for this frame", used for the frame's own
    // session and for any overlaid one, so the two cannot be built from
    // different context or a different lock. The overlaid variant is that
    // spelling applied to a decorated target — the decoration is the ONLY
    // difference between them, and the frame's own session pays for no proxy.
    const mintSessionOver = (sessionTarget: StatementBackend): WriteSession =>
      createWriteSession(
        ctx,
        sessionTarget,
        lock,
        frame,
        transactionMode,
        revisionAdvance,
      );
    const mintOverlaidSession: OverlaidSessionMint<K> = (reads) =>
      mintSessionOver(deriveBackend(target, reads)) as WriteSessionFor<K>;
    // The two handles are the SAME object: the session closes over the raw
    // target (its step modules probe optional members on it), while row work
    // sees it through the type-only `WriteTarget` projection. One value, two
    // static views.
    return rowWork(
      mintSessionOver(target) as WriteSessionFor<K>,
      scopeWriteFrameTarget(target),
      mintOverlaidSession,
      lock,
      transactionMode,
      frame,
      revisionAdvance,
    );
  };
}

/**
 * The transaction options the executor hands down.
 *
 * `fencesConstraintProbe` is written LAST and from the plan alone, so no
 * caller-supplied residue can shadow it.
 */
function planTransactionOptions<K extends RowWorkKind, T>(
  plan: WritePlan<K>,
  options: WritePlanOptions<T> | undefined,
): WriteTransactionOptions<T> {
  const { operationFacts: _operationFacts, ...transactionOptions } =
    options ?? {};
  return { ...transactionOptions, fencesConstraintProbe: plan.constraintProbe };
}

/**
 * Runs one managed write under its plan.
 *
 * Retrying is `runInWriteTransaction`'s own concern (`write-transaction.ts`),
 * not re-spelled here: that function wraps its whole attempt — opening the
 * transaction, taking the locks, and calling `rowWork` — in `runRetriedUnit`
 * whenever `backend`'s tier is `"optimistic-retry"` or the store owns a unit
 * its keyed fence can refuse for a stale snapshot, so a retried attempt
 * re-enters this call from the top with brand-new everything.
 */
export function runWritePlan<K extends RowWorkKind, T>(
  ctx: WritePlanContext,
  plan: WritePlan<K>,
  entry: OperationEntry,
  rowWork: WriteRowWork<K, T>,
  options?: WritePlanOptions<T>,
): Promise<T> {
  return runInWriteTransaction(
    ctx,
    entry,
    planFrame(ctx, plan, rowWork),
    planTransactionOptions(plan, options),
  );
}

/**
 * Hooked variant: operation hooks WRAP the plan, exactly as
 * `runHookedWriteOperation` wraps the transaction today, so `onOperationEnd`
 * observes a durably committed result. Because `runInWriteTransaction`'s own
 * retry wrapping (see `runWritePlan`'s doc comment) is entirely inside this
 * call, a retry under `"optimistic-retry"` is invisible to
 * `onOperationStart`/`onOperationEnd`: they fire exactly once for the
 * operation as a whole, exactly as they do under `"interactive"`.
 */
export function runHookedWritePlan<K extends RowWorkKind, T>(
  ctx: HookedWritePlanContext,
  opContext: OperationHookContext,
  plan: WritePlan<K>,
  entry: OperationEntry,
  rowWork: WriteRowWork<K, T>,
  options?: WritePlanOptions<T>,
): Promise<T> {
  return runHookedWriteOperation(
    ctx,
    opContext,
    entry,
    planFrame(ctx, plan, rowWork),
    planTransactionOptions(plan, options),
    options?.operationFacts,
  );
}

/**
 * Runs a closed exact-root atomic program inside the ordinary operation-hook
 * boundary.
 *
 * Eligibility and the program's database semantics remain operation-owned.
 * This helper owns only the common composition: hooks begin before dispatch,
 * and `onOperationEnd` observes a program that has already committed.
 */
export function runAtomicProgramWithHooks<T>(
  ctx: HookedWriteOperationContext,
  opContext: OperationHookContext,
  program: () => Promise<T>,
  didWrite?: (result: T) => boolean,
): Promise<T> {
  return ctx.withOperationHooks(opContext, program, didWrite);
}

/**
 * Runs a proven single-statement write directly on a bundled root backend.
 *
 * The eligibility classifier is deliberately outside this generic executor:
 * it owns the operation-specific proof that row work has no claim, sidecar,
 * identity, capture, revision, or recovery statement. This helper owns only
 * the resulting execution shape — no `BEGIN` / `COMMIT` and no transaction
 * target — while preserving the ordinary hook boundary. A completed SQL
 * statement is already durably committed, so `onOperationEnd` remains truthful.
 */
export function runAutocommitSingleStatementWritePlan<K extends RowWorkKind, T>(
  ctx: HookedWritePlanContext,
  opContext: OperationHookContext,
  plan: WritePlan<K>,
  backend: GraphBackend,
  rowWork: WriteRowWork<K, T>,
  fallbackOptions?: WritePlanOptions<T>,
): Promise<T> {
  return ctx.withOperationHooks(
    opContext,
    async () => {
      try {
        return await withEntryOperation(backend, (operation) =>
          planFrame(ctx, plan, rowWork)(
            operation,
            uncapturedGraphWriteLock(),
            "none",
            backend,
            // Proven to owe no revision statement (see above).
            undefined,
          ),
        );
      } catch (error) {
        if (!(error instanceof AutocommitWriteRequiresTransaction)) throw error;
        return runWritePlan(ctx, plan, backend, rowWork, fallbackOptions);
      }
    },
    fallbackOptions?.didWrite,
  );
}
