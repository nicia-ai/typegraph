/**
 * A set of upserts of stored nodes is written by one statement, and only the
 * uniqueness claims that move are rewritten. Its oracle is the same store over a
 * backend without `updateResolvedNodesBatch`, which updates one node at a time.
 * Both run the same generated sets, each on a database of its own, and their
 * outcomes, rows and live claims are compared.
 */
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import {
  createStoreWithSchema,
  defineGraph,
  defineNode,
  searchable,
  UniquenessError,
} from "../src";
import {
  deriveBackend,
  projectBackendWithout,
} from "../src/backend/derive-backend";
import { createLocalPgliteBackend } from "../src/backend/postgres/pglite";
import type { GraphBackend } from "../src/backend/types";
import { requireDefined } from "../src/utils/presence";
import {
  withoutMember,
  withTransactions,
} from "./helpers/narrowed-transactions";
import { propertyRuns } from "./property/run-budget";
import { settledOutcome } from "./recorded-autocommit-paths";
import { createTestBackend } from "./test-utils";

const Account = defineNode("Account", {
  schema: z.object({
    email: z.string().optional(),
    handle: z.string().optional(),
    note: searchable({ language: "english" }).optional(),
  }),
});
const graph = defineGraph({
  id: "node_upsert_batch",
  nodes: {
    Account: {
      type: Account,
      unique: [
        {
          name: "account_email",
          fields: ["email"],
          scope: "kind",
          collation: "binary",
        },
        {
          name: "account_handle",
          fields: ["handle"],
          scope: "kind",
          collation: "caseInsensitive",
        },
      ],
    },
  },
  edges: {},
});

const NODE_IDS = ["n0", "n1", "n2", "n3"] as const;
const TIME = new Date("2026-01-02T03:04:05.000Z");
/** Enough keys that most sets are free of conflicts, few enough that some are not. */
const KEYS = Array.from({ length: 24 }, (_, index) => `k${index}`);

async function openStore(backend: GraphBackend, history: boolean) {
  const [store] = await createStoreWithSchema(graph, backend, { history });
  await store.nodes.Account.bulkCreate(
    NODE_IDS.map((id) => ({ id, props: { email: id, handle: id } })),
  );
  return store;
}
type AccountStore = Awaited<ReturnType<typeof openStore>>;

const entryArb = fc.record({
  id: fc.constantFrom(...NODE_IDS),
  props: fc.record(
    {
      email: fc.constantFrom(...KEYS),
      handle: fc.constantFrom(...KEYS, "K0", "K1"),
      note: fc.constantFrom("red fox", "blue fish"),
    },
    { requiredKeys: [] },
  ),
});
const setArb = fc.uniqueArray(entryArb, {
  selector: ({ id }) => id,
  minLength: 2,
  maxLength: 4,
});

/** Every stored row, without generated ids and without claims given back. */
async function stored(backend: GraphBackend, history: boolean) {
  const read = async (relation: string, where = "") => {
    const result = await requireDefined(backend.executeRaw)<
      Record<string, unknown>
    >(`SELECT * FROM typegraph_${relation} ${where}`, []);
    return result
      .map((row) => JSON.stringify({ ...row, history_id: undefined }))
      .toSorted();
  };
  return {
    nodes: await read("nodes"),
    claims: await read("node_uniques", "WHERE deleted_at IS NULL"),
    history: history ? await read("recorded_nodes") : [],
    found: await requireDefined(backend.executeRaw)(
      "SELECT node_id, content FROM typegraph_node_fulltext ORDER BY node_id",
      [],
    ),
  };
}

const ENGINES = {
  SQLite: () => Promise.resolve(createTestBackend()),
  PGlite: async () => {
    const { backend } = await createLocalPgliteBackend({ vector: false });
    return backend;
  },
} as const;

describe.each(Object.entries(ENGINES))(
  "upserts of stored node sets on %s",
  (_, open) => {
    it.each([false, true])(
      "store what one update per node stores (history: %s)",
      async (history) => {
        vi.useFakeTimers({ now: TIME, toFake: ["Date"] });
        const [batchRoot, singleRoot] = [await open(), await open()];
        try {
          let batches = 0;
          let refusals = 0;
          let sets = 0;
          const batch = await openStore(
            withTransactions(batchRoot, (target) =>
              deriveBackend(target, {
                // Restates what replacing the member withdraws.
                capabilities: target.capabilities,
                updateResolvedNodesBatch: (params) => {
                  batches += 1;
                  return requireDefined(target.updateResolvedNodesBatch)(
                    params,
                  );
                },
              }),
            ),
            history,
          );
          const single = await openStore(
            withoutMember(singleRoot, "updateResolvedNodesBatch"),
            history,
          );
          await fc.assert(
            fc.asyncProperty(setArb, async (set) => {
              sets += 1;
              vi.setSystemTime(TIME.getTime() + sets * 1000);
              const run = (store: AccountStore) =>
                settledOutcome(() =>
                  store.nodes.Account.bulkUpsertById(
                    set.map(({ id, props }) => ({ id, props })),
                  ),
                );
              const [one, separate] = [await run(batch), await run(single)];
              expect(one).toEqual(separate);
              if (!Array.isArray(one)) refusals += 1;
              expect(await stored(batchRoot, history)).toEqual(
                await stored(singleRoot, history),
              );
            }),
            {
              numRuns: propertyRuns({ ci: 150, local: 60 }),
              endOnFailure: true,
            },
          );
          expect(batches).toBeGreaterThan(sets / 10);
          expect(refusals).toBeGreaterThan(sets / 20);
        } finally {
          vi.useRealTimers();
          await batchRoot.close();
          await singleRoot.close();
        }
      },
      60_000,
    );

    it("writes no claim that stays and one statement for all that move", async () => {
      const root = await open();
      try {
        const calls: string[] = [];
        const store = await openStore(
          withTransactions(root, (target) =>
            deriveBackend(target, {
              insertUniqueBatch: (params) => {
                calls.push(`claim ${params.map(({ key }) => key).join(" ")}`);
                return requireDefined(target.insertUniqueBatch)(params);
              },
              hardDeleteUniquesByNodeIds: (params) => {
                calls.push(`release ${params.nodeIds.join(" ")}`);
                return requireDefined(target.hardDeleteUniquesByNodeIds)(
                  params,
                );
              },
              hardDeleteUniquesByConstraints: (params) => {
                calls.push(
                  `release ${params.constraintNames.join(" ")} of ${params.nodeIds.join(" ")}`,
                );
                return requireDefined(target.hardDeleteUniquesByConstraints)(
                  params,
                );
              },
              insertUnique: (params) => {
                calls.push(`claim one ${params.key}`);
                return target.insertUnique(params);
              },
            }),
          ),
          false,
        );
        calls.length = 0;
        const nodes = (emailOf: (id: string) => string) =>
          NODE_IDS.map((id) => ({
            id,
            props: { email: emailOf(id), handle: id, note: "red fox" },
          }));

        await store.nodes.Account.bulkUpsertById(nodes((id) => id));
        expect(calls).toEqual([]);

        await store.nodes.Account.bulkUpsertById(
          nodes((id) => (id === "n1" || id === "n2" ? `${id} moved` : id)),
        );
        expect(calls).toHaveLength(2);
        expect(calls[0]).toBe("release account_email of n1 n2");
        expect(calls[1]).toMatch(/^claim \S*n1 moved\S* \S*n2 moved\S*$/u);
      } finally {
        await root.close();
      }
    });

    it("moves the same claims on a backend that releases them one node at a time", async () => {
      const root = await open();
      try {
        const released: unknown[] = [];
        const store = await openStore(
          withTransactions(root, (target) =>
            deriveBackend(
              projectBackendWithout(target, ["hardDeleteUniquesByConstraints"]),
              {
                releaseUniquesByOwner: (params) => {
                  released.push([params.nodeId, params.constraintNames]);
                  return target.releaseUniquesByOwner(params);
                },
              },
            ),
          ),
          false,
        );
        await store.nodes.Account.bulkUpsertById(
          NODE_IDS.map((id) => ({
            id,
            props: {
              email: id === "n1" || id === "n2" ? `${id} moved` : id,
              handle: id,
            },
          })),
        );
        expect(released).toEqual([
          ["n1", ["account_email"]],
          ["n2", ["account_email"]],
        ]);
        // The keys moved off are free, and the ones kept are still held.
        await store.nodes.Account.create({ email: "n1" });
        await expect(
          store.nodes.Account.create({ handle: "n1" }),
        ).rejects.toThrow(UniquenessError);
        await expect(
          store.nodes.Account.create({ email: "n1 moved" }),
        ).rejects.toThrow(UniquenessError);
      } finally {
        await root.close();
      }
    });
  },
);
