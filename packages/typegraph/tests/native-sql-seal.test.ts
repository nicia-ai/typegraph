import { createLocalSqliteBackend } from "@nicia-ai/typegraph/adapters/drizzle/sqlite/local";
import type Database from "better-sqlite3";
import { is, sql } from "drizzle-orm";
import { integer, pgTable, PgTransaction } from "drizzle-orm/pg-core";
import {
  BaseSQLiteDatabase,
  integer as sqliteInteger,
  sqliteTable,
} from "drizzle-orm/sqlite-core";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import { createAdapterStoreWithSchema, defineGraph, defineNode } from "../src";
import { createLocalPgliteBackend } from "../src/backend/postgres/pglite";
import { ConfigurationError, TransactionClosedError } from "../src/errors";
import { pgliteTap, sqliteTap } from "./formal/session-taps";

const Item = defineNode("Item", { schema: z.object({ label: z.string() }) });
const graph = defineGraph({
  id: "native_sql_seal",
  nodes: { Item: { type: Item } },
  edges: {},
});
const sqliteProbe = sqliteTable("native_sql_probe", {
  id: sqliteInteger("id").primaryKey(),
});
const postgresProbe = pgTable("native_sql_probe", {
  id: integer("id").primaryKey(),
});

type Opener = "transaction" | "transactionWithReceipt";
const OPENERS: readonly Opener[] = ["transaction", "transactionWithReceipt"];

function member(owner: object, name: PropertyKey): unknown {
  return Reflect.get(owner, name, owner) as unknown;
}

function call(
  owner: object,
  name: PropertyKey,
  ...argumentsList: readonly unknown[]
): unknown {
  const value = member(owner, name);
  if (typeof value !== "function")
    throw new TypeError(`${String(name)} is not callable`);
  return Reflect.apply(value, owner, argumentsList) as unknown;
}

function sqlHandle(context: object): object {
  if (member(context, "sqlAvailability") !== "available")
    throw new Error("SQL unavailable");
  const handle = member(context, "sql");
  if (typeof handle !== "object" || handle === null)
    throw new Error("Missing SQL handle");
  return handle;
}

async function expectClosed(
  statements: readonly string[],
  invoke: () => unknown,
  label: string,
): Promise<void> {
  const before = statements.length;
  let caught: unknown;
  try {
    await invoke();
  } catch (error) {
    caught = error;
  }
  if (!(caught instanceof TransactionClosedError))
    throw new Error(`${label}: expected TransactionClosedError`, {
      cause: caught,
    });
  expect(caught.code).toBe("TRANSACTION_CLOSED");
  expect(statements).toHaveLength(before);
}

describe("TypeGraph-opened native SQL lifetime", () => {
  for (const opener of OPENERS) {
    for (const commit of [true, false]) {
      it(`SQLite ${opener} ${commit ? "commit" : "rollback"}`, async () => {
        const { backend, db } = createLocalSqliteBackend();
        const database = (db as unknown as { $client: Database.Database })
          .$client;
        try {
          const [store] = await createAdapterStoreWithSchema(graph, backend);
          database.exec(
            "CREATE TABLE native_sql_probe (id INTEGER PRIMARY KEY)",
          );
          const statements: string[] = [];
          const detach = sqliteTap(database).attach((statement, execute) => {
            statements.push(statement);
            return execute();
          });
          try {
            let handle: object | undefined;
            let builder: object | undefined;
            let prepared: object | undefined;
            let rawPrepared: object | undefined;
            let rawClient: object | undefined;
            let nestedHandle: object | undefined;
            let reflectedSession: object | undefined;
            const rollback = new Error("roll back the first transaction");
            async function body(context: object): Promise<void> {
              await Promise.resolve();
              handle = sqlHandle(context);
              const native = handle;
              expect(sqlHandle(context)).toBe(native);
              expect(is(native, BaseSQLiteDatabase)).toBe(true);
              expect(native instanceof BaseSQLiteDatabase).toBe(false);
              call(
                native,
                "run",
                sql.raw("INSERT INTO native_sql_probe (id) VALUES (1)"),
              );
              expect(
                call(native, "all", sql.raw("SELECT id FROM native_sql_probe")),
              ).toBeDefined();
              expect(
                call(native, "get", sql.raw("SELECT id FROM native_sql_probe")),
              ).toBeDefined();
              expect(
                call(
                  native,
                  "values",
                  sql.raw("SELECT id FROM native_sql_probe"),
                ),
              ).toBeDefined();
              builder = call(
                call(native, "select") as object,
                "from",
                sqliteProbe,
              ) as object;
              prepared = call(builder, "prepare") as object;
              rawClient = member(
                member(native, "session") as object,
                "client",
              ) as object;
              const sessionDescriptor = Reflect.getOwnPropertyDescriptor(
                native,
                "session",
              );
              const descriptorValue: unknown = sessionDescriptor?.value;
              if (
                typeof descriptorValue === "object" &&
                descriptorValue !== null
              )
                reflectedSession = descriptorValue;
              expect(reflectedSession).toBe(member(native, "session"));
              rawPrepared = call(
                rawClient,
                "prepare",
                "SELECT id FROM native_sql_probe",
              ) as object;
              call(native, "transaction", (nested: object) => {
                nestedHandle = nested;
                call(
                  nested,
                  "run",
                  sql.raw("INSERT INTO native_sql_probe (id) VALUES (2)"),
                );
              });
              if (!commit) throw rollback;
            }
            try {
              if (opener === "transaction")
                await store.transaction(async (context) => body(context));
              else
                await store.transactionWithReceipt(async (context) =>
                  body(context),
                );
            } catch (error) {
              if (commit || error !== rollback) throw error;
            }
            if (
              handle === undefined ||
              builder === undefined ||
              prepared === undefined ||
              rawPrepared === undefined ||
              rawClient === undefined ||
              nestedHandle === undefined ||
              reflectedSession === undefined
            )
              throw new Error("Capture failed");
            const stale = handle;
            const built = builder;
            const preparedQuery = prepared;
            const rawStatement = rawPrepared;
            const client = rawClient;
            const nested = nestedHandle;
            const sessionFromDescriptor = reflectedSession;
            const attempts = [
              () =>
                call(
                  stale,
                  "run",
                  sql.raw("INSERT INTO native_sql_probe (id) VALUES (9)"),
                ),
              () =>
                call(stale, "all", sql.raw("SELECT id FROM native_sql_probe")),
              () =>
                call(stale, "get", sql.raw("SELECT id FROM native_sql_probe")),
              () =>
                call(
                  stale,
                  "values",
                  sql.raw("SELECT id FROM native_sql_probe"),
                ),
              () => call(stale, "select"),
              () => call(built, "all"),
              () => call(preparedQuery, "all"),
              () => call(rawStatement, "all"),
              () =>
                call(
                  client,
                  "exec",
                  "INSERT INTO native_sql_probe (id) VALUES (9)",
                ),
              () => call(client, "prepare", "SELECT id FROM native_sql_probe"),
              () => call(client, "transaction", () => 1),
              () => call(client, "pragma", "user_version"),
              () => call(stale, "transaction", () => 1),
              () =>
                call(
                  nested,
                  "run",
                  sql.raw("INSERT INTO native_sql_probe (id) VALUES (9)"),
                ),
              () =>
                call(
                  sessionFromDescriptor,
                  "run",
                  sql.raw("INSERT INTO native_sql_probe (id) VALUES (9)"),
                ),
              () => Reflect.getOwnPropertyDescriptor(stale, "session"),
              () => Reflect.getPrototypeOf(stale),
            ];
            for (const [index, attempt] of attempts.entries())
              await expectClosed(statements, attempt, `idle attempt ${index}`);
            await store.transaction(async (second) => {
              call(
                sqlHandle(second),
                "run",
                sql.raw("INSERT INTO native_sql_probe (id) VALUES (3)"),
              );
              for (const [index, attempt] of attempts.entries())
                await expectClosed(
                  statements,
                  attempt,
                  `second-transaction attempt ${index}`,
                );
            });
            expect(
              database
                .prepare("SELECT id FROM native_sql_probe ORDER BY id")
                .all(),
            ).toEqual(commit ? [{ id: 1 }, { id: 2 }, { id: 3 }] : [{ id: 3 }]);
          } finally {
            detach();
          }
        } finally {
          await backend.close();
        }
      });

      it(`PGlite ${opener} ${commit ? "commit" : "rollback"}`, async () => {
        const { backend, client } = await createLocalPgliteBackend({
          vector: false,
        });
        try {
          const [store] = await createAdapterStoreWithSchema(graph, backend);
          await client.exec(
            "CREATE TABLE native_sql_probe (id INTEGER PRIMARY KEY)",
          );
          const statements: string[] = [];
          const detach = pgliteTap(client).attach((statement, execute) => {
            statements.push(statement);
            return execute();
          });
          try {
            let handle: object | undefined;
            let builder: object | undefined;
            let prepared: object | undefined;
            let rawClient: object | undefined;
            let nestedHandle: object | undefined;
            let reflectedSession: object | undefined;
            const rollback = new Error("roll back the first transaction");
            async function body(context: object): Promise<void> {
              handle = sqlHandle(context);
              const native = handle;
              expect(sqlHandle(context)).toBe(native);
              expect(is(native, PgTransaction)).toBe(true);
              expect(native instanceof PgTransaction).toBe(false);
              await call(
                native,
                "execute",
                sql.raw("INSERT INTO native_sql_probe (id) VALUES (1)"),
              );
              builder = call(
                call(native, "select") as object,
                "from",
                postgresProbe,
              ) as object;
              prepared = call(
                builder,
                "prepare",
                "native_sql_probe_prepared",
              ) as object;
              rawClient = member(
                member(native, "session") as object,
                "client",
              ) as object;
              const sessionDescriptor = Reflect.getOwnPropertyDescriptor(
                native,
                "session",
              );
              const descriptorValue: unknown = sessionDescriptor?.value;
              if (
                typeof descriptorValue === "object" &&
                descriptorValue !== null
              )
                reflectedSession = descriptorValue;
              expect(reflectedSession).toBe(member(native, "session"));
              await call(native, "transaction", async (nested: object) => {
                nestedHandle = nested;
                await call(
                  nested,
                  "execute",
                  sql.raw("INSERT INTO native_sql_probe (id) VALUES (2)"),
                );
              });
              if (!commit) throw rollback;
            }
            try {
              if (opener === "transaction")
                await store.transaction(async (context) => body(context));
              else
                await store.transactionWithReceipt(async (context) =>
                  body(context),
                );
            } catch (error) {
              if (commit || error !== rollback) throw error;
            }
            if (
              handle === undefined ||
              builder === undefined ||
              prepared === undefined ||
              rawClient === undefined ||
              nestedHandle === undefined ||
              reflectedSession === undefined
            )
              throw new Error("Capture failed");
            const stale = handle;
            const built = builder;
            const preparedQuery = prepared;
            const sessionClient = rawClient;
            const nested = nestedHandle;
            const sessionFromDescriptor = reflectedSession;
            const attempts = [
              () =>
                call(
                  stale,
                  "execute",
                  sql.raw("INSERT INTO native_sql_probe (id) VALUES (9)"),
                ),
              () => call(stale, "select"),
              () => call(built, "execute"),
              () => Promise.resolve(built),
              () => call(preparedQuery, "execute"),
              () =>
                call(
                  sessionClient,
                  "query",
                  "INSERT INTO native_sql_probe (id) VALUES (9)",
                ),
              () =>
                call(
                  sessionClient,
                  "exec",
                  "INSERT INTO native_sql_probe (id) VALUES (9)",
                ),
              () => call(sessionClient, "sql", ["SELECT 1"]),
              () => call(stale, "transaction", () => Promise.resolve()),
              () =>
                call(
                  nested,
                  "execute",
                  sql.raw("INSERT INTO native_sql_probe (id) VALUES (9)"),
                ),
              () =>
                call(
                  sessionFromDescriptor,
                  "execute",
                  sql.raw("INSERT INTO native_sql_probe (id) VALUES (9)"),
                ),
              () => Reflect.getOwnPropertyDescriptor(stale, "session"),
              () => Reflect.getPrototypeOf(stale),
            ];
            for (const [index, attempt] of attempts.entries())
              await expectClosed(statements, attempt, `idle attempt ${index}`);
            await store.transaction(async (second) => {
              await call(
                sqlHandle(second),
                "execute",
                sql.raw("INSERT INTO native_sql_probe (id) VALUES (3)"),
              );
              for (const [index, attempt] of attempts.entries())
                await expectClosed(
                  statements,
                  attempt,
                  `second-transaction attempt ${index}`,
                );
            });
            const rows = await client.query<{ id: number }>(
              "SELECT id FROM native_sql_probe ORDER BY id",
            );
            expect(rows.rows.map((row) => row.id)).toEqual(
              commit ? [1, 2, 3] : [3],
            );
          } finally {
            detach();
          }
        } finally {
          await backend.close();
        }
      });
    }
  }
});

describe("adopting a guarded live SQL handle", () => {
  it("keeps SQLite adoption live and refuses both adoption paths after close", async () => {
    const { backend, db } = createLocalSqliteBackend();
    const database = (db as unknown as { $client: Database.Database }).$client;
    try {
      const [store] = await createAdapterStoreWithSchema(graph, backend);
      const [history] = await createAdapterStoreWithSchema(graph, backend, {
        history: true,
      });
      const statements: string[] = [];
      const detach = sqliteTap(database).attach((statement, execute) => {
        statements.push(statement);
        return execute();
      });
      try {
        let handout: object | undefined;
        let adopted: object | undefined;
        await store.transaction(async (context) => {
          handout = sqlHandle(context);
          const live = handout as Parameters<typeof store.withTransaction>[0];
          const adoptedContext = store.withTransaction(live);
          adopted = adoptedContext;
          expect(sqlHandle(adoptedContext)).toBe(live);
          await adoptedContext.nodes.Item.count();
          await history.withRecordedTransaction(live, async (recorded) => {
            await recorded.nodes.Item.count();
          });
        });
        if (handout === undefined || adopted === undefined)
          throw new Error("Adoption was not captured");
        const stale = handout;
        const adoptedContext = adopted;
        await expectClosed(
          statements,
          () => call(sqlHandle(adoptedContext), "run", sql.raw("SELECT 1")),
          "SQLite adopted context after owner close",
        );
        await expectClosed(
          statements,
          () =>
            store.withTransaction(
              stale as Parameters<typeof store.withTransaction>[0],
            ),
          "SQLite stale plain adoption",
        );
        await expectClosed(
          statements,
          () =>
            history.withRecordedTransaction(
              stale as Parameters<typeof history.withRecordedTransaction>[0],
              () => Promise.resolve(1),
            ),
          "SQLite stale recorded adoption",
        );
      } finally {
        detach();
      }
    } finally {
      await backend.close();
    }
  });

  it("keeps PGlite adoption live and refuses both adoption paths after close", async () => {
    const { backend, client } = await createLocalPgliteBackend({
      vector: false,
    });
    try {
      const [store] = await createAdapterStoreWithSchema(graph, backend);
      const [history] = await createAdapterStoreWithSchema(graph, backend, {
        history: true,
      });
      const statements: string[] = [];
      const detach = pgliteTap(client).attach((statement, execute) => {
        statements.push(statement);
        return execute();
      });
      try {
        let handout: object | undefined;
        let adopted: object | undefined;
        await store.transaction(async (context) => {
          handout = sqlHandle(context);
          const live = handout as Parameters<typeof store.withTransaction>[0];
          const adoptedContext = store.withTransaction(live);
          adopted = adoptedContext;
          expect(sqlHandle(adoptedContext)).toBe(live);
          await adoptedContext.nodes.Item.count();
          await history.withRecordedTransaction(live, async (recorded) => {
            await recorded.nodes.Item.count();
          });
        });
        if (handout === undefined || adopted === undefined)
          throw new Error("Adoption was not captured");
        const stale = handout;
        const adoptedContext = adopted;
        await expectClosed(
          statements,
          () => call(sqlHandle(adoptedContext), "execute", sql.raw("SELECT 1")),
          "PGlite adopted context after owner close",
        );
        await expectClosed(
          statements,
          () =>
            store.withTransaction(
              stale as Parameters<typeof store.withTransaction>[0],
            ),
          "PGlite stale plain adoption",
        );
        await expectClosed(
          statements,
          () =>
            history.withRecordedTransaction(
              stale as Parameters<typeof history.withRecordedTransaction>[0],
              () => Promise.resolve(1),
            ),
          "PGlite stale recorded adoption",
        );
      } finally {
        detach();
      }
    } finally {
      await backend.close();
    }
  });
});

describe("caller-owned native SQL handles", () => {
  it("keeps the SQLite withTransaction handle identical and usable", async () => {
    const { backend, db } = createLocalSqliteBackend();
    const database = (db as unknown as { $client: Database.Database }).$client;
    try {
      const [store] = await createAdapterStoreWithSchema(graph, backend);
      database.exec("BEGIN");
      const adopted = store.withTransaction(db);
      expect(sqlHandle(adopted)).toBe(db);
      await adopted.nodes.Item.count();
      call(db, "run", sql.raw("SELECT 1"));
      database.exec("COMMIT");
      expect(call(db, "run", sql.raw("SELECT 1"))).toBeDefined();
    } finally {
      await backend.close();
    }
  });

  it("keeps the PGlite withTransaction handle identical and usable", async () => {
    const { backend } = await createLocalPgliteBackend({ vector: false });
    try {
      const [store] = await createAdapterStoreWithSchema(graph, backend);
      await backend.transactionWithNative(async (_target, native) => {
        const adopted = store.withTransaction(native);
        expect(sqlHandle(adopted)).toBe(native);
        await adopted.nodes.Item.count();
        expect(
          await call(native as object, "execute", sql.raw("SELECT 1")),
        ).toBeDefined();
      });
    } finally {
      await backend.close();
    }
  });

  it("keeps the SQLite history adoption's SQL guard and the caller handle", async () => {
    const { backend, db } = createLocalSqliteBackend();
    const database = (db as unknown as { $client: Database.Database }).$client;
    try {
      const [store] = await createAdapterStoreWithSchema(graph, backend, {
        history: true,
      });
      database.exec("BEGIN");
      await store.withRecordedTransaction(db, async (context) => {
        await Promise.resolve();
        expect(context.sqlAvailability).toBe("history");
        expect(() => member(context, "sql")).toThrow(ConfigurationError);
      });
      call(db, "run", sql.raw("SELECT 1"));
      database.exec("COMMIT");
      expect(call(db, "run", sql.raw("SELECT 1"))).toBeDefined();
    } finally {
      await backend.close();
    }
  });

  it("keeps the PGlite history adoption's SQL guard and the caller handle", async () => {
    const { backend } = await createLocalPgliteBackend({ vector: false });
    try {
      const [store] = await createAdapterStoreWithSchema(graph, backend, {
        history: true,
      });
      await backend.transactionWithNative(async (_target, native) => {
        await store.withRecordedTransaction(native, async (context) => {
          await Promise.resolve();
          expect(context.sqlAvailability).toBe("history");
          expect(() => member(context, "sql")).toThrow(ConfigurationError);
        });
        expect(
          await call(native as object, "execute", sql.raw("SELECT 1")),
        ).toBeDefined();
      });
    } finally {
      await backend.close();
    }
  });
});
