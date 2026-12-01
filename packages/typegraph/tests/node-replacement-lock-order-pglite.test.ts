/**
 * The portable `bulkReplaceById` (here reached through revision tracking, which
 * the atomic replacement does not serve) locks every member row its partition
 * read finds, for the update planned from it. It takes the schema and graph
 * write fences first, in the one lock order every managed write takes: an
 * ordinary update takes the graph fence and then its row, so a replacement
 * that locked its rows first and the graph fence later could deadlock with it.
 *
 * REVERT CHECK: with the collection's partition read run directly in the
 * owned transaction instead of through `runReplacementPartition`
 * (`node-collection.ts`), the partition's `FOR NO KEY UPDATE` read comes
 * before the graph write fence and both cases fail.
 */
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";

import { createStoreWithSchema, defineGraph, defineNode } from "../src";
import { createPostgresBackend } from "../src/backend/drizzle/postgres";

const Item = defineNode("Item", {
  schema: z.object({ name: z.string() }),
});

const graph = defineGraph({
  id: "node_replacement_lock_order",
  nodes: { Item: { type: Item } },
  edges: {},
});

/** Records every statement the client runs, inside its transactions too. */
function recordQueries(client: PGlite, statements: string[]): void {
  const query = client.query.bind(client);
  const transaction = client.transaction.bind(client);
  client.query = ((sqlText: string, params?: unknown[], options?: never) => {
    statements.push(sqlText);
    return query(sqlText, params, options);
  }) as PGlite["query"];
  client.transaction = ((run: Parameters<PGlite["transaction"]>[0]) =>
    transaction((tx) => {
      const txQuery = tx.query.bind(tx);
      tx.query = ((sqlText: string, params?: unknown[], options?: never) => {
        statements.push(sqlText);
        return txQuery(sqlText, params, options);
      }) as typeof tx.query;
      return run(tx);
    })) as PGlite["transaction"];
}

/** A property of a node a read returned, or `undefined` when none was. */
function propertyOf(node: unknown, key: string): unknown {
  return (node as Readonly<Record<string, unknown>> | undefined)?.[key];
}

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

const GRAPH_FENCE = /pg_advisory_xact_lock\(.*\)/u;

/** The order the replacement's lock statements ran in. */
function lockOrder(statements: readonly string[]): readonly string[] {
  return statements.flatMap((statement) => {
    if (statement.includes("typegraph:recorded-clock")) return [];
    if (GRAPH_FENCE.test(statement) && statement.includes("schema_fence")) {
      return ["schema fence and graph fence"];
    }
    if (statement.includes("FOR NO KEY UPDATE")) return ["node row lock"];
    return [];
  });
}

describe("the portable bulkReplaceById lock order", () => {
  for (const receiver of ["root", "transaction"] as const) {
    it(`takes the graph write fence before it locks a member row (${receiver})`, async () => {
      const statements: string[] = [];
      const client = await PGlite.create();
      closers.push(() => client.close());
      recordQueries(client, statements);
      const backend = createPostgresBackend(drizzle(client));
      const [store] = await createStoreWithSchema(graph, backend, {
        revisionTracking: true,
      });
      await store.nodes.Item.create({ name: "before" }, { id: "item-a" });

      statements.length = 0;
      const items = [
        { id: "item-a", props: { name: "replaced" } },
        { id: "item-new", props: { name: "created" } },
      ];
      await (receiver === "root" ?
        store.nodes.Item.bulkReplaceById(items)
      : store.transaction((tx) => tx.nodes.Item.bulkReplaceById(items)));

      const order = lockOrder(statements);
      expect(order[0]).toBe("schema fence and graph fence");
      expect(order).toContain("node row lock");
      expect(
        propertyOf(await store.nodes.Item.getById("item-a" as never), "name"),
      ).toBe("replaced");
    });
  }
});
