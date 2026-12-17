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
 *
 * The same uses are also recorded as traces of the spec
 * (`surface-lifetime-trace.ts`) and checked with `everystate conform` under
 * both designs: every entry point used inside its own transaction, and every
 * entry point and a copy of each used after its transaction committed or
 * rolled back, while the connection is idle and while transaction 2 is open.
 * A ledgered gap is recorded apart: its trace must be rejected by the
 * contract and be a behaviour of the weakened rule it stands for
 * ({@link GAP_RULE}), under which it violates the dispatch invariants.
 */
import { isDeepStrictEqual } from "node:util";

import { createLocalSqliteBackend } from "@nicia-ai/typegraph/adapters/drizzle/sqlite/local";
import type BetterSqlite3 from "better-sqlite3";
import { sql as nativeSql } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";

import {
  createAdapterStoreWithSchema,
  createStoreWithSchema,
  defineEdge,
  defineGraph,
  defineNode,
  type TransactionContext,
  TypeGraphError,
} from "../../src";
import { ConfigurationError, TransactionClosedError } from "../../src/errors";
import { defineNodeIndex } from "../../src/indexes";
import { sql } from "../../src/query/sql-fragment";
import { chunk } from "../../src/utils/array";
import { requireDefined } from "../../src/utils/presence";
import { sqliteTap } from "./session-taps";
import { describeConformance } from "./session-trace";
import {
  SURFACE_LIFETIME_DESIGNS,
  SurfaceLifetimeTrace,
  type Through,
  TRANSACTION_SLOTS,
  type TransactionSlot,
} from "./surface-lifetime-trace";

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

/**
 * What user code holds after copying `owner` member by member, as a spread
 * or an `Object.assign` does: its own members on a plain object. A member
 * whose read is refused is left out.
 */
function shallowCopy(owner: object): object {
  const copy: Record<PropertyKey, unknown> = {};
  for (const key of Reflect.ownKeys(owner)) {
    const read = readMember(owner, key);
    if ("value" in read) copy[key] = read.value;
  }
  return copy;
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

/** The object a captured member is called on, given the one it was read from. */
type ReceiverOf = (owner: object) => object;

function itself(owner: object): object {
  return owner;
}

/**
 * Every function-valued member of `owner` as an entry point, called the way
 * `recipes` says, or without arguments when it has no recipe. A member in
 * `builderSteps` builds another object without running anything and is
 * recorded as inert. Each member is called on `receiverOf(owner)`.
 */
function captureMembers(
  owner: object,
  path: string,
  recipes: Recipes,
  receiverOf: ReceiverOf,
  builderSteps: ReadonlySet<string> = new Set(),
): Surface {
  const receiver = receiverOf(owner);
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
          (...args) => Reflect.apply(value, receiver, args) as unknown,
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
 * while its transaction is open. With {@link shallowCopy} as `receiverOf`,
 * every TypeGraph member is called on a copy of the object it was read from;
 * the adapter's own handle is a driver object and is never copied.
 */
function captureSurface(
  tx: object,
  anchor: unknown,
  receiverOf: ReceiverOf = itself,
): Surface {
  const backend = Reflect.get(tx, "backend") as object;
  const nodes = Reflect.get(tx, "nodes") as Record<string, object>;
  const edges = Reflect.get(tx, "edges") as Record<string, object>;
  const surfaces: Surface[] = [
    captureMembers(tx, CONTEXT, contextRecipes(anchor), receiverOf),
    captureMembers(backend, BACKEND, BACKEND_RECIPES, receiverOf),
  ];
  for (const kind of NODE_KINDS) {
    const [direct, lookedUp] = nodeCollectionPaths(kind);
    surfaces.push(
      captureMembers(
        requireDefined(nodes[kind]),
        direct,
        nodeRecipes(kind),
        receiverOf,
      ),
      captureMembers(
        member(tx, "getNodeCollection")(kind) as object,
        lookedUp,
        nodeRecipes(kind),
        receiverOf,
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
        captureMembers(
          collection as object,
          path,
          edgeRecipes(backend),
          receiverOf,
        ),
      );
    }
  }
  const built = selectPages(member(tx, "query")) as object;
  surfaces.push(
    captureMembers(
      built,
      BUILT_QUERY,
      queryRecipes(backend),
      receiverOf,
      QUERY_BUILDER_STEPS,
    ),
    captureMembers(
      member(built, "prepare")() as object,
      PREPARED_QUERY,
      {},
      receiverOf,
    ),
  );
  if (
    receiverOf === itself &&
    Reflect.get(tx, "sqlAvailability") === "available"
  ) {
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

type OpenStore = Omit<Session, "log">;

/** Opens a seeded store, runs `body` with it, and closes it. */
async function withStore<T>(
  variant: Variant,
  body: (store: OpenStore) => Promise<T>,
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
    return await body({ transact: store.transact, database, anchor });
  } finally {
    await backend.close();
  }
}

/** Runs `body` on a seeded store with its statements logged. */
async function withSession<T>(
  variant: Variant,
  body: (session: Session) => Promise<T>,
): Promise<T> {
  return withStore(variant, async (store) => {
    const log = new StatementLog(store.database);
    try {
      return await body({ ...store, log });
    } finally {
      log.detach();
    }
  });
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

type Transacting = Pick<Session, "transact">;

/** Runs transaction 1 to its end and returns what `capture` took from it. */
async function endTransactionAfter<T>(
  session: Transacting,
  commit: boolean,
  capture: (tx: Tx) => T,
): Promise<T> {
  const captured: T[] = [];
  const ended = session.transact(async (tx) => {
    captured.push(capture(tx));
    await tx.nodes.Page.create({ key: OWN_FIRST }, { id: OWN_FIRST });
    if (!commit) throw new BodyRollback();
  });
  if (commit) await ended;
  else await expect(ended).rejects.toBeInstanceOf(BodyRollback);
  return requireDefined(captured[0]);
}

/** Runs transaction 1 to its end and returns the surface its callback captured. */
async function captureInEndedTransaction(
  session: Session,
  commit: boolean,
): Promise<Surface> {
  return endTransactionAfter(session, commit, (tx) =>
    captureSurface(tx, session.anchor),
  );
}

/** Transaction 2's own work, around whatever `between` does inside it. */
async function runSecondTransaction<T>(
  session: Transacting,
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
// Trace validation
// ---------------------------------------------------------------------------

/** A store whose transactions and captured calls are recorded as one trace. */
type Recording = OpenStore & Readonly<{ trace: SurfaceLifetimeTrace }>;

type Recorded<T> = Readonly<{ trace: SurfaceLifetimeTrace; result: T }>;

/** Runs `body` on a store of its own, so the recording starts in the spec's `Init`. */
async function withRecording<T>(
  variant: Variant,
  body: (recording: Recording) => Promise<T>,
): Promise<Recorded<T>> {
  return withStore(variant, async (store) => {
    const trace = new SurfaceLifetimeTrace(sqliteTap(store.database));
    trace.attach();
    try {
      const result = await body({
        ...store,
        trace,
        transact: (transactionBody) =>
          trace.transaction(store.transact, transactionBody),
      });
      return { trace, result };
    } finally {
      trace.detach();
    }
  });
}

const THROUGHS = ["object", "copy"] as const satisfies readonly Through[];

type CapturedView = Readonly<{ view: TransactionSlot; surface: Surface }>;

/**
 * Captures every object of `tx` as the trace's `Capture` step, or a copy of
 * each as its `Copy` step as well.
 */
function captureView(
  recording: Recording,
  tx: Tx,
  through: Through,
): CapturedView {
  const view = recording.trace.capture();
  if (through === "object") {
    return { view, surface: captureSurface(tx, recording.anchor) };
  }
  recording.trace.copy(view);
  return { view, surface: captureSurface(tx, recording.anchor, shallowCopy) };
}

type TracedCall = Verdict & Readonly<{ through: Through }>;

async function recordCall(
  trace: SurfaceLifetimeTrace,
  view: TransactionSlot,
  through: Through,
  entryPoint: EntryPoint,
  marker: string,
): Promise<TracedCall> {
  const { value: outcome, sent } = await trace.call(view, through, async () => {
    try {
      await runToCompletion(entryPoint.invoke(marker));
      return RETURNED;
    } catch (error) {
      return describeOutcome(error);
    }
  });
  return { name: entryPoint.name, outcome, sent, through };
}

/**
 * Runs each entry point `names` lists after an awaited boundary of a
 * transaction of its own, on one recorded store.
 */
async function recordLiveUse(
  variant: Variant,
  names: readonly string[],
): Promise<Recorded<readonly TracedCall[]>> {
  return withRecording(variant, async (recording) => {
    const recorded: TracedCall[] = [];
    for (const [index, name] of names.entries()) {
      const ended = recording.transact(async (tx) => {
        const { view, surface } = captureView(recording, tx, "object");
        await tx.nodes.Page.count();
        await nextTurn();
        recorded.push(
          await recordCall(
            recording.trace,
            view,
            "object",
            requireDefined(
              surface.entryPoints.find(
                (entryPoint) => entryPoint.name === name,
              ),
            ),
            `live-${index}`,
          ),
        );
        throw new BodyRollback();
      });
      await expect(ended).rejects.toBeInstanceOf(BodyRollback);
    }
    return recorded;
  });
}

/**
 * Ends transaction 1 and then uses the entry points `selected` names that it
 * captured, each on its object and on a copy of it: first while no
 * transaction is open, then while transaction 2 is.
 */
async function recordStaleUse(
  variant: Variant,
  commit: boolean,
  selected: (name: string) => boolean,
): Promise<Recorded<readonly TracedCall[]>> {
  return withRecording(variant, async (recording) => {
    const captured = await endTransactionAfter(recording, commit, (tx) =>
      THROUGHS.map((through) => ({
        through,
        ...captureView(recording, tx, through),
      })),
    );
    const useEach = async (phase: string): Promise<TracedCall[]> => {
      const recorded: TracedCall[] = [];
      for (const { through, view, surface } of captured) {
        const entryPoints = surface.entryPoints.filter((entryPoint) =>
          selected(entryPoint.name),
        );
        for (const [index, entryPoint] of entryPoints.entries()) {
          recorded.push(
            await recordCall(
              recording.trace,
              view,
              through,
              entryPoint,
              `${STALE_MARKER}-${phase}-${through}-${index}`,
            ),
          );
        }
      }
      return recorded;
    };
    const idle = await useEach("idle");
    const foreign = await runSecondTransaction(recording, () =>
      useEach("foreign"),
    );
    return [...idle, ...foreign];
  });
}

/** Per design the trace is not a behaviour of, the checker's report. */
function nonconformance(trace: SurfaceLifetimeTrace): readonly string[] {
  return SURFACE_LIFETIME_DESIGNS.flatMap((design) => {
    const result = trace.check(design);
    return result.status === "conforms" ?
        []
      : [`${design}: ${describeConformance(result, trace.observations)}`];
  });
}

/** The weakened rule a ledgered gap is a behaviour of. */
const GAP_RULE = "view-outlives-transaction";
const DISPATCH_INVARIANTS = ["NoStrayDispatch", "NoForeignDispatch"] as const;

/**
 * How a recording stands to the spec: under the contract, under the weakened
 * rule with no invariant applied (is it a behaviour of that rule at all), and
 * under the weakened rule with each dispatch invariant alone.
 */
function standing(trace: SurfaceLifetimeTrace) {
  return SURFACE_LIFETIME_DESIGNS.map((design) => {
    const contract = trace.check(design);
    return {
      design,
      contract: contract.status,
      rejectedAt: contract.failed?.observation.action,
      weakenedRule: trace.check(design, {
        mutant: GAP_RULE,
        invariants: "none",
      }).status,
      violates: DISPATCH_INVARIANTS.filter(
        (invariant) =>
          trace.check(design, { mutant: GAP_RULE, invariants: [invariant] })
            .name === invariant,
      ),
    };
  });
}

type Standing = ReturnType<typeof standing>;

const CONFORMING: Standing = SURFACE_LIFETIME_DESIGNS.map((design) => ({
  design,
  contract: "conforms",
  rejectedAt: undefined,
  weakenedRule: "conforms",
  violates: [],
}));

/** A stale call that reached the driver, in a later transaction or outside any. */
function outlivingItsTransaction(
  violates: readonly (typeof DISPATCH_INVARIANTS)[number][],
): Standing {
  return SURFACE_LIFETIME_DESIGNS.map((design) => ({
    design,
    contract: "mismatch",
    rejectedAt: "Call",
    weakenedRule: "conforms",
    violates: [...violates],
  }));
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

      it("records the use of every captured entry point, and of a copy of each, as a behaviour of the spec", async () => {
        const { trace, result: calls } = await recordStaleUse(
          variant,
          commit,
          (name) => !(name in KNOWN_NONCONFORMANCE),
        );
        expect(trace.faults).toEqual([]);
        expect(nonconformance(trace)).toEqual([]);
        expect(calls.filter((call) => call.sent > 0)).toEqual([]);
        const conforming = names.filter(
          (name) => !(name in KNOWN_NONCONFORMANCE),
        );
        expect(
          calls
            .filter((call) => call.through === "object")
            .map((call) => call.name),
        ).toEqual([...conforming, ...conforming]);
        expect(calls.filter((call) => call.through === "copy").length).toBe(
          2 * conforming.length,
        );
      });

      it("records each ledgered gap as a trace the contract rejects and the rule it breaks allows", async () => {
        const { trace, result: calls } = await recordStaleUse(
          variant,
          commit,
          (name) => name in KNOWN_NONCONFORMANCE,
        );
        const ledgered = names.filter((name) => name in KNOWN_NONCONFORMANCE);
        expect(trace.faults).toEqual([]);
        expect(
          calls.map(({ name, outcome, sent }) => ({ name, outcome, sent })),
        ).toEqual(
          [...ledgered, ...ledgered].map((name) => expectedAfterEnd(name)),
        );
        expect(standing(trace)).toEqual(
          ledgered.length === 0 ?
            CONFORMING
          : outlivingItsTransaction(DISPATCH_INVARIANTS),
        );
      });
    });

    it("records every entry point used inside its own transaction as a behaviour of the spec", async () => {
      const recordings: Recorded<readonly TracedCall[]>[] = [];
      for (const transactions of chunk(names, TRANSACTION_SLOTS.length)) {
        recordings.push(await recordLiveUse(variant, transactions));
      }
      expect(recordings.flatMap(({ trace }) => trace.faults)).toEqual([]);
      expect(recordings.flatMap(({ trace }) => nonconformance(trace))).toEqual(
        [],
      );
      // The recorder attributes a statement to a call wherever the driver
      // log does: a refused call's silence is not an attribution it missed.
      expect(
        recordings
          .flatMap(({ result }) => result)
          .filter((call) => call.sent === 0)
          .map((call) => call.name),
      ).toEqual(
        names.filter((name) => silentWhenLive(name, variant) !== undefined),
      );
    });
  },
);

describe("SurfaceLifetime trace recorder", () => {
  const variant = requireDefined(VARIANTS[0]);

  /** Stands in for an object that still reaches the driver after its transaction ended. */
  async function recordReachingTheDriver(insideSecondTransaction: boolean) {
    const { trace } = await withRecording(variant, async (recording) => {
      const view = await endTransactionAfter(recording, true, () =>
        recording.trace.capture(),
      );
      const reach = () =>
        recording.trace.call(view, "object", () =>
          recording.database.prepare("SELECT 1").get(),
        );
      await (insideSecondTransaction ?
        runSecondTransaction(recording, reach)
      : reach());
    });
    expect(trace.faults).toEqual([]);
    return standing(trace);
  }

  it("rejects a recording in which a stale call reaches the driver while no transaction is open", async () => {
    expect(await recordReachingTheDriver(false)).toEqual(
      outlivingItsTransaction(["NoStrayDispatch"]),
    );
  });

  it("rejects a recording in which a stale call reaches the driver inside transaction 2", async () => {
    expect(await recordReachingTheDriver(true)).toEqual(
      outlivingItsTransaction(["NoForeignDispatch"]),
    );
  });
});
