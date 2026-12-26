/**
 * THE transaction-execution capability (design §C): the only module that
 * mints the execution an adapter admits its physical dispatches through, and
 * the only module that hands SQL to a driver handle (`db.run`, `db.execute`,
 * an awaited Drizzle query builder, `db.transaction`).
 *
 * Every execution adapter carries one {@link Execution}:
 *
 * - {@link ROOT_EXECUTION} on a backend over a database (no transaction):
 *   its statements are not dispatches of any native transaction;
 * - a {@link TransactionExecution} minted for a transaction backend when it
 *   is built ({@link mintTransactionExecution}), or for a backend built over
 *   a caller's transaction handle at construction
 *   ({@link adoptCallerTransaction}). Every dispatch through it is admitted
 *   (D1/D2′) immediately before the driver call and its rejection is
 *   recorded in the driver's own turn (D3). There is no unbound state: an
 *   execution the Store gate has not bound resolves its native transaction
 *   itself on its first dispatch.
 *
 * An execution is a plain record carrying a brand under the registry-shared
 * key, so a copy of the package (ESM or CJS) admits through a record another
 * copy minted (`REGISTRY_LAYOUT` refuses a mixed pair whose layouts differ).
 * An object without the brand (a forged one) is refused before any SQL.
 */

import {
  CompilerInvariantError,
  TransactionClosedError,
} from "../../../errors";
import type { SqlFragment } from "../../../query/sql-fragment";
import {
  bindCallerTransactionState,
  type NativeTransactionState,
  resolveNativeTransactionState,
} from "../../../store/native-transaction-state";
import {
  attachLazyBackendExecution,
  lazyBackendExecution,
} from "../../lazy-backend";
import type { NativeHandle } from "../../native-transaction-handle";
import { nativeTransactionRegistry } from "../../native-transaction-registry";
import type { SerializedExecutionQueue } from "../../serialized-execution-queue";
import { transactionRefusal } from "../../transaction-decision";
import {
  admitDispatch,
  classifyDispatchSql,
  type DispatchKind,
  grantedDispatchCleanup,
} from "../../transaction-gate";

const EXECUTION_BRAND: unique symbol =
  nativeTransactionRegistry.transactionExecutionKey as never;

declare const ROOT_BRAND: unique symbol;
declare const TRANSACTION_BRAND: unique symbol;

/** The execution of a backend over a database: no native transaction. */
export type RootExecution = Readonly<{ [ROOT_BRAND]: true }>;

/** The execution of one native transaction: every dispatch is admitted. */
export type TransactionExecution = Readonly<{ [TRANSACTION_BRAND]: true }>;

export type Execution = RootExecution | TransactionExecution;

/** What the liveness probe dispatches `SELECT 1` through. */
export type ProbeExecutor = Readonly<{
  execute: (query: SqlFragment) => Promise<readonly unknown[]>;
}>;

/**
 * The record behind an execution. Its layout is part of the registry layout:
 * a record minted by one package copy is read by another.
 */
interface ExecutionRecord {
  [EXECUTION_BRAND]: "root" | "transaction";
  /** The native transaction, once bound or resolved. */
  native: NativeTransactionState | undefined;
  /** The backend a transaction execution resolves its native state from. */
  nativeSource: object | undefined;
  closed: boolean;
  /** A pinned client can prove closure, but cannot establish that an open
   * PostgreSQL transaction has not aborted. Keep the SQL liveness probe. */
  pinnedOpen: (() => boolean) | undefined;
  /** The driver's synchronous engine-open reading (D2′), when it has one. */
  engineOpen: (() => boolean) | undefined;
  /** The one compiled statement `compile` resolved a cleanup grant for. */
  grantedQuery: object | undefined;
  grantedCleanup: "rollback" | "release" | undefined;
  /** The liveness probe's capability: an adapter admitting through this execution. */
  executor: ProbeExecutor | undefined;
}

function createRecord(
  brand: "root" | "transaction",
  native: NativeTransactionState | undefined,
  nativeSource: object | undefined,
  engineOpen: (() => boolean) | undefined,
  pinnedOpen?: () => boolean,
): ExecutionRecord {
  // Every field is present, so every record shares one layout.
  return {
    native,
    nativeSource,
    closed: false,
    pinnedOpen,
    engineOpen,
    grantedQuery: undefined,
    grantedCleanup: undefined,
    executor: undefined,
    [EXECUTION_BRAND]: brand,
  };
}

/** The execution of every backend over a database. */
export const ROOT_EXECUTION: RootExecution = Object.freeze(
  createRecord("root", undefined, undefined, undefined),
) as unknown as RootExecution;

/**
 * The record behind `execution`, or `undefined` for a root execution. An
 * object that is neither is refused before any SQL.
 */
function transactionRecord(execution: Execution): ExecutionRecord | undefined {
  const brand = (execution as Partial<ExecutionRecord>)[EXECUTION_BRAND];
  if (brand === "transaction") return execution as unknown as ExecutionRecord;
  if (brand === "root") return undefined;
  throw new CompilerInvariantError(
    "A statement was dispatched through an object that is not a transaction execution.",
  );
}

function executionClosed(record: ExecutionRecord): boolean {
  return record.closed || record.pinnedOpen?.() === false;
}

/** The native transaction `record` admits on, resolved when not bound. */
function recordNative(record: ExecutionRecord): NativeTransactionState {
  if (record.native !== undefined) return record.native;
  if (record.nativeSource === undefined) {
    throw new CompilerInvariantError(
      "A transaction execution has no native transaction to admit its dispatches on.",
    );
  }
  const native = resolveNativeTransactionState(record.nativeSource);
  record.native = native;
  return native;
}

/**
 * Mints the execution of the transaction backend `backend` is: its dispatches
 * are admitted on the native transaction `backend` resolves to (or the one
 * the Store gate binds, {@link bindTransactionExecution}), with
 * `engineOpen` as the driver's engine-open reading and `executor` as the
 * transaction's liveness-probe capability. Kept on `backend` for the gate
 * and the transaction's own trusted import.
 *
 * Without a backend the execution is pending: every dispatch through it is
 * refused until {@link bindPendingTransactionExecution} binds it to the
 * transaction backend built over it. An adapter for a transaction that is
 * being opened carries it from construction, so no statement it sends before
 * the binding can run as anything but a refused dispatch.
 */
export function mintTransactionExecution(
  backend: object | undefined,
  executor: ProbeExecutor | undefined,
  engineOpen: (() => boolean) | undefined,
): TransactionExecution {
  const record = createRecord("transaction", undefined, backend, engineOpen);
  record.executor = executor;
  if (backend !== undefined) attachToBackend(backend, record);
  return record as unknown as TransactionExecution;
}

function attachToBackend(backend: object, record: ExecutionRecord): void {
  if (!attachLazyBackendExecution(backend, record)) {
    throw new CompilerInvariantError(
      "A bundled transaction backend has no lazy state to keep its transaction execution on.",
    );
  }
}

/**
 * Binds `execution`, pending since {@link mintTransactionExecution} minted it
 * without a backend, to the transaction backend `backend` built over it, with
 * `executor` as its liveness-probe capability and `engineOpen` as the
 * driver's engine-open reading. An execution binds once.
 */
export function bindPendingTransactionExecution(
  execution: TransactionExecution,
  backend: object,
  executor: ProbeExecutor,
  engineOpen: (() => boolean) | undefined,
  pinnedOpen?: () => boolean,
): void {
  const record = execution as unknown as ExecutionRecord;
  if (record.nativeSource !== undefined || record.native !== undefined) {
    throw new CompilerInvariantError(
      "A transaction execution was bound to a second transaction backend.",
    );
  }
  record.nativeSource = backend;
  record.executor = executor;
  record.engineOpen = engineOpen;
  record.pinnedOpen = pinnedOpen;
  attachToBackend(backend, record);
}

/**
 * Mints a transaction execution bound to `native` from the start, with
 * `engineOpen` as the driver's engine-open reading: the execution of a driver
 * adapter its caller binds directly, with no transaction backend of its own.
 */
export function mintBoundTransactionExecution(
  native: NativeTransactionState,
  engineOpen: (() => boolean) | undefined,
): TransactionExecution {
  return createRecord(
    "transaction",
    native,
    undefined,
    engineOpen,
  ) as unknown as TransactionExecution;
}

/**
 * Mints the execution of a backend built over the caller's transaction
 * handle `handle`: every statement the backend issues on the handle directly
 * (its DDL, statistics, catalog and query-builder routes) is a dispatch of
 * the native transaction the handle runs in, resolved once, here, while the
 * transaction is open. A handle keeps naming that transaction after the
 * engine ends it, so a later dispatch is still admitted on its state, and
 * refused once it ended.
 */
export function adoptCallerTransaction(
  handle: NativeHandle,
): TransactionExecution {
  const { native, engineOpen } = bindCallerTransactionState(handle);
  const clientOnly = handle.kind === "pinned" && handle.probe === "client";
  return createRecord(
    "transaction",
    native,
    undefined,
    clientOnly ? undefined : engineOpen,
    clientOnly ? engineOpen : undefined,
  ) as unknown as TransactionExecution;
}

/** The transaction execution kept on `backend`, when it has one. */
export function transactionExecutionOf(
  backend: object,
): TransactionExecution | undefined {
  return lazyBackendExecution(backend) as TransactionExecution | undefined;
}

/**
 * The transaction execution of `backend`, a bundled transaction backend that
 * runs its own statements with no Store gate wrapping it (a trusted import's
 * owned transaction): its dispatches admit on the native transaction
 * `backend` resolves to, and are refused once the transaction closes.
 */
export function requireTransactionExecution(
  backend: object,
): TransactionExecution {
  const execution = transactionExecutionOf(backend);
  if (execution === undefined) {
    throw new CompilerInvariantError(
      "A bundled transaction backend has no transaction execution to admit its statements through.",
    );
  }
  return execution;
}

/**
 * Binds `execution` to `native`, the transaction the Store gate opened its
 * session on, unless it is bound already. A transaction execution admits on
 * the one native transaction it was minted for, for its whole life: a later
 * gate over the same backend that resolves a different state (the engine
 * ended the transaction, and the connection's identity moved on) does not
 * rebind it, so its dispatches keep being refused by the ended one.
 */
export function bindTransactionExecution(
  execution: TransactionExecution,
  native: NativeTransactionState,
): void {
  const record = execution as unknown as ExecutionRecord;
  record.native ??= native;
}

/**
 * Closes `execution`, a transaction's: every later dispatch through it is
 * refused. A root execution has no transaction lifetime to close.
 */
export function closeTransactionExecution(execution: Execution): void {
  const record = transactionRecord(execution);
  if (record !== undefined) record.closed = true;
}

/**
 * The liveness probe's view of `execution` when it admits on `native` and has
 * a probe capability: whether it closed, the driver's engine-open reading,
 * and the executor. `undefined` otherwise (the probe then fails closed).
 */
export function executionProbe(
  execution: TransactionExecution | undefined,
  native: NativeTransactionState,
):
  | Readonly<{
      closed: boolean;
      engineOpen: (() => boolean) | undefined;
      executor: ProbeExecutor;
    }>
  | undefined {
  if (execution === undefined) return undefined;
  const record = execution as unknown as ExecutionRecord;
  if (record.executor === undefined || recordNative(record) !== native) {
    return undefined;
  }
  return {
    closed: executionClosed(record),
    engineOpen: record.engineOpen,
    executor: record.executor,
  };
}

/**
 * Whether `execution` is a transaction execution still waiting for the
 * backend it was minted for ({@link bindPendingTransactionExecution}).
 */
export function isPendingTransactionExecution(execution: Execution): boolean {
  const record = transactionRecord(execution);
  return (
    record !== undefined &&
    record.native === undefined &&
    record.nativeSource === undefined
  );
}

/**
 * Whether the transaction `execution` dispatches for already refuses it: the
 * execution is closed, or its transaction ended, aborted or is doomed
 * ({@link transactionRefusal}, the one owner of that decision). A pure read:
 * it admits, records and probes nothing. `false` for the root execution and
 * for a pending execution, whose transaction is still being opened.
 */
export function isExecutionTransactionRefused(execution: Execution): boolean {
  const record = transactionRecord(execution);
  if (record === undefined || isPendingTransactionExecution(execution)) {
    return false;
  }
  return (
    executionClosed(record) ||
    transactionRefusal(recordNative(record)) !== undefined
  );
}

/** Whether `execution` is a transaction's (not the root execution). */
export function isTransactionExecution(
  execution: Execution,
): execution is TransactionExecution {
  return transactionRecord(execution) !== undefined;
}

/**
 * THE admission of one physical statement of kind `kind` (D1/D2′).
 * Returns the kind to record its rejection with, or `undefined` on a root
 * execution, which admits no native transaction's statements.
 */
export function admitExecutionDispatch(
  execution: Execution,
  kind: DispatchKind,
  cleanup?: "rollback" | "release",
  preparation?: Preparation,
): DispatchKind | undefined {
  const record = transactionRecord(execution);
  if (record === undefined) return undefined;
  if (executionClosed(record)) throw new TransactionClosedError();
  admitDispatch(recordNative(record), kind, false, record.engineOpen, cleanup);
  if (preparation !== undefined) {
    // The grant was consumed once, for this statement only. Preparation
    // may reenter the driver. Never look up a replacement execution or
    // consume the next statement's grant on resumption.
    preparation.recheck = () => {
      try {
        admitDispatch(
          recordNative(record),
          kind,
          executionClosed(record),
          record.engineOpen,
          cleanup,
          { status: "prepared" },
        );
      } catch (error) {
        preparation.refusal = error;
        throw error;
      }
    };
  }
  return kind;
}

/**
 * THE admission of a native atomic batch (D1′): one indivisible
 * effect-bearing dispatch, admitted once immediately before submission.
 */
export function admitNativeBatchDispatch(
  execution: Execution,
): DispatchKind | undefined {
  return admitExecutionDispatch(execution, "effect");
}

type DispatchRecheck = (() => void) | undefined;
interface Preparation {
  recheck: DispatchRecheck;
  refusal?: unknown;
}

/** Admits one compiled statement and returns its dispatch kind. */
export function admitCompiledDispatch(
  execution: Execution,
  compiled: Readonly<{ sql: string }>,
  preparation?: Preparation,
): DispatchKind | undefined {
  const record = transactionRecord(execution);
  if (record === undefined) return undefined;
  const kind = classifyDispatchSql(compiled.sql);
  const cleanup =
    kind === "control" ? takeCleanupGrant(record, compiled) : undefined;
  return admitExecutionDispatch(execution, kind, cleanup, preparation);
}

/**
 * Admits one uncompiled statement whose leading SQL text is `sqlText`, with
 * the cleanup grant `query` itself carries.
 */
export function admitQueryDispatch(
  execution: Execution,
  query: object,
  sqlText: string,
  preparation?: Preparation,
): DispatchKind | undefined {
  const record = transactionRecord(execution);
  if (record === undefined) return undefined;
  const kind = classifyDispatchSql(sqlText);
  return admitExecutionDispatch(
    execution,
    kind,
    kind === "control" ?
      resolveCleanupGrant(record, query, sqlText)
    : undefined,
    preparation,
  );
}

/**
 * Grants `compiled`, a savepoint unit's own `ROLLBACK TO` or `RELEASE`, that
 * unit's token for its next admission on `execution`: the owning unit's
 * cleanup is admitted after the ended check even while a failure it is
 * restoring holds every other dispatch refused (D2′ exception).
 */
export function grantUnitCleanup(
  execution: Execution,
  compiled: object,
  cleanup: "rollback" | "release",
): void {
  const record = transactionRecord(execution);
  if (record === undefined) return;
  record.grantedQuery = compiled;
  record.grantedCleanup = cleanup;
}

/** Remembers the cleanup grant `query` carries for its compiled form. */
export function noteCompiledCleanupGrant(
  execution: Execution,
  query: object,
  compiled: Readonly<{ sql: string }>,
): void {
  const record = transactionRecord(execution);
  if (record === undefined) return;
  resolveCleanupGrant(record, query, compiled.sql, compiled);
}

/** Records a driver rejection of a statement `execution` admitted (D3). */
export function rejectExecutionDispatch(
  execution: Execution,
  kind: DispatchKind,
  error: unknown,
): void {
  const record = transactionRecord(execution);
  if (record === undefined) return;
  admitDispatch(
    recordNative(record),
    kind,
    record.closed,
    record.engineOpen,
    undefined,
    { status: "rejected", error },
  );
}

function resolveCleanupGrant(
  record: ExecutionRecord,
  query: object,
  sqlText: string,
  compiled?: object,
): "rollback" | "release" | undefined {
  if (classifyDispatchSql(sqlText) !== "control") return undefined;
  const grant = grantedDispatchCleanup(query, recordNative(record));
  const cleanup =
    grant === "rollback" || grant === "release" ? grant : undefined;
  if (compiled !== undefined && cleanup !== undefined) {
    record.grantedQuery = compiled;
    record.grantedCleanup = cleanup;
  }
  return cleanup;
}

function takeCleanupGrant(
  record: ExecutionRecord,
  compiled: object,
): "rollback" | "release" | undefined {
  if (record.grantedQuery !== compiled) return undefined;
  const cleanup = record.grantedCleanup;
  record.grantedQuery = undefined;
  record.grantedCleanup = undefined;
  return cleanup;
}

/**
 * The execution an execution adapter admits its dispatches through, held
 * for it here: an adapter has no execution member, so code outside this
 * module can neither read the execution an adapter dispatches on nor hand it
 * to a helper that pairs it with a handle. The adapter's own members read
 * `current` when they dispatch. Only this module replaces it: a SQLite
 * adapter's loan (`lendSqliteAdapter`), and {@link setAdapterExecution}.
 */
export interface ExecutionCell {
  current: Execution;
}

/**
 * Where a dispatcher reads its execution: a fixed execution, or an adapter's
 * {@link ExecutionCell}, read at each dispatch so a dispatcher of an adapter
 * on loan to a transaction dispatches on that transaction's execution.
 */
export type ExecutionSource = Execution | Readonly<ExecutionCell>;

/** The execution `source` names right now. */
export function currentExecution(source: ExecutionSource): Execution {
  return "current" in source ? source.current : source;
}

/**
 * Where an adapter this module built keeps its {@link ExecutionCell}: a
 * non-enumerable slot under a symbol no other module can name, so the
 * adapter's type has no execution member and a lookup is a property read
 * (the per-write weak-operation budget, `command-port-weak-operations`).
 */
const EXECUTION_CELL: unique symbol = Symbol("typegraph.adapterExecution");

/**
 * Registers `cell` as the execution of `adapter`, an execution adapter this
 * module is building, and returns it.
 */
export function registerAdapterExecution(
  adapter: object,
  cell: ExecutionCell,
): ExecutionCell {
  Object.defineProperty(adapter, EXECUTION_CELL, {
    value: cell,
    enumerable: false,
    writable: false,
    configurable: false,
  });
  return cell;
}

function adapterExecutionCell(adapter: unknown): ExecutionCell {
  const cell =
    typeof adapter === "object" && adapter !== null ?
      (adapter as { [EXECUTION_CELL]?: ExecutionCell })[EXECUTION_CELL]
    : undefined;
  if (cell === undefined) {
    throw new CompilerInvariantError(
      "An object that is not an execution adapter was asked for its execution.",
    );
  }
  return cell;
}

/**
 * Where `adapter`, an execution adapter's surface, reads the execution it
 * dispatches on. Anything else (a member called off its surface) is refused
 * before it can send.
 */
export function adapterExecutionSource(
  adapter: unknown,
): Readonly<ExecutionCell> {
  return adapterExecutionCell(adapter);
}

/** The execution `adapter`, an execution adapter, dispatches on now. */
export function adapterExecution(adapter: object): Execution {
  return adapterExecutionCell(adapter).current;
}

/**
 * Sets the execution `adapter` admits its dispatches through. Only the
 * execution module assigns one.
 */
export function setAdapterExecution(
  adapter: object,
  execution: Execution,
): void {
  adapterExecutionCell(adapter).current = execution;
}

/**
 * What one physical dispatch admits: its kind, stated; a compiled statement
 * (its kind read from its SQL, and the cleanup grant `compile` resolved for
 * that exact object); or an uncompiled `query` whose leading SQL text is
 * `sqlText` (its cleanup grant carried by the query itself).
 */
export type DispatchStatement =
  | DispatchKind
  | Readonly<{ sql: string }>
  | Readonly<{ query: object; sqlText: string }>;

function admitStatement(
  execution: Execution,
  statement: DispatchStatement,
  preparation?: Preparation,
): DispatchKind | undefined {
  if (typeof statement === "string") {
    return admitExecutionDispatch(execution, statement, undefined, preparation);
  }
  return "query" in statement ?
      admitQueryDispatch(
        execution,
        statement.query,
        statement.sqlText,
        preparation,
      )
    : admitCompiledDispatch(execution, statement, preparation);
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    ((typeof value === "object" && value !== null) ||
      typeof value === "function") &&
    typeof (value as Readonly<{ then?: unknown }>).then === "function"
  );
}

async function classifyRejection<T>(
  execution: Execution,
  kind: DispatchKind,
  pending: PromiseLike<T>,
  passesThrough: ((error: unknown) => boolean) | undefined,
): Promise<T> {
  try {
    return await pending;
  } catch (error) {
    if (passesThrough?.(error) !== true) {
      rejectExecutionDispatch(execution, kind, error);
    }
    throw error;
  }
}

/**
 * THE admit-then-dispatch primitive: every driver call of the execution
 * module is the one call `send` makes. `statement` is admitted on `execution`
 * (D1/D2′) immediately before `send` runs, so a refusal sends nothing; a
 * driver rejection, thrown synchronously or by the promise `send` returns, is
 * recorded on `execution` in the driver's own turn (D3) unless
 * `passesThrough` names it an error the driver only relays (a scope body's
 * own failure). On the root execution nothing is admitted or recorded.
 *
 * In the preparable form, a cache miss must call the supplied check after
 * the driver returns from prepare and before caching or running the result.
 * A promise-like result is returned as a promise of its value.
 */
export function admitThenDispatch<T>(
  execution: Execution,
  statement: DispatchStatement,
  send: (afterPrepare: DispatchRecheck) => T,
  options: "preparable" | "cached",
): T;
export function admitThenDispatch<T>(
  execution: Execution,
  statement: DispatchStatement,
  send: () => T,
  passesThrough?: (error: unknown) => boolean,
): T;
// Only asynchronous root sends may wait for connection ownership. A
// transaction send must start in the same turn as its admission.
export function admitThenDispatch<T>(
  execution: Execution,
  statement: DispatchStatement,
  send: () => Promise<T>,
  queue: SerializedExecutionQueue | undefined,
): Promise<T>;
export function admitThenDispatch<T>(
  execution: Execution,
  statement: DispatchStatement,
  send: ((afterPrepare: DispatchRecheck) => T) | (() => T),
  options?:
    | SerializedExecutionQueue
    | ((error: unknown) => boolean)
    | "preparable"
    | "cached",
): T | Promise<unknown> {
  if (typeof options === "object") {
    if (isTransactionExecution(execution)) {
      throw new CompilerInvariantError(
        "A transaction dispatch cannot acquire the root connection queue.",
      );
    }
    // The queue overload accepts only Promise-returning sends.
    return options.runExclusive(send as () => Promise<unknown>);
  }
  const passesThrough = typeof options === "function" ? options : undefined;
  const prepared: Preparation | undefined =
    options === "preparable" && isTransactionExecution(execution) ?
      { recheck: undefined }
    : undefined;
  const kind = admitStatement(execution, statement, prepared);
  try {
    const result =
      prepared === undefined ? (send as () => T)() : send(prepared.recheck);
    return kind !== undefined && isThenable(result) ?
        classifyRejection(execution, kind, result, passesThrough)
      : result;
  } catch (error) {
    // Drizzle wraps a synchronous refusal in a driver error. It did not
    // dispatch, so preserve the native refusal and skip rejection accounting.
    if (prepared?.refusal !== undefined) throw prepared.refusal;
    if (kind !== undefined && passesThrough?.(error) !== true) {
      rejectExecutionDispatch(execution, kind, error);
    }
    throw error;
  }
}

/** A Durable Object storage client's async transaction runner. */
type StorageTransactionRunner = Readonly<{
  transaction: <T>(run: () => Promise<T>) => Promise<T>;
}>;

/**
 * Opens a Durable Object storage transaction (`ctx.storage.transaction`) and
 * runs `run` in it: the opener's BEGIN, on a database, never a dispatch of
 * another transaction.
 */
export function openStorageTransaction<T>(
  storage: StorageTransactionRunner,
  run: () => Promise<T>,
): Promise<T> {
  return admitThenDispatch(ROOT_EXECUTION, "control", () =>
    storage.transaction(run),
  );
}
