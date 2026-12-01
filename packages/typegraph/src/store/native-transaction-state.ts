/**
 * State shared by every Store session of ONE native transaction.
 *
 * Each adoption of a native transaction binds a new engine transaction
 * backend, so one native transaction has several derivation roots and state
 * keyed by a root is per adoption. A {@link NativeTransactionState} is the one
 * place the sessions of a native transaction can share: the first session
 * opened over that transaction creates it, and every later session of the
 * same transaction resolves the same object (`session.native`).
 *
 * Which native transaction a session runs on is the engine's record
 * (`src/backend/native-transaction-handle.ts`), resolved along the
 * derivation chain of the transaction the session holds; nothing is looked up
 * from async context. State is shared only on the proof that record states:
 * a transaction whose backend recorded none (a hand-written backend, one bound
 * by another copy of this package, a caller-opened transaction on a
 * connection-level handle such as better-sqlite3's database object or a
 * transaction object over it), or whose engine token has ended, gives every
 * session a state of its own.
 *
 * Lifetime: the registry is keyed by the engine's identity of the native
 * transaction, which is never a connection (a per-transaction driver handle,
 * a per-BEGIN driver transaction object, or the engine's per-transaction token
 * on a connection-level handle), and holds it weakly. A state is therefore
 * dropped once the transaction's identity and its last session are, and a
 * token's state is never handed out once its transaction has ended.
 *
 * It holds nothing yet: state moves onto it in later changes.
 */
import { backendDerivationRoot } from "../backend/derive-backend";
import { resolveNativeTransactionHandle } from "../backend/native-transaction-handle";
import { type SchemaClearFenceMode } from "../backend/schema-clear-fence";
import { settingScopeOfTransaction } from "../backend/transaction-local-settings";
import { registerSavepointState } from "./savepoint-state";

// Module-private: only this module builds a state, so no other value (a
// session, an operation, an empty literal) is assignable to one.
const NATIVE_TRANSACTION_STATE: unique symbol = Symbol(
  "typegraph.nativeTransactionState",
);

/** State every session of one native transaction shares. */
export type NativeTransactionState = Readonly<{
  [NATIVE_TRANSACTION_STATE]: true;
}>;

function createNativeTransactionState(): NativeTransactionState {
  return { [NATIVE_TRANSACTION_STATE]: true };
}

/** The engine's identity of a native transaction → its sessions' state. */
const nativeTransactionStates = new WeakMap<object, NativeTransactionState>();

/**
 * Graphs for which one native transaction has already acquired a shared schema
 * fence (`FOR SHARE`), fused schema-fenced write, graph-write lock, or
 * identity lock. Stored in a module-private WeakMap so `NativeTransactionState`
 * remains opaque in generated declaration files.
 */
const lowerOrderLockGraphsByState = new WeakMap<
  NativeTransactionState,
  Set<string>
>();

/**
 * Native transactions whose raw SQL handle (`tx.sql`) has been released to
 * caller code. Stored in a module-private WeakSet so `NativeTransactionState`
 * remains opaque in generated declaration files.
 */
const externalSqlExposedStates = new WeakSet<NativeTransactionState>();

/**
 * Graphs for which one TypeGraph-owned native transaction currently holds the
 * Position 0 unversioned write fence (savepoint-restored via
 * {@link registerSavepointState}). Allows repeated unversioned writes inside
 * one TypeGraph-owned transaction without `tx.sql` to stay on the portable
 * `"acquire"` path even on derived backends without first-party fence leases,
 * while never bypassing `"upgrade"` for `tx.clear()`, adopted transactions,
 * `tx.sql` exposure, or writes following an unfenced lower-order lock.
 */
const unversionedWriteFenceGraphsByState = new WeakMap<
  NativeTransactionState,
  Set<string>
>();
const checkpointedUnversionedWriteFenceSessions = new WeakSet<object>();

/** Records that this native transaction may hold a shared or lower-order lock for `graphId`. */
export function markNativeTransactionLowerOrderLock(
  state: NativeTransactionState | undefined,
  graphId: string,
): void {
  if (state === undefined) return;
  let graphs = lowerOrderLockGraphsByState.get(state);
  if (graphs === undefined) {
    graphs = new Set();
    lowerOrderLockGraphsByState.set(state, graphs);
  }
  graphs.add(graphId);
}

/** Whether this native transaction has already taken a shared or lower-order lock for `graphId`. */
function hasNativeTransactionLowerOrderLock(
  state: NativeTransactionState | undefined,
  graphId: string,
): boolean {
  return (
    state !== undefined &&
    lowerOrderLockGraphsByState.get(state)?.has(graphId) === true
  );
}

/**
 * Records that this transaction session currently holds the Position 0
 * unversioned write fence for `graphId`, rolling back the record if an
 * enclosing TypeGraph savepoint rolls back.
 */
export function markNativeTransactionUnversionedWriteFenceHeld(
  target: object,
  state: NativeTransactionState | undefined,
  graphId: string,
): void {
  if (state === undefined) return;
  let graphs = unversionedWriteFenceGraphsByState.get(state);
  if (graphs === undefined) {
    graphs = new Set();
    unversionedWriteFenceGraphsByState.set(state, graphs);
  }
  const sessionRoot = backendDerivationRoot(target);
  if (!checkpointedUnversionedWriteFenceSessions.has(sessionRoot)) {
    checkpointedUnversionedWriteFenceSessions.add(sessionRoot);
    const trackedGraphs = graphs;
    registerSavepointState(target, () => {
      const before = new Set(trackedGraphs);
      return () => {
        trackedGraphs.clear();
        for (const heldGraphId of before) trackedGraphs.add(heldGraphId);
      };
    });
  }
  graphs.add(graphId);
}

function hasNativeTransactionUnversionedWriteFence(
  state: NativeTransactionState | undefined,
  graphId: string,
): boolean {
  return (
    state !== undefined &&
    unversionedWriteFenceGraphsByState.get(state)?.has(graphId) === true
  );
}

/** Records that caller code obtained a raw SQL handle on this native transaction. */
export function markNativeTransactionExternalSqlExposed(
  state: NativeTransactionState | undefined,
): void {
  if (state === undefined) return;
  externalSqlExposedStates.add(state);
}

/** Whether caller code has obtained a raw SQL handle on this native transaction. */
function hasNativeTransactionExternalSqlExposed(
  state: NativeTransactionState | undefined,
): boolean {
  return state !== undefined && externalSqlExposedStates.has(state);
}

/**
 * THE one owner of whether a Position 0 clear or unversioned-write fence on
 * `target` may acquire blockingly (`"acquire"`) or must acquire nonblockingly
 * (`"upgrade"`).
 *
 * Blocking acquisition is deadlock-free only when this transaction is known to
 * hold no lower-order lock (such as `FOR SHARE` on `schema_versions`, a graph
 * write lock, or an identity lock), or when a repeated unversioned write runs
 * inside a TypeGraph-owned transaction without `tx.sql` that already holds the
 * Position 0 unversioned write fence for `graphId`. Whenever raw SQL was
 * exposed (`tx.sql` or transaction adoption), TypeGraph did not open the
 * transaction itself (`settingScopeOfTransaction(target) !== "transaction"`),
 * or an earlier TypeGraph operation already took a lower-order lock on this
 * native transaction for `graphId`, prior lock ownership is unknown — acquire
 * nonblockingly.
 */
export function resolveTransactionClearFenceMode(
  target: object,
  state: NativeTransactionState | undefined,
  graphId: string,
  options?: Readonly<{
    externalSqlExposed?: boolean;
    forUnversionedWrite?: boolean;
  }>,
): SchemaClearFenceMode {
  if (
    options?.externalSqlExposed === true ||
    hasNativeTransactionExternalSqlExposed(state) ||
    settingScopeOfTransaction(target) !== "transaction"
  ) {
    return "upgrade";
  }
  if (
    options?.forUnversionedWrite === true &&
    hasNativeTransactionUnversionedWriteFence(state, graphId)
  ) {
    return "acquire";
  }
  return hasNativeTransactionLowerOrderLock(state, graphId) ? "upgrade" : (
      "acquire"
    );
}

/**
 * The state of the native transaction `transaction` runs on, created by the
 * first session that asks; a state of its own when the engine recorded no
 * native transaction for `transaction` or any backend it derives from.
 */
export function resolveNativeTransactionState(
  transaction: object,
): NativeTransactionState {
  const nativeTransaction = resolveNativeTransactionHandle(transaction);
  if (nativeTransaction === undefined) return createNativeTransactionState();
  const existing = nativeTransactionStates.get(nativeTransaction);
  if (existing !== undefined) return existing;
  const created = createNativeTransactionState();
  nativeTransactionStates.set(nativeTransaction, created);
  return created;
}
