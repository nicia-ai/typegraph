import { describe, expect, it } from "vitest";

import { emitStandardQuerySql } from "../src/query/compiler/emitter";
import { sql } from "../src/query/sql-fragment";
import { toSqlString } from "./sql-test-utils";

describe("emitStandardQuerySql", () => {
  it("assembles SELECT query from standard fragments", () => {
    const result = emitStandardQuerySql({
      ctes: [sql.raw(`cte_p AS (SELECT 'p-1' AS p_id)`)],
      fromClause: { sql: sql`FROM cte_p`, relations: ["cte_p"] },
      limitOffset: sql`LIMIT 10`,
      orderBy: sql`ORDER BY cte_p.p_id ASC`,
      projection: sql.raw(`cte_p.p_id AS "id"`),
    });

    const sqlText = toSqlString(result);
    expect(sqlText).toContain("WITH cte_p AS (SELECT 'p-1' AS p_id)");
    expect(sqlText).toContain(`SELECT cte_p.p_id AS "id"`);
    expect(sqlText).toContain("FROM cte_p");
    expect(sqlText).toContain("ORDER BY cte_p.p_id ASC");
    expect(sqlText).toContain("LIMIT 10");
  });

  it("assembles query with no CTEs", () => {
    const result = emitStandardQuerySql({
      ctes: [],
      fromClause: { sql: sql`FROM nodes`, relations: [] },
      projection: sql.raw("id"),
    });

    const sqlText = toSqlString(result);
    expect(sqlText).not.toContain("WITH ");
    expect(sqlText).toContain("SELECT id");
    expect(sqlText).toContain("FROM nodes");
  });

  it("assembles query with multiple CTEs", () => {
    const result = emitStandardQuerySql({
      ctes: [
        sql.raw("cte_p AS (SELECT 'p-1' AS p_id)"),
        sql.raw("cte_f AS (SELECT 'f-1' AS f_id, 'p-1' AS p_id)"),
      ],
      fromClause: { sql: sql`FROM cte_f`, relations: ["cte_f"] },
      limitOffset: sql`LIMIT 10`,
      orderBy: sql`ORDER BY cte_f.f_id ASC`,
      projection: sql.raw("cte_f.f_id AS id"),
    });

    const sqlText = toSqlString(result);
    expect(sqlText).toContain("WITH cte_p AS");
    expect(sqlText).toContain(", cte_f AS");
    expect(sqlText).toContain("SELECT cte_f.f_id AS id");
  });

  it("assembles query with GROUP BY and HAVING", () => {
    const result = emitStandardQuerySql({
      ctes: [sql.raw("cte_p AS (SELECT 'p-1' AS p_id, 'Alice' AS p_name)")],
      fromClause: { sql: sql`FROM cte_p`, relations: ["cte_p"] },
      groupBy: sql`GROUP BY cte_p.p_name`,
      having: sql`HAVING COUNT(cte_p.p_id) > 1`,
      projection: sql.raw("cte_p.p_name AS name, COUNT(cte_p.p_id) AS cnt"),
    });

    const sqlText = toSqlString(result);
    expect(sqlText).toContain("GROUP BY cte_p.p_name");
    expect(sqlText).toContain("HAVING COUNT(cte_p.p_id) > 1");
  });
});
