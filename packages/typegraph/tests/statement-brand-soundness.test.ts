/**
 * The predicates the statement-brand soundness ratchet
 * (`gateway-ratchet.setup.ts`) holds every read-, scratch- and control-branded
 * statement to: each refuses the statements its brand must never be minted on.
 */
import { describe, expect, it } from "vitest";

import { sql } from "../src/query/sql-fragment";
import {
  brandedStatementText,
  CONTROL_STATEMENT_SHAPES,
  controlBrandViolation,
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

describe("the control brand's soundness predicate", () => {
  it.each([
    ["a transaction begin", "BEGIN IMMEDIATE"],
    ["a commit", "COMMIT"],
    ["a savepoint", "SAVEPOINT typegraph_frame_writes"],
    [
      "a savepoint with a deliberately malformed name",
      "SAVEPOINT test_statement_failure_unit rejected",
    ],
    ["a savepoint release", "RELEASE SAVEPOINT typegraph_frame_writes"],
    ["a rollback to a savepoint", "ROLLBACK TO SAVEPOINT typegraph_set_update"],
    ["an advisory lock", "SELECT pg_advisory_xact_lock(hashtext(?), 0)"],
    [
      "a try-advisory lock",
      "SELECT pg_try_advisory_xact_lock(hashtext(?), hashtext(?)) AS acquired",
    ],
    [
      "an advisory lock reading the isolation level",
      "SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?)), current_setting('transaction_isolation') AS transaction_isolation",
    ],
    [
      "a row lock read",
      'SELECT version, is_active FROM "typegraph_schema_versions" WHERE graph_id = ? ORDER BY version FOR UPDATE NOWAIT',
    ],
    ["the health probe", "SELECT 1"],
    [
      "a table lock",
      'LOCK TABLE "typegraph_nodes", "typegraph_edges" IN ACCESS EXCLUSIVE MODE NOWAIT',
    ],
    ["a session setting", "SELECT set_config(?, ?, true)"],
    [
      "a session setting that restores several values",
      "SELECT set_config(?, NULL, true), set_config(?, ?, true)",
    ],
    [
      "a session setting that reads the prior value",
      "WITH prior AS MATERIALIZED (SELECT current_setting(?, true) AS previous) SELECT prior.previous, set_config(?, ?, true) AS applied FROM prior",
    ],
    ["SET LOCAL", "SET LOCAL lock_timeout = '200ms'"],
    [
      "the fence-row upsert",
      '\n  INSERT INTO "typegraph_fences" (key, generation)\n  VALUES (?, 1)\n  ON CONFLICT (key) DO UPDATE SET generation = "typegraph_fences".generation + 1\n  RETURNING generation\n',
    ],
    [
      "the fence-row upsert behind its advisory lock",
      'WITH "fence_lock" AS MATERIALIZED (SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?)) AS "lock_token") INSERT INTO "typegraph_fences" (key, generation) SELECT ?, 1 FROM "fence_lock" WHERE TRUE ON CONFLICT (key) DO UPDATE SET generation = "typegraph_fences".generation + 1 RETURNING generation, current_setting(\'transaction_isolation\') AS transaction_isolation',
    ],
    [
      "the fence-row upsert on a prefixed fences table",
      'INSERT INTO "tra_fences" (key, generation) VALUES (?, 1) ON CONFLICT (key) DO UPDATE SET generation = "tra_fences".generation + 1 RETURNING generation',
    ],
    [
      "the writer slot's no-op write",
      'UPDATE "typegraph_nodes" SET graph_id = graph_id WHERE 0',
    ],
  ])("accepts %s", (_label, text) => {
    expect(controlBrandViolation(text)).toBeUndefined();
  });

  it.each([
    [
      "an INSERT into a graph table",
      'INSERT INTO "typegraph_nodes" (id) VALUES (?)',
    ],
    [
      "the fence-row upsert shape on a graph table",
      'INSERT INTO "typegraph_nodes" (key, generation) VALUES (?, 1) ON CONFLICT (key) DO UPDATE SET generation = "typegraph_nodes".generation + 1 RETURNING generation',
    ],
    [
      "a fence-row upsert whose conflict arm updates another table",
      'INSERT INTO "typegraph_fences" (key, generation) VALUES (?, 1) ON CONFLICT (key) DO UPDATE SET generation = "typegraph_nodes".generation + 1 RETURNING generation',
    ],
    ["an UPDATE of a graph table", 'UPDATE "typegraph_nodes" SET id = ?'],
    [
      "a no-op write to the edges table",
      'UPDATE "typegraph_edges" SET graph_id = graph_id WHERE 0',
    ],
    [
      "a DELETE after a lock",
      'SELECT pg_advisory_xact_lock(hashtext(?)); DELETE FROM "typegraph_nodes"',
    ],
    [
      "a row lock read carrying a data-modifying CTE",
      'WITH gone AS (DELETE FROM "typegraph_nodes" RETURNING id) SELECT id FROM gone FOR UPDATE',
    ],
    ["a plain read", 'SELECT id FROM "typegraph_nodes"'],
    [
      "a set_config beside a write",
      "SELECT set_config(?, ?, true); DELETE FROM t",
    ],
    ["a savepoint with a trailing statement", "SAVEPOINT a; DELETE FROM t"],
  ])("refuses %s", (_label, text) => {
    expect(controlBrandViolation(text)).toContain(
      "none of the allowed control shapes",
    );
  });

  it("names every shape the allowlist holds", () => {
    expect(CONTROL_STATEMENT_SHAPES.map((shape) => shape.name)).toEqual([
      "transaction control",
      "advisory lock",
      "row lock or health probe",
      "table lock",
      "session setting",
      "fence-row upsert",
      "writer slot",
    ]);
  });
});
