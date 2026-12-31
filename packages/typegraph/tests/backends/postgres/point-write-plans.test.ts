/**
 * An operation on one row must not read its neighbours. Statement counts and
 * results cannot show that it does: the plan is the only evidence, so the
 * server's own `auto_explain` reports what each statement read.
 */
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";

import {
  createStoreWithSchema,
  defineEdge,
  defineGraph,
  defineNode,
} from "../../../src";
import { createPostgresBackend } from "../../../src/backend/drizzle/postgres";
import { requireDefined } from "../../../src/utils/presence";
import { provisionPostgresTestDatabase } from "../../postgres-test-database";

const TEST_DATABASE_URL = await provisionPostgresTestDatabase(import.meta.url);

const ROWS = 1000;
/** Far above what any of these operations needs, far below {@link ROWS}. */
const ROW_READ_CEILING = 100;

const Person = defineNode("Person", {
  schema: z.object({ name: z.string(), email: z.string() }),
});
const Account = defineNode("Account", {
  schema: z.object({ email: z.string() }),
});
const knows = defineEdge("knows", {
  schema: z.object({ weight: z.number() }),
});
const graph = defineGraph({
  id: "point_write_plans",
  nodes: {
    Person: { type: Person },
    Account: {
      type: Account,
      unique: [
        {
          name: "email",
          fields: ["email"],
          scope: "kind",
          collation: "binary",
        },
      ],
    },
  },
  edges: { knows: { type: knows, from: [Person], to: [Person] } },
});

type PlanNode = Readonly<{
  "Node Type": string;
  "Index Name"?: string;
  "Actual Rows": number;
  "Actual Loops": number;
  "Rows Removed by Filter"?: number;
  "Rows Removed by Join Filter"?: number;
  Plans?: readonly PlanNode[];
}>;

function planNodes(node: PlanNode): readonly PlanNode[] {
  return [node, ...(node.Plans ?? []).flatMap((child) => planNodes(child))];
}

function rowsRead(node: PlanNode): number {
  return (
    (node["Actual Rows"] +
      (node["Rows Removed by Filter"] ?? 0) +
      (node["Rows Removed by Join Filter"] ?? 0)) *
    node["Actual Loops"]
  );
}

async function openFixture(pool: Pool, notices: string[]) {
  const backend = createPostgresBackend(drizzle(pool), { vector: false });
  await backend.bootstrapTables?.();
  // The test decides when the planner has statistics.
  for (const table of ["nodes", "edges", "node_uniques"])
    await pool.query(
      `ALTER TABLE typegraph_${table} SET (autovacuum_enabled = off)`,
    );
  const [store] = await createStoreWithSchema(graph, backend);
  const people = [];
  const accounts = [];
  const edges = [];
  // Batches small enough not to trigger the store's own statistics refresh.
  for (let start = 0; start < ROWS; start += 50) {
    const indexes = Array.from({ length: 50 }, (_, index) => start + index);
    const members = await store.nodes.Person.bulkCreate(
      indexes.map((index) => ({
        props: { name: `p${index}`, email: `p${index}` },
      })),
    );
    people.push(...members);
    accounts.push(
      ...(await store.nodes.Account.bulkCreate(
        indexes.map((index) => ({ props: { email: `a${index}` } })),
      )),
    );
    edges.push(
      ...(await store.edges.knows.bulkCreate(
        members.map((member) => ({
          from: member,
          to: requireDefined(members[0]),
          props: { weight: 1 },
        })),
      )),
    );
  }

  /** The plan nodes of the statements of `run` that name `relation`. */
  async function plansOf(
    run: () => Promise<unknown>,
    relation = "",
  ): Promise<readonly PlanNode[]> {
    await pool.query("LOAD 'auto_explain'");
    await pool.query("SET auto_explain.log_min_duration = 0");
    await pool.query("SET auto_explain.log_analyze = on");
    await pool.query("SET auto_explain.log_format = json");
    await pool.query("SET client_min_messages = log");
    notices.length = 0;
    await run();
    const plans = notices.flatMap((notice) => {
      const start = notice.indexOf("plan:");
      if (start === -1 || !notice.includes(relation)) return [];
      const parsed = JSON.parse(
        notice.slice(notice.indexOf("{", start)),
      ) as Readonly<{ Plan: PlanNode }>;
      return [parsed.Plan];
    });
    await pool.query("SET client_min_messages = notice");
    expect(plans.length).toBeGreaterThan(0);
    return plans.flatMap((plan) => planNodes(plan));
  }

  /** The most rows a plan node of `run`, or of its statements naming `relation`, read. */
  async function widestRead(
    run: () => Promise<unknown>,
    relation?: string,
  ): Promise<number> {
    const nodes = await plansOf(run, relation);
    return Math.max(...nodes.map((node) => rowsRead(node)));
  }

  return { store, people, accounts, edges, plansOf, widestRead };
}

describe.runIf(process.env["POSTGRES_URL"])("point operation plans", () => {
  let pool: Pool;
  let fixture: Awaited<ReturnType<typeof openFixture>>;

  beforeAll(async () => {
    const notices: string[] = [];
    // One connection, so the settings above cover every statement.
    pool = new Pool({ connectionString: TEST_DATABASE_URL, max: 1 });
    pool.on("connect", (client) => {
      client.on("notice", (notice) => {
        notices.push(notice.message ?? "");
      });
    });
    fixture = await openFixture(pool, notices);
  }, 60_000);

  afterAll(async () => {
    await pool.end();
  });

  // First: the tables have no statistics until the next block analyzes them.
  it("updates one node without reading its kind before the first ANALYZE", async () => {
    const statistics = await pool.query(
      "SELECT 1 FROM pg_stats WHERE tablename = 'typegraph_nodes'",
    );
    expect(statistics.rowCount).toBe(0);
    const { store, people, widestRead } = fixture;
    const target = requireDefined(people[500]);

    const read = await widestRead(() =>
      store.nodes.Person.update(target.id, { name: "renamed" }),
    );

    expect(read).toBeLessThan(ROW_READ_CEILING);
  });

  it("updates a set of edges without reading their kind once per edge before the first ANALYZE", async () => {
    const { store, edges, widestRead } = fixture;
    const targets = edges.slice(500, 550);

    const read = await widestRead(() =>
      store.edges.knows.bulkUpsertById(
        targets.map((edge) => ({
          id: edge.id,
          from: { kind: edge.fromKind, id: edge.fromId },
          to: { kind: edge.toKind, id: edge.toId },
          props: { weight: 3 },
        })),
      ),
    );

    // The reads of a set may take one pass over the kind without statistics.
    expect(read).toBeLessThanOrEqual(ROWS);
  });

  it("updates a set of nodes without reading the table once per node before the first ANALYZE", async () => {
    const { store, people, accounts, widestRead } = fixture;

    const plain = await widestRead(() =>
      store.nodes.Person.bulkUpsertById(
        people.slice(500, 550).map(({ id, email }) => ({
          id,
          props: { name: "renamed", email },
        })),
      ),
    );
    const claimed = await widestRead(() =>
      store.nodes.Account.bulkUpsertById(
        accounts.slice(700, 750).map(({ id, email }) => ({
          id,
          props: { email: `${email} moved` },
        })),
      ),
    );

    // Without statistics a set may take one pass over both kinds of the table.
    const onePass = 2 * ROWS + ROW_READ_CEILING;
    expect(plain).toBeLessThan(onePass);
    expect(claimed).toBeLessThan(onePass);
  });

  it("creates a set of claimed nodes without reading a table once per node before the first ANALYZE", async () => {
    const { store, widestRead } = fixture;

    const read = await widestRead(() =>
      store.nodes.Account.bulkCreate(
        Array.from({ length: 50 }, (_, index) => ({
          id: `claimed-${index}`,
          props: { email: `claimed${index}` },
        })),
      ),
    );

    // One pass over both kinds and the rows this test and its neighbours add.
    expect(read).toBeLessThan(2 * ROWS + 2 * ROW_READ_CEILING);
  });

  it("finds a node by its constraint without reading its kind before the first ANALYZE", async () => {
    const { store, accounts, widestRead } = fixture;

    const read = await widestRead(async () => {
      const found = await store.nodes.Account.findByConstraint("email", {
        email: "a500",
      });
      expect(found?.id).toBe(requireDefined(accounts[500]).id);
    });

    expect(read).toBeLessThan(ROW_READ_CEILING);
  });

  it("locks the endpoints of a set of edges through the id index before the first ANALYZE", async () => {
    const { store, people, plansOf } = fixture;
    // Without statistics the planner goes by the size of the table alone, and
    // a small one hides which index it would take.
    await pool.query(
      `INSERT INTO typegraph_nodes
         (graph_id, kind, id, props, version, created_at, updated_at)
       SELECT 'other_graph', 'Person', md5(number::text), '{}', 1, now(), now()
       FROM generate_series(1, 40000) AS number`,
    );

    const nodes = await plansOf(
      () =>
        store.edges.knows.bulkInsert(
          people.slice(100, 150).map((person) => ({
            from: person,
            to: requireDefined(people[99]),
            props: { weight: 1 },
          })),
        ),
      "locked_endpoints",
    );

    // An index that leads to the id only behind other columns reads the kind
    // without reporting a row it read in vain, so the index itself is checked.
    const indexes = nodes
      .map((node) => node["Index Name"])
      .filter((name) => name?.startsWith("typegraph_nodes_"));
    expect(new Set(indexes)).toEqual(new Set(["typegraph_nodes_id_idx"]));
  });

  it("reads only the rows each operation names on analyzed tables", async () => {
    await pool.query("ANALYZE");
    const { store, people, accounts, edges, widestRead } = fixture;
    const person = (index: number) => requireDefined(people[index]);
    const account = (index: number) => requireDefined(accounts[index]);
    const edge = (index: number) => requireDefined(edges[index]);
    const operations = {
      create: () => store.nodes.Person.create({ name: "n", email: "n" }),
      getByIds: () =>
        store.nodes.Person.getByIds([person(601).id, person(602).id]),
      update: () => store.nodes.Person.update(person(603).id, { name: "u" }),
      findByConstraint: () =>
        store.nodes.Account.findByConstraint("email", { email: "a501" }),
      bulkFindByConstraint: () =>
        store.nodes.Account.bulkFindByConstraint("email", [
          { props: { email: "a502" } },
          { props: { email: "a503" } },
        ]),
      compareAndSet: () =>
        store.nodes.Person.compareAndSet(person(604).id, {
          expected: { name: "p604" },
          patch: { name: "c" },
        }),
      upsert: () =>
        store.nodes.Person.upsertById(person(605).id, {
          name: "s",
          email: "s",
        }),
      setUpdate: () =>
        store.nodes.Person.bulkUpsertById(
          [person(617), person(618)].map(({ id }) => ({
            id,
            props: { name: "t", email: "t" },
          })),
        ),
      claimedSetUpdate: () =>
        store.nodes.Account.bulkUpsertById(
          [account(617), account(618)].map(({ id, email }) => ({
            id,
            props: { email: `${email} moved` },
          })),
        ),
      claimedCreate: () => store.nodes.Account.create({ email: "new" }),
      claimedUpdate: () =>
        store.nodes.Account.update(account(606).id, { email: "moved" }),
      claimedDelete: () => store.nodes.Account.delete(account(607).id),
      claimedBulkDelete: () =>
        store.nodes.Account.bulkDelete([account(608).id, account(609).id]),
      edgeCreate: () =>
        store.edges.knows.create(person(610), person(611), { weight: 1 }),
      edgeUpdate: () => store.edges.knows.update(edge(612).id, { weight: 2 }),
      edgeSetUpdate: () =>
        store.edges.knows.bulkUpsertById(
          [edge(615), edge(616)].map((stored) => ({
            id: stored.id,
            from: { kind: stored.fromKind, id: stored.fromId },
            to: { kind: stored.toKind, id: stored.toId },
            props: { weight: 4 },
          })),
        ),
      edgeDelete: () => store.edges.knows.delete(edge(613).id),
      edgeFindFrom: () => store.edges.knows.findFrom(person(614)),
    };

    const reads: Record<string, number> = {};
    for (const [name, run] of Object.entries(operations))
      reads[name] = await widestRead(run);

    expect(
      Object.entries(reads).filter(([, read]) => read >= ROW_READ_CEILING),
    ).toEqual([]);
  });

  it("checks a set of created nodes without reading the set once per node", async () => {
    const { store, widestRead } = fixture;
    const members = 80;
    // After a bulk load every row has one of a few timestamps, so the planner
    // expects a new timestamp to match no row and starts from there if it can.
    await pool.query(
      "UPDATE typegraph_nodes SET updated_at = '2026-01-01T00:00:00Z'",
    );
    await pool.query("ANALYZE typegraph_nodes");
    // At this size a hash join costs the planner about as much as a nested
    // loop. Without the alternatives, the test sees which side it loops over:
    // the set, looking each node up, or the nodes, reading the set for each.
    await pool.query("SET enable_hashjoin = off");
    await pool.query("SET enable_mergejoin = off");

    const read = await widestRead(
      () =>
        store.nodes.Account.bulkCreate(
          Array.from({ length: members }, (_, index) => ({
            props: { email: `created ${index}` },
          })),
        ),
      "expected_postimages",
    );
    await pool.query("RESET enable_hashjoin");
    await pool.query("RESET enable_mergejoin");

    // One pass over both kinds of the table, or the claims of both, is allowed.
    const onePass = 2 * ROWS + 2 * ROW_READ_CEILING;
    expect(read).toBeLessThan(onePass);
    expect(members * members).toBeGreaterThan(onePass);
  });
});
