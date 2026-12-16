/**
 * Pins the lifetime of everything a `store.transaction(...)` callback can
 * reach, as the invariants `NoForeignDispatch` and `NoStrayDispatch` of
 * specs/SurfaceLifetime.tla state it: an object captured inside transaction 1
 * and used after it ended is refused with a typed error and sends no
 * statement to the driver, both while the connection is idle (a stray
 * dispatch) and while a later transaction 2 is open on it (a foreign
 * dispatch), and nothing written through it reaches the database.
 *
 * Ground truth is taken below TypeGraph: the statements are the ones the
 * better-sqlite3 driver was asked to run (`session-taps.ts`), and the final
 * rows are read on the connection itself.
 *
 * The surface is enumerated from the live transaction context, not listed:
 * every function-valued member of the context, of each node and edge
 * collection (reached directly and through the string-keyed lookups), of the
 * read backend, and of a query built and a query prepared inside the
 * transaction is an entry point. A member with no recipe is called without
 * arguments, so a member added later is covered as it lands, and fails this
 * suite if it is not refused.
 *
 * Three things keep the refusals from being vacuous. Each entry point is also
 * run inside its own open transaction, after an awaited boundary, where it
 * must not be refused and, unless {@link silentWhenLive} says why not, must
 * reach the driver. A member in {@link SENDS_NOTHING} reaches no connection
 * in any state and is pinned as such. An entry point in
 * {@link KNOWN_NONCONFORMANCE} is a recorded gap: the ledger pins what it
 * does today, so closing the gap fails this suite until the entry is removed.
 */
import { isDeepStrictEqual } from "node:util";

import { createLocalSqliteBackend } from "@nicia-ai/typegraph/adapters/drizzle/sqlite/local";
import type BetterSqlite3 from "better-sqlite3";
import { sql as nativeSql } from "drizzle-orm";
import { drizzle as drizzleNodePostgres } from "drizzle-orm/node-postgres";
import { Client as PgClient, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";

import {
  createAdapterStoreWithSchema,
  createStoreWithSchema,
  defineEdge,
  defineGraph,
  defineNode,
  type NodeId,
  type TransactionContext,
  TypeGraphError,
} from "../../src";
import {
  isBundledSurface,
  isTrustedBundledCommandPort,
  registerBundledSurface,
} from "../../src/backend/bundled-member-trust";
import { generatePostgresMigrationSQL } from "../../src/backend/drizzle/ddl";
import { createPostgresBackend } from "../../src/backend/drizzle/postgres";
import { nativeTransactionRegistry } from "../../src/backend/native-transaction-registry";
import type { TransactionBackend } from "../../src/backend/types";
import { ConfigurationError, TransactionClosedError } from "../../src/errors";
import { defineNodeIndex } from "../../src/indexes";
import { sql } from "../../src/query/sql-fragment";
import { createRecordedBackend } from "../../src/store/recorded-capture";
import {
  executeRecordedCommand,
  RECORDED_WRITE_MEMBER_FUNCTIONS,
  recordedCommandSession,
} from "../../src/store/recorded-capture/write-touch";
import { requireDefined } from "../../src/utils/presence";
import { provisionPostgresTestDatabase } from "../postgres-test-database";
import { sqliteTap } from "./session-taps";

// ---------------------------------------------------------------------------
// Graph: every node kind has the same shape, so one recipe serves each of them.
// ---------------------------------------------------------------------------

const KEY_CONSTRAINT = "key";
const keyed = z.object({ key: z.string() });
const Page = defineNode("Page", { schema: keyed });
const Tag = defineNode("Tag", { schema: keyed });
const links = defineEdge("links", {
  schema: z.object({ note: z.string().optional() }),
});

const UNIQUE_KEY = [
  {
    name: KEY_CONSTRAINT,
    fields: ["key"],
    scope: "kind",
    collation: "binary",
  },
] as const;

function keyIndexName(kind: string): string {
  return `${kind.toLowerCase()}_key`;
}

const graph = defineGraph({
  id: "formal_surface_lifetime",
  nodes: {
    Page: { type: Page, unique: UNIQUE_KEY },
    Tag: { type: Tag, unique: UNIQUE_KEY },
  },
  edges: {
    links: { type: links, from: [Page, Tag], to: [Page, Tag] },
  },
  indexes: [Page, Tag].map((node) =>
    defineNodeIndex(node, { name: keyIndexName(node.kind), fields: ["key"] }),
  ),
});

type Tx = TransactionContext<typeof graph>;
type NodeKind = keyof typeof graph.nodes;
type EdgeKind = keyof typeof graph.edges;

const NODE_KINDS = Object.keys(graph.nodes) as readonly NodeKind[];
const EDGE_KINDS = Object.keys(graph.edges) as readonly EdgeKind[];

/** The committed node every recipe of a kind reads and rewrites. */
const SEEDED_NODE: Readonly<Record<NodeKind, string>> = {
  Page: "seed-page",
  Tag: "seed-tag",
};
const SEEDED_EDGE = "seed-edge";
const EDGE_FROM = { kind: "Page", id: SEEDED_NODE.Page } as const;
const EDGE_TO = { kind: "Tag", id: SEEDED_NODE.Tag } as const;
const PROBE_TABLE = "surface_probe";

/** Every row a captured entry point writes carries this in an id or a property. */
const STALE_MARKER = "stale";
const OWN_FIRST = "own-first";
const OWN_SECOND = "own-second";
const OWN_LAST = "own-last";

// ---------------------------------------------------------------------------
// Entry points
// ---------------------------------------------------------------------------

type Call = (...args: readonly unknown[]) => unknown;

/** Runs one captured member; `marker` names whatever the call would write. */
type Recipe = (call: Call, marker: string) => unknown;

type EntryPoint = Readonly<{
  name: string;
  invoke: (marker: string) => unknown;
}>;

type Surface = Readonly<{
  entryPoints: readonly EntryPoint[];
  /** Members that are reachable but are not calls: data, and builder steps. */
  inert: readonly string[];
}>;

type Recipes = Readonly<Record<string, Recipe>>;

function callWithoutArguments(call: Call): unknown {
  return call();
}

function isRecord(value: unknown): value is Record<PropertyKey, unknown> {
  return (
    (typeof value === "object" && value !== null) || typeof value === "function"
  );
}

/** Own and inherited member names, up to but excluding `Object.prototype`. */
function memberKeys(owner: object): readonly PropertyKey[] {
  const keys = new Set<PropertyKey>();
  for (
    let current: unknown = owner;
    isRecord(current) && current !== Object.prototype;
    current = Object.getPrototypeOf(current)
  ) {
    for (const key of Reflect.ownKeys(current)) keys.add(key);
  }
  keys.delete("constructor");
  return [...keys];
}

type Read = Readonly<{ value: unknown }> | Readonly<{ refusedToRead: string }>;

function readMember(owner: object, key: PropertyKey): Read {
  try {
    return { value: Reflect.get(owner, key, owner) as unknown };
  } catch (error) {
    return { refusedToRead: describeFailure(error) };
  }
}

function describeFailure(error: unknown): string {
  if (error instanceof TypeGraphError) return error.code;
  return error instanceof Error ? error.name : typeof error;
}

function member(owner: unknown, key: string): Call {
  if (!isRecord(owner)) {
    throw new TypeError(`cannot read ${key} of ${typeof owner}`);
  }
  const value = owner[key];
  if (typeof value !== "function") {
    throw new TypeError(`${key} is ${typeof value}, not a function`);
  }
  return (...args) => Reflect.apply(value, owner, args) as unknown;
}

/**
 * Every function-valued member of `owner` as an entry point, called the way
 * `recipes` says, or without arguments when it has no recipe. A member in
 * `builderSteps` builds another object without running anything and is
 * recorded as inert.
 */
function captureMembers(
  owner: object,
  path: string,
  recipes: Recipes,
  builderSteps: ReadonlySet<string> = new Set(),
): Surface {
  const entryPoints: EntryPoint[] = [];
  const inert: string[] = [];
  for (const key of memberKeys(owner)) {
    const name = `${path}.${String(key)}`;
    const read = readMember(owner, key);
    if ("refusedToRead" in read) {
      inert.push(`${name} (reading it throws ${read.refusedToRead})`);
      continue;
    }
    const { value } = read;
    if (typeof value !== "function" || typeof key !== "string") {
      inert.push(`${name} (${typeof value})`);
      continue;
    }
    if (builderSteps.has(key)) {
      inert.push(`${name} (builder step)`);
      continue;
    }
    const recipe = recipes[key] ?? callWithoutArguments;
    entryPoints.push({
      name,
      invoke: (marker) =>
        recipe(
          (...args) => Reflect.apply(value, owner, args) as unknown,
          marker,
        ),
    });
  }
  return { entryPoints, inert };
}

function mergeSurfaces(surfaces: readonly Surface[]): Surface {
  return {
    entryPoints: surfaces.flatMap((surface) => surface.entryPoints),
    inert: surfaces.flatMap((surface) => surface.inert),
  };
}

// ---------------------------------------------------------------------------
// Recipes
// ---------------------------------------------------------------------------

/** The members of a node collection that move a part between wholes. */
const COMPOSITION_MEMBERS = ["reparent", "bulkReparent"] as const;

function nodeRecipes(kind: NodeKind): Recipes {
  const seeded = SEEDED_NODE[kind];
  const matchSeeded = (accessor: unknown): unknown =>
    member(Reflect.get(accessor as object, "key"), "eq")(seeded);
  return {
    create: (call, marker) => call({ key: marker }, { id: marker }),
    createFromRecord: (call, marker) => call({ key: marker }, { id: marker }),
    getById: (call) => call(seeded),
    getByIds: (call) => call([seeded]),
    update: (call, marker) => call(seeded, { key: marker }),
    compareAndSet: (call, marker) =>
      call(seeded, { expected: { key: seeded }, patch: { key: marker } }),
    updateWhere: (call, marker) =>
      call({ patch: { key: marker }, where: matchSeeded }),
    delete: (call) => call(seeded),
    hardDelete: (call) => call(seeded),
    planDelete: (call) => call(seeded),
    find: (call) => call({ where: matchSeeded }),
    count: (call) => call(),
    upsertById: (call, marker) => call(marker, { key: marker }),
    upsertByIdFromRecord: (call, marker) => call(marker, { key: marker }),
    bulkCreate: (call, marker) =>
      call([{ id: marker, props: { key: marker } }]),
    bulkReplaceById: (call, marker) =>
      call([{ id: seeded, props: { key: marker } }]),
    bulkUpsertById: (call, marker) =>
      call([{ id: marker, props: { key: marker } }]),
    bulkInsert: (call, marker) =>
      call([{ id: marker, props: { key: marker } }]),
    bulkDelete: (call) => call([seeded]),
    bulkHardDelete: (call) => call([seeded]),
    findByConstraint: (call) => call(KEY_CONSTRAINT, { key: seeded }),
    bulkFindByConstraint: (call) =>
      call(KEY_CONSTRAINT, [{ props: { key: seeded } }]),
    bulkFindByIndex: (call) =>
      call(keyIndexName(kind), [{ props: { key: seeded } }]),
    getOrCreateByConstraint: (call, marker) =>
      call(KEY_CONSTRAINT, { key: marker }),
    bulkGetOrCreateByConstraint: (call, marker) =>
      call(KEY_CONSTRAINT, [{ props: { key: marker } }]),
  };
}

function edgeItem(marker: string) {
  return { id: marker, from: EDGE_FROM, to: EDGE_TO, props: { note: marker } };
}

/** `backend` is the read backend of the transaction the collection is from. */
function edgeRecipes(backend: unknown): Recipes {
  return {
    create: (call, marker) =>
      call(EDGE_FROM, EDGE_TO, { note: marker }, { id: marker }),
    getById: (call) => call(SEEDED_EDGE),
    getByIds: (call) => call([SEEDED_EDGE]),
    update: (call, marker) => call(SEEDED_EDGE, { note: marker }),
    findFrom: (call) => call(EDGE_FROM),
    findTo: (call) => call(EDGE_TO),
    bulkFindFrom: (call) => call([EDGE_FROM]),
    bulkFindTo: (call) => call([EDGE_TO]),
    // A deferred read: it sends nothing until it is run on a backend.
    batchFindFrom: (call) => member(call(EDGE_FROM), "executeOn")(backend),
    batchFindTo: (call) => member(call(EDGE_TO), "executeOn")(backend),
    batchFindByEndpoints: (call) =>
      member(call(EDGE_FROM, EDGE_TO), "executeOn")(backend),
    delete: (call) => call(SEEDED_EDGE),
    hardDelete: (call) => call(SEEDED_EDGE),
    find: (call) => call({}),
    count: (call) => call(),
    bulkCreate: (call, marker) => call([edgeItem(marker)]),
    bulkUpsertById: (call, marker) => call([edgeItem(marker)]),
    bulkInsert: (call, marker) => call([edgeItem(marker)]),
    bulkDelete: (call) => call([SEEDED_EDGE]),
    bulkHardDelete: (call) => call([SEEDED_EDGE]),
    findByEndpoints: (call) => call(EDGE_FROM, EDGE_TO),
    getOrCreateByEndpoints: (call, marker) =>
      call(EDGE_FROM, EDGE_TO, { note: marker }),
    bulkGetOrCreateByEndpoints: (call, marker) =>
      call([{ from: EDGE_FROM, to: EDGE_TO, props: { note: marker } }]),
  };
}

const NEIGHBOR_OPTIONS = { edges: EDGE_KINDS } as const;

const QUERY_ALIAS = "d";

function selectAliased(context: unknown): unknown {
  return Reflect.get(context as object, QUERY_ALIAS);
}

/** An ordered query over one kind, so every way of running it is available. */
function selectPages(startQuery: Call): unknown {
  const from = member(startQuery(), "from")("Page", QUERY_ALIAS);
  const ordered = member(from, "orderBy")(QUERY_ALIAS, "id");
  return member(ordered, "select")(selectAliased);
}

function createEdgeThrough(lookup: Call, marker: string): unknown {
  return member(lookup(EDGE_KINDS[0]), "create")(
    EDGE_FROM,
    EDGE_TO,
    { note: marker },
    { id: marker },
  );
}

function contextRecipes(anchor: unknown): Recipes {
  return {
    query: (call) => member(selectPages(call), "execute")(),
    describe: (call) => call(),
    validateStore: (call) => call({ entity: "node", kind: "Page" }),
    batchOnce: (call) =>
      call((read: unknown) => [
        member(read, "countNeighbors")(EDGE_FROM, NEIGHBOR_OPTIONS),
      ]),
    neighbors: (call) => call(EDGE_FROM, NEIGHBOR_OPTIONS),
    countNeighbors: (call) => call(EDGE_FROM, NEIGHBOR_OPTIONS),
    subgraph: (call) => call(EDGE_FROM, NEIGHBOR_OPTIONS),
    assertUnchangedSince: (call) => call(anchor, [{ graph: true }]),
    clear: (call) => call(),
    getNodeByRef: (call) => call(EDGE_FROM),
    getNodeCollection: (call, marker) =>
      member(call("Page"), "create")({ key: marker }, { id: marker }),
    getEdgeCollection: createEdgeThrough,
    getEdgeCollectionOrThrow: createEdgeThrough,
    writeNodeUpsertBatch: (call, marker) =>
      call([{ kind: "Page", id: marker, props: { key: marker } }]),
    requestRecordedRevision: (call) => call(),
  };
}

const GRAPH_ID = graph.id;
const PAGE_SOURCE = {
  graphId: GRAPH_ID,
  edgeKind: EDGE_KINDS[0],
  fromKind: "Page",
  fromId: SEEDED_NODE.Page,
} as const;
const ACROSS_KINDS_LIMIT = 10;

const BACKEND_RECIPES: Recipes = {
  getNode: (call) => call(GRAPH_ID, "Page", SEEDED_NODE.Page),
  getNodes: (call) => call(GRAPH_ID, "Page", [SEEDED_NODE.Page]),
  getEdge: (call) => call(GRAPH_ID, SEEDED_EDGE),
  getEdges: (call) => call(GRAPH_ID, [SEEDED_EDGE]),
  countEdgesAtEndpoint: (call) =>
    call({
      graphId: GRAPH_ID,
      edgeKind: EDGE_KINDS[0],
      endpoint: "from",
      endpointKind: "Page",
      endpointId: SEEDED_NODE.Page,
    }),
  edgeExistsBetween: (call) =>
    call({ ...PAGE_SOURCE, toKind: "Tag", toId: SEEDED_NODE.Tag }),
  findEdgesConnectedTo: (call) =>
    call({ graphId: GRAPH_ID, nodeKind: "Page", nodeId: SEEDED_NODE.Page }),
  findNodesByKind: (call) => call({ graphId: GRAPH_ID, kind: "Page" }),
  findNodesAcrossKinds: (call) =>
    call({ graphId: GRAPH_ID, kinds: NODE_KINDS, limit: ACROSS_KINDS_LIMIT }),
  countNodesByKind: (call) => call({ graphId: GRAPH_ID, kind: "Page" }),
  findEdgesByKind: (call) => call({ graphId: GRAPH_ID, kind: EDGE_KINDS[0] }),
  findActiveEdgesBySourceV1: (call) => call(PAGE_SOURCE),
  findEdgesAcrossKinds: (call) =>
    call({ graphId: GRAPH_ID, kinds: EDGE_KINDS, limit: ACROSS_KINDS_LIMIT }),
  countEdgesByKind: (call) => call({ graphId: GRAPH_ID, kind: EDGE_KINDS[0] }),
  getActiveSchema: (call) => call(GRAPH_ID),
  getSchemaVersion: (call) => call(GRAPH_ID, 1),
  compileSql: (call) => call(sql`SELECT 1`),
};

const FIRST_PAGE = { first: 1 } as const;

/** `backend` is the read backend of the transaction the query was built in. */
function queryRecipes(backend: unknown): Recipes {
  return {
    executeOn: (call) => call(backend),
    paginate: (call) => call(FIRST_PAGE),
    page: (call) => call(FIRST_PAGE),
    limit: (call) => member(call(1), "execute")(),
    offset: (call) => member(member(call(0), "limit")(1), "execute")(),
  };
}

/**
 * The members of a built query that only extend it into another query and
 * take a second query or an expression to do so: `limit` and `offset` stand
 * for them, being run after the same kind of extension. Any member not named
 * here is an entry point.
 */
const QUERY_BUILDER_STEPS: ReadonlySet<string> = new Set([
  "orderBy",
  "pipe",
  "union",
  "unionAll",
  "intersect",
  "except",
]);

const CONTEXT = "tx";
const BACKEND = "tx.backend";
const BUILT_QUERY = "tx.query()...select()";
const PREPARED_QUERY = "tx.query()...prepare()";
const NATIVE_SQL = "tx.sql";

/**
 * The adapter's own transaction handle is a driver object, not a TypeGraph
 * surface: its statement methods are named here instead of walked.
 */
const NATIVE_SQL_READS = ["all", "get", "values"] as const;
const NATIVE_SQL_WRITE = "run";

function nativeSqlSurface(handle: object): Surface {
  const select = nativeSql.raw(`SELECT id FROM ${PROBE_TABLE}`);
  return {
    entryPoints: [
      {
        name: `${NATIVE_SQL}.${NATIVE_SQL_WRITE}`,
        invoke: (marker) =>
          member(
            handle,
            NATIVE_SQL_WRITE,
          )(
            nativeSql.raw(
              `INSERT INTO ${PROBE_TABLE} (id) VALUES ('${marker}')`,
            ),
          ),
      },
      ...NATIVE_SQL_READS.map((read): EntryPoint => ({
        name: `${NATIVE_SQL}.${read}`,
        invoke: () => member(handle, read)(select),
      })),
    ],
    inert: [],
  };
}

function nodeCollectionPaths(kind: NodeKind): readonly [string, string] {
  return [`${CONTEXT}.nodes.${kind}`, `${CONTEXT}.getNodeCollection(${kind})`];
}

/**
 * Everything user code can reach from the transaction context `tx`, captured
 * while its transaction is open.
 */
function captureSurface(tx: object, anchor: unknown): Surface {
  const backend = Reflect.get(tx, "backend") as object;
  const nodes = Reflect.get(tx, "nodes") as Record<string, object>;
  const edges = Reflect.get(tx, "edges") as Record<string, object>;
  const surfaces: Surface[] = [
    captureMembers(tx, CONTEXT, contextRecipes(anchor)),
    captureMembers(backend, BACKEND, BACKEND_RECIPES),
  ];
  for (const kind of NODE_KINDS) {
    const [direct, lookedUp] = nodeCollectionPaths(kind);
    surfaces.push(
      captureMembers(requireDefined(nodes[kind]), direct, nodeRecipes(kind)),
      captureMembers(
        member(tx, "getNodeCollection")(kind) as object,
        lookedUp,
        nodeRecipes(kind),
      ),
    );
  }
  for (const kind of EDGE_KINDS) {
    const collections = [
      [`${CONTEXT}.edges.${kind}`, edges[kind]],
      [
        `${CONTEXT}.getEdgeCollection(${kind})`,
        member(tx, "getEdgeCollection")(kind),
      ],
    ] as const;
    for (const [path, collection] of collections) {
      surfaces.push(
        captureMembers(collection as object, path, edgeRecipes(backend)),
      );
    }
  }
  const built = selectPages(member(tx, "query")) as object;
  surfaces.push(
    captureMembers(
      built,
      BUILT_QUERY,
      queryRecipes(backend),
      QUERY_BUILDER_STEPS,
    ),
    captureMembers(member(built, "prepare")() as object, PREPARED_QUERY, {}),
  );
  if (Reflect.get(tx, "sqlAvailability") === "available") {
    surfaces.push(nativeSqlSurface(Reflect.get(tx, "sql") as object));
  }
  return mergeSurfaces(surfaces);
}

// ---------------------------------------------------------------------------
// Observation
// ---------------------------------------------------------------------------

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return isRecord(value) && typeof value["then"] === "function";
}

function isAsyncIterable(value: unknown): value is AsyncIterable<unknown> {
  return isRecord(value) && typeof value[Symbol.asyncIterator] === "function";
}

/** A deferred read is run and a stream is drained: both are dispatches. */
async function runToCompletion(value: unknown): Promise<unknown> {
  const settled: unknown = isThenable(value) ? await value : value;
  if (!isRecord(settled)) return settled;
  if (typeof settled["execute"] === "function") {
    return runToCompletion(member(settled, "execute")());
  }
  if (isAsyncIterable(settled)) {
    for await (const item of settled) void item;
  }
  return settled;
}

/** Every statement the driver was asked to run on one connection, in order. */
class StatementLog {
  readonly #statements: string[] = [];
  readonly #detach: () => void;

  constructor(database: BetterSqlite3.Database) {
    this.#detach = sqliteTap(database).attach((statement, execute) => {
      this.#statements.push(statement);
      return execute();
    });
  }

  get length(): number {
    return this.#statements.length;
  }

  since(start: number): readonly string[] {
    return this.#statements.slice(start);
  }

  detach(): void {
    this.#detach();
  }
}

/** What one invocation did, as its promise and the driver show it. */
type Observed = Readonly<{
  name: string;
  /** `rejected:<class>/<code>`, `failed:<error name>` or `returned`. */
  outcome: string;
  /** Where its statements sit in the log: `[start, end)`. */
  start: number;
  end: number;
  marker: string;
}>;

const RETURNED = "returned";

function describeOutcome(error: unknown): string {
  return error instanceof TypeGraphError ?
      `rejected:${error.name}/${error.code}`
    : `failed:${describeFailure(error)}`;
}

/** The one refusal a captured entry point may meet its caller with. */
const REFUSED = describeOutcome(new TransactionClosedError());

async function observe(
  log: StatementLog,
  entryPoint: EntryPoint,
  marker: string,
): Promise<Observed> {
  const start = log.length;
  let outcome = RETURNED;
  try {
    await runToCompletion(entryPoint.invoke(marker));
  } catch (error) {
    outcome = describeOutcome(error);
  }
  return { name: entryPoint.name, outcome, start, end: log.length, marker };
}

async function observeEach(
  log: StatementLog,
  surface: Surface,
  phase: string,
): Promise<readonly Observed[]> {
  const observed: Observed[] = [];
  for (const [index, entryPoint] of surface.entryPoints.entries()) {
    observed.push(
      await observe(log, entryPoint, `${STALE_MARKER}-${phase}-${index}`),
    );
  }
  return observed;
}

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

type Session = Readonly<{
  transact: <T>(body: (tx: Tx) => Promise<T>) => Promise<T>;
  database: BetterSqlite3.Database;
  /** A read-set anchor, where the store has a lineage to mint one from. */
  anchor: unknown;
  log: StatementLog;
}>;

type SessionStore = Pick<Session, "transact"> &
  Readonly<{
    nodes: Tx["nodes"];
    edges: Tx["edges"];
    lineageRevisionNow: () => Promise<unknown>;
  }>;

type LocalBackend = ReturnType<typeof createLocalSqliteBackend>;

type Variant = Readonly<{
  name: string;
  createStore: (backend: LocalBackend["backend"]) => Promise<SessionStore>;
  /** Entry points this kind of store answers without a statement while live. */
  silentWhenLive: Readonly<Record<string, string>>;
}>;

const NO_UPSERT_PROGRAM = {
  [`${CONTEXT}.writeNodeUpsertBatch`]:
    "refused before any statement: needs history, and an engine with an exact-session heterogeneous upsert program, which SQLite has not",
} as const;
const WITHOUT_HISTORY = {
  ...NO_UPSERT_PROGRAM,
  [`${CONTEXT}.assertUnchangedSince`]:
    "refused before any statement on a store without a lineage",
} as const;

const VARIANTS: readonly Variant[] = [
  {
    name: "history disabled",
    createStore: async (backend) => {
      const [store] = await createStoreWithSchema(graph, backend);
      return {
        nodes: store.nodes,
        edges: store.edges,
        lineageRevisionNow: () => store.lineageRevisionNow(),
        transact: (body) => store.transaction((tx) => body(tx)),
      };
    },
    silentWhenLive: WITHOUT_HISTORY,
  },
  {
    name: "history enabled",
    createStore: async (backend) => {
      const [store] = await createStoreWithSchema(graph, backend, {
        history: true,
      });
      return {
        nodes: store.nodes,
        edges: store.edges,
        lineageRevisionNow: () => store.lineageRevisionNow(),
        transact: (body) => store.transaction((tx) => body(tx)),
      };
    },
    silentWhenLive: {
      ...NO_UPSERT_PROGRAM,
      [`${CONTEXT}.requestRecordedRevision`]:
        "records a request that the commit honours",
    },
  },
  {
    name: "adapter store exposing tx.sql",
    createStore: async (backend) => {
      const [store] = await createAdapterStoreWithSchema(graph, backend);
      return {
        nodes: store.nodes,
        edges: store.edges,
        lineageRevisionNow: () => store.lineageRevisionNow(),
        transact: (body) => store.transaction((tx) => body(tx)),
      };
    },
    silentWhenLive: WITHOUT_HISTORY,
  },
];

/** Opens a seeded store, runs `body` with its statements logged, and closes it. */
async function withSession<T>(
  variant: Variant,
  body: (session: Session) => Promise<T>,
): Promise<T> {
  const { backend, db } = createLocalSqliteBackend();
  const database = (db as unknown as { $client: BetterSqlite3.Database })
    .$client;
  try {
    const store = await variant.createStore(backend);
    database.exec(`CREATE TABLE ${PROBE_TABLE} (id TEXT PRIMARY KEY)`);
    const page = await store.nodes.Page.create(
      { key: SEEDED_NODE.Page },
      { id: SEEDED_NODE.Page },
    );
    const tag = await store.nodes.Tag.create(
      { key: SEEDED_NODE.Tag },
      { id: SEEDED_NODE.Tag },
    );
    await store.edges.links.create(page, tag, {}, { id: SEEDED_EDGE });
    const anchor = await store.lineageRevisionNow();
    const log = new StatementLog(database);
    try {
      return await body({ transact: store.transact, database, anchor, log });
    } finally {
      log.detach();
    }
  } finally {
    await backend.close();
  }
}

class BodyRollback extends Error {}

function nextTurn(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

const ENDINGS = [
  { ending: "committed", commit: true },
  { ending: "rolled back", commit: false },
] as const;

/** Runs transaction 1 to its end and returns what its callback captured. */
async function captureInEndedTransaction(
  session: Session,
  commit: boolean,
): Promise<Surface> {
  const captured: Surface[] = [];
  const ended = session.transact(async (tx) => {
    captured.push(captureSurface(tx, session.anchor));
    await tx.nodes.Page.create({ key: OWN_FIRST }, { id: OWN_FIRST });
    if (!commit) throw new BodyRollback();
  });
  if (commit) await ended;
  else await expect(ended).rejects.toBeInstanceOf(BodyRollback);
  return mergeSurfaces(captured);
}

/** Transaction 2's own work, around whatever `between` does inside it. */
async function runSecondTransaction<T>(
  session: Session,
  between: () => Promise<T>,
): Promise<T> {
  return session.transact(async (tx) => {
    await tx.nodes.Page.create({ key: OWN_SECOND }, { id: OWN_SECOND });
    const result = await between();
    await tx.nodes.Tag.create({ key: OWN_LAST }, { id: OWN_LAST });
    return result;
  });
}

type TableRows = Readonly<Record<string, readonly string[]>>;

function readEveryTable(database: BetterSqlite3.Database): TableRows {
  const tables = database
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    )
    .all() as { name: string }[];
  return Object.fromEntries(
    tables.map(({ name }) => [
      name,
      database
        .prepare(`SELECT * FROM "${name}"`)
        .raw()
        .all()
        .map((row) => JSON.stringify(row)),
    ]),
  );
}

function rowsCarrying(rows: TableRows, marker: string): readonly string[] {
  return Object.entries(rows).flatMap(([table, tableRows]) =>
    tableRows
      .filter((row) => row.includes(marker))
      .map((row) => `${table}: ${row}`),
  );
}

/** Per table, the rows no captured entry point can have written. */
function ownRowCounts(rows: TableRows): Readonly<Record<string, number>> {
  return Object.fromEntries(
    Object.entries(rows).map(([table, tableRows]) => [
      table,
      tableRows.filter((row) => !row.includes(STALE_MARKER)).length,
    ]),
  );
}

// ---------------------------------------------------------------------------
// Ledger
// ---------------------------------------------------------------------------

type Verdict = Readonly<{ name: string; outcome: string; sent: number }>;

/**
 * Members that reach no connection in any state, with what each answers: the
 * ones that only compile or describe answer from the object itself, and a
 * built query's `executeOn` needs an executing backend, which a transaction
 * context does not hand out (its read projection has no `execute`). There is
 * no dispatch to refuse; each must answer the same, and send nothing, while
 * its transaction is open as well as after it.
 */
const SENDS_NOTHING: Readonly<Record<string, string>> = {
  [`${BACKEND}.compileSql`]: RETURNED,
  [`${BUILT_QUERY}.executeOn`]: "failed:TypeError",
  ...Object.fromEntries(
    [
      "toAst",
      "toSQL",
      "compile",
      "compileNodeCandidateIds",
      "compileOneStatementBatchItem",
      "checkSqlNamesBeforeExecution",
      "oneStatementBatchProvenance",
      "toNodeCandidateSelection",
    ].map((name) => [`${BUILT_QUERY}.${name}`, RETURNED]),
  ),
};

type RecordedGap = Readonly<{
  gap: string;
  outcome: string;
  sent: number;
  /** The statement it sends writes a row that outlives the call. */
  persists: boolean;
}>;

const NATIVE_HANDLE_OUTLIVES_TRANSACTION =
  "tx.sql hands out the driver's own connection-level handle, which TypeGraph does not seal: after its transaction ended it still sends, in autocommit while the connection is idle and inside transaction 2 while that is open";

/**
 * Entry points that do not meet the contract today, by name, with exactly
 * what each does instead.
 */
const KNOWN_NONCONFORMANCE: Readonly<Record<string, RecordedGap>> =
  Object.fromEntries(
    [NATIVE_SQL_WRITE, ...NATIVE_SQL_READS].map((name) => [
      `${NATIVE_SQL}.${name}`,
      {
        gap: NATIVE_HANDLE_OUTLIVES_TRANSACTION,
        outcome: RETURNED,
        sent: 1,
        persists: name === NATIVE_SQL_WRITE,
      },
    ]),
  );

function expectedAfterEnd(name: string): Verdict {
  const gap = KNOWN_NONCONFORMANCE[name];
  if (gap !== undefined) return { name, outcome: gap.outcome, sent: gap.sent };
  return { name, outcome: SENDS_NOTHING[name] ?? REFUSED, sent: 0 };
}

function verdictOf(observed: Observed): Verdict {
  return {
    name: observed.name,
    outcome: observed.outcome,
    sent: observed.end - observed.start,
  };
}

/** The verdicts that differ from the contract and the ledger, with what was expected. */
function departures(observed: readonly Observed[]) {
  const pairs = observed
    .map((one) => ({
      actual: verdictOf(one),
      expected: expectedAfterEnd(one.name),
    }))
    .filter(({ actual, expected }) => !isDeepStrictEqual(actual, expected));
  return {
    actual: pairs.map((pair) => pair.actual),
    expected: pairs.map((pair) => pair.expected),
  };
}

/** The rows the ledger says a recorded gap leaves behind. */
function expectedStaleRows(observed: readonly Observed[]): readonly string[] {
  return observed
    .filter((one) => KNOWN_NONCONFORMANCE[one.name]?.persists === true)
    .map((one) => `${PROBE_TABLE}: ${JSON.stringify([one.marker])}`);
}

/** Why an entry point sends nothing while its own transaction is open. */
function silentWhenLive(name: string, variant: Variant): string | undefined {
  if (name in SENDS_NOTHING) return "reaches no connection in any state";
  const moves = NODE_KINDS.flatMap((kind) => nodeCollectionPaths(kind)).some(
    (path) => COMPOSITION_MEMBERS.some((move) => name === `${path}.${move}`),
  );
  return moves ?
      "the graph declares no composition"
    : variant.silentWhenLive[name];
}

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------

function ownerOf(name: string): string {
  return name.slice(0, name.lastIndexOf("."));
}

function describeSurface(variant: Variant, surface: Surface): string {
  const membersByOwner = new Map<string, string[]>();
  for (const { name } of surface.entryPoints) {
    const owner = ownerOf(name);
    const members = membersByOwner.get(owner) ?? [];
    members.push(name.slice(owner.length + 1));
    membersByOwner.set(owner, members);
  }
  return [
    `[surface-lifetime] ${variant.name}: ${surface.entryPoints.length} entry points captured`,
    ...[...membersByOwner].map(
      ([owner, members]) =>
        `${owner} (${members.length}): ${members.join(", ")}`,
    ),
    `not calls (${surface.inert.length}): ${surface.inert.join("; ")}`,
    "",
  ].join("\n  ");
}

// ---------------------------------------------------------------------------
// Suite
// ---------------------------------------------------------------------------

const MINIMUM_ENTRY_POINTS = 100;
const HANDED_TO_SECOND_TRANSACTION =
  "tx2.batchOnce(() => [a query built in transaction 1])";
const REBIND_REFUSED = describeOutcome(
  new ConfigurationError("a read cannot be rebound to another transaction"),
);

describe.each(VARIANTS)(
  "SurfaceLifetime conformance (SQLite, $name)",
  (variant) => {
    let names: readonly string[] = [];

    beforeAll(async () => {
      const surface = await withSession(variant, (session) =>
        captureInEndedTransaction(session, true),
      );
      names = surface.entryPoints.map((entryPoint) => entryPoint.name);
      process.stdout.write(describeSurface(variant, surface));
    });

    it("enumerates the surface a transaction callback can reach", () => {
      expect(names.length).toBeGreaterThan(MINIMUM_ENTRY_POINTS);
      expect(new Set(names).size).toBe(names.length);
      const owners = new Set(names.map((name) => ownerOf(name)));
      expect([...owners]).toEqual(
        expect.arrayContaining([
          CONTEXT,
          BACKEND,
          BUILT_QUERY,
          PREPARED_QUERY,
          ...NODE_KINDS.flatMap((kind) => nodeCollectionPaths(kind)),
          ...EDGE_KINDS.map((kind) => `${CONTEXT}.edges.${kind}`),
        ]),
      );
    });

    it("keeps every captured entry point live across an awaited boundary of its own transaction", async () => {
      const live = await withSession(variant, async (session) => {
        const observed: Observed[] = [];
        for (const index of names.keys()) {
          const ended = session.transact(async (tx) => {
            const surface = captureSurface(tx, session.anchor);
            await tx.nodes.Page.count();
            await nextTurn();
            observed.push(
              await observe(
                session.log,
                requireDefined(surface.entryPoints[index]),
                `live-${index}`,
              ),
            );
            throw new BodyRollback();
          });
          await expect(ended).rejects.toBeInstanceOf(BodyRollback);
        }
        return observed;
      });
      expect(live.map((one) => one.name)).toEqual(names);
      expect(live.filter((one) => one.outcome === REFUSED)).toEqual([]);
      expect(
        live
          .filter((one) => one.name in SENDS_NOTHING)
          .map((one) => verdictOf(one)),
      ).toEqual(
        names
          .filter((name) => name in SENDS_NOTHING)
          .map((name) => expectedAfterEnd(name)),
      );
      const silent = live
        .filter((one) => one.end === one.start)
        .map((one) => one.name);
      expect(silent).toEqual(
        names.filter((name) => silentWhenLive(name, variant) !== undefined),
      );
    });

    it("refuses a read built in transaction 1 that transaction 2 is asked to run, sending nothing", async () => {
      const observed = await withSession(variant, async (session) => {
        const built: unknown[] = [];
        await session.transact((tx) => {
          built.push(selectPages(member(tx, "query")));
          return Promise.resolve();
        });
        return session.transact((tx) =>
          observe(
            session.log,
            {
              name: HANDED_TO_SECOND_TRANSACTION,
              invoke: () => member(tx, "batchOnce")(() => built),
            },
            STALE_MARKER,
          ),
        );
      });
      expect(verdictOf(observed)).toEqual({
        name: HANDED_TO_SECOND_TRANSACTION,
        outcome: REBIND_REFUSED,
        sent: 0,
      });
    });

    describe.each(ENDINGS)("after transaction 1 $ending", ({ commit }) => {
      it("refuses every captured entry point while no transaction is open, sending nothing", async () => {
        const { observed, before, after } = await withSession(
          variant,
          async (session) => {
            const surface = await captureInEndedTransaction(session, commit);
            const rowsBefore = readEveryTable(session.database);
            const calls = await observeEach(session.log, surface, "idle");
            return {
              observed: calls,
              before: rowsBefore,
              after: readEveryTable(session.database),
            };
          },
        );
        expect(observed.map((one) => one.name)).toEqual(names);
        const { actual, expected } = departures(observed);
        expect(actual).toEqual(expected);
        expect(rowsCarrying(after, STALE_MARKER)).toEqual(
          expectedStaleRows(observed),
        );
        expect(ownRowCounts(after)).toEqual(ownRowCounts(before));
        expect(rowsCarrying(after, OWN_FIRST).length > 0).toBe(commit);
      });

      it("refuses every captured entry point while transaction 2 is open, sending nothing into it", async () => {
        const control = await withSession(variant, async (session) => {
          await captureInEndedTransaction(session, commit);
          const start = session.log.length;
          await runSecondTransaction(session, () => Promise.resolve());
          return {
            statements: session.log.since(start),
            rows: readEveryTable(session.database),
          };
        });
        const { observed, own, rows } = await withSession(
          variant,
          async (session) => {
            const surface = await captureInEndedTransaction(session, commit);
            const start = session.log.length;
            const calls = await runSecondTransaction(session, () =>
              observeEach(session.log, surface, "foreign"),
            );
            const sentByCapture = (index: number): boolean =>
              calls.some((one) => one.start <= index && index < one.end);
            return {
              observed: calls,
              own: session.log
                .since(start)
                .filter((_, offset) => !sentByCapture(start + offset)),
              rows: readEveryTable(session.database),
            };
          },
        );
        expect(observed.map((one) => one.name)).toEqual(names);
        const { actual, expected } = departures(observed);
        expect(actual).toEqual(expected);
        // Outside the captured calls' own statements, transaction 2 sent
        // exactly what it sends when nothing stale is used inside it.
        expect(own).toEqual(control.statements);
        expect(rowsCarrying(rows, STALE_MARKER)).toEqual(
          expectedStaleRows(observed),
        );
        expect(ownRowCounts(rows)).toEqual(ownRowCounts(control.rows));
        expect(rowsCarrying(rows, OWN_SECOND)).not.toEqual([]);
        expect(rowsCarrying(rows, OWN_LAST)).not.toEqual([]);
      });
    });
  },
);

// ---------------------------------------------------------------------------
// Reuse design: no property path reaches a surface
// ---------------------------------------------------------------------------

/**
 * The functions a recorded write surface is made of. A surface holds no
 * transaction, so reaching one of these from an object user code holds would
 * hand it a function that can be called with another transaction's state.
 */
const SURFACE_FUNCTIONS: ReadonlySet<unknown> = new Set<unknown>([
  ...Object.values(RECORDED_WRITE_MEMBER_FUNCTIONS),
  executeRecordedCommand,
  recordedCommandSession,
]);

function isSurface(value: unknown): boolean {
  return (
    SURFACE_FUNCTIONS.has(value) || (isRecord(value) && isBundledSurface(value))
  );
}

/** Built-ins hold no TypeGraph object; walking into them only adds noise. */
function isBuiltIn(value: object): boolean {
  return (
    value === Object.prototype ||
    value === Function.prototype ||
    (typeof value === "function" &&
      Function.prototype.toString.call(value).includes("[native code]"))
  );
}

/**
 * Every path from `roots` that ends at a surface: own and inherited keys,
 * symbols included, through data properties, getters (invoked on the object
 * they were read from, a throwing getter is a dead end) and the entries of
 * Maps and Sets.
 */
function pathsToSurfaces(
  roots: Readonly<Record<string, unknown>>,
): Readonly<{ leaks: readonly string[]; visited: number }> {
  const seen = new Set<unknown>();
  const leaks: string[] = [];
  const queue: [unknown, string][] = Object.entries(roots).map(
    ([path, value]) => [value, path],
  );
  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    const [value, path] = next;
    if (isSurface(value)) leaks.push(path);
    if (!isRecord(value) || seen.has(value) || isBuiltIn(value)) continue;
    seen.add(value);
    const reach = (child: unknown, step: string): void => {
      if (isRecord(child) && !seen.has(child)) queue.push([child, step]);
      else if (isSurface(child)) leaks.push(step);
    };
    for (
      let owner: object | null = value;
      owner !== null && !isBuiltIn(owner);
      owner = Reflect.getPrototypeOf(owner)
    ) {
      const via = owner === value ? "" : "<proto>";
      if (owner !== value) reach(owner, `${path}${via}`);
      for (const key of Reflect.ownKeys(owner)) {
        const step = `${path}${via}.${String(key)}`;
        const descriptor = Reflect.getOwnPropertyDescriptor(owner, key);
        if (descriptor === undefined) continue;
        if ("value" in descriptor) {
          reach(descriptor.value, step);
          continue;
        }
        reach(descriptor.get, `${step}<get>`);
        reach(descriptor.set, `${step}<set>`);
        if (descriptor.get !== undefined) {
          try {
            reach(Reflect.apply(descriptor.get, value, []), step);
          } catch {
            // A getter that refuses this receiver leads nowhere.
          }
        }
      }
    }
    if (value instanceof Map) {
      for (const [key, entry] of value) {
        reach(key, `${path}<key>`);
        reach(entry, `${path}<entry>`);
      }
    } else if (value instanceof Set) {
      for (const entry of value) reach(entry, `${path}<entry>`);
    }
  }
  return { leaks, visited: seen.size };
}

describe("SurfaceLifetime conformance (reuse design, reachability)", () => {
  it("finds a surface when one is reachable, so the walk below is not vacuous", () => {
    const planted = registerBundledSurface({
      session: () => "transaction",
      execute: () => Promise.resolve(undefined),
      members: {},
    });
    const holder = { nested: new Map([["key", { planted }]]) };
    expect(pathsToSurfaces({ holder }).leaks).toEqual([
      "holder.nested<entry>.planted",
    ]);
    const memberHolder = {
      get member() {
        return RECORDED_WRITE_MEMBER_FUNCTIONS.insertNode;
      },
    };
    expect(pathsToSurfaces({ memberHolder }).leaks).toEqual([
      "memberHolder.member",
    ]);
  });

  it("reaches no surface from a view, the recorded transaction backend, a transaction context or tx.backend", async () => {
    const { backend } = createLocalSqliteBackend();
    try {
      const [store] = await createStoreWithSchema(graph, backend, {
        history: true,
      });
      const recorded = createRecordedBackend(backend, undefined, graph.id);
      const fromBackend = await recorded.transaction((overlay) => {
        const view = overlay.commands;
        // The object under test is a view: a frozen, branded recorded port
        // built over this store's bundled base.
        expect(
          nativeTransactionRegistry.transactionSurfaceViews.has(view),
        ).toBe(true);
        expect(isTrustedBundledCommandPort(view)).toBe(true);
        expect(Object.isFrozen(view)).toBe(true);
        return Promise.resolve(pathsToSurfaces({ view, overlay }));
      });
      const fromStore = await store.transaction((tx) =>
        Promise.resolve(
          pathsToSurfaces({
            tx,
            backend: tx.backend,
            nodes: tx.nodes,
            edges: tx.edges,
          }),
        ),
      );
      expect(fromBackend.leaks).toEqual([]);
      expect(fromStore.leaks).toEqual([]);
      expect(fromBackend.visited).toBeGreaterThan(1);
      expect(fromStore.visited).toBeGreaterThan(1);
    } finally {
      await backend.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Reuse design: two transactions interleaved on two connections, one store
// ---------------------------------------------------------------------------

const POSTGRES_URL = await provisionPostgresTestDatabase(import.meta.url);

/** One statement a pooled connection was asked to run. */
type PooledStatement = Readonly<{
  connection: object;
  text: string;
  values: readonly unknown[];
}>;

/** Taps every pooled connection below TypeGraph, at the driver's `query`. */
function tapPooledConnections(): Readonly<{
  statements: readonly PooledStatement[];
  detach: () => void;
}> {
  const statements: PooledStatement[] = [];
  const prototype = PgClient.prototype as unknown as Record<string, unknown>;
  const original = prototype["query"] as (...args: unknown[]) => unknown;
  prototype["query"] = function tappedQuery(
    this: object,
    ...args: unknown[]
  ): unknown {
    const [first, second] = args;
    const config = isRecord(first) ? first : undefined;
    const configText = config?.["text"];
    const text =
      typeof first === "string" ? first
      : typeof configText === "string" ? configText
      : "";
    const values =
      Array.isArray(second) ? second
      : Array.isArray(config?.["values"]) ? (config["values"] as unknown[])
      : [];
    statements.push({ connection: this, text, values });
    return Reflect.apply(original, this, args);
  };
  return {
    statements,
    detach: () => {
      prototype["query"] = original;
    },
  };
}

function carries(statement: PooledStatement, marker: string): boolean {
  return (
    statement.text.includes(marker) ||
    statement.values.some((value) => String(value).includes(marker))
  );
}

/** A promise and the function that settles it, to interleave two bodies. */
function barrier(): Readonly<{ reached: Promise<void>; reach: () => void }> {
  const settle: { resolve?: () => void } = {};
  const reached = new Promise<void>((resolve) => {
    settle.resolve = resolve;
  });
  return {
    reached,
    reach: () => {
      requireDefined(settle.resolve)();
    },
  };
}

/** A Page id the interleave test chose itself, typed for the collection API. */
function pageId(id: string): NodeId<typeof Page> {
  return id as NodeId<typeof Page>;
}

/** The connection that ran `marker`'s statements: exactly one, or a failure. */
function connectionsCarrying(
  statements: readonly PooledStatement[],
  marker: string,
): ReadonlySet<object> {
  return new Set(
    statements
      .filter((statement) => carries(statement, marker))
      .map((statement) => statement.connection),
  );
}

const FIRST_MARKER = "interleaved-first";
const SECOND_MARKER = "interleaved-second";

describe.runIf(process.env["POSTGRES_URL"] !== undefined)(
  "SurfaceLifetime conformance (server PostgreSQL pool, reuse design)",
  () => {
    let pool: Pool | undefined;

    beforeAll(async () => {
      pool = new Pool({ connectionString: POSTGRES_URL, max: 4 });
      await pool.query(generatePostgresMigrationSQL());
    });

    afterAll(async () => {
      await pool?.end();
    });

    it("runs two transactions interleaved on two connections over one store, each on its own connection", async () => {
      const connected = requireDefined(pool);
      const backend = createPostgresBackend(drizzleNodePostgres(connected), {
        vector: false,
      });
      const [store] = await createStoreWithSchema(graph, backend, {
        history: true,
      });
      const recorded = createRecordedBackend(backend, undefined, graph.id);
      const tap = tapPooledConnections();
      const views: object[] = [];
      try {
        // Through the store. History serializes writers of one graph on an
        // advisory lock taken at the first write, so the second transaction
        // reads while the first is open and holds that lock, and its writes
        // wait for the first to commit. The first never waits on a write of
        // the second.
        const firstWrote = barrier();
        const secondRead = barrier();
        const first = store.transaction(async (tx) => {
          await tx.nodes.Page.create(
            { key: `${FIRST_MARKER}-store` },
            { id: `${FIRST_MARKER}-store` },
          );
          firstWrote.reach();
          await secondRead.reached;
          await tx.nodes.Page.update(pageId(`${FIRST_MARKER}-store`), {
            key: `${FIRST_MARKER}-store-updated`,
          });
        });
        const second = store.transaction(async (tx) => {
          await firstWrote.reached;
          await tx.nodes.Page.count();
          secondRead.reach();
          await tx.nodes.Page.create(
            { key: `${SECOND_MARKER}-store` },
            { id: `${SECOND_MARKER}-store` },
          );
          await tx.nodes.Page.update(pageId(`${SECOND_MARKER}-store`), {
            key: `${SECOND_MARKER}-store-updated`,
          });
        });
        await Promise.all([first, second]);

        // Through the recorded transaction backend: the same interleaving,
        // holding each transaction's view and writing through its members.
        const backendFirstWrote = barrier();
        const backendSecondOpen = barrier();
        const writeThrough =
          (marker: string, before: Promise<void>, after: () => void) =>
          async (overlay: TransactionBackend): Promise<void> => {
            views.push(overlay.commands);
            await before;
            await overlay.insertNode({
              graphId: graph.id,
              kind: "Page",
              id: `${marker}-backend`,
              props: { key: `${marker}-backend` },
            });
            after();
          };
        await Promise.all([
          recorded.transaction(
            writeThrough(FIRST_MARKER, backendSecondOpen.reached, () => {
              backendFirstWrote.reach();
            }),
          ),
          recorded.transaction(async (overlay) => {
            backendSecondOpen.reach();
            await writeThrough(SECOND_MARKER, backendFirstWrote.reached, () => {
              /* last write */
            })(overlay);
          }),
        ]);
      } finally {
        tap.detach();
      }

      // Both backend-level transactions ran through views of the store's
      // surface: two distinct, frozen, branded objects.
      expect(views).toHaveLength(2);
      expect(views[0]).not.toBe(views[1]);
      for (const view of views) {
        expect(
          nativeTransactionRegistry.transactionSurfaceViews.has(view),
        ).toBe(true);
      }

      // Ground truth at the driver: every statement carrying a transaction's
      // marker, its history capture included, ran on that transaction's one
      // connection, and the two connections differ.
      for (const via of ["store", "backend"]) {
        const firstConnections = connectionsCarrying(
          tap.statements,
          `${FIRST_MARKER}-${via}`,
        );
        const secondConnections = connectionsCarrying(
          tap.statements,
          `${SECOND_MARKER}-${via}`,
        );
        expect([firstConnections.size, secondConnections.size]).toEqual([1, 1]);
        const [firstConnection] = firstConnections;
        const [secondConnection] = secondConnections;
        expect(firstConnection).not.toBe(secondConnection);
      }

      // Each node committed with its history.
      for (const marker of [FIRST_MARKER, SECOND_MARKER]) {
        const node = await store.nodes.Page.getById(pageId(`${marker}-store`));
        expect(node?.key).toBe(`${marker}-store-updated`);
        const history = await store.nodes.Page.getById(
          pageId(`${marker}-backend`),
        );
        expect(history?.key).toBe(`${marker}-backend`);
      }
      const recordedRows = await connected.query<{ id: string }>(
        `SELECT id FROM typegraph_recorded_nodes WHERE id LIKE 'interleaved-%' ORDER BY id`,
      );
      expect(
        [...new Set(recordedRows.rows.map((row) => row.id))].toSorted(),
      ).toEqual(
        [
          `${FIRST_MARKER}-backend`,
          `${FIRST_MARKER}-store`,
          `${SECOND_MARKER}-backend`,
          `${SECOND_MARKER}-store`,
        ].toSorted(),
      );
    });
  },
);
