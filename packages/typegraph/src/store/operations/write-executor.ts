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
import { type GraphBackend } from "../../backend/types";
import { requireDefined } from "../../utils/presence";
import { type OperationEntry, type StatementBackend } from "../operation-scope";
import {
  type GraphWriteLock,
  uncapturedGraphWriteLock,
} from "../recorded-capture/clock";
import {
  type OperationHookContext,
  type OperationOutcomeFacts,
} from "../types";
import { AutocommitWriteRequiresTransaction } from "./autocommit-single-statement";
import { type RowWorkKind, type WritePlan } from "./write-plan";
import {
  createWriteSession,
  type WriteAttempt,
  type WriteSessionContext,
} from "./write-session";
import {
  type FrameRevisionAdvance,
  type HookedWriteOperationContext,
  resolveWriteTransactionMode,
  runHookedWriteOperation,
  runInWriteTransaction,
  type WriteFrame,
  type WriteTransactionContext,
  type WriteTransactionMode,
  type WriteTransactionOptions,
} from "./write-transaction";

export type TransactionWriteHook = Readonly<{
  before: (entry: OperationEntry) => Promise<void>;
  after: (entry: OperationEntry) => void;
}>;

export async function runBeforeWrite<T>(
  writeHook: TransactionWriteHook | undefined,
  entry: OperationEntry,
  run: () => Promise<T>,
): Promise<T> {
  if (writeHook === undefined) return run();
  await writeHook.before(entry);
  try {
    return await run();
  } finally {
    writeHook.after(entry);
  }
}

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
 * How many times an update runs its optimistic program (an unlocked read, then
 * one guarded statement) before it gives up on it.
 *
 * Once, where the write plan can lock the rows instead: a miss means another
 * session is writing the same rows, and every further unlocked round trip is
 * one more chance to lose to it. A backend without transactions has nothing to
 * fall back to and keeps trying. There a one-row update gets more attempts
 * than a bulk partition, whose cost per attempt grows with its row set.
 */
export function atomicResolvedUpdateAttemptBudget(
  backend: StatementBackend,
  entryCount: number,
  bulkAttemptBudget: number,
): number {
  if (canLockContendedUpdate(backend)) return 1;
  return entryCount === 1 ? 4 : bulkAttemptBudget;
}

/** Whether an update's write plan runs in a transaction, which can hold rows. */
function canLockContendedUpdate(backend: StatementBackend): boolean {
  return resolveWriteTransactionMode(backend) !== "none";
}

/**
 * Ends an optimistic program whose attempts are spent where the operation can
 * still take its turn: the write plan's own body runs next, in a transaction,
 * and locks the rows it reads. Returns on a backend without transactions, where
 * the caller reports the contention instead.
 */
export function requireTransactionForContendedUpdate(
  backend: StatementBackend,
): void {
  if (canLockContendedUpdate(backend)) {
    throw new AutocommitWriteRequiresTransaction();
  }
}

/**
 * Row work: the only place a plan-driven write may read or write rows.
 * `frame` is the entry the frame runs under; a whole managed write row work
 * composes is handed it (through `nestedManagedWriteTarget`), so that write
 * joins this frame's transaction session.
 */
export type WriteRowWork<K extends RowWorkKind, T> = (
  attempt: WriteAttempt<K>,
) => Promise<T>;

/** A reusable step receives the live attempt separately from its inputs. */
type WriteProgram<K extends RowWorkKind, Input, T> = (
  attempt: WriteAttempt<K>,
  input: Input,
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
function planFrame<K extends RowWorkKind, T, Input>(
  ctx: WritePlanContext,
  plan: WritePlan<K>,
  execute: WriteProgram<K, Input, T>,
  input: Input,
): WriteFrame<T> {
  return async (
    target: StatementBackend,
    lock: GraphWriteLock,
    transactionMode: WriteTransactionMode,
    frame: OperationEntry,
    revisionAdvance: FrameRevisionAdvance | undefined,
  ): Promise<T> => {
    if (plan.requiresIdentityLock) {
      const acquireIdentityLock = requireDefined(
        ctx.identityLock,
        "write plan declares identity participation with no acquirer",
      );
      await acquireIdentityLock(target);
    }
    const attempt = createWriteSession(
      ctx,
      target,
      lock,
      frame,
      transactionMode,
      revisionAdvance,
    );
    return execute(attempt, input);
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
    planFrame(ctx, plan, rowWork, undefined),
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
  return executeWriteProgram(
    ctx,
    { kind: "managed", entry, opContext },
    plan,
    rowWork,
    undefined,
    options,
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
 * Runs `first`, and `transactional` when `first` refuses with
 * {@link AutocommitWriteRequiresTransaction}: the attempt left nothing written
 * and needs a transaction to finish. Both run inside whatever hooks the caller
 * wrapped around this call, so the operation is still reported once.
 */
async function enterTransactionWhenRequired<T>(
  first: () => Promise<T>,
  transactional: () => Promise<T>,
): Promise<T> {
  try {
    return await first();
  } catch (error) {
    if (!(error instanceof AutocommitWriteRequiresTransaction)) throw error;
    return transactional();
  }
}

/**
 * Runs an operation through its closed atomic `program`, where it is eligible
 * for one, and through its write plan where it is not or where the program asks
 * for a transaction ({@link requireTransactionForContendedUpdate}). One hook
 * pair covers both; a batch states no `opContext` and fires none.
 */
export function runWritePlanPreferringProgram<K extends RowWorkKind, T>(
  ctx: HookedWritePlanContext,
  boundary: Readonly<{
    entry: OperationEntry;
    opContext: OperationHookContext | undefined;
  }>,
  program: (() => Promise<T>) | undefined,
  plan: WritePlan<K>,
  rowWork: WriteRowWork<K, T>,
  options?: WritePlanOptions<T>,
): Promise<T> {
  const { entry, opContext } = boundary;
  const managed = () => runWritePlan(ctx, plan, entry, rowWork, options);
  const run =
    program === undefined ? managed : (
      () => enterTransactionWhenRequired(program, managed)
    );
  return opContext === undefined ? run() : (
      ctx.withOperationHooks(
        opContext,
        run,
        options?.didWrite,
        options?.operationFacts,
      )
    );
}

type WriteBoundary =
  | Readonly<{
      kind: "managed";
      entry: OperationEntry;
      opContext: OperationHookContext | undefined;
    }>
  | Readonly<{
      kind: "autocommit";
      entry: GraphBackend;
      /**
       * Where a refused statement runs again, in a transaction: `entry`
       * itself, or the capture backend over it for a store with history.
       */
      transactional: OperationEntry;
      opContext: OperationHookContext | undefined;
    }>;

/**
 * Bind one operation to reusable row behavior. The operation chooses whether
 * it has proved a single durable statement. The transaction owner still
 * acquires all fences, retries and settles a managed attempt. A refused
 * autocommit shape re-enters that same owner inside the original hook pair.
 * Batch callers supply no per-item hooks, and a set update supplies its own
 * around the call.
 */
export function executeWriteProgram<K extends RowWorkKind, Input, T>(
  ctx: HookedWritePlanContext,
  boundary: WriteBoundary,
  plan: WritePlan<K>,
  execute: WriteProgram<K, Input, T>,
  input: Input,
  options?: WritePlanOptions<T>,
): Promise<T> {
  const body = planFrame(ctx, plan, execute, input);
  if (boundary.kind === "managed") {
    const { entry, opContext } = boundary;
    const transactionOptions = planTransactionOptions(plan, options);
    return opContext === undefined ?
        runInWriteTransaction(ctx, entry, body, transactionOptions)
      : runHookedWriteOperation(
          ctx,
          opContext,
          entry,
          body,
          transactionOptions,
          options?.operationFacts,
        );
  }
  const { entry, transactional, opContext } = boundary;
  const run = () =>
    enterTransactionWhenRequired(
      () => body(entry, uncapturedGraphWriteLock(), "none", entry, undefined),
      () =>
        runInWriteTransaction(
          ctx,
          transactional,
          body,
          planTransactionOptions(plan, options),
        ),
    );
  return opContext === undefined ? run() : (
      ctx.withOperationHooks(
        opContext,
        run,
        options?.didWrite,
        options?.operationFacts,
      )
    );
}
