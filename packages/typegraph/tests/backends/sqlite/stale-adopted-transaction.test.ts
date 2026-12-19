import { createLocalSqliteBackend } from "@nicia-ai/typegraph/adapters/drizzle/sqlite/local";
import type Database from "better-sqlite3";
import { sql } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import {
  createAdapterStoreWithSchema,
  createStore,
  defineGraph,
  defineNode,
} from "../../../src";
import { createSqliteBackend } from "../../../src/backend/drizzle/sqlite";
import type { ConnectionTransactionProbe } from "../../../src/backend/native-transaction-handle";
import { nativeTransactionRegistry } from "../../../src/backend/native-transaction-registry";
import type {
  GraphBackend,
  TransactionBackend,
} from "../../../src/backend/types";
import { TransactionClosedError } from "../../../src/errors-entry";
import { createGate } from "../../concurrency-utils";
import { sqliteTap } from "../../formal/session-taps";

const Note = defineNode("Note", { schema: z.object({ label: z.string() }) });
const graph = defineGraph({
  id: "stale_adopted_sqlite_transaction",
  nodes: { Note: { type: Note } },
  edges: {},
});
const ROLLBACK = new Error("roll back the second transaction");

describe("stale adopted SQLite transaction", () => {
  it("refuses a new call through a built backend while an earlier adoption drains", async () => {
    const { backend, db } = createLocalSqliteBackend();
    const release = createGate();
    try {
      const [store] = await createAdapterStoreWithSchema(graph, backend);
      const started = createGate();
      const returned = createGate();
      let built: GraphBackend | undefined;
      let adoption: Promise<unknown> | undefined;
      const owning = backend.transactionWithNative(async (_target, native) => {
        built = createSqliteBackend(native);
        adoption = store.withRecordedTransaction(native, async () => {
          started.open();
          await release.opened;
        });
        await Promise.race([started.opened, adoption]);
        returned.open();
      });
      await Promise.race([returned.opened, owning]);
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
      const client = (db as unknown as { $client: Database.Database }).$client;
      const sent: string[] = [];
      const detach = sqliteTap(client).attach((statement, execute) => {
        sent.push(statement);
        return execute();
      });
      try {
        expect(client.inTransaction).toBe(true);
        if (built === undefined) throw new Error("missing transaction handle");
        await expect(
          built.insertNode({
            graphId: graph.id,
            kind: "Note",
            id: "late",
            props: { label: "late" },
          }),
        ).rejects.toBeInstanceOf(TransactionClosedError);
        await expect(
          built.getNode(graph.id, "Note", "late"),
        ).rejects.toBeInstanceOf(TransactionClosedError);
        expect(sent).toEqual([]);
      } finally {
        detach();
        release.open();
        await Promise.all([owning, adoption]);
      }
      expect(await backend.getNode(graph.id, "Note", "late")).toBeUndefined();
    } finally {
      release.open();
      await backend.close();
    }
  });

  it("refuses another manual BEGIN through the callback database before dispatch", async () => {
    const { backend, db } = createLocalSqliteBackend();
    try {
      await backend.transactionWithNative(async (_target, native) => {
        const built = createSqliteBackend(native);
        const sent: string[] = [];
        const detach = sqliteTap(
          (db as unknown as { $client: Database.Database }).$client,
        ).attach((statement, execute) => {
          sent.push(statement);
          return execute();
        });
        try {
          await expect(
            built.transaction(() => Promise.resolve()),
          ).rejects.toMatchObject({
            details: { code: "CONNECTION_TRANSACTION_ACTIVE" },
          });
          expect(sent).toEqual([]);
        } finally {
          detach();
        }
      });
    } finally {
      await backend.close();
    }
  });

  it("does not dispatch through a retained manual handle after settlement", async () => {
    const { backend, db } = createLocalSqliteBackend();
    const client = (db as unknown as { $client: Database.Database }).$client;
    try {
      client.exec("CREATE TABLE manual_view (id TEXT)");
      const retained = await backend.transactionWithNative(
        async (_target, native) => {
          await native.run(sql`INSERT INTO manual_view VALUES ('live')`);
          return native;
        },
      );
      const insert = async () => {
        await retained.run(sql`INSERT INTO manual_view VALUES ('late')`);
      };
      await expect(insert()).rejects.toBeInstanceOf(TransactionClosedError);
      await backend.transactionWithNative(async () => {
        await expect(insert()).rejects.toBeInstanceOf(TransactionClosedError);
      });
      expect(client.prepare("SELECT id FROM manual_view").all()).toEqual([
        { id: "live" },
      ]);
    } finally {
      await backend.close();
    }
  });

  it("loans only the callback handle to a built backend, for this generation alone", async () => {
    const { backend, db } = createLocalSqliteBackend();
    try {
      await createAdapterStoreWithSchema(graph, backend);
      const tap = sqliteTap(
        (db as unknown as { $client: Database.Database }).$client,
      );
      const { native, built } = await backend.transactionWithNative(
        async (_target, handle) => {
          const bound = createSqliteBackend(handle);
          const peer = createSqliteBackend(db);
          await expect(
            bound.getNode(graph.id, "Note", "absent"),
          ).resolves.toBeUndefined();
          await expect(
            peer.getNode(graph.id, "Note", "foreign"),
          ).rejects.toMatchObject({
            details: { code: "SERIALIZED_QUEUE_REENTRANT_SUBMISSION" },
          });
          return { native: handle, built: bound };
        },
      );
      async function assertExpired(): Promise<void> {
        const statements: string[] = [];
        const detach = tap.attach((statement, execute) => {
          statements.push(statement);
          return execute();
        });
        try {
          expect(() => backend.adoptTransaction(native)).toThrow(
            TransactionClosedError,
          );
          expect(() => createSqliteBackend(native)).toThrow(
            TransactionClosedError,
          );
          await expect(
            built.getNode(graph.id, "Note", "stale"),
          ).rejects.toBeInstanceOf(TransactionClosedError);
          expect(statements).toEqual([]);
        } finally {
          detach();
        }
      }
      await assertExpired();
      await backend.transactionWithNative(async (_target, current) => {
        expect(current).not.toBe(native);
        await assertExpired();
        await expect(
          backend
            .adoptTransaction(current)
            .getNode(graph.id, "Note", "current"),
        ).resolves.toBeUndefined();
      });
    } finally {
      await backend.close();
    }
  });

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
