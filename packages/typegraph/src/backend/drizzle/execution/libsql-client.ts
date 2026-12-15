/**
 * Structural identity checks for @libsql/client, and the statements TypeGraph
 * sends on a libSQL database client itself (transaction-mode detection,
 * catalog provisioning) before any backend or transaction exists.
 *
 * This module intentionally has no @libsql/client import: the Drizzle
 * adapter is bundled for runtimes where that optional peer is not installed.
 */
import { CompilerInvariantError } from "../../../errors";
import { admitThenDispatch, ROOT_EXECUTION } from "./transaction-execution";

/** A read-only statement that compiles only where ORDER BY is accepted within an aggregate. */
export const ORDERED_AGGREGATE_PROBE_SQL =
  "SELECT json_group_array(value ORDER BY value) FROM (SELECT 1 AS value)";

export type LibsqlClient = Readonly<{
  protocol: string;
  execute: (...args: readonly unknown[]) => Promise<unknown>;
  batch: (...args: readonly unknown[]) => Promise<readonly unknown[]>;
  executeMultiple: (...args: readonly unknown[]) => Promise<unknown>;
}>;

/** The one owner of the positive libSQL client-shape decision. */
export function isLibsqlClient(client: unknown): client is LibsqlClient {
  if (typeof client !== "object" || client === null) return false;
  const candidate = client as Readonly<Record<string, unknown>>;
  return (
    typeof candidate["protocol"] === "string" &&
    typeof candidate["execute"] === "function" &&
    typeof candidate["batch"] === "function" &&
    typeof candidate["executeMultiple"] === "function"
  );
}

/** Whether a positively identified libSQL client is backed by one local file. */
export function isLocalLibsqlClient(client: unknown): client is LibsqlClient {
  return isLibsqlClient(client) && client.protocol === "file";
}

/**
 * Whether successive `execute()` calls on a local client run on one session,
 * so a raw BEGIN in one call is still open in the next.
 *
 * `@libsql/client` before 0.18 keeps one stable connection per local client.
 * 0.18 pools local connections instead: every `execute()` borrows one and
 * rolls back whatever transaction it leaves open when returning it, so raw
 * BEGIN/COMMIT framing cannot span calls. The fact is observed on the client
 * rather than inferred from a package version. Only a ROLLBACK that succeeds
 * proves the session carried over; any failure means it did not, because on a
 * session-preserving client the ROLLBACK directly follows its own BEGIN.
 */
async function localExecuteSharesSession(
  client: LibsqlClient,
): Promise<boolean> {
  // A fresh client before any backend exists: its own BEGIN and ROLLBACK.
  await admitThenDispatch(ROOT_EXECUTION, "control", () =>
    client.execute("BEGIN"),
  );
  try {
    await admitThenDispatch(ROOT_EXECUTION, "control", () =>
      client.execute("ROLLBACK"),
    );
    return true;
  } catch {
    return false;
  }
}

/**
 * How a libSQL client frames transactions: raw BEGIN/COMMIT on a local client
 * whose `execute()` calls share one session, otherwise the client's own
 * `transaction()` through Drizzle's `db.transaction()`.
 */
export async function detectLibsqlTransactionMode(
  client: unknown,
): Promise<"drizzle" | "sql"> {
  if (!isLocalLibsqlClient(client)) return "drizzle";
  return (await localExecuteSharesSession(client)) ? "sql" : "drizzle";
}

/**
 * Whether `value` is a libSQL transaction handle: what `client.transaction()`
 * returns, the per-transaction handle a Drizzle libSQL transaction session
 * pins (`session.tx`) and executes every statement on. The client's own
 * statement surface plus the commit/rollback pair and the `closed` flag only
 * a transaction carries.
 */
export function isLibsqlTransaction(value: unknown): value is object {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Readonly<Record<string, unknown>>;
  return (
    typeof candidate["execute"] === "function" &&
    typeof candidate["batch"] === "function" &&
    typeof candidate["commit"] === "function" &&
    typeof candidate["rollback"] === "function" &&
    typeof candidate["closed"] === "boolean"
  );
}

/** A libSQL database client as catalog provisioning drives it. */
type ProvisioningClient<TResult> = Readonly<{
  execute: (statement: string) => Promise<TResult>;
  executeMultiple: (script: string) => Promise<unknown>;
}>;

/**
 * Refuses a libSQL transaction object: catalog provisioning runs on a
 * database client, never as a statement of a caller's transaction.
 */
function provisioningClient<TResult>(
  client: ProvisioningClient<TResult>,
): ProvisioningClient<TResult> {
  if (isLibsqlTransaction(client)) {
    throw new CompilerInvariantError(
      "libSQL catalog provisioning was handed a transaction instead of a database client.",
    );
  }
  return client;
}

/**
 * Executes one catalog-provisioning statement (a catalog read or an additive
 * column adoption) on the libSQL database client `client`, before any
 * backend or transaction exists. Returns the driver's result.
 */
export async function executeLibsqlProvisioningStatement<TResult>(
  client: ProvisioningClient<TResult>,
  statement: string,
): Promise<TResult> {
  const database = provisioningClient(client);
  return await admitThenDispatch(ROOT_EXECUTION, "effect", () =>
    database.execute(statement),
  );
}

/**
 * Runs the multi-statement catalog-provisioning script `script` on the
 * libSQL database client `client` in one round trip.
 */
export async function runLibsqlProvisioningScript(
  client: ProvisioningClient<unknown>,
  script: string,
): Promise<void> {
  const database = provisioningClient(client);
  await admitThenDispatch(ROOT_EXECUTION, "effect", () =>
    database.executeMultiple(script),
  );
}

/**
 * Whether the libSQL database client `client` accepts ORDER BY within an
 * aggregate call: runs the read-only probe statement once.
 */
export async function detectLibsqlOrderedAggregates(
  client: ProvisioningClient<unknown>,
): Promise<boolean> {
  const database = provisioningClient(client);
  try {
    await admitThenDispatch(ROOT_EXECUTION, "read", () =>
      database.execute(ORDERED_AGGREGATE_PROBE_SQL),
    );
    return true;
  } catch {
    return false;
  }
}
