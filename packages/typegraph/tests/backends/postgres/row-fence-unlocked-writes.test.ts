/**
 * Writes under a declared `row` fence, each against a writer that commits
 * while they wait, on a real PostgreSQL server at READ COMMITTED.
 *
 * - The claim purge names the edges in the DELETE's own predicate, which
 *   PostgreSQL checks again after the wait. MUTATION CHECK: render the locking
 *   form of `buildPurgeEdgeClaims` (claims named through a subquery) with an
 *   empty lock clause. The new owner's claim is deleted with the old edge.
 * - A batch node update is all-or-nothing, which one statement without row
 *   locks is not, so the backend has no such member and the store writes row by
 *   row. MUTATION CHECK: offer `updateResolvedNodesBatch` under `fence-row`.
 *   The store then refuses its partial result.
 * - A managed write waits for a schema change and refuses the version it
 *   replaced. The fence is a statement of its own, so no fused program may run
 *   without it. MUTATION CHECK: make `statementCarriesSchemaFence` accept
 *   `row`. Six root writes and the heterogeneous upsert batch, through the store
 *   and on the backend itself, commit against a schema version that is being
 *   replaced.
 *
 * Skipped automatically when `POSTGRES_URL` is unset.
 */
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";

import {
  asEdgeId,
  asNodeId,
  createAdapterStoreWithSchema,
  createStore,
  defineEdge,
  defineGraph,
  defineNode,
} from "../../../src";
import { hasAtomicMutationProgramRegistration } from "../../../src/backend/capabilities/atomic-mutation-program";
import { hasAtomicSqlProgramRegistration } from "../../../src/backend/capabilities/atomic-sql-program";
import { generatePostgresMigrationSQL } from "../../../src/backend/drizzle/ddl";
import { createPostgresBackend } from "../../../src/backend/postgres";
import type { TransactionBackend } from "../../../src/backend/types";
import { sql as portableSql } from "../../../src/query/sql-fragment";
import { asCompiledStatementSql } from "../../../src/query/sql-intent";
import { requireDefined } from "../../../src/utils/presence";
import { readEdgeClaimRows } from "../../edge-claim-rows";
import { provisionPostgresTestDatabase } from "../../postgres-test-database";
import {
  poolApplicationName,
  raceAgainstHeldTransaction,
  requireValue,
  summarizeRace,
} from "./held-transaction-race";

const TEST_DATABASE_URL = await provisionPostgresTestDatabase(import.meta.url);

const HOLDER = "row-fence-holder";
const CONTENDER = "row-fence-contender";

const Person = defineNode("Person", { schema: z.object({ name: z.string() }) });
/** Bounds its source, so every edge holds one claim. */
const manages = defineEdge("manages", { schema: z.object({}) });
const graph = defineGraph({
  id: "row-fence-unlocked-writes",
  nodes: { Person: { type: Person } },
  edges: {
    manages: {
      type: manages,
      from: [Person],
      to: [Person],
      cardinality: "one",
    },
  },
});
/** A managed graph, whose writes hold the schema fence. */
const managedGraph = defineGraph({
  id: "row-fence-managed-writes",
  nodes: { Person: { type: Person } },
  edges: { manages: { type: manages, from: [Person], to: [Person] } },
});
const WAITED_AND_COMMITTED = {
  contenderState: "blocked",
  holder: "ok",
  contender: "ok",
} as const;

const person = (id: string) => ({ kind: "Person", id }) as const;

let pools: Readonly<{ first: Pool; second: Pool }> | undefined;

function requirePools(): NonNullable<typeof pools> {
  return requireDefined(pools, "PostgreSQL pools were not initialized");
}

const ROW_FENCE = {
  writeFence: { mechanism: "row", drain: "table-lock", conflict: "wait" },
} as const;

function rowFencedBackend(pool: Pool) {
  return createPostgresBackend(drizzle(pool), {
    vector: false,
    capabilities: ROW_FENCE,
  });
}

function readRegistrations(target: TransactionBackend) {
  return Promise.resolve({
    declares: target.capabilities.execution.atomicBatch,
    transport: hasAtomicSqlProgramRegistration(target),
    programs: hasAtomicMutationProgramRegistration(target),
  });
}

/**
 * Without managed schema: a managed store's write holds the graph's schema
 * fence row, which admits one writer per graph and leaves nothing to race.
 */
function openStore(pool: Pool) {
  return createStore(graph, rowFencedBackend(pool));
}

async function openHistory(pool: Pool) {
  const [store] = await createAdapterStoreWithSchema(
    managedGraph,
    rowFencedBackend(pool),
    { history: true },
  );
  return store;
}

beforeAll(async () => {
  if (!process.env["POSTGRES_URL"]) return;
  const first = new Pool({
    connectionString: TEST_DATABASE_URL,
    ...poolApplicationName(HOLDER),
  });
  const second = new Pool({
    connectionString: TEST_DATABASE_URL,
    ...poolApplicationName(CONTENDER),
  });
  await first.query(generatePostgresMigrationSQL());
  pools = { first, second };
});

afterAll(async () => {
  if (pools === undefined) return;
  await pools.first.end();
  await pools.second.end();
});

beforeEach(async () => {
  if (pools === undefined) return;
  await pools.first.query(
    "TRUNCATE typegraph_edge_claims, typegraph_edges, typegraph_nodes",
  );
});

describe.runIf(process.env["POSTGRES_URL"])(
  "batch writes without row locks (PostgreSQL)",
  () => {
    // MUTATION CHECK: drop the member check in `writeRestoringNodeUpdateSet`.
    // The set is then judged for a batch this backend has no member for, and
    // judged again for the row-by-row writes.
    it("evaluates the schema of a restored node once, though no batch writes it", async () => {
      let evaluations = 0;
      const Stamped = defineNode("Stamped", {
        schema: z.object({
          stamp: z.string().transform((text) => {
            evaluations += 1;
            return text;
          }),
        }),
      });
      const store = createStore(
        defineGraph({
          id: "row-fence-restores",
          nodes: {
            Stamped: {
              type: Stamped,
              unique: [
                {
                  name: "stamp",
                  fields: ["stamp"],
                  scope: "kind",
                  collation: "binary",
                },
              ],
            },
          },
          edges: {},
        }),
        rowFencedBackend(requirePools().first),
      );
      const inputs = ["a", "b", "c"].map((id) => ({
        id,
        props: { stamp: id },
      }));
      await store.nodes.Stamped.bulkCreate(inputs);
      await store.nodes.Stamped.bulkDelete(
        inputs.map(({ id }) => asNodeId(id)),
      );
      evaluations = 0;

      const restored = await store.nodes.Stamped.bulkUpsertById(inputs);

      expect(restored.map(({ stamp }) => stamp)).toEqual(["a", "b", "c"]);
      expect(evaluations).toBe(inputs.length);
    });

    it("a claim purge keeps a claim another edge took over while it waited", async () => {
      const { first, second } = requirePools();
      const creator = openStore(first);
      const deleter = openStore(second);
      for (const id of ["a", "b", "c"]) {
        await creator.nodes.Person.create({ name: id }, { id });
      }
      await creator.edges.manages.create(
        person("a"),
        person("b"),
        {},
        { id: "old" },
      );
      await creator.edges.manages.delete(asEdgeId<typeof manages>("old"));

      const race = await raceAgainstHeldTransaction({
        probe: first,
        holderApplication: HOLDER,
        contenderApplication: CONTENDER,
        holder: (holdOpen) =>
          creator.transaction(async (tx) => {
            await tx.edges.manages.create(
              person("a"),
              person("c"),
              {},
              { id: "new" },
            );
            await holdOpen();
          }),
        contender: () =>
          deleter.edges.manages.bulkHardDelete([
            asEdgeId<typeof manages>("old"),
          ]),
      });
      expect(summarizeRace(race)).toEqual(WAITED_AND_COMMITTED);

      const claims = await readEdgeClaimRows(
        createPostgresBackend(drizzle(first)),
        graph.id,
      );
      expect(claims.map((claim) => claim.edge_id)).toEqual(["new"]);
    }, 30_000);

    it("a batch update writes every row although another writer changed one meanwhile", async () => {
      const { first, second } = requirePools();
      const store = openStore(second);
      await store.nodes.Person.bulkCreate([
        { id: "a", props: { name: "a" } },
        { id: "b", props: { name: "b" } },
      ]);
      const race = await raceAgainstHeldTransaction({
        probe: first,
        holderApplication: HOLDER,
        contenderApplication: CONTENDER,
        // A writer that takes no fence row, as another program could.
        holder: (holdOpen) =>
          drizzle(first).transaction(async (tx) => {
            await tx.execute(
              sql`UPDATE typegraph_nodes SET version = version + 1 WHERE graph_id = ${graph.id} AND id = 'b'`,
            );
            await holdOpen();
          }),
        contender: () =>
          store.nodes.Person.bulkUpsertById([
            { id: "a", props: { name: "a2" } },
            { id: "b", props: { name: "b2" } },
          ]),
      });
      expect(summarizeRace(race)).toEqual(WAITED_AND_COMMITTED);
      expect(
        requireValue(race.contender).map((row) => [row.name, row.meta.version]),
      ).toEqual([
        ["a2", 2],
        ["b2", 3],
      ]);
    }, 30_000);

    it("offers no batch node update, which it could not keep all-or-nothing", async () => {
      const { first } = requirePools();
      const fenced = rowFencedBackend(first);
      const bundled = createPostgresBackend(drizzle(first), { vector: false });
      const offered = (backend: typeof fenced) =>
        backend.transaction((tx) =>
          Promise.resolve([
            backend.updateResolvedNodesBatch !== undefined,
            tx.updateResolvedNodesBatch !== undefined,
          ]),
        );
      expect(await offered(fenced)).toEqual([false, false]);
      expect(await offered(bundled)).toEqual([true, true]);
    });

    it.each([
      { fence: "a row fence", capabilities: ROW_FENCE, programs: false },
      { fence: "the bundled fence", capabilities: {}, programs: true },
    ])(
      "keeps the atomic statement transport on every transaction wrapper under $fence",
      async ({ capabilities, programs }) => {
        const backend = createPostgresBackend(drizzle(requirePools().first), {
          vector: false,
          capabilities,
        });
        const expected = { declares: "session", transport: true, programs };
        expect({
          opened: await backend.transaction(readRegistrations),
          readOnly: await backend.transaction(readRegistrations, {
            accessMode: "read_only",
          }),
          adopted: await backend.transactionWithNative((_, native) =>
            readRegistrations(backend.adoptTransaction(native)),
          ),
        }).toEqual({
          opened: expected,
          readOnly: expected,
          adopted: expected,
        });
      },
    );

    describe.each([false, true])("managed writes (history: %s)", (history) => {
      async function openManaged(pool: Pool) {
        const [store] = await createAdapterStoreWithSchema(
          managedGraph,
          rowFencedBackend(pool),
          { history },
        );
        return store;
      }
      type ManagedStore = Awaited<ReturnType<typeof openManaged>>;

      let historyStore: Awaited<ReturnType<typeof openHistory>> | undefined;
      const writes: Readonly<
        Record<string, (store: ManagedStore) => Promise<unknown>>
      > = {
        "node create": (store) => store.nodes.Person.create({ name: "new" }),
        "node create in a transaction": (store) =>
          store.transaction((tx) => tx.nodes.Person.create({ name: "new" })),
        "node batch create": (store) =>
          store.nodes.Person.bulkCreate([
            { props: { name: "x" } },
            { props: { name: "y" } },
          ]),
        "node upsert": (store) =>
          store.nodes.Person.upsertById("a", { name: "new" }),
        "node batch upsert": (store) =>
          store.nodes.Person.bulkUpsertById([
            { id: "a", props: { name: "a2" } },
            { id: "b", props: { name: "b2" } },
          ]),
        "node update": (store) =>
          store.nodes.Person.update("a" as never, { name: "new" }),
        "node delete": (store) => store.nodes.Person.delete("c" as never),
        "node batch delete": (store) =>
          store.nodes.Person.bulkDelete(["c"] as never),
        "edge create": (store) =>
          store.edges.manages.create(person("a"), person("b"), {}),
        "edge batch create": (store) =>
          store.edges.manages.bulkCreate([
            { from: person("a"), to: person("b"), props: {} },
            { from: person("b"), to: person("a"), props: {} },
          ]),
        ...(history ?
          {
            "heterogeneous node upsert batch": () =>
              requireDefined(historyStore).transaction((tx) =>
                tx.writeNodeUpsertBatch([
                  {
                    kind: "Person",
                    id: "new" as never,
                    props: { name: "new" },
                  },
                ]),
              ),
            "heterogeneous node upsert batch on the backend itself": () =>
              rowFencedBackend(requirePools().second).transaction((tx) =>
                requireDefined(tx.upsertHeterogeneousNodes)({
                  schemaFence: { graphId: managedGraph.id, expectedVersion: 1 },
                  entries: [
                    {
                      kind: "Person",
                      id: "new",
                      props: { name: "new" },
                      updateProps: { name: "new" },
                    },
                  ],
                }),
              ),
          }
        : {}),
      };

      it.each(Object.keys(writes))(
        "%s waits for a schema change and then refuses the version it replaced",
        async (name) => {
          const { first, second } = requirePools();
          await first.query(
            "DELETE FROM typegraph_schema_versions WHERE graph_id = $1",
            [managedGraph.id],
          );
          const store = await openManaged(second);
          historyStore = history ? await openHistory(second) : undefined;
          const write = requireDefined(writes[name]);
          await store.nodes.Person.bulkCreate(
            ["a", "b", "c"].map((id) => ({ id, props: { name: id } })),
          );
          const rows = () =>
            first
              .query(
                "SELECT id, props, version, deleted_at FROM typegraph_nodes WHERE graph_id = $1 ORDER BY id",
                [managedGraph.id],
              )
              .then((result) => result.rows as unknown[]);
          const before = await rows();

          const race = await raceAgainstHeldTransaction({
            probe: first,
            holderApplication: HOLDER,
            contenderApplication: CONTENDER,
            // A schema commit: the fence, then the switch to another version.
            holder: (holdOpen) =>
              rowFencedBackend(first).transaction(async (tx) => {
                await requireDefined(tx.lockSchemaVersionForWrite)({
                  graphId: managedGraph.id,
                  expectedVersion: 1,
                });
                await requireDefined(tx.executeStatement)(
                  asCompiledStatementSql(
                    portableSql`UPDATE typegraph_schema_versions SET version = 2 WHERE graph_id = ${managedGraph.id}`,
                  ),
                );
                await holdOpen();
              }),
            contender: () => write(store),
          });
          expect(summarizeRace(race)).toEqual({
            contenderState: "blocked",
            holder: "ok",
            contender: "StaleVersionError",
          });
          expect(await rows()).toEqual(before);
        },
        30_000,
      );
    });
  },
);
