/**
 * Internal per-backend registry for the transaction-scoped schema-clear fence.
 *
 * Clearing a graph deletes rows from `schema_versions`, which on PostgreSQL
 * requires an exclusive row lock (`FOR UPDATE`) rather than the shared lock
 * (`FOR SHARE`) ordinary managed writes take. Two concurrent clears that both
 * took `FOR SHARE` would deadlock on `DELETE FROM schema_versions` (or across
 * the graph-write advisory lock). A backend that distinguishes shared and
 * exclusive schema row locks registers its clear fence here, and Store clear
 * resolves it along the derivation chain of the actual transaction target.
 */
import { TransactionConflictError } from "../errors";
import type { CompiledStatementSql } from "../query/sql-intent";
import { typeGraphGlobalSymbol } from "../utils/global-symbol";
import { markRetryableConflictError } from "../utils/sql-errors";
import {
  isTrustedBundledMember,
  recordBundledMemberFunction,
} from "./bundled-member-trust";
import { reportOwnedTransactionFailure } from "./capabilities/retried-unit";
import type { WriteFencePlan } from "./capabilities/write-fence";
import { backendDerivationChain } from "./derive-backend";
import { nativeTransactionRegistry } from "./native-transaction-registry";
import type { GraphBackend, GraphWriteFenceAcquisition } from "./types";

/**
 * Maximum root retry attempts when a bundled wait-mode PostgreSQL `NOWAIT`
 * table drain hits contention (`55P03`), rolls back, waits zero-lock on the
 * contended relation, and retries. Shared by every operation that drains
 * through {@link runWithTableDrainRetry}.
 */
export const MAX_TABLE_DRAIN_ATTEMPTS = 16;

/** Table lock modes supported by {@link TableDrainRunner}. */
type TableDrainMode =
  "share" | "share-row-exclusive" | "exclusive" | "access-exclusive";

/** Parameters for a transaction-scoped nonblocking PostgreSQL table drain. */
export type TableDrainParams = Readonly<{
  plan: Extract<WriteFencePlan, { kind: "lock" | "row" }>;
  graphId: string;
  tables: readonly string[];
  mode: TableDrainMode;
  operation: string;
  siteName: string;
  savepointName: string;
  runSavepoint: AdmittedFenceSavepointRunner;
  /**
   * Optional statement executor on the transaction backend so derived wrappers
   * observing `executeStatement` see the `LOCK TABLE ... NOWAIT` statement in
   * order. Falls back to the session's internal runner when omitted.
   */
  executeStatement?:
    ((statement: CompiledStatementSql) => Promise<void>) | undefined;
  /**
   * Receives the zero-lock waiter before the `NOWAIT` lock runs when the
   * enclosing transaction was opened from a root database handle and uses
   * bundled wait-mode `NOWAIT` semantics.
   */
  onDrainWaiter?: ((waiter: () => Promise<void>) => void) | undefined;
}>;

/** Transaction-scoped writer-drain runner sharing clear()'s NOWAIT + waiter seam. */
export type TableDrainRunner = (params: TableDrainParams) => Promise<void>;

/**
 * How the clear fence should acquire the exclusive schema-deletion lock:
 *
 * - `"acquire"`: No lower-order lock (shared schema fence, graph write lock,
 *   or identity lock) is held by this transaction yet, so acquiring the
 *   exclusive schema-deletion fence blockingly preserves the global lock order.
 * - `"upgrade"`: An earlier operation on this transaction may already hold a
 *   shared schema fence or lower-order lock, so blocking to upgrade could form
 *   a deadlock cycle with a concurrent clear, schema commit, or writer. The
 *   fence therefore attempts a non-blocking upgrade and fails fast with
 *   `TransactionConflictError` on contention instead of deadlocking.
 */
export type SchemaClearFenceMode = "acquire" | "upgrade";

/**
 * Runs a fence upgrade's savepoint through the Store's admitted transaction
 * savepoint owner so sibling calls cannot interleave inside it and failed
 * savepoint recovery dooms the native transaction.
 */
export type AdmittedFenceSavepointRunner = <T>(
  savepoint: string,
  scope: () => Promise<T>,
) => Promise<T>;

export type SchemaClearFenceParams = Readonly<{
  graphId: string;
  /**
   * Expected active schema version when the Store is schema-managed, or
   * `undefined` for an unversioned clear (`store.clear()`, unversioned
   * `createStore`, or a second `tx.clear()` after an earlier clear). Even when
   * `undefined`, the exclusive fence still serializes concurrent clears and
   * schema commits.
   */
  expectedVersion: number | undefined;
  mode: SchemaClearFenceMode;
  operation: "store.clear()" | "tx.clear()";
  runSavepoint: AdmittedFenceSavepointRunner;
}>;

/**
 * Staged lock handle returned by {@link SchemaClearFence} after acquiring
 * Position 0 (the exclusive schema-clear fence).
 *
 * Separating Positions 1, 2, and 3 onto this session keeps every PostgreSQL
 * clear strictly in the global lock order `0 -> 1 -> 2 -> 3`:
 * - Position 0: schema-clear fence (already held when this handle is returned)
 * - Position 1: {@link acquireGraphWriteLock} (`typegraph:recorded-graph-write`)
 * - Position 2: {@link acquireIdentityLock} (`typegraph:identity`)
 * - Position 3: {@link drainWriters} (content-relation writer drain)
 */
export type SchemaClearFenceSession = Readonly<{
  /**
   * Position 1: acquires the per-graph recorded write lock
   * (`typegraph:recorded-graph-write`) in the clear's resolved fence mode
   * (`"acquire"` blocking, or `"upgrade"` nonblocking — returning the observed
   * acquisition for `GraphWriteLock` memoization, or throwing retryable
   * `TransactionConflictError` on contention).
   */
  acquireGraphWriteLock: () => Promise<GraphWriteFenceAcquisition | undefined>;
  /**
   * Position 2: acquires the per-graph identity lock (`typegraph:identity`) in
   * the clear's resolved fence mode (`"acquire"` blocking, or `"upgrade"`
   * nonblocking — throwing retryable `TransactionConflictError` on contention).
   */
  acquireIdentityLock: () => Promise<void>;
  /**
   * Position 3: drains concurrent writers on content relations
   * (`nodes`, `edges`, `uniques`, `edgeClaims`) strictly AFTER Positions 0, 1,
   * and 2 have been acquired — for both unversioned and schema-managed clears.
   *
   * On bundled wait-mode PostgreSQL backends, both fresh (`"acquire"`) and
   * upgrade (`"upgrade"`) drains use `EXCLUSIVE MODE NOWAIT` behind the
   * admitted savepoint so contention releases any earlier table lock acquired
   * in the multi-table statement and surfaces a retryable
   * `TransactionConflictError` instead of deadlocking with writers that touch
   * content tables in the opposite order (e.g. `edges` before `nodes`).
   */
  drainWriters: () => Promise<void>;
  /**
   * Optional zero-lock waiter for root `store.clear()` retry loops.
   *
   * Present only when the clear transaction was opened from a root database
   * handle (never on a transaction-scoped backend over a caller's transaction)
   * and Position 3's drain uses bundled wait-mode `NOWAIT` semantics. Must be
   * called ONLY AFTER the failed clear transaction has completely rolled back
   * and released every lock: it opens a fresh `read committed` transaction
   * holding zero locks, probes each content table one at a time behind a
   * rolled-back savepoint, and blocks on the first contended table until its
   * holder finishes.
   */
  waitForContendedDrain?: (() => Promise<void>) | undefined;
}>;

const CLEAR_TABLE_DRAIN_CONFLICT_MARKER: unique symbol = typeGraphGlobalSymbol(
  "clear-table-drain-conflict-v1",
);

/**
 * Marks a retryable `TransactionConflictError` raised specifically by Position
 * 3's `NOWAIT` content-relation drain so root `store.clear()` can wait
 * zero-lock on the contended table and retry cleanly.
 */
export function markClearTableDrainConflictError<E extends object>(
  error: E,
): E {
  Object.defineProperty(error, CLEAR_TABLE_DRAIN_CONFLICT_MARKER, {
    value: true,
    enumerable: false,
    configurable: false,
  });
  return error;
}

/**
 * Whether `error` is a Position 3 `NOWAIT` clear-table-drain conflict marked
 * by {@link markClearTableDrainConflictError}.
 */
function isClearTableDrainConflictError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    Reflect.get(error, CLEAR_TABLE_DRAIN_CONFLICT_MARKER) === true
  );
}

type SchemaWriteOpener = NonNullable<GraphBackend["schemaWriteTransaction"]>;

// An evidence slot distinct from the ordinary schemaWriteTransaction member key.
const ROOT_SCHEMA_WRITE_OPENER: unique symbol = Symbol("rootSchemaWriteOpener");

/** Records the exact PostgreSQL opener that owns the enclosing transaction. */
export function registerOwnedSchemaWriteOpener(
  opener: SchemaWriteOpener,
): void {
  recordBundledMemberFunction(ROOT_SCHEMA_WRITE_OPENER, opener);
}

/**
 * Retries a root transaction unit whose bundled wait-mode PostgreSQL `NOWAIT`
 * table drain hit contention (`55P03`): after the failed transaction has
 * completely rolled back and released all locks, waits zero-lock on the first
 * contended table via the waiter supplied by the drain seam, then retries up
 * to {@link MAX_TABLE_DRAIN_ATTEMPTS} times.
 *
 * When the retry budget is exhausted, surfaces a retryable
 * {@link TransactionConflictError} preserving the underlying driver cause.
 * When no zero-lock waiter was supplied (e.g. a backend over a caller-owned
 * transaction), the first attempt's conflict error propagates immediately.
 * An exact root schema-write opener can report an ordinary terminal conflict
 * even before the waiter is registered. Registering the waiter also provides
 * root ownership evidence. A waiter failure spends no extra claim attempt.
 */
export async function runWithTableDrainRetry<T>(
  operation: string,
  runAttempt: (
    onDrainWaiter: (waiter: () => Promise<void>) => void,
  ) => Promise<T>,
  target: object,
  opener?: unknown,
): Promise<T> {
  const ownsSchemaWrite = isTrustedBundledMember(
    ROOT_SCHEMA_WRITE_OPENER,
    opener,
  );
  for (let attempt = 1; ; attempt += 1) {
    let waitForContendedDrain: (() => Promise<void>) | undefined;
    try {
      return await runAttempt((waiter) => {
        waitForContendedDrain = waiter;
      });
    } catch (error) {
      if (waitForContendedDrain === undefined && !ownsSchemaWrite) throw error;
      if (
        waitForContendedDrain === undefined ||
        !isClearTableDrainConflictError(error)
      ) {
        throw reportOwnedTransactionFailure(error, {
          operation,
          attempts: attempt,
          target,
        });
      }
      if (attempt >= MAX_TABLE_DRAIN_ATTEMPTS) {
        throw markRetryableConflictError(
          new TransactionConflictError(
            { operation, attempts: attempt },
            {
              cause:
                error instanceof TransactionConflictError ? error.cause : error,
            },
          ),
        );
      }
      try {
        await waitForContendedDrain();
      } catch (waitError) {
        throw reportOwnedTransactionFailure(waitError, {
          operation,
          attempts: attempt,
          target,
        });
      }
    }
  }
}

export type SchemaClearFence = ((
  params: SchemaClearFenceParams,
) => Promise<SchemaClearFenceSession>) &
  Readonly<{
    /**
     * Shared `NOWAIT`-behind-savepoint table drain and zero-lock waiter seam
     * on this transaction's PostgreSQL session.
     */
    drainTables?: TableDrainRunner | undefined;
  }>;

const SCHEMA_CLEAR_FENCES = nativeTransactionRegistry.schemaClearFences;

/**
 * Registers the transaction-scoped schema-clear fence for one transaction
 * backend instance.
 */
export function registerSchemaClearFence(
  backend: object,
  fence: SchemaClearFence,
): void {
  SCHEMA_CLEAR_FENCES.set(backend, fence);
}

/**
 * Resolves the transaction-scoped schema-clear fence along `target`'s
 * derivation chain, or `undefined` when the backend needs no separate
 * exclusive schema-clear fence (e.g. engine-serialized SQLite or a custom
 * backend).
 */
export function resolveSchemaClearFence(
  target: object,
): SchemaClearFence | undefined {
  for (const link of backendDerivationChain(target)) {
    const fence = SCHEMA_CLEAR_FENCES.get(link);
    if (fence !== undefined) return fence;
  }
  return undefined;
}

/**
 * Resolves the transaction-scoped nonblocking table-drain runner along
 * `target`'s derivation chain, or `undefined` when the backend registers none.
 */
export function resolveTableDrain(
  target: object,
): TableDrainRunner | undefined {
  return resolveSchemaClearFence(target)?.drainTables;
}

const STORAGE_DROP_DRAIN_SAVEPOINT = "typegraph_storage_drop_drain";

/**
 * Takes `ACCESS EXCLUSIVE` on search tables that a schema write is about to
 * drop, without waiting for a session that uses them.
 *
 * The schema write holds the graph's schema row. A session that holds one of
 * the tables can be waiting for that row: a one-statement create locks its
 * tables before its fence waits. `DROP TABLE` would wait for the table and
 * close the cycle, so contention refuses here instead, and the caller's
 * {@link runWithTableDrainRetry} rolls the schema write back, waits for the
 * table with no lock held, and runs it again.
 *
 * The caller must let the refusal end the schema write. Its transaction (or,
 * on a transaction the caller of TypeGraph owns, the savepoint the schema
 * write runs in) is rolled back whole, so the lock needs no savepoint of its
 * own.
 *
 * Returns `false`, having sent nothing, when `target` has no bundled drain.
 */
export async function drainStorageForDrop(
  target: Readonly<{
    executeStatement?:
      ((statement: CompiledStatementSql) => Promise<void>) | undefined;
  }>,
  params: Pick<
    TableDrainParams,
    "plan" | "graphId" | "tables" | "operation" | "siteName" | "onDrainWaiter"
  >,
): Promise<boolean> {
  const drainTables = resolveTableDrain(target);
  if (drainTables === undefined) return false;
  await drainTables({
    ...params,
    mode: "access-exclusive",
    savepointName: STORAGE_DROP_DRAIN_SAVEPOINT,
    runSavepoint: (_savepoint, scope) => scope(),
    executeStatement: target.executeStatement,
  });
  return true;
}
