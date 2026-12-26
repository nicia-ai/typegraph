import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";

import type Database from "better-sqlite3";
import { expect, it } from "vitest";
import { z } from "zod";

import {
  createStoreWithSchema,
  defineEdge,
  defineGraph,
  defineNode,
} from "../src";
import { createLocalPgliteBackend } from "../src/backend/postgres/pglite";
import { createLocalSqliteBackend } from "../src/backend/sqlite/local";
import {
  exportGraph,
  importGraph,
  ImportOptionsSchema,
} from "../src/interchange";

const Person = defineNode("Person", { schema: z.object({ name: z.string() }) });
const knows = defineEdge("knows", { schema: z.object({}) });
const graph = defineGraph({
  id: "trusted_sql_sequence_proof",
  nodes: { Person: { type: Person } },
  edges: { knows: { type: knows, from: [Person], to: [Person] } },
});

function captureSqlite(db: unknown, statements: string[]): void {
  const client = (db as { $client: Database.Database }).$client;
  const prepare = client.prepare.bind(client);
  const exec = client.exec.bind(client);
  client.prepare = ((query: string) => {
    const statement = prepare(query);
    return new Proxy(statement, {
      get(target, property) {
        const member: unknown = Reflect.get(target, property, target);
        if (typeof member !== "function") return member;
        if (
          property === "run" ||
          property === "get" ||
          property === "all" ||
          property === "iterate"
        ) {
          return (...params: unknown[]) => {
            statements.push(query);
            return Reflect.apply(member, target, params) as unknown;
          };
        }
        return (...params: unknown[]) =>
          Reflect.apply(member, target, params) as unknown;
      },
    });
  }) as typeof client.prepare;
  client.exec = (query: string) => {
    statements.push(query);
    return exec(query);
  };
}

function capturePglite(
  client: Awaited<ReturnType<typeof createLocalPgliteBackend>>["client"],
  statements: string[],
): void {
  const query = client.query.bind(client);
  const transaction = client.transaction.bind(client);
  client.query = ((queryText: string, params?: unknown[], options?: never) => {
    statements.push(queryText);
    return query(queryText, params, options);
  }) as typeof client.query;
  client.transaction = ((run: Parameters<typeof client.transaction>[0]) =>
    transaction((target) => {
      const targetQuery = target.query.bind(target);
      target.query = ((
        queryText: string,
        params?: unknown[],
        options?: never,
      ) => {
        statements.push(queryText);
        return targetQuery(queryText, params, options);
      }) as typeof target.query;
      return run(target);
    })) as typeof client.transaction;
}

it("records trusted write SQL at the driver", async () => {
  const output: Record<string, string[]> = {};
  for (const engine of ["sqlite", "pglite"] as const) {
    for (const history of [false, true]) {
      const sourceLocal = createLocalSqliteBackend();
      const [sourceStore] = await createStoreWithSchema(
        graph,
        sourceLocal.backend,
      );
      const sourceA = await sourceStore.nodes.Person.create(
        { name: "source-a" },
        { id: "import-a" },
      );
      const sourceB = await sourceStore.nodes.Person.create(
        { name: "source-b" },
        { id: "import-b" },
      );
      await sourceStore.edges.knows.create(
        sourceA,
        sourceB,
        {},
        { id: "import-edge" },
      );
      const exported = await exportGraph(sourceStore);
      await sourceLocal.backend.close();
      const local =
        engine === "sqlite" ?
          createLocalSqliteBackend()
        : await createLocalPgliteBackend({ vector: false });
      const statements: string[] = [];
      if ("client" in local) capturePglite(local.client, statements);
      else captureSqlite(local.db, statements);
      try {
        const [store] = await createStoreWithSchema(graph, local.backend, {
          history,
        });
        const a = await store.nodes.Person.create(
          { name: "seed-a" },
          { id: "seed-a" },
        );
        const b = await store.nodes.Person.create(
          { name: "seed-b" },
          { id: "seed-b" },
        );
        await store.edges.knows.create(a, b, {}, { id: "seed-edge" });
        for (const context of ["root", "transaction"] as const) {
          const run = async (
            name: string,
            action: (target: typeof store) => Promise<unknown>,
          ) => {
            statements.length = 0;
            if (context === "root") await action(store);
            else
              await store.transaction(async (tx) => {
                statements.length = 0;
                await action(tx as unknown as typeof store);
                output[`${engine}/${history}/${context}/${name}`] = [
                  ...statements,
                ];
              });
            if (context === "root")
              output[`${engine}/${history}/${context}/${name}`] = [
                ...statements,
              ];
          };
          await run("node-create", (target) =>
            target.nodes.Person.create(
              { name: `created-${context}` },
              { id: `create-${context}` },
            ),
          );
          await run("node-update", (target) =>
            target.nodes.Person.update(a.id, { name: `updated-${context}` }),
          );
          await run("node-bulk-create", (target) =>
            target.nodes.Person.bulkCreate([
              { id: `bulk-create-1-${context}`, props: { name: "bulk-1" } },
              { id: `bulk-create-2-${context}`, props: { name: "bulk-2" } },
            ]),
          );
          await run("node-bulk-update", (target) =>
            target.nodes.Person.bulkUpsertById([
              { id: a.id, props: { name: `bulk-updated-a-${context}` } },
              { id: b.id, props: { name: `bulk-updated-b-${context}` } },
            ]),
          );
          await run("edge-create", (target) =>
            target.edges.knows.create(
              a,
              b,
              {},
              { id: `edge-create-${context}` },
            ),
          );
          await run("edge-update", (target) =>
            target.edges.knows.update("seed-edge" as never, {}),
          );
          await run("edge-bulk-create", (target) =>
            target.edges.knows.bulkCreate([
              { from: a, to: b, id: `edge-bulk-1-${context}` },
              { from: b, to: a, id: `edge-bulk-2-${context}` },
            ]),
          );
          await run("edge-bulk-update", (target) =>
            target.edges.knows.bulkUpsertById([
              { id: `edge-bulk-1-${context}`, from: a, to: b, props: {} },
              { id: `edge-bulk-2-${context}`, from: b, to: a, props: {} },
            ]),
          );
        }
        const nodeData = { ...exported, edges: [] };
        const edgeData = { ...exported, nodes: [] };
        const options = ImportOptionsSchema.parse({ onConflict: "update" });
        const captureImport = async (name: string, data: typeof exported) => {
          statements.length = 0;
          const result = await importGraph(store, data, options);
          expect(result.success).toBe(true);
          output[`${engine}/${history}/import/${name}`] = [...statements];
        };
        await captureImport("node-create", nodeData);
        await captureImport("edge-create", edgeData);
        await store.nodes.Person.update(sourceA.id, { name: "target-a" });
        await captureImport("node-update", nodeData);
        await captureImport("edge-update", edgeData);
      } finally {
        await local.backend.close();
      }
    }
  }
  expect(Object.keys(output)).toHaveLength(80);
  expect(
    Object.values(output).every((statements) => statements.length > 0),
  ).toBe(true);
  const path = process.env["SQL_SEQUENCE_OUT"];
  const log = JSON.stringify(output, undefined, 2);
  if (path !== undefined) writeFileSync(path, log);
  expect(
    Object.entries(output)
      .filter(([key]) => key.includes("/import/"))
      .every(([, statements]) =>
        statements.every(
          (statement) => !/\b(?:SAVEPOINT|RELEASE)\b/i.test(statement),
        ),
      ),
  ).toBe(true);
  expect(createHash("sha256").update(log).digest("hex")).toBe(
    "9cbdd7a7187d6f16c1696530c38a63c687e34ee69547327b67f2f600f57ea8f5",
  );
});
