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
import { backendDerivationChain } from "./derive-backend";
import type { GraphWriteFenceAcquisition } from "./types";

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
   */
  drainWriters: () => Promise<void>;
}>;

export type SchemaClearFence = (
  params: SchemaClearFenceParams,
) => Promise<SchemaClearFenceSession>;

const SCHEMA_CLEAR_FENCES = new WeakMap<object, SchemaClearFence>();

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
