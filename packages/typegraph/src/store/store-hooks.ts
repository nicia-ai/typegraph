import type { GraphDef } from "../core/define-graph";
import type { KindEntity } from "../core/types";
import { generateId } from "../utils/id";
import type { TransactionSession } from "./operation-scope";
import type { OperationEntry } from "./operation-scope";
import { publishSavepointEffect } from "./savepoint-state";
import type { StoreState } from "./store-state";
import type {
  BulkOperationHookContext,
  HookContext,
  OperationHookContext,
  OperationOutcomeFacts,
} from "./types";

/** One place for the hooks' error normalization. */
export function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

/** The `(hook context, operation body)` wrapper shape operation contexts carry. */
export type OperationHookRunner = <T>(
  ctx: OperationHookContext,
  fn: () => Promise<T>,
  didWrite?: (result: T) => boolean,
  operationFacts?: (result: T) => OperationOutcomeFacts | undefined,
) => Promise<T>;

/**
 * THE one place a start context becomes an end context: the facts the
 * operation learned while it ran, folded on. `onOperationStart` always sees
 * the bare context — the facts do not exist yet — so the immediate and
 * buffered runners share this fold rather than each re-spelling the spread
 * and drifting on which hook gets the enriched object.
 */
function operationEndContext<T>(
  ctx: OperationHookContext,
  result: T,
  operationFacts:
    ((result: T) => OperationOutcomeFacts | undefined) | undefined,
): OperationHookContext {
  const facts = operationFacts?.(result);
  return facts === undefined ? ctx : { ...ctx, ...facts };
}

export type BulkOperationHookRunner = <
  T extends Readonly<{ affectedCount: number }>,
>(
  ctx: BulkOperationHookContext,
  fn: () => Promise<T>,
) => Promise<T>;

/** A committed-inside-the-transaction operation awaiting the outer COMMIT. */
export type PendingOperationOutcome =
  | Readonly<{
      type: "operation";
      ctx: OperationHookContext;
      durationMs: number;
      outcome: "written" | "unchanged" | "unknown";
    }>
  | Readonly<{
      type: "bulkOperation";
      ctx: BulkOperationHookContext;
      affectedCount: number;
      durationMs: number;
    }>;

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

function graphId<G extends GraphDef, TNativeTransaction>(
  state: StoreState<G, TNativeTransaction>,
): string {
  return state.graph.id;
}

export function immediateHookRunner<G extends GraphDef, TNativeTransaction>(
  state: StoreState<G, TNativeTransaction>,
  session?: TransactionSession,
): OperationHookRunner {
  return <T>(
    ctx: OperationHookContext,
    fn: () => Promise<T>,
    didWrite?: (result: T) => boolean,
    operationFacts?: (result: T) => OperationOutcomeFacts | undefined,
  ) => withOperationHooks(state, ctx, fn, didWrite, operationFacts, session);
}

export function immediateBulkHookRunner<G extends GraphDef, TNativeTransaction>(
  state: StoreState<G, TNativeTransaction>,
  session?: TransactionSession,
): BulkOperationHookRunner {
  return <T extends Readonly<{ affectedCount: number }>>(
    ctx: BulkOperationHookContext,
    fn: () => Promise<T>,
  ) => withBulkOperationHooks(state, ctx, fn, session);
}

/**
 * `attempt` is 1 everywhere outside a retried `store.transaction`; its
 * attempt factory is the only caller that threads its own attempt number
 * through, so a listener can tell a replay from a fresh operation.
 */
export function createHookContext<G extends GraphDef, TNativeTransaction>(
  state: StoreState<G, TNativeTransaction>,
  attempt = 1,
): HookContext {
  return {
    operationId: generateId(),
    graphId: graphId(state),
    startedAt: new Date(),
    attempt,
  };
}

export function createOperationContext<G extends GraphDef, TNativeTransaction>(
  state: StoreState<G, TNativeTransaction>,
  operation: "create" | "update" | "delete",
  entity: KindEntity,
  kind: string,
  id: string,
  attempt = 1,
): OperationHookContext {
  return {
    ...createHookContext(state, attempt),
    operation,
    entity,
    kind,
    id,
  };
}

async function withOperationHooks<G extends GraphDef, TNativeTransaction, T>(
  state: StoreState<G, TNativeTransaction>,
  ctx: OperationHookContext,
  fn: () => Promise<T>,
  didWrite?: (result: T) => boolean,
  operationFacts?: (result: T) => OperationOutcomeFacts | undefined,
  session?: TransactionSession,
): Promise<T> {
  state.hooks.onOperationStart?.(ctx);
  const startTime = Date.now();
  try {
    const result = await fn();
    const durationMs = Date.now() - startTime;
    const endContext = operationEndContext(ctx, result, operationFacts);
    const outcome =
      didWrite === undefined ? "unknown"
      : didWrite(result) ? "written"
      : "unchanged";
    publishSavepointEffect(
      session?.native,
      () =>
        state.hooks.onOperationEnd?.(endContext, {
          durationMs,
          outcome,
        }),
      (cause) => {
        reportError(state, endContext, asError(cause));
      },
    );
    return result;
  } catch (error) {
    reportError(state, ctx, asError(error));
    throw error;
  }
}

async function withBulkOperationHooks<
  G extends GraphDef,
  TNativeTransaction,
  T extends Readonly<{ affectedCount: number }>,
>(
  state: StoreState<G, TNativeTransaction>,
  ctx: BulkOperationHookContext,
  fn: () => Promise<T>,
  session?: TransactionSession,
): Promise<T> {
  state.hooks.onBulkOperationStart?.(ctx);
  const startTime = Date.now();
  try {
    const result = await fn();
    const durationMs = Date.now() - startTime;
    publishSavepointEffect(
      session?.native,
      () =>
        state.hooks.onBulkOperationEnd?.(ctx, {
          affectedCount: result.affectedCount,
          durationMs,
        }),
      (cause) => {
        reportError(state, ctx, asError(cause));
      },
    );
    return result;
  } catch (error) {
    reportError(state, ctx, asError(error));
    throw error;
  }
}

/**
 * THE one caller of `hooks.onError`. A hook that throws while being told
 * about a failure must not replace that failure: the error being reported
 * is what the caller — and, for a unit nested in a retried transaction,
 * the retry owner classifying it — receives, so the hook's own exception
 * is discarded here (see `StoreHooks.onError`).
 */
export function reportError<G extends GraphDef, TNativeTransaction>(
  state: StoreState<G, TNativeTransaction>,
  ctx: HookContext,
  error: Error,
): void {
  try {
    state.hooks.onError?.(ctx, error);
  } catch {
    // Discarded on purpose; see `StoreHooks.onError`.
  }
}

/**
 * A hook runner for operations that execute INSIDE an explicit
 * `store.transaction`: `onOperationStart` (and a failed operation's
 * `onError`) fire immediately — the attempt and the failure are real when
 * they happen — but a successful operation's `onOperationEnd` is only
 * BUFFERED. `transaction()` flushes the buffer after the backend COMMIT
 * succeeds, or converts every buffered success into `onError` when the
 * transaction fails, so `onOperationEnd` always means durably committed
 * even for operations nested in a caller-controlled transaction.
 */
export function createBufferedHookRunner<
  G extends GraphDef,
  TNativeTransaction,
>(
  state: StoreState<G, TNativeTransaction>,
  pending: PendingOperationOutcome[],
  session: TransactionSession,
): OperationHookRunner {
  return async <T>(
    ctx: OperationHookContext,
    fn: () => Promise<T>,
    didWrite?: (result: T) => boolean,
    operationFacts?: (result: T) => OperationOutcomeFacts | undefined,
  ): Promise<T> => {
    state.hooks.onOperationStart?.(ctx);
    const startTime = Date.now();
    try {
      const result = await fn();
      const endContext = operationEndContext(ctx, result, operationFacts);
      const outcome = {
        type: "operation",
        ctx: endContext,
        durationMs: Date.now() - startTime,
        outcome:
          didWrite === undefined ? "unknown"
          : didWrite(result) ? "written"
          : "unchanged",
      } satisfies PendingOperationOutcome;
      publishSavepointEffect(
        session.native,
        () => {
          pending.push(outcome);
        },
        (cause) => {
          reportError(state, endContext, asError(cause));
        },
      );
      return result;
    } catch (error) {
      reportError(state, ctx, asError(error));
      throw error;
    }
  };
}

/** Buffered counterpart for set-based operations inside `transaction()`. */
export function createBufferedBulkHookRunner<
  G extends GraphDef,
  TNativeTransaction,
>(
  state: StoreState<G, TNativeTransaction>,
  pending: PendingOperationOutcome[],
  session: TransactionSession,
): BulkOperationHookRunner {
  return async <T extends Readonly<{ affectedCount: number }>>(
    ctx: BulkOperationHookContext,
    fn: () => Promise<T>,
  ): Promise<T> => {
    state.hooks.onBulkOperationStart?.(ctx);
    const startTime = Date.now();
    try {
      const result = await fn();
      const outcome = {
        type: "bulkOperation",
        ctx,
        affectedCount: result.affectedCount,
        durationMs: Date.now() - startTime,
      } satisfies PendingOperationOutcome;
      publishSavepointEffect(
        session.native,
        () => {
          pending.push(outcome);
        },
        (cause) => {
          reportError(state, ctx, asError(cause));
        },
      );
      return result;
    } catch (error) {
      reportError(state, ctx, asError(error));
      throw error;
    }
  };
}
