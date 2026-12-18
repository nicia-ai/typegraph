import { createLocalSqliteBackend } from "@nicia-ai/typegraph/adapters/drizzle/sqlite/local";
import type Database from "better-sqlite3";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import {
  createAdapterStoreWithSchema,
  createStore,
  defineGraph,
  defineNode,
} from "../../../src";
import type { ConnectionTransactionProbe } from "../../../src/backend/native-transaction-handle";
import { nativeTransactionRegistry } from "../../../src/backend/native-transaction-registry";
import type {
  GraphBackend,
  TransactionBackend,
} from "../../../src/backend/types";
import { TransactionClosedError } from "../../../src/errors-entry";
import { sqliteTap } from "../../formal/session-taps";

const Note = defineNode("Note", { schema: z.object({ label: z.string() }) });
const graph = defineGraph({
  id: "stale_adopted_sqlite_transaction",
  nodes: { Note: { type: Note } },
  edges: {},
});
const ROLLBACK = new Error("roll back the second transaction");

describe("stale adopted SQLite transaction", () => {
  it("does not record adoption settlement for ordinary transaction or autocommit writes", async () => {
    const { backend } = createLocalSqliteBackend();
    try {
      const [store] = await createAdapterStoreWithSchema(graph, backend);
      const probes: ConnectionTransactionProbe[] = [];
      const tokenProbes = nativeTransactionRegistry.tokenProbes;
      const originalSet = tokenProbes.set.bind(tokenProbes);
      const recordProbe = vi
        .spyOn(tokenProbes, "set")
        .mockImplementation((token, probe) => {
          if (probe !== undefined) probes.push(probe);
          return originalSet(token, probe);
        });
      try {
        await store.transaction(async (transaction) => {
          await transaction.nodes.Note.create({ label: "transaction" });
        });
        expect(probes.length).toBeGreaterThan(0);
        expect(
          probes.every((probe) => probe.adoptedSettlement === undefined),
        ).toBe(true);
        await store.nodes.Note.create({ label: "autocommit" });
        expect(
          probes.every((probe) => probe.adoptedSettlement === undefined),
        ).toBe(true);
      } finally {
        recordProbe.mockRestore();
      }
    } finally {
      await backend.close();
    }
  });

  // Public Store adoption is already refused by its context guard on main.
  // These cases retain that protection; the backend and type-asserted Store
  // cases below exercise the new stale-binding refusal.
  for (const action of [
    "read",
    "backend-write",
    "store-write",
    "public-store-write",
  ] as const) {
    for (const timing of ["idle", "commit", "rollback"] as const) {
      it(`refuses ${action} after the first transaction ends, with ${timing}`, async () => {
        const { backend, db } = createLocalSqliteBackend();
        try {
          const [store] = await createAdapterStoreWithSchema(graph, backend);
          const database = (db as unknown as { $client: Database.Database })
            .$client;
          const tap = sqliteTap(database);
          const id = `${action}-${timing}`;
          let adopted: TransactionBackend | undefined;
          const stalePublicStore = await backend.transactionWithNative(
            (_target, native) => {
              adopted = backend.adoptTransaction(native);
              return Promise.resolve(store.withTransaction(native));
            },
          );
          if (adopted === undefined)
            throw new Error("adoption was not reached");
          const stale = adopted;
          let statements = 0;
          async function attempt(): Promise<void> {
            const detach = tap.attach((_sql, execute) => {
              statements += 1;
              return execute();
            });
            try {
              let error: unknown;
              try {
                switch (action) {
                  case "read": {
                    await stale.getNode(graph.id, "Note", id);

                    break;
                  }
                  case "backend-write": {
                    await stale.insertNode({
                      graphId: graph.id,
                      kind: "Note",
                      id,
                      props: { label: id },
                    });

                    break;
                  }
                  case "store-write": {
                    await createStore(
                      graph,
                      stale as unknown as GraphBackend,
                    ).nodes.Note.create({ label: id }, { id });

                    break;
                  }
                  case "public-store-write": {
                    await stalePublicStore.nodes.Note.create(
                      { label: id },
                      { id },
                    );
                    break;
                  }
                }
              } catch (error_) {
                error = error_;
              }
              expect(error).toBeInstanceOf(TransactionClosedError);
              expect((error as TransactionClosedError).code).toBe(
                "TRANSACTION_CLOSED",
              );
              expect(statements).toBe(0);
            } finally {
              detach();
            }
          }
          let laterPresentInSecondTransaction = false;
          if (timing === "idle") {
            await attempt();
          } else {
            await backend
              .transactionWithNative(async (target) => {
                await target.insertNode({
                  graphId: graph.id,
                  kind: "Note",
                  id: "later",
                  props: { label: "later" },
                });
                await attempt();
                laterPresentInSecondTransaction =
                  (await target.getNode(graph.id, "Note", "later")) !==
                  undefined;
                if (timing === "rollback") throw ROLLBACK;
              })
              .catch((error: unknown) => {
                if (error !== ROLLBACK) throw error;
              });
          }
          expect(laterPresentInSecondTransaction).toBe(timing !== "idle");
          expect(await backend.getNode(graph.id, "Note", id)).toBeUndefined();
          const later = await backend.getNode(graph.id, "Note", "later");
          expect(later?.id).toBe(timing === "commit" ? "later" : undefined);
        } finally {
          await backend.close();
        }
      });
    }
  }
});
