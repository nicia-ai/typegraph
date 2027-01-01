/**
 * TypeGraph-owned PostgreSQL table-backed working copies. The ledger lives in
 * the caller's database; each allocation gets its own complete table set.
 */
import { getTableName } from "drizzle-orm";

import type { GraphDef } from "../../core/define-graph";
import { resolveGraphVectorSlots } from "../../core/embedding";
import { BaseSchemaMigrationError, ConfigurationError } from "../../errors";
import {
  compareBaseVersionAtTarget,
  computeBaseVersion,
} from "../../graph-merge/base-version";
import type {
  DurableBranchOrigin,
  DurableWorkingCopyStrategy,
} from "../../graph-merge/durable-branch";
import {
  assertGraphMatchesAttestedOrigin,
  durableOriginsEqual,
} from "../../graph-merge/durable-branch";
import {
  BranchError,
  DurableEvidenceUndeliveredError,
} from "../../graph-merge/errors";
import {
  storeBackend,
  wrapWithManagedClose,
} from "../../graph-merge/typegraph-internal";
import type { BaseVersion } from "../../graph-merge/types";
import type {
  MakeBackend,
  WorkingCopyStrategy,
} from "../../graph-merge/working-copy";
import {
  bindRelationalIndexNameResolver,
  bindRelationalIndexNames,
  indexNameCollisionError,
  relationalIndexIdentity,
} from "../../indexes/physical-name";
import { resolveSystemIndexNames } from "../../indexes/system";
import type { IndexDeclaration } from "../../indexes/types";
import { tsvectorStrategy } from "../../query/dialect/fulltext-strategy";
import {
  allocationVectorTablePrefix,
  createPgvectorStrategyForAllocation,
  isPgvectorStrategy,
} from "../../query/dialect/vector/pgvector-strategy";
import type {
  VectorSlot,
  VectorStrategy,
} from "../../query/dialect/vector-strategy";
import { sql, type SqlFragment } from "../../query/sql-fragment";
import { markFixedSchemaWorkingCopyBackend } from "../../store/fixed-schema-working-copy";
import {
  enterOperation,
  openRootTransaction,
} from "../../store/operation-scope";
import {
  createStore,
  createStoreWithSchema,
  type Store,
} from "../../store/store";
import type { StoreOptions, WorkingCopyOptions } from "../../store/types";
import { formatBaseSchemaVersion } from "../../utils/base-schema-version";
import { sha256Hex } from "../../utils/hash";
import { err, ok, type Result } from "../../utils/result";
import { settleAll } from "../../utils/settle-all";
import { WORKING_COPY_LEDGER_TABLE } from "../copies-outside-graph";
import { deriveBackend } from "../derive-backend";
import type { TransactionLocalSetting } from "../transaction-local-settings";
import type { VectorIndexType, VectorMetric } from "../types";
import type {
  GraphBackend,
  TransactionBackend,
  TransactionOptions,
} from "../types";
import { CURRENT_BASE_SCHEMA_VERSION } from "./base-schema";
import {
  generatePostgresBaseSchemaMarkerSQL,
  postgresContributions,
  quoteDdlIdentifier,
} from "./ddl";
import {
  allocationSchemaOfBackend,
  allocationSearchPath,
  bindNamesToAllocationSchema,
} from "./postgres-allocation-schema";
import {
  type PostgresCloneAction,
  resolvePostgresCloneActions,
} from "./postgres-clone-policy";
import { postgresTableLockSql } from "./postgres-fence-sql";
import {
  ALLOCATION_LOCK_TRANSACTION_OPTIONS,
  lockAllocation,
} from "./postgres-working-copy-lock";
import {
  allocationNames,
  allocationPhysicalPrefix,
} from "./postgres-working-copy-names";
import {
  allocationRemovedError,
  createPostgresOperationCapability,
  hasUndeliveredEvidence,
  type OperationAllocation,
  operationEvidenceCreateDdl,
  operationEvidenceRelation,
  operationEvidenceTableName,
  type PostgresWorkingCopyOperations,
} from "./postgres-working-copy-operations";
import {
  cleanupLockTimeout,
  type QuerySession,
  rows,
  sqlName,
  withUnitSettings,
} from "./postgres-working-copy-sql";
import {
  createPostgresTables,
  defaultPostgresTableNames,
  type PostgresTableNames,
  type PostgresTables,
} from "./schema/postgres";

/** Version 2 locators name the ledger schema; see {@link PostgresWorkingCopyLocator}. */
const FORMAT_VERSION = 2;
/** The released locator format, which names no ledger schema. */
const LEGACY_LOCATOR_VERSION = 1;
const STRATEGY_TYPE = "typegraph-postgres-tables";
const DEFAULT_CLEANUP_LOCK_TIMEOUT_MS = 5000;
const WORKING_COPY_ROLE_MISMATCH = "WORKING_COPY_ROLE_MISMATCH";
const WORKING_COPY_LEDGER_SCHEMA_UNTRUSTED =
  "WORKING_COPY_LEDGER_SCHEMA_UNTRUSTED";
/**
 * Ledger columns added after the first release. `prepareLedger` adds a missing
 * one to an existing ledger. A row written before `schema_name` existed carries
 * no schema and is resolved through the session that removes it; one written
 * before `operation_evidence` existed has no operation evidence relation.
 */
const ADDITIVE_LEDGER_COLUMNS = [
  { name: "vector_slots", definition: "jsonb NOT NULL DEFAULT '[]'::jsonb" },
  { name: "schema_name", definition: "text" },
  { name: "operation_evidence", definition: "boolean NOT NULL DEFAULT false" },
] as const;

type AllocationState = "allocating" | "sealed" | "ephemeral";
type VectorSlotManifest = Readonly<{
  graphId: string;
  nodeKind: string;
  fieldPath: string;
  dimensions: number;
  metric: VectorMetric;
  indexType: VectorIndexType;
  indexParams?: VectorSlot["indexParams"];
  tableName: string;
  ownedTableNames: readonly string[];
}>;
type AllocationRow = Readonly<{
  allocation_id: string;
  physical_prefix: string;
  ownership_token: string;
  state: AllocationState;
  origin: DurableBranchOrigin | undefined;
  history: boolean;
  revision_tracking: boolean;
  vector_slots: readonly VectorSlotManifest[];
  /** The schema the allocation lives in; null on a row written before it was recorded. */
  schema_name: string | null;
  /** False for an allocation provisioned before operation evidence existed. */
  operation_evidence: boolean;
  created_at: string;
}>;
/** A ledger row read through `control`, carrying the role that read it. */
type ObservedAllocationRow = AllocationRow & Readonly<{ control_role: string }>;
/** A ledger row of a sealed allocation, whose origin is therefore present. */
type SealedRow = ObservedAllocationRow &
  Readonly<{ origin: DurableBranchOrigin }>;
/** A sealed row resolved against the graph the caller supplies. */
type SealedAllocation = Readonly<{
  row: SealedRow;
  /** The ledger the row was read from; every later ledger statement uses it. */
  ledger: LedgerRelation;
  origin: DurableBranchOrigin;
  names: PostgresTableNames;
  /** Undefined for a row written before its schema was recorded. */
  schema: string | undefined;
  indexNames: ReadonlyMap<string, string>;
  vectorStrategy: VectorStrategy | undefined;
}>;
/** What one session reports about itself; only the session can say. */
type SessionFacts = Readonly<{ role: string; schema: string }>;

/**
 * The one ledger row projection, valid against a ledger of ANY release: the
 * columns added after the first release are read out of the row's own JSON, so
 * an older ledger yields their legacy defaults instead of a missing-column
 * error and no read needs DDL to have run first. The ledger must be aliased `l`.
 */
const ALLOCATION_COLUMNS = sql.raw(
  "allocation_id, physical_prefix, ownership_token, state, origin, history, revision_tracking, COALESCE(to_jsonb(l) -> 'vector_slots', '[]'::jsonb) AS vector_slots, COALESCE((to_jsonb(l) ->> 'operation_evidence')::boolean, false) AS operation_evidence, to_jsonb(l) ->> 'schema_name' AS schema_name, created_at::text",
);

/**
 * The one spelling of the ledger relation, always qualified by the schema that
 * holds it. Nothing addresses the ledger by its bare name, so no session's
 * `search_path` decides which ledger a statement reads or writes.
 *
 * A new allocation's ledger is the one in the schema it is allocated in: the
 * ledger is created there and the row written there, so that schema is a fact
 * of the allocation and every later statement about it (attestation, locking,
 * removal) carries it. A durable locator records it, and
 * `listUnsealedAllocations` and `abortAllocation` accept it, each only once
 * the manager trusts it (see `assertTrustedSchema`). A call that is
 * given no ledger schema (a version 1 locator, or a recovery call without the
 * option) uses the ledger `control`'s `search_path` resolves, observed once,
 * for every statement it issues; {@link resolveLedger} is the one owner of that
 * decision.
 */
type LedgerRelation = Readonly<{
  /** The schema that holds the ledger. */
  schema: string;
  /** The relation, for a query. */
  name: SqlFragment;
  /** The relation, for DDL and `to_regclass`. */
  ddlName: string;
}>;

function ledgerIn(schema: string): LedgerRelation {
  return {
    schema,
    name: sql`${sqlName(schema)}.${sqlName(WORKING_COPY_LEDGER_TABLE)}`,
    ddlName: `${quoteDdlIdentifier(schema)}.${quoteDdlIdentifier(WORKING_COPY_LEDGER_TABLE)}`,
  };
}

/**
 * A non-secret locator; only the ledger can map it to physical tables.
 *
 * A version 2 locator (written by this release) names `ledgerSchema`, the
 * schema whose ledger recorded the allocation: `control`'s current schema when
 * the branch was created. Every call by locator (seal, abort, reopen, destroy,
 * and the `operations` members) uses that ledger, whatever `control`'s
 * `search_path` resolves by then, once the manager trusts its schema (see
 * `PostgresWorkingCopyOptions.ledgerSchemas`); a schema it does not trust is
 * refused. A version 1 locator, written by an earlier
 * release, names none; it is still read and managed, and uses the ledger
 * `control`'s `search_path` resolves at the time of the call (the first schema
 * on the path that holds a ledger, or `control`'s current schema when none
 * does), as that release's unqualified ledger statements did. That schema must
 * pass the same trust check. A version 2 locator without a schema name, or a
 * version 1 locator with one, is refused with a `BranchError`.
 */
export type PostgresWorkingCopyLocator = Readonly<{
  allocationId: string;
  /** The schema holding the allocation's ledger; absent in a version 1 locator. */
  ledgerSchema?: string;
}>;

/** An unsealed allocation, which may still have an active owner. */
export type PostgresUnsealedAllocation = Readonly<{
  allocationId: string;
  createdAt: string;
  state: "allocating" | "ephemeral";
  /** The schema whose ledger lists it; pass it back to `abortAllocation`. */
  ledgerSchema: string;
}>;

/** Names the working-copy ledger a recovery call reads. */
export type PostgresWorkingCopyLedgerOptions = Readonly<{
  /**
   * The schema holding the ledger, which the manager must trust (see
   * `PostgresWorkingCopyOptions.ledgerSchemas`). Absent, the ledger `control`'s
   * `search_path` resolves at the time of the call: the first schema on the
   * path that holds a ledger, or `control`'s current schema when none does,
   * which the manager must trust too.
   */
  ledgerSchema?: string;
}>;

/**
 * `control` and `connect` must address the same PostgreSQL database as the
 * source. `control.transaction().execute` must support transactional DDL;
 * a separate root `executeDdl` port is not required. `connect` receives the
 * complete generated name map and must bind a new backend to those names: build
 * its tables with `createPostgresTables(names)` from the object it is handed,
 * not a copy, because that object carries the allocation's schema. For a
 * cloned or durable copy of a vector graph `connect` also receives the
 * allocation-scoped strategy, and for `makeBackend` it always does (the graph is
 * not known yet); pass it to `createPostgresBackend({ vector: vectorStrategy })`.
 * A `makeBackend` connection must bind that strategy or disable vector support
 * with `vector: false`; any other strategy could create tables the allocation
 * does not own. `connect` may use any Drizzle PostgreSQL driver that holds an
 * interactive transaction.
 *
 * Every allocation lives in one schema, the `control` session's current schema
 * when it is allocated, recorded in the ledger in that same schema. Every later
 * ledger statement about an allocation this manager made is qualified with it,
 * so a `control` session whose `search_path` changes while a copy is live still
 * removes the copy. A durable locator records the ledger's schema, so a call
 * by locator finds the same ledger after such a change too, once the manager
 * trusts that schema (see {@link PostgresWorkingCopyLocator} and
 * `ledgerSchemas`). `listUnsealedAllocations` and
 * `abortAllocation` read the ledger in the schema their `ledgerSchema` option
 * names, or the one `control`'s `search_path` resolves at the time of the call
 * without it;
 * each listed allocation carries the schema it was listed from. Provisioning, the connected
 * backend's DDL, the allocation's vector storage and removal all name that
 * schema explicitly, so a pooled connection's own `search_path` never decides
 * where an allocation's relations are created or dropped. The connection must
 * still resolve the allocation's tables, so its `search_path` must include
 * that schema. A backend `connect` builds over a caller's own transaction never
 * has that transaction's `search_path` rewritten: its lazy DDL (extension DDL
 * on the non-lock fence path included), schema writes, and schema adoption run
 * only when the session's current schema is the allocation's, and are refused
 * with a `ConfigurationError` (`ALLOCATION_SCHEMA_SESSION_MISMATCH`) otherwise.
 *
 * Removal (`close`, `abort`, `destroy`, `abortAllocation`) drops the relations
 * it finds in the allocation's schema and deletes the ledger row. It refuses,
 * keeping the row, with a `BranchError` naming the schemas when relations
 * carrying the allocation's reserved prefixes exist in any other schema (the
 * schema was renamed or the tables were moved), because deleting the row would
 * discard the only pointer to them. An allocation whose relations exist
 * nowhere has nothing left to recover, so its row is removed.
 *
 * `connect` runs after the allocation's tables exist, except for `makeBackend`,
 * which connects first so it can refuse a bad connection before it writes
 * anything.
 *
 * Every durable operation and every drop of an allocation (destroy,
 * `abortAllocation`, closing an ephemeral store or a `makeBackend` backend, and
 * cleanup after a failed allocation) takes a per-allocation lock that is sound
 * only under READ COMMITTED. They request it, then observe the isolation their
 * session actually runs at and refuse any other level with a
 * `ConfigurationError` whose `details.code` is
 * `WORKING_COPY_ISOLATION_UNSUPPORTED`; a `control` or `connect` wrapper must
 * therefore forward the transaction `isolationLevel` option. Cleanup after a
 * failed allocation swallows the refusal, leaving an orphan that
 * `listUnsealedAllocations` reports and `abortAllocation` removes.
 */
export type PostgresWorkingCopyOptions<G extends GraphDef> = Readonly<{
  control: GraphBackend;
  /**
   * Opens a backend over one allocation. Its session must run as the same
   * PostgreSQL role as `control`: a connected Store creates objects that only
   * their owner can drop, and `control` removes them. A different role is
   * refused with a `ConfigurationError` whose `details.code` is
   * `WORKING_COPY_ROLE_MISMATCH`, and the allocation is not left behind.
   */
  connect: (
    names: PostgresTableNames,
    allocation?: Readonly<{ vectorStrategy: VectorStrategy }>,
  ) => Promise<GraphBackend>;
  /** Names for source relations that the Store schema binding does not expose. */
  sourceTableNames?: Partial<PostgresTableNames>;
  /** Reattached process-local hooks and query options; physical names are owned here. */
  reopenOptions?: (graph: G) => PostgresWorkingCopyReopenOptions;
  /** A disposable clone skips ANALYZE by default. */
  refreshStatistics?: boolean;
  /**
   * Bounds every lock wait of the ledger statements a manager call issues on
   * `control`: preparing the ledger, the inventory read, seal, reopen's row
   * read, an allocation's claim and the provisioning DDL that follows it,
   * and destroy or abort, including the wait
   * behind an in-flight `operate` or `markDelivered` on the same allocation.
   * It holds whatever `lock_timeout` `control`'s session carries, 0 (wait
   * forever) included, and a `control` built over a caller's transaction gets
   * its own value back when the call returns. A statement that outwaits it
   * fails with the database's lock timeout, having committed nothing; retry
   * it once the holder settles. The ledger read of a `durable.operations`
   * member is not bounded by it. Defaults to 5000 ms.
   */
  cleanupLockTimeoutMs?: number;
  /**
   * Opts durable allocations into `durable.operations`: the host's opaque
   * mutation is applied by `apply` inside the same transaction that commits its
   * evidence. Absent, `durable.operations` is undefined.
   */
  operations?: PostgresWorkingCopyOperations<G>;
  /**
   * The schemas whose working-copy ledgers this manager may create, read,
   * write and remove allocations through: the schema a new allocation is
   * provisioned in (`control`'s current schema at the time), and the one a
   * durable locator, or the `ledgerSchema` option of
   * `listUnsealedAllocations` or `abortAllocation`, names. A
   * locator is stored data, so the schema it names is a claim, not a fact:
   * without this check a ledger forged in any schema the manager can read
   * could attest a caller's origin and point removal at another allocation's
   * tables.
   *
   * Absent, the manager trusts two schemas, read once from `control` by one
   * statement that `createPostgresWorkingCopyManager` starts when it builds
   * the manager: `control`'s current schema and the schema of the first
   * ledger on its `search_path` (the same schema, unless the current schema
   * holds no ledger and a later one on the path does). A later change to
   * `control`'s `search_path` does not change that set; build the manager
   * again to re-read it. If the read fails, every call that needs the set
   * fails with that error. Allocating in a schema never adds it to the set:
   * a manager whose `control` current schema changes after construction
   * allocates in the new schema only once it is listed here.
   *
   * Provisioning adopts an existing ledger in the allocation schema, so it
   * runs the same check first: an allocation whose schema is not trusted is
   * refused before any ledger statement or claim.
   *
   * The check runs before the schema is named in any statement: an untrusted
   * schema is refused with a `ConfigurationError` whose `details.code` is
   * `WORKING_COPY_LEDGER_SCHEMA_UNTRUSTED`, and no statement addresses it. A
   * ledger row whose `schema_name` names another schema is removed or
   * reopened only when that schema is trusted too. A call that names no
   * schema (a version 1 locator, or a recovery call without the option) uses
   * the ledger `control`'s `search_path` resolves at the time of the call,
   * and that schema passes the same check, against the list or the default.
   *
   * A deployment whose ledgers live in more than one schema, or whose
   * `control` path no longer resolves an allocation's schema (a manager
   * restarted with another `search_path`, or a schema dropped from it), lists
   * every such schema here, as does a manager that allocates after
   * `control`'s current schema changed. The list replaces the default, so it
   * must also name `control`'s own ledger schema when that is still used.
   *
   * This list is the trust boundary, and it is trusted as a whole. Every
   * schema on it (or in the frozen default) is trusted equally: a ledger row
   * names the schema its allocation lives in, so a role that can write the
   * ledger in any trusted schema can make the manager act on any allocation
   * in any trusted schema, including removing it past its undelivered-evidence
   * check. List only schemas whose ledger writers you trust equally; mutually
   * distrusting tenants need separate managers with disjoint lists. The check
   * does not authenticate a ledger's contents.
   */
  ledgerSchemas?: readonly string[];
}>;

/** Process-local behavior that can be rebound without changing allocation identity. */
export type PostgresWorkingCopyReopenOptions = Omit<
  WorkingCopyOptions,
  "schema" | "recordedRead"
>;

export type PostgresWorkingCopyManager<G extends GraphDef> = Readonly<{
  ephemeral: WorkingCopyStrategy<G>;
  /**
   * The PostgreSQL answer to `MakeBackend` for `branch`, `ingestionBranch`,
   * `planCandidateWriteSet`, and `branchForEvolution`. Each call allocates a
   * ledger-recorded, EMPTY, schema-mutable table set; closing the returned
   * backend drops it. A live allocation is listed by
   * `listUnsealedAllocations`, and `abortAllocation` removes one whose owner
   * crashed, including vector tables created after allocation.
   */
  makeBackend: MakeBackend;
  durable: DurableWorkingCopyStrategy<G, PostgresWorkingCopyLocator>;
  /**
   * Bounded, ordered inventory of unsealed allocations, including live ones,
   * in the ledger `ledgerSchema` names (by default the one `control`'s
   * `search_path` resolves). Empty, with no DDL issued, when that schema
   * holds no ledger: only allocation creates one.
   */
  listUnsealedAllocations: (
    options?: Readonly<{ after?: string; limit?: number }> &
      PostgresWorkingCopyLedgerOptions,
  ) => Promise<readonly PostgresUnsealedAllocation[]>;
  /**
   * Explicit recovery after the caller confirms no active owner uses this
   * allocation. Removes its relations from the allocation's schema and its
   * ledger row, including an allocation whose tables were dropped entirely.
   * Refuses with a `BranchError`, keeping the row, only while relations
   * carrying the allocation's reserved prefixes exist in another schema; the
   * error names the schemas found. Reads the ledger `ledgerSchema` names (by
   * default the one `control`'s `search_path` resolves); pass the `ledgerSchema`
   * `listUnsealedAllocations` reported. A schema holding no ledger reports
   * the allocation missing with a `BranchError` and creates none.
   */
  abortAllocation: (
    allocationId: string,
    options?: PostgresWorkingCopyLedgerOptions,
  ) => Promise<void>;
}>;

function strictCreateDdl(ddl: string): string {
  return ddl
    .replace("CREATE TABLE IF NOT EXISTS", "CREATE TABLE")
    .replace("CREATE UNIQUE INDEX IF NOT EXISTS", "CREATE UNIQUE INDEX")
    .replace("CREATE INDEX IF NOT EXISTS", "CREATE INDEX");
}

function relationNamesForTables(tables: PostgresTables): readonly string[] {
  return postgresContributions(tables).map(
    (contribution) => contribution.tableName,
  );
}

/** Enumerates every table contribution and validates the strategy's primary name. */
function ownedVectorTableNames(
  slot: VectorSlot,
  strategy: VectorStrategy,
): readonly string[] {
  const tableNames = strategy.ownedTables(slot).map((item) => item.tableName);
  if (
    tableNames.length === 0 ||
    new Set(tableNames).size !== tableNames.length
  ) {
    throw new BranchError(
      "PostgreSQL working-copy vector strategy returned an empty or duplicate owned-table inventory.",
    );
  }
  if (
    !tableNames.includes(
      strategy.tableName(slot.graphId, slot.nodeKind, slot.fieldPath),
    )
  ) {
    throw new BranchError(
      "PostgreSQL working-copy vector strategy omitted its primary slot table from the owned-table inventory.",
    );
  }
  return tableNames;
}

function vectorSlotManifest(
  slots: readonly VectorSlot[],
  strategy: VectorStrategy,
): readonly VectorSlotManifest[] {
  return slots
    .map((slot) => ({
      graphId: slot.graphId,
      nodeKind: slot.nodeKind,
      fieldPath: slot.fieldPath,
      dimensions: slot.dimensions,
      metric: slot.metric,
      indexType: slot.indexType,
      ...(slot.indexParams === undefined ?
        {}
      : { indexParams: slot.indexParams }),
      tableName: strategy.tableName(
        slot.graphId,
        slot.nodeKind,
        slot.fieldPath,
      ),
      ownedTableNames: ownedVectorTableNames(slot, strategy),
    }))
    .toSorted((left, right) =>
      left.tableName < right.tableName ? -1
      : left.tableName > right.tableName ? 1
      : 0,
    );
}

function assertVectorManifestMatches(
  graph: GraphDef,
  physicalPrefix: string,
  persisted: readonly VectorSlotManifest[],
): void {
  const slots = resolveGraphVectorSlots(graph);
  const strategy = createPgvectorStrategyForAllocation(physicalPrefix);
  const expected = vectorSlotManifest(slots, strategy);
  const toKey = (entry: VectorSlotManifest): string =>
    [
      entry.graphId,
      entry.nodeKind,
      entry.fieldPath,
      entry.dimensions,
      entry.metric,
      entry.indexType,
      entry.tableName,
      ...entry.ownedTableNames,
    ].join("\u0000");
  if (
    expected.map((entry) => toKey(entry)).join("\n") !==
    persisted.map((entry) => toKey(entry)).join("\n")
  ) {
    throw new BranchError(
      "Working-copy vector slots do not match the sealed allocation schema.",
    );
  }
}

function parseVectorManifest(value: unknown): readonly VectorSlotManifest[] {
  if (!Array.isArray(value)) {
    throw new BranchError("Working-copy vector slot manifest is invalid.");
  }
  const manifest = value.map((entry) => {
    if (typeof entry !== "object" || entry === null) {
      throw new BranchError("Working-copy vector slot manifest is invalid.");
    }
    const row = entry as Record<string, unknown>;
    const metric = row["metric"];
    const indexType = row["indexType"];
    const indexParams = row["indexParams"];
    if (
      indexParams !== undefined &&
      (typeof indexParams !== "object" ||
        indexParams === null ||
        Array.isArray(indexParams))
    ) {
      throw new BranchError("Working-copy vector slot manifest is invalid.");
    }
    const validIndexParams =
      indexParams === undefined ? true : (
        Object.values(indexParams).every(
          (value) => typeof value === "number" && Number.isSafeInteger(value),
        )
      );
    if (
      typeof row["graphId"] !== "string" ||
      typeof row["nodeKind"] !== "string" ||
      typeof row["fieldPath"] !== "string" ||
      typeof row["dimensions"] !== "number" ||
      !Number.isSafeInteger(row["dimensions"]) ||
      !(metric === "cosine" || metric === "l2" || metric === "inner_product") ||
      !(
        indexType === "hnsw" ||
        indexType === "ivfflat" ||
        indexType === "none"
      ) ||
      !validIndexParams ||
      typeof row["tableName"] !== "string" ||
      (row["ownedTableNames"] !== undefined &&
        (!Array.isArray(row["ownedTableNames"]) ||
          row["ownedTableNames"].some((name) => typeof name !== "string")))
    ) {
      throw new BranchError("Working-copy vector slot manifest is invalid.");
    }
    return {
      graphId: row["graphId"],
      nodeKind: row["nodeKind"],
      fieldPath: row["fieldPath"],
      dimensions: row["dimensions"],
      metric,
      indexType,
      ...(indexParams === undefined ? {} : { indexParams }),
      tableName: row["tableName"],
      // Rows written before the owned-table inventory used one table per
      // slot; preserve their cleanup and reopen behavior.
      ownedTableNames: row["ownedTableNames"] ?? [row["tableName"]],
    } satisfies VectorSlotManifest;
  });
  return manifest;
}

/** Refuses a manifest whose slots do not name this allocation's own vector tables. */
function assertVectorManifestOwned(
  slots: readonly VectorSlotManifest[],
  strategy: VectorStrategy,
): void {
  for (const slot of slots) {
    const slotDescriptor: VectorSlot = {
      graphId: slot.graphId,
      nodeKind: slot.nodeKind,
      fieldPath: slot.fieldPath,
      dimensions: slot.dimensions,
      metric: slot.metric,
      indexType: slot.indexType,
      ...(slot.indexParams === undefined ?
        {}
      : { indexParams: slot.indexParams }),
    };
    if (
      strategy.tableName(slot.graphId, slot.nodeKind, slot.fieldPath) !==
        slot.tableName ||
      ownedVectorTableNames(slotDescriptor, strategy).join("\0") !==
        slot.ownedTableNames.join("\0")
    ) {
      throw new BranchError(
        "Working-copy vector slot manifest does not match its allocation.",
      );
    }
  }
}

function assertAllocationPrefix(
  row: AllocationRow,
  names: PostgresTableNames,
): string {
  const expected = allocationPhysicalPrefix(names);
  if (row.physical_prefix !== expected) {
    throw new BranchError(
      "Working-copy allocation prefix does not match its ledger owner.",
    );
  }
  return expected;
}

/** The one owner of allocation-scoped graph-index naming and its collision rules. */
async function resolveAllocationIndexNames(
  declarations: readonly IndexDeclaration[],
  names: PostgresTableNames,
): Promise<ReadonlyMap<string, string>> {
  const prefix = allocationPhysicalPrefix(names);
  const reserved = resolveSystemIndexNames(names);
  const entries = await settleAll(
    declarations
      .filter((declaration) => declaration.entity !== "vector")
      .map((declaration) => async () => {
        const identity = relationalIndexIdentity(declaration);
        const digest = await sha256Hex(identity, 12);
        return [identity, `${prefix}gix_${digest}`] as const;
      }),
  );
  const result = new Map<string, string>();
  const physicalNames = new Set<string>();
  for (const [identity, physicalName] of entries) {
    if (
      result.has(identity) ||
      physicalNames.has(physicalName) ||
      reserved.has(physicalName) ||
      physicalName.length > 63
    ) {
      throw indexNameCollisionError(
        "Working-copy graph index names collide in the allocated PostgreSQL namespace.",
      );
    }
    result.set(identity, physicalName);
    physicalNames.add(physicalName);
  }
  return result;
}

function allocationIndexNames(
  graph: GraphDef,
  names: PostgresTableNames,
): Promise<ReadonlyMap<string, string>> {
  return resolveAllocationIndexNames(graph.indexes ?? [], names);
}

function assertPostgresBackend(backend: GraphBackend): void {
  if (backend.dialect !== "postgres") {
    throw new BranchError(
      "PostgreSQL working copies require a PostgreSQL backend.",
    );
  }
}

function assertBundledFulltextStrategy(
  backend: GraphBackend,
  role: "source" | "target",
): void {
  if (backend.fulltextStrategy !== tsvectorStrategy) {
    throw new BranchError(
      `Table-backed PostgreSQL working-copy ${role} requires the bundled tsvector fulltext strategy; custom fulltext storage needs a native database fork.`,
    );
  }
}

function assertSourceBindings<G extends GraphDef>(
  source: Store<G>,
  sourceTables: PostgresTables,
): void {
  const bound = source.revisionSchema.tables;
  for (const [key, expected] of Object.entries(bound)) {
    if (!(key in sourceTables)) continue;
    const sourceTable = sourceTables[key as keyof PostgresTables];
    if (typeof sourceTable === "string") continue;
    if (getTableName(sourceTable) !== expected) {
      throw new BranchError(
        `Source table binding ${key} disagrees with sourceTables.`,
      );
    }
  }
  const sourceNames = Object.fromEntries(
    Object.keys(defaultPostgresTableNames).map((key) => [
      key,
      getTableName(sourceTables[key as keyof PostgresTableNames]),
    ]),
  ) as PostgresTableNames;
  assertBackendBindings(storeBackend(source), sourceNames, "Source");
}

function assertBackendBindings(
  backend: GraphBackend,
  names: PostgresTableNames,
  role: "Source" | "Working-copy",
): void {
  assertPostgresBackend(backend);
  const bound = backend.tableNames;
  if (bound === undefined)
    throw new BranchError(`${role} backend has no table bindings.`);
  const actualByKey = new Map(Object.entries(bound));
  for (const [key, expected] of Object.entries(names)) {
    const actual = actualByKey.get(key);
    if (actual === undefined) {
      throw new BranchError(`${role} backend is missing table binding ${key}.`);
    }
    if (actual !== expected) {
      throw new BranchError(
        `${role} backend table binding ${key} is incorrect.`,
      );
    }
  }
}

/**
 * A connection must be built over the exact names it was handed, which is what
 * carries the allocation schema into its DDL. A copy of the names carries
 * nothing, and its lazy DDL would follow the pooled connection's `search_path`.
 * A legacy allocation records no schema and has nothing to carry.
 */
function assertAllocationSchemaBound(
  backend: GraphBackend,
  schema: string | undefined,
): void {
  if (schema === undefined || allocationSchemaOfBackend(backend) === schema) {
    return;
  }
  throw new BranchError(
    `Working-copy connection is not bound to the allocation schema "${schema}"; build its tables with createPostgresTables from the names object connect receives, not a copy of it.`,
  );
}

function assertTargetBindings(
  backend: GraphBackend,
  names: PostgresTableNames,
  schema: string | undefined,
): void {
  assertBackendBindings(backend, names, "Working-copy");
  assertBundledFulltextStrategy(backend, "target");
  assertAllocationSchemaBound(backend, schema);
}

function fixedSchemaError(operation: string): BranchError {
  return new BranchError(
    `Managed PostgreSQL table-backed working copies have a fixed schema; ${operation} is unsupported.`,
  );
}

function fixedSchemaBackend(
  backend: GraphBackend,
  indexNames: ReadonlyMap<string, string>,
): GraphBackend {
  const guarded = deriveBackend(backend, {
    commitSchemaVersion: () =>
      Promise.reject(fixedSchemaError("commitSchemaVersion")),
    setActiveVersion: () =>
      Promise.reject(fixedSchemaError("setActiveVersion")),
    ...(backend.commitSchemaVersionIfKindsEmpty === undefined ?
      {}
    : {
        commitSchemaVersionIfKindsEmpty: () =>
          Promise.reject(fixedSchemaError("commitSchemaVersionIfKindsEmpty")),
      }),
    ...(backend.commitSchemaVersionWithPreflight === undefined ?
      {}
    : {
        commitSchemaVersionWithPreflight: () =>
          Promise.reject(fixedSchemaError("commitSchemaVersionWithPreflight")),
      }),
    ...(backend.setActiveVersionWithPreflight === undefined ?
      {}
    : {
        setActiveVersionWithPreflight: () =>
          Promise.reject(fixedSchemaError("setActiveVersionWithPreflight")),
      }),
    ...(backend.instantiateGraphTemplate === undefined ?
      {}
    : {
        instantiateGraphTemplate: () =>
          Promise.reject(fixedSchemaError("instantiateGraphTemplate")),
      }),
    ...(backend.registerGraphTemplate === undefined ?
      {}
    : {
        registerGraphTemplate: () =>
          Promise.reject(fixedSchemaError("registerGraphTemplate")),
      }),
    ...(backend.schemaWriteTransaction === undefined ?
      {}
    : {
        schemaWriteTransaction: () =>
          Promise.reject(fixedSchemaError("schemaWriteTransaction")),
      }),
  });
  markFixedSchemaWorkingCopyBackend(guarded);
  bindRelationalIndexNames(guarded, indexNames);
  return guarded;
}

/**
 * Brings an allocation's own base schema up to the running release, in place.
 *
 * An allocation carries its own base-schema marker, stamped by the release
 * that provisioned it, and a durable allocation outlives that release. A
 * release whose base-schema step adds relations (version 9 adds the identity
 * transition log) would otherwise attach to an allocation that lacks them and
 * fail on its first write that reaches one. The connection is the
 * provisioning role (`assertConnectionRole`), which created every relation in
 * the allocation, so it can create the missing ones beside them; a current
 * marker costs one read. A marker newer than this release is refused with
 * `BaseSchemaMigrationError`, and a failed adoption with a `BranchError`
 * naming the allocation, before any store is built over it.
 */
async function adoptAllocationBaseSchema(
  backend: GraphBackend,
  allocationId: string,
): Promise<void> {
  if (backend.adoptBaseSchema === undefined) {
    throw new BranchError(
      `Working-copy connection for allocation ${allocationId} cannot adopt its base schema.`,
      { details: { allocationId } },
    );
  }
  try {
    await backend.adoptBaseSchema();
  } catch (error) {
    if (error instanceof BaseSchemaMigrationError) throw error;
    throw new BranchError(
      `Working-copy allocation ${allocationId} could not adopt base-schema version ${formatBaseSchemaVersion(CURRENT_BASE_SCHEMA_VERSION)} in place.`,
      { details: { allocationId }, cause: error },
    );
  }
}

function withoutBootstrapDdl(backend: GraphBackend): GraphBackend {
  // Allocation already installed the complete table inventory. A connect
  // callback may carry Drizzle graph-index extras with global logical names;
  // never replay its bootstrap DDL onto these private tables.
  return deriveBackend(backend, { bootstrapTables: () => Promise.resolve() });
}

function provisionedBackend(
  backend: GraphBackend,
  indexNames: ReadonlyMap<string, string>,
): GraphBackend {
  const provisioned = withoutBootstrapDdl(backend);
  bindRelationalIndexNames(provisioned, indexNames);
  return provisioned;
}

function cloneOptions<G extends GraphDef>(source: Store<G>): StoreOptions {
  const {
    schema: _schema,
    recordedRead,
    ...options
  } = source.workingCopyOptions;
  if (recordedRead !== undefined) {
    throw new BranchError(
      "Table-backed PostgreSQL working copies cannot copy an external recorded-read relation.",
    );
  }
  return {
    ...options,
    history: source.historyEnabled,
    revisionTracking: source.revisionTrackingEnabled,
  };
}

function reopenedOptions<G extends GraphDef>(
  graph: G,
  row: AllocationRow,
  custom?: (graph: G) => PostgresWorkingCopyReopenOptions,
): StoreOptions {
  const options = custom?.(graph) ?? {};
  for (const forbidden of [
    "schema",
    "recordedRead",
    "history",
    "revisionTracking",
  ]) {
    if (Object.hasOwn(options, forbidden)) {
      throw new BranchError(
        `PostgreSQL working-copy reopenOptions cannot set ${forbidden}.`,
      );
    }
  }
  return {
    ...options,
    history: row.history,
    revisionTracking: row.revision_tracking,
  };
}

async function columns(
  session: QuerySession,
  table: string,
): Promise<readonly string[]> {
  const result = await rows<Readonly<{ name: string }>>(
    session,
    sql`SELECT attname AS name FROM pg_attribute WHERE attrelid = to_regclass(${quoteDdlIdentifier(table)}) AND attnum > 0 AND NOT attisdropped AND attgenerated = '' ORDER BY attnum`,
  );
  if (result.length === 0)
    throw new BranchError(
      `Source relation ${table} is missing or empty of columns.`,
    );
  return result.map((column) => column.name);
}

async function applyCloneAction(
  transaction: TransactionBackend,
  action: PostgresCloneAction,
  graphId: string,
  targetSchema: string,
): Promise<void> {
  const { source, target, policy } = action;
  const names = await columns(transaction, source.tableName);
  const scopeColumn =
    policy.kind === "graphRows" ? policy.graphIdColumn : policy.documentColumn;
  if (!names.includes(scopeColumn)) {
    throw new BranchError(
      `Working-copy relation ${source.tableName} lacks declared clone scope column ${scopeColumn}.`,
    );
  }
  const selected = sql.join(
    names.map((name) => sqlName(name)),
    sql`, `,
  );
  const selection =
    policy.kind === "graphRows" ?
      sql`${sqlName(policy.graphIdColumn)} = ${graphId}`
    : sql`${sqlName(policy.documentColumn)}->>${policy.graphIdKey} = ${graphId}`;
  await rows(
    transaction,
    sql`INSERT INTO ${sqlName(targetSchema)}.${sqlName(target.tableName)} (${selected}) SELECT ${selected} FROM ${sqlName(source.tableName)} WHERE ${selection}`,
  );
}

async function cloneRelations<Transaction extends TransactionBackend>(
  transaction: Transaction,
  sourceTables: PostgresTables,
  targetTables: PostgresTables,
  targetSchema: string,
  graphId: string,
  vectorSlots: readonly VectorSlot[],
  sourceVectorStrategy: VectorStrategy | undefined,
  targetVectorStrategy: VectorStrategy | undefined,
  // Checks the source version on the same transaction, after the table lock.
  assertSourceVersion: () => Promise<void>,
): Promise<void> {
  const source = postgresContributions(sourceTables);
  const target = postgresContributions(targetTables);
  const actions = resolvePostgresCloneActions(source, target);
  const sourceNames = source.map((contribution) => contribution.tableName);
  // A table lock on the pinned source transaction prevents writes between the
  // source token check and every INSERT ... SELECT. SHARE blocks ROW EXCLUSIVE.
  const sourceVectorNames = vectorSlots.flatMap((slot) => {
    if (sourceVectorStrategy === undefined) {
      throw new BranchError(
        "A vector working copy requires the source vector storage strategy.",
      );
    }
    return ownedVectorTableNames(slot, sourceVectorStrategy);
  });
  await rows(
    transaction,
    postgresTableLockSql(
      [...sourceNames, ...sourceVectorNames.toSorted()],
      "share",
    ),
  );
  await assertSourceVersion();
  const sourceMarker = getTableName(sourceTables.baseSchemaVersions);
  const marker = await rows<Readonly<{ version: number }>>(
    transaction,
    sql`SELECT version FROM ${sqlName(sourceMarker)} WHERE installation = 1`,
  );
  // Exact, unlike an open: every column of the source is copied into tables this
  // release creates, and a later minor version has columns they lack.
  if (marker[0]?.version !== CURRENT_BASE_SCHEMA_VERSION) {
    throw new BranchError("Source base schema marker is not current.");
  }
  for (const action of actions) {
    await applyCloneAction(transaction, action, graphId, targetSchema);
  }
  for (const slot of vectorSlots) {
    if (
      sourceVectorStrategy === undefined ||
      targetVectorStrategy === undefined
    ) {
      throw new BranchError(
        "A vector working copy requires source and allocation vector strategies.",
      );
    }
    for (const action of resolvePostgresCloneActions(
      sourceVectorStrategy.ownedTables(slot),
      targetVectorStrategy.ownedTables(slot),
    )) {
      await applyCloneAction(transaction, action, graphId, targetSchema);
    }
  }
}

function readAllocation(
  session: QuerySession,
  ledger: LedgerRelation,
  allocationId: string,
): Promise<ObservedAllocationRow | undefined> {
  return rows<ObservedAllocationRow>(
    session,
    sql`SELECT ${ALLOCATION_COLUMNS}, current_user::text AS control_role FROM ${ledger.name} AS l WHERE allocation_id = ${allocationId}`,
  ).then((found) => found[0]);
}

/** Where a connection must resolve an allocation's tables by their bare names. */
type AllocationResolution = Readonly<{
  /** The schema the allocation's tables live in. */
  schema: string;
  /** One of the allocation's tables, by its bare name. */
  table: string;
}>;

/**
 * Attests that `session` reaches the allocation: the ledger row it reads holds
 * `ownershipToken`. A connection the allocation's store runs on must also
 * resolve the allocation's tables, which its backend names without a schema,
 * in the allocation's own schema; `resolves` names one such table, and the
 * same statement reports the schema the session's `search_path` resolves it
 * to. The ledger is addressed by its schema, so this check, not the ledger
 * read, refuses a connection whose path does not lead to the allocation.
 */
async function assertAllocationSession(
  session: QuerySession,
  ledger: LedgerRelation,
  allocationId: string,
  ownershipToken: string,
  resolves?: AllocationResolution,
): Promise<void> {
  const observed = await rows<
    Readonly<{ ownership_token: string; resolved_schema: string | null }>
  >(
    session,
    resolves === undefined ?
      sql`SELECT ownership_token, NULL::text AS resolved_schema FROM ${ledger.name} WHERE allocation_id = ${allocationId}`
    : sql`SELECT ownership_token, (SELECT n.nspname::text FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE c.oid = to_regclass(${quoteDdlIdentifier(resolves.table)})) AS resolved_schema FROM ${ledger.name} WHERE allocation_id = ${allocationId}`,
  );
  const row = observed[0];
  if (row?.ownership_token !== ownershipToken) {
    throw new BranchError(
      "Working-copy connection is not bound to the allocation database.",
    );
  }
  if (resolves !== undefined && row.resolved_schema !== resolves.schema) {
    throw new BranchError(
      `Working-copy connection does not resolve the allocation's tables in its schema "${resolves.schema}"${row.resolved_schema === null ? "" : `; its search_path resolves them in "${row.resolved_schema}"`}. Its search_path must include "${resolves.schema}".`,
      {
        details: {
          allocationId,
          schema: resolves.schema,
          resolvedSchema: row.resolved_schema ?? undefined,
        },
      },
    );
  }
}

/**
 * An evidence relation with no ledger row: a manager older than durable
 * operations destroyed the allocation without the evidence fence and left the
 * relation behind. It may hold the only copy of undelivered evidence, so it is
 * never dropped automatically.
 */
function orphanedEvidenceError(evidenceTable: string): BranchError {
  return new BranchError(
    `Working-copy operation evidence relation "${evidenceTable}" exists without a ledger row for its allocation; a manager from a release before durable operations destroyed the allocation and left it behind.`,
    {
      details: { evidenceTable },
      suggestion: `Read any undelivered rows from "${evidenceTable}" and deliver them, then drop the relation and retry. Upgrade every process sharing this ledger before creating or destroying durable allocations.`,
    },
  );
}

/**
 * The one attestation predicate: an allocation is the caller's only when it is
 * sealed and its persisted origin equals the origin the caller holds.
 */
function assertSealedOrigin(
  row: Pick<AllocationRow, "state" | "origin">,
  expectedOrigin: DurableBranchOrigin,
  refusal: string,
): void {
  if (
    row.state !== "sealed" ||
    row.origin === undefined ||
    !durableOriginsEqual(row.origin, expectedOrigin)
  ) {
    throw new BranchError(refusal);
  }
}

/**
 * Takes an allocation's lock on `session` and re-attests the allocation there.
 * `session` MUST be the allocation's own transaction session, so the lock is
 * held by the transaction that goes on to write the allocation's relations; the
 * ownership token binds the lock to the resource `open` earned. The attestation
 * read is a statement of its own, AFTER the lock: it then reads the ledger as
 * the lock's previous holder left it.
 */
async function lockSealedAllocation(
  session: QuerySession,
  ledger: LedgerRelation,
  allocationId: string,
  ownershipToken: string,
  expectedOrigin: DurableBranchOrigin,
): Promise<void> {
  await lockAllocation(session, allocationId);
  const attested = await rows<
    Pick<AllocationRow, "ownership_token" | "state" | "origin">
  >(
    session,
    sql`SELECT ownership_token, state, origin FROM ${ledger.name} WHERE allocation_id = ${allocationId}`,
  );
  const row = attested[0];
  if (row?.ownership_token !== ownershipToken) throw allocationRemovedError();
  assertSealedOrigin(
    row,
    expectedOrigin,
    "Working-copy operation origin does not match the sealed allocation.",
  );
}

/**
 * The ledger schema a locator names, checked against the format its version
 * declares: a version 2 locator must name one, and a version 1 locator, which
 * predates the field, must not. `undefined` for a version 1 locator.
 */
function locatorLedgerSchema(
  descriptor: PostgresWorkingCopyLocator,
  descriptorVersion: number,
): string | undefined {
  const { ledgerSchema } = descriptor;
  if (descriptorVersion === LEGACY_LOCATOR_VERSION) {
    if (ledgerSchema !== undefined) {
      throw new BranchError(
        "A version 1 PostgreSQL working-copy locator records no ledger schema, but this one names one.",
      );
    }
    return undefined;
  }
  if (descriptorVersion !== FORMAT_VERSION) {
    throw new BranchError(
      "Unsupported PostgreSQL working-copy locator version.",
    );
  }
  if (ledgerSchema === undefined) {
    throw new BranchError(
      `A version ${String(FORMAT_VERSION)} PostgreSQL working-copy locator must name its ledger schema.`,
    );
  }
  return ledgerSchema;
}

/**
 * The one decision that `control` and `connect` are the same database role. A
 * connected Store creates objects (lazy vector tables, indexes, journals) that
 * only their owner, or a member of the owning role, can drop; `control` removes
 * every allocation, so a different role would leak them on close and abort.
 */
function assertSharedRole(controlRole: string, connectedRole: string): void {
  if (controlRole === connectedRole) return;
  throw new ConfigurationError(
    `Working-copy connection runs as role "${connectedRole}" but the control backend runs as "${controlRole}"; both must be the same database role.`,
    { code: WORKING_COPY_ROLE_MISMATCH, controlRole, connectedRole },
    {
      suggestion:
        "Connect the working-copy backend with the control backend's database role.",
    },
  );
}

async function observeSessionFacts(
  session: QuerySession,
): Promise<SessionFacts> {
  const observed = await rows<
    Readonly<{ role: string; schema: string | null }>
  >(
    session,
    sql`SELECT current_user::text AS role, current_schema() AS schema`,
  );
  return { role: observed[0]?.role ?? "", schema: observed[0]?.schema ?? "" };
}

/**
 * A connection's role is observed by its own statement, ahead of the ledger
 * token read: a role that differs from `control` usually lacks the privileges
 * that read needs, and it must be refused with the typed role error rather
 * than a permission failure. `controlRole` arrives folded into a ledger
 * statement `control` already issued.
 */
async function assertConnectionRole(
  controlRole: string,
  connected: QuerySession,
): Promise<void> {
  const connectedFacts = await observeSessionFacts(connected);
  assertSharedRole(controlRole, connectedFacts.role);
}

/**
 * The schema a new allocation is created in, chosen once from `control`'s own
 * session. From here on it is explicit: provisioning fixes its DDL to it, the
 * connected backend's DDL and the allocation's vector storage are bound to it,
 * the ledger records it, and removal resolves relations through it. No later
 * step consults a session's `search_path` to find or create an allocation
 * relation.
 */
async function observeAllocationSession(
  control: QuerySession,
): Promise<SessionFacts> {
  const facts = await observeSessionFacts(control);
  if (facts.schema === "") {
    throw new BranchError(
      "The control backend has no schema to create a working copy in: its search_path names no existing schema.",
    );
  }
  return facts;
}

/** What `control`'s `search_path` resolves, observed in one statement. */
type ControlLedgerResolution = Readonly<{
  /** `control`'s current schema, where it allocates; "" when none exists. */
  currentSchema: string;
  /**
   * The schema of the ledger a bare ledger name resolves to: the first schema
   * on the path that holds one, or the current schema when none does.
   */
  ledgerSchema: string;
}>;

/**
 * The ledger `control`'s `search_path` resolves at the time of the call, the
 * one every release before the locator recorded its schema addressed by the
 * ledger's bare name: the first schema on the path that holds a ledger, or,
 * when none does, `control`'s current schema, where the ledger is then
 * created. Observed on `control`'s own session in one statement, together
 * with the current schema.
 */
async function observeControlLedger(
  control: QuerySession,
): Promise<ControlLedgerResolution> {
  const observed = await rows<
    Readonly<{ schema: string | null; ledger_schema: string | null }>
  >(
    control,
    sql`SELECT current_schema() AS schema, (SELECT n.nspname::text FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE c.oid = to_regclass(${quoteDdlIdentifier(WORKING_COPY_LEDGER_TABLE)})) AS ledger_schema`,
  );
  const currentSchema = observed[0]?.schema ?? "";
  const ledgerSchema = observed[0]?.ledger_schema ?? currentSchema;
  if (ledgerSchema === "") {
    throw new BranchError(
      "The control backend has no schema holding the working-copy ledger: its search_path names no existing schema.",
    );
  }
  return { currentSchema, ledgerSchema };
}

function missingAllocationError(allocationId: string): BranchError {
  return new BranchError(
    `Working-copy allocation ${allocationId} does not exist.`,
  );
}

function sealMissingError(): BranchError {
  return new BranchError(
    "Working-copy seal found a missing or mismatched allocation.",
  );
}

function sealedRowMissingError(): BranchError {
  return new BranchError("PostgreSQL working copy is absent or unsealed.");
}

/** `row` as a sealed row, or the refusal that the allocation is not one. */
function sealedRowOf(row: ObservedAllocationRow | undefined): SealedRow {
  if (row?.state !== "sealed" || row.origin === undefined) {
    throw sealedRowMissingError();
  }
  return { ...row, origin: row.origin };
}

/**
 * The ledger schemas a manager configured without `ledgerSchemas` trusts:
 * `control`'s current schema and the schema of the first ledger on its
 * `search_path` (see {@link observeControlLedger}), read once when the manager
 * is constructed. A failed read is kept as the outcome.
 */
async function observeDefaultTrust(
  control: QuerySession,
): Promise<Result<ReadonlySet<string>, unknown>> {
  try {
    const resolution = await observeControlLedger(control);
    return ok(
      new Set(
        [resolution.currentSchema, resolution.ledgerSchema].filter(
          (name) => name !== "",
        ),
      ),
    );
  } catch (error) {
    return err(error);
  }
}

/** Creates the ledger `ledger` names; only allocation issues it. */
async function createLedger(
  transaction: QuerySession,
  ledger: LedgerRelation,
): Promise<void> {
  await rows(
    transaction,
    sql.raw(`CREATE TABLE IF NOT EXISTS ${ledger.ddlName} (
      allocation_id text PRIMARY KEY,
      physical_prefix text NOT NULL UNIQUE,
      ownership_token text NOT NULL,
      state text NOT NULL CHECK (state IN ('allocating', 'sealed', 'ephemeral')),
      origin jsonb,
      history boolean NOT NULL,
      revision_tracking boolean NOT NULL,
      vector_slots jsonb NOT NULL DEFAULT '[]'::jsonb,
      schema_name text,
      operation_evidence boolean NOT NULL DEFAULT false,
      created_at timestamptz NOT NULL DEFAULT now()
    )`),
  );
}

/**
 * The refusal of a ledger schema the manager does not trust; see
 * `PostgresWorkingCopyOptions.ledgerSchemas`.
 */
function untrustedLedgerSchemaError(
  ledgerSchema: string,
  trusted: ReadonlySet<string>,
  role: "ledger" | "allocation",
): ConfigurationError {
  return new ConfigurationError(
    role === "ledger" ?
      `Working-copy ledger schema "${ledgerSchema}" is not one this manager trusts; it trusts ${quotedSchemaList([...trusted])}.`
    : `Working-copy allocation schema "${ledgerSchema}" recorded in its ledger row is not one this manager trusts; it trusts ${quotedSchemaList([...trusted])}.`,
    {
      code: WORKING_COPY_LEDGER_SCHEMA_UNTRUSTED,
      schema: ledgerSchema,
      trustedSchemas: [...trusted],
    },
    {
      suggestion: `If "${ledgerSchema}" holds a ledger this deployment owns, list it in the manager's \`ledgerSchemas\` option.`,
    },
  );
}

type AllocationRelation = Readonly<{ schema: string; name: string }>;

/**
 * Every table an allocation owns, in any schema: its bundled tables and the
 * vector tables a schema-mutable allocation created after its manifest was
 * written. The ledger cannot list the latter and the materialization markers
 * cannot either: a marker is written after its table's DDL as a separate
 * statement, so a crash between the two leaves a table no marker names.
 * Discover them by the allocation's reserved prefixes instead, through the
 * catalog, so no session's `search_path` decides what is found and a table
 * that left the recorded schema is still seen.
 *
 * `starts_with` compares literally, so the `_` in a prefix is not a wildcard.
 * `allocationVectorTablePrefix` documents why one allocation's header cannot
 * match another's tables. The residual is a table created outside any
 * allocation whose name begins with this allocation's full 24-digit hash, which
 * requires a graph id equal to a ledger-reserved `tgw_` prefix; that namespace
 * is reserved to this ledger.
 */
async function discoverAllocationRelations(
  session: QuerySession,
  physicalPrefix: string,
): Promise<readonly AllocationRelation[]> {
  return rows<AllocationRelation>(
    session,
    sql`SELECT n.nspname::text AS schema, c.relname::text AS name FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE c.relkind IN ('r', 'p') AND (starts_with(c.relname::text, ${physicalPrefix}) OR starts_with(c.relname::text, ${allocationVectorTablePrefix(physicalPrefix)})) ORDER BY n.nspname, c.relname`,
  );
}

function quotedSchemaList(schemas: readonly string[]): string {
  return schemas.map((name) => `"${name}"`).join(", ");
}

type AllocationRemovalPlan =
  | Readonly<{ action: "drop"; owned: readonly string[] }>
  | Readonly<{
      action: "refuse";
      message: string;
      suggestion: string;
      foundIn: readonly string[];
      schemas: readonly string[];
    }>;

/**
 * The one decision on what removal may do with an allocation's discovered
 * relations: drop those in the schema the allocation lives in, and refuse
 * while any sit elsewhere. Deleting the ledger row would discard the only
 * pointer to them, so a moved or renamed schema is recoverable; an allocation
 * whose relations are nowhere has nothing left to recover and its row is
 * removed.
 *
 * A refusal is worded by what the relations elsewhere are. Only when every one
 * has a same-named relation in the recorded schema is it a stale copy (a backup
 * or restore schema) that is safe to drop. When the recorded schema holds none,
 * the allocation was moved or its schema renamed; when it holds only some, the
 * allocation is split and the relations elsewhere may be the only copy, so no
 * recovery step suggests dropping anything.
 */
function planAllocationRemoval(
  allocationId: string,
  schema: string,
  discovered: readonly AllocationRelation[],
): AllocationRemovalPlan {
  const owned = discovered
    .filter((relation) => relation.schema === schema)
    .map((relation) => relation.name);
  const relationsElsewhere = discovered.filter(
    (relation) => relation.schema !== schema,
  );
  if (relationsElsewhere.length === 0) return { action: "drop", owned };

  const foundIn = [
    ...new Set(relationsElsewhere.map((relation) => relation.schema)),
  ];
  const found = quotedSchemaList(foundIn);
  const ownedNames = new Set(owned);
  const refusal = { action: "refuse", foundIn } as const;
  if (owned.length === 0) {
    return {
      ...refusal,
      message: `Working-copy allocation ${allocationId} has relations in ${found}, not in its schema "${schema}"; the allocation is kept for recovery.`,
      suggestion: `Move the tables back into "${schema}" or correct the ledger row's schema_name (listing that schema in the manager's ledgerSchemas option when it is not the ledger's), then remove the allocation again.`,
      schemas: foundIn,
    };
  }
  const everyRelationIsCopied = relationsElsewhere.every((relation) =>
    ownedNames.has(relation.name),
  );
  return everyRelationIsCopied ?
      {
        ...refusal,
        message: `Working-copy allocation ${allocationId} also has relations in ${found}, besides those in its schema "${schema}"; the allocation is kept for recovery.`,
        suggestion: `Drop the stale copies in ${found} (a backup or restore schema, for example) and remove the allocation again.`,
        schemas: [schema, ...foundIn],
      }
    : {
        ...refusal,
        message: `Working-copy allocation ${allocationId} is split across schemas: ${found} holds relations its schema "${schema}" does not; the allocation is kept for recovery.`,
        suggestion: `Move the relations in ${found} back into "${schema}" or correct the ledger row's schema_name (listing that schema in the manager's ledgerSchemas option when it is not the ledger's), then remove the allocation again. Drop nothing until every relation is in one schema.`,
        schemas: [schema, ...foundIn],
      };
}

/** The one decision that a connection stores vectors under the allocation's strategy. */
function bindsAllocationVectorStrategy(
  backend: GraphBackend,
  allocationStrategy: VectorStrategy,
): boolean {
  return (
    backend.vectorStrategy === allocationStrategy &&
    backend.upsertEmbedding !== undefined &&
    backend.capabilities.vector?.supported === true
  );
}

function assertMakeBackendVectorStrategy(
  backend: GraphBackend,
  allocationStrategy: VectorStrategy,
): void {
  const vectorSupportDisabled = backend.vectorStrategy === undefined;
  if (
    !vectorSupportDisabled &&
    !bindsAllocationVectorStrategy(backend, allocationStrategy)
  ) {
    throw new BranchError(
      "Working-copy connection must bind its allocation-scoped vector strategy or disable vector support; any other strategy could create tables the allocation does not own.",
    );
  }
}

/** Close a connection whose setup failed; the caller's error wins. */
async function closeQuietly(backend: GraphBackend | undefined): Promise<void> {
  try {
    await backend?.close();
  } catch {
    /* Preserve allocation error. */
  }
}

/** Build both ephemeral and durable strategies over one TypeGraph ledger. */
export function createPostgresWorkingCopyManager<G extends GraphDef>(
  options: PostgresWorkingCopyOptions<G>,
): PostgresWorkingCopyManager<G> {
  const { control, connect, operations } = options;
  assertPostgresBackend(control);
  if (operations !== undefined && typeof operations.apply !== "function") {
    throw new BranchError(
      "PostgreSQL working-copy operations require an apply function.",
    );
  }
  const cleanupLockTimeoutMs =
    options.cleanupLockTimeoutMs ?? DEFAULT_CLEANUP_LOCK_TIMEOUT_MS;
  if (!Number.isSafeInteger(cleanupLockTimeoutMs) || cleanupLockTimeoutMs < 1) {
    throw new BranchError("cleanupLockTimeoutMs must be a positive integer.");
  }
  const configuredLedgerSchemas = options.ledgerSchemas;
  if (
    configuredLedgerSchemas !== undefined &&
    (!Array.isArray(configuredLedgerSchemas) ||
      configuredLedgerSchemas.some(
        (schema) => typeof schema !== "string" || schema === "",
      ))
  ) {
    throw new BranchError(
      "ledgerSchemas must be an array of non-empty schema names.",
    );
  }
  // The configured allowlist, or, without one, what `control` resolves now,
  // at construction: the read starts here and its outcome is kept for the
  // manager's life, so a later change to `control`'s `search_path` never
  // widens it. The outcome is held as a value, so a failed read surfaces at
  // the first check that needs it rather than as an unhandled rejection.
  const configuredTrust: ReadonlySet<string> | undefined =
    configuredLedgerSchemas === undefined ? undefined : (
      new Set(configuredLedgerSchemas)
    );
  const defaultTrust: Promise<Result<ReadonlySet<string>, unknown>> =
    configuredTrust === undefined ?
      observeDefaultTrust(control)
    : Promise.resolve(ok(configuredTrust));

  /**
   * The one ledger provenance predicate: whether a schema a locator, a
   * recovery option, a ledger row or a new allocation names is one this
   * manager trusts: the configured list, or the construction-time default
   * (see
   * `PostgresWorkingCopyOptions.ledgerSchemas`). It issues no statement of
   * its own, so a schema it refuses is never addressed by one.
   */
  async function assertTrustedSchema(
    schema: string,
    role: "ledger" | "allocation",
  ): Promise<void> {
    const observed = await defaultTrust;
    if (!observed.success) throw observed.error;
    const trusted = observed.data;
    if (trusted.has(schema)) return;
    throw untrustedLedgerSchemaError(schema, trusted, role);
  }

  /**
   * The one owner of which ledger a call that holds no allocation handle uses.
   * A named schema is used only once it passes {@link assertTrustedSchema};
   * then it is the ledger's, whatever `control`'s `search_path` resolves.
   * Without one (a version 1 locator, a recovery call without
   * `ledgerSchema`) the ledger is the one `control`'s `search_path`
   * resolves, as every release before the locator recorded it resolved it
   * (see {@link observeControlLedger}), and it must pass the same check:
   * a descriptor's version is stored data too, so a version 2 locator
   * rewritten to version 1 must not reach a ledger its schema would be
   * refused for.
   */
  async function resolveLedger(ledgerSchema: unknown): Promise<LedgerRelation> {
    if (ledgerSchema === undefined) {
      const resolution = await observeControlLedger(control);
      await assertTrustedSchema(resolution.ledgerSchema, "ledger");
      return ledgerIn(resolution.ledgerSchema);
    }
    if (typeof ledgerSchema !== "string" || ledgerSchema === "") {
      throw new BranchError(
        "A working-copy ledger schema must be a non-empty schema name.",
      );
    }
    await assertTrustedSchema(ledgerSchema, "ledger");
    return ledgerIn(ledgerSchema);
  }

  /** The ledger a call by locator uses; see {@link PostgresWorkingCopyLocator}. */
  async function locatorLedger(
    descriptor: PostgresWorkingCopyLocator,
    descriptorVersion: number,
  ): Promise<LedgerRelation> {
    return resolveLedger(locatorLedgerSchema(descriptor, descriptorVersion));
  }

  /**
   * The schema an allocation's relations live in, by its ledger row. A row
   * written before its schema was recorded lives beside the ledger holding it:
   * every release before the column created both in `control`'s current
   * schema. A recorded schema other than the ledger's is used only once it
   * passes {@link assertTrustedSchema}, so a ledger row can never point
   * removal or a connection at a schema the ledger's own check did not vouch
   * for.
   */
  async function rowSchema(
    ledger: LedgerRelation,
    row: Pick<AllocationRow, "schema_name">,
  ): Promise<string> {
    const schema = row.schema_name ?? ledger.schema;
    if (schema !== ledger.schema) {
      await assertTrustedSchema(schema, "allocation");
    }
    return schema;
  }

  /**
   * THE one owner of "run ledger statements under the cleanup bound": one
   * `control` transaction whose unit sets `lock_timeout` to
   * `cleanupLockTimeoutMs` before `run` issues anything, so every statement
   * `run` issues waits at most that long for a lock, and ends the bound with
   * the unit (see {@link withUnitSettings}): on a caller's transaction the
   * caller's own `lock_timeout` is back when this returns, whether `run`
   * succeeded or failed. Every `control` statement that reads, claims, seals
   * or removes a ledger row, and every ledger DDL, runs inside it, except the
   * `durable.operations` members' row read (see {@link readSealedRow}); a
   * ledger statement issued on `control` outside it waits under whatever
   * `lock_timeout` the caller's transaction carries, by default forever.
   *
   * `pinnedFirst` are settings the unit needs besides the bound, applied
   * through the same scope before it and restored with it: provisioning's
   * search-path pin, which so stays the unit's first statement.
   */
  function withLedgerBound<T>(
    run: (transaction: TransactionBackend) => Promise<T>,
    options: Readonly<{
      transactionOptions?: TransactionOptions;
      pinnedFirst?: readonly TransactionLocalSetting[];
    }> = {},
  ): Promise<T> {
    return control.transaction(
      (transaction) =>
        withUnitSettings(transaction, async (settings) => {
          for (const setting of options.pinnedFirst ?? []) {
            await settings.set(setting);
          }
          await settings.set(cleanupLockTimeout(cleanupLockTimeoutMs));
          return run(transaction);
        }),
      options.transactionOptions,
    );
  }

  /**
   * The one owner of a ledger's DDL, issued on `transaction`, a unit of
   * {@link withLedgerBound}. Only allocation (`"create"`) creates a
   * ledger; every path that reads, recovers, closes or destroys
   * (`"existing"`) only brings a ledger that already exists up to this
   * release's columns, so a ledger it does not find stays absent and the
   * path reports its allocation missing. Resolves whether the ledger exists.
   */
  async function prepareLedgerIn(
    transaction: TransactionBackend,
    ledger: LedgerRelation,
    preparation: "create" | "existing",
  ): Promise<boolean> {
    if (preparation === "create") {
      await createLedger(transaction, ledger);
    }
    // No row: the ledger is absent. One row with no name: it exists and
    // has none of the additive columns.
    const present = await rows<Readonly<{ name: string | null }>>(
      transaction,
      sql`SELECT a.attname::text AS name FROM (SELECT to_regclass(${ledger.ddlName}) AS relation) AS r LEFT JOIN pg_catalog.pg_attribute a ON a.attrelid = r.relation AND a.attname = ANY(${ADDITIVE_LEDGER_COLUMNS.map((column) => column.name)}::text[]) AND a.attnum > 0 AND NOT a.attisdropped WHERE r.relation IS NOT NULL`,
    );
    if (present.length === 0) return false;
    const presentNames = new Set(present.map((column) => column.name));
    for (const column of ADDITIVE_LEDGER_COLUMNS) {
      if (presentNames.has(column.name)) continue;
      // Concurrent migrations may pass the catalog probe together. The
      // guarded ALTER lets the later holder observe the first holder's DDL.
      await rows(
        transaction,
        sql.raw(
          `ALTER TABLE ${ledger.ddlName} ADD COLUMN IF NOT EXISTS ${quoteDdlIdentifier(column.name)} ${column.definition}`,
        ),
      );
    }
    return true;
  }

  /** Prepares `ledger` in a unit of its own; see {@link prepareLedgerIn}. */
  function prepareLedger(
    ledger: LedgerRelation,
    preparation: "create" | "existing",
  ): Promise<boolean> {
    return withLedgerBound((transaction) =>
      prepareLedgerIn(transaction, ledger, preparation),
    );
  }

  /**
   * Prepares an existing `ledger` and runs `run` in the same bounded unit, so
   * the ledger statement the preparation is for waits under the bound too.
   * When the ledger is absent, `run` does not run and the result is
   * `absent()`, evaluated after the unit has ended.
   */
  async function withExistingLedger<T>(
    ledger: LedgerRelation,
    run: (transaction: TransactionBackend) => Promise<T>,
    absent: () => T,
  ): Promise<T> {
    const outcome = await withLedgerBound(async (transaction) =>
      (await prepareLedgerIn(transaction, ledger, "existing")) ?
        { present: true as const, value: await run(transaction) }
      : { present: false as const },
    );
    return outcome.present ? outcome.value : absent();
  }

  async function dropAllocation(
    ledger: LedgerRelation,
    allocationId: string,
    expectedOrigin?: DurableBranchOrigin,
  ): Promise<void> {
    if (!(await prepareLedger(ledger, "existing"))) {
      throw missingAllocationError(allocationId);
    }
    await withLedgerBound(
      async (transaction) => {
        // Waits behind an in-flight operate or delivery mark on this allocation,
        // bounded by the lock timeout above, and refuses a session that is not
        // READ COMMITTED before any fence read can rely on it. Everything below
        // reads after that wait, so it sees the holder's commit.
        await lockAllocation(transaction, allocationId);
        const found = await rows<AllocationRow>(
          transaction,
          sql`SELECT ${ALLOCATION_COLUMNS} FROM ${ledger.name} AS l WHERE allocation_id = ${allocationId} FOR UPDATE`,
        );
        const row = found[0];
        if (row === undefined) throw missingAllocationError(allocationId);
        if (expectedOrigin === undefined && row.state === "sealed") {
          throw new BranchError(
            "A sealed working copy requires its attested origin for destroy.",
          );
        }
        if (expectedOrigin !== undefined) {
          assertSealedOrigin(
            row,
            expectedOrigin,
            "Working-copy destroy origin does not match the sealed allocation.",
          );
        }
        const names = await allocationNames(allocationId);
        const physicalPrefix = assertAllocationPrefix(row, names);
        assertVectorManifestOwned(
          parseVectorManifest(row.vector_slots),
          createPgvectorStrategyForAllocation(physicalPrefix),
        );
        const schema = await rowSchema(ledger, row);
        const plan = planAllocationRemoval(
          allocationId,
          schema,
          await discoverAllocationRelations(transaction, physicalPrefix),
        );
        if (plan.action === "refuse") {
          throw new BranchError(plan.message, {
            details: {
              allocationId,
              schema,
              foundIn: plan.foundIn,
              schemas: plan.schemas,
            },
            suggestion: plan.suggestion,
          });
        }
        // The allocation lock taken above serializes this fence with every
        // operate and markDelivered on the allocation: either their commit is
        // visible here and destroy refuses, or destroy commits first and they
        // fail their own attestation. The fence runs only when the discovery
        // found the evidence relation among the relations this removal drops.
        // One that sits in another schema was refused above, and one that exists
        // nowhere leaves no evidence to deliver and nothing to recover, as
        // removal treats every relation that is gone.
        if (
          row.operation_evidence &&
          plan.owned.includes(operationEvidenceTableName(physicalPrefix)) &&
          (await hasUndeliveredEvidence(
            transaction,
            operationEvidenceRelation(schema, physicalPrefix),
          ))
        ) {
          throw new DurableEvidenceUndeliveredError(
            "Refusing to destroy the working copy: undelivered operation evidence remains.",
            {
              suggestion:
                "Read the evidence with scanDurableOperations and mark it delivered with markDurableOperationDelivered, then destroy the branch. Both require a manager built with `operations`.",
            },
          );
        }
        // One statement, so the tables that reference each other go together. A
        // failure aborts the transaction and keeps the ledger row: the
        // allocation stays listed and recoverable.
        if (plan.owned.length > 0) {
          await rows(
            transaction,
            sql.raw(
              `DROP TABLE ${plan.owned
                .map(
                  (name) =>
                    `${quoteDdlIdentifier(schema)}.${quoteDdlIdentifier(name)}`,
                )
                .join(", ")}`,
            ),
          );
        }
        await rows(
          transaction,
          sql`DELETE FROM ${ledger.name} WHERE allocation_id = ${allocationId}`,
        );
      },
      { transactionOptions: ALLOCATION_LOCK_TRANSACTION_OPTIONS },
    );
  }

  type AllocationProvision = Readonly<{
    allocationId: string;
    /** The schema `observeAllocationSession` chose; provisioning fixes its DDL to it. */
    schema: string;
    state: "allocating" | "ephemeral";
    history: boolean;
    revisionTracking: boolean;
    names: PostgresTableNames;
    indexNames: ReadonlyMap<string, string>;
    vectorSlots: readonly VectorSlot[];
    vectorStrategy: VectorStrategy | undefined;
  }>;

  /**
   * The one owner of allocation provisioning: claim the ledger row, then
   * create the complete empty table set, vector sidecars, and base-schema
   * marker in the same transaction. The transaction fixes its search path to
   * the allocation schema first, so its unqualified DDL lands there whichever
   * pooled connection runs it, and the claim records the schema the statement
   * itself observed. It is a unit of {@link withLedgerBound}, so the claim and
   * the DDL wait at most `cleanupLockTimeoutMs` for a lock. Returns the
   * private ownership token that every connection to the allocation must
   * attest, and the role `control` provisioned it as.
   */
  async function provisionAllocation(provision: AllocationProvision): Promise<
    Readonly<{
      ownershipToken: string;
      controlRole: string;
      ledger: LedgerRelation;
    }>
  > {
    const { allocationId, schema, state, names, indexNames, vectorStrategy } =
      provision;
    const physicalPrefix = allocationPhysicalPrefix(names);
    const targetTables = createPostgresTables(names);
    const vectorManifest =
      vectorStrategy === undefined ?
        []
      : vectorSlotManifest(provision.vectorSlots, vectorStrategy);
    // Only a durable allocation can be sealed, so only it can carry evidence.
    // The ledger column records what this transaction creates, so a capability
    // member can tell a fresh durable allocation from one an older release made.
    const hasOperationEvidence = state === "allocating";
    const evidenceTable = operationEvidenceTableName(physicalPrefix);
    // The allocation's ledger is the one in its own schema; every handle on
    // the allocation carries it and qualifies each later statement with it.
    // Provisioning addresses the ledger in the allocation schema, so that
    // schema must pass the same check every other ledger path does before
    // any statement names it: an existing ledger there is adopted by the
    // `CREATE TABLE IF NOT EXISTS` below, and a ledger the trust set does
    // not vouch for must never be adopted. Allocating there does not make a
    // schema trusted; only configuration or the construction-time default
    // does.
    await assertTrustedSchema(schema, "ledger");
    const ledger = ledgerIn(schema);
    await prepareLedger(ledger, "create");
    const ownershipToken = globalThis.crypto.randomUUID();
    // The claim is a ledger statement, so its unit carries the cleanup bound,
    // which then also bounds the provisioning DDL that follows it. The
    // search-path pin is applied first, so it precedes the claim and the DDL.
    const controlRole = await withLedgerBound(
      async (transaction) => {
        // The unique ledger prefix is the ownership claim for both bundled
        // tables and vector sidecars. Hold it through all provisioning DDL.
        const claimed = await rows<
          Readonly<{
            allocation_id: string;
            role: string;
            schema_name: string | null;
          }>
        >(
          transaction,
          sql`INSERT INTO ${ledger.name} (allocation_id, physical_prefix, ownership_token, state, history, revision_tracking, vector_slots, schema_name, operation_evidence) VALUES (${allocationId}, ${physicalPrefix}, ${ownershipToken}, ${state}, ${provision.history}, ${provision.revisionTracking}, ${JSON.stringify(vectorManifest)}::jsonb, current_schema(), ${hasOperationEvidence}) ON CONFLICT DO NOTHING RETURNING allocation_id, current_user::text AS role, schema_name`,
        );
        const claim = claimed[0];
        if (claimed.length !== 1 || claim === undefined) {
          throw new BranchError(
            "Working-copy allocation id or physical prefix is already owned.",
          );
        }
        if (claim.schema_name !== schema) {
          throw new BranchError(
            `Working-copy allocation could not be fixed to schema "${schema}"; the provisioning session resolved "${claim.schema_name ?? ""}".`,
          );
        }
        const existing = await rows<Readonly<{ name: string }>>(
          transaction,
          sql`SELECT c.relname::text AS name FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = ${schema} AND c.relname = ANY(${[...new Set([...relationNamesForTables(targetTables), evidenceTable, ...indexNames.values(), ...vectorManifest.flatMap((slot) => slot.ownedTableNames)])]}::text[])`,
        );
        if (existing.length > 0) {
          throw existing.some((relation) => relation.name === evidenceTable) ?
              orphanedEvidenceError(evidenceTable)
            : new BranchError(
                "Working-copy allocation names already exist; recover their owner before retrying.",
              );
        }
        for (const contribution of postgresContributions(targetTables)) {
          for (const ddl of contribution.createDdl) {
            await rows(transaction, sql.raw(strictCreateDdl(ddl)));
          }
        }
        if (vectorStrategy !== undefined) {
          for (const slot of provision.vectorSlots) {
            for (const contribution of vectorStrategy.ownedTables(slot)) {
              for (const ddl of contribution.createDdl) {
                await rows(transaction, sql.raw(strictCreateDdl(ddl)));
              }
            }
          }
        }
        if (hasOperationEvidence) {
          for (const ddl of operationEvidenceCreateDdl(evidenceTable)) {
            await rows(transaction, sql.raw(ddl));
          }
        }
        await rows(
          transaction,
          sql.raw(generatePostgresBaseSchemaMarkerSQL(targetTables)),
        );
        return claim.role;
      },
      { pinnedFirst: [allocationSearchPath(schema)] },
    );
    return { ownershipToken, controlRole, ledger };
  }

  /** Release a provisioned allocation whose setup failed; the caller's error wins. */
  async function discardAllocation(
    backend: GraphBackend | undefined,
    ledger: LedgerRelation,
    allocationId: string,
  ): Promise<void> {
    await closeQuietly(backend);
    try {
      await dropAllocation(ledger, allocationId);
    } catch {
      /* Orphan remains discoverable. */
    }
  }

  async function allocate(
    source: Store<G>,
    base: BaseVersion,
    allocationId: string,
    state: "allocating" | "ephemeral",
  ): Promise<
    Readonly<{
      // The fixed-schema owned backend, before any store decorates it with
      // recorded capture. Each strategy builds its own store from this.
      backend: GraphBackend;
      descriptor: PostgresWorkingCopyLocator;
      /** The ledger holding the allocation's row; its removal is bound to it. */
      ledger: LedgerRelation;
    }>
  > {
    const sourceBackend = storeBackend(source);
    assertPostgresBackend(sourceBackend);
    // External recorded reads can name relations outside the bundled inventory.
    // Refuse before writing the ledger or provisioning any target table.
    const inheritedOptions = cloneOptions(source);
    if (
      resolveGraphVectorSlots(source.graph).length > 0 &&
      (sourceBackend.vectorStrategy === undefined ||
        !isPgvectorStrategy(sourceBackend.vectorStrategy))
    ) {
      throw new BranchError(
        "Table-backed PostgreSQL working copies require the bundled pgvector strategy for graph-scoped vector tables.",
      );
    }
    assertBundledFulltextStrategy(sourceBackend, "source");
    const sourceTables = createPostgresTables({
      ...source.revisionSchema.tables,
      ...options.sourceTableNames,
    });
    assertSourceBindings(source, sourceTables);
    const vectorSlots = resolveGraphVectorSlots(source.graph);
    const sourceVectorStrategy = sourceBackend.vectorStrategy;
    const names = await allocationNames(allocationId);
    const physicalPrefix = allocationPhysicalPrefix(names);
    const { schema } = await observeAllocationSession(control);
    bindNamesToAllocationSchema(names, schema);
    const targetVectorStrategy =
      vectorSlots.length === 0 ?
        undefined
      : createPgvectorStrategyForAllocation(physicalPrefix, schema);
    const targetTables = createPostgresTables(names);
    const indexNames = await allocationIndexNames(source.graph, names);
    const { ownershipToken, controlRole, ledger } = await provisionAllocation({
      allocationId,
      schema,
      state,
      history: source.historyEnabled,
      revisionTracking: source.revisionTrackingEnabled,
      names,
      indexNames,
      vectorSlots,
      vectorStrategy: targetVectorStrategy,
    });
    let backend: GraphBackend | undefined;
    try {
      // Refuse partial custom bindings before clone or Store writes can use
      // shared default tables; the catch path removes this allocation.
      const connectedBackend =
        targetVectorStrategy === undefined ?
          await connect(names)
        : await connect(names, { vectorStrategy: targetVectorStrategy });
      backend = connectedBackend;
      assertTargetBindings(backend, names, schema);
      await assertConnectionRole(controlRole, backend);
      if (
        targetVectorStrategy !== undefined &&
        !bindsAllocationVectorStrategy(backend, targetVectorStrategy)
      ) {
        throw new BranchError(
          "Working-copy connection does not expose PostgreSQL vector operations.",
        );
      }
      await assertAllocationSession(
        backend,
        ledger,
        allocationId,
        ownershipToken,
        { schema, table: names.nodes },
      );
      await openRootTransaction(sourceBackend, async (session) => {
        // The clone opens this transaction on the source, in the one session
        // of it (a history source's capture overlay opens its own), and the
        // clone is its one operation.
        const operation = enterOperation(session);
        const transaction = operation.backend;
        await assertAllocationSession(
          transaction,
          ledger,
          allocationId,
          ownershipToken,
        );
        await cloneRelations(
          transaction,
          sourceTables,
          targetTables,
          schema,
          source.graphId,
          vectorSlots,
          sourceVectorStrategy,
          targetVectorStrategy,
          async () => {
            const comparison = await compareBaseVersionAtTarget(
              source,
              operation,
              base,
            );
            if (!comparison.matches) {
              throw new BranchError(
                "Source advanced before its working-copy clone snapshot was taken.",
                { details: comparison },
              );
            }
          },
        );
      });
      const current = await computeBaseVersion(source);
      if (current !== base)
        throw new BranchError(
          "Source advanced while its working copy was allocated.",
        );
      // Rebuild physical-name materialization markers for the new relations.
      // The base-schema marker is already current, so this does not replay
      // adoption DDL; it does install graph-scoped fulltext projections.
      const ownedBackend = provisionedBackend(backend, indexNames);
      const [store] = await createStoreWithSchema(
        source.graph,
        ownedBackend,
        inheritedOptions,
      );
      if ((source.graph.indexes?.length ?? 0) > 0) {
        const materialized = await store.materializeIndexes({
          stopOnError: true,
          refreshStatistics: false,
        });
        const failed = materialized.results.find(
          (result) =>
            result.status === "failed" ||
            (result.status === "skipped" &&
              !source.graph.indexes?.some(
                (declaration) =>
                  declaration.entity === "vector" &&
                  declaration.indexType === "none" &&
                  declaration.name === result.indexName &&
                  declaration.kind === result.kind,
              )),
        );
        if (failed !== undefined) {
          throw new BranchError(
            `Working-copy graph index "${failed.indexName}" was ${failed.status}; allocation was aborted.`,
            { cause: failed.error },
          );
        }
      }
      if (options.refreshStatistics === true) await store.refreshStatistics();
      return {
        backend: fixedSchemaBackend(ownedBackend, indexNames),
        descriptor: { allocationId, ledgerSchema: ledger.schema },
        ledger,
      };
    } catch (error) {
      await discardAllocation(backend, ledger, allocationId);
      throw error;
    }
  }

  /**
   * A sealed ledger row, read through `control` before any connection opens.
   * Only the `durable.operations` members read through it, and their read
   * stays outside {@link withLedgerBound}: they take no ledger preparation,
   * and their read runs on `control` directly, as it always has.
   */
  async function readSealedRow(
    ledger: LedgerRelation,
    allocationId: string,
  ): Promise<SealedRow> {
    return sealedRowOf(await readAllocation(control, ledger, allocationId));
  }

  /**
   * What `graph` implies for one sealed row: physical names, index names and the
   * allocation-scoped vector strategy, once the vector manifest is proved to
   * match the graph. Opens nothing.
   */
  async function resolveSealedAllocation(
    graph: G,
    ledger: LedgerRelation,
    row: SealedRow,
  ): Promise<SealedAllocation> {
    const names = await allocationNames(row.allocation_id);
    const physicalPrefix = assertAllocationPrefix(row, names);
    const indexNames = await allocationIndexNames(graph, names);
    const vectorSlots = parseVectorManifest(row.vector_slots);
    assertVectorManifestMatches(graph, physicalPrefix, vectorSlots);
    // A row written before its schema was recorded reopens unbound, as it
    // always has.
    const schema =
      row.schema_name === null ? undefined : await rowSchema(ledger, row);
    if (schema !== undefined) bindNamesToAllocationSchema(names, schema);
    return {
      row,
      ledger,
      origin: row.origin,
      names,
      schema,
      indexNames,
      vectorStrategy:
        vectorSlots.length === 0 ?
          undefined
        : createPgvectorStrategyForAllocation(physicalPrefix, schema),
    };
  }

  /**
   * Attests that `backend` is bound to the allocation `row` named. A failure is
   * then classified against the ledger `control` reads: a destroy that committed
   * after the sealed row was read leaves no row (or a new owner's row), which is
   * the removed allocation, not a misdirected connection. A row still owned by
   * the caller means the connection itself is wrong, and its refusal stands.
   */
  async function assertAttachedSession(
    backend: GraphBackend,
    sealed: SealedAllocation,
  ): Promise<void> {
    const { row, ledger } = sealed;
    try {
      await assertAllocationSession(
        backend,
        ledger,
        row.allocation_id,
        row.ownership_token,
        // A row written before its schema was recorded lives beside its ledger.
        { schema: sealed.schema ?? ledger.schema, table: sealed.names.nodes },
      );
    } catch (error) {
      const current = await withLedgerBound((transaction) =>
        readAllocation(transaction, ledger, row.allocation_id),
      );
      if (current?.ownership_token !== row.ownership_token) {
        throw allocationRemovedError(error);
      }
      throw error;
    }
  }

  /**
   * Connects to a resolved allocation and attests the connection: table
   * bindings, shared role, vector strategy and ownership token. Then brings the
   * allocation's base schema up to this release (see
   * {@link adoptAllocationBaseSchema}) before any store reads or writes it. The
   * caller owns `backend` and must close it.
   */
  async function attachAllocation(
    graph: G,
    sealed: SealedAllocation,
  ): Promise<Readonly<{ store: Store<G>; backend: GraphBackend }>> {
    const { row, names, schema, indexNames, vectorStrategy } = sealed;
    const backend =
      vectorStrategy === undefined ?
        await connect(names)
      : await connect(names, { vectorStrategy });
    try {
      assertTargetBindings(backend, names, schema);
      await assertConnectionRole(row.control_role, backend);
      if (
        vectorStrategy !== undefined &&
        !bindsAllocationVectorStrategy(backend, vectorStrategy)
      ) {
        throw new BranchError(
          "Working-copy connection did not bind its allocation-scoped vector strategy.",
        );
      }
      await assertAttachedSession(backend, sealed);
      await adoptAllocationBaseSchema(backend, row.allocation_id);
      const store = createStore(
        graph,
        fixedSchemaBackend(provisionedBackend(backend, indexNames), indexNames),
        reopenedOptions(graph, row, options.reopenOptions),
      );
      return { store, backend };
    } catch (error) {
      await backend.close();
      throw error;
    }
  }

  /**
   * Attests the caller's origin and graph against the ledger row BEFORE any
   * connection or transaction opens, then hands the allocation to the member
   * that fits its provisioning. An allocation provisioned before evidence
   * existed is answered from the ledger row alone: no DDL, no `connect`, no
   * lock. The graph comes from `operations` because a capability member
   * receives only the descriptor.
   */
  async function withOperationAllocation<T>(
    operations: PostgresWorkingCopyOperations<G>,
    descriptor: PostgresWorkingCopyLocator,
    descriptorVersion: number,
    expectedOrigin: DurableBranchOrigin,
    members: Readonly<{
      withEvidence: (allocation: OperationAllocation<G>) => Promise<T>;
      withoutEvidence: () => T;
    }>,
  ): Promise<T> {
    const ledger = await locatorLedger(descriptor, descriptorVersion);
    const row = await readSealedRow(ledger, descriptor.allocationId);
    assertSealedOrigin(
      row,
      expectedOrigin,
      "Working-copy operation origin does not match the sealed allocation.",
    );
    await assertGraphMatchesAttestedOrigin(operations.graph, row.origin);
    if (!row.operation_evidence) return members.withoutEvidence();
    const sealed = await resolveSealedAllocation(operations.graph, ledger, row);
    // Evidence is only ever provisioned with its schema recorded, and it is
    // addressed through that schema, never through the connection's search_path.
    if (sealed.schema === undefined) {
      throw new BranchError(
        `Working-copy allocation ${row.allocation_id} records operation evidence but no schema to resolve it in.`,
        { details: { allocationId: row.allocation_id } },
      );
    }
    const evidenceRelation = operationEvidenceRelation(
      sealed.schema,
      row.physical_prefix,
    );
    const attached = await attachAllocation(operations.graph, sealed);
    const { backend } = attached;
    let result: T;
    try {
      result = await members.withEvidence({
        store: attached.store,
        session: backend,
        transaction: (inTransaction, transactionOptions) =>
          backend.transaction(inTransaction, transactionOptions),
        evidenceRelation,
        lockSealed: (session, origin) =>
          lockSealedAllocation(
            session,
            ledger,
            descriptor.allocationId,
            row.ownership_token,
            origin,
          ),
      });
    } catch (error) {
      await closeQuietly(backend);
      throw error;
    }
    await backend.close();
    return result;
  }

  const durable: DurableWorkingCopyStrategy<G, PostgresWorkingCopyLocator> = {
    type: STRATEGY_TYPE,
    version: FORMAT_VERSION,
    readableVersions: [LEGACY_LOCATOR_VERSION],
    create: async (source, base, _branchId, allocationId) => {
      const { backend, descriptor, ledger } = await allocate(
        source,
        base,
        allocationId,
        "allocating",
      );
      try {
        const [store] = await createStoreWithSchema(
          source.graph,
          backend,
          cloneOptions(source),
        );
        return { store, descriptor, access: { kind: "engine-fenced" } };
      } catch (error) {
        await discardAllocation(backend, ledger, allocationId);
        throw error;
      }
    },
    seal: async (descriptor, origin) => {
      if (descriptor.allocationId !== origin.allocationId) {
        throw new BranchError(
          "Working-copy seal origin allocation id does not match its locator.",
        );
      }
      // Seal and abort only ever receive the locator `create` just wrote.
      const ledger = await locatorLedger(descriptor, FORMAT_VERSION);
      const updated = await withExistingLedger(
        ledger,
        (transaction) =>
          rows<Readonly<{ allocation_id: string }>>(
            transaction,
            sql`UPDATE ${ledger.name} SET state = 'sealed', origin = ${JSON.stringify(origin)}::jsonb WHERE allocation_id = ${descriptor.allocationId} AND state = 'allocating' RETURNING allocation_id`,
          ),
        (): never => {
          throw sealMissingError();
        },
      );
      if (updated.length !== 1) throw sealMissingError();
    },
    abort: async (descriptor) =>
      dropAllocation(
        await locatorLedger(descriptor, FORMAT_VERSION),
        descriptor.allocationId,
      ),
    reopen: async (graph, descriptor, descriptorVersion) => {
      const ledger = await locatorLedger(descriptor, descriptorVersion);
      const row = await withExistingLedger(
        ledger,
        (transaction) =>
          readAllocation(transaction, ledger, descriptor.allocationId),
        (): never => {
          throw sealedRowMissingError();
        },
      );
      const sealed = await resolveSealedAllocation(
        graph,
        ledger,
        sealedRowOf(row),
      );
      const { store } = await attachAllocation(graph, sealed);
      return {
        store,
        origin: sealed.origin,
        access: { kind: "engine-fenced" },
      };
    },
    destroy: async (descriptor, origin, descriptorVersion) => {
      await dropAllocation(
        await locatorLedger(descriptor, descriptorVersion),
        descriptor.allocationId,
        origin,
      );
    },
    ...(operations === undefined ?
      {}
    : {
        operations: createPostgresOperationCapability(
          operations,
          (descriptor, descriptorVersion, expectedOrigin, members) =>
            withOperationAllocation(
              operations,
              descriptor,
              descriptorVersion,
              expectedOrigin,
              members,
            ),
        ),
      }),
  };

  const ephemeral: WorkingCopyStrategy<G> = {
    create: async (source, base) => {
      const allocationId = globalThis.crypto.randomUUID();
      const created = await allocate(source, base, allocationId, "ephemeral");
      const disposableBackend = wrapWithManagedClose(created.backend, () =>
        dropAllocation(created.ledger, allocationId),
      );
      bindRelationalIndexNames(
        disposableBackend,
        await allocationIndexNames(
          source.graph,
          await allocationNames(allocationId),
        ),
      );
      markFixedSchemaWorkingCopyBackend(disposableBackend);
      return createStore(source.graph, disposableBackend, cloneOptions(source));
    },
  };

  const makeBackend: MakeBackend = async () => {
    const allocationId = globalThis.crypto.randomUUID();
    const names = await allocationNames(allocationId);
    const physicalPrefix = allocationPhysicalPrefix(names);
    const controlFacts = await observeAllocationSession(control);
    bindNamesToAllocationSchema(names, controlFacts.schema);
    // The graph, and so its vector slots, is unknown until a Store opens. Vector
    // tables are created later under this allocation's strategy, in its schema;
    // the manifest stays empty and `dropAllocation` discovers them by prefix.
    const vectorStrategy = createPgvectorStrategyForAllocation(
      physicalPrefix,
      controlFacts.schema,
    );
    // Connect first: every refusal below must precede the ledger claim and DDL.
    const connected = await connect(names, { vectorStrategy });
    // The ledger holding the allocation's row, once it is written.
    let provisioned: LedgerRelation | undefined;
    try {
      assertTargetBindings(connected, names, controlFacts.schema);
      assertMakeBackendVectorStrategy(connected, vectorStrategy);
      await assertConnectionRole(controlFacts.role, connected);
      const { ownershipToken, ledger } = await provisionAllocation({
        allocationId,
        schema: controlFacts.schema,
        state: "ephemeral",
        // Only a sealed allocation is ever reopened from these ledger columns.
        history: false,
        revisionTracking: false,
        names,
        indexNames: new Map(),
        vectorSlots: [],
        vectorStrategy: undefined,
      });
      provisioned = ledger;
      await assertAllocationSession(
        connected,
        ledger,
        allocationId,
        ownershipToken,
        { schema: controlFacts.schema, table: names.nodes },
      );
      // Schema-mutable on purpose: no fixed-schema guard or marker.
      const disposableBackend = wrapWithManagedClose(
        withoutBootstrapDdl(connected),
        () => dropAllocation(ledger, allocationId),
      );
      // Graph-declared index names are database-global. The graph arrives with
      // the Store, so scope each declaration to this allocation when first seen.
      bindRelationalIndexNameResolver(disposableBackend, (declarations) =>
        resolveAllocationIndexNames(declarations, names),
      );
      return disposableBackend;
    } catch (error) {
      if (provisioned === undefined) await closeQuietly(connected);
      else await discardAllocation(connected, provisioned, allocationId);
      throw error;
    }
  };

  return {
    ephemeral,
    makeBackend,
    durable,
    listUnsealedAllocations: async ({
      after = "",
      limit = 100,
      ledgerSchema,
    } = {}) => {
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) {
        throw new BranchError(
          "Unsealed-allocation inventory limit must be 1 to 1000.",
        );
      }
      const ledger = await resolveLedger(ledgerSchema);
      // A schema without a ledger lists nothing, and keeps no ledger.
      const found = await withExistingLedger(
        ledger,
        (transaction) =>
          rows<AllocationRow>(
            transaction,
            sql`SELECT ${ALLOCATION_COLUMNS} FROM ${ledger.name} AS l WHERE state IN ('allocating', 'ephemeral') AND allocation_id > ${after} ORDER BY allocation_id LIMIT ${limit}`,
          ),
        (): readonly AllocationRow[] => [],
      );
      return found.map((row) => ({
        allocationId: row.allocation_id,
        createdAt: row.created_at,
        state:
          row.state === "ephemeral" ?
            ("ephemeral" as const)
          : ("allocating" as const),
        ledgerSchema: ledger.schema,
      }));
    },
    abortAllocation: async (allocationId, { ledgerSchema } = {}) =>
      dropAllocation(await resolveLedger(ledgerSchema), allocationId),
  };
}
