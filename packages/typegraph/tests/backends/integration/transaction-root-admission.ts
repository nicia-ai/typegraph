/**
 * Every public member of a backend built on a caller's transaction is a call
 * of that transaction: refused before any statement while another call's
 * savepoint unit is open on it, and, a read, in flight from its entry until
 * its promise settles, so a unit another call tries to open meanwhile is
 * refused.
 *
 * Each such backend (`createPostgresBackend(tx)`, `createSqliteBackend(tx)`
 * over libSQL's transaction object) runs every transaction it opens as a
 * savepoint on the caller's transaction, a unit of it
 * (`src/store/root-savepoint-units.ts`). A member that ran while another
 * call's unit was open would run inside that savepoint and be rolled back
 * with it, after reporting success.
 *
 * The audit is a ratchet. It enumerates the members the backend actually
 * exposes, its catalog probes and its command port included, and requires
 * each to have a disposition here: a read, a call, a synchronous call, or not
 * a call (with the reason). A new member without a disposition fails it, and
 * so does a call member that runs beside another call's unit, or a read that
 * lets a unit open beside it. The statements each member issues when it is
 * the only call are pinned per driver as a golden, so the admission adds
 * none.
 *
 * Statements are counted at the driver (`openTracedConnection`), below every
 * backend: a member that reaches the caller's handle straight through Drizzle
 * is counted as much as one that uses the statement queue.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  createAdapterStore,
  createAdapterStoreWithSchema,
  defineEdge,
  defineGraph,
  defineNode,
  partOf,
} from "../../../src";
import { deriveBackend } from "../../../src/backend/derive-backend";
import {
  buildSqliteEngineProfile,
  createSqlBackend,
  type SqlEngineProfile,
} from "../../../src/backend/drizzle/engine";
import type { AnySqliteDatabase } from "../../../src/backend/drizzle/execution/sqlite-execution";
import { createPostgresTables } from "../../../src/backend/drizzle/schema/postgres";
import { createSqliteTables } from "../../../src/backend/drizzle/schema/sqlite";
import { resolveBoundTransactionHandle } from "../../../src/backend/native-transaction-handle";
import { createPostgresBackend } from "../../../src/backend/postgres";
import { createSqliteBackend } from "../../../src/backend/sqlite";
import type {
  AdapterBackend,
  TransactionBackend,
  TransactionOptions,
} from "../../../src/backend/types";
import { defineGraphExtension } from "../../../src/graph-extension";
import { defineEdgeIndex, defineNodeIndex } from "../../../src/indexes";
import { createSqlSchema } from "../../../src/query/compiler/schema";
import { sql } from "../../../src/query/sql-fragment";
import { asCompiledRowsSql } from "../../../src/query/sql-intent";
import {
  instantiateGraphTemplate,
  registerGraphTemplate,
} from "../../../src/schema/graph-templates";
import { resolveNativeTransactionState } from "../../../src/store/native-transaction-state";
import { resetRevisionOrigin } from "../../../src/store/recorded-capture/clock";
import { requireDefined } from "../../../src/utils/presence";
import { expectObservation } from "../../helpers/known-defect";
import {
  prefixedTableNames,
  type TracedConnection,
} from "../../helpers/traced-connection";
import {
  ROOT_MEMBER_ARGUMENTS,
  type RootMemberFixture,
} from "./root-member-arguments";
import type {
  IntegrationLaneDriver,
  IntegrationTestContext,
} from "./test-context";
import {
  ADOPTED_UNDER_SAVEPOINT_REFUSAL,
  type Refusal,
  refusalOf,
  SAVEPOINT_OPEN_REFUSAL,
  SIBLINGS_IN_FLIGHT_REFUSAL,
  typedErrorOf,
} from "./transaction-session-hazards";

const RaPerson = defineNode("RaPerson", {
  schema: z.object({ name: z.string(), email: z.string() }),
});
const RaTeam = defineNode("RaTeam", { schema: z.object({ name: z.string() }) });
const raKnows = defineEdge("raKnows", { schema: z.object({}) });
const raMemberOf = defineEdge("raMemberOf", { schema: z.object({}) });

let graphCounter = 0;

function buildGraph(fixedId?: string) {
  graphCounter += 1;
  return defineGraph({
    id: fixedId ?? `transaction_root_admission_${graphCounter}`,
    nodes: {
      RaPerson: {
        type: RaPerson,
        unique: [
          {
            name: "ra_person_email",
            fields: ["email"],
            scope: "kind",
            collation: "binary",
          },
        ],
        onDelete: "cascade",
      },
      RaTeam: { type: RaTeam, onDelete: "cascade" },
    },
    edges: {
      raKnows: { type: raKnows, from: [RaPerson], to: [RaPerson] },
      raMemberOf: {
        type: raMemberOf,
        from: [RaPerson],
        to: [RaTeam],
        cardinality: "one",
      },
    },
    ontology: [partOf(RaPerson, RaTeam, { via: raMemberOf })],
    identity: { sameIdAcrossKinds: "ignore" },
  });
}

type RaGraph = ReturnType<typeof buildGraph>;

const RaTag = defineNode("RaTag", { schema: z.object({ label: z.string() }) });
const raTagged = defineEdge("raTagged", {
  schema: z.object({ weight: z.string() }),
});

/** A graph with one node index and one edge index: two index buckets. */
function buildIndexedGraph() {
  graphCounter += 1;
  return defineGraph({
    id: `transaction_root_admission_indexed_${graphCounter}`,
    nodes: { RaTag: { type: RaTag } },
    edges: { raTagged: { type: raTagged, from: [RaTag], to: [RaTag] } },
    indexes: [
      defineNodeIndex(RaTag, {
        name: `ra_tag_label_${graphCounter}`,
        fields: ["label"],
      }),
      defineEdgeIndex(raTagged, {
        name: `ra_tagged_weight_${graphCounter}`,
        fields: ["weight"],
      }),
    ],
  });
}

const TABLE_NAMES = prefixedTableNames("tra");

const CALLER_TRANSACTION_DRIVERS: ReadonlySet<IntegrationLaneDriver> = new Set([
  "pglite",
  "node-postgres",
  "postgres-js",
  "libsql",
]);

const POSTGRES_DRIVERS: ReadonlySet<IntegrationLaneDriver> = new Set([
  "pglite",
  "node-postgres",
  "postgres-js",
]);

/**
 * A member's disposition: a read (refused inside a unit, and in flight until
 * it settles), a call (refused inside a unit), a call that is synchronous by
 * contract (refused by throwing), or not a call.
 */
type Disposition =
  | Readonly<{ call: "read" | "call" | "synchronous" }>
  | Readonly<{ notACall: string }>;

const READ = { call: "read" } as const;
const CALL = { call: "call" } as const;
const VALUE = { notACall: "a value the backend exposes; issues no statement" };
const DERIVATION = {
  notACall: "derives text synchronously; issues no statement",
};

/**
 * Every member of a backend built on a caller's transaction, by its path
 * (`catalog.*` and `commands.execute` are the members of the probe bag and
 * the command port).
 */
const ROOT_MEMBERS: Readonly<Record<string, Disposition>> = {
  dialect: VALUE,
  capabilities: VALUE,
  tableNames: VALUE,
  fulltextStrategy: VALUE,
  vectorStrategy: VALUE,
  fenceSql: VALUE,
  schemaProvisioning: VALUE,
  "commands.session": VALUE,
  "catalog.indexBehavior": VALUE,
  compileSql: DERIVATION,
  identityTableDdl: DERIVATION,
  recordedTableDdl: DERIVATION,
  close: {
    notACall:
      "ends this backend's own use of the caller's transaction; issues no statement on it",
  },
  adoptTransaction: { call: "synchronous" },
  transaction: CALL,
  transactionWithNative: CALL,
  schemaWriteTransaction: CALL,
  adoptSchemaWriteTransaction: CALL,
  getNode: READ,
  getNodes: READ,
  lockNodes: READ,
  findNodesByKind: READ,
  findNodesAcrossKinds: READ,
  countNodesByKind: READ,
  getEdge: READ,
  getEdges: READ,
  countEdgesAtEndpoint: READ,
  countEdgesByKind: READ,
  edgeExistsBetween: READ,
  findEdgesConnectedTo: READ,
  findEdgesConnectedToNodes: READ,
  findEdgesByKind: READ,
  findActiveEdgesBySourceV1: READ,
  findEdgesByMatchIdentity: READ,
  findEdgesAcrossKinds: READ,
  findEdgesByEndpointSet: READ,
  findEdgesByHeterogeneousEndpointSet: READ,
  checkUnique: READ,
  checkUniqueBatch: READ,
  vectorSearch: READ,
  fulltextSearch: READ,
  hybridSearch: READ,
  getActiveSchema: READ,
  getSchemaVersion: READ,
  getIndexMaterialization: READ,
  getIndexMaterializations: READ,
  getContributionMaterialization: READ,
  getReconciliationMarker: READ,
  getAllKindRemovals: READ,
  getPendingKindRemovals: READ,
  probeContributions: READ,
  verifyContributions: READ,
  readConstraintFenceViolations: READ,
  revisionChangesJournalReady: READ,
  "catalog.tableExists": READ,
  "catalog.tablesExist": READ,
  "catalog.indexStates": READ,
  "catalog.columnTypes": READ,
  "catalog.dropInvalidIndex": READ,
  execute: READ,
  executeStatement: CALL,
  executeTemporaryStatement: CALL,
  insertNode: CALL,
  insertNodeIfAbsent: CALL,
  insertNodeIfAbsentWithSchemaFence: CALL,
  insertNodeWithSchemaFence: CALL,
  insertNodeNoReturn: CALL,
  insertNodesBatch: CALL,
  insertNodesBatchReturning: CALL,
  updateNode: CALL,
  upsertHeterogeneousNodes: CALL,
  updateResolvedNodesBatch: CALL,
  compareAndSetNode: CALL,
  updateNodeSet: CALL,
  deleteNode: CALL,
  hardDeleteNode: CALL,
  hardDeleteNodesBatch: CALL,
  insertEdge: CALL,
  insertEdgeNoReturn: CALL,
  insertEdgesBatch: CALL,
  insertEdgesBatchReturning: CALL,
  insertEdgesDurableBatchReturning: CALL,
  updateEdge: CALL,
  deleteEdge: CALL,
  deleteEdgesBatch: CALL,
  hardDeleteEdge: CALL,
  hardDeleteEdgesBatch: CALL,
  "commands.execute": CALL,
  insertUnique: CALL,
  insertUniqueBatch: CALL,
  deleteUnique: CALL,
  releaseUniquesByOwner: CALL,
  hardDeleteUniquesByNodeIds: CALL,
  hardDeleteUniquesByConcreteKind: CALL,
  claimEdgeCardinality: CALL,
  claimEdgeCardinalityGuarded: CALL,
  claimEdgeCardinalityBatch: CALL,
  purgeEdgeClaims: CALL,
  upsertEmbedding: CALL,
  upsertEmbeddingBatch: CALL,
  deleteEmbedding: CALL,
  deleteEmbeddingBatch: CALL,
  upsertFulltext: CALL,
  upsertFulltextBatch: CALL,
  deleteFulltext: CALL,
  deleteFulltextBatch: CALL,
  recordIndexMaterialization: CALL,
  claimIndexMaterialization: CALL,
  releaseIndexMaterializationClaim: CALL,
  recordContributionMaterialization: CALL,
  rebuildContribution: CALL,
  repairContributions: CALL,
  recordKindRemoval: CALL,
  setReconciliationMarker: CALL,
  refreshStatistics: CALL,
  commitSchemaVersion: CALL,
  commitSchemaVersionIfKindsEmpty: CALL,
  commitSchemaVersionWithPreflight: CALL,
  instantiateGraphTemplate: CALL,
  registerGraphTemplate: CALL,
  setActiveVersion: CALL,
  setActiveVersionWithPreflight: CALL,
  lockSchemaVersionForWrite: CALL,
  lockSchemaVersionAndGraphWrite: CALL,
  adoptBaseSchema: CALL,
  assertBaseSchemaCurrent: CALL,
  bootstrapTables: CALL,
  ensureExtension: CALL,
  ensureTrigramExtension: CALL,
  ensureFulltextTable: CALL,
  ensureIdentityTables: CALL,
  ensureIndexMaterializationsTable: CALL,
  ensureContributionMaterializationsTable: CALL,
  ensureKindRemovalsTable: CALL,
  ensureReconciliationMarkersTable: CALL,
  ensureRevisionOriginsTable: CALL,
  ensureRevisionChangesJournal: CALL,
  ensureEdgeMatchIdentityStorage: CALL,
  ensureRuntimeContributions: CALL,
  ensureVectorSlotContribution: CALL,
  ensureVectorSlotContributions: CALL,
  deleteVectorSlotContribution: CALL,
  deleteSchemaVectorSlotContribution: CALL,
  createVectorIndex: CALL,
  dropVectorIndex: CALL,
  executeDdl: CALL,
  executeSchemaDdl: CALL,
  assertRuntimeContributionsInitialized: CALL,
  assertVectorSlotInitialized: CALL,
  assertVectorSlotsInitialized: CALL,
  tableExists: CALL,
  clearGraph: CALL,
  clearGraphPreservingContributionMaterializations: CALL,
};

/** The members a value holds, its prototype chain's included. */
function keysOf(value: object): readonly string[] {
  const keys = new Set<string>();
  let current: object | null = value;
  while (current !== null && current !== Object.prototype) {
    for (const key of Object.getOwnPropertyNames(current)) {
      if (key !== "constructor") keys.add(key);
    }
    current = Object.getPrototypeOf(current) as object | null;
  }
  return [...keys];
}

/** The paths of every member `backend` exposes (see {@link ROOT_MEMBERS}). */
function memberPathsOf(backend: object): readonly string[] {
  return keysOf(backend).flatMap((key) => {
    const value: unknown = Reflect.get(backend, key);
    if (
      (key === "catalog" || key === "commands") &&
      typeof value === "object" &&
      value !== null
    ) {
      return keysOf(value).map((member) => `${key}.${member}`);
    }
    return [key];
  });
}

/** Calls the member at `path` on `backend` with `args`. */
function invokeMember(
  backend: object,
  path: string,
  args: readonly unknown[],
): unknown {
  const [head, tail] = path.split(".") as [string, string | undefined];
  const holder: unknown =
    tail === undefined ? backend : Reflect.get(backend, head);
  const member: unknown = Reflect.get(holder as object, tail ?? head);
  if (typeof member !== "function") {
    throw new TypeError(`${path} is not callable`);
  }
  return Reflect.apply(member, holder, args) as unknown;
}

type CallPath = Readonly<{
  path: string;
  kind: "read" | "call" | "synchronous";
}>;

const CALL_PATHS: readonly CallPath[] = Object.entries(ROOT_MEMBERS).flatMap(
  ([path, disposition]): CallPath[] =>
    "call" in disposition ? [{ path, kind: disposition.call }] : [],
);

/** The adoption members: refused inside another call's unit as an adoption. */
const ADOPTION_PATHS: ReadonlySet<string> = new Set([
  "adoptTransaction",
  "adoptSchemaWriteTransaction",
]);

/** How a member started inside another call's unit on its handle is refused. */
function refusalInsideUnit(path: string) {
  return ADOPTION_PATHS.has(path) ?
      ADOPTED_UNDER_SAVEPOINT_REFUSAL
    : SAVEPOINT_OPEN_REFUSAL;
}

/** What one invocation did: how it settled, and whether synchronously. */
type Invocation = Readonly<{ outcome: Refusal; threwSynchronously: boolean }>;

async function invocationOf(call: () => unknown): Promise<Invocation> {
  let returned: unknown;
  try {
    returned = call();
  } catch (error) {
    return { outcome: typedErrorOf(error), threwSynchronously: true };
  }
  return {
    outcome: await refusalOf(Promise.resolve(returned)),
    threwSynchronously: false,
  };
}

/** A settled outcome as one golden line: `fulfilled`, or the failure's name and code. */
function outcomeLine(invocation: Invocation): string {
  const { outcome } = invocation;
  if (typeof outcome === "string") return `rejected ${outcome.split(":")[0]}`;
  if ("fulfilled" in outcome) return "fulfilled";
  return `rejected ${outcome.error} ${outcome.code}${
    invocation.threwSynchronously ? " (synchronously)" : ""
  }`;
}

/** A seeded person's reference. */
function person(id: string): never {
  return { kind: "RaPerson", id } as never;
}

function argumentsOf(path: string, fixture: RootMemberFixture) {
  return requireDefined(
    ROOT_MEMBER_ARGUMENTS[path],
    `no arguments for ${path}`,
  )(fixture);
}

/** A read of a seeded node: one statement, and the one the in-flight cases hold. */
function readOf(
  overCaller: AdapterBackend<unknown>,
  fixture: RootMemberFixture,
): Promise<Invocation> {
  return invocationOf(() =>
    invokeMember(overCaller, "getNode", argumentsOf("getNode", fixture)),
  );
}

/** A rows query of literal SQL text. */
function rowsOf(text: string) {
  return asCompiledRowsSql(sql.raw(text));
}

/** Whether `outcome` is a {@link TransactionCallRefusedError}, for any reason. */
function isCallRefusal(outcome: Refusal): boolean {
  return (
    typeof outcome === "object" &&
    "code" in outcome &&
    outcome.code === "TRANSACTION_CALL_REFUSED"
  );
}

/** Thrown to roll a caller's transaction back once a case has observed it. */
class CallerRollback extends Error {}

/** One statement's text, whitespace collapsed and per-run tokens replaced. */
function canonical(text: string, graphId: string): string {
  return text
    .replaceAll(/\s+/gu, " ")
    .trim()
    .replaceAll(graphId, "<graph>")
    .replaceAll(
      /[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}/gu,
      "<uuid>",
    )
    .replaceAll(/\b[\da-f]{32}\b/gu, "<hex>");
}

export function registerTransactionRootAdmissionTests(
  context: IntegrationTestContext,
): void {
  function overCallerTransaction(native: unknown): AdapterBackend<unknown> {
    return context.driver === "libsql" ?
        (createSqliteBackend(native as never, {
          tables: createSqliteTables(TABLE_NAMES),
          executionProfile: { transactionMode: "drizzle" },
        }) as AdapterBackend<unknown>)
      : (createPostgresBackend(native as never, {
          tables: createPostgresTables(TABLE_NAMES),
        }) as AdapterBackend<unknown>);
  }

  /**
   * A backend over `native` built from a profile written the way an
   * external author writes one: every field a bundled builder's profile
   * carries, listed by name, and nothing more. The admission must come with
   * the builder's opaque assembly, not with a field such an author could
   * leave out. Only the SQLite builder accepts a caller's transaction
   * handle; the public PostgreSQL builder refuses one
   * (`TRANSACTION_REQUIRES_SCOPED_BACKEND`).
   */
  function overCustomProfile(native: unknown): AdapterBackend<unknown> {
    const base = buildSqliteEngineProfile(native as AnySqliteDatabase, {
      tables: createSqliteTables(TABLE_NAMES),
      executionProfile: { transactionMode: "drizzle" },
    });
    const custom: SqlEngineProfile<AnySqliteDatabase> = {
      dialect: base.dialect,
      tableNames: base.tableNames,
      execution: base.execution,
      strategy: base.strategy,
      fulltext: base.fulltext,
      vector: base.vector,
      declaredCapabilities: base.declaredCapabilities,
      schemaProvisioning: base.schemaProvisioning,
      resourceAudit: base.resourceAudit,
      autocommit: base.autocommit,
      provisioning: base.provisioning,
      contributionRuntime: base.contributionRuntime,
      identityRuntime: base.identityRuntime,
      graphTemplateRuntime: base.graphTemplateRuntime,
      baseSchemaRuntime: base.baseSchemaRuntime,
      indexMaterializationRuntime: base.indexMaterializationRuntime,
      kindRemovalRuntime: base.kindRemovalRuntime,
      close: () => base.close(),
      assembly: base.assembly,
    };
    return createSqlBackend(custom) as AdapterBackend<unknown>;
  }

  type Lane = Readonly<{
    connection: TracedConnection;
    root: AdapterBackend<unknown>;
    graph: RaGraph;
    fixtureOf: (native: unknown) => RootMemberFixture;
  }>;

  /** A traced connection with the fixture graph committed on it. */
  async function openLane(fixedGraphId?: string): Promise<Lane> {
    const connection = await context.openTracedConnection([TABLE_NAMES]);
    const root = requireDefined(connection.backends[0]);
    const graph = buildGraph(fixedGraphId);
    const [store] = await createAdapterStoreWithSchema(graph, root);
    await store.nodes.RaPerson.create(
      { name: "p1", email: "p1@example.test" },
      { id: "p1" },
    );
    await store.nodes.RaPerson.create(
      { name: "p2", email: "p2@example.test" },
      { id: "p2" },
    );
    await store.nodes.RaTeam.create({ name: "t1" }, { id: "t1" });
    await store.nodes.RaTeam.create({ name: "t2" }, { id: "t2" });
    await store.edges.raKnows.create(
      person("p1"),
      person("p2"),
      {},
      {
        id: "k1",
      },
    );
    await store.edges.raMemberOf.create(
      person("p1"),
      { kind: "RaTeam", id: "t1" } as never,
      {},
      { id: "m1" },
    );
    const active = requireDefined(await root.getActiveSchema(graph.id));
    const identityTableNames = {
      identityAssertions: "tra_identity_assertions",
      recordedIdentityAssertions: "tra_recorded_identity_assertions",
      identityClosure: "tra_identity_closure",
      identitySeparation: "tra_identity_separation",
      identityTransitions: "tra_identity_transitions",
      identityTransitionRetention: "tra_identity_transition_retention",
    };
    return {
      connection,
      root,
      graph,
      fixtureOf: (native) => ({
        graphId: graph.id,
        schemaVersion: active.version,
        schemaHash: active.schema_hash,
        schemaDoc: JSON.parse(active.schema_doc) as never,
        identityTableNames,
        nativeTransaction: native,
      }),
    };
  }

  /**
   * Runs `observe` in a caller's transaction on `lane`, with a backend built
   * on it, and rolls the transaction back afterwards.
   */
  async function inCallerTransaction<T>(
    lane: Lane,
    observe: (
      overCaller: AdapterBackend<unknown>,
      fixture: RootMemberFixture,
    ) => Promise<T>,
    options?: TransactionOptions,
  ): Promise<T> {
    let observed: { value: T } | undefined;
    await lane.root
      .transactionWithNative(async (_target, native) => {
        observed = {
          value: await observe(
            overCallerTransaction(native),
            lane.fixtureOf(native),
          ),
        };
        throw new CallerRollback();
      }, options)
      .catch((error: unknown) => {
        if (!(error instanceof CallerRollback)) throw error;
      });
    return requireDefined(observed).value;
  }

  describe.runIf(CALLER_TRANSACTION_DRIVERS.has(context.driver))(
    "transaction root admission: a backend built on a caller's transaction",
    () => {
      it("gives every member a disposition, and every disposition names a member", async () => {
        const lane = await openLane();
        try {
          const paths = await inCallerTransaction(lane, (overCaller) =>
            Promise.resolve(memberPathsOf(overCaller)),
          );
          const undisposed = paths.filter((path) => !(path in ROOT_MEMBERS));
          const exposed = new Set(paths);
          const absent = Object.keys(ROOT_MEMBERS).filter(
            (path) => !exposed.has(path),
          );
          const withoutArguments = CALL_PATHS.filter(
            (call) => !(call.path in ROOT_MEMBER_ARGUMENTS),
          ).map((call) => call.path);
          expect({ undisposed, withoutArguments }).toEqual({
            undisposed: [],
            withoutArguments: [],
          });
          // SQLite offers no PostgreSQL extension, vector, schema-write adoption,
          // index-claim or heterogeneous-upsert member; PostgreSQL every member
          // the table names.
          expect(absent.toSorted()).toEqual(
            context.driver === "libsql" ?
              [
                "adoptSchemaWriteTransaction",
                "assertVectorSlotInitialized",
                "assertVectorSlotsInitialized",
                "claimIndexMaterialization",
                "deleteEmbedding",
                "deleteEmbeddingBatch",
                "deleteVectorSlotContribution",
                "ensureExtension",
                "ensureTrigramExtension",
                "ensureVectorSlotContribution",
                "ensureVectorSlotContributions",
                "fenceSql",
                "hybridSearch",
                "lockSchemaVersionAndGraphWrite",
                "releaseIndexMaterializationClaim",
                "upsertEmbedding",
                "upsertEmbeddingBatch",
                "upsertHeterogeneousNodes",
                "vectorSearch",
                "vectorStrategy",
              ]
            : [],
          );
        } finally {
          await lane.connection.close();
        }
      });

      it("refuses every member started inside another call's savepoint unit, before any statement", async () => {
        const lane = await openLane();
        const observed: Record<string, unknown> = {};
        const expected: Record<string, unknown> = {};
        try {
          for (const call of CALL_PATHS) {
            await inCallerTransaction(lane, async (overCaller, fixture) => {
              if (!memberPathsOf(overCaller).includes(call.path)) return;
              const store = createAdapterStore(lane.graph, overCaller);
              await refusalOf(
                store.transaction(async () => {
                  const mark = lane.connection.statements().length;
                  const invocation = await invocationOf(() =>
                    invokeMember(
                      overCaller,
                      call.path,
                      argumentsOf(call.path, fixture),
                    ),
                  );
                  observed[call.path] = {
                    ...invocation,
                    statements: lane.connection
                      .statements()
                      .slice(mark)
                      .map((statement) => statement.text),
                  };
                  throw new Error("the other call's unit rolls back");
                }),
              );
              expected[call.path] = {
                outcome: refusalInsideUnit(call.path),
                threwSynchronously: call.kind === "synchronous",
                statements: [],
              };
            });
          }
        } finally {
          await lane.connection.close();
        }
        expect(observed).toEqual(expected);
      });

      // A profile an external author writes lists the fields a bundled
      // builder's profile carries and nothing more: the admission must come
      // with the builder's opaque assembly, not with a field such an author
      // could leave out. Only the SQLite builder accepts a caller's
      // transaction handle; the public PostgreSQL builder refuses one
      // (`TRANSACTION_REQUIRES_SCOPED_BACKEND`).
      it.runIf(context.driver === "libsql")(
        "refuses every member of a backend built from a custom profile, started inside another call's unit, before any statement",
        async () => {
          const lane = await openLane();
          const observed: Record<string, unknown> = {};
          const expected: Record<string, unknown> = {};
          try {
            for (const call of CALL_PATHS) {
              await inCallerTransaction(lane, async (_overCaller, fixture) => {
                const backend = overCustomProfile(fixture.nativeTransaction);
                if (!memberPathsOf(backend).includes(call.path)) return;
                const store = createAdapterStore(lane.graph, backend);
                await refusalOf(
                  store.transaction(async () => {
                    const mark = lane.connection.statements().length;
                    const invocation = await invocationOf(() =>
                      invokeMember(
                        backend,
                        call.path,
                        argumentsOf(call.path, fixture),
                      ),
                    );
                    observed[call.path] = {
                      ...invocation,
                      statements: lane.connection.statements().length - mark,
                    };
                    throw new Error("the other call's unit rolls back");
                  }),
                );
                expected[call.path] = {
                  outcome: refusalInsideUnit(call.path),
                  threwSynchronously: call.kind === "synchronous",
                  statements: 0,
                };
              });
            }
          } finally {
            await lane.connection.close();
          }
          expect(observed).toEqual(expected);
        },
      );

      it("refuses a unit that tries to open while a read is in flight, and the read is not refused", async () => {
        const lane = await openLane();
        const observed: Record<string, unknown> = {};
        const expected: Record<string, unknown> = {};
        try {
          for (const call of CALL_PATHS.filter(
            (entry) => entry.kind === "read",
          )) {
            await inCallerTransaction(lane, async (overCaller, fixture) => {
              if (!memberPathsOf(overCaller).includes(call.path)) return;
              const read = invocationOf(() =>
                invokeMember(
                  overCaller,
                  call.path,
                  argumentsOf(call.path, fixture),
                ),
              );
              // Started in the same turn, while the read has not settled.
              const unit = refusalOf(
                overCaller.transaction(() => Promise.resolve()),
              );
              const settled = await read;
              observed[call.path] = {
                unit: await unit,
                readRefused:
                  typeof settled.outcome === "object" &&
                  "code" in settled.outcome &&
                  settled.outcome.code === "TRANSACTION_CALL_REFUSED",
              };
              expected[call.path] = {
                unit: SIBLINGS_IN_FLIGHT_REFUSAL,
                readRefused: false,
              };
            });
          }
        } finally {
          await lane.connection.close();
        }
        expect(observed).toEqual(expected);
      });

      it("refuses every call that starts while a read is in flight, before any statement", async () => {
        const lane = await openLane();
        const observed: Record<string, unknown> = {};
        const expected: Record<string, unknown> = {};
        try {
          const readAlone = await inCallerTransaction(
            lane,
            async (overCaller, fixture) => {
              lane.connection.reset();
              await readOf(overCaller, fixture);
              return lane.connection.statements().length;
            },
          );
          for (const call of CALL_PATHS.filter(
            (entry) => entry.kind === "call",
          )) {
            await inCallerTransaction(lane, async (overCaller, fixture) => {
              if (!memberPathsOf(overCaller).includes(call.path)) return;
              const args = argumentsOf(call.path, fixture);
              lane.connection.reset();
              const read = readOf(overCaller, fixture);
              // Started in the same turn, while the read has not settled.
              const invocation = invocationOf(() =>
                invokeMember(overCaller, call.path, args),
              );
              const [settledRead, settledCall] = await Promise.all([
                read,
                invocation,
              ]);
              observed[call.path] = {
                call: settledCall.outcome,
                read: settledRead.outcome,
                statementsBeyondTheRead:
                  lane.connection.statements().length - readAlone,
              };
              expected[call.path] = {
                call: SIBLINGS_IN_FLIGHT_REFUSAL,
                read: { fulfilled: true },
                statementsBeyondTheRead: 0,
              };
            });
          }
        } finally {
          await lane.connection.close();
        }
        expect(observed).toEqual(expected);
      });

      it("issues the same statements for each member called on its own", async () => {
        // A fixed graph id: the relation names a vector slot derives hash it.
        const lane = await openLane("transaction_root_admission_golden");
        const lines: string[] = [];
        try {
          for (const call of CALL_PATHS) {
            await inCallerTransaction(lane, async (overCaller, fixture) => {
              if (!memberPathsOf(overCaller).includes(call.path)) return;
              const args = argumentsOf(call.path, fixture);
              lane.connection.reset();
              const invocation = await invocationOf(() =>
                invokeMember(overCaller, call.path, args),
              );
              lines.push(
                `### ${call.path}: ${outcomeLine(invocation)}`,
                ...lane.connection
                  .statements()
                  .map((statement) => canonical(statement.text, lane.graph.id)),
              );
            });
          }
        } finally {
          await lane.connection.close();
        }
        await expect(`${lines.join("\n")}\n`).toMatchFileSnapshot(
          new URL(
            `../../__snapshots__/transaction-root-admission/${context.driver}.sql`,
            import.meta.url,
          ).pathname,
        );
      });

      // The maintainer's sequence: inside a Store call's savepoint unit, an
      // overlapping create is refused; a call that would create an extension
      // on the same backend must be too, or its extension must survive the
      // unit's rollback. The caller commits.
      it.runIf(POSTGRES_DRIVERS.has(context.driver))(
        "refuses ensureExtension inside another call's unit, and the caller's commit keeps what the extension was",
        async () => {
          const lane = await openLane();
          try {
            const present = async () => {
              const rows = await lane.root.execute<{ present: number }>(
                rowsOf(
                  "SELECT COUNT(*)::int AS present FROM pg_extension WHERE extname = 'pg_trgm'",
                ),
              );
              return requireDefined(rows[0]).present;
            };
            const before = await present();
            let outcomes: Readonly<Record<string, Refusal>> = {};
            let statementsInside = -1;
            await lane.root.transactionWithNative(async (_target, native) => {
              const overCaller = overCallerTransaction(native);
              const store = createAdapterStore(lane.graph, overCaller);
              await refusalOf(
                store.transaction(async (tx) => {
                  await tx.nodes.RaTeam.create({ name: "u" }, { id: "u" });
                  const mark = lane.connection.statements().length;
                  outcomes = {
                    create: await refusalOf(
                      store.nodes.RaTeam.create({ name: "v" }, { id: "v" }),
                    ),
                    ensureExtension: await refusalOf(
                      requireDefined(overCaller.ensureExtension)("pg_trgm"),
                    ),
                  };
                  statementsInside = lane.connection.statements().length - mark;
                  throw new Error("the other call's unit rolls back");
                }),
              );
            });
            expect({
              outcomes,
              statementsInside,
              presentAfterCommit: await present(),
            }).toEqual({
              outcomes: {
                create: SAVEPOINT_OPEN_REFUSAL,
                ensureExtension: SAVEPOINT_OPEN_REFUSAL,
              },
              statementsInside: 0,
              presentAfterCommit: before,
            });
          } finally {
            await lane.connection.close();
          }
        },
      );

      it("refuses a template instantiation inside another call's unit, and the caller's commit holds no instance", async () => {
        const lane = await openLane();
        try {
          const instanceId = `${lane.graph.id}_instance`;
          const fixture = lane.fixtureOf(undefined);
          await requireDefined(lane.root.registerGraphTemplate)({
            templateId: `ra_template_${lane.graph.id}`,
            schemaHash: fixture.schemaHash,
            schemaDoc: fixture.schemaDoc,
          });
          let outcome: Refusal = "never called";
          let statementsInside = -1;
          await lane.root.transactionWithNative(async (_target, native) => {
            const overCaller = overCallerTransaction(native);
            const store = createAdapterStore(lane.graph, overCaller);
            await refusalOf(
              store.transaction(async () => {
                const mark = lane.connection.statements().length;
                outcome = await refusalOf(
                  requireDefined(overCaller.instantiateGraphTemplate)({
                    templateId: `ra_template_${lane.graph.id}`,
                    templateSchemaHash: fixture.schemaHash,
                    graphId: instanceId,
                    schemaHash: fixture.schemaHash,
                  }),
                );
                statementsInside = lane.connection.statements().length - mark;
                throw new Error("the other call's unit rolls back");
              }),
            );
          });
          expect({
            outcome,
            statementsInside,
            instance: await lane.root.getActiveSchema(instanceId),
          }).toEqual({
            outcome: SAVEPOINT_OPEN_REFUSAL,
            statementsInside: 0,
            instance: undefined,
          });
        } finally {
          await lane.connection.close();
        }
      });

      // A member that is not a read is a call from its entry until it
      // settles: a unit another call tries to open while it runs is refused
      // before its SAVEPOINT, so the member is never refused part way, after
      // statements the caller's commit would keep. Template instantiation
      // (a schema row, then the contribution markers copied beside it)
      // started in the same turn as a unit.
      it("refuses a unit started beside a template instantiation, which commits whole", async () => {
        const lane = await openLane();
        try {
          const instanceId = `${lane.graph.id}_beside`;
          const fixture = lane.fixtureOf(undefined);
          const templateId = `ra_template_beside_${lane.graph.id}`;
          await requireDefined(lane.root.registerGraphTemplate)({
            templateId,
            schemaHash: fixture.schemaHash,
            schemaDoc: fixture.schemaDoc,
          });
          let outcomes: Readonly<{ instantiation: Refusal; unit: Refusal }> = {
            instantiation: "never called",
            unit: "never called",
          };
          await lane.root.transactionWithNative(async (_target, native) => {
            const overCaller = overCallerTransaction(native);
            const instantiation = refusalOf(
              requireDefined(overCaller.instantiateGraphTemplate)({
                templateId,
                templateSchemaHash: fixture.schemaHash,
                graphId: instanceId,
                schemaHash: fixture.schemaHash,
              }),
            );
            const unit = refusalOf(
              overCaller.transaction(() => Promise.resolve()),
            );
            outcomes = {
              instantiation: await instantiation,
              unit: await unit,
            };
          });
          const instance = await lane.root.getActiveSchema(instanceId);
          const markersOf = async (graphId: string) => {
            const rows = await lane.root.execute<{ markers: number | string }>(
              rowsOf(
                `SELECT CAST(COUNT(*) AS INTEGER) AS markers FROM ${TABLE_NAMES.contributionMaterializations} WHERE graph_id = '${graphId}'`,
              ),
            );
            return Number(requireDefined(rows[0]).markers);
          };
          const sourceMarkers = await markersOf(lane.graph.id);
          expect({
            ...outcomes,
            instanceAfterCommit: instance !== undefined,
            sourceHasMarkers: sourceMarkers > 0,
            instanceMarkers: await markersOf(instanceId),
          }).toEqual({
            instantiation: { fulfilled: true },
            unit: SIBLINGS_IN_FLIGHT_REFUSAL,
            instanceAfterCommit: true,
            sourceHasMarkers: true,
            instanceMarkers: sourceMarkers,
          });
        } finally {
          await lane.connection.close();
        }
      });

      // The whole running operation is one admission: the public
      // `instantiateGraphTemplate` (base-schema check, then the schema row and
      // its contribution markers) beside a sibling started before it or at
      // any one of its statements either completes, with the row and the
      // markers both committed, or is refused, with neither. A reported
      // refusal with a committed instance is the defect this pins.
      it("commits a template instantiation whole or refuses it whole, beside a sibling started at any of its statements", async () => {
        const lane = await openLane();
        try {
          const [source] = await createAdapterStoreWithSchema(
            lane.graph,
            lane.root,
          );
          const template = await registerGraphTemplate(lane.root, {
            templateId: `ra_template_sweep_${lane.graph.id}`,
            reconciled: source.reconciledSchema,
          });
          const markersOf = async (graphId: string) => {
            const rows = await lane.root.execute<{ markers: number | string }>(
              rowsOf(
                `SELECT CAST(COUNT(*) AS INTEGER) AS markers FROM ${TABLE_NAMES.contributionMaterializations} WHERE graph_id = '${graphId}'`,
              ),
            );
            return Number(requireDefined(rows[0]).markers);
          };
          const sourceMarkers = await markersOf(lane.graph.id);
          // The public operation, and the backend member it runs alone.
          type Entry = "operation" | "member";
          const entries: readonly Entry[] = ["operation", "member"];
          const instantiate = (
            entry: Entry,
            overCaller: AdapterBackend<unknown>,
            graphId: string,
          ): Promise<unknown> =>
            entry === "operation" ?
              instantiateGraphTemplate(overCaller, { template, graphId })
            : requireDefined(overCaller.instantiateGraphTemplate)({
                templateId: template.id,
                templateSchemaHash:
                  template.registryHash ?? template.schemaHash,
                graphId,
                schemaHash: template.schemaHash,
              });
          const aloneOf: Record<Entry, number> = { operation: 0, member: 0 };
          for (const entry of entries) {
            aloneOf[entry] = await inCallerTransaction(
              lane,
              async (overCaller) => {
                lane.connection.reset();
                await instantiate(entry, overCaller, `${lane.graph.id}_alone`);
                return lane.connection.statements().length;
              },
            );
          }
          type Sibling = "unit" | "read" | "call";
          const siblings: readonly Sibling[] = ["unit", "read", "call"];
          const startSibling = (
            sibling: Sibling,
            overCaller: AdapterBackend<unknown>,
            fixture: RootMemberFixture,
            tag: string,
          ): Promise<unknown> => {
            switch (sibling) {
              case "unit": {
                return refusalOf(
                  overCaller.transaction(() => Promise.resolve()),
                );
              }
              case "read": {
                return readOf(overCaller, fixture);
              }
              case "call": {
                const [node] = argumentsOf("insertNode", fixture) as [
                  Readonly<Record<string, unknown>>,
                ];
                return invocationOf(() =>
                  invokeMember(overCaller, "insertNode", [
                    { ...node, id: tag, props: { name: tag } },
                  ]),
                );
              }
            }
          };
          const cases: string[] = [];
          const violations: Record<string, unknown> = {};
          // `before`: the sibling is started, still running, when the
          // instantiation starts. `after`: started in the same turn, right
          // after the instantiation's call. A number: started at that
          // statement of the instantiation.
          type Timing = "before" | "after" | number;
          let expectedCases = 0;
          for (const entry of entries) {
            const timings: readonly Timing[] = [
              "before",
              "after",
              ...Array.from(
                { length: aloneOf[entry] },
                (_unused, index) => index + 1,
              ),
            ];
            expectedCases += siblings.length * timings.length;
            for (const sibling of siblings) {
              for (const ordinal of timings) {
                const tag = `${entry}_${sibling}_${ordinal}`;
                const graphId = `${lane.graph.id}_${tag}`;
                let instantiation: Refusal = "never called";
                await lane.root.transactionWithNative(
                  async (_target, native) => {
                    const overCaller = overCallerTransaction(native);
                    const fixture = lane.fixtureOf(native);
                    let started: Promise<unknown> | undefined;
                    lane.connection.reset();
                    if (ordinal === "before") {
                      started = startSibling(sibling, overCaller, fixture, tag);
                    } else if (typeof ordinal === "number") {
                      lane.connection.interleave(ordinal, () => {
                        started = startSibling(
                          sibling,
                          overCaller,
                          fixture,
                          tag,
                        );
                      });
                    }
                    const running = refusalOf(
                      instantiate(entry, overCaller, graphId),
                    );
                    if (ordinal === "after") {
                      started = startSibling(sibling, overCaller, fixture, tag);
                    }
                    instantiation = await running;
                    await started;
                  },
                );
                cases.push(tag);
                const committed = {
                  instance:
                    (await lane.root.getActiveSchema(graphId)) !== undefined,
                  markers: await markersOf(graphId),
                };
                const fulfilled =
                  typeof instantiation === "object" &&
                  "fulfilled" in instantiation;
                const whole =
                  fulfilled ?
                    committed.instance && committed.markers === sourceMarkers
                  : !committed.instance && committed.markers === 0;
                if (!whole) violations[tag] = { instantiation, ...committed };
              }
            }
          }
          expect({
            sourceHasMarkers: sourceMarkers > 0,
            cases: cases.length,
            violations,
          }).toEqual({
            sourceHasMarkers: true,
            cases: expectedCases,
            violations: {},
          });
        } finally {
          await lane.connection.close();
        }
      }, 120_000);

      it.runIf(context.driver === "libsql")(
        "commits a Store write over a libSQL transaction built without an execution profile",
        async () => {
          const lane = await openLane();
          try {
            let create: Refusal = "never called";
            await lane.root.transactionWithNative(async (_target, native) => {
              const store = createAdapterStore(
                lane.graph,
                createSqliteBackend(native as never, {
                  tables: createSqliteTables(TABLE_NAMES),
                }),
              );
              create = await refusalOf(
                store.nodes.RaTeam.create({ name: "bare" }, { id: "bare" }),
              );
            });
            expectObservation<Readonly<{ create: Refusal }>>({
              lane: { driver: context.driver },
              observed: { create },
              correct: { create: { fulfilled: true } },
              defects: [
                {
                  label: "bare libSQL transaction backend frames with BEGIN",
                  on: { driver: ["libsql"] },
                  // Without `executionProfile: { transactionMode: "drizzle" }`
                  // the execution detector selects raw-SQL framing, and the
                  // write's BEGIN fails inside the caller's transaction.
                  today: {
                    create: "Error: Failed query: BEGIN IMMEDIATE\nparams: ",
                  },
                },
              ],
            });
          } finally {
            await lane.connection.close();
          }
        },
      );

      // SQLite can exercise opposite Store modes in one caller transaction.
      // PostgreSQL savepoints share one engine access mode, so exercise the
      // overlap with each valid mode. The isolated mismatch tests below cover
      // explicitly requesting the opposite PostgreSQL mode.
      for (const order of ["read-only first", "read-write first"] as const) {
        it(`refuses a store.transaction that opens beside another one on the caller's transaction (${order})`, async () => {
          const lane = await openLane();
          try {
            let earlier: Refusal = "never called";
            let later: Refusal = "never called";
            let laterStatements = -1;
            const earlierMode =
              order === "read-only first" ? "read_only" : "read_write";
            const postgres = POSTGRES_DRIVERS.has(context.driver);
            const laterMode =
              postgres ? earlierMode
              : earlierMode === "read_only" ? "read_write"
              : "read_only";
            const earlierOptions = { accessMode: earlierMode } as const;
            const laterOptions = { accessMode: laterMode } as const;
            await lane.root.transactionWithNative(
              async (_target, native) => {
                const store = createAdapterStore(
                  lane.graph,
                  overCallerTransaction(native),
                );
                earlier = await refusalOf(
                  store.transaction(async (tx) => {
                    const before = await tx.nodes.RaTeam.find();
                    const mark = lane.connection.statements().length;
                    later = await refusalOf(
                      store.transaction(async (inner) => {
                        await inner.nodes.RaTeam.find();
                        if (laterMode === "read_write") {
                          await inner.nodes.RaTeam.create(
                            { name: "late" },
                            { id: "late" },
                          );
                        }
                      }, laterOptions),
                    );
                    laterStatements =
                      lane.connection.statements().length - mark;
                    expect(await tx.nodes.RaTeam.find()).toEqual(before);
                  }, earlierOptions),
                );
                await expect(
                  store.transaction(
                    (tx) => tx.nodes.RaTeam.count(),
                    laterOptions,
                  ),
                ).resolves.toBe(2);
              },
              postgres ? earlierOptions : undefined,
            );
            const teams = await createAdapterStore(
              lane.graph,
              lane.root,
            ).nodes.RaTeam.find();
            expect({
              earlier,
              later,
              laterStatements,
              teams: teams.map((node) => node.id).toSorted(),
            }).toEqual({
              earlier: { fulfilled: true },
              later: SAVEPOINT_OPEN_REFUSAL,
              laterStatements: 0,
              teams: ["t1", "t2"],
            });
          } finally {
            await lane.connection.close();
          }
        });
      }

      // A transaction backend adopted on the caller's handle before a unit of
      // a backend over that handle opened is a binding of its own, not a Store
      // session: each of its statements is checked against the unit when it
      // is submitted (`admitBindingStatement`), so it is refused before it
      // runs inside the unit's savepoint.
      it("refuses a member of a transaction backend adopted on the handle inside a unit of a backend over it", async () => {
        const lane = await openLane();
        try {
          let insert: Refusal = "never called";
          await lane.root.transactionWithNative(async (_target, native) => {
            const adopted = requireDefined(lane.root.adoptTransaction)(native);
            const overCaller = overCallerTransaction(native);
            const fixture = lane.fixtureOf(native);
            await refusalOf(
              overCaller.transaction(async () => {
                insert = await invocationOf(() =>
                  invokeMember(
                    adopted,
                    "insertNode",
                    argumentsOf("insertNode", fixture),
                  ),
                ).then((invocation) => invocation.outcome);
                throw new Error("the other call's unit rolls back");
              }),
            );
          });
          expect({ insert }).toEqual({ insert: SAVEPOINT_OPEN_REFUSAL });
        } finally {
          await lane.connection.close();
        }
      });

      // The reverse of the adopted-context case: a Store-level unit of a
      // context adopted on the caller's handle (a bulk hard delete's
      // savepoint) refuses a member of a backend over the same handle started
      // inside it, before the member's first statement: the unit is the
      // native transaction's, and every layer asks the same start predicate
      // (`nativeTransactionStartRefusal`). The member starts when the unit's
      // first statement after its SAVEPOINT reaches the driver.
      it("refuses a backend member started inside a Store unit of a context adopted on the same handle", async () => {
        const lane = await openLane();
        try {
          const deleteThrough = (native: unknown) =>
            createAdapterStore(lane.graph, lane.root)
              .withTransaction(native)
              .nodes.RaTeam.bulkHardDelete(["t2" as never]);
          let alone: readonly string[] = [];
          await lane.root
            .transactionWithNative(async (_target, native) => {
              lane.connection.reset();
              await deleteThrough(native);
              alone = lane.connection
                .statements()
                .map((statement) => statement.text);
              throw new CallerRollback();
            })
            .catch((error: unknown) => {
              if (!(error instanceof CallerRollback)) throw error;
            });
          const savepoint = alone.findIndex((text) =>
            /^\s*savepoint\s/iu.test(text),
          );
          expect(savepoint).toBeGreaterThanOrEqual(0);
          let member: Promise<Invocation> | undefined;
          await lane.root
            .transactionWithNative(async (_target, native) => {
              const overCaller = overCallerTransaction(native);
              const fixture = lane.fixtureOf(native);
              lane.connection.reset();
              lane.connection.interleave(savepoint + 2, () => {
                member = invocationOf(() =>
                  invokeMember(
                    overCaller,
                    "insertNode",
                    argumentsOf("insertNode", fixture),
                  ),
                );
              });
              await deleteThrough(native);
              await member;
              throw new CallerRollback();
            })
            .catch((error: unknown) => {
              if (!(error instanceof CallerRollback)) throw error;
            });
          const { outcome: insert } = await requireDefined(member);
          expect({ insert }).toEqual({ insert: SAVEPOINT_OPEN_REFUSAL });
        } finally {
          await lane.connection.close();
        }
      });

      // A Store call through a context adopted on the caller's handle is a
      // call of that handle's native transaction from its entry until it
      // settles. A member of a backend over the same handle started at the
      // call's first statement may open a unit the call's later statements
      // would run inside, so it is refused before any statement of its own;
      // the Store call settles as it does alone.
      it("refuses a backend member started while a Store call of a context adopted on the same handle is running", async () => {
        const lane = await openLane();
        try {
          let member: Promise<Invocation> | undefined;
          let create: Refusal = "never called";
          await lane.root
            .transactionWithNative(async (_target, native) => {
              const overCaller = overCallerTransaction(native);
              const fixture = lane.fixtureOf(native);
              lane.connection.reset();
              lane.connection.interleave(1, () => {
                member = invocationOf(() =>
                  invokeMember(
                    overCaller,
                    "insertNode",
                    argumentsOf("insertNode", fixture),
                  ),
                );
              });
              create = await refusalOf(
                createAdapterStore(lane.graph, lane.root)
                  .withTransaction(native)
                  .nodes.RaTeam.create({ name: "t3" }, { id: "t3" }),
              );
              await member;
              throw new CallerRollback();
            })
            .catch((error: unknown) => {
              if (!(error instanceof CallerRollback)) throw error;
            });
          const { outcome: insert } = await requireDefined(member);
          expect({ create, insert }).toEqual({
            create: { fulfilled: true },
            insert: SIBLINGS_IN_FLIGHT_REFUSAL,
          });
        } finally {
          await lane.connection.close();
        }
      });

      // The reverse: a member of a backend over the caller's handle is a call
      // of the native transaction until it settles, so a Store unit of a
      // context adopted on the same handle beforehand (a bulk hard delete)
      // started at the member's first statement is refused before any
      // statement of its own; the member settles as it does alone.
      it("refuses a Store unit of a context adopted on the handle started while a backend member is running", async () => {
        const lane = await openLane();
        try {
          let unit: Promise<Refusal> | undefined;
          let insert: Invocation | undefined;
          await lane.root
            .transactionWithNative(async (_target, native) => {
              const overCaller = overCallerTransaction(native);
              const fixture = lane.fixtureOf(native);
              const adopted = createAdapterStore(
                lane.graph,
                lane.root,
              ).withTransaction(native);
              lane.connection.reset();
              lane.connection.interleave(1, () => {
                unit = refusalOf(
                  adopted.nodes.RaTeam.bulkHardDelete(["t2" as never]),
                );
              });
              insert = await invocationOf(() =>
                invokeMember(
                  overCaller,
                  "insertNode",
                  argumentsOf("insertNode", fixture),
                ),
              );
              await unit;
              throw new CallerRollback();
            })
            .catch((error: unknown) => {
              if (!(error instanceof CallerRollback)) throw error;
            });
          expect({
            insert: requireDefined(insert).outcome,
            unit: await requireDefined(unit),
          }).toEqual({
            insert: { fulfilled: true },
            unit: SIBLINGS_IN_FLIGHT_REFUSAL,
          });
        } finally {
          await lane.connection.close();
        }
      });

      // A history or revision-tracking Store's lineage revision reads its
      // allocation origin and its recorded clock. On a backend over the
      // caller's transaction each is a member of that backend, so the two run
      // one after another there (`settleRootCalls`): the first call on a new
      // Store, which ensures the origin relation, is not refused by its own
      // clock read.
      for (const options of [
        { history: true },
        { revisionTracking: true },
      ] as const) {
        it(`reads the lineage revision of a new Store (${Object.keys(options).join(", ")}) over the caller's transaction`, async () => {
          const lane = await openLane();
          try {
            await createAdapterStoreWithSchema(lane.graph, lane.root, options);
            const observed = await inCallerTransaction(lane, (overCaller) => {
              const store = createAdapterStore(lane.graph, overCaller, options);
              return requireDefined(store.lineageRevisionNow)
                .call(store)
                .then(
                  (revision) => (revision === undefined ? "none" : "revision"),
                  (error: unknown) => typedErrorOf(error),
                );
            });
            // A PostgreSQL Store with revision tracking alone resolves no
            // lineage source here, and answers without a call.
            expect(observed).toEqual(
              (
                "revisionTracking" in options &&
                  POSTGRES_DRIVERS.has(context.driver)
              ) ?
                "none"
              : "revision",
            );
          } finally {
            await lane.connection.close();
          }
        });
      }

      // One Store call that issues several members of the backend at once
      // (a kind removal records each removed kind's pending marker) is still
      // one call: none of its own members may refuse another.
      it("removes two runtime kinds in one call on a Store over the caller's transaction", async () => {
        const lane = await openLane();
        try {
          const observed = await inCallerTransaction(
            lane,
            async (overCaller) => {
              const store = createAdapterStore(lane.graph, overCaller);
              const evolved = await store.evolve(
                defineGraphExtension({
                  nodes: {
                    RaGadget: { properties: { label: { type: "string" } } },
                    RaGizmo: { properties: { label: { type: "string" } } },
                  },
                }),
              );
              const removal = await refusalOf(
                evolved.removeKinds(["RaGadget", "RaGizmo"]),
              );
              // Read once the removal has settled, every member it issued
              // included.
              const pending = await requireDefined(
                overCaller.getPendingKindRemovals,
              )(lane.graph.id).then(
                (entries) => entries.map((entry) => entry.kindName).toSorted(),
                (error: unknown) => typedErrorOf(error),
              );
              return { removal, pending };
            },
          );
          expect(observed).toEqual({
            removal: { fulfilled: true },
            pending: ["RaGadget", "RaGizmo"],
          });
        } finally {
          await lane.connection.close();
        }
      });

      // One materializeIndexes() call builds a node index and an edge index,
      // one bucket each. On a backend over the caller's transaction every
      // member is a call of that transaction until it settles, so the buckets
      // run one after another there (`rootAdmitsConcurrentCalls`): neither
      // build is refused by the other.
      it("materializes a node index and an edge index in one call on a Store over the caller's transaction", async () => {
        const lane = await openLane();
        try {
          const indexed = buildIndexedGraph();
          await createAdapterStoreWithSchema(indexed, lane.root);
          const observed = await inCallerTransaction(
            lane,
            async (overCaller) => {
              const store = createAdapterStore(indexed, overCaller);
              return store.materializeIndexes().then(
                ({ results }) =>
                  results
                    .map(
                      (entry) =>
                        `${entry.entity}:${entry.status}${entry.status === "failed" ? `(${JSON.stringify(typedErrorOf(entry.error))})` : ""}`,
                    )
                    .toSorted(),
                (error: unknown) => typedErrorOf(error),
              );
            },
          );
          // PostgreSQL builds an index only on a root backend: over a
          // caller's transaction the whole call is refused with that typed
          // error, as on main, never with one bucket's build refusing the
          // other's.
          expect(observed).toEqual(
            POSTGRES_DRIVERS.has(context.driver) ?
              {
                error: "ConfigurationError",
                code: "CONFIGURATION_ERROR",
                details: {
                  code: "CATALOG_DROP_INVALID_INDEX_REQUIRES_ROOT_BACKEND",
                },
              }
            : ["edge:created", "node:created"],
          );
        } finally {
          await lane.connection.close();
        }
      });

      it
        .runIf(POSTGRES_DRIVERS.has(context.driver))
        .each([
          "adapter",
          "native adapter",
          "store",
          "derived adapter",
        ] as const)(
        "checks explicit savepoint settings on the pinned session (%s)",
        async (surface) => {
          const lane = await openLane();
          try {
            await inCallerTransaction(
              lane,
              async (overCaller) => {
                const backend =
                  surface === "derived adapter" ?
                    deriveBackend(overCaller, {})
                  : overCaller;
                const store = createAdapterStore(lane.graph, backend);
                let entered = 0;
                const callback = () => {
                  entered += 1;
                  return Promise.resolve("entered");
                };
                const call = (options?: TransactionOptions) =>
                  surface === "store" ? store.transaction(callback, options)
                  : surface === "native adapter" ?
                    backend.transactionWithNative(callback, options)
                  : backend.transaction(callback, options);
                const settingsReads = () =>
                  lane.connection
                    .statements()
                    .filter(
                      (statement) =>
                        statement.text.includes("transaction_isolation") &&
                        statement.text.includes("transaction_read_only"),
                    );

                lane.connection.reset();
                await expect(call()).resolves.toBe("entered");
                expect(settingsReads()).toHaveLength(0);

                await expect(
                  call({ isolationLevel: "serializable" }),
                ).rejects.toMatchObject({
                  code: "CONFIGURATION_ERROR",
                  details: {
                    code: "NESTED_TRANSACTION_OPTIONS_MISMATCH",
                    requested: { isolationLevel: "serializable" },
                    effective: {
                      isolationLevel: "read_committed",
                      accessMode: "read_write",
                    },
                  },
                });
                await expect(
                  call({ accessMode: "read_only" }),
                ).rejects.toMatchObject({
                  code: "CONFIGURATION_ERROR",
                  details: {
                    code: "NESTED_TRANSACTION_OPTIONS_MISMATCH",
                    requested: { accessMode: "read_only" },
                    effective: {
                      isolationLevel: "read_committed",
                      accessMode: "read_write",
                    },
                  },
                });
                expect(entered).toBe(1);
                expect(settingsReads()).toHaveLength(2);

                await expect(
                  call({
                    isolationLevel: "read_committed",
                    accessMode: "read_write",
                  }),
                ).resolves.toBe("entered");
                expect(settingsReads()).toHaveLength(3);

                expect(entered).toBe(2);

                // A settings refusal rolls back only its savepoint. The caller
                // transaction can immediately admit another matching one.
                await expect(
                  call({ isolationLevel: "read_committed" }),
                ).resolves.toBe("entered");
                expect(settingsReads()).toHaveLength(4);
              },
              { isolationLevel: "read_committed", accessMode: "read_write" },
            );
          } finally {
            await lane.connection.close();
          }
        },
      );

      it.runIf(POSTGRES_DRIVERS.has(context.driver))(
        "honors a captured read-only Store session and refuses a looser isolation request",
        async () => {
          const lane = await openLane();
          try {
            const root = createAdapterStore(lane.graph, lane.root);
            await root.transaction(
              async (tx) => {
                if (tx.sqlAvailability !== "available")
                  throw new Error("Expected native transaction");
                const overCaller = overCallerTransaction(tx.sql);
                const nested = createAdapterStore(lane.graph, overCaller);
                const options = {
                  isolationLevel: "repeatable_read",
                  accessMode: "read_only",
                } as const;
                await expect(
                  nested.transaction(
                    async (view) => view.nodes.RaPerson.count(),
                    options,
                  ),
                ).resolves.toBe(2);

                let entered = false;
                await expect(
                  nested.transaction(
                    () => {
                      entered = true;
                      return Promise.resolve();
                    },
                    {
                      ...options,
                      isolationLevel: "read_committed",
                    },
                  ),
                ).rejects.toMatchObject({
                  details: {
                    code: "NESTED_TRANSACTION_OPTIONS_MISMATCH",
                    requested: {
                      isolationLevel: "read_committed",
                      accessMode: "read_only",
                    },
                    effective: {
                      isolationLevel: "repeatable_read",
                      accessMode: "read_only",
                    },
                  },
                });
                expect(entered).toBe(false);
                await expect(tx.nodes.RaPerson.count()).resolves.toBe(2);
              },
              { isolationLevel: "repeatable_read", accessMode: "read_only" },
            );
          } finally {
            await lane.connection.close();
          }
        },
      );

      it.runIf(POSTGRES_DRIVERS.has(context.driver))(
        "refuses a writable request on a native caller's read-only transaction",
        async () => {
          const lane = await openLane();
          try {
            await inCallerTransaction(
              lane,
              async (overCaller) => {
                let entered = false;
                await expect(
                  overCaller.transactionWithNative(
                    () => {
                      entered = true;
                      return Promise.resolve();
                    },
                    { accessMode: "read_write" },
                  ),
                ).rejects.toMatchObject({
                  details: {
                    code: "NESTED_TRANSACTION_OPTIONS_MISMATCH",
                    requested: { accessMode: "read_write" },
                    effective: {
                      isolationLevel: "read_committed",
                      accessMode: "read_only",
                    },
                  },
                });
                expect(entered).toBe(false);
              },
              { isolationLevel: "read_committed", accessMode: "read_only" },
            );
          } finally {
            await lane.connection.close();
          }
        },
      );

      it.runIf(context.driver === "libsql")(
        "refuses a recorded write on a read-only caller transaction",
        async () => {
          const lane = await openLane();
          try {
            await createAdapterStoreWithSchema(lane.graph, lane.root, {
              history: true,
            });
            const observed = await inCallerTransaction(lane, (overCaller) => {
              let captured: TransactionBackend | undefined;
              const decorated = deriveBackend(overCaller, {
                transaction: (run, options) =>
                  overCaller.transaction((transaction) => {
                    captured = transaction;
                    return run(transaction);
                  }, options),
              });
              return createAdapterStore(lane.graph, decorated, {
                history: true,
              }).transaction(
                async () => {
                  try {
                    await resetRevisionOrigin(
                      requireDefined(captured),
                      createSqlSchema(TABLE_NAMES),
                      lane.graph.id,
                    );
                    return "accepted";
                  } catch (error) {
                    return typedErrorOf(error);
                  }
                },
                {
                  accessMode: "read_only",
                  isolationLevel: "repeatable_read",
                },
              );
            });
            expect(observed).toMatchObject({
              error: "UnsupportedBackendCapabilityError",
            });
          } finally {
            await lane.connection.close();
          }
        },
      );

      // Ported from the transaction-local-settings work (b): two algorithms
      // started together on a caller's transaction, each changing `work_mem`
      // for itself. One of them is refused before its savepoint.
      it.runIf(POSTGRES_DRIVERS.has(context.driver))(
        "refuses one of two algorithms started together on a caller's transaction",
        async () => {
          const lane = await openLane();
          try {
            const observed = await inCallerTransaction(
              lane,
              async (overCaller) => {
                const store = createAdapterStore(lane.graph, overCaller);
                const readWorkMemory = async (): Promise<string> => {
                  const rows = await overCaller.execute<{ work_mem: string }>(
                    rowsOf("SELECT current_setting('work_mem') AS work_mem"),
                  );
                  return requireDefined(rows[0]).work_mem;
                };
                const before = await readWorkMemory();
                lane.connection.reset();
                const outcomes = await Promise.all([
                  refusalOf(
                    store.algorithms.pageRank({
                      edges: ["raKnows"],
                      workingMemory: "48MB",
                    }),
                  ),
                  refusalOf(
                    store.algorithms.pageRank({
                      edges: ["raKnows"],
                      workingMemory: "64MB",
                    }),
                  ),
                ]);
                const overlapped = lane.connection.statements();
                const after = await readWorkMemory();
                const late = await refusalOf(
                  store.algorithms.pageRank({
                    edges: ["raKnows"],
                    workingMemory: "64MB",
                  }),
                );
                return {
                  before,
                  outcomes,
                  savepoints: overlapped.filter((statement) =>
                    /^savepoint\s/iu.test(statement.text.trim()),
                  ).length,
                  losingSetting: overlapped.some((statement) =>
                    statement.params.includes("64MB"),
                  ),
                  after,
                  late,
                  afterLate: await readWorkMemory(),
                };
              },
              { isolationLevel: "repeatable_read", accessMode: "read_write" },
            );
            expect(observed.outcomes).toEqual([
              { fulfilled: true },
              SAVEPOINT_OPEN_REFUSAL,
            ]);
            expect(observed.savepoints).toBe(1);
            expect(observed.losingSetting).toBe(false);
            expect(observed.after).toBe(observed.before);
            expect(observed.late).toEqual({ fulfilled: true });
            expect(observed.afterLate).toBe(observed.before);
          } finally {
            await lane.connection.close();
          }
        },
      );

      // A member that is not a read is a call for its whole extent, as a
      // read is: a unit or a read another call starts between two of its
      // statements is refused before it issues any, and the member settles as
      // it does alone. The pause is the traced driver's: the other call starts
      // synchronously when the member's second statement (its first, if it
      // issues one) reaches the driver.
      it("refuses a unit and a read started between a member's statements, and the member settles as it does alone", async () => {
        const lane = await openLane();
        const observed: Record<string, unknown> = {};
        const expected: Record<string, unknown> = {};
        try {
          for (const call of CALL_PATHS.filter(
            (entry) => entry.kind === "call",
          )) {
            const alone = await inCallerTransaction(
              lane,
              async (overCaller, fixture) => {
                if (!memberPathsOf(overCaller).includes(call.path)) {
                  return;
                }
                const args = argumentsOf(call.path, fixture);
                lane.connection.reset();
                const invocation = await invocationOf(() =>
                  invokeMember(overCaller, call.path, args),
                );
                return {
                  outcome: outcomeLine(invocation),
                  statements: lane.connection.statements().length,
                };
              },
            );
            if (alone === undefined || alone.statements === 0) continue;
            await inCallerTransaction(lane, async (overCaller, fixture) => {
              const args = argumentsOf(call.path, fixture);
              let unitRan = false;
              let unit: Promise<Refusal> = Promise.resolve("never started");
              let read: Promise<Invocation> | undefined;
              lane.connection.reset();
              lane.connection.interleave(Math.min(2, alone.statements), () => {
                unit = refusalOf(
                  overCaller.transaction(() => {
                    unitRan = true;
                    return Promise.resolve();
                  }),
                );
                read = readOf(overCaller, fixture);
              });
              const invocation = await invocationOf(() =>
                invokeMember(overCaller, call.path, args),
              );
              // `readOf` settles every outcome; it never rejects.
              const readOutcome = await requireDefined(read);
              observed[call.path] = {
                member: outcomeLine(invocation),
                unit: isCallRefusal(await unit),
                unitRan,
                read: isCallRefusal(readOutcome.outcome),
                statements: lane.connection.statements().length,
              };
              expected[call.path] = {
                member: alone.outcome,
                unit: true,
                unitRan: false,
                read: true,
                statements: alone.statements,
              };
            });
          }
        } finally {
          await lane.connection.close();
        }
        expect(observed).toEqual(expected);
        // Two caller transactions per member, every member of the backend:
        // on a server driver under a loaded lane this outlasts the default.
      }, 120_000);

      // A Store context adopted on the caller's transaction is another
      // binding of it: an operation through it while a unit of a backend
      // built on the same handle is open would run inside that savepoint, be
      // reported, and be rolled back with it.
      it("refuses a write through an adopted context inside a unit of a backend on the same handle", async () => {
        const lane = await openLane();
        try {
          let write: Refusal = "never called";
          let unit: Refusal = "never called";
          await lane.root.transactionWithNative(async (_target, native) => {
            const adopted = createAdapterStore(
              lane.graph,
              lane.root,
            ).withTransaction(native);
            const store = createAdapterStore(
              lane.graph,
              overCallerTransaction(native),
            );
            unit = await refusalOf(
              store.transaction(async () => {
                write = await refusalOf(
                  adopted.nodes.RaTeam.create(
                    { name: "adopted" },
                    { id: "adopted" },
                  ),
                );
                throw new Error("the other call's unit rolls back");
              }),
            );
          });
          const teams = await createAdapterStore(
            lane.graph,
            lane.root,
          ).nodes.RaTeam.find();
          expect({
            write,
            unit,
            teams: teams.map((node) => node.id).toSorted(),
          }).toEqual({
            write: SAVEPOINT_OPEN_REFUSAL,
            unit: "Error: the other call's unit rolls back",
            teams: ["t1", "t2"],
          });
        } finally {
          await lane.connection.close();
        }
      });

      // An adoption started inside a unit of a backend on the same handle is
      // refused as an adoption, whichever backend the adopting Store is
      // built on: over the pooled root, the Store's own adoption check
      // decides; over the caller's transaction, the backend's adoption
      // member is reached first and must decide the same way.
      it("refuses withTransaction inside a unit of a backend on the same handle as an adoption, whichever backend the Store is built on", async () => {
        const lane = await openLane();
        try {
          const observed: Record<string, unknown> = {};
          await lane.root.transactionWithNative(async (_target, native) => {
            const overCaller = overCallerTransaction(native);
            const adopters = {
              pooledRoot: createAdapterStore(lane.graph, lane.root),
              callerTransaction: createAdapterStore(lane.graph, overCaller),
            };
            await refusalOf(
              createAdapterStore(lane.graph, overCaller).transaction(
                async () => {
                  for (const [name, adopter] of Object.entries(adopters)) {
                    const mark = lane.connection.statements().length;
                    const adopted = await invocationOf(() =>
                      adopter.withTransaction(native),
                    );
                    observed[name] = {
                      ...adopted,
                      statements: lane.connection.statements().length - mark,
                    };
                  }
                  throw new Error("the other call's unit rolls back");
                },
              ),
            );
          });
          const refused = {
            outcome: ADOPTED_UNDER_SAVEPOINT_REFUSAL,
            threwSynchronously: true,
            statements: 0,
          };
          expect(observed).toEqual({
            pooledRoot: refused,
            callerTransaction: refused,
          });
        } finally {
          await lane.connection.close();
        }
      });

      // The same overlap gives one reason whichever backend's
      // schema-write adoption is called: the pooled root's, which holds the
      // handle itself, or the caller-transaction backend's admitted member.
      it.runIf(POSTGRES_DRIVERS.has(context.driver))(
        "refuses a schema-write adoption inside a unit of a backend on the same handle as an adoption, whichever backend adopts",
        async () => {
          const lane = await openLane();
          try {
            const observed: Record<string, unknown> = {};
            await lane.root.transactionWithNative(async (_target, native) => {
              const overCaller = overCallerTransaction(native);
              const adopters = {
                pooledRoot: lane.root,
                callerTransaction: overCaller,
              };
              await refusalOf(
                createAdapterStore(lane.graph, overCaller).transaction(
                  async () => {
                    for (const [name, adopter] of Object.entries(adopters)) {
                      const mark = lane.connection.statements().length;
                      const adopted = await refusalOf(
                        requireDefined(adopter.adoptSchemaWriteTransaction)(
                          native,
                          lane.graph.id,
                          { waitBudgetMs: 5000 },
                        ),
                      );
                      observed[name] = {
                        adopted,
                        statements: lane.connection.statements().length - mark,
                      };
                    }
                    throw new Error("the other call's unit rolls back");
                  },
                ),
              );
            });
            const refused = {
              adopted: ADOPTED_UNDER_SAVEPOINT_REFUSAL,
              statements: 0,
            };
            expect(observed).toEqual({
              pooledRoot: refused,
              callerTransaction: refused,
            });
          } finally {
            await lane.connection.close();
          }
        },
      );

      // Schema-write adoption probes the caller's transaction with a
      // savepoint it releases, then takes the schema fence and reads the
      // active version. A unit another backend on the same handle opened in
      // between would hold the fence inside its savepoint, and its rollback
      // would release it under the adoption.
      it.runIf(POSTGRES_DRIVERS.has(context.driver))(
        "refuses a unit started between a schema-write adoption's probe and its fence",
        async () => {
          const lane = await openLane();
          try {
            const adopt = (native: unknown) =>
              requireDefined(lane.root.adoptSchemaWriteTransaction)(
                native,
                lane.graph.id,
                { waitBudgetMs: 5000 },
              );
            let aloneStatements: readonly string[] = [];
            await lane.root
              .transactionWithNative(async (_target, native) => {
                lane.connection.reset();
                await adopt(native);
                aloneStatements = lane.connection
                  .statements()
                  .map((statement) => statement.text);
                throw new CallerRollback();
              })
              .catch((error: unknown) => {
                if (!(error instanceof CallerRollback)) throw error;
              });
            const probeRelease = aloneStatements.findIndex((text) =>
              /release savepoint\s+"?typegraph_schema_adoption_probe/iu.test(
                text,
              ),
            );
            expect(probeRelease).toBeGreaterThanOrEqual(0);
            let observed: Record<string, unknown> = {};
            await lane.root
              .transactionWithNative(async (_target, native) => {
                const overCaller = overCallerTransaction(native);
                let unitRan = false;
                let unit: Promise<Refusal> = Promise.resolve("never started");
                lane.connection.reset();
                // The statement after the probe's RELEASE: the fence's first.
                lane.connection.interleave(probeRelease + 2, () => {
                  unit = refusalOf(
                    overCaller.transaction(() => {
                      unitRan = true;
                      return Promise.resolve();
                    }),
                  );
                });
                const adoption = await refusalOf(adopt(native));
                observed = {
                  adoption,
                  unit: await unit,
                  unitRan,
                  statements: lane.connection.statements().length,
                };
                throw new CallerRollback();
              })
              .catch((error: unknown) => {
                if (!(error instanceof CallerRollback)) throw error;
              });
            expect(observed).toEqual({
              adoption: { fulfilled: true },
              unit: SIBLINGS_IN_FLIGHT_REFUSAL,
              unitRan: false,
              statements: aloneStatements.length,
            });
          } finally {
            await lane.connection.close();
          }
        },
      );

      // A member of a transaction backend bound over the caller's handle that
      // issues several statements (a batch insert, one INSERT per chunk)
      // holds its admission from its first statement to its last. A
      // schema-write adoption started between them would open its probe
      // savepoint on the handle, and the batch's next chunk would be refused
      // inside it after the first chunk applied: a caller that catches that
      // failure would commit part of a batch reported as failed. The adoption
      // is refused instead, and the batch completes.
      it.runIf(POSTGRES_DRIVERS.has(context.driver))(
        "refuses a schema-write adoption started while an adopted backend's batch insert is between its chunks, and the batch completes",
        async () => {
          const lane = await openLane();
          try {
            // One more row than a PostgreSQL batch insert chunk holds
            // (65535 bind parameters over 9 per row): at least two INSERT
            // statements, more where the driver binds fewer parameters.
            const rows = Array.from({ length: 7282 }, (_, index) => ({
              graphId: lane.graph.id,
              kind: "RaPerson",
              id: `chunked-${String(index)}`,
              props: { name: `chunked ${String(index)}`, email: "c@x.test" },
            }));
            let observed: Record<string, unknown> = {};
            await lane.root
              .transactionWithNative(async (_target, native) => {
                const adopted = lane.root.adoptTransaction(native);
                let adoption: Promise<Refusal> =
                  Promise.resolve("never started");
                lane.connection.reset();
                // The batch's first chunk: the adoption starts while the
                // batch is running, and its probe savepoint would be open
                // when the second chunk is submitted.
                const at = requireDefined(
                  resolveBoundTransactionHandle(adopted),
                );
                const running =
                  resolveNativeTransactionState(
                    adopted,
                  ).bindingStatementsInFlight;
                let heldAtNextChunk: number | undefined;
                lane.connection.interleave(1, () => {
                  adoption = refusalOf(
                    requireDefined(lane.root.adoptSchemaWriteTransaction)(
                      native,
                      lane.graph.id,
                      { waitBudgetMs: 5000 },
                    ),
                  );
                  // The next statement is the batch's next chunk: the batch
                  // is held there as well as that chunk's statement.
                  lane.connection.interleave(1, () => {
                    heldAtNextChunk = running.filter(
                      (entry) => entry === at,
                    ).length;
                  });
                });
                const batch = await refusalOf(
                  requireDefined(adopted.insertNodesBatch)(rows),
                );
                const settledAdoption = await adoption;
                const inserted = await adopted.execute<{
                  count: number | string;
                }>(
                  rowsOf(
                    "SELECT COUNT(*) AS count FROM tra_nodes WHERE id LIKE 'chunked-%'",
                  ),
                );
                observed = {
                  severalChunks:
                    lane.connection
                      .statements()
                      .filter((statement) =>
                        /^\s*insert into "?tra_nodes"?/iu.test(statement.text),
                      ).length > 1,
                  batch,
                  adoption: settledAdoption,
                  heldAtNextChunk,
                  inserted: Number(requireDefined(inserted[0]).count),
                };
                throw new CallerRollback();
              })
              .catch((error: unknown) => {
                if (!(error instanceof CallerRollback)) throw error;
              });
            expect(observed).toEqual({
              severalChunks: true,
              batch: { fulfilled: true },
              adoption: SIBLINGS_IN_FLIGHT_REFUSAL,
              heldAtNextChunk: 2,
              inserted: rows.length,
            });
          } finally {
            await lane.connection.close();
          }
        },
      );
    },
  );
}
