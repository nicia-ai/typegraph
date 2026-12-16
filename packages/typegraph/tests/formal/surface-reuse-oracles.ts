/**
 * The oracles of the surface reuse design (specs/SurfaceLifetime.tla,
 * SurfaceLifetime.cfg): what decides that no property path leads from an
 * object user code holds to a surface, and that two transactions interleaved
 * on two pooled connections each act on their own connection only.
 *
 * They live here, not in a suite, so the conformance suite and the mutant
 * suite (surface-lifetime-mutants.test.ts) run the same decision: the mutant
 * suite shows each oracle failing on a mutant of the design, which is what
 * makes the conformance suite's passing result evidence.
 */
import { createLocalSqliteBackend } from "@nicia-ai/typegraph/adapters/drizzle/sqlite/local";
import { drizzle as drizzleNodePostgres } from "drizzle-orm/node-postgres";
import { Client as PgClient, type Pool } from "pg";
import { z } from "zod";

import {
  createStoreWithSchema,
  defineGraph,
  defineNode,
  type NodeId,
} from "../../src";
import {
  isBundledSurface,
  isTrustedBundledCommandPort,
} from "../../src/backend/bundled-member-trust";
import { createPostgresBackend } from "../../src/backend/drizzle/postgres";
import { nativeTransactionRegistry } from "../../src/backend/native-transaction-registry";
import type { TransactionBackend } from "../../src/backend/types";
import { createRecordedBackend } from "../../src/store/recorded-capture";
import {
  executeRecordedCommand,
  RECORDED_WRITE_MEMBER_FUNCTIONS,
  recordedCommandSession,
} from "../../src/store/recorded-capture/write-touch";
import { requireDefined } from "../../src/utils/presence";

const Page = defineNode("Page", { schema: z.object({ key: z.string() }) });

/** The graph the oracles' own stores are built over. */
export const reuseGraph = defineGraph({
  id: "formal_surface_reuse",
  nodes: { Page: { type: Page } },
  edges: {},
});

function isRecord(value: unknown): value is Record<PropertyKey, unknown> {
  return (
    (typeof value === "object" && value !== null) || typeof value === "function"
  );
}

// ---------------------------------------------------------------------------
// No property path reaches a surface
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
 * Maps and Sets. A closure's captured environment is not a property and is
 * not walked.
 */
export function pathsToSurfaces(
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

export type Reachability = Readonly<{
  /** What the recorded transaction backend handed out as its command port. */
  view: Readonly<{ registered: boolean; trusted: boolean; frozen: boolean }>;
  fromBackend: ReturnType<typeof pathsToSurfaces>;
  fromStore: ReturnType<typeof pathsToSurfaces>;
}>;

/**
 * Walks, while each transaction is open, from a recorded transaction
 * backend's view and the backend itself, and from a history store's
 * transaction context, `tx.backend` and its collections.
 */
export async function reachabilityFromLiveTransactions(): Promise<Reachability> {
  const { backend } = createLocalSqliteBackend();
  try {
    const [store] = await createStoreWithSchema(reuseGraph, backend, {
      history: true,
    });
    const recorded = createRecordedBackend(backend, undefined, reuseGraph.id);
    const { view, fromBackend } = await recorded.transaction((overlay) => {
      const commands = overlay.commands;
      return Promise.resolve({
        view: {
          registered:
            nativeTransactionRegistry.transactionSurfaceViews.has(commands),
          trusted: isTrustedBundledCommandPort(commands),
          frozen: Object.isFrozen(commands),
        },
        fromBackend: pathsToSurfaces({ view: commands, overlay }),
      });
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
    return { view, fromBackend, fromStore };
  } finally {
    await backend.close();
  }
}

// ---------------------------------------------------------------------------
// Two transactions interleaved on two pooled connections
// ---------------------------------------------------------------------------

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

/** A Page id the interleave chose itself, typed for the collection API. */
function pageId(id: string): NodeId<typeof Page> {
  return id as NodeId<typeof Page>;
}

/** The connections that ran statements carrying `marker`. */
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

const LEGS = ["store", "backend"] as const;

/** What one interleaved run did, as the driver and the database show it. */
export type Interleaving = Readonly<{
  prefix: string;
  /** The command ports the two recorded-backend transactions held. */
  views: readonly object[];
  statements: readonly PooledStatement[];
  /** Each committed node's `key`, by id. */
  keys: Readonly<Record<string, string | undefined>>;
  /** The distinct node ids the recorded relation holds for this run. */
  recordedIds: readonly string[];
}>;

function legMarker(prefix: string, which: "first" | "second", leg: string) {
  return `${prefix}-${which}-${leg}`;
}

/**
 * Runs two transactions interleaved on two pooled connections of `pool`,
 * twice: through one history Store, and through one recorded transaction
 * backend (its own surface slot, separate from the Store's) holding each
 * transaction's view and writing through its members. History serializes
 * writers of one graph on an advisory lock taken at the first write, so in
 * each leg the second transaction reads while the first is open and holds
 * that lock, and its writes wait for the first to commit; the first never
 * waits on a write of the second. Every id and key carries `prefix`.
 */
export async function runInterleavedTransactions(
  pool: Pool,
  prefix: string,
): Promise<Interleaving> {
  const backend = createPostgresBackend(drizzleNodePostgres(pool), {
    vector: false,
  });
  const [store] = await createStoreWithSchema(reuseGraph, backend, {
    history: true,
  });
  const recorded = createRecordedBackend(backend, undefined, reuseGraph.id);
  const first = (leg: string) => legMarker(prefix, "first", leg);
  const second = (leg: string) => legMarker(prefix, "second", leg);
  const tap = tapPooledConnections();
  const views: object[] = [];
  try {
    const firstWrote = barrier();
    const secondRead = barrier();
    await Promise.all([
      store.transaction(async (tx) => {
        await tx.nodes.Page.create(
          { key: first("store") },
          { id: first("store") },
        );
        firstWrote.reach();
        await secondRead.reached;
        await tx.nodes.Page.update(pageId(first("store")), {
          key: `${first("store")}-updated`,
        });
      }),
      store.transaction(async (tx) => {
        await firstWrote.reached;
        await tx.nodes.Page.count();
        secondRead.reach();
        await tx.nodes.Page.create(
          { key: second("store") },
          { id: second("store") },
        );
        await tx.nodes.Page.update(pageId(second("store")), {
          key: `${second("store")}-updated`,
        });
      }),
    ]);

    const backendFirstWrote = barrier();
    const backendSecondOpen = barrier();
    const writeThrough =
      (id: string, before: Promise<void>, after: () => void) =>
      async (overlay: TransactionBackend): Promise<void> => {
        views.push(overlay.commands);
        await before;
        await overlay.insertNode({
          graphId: reuseGraph.id,
          kind: "Page",
          id,
          props: { key: id },
        });
        after();
      };
    await Promise.all([
      recorded.transaction(
        writeThrough(first("backend"), backendSecondOpen.reached, () => {
          backendFirstWrote.reach();
        }),
      ),
      recorded.transaction(async (overlay) => {
        backendSecondOpen.reach();
        await writeThrough(second("backend"), backendFirstWrote.reached, () => {
          /* last write */
        })(overlay);
      }),
    ]);
  } finally {
    tap.detach();
  }

  const ids = LEGS.flatMap((leg) => [first(leg), second(leg)]);
  const keys: Record<string, string | undefined> = Object.fromEntries(
    await Promise.all(
      ids.map(async (id) => {
        const node = await store.nodes.Page.getById(pageId(id));
        return [id, node?.key] as const;
      }),
    ),
  );
  const recordedRows = await pool.query<{ id: string }>(
    "SELECT id FROM typegraph_recorded_nodes WHERE id LIKE $1",
    [`${prefix}-%`],
  );
  return {
    prefix,
    views,
    statements: tap.statements,
    keys,
    recordedIds: [
      ...new Set(recordedRows.rows.map((row) => row.id)),
    ].toSorted(),
  };
}

/**
 * Every way `run` departs from the design, empty when it conforms: the two
 * recorded-backend transactions held two distinct registry views; in each
 * leg, every statement carrying a transaction's marker (its history capture
 * included) ran on that transaction's one connection, and the two
 * connections differ; every node committed with its last write, and with its
 * recorded row.
 */
export function interleavingDepartures(run: Interleaving): readonly string[] {
  const departures: string[] = [];
  if (run.views.length !== 2) {
    departures.push(`held ${run.views.length} views, not 2`);
  }
  if (run.views[0] === run.views[1]) {
    departures.push("both transactions held the same view");
  }
  for (const [index, view] of run.views.entries()) {
    if (!nativeTransactionRegistry.transactionSurfaceViews.has(view)) {
      departures.push(`view ${index} is not a registry view`);
    }
  }
  for (const leg of LEGS) {
    const markers = [
      legMarker(run.prefix, "first", leg),
      legMarker(run.prefix, "second", leg),
    ];
    const connections = markers.map((marker) =>
      connectionsCarrying(run.statements, marker),
    );
    for (const [index, marker] of markers.entries()) {
      const size = requireDefined(connections[index]).size;
      if (size !== 1) departures.push(`${marker} ran on ${size} connections`);
    }
    const [[firstConnection], [secondConnection]] = connections.map((found) => [
      ...found,
    ]) as [object[], object[]];
    if (firstConnection === secondConnection) {
      departures.push(`${leg}: both transactions ran on one connection`);
    }
  }
  for (const leg of LEGS) {
    for (const which of ["first", "second"] as const) {
      const id = legMarker(run.prefix, which, leg);
      const expected = leg === "store" ? `${id}-updated` : id;
      if (run.keys[id] !== expected) {
        departures.push(`${id} committed key ${String(run.keys[id])}`);
      }
    }
  }
  const expectedRecorded = LEGS.flatMap((leg) => [
    legMarker(run.prefix, "first", leg),
    legMarker(run.prefix, "second", leg),
  ]).toSorted();
  if (run.recordedIds.join(",") !== expectedRecorded.join(",")) {
    departures.push(`recorded rows ${run.recordedIds.join(", ")}`);
  }
  return departures;
}
