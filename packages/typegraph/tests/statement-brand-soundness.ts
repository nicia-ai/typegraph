/**
 * The soundness of the read and scratch statement brands, decided over a
 * statement's SQL text. The write gateway never counts a read- or
 * scratch-branded dispatch as an effect, so a brand on the wrong statement
 * hides a write: a failure after it would commit a partial write. The
 * test-time ratchet (`gateway-ratchet.setup.ts`) holds every statement the
 * suite brands to these predicates; production never parses SQL.
 */
import type { SqlFragment } from "../src/query/sql-fragment";
import { SCRATCH_RELATION_PREFIX } from "../src/query/sql-intent";

/**
 * The statement's SQL text: the fragment's text and identifiers, every bound
 * value a `?`. Bound values never carry SQL, and the text is the same under
 * every dialect's placeholder convention.
 */
export function brandedStatementText(statement: SqlFragment | string): string {
  if (typeof statement === "string") return statement;
  return statement.chunks
    .map((chunk) => {
      switch (chunk.kind) {
        case "text": {
          return chunk.value;
        }
        case "identifier": {
          return `"${chunk.value.replaceAll('"', '""')}"`;
        }
        case "parameter":
        case "placeholder": {
          return "?";
        }
      }
    })
    .join("");
}

const LINE_COMMENT = /--[^\n]*/g;
const BLOCK_COMMENT = /\/\*[\s\S]*?\*\//g;
const STRING_LITERAL = /'(?:[^']|'')*'/g;
const QUOTED_IDENTIFIER = /"(?:[^"]|"")*"/g;

/** `text` without comments and string literals: only SQL syntax and names remain. */
function withoutCommentsAndLiterals(text: string): string {
  return text
    .replaceAll(BLOCK_COMMENT, " ")
    .replaceAll(LINE_COMMENT, " ")
    .replaceAll(STRING_LITERAL, "''");
}

/** Functions that write, take a lock or allocate a transaction id. */
const WRITING_OR_LOCKING_FUNCTION =
  /\b(pg_advisory\w*|pg_try_advisory\w*|nextval|setval|set_config|lo_\w+|pg_notify|txid_current|pg_current_xact_id|dblink\w*)\s*\(/i;

/** Row locks a `SELECT` can take. */
const LOCKING_CLAUSE =
  /\bFOR\s+(NO\s+KEY\s+UPDATE|KEY\s+SHARE|UPDATE|SHARE)\b/i;

/** Every keyword that starts or embeds a statement other than a read. */
const NON_READ_KEYWORD =
  /\b(INSERT|UPDATE|DELETE|MERGE|UPSERT|INTO|CREATE|DROP|ALTER|TRUNCATE|GRANT|REVOKE|VACUUM|ANALYZE|REINDEX|ATTACH|DETACH|PRAGMA|COPY|CALL|LOCK|SAVEPOINT|RELEASE|ROLLBACK|COMMIT|BEGIN|LISTEN|NOTIFY|REFRESH)\b/i;

/**
 * Why `text` may not carry the read brand, or `undefined` when it is one
 * `SELECT` (or `WITH … SELECT`, or a parenthesized compound of them) with no
 * data-modifying statement anywhere, CTEs included, no locking clause, and no
 * call to a writing or locking function.
 */
export function readBrandViolation(text: string): string | undefined {
  const syntax = withoutCommentsAndLiterals(text).replaceAll(
    QUOTED_IDENTIFIER,
    '""',
  );
  const leading = /^[\s(]*([A-Za-z]+)/.exec(syntax)?.[1]?.toUpperCase();
  if (leading !== "SELECT" && leading !== "WITH")
    return `it starts with ${leading ?? "nothing"}, not SELECT or WITH`;
  if (/;\s*\S/.test(syntax)) return "it holds more than one statement";
  const nonRead = NON_READ_KEYWORD.exec(syntax);
  if (nonRead !== null) return `it contains ${nonRead[1]?.toUpperCase()}`;
  const locking = LOCKING_CLAUSE.exec(syntax);
  if (locking !== null) return `it takes a row lock (FOR ${locking[1]})`;
  const writing = WRITING_OR_LOCKING_FUNCTION.exec(syntax);
  if (writing !== null) return `it calls ${writing[1]}()`;
  return undefined;
}

const NAME = String.raw`(?:"(?:[^"]|"")+"|[A-Za-z_][\w$]*)`;
const RELATION = String.raw`(${NAME}(?:\.${NAME})?)`;
const IF_EXISTS = String.raw`(?:IF\s+(?:NOT\s+)?EXISTS\s+)?`;

/**
 * Every clause that names the relation a statement writes, by the keyword
 * that opens it. `UPDATE` after `DO` (an upsert's conflict arm) writes the
 * `INSERT`'s own target and names none.
 */
const WRITE_TARGETS: Readonly<Record<string, RegExp>> = {
  INSERT: new RegExp(
    String.raw`^INSERT\s+(?:OR\s+[A-Za-z]+\s+)?INTO\s+${RELATION}`,
    "i",
  ),
  UPDATE: new RegExp(String.raw`^UPDATE\s+(?!SET\b)${RELATION}`, "i"),
  DELETE: new RegExp(String.raw`^DELETE\s+FROM\s+${RELATION}`, "i"),
  MERGE: new RegExp(String.raw`^MERGE\s+INTO\s+${RELATION}`, "i"),
  CREATE: new RegExp(
    String.raw`^CREATE\s+(?:(?:TEMP|TEMPORARY)\s+TABLE\s+${IF_EXISTS}${RELATION}|(?:UNIQUE\s+)?INDEX\s+${IF_EXISTS}${RELATION}\s+ON\s+${RELATION})`,
    "i",
  ),
  DROP: new RegExp(
    String.raw`^DROP\s+(?:TABLE|INDEX)\s+${IF_EXISTS}${RELATION}`,
    "i",
  ),
  ALTER: new RegExp(String.raw`^ALTER\s+TABLE\s+${IF_EXISTS}${RELATION}`, "i"),
  TRUNCATE: new RegExp(String.raw`^TRUNCATE\s+(?:TABLE\s+)?${RELATION}`, "i"),
  ANALYZE: new RegExp(String.raw`^ANALYZE\s+${RELATION}`, "i"),
};

const WRITE_KEYWORD =
  /\b(INSERT|UPDATE|DELETE|MERGE|CREATE|DROP|ALTER|TRUNCATE|ANALYZE|REPLACE\s+INTO|COPY|LOCK|VACUUM|REINDEX|GRANT|REVOKE|PRAGMA)\b/gi;

const NAME_PART = new RegExp(NAME, "g");

/** The schemas a connection-local relation may be qualified with. */
const TEMPORARY_SCHEMAS: ReadonlySet<string> = new Set(["temp", "pg_temp"]);

function unquotedName(name: string): string {
  return name.startsWith('"') ?
      name.slice(1, -1).replaceAll('""', '"')
    : name.toLowerCase();
}

function isScratchRelation(relation: string): boolean {
  const parts = [...relation.matchAll(NAME_PART)].map((part) =>
    unquotedName(part[0]),
  );
  const [schemaOrName, name] = parts;
  if (name !== undefined && !TEMPORARY_SCHEMAS.has(schemaOrName ?? ""))
    return false;
  return (name ?? schemaOrName ?? "").startsWith(SCRATCH_RELATION_PREFIX);
}

/**
 * Why `text` may not carry the scratch brand, or `undefined` when every
 * relation it writes (inserts into, updates, deletes from, creates, indexes,
 * drops, alters, truncates or analyzes) is a connection-local working relation
 * of an iterative graph operation, named under
 * {@link SCRATCH_RELATION_PREFIX}; when it creates a table, the table
 * is `TEMP`; when it writes at all, it names its target; and it takes no row
 * lock and calls no writing or locking function.
 */
export function scratchBrandViolation(text: string): string | undefined {
  const syntax = withoutCommentsAndLiterals(text);
  let writes = 0;
  for (const keyword of syntax.matchAll(WRITE_KEYWORD)) {
    const word = keyword[1]?.toUpperCase().split(/\s+/)[0] ?? "";
    const at = keyword.index;
    if (word === "UPDATE") {
      const before = syntax.slice(0, at);
      if (/\bDO\s*$/i.test(before)) continue;
      if (/\bFOR\s+(NO\s+KEY\s+)?$/i.test(before))
        return "it takes a row lock (FOR UPDATE)";
    }
    const pattern = WRITE_TARGETS[word];
    const target = pattern?.exec(syntax.slice(at));
    if (target === undefined || target === null)
      return `it writes through ${word} without a recognizable scratch target`;
    // An unmatched alternative's group is undefined at runtime; an index's
    // own name is the first relation of `CREATE INDEX … ON …`.
    const relations = (target.slice(1) as (string | undefined)[]).filter(
      (relation): relation is string => relation !== undefined,
    );
    for (const relation of relations) {
      if (!isScratchRelation(relation))
        return `it writes ${relation}, which is not a working relation (${SCRATCH_RELATION_PREFIX}*)`;
    }
    writes += 1;
  }
  if (writes === 0) return "it writes no relation";
  if (LOCKING_CLAUSE.test(syntax)) return "it takes a row lock";
  const writing = WRITING_OR_LOCKING_FUNCTION.exec(syntax);
  if (writing !== null) return `it calls ${writing[1]}()`;
  return undefined;
}
