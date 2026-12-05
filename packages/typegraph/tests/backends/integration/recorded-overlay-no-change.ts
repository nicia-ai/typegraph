/**
 * A write that changed nothing is judged the same on a history store as on a
 * plain one.
 *
 * A history store installs the recorded-capture overlay over every write
 * member of its transaction backend. A member call that matches no row carries
 * the adapter's no-change receipt, and the receipt is consumable only through
 * the native member or a wrapper registered as admitting it. A wrapper the
 * overlay did not register leaves the receipt unclaimed, so the write gateway
 * charges the miss as an effect and dooms the transaction: an import row whose
 * target moved fails the whole import, and a caught update refusal fails the
 * caller's commit.
 *
 * Each case lies about one row's planning read through a decorated
 * transaction backend, so the write's predicate (the version, or the validity
 * lower bound) matches nothing, or so a create's existence read misses a row
 * the engine then refuses as a duplicate key. Each runs once on a plain store
 * and once on a history store.
 *
 * REVERT CHECK: registering any of the overlay's `updateNode` or `updateEdge`
 * wrappers (`src/store/recorded-capture/write-touch.ts`) against a member other
 * than the one it calls fails the history half of the matching case, with the
 * import rejected by `DatabaseOperationError: Update node failed: no row
 * returned` (or its edge counterpart) and the caller's commit doomed. The
 * batch insert wrappers likewise fail the history half of the duplicate-key
 * cases on SQLite.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  asEdgeId,
  createStoreWithSchema,
  defineEdge,
  defineGraph,
  defineNode,
  type GraphBackend,
} from "../../../src";
import { deriveBackend } from "../../../src/backend/derive-backend";
import {
  type EdgeRow,
  type NodeRow,
  type TransactionBackend,
} from "../../../src/backend/types";
import { FORMAT_VERSION, importGraph } from "../../../src/interchange";
import { type IntegrationTestContext } from "./test-context";

const OverlayPerson = defineNode("OverlayPerson", {
  schema: z.object({ name: z.string() }),
});

const overlayKnows = defineEdge("overlayKnows", {
  schema: z.object({ note: z.string() }),
});

function buildGraph(id: string) {
  return defineGraph({
    id,
    nodes: { OverlayPerson: { type: OverlayPerson } },
    edges: {
      overlayKnows: {
        type: overlayKnows,
        from: [OverlayPerson],
        to: [OverlayPerson],
      },
    },
  });
}

let graphIdCounter = 0;
function nextGraphId(): string {
  graphIdCounter += 1;
  return `recorded_overlay_no_change_${graphIdCounter}`;
}

const STALE_ID = "stale";
/** A stored row every existence read inside a write transaction misses. */
const HIDDEN_ID = "hidden";
const SIBLING_ID = "sibling";
const ENDPOINT_IDS = ["left", "right"] as const;
/** The version a stale node read reports: never the one stored. */
const STALE_VERSION_OFFSET = 1000;
/** The validity lower bound a stale edge read reports: never the one stored. */
const STALE_VALID_FROM = "2000-01-01T00:00:00.000Z";

const HISTORY_ARMS = [
  { name: "a plain store", history: false },
  { name: "a history store", history: true },
] as const;

type StaleRead = "node" | "edge" | "hidden";

function staleNodes(rows: readonly NodeRow[]): readonly NodeRow[] {
  return rows.map((row) => staleNode(row));
}

function staleEdges(rows: readonly EdgeRow[]): readonly EdgeRow[] {
  return rows.map((row) => staleEdge(row));
}

function staleNode(row: NodeRow): NodeRow {
  return row.id === STALE_ID ?
      { ...row, version: row.version + STALE_VERSION_OFFSET }
    : row;
}

function staleEdge(row: EdgeRow): EdgeRow {
  return row.id === STALE_ID ? { ...row, valid_from: STALE_VALID_FROM } : row;
}

function visible<Row extends Readonly<{ id: string }>>(
  rows: readonly Row[],
): readonly Row[] {
  return rows.filter((row) => row.id !== HIDDEN_ID);
}

/**
 * Every node and edge read misses the {@link HIDDEN_ID} rows, so a create of
 * that id finds no row and reaches the engine's duplicate key.
 */
function hidingReads(target: TransactionBackend): TransactionBackend {
  const getNodes = target.getNodes;
  const getEdges = target.getEdges;
  return deriveBackend(target, {
    getNode: async (graphId: string, kind: string, id: string) =>
      id === HIDDEN_ID ? undefined : target.getNode(graphId, kind, id),
    lockNodes: async (...args: Parameters<TransactionBackend["lockNodes"]>) =>
      visible(await target.lockNodes(...args)),
    getEdge: async (graphId: string, id: string) =>
      id === HIDDEN_ID ? undefined : target.getEdge(graphId, id),
    ...(getNodes === undefined ?
      {}
    : {
        getNodes: async (
          graphId: string,
          kind: string,
          ids: readonly string[],
        ) => visible(await getNodes(graphId, kind, ids)),
      }),
    ...(getEdges === undefined ?
      {}
    : {
        getEdges: async (graphId: string, ids: readonly string[]) =>
          visible(await getEdges(graphId, ids)),
      }),
  } as never);
}

/**
 * Inside a write transaction, every read of the {@link STALE_ID} row of
 * `stale`'s entity reports a component the stored row does not hold, so the
 * write planned from it matches nothing however often it re-reads; for
 * `"hidden"`, {@link hidingReads}.
 */
function backendWithStaleReads(
  backend: GraphBackend,
  stale: StaleRead,
): GraphBackend {
  function decorated(target: TransactionBackend): TransactionBackend {
    if (stale === "hidden") return hidingReads(target);
    if (stale === "node") {
      const getNodes = target.getNodes;
      return deriveBackend(target, {
        getNode: async (graphId: string, kind: string, id: string) => {
          const row = await target.getNode(graphId, kind, id);
          return row === undefined ? undefined : staleNode(row);
        },
        lockNodes: async (
          ...args: Parameters<TransactionBackend["lockNodes"]>
        ) => staleNodes(await target.lockNodes(...args)),
        ...(getNodes === undefined ?
          {}
        : {
            getNodes: async (
              graphId: string,
              kind: string,
              ids: readonly string[],
            ) => staleNodes(await getNodes(graphId, kind, ids)),
          }),
      } as never);
    }
    const getEdges = target.getEdges;
    return deriveBackend(target, {
      getEdge: async (graphId: string, id: string) => {
        const row = await target.getEdge(graphId, id);
        return row === undefined ? undefined : staleEdge(row);
      },
      ...(getEdges === undefined ?
        {}
      : {
          getEdges: async (graphId: string, ids: readonly string[]) =>
            staleEdges(await getEdges(graphId, ids)),
        }),
    } as never);
  }
  return deriveBackend(backend, {
    transaction: (fn, options) =>
      backend.transaction((tx) => fn(decorated(tx)), options),
  });
}

async function seededStore(
  context: IntegrationTestContext,
  stale: StaleRead,
  history: boolean,
) {
  const graph = buildGraph(nextGraphId());
  const [seed] = await createStoreWithSchema(graph, context.getBackend());
  const [left, right] = ENDPOINT_IDS;
  for (const id of [...ENDPOINT_IDS, STALE_ID, HIDDEN_ID]) {
    await seed.nodes.OverlayPerson.create({ name: "before" }, { id });
  }
  for (const id of [STALE_ID, HIDDEN_ID]) {
    await seed.edges.overlayKnows.create(
      { kind: "OverlayPerson", id: left },
      { kind: "OverlayPerson", id: right },
      { note: "before" },
      { id, validFrom: "2010-01-01T00:00:00.000Z" },
    );
  }
  const [store] = await createStoreWithSchema(
    graph,
    backendWithStaleReads(context.getBackend(), stale),
    history ? { history: true } : undefined,
  );
  return store;
}

type OverlayStore = Awaited<ReturnType<typeof seededStore>>;
type OverlayTransaction = Parameters<
  Parameters<OverlayStore["transaction"]>[0]
>[0];

const LEFT = { kind: "OverlayPerson", id: ENDPOINT_IDS[0] } as const;
const RIGHT = { kind: "OverlayPerson", id: ENDPOINT_IDS[1] } as const;

/** Batch creates naming a fresh id and the {@link HIDDEN_ID} one. */
const DUPLICATE_KEY_CASES: readonly Readonly<{
  name: string;
  write: (tx: OverlayTransaction) => Promise<unknown>;
}>[] = [
  {
    name: "node bulkCreate",
    write: (tx) =>
      tx.nodes.OverlayPerson.bulkCreate([
        { props: { name: "fresh" }, id: "fresh" },
        { props: { name: "after" }, id: HIDDEN_ID },
      ]),
  },
  {
    name: "node bulkInsert",
    write: (tx) =>
      tx.nodes.OverlayPerson.bulkInsert([
        { props: { name: "fresh" }, id: "fresh" },
        { props: { name: "after" }, id: HIDDEN_ID },
      ]),
  },
  {
    name: "edge bulkCreate",
    write: (tx) =>
      tx.edges.overlayKnows.bulkCreate([
        { from: LEFT, to: RIGHT, props: { note: "fresh" }, id: "fresh" },
        { from: LEFT, to: RIGHT, props: { note: "after" }, id: HIDDEN_ID },
      ]),
  },
  {
    name: "edge bulkInsert",
    write: (tx) =>
      tx.edges.overlayKnows.bulkInsert([
        { from: LEFT, to: RIGHT, props: { note: "fresh" }, id: "fresh" },
        { from: LEFT, to: RIGHT, props: { note: "after" }, id: HIDDEN_ID },
      ]),
  },
];

async function nodeName(
  store: OverlayStore,
  id: string,
): Promise<string | undefined> {
  const node = await store.nodes.OverlayPerson.getById(id as never);
  return node?.name;
}

async function edgeNote(
  store: OverlayStore,
  id: string,
): Promise<string | undefined> {
  const edge = await store.edges.overlayKnows.getById(asEdgeId(id));
  return edge?.note;
}

function settled(write: Promise<unknown>): Promise<string> {
  return write.then(
    () => "committed",
    (error: unknown) =>
      error instanceof Error ?
        `${error.name}: ${error.message}`
      : String(error),
  );
}

function importOutcome(
  store: OverlayStore,
  document: Parameters<typeof importGraph>[1],
) {
  return importGraph(store, document, {
    onConflict: "update",
    onUnknownProperty: "error",
  }).then(
    (result) => ({
      errors: result.errors.map((entry) => ({
        id: entry.id,
        code: entry.error.split(":")[0] ?? entry.error,
      })),
      nodesCreated: result.nodes.created,
      edgesCreated: result.edges.created,
    }),
    (error: unknown) => ({
      rejected:
        error instanceof Error ?
          `${error.name}: ${error.message}`
        : String(error),
    }),
  );
}

export function registerRecordedOverlayNoChangeIntegrationTests(
  context: IntegrationTestContext,
): void {
  describe("a write that changed nothing, through the recorded overlay", () => {
    describe.each(HISTORY_ARMS)("on $name", ({ history }) => {
      it("an import row whose node moved is refused per row and the rest of the import lands", async () => {
        const store = await seededStore(context, "node", history);

        const outcome = await importOutcome(store, {
          formatVersion: FORMAT_VERSION,
          exportedAt: new Date().toISOString(),
          source: { type: "external", description: "recorded overlay" },
          nodes: [
            {
              kind: "OverlayPerson",
              id: STALE_ID,
              properties: { name: "after" },
            },
            {
              kind: "OverlayPerson",
              id: SIBLING_ID,
              properties: { name: "sibling" },
            },
          ],
          edges: [],
        });

        expect({
          outcome,
          stale: await nodeName(store, STALE_ID),
          sibling: await nodeName(store, SIBLING_ID),
        }).toEqual({
          outcome: {
            errors: [
              { id: STALE_ID, code: "INTERCHANGE_NODE_UPDATE_TARGET_CHANGED" },
            ],
            nodesCreated: 1,
            edgesCreated: 0,
          },
          stale: "before",
          sibling: "sibling",
        });
      });

      it("an import row whose edge moved is refused per row and the rest of the import lands", async () => {
        const store = await seededStore(context, "edge", history);
        const [left, right] = ENDPOINT_IDS;

        const outcome = await importOutcome(store, {
          formatVersion: FORMAT_VERSION,
          exportedAt: new Date().toISOString(),
          source: { type: "external", description: "recorded overlay" },
          nodes: [],
          edges: [
            {
              kind: "overlayKnows",
              id: STALE_ID,
              from: { kind: "OverlayPerson", id: left },
              to: { kind: "OverlayPerson", id: right },
              properties: { note: "after" },
              validFrom: STALE_VALID_FROM,
            },
            {
              kind: "overlayKnows",
              id: SIBLING_ID,
              from: { kind: "OverlayPerson", id: right },
              to: { kind: "OverlayPerson", id: left },
              properties: { note: "sibling" },
            },
          ],
        });

        expect({
          outcome,
          stale: await edgeNote(store, STALE_ID),
          sibling: await edgeNote(store, SIBLING_ID),
        }).toEqual({
          outcome: {
            errors: [{ id: STALE_ID, code: "INTERCHANGE_EDGE_KIND_CONFLICT" }],
            nodesCreated: 0,
            edgesCreated: 1,
          },
          stale: "before",
          sibling: "sibling",
        });
      });

      it("a caught node update that matched no row leaves the caller's transaction committable", async () => {
        const store = await seededStore(context, "node", history);
        const caught: { refusal?: string } = {};

        const commit = await settled(
          store.transaction(async (tx) => {
            caught.refusal = await settled(
              tx.nodes.OverlayPerson.update(STALE_ID as never, {
                name: "after",
              }),
            );
            await tx.nodes.OverlayPerson.create(
              { name: "sibling" },
              { id: SIBLING_ID },
            );
          }),
        );

        expect({
          refused: caught.refusal !== "committed",
          commit,
          stale: await nodeName(store, STALE_ID),
          sibling: await nodeName(store, SIBLING_ID),
        }).toEqual({
          refused: true,
          commit: "committed",
          stale: "before",
          sibling: "sibling",
        });
      });

      it.each(DUPLICATE_KEY_CASES)(
        "a caught $name refused by the engine's duplicate key is judged by the engine",
        async ({ write }) => {
          const store = await seededStore(context, "hidden", history);
          const caught: { refusal?: string } = {};

          const commit = await settled(
            store.transaction(async (tx) => {
              caught.refusal = await settled(write(tx));
              await tx.nodes.OverlayPerson.create(
                { name: "sibling" },
                { id: SIBLING_ID },
              );
            }),
          );

          // SQLite refuses the statement and keeps the transaction; a
          // PostgreSQL duplicate key aborts it, which dooms it on either store.
          const aborts = context.getBackend().dialect === "postgres";
          expect({
            refusal: caught.refusal?.split(":")[0],
            commit: commit.split(":")[0],
            hiddenNode: await nodeName(store, HIDDEN_ID),
            hiddenEdge: await edgeNote(store, HIDDEN_ID),
            sibling: await nodeName(store, SIBLING_ID),
          }).toEqual({
            refusal: "ValidationError",
            commit: aborts ? "TransactionDoomedError" : "committed",
            hiddenNode: "before",
            hiddenEdge: "before",
            sibling: aborts ? undefined : "sibling",
          });
        },
      );
    });
  });
}
