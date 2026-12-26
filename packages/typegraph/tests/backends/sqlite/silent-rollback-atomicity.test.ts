import type BetterSqlite3 from "better-sqlite3";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import {
  asNodeId,
  createAdapterStore,
  createAdapterStoreWithSchema,
  createStore,
  createStoreWithSchema,
  defineGraph,
  defineNode,
} from "../../../src";
import {
  registerAtomicSqlProgram,
  resolveRegisteredAtomicSqlBatchExecutor,
} from "../../../src/backend/capabilities/atomic-sql-program";
import { executeAuthoritativeGraphCommand } from "../../../src/backend/command-contract";
import {
  carryBackendEvidenceForGate,
  deriveBackend,
  projectGraphBackend,
} from "../../../src/backend/derive-backend";
import { createSqliteBackend } from "../../../src/backend/drizzle/sqlite";
import { registerSavepointlessSession } from "../../../src/backend/session-savepoint";
import { createLocalSqliteBackend } from "../../../src/backend/sqlite/local";
import type { TransactionBackend } from "../../../src/backend/types";
import { TransactionDoomedError } from "../../../src/errors";
import { sql as portableSql } from "../../../src/query/sql-fragment";
import { asCompiledStatementSql } from "../../../src/query/sql-intent";
import {
  enterCall,
  enterOperation,
  exitCall,
  openTransactionSession,
} from "../../../src/store/operation-scope";
import { requireDefined } from "../../../src/utils/presence";
import { sqliteTap } from "../../formal/session-taps";

const SilentItem = defineNode("SilentItem", {
  schema: z.object({ name: z.string() }),
});
const graph = defineGraph({
  id: "silent_rollback_atomicity",
  nodes: { SilentItem: { type: SilentItem } },
  edges: {},
});

/** Observe real preparation, engine reads and statement execution in order. */
async function trustedWriteEvents(): Promise<readonly string[][]> {
  const { backend: owner, db } = createLocalSqliteBackend();
  const client = (db as unknown as { $client: BetterSqlite3.Database }).$client;
  const events: string[] = [];
  const prepare = client.prepare.bind(client);
  const hook = vi.spyOn(client, "prepare").mockImplementation((text) => {
    const statement = prepare(text);
    events.push("prepared");
    return new Proxy(statement, {
      get(target, property) {
        const method: unknown = Reflect.get(target, property, target);
        if (typeof method !== "function") return method;
        return (...args: unknown[]) => {
          events.push(String(property));
          return Reflect.apply(method, target, args) as unknown;
        };
      },
    });
  });
  const countingClient = new Proxy(client, {
    get(target, property) {
      if (property === "inTransaction") events.push("probe");
      return Reflect.get(target, property, target) as unknown;
    },
  });
  // The probe and compiled adapter must both observe this client from setup.
  const backend = createSqliteBackend(drizzle(countingClient));
  try {
    const store = createStore(graph, backend);
    return await store.transaction(async (tx) => {
      events.length = 0;
      await tx.nodes.SilentItem.create({ name: "cold" });
      const cold = events.splice(0);
      await tx.nodes.SilentItem.create({ name: "warm" });
      return [cold, [...events]];
    });
  } finally {
    hook.mockRestore();
    await backend.close();
    await owner.close();
  }
}

/** Counts every statement the driver runs from `arm()` on. */
function countStatementsAfter(sqlite: BetterSqlite3.Database) {
  let armed = false;
  let statements = 0;
  const originalPrepare = sqlite.prepare.bind(sqlite);
  Object.defineProperty(sqlite, "prepare", {
    configurable: true,
    value: (sqlText: string) => {
      const statement = originalPrepare(sqlText);
      return new Proxy(statement, {
        get(target, property) {
          const value: unknown = Reflect.get(target, property);
          if (
            (property === "all" ||
              property === "run" ||
              property === "get" ||
              property === "iterate") &&
            typeof value === "function"
          ) {
            return (...params: unknown[]) => {
              if (armed) statements += 1;
              return Reflect.apply(value, target, params) as unknown;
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
  const originalExec = sqlite.exec.bind(sqlite);
  Object.defineProperty(sqlite, "exec", {
    configurable: true,
    value: (sqlText: string) => {
      if (armed) statements += 1;
      return originalExec(sqlText);
    },
  });
  return {
    arm: () => {
      armed = true;
      statements = 0;
    },
    count: () => statements,
  };
}

describe("SQLite silent transaction rollback", () => {
  it("refuses a backend write after an untrusted atomic program silently rolls back", async () => {
    const { backend: root, db } = createLocalSqliteBackend();
    const sqlite = (db as unknown as { $client: BetterSqlite3.Database })
      .$client;
    await createStoreWithSchema(graph, root);
    const originalPrepare = sqlite.prepare.bind(sqlite);
    let rollbackSeen = false;
    let laterDispatches = 0;
    Object.defineProperty(sqlite, "prepare", {
      configurable: true,
      value: (sqlText: string) => {
        if (rollbackSeen && /^\s*(?:INSERT|UPDATE|DELETE)/i.test(sqlText)) {
          laterDispatches += 1;
        }
        return originalPrepare(sqlText);
      },
    });
    try {
      const outcome = await root
        .transaction(async (raw) => {
          const registered = Object.create(raw) as typeof raw;
          Object.defineProperty(registered, "capabilities", {
            value: {
              ...raw.capabilities,
              execution: {
                ...raw.capabilities.execution,
                atomicBatch: "session",
              },
            },
          });
          carryBackendEvidenceForGate(registered, raw);
          registerAtomicSqlProgram(registered, {
            executeAtomicBatch: () => {
              sqlite.exec("ROLLBACK");
              rollbackSeen = true;
              return Promise.resolve([]);
            },
          });
          const session = openTransactionSession(registered);
          const operation = enterCall(enterOperation(session));
          try {
            const execute = requireDefined(
              resolveRegisteredAtomicSqlBatchExecutor(operation.backend),
            );
            await execute([{ sql: "SELECT 1", params: [] }]);
            return await operation.backend
              .insertNode({
                graphId: graph.id,
                kind: "SilentItem",
                id: "later-atomic",
                props: { name: "later" },
              })
              .then(
                () => "unexpected write" as const,
                (error: unknown) => error,
              );
          } finally {
            exitCall(operation);
          }
        })
        .then(
          () => "unexpected commit" as const,
          (error: unknown) => error,
        );
      expect(rollbackSeen).toBe(true);
      expect(outcome).toBeInstanceOf(TransactionDoomedError);
      expect(laterDispatches).toBe(0);
      expect(
        await root.getNode(graph.id, "SilentItem", "later-atomic"),
      ).toBeUndefined();
    } finally {
      await root.close();
    }
  });

  it("refuses a backend write after a custom command silently rolls back", async () => {
    const { backend: root, db } = createLocalSqliteBackend();
    const sqlite = (db as unknown as { $client: BetterSqlite3.Database })
      .$client;
    await createStoreWithSchema(graph, root);
    const originalPrepare = sqlite.prepare.bind(sqlite);
    let rollbackSeen = false;
    let laterDispatches = 0;
    Object.defineProperty(sqlite, "prepare", {
      configurable: true,
      value: (sqlText: string) => {
        if (rollbackSeen && /^\s*(?:INSERT|UPDATE|DELETE)/i.test(sqlText)) {
          laterDispatches += 1;
        }
        return originalPrepare(sqlText);
      },
    });
    try {
      const outcome = await root
        .transaction(async (raw) => {
          const decorated = deriveBackend(raw, {
            commands: {
              session: "transaction",
              async execute() {
                await raw.insertNode({
                  graphId: graph.id,
                  kind: "SilentItem",
                  id: "command-probe",
                  props: { name: "rolled back" },
                });
                sqlite.exec("ROLLBACK");
                rollbackSeen = true;
                return {
                  outcome: "unsupported",
                  entity: "node",
                  dimensions: ["claims"],
                };
              },
            },
          });
          registerSavepointlessSession(decorated);
          const session = openTransactionSession(decorated);
          const operation = enterCall(enterOperation(session));
          try {
            await executeAuthoritativeGraphCommand(operation.backend.commands, {
              kind: "node.create",
              plan: {
                entity: "node",
                params: {
                  graphId: graph.id,
                  kind: "SilentItem",
                  id: "command-probe",
                  props: { name: "rolled back" },
                },
                idGenerated: false,
                mode: { kind: "ordinary" },
                claims: [],
                projections: [],
              },
            });
            return await operation.backend
              .insertNode({
                graphId: graph.id,
                kind: "SilentItem",
                id: "later-command",
                props: { name: "later" },
              })
              .then(
                () => "unexpected write" as const,
                (error: unknown) => error,
              );
          } finally {
            exitCall(operation);
          }
        })
        .then(
          () => "unexpected commit" as const,
          (error: unknown) => error,
        );
      expect(rollbackSeen).toBe(true);
      expect(outcome).toBeInstanceOf(TransactionDoomedError);
      expect(laterDispatches).toBe(0);
      expect(
        await root.getNode(graph.id, "SilentItem", "later-command"),
      ).toBeUndefined();
    } finally {
      await root.close();
    }
  });

  it("refuses an adopted Store write after the caller rolls back its raw handle", async () => {
    const { backend, db } = createLocalSqliteBackend();
    const sqlite = (db as unknown as { $client: BetterSqlite3.Database })
      .$client;
    const [store] = await createAdapterStoreWithSchema(graph, backend);
    // Observe execution itself, including warm statements that skip prepare.
    const sent: string[] = [];
    const detach = sqliteTap(sqlite).attach((statement, execute) => {
      sent.push(statement);
      return execute();
    });
    try {
      sqlite.exec("BEGIN");
      const adopted = store.withTransaction(db);
      sqlite.exec("ROLLBACK");
      expect(sent.at(-1)).toBe("ROLLBACK");
      sent.length = 0;
      const refusal = await adopted.nodes.SilentItem.create(
        { name: "later" },
        { id: "adopted-later" },
      ).then(
        () => "unexpected success" as const,
        (error: unknown) => error,
      );
      expect(refusal).toBeInstanceOf(TransactionDoomedError);
      expect(sent).toEqual([]);
      expect(
        await store.nodes.SilentItem.getById(asNodeId("adopted-later")),
      ).toBeUndefined();
    } finally {
      detach();
      if (sqlite.inTransaction) sqlite.exec("ROLLBACK");
      await backend.close();
    }
  });

  it("D2′ probes after preparation and leaves cached trusted dispatches unprobed (O11c)", async () => {
    expect(await trustedWriteEvents()).toEqual([
      ["prepared", "probe", "all"],
      ["all"],
    ]);
  });

  for (const route of ["decorated read", "caller SQL"] as const) {
    it(`refuses a later write after ${route} ends the engine transaction`, async () => {
      const { backend: root, db } = createLocalSqliteBackend();
      const sqlite = (db as unknown as { $client: BetterSqlite3.Database })
        .$client;
      const originalPrepare = sqlite.prepare.bind(sqlite);
      let rollbackSeen = false;
      let dispatchesAfterRollback = 0;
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
                  return Reflect.apply(value, target, params) as unknown;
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
        const decorated = deriveBackend(projectGraphBackend(root), {
          transaction: (run, options) =>
            root.transaction(
              (raw) =>
                run(
                  deriveBackend(raw, {
                    getNodes: async (graphId, kind, ids) => {
                      const rows = await requireDefined(raw.getNodes)(
                        graphId,
                        kind,
                        ids,
                      );
                      if (route === "decorated read") {
                        sqlite.exec("ROLLBACK");
                        rollbackSeen = true;
                      }
                      return rows;
                    },
                  }),
                ),
              options,
            ),
        });
        const store =
          route === "caller SQL" ?
            createAdapterStore(graph, root)
          : createStore(graph, decorated);
        const result = await store
          .transaction(async (tx) => {
            if (route === "decorated read") {
              await tx.nodes.SilentItem.getByIds([]);
              await tx.backend.getNodes?.(graph.id, "SilentItem", ["missing"]);
            } else {
              if (Reflect.get(tx, "sqlAvailability") !== "available") {
                throw new Error("SQL handle unavailable");
              }
              const nativeSql = Reflect.get(tx, "sql") as Readonly<{
                run: (statement: ReturnType<typeof sql>) => Promise<unknown>;
              }>;
              await nativeSql.run(sql`ROLLBACK`);
              rollbackSeen = true;
            }
            return tx.nodes.SilentItem.create(
              { name: "later" },
              { id: "later" },
            ).then(
              () => "unexpected success" as const,
              (error: unknown) => error,
            );
          })
          .then(
            () => "unexpected commit" as const,
            (error: unknown) => error,
          );
        expect(rollbackSeen).toBe(true);
        expect(result).toBeInstanceOf(TransactionDoomedError);
        expect(dispatchesAfterRollback).toBe(0);
        const verification = createStore(graph, root);
        expect(
          await verification.nodes.SilentItem.getById("later" as never),
        ).toBeUndefined();
      } finally {
        await root.close();
      }
    });
  }

  /**
   * Caller SQL through a transaction backend's own SQL member: the caller's
   * `ROLLBACK` ends the engine transaction, the caller ignores the outcome
   * and writes again in the same body. (better-sqlite3 refuses a `ROLLBACK`
   * through the rows-returning `execute` / `executeRaw` before running it.) The later write must be refused
   * before it reaches the driver (D2′ engaged by the caller-held backend).
   */
  const callerSqlRoutes: readonly (readonly [
    route: string,
    rollback: (tx: TransactionBackend) => Promise<unknown>,
  ])[] = [
    [
      "executeStatement",
      (tx) =>
        requireDefined(tx.executeStatement)(
          asCompiledStatementSql(portableSql`ROLLBACK`),
        ),
    ],
  ];

  for (const [route, rollback] of callerSqlRoutes) {
    it(`refuses a later write after caller SQL through tx.${route} ends the engine transaction`, async () => {
      const { backend: root, db } = createLocalSqliteBackend();
      const sqlite = (db as unknown as { $client: BetterSqlite3.Database })
        .$client;
      await createStoreWithSchema(graph, root);
      const counter = countStatementsAfter(sqlite);
      try {
        const outcome = await root
          .transaction(async (tx) => {
            await tx.insertNode({
              graphId: graph.id,
              kind: "SilentItem",
              id: `${route}-before`,
              props: { name: "before" },
            });
            await rollback(tx).catch((error: unknown) => error);
            expect(sqlite.inTransaction).toBe(false);
            counter.arm();
            const later = await tx
              .insertNode({
                graphId: graph.id,
                kind: "SilentItem",
                id: `${route}-later`,
                props: { name: "later" },
              })
              .then(
                () => "unexpected write" as const,
                (error: unknown) => error,
              );
            expect(later).toBeInstanceOf(TransactionDoomedError);
          })
          .then(
            () => "unexpected commit" as const,
            (error: unknown) => error,
          );
        expect(outcome).toBeInstanceOf(TransactionDoomedError);
        expect(counter.count()).toBe(0);
        const verification = createStore(graph, root);
        expect(
          await verification.nodes.SilentItem.getByIds([
            asNodeId(`${route}-before`),
            asNodeId(`${route}-later`),
          ]),
        ).toEqual([undefined, undefined]);
      } finally {
        await root.close();
      }
    });
  }

  it("refuses a Store write after the caller's ROLLBACK through the transaction backend it holds", async () => {
    const { backend: root, db } = createLocalSqliteBackend();
    const sqlite = (db as unknown as { $client: BetterSqlite3.Database })
      .$client;
    await createStoreWithSchema(graph, root);
    const counter = countStatementsAfter(sqlite);
    let held: TransactionBackend | undefined;
    const decorated = deriveBackend(projectGraphBackend(root), {
      transaction: (run, options) =>
        root.transaction((raw) => {
          held = raw;
          return run(raw);
        }, options),
    });
    try {
      const store = createStore(graph, decorated);
      const outcome = await store
        .transaction(async (tx) => {
          await tx.nodes.SilentItem.create(
            { name: "before" },
            { id: "store-before" },
          );
          await requireDefined(requireDefined(held).executeStatement)(
            asCompiledStatementSql(portableSql`ROLLBACK`),
          ).catch((error: unknown) => error);
          counter.arm();
          return tx.nodes.SilentItem.create(
            { name: "later" },
            { id: "store-later" },
          ).then(
            () => "unexpected write" as const,
            (error: unknown) => error,
          );
        })
        .then(
          (result) => result,
          (error: unknown) => error,
        );
      expect(outcome).toBeInstanceOf(TransactionDoomedError);
      expect(counter.count()).toBe(0);
      const verification = createStore(graph, root);
      expect(
        await verification.nodes.SilentItem.getByIds([
          asNodeId("store-before"),
          asNodeId("store-later"),
        ]),
      ).toEqual([undefined, undefined]);
    } finally {
      await root.close();
    }
  });
});
