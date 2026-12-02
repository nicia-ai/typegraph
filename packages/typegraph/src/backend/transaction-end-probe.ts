/**
 * Whether a transaction session's driver can report that the engine itself
 * ended the transaction the session runs in.
 *
 * SQLite ends a transaction implicitly on some failures: a conflict clause
 * or trigger that resolves with `ROLLBACK`, and engine errors such as
 * `SQLITE_FULL`, `SQLITE_IOERR`, `SQLITE_NOMEM` or an interrupt. The rejected
 * statement says nothing about it, and the session's next statement runs in
 * autocommit mode, outside any transaction. Only a driver that exposes the
 * connection's autocommit state can tell. Each SQLite transaction session
 * declares which kind of driver it runs on when it is built, as data
 * (`SQLITE_TRANSACTION_END_PROBES`), so a consumer that must stop the session
 * once its transaction has ended knows up front whether it can ask, and fails
 * closed where it cannot: an unclassified or engine-ending rejection on a
 * session declared `"none"` ends the session.
 *
 * PostgreSQL sessions declare nothing here: a server error aborts the
 * transaction instead of ending it, and the session reports that through
 * abort receipts (`statement-failure-evidence.ts`).
 */
import { backendDerivationChain } from "./derive-backend";

/**
 * How a session's driver reports whether its transaction is still open:
 *
 * - `"connection-in-transaction"`: the connection's own autocommit flag
 *   (better-sqlite3's and bun:sqlite's `inTransaction`);
 * - `"transaction-handle-closed"`: the driver's per-transaction handle reads
 *   the autocommit flag of the connection it holds (a local `@libsql/client`
 *   transaction's `closed`);
 * - `"none"`: the driver exposes no such state.
 */
export type TransactionEndProbeDeclaration =
  "connection-in-transaction" | "transaction-handle-closed" | "none";

/** A session's declared probe, with the reading itself where one exists. */
export type TransactionEndProbe =
  | Readonly<{
      driver: string;
      declaration: Exclude<TransactionEndProbeDeclaration, "none">;
      /** Whether the session's transaction is still open, read now. */
      isTransactionOpen: () => boolean;
    }>
  | Readonly<{
      driver: string;
      declaration: "none";
    }>;

const TRANSACTION_END_PROBES = new WeakMap<object, TransactionEndProbe>();

/** Declares the probe of one transaction session's backend, once, as it is built. */
export function registerTransactionEndProbe(
  backend: object,
  probe: TransactionEndProbe,
): void {
  TRANSACTION_END_PROBES.set(backend, probe);
}

/**
 * The probe declared for the session `target` executes on, resolved along its
 * derivation chain. `undefined` when no backend of the chain declared one: a
 * custom or PostgreSQL session, which a consumer reads as `"none"`.
 */
export function resolveTransactionEndProbe(
  target: object,
): TransactionEndProbe | undefined {
  for (const link of backendDerivationChain(target)) {
    const probe = TRANSACTION_END_PROBES.get(link);
    if (probe !== undefined) return probe;
  }
  return undefined;
}
