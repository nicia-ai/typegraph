/**
 * The soundness of the read, scratch and control statement brands, decided
 * over a statement's SQL text. The write gateway never counts a read-,
 * scratch- or control-branded dispatch as an effect, so a brand on the wrong
 * statement hides a write: a failure after it would commit a partial write. The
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

const ADVISORY_LOCK_ARGUMENT = String.raw`(?:hashtext\(\?(?: \|\| ':' \|\| \?)?\)|\?|\d+)`;
const ADVISORY_LOCK_CALL = String.raw`pg_(?:try_)?advisory_xact_lock\(${ADVISORY_LOCK_ARGUMENT}(?:, ${ADVISORY_LOCK_ARGUMENT})?\)`;
const ISOLATION_FACT = String.raw`current_setting\('transaction_isolation'\) AS transaction_isolation`;
const SETTING_VALUE = String.raw`(?:\?|NULL|current_setting\(\?\)|quote_ident\(\?\) \|\| ', ' \|\| (?:prior\.previous|current_setting\(\?\)))`;
const SETTING_NAME = String.raw`(?:\?|'[\w.]+')`;
const SET_CONFIG_CALL = String.raw`set_config\(${SETTING_NAME}, (?:${SETTING_VALUE}|'\w+'), true\)`;
const LOCK_MODE =
  "(?:ACCESS SHARE|ROW SHARE|ROW EXCLUSIVE|SHARE UPDATE EXCLUSIVE|SHARE ROW EXCLUSIVE|SHARE|EXCLUSIVE|ACCESS EXCLUSIVE)";
// Words only: a deliberately malformed name (a failing-savepoint test) is still a savepoint statement, never a second statement.
const SAVEPOINT_NAME = String.raw`[\w$" ]+`;
const TRANSACTION_CONTROL_STATEMENT = new RegExp(
  `^(?:BEGIN(?: TRANSACTION)?(?: (?:DEFERRED|IMMEDIATE|EXCLUSIVE))?|COMMIT|ROLLBACK|SAVEPOINT ${SAVEPOINT_NAME}|RELEASE(?: SAVEPOINT)? ${SAVEPOINT_NAME}|ROLLBACK TO(?: SAVEPOINT)? ${SAVEPOINT_NAME})$`,
  "i",
);
const ADVISORY_LOCK_STATEMENT = new RegExp(
  `^SELECT ${ADVISORY_LOCK_CALL}(?: AS ${NAME}|, ${ISOLATION_FACT})?$`,
  "i",
);
const ROW_LOCK_STATEMENT = new RegExp(
  String.raw`^SELECT (?:1|[\w, ]+ FROM ${RELATION}(?: WHERE [\w ?=<>.,"()]+?)?(?: ORDER BY [\w, ]+)? FOR UPDATE(?: NOWAIT)?)$`,
  "i",
);
const TABLE_LOCK_STATEMENT = new RegExp(
  `^LOCK TABLE ${NAME}(?:, ${NAME})* IN ${LOCK_MODE} MODE(?: NOWAIT)?$`,
  "i",
);
const SET_CONFIG_STATEMENT = new RegExp(
  `^SELECT ${SET_CONFIG_CALL}(?:, ${SET_CONFIG_CALL})*$`,
  "i",
);
const SET_CONFIG_READING_PRIOR_STATEMENT = new RegExp(
  String.raw`^WITH prior AS MATERIALIZED \(SELECT current_setting\(\?, true\) AS previous\) SELECT prior\.previous, set_config\(\?, ${SETTING_VALUE}, true\) AS applied FROM prior$`,
  "i",
);
const SET_LOCAL_STATEMENT = /^SET LOCAL [\w.]+ (?:=|TO) [\w.,'? -]+$/i;
const WRITER_SLOT_STATEMENT = new RegExp(
  `^UPDATE ${RELATION} SET graph_id = graph_id WHERE 0$`,
  "i",
);
const FENCE_ROW_UPSERT_STATEMENT = new RegExp(
  String.raw`^(?:WITH "fence_lock" AS MATERIALIZED \( ?SELECT pg_advisory_xact_lock\(hashtext\(\?\), hashtext\(\?\)\) AS "lock_token" ?\) )?INSERT INTO ${RELATION} \(key, generation\) (?:VALUES \(\?, 1\)|SELECT \?, 1 FROM "fence_lock" WHERE TRUE) ON CONFLICT \(key\) DO UPDATE SET generation = (${NAME})\.generation \+ 1 RETURNING generation(?:, ${ISOLATION_FACT})?$`,
  "i",
);

/** The last component of a (possibly schema-qualified) relation name, unquoted. */
function relationName(relation: string): string {
  const parts = [...relation.matchAll(NAME_PART)].map((part) =>
    unquotedName(part[0]),
  );
  return parts.at(-1) ?? "";
}

/**
 * Whether `relation` is the table of the role `suffix` names: the bundled
 * name (`typegraph_fences`) or a custom one (`<prefix>_fences`).
 */
function isTableOfRole(relation: string, suffix: string): boolean {
  const name = relationName(relation);
  return name === suffix || name.endsWith(`_${suffix}`);
}

function isFenceRowUpsert(text: string): boolean {
  const [, target, conflictTarget] =
    FENCE_ROW_UPSERT_STATEMENT.exec(text) ?? [];
  if (target === undefined || conflictTarget === undefined) return false;
  return (
    isTableOfRole(target, "fences") &&
    relationName(conflictTarget) === relationName(target)
  );
}

function isWriterSlot(text: string): boolean {
  const target = WRITER_SLOT_STATEMENT.exec(text)?.[1];
  return target !== undefined && isTableOfRole(target, "nodes");
}

/**
 * The control statement shapes, named. A control statement changes no graph,
 * sidecar or history row, so each shape is an anchored match of the whole
 * statement: a lock, a fence-row advance (only on the fences table), a
 * savepoint statement, a session setting, or the writer slot's no-op write.
 * Anything else branded control hides an effect from the failure boundary.
 */
export const CONTROL_STATEMENT_SHAPES: readonly Readonly<{
  name: string;
  matches: (text: string) => boolean;
}>[] = [
  {
    name: "transaction control",
    matches: (text) => TRANSACTION_CONTROL_STATEMENT.test(text),
  },
  {
    name: "advisory lock",
    matches: (text) => ADVISORY_LOCK_STATEMENT.test(text),
  },
  {
    name: "row lock or health probe",
    matches: (text) => ROW_LOCK_STATEMENT.test(text),
  },
  { name: "table lock", matches: (text) => TABLE_LOCK_STATEMENT.test(text) },
  {
    name: "session setting",
    matches: (text) =>
      SET_CONFIG_STATEMENT.test(text) ||
      SET_CONFIG_READING_PRIOR_STATEMENT.test(text) ||
      SET_LOCAL_STATEMENT.test(text),
  },
  { name: "fence-row upsert", matches: isFenceRowUpsert },
  { name: "writer slot", matches: isWriterSlot },
];

/** `text` as the control shapes read it: whitespace collapsed, no trailing `;`. */
function normalizedControlText(text: string): string {
  return text.replaceAll(/\s+/g, " ").trim().replace(/\s*;$/, "");
}

/**
 * Why `text` may not carry the control brand, or `undefined` when it is
 * exactly one of {@link CONTROL_STATEMENT_SHAPES}.
 */
export function controlBrandViolation(text: string): string | undefined {
  const normalized = normalizedControlText(text);
  if (CONTROL_STATEMENT_SHAPES.some((shape) => shape.matches(normalized)))
    return undefined;
  return `it is none of the allowed control shapes (${CONTROL_STATEMENT_SHAPES.map((shape) => shape.name).join(", ")})`;
}
