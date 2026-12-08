/**
 * Batch-point readers dispatch through the keyed source they receive (B1b-O4).
 *
 * With a present verdict, each reader issues its batch/set statement once and
 * zero point/kind fallbacks. With an absent verdict, each dispatches one
 * fallback statement per distinct id or endpoint through the source. In both
 * modes the rows match a read on the plain operation, on SQLite and PGlite.
 */
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";

import {
  createStoreWithSchema,
  defineEdge,
  defineGraph,
  defineNode,
} from "../src";
import {
  batchPointReadVerdict,
  endpointSetReadVerdict,
} from "../src/backend/capabilities/resolve";
import { projectBackendWithout } from "../src/backend/derive-backend";
import { createLocalPgliteBackend } from "../src/backend/postgres/pglite";
import { createLocalSqliteBackend } from "../src/backend/sqlite/local";
import { type Operation, withOverrides } from "../src/backend/statements";
import type { EdgeRow, GraphBackend } from "../src/backend/types";
import {
  findEdgeRowsByEndpoints,
  getEdgeRowsByIds,
} from "../src/store/edge-fetch";
import { getNodeRowsByIds } from "../src/store/node-fetch";
import {
  enterOperation,
  openTransactionSession,
} from "../src/store/operation-scope";
import { compareCodePoints } from "../src/utils/compare";

const GRAPH_ID = "batch_point_read_source";

const Person = defineNode("Person", {
  schema: z.object({ name: z.string() }),
});

const knows = defineEdge("knows", {
  schema: z.object({ weight: z.number() }),
});

const graph = defineGraph({
  id: GRAPH_ID,
  nodes: { Person: { type: Person } },
  edges: {
    knows: { type: knows, from: [Person], to: [Person] },
  },
});

const closers: (() => Promise<void>)[] = [];

afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()));
});

function sqliteBackend(): GraphBackend {
  const { backend } = createLocalSqliteBackend();
  closers.push(() => backend.close());
  return backend;
}

async function pgliteBackend(): Promise<GraphBackend> {
  const { backend } = await createLocalPgliteBackend();
  closers.push(() => backend.close());
  return backend;
}

async function withOperation<T>(
  backend: GraphBackend,
  body: (operation: Operation) => Promise<T>,
): Promise<T> {
  return backend.transaction((transaction) =>
    body(enterOperation(openTransactionSession(transaction, "adopted"))),
  );
}

function sortedEdgeRows(rows: readonly EdgeRow[]): readonly EdgeRow[] {
  return rows.toSorted((left, right) => compareCodePoints(left.id, right.id));
}

const DIALECTS: readonly (readonly [
  string,
  () => GraphBackend | Promise<GraphBackend>,
])[] = [
  ["SQLite", sqliteBackend],
  ["PGlite", pgliteBackend],
];

describe.each(DIALECTS)(
  "batch-point read source routing on %s",
  (_name, open) => {
    it("getNodeRowsByIds uses one batch call when present and one getNode per distinct id when absent", async () => {
      const backend = await open();
      const [store] = await createStoreWithSchema(graph, backend);
      const alice = await store.nodes.Person.create(
        { name: "Alice" },
        { id: "a" },
      );
      const bob = await store.nodes.Person.create({ name: "Bob" }, { id: "b" });
      const ids = [alice.id, bob.id, alice.id, "missing"];

      const presentVerdict = batchPointReadVerdict(backend);
      expect(presentVerdict.extras.getNodes.present).toBe(true);
      const absentVerdict = batchPointReadVerdict(
        projectBackendWithout(backend, ["getNodes"]),
      );
      expect(absentVerdict.extras.getNodes.present).toBe(false);

      await withOperation(backend, async (operation) => {
        const expected = await getNodeRowsByIds(
          operation,
          presentVerdict,
          GRAPH_ID,
          Person.kind,
          ids,
        );
        expect([...expected.keys()].toSorted()).toEqual(["a", "b"]);

        const presentCalls = { getNodes: 0, getNode: 0 };
        const presentOverlay = withOverrides(
          operation,
          {
            getNodes: (next, graphId, kind, batchIds) => {
              presentCalls.getNodes += 1;
              return next(graphId, kind, batchIds);
            },
            getNode: (next, graphId, kind, id) => {
              presentCalls.getNode += 1;
              return next(graphId, kind, id);
            },
          },
          "restate",
        );
        const presentRows = await getNodeRowsByIds(
          presentOverlay,
          presentVerdict,
          GRAPH_ID,
          Person.kind,
          ids,
        );
        expect(presentCalls).toEqual({ getNodes: 1, getNode: 0 });
        expect(presentRows).toEqual(expected);

        const absentCalls = { getNodes: 0, getNode: 0 };
        const absentOverlay = withOverrides(
          operation,
          {
            getNodes: (next, graphId, kind, batchIds) => {
              absentCalls.getNodes += 1;
              return next(graphId, kind, batchIds);
            },
            getNode: (next, graphId, kind, id) => {
              absentCalls.getNode += 1;
              return next(graphId, kind, id);
            },
          },
          "restate",
        );
        const absentRows = await getNodeRowsByIds(
          absentOverlay,
          absentVerdict,
          GRAPH_ID,
          Person.kind,
          ids,
        );
        expect(absentCalls).toEqual({ getNodes: 0, getNode: 3 });
        expect(absentRows).toEqual(expected);
      });
    });

    it("getEdgeRowsByIds uses one batch call when present and one getEdge per distinct id when absent", async () => {
      const backend = await open();
      const [store] = await createStoreWithSchema(graph, backend);
      const alice = await store.nodes.Person.create(
        { name: "Alice" },
        { id: "a" },
      );
      const bob = await store.nodes.Person.create({ name: "Bob" }, { id: "b" });
      const edge1 = await store.edges.knows.create(alice, bob, { weight: 1 });
      const edge2 = await store.edges.knows.create(bob, alice, { weight: 2 });
      const ids = [edge1.id, edge2.id, edge1.id, "missing-edge"];

      const presentVerdict = batchPointReadVerdict(backend);
      expect(presentVerdict.extras.getEdges.present).toBe(true);
      const absentVerdict = batchPointReadVerdict(
        projectBackendWithout(backend, ["getEdges"]),
      );
      expect(absentVerdict.extras.getEdges.present).toBe(false);

      await withOperation(backend, async (operation) => {
        const expected = await getEdgeRowsByIds(
          operation,
          presentVerdict,
          GRAPH_ID,
          ids,
        );
        expect([...expected.keys()].toSorted()).toEqual(
          [edge1.id, edge2.id].toSorted(),
        );

        const presentCalls = { getEdges: 0, getEdge: 0 };
        const presentOverlay = withOverrides(
          operation,
          {
            getEdges: (next, graphId, batchIds) => {
              presentCalls.getEdges += 1;
              return next(graphId, batchIds);
            },
            getEdge: (next, graphId, id) => {
              presentCalls.getEdge += 1;
              return next(graphId, id);
            },
          },
          "restate",
        );
        const presentRows = await getEdgeRowsByIds(
          presentOverlay,
          presentVerdict,
          GRAPH_ID,
          ids,
        );
        expect(presentCalls).toEqual({ getEdges: 1, getEdge: 0 });
        expect(presentRows).toEqual(expected);

        const absentCalls = { getEdges: 0, getEdge: 0 };
        const absentOverlay = withOverrides(
          operation,
          {
            getEdges: (next, graphId, batchIds) => {
              absentCalls.getEdges += 1;
              return next(graphId, batchIds);
            },
            getEdge: (next, graphId, id) => {
              absentCalls.getEdge += 1;
              return next(graphId, id);
            },
          },
          "restate",
        );
        const absentRows = await getEdgeRowsByIds(
          absentOverlay,
          absentVerdict,
          GRAPH_ID,
          ids,
        );
        expect(absentCalls).toEqual({ getEdges: 0, getEdge: 3 });
        expect(absentRows).toEqual(expected);
      });
    });

    it("findEdgeRowsByEndpoints uses one endpoint-set call when present and one findEdgesByKind per distinct endpoint when absent", async () => {
      const backend = await open();
      const [store] = await createStoreWithSchema(graph, backend);
      const alice = await store.nodes.Person.create(
        { name: "Alice" },
        { id: "a" },
      );
      const bob = await store.nodes.Person.create({ name: "Bob" }, { id: "b" });
      const carol = await store.nodes.Person.create(
        { name: "Carol" },
        { id: "c" },
      );
      const edge1 = await store.edges.knows.create(alice, bob, { weight: 1 });
      const edge2 = await store.edges.knows.create(bob, carol, { weight: 2 });

      const params = {
        graphId: GRAPH_ID,
        kind: knows.kind,
        side: "from" as const,
        endpoints: [
          { kind: Person.kind, id: alice.id },
          { kind: Person.kind, id: bob.id },
          { kind: Person.kind, id: alice.id },
        ],
      };

      const presentVerdict = endpointSetReadVerdict(backend);
      expect(presentVerdict.extras.findEdgesByEndpointSet.present).toBe(true);
      const absentVerdict = endpointSetReadVerdict(
        projectBackendWithout(backend, ["findEdgesByEndpointSet"]),
      );
      expect(absentVerdict.extras.findEdgesByEndpointSet.present).toBe(false);

      await withOperation(backend, async (operation) => {
        const expected = sortedEdgeRows(
          await findEdgeRowsByEndpoints(operation, presentVerdict, params),
        );
        expect(expected.map((row) => row.id)).toEqual(
          [edge1.id, edge2.id].toSorted(),
        );

        const presentCalls = { findEdgesByEndpointSet: 0, findEdgesByKind: 0 };
        const presentOverlay = withOverrides(
          operation,
          {
            findEdgesByEndpointSet: (next, callParams) => {
              presentCalls.findEdgesByEndpointSet += 1;
              return next(callParams);
            },
            findEdgesByKind: (next, callParams) => {
              presentCalls.findEdgesByKind += 1;
              return next(callParams);
            },
          },
          "restate",
        );
        const presentRows = sortedEdgeRows(
          await findEdgeRowsByEndpoints(presentOverlay, presentVerdict, params),
        );
        expect(presentCalls).toEqual({
          findEdgesByEndpointSet: 1,
          findEdgesByKind: 0,
        });
        expect(presentRows).toEqual(expected);

        const absentCalls = { findEdgesByEndpointSet: 0, findEdgesByKind: 0 };
        const absentOverlay = withOverrides(
          operation,
          {
            findEdgesByEndpointSet: (next, callParams) => {
              absentCalls.findEdgesByEndpointSet += 1;
              return next(callParams);
            },
            findEdgesByKind: (next, callParams) => {
              absentCalls.findEdgesByKind += 1;
              return next(callParams);
            },
          },
          "restate",
        );
        const absentRows = sortedEdgeRows(
          await findEdgeRowsByEndpoints(absentOverlay, absentVerdict, params),
        );
        expect(absentCalls).toEqual({
          findEdgesByEndpointSet: 0,
          findEdgesByKind: 2,
        });
        expect(absentRows).toEqual(expected);
      });
    });
  },
);
