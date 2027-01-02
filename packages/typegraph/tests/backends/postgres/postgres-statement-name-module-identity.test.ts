/**
 * Two copies of the package can share one pg pool: a dependency tree that
 * resolves the library twice, a bundler or dev server that loads the module
 * again, or two processes behind the same connection. Each copy names its
 * prepared statements, and pg refuses a name it already prepared with
 * different SQL text. Names must therefore stay unique per loaded copy, not
 * only within one copy's module-scope cache.
 */
import { sql } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";

import type { AnyPgDatabase } from "../../../src/backend/drizzle/execution/postgres-execution";

type QueryConfig = Readonly<{
  name?: string;
  text: string;
  values: readonly unknown[];
}>;

/**
 * One pg connection that remembers the SQL text prepared under each name,
 * as node-postgres does for the lifetime of a connection.
 */
function makeSharedConnection() {
  const preparedSqlByName = new Map<string, string>();
  const sentNames: string[] = [];
  const query = vi.fn((configOrSql: QueryConfig | string) => {
    if (typeof configOrSql === "string") {
      return Promise.resolve({ rows: [] as readonly unknown[] });
    }
    if (configOrSql.name === undefined) {
      return Promise.resolve({ rows: [] as readonly unknown[] });
    }
    sentNames.push(configOrSql.name);
    const existingSql = preparedSqlByName.get(configOrSql.name);
    if (existingSql !== undefined && existingSql !== configOrSql.text) {
      return Promise.reject(
        new Error(
          `Prepared statements must be unique - '${configOrSql.name}' was used for a different statement`,
        ),
      );
    }
    preparedSqlByName.set(configOrSql.name, configOrSql.text);
    return Promise.resolve({ rows: [{ sqlText: configOrSql.text }] });
  });

  const compiled = new WeakMap<object, string>();
  let counter = 0;
  const db = {
    $client: { query },
    dialect: {
      sqlToQuery(queryObject: object) {
        let sqlText = compiled.get(queryObject);
        if (sqlText === undefined) {
          counter += 1;
          sqlText = `SELECT ${counter} AS x`;
          compiled.set(queryObject, sqlText);
        }
        return {
          params: [1] as readonly unknown[],
          sql: sqlText,
        };
      },
    },
    execute: vi.fn(() => Promise.resolve({ rows: [] as readonly unknown[] })),
  } as unknown as AnyPgDatabase;

  return { db, sentNames };
}

describe("prepared-statement names across package instances", () => {
  it("keeps two copies' different statements distinct on one connection", async () => {
    const firstModule =
      await import("../../../src/backend/drizzle/execution/postgres-execution");
    vi.resetModules();
    const secondModule =
      await import("../../../src/backend/drizzle/execution/postgres-execution");

    expect(secondModule.createPostgresExecutionAdapter).not.toBe(
      firstModule.createPostgresExecutionAdapter,
    );
    firstModule.resetStatementNameCacheForTests();
    secondModule.resetStatementNameCacheForTests();

    const { db, sentNames } = makeSharedConnection();
    const firstAdapter = firstModule.createPostgresExecutionAdapter(db);
    const secondAdapter = secondModule.createPostgresExecutionAdapter(db);
    const firstQuery = sql`q1`;
    const secondQuery = sql`q2`;

    const firstRows = await firstAdapter.execute<{ sqlText: string }>(
      firstQuery,
    );
    const secondRows = await secondAdapter.execute<{ sqlText: string }>(
      secondQuery,
    );
    const reusedRows = await firstAdapter.execute<{ sqlText: string }>(
      firstQuery,
    );

    expect(firstRows).toEqual([{ sqlText: "SELECT 1 AS x" }]);
    expect(secondRows).toEqual([{ sqlText: "SELECT 2 AS x" }]);
    expect(reusedRows).toEqual([{ sqlText: "SELECT 1 AS x" }]);
    expect(sentNames).toHaveLength(3);
    expect(sentNames[0]).toMatch(/^tg_[0-9a-f]{32}_\d+$/u);
    expect(sentNames[1]).toMatch(/^tg_[0-9a-f]{32}_\d+$/u);
    expect(sentNames[0]).not.toBe(sentNames[1]);
    expect(sentNames[2]).toBe(sentNames[0]);
  });
});
