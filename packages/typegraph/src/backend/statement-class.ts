/**
 * THE classification of a statement a Store call dispatches inside a
 * transaction session: decided where the statement is issued, once, and read
 * by the write gateway (`transaction-gateway.ts`).
 *
 * - **read**: never an effect.
 * - **control**: a lock or fence a write takes before it decides anything
 *   (the graph write fence, the writer slot, `set_config`, the `SELECT 1`
 *   health probe, `LOCK TABLE` and advisory locks, savepoint statements), and
 *   the `control` member class. It changes no graph, sidecar or history row;
 *   a fence-row advance is excluded from every no-change definition by
 *   construction. Never an effect.
 * - **effect**: everything else, including every raw statement that carries
 *   no control brand and every member no class names. Fail closed.
 *
 * Control is an ALLOWLIST. A raw statement is control only when it was
 * compiled through {@link asControlSql}, the one constructor that mints the
 * brand: a statement nobody branded is effect-bearing, so a forgotten brand
 * over-reports an effect and never hides one.
 */
import type { SqlFragment } from "../query/sql-fragment";
import { typeGraphGlobalSymbol } from "../utils/global-symbol";
import { backendMemberAccess } from "./member-access";
import { GRAPH_BACKEND_MEMBER_CLASSES } from "./member-classes";

export type StatementClass = "read" | "control" | "effect";

// Shared across package copies (ESM and CJS), like the write-intent brand: a
// statement one copy compiled is dispatched through another copy's gateway.
const CONTROL_INTENT_QUERIES: unique symbol = typeGraphGlobalSymbol(
  "control-intent-queries-v1",
);
const globalWithControlIntent = globalThis as typeof globalThis &
  Readonly<{ [CONTROL_INTENT_QUERIES]?: WeakSet<SqlFragment> }>;
const controlIntentQueries =
  globalWithControlIntent[CONTROL_INTENT_QUERIES] ??
  (() => {
    const queries = new WeakSet<SqlFragment>();
    Object.defineProperty(globalWithControlIntent, CONTROL_INTENT_QUERIES, {
      configurable: false,
      enumerable: false,
      value: queries,
      writable: false,
    });
    return queries;
  })();

/**
 * THE constructor of a control statement: brands `query`, already compiled to
 * the intent its member runs (rows through `execute`, a statement through
 * `executeStatement`), as control and returns it. Only a lock, a fence, a
 * savepoint statement or a session setting may be branded: a control
 * statement changes no graph, sidecar or history row.
 */
export function asControlSql<Query extends SqlFragment>(query: Query): Query {
  controlIntentQueries.add(query);
  return query;
}

/** Whether `query` was minted by {@link asControlSql}. */
export function hasControlIntent(query: unknown): boolean {
  return (
    typeof query === "object" &&
    query !== null &&
    controlIntentQueries.has(query as SqlFragment)
  );
}

const CONTROL_MEMBER_KEYS: ReadonlySet<PropertyKey> = new Set(
  GRAPH_BACKEND_MEMBER_CLASSES.control,
);

/**
 * The dispatches that send no statement: synchronous members that compile
 * or describe SQL and return it, by the name the gateway dispatches them as
 * (`port.member` for a nested port's function). They are reads, and no
 * liveness refusal applies to them: there is nothing to refuse, and a
 * caller expects their value synchronously.
 */
const STATEMENT_FREE_DISPATCHES: ReadonlySet<string> = new Set([
  "compileSql",
  "identityTableDdl",
  "recordedTableDdl",
  "recordedTime.source",
]);

/** Whether a dispatch of `member` sends no statement. */
export function dispatchesNoStatement(member: string): boolean {
  return STATEMENT_FREE_DISPATCHES.has(member);
}

/**
 * The class of one dispatch of backend member `member` (a nested port's
 * function is classified by the port's key) with `args`: the `control`
 * member class and a raw statement carrying the control brand are control,
 * a member whose access is read is a read, and everything else is
 * effect-bearing, a member no class names included.
 */
export function dispatchStatementClass(
  member: PropertyKey,
  args: readonly unknown[],
): StatementClass {
  if (CONTROL_MEMBER_KEYS.has(member)) return "control";
  switch (backendMemberAccess(member)) {
    case "read": {
      return "read";
    }
    case "raw": {
      return hasControlIntent(args[0]) ? "control" : "effect";
    }
    case "write":
    case undefined: {
      return "effect";
    }
  }
}
