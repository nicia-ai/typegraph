/**
 * Golden rendering test for the bundled PostgreSQL lock spelling
 * (`postgresFenceSql`): every builder `resolveFenceStatements` derives from
 * `postgresFenceSql`'s two expressions, rendered through `renderPostgres`
 * exactly as a lock site does, asserting the exact SQL text and bound
 * parameters. This pins three things a behavioral test over the lock SITES
 * cannot see because they only assert a statement ran, not its text:
 *
 *  - `LOCK_TABLE_MODE_CLAUSE`'s three modes each render their own distinct
 *    clause (a mutation that swaps one mode's text for another's changes no
 *    site's control flow, so nothing that only exercises the lock arm
 *    notices);
 *  - `acquireKeyedWithIsolation` binds the isolation fact in the SAME
 *    statement as the lock, not a separate one (dropping the isolation
 *    column changes the statement's SHAPE, which a site-level test that
 *    only reads `rows[0]?.transaction_isolation` would still tolerate if the
 *    column merely moved);
 *  - the text `resolveFenceStatements` derives from `postgresFenceSql` is
 *    BYTE-IDENTICAL to what this module's own `acquireKeyed` /
 *    `acquireKeyedWithIsolation` / `isolationFact` rendered before they were
 *    deleted in favor of the derivation — the exact strings below are
 *    unchanged from that prior spelling.
 */
import { describe, expect, it } from "vitest";

import { resolveFenceStatements } from "../src/backend/capabilities/write-fence";
import {
  advisoryLockSingleExpression,
  postgresClearTableDrainSql,
  postgresFenceSql,
  postgresTableDrainSql,
  tryAdvisoryLockExpression,
  tryAdvisoryLockSingleExpression,
} from "../src/backend/drizzle/postgres-fence-sql";
import { renderPostgres, sql } from "../src/query/sql-fragment";
import { requireDefined } from "../src/utils/presence";

const fenceStatements = resolveFenceStatements(postgresFenceSql);
// The style every bundled PostgreSQL lock site resolves: the advisory
// mechanism, with the fences relation named.
const fenceStatementsWithFenceRow = resolveFenceStatements(postgresFenceSql, {
  mechanism: "advisory",
  fencesTableName: "typegraph_fences",
});
const acquireKeyedSnapshotFence = requireDefined(
  fenceStatementsWithFenceRow.acquireKeyedSnapshotFence,
  "an advisory fence naming a fences relation supplies acquireKeyedSnapshotFence",
);
const SNAPSHOT_FENCE_SQL =
  "\n" +
  '    WITH "fence_lock" AS MATERIALIZED (\n' +
  '      SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2)) AS "lock_token"\n' +
  "    )\n" +
  "    \n" +
  '    INSERT INTO "typegraph_fences" (key, generation)\n' +
  '    SELECT $3, 1 FROM "fence_lock" WHERE TRUE\n' +
  '    ON CONFLICT (key) DO UPDATE SET generation = "typegraph_fences".generation + 1\n' +
  "    RETURNING generation, current_setting('transaction_isolation') AS transaction_isolation\n" +
  "  \n" +
  "  ";
// `postgresFenceSql` always supplies `lockTables`, but `FenceSql`'s type
// keeps every member optional (a `row`-mechanism target may omit it), so
// this pinned test asserts presence once instead of at every call site.
const lockTables = requireDefined(
  fenceStatements.lockTables,
  "postgresFenceSql always supplies lockTables",
);

describe("postgresFenceSql renders the bundled PostgreSQL spelling", () => {
  it("acquireKeyed: hashtext(namespace), hashtext(key) for a string key", () => {
    const rendered = renderPostgres(
      fenceStatements.acquireKeyed("typegraph:identity", "graph-1"),
    );
    expect(rendered.sql).toBe(
      "SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))",
    );
    expect(rendered.params).toEqual(["typegraph:identity", "graph-1"]);
  });

  it("acquireKeyed: the database-scoped constant key renders as a bare integer literal, unbound", () => {
    const rendered = renderPostgres(
      fenceStatements.acquireKeyed("typegraph:identity-ddl", 0),
    );
    expect(rendered.sql).toBe("SELECT pg_advisory_xact_lock(hashtext($1), 0)");
    expect(rendered.params).toEqual(["typegraph:identity-ddl"]);
  });

  it("acquireKeyedWithIsolation: the lock and the isolation fact in one statement", () => {
    const rendered = renderPostgres(
      fenceStatements.acquireKeyedWithIsolation(
        "typegraph:recorded-graph-write",
        "graph-1",
      ),
    );
    expect(rendered.sql).toBe(
      "\n    SELECT\n" +
        "      pg_advisory_xact_lock(hashtext($1), hashtext($2)),\n" +
        "      current_setting('transaction_isolation') AS transaction_isolation\n" +
        "  ",
    );
    expect(rendered.params).toEqual([
      "typegraph:recorded-graph-write",
      "graph-1",
    ]);
  });

  it("acquireKeyedSnapshotFence: the lock, then the fence-row advance, then the isolation fact, in one statement", () => {
    const rendered = renderPostgres(
      acquireKeyedSnapshotFence("typegraph:recorded-graph-write", "graph-1"),
    );
    expect(rendered.sql).toBe(SNAPSHOT_FENCE_SQL);
    expect(rendered.params).toEqual([
      "typegraph:recorded-graph-write",
      "graph-1",
      "typegraph:recorded-graph-write:graph-1",
    ]);
  });

  it("acquireKeyedSnapshotFence: absent for a target naming no fences relation, which cannot advance a fence row", () => {
    expect(fenceStatements.acquireKeyedSnapshotFence).toBeUndefined();
  });

  it.each([
    ["share", "SHARE MODE"],
    ["share-row-exclusive", "SHARE ROW EXCLUSIVE MODE"],
    ["access-exclusive", "ACCESS EXCLUSIVE MODE"],
  ] as const)("lockTables: %s renders %s", (mode, clause) => {
    const rendered = renderPostgres(lockTables(["nodes", "edges"], mode));
    expect(rendered.sql).toBe(`LOCK TABLE "nodes", "edges" IN ${clause}`);
    expect(rendered.params).toEqual([]);
  });

  it("isolationFact: the bare session isolation-level read, with no lock", () => {
    const rendered = renderPostgres(fenceStatements.isolationFact());
    expect(rendered.sql).toBe(
      "SELECT current_setting('transaction_isolation') AS transaction_isolation",
    );
    expect(rendered.params).toEqual([]);
  });
});

/**
 * `guards.ts`'s session-fact read (`assertRecordedCaptureTransactionIsolation`)
 * calls `resolveFenceStatements` with its default (advisory) style regardless
 * of which mechanism the target actually declared, wanting only
 * `isolationFact()`. A `row`-mechanism target that supplies
 * `isolationFactExpression` but no `advisoryLockExpression` must still get a
 * rendered fact read from that call — never a construction failure over a
 * member `isolationFact()` does not need.
 */
describe("resolveFenceStatements: the default (advisory) style's isolationFact() needs no advisoryLockExpression", () => {
  it("renders the fact read for a fenceSql supplying ONLY isolationFactExpression", () => {
    const isolationOnly = resolveFenceStatements({
      isolationFactExpression: () =>
        sql`current_setting('transaction_isolation')`,
    });
    const rendered = renderPostgres(isolationOnly.isolationFact());
    expect(rendered.sql).toBe(
      "SELECT current_setting('transaction_isolation') AS transaction_isolation",
    );
    expect(rendered.params).toEqual([]);
  });
});

/**
 * Pins each of the nine write-fence sites' ACTUAL builder call — its real
 * namespace/table/mode constant, not a generic placeholder — so a change to
 * any one site's arguments (the lock key's literal-vs-bound form, a table
 * name, a lock mode) fails here even when nothing about a site's CONTROL
 * FLOW changes. A behavioral test over the lock sites only proves a
 * statement ran; this proves which one.
 */
describe("postgresFenceSql: every lock site's real call, pinned", () => {
  it("store/recorded-capture/clock.ts lockRecordedGraphWrite: acquireKeyedWithIsolation(typegraph:recorded-graph-write, graphId), with no fence-row write", () => {
    const rendered = renderPostgres(
      fenceStatementsWithFenceRow.acquireKeyedWithIsolation(
        "typegraph:recorded-graph-write",
        "graph-1",
      ),
    );
    expect(rendered.sql).toBe(
      "\n" +
        "    SELECT\n" +
        "      pg_advisory_xact_lock(hashtext($1), hashtext($2)),\n" +
        "      current_setting('transaction_isolation') AS transaction_isolation\n" +
        "  ",
    );
    expect(rendered.sql).not.toContain("typegraph_fences");
    expect(rendered.params).toEqual([
      "typegraph:recorded-graph-write",
      "graph-1",
    ]);
  });

  it("store/recorded-capture/clock.ts lockRecordedGraphDecision: acquireKeyedSnapshotFence(typegraph:recorded-graph-write, graphId)", () => {
    const rendered = renderPostgres(
      acquireKeyedSnapshotFence("typegraph:recorded-graph-write", "graph-1"),
    );
    expect(rendered.sql).toBe(SNAPSHOT_FENCE_SQL);
    expect(rendered.params).toEqual([
      "typegraph:recorded-graph-write",
      "graph-1",
      "typegraph:recorded-graph-write:graph-1",
    ]);
  });

  it("store/recorded-capture/clock.ts lockRecordedClock: acquireKeyed(typegraph:recorded-clock, graphId)", () => {
    const rendered = renderPostgres(
      fenceStatements.acquireKeyed("typegraph:recorded-clock", "graph-1"),
    );
    expect(rendered.sql).toBe(
      "SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))",
    );
    expect(rendered.params).toEqual(["typegraph:recorded-clock", "graph-1"]);
  });

  it("identity/service-read.ts lockIdentityGraph: acquireKeyed(typegraph:identity, graphId)", () => {
    const rendered = renderPostgres(
      fenceStatements.acquireKeyed("typegraph:identity", "graph-1"),
    );
    expect(rendered.sql).toBe(
      "SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))",
    );
    expect(rendered.params).toEqual(["typegraph:identity", "graph-1"]);
  });

  it("identity/service-read.ts lockIdentityEnablementNodes: lockTables([typegraph_nodes], share)", () => {
    const rendered = renderPostgres(lockTables(["typegraph_nodes"], "share"));
    expect(rendered.sql).toBe('LOCK TABLE "typegraph_nodes" IN SHARE MODE');
    expect(rendered.params).toEqual([]);
  });

  it("identity/schema-transition.ts lockIdentityDdl: acquireKeyed(typegraph:identity-ddl, 0)", () => {
    const rendered = renderPostgres(
      fenceStatements.acquireKeyed("typegraph:identity-ddl", 0),
    );
    expect(rendered.sql).toBe("SELECT pg_advisory_xact_lock(hashtext($1), 0)");
    expect(rendered.params).toEqual(["typegraph:identity-ddl"]);
  });

  it("graph-merge/provenance-store.ts drainUnfencedRowWriters: lockTables([typegraph_nodes, typegraph_edges], share-row-exclusive)", () => {
    const rendered = renderPostgres(
      lockTables(["typegraph_nodes", "typegraph_edges"], "share-row-exclusive"),
    );
    expect(rendered.sql).toBe(
      'LOCK TABLE "typegraph_nodes", "typegraph_edges" IN SHARE ROW EXCLUSIVE MODE',
    );
    expect(rendered.params).toEqual([]);
  });

  it("backend/drizzle/contribution-materializations.ts lockContributionDdl: acquireKeyed(typegraph:contribution-ddl, 0)", () => {
    const rendered = renderPostgres(
      fenceStatements.acquireKeyed("typegraph:contribution-ddl", 0),
    );
    expect(rendered.sql).toBe("SELECT pg_advisory_xact_lock(hashtext($1), 0)");
    expect(rendered.params).toEqual(["typegraph:contribution-ddl"]);
  });

  it("backend/drizzle/contribution-materializations.ts lockSharedFulltextTable: lockTables([typegraph_node_fulltext], access-exclusive)", () => {
    const rendered = renderPostgres(
      lockTables(["typegraph_node_fulltext"], "access-exclusive"),
    );
    expect(rendered.sql).toBe(
      'LOCK TABLE "typegraph_node_fulltext" IN ACCESS EXCLUSIVE MODE',
    );
    expect(rendered.params).toEqual([]);
  });

  it("store/recorded-capture/guards.ts assertRecordedCaptureTransactionIsolation: isolationFact()", () => {
    const rendered = renderPostgres(fenceStatements.isolationFact());
    expect(rendered.sql).toBe(
      "SELECT current_setting('transaction_isolation') AS transaction_isolation",
    );
    expect(rendered.params).toEqual([]);
  });

  it("single- and two-argument schema/clear advisory lock and clear table-drain helpers render exact PostgreSQL forms", () => {
    expect(renderPostgres(advisoryLockSingleExpression("graph-1"))).toEqual({
      sql: "pg_advisory_xact_lock(hashtext($1))",
      params: ["graph-1"],
    });
    expect(renderPostgres(tryAdvisoryLockSingleExpression("graph-1"))).toEqual({
      sql: "pg_try_advisory_xact_lock(hashtext($1))",
      params: ["graph-1"],
    });
    expect(
      renderPostgres(
        tryAdvisoryLockExpression("typegraph:recorded-graph-write", "graph-1"),
      ),
    ).toEqual({
      sql: "pg_try_advisory_xact_lock(hashtext($1), hashtext($2))",
      params: ["typegraph:recorded-graph-write", "graph-1"],
    });
    expect(
      renderPostgres(
        tryAdvisoryLockExpression("typegraph:identity", "graph-1"),
      ),
    ).toEqual({
      sql: "pg_try_advisory_xact_lock(hashtext($1), hashtext($2))",
      params: ["typegraph:identity", "graph-1"],
    });
    expect(
      renderPostgres(tryAdvisoryLockExpression("typegraph:identity-ddl", 0)),
    ).toEqual({
      sql: "pg_try_advisory_xact_lock(hashtext($1), 0)",
      params: ["typegraph:identity-ddl"],
    });
    expect(
      renderPostgres(
        postgresClearTableDrainSql([
          "typegraph_nodes",
          "typegraph_edges",
          "typegraph_node_uniques",
          "typegraph_edge_claims",
        ]),
      ),
    ).toEqual({
      sql: 'LOCK TABLE "typegraph_nodes", "typegraph_edges", "typegraph_node_uniques", "typegraph_edge_claims" IN EXCLUSIVE MODE',
      params: [],
    });
    expect(
      renderPostgres(
        postgresClearTableDrainSql(
          [
            "typegraph_nodes",
            "typegraph_edges",
            "typegraph_node_uniques",
            "typegraph_edge_claims",
          ],
          { nowait: true },
        ),
      ),
    ).toEqual({
      sql: 'LOCK TABLE "typegraph_nodes", "typegraph_edges", "typegraph_node_uniques", "typegraph_edge_claims" IN EXCLUSIVE MODE NOWAIT',
      params: [],
    });
    expect(
      renderPostgres(
        postgresTableDrainSql(
          ["typegraph_nodes", "typegraph_edges"],
          "share-row-exclusive",
          { nowait: true },
        ),
      ),
    ).toEqual({
      sql: 'LOCK TABLE "typegraph_nodes", "typegraph_edges" IN SHARE ROW EXCLUSIVE MODE NOWAIT',
      params: [],
    });
    expect(
      renderPostgres(
        postgresTableDrainSql(["typegraph_edges"], "share-row-exclusive", {
          nowait: false,
        }),
      ),
    ).toEqual({
      sql: 'LOCK TABLE "typegraph_edges" IN SHARE ROW EXCLUSIVE MODE',
      params: [],
    });
  });
});
