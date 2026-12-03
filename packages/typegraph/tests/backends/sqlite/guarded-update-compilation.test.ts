import { SQLiteDialect } from "drizzle-orm/sqlite-core";
import { expect, it, vi } from "vitest";
import { z } from "zod";

import { createStoreWithSchema, defineGraph, defineNode } from "../../../src";
import { createSqliteTables } from "../../../src/backend/drizzle/schema/sqlite";
import { createLocalSqliteBackend } from "../../../src/backend/sqlite/local";

const Person = defineNode("Person", { schema: z.object({ name: z.string() }) });
const graph = defineGraph({
  id: "guarded-updates",
  nodes: { Person: { type: Person } },
  edges: {},
});

it("compiles the guarded update once per mapping and rebinds it across transactions", async () => {
  const compile = vi.spyOn(SQLiteDialect.prototype, "sqlToQuery");
  try {
    for (const table of ["people_one", "people_two"]) {
      const { backend } = createLocalSqliteBackend({
        tables: createSqliteTables({ nodes: table }),
      });
      try {
        const [store] = await createStoreWithSchema(graph, backend);
        const alice = await store.nodes.Person.create({ name: "alice" });
        const bob = await store.nodes.Person.create({ name: "bob" });
        await store.transaction((tx) =>
          tx.nodes.Person.update(alice.id, { name: "first" }),
        );
        await store.transaction((tx) =>
          tx.nodes.Person.update(
            bob.id,
            { name: "bounded" },
            {
              validTo: "2100-02-03T12:00:00.000Z",
            },
          ),
        );
        await store.transaction((tx) =>
          tx.nodes.Person.update(alice.id, { name: "again" }),
        );
        await store.transaction((tx) =>
          tx.nodes.Person.update(bob.id, { name: "last" }),
        );
        const updatedAlice = await store.nodes.Person.getById(alice.id);
        const updatedBob = await store.nodes.Person.getById(bob.id);
        expect(updatedAlice?.name).toBe("again");
        expect(updatedBob?.name).toBe("last");

        const updates = compile.mock.results.flatMap((result) =>
          (
            result.type === "return" &&
            result.value.sql.trimStart().startsWith(`UPDATE "${table}"`)
          ) ?
            [result.value.sql]
          : [],
        );
        expect(updates).toHaveLength(2);
        expect(
          updates.filter((sql) => sql.includes('"valid_to" = ?')),
        ).toHaveLength(1);
      } finally {
        await backend.close();
      }
    }
  } finally {
    compile.mockRestore();
  }
});
