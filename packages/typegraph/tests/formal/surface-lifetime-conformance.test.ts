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
 * driver was asked to run (better-sqlite3 through `session-taps.ts`, and
 * node-postgres at its client's `query` for server PostgreSQL), and the final
 * rows are read on the database itself. Every case runs on both engines, the
 * PostgreSQL one when `POSTGRES_URL` names a server, and through both
 * `store.transaction` and `store.transactionWithReceipt`.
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
  type TransactionContext,
  TypeGraphError,
} from "../../src";
import { registerBundledSurface } from "../../src/backend/bundled-member-trust";
import { generatePostgresMigrationSQL } from "../../src/backend/drizzle/ddl";
import { createPostgresBackend } from "../../src/backend/drizzle/postgres";
import type {
  AdapterBackend,
  GraphBackend,
  GraphCommand,
  TransactionBackend,
} from "../../src/backend/types";
import {
  ConfigurationError,
  TransactionClosedError,
  TransactionDoomedError,
} from "../../src/errors";
import { defineNodeIndex } from "../../src/indexes";
import { sql } from "../../src/query/sql-fragment";
import { createRecordedBackend } from "../../src/store/recorded-capture";
import { RECORDED_WRITE_MEMBER_FUNCTIONS } from "../../src/store/recorded-capture/write-touch";
import { chunk } from "../../src/utils/array";
import { requireDefined } from "../../src/utils/presence";
import { provisionPostgresTestDatabase } from "../postgres-test-database";
import { sqliteTap, type StatementObserver } from "./session-taps";
import { describeConformance } from "./session-trace";
import {
  SURFACE_LIFETIME_DESIGNS,
  SurfaceLifetimeTrace,
  type Through,
  TRANSACTION_SLOTS,
  type TransactionSlot,
} from "./surface-lifetime-trace";
import {
  interleavingDepartures,
  pathsToSurfaces,
  reachabilityFromLiveTransactions,
  runInterleavedTransactions,
} from "./surface-reuse-oracles";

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
    // `transactionWithReceipt` hands out a measurable context.
    measure: (call, marker) =>
      call((scoped: unknown) =>
        member(
          Reflect.get(Reflect.get(scoped as object, "nodes") as object, "Page"),
          "create",
        )({ key: marker }, { id: marker }),
      ),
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
  engine: Engine,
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
    Reflect.get(tx, "sqlAvailability") === "available" &&
    engine.nativeSqlSurface !== undefined
  ) {
    surfaces.push(engine.nativeSqlSurface(Reflect.get(tx, "sql") as object));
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

/** Every statement the driver was asked to run for one store, in order. */
class StatementLog {
  readonly #statements: string[] = [];
  readonly #detach: () => void;

  constructor(attach: (observe: StatementObserver) => () => void) {
    this.#detach = attach((statement, execute) => {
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
  /** Every row of every table, read beside the store, not through it. */
  readRows: () => Promise<TableRows>;
  /** A read-set anchor, where the store has a lineage to mint one from. */
  anchor: unknown;
  log: StatementLog;
  engine: Engine;
}>;

type SessionStore = Pick<Session, "transact"> &
  Readonly<{
    nodes: Tx["nodes"];
    edges: Tx["edges"];
    lineageRevisionNow: () => Promise<unknown>;
  }>;

/** Which store method opens the transactions a variant's callbacks run in. */
type TransactionEntry = "transaction" | "transactionWithReceipt";

/** The members every store kind shares that a session reaches. */
type OpenedStore = Readonly<{
  nodes: Tx["nodes"];
  edges: Tx["edges"];
  lineageRevisionNow: () => Promise<unknown>;
  transaction: <T>(body: (tx: Tx) => Promise<T>) => Promise<T>;
  transactionWithReceipt: <T>(
    body: (tx: Tx) => Promise<T>,
  ) => Promise<Readonly<{ result: T }>>;
}>;

function sessionStore(
  store: OpenedStore,
  entry: TransactionEntry,
): SessionStore {
  return {
    nodes: store.nodes,
    edges: store.edges,
    lineageRevisionNow: () => store.lineageRevisionNow(),
    transact:
      entry === "transaction" ?
        (body) => store.transaction((tx) => body(tx))
      : async (body) => {
          const { result } = await store.transactionWithReceipt((tx) =>
            body(tx),
          );
          return result;
        },
  };
}

/** Opens one kind of store over an engine's backend, whatever its native transaction. */
type StoreOpener = <TNative>(
  backend: AdapterBackend<TNative>,
) => Promise<OpenedStore>;

type Variant = Readonly<{
  name: string;
  createStore: (database: OpenedDatabase) => Promise<SessionStore>;
  /** Entry points this kind of store answers without a statement while live. */
  silentWhenLive: (engine: Engine) => Readonly<Record<string, string>>;
}>;

const NO_UPSERT_PROGRAM = {
  [`${CONTEXT}.writeNodeUpsertBatch`]:
    "refused before any statement: needs history, and an engine with an exact-session heterogeneous upsert program, which SQLite has not",
} as const;
const UPSERT_REFUSES_CLAIMED_KINDS = {
  [`${CONTEXT}.writeNodeUpsertBatch`]:
    "refused before any statement: the graph's node kinds carry a uniqueness claim, which the exact-session heterogeneous upsert does not support",
} as const;
const WITHOUT_HISTORY = {
  ...NO_UPSERT_PROGRAM,
  [`${CONTEXT}.assertUnchangedSince`]:
    "refused before any statement on a store without a lineage",
} as const;

/** The kinds of store, each opened through both transaction entries. */
const STORE_KINDS: readonly Readonly<{
  name: string;
  open: StoreOpener;
  silentWhenLive: (engine: Engine) => Readonly<Record<string, string>>;
}>[] = [
  {
    name: "history disabled",
    open: async (backend) => {
      const [store] = await createStoreWithSchema(graph, backend);
      return store;
    },
    silentWhenLive: () => WITHOUT_HISTORY,
  },
  {
    name: "history enabled",
    open: async (backend) => {
      const [store] = await createStoreWithSchema(graph, backend, {
        history: true,
      });
      return store;
    },
    silentWhenLive: (engine) => ({
      ...(engine.upsertProgram ?
        UPSERT_REFUSES_CLAIMED_KINDS
      : NO_UPSERT_PROGRAM),
      [`${CONTEXT}.requestRecordedRevision`]:
        "records a request that the commit honours",
    }),
  },
  {
    name: "adapter store exposing tx.sql",
    open: async (backend) => {
      const [store] = await createAdapterStoreWithSchema(graph, backend);
      return store;
    },
    silentWhenLive: () => WITHOUT_HISTORY,
  },
];

const VARIANTS: readonly Variant[] = STORE_KINDS.flatMap((kind) =>
  (["transaction", "transactionWithReceipt"] as const).map(
    (entry): Variant => ({
      name: entry === "transaction" ? kind.name : `${kind.name}, ${entry}`,
      createStore: async (database) =>
        sessionStore(await database.openStore(kind.open), entry),
      silentWhenLive: kind.silentWhenLive,
    }),
  ),
);

/** One empty database of an engine, and what reads it from beside the store. */
type OpenedDatabase = Readonly<{
  backend: GraphBackend;
  openStore: (open: StoreOpener) => Promise<OpenedStore>;
  /** Starts logging every statement the store's connections are asked to run. */
  startLog: () => StatementLog;
  createProbeTable: () => Promise<void>;
  readRows: () => Promise<TableRows>;
  /** The SQLite connection, on SQLite: the trace recorder taps it. */
  sqliteDatabase: BetterSqlite3.Database | undefined;
  close: () => Promise<void>;
}>;

type Engine = Readonly<{
  label: string;
  /** Whether history has an exact-session heterogeneous upsert program here. */
  upsertProgram: boolean;
  /**
   * The statement surface of an adapter store's `tx.sql` on this engine, when
   * this suite walks it.
   */
  nativeSqlSurface: ((handle: object) => Surface) | undefined;
  /**
   * Whether this suite records the engine's uses as traces of the spec: the
   * trace recorder taps the SQLite driver.
   */
  recordsTraces: boolean;
  open: () => Promise<OpenedDatabase>;
}>;

const SQLITE: Engine = {
  label: "SQLite",
  upsertProgram: false,
  nativeSqlSurface,
  recordsTraces: true,
  open: () => {
    const { backend, db } = createLocalSqliteBackend();
    const database = (db as unknown as { $client: BetterSqlite3.Database })
      .$client;
    return Promise.resolve({
      backend,
      openStore: (open) => open(backend),
      startLog: () => new StatementLog(sqliteTap(database).attach),
      createProbeTable: () => {
        database.exec(`CREATE TABLE ${PROBE_TABLE} (id TEXT PRIMARY KEY)`);
        return Promise.resolve();
      },
      readRows: () => Promise.resolve(readEveryTable(database)),
      sqliteDatabase: database,
      close: () => backend.close(),
    });
  },
};

const POSTGRES_URL = await provisionPostgresTestDatabase(import.meta.url);
/** Server PostgreSQL legs run only when the lane names a server. */
const ON_SERVER_POSTGRES = process.env["POSTGRES_URL"] !== undefined;

/**
 * Taps node-postgres at its client's `query`, reporting only the statements
 * of a client `isTapped` accepts: the store's pooled connections, not the
 * connection the rows are read on.
 */
function pgClientTap(
  isTapped: (client: object) => boolean,
): (observe: StatementObserver) => () => void {
  return (observe) => {
    const prototype = PgClient.prototype as unknown as Record<string, unknown>;
    const original = prototype["query"] as (...args: unknown[]) => unknown;
    prototype["query"] = function tappedQuery(
      this: object,
      ...args: unknown[]
    ): unknown {
      if (!isTapped(this)) return Reflect.apply(original, this, args);
      const [first] = args;
      const configText = isRecord(first) ? first["text"] : undefined;
      const text =
        typeof first === "string" ? first
        : typeof configText === "string" ? configText
        : "";
      return observe(text, () => Reflect.apply(original, this, args));
    };
    return () => {
      prototype["query"] = original;
    };
  };
}

const POSTGRES_RESET = `DO $$
DECLARE relation record;
BEGIN
  FOR relation IN SELECT tablename FROM pg_tables WHERE schemaname = current_schema() LOOP
    EXECUTE format('TRUNCATE TABLE %I CASCADE', relation.tablename);
  END LOOP;
END $$`;

/**
 * Server PostgreSQL. Each session gets the suite's own database emptied, a
 * pool of two connections for the store (a second connection lets a
 * statement escape the transaction's, rather than wait for it) and one more
 * connection to read the rows on.
 */
const POSTGRES: Engine = {
  label: "server PostgreSQL",
  upsertProgram: true,
  // The adapter handle here is drizzle's node-postgres transaction, whose
  // statement surface is `execute` and the query builders, not the SQLite
  // handle's run/all/get/values. It is not walked: the native handle is
  // unsealed on every engine (see KNOWN_NONCONFORMANCE), and sealing it,
  // with the cases that pin it, is separate work.
  nativeSqlSurface: undefined,
  recordsTraces: false,
  open: async () => {
    const reader = new PgClient({ connectionString: POSTGRES_URL });
    await reader.connect();
    await reader.query(generatePostgresMigrationSQL());
    await reader.query(POSTGRES_RESET);
    const pool = new Pool({ connectionString: POSTGRES_URL, max: 2 });
    const storeConnections = new Set<object>();
    pool.on("connect", (client) => {
      storeConnections.add(client);
    });
    const backend = createPostgresBackend(drizzleNodePostgres(pool), {
      vector: false,
    });
    return {
      backend,
      openStore: (open) => open(backend),
      startLog: () =>
        new StatementLog(pgClientTap((client) => storeConnections.has(client))),
      createProbeTable: async () => {
        await reader.query(
          `CREATE TABLE IF NOT EXISTS ${PROBE_TABLE} (id TEXT PRIMARY KEY)`,
        );
      },
      readRows: async () => {
        const tables = await reader.query<{ tablename: string }>(
          "SELECT tablename FROM pg_tables WHERE schemaname = current_schema() ORDER BY tablename",
        );
        const rows: Record<string, readonly string[]> = Object.fromEntries(
          await Promise.all(
            tables.rows.map(async ({ tablename }) => {
              const result = await reader.query<unknown[]>({
                text: `SELECT * FROM "${tablename}"`,
                rowMode: "array",
              });
              return [
                tablename,
                result.rows.map((row) => JSON.stringify(row)).toSorted(),
              ] as const;
            }),
          ),
        );
        return rows;
      },
      sqliteDatabase: undefined,
      close: async () => {
        await backend.close();
        await pool.end();
        await reader.end();
      },
    };
  },
};

type OpenStore = Omit<Session, "log"> & Readonly<{ opened: OpenedDatabase }>;

/** Opens a seeded store on `engine`, runs `body` with it, and closes it. */
async function withStore<T>(
  engine: Engine,
  variant: Variant,
  body: (store: OpenStore) => Promise<T>,
): Promise<T> {
  const opened = await engine.open();
  try {
    const store = await variant.createStore(opened);
    await opened.createProbeTable();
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
    return await body({
      transact: store.transact,
      readRows: opened.readRows,
      anchor,
      engine,
      opened,
    });
  } finally {
    await opened.close();
  }
}

/** Runs `body` on a seeded store with its statements logged. */
async function withSession<T>(
  engine: Engine,
  variant: Variant,
  body: (session: Session) => Promise<T>,
): Promise<T> {
  return withStore(engine, variant, async (store) => {
    const log = store.opened.startLog();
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
    captureSurface(tx, session.anchor, session.engine),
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
function silentWhenLive(
  name: string,
  variant: Variant,
  engine: Engine,
): string | undefined {
  if (name in SENDS_NOTHING) return "reaches no connection in any state";
  const moves = NODE_KINDS.flatMap((kind) => nodeCollectionPaths(kind)).some(
    (path) => COMPOSITION_MEMBERS.some((move) => name === `${path}.${move}`),
  );
  return moves ?
      "the graph declares no composition"
    : variant.silentWhenLive(engine)[name];
}

// ---------------------------------------------------------------------------
// Trace validation
// ---------------------------------------------------------------------------

/** A store whose transactions and captured calls are recorded as one trace. */
type Recording = OpenStore & Readonly<{ trace: SurfaceLifetimeTrace }>;

type Recorded<T> = Readonly<{ trace: SurfaceLifetimeTrace; result: T }>;

/** Runs `body` on a store of its own, so the recording starts in the spec's `Init`. */
async function withRecording<T>(
  engine: Engine,
  variant: Variant,
  body: (recording: Recording) => Promise<T>,
): Promise<Recorded<T>> {
  return withStore(engine, variant, async (store) => {
    const trace = new SurfaceLifetimeTrace(
      sqliteTap(requireDefined(store.opened.sqliteDatabase)),
    );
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
    return {
      view,
      surface: captureSurface(tx, recording.anchor, recording.engine),
    };
  }
  recording.trace.copy(view);
  return {
    view,
    surface: captureSurface(
      tx,
      recording.anchor,
      recording.engine,
      shallowCopy,
    ),
  };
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
  engine: Engine,
  variant: Variant,
  names: readonly string[],
): Promise<Recorded<readonly TracedCall[]>> {
  return withRecording(engine, variant, async (recording) => {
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
  engine: Engine,
  variant: Variant,
  commit: boolean,
  selected: (name: string) => boolean,
): Promise<Recorded<readonly TracedCall[]>> {
  return withRecording(engine, variant, async (recording) => {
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

/** The captured-entry-point cases, on `engine`, for every variant. */
function describeCapturedSurface(engine: Engine): void {
  describe.each(VARIANTS)(
    `SurfaceLifetime conformance (${engine.label}, $name)`,
    (variant) => {
      let names: readonly string[] = [];

      beforeAll(async () => {
        const surface = await withSession(engine, variant, (session) =>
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
        const live = await withSession(engine, variant, async (session) => {
          const observed: Observed[] = [];
          for (const index of names.keys()) {
            const ended = session.transact(async (tx) => {
              const surface = captureSurface(
                tx,
                session.anchor,
                session.engine,
              );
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
          names.filter(
            (name) => silentWhenLive(name, variant, engine) !== undefined,
          ),
        );
      });

      it("refuses a read built in transaction 1 that transaction 2 is asked to run, sending nothing", async () => {
        const observed = await withSession(engine, variant, async (session) => {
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
            engine,
            variant,
            async (session) => {
              const surface = await captureInEndedTransaction(session, commit);
              const rowsBefore = await session.readRows();
              const calls = await observeEach(session.log, surface, "idle");
              return {
                observed: calls,
                before: rowsBefore,
                after: await session.readRows(),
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
          const control = await withSession(
            engine,
            variant,
            async (session) => {
              await captureInEndedTransaction(session, commit);
              const start = session.log.length;
              await runSecondTransaction(session, () => Promise.resolve());
              return {
                statements: session.log.since(start),
                rows: await session.readRows(),
              };
            },
          );
          const { observed, own, rows } = await withSession(
            engine,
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
                rows: await session.readRows(),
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

        it.runIf(engine.recordsTraces)(
          "records the use of every captured entry point, and of a copy of each, as a behaviour of the spec",
          async () => {
            const { trace, result: calls } = await recordStaleUse(
              engine,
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
          },
        );

        it.runIf(engine.recordsTraces)(
          "records each ledgered gap as a trace the contract rejects and the rule it breaks allows",
          async () => {
            const { trace, result: calls } = await recordStaleUse(
              engine,
              variant,
              commit,
              (name) => name in KNOWN_NONCONFORMANCE,
            );
            const ledgered = names.filter(
              (name) => name in KNOWN_NONCONFORMANCE,
            );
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
          },
        );
      });

      it.runIf(engine.recordsTraces)(
        "records every entry point used inside its own transaction as a behaviour of the spec",
        async () => {
          const recordings: Recorded<readonly TracedCall[]>[] = [];
          for (const transactions of chunk(names, TRANSACTION_SLOTS.length)) {
            recordings.push(await recordLiveUse(engine, variant, transactions));
          }
          expect(recordings.flatMap(({ trace }) => trace.faults)).toEqual([]);
          expect(
            recordings.flatMap(({ trace }) => nonconformance(trace)),
          ).toEqual([]);
          // The recorder attributes a statement to a call wherever the driver
          // log does: a refused call's silence is not an attribution it missed.
          expect(
            recordings
              .flatMap(({ result }) => result)
              .filter((call) => call.sent === 0)
              .map((call) => call.name),
          ).toEqual(
            names.filter(
              (name) => silentWhenLive(name, variant, engine) !== undefined,
            ),
          );
        },
      );
    },
  );
}

describeCapturedSurface(SQLITE);
describe.runIf(ON_SERVER_POSTGRES)(
  "captured surface on server PostgreSQL",
  () => {
    describeCapturedSurface(POSTGRES);
  },
);

// ---------------------------------------------------------------------------
// Reuse design: a recorded transaction's view refuses once it ended
// ---------------------------------------------------------------------------

const COMMAND_CONTEXT = {
  session: "transaction",
  coordination: "none",
} as const;

function nodeCreateCommand(id: string): GraphCommand {
  return {
    kind: "node.create",
    plan: {
      entity: "node",
      params: { graphId: GRAPH_ID, kind: "Page", id, props: { key: id } },
      idGenerated: false,
      mode: { kind: "ordinary" },
      claims: [],
      projections: [],
    },
  };
}

/**
 * What a recorded transaction backend's callback can keep of its view: the
 * view itself (its `execute` called on it), the view's `execute` closure
 * taken off it, a write member bound to the view's state taken off the
 * overlay, and a write member called on the overlay.
 */
function captureViewHandles(overlay: TransactionBackend): Surface {
  const view = overlay.commands;
  const detachedExecute = view.execute;
  const boundInsertNode = requireDefined(overlay.insertNode);
  return {
    entryPoints: [
      {
        name: "view.execute",
        invoke: (marker) =>
          view.execute(nodeCreateCommand(marker), COMMAND_CONTEXT),
      },
      {
        name: "the view's execute closure",
        invoke: (marker) =>
          detachedExecute(nodeCreateCommand(marker), COMMAND_CONTEXT),
      },
      {
        name: "a bound view member (insertNode)",
        invoke: (marker) =>
          boundInsertNode({
            graphId: GRAPH_ID,
            kind: "Page",
            id: marker,
            props: { key: marker },
          }),
      },
      {
        name: "an overlay write member (overlay.updateNode)",
        invoke: (marker) =>
          overlay.updateNode({
            graphId: GRAPH_ID,
            kind: "Page",
            id: SEEDED_NODE.Page,
            props: { key: marker },
          }),
      },
    ],
    inert: [],
  };
}

const LIVE_VIEW_MARKER = "live-view";

const CAPTURE_SEALED = describeOutcome(
  new ConfigurationError(
    "Recorded-time capture session is sealed: it cannot admit more graph work.",
  ),
);
const DOOMED = describeOutcome(new TransactionDoomedError());

/**
 * How each captured handle is refused, in the order they are called. Every
 * refusal comes before any statement; which typed error the caller meets is
 * whichever seal answers first, exactly as on the per-write path. After a
 * commit, the recorded capture session (sealed at commit) refuses every
 * write before the transaction gate is reached. After a rollback, the gate
 * refuses the first call as closed, and every later call on that ended
 * transaction as doomed.
 */
function viewRefusals(commit: boolean): Readonly<{
  idle: readonly string[];
  foreign: readonly string[];
}> {
  const handles = 4;
  if (commit) {
    const sealed = Array.from({ length: handles }, () => CAPTURE_SEALED);
    return { idle: sealed, foreign: sealed };
  }
  const doomed = Array.from({ length: handles }, () => DOOMED);
  return { idle: [REFUSED, ...doomed.slice(1)], foreign: doomed };
}

/** Awaits transaction 1's end: its commit, or the rollback its body threw for. */
async function awaitEnding(
  ended: Promise<unknown>,
  commit: boolean,
): Promise<void> {
  if (commit) await ended;
  else await expect(ended).rejects.toBeInstanceOf(BodyRollback);
}

function describeCapturedView(engine: Engine): void {
  describe.each(ENDINGS)(
    `SurfaceLifetime conformance (${engine.label}, a recorded transaction's view after transaction 1 $ending)`,
    ({ commit }) => {
      it("refuses the captured view, its execute closure, a bound view member and an overlay write member, idle and inside transaction 2, sending nothing", async () => {
        const opened = await engine.open();
        try {
          const [store] = await createStoreWithSchema(graph, opened.backend, {
            history: true,
          });
          await store.nodes.Page.create(
            { key: SEEDED_NODE.Page },
            { id: SEEDED_NODE.Page },
          );
          const recorded = createRecordedBackend(
            opened.backend,
            undefined,
            GRAPH_ID,
          );
          const log = opened.startLog();
          try {
            const captured: Surface[] = [];
            const live: Observed[] = [];
            const ended = recorded.transaction(async (overlay) => {
              const handles = captureViewHandles(overlay);
              captured.push(handles);
              for (const [index, entryPoint] of handles.entryPoints.entries()) {
                live.push(
                  await observe(
                    log,
                    entryPoint,
                    `${LIVE_VIEW_MARKER}-${index}`,
                  ),
                );
              }
              if (!commit) throw new BodyRollback();
            });
            await awaitEnding(ended, commit);
            const surface = mergeSurfaces(captured);
            const names = surface.entryPoints.map(
              (entryPoint) => entryPoint.name,
            );
            const idle = await observeEach(log, surface, "view-idle");
            const foreign = await recorded.transaction(async (overlay) => {
              const own = (id: string) =>
                requireDefined(overlay.insertNode)({
                  graphId: GRAPH_ID,
                  kind: "Page",
                  id,
                  props: { key: id },
                });
              await own(OWN_SECOND);
              const calls = await observeEach(log, surface, "view-foreign");
              await own(OWN_LAST);
              return calls;
            });
            const rows = await opened.readRows();

            // While transaction 1 was open each handle acted, and reached the
            // driver: the refusals below are of handles that work.
            expect(live.map((one) => [one.name, one.outcome])).toEqual(
              names.map((name) => [name, RETURNED]),
            );
            expect(live.filter((one) => one.end === one.start)).toEqual([]);
            const expected = viewRefusals(commit);
            expect(idle.map((one) => verdictOf(one))).toEqual(
              names.map((name, index) => ({
                name,
                outcome: requireDefined(expected.idle[index]),
                sent: 0,
              })),
            );
            expect(foreign.map((one) => verdictOf(one))).toEqual(
              names.map((name, index) => ({
                name,
                outcome: requireDefined(expected.foreign[index]),
                sent: 0,
              })),
            );
            expect(rowsCarrying(rows, STALE_MARKER)).toEqual([]);
            expect(rowsCarrying(rows, OWN_SECOND)).not.toEqual([]);
            expect(rowsCarrying(rows, OWN_LAST)).not.toEqual([]);
            expect(rowsCarrying(rows, LIVE_VIEW_MARKER).length > 0).toBe(
              commit,
            );
          } finally {
            log.detach();
          }
        } finally {
          await opened.close();
        }
      });
    },
  );
}

describeCapturedView(SQLITE);
describe.runIf(ON_SERVER_POSTGRES)("captured view on server PostgreSQL", () => {
  describeCapturedView(POSTGRES);
});

// ---------------------------------------------------------------------------
// Reuse design: no property path reaches a surface
// ---------------------------------------------------------------------------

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
    const { view, fromBackend, fromStore } =
      await reachabilityFromLiveTransactions();
    // The object under test is a view: a frozen, branded recorded port built
    // over a store's bundled base.
    expect(view).toEqual({ registered: true, trusted: true, frozen: true });
    expect(fromBackend.leaks).toEqual([]);
    expect(fromStore.leaks).toEqual([]);
    expect(fromBackend.visited).toBeGreaterThan(1);
    expect(fromStore.visited).toBeGreaterThan(1);
  });
});

// ---------------------------------------------------------------------------
// Reuse design: two transactions interleaved on two connections, one store
// ---------------------------------------------------------------------------

describe.runIf(ON_SERVER_POSTGRES)(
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
      // Through one Store, then through one recorded transaction backend
      // (with its own surface slot) holding each transaction's view: see
      // runInterleavedTransactions for the interleaving, and
      // interleavingDepartures for everything that must hold of it.
      const run = await runInterleavedTransactions(
        requireDefined(pool),
        "interleaved",
      );
      expect(interleavingDepartures(run)).toEqual([]);
    });
  },
);

describe("SurfaceLifetime trace recorder", () => {
  const variant = requireDefined(VARIANTS[0]);

  /** Stands in for an object that still reaches the driver after its transaction ended. */
  async function recordReachingTheDriver(insideSecondTransaction: boolean) {
    const { trace } = await withRecording(
      SQLITE,
      variant,
      async (recording) => {
        const view = await endTransactionAfter(recording, true, () =>
          recording.trace.capture(),
        );
        const reach = () =>
          recording.trace.call(view, "object", () =>
            requireDefined(recording.opened.sqliteDatabase)
              .prepare("SELECT 1")
              .get(),
          );
        await (insideSecondTransaction ?
          runSecondTransaction(recording, reach)
        : reach());
      },
    );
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
