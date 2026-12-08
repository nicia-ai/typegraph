/**
 * A lossless, graph-scoped PostgreSQL fork into an independently allocated
 * database. The destination remains caller-owned and unpublished throughout
 * this operation. No interchange representation is involved.
 */
import { assertDateIndexExpressionsSupported } from "../backend/capabilities/date-index-expressions";
import { backendDerivationRoot } from "../backend/derive-backend";
import { defaultPostgresTableNames } from "../backend/drizzle/schema/postgres-table-names";
import {
  type GraphRelationKey,
  graphRelationsProvisionedBy,
  resolveGraphRelationNames,
} from "../backend/graph-relations";
import { RECORDED_ANCHOR_RETENTION_COLUMN } from "../backend/recorded-storage";
import { asControlSql } from "../backend/statement-class";
import {
  type BackendFactsSource,
  dispatch,
  hasStatement,
  operationFacts,
  type StatementSource,
} from "../backend/statements";
import type { GraphBackend } from "../backend/types";
import type { GraphDef } from "../core/define-graph";
import { resolveGraphVectorSlots } from "../core/embedding";
import { compileIndexDDL } from "../indexes/ddl";
import type { IndexDeclaration } from "../indexes/types";
import { tsvectorStrategy } from "../query/dialect/fulltext-strategy";
import {
  pgvectorIndexName,
  pgvectorStrategy,
} from "../query/dialect/vector/pgvector-strategy";
import {
  VECTOR_CONTRIBUTION_PREFIX,
  type VectorSlot,
} from "../query/dialect/vector-strategy";
import { sql, type SqlFragment } from "../query/sql-fragment";
import { asCompiledRowsSql } from "../query/sql-intent";
import { withDirectSession } from "../store/kernel-binding";
import {
  ensureTrigramExtension,
  indexMaterializationStatusKey,
  relationalIndexDdlOptions,
  vectorIndexParams,
} from "../store/materialize-indexes";
import {
  type Operation,
  type StoreTransactionBackend,
} from "../store/operation-scope";
import {
  entryOperation,
  withBackendRead,
  withBackendWrite,
} from "../store/statements";
import { createStore, type Store } from "../store/store";
import type { StoreOptions } from "../store/types";
import { sha256Hex } from "../utils/hash";
import { requireDefined } from "../utils/presence";
import { settleAll } from "../utils/settle-all";
import {
  computeBaseVersion,
  readActiveSchemaVersion,
  revisionAnchorOf,
  revisionOriginOf,
  schemaActiveVersionOf,
} from "./base-version";
import { BranchError } from "./errors";
import {
  isBackendDerivedFrom,
  readRecordedClockFrom,
  readRevisionOriginFrom,
  sharesSerializedTransactionResource,
  storeBackend,
} from "./typegraph-internal";
import type { BaseVersion } from "./types";

/**
 * The graph-scoped relation names a fork copies, from the one inventory, under
 * the bundled names. `assertDefaultTables` refuses any backend whose names
 * differ, so these are exactly the names both sides resolve.
 */
const FORK_RELATION_NAMES = resolveGraphRelationNames(
  defaultPostgresTableNames,
);
const REVISION_CHANGES_TABLE = FORK_RELATION_NAMES.revisionChanges;
const INDEX_MATERIALIZATIONS_TABLE = FORK_RELATION_NAMES.indexMaterializations;
const CONTRIBUTION_MATERIALIZATIONS_TABLE =
  FORK_RELATION_NAMES.contributionMaterializations;
const FULLTEXT_TABLE = FORK_RELATION_NAMES.fulltext;

function hasFulltextStorage(source: BackendFactsSource): boolean {
  return operationFacts(source).fulltextStrategy !== undefined;
}

/**
 * The relations a fork copies from and to `backend`, in copy order: every
 * graph-scoped relation the backend provisions. A backend with the fulltext
 * stack disabled has no fulltext table to read, copy or digest.
 */
function forkRelationTables(source: BackendFactsSource): readonly string[] {
  return graphRelationsProvisionedBy({
    fulltext: hasFulltextStorage(source),
  }).map((relation) => FORK_RELATION_NAMES[relation.key]);
}
const FORK_LEDGER = "typegraph_namespace_fork_operations";

/**
 * The relations a fork's content digest names whether or not they hold rows:
 * the graph-scoped inventory as the first release that recorded a fork proof
 * knew it. FROZEN. A recorded proof hashed one entry per relation here, so
 * adding to or removing from this list changes the digest of every proof
 * already in a ledger.
 *
 * A relation outside a baseline is named in the digest only when it holds
 * rows for the graph ({@link forkContentDigest}). A fork taken before it
 * existed holds none, so its recorded digest keeps verifying across the
 * upgrade that adds the relation, and the relation is covered from the first
 * row it holds.
 */
const FIRST_DIGEST_BASELINE_RELATION_KEYS = [
  "nodes",
  "edges",
  "recordedNodes",
  "recordedEdges",
  "recordedClock",
  "revisionOrigins",
  "revisionChanges",
  "identityAssertions",
  "recordedIdentityAssertions",
  "identityClosure",
  "identitySeparation",
  "uniques",
  "edgeClaims",
  "schemaVersions",
  "fulltext",
  "indexMaterializations",
  "contributionMaterializations",
  "kindRemovals",
  "reconciliationMarkers",
] as const satisfies readonly GraphRelationKey[];

/**
 * Every baseline a released library recorded fork proofs under, oldest first.
 * FROZEN, each one. A release that named every inventory relation in its
 * digest, empty or not, fixed a baseline of its own: the second entry is the
 * inventory as that release knew it. New proofs are recorded under the last
 * baseline; a recorded proof verifies under any of them.
 */
const DIGEST_BASELINES: readonly ReadonlySet<string>[] = [
  FIRST_DIGEST_BASELINE_RELATION_KEYS,
  [
    ...FIRST_DIGEST_BASELINE_RELATION_KEYS,
    "recordedAnchors",
    "storeOperations",
  ] as const satisfies readonly GraphRelationKey[],
].map((keys) => new Set(keys.map((key) => FORK_RELATION_NAMES[key])));

/**
 * The column-level analogue of {@link DIGEST_BASELINES}: per relation, the
 * columns a release added after the first fork release. A digested row omits
 * each of them while it is NULL, so a proof recorded before the column existed
 * (rows without it) and one recorded after (the column, NULL) hash alike, and a
 * fork taken before an upgrade keeps verifying. A non-NULL value is real
 * content and stays in the digest. Append only; never remove an entry.
 */
const DIGEST_COLUMNS_ADDED_AFTER_FIRST_FORK_RELEASE: Readonly<
  Record<string, readonly string[]>
> = {
  [FORK_RELATION_NAMES.recordedClock]: [RECORDED_ANCHOR_RETENTION_COLUMN],
};

/** The relations every target holds, since the first baseline required them. */
const REQUIRED_RELATION_TABLES = requireDefined(DIGEST_BASELINES[0]);
const CURRENT_DIGEST_BASELINE = requireDefined(DIGEST_BASELINES.at(-1));

type JsonRow = Readonly<Record<string, unknown>>;
type RowEnvelope = Readonly<{ row: JsonRow }>;
type ColumnRow = Readonly<{ column_name: string }>;
type ExistsRow = Readonly<{ present: boolean }>;
type IsolationRow = Readonly<{ transaction_isolation: string }>;
type IndexRow = Readonly<{ indexname: string }>;
type LockRow = Readonly<{ acquired: boolean }>;
type LedgerRow = Readonly<{
  graph_id: string;
  source_base: string;
  content_digest: string;
  copied_at: string;
}>;

/** Proof of a validated, unpublished target namespace. */
export type NamespaceForkProof = Readonly<{
  graphId: string;
  operationKey: string;
  sourceBase: BaseVersion;
  contentDigest: string;
  copiedAt: string;
}>;

/** The caller owns the target backend and decides when to publish it. */
export type NamespaceFork<G extends GraphDef> = Readonly<{
  store: Store<G>;
  proof: NamespaceForkProof;
  /** Discard an unchanged private target and its operation key atomically. */
  abort: () => Promise<void>;
}>;

function queryRows<T>(
  source: StatementSource,
  query: SqlFragment,
): Promise<readonly T[]> {
  return dispatch<T>(source, "execute", asCompiledRowsSql(query));
}

/** The only vector storage a fork can copy is bundled pgvector. */
function vectorStorageOf(
  source: BackendFactsSource,
): "none" | "pgvector" | "custom" {
  const strategy = operationFacts(source).vectorStrategy;
  if (strategy === undefined) return "none";
  return strategy === pgvectorStrategy ? "pgvector" : "custom";
}

function assertDefaultTables(source: BackendFactsSource): void {
  const facts = operationFacts(source);
  const fulltextStrategy = facts.fulltextStrategy;
  if (
    facts.dialect !== "postgres" ||
    vectorStorageOf(source) === "custom" ||
    (fulltextStrategy !== undefined && fulltextStrategy !== tsvectorStrategy)
  ) {
    throw new BranchError(
      "Namespace fork supports bundled PostgreSQL tables with the bundled pgvector and tsvector storage only.",
    );
  }
  assertDefaultNameMap(facts.tableNames);
}

/**
 * The per-`(kind, field)` pgvector tables `graph` can own, written or not.
 * They are graph-scoped relations like the bundled ones, except that each
 * exists only once a slot is materialized.
 */
function vectorRelations(graph: GraphDef): readonly string[] {
  return resolveGraphVectorSlots(graph).map((slot) =>
    pgvectorStrategy.tableName(slot.graphId, slot.nodeKind, slot.fieldPath),
  );
}

/**
 * A graph with embedding fields forks only between backends with the same
 * vector storage: pgvector on both sides, or vector support disabled on both,
 * where embeddings live only in node properties. A vector-disabled source
 * never wrote the vector tables a pgvector target would search, and a
 * pgvector source's tables have nowhere to go on a vector-disabled target.
 */
function assertMatchingVectorStorage(
  graph: GraphDef,
  sourceBackend: BackendFactsSource,
  targetBackend: BackendFactsSource,
): void {
  if (resolveGraphVectorSlots(graph).length === 0) return;
  const source = vectorStorageOf(sourceBackend);
  const target = vectorStorageOf(targetBackend);
  if (source !== target) {
    throw new BranchError(
      `Namespace fork needs the same vector storage on source and target for this graph's embedding fields; the source has ${source} and the target has ${target}.`,
    );
  }
}

/**
 * Fulltext content lives in one database-shared table that exists only where
 * the fulltext stack is enabled. A fork copies whichever relations the source
 * provisions, so the target must provision the same set: a target without the
 * table would fail on the first read of it, and a source without it has no
 * content for a target's index to hold.
 */
function assertMatchingFulltextStorage(
  sourceBackend: BackendFactsSource,
  targetBackend: BackendFactsSource,
): void {
  const source = hasFulltextStorage(sourceBackend);
  const target = hasFulltextStorage(targetBackend);
  if (source !== target) {
    throw new BranchError(
      `Namespace fork needs the same fulltext storage on source and target; the source has fulltext ${source ? "enabled" : "disabled"} and the target has it ${target ? "enabled" : "disabled"}.`,
    );
  }
}

async function presentRelations(
  source: StatementSource,
  tables: readonly string[],
): Promise<ReadonlySet<string>> {
  if (tables.length === 0) return new Set();
  const rows = await queryRows<Readonly<{ name: string }>>(
    source,
    sql`SELECT name FROM unnest(${tables}::text[]) AS name WHERE to_regclass(quote_ident(name)) IS NOT NULL`,
  );
  return new Set(rows.map((row) => row.name));
}

/**
 * `relationTables` as `session`'s database provisions them. Every baseline
 * relation is required and kept as stated, so a missing one still fails
 * loudly; a relation that joined the inventory later is kept only where it
 * exists, since a target prepared before it did holds no rows in it.
 */
async function provisionedRelationTables(
  source: StatementSource,
  relationTables: readonly string[],
): Promise<readonly string[]> {
  const present = await presentRelations(
    source,
    relationTables.filter((table) => !REQUIRED_RELATION_TABLES.has(table)),
  );
  return relationTables.filter(
    (table) => REQUIRED_RELATION_TABLES.has(table) || present.has(table),
  );
}

/** A relation that does not exist yet holds no rows for any graph. */
async function vectorGraphRows(
  source: StatementSource,
  tables: readonly string[],
  graphId: string,
): Promise<readonly (readonly [string, readonly JsonRow[]])[]> {
  const present = await presentRelations(source, tables);
  const relations: (readonly [string, readonly JsonRow[]])[] = [];
  for (const table of tables) {
    relations.push([
      table,
      present.has(table) ? await graphRows(source, table, graphId) : [],
    ]);
  }
  return relations;
}

function assertDefaultNameMap(names: object | undefined): void {
  if (names === undefined) return;
  const expectedByKey = new Map(Object.entries(defaultPostgresTableNames));
  for (const [key, actual] of Object.entries(names)) {
    if (actual !== expectedByKey.get(key)) {
      throw new BranchError(
        `Namespace fork cannot copy custom table mapping ${key}.`,
      );
    }
  }
}

async function columns(
  source: StatementSource,
  table: string,
): Promise<readonly string[]> {
  const rows = await queryRows<ColumnRow>(
    source,
    sql`SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = ${table} AND is_generated = 'NEVER' ORDER BY ordinal_position`,
  );
  if (rows.length === 0)
    throw new BranchError(
      `Namespace fork requires relation ${table} in the bundled PostgreSQL schema.`,
    );
  return rows.map((row) => row.column_name);
}

async function graphRows(
  source: StatementSource,
  table: string,
  graphId: string,
): Promise<readonly JsonRow[]> {
  const rows = await queryRows<RowEnvelope>(
    source,
    sql`SELECT to_jsonb(row) AS row FROM ${sql.identifier(table)} AS row WHERE graph_id = ${graphId}`,
  );
  return rows.map((entry) => entry.row);
}

/** The row as the digest reads it: late-added columns omitted while NULL. */
function digestedRow(table: string, row: JsonRow): JsonRow {
  const lateColumns =
    DIGEST_COLUMNS_ADDED_AFTER_FIRST_FORK_RELEASE[table] ?? [];
  if (!lateColumns.some((column) => row[column] === null)) return row;
  return Object.fromEntries(
    Object.entries(row).filter(
      ([column, value]) => !(lateColumns.includes(column) && value === null),
    ),
  );
}

async function digestRows(
  table: string,
  rows: readonly JsonRow[],
): Promise<string> {
  return sha256Hex(
    JSON.stringify(
      rows.map((row) => JSON.stringify(digestedRow(table, row))).sort(),
    ),
    32,
  );
}

/** One relation's rows for the forked graph, as the content digest reads them. */
type DigestedRelation = readonly [table: string, rows: readonly JsonRow[]];

/**
 * THE content digest of a forked graph: one `[table, rowDigest]` entry per
 * graph-scoped relation in copy order, then one per vector table. The copy
 * (hashing the source snapshot) and every verification (hashing the target)
 * assemble it here, so they cannot disagree about which relations it names.
 *
 * A graph-scoped relation outside `baseline` is left out while it holds no
 * rows; see {@link FIRST_DIGEST_BASELINE_RELATION_KEYS} for why.
 */
async function forkContentDigest(
  relations: readonly DigestedRelation[],
  vectors: readonly DigestedRelation[],
  baseline: ReadonlySet<string> = CURRENT_DIGEST_BASELINE,
): Promise<string> {
  const digests: [string, string][] = [];
  for (const [table, rows] of relations) {
    if (rows.length === 0 && !baseline.has(table)) continue;
    digests.push([table, await digestRows(table, rows)]);
  }
  for (const [table, rows] of vectors) {
    digests.push([table, await digestRows(table, rows)]);
  }
  return sha256Hex(JSON.stringify(digests), 32);
}

/**
 * The graph-scoped relations' forked rows on `session`, in copy order. A
 * relation that joined the inventory after the digest baseline may not exist
 * on a target prepared before it did; it then holds no rows.
 */
async function forkedGraphRows(
  source: StatementSource,
  graph: GraphDef,
  relationTables: readonly string[],
): Promise<readonly DigestedRelation[]> {
  const provisioned = new Set(
    await provisionedRelationTables(source, relationTables),
  );
  const relations: DigestedRelation[] = [];
  for (const table of relationTables) {
    relations.push([
      table,
      provisioned.has(table) ?
        forkedRows(graph, table, await graphRows(source, table, graph.id))
      : [],
    ]);
  }
  return relations;
}

async function digestGraph(
  source: StatementSource,
  graph: GraphDef,
  relationTables: readonly string[],
): Promise<string> {
  return forkContentDigest(
    await forkedGraphRows(source, graph, relationTables),
    await vectorGraphRows(source, vectorRelations(graph), graph.id),
  );
}

/** Whether the forked graph on `session` still hashes to a recorded proof, under any baseline. */
async function matchesRecordedDigest(
  source: StatementSource,
  graph: GraphDef,
  relationTables: readonly string[],
  recorded: string,
): Promise<boolean> {
  const relations = await forkedGraphRows(source, graph, relationTables);
  const vectors = await vectorGraphRows(
    source,
    vectorRelations(graph),
    graph.id,
  );
  for (const baseline of DIGEST_BASELINES) {
    if ((await forkContentDigest(relations, vectors, baseline)) === recorded)
      return true;
  }
  return false;
}

/**
 * The index a materialization row records as built, resolved against the
 * graph's declarations. Rows for failed or in-flight builds are skipped: the
 * copied row describes an index that does not exist anywhere.
 */
type MaterializedIndex = Readonly<{
  declaration: IndexDeclaration;
  physicalName: string;
}>;

function vectorIndexSlot(
  declaration: IndexDeclaration & Readonly<{ entity: "vector" }>,
  graphId: string,
): VectorSlot {
  const { concurrent: _concurrent, ...slot } = vectorIndexParams(
    declaration,
    graphId,
    false,
  );
  return slot;
}

function declarationsByStatusKey(
  graph: GraphDef,
): ReadonlyMap<string, IndexDeclaration> {
  return new Map(
    (graph.indexes ?? []).map((declaration) => [
      indexMaterializationStatusKey(declaration, graph.id),
      declaration,
    ]),
  );
}

/**
 * IVFFlat clusters the rows present when it is built, so an IVFFlat index
 * built on an empty target table has poor recall. It is built after the copy
 * instead, by `materializeIndexes()` on the forked store.
 */
function isBuiltAfterCopy(declaration: IndexDeclaration): boolean {
  return declaration.entity === "vector" && declaration.indexType === "ivfflat";
}

/**
 * The rows of `table` a fork carries to the target. Materialization records
 * for indexes built after the copy stay behind: the target records its own
 * when `materializeIndexes()` builds them. Copy and digest both go through
 * here, so a record the target writes later never changes the digest that
 * retries and `abort()` verify.
 */
function forkedRows(
  graph: GraphDef,
  table: string,
  rows: readonly JsonRow[],
): readonly JsonRow[] {
  if (table !== INDEX_MATERIALIZATIONS_TABLE) return rows;
  const declarations = declarationsByStatusKey(graph);
  return rows.filter((row) => {
    const statusKey = row["index_name"];
    const declaration =
      typeof statusKey === "string" ? declarations.get(statusKey) : undefined;
    return declaration === undefined || !isBuiltAfterCopy(declaration);
  });
}

function materializedIndexes(
  graph: GraphDef,
  rows: readonly JsonRow[],
): readonly MaterializedIndex[] {
  const declarations = declarationsByStatusKey(graph);
  return forkedRows(graph, INDEX_MATERIALIZATIONS_TABLE, rows)
    .filter((row) => row["materialized_at"] !== null)
    .map((row) => {
      const statusKey = row["index_name"];
      const declaration =
        typeof statusKey === "string" ? declarations.get(statusKey) : undefined;
      if (declaration === undefined)
        throw new BranchError(
          `Namespace fork cannot resolve materialized index ${String(statusKey)} against this graph's declarations.`,
        );
      return {
        declaration,
        physicalName:
          declaration.entity === "vector" ?
            pgvectorIndexName(vectorIndexSlot(declaration, graph.id))
          : declaration.name,
      };
    });
}

async function assertPhysicalIndexes(
  source: StatementSource,
  graph: GraphDef,
  rows: readonly JsonRow[],
): Promise<void> {
  const physical = await queryRows<IndexRow>(
    source,
    sql`SELECT indexname FROM pg_indexes WHERE schemaname = current_schema()`,
  );
  const present = new Set(physical.map((row) => row.indexname));
  for (const { physicalName } of materializedIndexes(graph, rows)) {
    if (!present.has(physicalName)) {
      throw new BranchError(
        `Target database lacks materialized graph index ${physicalName}; prepare it with prepareNamespaceForkTarget.`,
      );
    }
  }
}

function isForkableContribution(
  row: JsonRow,
  vectorTables: readonly string[],
): boolean {
  const logicalName = row["logical_name"];
  const tableName = row["table_name"];
  if (row["owner"] === "tsvector") {
    return logicalName === "fulltext" && tableName === FULLTEXT_TABLE;
  }
  return (
    row["owner"] === "pgvector" &&
    typeof logicalName === "string" &&
    logicalName.startsWith(`${VECTOR_CONTRIBUTION_PREFIX}:`) &&
    typeof tableName === "string" &&
    vectorTables.includes(tableName)
  );
}

async function assertSupportedContributions(
  targetSource: StatementSource,
  graph: GraphDef,
  rows: readonly JsonRow[],
): Promise<void> {
  const vectorTables = vectorRelations(graph);
  for (const row of rows) {
    if (!isForkableContribution(row, vectorTables)) {
      throw new BranchError(
        "Namespace fork can copy only bundled tsvector and pgvector contribution tables.",
      );
    }
  }
  const required = rows.map((row) => String(row["table_name"]));
  const present = await presentRelations(targetSource, required);
  for (const table of required) {
    if (!present.has(table))
      throw new BranchError(
        `Target database lacks contribution table ${table}; prepare it with prepareNamespaceForkTarget.`,
      );
  }
}

async function assertEmpty(
  source: StatementSource,
  graph: GraphDef,
  relationTables: readonly string[],
): Promise<void> {
  const presentVectorTables = await presentRelations(
    source,
    vectorRelations(graph),
  );
  for (const table of [
    ...(await provisionedRelationTables(source, relationTables)),
    ...presentVectorTables,
  ]) {
    const rows = await queryRows<ExistsRow>(
      source,
      sql`SELECT EXISTS(SELECT 1 FROM ${sql.identifier(table)} WHERE graph_id = ${graph.id}) AS present`,
    );
    if (rows[0]?.present !== false)
      throw new BranchError(
        "Namespace fork target already contains this graph; use the same operation key to retry.",
      );
  }
}

async function insertRows(
  source: StatementSource,
  table: string,
  rows: readonly JsonRow[],
): Promise<void> {
  if (rows.length === 0) return;
  const names = await columns(source, table);
  if (!names.includes("graph_id"))
    throw new BranchError(
      `Namespace fork relation ${table} is not graph-scoped.`,
    );
  const selected = sql.join(
    names.map((name) => sql.identifier(name)),
    sql`, `,
  );
  for (let offset = 0; offset < rows.length; offset += 128) {
    const chunk = rows.slice(offset, offset + 128);
    await queryRows(
      source,
      sql`INSERT INTO ${sql.identifier(table)} (${selected}) SELECT ${selected} FROM jsonb_populate_recordset(NULL::${sql.identifier(table)}, ${JSON.stringify(chunk)}::jsonb)`,
    );
  }
}

function proofFromLedger(
  row: LedgerRow,
  operationKey: string,
): NamespaceForkProof {
  let decodedBase: unknown;
  try {
    decodedBase = JSON.parse(row.source_base);
  } catch (error) {
    throw new BranchError(
      "Namespace fork operation ledger contains an invalid base token.",
      { cause: error },
    );
  }
  if (typeof decodedBase !== "string") {
    throw new BranchError(
      "Namespace fork operation ledger contains an invalid base token.",
    );
  }
  return {
    graphId: row.graph_id,
    operationKey,
    sourceBase: decodedBase as BaseVersion,
    contentDigest: row.content_digest,
    copiedAt: row.copied_at,
  };
}

function targetStoreOptions<G extends GraphDef>(
  source: Store<G>,
): StoreOptions {
  const { recordedRead: _recordedRead, ...inherited } =
    source.workingCopyOptions;
  return { ...inherited, history: true };
}

async function assertRecordedAnchor<G extends GraphDef>(
  operation: Operation,
  store: Store<G>,
  expectedBase: BaseVersion,
  message: string,
): Promise<void> {
  const [origin, revision, activeVersion] = await settleAll([
    () =>
      readRevisionOriginFrom(operation, store.revisionSchema, store.graphId),
    () => readRecordedClockFrom(operation, store.revisionSchema, store.graphId),
    () => readActiveSchemaVersion(operation, store.graphId),
  ]);
  if (
    origin !== revisionOriginOf(expectedBase) ||
    revision !== revisionAnchorOf(expectedBase) ||
    activeVersion !== schemaActiveVersionOf(expectedBase)
  ) {
    throw new BranchError(message);
  }
}

function namespaceForkResult<G extends GraphDef>(
  store: Store<G>,
  targetBackend: GraphBackend,
  proof: NamespaceForkProof,
): NamespaceFork<G> {
  const relationTables = forkRelationTables(targetBackend);
  return {
    store,
    proof,
    abort: async () => {
      await targetBackend.transaction(
        async (targetTransaction: StoreTransactionBackend) => {
          return withDirectSession(targetTransaction, async (targetTx) => {
            const ledger = await queryRows<LedgerRow>(
              targetTx,
              sql`SELECT graph_id, source_base, content_digest, copied_at::text FROM ${sql.identifier(FORK_LEDGER)} WHERE operation_key = ${proof.operationKey} FOR UPDATE`,
            );
            if (ledger[0] === undefined) {
              await assertEmpty(targetTx, store.graph, relationTables);
              return;
            }
            const ledgerProof = proofFromLedger(ledger[0], proof.operationKey);
            if (
              ledger[0].graph_id !== proof.graphId ||
              ledgerProof.sourceBase !== proof.sourceBase ||
              ledger[0].content_digest !== proof.contentDigest ||
              !(await matchesRecordedDigest(
                targetTx,
                store.graph,
                relationTables,
                proof.contentDigest,
              ))
            ) {
              throw new BranchError(
                "Namespace fork abort found a changed target namespace.",
              );
            }
            for (const table of await presentRelations(
              targetTx,
              vectorRelations(store.graph),
            )) {
              await queryRows(
                targetTx,
                sql`DELETE FROM ${sql.identifier(table)} WHERE graph_id = ${proof.graphId}`,
              );
            }
            const journal = REVISION_CHANGES_TABLE;
            for (const table of await provisionedRelationTables(
              targetTx,
              relationTables,
            )) {
              if (table === journal) continue;
              await queryRows(
                targetTx,
                sql`DELETE FROM ${sql.identifier(table)} WHERE graph_id = ${proof.graphId}`,
              );
            }
            await queryRows(
              targetTx,
              sql`DELETE FROM ${sql.identifier(journal)} WHERE graph_id = ${proof.graphId}`,
            );
            await queryRows(
              targetTx,
              sql`DELETE FROM ${sql.identifier(FORK_LEDGER)} WHERE operation_key = ${proof.operationKey}`,
            );
          });
        },
      );
    },
  };
}

async function assertIndependentDatabase(
  sourceTx: StatementSource,
  targetBackend: GraphBackend,
  graphId: string,
): Promise<void> {
  const aliasKey = crypto.randomUUID();
  await queryRows(
    sourceTx,
    asControlSql(
      sql`SELECT pg_advisory_xact_lock(hashtext(${graphId}), hashtext(${aliasKey}))`,
    ),
  );
  await targetBackend.transaction(
    async (targetTransaction: StoreTransactionBackend) => {
      return withDirectSession(targetTransaction, async (targetTx) => {
        const aliasProbe = await queryRows<LockRow>(
          targetTx,
          asControlSql(
            sql`SELECT pg_try_advisory_xact_lock(hashtext(${graphId}), hashtext(${aliasKey})) AS acquired`,
          ),
        );
        if (aliasProbe[0]?.acquired !== true) {
          throw new BranchError(
            "Namespace fork target connects to the source database; allocate an independent database.",
          );
        }
      });
    },
  );
}

/**
 * Prepares a private target to receive `source`'s graph, with an owner
 * connection, before any runtime fork. Installs the retry ledger, creates the
 * graph's pgvector tables, and builds every index the source has materialized
 * for the graph with the DDL the source used, except IVFFlat indexes, which
 * need the copied rows and are built afterwards by `materializeIndexes()` on
 * the forked store. It writes no graph rows and no materialization records:
 * the fork copies those, and refuses a target that already has any.
 * Idempotent.
 */
export async function prepareNamespaceForkTarget<G extends GraphDef>(
  source: Store<G>,
  targetBackend: GraphBackend,
): Promise<void> {
  const sourceBackend = backendDerivationRoot(
    storeBackend(source),
  ) as GraphBackend;
  assertDefaultTables(sourceBackend);
  assertDefaultTables(targetBackend);
  assertMatchingVectorStorage(source.graph, sourceBackend, targetBackend);
  assertMatchingFulltextStorage(sourceBackend, targetBackend);
  if (!hasStatement(entryOperation(targetBackend), "executeDdl"))
    throw new BranchError(
      "Namespace fork target does not support owner-side provisioning.",
    );
  // The replay set is fixed by what the source materialized, and the target
  // must be able to build every entry of it: refused here, through the same
  // gate `materializeIndexes` uses, before the target sees any DDL.
  const recorded = await withBackendRead(sourceBackend, (operation) =>
    graphRows(operation, INDEX_MATERIALIZATIONS_TABLE, source.graphId),
  );
  const replayed = materializedIndexes(source.graph, recorded);
  assertDateIndexExpressionsSupported(
    targetBackend.capabilities,
    replayed.map(({ declaration }) => declaration),
    "prepareNamespaceForkTarget()",
  );
  const ledgerDdl = `CREATE TABLE IF NOT EXISTS ${FORK_LEDGER} (
    operation_key text PRIMARY KEY, graph_id text NOT NULL, source_base text NOT NULL,
    content_digest text NOT NULL, copied_at timestamptz NOT NULL DEFAULT now())`;
  await withBackendWrite(targetBackend, async (operation) => {
    await dispatch(operation, "executeDdl", ledgerDdl);

    const slots =
      vectorStorageOf(operation) === "pgvector" ?
        resolveGraphVectorSlots(source.graph)
      : [];
    for (const slot of slots) {
      for (const contribution of pgvectorStrategy.ownedTables(slot)) {
        for (const statement of contribution.createDdl)
          await dispatch(operation, "executeDdl", statement);
      }
    }

    for (const { declaration } of replayed) {
      if (declaration.entity === "vector") {
        const statement = pgvectorStrategy.buildCreateIndex?.(
          vectorIndexSlot(declaration, source.graphId),
        );
        if (statement !== undefined) await queryRows(operation, statement);
        continue;
      }
      if (declaration.method === "trigram")
        await ensureTrigramExtension(operation);
      await dispatch(
        operation,
        "executeDdl",
        compileIndexDDL(
          declaration,
          targetBackend.dialect,
          relationalIndexDdlOptions(operation, false),
        ),
      );
    }
  });
}

async function assertForkLedgerInstalled(
  source: StatementSource,
): Promise<void> {
  const rows = await queryRows<Readonly<{ present: boolean }>>(
    source,
    sql`SELECT to_regclass(${FORK_LEDGER}) IS NOT NULL AS present`,
  );
  if (rows[0]?.present !== true)
    throw new BranchError(
      "Namespace fork retry ledger is missing; prepare the target with prepareNamespaceForkTarget before runtime use.",
    );
}

/**
 * Copy one graph from a history-enabled Store to a pre-provisioned, private,
 * independent PostgreSQL backend. The backend must have the same bundled
 * TypeGraph schema and any graph indexes already provisioned. The operation
 * key is durable on the target: repeating it returns the original proof after
 * validating that the target still has exactly the copied content.
 *
 * The source may advance after the snapshot cut. The returned base token
 * identifies the copied cut, rather than imposing a write freeze on source.
 */
export async function forkGraphNamespace<G extends GraphDef>(
  source: Store<G>,
  targetBackend: GraphBackend,
  operationKey: string,
): Promise<NamespaceFork<G>> {
  if (operationKey.length === 0)
    throw new BranchError("Namespace fork operation key must be nonempty.");
  if (!source.historyEnabled || !source.revisionTrackingEnabled) {
    throw new BranchError(
      "Namespace fork requires a history-enabled source store with revision tracking.",
    );
  }
  // History captures through a derived write overlay. Its transaction scope
  // intentionally withholds raw SQL; this read-only snapshot uses the audited
  // root backend from which that overlay was derived.
  const sourceBackend = backendDerivationRoot(
    storeBackend(source),
  ) as GraphBackend;
  assertDefaultTables(sourceBackend);
  assertDefaultTables(targetBackend);
  assertMatchingVectorStorage(source.graph, sourceBackend, targetBackend);
  assertMatchingFulltextStorage(sourceBackend, targetBackend);
  assertDefaultNameMap(source.revisionSchema.tables);
  const relationTables = forkRelationTables(sourceBackend);
  const targetStore = createStore(
    source.graph,
    targetBackend,
    targetStoreOptions(source),
  );
  if (sourceBackend === targetBackend)
    throw new BranchError(
      "Namespace fork target must be an independent backend.",
    );
  if (
    isBackendDerivedFrom(sourceBackend, targetBackend) ||
    isBackendDerivedFrom(targetBackend, sourceBackend) ||
    sharesSerializedTransactionResource(sourceBackend, targetBackend)
  ) {
    throw new BranchError(
      "Namespace fork source and target share one backend transaction resource.",
    );
  }
  // Run the physical alias probe before creating even the operation ledger.
  await sourceBackend.transaction(
    async (sourceTx: StoreTransactionBackend) =>
      withDirectSession(sourceTx, (sourceOperation) =>
        assertIndependentDatabase(
          sourceOperation,
          targetBackend,
          source.graphId,
        ),
      ),
    { accessMode: "read_only" },
  );
  await withBackendRead(targetBackend, (operation) =>
    assertForkLedgerInstalled(operation),
  );

  const existing = await withBackendRead(targetBackend, (operation) =>
    queryRows<LedgerRow>(
      operation,
      sql`SELECT graph_id, source_base, content_digest, copied_at::text FROM ${sql.identifier(FORK_LEDGER)} WHERE operation_key = ${operationKey}`,
    ),
  );
  if (existing[0] !== undefined) {
    const ledgerProof = await targetBackend.transaction(
      async (targetTransaction: StoreTransactionBackend) => {
        return withDirectSession(targetTransaction, async (targetOp) => {
          const locked = await queryRows<LedgerRow>(
            targetOp,
            sql`SELECT graph_id, source_base, content_digest, copied_at::text FROM ${sql.identifier(FORK_LEDGER)} WHERE operation_key = ${operationKey} FOR UPDATE`,
          );
          const row = locked[0];
          if (row?.graph_id !== source.graphId)
            throw new BranchError(
              "Namespace fork operation key no longer belongs to this graph.",
            );
          const proof = proofFromLedger(row, operationKey);
          await assertRecordedAnchor(
            targetOp,
            targetStore,
            proof.sourceBase,
            "Namespace fork retry found an invalid source base token on target.",
          );
          if (
            !(await matchesRecordedDigest(
              targetOp,
              source.graph,
              relationTables,
              proof.contentDigest,
            ))
          )
            throw new BranchError(
              "Namespace fork retry found a changed target namespace.",
            );
          return proof;
        });
      },
      { isolationLevel: "repeatable_read" },
    );
    const result = namespaceForkResult(targetStore, targetBackend, ledgerProof);
    return result;
  }

  // A pre-cut token detects a write that lands between stamping and the
  // repeatable-read snapshot. A write after the cut may proceed unhindered.
  const stampedBase = await computeBaseVersion(source);
  const proof = await sourceBackend.transaction(
    async (sourceTransaction: StoreTransactionBackend) => {
      // Two native transactions are open at once below — this one on the
      // source and one on the target — so each opens its own session where
      // it opens, and the fork enters one operation of each.
      return withDirectSession(sourceTransaction, async (sourceOp) => {
        const isolation = await queryRows<IsolationRow>(
          sourceOp,
          sql`SHOW transaction_isolation`,
        );
        if (
          isolation[0]?.transaction_isolation !== "repeatable read" &&
          isolation[0]?.transaction_isolation !== "serializable"
        ) {
          throw new BranchError(
            "Namespace fork source transaction did not obtain repeatable-read isolation.",
          );
        }
        await assertRecordedAnchor(
          sourceOp,
          source,
          stampedBase,
          "Source advanced before the namespace fork snapshot; retry with the same operation key.",
        );
        await assertIndependentDatabase(
          sourceOp,
          targetBackend,
          source.graphId,
        );
        return targetBackend.transaction(
          async (targetTransaction: StoreTransactionBackend) => {
            return withDirectSession(targetTransaction, async (targetTx) => {
              await assertEmpty(targetTx, source.graph, relationTables);
              const copiedRows = new Map<string, readonly JsonRow[]>();
              for (const table of relationTables) {
                if (table === REVISION_CHANGES_TABLE) continue;
                const rows = forkedRows(
                  source.graph,
                  table,
                  await graphRows(sourceOp, table, source.graphId),
                );
                if (table === CONTRIBUTION_MATERIALIZATIONS_TABLE)
                  await assertSupportedContributions(
                    targetTx,
                    source.graph,
                    rows,
                  );
                if (table === INDEX_MATERIALIZATIONS_TABLE)
                  await assertPhysicalIndexes(targetTx, source.graph, rows);
                copiedRows.set(table, rows);
                await insertRows(targetTx, table, rows);
              }
              // The destination triggers may have journaled the copied node, edge,
              // and identity rows. Replace those mechanical entries with the exact
              // source journal snapshot before checking the digest.
              await queryRows(
                targetTx,
                sql`DELETE FROM ${sql.identifier(REVISION_CHANGES_TABLE)} WHERE graph_id = ${source.graphId}`,
              );
              const sourceJournalRows = await graphRows(
                sourceOp,
                REVISION_CHANGES_TABLE,
                source.graphId,
              );
              copiedRows.set(REVISION_CHANGES_TABLE, sourceJournalRows);
              await insertRows(
                targetTx,
                REVISION_CHANGES_TABLE,
                sourceJournalRows,
              );
              const copiedVectors = await vectorGraphRows(
                sourceOp,
                vectorRelations(source.graph),
                source.graphId,
              );
              for (const [table, rows] of copiedVectors) {
                await insertRows(targetTx, table, rows);
              }
              const snapshotDigest = await forkContentDigest(
                relationTables.map((table) => [
                  table,
                  copiedRows.get(table) ?? [],
                ]),
                copiedVectors,
              );
              const targetDigest = await digestGraph(
                targetTx,
                source.graph,
                relationTables,
              );
              if (targetDigest !== snapshotDigest)
                throw new BranchError(
                  "Namespace fork target validation disagrees with the source snapshot.",
                );
              const copied = await queryRows<LedgerRow>(
                targetTx,
                sql`INSERT INTO ${sql.identifier(FORK_LEDGER)} (operation_key, graph_id, source_base, content_digest) VALUES (${operationKey}, ${source.graphId}, ${JSON.stringify(stampedBase)}, ${snapshotDigest}) RETURNING graph_id, source_base, content_digest, copied_at::text`,
              );
              const entry = copied[0];
              if (entry === undefined)
                throw new BranchError(
                  "Namespace fork operation ledger did not return its proof.",
                );
              return proofFromLedger(entry, operationKey);
            });
          },
        );
      });
    },
    { isolationLevel: "repeatable_read", accessMode: "read_only" },
  );

  // The in-snapshot token fence and complete row digest were checked before
  // target commit. No postcommit validation may turn a successful copy into
  // an error while leaving a populated private target behind.
  return namespaceForkResult(targetStore, targetBackend, proof);
}
