/**
 * The predicates the statement-brand soundness ratchet
 * (`gateway-ratchet.setup.ts`) holds every read- and scratch-branded statement
 * to: each refuses the statements its brand must never be minted on.
 */
import { describe, expect, it } from "vitest";

import { sql } from "../src/query/sql-fragment";
import {
  brandedStatementText,
  readBrandViolation,
  scratchBrandViolation,
} from "./statement-brand-soundness";

const WORKING_TABLE = '"typegraph_iterative_r1"';

describe("the read brand's soundness predicate", () => {
  it.each([
    ["a SELECT", 'SELECT id FROM "typegraph_nodes" WHERE graph_id = ?'],
    [
      "a recursive WITH … SELECT",
      "WITH RECURSIVE reach(id) AS (SELECT ? UNION SELECT e.to_id FROM typegraph_edges e JOIN reach ON e.from_id = reach.id) SELECT id FROM reach",
    ],
    ["a parenthesized compound", "(SELECT 1) UNION ALL (SELECT 2)"],
    [
      "keywords inside literals, quoted names and comments",
      `SELECT "update", 'DELETE FROM x; FOR UPDATE' AS note /* INSERT */ FROM "delete" -- nextval(\n`,
    ],
    ["a column named like a keyword", "SELECT deleted_at, updated_at FROM t"],
  ])("accepts %s", (_label, text) => {
    expect(readBrandViolation(text)).toBeUndefined();
  });

  it.each([
    [
      "an INSERT … RETURNING",
      "INSERT INTO t (id) VALUES (?) RETURNING id",
      "starts with INSERT",
    ],
    [
      "a data-modifying CTE",
      "WITH gone AS (DELETE FROM t WHERE id = ? RETURNING id) SELECT id FROM gone",
      "contains DELETE",
    ],
    ["an UPDATE", "UPDATE t SET a = 1 RETURNING a", "starts with UPDATE"],
    ["SELECT … FOR UPDATE", "SELECT id FROM t FOR UPDATE", "contains UPDATE"],
    ["SELECT … FOR SHARE", "SELECT id FROM t FOR SHARE", "takes a row lock"],
    [
      "SELECT … FOR KEY SHARE",
      "SELECT id FROM t FOR KEY SHARE",
      "takes a row lock",
    ],
    [
      "an advisory lock",
      "SELECT pg_advisory_xact_lock(hashtext(?))",
      "calls pg_advisory_xact_lock()",
    ],
    ["a sequence advance", "SELECT nextval('s')", "calls nextval()"],
    [
      "a session setting",
      "SELECT set_config('work_mem', ?, true)",
      "calls set_config()",
    ],
    ["SELECT … INTO", "SELECT * INTO copy FROM t", "contains INTO"],
    ["two statements", "SELECT 1; DELETE FROM t", "more than one statement"],
    ["a PRAGMA", "PRAGMA foreign_keys = ON", "starts with PRAGMA"],
  ])("refuses %s", (_label, text, reason) => {
    expect(readBrandViolation(text)).toContain(reason);
  });

  it("renders a fragment's text, names and bound values", () => {
    const fragment = sql`SELECT ${sql.identifier("id")} FROM t WHERE x = ${"DELETE"}`;

    expect(brandedStatementText(fragment)).toBe(
      'SELECT "id" FROM t WHERE x = ?',
    );
    expect(readBrandViolation(brandedStatementText(fragment))).toBeUndefined();
  });
});

describe("the scratch brand's soundness predicate", () => {
  it.each([
    [
      "an INSERT … RETURNING into the working table, upserting on conflict",
      `INSERT INTO ${WORKING_TABLE} (node_id) SELECT n.id FROM "typegraph_nodes" n ON CONFLICT (node_id) DO UPDATE SET depth = excluded.depth RETURNING node_id`,
    ],
    [
      "an UPDATE … RETURNING of the working table",
      `UPDATE ${WORKING_TABLE} SET label_id = next_label_id RETURNING node_id`,
    ],
    [
      "a TEMP table",
      `CREATE TEMP TABLE ${WORKING_TABLE} (node_id TEXT NOT NULL)`,
    ],
    [
      "an index on the working table",
      `CREATE INDEX "typegraph_iterative_r1_frontier" ON ${WORKING_TABLE} (graph_id, run_id)`,
    ],
    ["a drop", `DROP TABLE IF EXISTS ${WORKING_TABLE}`],
    ["a temp-schema analyze", `ANALYZE temp.${WORKING_TABLE}`],
  ])("accepts %s", (_label, text) => {
    expect(scratchBrandViolation(text)).toBeUndefined();
  });

  it.each([
    [
      "an INSERT into a graph table",
      `INSERT INTO "typegraph_nodes" (id) SELECT node_id FROM ${WORKING_TABLE}`,
      'writes "typegraph_nodes"',
    ],
    [
      "a data-modifying CTE on a graph table",
      `WITH moved AS (UPDATE "typegraph_edges" SET valid_to = ? RETURNING id) INSERT INTO ${WORKING_TABLE} (node_id) SELECT id FROM moved`,
      'writes "typegraph_edges"',
    ],
    [
      "a table that is not TEMP",
      `CREATE TABLE ${WORKING_TABLE} (node_id TEXT)`,
      "without a recognizable scratch target",
    ],
    [
      "an index on a graph table",
      `CREATE INDEX "typegraph_iterative_r1_x" ON "typegraph_nodes" (id)`,
      'writes "typegraph_nodes"',
    ],
    [
      "a relation qualified with a persistent schema",
      `DROP TABLE public.${WORKING_TABLE}`,
      "is not a working relation",
    ],
    [
      "a read that writes nothing",
      `SELECT node_id FROM ${WORKING_TABLE}`,
      "writes no relation",
    ],
    [
      "a lock",
      'LOCK TABLE "typegraph_nodes" IN SHARE MODE',
      "without a recognizable scratch target",
    ],
    [
      "a locking read",
      `INSERT INTO ${WORKING_TABLE} (node_id) SELECT id FROM "typegraph_nodes" FOR UPDATE`,
      "takes a row lock",
    ],
  ])("refuses %s", (_label, text, reason) => {
    expect(scratchBrandViolation(text)).toContain(reason);
  });
});
