/**
 * THE classification of a statement a Store call dispatches inside a
 * transaction session: decided where the statement is issued, once, and read
 * by the write gateway (`transaction-gateway.ts`).
 *
 * - **read**: never an effect. A member whose access is read
 *   (`member-access.ts`, the one owner of member access: `compileSql`
 *   included, which renders a fragment and sends nothing), a raw statement
 *   carrying the read brand (`asCompiledSelectSql`: one `SELECT`, no lock, no
 *   writing function), and an `executeRaw` of the exact text of a read
 *   template the query layer branded when it minted it, while the query layer
 *   is executing that template (`executeReadTemplate`).
 * - **control**: a lock or fence a write takes before it decides anything
 *   (the graph write fence, the writer slot, `set_config`, the `SELECT 1`
 *   health probe, `LOCK TABLE` and advisory locks, savepoint statements), and
 *   the `control` member class. It changes no graph, sidecar or history row;
 *   a fence-row advance is excluded from every no-change definition by
 *   construction. Never an effect.
 * - **scratch**: a write to a connection-local temporary working relation of
 *   an iterative graph operation (`asCompiledScratchRowsSql`,
 *   `asCompiledTemporaryStatementSql`). It touches no graph, sidecar or
 *   history table, so it is never an effect; like control, it is subject to
 *   the session's liveness.
 * - **effect**: everything else, including every raw statement that carries
 *   no brand and every member no class names. Fail closed.
 *
 * Every brand is an ALLOWLIST minted by one constructor. A raw statement
 * nobody branded is effect-bearing, so a forgotten brand over-reports an
 * effect and never hides one. A write brand (`asCompiledWriteStatementSql`)
 * outranks the read and scratch brands; only control outranks it (the writer
 * slot is a write-branded control statement).
 */
import type { SqlFragment } from "../query/sql-fragment";
import {
  announceStatementBrand,
  hasReadIntent,
  hasScratchIntent,
  hasWriteIntent,
  isReadTemplateText,
} from "../query/sql-intent";
import { typeGraphGlobalSymbol } from "../utils/global-symbol";
import { backendMemberAccess } from "./member-access";
import { GRAPH_BACKEND_MEMBER_CLASSES } from "./member-classes";

export type StatementClass = "read" | "control" | "scratch" | "effect";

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
  announceStatementBrand({ brand: "control", statement: query });
  return query;
}

/** Whether `query` was minted by {@link asControlSql}. */
function hasControlIntent(query: unknown): boolean {
  return (
    typeof query === "object" &&
    query !== null &&
    controlIntentQueries.has(query as SqlFragment)
  );
}

const CONTROL_MEMBER_KEYS: ReadonlySet<PropertyKey> = new Set(
  GRAPH_BACKEND_MEMBER_CLASSES.control,
);

/** The class of a raw statement (a fragment, or `executeRaw`'s SQL text) by its brand. */
function rawStatementClass(statement: unknown): StatementClass {
  if (hasControlIntent(statement)) return "control";
  if (hasWriteIntent(statement)) return "effect";
  if (hasScratchIntent(statement)) return "scratch";
  if (hasReadIntent(statement) || isReadTemplateText(statement)) return "read";
  return "effect";
}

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
 * member class is control, a member whose access is read is a read, a raw
 * statement is classified by its brand ({@link rawStatementClass}), and
 * everything else is effect-bearing, a member no class names included.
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
      return rawStatementClass(args[0]);
    }
    case "write":
    case undefined: {
      return "effect";
    }
  }
}
