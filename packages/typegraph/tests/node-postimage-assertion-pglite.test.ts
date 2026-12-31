/**
 * The assertion that ends an atomic node program fails the submission unless
 * every node the program wrote holds what it was given. Each case below makes
 * one stored fact differ from what the assertion expects.
 */
import { PgDialect } from "drizzle-orm/pg-core";
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";

import { createStoreWithSchema, defineGraph, defineNode } from "../src";
import { buildAssertAtomicNodeMutationPostimages } from "../src/backend/drizzle/operations/nodes";
import { tables as postgresTables } from "../src/backend/drizzle/schema/postgres";
import { tables as sqliteTables } from "../src/backend/drizzle/schema/sqlite";
import { createLocalPgliteBackend } from "../src/backend/postgres/pglite";
import type { GraphBackend } from "../src/backend/types";
import { requireDefined } from "../src/utils/presence";
import { createTestBackend } from "./test-utils";

const Person = defineNode("Person", {
  schema: z.object({ name: z.string() }),
});
const Company = defineNode("Company", {
  schema: z.object({ name: z.string() }),
});
const graph = defineGraph({
  id: "postimage_assertion",
  nodes: { Person: { type: Person }, Company: { type: Company } },
  edges: {},
});

const ENGINES = {
  SQLite: {
    open: () => Promise.resolve(createTestBackend()),
    dialect: "sqlite",
    tables: sqliteTables,
    compiler: new SQLiteSyncDialect(),
  },
  PGlite: {
    open: async () => {
      const { backend } = await createLocalPgliteBackend({ vector: false });
      return backend;
    },
    dialect: "postgres",
    tables: postgresTables,
    compiler: new PgDialect(),
  },
} as const;

describe.each(Object.entries(ENGINES))(
  "the postimage assertion of a node program on %s",
  (_, { open, dialect, tables, compiler }) => {
    let backend: GraphBackend;
    let written: Readonly<{ version: number; updatedAt: string }>;

    beforeAll(async () => {
      backend = await open();
      const [store] = await createStoreWithSchema(graph, backend);
      await store.nodes.Person.bulkCreate([
        { id: "created", props: { name: "created" } },
        { id: "updated", props: { name: "updated" } },
        { id: "deleted", props: { name: "deleted" } },
      ]);
      await store.nodes.Person.delete("deleted" as never);
      const row = requireDefined(
        await backend.getNode(graph.id, "Person", "updated"),
      );
      written = {
        version: row.version,
        updatedAt: new Date(row.updated_at).toISOString(),
      };
      // One timestamp for both rows, as a program writes them.
      await requireDefined(backend.executeRaw)(
        `UPDATE typegraph_nodes SET updated_at = '${written.updatedAt}' RETURNING id`,
        [],
      );
    });
    afterAll(() => backend.close());

    type Expected = Readonly<{
      created: Readonly<{ id: string; name: string; kind: string }>;
      updated: Readonly<{ id: string; name: string; version: number }>;
      timestamp: string;
      schemaVersion: number;
    }>;

    /** Whether the assertion holds for the stored rows and `changes`. */
    async function holds(
      changes: (expected: Expected) => Partial<Expected> = () => ({}),
    ): Promise<boolean> {
      const base: Expected = {
        created: { id: "created", name: "created", kind: "Person" },
        updated: { id: "updated", name: "updated", version: written.version },
        timestamp: written.updatedAt,
        schemaVersion: 1,
      };
      const { created, updated, timestamp, schemaVersion } = {
        ...base,
        ...changes(base),
      };
      const statement = buildAssertAtomicNodeMutationPostimages(
        tables,
        dialect,
        [
          {
            idSource: "caller",
            params: {
              graphId: graph.id,
              kind: created.kind,
              id: created.id,
              props: { name: created.name },
            },
          },
        ],
        [
          {
            graphId: graph.id,
            kind: "Person",
            id: updated.id,
            props: { name: updated.name },
            expectedVersion: updated.version - 1,
            expectedProps: "{}",
          },
        ],
        timestamp,
        { graphId: graph.id, expectedVersion: schemaVersion },
      );
      const { sql, params } = compiler.sqlToQuery(statement);
      try {
        await requireDefined(backend.executeRaw)(`${sql} RETURNING id`, params);
        return true;
      } catch {
        return false;
      }
    }

    it("holds for the rows as they were written", async () => {
      await expect(holds()).resolves.toBe(true);
    });

    it.each<[string, (expected: Expected) => Partial<Expected>]>([
      [
        "other props",
        ({ created }) => ({ created: { ...created, name: "x" } }),
      ],
      [
        "other props of an update",
        ({ updated }) => ({ updated: { ...updated, name: "x" } }),
      ],
      [
        "another version",
        ({ updated }) => ({
          updated: { ...updated, version: updated.version + 1 },
        }),
      ],
      ["another timestamp", () => ({ timestamp: "2020-01-01T00:00:00.000Z" })],
      [
        "another kind",
        ({ created }) => ({ created: { ...created, kind: "Company" } }),
      ],
      [
        "a missing node",
        ({ created }) => ({ created: { ...created, id: "missing" } }),
      ],
      [
        "a deleted node",
        ({ created }) => ({
          created: { ...created, id: "deleted", name: "deleted" },
        }),
      ],
      ["another schema version", () => ({ schemaVersion: 2 })],
    ])("fails for %s", async (_difference, changes) => {
      await expect(holds(changes)).resolves.toBe(false);
    });
  },
);
