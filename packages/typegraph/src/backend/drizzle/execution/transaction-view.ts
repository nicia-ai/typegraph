/**
 * The one owner of when a transaction-scoped view of a connection stops
 * accepting statements.
 *
 * Every transaction TypeGraph opens hands its callback a backend bound to the
 * transaction's connection. That backend can outlive the callback: a
 * `Promise.all` that rejects orphans its siblings, a call started without being
 * awaited is still running, a prepared query or stream can be kept and used
 * later, and a backend the callback adopted over the transaction's native
 * handle (`adoptTransaction(native)`) can be kept too. When the transaction
 * ends, the driver (or TypeGraph's own frame) issues `COMMIT` / `ROLLBACK` on
 * the connection, and a statement arriving afterwards would run outside the
 * transaction that issued it: in autocommit, or inside the next transaction
 * on the same connection.
 *
 * A view settles every statement admitted before the boundary, then refuses
 * every later one with a {@link TransactionClosedError}. Both dialects decide
 * "closed" here: PostgreSQL's statement queue admits through a view, and every
 * SQLite transaction wraps its execution adapter in one. A fresh view is made
 * per transaction attempt, so a retry never inherits a closed one.
 *
 * ONE END PER NATIVE TRANSACTION. The open/closed fact belongs to the native
 * transaction, as the engine's record identifies it
 * (`src/backend/native-transaction-handle.ts`): it is the end record of the
 * Store's state of that transaction (`NativeTransactionState.end`,
 * `src/store/native-transaction-state.ts`), the same record the Store's
 * call admission reads. The bind that opens a transaction (its owner)
 * registers its view on that record, and a bind that adopts a handle proven
 * to run on the same transaction admits through the same view
 * ({@link openTransactionView}). The end is one decision with one owner
 * (`settleTransactionCallback`): when the callback that owns the transaction
 * settles, call admission closes (`ending`), the calls already admitted
 * finish with their statements still admitted here, then the owner's runner
 * closes the view (`ended`, {@link TransactionView.drainAndClose}), which
 * waits for statements admitted through every view of the transaction and
 * refuses every later one, through the owner's backend or an adopted one. A
 * statement that slips past call admission is still stopped here.
 *
 * Where an adoption cannot be proven to run on a transaction TypeGraph
 * opened (no proof: a driver that cannot report its transaction state, such
 * as sql.js, `@libsql/client` before 0.18 and Durable Object storage; or a
 * transaction the caller opened), the adopted bind gets a view of its own
 * that is never closed: its statements reach the driver exactly as on a
 * backend without a view. A savepoint the engine opened runs in the
 * transaction that encloses it, which another bind owns: its own view closes
 * with the savepoint and is not registered for the enclosing transaction.
 *
 * Edge-safe: no `node:*` imports.
 */
import { TransactionClosedError } from "../../../errors";
import {
  createDetachedTransactionEnd,
  endTransactionStatements,
  existingNativeTransactionState,
  type NativeTransactionState,
  nativeTransactionStateOfIdentity,
} from "../../../store/native-transaction-state";
import { isEngineSavepoint } from "../../native-transaction-handle";

export type TransactionView = Readonly<{
  /**
   * Runs `task` if the view is open, remembering it until it settles; once
   * closed, returns a {@link TransactionClosedError} rejection without
   * running it. `task` starts synchronously, exactly as an unwrapped call.
   */
  admit: <T>(task: () => Promise<T>) => Promise<T>;
  /**
   * Refuses every later statement, then waits until every admitted one has
   * settled. Never rejects: a statement's outcome belongs to its own caller.
   * Idempotent. Only the transaction's owner calls it.
   */
  drainAndClose: () => Promise<void>;
}>;

/**
 * Whether a bind opens the transaction it runs on and closes the view at the
 * transaction's end (`owner`), or adopts a handle on a transaction that is
 * already open (`adoption`) and never closes a view.
 */
export type TransactionViewRole = "adoption" | "owner";

/**
 * Swallows an admitted statement's outcome: its caller owns the result, and
 * the drain only needs to know it settled.
 */
function ignoreOutcome(): void {
  // Intentionally empty: see above.
}

/** The end record a view admits through (`NativeTransactionState.end`). */
type TransactionEnd = NativeTransactionState["end"];

/**
 * A view over `end`: by default a fresh one no other bind reaches, what
 * {@link openTransactionView} builds for a savepoint or an unproven adoption,
 * and a backend root statement queue, which no transaction boundary closes.
 */
export function createTransactionView(
  end: TransactionEnd = createDetachedTransactionEnd(),
): TransactionView {
  return {
    admit<T>(task: () => Promise<T>): Promise<T> {
      if (end.phase === "ended") {
        return Promise.reject(new TransactionClosedError());
      }
      const result = task();
      const settled = result.then(ignoreOutcome, ignoreOutcome);
      end.statements.add(settled);
      void settled.then(() => end.statements.delete(settled));
      return result;
    },

    drainAndClose: () => endTransactionStatements(end),
  };
}

/**
 * The view one bind admits its statements through.
 *
 * `nativeTransaction` is the identity the bind found
 * (`identifyNativeTransaction`, or its opener's token); `handle` is the
 * driver handle it binds. An owner registers its transaction's end record
 * as owned, unless `handle` is a savepoint the engine opened, and admits
 * through it. An adoption admits through the end record its transaction's
 * owner registered, and through a fresh one, never closed, when no owner is
 * proven.
 */
export function openTransactionView(
  role: TransactionViewRole,
  nativeTransaction: object | undefined,
  handle: object,
): TransactionView {
  if (role === "adoption") {
    const owned =
      nativeTransaction === undefined ? undefined : (
        existingNativeTransactionState(nativeTransaction)?.end
      );
    return createTransactionView(owned?.owned === true ? owned : undefined);
  }
  if (nativeTransaction === undefined || isEngineSavepoint(handle)) {
    return createTransactionView();
  }
  const end = nativeTransactionStateOfIdentity(nativeTransaction).end;
  end.owned = true;
  return createTransactionView(end);
}
