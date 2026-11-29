/**
 * The atomic `bulkCreate` of a caller-supplied id locks that id's node row
 * before it takes the id's unique claim, the order a resurrecting
 * `upsertById` takes them in (its planning read holds the tombstone, then it
 * claims). Before, the program's first statement took the claim and its node
 * statement then waited on the tombstone in `ON CONFLICT DO UPDATE`, so the
 * two could each hold what the other waited on, and PostgreSQL aborted one.
 *
 * The lock is a CTE of the first claim statement (`locked_owner_rows`),
 * consumed by a one-time filter before the claim insert produces a row, so it
 * adds no statement. A folded lock is counted only where that filter reads
 * it: PostgreSQL does not evaluate a CTE the statement never reads. A generated id cannot name an existing row and is not
 * locked.
 *
 * REVERT CHECK: with no owner-row lock collected (`operation-backend-core.ts`)
 * the first claim statement locks no node row and no earlier statement does:
 * every caller-id case fails and the generated-id control passes. Without the
 * lock's binds in the first claim chunk's budget, both bind-budget cases are
 * refused (70 and 118 bound parameters against a limit of 60); without the
 * standalone lock statements the oversized case claims first. With the
 * consuming filter replaced by `TRUE` (the CTE left in the text, unread),
 * every folded case fails.
 */
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";

import { createStoreWithSchema, defineGraph, defineNode } from "../src";
import { createPostgresBackend } from "../src/backend/drizzle/postgres";

const Badge = defineNode("Badge", {
  schema: z.object({ name: z.string(), code: z.string() }),
});

const graph = defineGraph({
  id: "atomic_create_row_lock_order",
  nodes: {
    Badge: {
      type: Badge,
      unique: [
        {
          name: "Badge_code",
          fields: ["code"],
          scope: "kind",
          collation: "binary",
        },
      ],
    },
  },
  edges: {},
});

type RecordedStatement = Readonly<{ sql: string; params: readonly unknown[] }>;

/** Records every statement the client runs, inside its transactions too. */
function recordQueries(client: PGlite, statements: RecordedStatement[]): void {
  const query = client.query.bind(client);
  const transaction = client.transaction.bind(client);
  client.query = ((sqlText: string, params?: unknown[], options?: never) => {
    statements.push({ sql: sqlText, params: params ?? [] });
    return query(sqlText, params, options);
  }) as PGlite["query"];
  client.transaction = ((run: Parameters<PGlite["transaction"]>[0]) =>
    transaction((tx) => {
      const txQuery = tx.query.bind(tx);
      tx.query = ((sqlText: string, params?: unknown[], options?: never) => {
        statements.push({ sql: sqlText, params: params ?? [] });
        return txQuery(sqlText, params, options);
      }) as typeof tx.query;
      return run(tx);
    })) as PGlite["transaction"];
}

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

const MAX_BIND_PARAMETERS = 60;

function badgeIds(count: number): readonly string[] {
  return Array.from(
    { length: count },
    (_, index) => `badge-${String(index).padStart(2, "0")}`,
  );
}

const CLAIM_INSERT = /INSERT INTO "typegraph_node_uniques"/u;
const NODE_ROW_LOCK = /FROM "typegraph_nodes" WHERE [^;]*?FOR NO KEY UPDATE/u;
/**
 * A CTE PostgreSQL only evaluates when the statement reads it: the folded lock
 * counts as taken only where the claim insert's one-time filter consumes it.
 */
const CONSUMED_OWNER_ROW_LOCK =
  /WHERE EXISTS \(SELECT 1 FROM "atomic_node_claim_schema_fence"\)(?: AND \(SELECT COUNT\(\*\) FROM "atomic_node_claim_locked_owner_rows_\d+"\) >= 0)+/u;

/**
 * The acquisitions the statements make, in order: a node-row lock, a claim,
 * or both in one statement (the row lock's CTE first).
 */
function acquisitions(
  statements: readonly RecordedStatement[],
): readonly string[] {
  return statements.flatMap((recorded) => {
    const statement = recorded.sql.replaceAll(/\s+/gu, " ");
    const claims = statement.includes('INSERT INTO "typegraph_node_uniques"');
    const locksRow =
      NODE_ROW_LOCK.test(statement) &&
      (!claims || CONSUMED_OWNER_ROW_LOCK.test(statement));
    if (locksRow && claims) {
      return statement.search(NODE_ROW_LOCK) < statement.search(CLAIM_INSERT) ?
          ["node row lock", "claim"]
        : ["claim", "node row lock"];
    }
    if (locksRow) return ["node row lock"];
    if (claims) return ["claim"];
    return [];
  });
}

async function openStore(maxBindParameters?: number) {
  const statements: RecordedStatement[] = [];
  const client = await PGlite.create();
  closers.push(() => client.close());
  recordQueries(client, statements);
  const backend = createPostgresBackend(
    drizzle(client),
    maxBindParameters === undefined ? undefined : (
      { capabilities: { maxBindParameters } }
    ),
  );
  const [store] = await createStoreWithSchema(graph, backend);
  return { store, statements };
}

describe("the atomic bulkCreate lock order", () => {
  it("locks a tombstoned caller id's row before it takes the claim", async () => {
    const { store, statements } = await openStore();
    await store.nodes.Badge.create(
      { name: "before", code: "code-1" },
      { id: "badge-a" },
    );
    await store.nodes.Badge.delete("badge-a" as never);

    statements.length = 0;
    await store.nodes.Badge.bulkCreate([
      { id: "badge-a", props: { name: "created", code: "code-1" } },
    ]);

    expect(acquisitions(statements).slice(0, 2)).toEqual([
      "node row lock",
      "claim",
    ]);
    const storedA = await store.nodes.Badge.getById("badge-a" as never);
    expect(storedA?.name).toBe("created");
  });

  it("locks the caller ids of a submission mixing a new id and a tombstone before its first claim", async () => {
    const { store, statements } = await openStore();
    await store.nodes.Badge.create(
      { name: "before", code: "code-1" },
      { id: "badge-a" },
    );
    await store.nodes.Badge.delete("badge-a" as never);

    statements.length = 0;
    await store.nodes.Badge.bulkCreate([
      { id: "badge-b", props: { name: "new", code: "code-2" } },
      { id: "badge-a", props: { name: "created", code: "code-1" } },
    ]);

    expect(acquisitions(statements).slice(0, 2)).toEqual([
      "node row lock",
      "claim",
    ]);
    const storedB = await store.nodes.Badge.getById("badge-b" as never);
    expect(storedB?.name).toBe("new");
  });

  it("locks no row for a generated id (control)", async () => {
    const { store, statements } = await openStore();

    statements.length = 0;
    await store.nodes.Badge.bulkCreate([
      { props: { name: "generated", code: "code-3" } },
    ]);

    expect(acquisitions(statements)).toEqual(["claim"]);
  });

  it("budgets the folded lock's binds in the first claim statement", async () => {
    const { store, statements } = await openStore(MAX_BIND_PARAMETERS);
    const ids = badgeIds(12);

    statements.length = 0;
    await store.nodes.Badge.bulkCreate(
      ids.map((id) => ({ id, props: { name: id, code: `code-${id}` } })),
    );

    const claimStatements = statements.filter((statement) =>
      statement.sql.includes('INSERT INTO "typegraph_node_uniques"'),
    );
    expect(claimStatements.length).toBeGreaterThan(1);
    expect(
      statements.filter(
        (statement) => statement.params.length > MAX_BIND_PARAMETERS,
      ),
    ).toEqual([]);
    expect(acquisitions(statements).slice(0, 2)).toEqual([
      "node row lock",
      "claim",
    ]);
    const stored = await store.nodes.Badge.find();
    expect(stored.length).toBe(ids.length);
  });

  it("takes a lock too large to fold in schema-fenced lock statements of its own, in id order, before the first claim", async () => {
    const { store, statements } = await openStore(MAX_BIND_PARAMETERS);
    const ids = badgeIds(MAX_BIND_PARAMETERS);

    statements.length = 0;
    await store.nodes.Badge.bulkCreate(
      ids
        .toReversed()
        .map((id) => ({ id, props: { name: id, code: `code-${id}` } })),
    );

    expect(
      statements.filter(
        (statement) => statement.params.length > MAX_BIND_PARAMETERS,
      ),
    ).toEqual([]);
    const order = acquisitions(statements);
    const firstClaim = order.indexOf("claim");
    expect(order.slice(0, firstClaim)).toEqual([
      "node row lock",
      "node row lock",
    ]);
    const locked = statements
      .filter(
        (statement) =>
          NODE_ROW_LOCK.test(statement.sql.replaceAll(/\s+/gu, " ")) &&
          !statement.sql.includes('INSERT INTO "typegraph_node_uniques"'),
      )
      .flatMap((statement) =>
        statement.params.filter(
          (parameter): parameter is string =>
            typeof parameter === "string" && parameter.startsWith("badge-"),
        ),
      );
    expect(locked).toEqual(ids);
    const stored = await store.nodes.Badge.find();
    expect(stored.length).toBe(ids.length);
  });
});
