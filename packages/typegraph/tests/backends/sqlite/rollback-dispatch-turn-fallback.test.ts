import type BetterSqlite3 from "better-sqlite3";
import { expect, it } from "vitest";
import { z } from "zod";

import { createStoreWithSchema, defineGraph, defineNode } from "../../../src";
import { createSqliteBackend } from "../../../src/backend/drizzle/sqlite";
import { createLocalSqliteBackend } from "../../../src/backend/sqlite/local";
import { TransactionDoomedError } from "../../../src/errors";
import { sql } from "../../../src/query/sql-fragment";
import { asCompiledWriteRowsSql } from "../../../src/query/sql-intent";
import type { NativeTransactionState } from "../../../src/store/native-transaction-state";
import { resolveNativeTransactionState } from "../../../src/store/native-transaction-state";
import { openTransactionSession } from "../../../src/store/operation-scope";

const TurnItem = defineNode("TurnItem", {
  schema: z.object({ name: z.string() }),
});
const graph = defineGraph({
  id: "rollback_dispatch_turn_fallback",
  nodes: { TurnItem: { type: TurnItem } },
  edges: {},
});

it.each(["runDrizzle", "clientless execute"] as const)(
  "records a synchronous driver rollback in %s before a queued continuation",
  async (entry) => {
    const local = createLocalSqliteBackend();
    const sqlite = (local.db as unknown as { $client: BetterSqlite3.Database })
      .$client;
    const [initialized] = await createStoreWithSchema(graph, local.backend);
    await initialized.nodes.TurnItem.create({ name: "seed" }, { id: "seed" });
    const asyncDb = new Proxy(local.db, {
      get(target, property, receiver) {
        if (property === "transaction") {
          return async (
            callback: (tx: typeof local.db) => Promise<unknown>,
          ) => {
            sqlite.exec("BEGIN IMMEDIATE");
            try {
              const value = await callback(receiver as typeof local.db);
              sqlite.exec("COMMIT");
              return value;
            } catch (error) {
              if (sqlite.inTransaction) sqlite.exec("ROLLBACK");
              throw error;
            }
          };
        }
        return Reflect.get(target, property, receiver) as unknown;
      },
    });
    const backend = createSqliteBackend(asyncDb, {
      executionProfile: { isSync: false },
    });
    sqlite.exec("CREATE TABLE d3_fallback (id TEXT PRIMARY KEY)");
    sqlite.exec(
      "CREATE TRIGGER d3_fallback_rollback BEFORE INSERT ON d3_fallback WHEN NEW.id = 'rollback-now' BEGIN SELECT RAISE(ROLLBACK, 'ended'); END",
    );
    sqlite.exec(
      "CREATE TRIGGER d3_node_rollback BEFORE INSERT ON typegraph_nodes WHEN NEW.graph_id = 'rollback_dispatch_turn_fallback' AND NEW.id = 'rollback-now' BEGIN SELECT RAISE(ROLLBACK, 'ended'); END",
    );
    const originalPrepare = sqlite.prepare.bind(sqlite);
    let native: NativeTransactionState | undefined;
    let laterWrite: (() => Promise<unknown>) | undefined;
    let continuation: Promise<unknown> | undefined;
    let observedStatus: string | undefined;
    let rollbackSeen = false;
    let dispatchesAfterRollback = 0;
    sqlite.prepare = ((sqlText: string) => {
      const statement = originalPrepare(sqlText);
      return new Proxy(statement, {
        get(target, property) {
          const member: unknown = Reflect.get(target, property);
          if (
            (property === "all" || property === "run") &&
            typeof member === "function"
          ) {
            return (...params: unknown[]) => {
              if (rollbackSeen) dispatchesAfterRollback += 1;
              try {
                return Reflect.apply(member, target, params) as unknown;
              } catch (error) {
                if (params.includes("rollback-now")) {
                  rollbackSeen = true;
                  queueMicrotask(() => {
                    observedStatus = native?.engine.status;
                    continuation = laterWrite?.().then(
                      () => "unexpected success",
                      (error_: unknown) => error_,
                    );
                  });
                }
                throw error;
              }
            };
          }
          return typeof member === "function" ?
              (...params: unknown[]) =>
                Reflect.apply(member, target, params) as unknown
            : member;
        },
      });
    }) as typeof sqlite.prepare;
    try {
      const outcome = await backend
        .transaction(async (raw) => {
          native = resolveNativeTransactionState(raw);
          openTransactionSession(raw);
          laterWrite = () =>
            raw.insertNode({
              graphId: graph.id,
              kind: "TurnItem",
              id: "later",
              props: { name: "later" },
            });
          const rejection =
            entry === "runDrizzle" ?
              raw.insertNode({
                graphId: graph.id,
                kind: "TurnItem",
                id: "rollback-now",
                props: { name: "rollback" },
              })
            : raw.execute(
                asCompiledWriteRowsSql(
                  sql`INSERT INTO d3_fallback (id) VALUES (${"rollback-now"}) RETURNING id`,
                ),
              );
          await expect(rejection).rejects.toThrow();
          await Promise.resolve();
          expect(observedStatus).toBe("ended");
          expect(await continuation).toBeInstanceOf(TransactionDoomedError);
          expect(dispatchesAfterRollback).toBe(0);
        })
        .then(
          () => "unexpected commit" as const,
          (error: unknown) => error,
        );
      expect(outcome).toBeInstanceOf(TransactionDoomedError);
      expect(rollbackSeen).toBe(true);
      expect(dispatchesAfterRollback).toBe(0);
    } finally {
      await local.backend.close();
    }
  },
);
