import { createClient } from "@libsql/client";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";

import { createStoreWithSchema, defineGraph, defineNode } from "../../../src";
import { nativeTransactionRegistry } from "../../../src/backend/native-transaction-registry";
import { createLibsqlBackend } from "../../../src/backend/sqlite/libsql";
import {
  cleanupTemporaryFiles,
  createTemporaryDbPath,
} from "./libsql-temporary-database";

const Person = defineNode("Person", {
  schema: z.object({ name: z.string() }),
});
const graph = defineGraph({
  id: "libsql_adoption_refusal_hotpath",
  nodes: { Person: { type: Person } },
  edges: {},
});

afterEach(() => {
  vi.restoreAllMocks();
  cleanupTemporaryFiles();
});

it("does no adopted-settlement registry lookup per ordinary libSQL transaction statement", async () => {
  const client = createClient({ url: `file:${createTemporaryDbPath()}` });
  const { backend } = await createLibsqlBackend(client);
  try {
    const [store] = await createStoreWithSchema(graph, backend);
    await store.transaction(async (tx) => {
      const boundTransactions = nativeTransactionRegistry.boundTransactions;
      const originalGet = boundTransactions.get.bind(boundTransactions);
      let adoptionCheckLookups = 0;
      const boundGet = vi
        .spyOn(boundTransactions, "get")
        .mockImplementation((key) => {
          if (
            new Error("Registry lookup caller").stack?.includes(
              "isBoundAdoptedTransactionClosed",
            )
          )
            adoptionCheckLookups += 1;
          return originalGet(key);
        });
      try {
        const before = adoptionCheckLookups;
        await tx.nodes.Person.create({ name: "first" });
        const afterOne = adoptionCheckLookups;
        for (let index = 0; index < 4; index += 1)
          await tx.nodes.Person.create({ name: `extra-${index}` });
        expect(boundGet.mock.calls.length).toBeGreaterThan(0);
        expect(adoptionCheckLookups - afterOne).toBe(0);
        expect(afterOne - before).toBe(0);
      } finally {
        vi.restoreAllMocks();
      }
    });
  } finally {
    await backend.close();
    client.close();
  }
});
