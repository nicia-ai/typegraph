/**
 * Reads `timestamptz` columns as canonical text on node-postgres and the
 * clients that follow its interface.
 *
 * The driver's own parser turns the text PostgreSQL sends into a `Date`, which
 * every row consumer needs back as text. Going through `Date` costs several
 * times what the rest of a row does.
 */
import { utcDatabaseTimestampText } from "../../../utils/date";

const TIMESTAMPTZ_OID = 1184;

type GetTypeParser = (
  oid: number,
  format?: string,
) => (value: string) => unknown;

/** The `types` of a node-postgres query. */
export type PostgresTypeParsers = Readonly<{ getTypeParser: GetTypeParser }>;

type PoolEvents = Readonly<{
  once: (event: "acquire", listener: (client: unknown) => void) => unknown;
}>;

/** Reads the parsers for the next query; `undefined` while none are known. */
type TypeParserReader = () => PostgresTypeParsers | undefined;

/** One reader per pool, so its many wrappers share one listener. */
const readersByPool = new WeakMap<object, TypeParserReader>();

/**
 * Reads the parsers for each query on `client`: its own, except that
 * `timestamptz` text in UTC becomes canonical text. Text of any other form
 * goes to the client's own parser, so the instant read is the one it reads.
 * `undefined` for a client that has no type parsers.
 *
 * A pool does not say which parsers its clients use, so its first query runs
 * without these and the client it borrowed answers for the pool.
 */
export function timestampTextParsers(
  client: object,
): TypeParserReader | undefined {
  if (isTypeParserSource(client)) {
    const parsers = withTimestampText(client);
    return () => parsers;
  }
  if (!isPoolWithEvents(client)) return undefined;
  const known = readersByPool.get(client);
  if (known !== undefined) return known;
  let parsers: PostgresTypeParsers | undefined;
  client.once("acquire", (acquired) => {
    if (isTypeParserSource(acquired)) parsers = withTimestampText(acquired);
  });
  const reader = () => parsers;
  readersByPool.set(client, reader);
  return reader;
}

function withTimestampText(client: PostgresTypeParsers): PostgresTypeParsers {
  return {
    getTypeParser(oid, format) {
      const parse = client.getTypeParser(oid, format);
      if (oid !== TIMESTAMPTZ_OID || format === "binary") return parse;
      return (value) => utcDatabaseTimestampText(value) ?? parse(value);
    },
  };
}

function isTypeParserSource(client: unknown): client is PostgresTypeParsers {
  return (
    typeof client === "object" &&
    client !== null &&
    "getTypeParser" in client &&
    typeof client.getTypeParser === "function"
  );
}

function isPoolWithEvents(client: object): client is PoolEvents {
  return (
    "connect" in client &&
    typeof client.connect === "function" &&
    "once" in client &&
    typeof client.once === "function"
  );
}
