import type BetterSqlite3 from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import { createStore, defineGraph, defineNode } from "../../../src";
import {
  deriveBackend,
  projectGraphBackend,
} from "../../../src/backend/derive-backend";
import { createLocalSqliteBackend } from "../../../src/backend/sqlite/local";
import { TransactionDoomedError } from "../../../src/errors";
import type { NativeTransactionState } from "../../../src/store/native-transaction-state";
import { resolveNativeTransactionState } from "../../../src/store/native-transaction-state";

const TurnItem = defineNode("TurnItem", {
  schema: z.object({ name: z.string() }),
});
const graph = defineGraph({
  id: "rollback_dispatch_turn",
  nodes: { TurnItem: { type: TurnItem } },
  edges: {},
});

describe("SQLite engine rollback dispatch turn", () => {
  it("records engine termination before a queued continuation can dispatch", async () => {
    const { backend, db } = createLocalSqliteBackend();
    const sqlite = (db as unknown as { $client: BetterSqlite3.Database })
      .$client;
    const originalPrepare = sqlite.prepare.bind(sqlite);
    let laterWrite: (() => Promise<unknown>) | undefined;
    let native: NativeTransactionState | undefined;
    let observedStatus: string | undefined;
    let continuation: Promise<unknown> | undefined;
    let dispatchesAfterRollback = 0;
    let rollbackSeen = false;
    Object.defineProperty(sqlite, "prepare", {
      configurable: true,
      value: (sqlText: string) => {
        const statement = originalPrepare(sqlText);
        return new Proxy(statement, {
          get(target, property) {
            const value: unknown = Reflect.get(target, property);
            if (
              (property === "all" || property === "run") &&
              typeof value === "function"
            ) {
              return (...params: unknown[]) => {
                if (rollbackSeen) dispatchesAfterRollback += 1;
                try {
                  return Reflect.apply(value, target, params) as unknown;
                } catch (error) {
                  if (params.includes("rollback-now")) {
                    rollbackSeen = true;
                    queueMicrotask(() => {
                      const write = laterWrite;
                      if (write === undefined) return;
                      observedStatus = native?.engine.status;
                      continuation = write().then(
                        () => "unexpected success",
                        (error_: unknown) => error_,
                      );
                    });
                  }
                  throw error;
                }
              };
            }
            return typeof value === "function" ?
                (...params: unknown[]) =>
                  Reflect.apply(value, target, params) as unknown
              : value;
          },
        });
      },
    });
    try {
      sqlite.exec(`CREATE TRIGGER rollback_turn BEFORE INSERT ON typegraph_nodes
        WHEN NEW.graph_id = 'rollback_dispatch_turn' AND NEW.id = 'rollback-now'
        BEGIN SELECT RAISE(ROLLBACK, 'engine ended'); END`);
      const decorated = deriveBackend(projectGraphBackend(backend), {
        transaction: (run, options) =>
          backend.transaction((raw) => {
            native = resolveNativeTransactionState(raw);
            return run(raw);
          }, options),
      });
      const store = createStore(graph, decorated);
      const outcome = await store
        .transaction(async (tx) => {
          laterWrite = () =>
            tx.nodes.TurnItem.create({ name: "later" }, { id: "later" });
          await expect(
            tx.nodes.TurnItem.create(
              { name: "rollback" },
              { id: "rollback-now" },
            ),
          ).rejects.toThrow();
          await Promise.resolve();
          const continuationResult = await continuation;
          expect(observedStatus).toBe("ended");
          expect(continuationResult).toBeInstanceOf(TransactionDoomedError);
          expect(dispatchesAfterRollback).toBe(0);
        })
        .then(
          () => "unexpected commit" as const,
          (error: unknown) => error,
        );
      expect(outcome).toBeInstanceOf(TransactionDoomedError);
      expect(rollbackSeen).toBe(true);
      expect(observedStatus).toBe("ended");
      expect(dispatchesAfterRollback).toBe(0);
    } finally {
      await backend.close();
    }
  });
});
