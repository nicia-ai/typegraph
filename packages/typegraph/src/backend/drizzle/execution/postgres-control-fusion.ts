/**
 * THE one owner of "may a transaction-control statement TypeGraph's opener
 * sends share its submission with a statement of the opener's own?".
 *
 * PostgreSQL's simple query protocol runs a `;`-separated text in order and
 * abandons the rest at the first error, so `<check>; commit` sends one message
 * and never reaches the `commit` when the check fails: exactly the outcome of
 * sending the check, waiting for its reply and then sending the `commit`,
 * without the wait.
 *
 * The clients that qualify are those built on node-postgres's own protocol
 * connection (`pg`, `@neondatabase/serverless`), recognized by that connection
 * and never by name: they send a parameterless, unnamed statement as a simple
 * query and resolve with one result per statement. Everything else keeps its
 * separate statements:
 *
 * - postgres-js sends its transaction's `BEGIN` and `COMMIT` through a query
 *   function private to `sql.begin()`, where no text of ours can join them;
 * - PGlite does the same inside `transaction()`, and runs in process, where a
 *   statement costs no round trip;
 * - neon-http holds no transaction at all;
 * - pg's native bindings and wrappers that hide their connection give no
 *   evidence of how they send a statement.
 *
 * Drizzle issues `begin` and `commit` through the driver client it pinned, so
 * a statement joins them where that client is handed them, and nowhere else.
 */
import { hasFunctionProperty } from "./postgres-execution";

function isObject(value: unknown): value is object {
  return typeof value === "object" && value !== null;
}

/** Whether `client` sends a parameterless statement as one simple query. */
export function sendsSimpleQueries(client: object): boolean {
  if (!hasFunctionProperty(client, "query")) return false;
  const connection: unknown = Reflect.get(client, "connection");
  return (
    isObject(connection) &&
    hasFunctionProperty(connection, "query") &&
    hasFunctionProperty(connection, "parse")
  );
}

/**
 * The arguments of a client's `query` call with `rewrite` applied to its text,
 * or `undefined` when the call would not be sent as a simple query (it is
 * named, carries values, or asks for the extended protocol), where a second
 * statement in the text is an error.
 */
export function rewriteSimpleQuery(
  args: readonly unknown[],
  rewrite: (text: string) => string,
): readonly unknown[] | undefined {
  const [statement, values, ...rest] = args;
  if (Array.isArray(values) ? values.length > 0 : values !== undefined) {
    return undefined;
  }
  if (typeof statement === "string")
    return [rewrite(statement), values, ...rest];
  if (!isObject(statement)) return undefined;
  const text: unknown = Reflect.get(statement, "text");
  const ownValues: unknown = Reflect.get(statement, "values");
  if (
    typeof text !== "string" ||
    typeof Reflect.get(statement, "submit") === "function" ||
    Boolean(Reflect.get(statement, "name")) ||
    Boolean(Reflect.get(statement, "rows")) ||
    Reflect.get(statement, "queryMode") === "extended" ||
    (Array.isArray(ownValues) && ownValues.length > 0)
  ) {
    return undefined;
  }
  return [{ ...statement, text: rewrite(text) }, values, ...rest];
}
