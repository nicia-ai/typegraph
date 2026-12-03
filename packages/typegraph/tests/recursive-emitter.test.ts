import { describe, expect, it } from "vitest";

import { emitRecursiveQuerySql } from "../src/query/compiler/emitter";
import { sql } from "../src/query/sql-fragment";
import { toSqlString } from "./sql-test-utils";

describe("emitRecursiveQuerySql", () => {
  it("assembles recursive query from fragments", () => {
    const result = emitRecursiveQuerySql({
      depthFilter: sql`WHERE depth >= 1`,
      limitOffset: sql`LIMIT 5`,
      orderBy: sql`ORDER BY depth ASC`,
      projection: sql.raw(`f_id AS "friendId"`),
      recursiveCte: sql.raw(
        `recursive_cte AS (SELECT 'p-1' AS p_id, 'f-1' AS f_id, 1 AS depth)`,
      ),
    });

    const sqlText = toSqlString(result);
    expect(sqlText).toContain("WITH RECURSIVE");
    expect(sqlText).toContain("recursive_cte AS");
    expect(sqlText).toContain(`SELECT f_id AS "friendId"`);
    expect(sqlText).toContain("FROM recursive_cte");
    expect(sqlText).toContain("WHERE depth >= 1");
    expect(sqlText).toContain("ORDER BY depth ASC");
    expect(sqlText).toContain("LIMIT 5");
  });

  it("assembles minimal recursive query with only depth filter", () => {
    const result = emitRecursiveQuerySql({
      depthFilter: sql`WHERE depth >= 1`,
      projection: sql.raw(`f_id AS "friendId"`),
      recursiveCte: sql.raw(
        "recursive_cte AS (SELECT 'p-1' AS p_id, 'f-1' AS f_id, 1 AS depth)",
      ),
    });

    const sqlText = toSqlString(result);
    expect(sqlText).toContain("WITH RECURSIVE");
    expect(sqlText).toContain("WHERE depth >= 1");
    expect(sqlText).not.toContain("ORDER BY");
    expect(sqlText).not.toContain("LIMIT");
  });
});
