import type Database from "better-sqlite3";
import { expect, it } from "vitest";
import { z } from "zod";

import { createAdapterStoreWithSchema, defineGraph, defineNode } from "../src";
import { createLocalSqliteBackend } from "../src/backend/sqlite/local";

const Item = defineNode("Item", { schema: z.object({ value: z.number() }) });
const graph = defineGraph({
  id: "schema_fence_width",
  nodes: { Item: { type: Item } },
  edges: {},
});

// The schema document grows with the graph, so a write that reads it costs
// more the larger the schema is, for a version comparison.
it("fences writes on the schema version without reading the document", async () => {
  const { backend, db } = createLocalSqliteBackend();
  const client = (db as unknown as { $client: Database.Database }).$client;
  try {
    const [store] = await createAdapterStoreWithSchema(graph, backend);
    const item = await store.nodes.Item.create({ value: 1 });
    const prototype = Object.getPrototypeOf(client.prepare("SELECT 1")) as {
      all: (...args: readonly unknown[]) => readonly object[];
    };
    const original = prototype.all;
    const fences: string[][] = [];
    prototype.all = function (this: Readonly<{ source: string }>, ...args) {
      const rows = Reflect.apply(original, this, args);
      if (this.source.includes('FROM "typegraph_schema_versions"')) {
        fences.push(rows.flatMap((row) => Object.keys(row)));
      }
      return rows;
    };
    try {
      await store.nodes.Item.update(item.id, { value: 2 });
      await store.transaction((tx) =>
        tx.nodes.Item.update(item.id, { value: 3 }),
      );
      client.exec("BEGIN IMMEDIATE");
      await store.withTransaction(db).nodes.Item.create({ value: 4 });
      client.exec("COMMIT");
    } finally {
      prototype.all = original;
    }
    expect(fences).toEqual([["version"], ["version"], ["version"]]);
  } finally {
    await backend.close();
  }
});
