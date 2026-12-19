/**
 * #135: durable, enforced fulltext materialization on SQLite.
 *
 * `createStoreWithSchema` is the single canonical writer of the durable
 * `typegraph_contribution_materializations` marker. The sync
 * `createStore` path is attach-only and zero-I/O: it never lazily
 * materializes the FTS5 virtual table. A fulltext read/write — or an
 * adopted transaction — against a database with no valid marker throws
 * `StoreNotInitializedError` instead of silently emitting DDL on the
 * hot path (the pre-#135 behavior).
 *
 * Also covers the drizzle-kit gap (drizzle-kit can't model FTS5 virtual
 * tables, so `drizzle-kit push` leaves every typegraph table EXCEPT
 * `typegraph_node_fulltext`): `createStoreWithSchema` closes it as part
 * of the same durable-materialization step.
 */
import Database from "better-sqlite3";
import { getTableName } from "drizzle-orm";
import {
  type BetterSQLite3Database,
  drizzle,
} from "drizzle-orm/better-sqlite3";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import {
  createStore,
  createStoreWithSchema,
  defineGraph,
  defineNode,
  MigrationError,
  searchable,
  StoreNotInitializedError,
} from "../src";
import { DEPLOYMENT_CONTRIBUTION_GRAPH_ID } from "../src/backend";
import { generateSqliteDDL } from "../src/backend/drizzle/ddl";
import { createSqliteBackend } from "../src/backend/drizzle/sqlite";
import { fts5Strategy } from "../src/backend/sqlite";
import { tables as defaultTables } from "../src/backend/sqlite";
import { requireDefined } from "../src/utils/presence";

/**
 * Builds an in-memory SQLite database that has every typegraph table
 * EXCEPT the FTS5 fulltext virtual table — the post-`drizzle-kit
 * push` state where drizzle-kit creates the Drizzle-modeled tables
 * but skips the strategy-owned FTS5 virtual table.
 */
function createDrizzleKitOnlySqlite(): {
  sqlite: Database.Database;
  db: BetterSQLite3Database;
} {
  const sqlite = new Database(":memory:");
  const drizzleOnlyDdl = generateSqliteDDL(defaultTables, fts5Strategy).filter(
    (statement) => !statement.includes(defaultTables.fulltextTableName),
  );
  for (const statement of drizzleOnlyDdl) {
    sqlite.exec(statement);
  }
  return { sqlite, db: drizzle(sqlite) };
}

const Document = defineNode("Doc", {
  schema: z.object({
    title: searchable({ language: "english" }),
  }),
});

const FtGraph = defineGraph({
  id: "fulltext-bootstrap-gap",
  nodes: { Doc: { type: Document } },
  edges: {},
});

const SecondFtGraph = defineGraph({
  id: "sqlite_fulltext_bootstrap_second",
  nodes: { Doc: { type: Document } },
  edges: {},
});

const CONTRIB_MAT_TABLE = getTableName(
  defaultTables.contributionMaterializations,
);

describe("#135 durable fulltext materialization (SQLite)", () => {
  let sqlite: Database.Database;
  let db: BetterSQLite3Database;

  beforeEach(() => {
    ({ sqlite, db } = createDrizzleKitOnlySqlite());
  });

  it("starts with the fulltext virtual table missing", () => {
    expect(() =>
      sqlite.prepare(`SELECT * FROM ${defaultTables.fulltextTableName}`).all(),
    ).toThrow(/no such table/);
    sqlite.close();
  });

  it("createStoreWithSchema materializes the fulltext table and writes the durable marker", async () => {
    const backend = createSqliteBackend(db, {
      executionProfile: { isSync: true },
      tables: defaultTables,
    });

    const [store] = await createStoreWithSchema(FtGraph, backend);

    // The canonical boot path created the FTS5 table.
    const rows = sqlite
      .prepare(`SELECT * FROM ${defaultTables.fulltextTableName}`)
      .all();
    expect(rows).toEqual([]);

    // The durable marker was recorded for this graph.
    const markers = sqlite
      .prepare(
        `SELECT graph_id, logical_name, owner, materialized_at, last_error ` +
          `FROM ${CONTRIB_MAT_TABLE}`,
      )
      .all() as readonly {
      graph_id: string;
      logical_name: string;
      owner: string;
      materialized_at: string | null;
      last_error: string | null;
    }[];
    expect(markers).toHaveLength(2);
    const deploymentMarker = markers.find(
      (marker) => marker.graph_id === DEPLOYMENT_CONTRIBUTION_GRAPH_ID,
    );
    const graphMarker = markers.find(
      (marker) => marker.graph_id === FtGraph.id,
    );
    expect(deploymentMarker?.logical_name).toBe("fulltext");
    expect(deploymentMarker?.owner).toBe(fts5Strategy.name);
    expect(deploymentMarker?.materialized_at).not.toBeNull();
    expect(deploymentMarker?.last_error).toBeNull();
    expect(graphMarker?.logical_name).toBe("fulltext");
    expect(graphMarker?.owner).toBe(fts5Strategy.name);
    expect(graphMarker?.materialized_at).not.toBeNull();
    expect(graphMarker?.last_error).toBeNull();

    // And the searchable() write lands without error.
    await store.nodes.Doc.create({ title: "hello world" });

    const fulltext = sqlite
      .prepare(`SELECT content FROM ${defaultTables.fulltextTableName}`)
      .all() as readonly { content: string }[];
    expect(fulltext).toHaveLength(1);
    expect(fulltext[0]?.content).toBe("hello world");

    sqlite.close();
  });

  it("activates a second graph without repeating fulltext DDL", async () => {
    const backend = createSqliteBackend(db, {
      executionProfile: { isSync: true },
      tables: defaultTables,
    });
    await createStoreWithSchema(FtGraph, backend);

    // A fresh backend instance represents a new runtime process. The shared
    // table is already physically attested; opening this graph should only
    // add its graph-local activation marker.
    const secondBackend = createSqliteBackend(db, {
      executionProfile: { isSync: true },
      tables: defaultTables,
    });
    const [secondStore] = await createStoreWithSchema(
      SecondFtGraph,
      secondBackend,
    );
    await secondStore.nodes.Doc.create({ title: "second graph" });

    const markers = sqlite
      .prepare(
        `SELECT graph_id FROM ${CONTRIB_MAT_TABLE} ` +
          `WHERE logical_name = 'fulltext' ORDER BY graph_id`,
      )
      .all() as readonly { graph_id: string }[];
    expect(markers.map((row) => row.graph_id)).toEqual([
      "__typegraph_deployment__",
      FtGraph.id,
      SecondFtGraph.id,
    ]);
    sqlite.close();
  });

  it("sync createStore path throws StoreNotInitializedError on a fulltext write (no lazy materialization)", async () => {
    // createStore is sync, attach-only, and skips
    // loadActiveSchemaWithBootstrap. Against an uninitialized database
    // the fulltext write must refuse loudly instead of self-healing.
    const backend = createSqliteBackend(db, {
      executionProfile: { isSync: true },
      tables: defaultTables,
    });
    const store = createStore(FtGraph, backend);

    await expect(
      store.nodes.Doc.create({ title: "should not persist" }),
    ).rejects.toBeInstanceOf(StoreNotInitializedError);

    // No table was lazily created on the hot path.
    expect(() =>
      sqlite.prepare(`SELECT * FROM ${defaultTables.fulltextTableName}`).all(),
    ).toThrow(/no such table/);

    sqlite.close();
  });

  it("a fulltext write inside store.transaction() throws StoreNotInitializedError (no DDL in the business tx)", async () => {
    // The tx-scoped backend's fulltext methods assert the durable
    // marker at point of use — a cached SELECT, never DDL. The
    // uninitialized database makes the fulltext write refuse, so the
    // transaction rolls back and nothing is created.
    const backend = createSqliteBackend(db, {
      executionProfile: { isSync: true },
      tables: defaultTables,
    });
    const store = createStore(FtGraph, backend);

    await expect(
      store.transaction(async (tx) => {
        await tx.nodes.Doc.create({ title: "tx" });
      }),
    ).rejects.toBeInstanceOf(StoreNotInitializedError);

    // The gate emitted no DDL: the FTS5 table was never created.
    expect(() =>
      sqlite.prepare(`SELECT * FROM ${defaultTables.fulltextTableName}`).all(),
    ).toThrow(/no such table/);

    sqlite.close();
  });

  it("a warmed root or earlier transaction cannot authorize a later marker assertion", async () => {
    const backend = createSqliteBackend(db, {
      executionProfile: { isSync: true },
      tables: defaultTables,
    });
    try {
      const [store] = await createStoreWithSchema(FtGraph, backend);
      await store.transaction(async (tx) => {
        await tx.nodes.Doc.create({ title: "first" });
      });
      sqlite.exec(`DELETE FROM ${CONTRIB_MAT_TABLE}`);
      await expect(
        store.transaction(async (tx) => {
          await tx.nodes.Doc.create({ title: "unattested" });
        }),
      ).rejects.toMatchObject({
        name: "StoreNotInitializedError",
        details: { reason: "missing" },
      });
      expect(await store.nodes.Doc.count()).toBe(1);
    } finally {
      sqlite.close();
    }
  });

  it("createStore against an already-initialized database works without re-running boot", async () => {
    // First process boots the database via the canonical writer.
    const bootBackend = createSqliteBackend(db, {
      executionProfile: { isSync: true },
      tables: defaultTables,
    });
    await createStoreWithSchema(FtGraph, bootBackend);

    // A subsequent fresh backend instance (cold latch) attaches via the
    // sync createStore — the durable marker, not an in-memory boolean,
    // is what lets the hot path proceed DML-only.
    const attachBackend = createSqliteBackend(db, {
      executionProfile: { isSync: true },
      tables: defaultTables,
    });
    const store = createStore(FtGraph, attachBackend);
    await store.nodes.Doc.create({ title: "attach path works" });

    const rows = sqlite
      .prepare(`SELECT content FROM ${defaultTables.fulltextTableName}`)
      .all() as readonly { content: string }[];
    expect(rows).toHaveLength(1);
    expect(rows[0]?.content).toBe("attach path works");

    sqlite.close();
  });

  it("transaction() with transactionMode 'none' rejects without side effects", async () => {
    // The early-rejection fires before any work — a backend configured
    // without transactions never touches the fulltext or marker tables.
    const backend = createSqliteBackend(db, {
      executionProfile: { isSync: true, transactionMode: "none" },
      tables: defaultTables,
    });

    const callback = vi.fn(() => Promise.resolve("unreached"));
    await expect(backend.transaction(callback)).rejects.toThrow(
      /does not support atomic transactions/,
    );
    expect(callback).not.toHaveBeenCalled();
    expect(() =>
      sqlite.prepare(`SELECT * FROM ${defaultTables.fulltextTableName}`).all(),
    ).toThrow(/no such table/);

    sqlite.close();
  });

  it("ensureFulltextTable(graphId) is the durable-marker writer and is idempotent", async () => {
    const backend = createSqliteBackend(db, {
      executionProfile: { isSync: true },
      tables: defaultTables,
    });

    expect(backend.ensureFulltextTable).toBeTypeOf("function");

    await requireDefined(backend.ensureFulltextTable)(FtGraph.id);
    await requireDefined(backend.ensureFulltextTable)(FtGraph.id);
    await requireDefined(backend.ensureFulltextTable)(FtGraph.id);

    // Exactly one durable marker row, no error recorded.
    const markers = sqlite
      .prepare(
        `SELECT last_error FROM ${CONTRIB_MAT_TABLE} ` +
          `WHERE graph_id = '${FtGraph.id}'`,
      )
      .all() as readonly { last_error: string | null }[];
    expect(markers).toHaveLength(1);
    expect(markers[0]?.last_error).toBeNull();

    // Inserts still work after multiple ensure calls — no double-create
    // surprise from FTS5.
    sqlite.exec(
      `INSERT INTO ${defaultTables.fulltextTableName} ` +
        `(graph_id, node_kind, node_id, content, language, updated_at) ` +
        `VALUES ('g', 'Doc', 'n', 'body', 'english', '2026-01-01T00:00:00.000Z')`,
    );

    const rows = sqlite
      .prepare(
        `SELECT graph_id, node_id FROM ${defaultTables.fulltextTableName}`,
      )
      .all() as readonly { graph_id: string; node_id: string }[];
    expect(rows).toEqual([{ graph_id: "g", node_id: "n" }]);

    sqlite.close();
  });
});

describe("#135 signature drift is a loud error, never silently re-blessed", () => {
  let sqlite: Database.Database;
  let db: BetterSQLite3Database;

  beforeEach(() => {
    sqlite = new Database(":memory:");
    for (const statement of generateSqliteDDL(defaultTables, fts5Strategy)) {
      sqlite.exec(statement);
    }
    db = drizzle(sqlite);
  });

  // Same contribution identity (graph/logicalName/owner/tableName) but a
  // changed `createDdl` — the exact shape #129's drift signature exists
  // to detect. The extra statement is idempotent so the FTS5 table is
  // unaffected; only the recorded signature would differ.
  const driftStrategy: typeof fts5Strategy = {
    ...fts5Strategy,
    ownedTables(primaryTableName) {
      return fts5Strategy.ownedTables(primaryTableName).map((contribution) => ({
        ...contribution,
        createDdl: [
          ...contribution.createDdl,
          "CREATE TABLE IF NOT EXISTS typegraph_drift_probe (x)",
        ],
      }));
    },
  };

  it("ensureRuntimeContributions refuses a post-success signature change", async () => {
    const bootBackend = createSqliteBackend(db, {
      executionProfile: { isSync: true },
      tables: defaultTables,
    });
    await createStoreWithSchema(FtGraph, bootBackend);

    function readMarkers(): readonly {
      signature: string;
      materialized_at: string | null;
      last_error: string | null;
    }[] {
      return sqlite
        .prepare(
          `SELECT signature, materialized_at, last_error FROM ` +
            `${CONTRIB_MAT_TABLE} WHERE graph_id = '${DEPLOYMENT_CONTRIBUTION_GRAPH_ID}'`,
        )
        .all() as readonly {
        signature: string;
        materialized_at: string | null;
        last_error: string | null;
      }[];
    }

    const provisioned = readMarkers();
    expect(provisioned).toHaveLength(1);

    const driftBackend = createSqliteBackend(db, {
      executionProfile: { isSync: true },
      tables: defaultTables,
      fulltext: driftStrategy,
    });

    await expect(
      requireDefined(driftBackend.ensureRuntimeContributions)(FtGraph.id),
    ).rejects.toThrow(/already materialized with a different signature/);

    // The recorded marker still reflects the original successful
    // materialization — the drift attempt did not overwrite it as success,
    // and it did not move the SIGNATURE either. The recorded signature is
    // the only evidence of the shape the table actually has: overwriting it
    // with the shape that failed to provision would turn the `stale` verdict
    // into `missing-marker`, whose repair is an idempotent re-stamp that
    // blesses the unchanged old-shape table.
    const markers = readMarkers();
    expect(markers).toHaveLength(1);
    expect(markers[0]?.materialized_at).not.toBeNull();
    expect(markers[0]?.last_error).not.toBeNull();
    expect(markers[0]?.signature).toBe(provisioned[0]?.signature);

    // So a second boot of the same upgraded code refuses again instead of
    // finding a signature that now matches and blessing the old table.
    await expect(
      requireDefined(
        createSqliteBackend(db, {
          executionProfile: { isSync: true },
          tables: defaultTables,
          fulltext: driftStrategy,
        }).ensureRuntimeContributions,
      )(FtGraph.id),
    ).rejects.toThrow(/already materialized with a different signature/);

    sqlite.close();
  });

  it("the hot path reports drift as StoreNotInitializedError(stale)", async () => {
    const bootBackend = createSqliteBackend(db, {
      executionProfile: { isSync: true },
      tables: defaultTables,
    });
    await createStoreWithSchema(FtGraph, bootBackend);

    const driftBackend = createSqliteBackend(db, {
      executionProfile: { isSync: true },
      tables: defaultTables,
      fulltext: driftStrategy,
    });
    const store = createStore(FtGraph, driftBackend);

    await expect(
      store.nodes.Doc.create({ title: "drifted" }),
    ).rejects.toMatchObject({
      name: "StoreNotInitializedError",
      details: { reason: "stale" },
    });

    sqlite.close();
  });

  it("rebuildContribution is reachable from the zero-DDL Store and clears the refusal", async () => {
    // The route the troubleshooting docs publish, end to end. It matters
    // that this is the ONLY route: the managed factory's boot step is what
    // trips the drift guard, so the rebuild has to be reachable from a
    // Store that runs no DDL on open — otherwise the ladder's top rung
    // cannot be reached in the one state it exists for.
    await createStoreWithSchema(
      FtGraph,
      createSqliteBackend(db, {
        executionProfile: { isSync: true },
        tables: defaultTables,
      }),
    );

    function upgraded() {
      return createSqliteBackend(db, {
        executionProfile: { isSync: true },
        tables: defaultTables,
        fulltext: driftStrategy,
      });
    }

    await expect(createStoreWithSchema(FtGraph, upgraded())).rejects.toThrow(
      /already materialized with a different signature/,
    );

    const admin = createStore(FtGraph, upgraded());
    const probed = await admin.probeContributions();
    expect(probed.entries).toMatchObject([
      { contribution: "fulltext", state: "degraded" },
    ]);
    expect(probed.entries[0]?.detail).toContain("stale");
    expect(await admin.rebuildContribution("fulltext")).toMatchObject({
      rebuilt: [defaultTables.fulltextTableName],
    });

    // The refusal is cleared, not merely bypassed: the managed factory
    // opens again and the projection is usable.
    const [store] = await createStoreWithSchema(FtGraph, upgraded());
    await store.nodes.Doc.create({ title: "rebuilt" });
    const hits = await store.search.fulltext("Doc", {
      query: "rebuilt",
      limit: 10,
    });
    expect(hits).toHaveLength(1);

    sqlite.close();
  });
});

/**
 * #143: `loadActiveSchemaWithBootstrap` used to materialize runtime
 * contributions BEFORE `ensureSchema` computed the diff. On a database
 * pending a breaking migration that applied vN+1 fulltext DDL against
 * the vN table shape; on Postgres the aborted transaction surfaced as a
 * wrapped `CREATE TABLE IF NOT EXISTS` query error instead of a clean
 * `MigrationError`, breaking the documented migrate-on-`MigrationError`
 * recovery path. The breaking-change gate must run first.
 */
describe("#143 breaking-change gate precedes contribution materialization", () => {
  const DocumentV2Breaking = defineNode("Doc", {
    schema: z.object({
      // Required-field rename: a breaking change relative to `title`.
      headline: searchable({ language: "english" }),
    }),
  });

  const FtGraphV2Breaking = defineGraph({
    id: FtGraph.id,
    nodes: { Doc: { type: DocumentV2Breaking } },
    edges: {},
  });

  it("throws MigrationError and never runs contribution DDL on a pending breaking migration", async () => {
    const { sqlite: freshSqlite, db: freshDb } = createDrizzleKitOnlySqlite();

    // v1 boots and materializes the fulltext contribution.
    const v1Backend = createSqliteBackend(freshDb, {
      executionProfile: { isSync: true },
      tables: defaultTables,
    });
    await createStoreWithSchema(FtGraph, v1Backend);

    // A second backend instance models a cold boot of the new code
    // graph against the still-v1 database — its per-instance
    // contribution cache is empty, so the pre-#143 loader would have
    // emitted contribution DDL before the breaking-change check.
    const coldBackend = createSqliteBackend(freshDb, {
      executionProfile: { isSync: true },
      tables: defaultTables,
    });
    const ensureSpy = vi.spyOn(coldBackend, "ensureRuntimeContributions");

    await expect(
      createStoreWithSchema(FtGraphV2Breaking, coldBackend),
    ).rejects.toThrow(MigrationError);

    // The breaking-change gate ran first: no contribution DDL was
    // attempted against the stale v1 table shape.
    expect(ensureSpy).not.toHaveBeenCalled();

    freshSqlite.close();
  });
});
