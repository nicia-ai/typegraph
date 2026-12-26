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
import { type AnyPgDatabase, hasFunctionProperty } from "./postgres-execution";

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
 * statement in the text is an error, or when `rewrite` declines the text.
 */
export function rewriteSimpleQuery(
  args: readonly unknown[],
  rewrite: (text: string) => string | undefined,
): readonly unknown[] | undefined {
  const [statement, values, ...rest] = args;
  if (Array.isArray(values) ? values.length > 0 : values !== undefined) {
    return undefined;
  }
  if (typeof statement === "string") {
    const rewritten = rewrite(statement);
    return rewritten === undefined ? undefined : [rewritten, values, ...rest];
  }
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
  const rewritten = rewrite(text);
  return rewritten === undefined ? undefined : (
      [{ ...statement, text: rewritten }, values, ...rest]
    );
}

type DrizzleSessionCarrier = Readonly<{ session?: unknown }>;

const BEGIN_STATEMENT = /^\s*begin\b[^;]*$/i;

/**
 * `db` as the opener of ONE transaction whose `begin` also sends `statement`:
 * a view over the same Drizzle database, session and pool, whose next checkout
 * adds `statement` to the first text the connection is handed. `onSent` runs
 * when it was added, in the turn it is handed to the driver.
 *
 * Returns `db` itself when it is not a pool of {@link sendsSimpleQueries}
 * clients, and never calls `onSent` when the checked-out client does not
 * qualify: the caller then sends `statement` on its own. Only a pool
 * qualifies, because Drizzle binds a transaction over one to a session of its
 * own; over a single client the transaction IS the root session.
 */
export function withStatementInBegin(
  db: AnyPgDatabase,
  statement: string,
  onSent: () => void,
): AnyPgDatabase {
  const session = (db as unknown as DrizzleSessionCarrier).session;
  if (!isObject(session)) return db;
  const pool: unknown = Reflect.get(session, "client");
  if (
    !isObject(pool) ||
    !hasFunctionProperty(pool, "connect") ||
    typeof Reflect.get(pool, "totalCount") !== "number"
  ) {
    return db;
  }
  const connect = pool.connect;
  const poolView = Object.create(pool, {
    connect: {
      value: async (): Promise<unknown> => {
        const client: unknown = await Reflect.apply(connect, pool, []);
        if (isObject(client)) addToFirstBegin(client, statement, onSent);
        return client;
      },
    },
  }) as object;
  const sessionView = Object.create(session, {
    client: { value: poolView, writable: true },
  }) as object;
  return Object.create(db, {
    session: { value: sessionView },
  }) as AnyPgDatabase;
}

/**
 * Shadows `client.query` until it is handed its first statement, which is the
 * `begin` of the transaction the client was checked out for, and puts the
 * member back exactly as it was before sending it.
 */
function addToFirstBegin(
  client: object,
  statement: string,
  onSent: () => void,
): void {
  if (!sendsSimpleQueries(client)) return;
  const inherited = Reflect.get(client, "query") as (
    ...args: unknown[]
  ) => unknown;
  const previous = Reflect.getOwnPropertyDescriptor(client, "query");
  function restore(): void {
    if (previous === undefined) Reflect.deleteProperty(client, "query");
    else Reflect.defineProperty(client, "query", previous);
  }
  function begin(this: unknown, ...args: unknown[]): unknown {
    restore();
    const sent = rewriteSimpleQuery(args, (text) =>
      BEGIN_STATEMENT.test(text) ? `${text}; ${statement}` : undefined,
    );
    if (sent !== undefined) onSent();
    return Reflect.apply(inherited, this, sent ?? args);
  }
  const shadowed = Reflect.defineProperty(client, "query", {
    configurable: true,
    enumerable: false,
    writable: true,
    value: begin,
  });
  // A wrapper that answers `query` itself never calls the shadow: leave
  // nothing behind on the client for a later transaction to run into.
  if (shadowed && Reflect.get(client, "query") !== begin) restore();
}
