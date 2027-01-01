/**
 * The two batch writes that take no row lock under a declared `row` fence,
 * each against a writer that commits while they wait, on a real PostgreSQL
 * server at READ COMMITTED.
 *
 * With row locks the statement holds its rows before it decides anything. A
 * `row` backend cannot, so the statement itself has to be right on the version
 * of a row it finally gets:
 *
 * - The claim purge names the edges in the DELETE's own predicate, which
 *   PostgreSQL checks again after the wait. MUTATION CHECK: render the locking
 *   form of `buildPurgeEdgeClaims` (claims named through a subquery) with an
 *   empty lock clause. The new owner's claim is deleted with the old edge.
 * - The batch node update loses a row another writer changed. Nothing is kept:
 *   the store discards the transaction and runs it again. MUTATION CHECK: drop
 *   the `fence-row` arm of `refusePartialNodeUpdateBatch`. The call fails with
 *   a `ConfigurationError` instead of succeeding.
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
  createStore,
  defineEdge,
  defineGraph,
  defineNode,
} from "../../../src";
import { generatePostgresMigrationSQL } from "../../../src/backend/drizzle/ddl";
import { createPostgresBackend } from "../../../src/backend/postgres";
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

function rowFencedBackend(pool: Pool) {
  return createPostgresBackend(drizzle(pool), {
    vector: false,
    capabilities: {
      writeFence: { mechanism: "row", drain: "table-lock", conflict: "wait" },
    },
  });
}

/**
 * Without managed schema: a managed store's write holds the graph's schema
 * fence row, which admits one writer per graph and leaves nothing to race.
 */
function openStore(pool: Pool) {
  return createStore(graph, rowFencedBackend(pool));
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

    it("a batch update that lost a row to another writer runs again", async () => {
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
        // A writer that takes no fence row, as the one-statement root update.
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
  },
);
