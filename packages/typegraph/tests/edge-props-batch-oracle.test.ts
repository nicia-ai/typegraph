/**
 * A set of edges that only get new props is written by one statement. Its
 * oracle is the same store over a backend without `updateEdgePropsBatch`, which
 * writes the edges one at a time. Both run the same generated sets, each on a
 * database of its own, and their outcomes and everything stored are compared.
 */
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import {
  createStoreWithSchema,
  defineEdge,
  defineGraph,
  defineNode,
} from "../src";
import {
  deriveBackend,
  projectBackendWithout,
} from "../src/backend/derive-backend";
import { createLocalPgliteBackend } from "../src/backend/postgres/pglite";
import type {
  GraphBackend,
  TransactionBackend,
  UpdateEdgePropsBatchParams,
} from "../src/backend/types";
import { requireDefined } from "../src/utils/presence";
import { propertyRuns } from "./property/run-budget";
import { settledOutcome } from "./recorded-autocommit-paths";
import { createTestBackend } from "./test-utils";

const Person = defineNode("Person", { schema: z.object({}) });
const props = z.object({
  weight: z.number().optional(),
  note: z.string().max(5).optional(),
});
const knows = defineEdge("knows", { schema: props });
const manages = defineEdge("manages", { schema: props });
const graph = defineGraph({
  id: "edge_props_batch",
  nodes: { Person: { type: Person } },
  edges: {
    knows: { type: knows, from: [Person], to: [Person] },
    // Declares a claim, which a live edge's new props leave alone.
    manages: {
      type: manages,
      from: [Person],
      to: [Person],
      cardinality: "oneActive",
    },
  },
});

const EDGE_IDS = ["e0", "e1", "e2", "e3"] as const;
const TIME = new Date("2026-01-02T03:04:05.000Z");
const RELATIONS = [
  "edges",
  "recorded_edges",
  "recorded_clock",
  "revision_origins",
] as const;

type Overlay = Partial<TransactionBackend>;
type Narrow = (target: TransactionBackend) => TransactionBackend;

/** `root`, with every transaction it opens narrowed or decorated. */
function withTransactions(root: GraphBackend, narrow: Narrow): GraphBackend {
  return deriveBackend(root, {
    transaction: (run, options) =>
      root.transaction((target) => run(narrow(target)), options),
  });
}

/** What the oracle writes through: one `updateEdge` per edge. */
function withoutBatch(root: GraphBackend): GraphBackend {
  return withTransactions(
    projectBackendWithout(root, ["updateEdgePropsBatch"]),
    (target) => projectBackendWithout(target, ["updateEdgePropsBatch"]),
  );
}

/** Replaces the batch member of every transaction `root` opens. */
function withBatch(
  root: GraphBackend,
  batch: (
    target: TransactionBackend,
    params: UpdateEdgePropsBatchParams,
  ) => ReturnType<NonNullable<TransactionBackend["updateEdgePropsBatch"]>>,
): GraphBackend {
  return withTransactions(root, (target) => {
    const overlay: Overlay = {
      updateEdgePropsBatch: (params) => batch(target, params),
    };
    return deriveBackend(target, overlay);
  });
}

async function openStore(backend: GraphBackend, history: boolean) {
  const [store] = await createStoreWithSchema(graph, backend, { history });
  const people = await store.nodes.Person.bulkCreate(
    EDGE_IDS.map((id) => ({ id: `p-${id}`, props: {} })),
  );
  for (const kind of ["knows", "manages"] as const)
    await store.edges[kind].bulkCreate(
      EDGE_IDS.map((id, index) => ({
        id: `${kind}-${id}`,
        from: requireDefined(people[index]),
        to: requireDefined(people[0]),
        props: { weight: 0 },
      })),
    );
  return store;
}
type EdgeStore = Awaited<ReturnType<typeof openStore>>;

const entryArb = fc.record({
  id: fc.constantFrom(...EDGE_IDS),
  props: fc.record(
    {
      weight: fc.integer({ min: 0, max: 9 }),
      note: fc.oneof(
        { weight: 12, arbitrary: fc.constantFrom("", "a'b", "é") },
        // Longer than its schema allows.
        { weight: 1, arbitrary: fc.constant("too long") },
      ),
    },
    { requiredKeys: [] },
  ),
  ends: fc.oneof(
    { weight: 12, arbitrary: fc.constant(false) },
    { weight: 1, arbitrary: fc.constant(true) },
  ),
});
// Mostly sets the batch writes. One entry, a repeated id, an ended window, a
// revived edge and refused props are what it leaves to the other path.
const setArb = fc.record({
  kind: fc.constantFrom("knows" as const, "manages" as const),
  entries: fc.oneof(
    {
      weight: 4,
      arbitrary: fc.uniqueArray(entryArb, {
        selector: ({ id }) => id,
        minLength: 1,
        maxLength: 4,
      }),
    },
    {
      weight: 1,
      arbitrary: fc.array(entryArb, { minLength: 1, maxLength: 5 }),
    },
  ),
  deleteFirst: fc.option(fc.constantFrom(...EDGE_IDS), {
    nil: undefined,
    freq: 1,
  }),
});
type EdgeSet = typeof setArb extends fc.Arbitrary<infer Value> ? Value : never;

async function apply(store: EdgeStore, set: EdgeSet): Promise<unknown> {
  const collection = store.edges[set.kind];
  if (set.deleteFirst !== undefined)
    await collection.delete(`${set.kind}-${set.deleteFirst}` as never);
  return settledOutcome(() =>
    collection.bulkUpsertById(
      set.entries.map(({ id, props: next, ends }) => ({
        id: `${set.kind}-${id}`,
        from: { kind: "Person" as const, id: `p-${id}` },
        to: { kind: "Person" as const, id: `p-${EDGE_IDS[0]}` },
        props: next,
        ...(ends ? { validTo: "2030-01-01T00:00:00.000Z" } : {}),
      })),
    ),
  );
}

/** The rows of every relation the sets write, without generated ids. */
async function stored(backend: GraphBackend, history: boolean) {
  const rows: Record<string, readonly string[]> = {};
  for (const relation of history ? RELATIONS : RELATIONS.slice(0, 1)) {
    const result = await requireDefined(backend.executeRaw)<
      Record<string, unknown>
    >(`SELECT * FROM typegraph_${relation}`, []);
    rows[relation] = result
      .map((row) =>
        JSON.stringify({ ...row, history_id: undefined, origin: undefined }),
      )
      .toSorted();
  }
  return rows;
}

const ENGINES = {
  SQLite: () => Promise.resolve(createTestBackend()),
  PGlite: async () => {
    const { backend } = await createLocalPgliteBackend({ vector: false });
    return backend;
  },
} as const;

describe.each(Object.entries(ENGINES))(
  "new props of edge sets on %s",
  (_, open) => {
    it.each([false, true])(
      "stores what one update per edge stores (history: %s)",
      async (history) => {
        vi.useFakeTimers({ now: TIME, toFake: ["Date"] });
        const [batchRoot, singleRoot] = [await open(), await open()];
        try {
          let batches = 0;
          const batch = await openStore(
            withBatch(batchRoot, (target, params) => {
              batches += 1;
              return requireDefined(target.updateEdgePropsBatch)(params);
            }),
            history,
          );
          const single = await openStore(withoutBatch(singleRoot), history);
          let sets = 0;
          await fc.assert(
            fc.asyncProperty(setArb, async (set) => {
              sets += 1;
              vi.setSystemTime(TIME.getTime() + sets * 1000);
              const outcomes = [
                await apply(batch, set),
                await apply(single, set),
              ];
              expect(outcomes[0]).toEqual(outcomes[1]);
              expect(await stored(batchRoot, history)).toEqual(
                await stored(singleRoot, history),
              );
            }),
            {
              numRuns: propertyRuns({ ci: 100, local: 40 }),
              endOnFailure: true,
            },
          );
          expect(batches).toBeGreaterThan(sets / 10);
        } finally {
          vi.useRealTimers();
          await batchRoot.close();
          await singleRoot.close();
        }
      },
      60_000,
    );

    it("notices a batch that writes one field differently", async () => {
      const [changedRoot, singleRoot] = [await open(), await open()];
      try {
        const changed = await openStore(
          withBatch(changedRoot, (target, params) =>
            requireDefined(target.updateEdgePropsBatch)({
              ...params,
              entries: params.entries.map(({ id }, index) => ({
                id,
                props: { weight: index },
              })),
            }),
          ),
          false,
        );
        const single = await openStore(withoutBatch(singleRoot), false);
        const set = {
          kind: "knows",
          entries: EDGE_IDS.slice(0, 2).map((id) => ({
            id,
            props: { weight: 7 },
            ends: false,
          })),
          deleteFirst: undefined,
        } as const;

        const weights = async (store: EdgeStore) => {
          const edges = await store.edges.knows.getByIds([
            "knows-e0" as never,
            "knows-e1" as never,
          ]);
          return edges.map((edge) => edge?.weight);
        };
        await apply(changed, { ...set, entries: [...set.entries] });
        await apply(single, { ...set, entries: [...set.entries] });

        expect(await weights(single)).toEqual([7, 7]);
        expect(await weights(changed)).toEqual([0, 1]);
      } finally {
        await changedRoot.close();
        await singleRoot.close();
      }
    });

    it("keeps nothing of a batch that did not write every edge", async () => {
      const root = await open();
      try {
        const store = await openStore(
          withBatch(root, (target, params) =>
            requireDefined(target.updateEdgePropsBatch)({
              ...params,
              entries: params.entries.slice(1),
            }),
          ),
          true,
        );
        const before = await stored(root, true);
        const upsert = (edges: EdgeStore["edges"]) =>
          edges.knows.bulkUpsertById(
            EDGE_IDS.map((id) => ({
              id: `knows-${id}`,
              from: { kind: "Person" as const, id: `p-${id}` },
              to: { kind: "Person" as const, id: `p-${EDGE_IDS[0]}` },
              props: { weight: 5 },
            })),
          );

        await expect(upsert(store.edges)).rejects.toThrow(
          "did not return each edge",
        );
        // Catching it does not let the caller commit the edges it did write.
        await expect(
          store.transaction(async (tx) => {
            await Promise.allSettled([upsert(tx.edges)]);
          }),
        ).rejects.toThrow();

        expect(await stored(root, true)).toEqual(before);
      } finally {
        await root.close();
      }
    });
  },
);
