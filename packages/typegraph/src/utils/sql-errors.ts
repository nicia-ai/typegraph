/**
 * Cross-dialect detection of "this relation does not exist yet" errors.
 *
 * Shared so the schema bootstrap (`loadActiveSchemaWithBootstrap`) and
 * the durable contribution-materialization gate (#135) agree on what a
 * missing-table failure looks like, and — critically — so neither one
 * swallows a genuine system fault (connection/permission/driver error)
 * as a benign "not bootstrapped yet".
 *
 * Detection walks the error's `cause` chain because Drizzle (>= the
 * `DrizzleQueryError` era, drizzle-orm ≥ 0.36) wraps every failure from a
 * query-builder call (`db.select()`, `db.insert()`, …): the wrapper's
 * `.message` becomes the failed query text and the real driver error —
 * which carries both the missing-relation text and the SQLSTATE — is
 * preserved on `.cause`. node-postgres / postgres-js nest the pg error
 * one link deep; better-sqlite3 throws it unwrapped; raw `client.query()`
 * fast paths surface it directly. Walking the chain makes the check
 * wrapper- and driver-agnostic instead of only matching the outermost
 * `.message`, which on Postgres is just the SQL string.
 */

import { gateEvidenceSource } from "../backend/native-transaction-registry";
import { ConfigurationError } from "../errors";
import { typeGraphGlobalSymbol } from "./global-symbol";

const SQLITE_MISSING_TABLE_PATTERN = "no such table";
const SQLITE_GENERIC_ERROR_CODE = "SQLITE_ERROR";
const SQLITE_GENERIC_ERROR_EXTENDED_CODE = 1;
const SQLITE_NOT_AUTHORIZED_CODE = "SQLITE_AUTH";

/**
 * SQLite's EXTENDED result code for "this read transaction cannot become a
 * write transaction": the connection began a DEFERRED transaction, took a read
 * snapshot, and another connection has committed since. SQLite refuses the
 * upgrade because honoring it would let the writer act on a stale view; the
 * only recovery is `ROLLBACK` and a fresh transaction (SQLite's own rule — the
 * failure is not retryable in place).
 *
 * It is the one code that names the DEFERRED frame itself. A transaction opened
 * `BEGIN IMMEDIATE` holds the writer slot from the start and can never produce
 * it, and plain `SQLITE_BUSY` says something else entirely ("another writer
 * holds the slot right now"), so this code alone can be attributed to how the
 * transaction was begun. The numeric spelling is accepted for libSQL, which
 * surfaces only `rawCode`/`extendedCode` over a remote connection.
 */
const SQLITE_STALE_SNAPSHOT_CODE = "SQLITE_BUSY_SNAPSHOT";
const SQLITE_STALE_SNAPSHOT_EXTENDED_CODE = 517;

/** Base result codes `SQLITE_BUSY` and `SQLITE_LOCKED`, the low byte of their extended forms. */
const SQLITE_WRITER_SLOT_BUSY_BASE_CODES: ReadonlySet<number> = new Set([5, 6]);

/** A SQLite writer-slot wait failure, excluding stale DEFERRED snapshots. */
export function isSqliteWriterSlotBusy(error: unknown): boolean {
  if (isSqliteStaleSnapshotError(error)) return false;
  for (const link of errorChain(error)) {
    if (!canReadProperty(link)) continue;
    const code: unknown = Reflect.get(link, "code");
    if (code === "SQLITE_BUSY" || code === "SQLITE_LOCKED") return true;
    const isBusy = SQLITE_EXTENDED_CODE_FIELDS.some((field) => {
      const value: unknown = Reflect.get(link, field);
      return (
        typeof value === "number" &&
        value > 0 &&
        SQLITE_WRITER_SLOT_BUSY_BASE_CODES.has(value & 0xff)
      );
    });
    if (isBusy) return true;
  }
  return false;
}
const DRIZZLE_QUERY_ERROR_PREFIX = "Failed query:";
const POSTGRES_UNDEFINED_RELATION_PATTERN =
  /\b(?:relation|table)\s+"[^"]+"\s+does not exist\b/i;

/**
 * SQLSTATE for PostgreSQL `undefined_table`. Preferred over the
 * human-readable message: it is locale-independent (the "... does not
 * exist" text is translated under a non-English `lc_messages`) and is
 * preserved on the underlying driver error even when Drizzle overwrites
 * `.message` with the query text.
 */
const POSTGRES_UNDEFINED_TABLE_CODE = "42P01";
const POSTGRES_UNIQUE_VIOLATION_CODE = "23505";
const POSTGRES_NOT_NULL_VIOLATION_CODE = "23502";

/** Private input to the PostgreSQL edge prelock assertion. */
export const ENDPOINT_LOCK_REFUSAL = "typegraph_missing_batch_endpoint_v1";

/** Match the rejected input on the same driver error as invalid_text_representation.
 * A query wrapper may quote the entire SQL, including the sentinel, even on
 * unrelated failures. Do not match translated prose or the SQL alone. */
export function isEndpointLockRefusal(error: unknown): boolean {
  for (const link of errorChain(error)) {
    if (
      canReadProperty(link) &&
      Reflect.get(link, "code") === "22P02" &&
      messageProperty(link)?.includes(ENDPOINT_LOCK_REFUSAL) === true
    )
      return true;
  }
  return false;
}

const POSTGRES_FAILED_TRANSACTION_CODE = "25P02";

/** A later statement was refused because an earlier PostgreSQL statement failed. */
export function isPostgresFailedTransactionError(error: unknown): boolean {
  for (const link of errorChain(error)) {
    if (
      canReadProperty(link) &&
      Reflect.get(link, "code") === POSTGRES_FAILED_TRANSACTION_CODE
    )
      return true;
  }
  return false;
}

/**
 * SQLSTATEs a racing IDEMPOTENT DDL statement loses with — the ones that mean
 * "another session is committing the very thing this statement asks for", not
 * "this statement is wrong".
 *
 * PostgreSQL's `IF NOT EXISTS` is not a concurrency primitive: the existence
 * check cannot see another session's uncommitted catalog rows, so the loser
 * waits for the winner and is then handed the conflict the winner's commit
 * produced — `unique_violation` (23505) from `pg_type`/`pg_class` for a racing
 * CREATE, `duplicate_column` (42701) for a racing `ALTER TABLE ... ADD COLUMN
 * IF NOT EXISTS`, and `duplicate_object` (42710) for a racing named constraint.
 * Retrying once after that wait observes the committed object and succeeds; a
 * failure the retry cannot clear stays loud.
 */
const POSTGRES_CONCURRENT_DDL_RACE_SQL_STATES = [
  POSTGRES_UNIQUE_VIOLATION_CODE,
  "42701",
  "42710",
] as const;

/**
 * The one concurrent-DDL race PostgreSQL reports with no SQLSTATE of its own:
 * `heap_update` losing a catalog row to a concurrent updater raises
 * `elog(ERROR, "tuple concurrently updated")`, which carries the catch-all
 * `internal_error` (XX000).
 *
 * XX000 alone is far too broad to retry on — it covers genuine server faults —
 * so this shape is identified by SQLSTATE AND message together. Matching the
 * message is sound here specifically because `elog` emits it through
 * `errmsg_internal`, which is NOT run through gettext: unlike an `ereport`
 * message, it reads identically under every `lc_messages`.
 */
const POSTGRES_INTERNAL_ERROR_CODE = "XX000";
const POSTGRES_CONCURRENT_TUPLE_UPDATE_MESSAGE = "tuple concurrently updated";

/**
 * PostgreSQL failures that mean a temporary table cannot be created here:
 * `read_only_sql_transaction` (a replica or otherwise read-only execution
 * context) and `insufficient_privilege` (a role without the database `TEMP`
 * privilege).
 */
const POSTGRES_TEMPORARY_TABLE_UNAVAILABLE_SQL_STATES = [
  "25006",
  "42501",
] as const;

/**
 * PostgreSQL failures that mean the read-write transaction hosting temporary
 * tables cannot even start. A standby rejects the read-write access mode in
 * the `BEGIN` itself with `feature_not_supported` ("cannot set transaction
 * read-write mode during recovery"), so the failure never reaches a
 * `CREATE TEMP TABLE`; a session pinned read-only by a proxy or by
 * `default_transaction_read_only` reports `read_only_sql_transaction`.
 */
const POSTGRES_READ_WRITE_REFUSED_SQL_STATES = ["0A000", "25006"] as const;

export type PostgresTemporaryTableUnavailableSqlState =
  (typeof POSTGRES_TEMPORARY_TABLE_UNAVAILABLE_SQL_STATES)[number];

export type PostgresReadWriteRefusedSqlState =
  (typeof POSTGRES_READ_WRITE_REFUSED_SQL_STATES)[number];

/**
 * Yields an error and each error reachable by following `.cause`,
 * outermost first. `seen` guards the pathological cyclic-cause case so a
 * self-referential chain can't spin forever.
 *
 * The walk intentionally follows `.cause` through *non-`Error`* links, not just
 * `Error` instances: postgres-js surfaces its driver error as a plain object
 * (message + SQLSTATE `code`) on a Drizzle wrapper's `.cause`, so stopping at
 * the first non-`Error` link would miss it (see the postgres-js test). A plain
 * object is classified by its locale-independent SQLSTATE alone
 * ({@link isPostgresUndefinedTable}); the looser SQLite message substring is
 * consulted only for `Error` instances and raw strings
 * ({@link missingTableMessage}), so an unrelated object in a cause chain that
 * merely mentions one of those phrases is not mistaken for a missing table.
 */
export function* errorChain(error: unknown): Generator<unknown, void, void> {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current !== undefined && current !== null && !seen.has(current)) {
    seen.add(current);
    yield current;
    current =
      canReadProperty(current) ? Reflect.get(current, "cause") : undefined;
  }
}

function canReadProperty(value: unknown): value is object {
  return (
    (typeof value === "object" && value !== null) || typeof value === "function"
  );
}

/**
 * Whether a single chain link is a PostgreSQL `undefined_table` failure,
 * identified by its SQLSTATE rather than a message substring.
 */
function isPostgresUndefinedTable(link: unknown): boolean {
  return (
    canReadProperty(link) &&
    Reflect.get(link, "code") === POSTGRES_UNDEFINED_TABLE_CODE
  );
}

function messageProperty(link: unknown): string | undefined {
  if (typeof link === "string") return link;
  if (link instanceof Error) return link.message;
  const message =
    canReadProperty(link) ?
      (Reflect.get(link, "message") as unknown)
    : undefined;
  return typeof message === "string" ? message : undefined;
}

function errorMessage(link: unknown): string {
  return messageProperty(link) ?? String(link);
}

/**
 * The message a SQLite missing-table substring match may be tested against — but
 * only for `Error` instances and raw `string` links, never an arbitrary plain
 * object.
 *
 * Generic "does not exist" is deliberately not substring-matched: PostgreSQL uses
 * that phrase for undefined columns, functions, types, and relations. PostgreSQL
 * missing tables are classified by SQLSTATE 42P01 when available, or by the
 * narrower driver-message shape `relation/table "..." does not exist` when a
 * bring-your-own driver omits SQLSTATE. SQLite does not expose a portable
 * SQLSTATE here, so the narrow "no such table" engine message is still accepted.
 */
function missingTableMessage(link: unknown): string | undefined {
  return typeof link === "string" || link instanceof Error ?
      messageProperty(link)
    : undefined;
}

function sqliteErrorCode(link: unknown): unknown {
  if (!canReadProperty(link)) return undefined;
  return Reflect.get(link, "code");
}

/**
 * Whether the link carries a SQLite result code in either spelling a driver
 * reports it: better-sqlite3's symbolic `code`, libSQL's numeric
 * `rawCode`/`extendedCode`, or the numeric `errcode` of the `node:sqlite` API
 * that DoltLite follows.
 */
function hasSqliteResultCode(
  link: object,
  symbolic: string,
  extended: number,
): boolean {
  if (Reflect.get(link, "code") === symbolic) return true;
  return SQLITE_EXTENDED_CODE_FIELDS.some(
    (field) => Reflect.get(link, field) === extended,
  );
}

/** Whether the link carries the generic `SQLITE_ERROR` in either spelling. */
function hasSqliteGenericError(link: object): boolean {
  return hasSqliteResultCode(
    link,
    SQLITE_GENERIC_ERROR_CODE,
    SQLITE_GENERIC_ERROR_EXTENDED_CODE,
  );
}

/**
 * SQLite driver messages normalized independently of transport decoration.
 * Native SQLite usually returns the engine text alone, while libSQL prefixes
 * that same text with its symbolic result code. Classifiers compare the
 * canonical engine message so every SQLite error shape has one owner.
 */
function sqliteErrorMessage(link: unknown): string | undefined {
  const message = messageProperty(link);
  const code = sqliteErrorCode(link);
  if (
    typeof message === "string" &&
    typeof code === "string" &&
    code.startsWith("SQLITE_") &&
    message.startsWith(`${code}: `)
  ) {
    return message.slice(code.length + 2);
  }
  return message;
}

/**
 * Cloudflare D1 / Durable Objects may surface a missing-table failure as the
 * generic SQLite code with no detail. Accept the bare marker, but do not
 * substring-match detailed `SQLITE_ERROR: ...` failures: those include syntax
 * errors and bind-limit faults that must stay loud.
 */
function isBareSqliteErrorMarker(link: unknown): boolean {
  const message = sqliteErrorMessage(link);
  if (message === SQLITE_GENERIC_ERROR_CODE) return true;
  if (sqliteErrorCode(link) !== SQLITE_GENERIC_ERROR_CODE) return false;
  return (
    message === undefined ||
    message === SQLITE_GENERIC_ERROR_CODE ||
    message.includes(SQLITE_MISSING_TABLE_PATTERN)
  );
}

function isPostgresUndefinedRelationMessage(link: unknown): boolean {
  const message = errorMessage(link);
  if (message.startsWith(DRIZZLE_QUERY_ERROR_PREFIX)) return false;
  return POSTGRES_UNDEFINED_RELATION_PATTERN.test(message);
}

/**
 * Whether any link in the cause chain is a PostgreSQL "insufficient
 * resources" failure (SQLSTATE class 53: disk_full, out_of_memory,
 * configuration_limit_exceeded, ...). Parallel index builds surface
 * shared-memory exhaustion this way (53100 from dsm_impl_posix on hosts
 * with a small /dev/shm); callers retry such work with parallelism
 * disabled. Identified by the locale-independent 5-character SQLSTATE
 * prefix only — never by message text.
 */
export function isInsufficientResourcesError(error: unknown): boolean {
  for (const link of errorChain(error)) {
    if (!canReadProperty(link)) continue;
    const code: unknown = Reflect.get(link, "code");
    if (typeof code === "string" && code.length === 5 && code.startsWith("53"))
      return true;
  }
  return false;
}

export function isMissingTableError(error: unknown): boolean {
  // SQLSTATE 42P01 is locale-independent and structural, so it is honored on
  // *every* link — including a plain driver-error object reached only by walking
  // through a non-`Error` `.cause` (postgres-js).
  //
  // The SQLite message substring is honored only while every prior link in the
  // chain was an `Error` (or the top-level string) — the reach of the
  // pre-broadening walk, which stopped at the first non-`Error` `.cause`.
  let everyPriorLinkWasError = true;
  for (const link of errorChain(error)) {
    if (isPostgresUndefinedTable(link)) return true;
    if (isPostgresUndefinedRelationMessage(link)) return true;
    if (isBareSqliteErrorMarker(link)) return true;
    if (everyPriorLinkWasError) {
      const message = missingTableMessage(link);
      if (message?.includes(SQLITE_MISSING_TABLE_PATTERN) === true) {
        return true;
      }
    }
    if (!(link instanceof Error)) everyPriorLinkWasError = false;
  }
  return false;
}

/** Whether one chain link is the un-coded `tuple concurrently updated` race. */
function isPostgresConcurrentTupleUpdate(link: unknown): boolean {
  if (!canReadProperty(link)) return false;
  if (Reflect.get(link, "code") !== POSTGRES_INTERNAL_ERROR_CODE) return false;
  return (
    messageProperty(link)?.includes(
      POSTGRES_CONCURRENT_TUPLE_UPDATE_MESSAGE,
    ) === true
  );
}

/**
 * Whether PostgreSQL refused an IDEMPOTENT DDL statement because another
 * session was concurrently committing the same catalog change — the single
 * owner of "this DDL lost a race and is worth one retry".
 *
 * Every idempotent-DDL site in the codebase classifies through this one
 * function: the Postgres backend's `executeConcurrentCreateDdl` (bootstrap
 * tables, contribution materialization, identity relations, the index
 * materialization table and its additive columns) and the identity
 * schema-transition retry. A second copy of the predicate would drift the
 * moment one site learned about a new race SQLSTATE — as `ALTER TABLE ... ADD
 * COLUMN IF NOT EXISTS` (42701) did (#445).
 *
 * Pass the generated statement when retrying a relation creation. PostgreSQL
 * can report duplicate_table (42P07) if the winner commits between the initial
 * existence check and heap_create_with_catalog. The same code inside an
 * extension script can denote a conflicting object that the outer statement's
 * IF NOT EXISTS does not guard.
 *
 * Callers MUST use it only around DDL that is a no-op when the object already
 * exists. On any other statement 23505/42701 are real defects, and retrying
 * them would hide a duplicate write.
 */
export function isPostgresConcurrentDdlRaceError(
  error: unknown,
  generatedDdl?: string,
): boolean {
  for (const link of errorChain(error)) {
    if (!canReadProperty(link)) continue;
    const code: unknown = Reflect.get(link, "code");
    if (isSqlStateIn(code, POSTGRES_CONCURRENT_DDL_RACE_SQL_STATES))
      return true;
    if (
      code === "42P07" &&
      generatedDdl !== undefined &&
      /^CREATE (?:TABLE|(?:UNIQUE )?INDEX) IF NOT EXISTS /u.test(generatedDdl)
    ) {
      return true;
    }
    if (isPostgresConcurrentTupleUpdate(link)) return true;
  }
  return false;
}

/**
 * The PostgreSQL error fields naming the violated constraint and its relation.
 * Both spellings are read because the drivers disagree: node-postgres and
 * PGlite expose the protocol fields as `constraint` / `table`, while
 * postgres-js exposes them as `constraint_name` / `table_name`. Reading only
 * one spelling would silently classify nothing on the other driver.
 */
const POSTGRES_CONSTRAINT_FIELDS = ["constraint", "constraint_name"] as const;
const POSTGRES_RELATION_FIELDS = ["table", "table_name"] as const;
const POSTGRES_COLUMN_FIELDS = ["column", "column_name"] as const;

/**
 * SQLite's EXTENDED result code for a primary-key duplicate, in both spellings a
 * driver reports it: the symbolic name (better-sqlite3 `code`, and the
 * `SqliteError` the libSQL client nests on its own error's `.cause`) and the
 * numeric value (libSQL `rawCode` / `extendedCode`, the only form a remote
 * connection surfaces).
 *
 * The extended code — not the base `SQLITE_CONSTRAINT` — is what makes the
 * classification possible at all: SQLite distinguishes a PRIMARY KEY duplicate
 * (1555) from any other unique-index duplicate (`SQLITE_CONSTRAINT_UNIQUE`,
 * 2067) in the code itself, so nothing has to read the message, which names the
 * columns rather than the constraint.
 */
const SQLITE_PRIMARY_KEY_VIOLATION_CODE = "SQLITE_CONSTRAINT_PRIMARYKEY";
const SQLITE_PRIMARY_KEY_VIOLATION_EXTENDED_CODE = 1555;
const SQLITE_UNIQUE_VIOLATION_CODE = "SQLITE_CONSTRAINT_UNIQUE";
const SQLITE_UNIQUE_VIOLATION_EXTENDED_CODE = 2067;
const SQLITE_NOT_NULL_VIOLATION_CODE = "SQLITE_CONSTRAINT_NOTNULL";
const SQLITE_NOT_NULL_VIOLATION_EXTENDED_CODE = 1299;
const SQLITE_EXTENDED_CODE_FIELDS = [
  "rawCode",
  "extendedCode",
  "errcode",
] as const;

/**
 * A relation plus the names its PRIMARY KEY constraint can carry — how far a
 * duplicate-key classification is allowed to reach on an engine that reports the
 * violated constraint by name. See {@link isDuplicatePrimaryKeyError}.
 */
export type PrimaryKeyRelation = Readonly<{
  table: string;
  constraintNames: readonly string[];
  /** SQLite/libSQL's remote protocol reports the violated key by columns. */
  sqliteColumns: readonly string[];
}>;

function firstStringField(
  link: object,
  fields: readonly string[],
): string | undefined {
  for (const field of fields) {
    const value: unknown = Reflect.get(link, field);
    if (typeof value === "string") return value;
  }
  return undefined;
}

/**
 * Whether PostgreSQL reported this link as a duplicate of `relation`'s PRIMARY
 * KEY: SQLSTATE, relation, and constraint name must all agree on the SAME link
 * (the driver error), so a 23505 raised by an unrelated statement deeper in the
 * chain cannot be attributed to this relation.
 */
function isPostgresPrimaryKeyViolation(
  link: object,
  relation: PrimaryKeyRelation,
): boolean {
  if (Reflect.get(link, "code") !== POSTGRES_UNIQUE_VIOLATION_CODE)
    return false;
  if (firstStringField(link, POSTGRES_RELATION_FIELDS) !== relation.table) {
    return false;
  }
  const constraint = firstStringField(link, POSTGRES_CONSTRAINT_FIELDS);
  return (
    constraint !== undefined && relation.constraintNames.includes(constraint)
  );
}

/**
 * Whether SQLite reported this link as a PRIMARY KEY duplicate. Native SQLite
 * reports an extended code; remote libSQL reports only the generic constraint
 * code and the complete violated-column message, so the relation's columns
 * are also checked for that transport shape.
 */
function isSqlitePrimaryKeyViolation(
  link: object,
  relation: PrimaryKeyRelation,
): boolean {
  if (
    hasSqliteResultCode(
      link,
      SQLITE_PRIMARY_KEY_VIOLATION_CODE,
      SQLITE_PRIMARY_KEY_VIOLATION_EXTENDED_CODE,
    )
  ) {
    return true;
  }
  if (Reflect.get(link, "code") !== "SQLITE_CONSTRAINT") return false;
  const message = sqliteErrorMessage(link);
  const expectedColumns = relation.sqliteColumns
    .map((column) => `${relation.table}.${column}`)
    .join(", ");
  return message === `UNIQUE constraint failed: ${expectedColumns}`;
}

/**
 * Whether the engine refused a statement because it duplicated a PRIMARY KEY —
 * on PostgreSQL, `relation`'s specifically.
 *
 * Classification is structural: SQLSTATE and SQLite extended result codes, plus
 * the PostgreSQL protocol's own constraint and relation fields. Never message
 * text, which is translated under a non-English `lc_messages`, is overwritten
 * with the query string by Drizzle's wrapper, and on SQLite names the key's
 * COLUMNS rather than the constraint. The `.cause` chain is walked because every
 * driver here nests the real error under at least one wrapper.
 *
 * Narrowing to the primary key is the whole point. A `unique: true` index
 * declaration materializes a UNIQUE INDEX on the same relation, and violating
 * THAT is a declared-uniqueness failure about the row's VALUES, not a duplicate
 * identity. PostgreSQL reports it under the index's own name and SQLite under a
 * different extended code, so it never matches here and keeps surfacing as it
 * did before.
 *
 * `relation` scopes the PostgreSQL arm, which is the one that can see a
 * constraint name. SQLite reports no relation at all, so its scope comes from
 * the CALL SITE instead: callers must invoke this only for a statement that
 * writes exactly one relation — the node or edge insert — where a primary-key
 * duplicate can only be that relation's. Applying it to a multi-relation
 * statement would attribute the wrong table's collision.
 */
export function classifyDuplicatePrimaryKeyError(
  error: unknown,
  relation: PrimaryKeyRelation,
): Readonly<{ abortsTransaction: boolean }> | undefined {
  for (const link of errorChain(error)) {
    if (!canReadProperty(link)) continue;
    if (isPostgresPrimaryKeyViolation(link, relation)) {
      return { abortsTransaction: true };
    }
    if (isSqlitePrimaryKeyViolation(link, relation)) {
      return { abortsTransaction: false };
    }
  }
  return undefined;
}

export function isDuplicatePrimaryKeyError(
  error: unknown,
  relation: PrimaryKeyRelation,
): boolean {
  return classifyDuplicatePrimaryKeyError(error, relation) !== undefined;
}

/**
 * Whether the engine refused a known NOT NULL sentinel emitted by a write
 * program. PostgreSQL supplies relation and column protocol fields; SQLite
 * supplies a NOT NULL extended code and identifies the column in its stable
 * constraint report. No other failure is allowed to trigger a specialized
 * write diagnostic.
 */
export function isNotNullColumnViolation(
  error: unknown,
  relation: Readonly<{ table: string; column: string }>,
): boolean {
  const expectedSqliteMessage = `NOT NULL constraint failed: ${relation.table}.${relation.column}`;
  for (const link of errorChain(error)) {
    if (!canReadProperty(link)) continue;
    if (
      Reflect.get(link, "code") === POSTGRES_NOT_NULL_VIOLATION_CODE &&
      firstStringField(link, POSTGRES_RELATION_FIELDS) === relation.table &&
      firstStringField(link, POSTGRES_COLUMN_FIELDS) === relation.column
    ) {
      return true;
    }
    const code: unknown = Reflect.get(link, "code");
    const isSqliteNotNullViolation =
      code === "SQLITE_CONSTRAINT" ||
      hasSqliteResultCode(
        link,
        SQLITE_NOT_NULL_VIOLATION_CODE,
        SQLITE_NOT_NULL_VIOLATION_EXTENDED_CODE,
      );
    if (
      sqliteErrorMessage(link) === expectedSqliteMessage &&
      (isSqliteNotNullViolation || code === undefined)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * The PostgreSQL functions that refuse an index row over the 8191 bytes any
 * index row may have. Their error carries no relation and no index, so the
 * `routine` protocol field is what separates it from the other 54000 failures
 * (an oversized tsvector or jsonb value, for example).
 */
const POSTGRES_INDEX_ROW_ROUTINES: ReadonlySet<unknown> = new Set([
  "index_form_tuple",
  "index_form_tuple_context",
]);

/** The index a too-long value was refused by, as far as PostgreSQL names it. */
export type IndexRowTooLargeReport = Readonly<{
  index: string | undefined;
  table: string | undefined;
}>;

/**
 * Classifies PostgreSQL's refusal of a value that is too long for an index
 * (SQLSTATE 54000), or returns `undefined` for any other failure.
 *
 * PostgreSQL has two such errors. A row over a third of a page is refused by
 * the B-tree, which reports the index and its table in the constraint and
 * relation fields. A row over 8191 bytes is refused before the B-tree sees it
 * and names nothing. Neither is read from the message, which is translated.
 */
export function classifyIndexRowTooLarge(
  error: unknown,
): IndexRowTooLargeReport | undefined {
  for (const link of errorChain(error)) {
    if (!canReadProperty(link)) continue;
    if (Reflect.get(link, "code") !== POSTGRES_PROGRAM_LIMIT_EXCEEDED_CODE)
      continue;
    const index = firstStringField(link, POSTGRES_CONSTRAINT_FIELDS);
    if (
      index !== undefined ||
      POSTGRES_INDEX_ROW_ROUTINES.has(Reflect.get(link, "routine"))
    ) {
      return { index, table: firstStringField(link, POSTGRES_RELATION_FIELDS) };
    }
  }
  return undefined;
}

/**
 * Whether the engine reported a duplicate of one unique index.
 *
 * PostgreSQL identifies the index directly. SQLite exposes only its extended
 * result code and ordered column list, so both must match; the result code by
 * itself would misclassify every other unique index on the relation.
 */
export function isDuplicateUniqueIndexError(
  error: unknown,
  relation: Readonly<{
    table: string;
    indexName: string;
    sqliteColumns: readonly string[];
  }>,
): boolean {
  for (const link of errorChain(error)) {
    if (!canReadProperty(link)) continue;
    if (
      Reflect.get(link, "code") === POSTGRES_UNIQUE_VIOLATION_CODE &&
      firstStringField(link, POSTGRES_RELATION_FIELDS) === relation.table &&
      firstStringField(link, POSTGRES_CONSTRAINT_FIELDS) === relation.indexName
    ) {
      return true;
    }
    const isSqliteUniqueViolation =
      Reflect.get(link, "code") === "SQLITE_CONSTRAINT" ||
      hasSqliteResultCode(
        link,
        SQLITE_UNIQUE_VIOLATION_CODE,
        SQLITE_UNIQUE_VIOLATION_EXTENDED_CODE,
      );
    const message = sqliteErrorMessage(link);
    const expectedColumns = relation.sqliteColumns
      .map((column) => `${relation.table}.${column}`)
      .join(", ");
    if (
      isSqliteUniqueViolation &&
      message === `UNIQUE constraint failed: ${expectedColumns}`
    ) {
      return true;
    }
  }
  return false;
}

/** Whether SQLite DDL named one of the two absent match-identity columns. */
export function isSqliteMissingEdgeMatchIdentityColumnError(
  error: unknown,
): boolean {
  for (const link of errorChain(error)) {
    if (!canReadProperty(link)) continue;
    const message = sqliteErrorMessage(link);
    if (
      hasSqliteGenericError(link) &&
      typeof message === "string" &&
      /^(?:no such column: (?:[^.]+\.)?|table .+ has no column named |no column named )"?match_identity_(?:name|key)"?(?: - should this be a string literal in single-quotes\?)?$/.test(
        message,
      )
    ) {
      return true;
    }
  }
  return false;
}

/** Precisely classifies a concurrent nullable-column adoption race. */
export function isSqliteDuplicateColumnError(
  error: unknown,
  column: string,
): boolean {
  for (const link of errorChain(error)) {
    if (
      canReadProperty(link) &&
      hasSqliteGenericError(link) &&
      sqliteErrorMessage(link) === `duplicate column name: ${column}`
    )
      return true;
  }
  return false;
}

/**
 * Whether a durable convergence statement proved that the adapter's static
 * capability declaration has not been provisioned in this database yet.
 *
 * This runtime-DML classifier deliberately includes missing conflict arbiters
 * as well as missing columns. Provisioning code must instead use the narrower
 * SQLite column predicate above before it performs any DDL.
 */
export function isEdgeMatchIdentityStorageUnavailableError(
  error: unknown,
): boolean {
  if (isSqliteMissingEdgeMatchIdentityColumnError(error)) return true;
  for (const link of errorChain(error)) {
    if (!canReadProperty(link)) continue;
    const code: unknown = Reflect.get(link, "code");
    if (code === "42P10") return true;
    const message = sqliteErrorMessage(link);
    if (code === "42703") {
      const column = firstStringField(link, ["column"]);
      if (column === "match_identity_name" || column === "match_identity_key") {
        return true;
      }
      if (
        typeof message === "string" &&
        /\bmatch_identity_(?:name|key)\b/i.test(message)
      ) {
        return true;
      }
    }
    if (
      hasSqliteGenericError(link) &&
      message ===
        "ON CONFLICT clause does not match any PRIMARY KEY or UNIQUE constraint"
    ) {
      return true;
    }
  }
  return false;
}

function isSqlStateIn<SqlState extends string>(
  code: unknown,
  states: readonly SqlState[],
): code is SqlState {
  const known: readonly string[] = states;
  return typeof code === "string" && known.includes(code);
}

/**
 * The first SQLSTATE in the error's cause chain that belongs to `states`. The
 * walk handles both direct driver errors and wrappers such as
 * DrizzleQueryError, which keeps the SQLSTATE-bearing error on `.cause`.
 */
function matchSqlState<SqlState extends string>(
  error: unknown,
  states: readonly SqlState[],
): SqlState | undefined {
  for (const link of errorChain(error)) {
    if (!canReadProperty(link)) continue;
    const code: unknown = Reflect.get(link, "code");
    if (isSqlStateIn(code, states)) return code;
  }
  return undefined;
}

/**
 * Returns the PostgreSQL SQLSTATE that prevented temporary-table creation.
 *
 * Callers must use this only at a `CREATE TEMP TABLE` execution seam: 42501
 * is otherwise a generic permission failure, and translating it elsewhere
 * would hide a different authorization problem.
 */
export function postgresTemporaryTableUnavailableSqlState(
  error: unknown,
): PostgresTemporaryTableUnavailableSqlState | undefined {
  return matchSqlState(error, POSTGRES_TEMPORARY_TABLE_UNAVAILABLE_SQL_STATES);
}

/**
 * Returns the PostgreSQL SQLSTATE with which the server refused to open a
 * read-write transaction.
 *
 * Callers must use this only for a failure raised while opening such a
 * transaction — 0A000 is otherwise a generic "unsupported feature" report
 * that any statement can raise.
 */
export function postgresReadWriteRefusedSqlState(
  error: unknown,
): PostgresReadWriteRefusedSqlState | undefined {
  return matchSqlState(error, POSTGRES_READ_WRITE_REFUSED_SQL_STATES);
}

/**
 * Whether SQLite rejected a statement through its authorizer. Cloudflare D1
 * and Durable Objects surface this as `not authorized: SQLITE_AUTH`, usually on
 * a Drizzle wrapper's `.cause`; native drivers may instead expose
 * `code: "SQLITE_AUTH"`. Both shapes are structural enough to distinguish from
 * an unrelated permission or connection failure.
 */
export function isSqliteNotAuthorizedError(error: unknown): boolean {
  for (const link of errorChain(error)) {
    if (sqliteErrorCode(link) === SQLITE_NOT_AUTHORIZED_CODE) return true;
    const message = messageProperty(link);
    if (
      message?.includes(SQLITE_NOT_AUTHORIZED_CODE) === true &&
      message.toLowerCase().includes("not authorized")
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Whether SQLite refused a statement because the connection or the database
 * file is read-only.
 */
export function isSqliteReadOnlyError(error: unknown): boolean {
  return [...errorChain(error)].some((link) => {
    const code = sqliteErrorCode(link);
    return (
      (typeof code === "string" && code.startsWith("SQLITE_READONLY")) ||
      messageProperty(link)
        ?.toLowerCase()
        .includes("attempt to write a readonly database") === true
    );
  });
}

/**
 * Whether this connection can never write planner statistics: its authorizer
 * keeps `sqlite_stat1` to itself (Cloudflare D1, Durable Objects), the
 * database is open read-only, or the server parses no `ANALYZE` at all, which
 * a remote libSQL server reports as an unsupported statement. A lock held by
 * another connection is not such a refusal, since a later attempt can succeed.
 */
export function isSqliteStatisticsRefusal(error: unknown): boolean {
  if (isSqliteNotAuthorizedError(error) || isSqliteReadOnlyError(error))
    return true;
  for (const link of errorChain(error)) {
    const message = messageProperty(link)?.toLowerCase();
    if (message?.includes("unsupported statement") === true) return true;
  }
  return false;
}

/**
 * Whether SQLite refused a write because the enclosing DEFERRED transaction's
 * read snapshot went stale before it could take the writer slot
 * ({@link SQLITE_STALE_SNAPSHOT_CODE}).
 *
 * Classified structurally — the extended result code in either spelling a
 * driver reports it (better-sqlite3's symbolic `code`, libSQL's numeric
 * `rawCode`/`extendedCode`) — and never by message: SQLite renders this as the
 * bare, indistinguishable "database is locked".
 */
export function isSqliteStaleSnapshotError(error: unknown): boolean {
  for (const link of errorChain(error)) {
    if (!canReadProperty(link)) continue;
    if (
      hasSqliteResultCode(
        link,
        SQLITE_STALE_SNAPSHOT_CODE,
        SQLITE_STALE_SNAPSHOT_EXTENDED_CODE,
      )
    ) {
      return true;
    }
  }
  return false;
}

/**
 * PostgreSQL SQLSTATE for `query_canceled` — raised by `statement_timeout`
 * expiring or by `pg_cancel_backend` — and `program_limit_exceeded`, raised
 * when the planner or executor hits a compiled-in resource ceiling.
 */
const POSTGRES_QUERY_CANCELED_CODE = "57014";
const POSTGRES_PROGRAM_LIMIT_EXCEEDED_CODE = "54000";

/**
 * SQLite's base result codes for a statement the engine stopped before it
 * finished: `SQLITE_INTERRUPT` (a call to `sqlite3_interrupt()`, which is how
 * a statement timeout is implemented on this engine) and `SQLITE_TOOBIG`
 * (a string/blob or a whole statement exceeded a compiled-in limit). Neither
 * needs an extended-code variant — unlike the constraint-violation codes
 * above, these carry no finer bucket to disambiguate.
 */
const SQLITE_INTERRUPT_CODE = "SQLITE_INTERRUPT";
const SQLITE_INTERRUPT_EXTENDED_CODE = 9;
const SQLITE_TOOBIG_CODE = "SQLITE_TOOBIG";
const SQLITE_TOOBIG_EXTENDED_CODE = 18;

/**
 * Whether `error` (or anything in its `.cause` chain) reports that the
 * ENGINE cut a statement short rather than completing it — a cancelled or
 * resource-exhausted search, never a business-rule refusal. Classified by
 * code only, on both dialects, so it needs no dialect literal and adds no
 * `DIALECT_LITERAL_EXEMPTIONS` entry.
 *
 * This is the one predicate the edge-acyclicity probe
 * (`src/store/acyclicity.ts`) consults to decide "indeterminate" versus "no
 * cycle": an unbounded reachability search that the engine could not finish
 * must never be reported as a clean result, and only a structural code check
 * — never a driver message, which is locale-dependent — can tell "the
 * search ran out of budget" apart from "the search found nothing".
 *
 * PostgreSQL: `query_canceled` (57014) and `program_limit_exceeded` (54000),
 * plus the shared "insufficient resources" class (SQLSTATE prefix `53`,
 * {@link isInsufficientResourcesError}) rather than a second copy of it.
 * SQLite: extended result codes `SQLITE_INTERRUPT` (9) and `SQLITE_TOOBIG`
 * (18), in both spellings a driver reports them (better-sqlite3's symbolic
 * `code`, libSQL's numeric `rawCode`/`extendedCode`).
 *
 * An error this function does not recognize propagates unchanged — a plain
 * driver error is not silently reinterpreted as "indeterminate" either.
 */
export function isStatementCutShortError(error: unknown): boolean {
  if (isInsufficientResourcesError(error)) return true;
  for (const link of errorChain(error)) {
    if (!canReadProperty(link)) continue;
    if (
      isSqlStateIn(Reflect.get(link, "code"), [
        POSTGRES_QUERY_CANCELED_CODE,
        POSTGRES_PROGRAM_LIMIT_EXCEEDED_CODE,
      ]) ||
      hasSqliteResultCode(
        link,
        SQLITE_INTERRUPT_CODE,
        SQLITE_INTERRUPT_EXTENDED_CODE,
      ) ||
      hasSqliteResultCode(link, SQLITE_TOOBIG_CODE, SQLITE_TOOBIG_EXTENDED_CODE)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * PostgreSQL SQLSTATEs for a transaction that did not commit and whose
 * documented recovery is to re-run it, verbatim, from the top:
 * `serialization_failure` (40001, raised under `SERIALIZABLE`/`REPEATABLE
 * READ` when a concurrent transaction's writes conflict with this one's
 * reads) and `deadlock_detected` (40P01, raised when the lock manager breaks
 * a cycle by aborting one participant). Neither means the statement itself
 * was wrong.
 */
const SERIALIZATION_FAILURE_SQL_STATES = ["40001", "40P01"] as const;

/**
 * The shape of a SQLSTATE: five upper-case alphanumerics. Distinguishes an
 * engine verdict (`23505`) from a code some other layer minted (a
 * `TypeGraphError`'s `GRAPH_MERGE_ERROR`, a socket's `ECONNRESET`), which
 * says nothing about how the engine classified the failure. `EPIPE` is the one
 * socket code with that shape.
 */
const SQL_STATE_SHAPE = /^(?!EPIPE$)[0-9A-Z]{5}$/;

/**
 * Whether `error` (or anything in its `.cause` chain) carries a SQLSTATE: the
 * engine received the statement and refused it. A driver's client-side
 * refusal — a parameter it could not serialize, a closed connection — never
 * reached the engine and carries none.
 */
export function carriesEngineSqlState(error: unknown): boolean {
  for (const link of errorChain(error)) {
    if (!canReadProperty(link)) continue;
    const code: unknown = Reflect.get(link, "code");
    if (typeof code === "string" && SQL_STATE_SHAPE.test(code)) return true;
  }
  return false;
}

/**
 * SQLSTATEs that say the answer was lost rather than what it was: a connection
 * exception, which a pooler reports for a server connection it lost, and
 * `statement_completion_unknown`.
 */
const LOST_ANSWER_SQL_STATE = /^(?:08[0-9A-Z]{3}|40003)$/;

/**
 * Whether `error` leaves open what the engine did with the statement: no
 * SQLSTATE (a client-side timeout, a closed socket), or one that says just
 * that. The statement may have run and succeeded.
 */
export function leavesStatementOutcomeOpen(error: unknown): boolean {
  if (!carriesEngineSqlState(error)) return true;
  return [...errorChain(error)].some((link) => {
    if (!canReadProperty(link)) return false;
    const code: unknown = Reflect.get(link, "code");
    return typeof code === "string" && LOST_ANSWER_SQL_STATE.test(code);
  });
}

/**
 * SQLSTATE classes of a statement PostgreSQL refuses for what it says or was
 * given, whenever it runs: data exception, syntax error or access rule
 * violation, and program limit exceeded.
 */
const REFUSED_STATEMENT_SQL_STATE = /^(?:22|42|54)[0-9A-Z]{3}$/;

/**
 * Whether the engine refused the statement for its text or its values, which
 * leaves nothing written. A conflict, a lost connection and a full disk are not
 * this: they depend on when it ran.
 */
export function isRefusedStatementError(error: unknown): boolean {
  for (const link of errorChain(error)) {
    if (!canReadProperty(link)) continue;
    const code: unknown = Reflect.get(link, "code");
    if (typeof code === "string" && REFUSED_STATEMENT_SQL_STATE.test(code))
      return true;
  }
  return false;
}

/**
 * Driver-message fallback for a serialization failure whose SQLSTATE was
 * dropped by a wrapper. Matches the fixed PostgreSQL texts for the two
 * SQLSTATEs above.
 *
 * Never consulted when any link carries a SQLSTATE other than the two
 * above: the engine has already classified that failure. Otherwise
 * consulted per link, not chain-wide: a link is a candidate for the message
 * match only when that same link's own `code` is not a string — a link that
 * carries some other coded failure (a unique violation, say) has already
 * been classified by the engine, so its message is never consulted even
 * though a sibling link elsewhere in the chain is coded too. This matters
 * because every {@link TypeGraphError} carries a string `code`: a driver
 * error with no SQLSTATE that gets wrapped in one (graph-merge's commit
 * retry sees exactly this shape) must still have ITS OWN message checked.
 * Raw string links are never candidates either — a bare string cannot carry
 * a `code` of its own, so treating it as message evidence would recognize
 * strings the SQLSTATE pass could never corroborate.
 *
 * The text has to begin the message, after the error name that printing an error
 * puts there (`PostgresError: `). Further in it is quoted: a
 * `DrizzleQueryError` repeats the statement's parameters, and TypeGraph's own
 * messages name rows by the ids a caller chose.
 */
const SERIALIZATION_FAILURE_MESSAGE_PATTERN =
  /^(?:\w*error: )*(?:could not serialize access|deadlock detected)/i;

/**
 * Per-backend serialization-failure classifiers a profile registers through
 * {@link registerSerializationFailureClassifier} — one entry per built
 * backend object, keyed by identity so a classifier this module never saw
 * cannot be forged onto an unrelated target.
 *
 * A `SqlEngineProfile.execution.serializationFailure` exists for an engine
 * whose commit-conflict SQLSTATE is not PostgreSQL's `40001`/`40P01`: this
 * map is what lets {@link isSerializationFailure} consult that engine's own
 * classifier before falling back to the SQLSTATE/message rules below, while
 * staying the one predicate every retry owner calls.
 */
const SERIALIZATION_FAILURE_CLASSIFIERS = new WeakMap<
  object,
  (error: unknown) => boolean
>();

/**
 * Registers `classifier` as `target`'s serialization-failure classifier.
 * `createSqlBackend` is the one caller, on the exact backend object it is
 * about to return, for a profile that declares
 * `execution.serializationFailure`.
 *
 * @internal
 */
export function registerSerializationFailureClassifier(
  target: object,
  classifier: (error: unknown) => boolean,
): void {
  SERIALIZATION_FAILURE_CLASSIFIERS.set(target, classifier);
}

/**
 * Carries a registered classifier from `base` onto `derived` — the same
 * "carry, never copy" contract every other backend-identity mark follows.
 * `src/backend/derive-backend.ts` is the only module allowed to call this,
 * alongside its calls to the other carry functions.
 *
 * @internal
 */
export function carrySerializationFailureClassifier(
  derived: object,
  base: object,
): void {
  const classifier = SERIALIZATION_FAILURE_CLASSIFIERS.get(
    gateEvidenceSource(base),
  );
  if (classifier !== undefined) {
    SERIALIZATION_FAILURE_CLASSIFIERS.set(derived, classifier);
  }
}

/** `TransactionConflictError`'s code. */
const TRANSACTION_CONFLICT_CODE = "TRANSACTION_CONFLICT";
/** `TransactionRolledBackError`'s code. */
const TRANSACTION_ROLLED_BACK_CODE = "TRANSACTION_ROLLED_BACK";
/** `TransactionOutcomeUnknownError`'s code. */
const TRANSACTION_OUTCOME_UNKNOWN_CODE = "TRANSACTION_OUTCOME_UNKNOWN";

/**
 * Cross-copy symbol marking a TypeGraph-minted conflict error (such as
 * PostgreSQL's nonblocking clear-fence `pg_try_advisory_xact_lock` or
 * `FOR UPDATE NOWAIT` contention) as retryable by the transaction retry
 * classifier without widening retry classification to arbitrary `55P03`
 * lock timeouts or unrelated `TransactionConflictError` instances.
 */
const RETRYABLE_CONFLICT_MARKER: unique symbol = typeGraphGlobalSymbol(
  "retryable-transaction-conflict-v1",
);

/**
 * Marks a conflict error minted by a nonblocking lock-upgrade fence as
 * retryable through {@link isSerializationFailure}.
 *
 * @internal
 */
export function markRetryableConflictError<E extends object>(error: E): E {
  Object.defineProperty(error, RETRYABLE_CONFLICT_MARKER, {
    value: true,
    enumerable: false,
    configurable: false,
  });
  return error;
}

/**
 * Whether `error` itself carries the nonblocking lock-upgrade retryable
 * conflict mark from {@link markRetryableConflictError}.
 *
 * @internal
 */
export function isRetryableConflictError(error: unknown): boolean {
  return (
    canReadProperty(error) &&
    Reflect.get(error, RETRYABLE_CONFLICT_MARKER) === true
  );
}

/**
 * The TypeGraph error code of `link`, read structurally rather than by
 * `instanceof`: a Store loaded from one copy of this package classifies the
 * errors an adapter loaded from another copy raised.
 */
function typeGraphErrorCode(link: unknown): unknown {
  if (!(link instanceof Error)) return undefined;
  return Reflect.get(link, "code");
}

/** Cross-copy symbol marking the cause of a request for a fresh transaction. */
const REPLAY_REQUEST_MARKER: unique symbol = typeGraphGlobalSymbol(
  "transaction-replay-request-v1",
);

/**
 * Marks `cause` as TypeGraph's reason to ask for a fresh transaction; the
 * request is the `TransactionConflictError` that carries it.
 *
 * @internal
 */
export function markReplayRequest(cause: Error): Error {
  Object.defineProperty(cause, REPLAY_REQUEST_MARKER, { value: true });
  return cause;
}

/**
 * Whether `error` itself asks for a fresh transaction. Unlike
 * {@link markRetryableConflictError}'s mark, this one counts nowhere deeper in
 * a cause chain: a callback that catches the request and returns has taken the
 * retry out of TypeGraph's hands, and its transaction rejects with the
 * `TransactionDoomedError` that names the request as its cause.
 *
 * @internal
 */
export function isReplayRequest(error: unknown): boolean {
  if (typeGraphErrorCode(error) !== TRANSACTION_CONFLICT_CODE) return false;
  return isReplayRequestCause(Reflect.get(error as object, "cause"));
}

/** Whether `link` is the marked cause of a request for a fresh transaction. */
function isReplayRequestCause(link: unknown): boolean {
  return (
    canReadProperty(link) && Reflect.get(link, REPLAY_REQUEST_MARKER) === true
  );
}

/**
 * Whether `error` is postgres-js 4 saying that the server answered the
 * driver's `COMMIT` with `ROLLBACK`. The driver names it with the very code
 * `TransactionRolledBackError` carries; a TypeGraph error has `details`, which
 * the driver's plain `Error` does not.
 */
export function isDriverRollbackReport(error: unknown): boolean {
  return (
    error instanceof Error &&
    Reflect.get(error, "code") === TRANSACTION_ROLLED_BACK_CODE &&
    Reflect.get(error, "details") === undefined
  );
}

/**
 * The conflict verdict of a transaction outcome TypeGraph already decided,
 * found anywhere in `error`'s chain: a rolled-back transaction is a conflict
 * exactly when one of the engine errors it observed was, whichever of them is
 * its `cause`; a transaction whose outcome is unknown is never one, whatever
 * its `cause` says — a serialization failure after the native handle was
 * released included — because re-running it could repeat committed writes.
 * `undefined` when the chain holds no such outcome. Consulted before any
 * classifier, which could otherwise find a conflict in the `cause` below it.
 * Matched by code, so an outcome raised by another copy of this package is
 * decided the same way.
 */
function decidedTransactionConflict(error: unknown): boolean | undefined {
  for (const link of errorChain(error)) {
    const code = typeGraphErrorCode(link);
    if (code === TRANSACTION_ROLLED_BACK_CODE) {
      const details: unknown = Reflect.get(new Object(link), "details");
      return (
        typeof details === "object" &&
        details !== null &&
        Reflect.get(details, "conflict") === true
      );
    }
    if (code === TRANSACTION_OUTCOME_UNKNOWN_CODE) return false;
  }
  return undefined;
}

/**
 * Whether `error` (or anything in its `.cause` chain) is a PostgreSQL
 * transaction-conflict failure that the documented protocol says to retry by
 * re-running the whole transaction: a serialization failure or a deadlock.
 *
 * `target` — when supplied — is consulted FIRST against
 * {@link SERIALIZATION_FAILURE_CLASSIFIERS}: a profile-declared classifier
 * for an engine whose commit-conflict shape is not PostgreSQL's own ADDS to
 * the standard rules rather than replacing them — recognizing `error` as a
 * conflict wins outright, but the classifier declining is not the final
 * word, and this function's own SQLSTATE/message rules still run for that
 * call. Classification otherwise prefers the locale-independent SQLSTATE and
 * falls back to the fixed driver message on a per-link basis for links with
 * no `code` of their own (see {@link SERIALIZATION_FAILURE_MESSAGE_PATTERN}).
 * This is the one predicate every retry owner in the codebase consults; a
 * second, inline reimplementation of this decision is a defect even while it
 * agrees with this one, because the two WILL drift.
 */
export function isSerializationFailure(
  error: unknown,
  target?: object,
): boolean {
  const decided = decidedTransactionConflict(error);
  if (decided !== undefined) return decided;
  for (const link of errorChain(error)) {
    if (isRetryableConflictError(link)) return true;
  }
  if (target !== undefined) {
    const classifier = SERIALIZATION_FAILURE_CLASSIFIERS.get(
      gateEvidenceSource(target),
    );
    if (classifier?.(error)) return true;
  }
  const uncodedLinks: unknown[] = [];
  let sawOtherSqlState = false;
  for (const link of errorChain(error)) {
    if (!canReadProperty(link)) {
      uncodedLinks.push(link);
      continue;
    }
    const code: unknown = Reflect.get(link, "code");
    if (isSqlStateIn(code, SERIALIZATION_FAILURE_SQL_STATES)) return true;
    if (typeof code !== "string") {
      uncodedLinks.push(link);
    } else if (SQL_STATE_SHAPE.test(code)) {
      sawOtherSqlState = true;
    }
  }
  // The engine already classified this failure as something else: a wrapper
  // whose message merely quotes conflict text (a parameter literal, a
  // statement's own error string) must not turn a unique violation into a
  // retried conflict.
  if (sawOtherSqlState) return false;
  for (const link of uncodedLinks) {
    // A request for a fresh transaction counts by its mark alone.
    if (typeof link === "string" || isReplayRequestCause(link)) continue;
    const message = messageProperty(link);
    if (
      typeof message === "string" &&
      SERIALIZATION_FAILURE_MESSAGE_PATTERN.test(message)
    ) {
      return true;
    }
  }
  return false;
}

function historyMissingRecordedRelationsError(
  details: Record<string, unknown>,
  cause: unknown,
): ConfigurationError {
  return new ConfigurationError(
    "history: true requires the recorded-time relations to exist, but a recorded relation is missing.",
    details,
    {
      cause,
      suggestion:
        "Create the recorded-time relations (typegraph_recorded_nodes, typegraph_recorded_edges, typegraph_recorded_clock, typegraph_recorded_anchors and revision origins) — e.g. re-run the generated migration SQL — on this database before enabling history capture.",
    },
  );
}

const IDENTITY_TRANSITION_RELATIONS_MISSING_CODE =
  "IDENTITY_TRANSITION_RELATIONS_MISSING";

/**
 * Converts a missing-relation failure of a statement against the identity
 * transition log (a capture-flush write, a read, a prune or an archival
 * restore — see `withIdentityTransitionLogRelations` in
 * `identity/transition-log.ts`, the one seam every such statement runs
 * through) into an error that names the transition-log relations and the
 * base-schema adoption that creates them. They are base-schema version 9
 * relations, so a database adopted only through version 8 lacks them while
 * every recorded-time relation exists; the generic recorded-relations error
 * would send its reader after tables that are already there.
 */
export async function withIdentityTransitionRelationsPrecondition<T>(
  promise: Promise<T>,
  relations: readonly string[],
  details: Record<string, unknown>,
): Promise<T> {
  try {
    return await promise;
  } catch (error) {
    if (!isMissingTableError(error)) throw error;
    throw new ConfigurationError(
      `history: true on an identity graph requires the identity transition-log relations (${relations.join(", ")}), but one is missing.`,
      {
        ...details,
        code: IDENTITY_TRANSITION_RELATIONS_MISSING_CODE,
        relations,
      },
      {
        cause: error,
        suggestion:
          "They are base-schema version 9 relations: adopt it with backend.adoptBaseSchema(), or open the store once with createStoreWithSchema() / createAdapterStoreWithSchema() under a DDL-capable role, before any runtime worker reads or writes the transition log. Externally managed DDL applies the version-9 statements and advances the base-schema marker to 9.",
      },
    );
  }
}

function isIdentityTransitionRelationsMissing(error: unknown): boolean {
  return (
    error instanceof ConfigurationError &&
    error.details["code"] === IDENTITY_TRANSITION_RELATIONS_MISSING_CODE
  );
}

/**
 * Converts missing recorded-relation failures into the actionable precondition
 * error used by construction-time history checks. Capture paths use this after
 * the live write has already succeeded inside the same transaction; recorded
 * read paths use it when query/schema swapping reaches a recorded table that
 * has not been materialized yet.
 */
export async function withRecordedRelationsPrecondition<T>(
  promise: Promise<T>,
  details: Record<string, unknown>,
): Promise<T> {
  try {
    return await promise;
  } catch (error) {
    if (
      isIdentityTransitionRelationsMissing(error) ||
      !isMissingTableError(error)
    )
      throw error;
    throw historyMissingRecordedRelationsError(
      { ...details, code: "RECORDED_RELATIONS_MISSING" },
      error,
    );
  }
}

/**
 * Engine "vector dimension mismatch" message shapes. pgvector:
 * `expected 384 dimensions, not 512`; libSQL / sqlite-vec surface a similar
 * `expected N … got/not M`. The first capture is the dimension the *stored*
 * column expects; the optional second is the dimension that was *attempted*.
 */
const DIMENSION_MISMATCH_PATTERN =
  /expected (\d+) dimensions(?:[,\s]+(?:not|got|but got|but)\s*(\d+))?/i;

/**
 * Parses an engine vector-dimension-mismatch error into `{ expected, actual }`
 * by walking the `.cause` chain (drivers wrap the real error). `expected` is
 * the stored column's dimension; `actual` (when the message includes it) is the
 * attempted vector's dimension. Returns `undefined` for unrelated errors.
 */
export function parseDimensionMismatch(
  error: unknown,
): { expected: number; actual: number | undefined } | undefined {
  for (const link of errorChain(error)) {
    const message = errorMessage(link);
    const match = DIMENSION_MISMATCH_PATTERN.exec(message);
    if (match) {
      return {
        expected: Number(match[1]),
        actual: match[2] === undefined ? undefined : Number(match[2]),
      };
    }
  }
  return undefined;
}

/** PostgreSQL's lock_not_available code shared by lock-failure classifiers. */
export const POSTGRES_LOCK_NOT_AVAILABLE_SQLSTATE = "55P03";

/** Shared lock-not-available classification, including wrapped driver errors. */
export function isPostgresLockTimeout(error: unknown): boolean {
  for (const link of errorChain(error))
    if (
      canReadProperty(link) &&
      Reflect.get(link, "code") === POSTGRES_LOCK_NOT_AVAILABLE_SQLSTATE
    )
      return true;
  return false;
}

/** Transient transport, contention, or availability failure; retry only the same durable request. */
export function databaseRetryDisposition(
  error: unknown,
  target?: object,
): "transient" | "permanent" | "unknown" {
  const links = [...errorChain(error)];
  // Known permanent failures take precedence over recovery heuristics, even
  // when a wrapper also retains a transient failure in its cause chain.
  for (const link of links) {
    if (!canReadProperty(link)) continue;
    const code: unknown = Reflect.get(link, "code");
    if (
      code === "08P01" ||
      code === "57014" ||
      (code === undefined &&
        link instanceof Error &&
        link.message === "Client was closed and is not queryable")
    )
      return "permanent";
  }

  if (
    isSerializationFailure(error, target) ||
    isSqliteWriterSlotBusy(error) ||
    isSqliteStaleSnapshotError(error) ||
    isPostgresLockTimeout(error)
  )
    return "transient";
  for (const link of links) {
    if (!canReadProperty(link)) continue;
    const code: unknown = Reflect.get(link, "code");
    // node-postgres emits these exact codeless transport/pool errors. Do not
    // classify arbitrary application messages or overwrite a coded refusal.
    if (
      code === undefined &&
      link instanceof Error &&
      [
        "Connection terminated",
        "Connection terminated unexpectedly",
        "Connection terminated due to connection timeout",
        "Client has encountered a connection error and is not queryable",
        "timeout exceeded when trying to connect",
      ].includes(link.message)
    )
      return "transient";
    if (typeof code !== "string") continue;
    if (
      /^08[0-9A-Z]{3}$/u.test(code) ||
      [
        "53300",
        "57P01",
        "57P02",
        "57P03",
        "25P03", // expired transaction: retry from a fresh transaction
        "57P05", // expired idle connection: acquire a fresh connection
        "ECONNRESET",
        "ECONNREFUSED",
        "ECONNABORTED",
        "EPIPE",
        "ETIMEDOUT",
        "EAI_AGAIN",
        "CONNECTION_CLOSED",
        "CONNECTION_ENDED",
        "CONNECTION_DESTROYED",
        "CONNECT_TIMEOUT",
        "SQLITE_BUSY_TIMEOUT",
        "SQLITE_LOCKED_SHAREDCACHE",
      ].includes(code)
    )
      return "transient";
  }
  return "unknown";
}
