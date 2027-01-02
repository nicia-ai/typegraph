/**
 * `bulkUpsertById` restores many soft-deleted nodes with one row write, on
 * every backend. The batch is an optimization of writing one node at a time, so
 * its oracle is the same store over a backend without
 * `updateResolvedNodesBatch`, which does exactly that.
 *
 * Both stores take the same generated sequence of deletes and upserts, each in
 * a graph of its own, and their outcomes (results, or the refusal with its
 * details), rows, live claims, full-text rows and history are compared after
 * every step. The generated sets mix creates, live updates and restores; the
 * kinds cover no claim, own-kind claims, a claim shared by subclasses, a
 * disjointness claim beside live holders of the disjoint kind, and a
 * composition part. Windows are stated on some entries.
 *
 * MUTATION CHECK, each of which a test here reports:
 * - `restoredColumns` (operations/nodes.ts) keeping the stored `valid_from`;
 * - `holdsExpectedLiveness` admitting any row: the batch writes a row that is
 *   not in the state its entry states;
 * - `keepsEveryNodeClaim` answering `true` for a restore of a kind with no
 *   unique constraint: its disjointness claim is missing;
 * - `prefetchNodeUpdateSet` seeding every key as free: a taken key is missed;
 * - the same for every disjoint id: the claim write still refuses, but after
 *   the rows are written, and the caller's transaction is lost.
 */
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import {
  asNodeId,
  createStoreWithSchema,
  defineEdge,
  defineGraph,
  defineNode,
  DisjointError,
  disjointWith,
  partOf,
  searchable,
  subClassOf,
  UniquenessError,
} from "../../../src";
import {
  deriveBackend,
  projectBackendWithout,
} from "../../../src/backend/derive-backend";
import type {
  GraphBackend,
  InsertUniqueParams,
} from "../../../src/backend/types";
import { createSqlSchema } from "../../../src/query/compiler/schema";
import { sql } from "../../../src/query/sql-fragment";
import { asCompiledRowsSql } from "../../../src/query/sql-intent";
import { requireDefined } from "../../../src/utils/presence";
import {
  withoutMember,
  withTransactions,
} from "../../helpers/narrowed-transactions";
import { propertyRuns } from "../../property/run-budget";
import { settledOutcome } from "../../recorded-autocommit-paths";
import { type IntegrationTestContext } from "./test-context";

const schema = z.object({
  key: z.string(),
  alias: z.string().optional(),
  note: searchable({ language: "english" }).optional(),
});
/** Two claims of its own kind. */
const NrbAccount = defineNode("NrbAccount", { schema });
/** One claim shared with its subclass. */
const NrbParty = defineNode("NrbParty", { schema });
const NrbCompany = defineNode("NrbCompany", { schema });
/** No unique constraint, and disjoint with a kind that is never deleted. */
const NrbGhost = defineNode("NrbGhost", { schema });
const NrbSpirit = defineNode("NrbSpirit", { schema });
/** A part that needs no whole, with no claim of its own. */
const NrbPage = defineNode("NrbPage", { schema });
const NrbBook = defineNode("NrbBook", { schema });
const nrbPageOf = defineEdge("nrbPageOf", { schema: z.object({}) });

/**
 * `root`, whose database rewrites the created row `id` once, as a trigger
 * might: an update judged against the created row then finds another one.
 */
function rewritingCreated(root: GraphBackend, id: string): GraphBackend {
  let moving = true;
  return withTransactions(root, (target) =>
    deriveBackend(target, {
      capabilities: target.capabilities,
      insertNodesBatchReturning: async (rows) => {
        const inserted = await requireDefined(target.insertNodesBatchReturning)(
          rows,
        );
        const created = rows.find((row) => row.id === id);
        if (!moving || created === undefined) return inserted;
        moving = false;
        const { graphId, kind, props } = created;
        await target.updateNode({
          graphId,
          kind,
          id,
          props,
          incrementVersion: true,
        });
        return inserted;
      },
    }),
  );
}

const datedKey = (field: "slug" | "at") =>
  ({
    name: `nrb_dated_${field}`,
    fields: [field],
    scope: "kind",
    collation: "binary",
  }) as const;

const DRAWN_IDS = ["A", "B", "C"] as const;
/** A date no other node of {@link DRAWN_IDS} is given. */
function drawnDate(id: (typeof DRAWN_IDS)[number], value: number): Date {
  return new Date(Date.UTC(2026, DRAWN_IDS.indexOf(id), 1 + value));
}

const PARTY_KEY = {
  name: "nrb_party_key",
  fields: ["key"],
  scope: "kindWithSubClasses",
  collation: "binary",
} as const;

function buildGraph(id: string) {
  return defineGraph({
    id,
    nodes: {
      NrbAccount: {
        type: NrbAccount,
        unique: [
          {
            name: "nrb_account_key",
            fields: ["key"],
            scope: "kind",
            collation: "binary",
          },
          {
            name: "nrb_account_alias",
            fields: ["alias"],
            scope: "kind",
            collation: "caseInsensitive",
            where: (props) => requireDefined(props["alias"]).isNotNull(),
          },
        ],
      },
      NrbParty: { type: NrbParty, unique: [PARTY_KEY] },
      NrbCompany: { type: NrbCompany, unique: [PARTY_KEY] },
      NrbGhost: { type: NrbGhost },
      NrbSpirit: { type: NrbSpirit },
      NrbPage: { type: NrbPage },
      NrbBook: { type: NrbBook },
    },
    edges: {
      nrbPageOf: {
        type: nrbPageOf,
        from: [NrbPage],
        to: [NrbBook],
        cardinality: "oneActive",
      },
    },
    ontology: [
      subClassOf(NrbCompany, NrbParty),
      disjointWith(NrbGhost, NrbSpirit),
      partOf(NrbPage, NrbBook, { via: nrbPageOf, existence: "optional" }),
    ],
  });
}

const KINDS = [
  "NrbAccount",
  "NrbParty",
  "NrbCompany",
  "NrbGhost",
  "NrbPage",
] as const;
type RestoredKind = (typeof KINDS)[number];

const NODE_IDS = ["n0", "n1", "n2", "n3", "n4", "n5"] as const;
/** A deleted ghost's, since taken by a live spirit: the ghost may not return. */
const SPIRIT_ID = "n5";
const TIME = new Date("2026-01-02T03:04:05.000Z");

async function openStore(
  backend: GraphBackend,
  graphId: string,
  history: boolean,
) {
  const [store] = await createStoreWithSchema(buildGraph(graphId), backend, {
    history,
  });
  await store.nodes.NrbGhost.create({ key: "ghost" }, { id: SPIRIT_ID });
  await store.nodes.NrbGhost.delete(asNodeId(SPIRIT_ID));
  await store.nodes.NrbSpirit.create({ key: "spirit" }, { id: SPIRIT_ID });
  return store;
}
type RestoreStore = Awaited<ReturnType<typeof openStore>>;

const keyArb = fc.constantFrom(
  ...Array.from({ length: 30 }, (_, index) => `k${index}`),
);
const entryArb = fc.record({
  id: fc.constantFrom(...NODE_IDS),
  props: fc.record(
    {
      key: keyArb,
      alias: fc.option(fc.constantFrom("a0", "A0", "a1", "a2", "a3", "a4"), {
        nil: undefined,
        freq: 1,
      }),
      note: fc.constantFrom("red fox", "blue fish"),
    },
    { requiredKeys: ["key"] },
  ),
  // Few, because a window stated on a live row takes the set off the batch.
  window: fc.oneof(
    { weight: 12, arbitrary: fc.constant({}) },
    {
      weight: 1,
      arbitrary: fc.constantFrom(
        { validFrom: "2025-01-01T00:00:00.000Z" },
        { validTo: "2025-06-01T00:00:00.000Z" },
        { validTo: "2030-01-01T00:00:00.000Z" },
        {
          validFrom: "2025-01-01T00:00:00.000Z",
          validTo: "2030-01-01T00:00:00.000Z",
        },
      ),
    },
  ),
});
const stepArb = fc.record({
  kind: fc.constantFrom(...KINDS),
  deleted: fc.subarray([...NODE_IDS], { minLength: 2 }),
  entries: fc.uniqueArray(entryArb, {
    selector: ({ id }) => id,
    minLength: 1,
    maxLength: NODE_IDS.length,
  }),
});
type Step = typeof stepArb extends fc.Arbitrary<infer Value> ? Value : never;

function upsert(
  store: RestoreStore,
  kind: RestoredKind,
  entries: Step["entries"],
) {
  return store.nodes[kind].bulkUpsertById(
    entries.map(({ id, props, window }) => ({ id, props, ...window })),
  );
}

/** What a graph stores, without its own id and without generated ones. */
async function stored(
  backend: GraphBackend,
  graphId: string,
  history: boolean,
) {
  const tables = createSqlSchema(backend.tableNames);
  const read = async (relation: ReturnType<typeof sql>) => {
    const rows = await backend.execute<Record<string, unknown>>(
      asCompiledRowsSql(
        sql`SELECT * FROM ${relation} WHERE graph_id = ${graphId}`,
      ),
    );
    return rows
      .map((row) =>
        JSON.stringify({
          ...row,
          graph_id: undefined,
          history_id: undefined,
          tsv: undefined,
        }),
      )
      .toSorted();
  };
  const claims = await read(sql`${sql.identifier("typegraph_node_uniques")}`);
  return {
    nodes: await read(sql`${tables.nodesTable}`),
    // A claim given back is inert, and the two paths leave different ones.
    claims: claims.filter((claim) => claim.includes('"deleted_at":null')),
    fulltext: await read(sql`${tables.fulltextTable}`),
    history: history ? await read(sql`${tables.recordedNodesTable}`) : [],
  };
}

function withoutGraphId(value: unknown, graphId: string): unknown {
  return JSON.parse(JSON.stringify(value).replaceAll(graphId, "graph"));
}

let graphCount = 0;
function nextGraphId(): string {
  graphCount += 1;
  return `node_restore_batch_${graphCount}`;
}

export function registerNodeRestoreBatchIntegrationTests(
  context: IntegrationTestContext,
): void {
  describe("restoring many nodes by bulkUpsertById", () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it.each([false, true])(
      "stores what one restore per node stores (history: %s)",
      async (history) => {
        vi.useFakeTimers({ now: TIME, toFake: ["Date"] });
        const root = context.getBackend();
        let restoringBatches = 0;
        const batched = withTransactions(root, (target) =>
          deriveBackend(target, {
            // Restates what replacing the member withdraws.
            capabilities: target.capabilities,
            updateResolvedNodesBatch: (params) => {
              if (
                params.entries.some(
                  (entry) => entry.restoredWindow !== undefined,
                )
              ) {
                restoringBatches += 1;
              }
              return requireDefined(target.updateResolvedNodesBatch)(params);
            },
          }),
        );
        const single = withoutMember(root, "updateResolvedNodesBatch");
        const [batchId, singleId] = [nextGraphId(), nextGraphId()];
        const stores = [
          await openStore(batched, batchId, history),
          await openStore(single, singleId, history),
        ] as const;
        let steps = 0;
        let refusals = 0;

        await fc.assert(
          fc.asyncProperty(stepArb, async ({ kind, deleted, entries }) => {
            steps += 1;
            const outcomes: unknown[] = [];
            for (const [index, store] of stores.entries()) {
              const graphId = requireDefined([batchId, singleId][index]);
              vi.setSystemTime(TIME.getTime() + steps * 1000);
              await store.nodes[kind].bulkDelete(
                deleted.map((id) => asNodeId<never>(id)),
              );
              vi.setSystemTime(TIME.getTime() + steps * 1000 + 500);
              const outcome = await settledOutcome(() =>
                upsert(store, kind, entries),
              );
              if (index === 0 && !Array.isArray(outcome)) refusals += 1;
              outcomes.push(withoutGraphId(outcome, graphId));
            }
            expect(outcomes[0]).toEqual(outcomes[1]);
            expect(await stored(root, batchId, history)).toEqual(
              await stored(root, singleId, history),
            );
          }),
          {
            numRuns: propertyRuns({ ci: 80, local: 40 }),
            endOnFailure: true,
          },
        );
        expect(restoringBatches).toBeGreaterThan(steps / 5);
        expect(refusals).toBeGreaterThan(0);
      },
      60_000,
    );

    it("refuses a taken key as one restore per node does, with nothing written", async () => {
      const root = context.getBackend();
      const graphId = nextGraphId();
      const store = await openStore(root, graphId, false);
      const ids = ["n0", "n1", "n2"] as const;
      await store.nodes.NrbAccount.bulkCreate(
        ids.map((id) => ({ id, props: { key: id } })),
      );
      await store.nodes.NrbAccount.bulkDelete(ids.map((id) => asNodeId(id)));
      await store.nodes.NrbAccount.create({ key: "n1" }, { id: "holder" });
      const before = await stored(root, graphId, false);

      await store.transaction(async (tx) => {
        await expect(
          tx.nodes.NrbAccount.bulkUpsertById(
            ids.map((id) => ({ id, props: { key: id } })),
          ),
        ).rejects.toMatchObject({
          name: UniquenessError.name,
          details: { existingId: "holder", newId: "n1", fields: ["key"] },
        });
      });

      expect(await stored(root, graphId, false)).toEqual(before);
    });

    it("refuses an id held by a disjoint kind before it writes, so the transaction can go on", async () => {
      const root = context.getBackend();
      const graphId = nextGraphId();
      const store = await openStore(root, graphId, false);
      await store.nodes.NrbGhost.create({ key: "other" }, { id: "n0" });
      await store.nodes.NrbGhost.delete(asNodeId("n0"));
      const before = await stored(root, graphId, false);

      await store.transaction(async (tx) => {
        await expect(
          tx.nodes.NrbGhost.bulkUpsertById(
            ["n0", SPIRIT_ID].map((id) => ({ id, props: { key: "back" } })),
          ),
        ).rejects.toBeInstanceOf(DisjointError);
      });

      expect(await stored(root, graphId, false)).toEqual(before);
    });

    it("lets a restored node take a key that an earlier update gives up, and not a later one", async () => {
      const root = context.getBackend();
      const store = await openStore(root, nextGraphId(), false);
      await store.nodes.NrbAccount.bulkCreate([
        { id: "live", props: { key: "wanted" } },
        { id: "gone", props: { key: "old" } },
      ]);
      await store.nodes.NrbAccount.delete(asNodeId("gone"));
      const release = { id: "live", props: { key: "moved" } };
      const restore = { id: "gone", props: { key: "wanted" } };

      await expect(
        store.nodes.NrbAccount.bulkUpsertById([restore, release]),
      ).rejects.toBeInstanceOf(UniquenessError);
      await expect(
        store.nodes.NrbAccount.bulkUpsertById([release, restore]),
      ).resolves.toMatchObject([{ key: "moved" }, { key: "wanted" }]);
      await expect(
        store.nodes.NrbAccount.create({ key: "wanted" }),
      ).rejects.toMatchObject({ details: { existingId: "gone" } });
    });

    it("writes nothing when a row is not in the state its entry states", async () => {
      const root = context.getBackend();
      const graphId = nextGraphId();
      const store = await openStore(root, graphId, false);
      const ids = ["deleted", "live"] as const;
      await store.nodes.NrbPage.bulkCreate(
        ids.map((id) => ({ id, props: { key: id } })),
      );
      await store.nodes.NrbPage.delete(asNodeId("deleted"));
      const entry = (id: string, restores: boolean) => ({
        graphId,
        kind: "NrbPage",
        id,
        props: { key: "written" },
        expectedVersion: 1,
        expectedProps: JSON.stringify({ key: id }),
        ...(restores ?
          { restoredWindow: { validFrom: undefined, validTo: undefined } }
        : {}),
      });
      const write = (entries: readonly ReturnType<typeof entry>[]) =>
        root.transaction((target) =>
          requireDefined(target.updateResolvedNodesBatch)({ entries }),
        );
      const before = await stored(root, graphId, false);

      for (const entries of [
        [entry("deleted", false)],
        [entry("live", true)],
        [entry("deleted", true), entry("live", true)],
      ]) {
        await expect(write(entries)).resolves.toEqual([]);
      }
      expect(await stored(root, graphId, false)).toEqual(before);

      await expect(
        write([entry("deleted", true), entry("live", false)]),
      ).resolves.toHaveLength(2);
    });

    it("restores one node at a time on a port whose batch cannot restore", async () => {
      const root = context.getBackend();
      let refused = 0;
      const port = withTransactions(root, (target) =>
        deriveBackend(target, {
          capabilities: target.capabilities,
          // A port that matches live rows alone matches none of these.
          updateResolvedNodesBatch: () => {
            refused += 1;
            return Promise.resolve([]);
          },
        }),
      );
      const graphId = nextGraphId();
      const store = await openStore(port, graphId, false);
      const inputs = ["n0", "n1"].map((id) => ({ id, props: { key: id } }));
      await store.nodes.NrbAccount.bulkCreate(inputs);
      await store.nodes.NrbAccount.bulkDelete([asNodeId("n0"), asNodeId("n1")]);

      await expect(
        store.nodes.NrbAccount.bulkUpsertById(inputs),
      ).resolves.toMatchObject([
        { id: "n0", meta: { version: 2 } },
        { id: "n1", meta: { version: 2 } },
      ]);
      expect(refused).toBe(1);
      const { claims } = await stored(root, graphId, false);
      // Each node's key, and no alias; the spirit's disjointness claim.
      expect(claims).toHaveLength(3);
    });

    it.each([
      ["the backend's batch", false],
      ["a batch that writes nothing", true],
    ])(
      "evaluates each entry's schema once over %s, and stores what that evaluation gave",
      async (_, refuses) => {
        let refusedBatches = 0;
        const root =
          refuses ?
            withTransactions(context.getBackend(), (target) =>
              deriveBackend(target, {
                capabilities: target.capabilities,
                updateResolvedNodesBatch: () => {
                  refusedBatches += 1;
                  return Promise.resolve([]);
                },
              }),
            )
          : context.getBackend();
        const graphId = nextGraphId();
        let evaluations = 0;
        const refused = new Set<string>();
        const NrbStamped = defineNode("NrbStamped", {
          schema: z.object({
            stamp: z.string().transform((text) => {
              evaluations += 1;
              return `${text}#${String(evaluations)}`;
            }),
            // Refuses a value the first time it is seen, and only then.
            fickle: z
              .string()
              .optional()
              .refine((value) => {
                if (value === undefined || refused.has(value)) return true;
                refused.add(value);
                return false;
              }),
          }),
        });
        const [store] = await createStoreWithSchema(
          defineGraph({
            id: graphId,
            nodes: {
              NrbStamped: {
                type: NrbStamped,
                unique: [
                  {
                    name: "nrb_stamp",
                    fields: ["stamp"],
                    scope: "kind",
                    collation: "binary",
                  },
                ],
              },
            },
            edges: {},
          }),
          root,
        );
        const ids = ["n0", "n1", "n2"];
        const inputs = ids.map((id) => ({ id, props: { stamp: id } }));
        await store.nodes.NrbStamped.bulkCreate(inputs);
        const remove = () =>
          store.nodes.NrbStamped.bulkDelete(ids.map((id) => asNodeId(id)));
        await remove();

        evaluations = 0;
        const restored = await store.nodes.NrbStamped.bulkUpsertById(inputs);

        expect(evaluations).toBe(ids.length);
        const stamps = ["n0#1", "n1#2", "n2#3"];
        expect(restored.map(({ stamp }) => stamp)).toEqual(stamps);
        const after = await stored(root, graphId, false);
        const claims = after.claims.join("\n");
        for (const stamp of stamps) expect(claims).toContain(stamp);
        expect(refusedBatches).toBe(refuses ? 1 : 0);

        // The same where the batch creates a node too, which is its own frame.
        await remove();
        evaluations = 0;
        const mixed = await store.nodes.NrbStamped.bulkUpsertById([
          { id: "n3", props: { stamp: "n3" } },
          ...inputs,
        ]);
        expect(evaluations).toBe(ids.length + 1);
        const mixedStamps = mixed.map(({ stamp }) => stamp);
        expect(new Set(mixedStamps).size).toBe(mixedStamps.length);
        const mixedState = await stored(root, graphId, false);
        expect(mixedState.claims).toHaveLength(mixedStamps.length);
        for (const stamp of mixedStamps)
          expect(mixedState.claims.join("\n")).toContain(stamp);
        await store.nodes.NrbStamped.delete(asNodeId("n3"));

        // And where every row is live.
        evaluations = 0;
        await store.nodes.NrbStamped.bulkUpsertById(inputs);
        expect(evaluations).toBe(ids.length);

        await remove();
        await expect(
          store.nodes.NrbStamped.bulkUpsertById(
            inputs.map(({ id, props }) => ({
              id,
              props: { ...props, fickle: id },
            })),
          ),
        ).rejects.toThrow(/fickle/);
        await expect(store.nodes.NrbStamped.count()).resolves.toBe(0);
      },
    );

    it("leaves a live node's claim that does not move as it is stored", async () => {
      const root = context.getBackend();
      const single = withoutMember(root, "updateResolvedNodesBatch");
      const at = new Date("2026-03-04T05:06:07.000Z");
      // The claim of a `Date` in a field of no declared type is keyed as the
      // create stated it. The stored text is not a `Date`, and keys otherwise.
      const NrbEvent = defineNode("NrbEvent", {
        schema: z.object({ slug: z.string(), at: z.unknown().optional() }),
      });
      const unique = ["slug", "at"].map((field) => ({
        name: `nrb_event_${field}`,
        fields: [field] as ["slug" | "at"],
        scope: "kind" as const,
        collation: "binary" as const,
      }));
      const claims: unknown[] = [];
      for (const backend of [root, single]) {
        const graphId = nextGraphId();
        const [store] = await createStoreWithSchema(
          defineGraph({
            id: graphId,
            nodes: { NrbEvent: { type: NrbEvent, unique } },
            edges: {},
          }),
          backend,
        );
        const claimKeys = async () => {
          const rows = await stored(root, graphId, false);
          return rows.claims
            .map((claim) => {
              const row = JSON.parse(claim) as Record<string, unknown>;
              return [row["constraint_name"], row["node_id"], row["key"]];
            })
            .toSorted();
        };
        await store.nodes.NrbEvent.bulkCreate([
          { id: "live", props: { slug: "live", at } },
          { id: "second", props: { slug: "second", at: "second" } },
          { id: "deleted", props: { slug: "deleted", at: "deleted" } },
        ]);
        const createdClaims = await claimKeys();
        const dateClaim = createdClaims.find(
          ([name, id]) => name === "nrb_event_at" && id === "live",
        );
        expect(dateClaim).toBeDefined();
        await store.nodes.NrbEvent.delete(asNodeId("deleted"));

        // A batch that restores, then one of live rows alone.
        await store.nodes.NrbEvent.bulkUpsertById([
          { id: "live", props: { slug: "live-1" } },
          { id: "deleted", props: { slug: "deleted-1" } },
        ]);
        expect(await claimKeys()).toContainEqual(dateClaim);
        await store.nodes.NrbEvent.bulkUpsertById([
          { id: "live", props: { slug: "live-2" } },
          { id: "second", props: { slug: "second-2" } },
        ]);
        expect(await claimKeys()).toContainEqual(dateClaim);
        claims.push(await claimKeys());
      }
      expect(claims[0]).toEqual(claims[1]);
    });

    it.each([
      ["finds the row it was judged against", false, 1, "ghost"],
      ["finds the row moved", true, 2, "old"],
    ])(
      "holds only the key a repeated id ends with when its update %s",
      async (_, moves, flips, finalKey) => {
        const root = context.getBackend();
        const port = moves ? rewritingCreated(root, "A") : root;
        let flipped = 0;
        const NrbFlip = defineNode("NrbFlip", {
          schema: z.object({
            key: z.string().transform((key) => {
              if (key !== "flip") return key;
              flipped += 1;
              return flipped === 1 ? "ghost" : "old";
            }),
          }),
        });
        const graphId = nextGraphId();
        const [store] = await createStoreWithSchema(
          defineGraph({
            id: graphId,
            nodes: {
              NrbFlip: {
                type: NrbFlip,
                unique: [
                  {
                    name: "nrb_flip_key",
                    fields: ["key"],
                    scope: "kind",
                    collation: "binary",
                  },
                ],
              },
            },
            edges: {},
          }),
          port,
          { coalesceUnchangedUpserts: false },
        );

        const nodes = await store.nodes.NrbFlip.bulkUpsertById([
          { id: "A", props: { key: "old" } },
          { id: "B", props: { key: "other" } },
          { id: "A", props: { key: "flip" } },
        ]);

        expect(nodes[2]?.key).toBe(finalKey);
        expect(flipped).toBe(flips);
        const { claims } = await stored(root, graphId, false);
        const keys = claims.map(
          (claim) => (JSON.parse(claim) as { key: string }).key,
        );
        expect(keys.toSorted()).toEqual([finalKey, "other"].toSorted());
      },
    );

    it("gives back a claim reserved before its update was planned a second time", async () => {
      const root = context.getBackend();
      let flipped = 0;
      let evaluations = 0;
      const NrbTwice = defineNode("NrbTwice", {
        schema: z.object({
          key: z.string().transform((key) => {
            if (key !== "flip") return key;
            flipped += 1;
            return flipped === 1 ? "ghost" : "old";
          }),
          // Another value each time, so every plan reserves a claim.
          slug: z.string().transform((slug) => {
            evaluations += 1;
            return `${slug}#${String(evaluations)}`;
          }),
        }),
      });
      const graphId = nextGraphId();
      const [store] = await createStoreWithSchema(
        defineGraph({
          id: graphId,
          nodes: {
            NrbTwice: {
              type: NrbTwice,
              unique: (["key", "slug"] as const).map((field) => ({
                name: `nrb_twice_${field}`,
                fields: [field],
                scope: "kind",
                collation: "binary",
              })),
            },
          },
          edges: {},
        }),
        rewritingCreated(root, "A"),
        { coalesceUnchangedUpserts: false },
      );

      const nodes = await store.nodes.NrbTwice.bulkUpsertById([
        { id: "A", props: { key: "old", slug: "first" } },
        { id: "B", props: { key: "other", slug: "other" } },
        { id: "A", props: { key: "flip", slug: "second" } },
        { id: "A", props: { key: "old", slug: "third" } },
      ]);

      const [, other, , last] = nodes;
      expect(flipped).toBe(2);
      expect(last?.key).toBe("old");
      const { claims } = await stored(root, graphId, false);
      const keys = claims.map(
        (claim) => (JSON.parse(claim) as { key: string }).key,
      );
      expect(keys.toSorted()).toEqual(
        ["old", last?.slug, "other", other?.slug].toSorted(),
      );
    });

    it.each(["live", "deleted", "created"])(
      "runs the schema in the order of the input when it repeats the id of a %s node",
      async (state) => {
        const root = context.getBackend();
        let evaluations = 0;
        const NrbCounted = defineNode("NrbCounted", {
          schema: z.object({
            stamp: z.string().transform((text) => {
              evaluations += 1;
              return `${text}#${String(evaluations)}`;
            }),
          }),
        });
        const [store] = await createStoreWithSchema(
          defineGraph({
            id: nextGraphId(),
            nodes: {
              NrbCounted: {
                type: NrbCounted,
                unique: [
                  {
                    name: "nrb_counted_stamp",
                    fields: ["stamp"],
                    scope: "kind",
                    collation: "binary",
                  },
                ],
              },
            },
            edges: {},
          }),
          root,
          { coalesceUnchangedUpserts: false },
        );
        const ids = ["A", "B"].map((id) => asNodeId<typeof NrbCounted>(id));
        for (const id of ids) {
          if (state === "created" && id === "A") continue;
          await store.nodes.NrbCounted.create({ stamp: id }, { id });
        }
        if (state === "deleted") await store.nodes.NrbCounted.bulkDelete(ids);

        evaluations = 0;
        const nodes = await store.nodes.NrbCounted.bulkUpsertById(
          ["A", "A", "B"].map((id) => ({ id, props: { stamp: id } })),
        );

        expect(nodes.map(({ stamp }) => stamp)).toEqual(["A#1", "A#2", "B#3"]);
      },
    );

    // MUTATION CHECK: cleaning up by the last plan alone, by the final props,
    // or not at all each leaves a node with a claim too many or too few.
    it("leaves each node one claim per constraint, whatever its set repeats, replans or restores", async () => {
      const root = context.getBackend();
      let draws: readonly number[] = [];
      let drawn = 0;
      // "?" stands for a value that depends on the run of the schema: drawn
      // for a key, which may come back to the one held, and new for a slug.
      const unstable = (valueOfRun: (run: number) => string) =>
        z.string().transform((text) => {
          if (!text.endsWith("?")) return text;
          drawn += 1;
          return text.replace("?", valueOfRun(drawn));
        });
      const NrbDrawn = defineNode("NrbDrawn", {
        schema: z.object({
          key: unstable((run) => String(draws[run % draws.length])),
          slug: unstable((run) => `#${String(run)}`),
          at: z.unknown().optional(),
        }),
      });
      const fields = ["key", "slug", "at"] as const;
      const entryArb = fc.record({
        id: fc.constantFrom("A", "A", "A", "B", "C"),
        key: fc.constantFrom("0", "?"),
        slug: fc.constantFrom("0", "?", "?", "?"),
        // Left out, a stored `Date` is read back as text and kept.
        at: fc.option(fc.integer({ min: 0, max: 2 }), { nil: undefined }),
      });

      await fc.assert(
        fc.asyncProperty(
          fc.array(entryArb, { minLength: 1, maxLength: 5 }),
          fc.array(fc.integer({ min: 0, max: 1 }), {
            minLength: 2,
            maxLength: 7,
          }),
          fc.constantFrom("none", "live", "deleted"),
          async (updates, values, storedB) => {
            // A and C are created, and A's row is then rewritten, so every
            // update of A was judged against a row it does not find.
            const set = [
              { id: "A", key: "0", slug: "0", at: 0 },
              { id: "C", key: "0", slug: "0", at: 0 },
              ...updates,
            ] as const;
            draws = values;
            const graphId = nextGraphId();
            const [store] = await createStoreWithSchema(
              defineGraph({
                id: graphId,
                nodes: {
                  NrbDrawn: {
                    type: NrbDrawn,
                    unique: fields.map((field) => ({
                      name: `nrb_drawn_${field}`,
                      fields: [field],
                      scope: "kind",
                      collation: "binary",
                    })),
                  },
                },
                edges: {},
              }),
              rewritingCreated(root, "A"),
              { coalesceUnchangedUpserts: false },
            );
            // Values belong to one node each, so no set is refused.
            if (storedB !== "none") {
              const props = { key: "B0", slug: "B0", at: drawnDate("B", 0) };
              await store.nodes.NrbDrawn.create(props, { id: "B" });
              if (storedB === "deleted")
                await store.nodes.NrbDrawn.delete(asNodeId("B"));
            }

            const live = new Set<string>(storedB === "live" ? ["B"] : []);
            const nodes = await store.nodes.NrbDrawn.bulkUpsertById(
              set.map(({ id, key, slug, at }) => {
                // A node that holds no claim yet has to state its date.
                const date = at ?? (live.has(id) ? undefined : 0);
                live.add(id);
                return {
                  id,
                  props: {
                    key: `${id}${key}`,
                    slug: `${id}${slug}`,
                    ...(date === undefined ? {} : { at: drawnDate(id, date) }),
                  },
                };
              }),
            );

            const { claims } = await stored(root, graphId, false);
            const held = claims.map(
              (claim) =>
                JSON.parse(claim) as Readonly<{
                  constraint_name: string;
                  node_id: string;
                  key: string;
                }>,
            );
            const keysOf = (id: string, field: string) =>
              held
                .filter(
                  (claim) =>
                    claim.node_id === id &&
                    claim.constraint_name === `nrb_drawn_${field}`,
                )
                .map(({ key }) => key);
            for (const node of new Map(
              nodes.map((written) => [written.id, written]),
            ).values()) {
              expect(keysOf(node.id, "key")).toEqual([node.key]);
              expect(keysOf(node.id, "slug")).toEqual([node.slug]);
              // Keyed by the `Date` as it was stated, not by the stored text.
              expect(keysOf(node.id, "at")).toEqual([
                JSON.stringify(new Date(node.at as string | Date)),
              ]);
            }
          },
        ),
        {
          numRuns: propertyRuns({ ci: 150, local: 100 }),
          endOnFailure: true,
        },
      );
    });

    it("keeps the claim an earlier write of a repeated id took and a later one left alone", async () => {
      const root = context.getBackend();
      const NrbDated = defineNode("NrbDated", {
        schema: z.object({ slug: z.string(), at: z.unknown().optional() }),
      });
      const graphId = nextGraphId();
      const [store] = await createStoreWithSchema(
        defineGraph({
          id: graphId,
          nodes: {
            NrbDated: {
              type: NrbDated,
              unique: [datedKey("slug"), datedKey("at")],
            },
          },
          edges: {},
        }),
        rewritingCreated(root, "A"),
        { coalesceUnchangedUpserts: false },
      );
      const at = new Date("2026-01-02T03:04:05.000Z");

      await store.nodes.NrbDated.bulkUpsertById([
        { id: "A", props: { slug: "first", at: "old" } },
        { id: "B", props: { slug: "other", at: "other" } },
        { id: "A", props: { slug: "second", at } },
        // Reads `at` back as text, which a claim would be keyed by otherwise.
        { id: "A", props: { slug: "third" } },
      ]);

      const { claims } = await stored(root, graphId, false);
      const held = claims.map((claim) => JSON.parse(claim) as { key: string });
      expect(held).toHaveLength(4);
      expect(held.map(({ key }) => key)).toContain("third");
      await expect(
        store.nodes.NrbDated.create({ slug: "fourth", at }),
      ).rejects.toThrow(UniquenessError);
      await store.nodes.NrbDated.create({ slug: "second", at: "old" });
    });

    it("saves nothing of a set that loses one of its keys to a peer", async () => {
      const root = context.getBackend();
      let racing = false;
      const port = withTransactions(root, (target) => {
        // A peer takes the second node's key after the set was judged.
        const loseKey = async (claims: readonly InsertUniqueParams[]) => {
          const lost = claims.find(({ nodeId }) => nodeId === "n1");
          if (!racing || lost === undefined) return;
          racing = false;
          await target.insertUnique({ ...lost, nodeId: "peer" });
        };
        return deriveBackend(
          projectBackendWithout(target, ["updateResolvedNodesBatch"]),
          {
            capabilities: target.capabilities,
            insertUnique: async (claim) => {
              await loseKey([claim]);
              await target.insertUnique(claim);
            },
            insertUniqueBatch: async (claims) => {
              await loseKey(claims);
              await requireDefined(target.insertUniqueBatch)(claims);
            },
          },
        );
      });
      const graphId = nextGraphId();
      const store = await openStore(port, graphId, false);
      const inputs = ["n0", "n1"].map((id) => ({ id, props: { key: id } }));
      await store.nodes.NrbAccount.bulkCreate(inputs);
      await store.nodes.NrbAccount.bulkDelete([asNodeId("n0"), asNodeId("n1")]);
      racing = true;

      const outcome = await settledOutcome(() =>
        store.transaction(async (tx) => {
          await expect(
            tx.nodes.NrbAccount.bulkUpsertById(inputs),
          ).rejects.toThrow(UniquenessError);
        }),
      );
      const { claims } = await stored(root, graphId, false);
      expect(outcome).toMatchObject({ code: "TRANSACTION_DOOMED" });
      // The spirit's disjointness claim alone.
      expect(claims).toHaveLength(1);
      await expect(store.nodes.NrbAccount.count()).resolves.toBe(0);
    });

    it("writes one node at a time when a port that cannot move a batch's claims finds the nodes restored already", async () => {
      const root = context.getBackend();
      const graphId = nextGraphId();
      let staleReads = 0;
      const port = withTransactions(root, (target) =>
        deriveBackend(
          projectBackendWithout(target, ["hardDeleteUniquesByNodeIds"]),
          {
            capabilities: target.capabilities,
            // The read that plans the upsert sees both nodes still deleted; a
            // peer restores them before the read that locks them.
            getNodes: async (...args) => {
              const rows = await requireDefined(target.getNodes)(...args);
              if (staleReads === 0) return rows;
              staleReads -= 1;
              return rows.map((row) => ({
                ...row,
                deleted_at: TIME.toISOString(),
              }));
            },
          },
        ),
      );
      const store = await openStore(port, graphId, false);
      const inputs = ["n0", "n1"].map((id) => ({
        id,
        props: { key: id, note: "before" },
      }));
      await store.nodes.NrbAccount.bulkCreate(inputs);

      staleReads = 1;
      await expect(
        store.nodes.NrbAccount.bulkUpsertById(
          inputs.map(({ id, props }) => ({
            id,
            props: { ...props, note: "after" },
          })),
        ),
      ).resolves.toMatchObject([
        { id: "n0", note: "after", meta: { version: 2 } },
        { id: "n1", note: "after", meta: { version: 2 } },
      ]);

      expect(staleReads).toBe(0);
      const { claims } = await stored(root, graphId, false);
      expect(claims).toHaveLength(3);
    });
  });
}
