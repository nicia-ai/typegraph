import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { DatabaseSync } from "@dolthub/doltlite";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";

import {
  createStoreWithSchema,
  defineEdge,
  defineGraph,
  defineNode,
} from "../../src";
import {
  commitDoltlite,
  createDoltliteBackend,
  doltliteWorkingCopyStrategy,
} from "../../src/backend/doltlite";
import { createDoltliteStore } from "../../src/backend/doltlite/store";
import { CURRENT_BASE_SCHEMA_VERSION } from "../../src/backend/drizzle/base-schema";
import { RECORDED_ERASURE_FLOOR_COLUMN } from "../../src/backend/recorded-storage";
import { tables } from "../../src/backend/sqlite";
import { BaseSchemaMigrationError } from "../../src/errors";
import { branch } from "../../src/graph-merge/branch";
import { merge } from "../../src/graph-merge/merge";
import { unwrap } from "../../src/graph-merge/result";
import { isSqliteWriterSlotBusy } from "../../src/utils/sql-errors";

const Item = defineNode("Item", {
  schema: z.object({ name: z.string(), count: z.number() }),
});
const precedes = defineEdge("precedes");
const graph = defineGraph({
  id: "doltlite_lifecycle",
  nodes: { Item: { type: Item } },
  edges: { precedes: { type: precedes, from: [Item], to: [Item] } },
});
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

async function databasePath(): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), "doltlite-lifecycle-"));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  return path.join(directory, "graph.db");
}

/** Every TypeGraph table with its columns, whatever order they were added in. */
function tableColumns(connection: DatabaseSync): readonly unknown[] {
  return connection
    .prepare(
      `SELECT tables.name AS "table", columns.name AS "column", columns.type AS "type"
       FROM sqlite_master AS tables, pragma_table_info(tables.name) AS columns
       WHERE tables.type = 'table' AND tables.name LIKE 'typegraph_%'
       ORDER BY 1, 2`,
    )
    .all();
}

describe("DoltLite lifecycle", () => {
  it("keeps raw column names, and returns undefined from an empty mapped get", async () => {
    const { backend, db } = await createDoltliteBackend({ vector: false });
    cleanups.push(() => backend.close());
    expect(db.all("PRAGMA busy_timeout")).toEqual([{ timeout: 0 }]);
    expect(db.select().from(tables.nodes).get()).toBeUndefined();
  });

  it("commits, rolls back and nests Drizzle's own synchronous transactions", async () => {
    const { backend, db } = await createDoltliteBackend({ vector: false });
    cleanups.push(() => backend.close());
    db.run("CREATE TABLE probe(id TEXT PRIMARY KEY)");
    db.transaction(
      (tx) => {
        tx.run("INSERT INTO probe VALUES ('kept')");
        expect(() => {
          tx.transaction((nested) => {
            nested.run("INSERT INTO probe VALUES ('savepoint')");
            throw new Error("nested");
          });
        }).toThrow("nested");
      },
      { behavior: "immediate" },
    );
    expect(() => {
      db.transaction((tx) => {
        tx.run("INSERT INTO probe VALUES ('rolled back')");
        throw new Error("outer");
      });
    }).toThrow("outer");
    expect(() =>
      db.transaction(async (tx) => {
        tx.run("INSERT INTO probe VALUES ('async')");
        await Promise.resolve();
      }),
    ).toThrow(TypeError);
    expect(db.all("SELECT id FROM probe")).toEqual([{ id: "kept" }]);
  });

  it("reads a provisioned file read-only, refusing writes, migration and a missing file", async () => {
    const filename = await databasePath();
    await expect(
      createDoltliteStore(graph, { path: filename, openMode: "read-only" }),
    ).rejects.toMatchObject({ errcode: 14 });
    const writer = await createDoltliteStore(graph, { path: filename });
    const item = await writer.nodes.Item.create({ name: "Kept", count: 1 });
    await writer.close();

    await expect(
      createDoltliteStore(graph, {
        path: filename,
        openMode: "read-only",
        schemaManagement: { autoMigrate: false },
      }),
    ).rejects.toMatchObject({
      details: {
        code: "LOCAL_SQLITE_READ_ONLY_OPTION",
        options: ["schemaManagement.autoMigrate"],
      },
    });
    const reader = await createDoltliteStore(graph, {
      path: filename,
      openMode: "read-only",
    });
    cleanups.push(() => reader.close());
    await expect(reader.nodes.Item.getById(item.id)).resolves.toMatchObject({
      name: "Kept",
    });
    await expect(
      reader.nodes.Item.create({ name: "Refused", count: 2 }),
    ).rejects.toMatchObject({ details: { reason: "read_only_backend" } });
  });

  it.each([
    { from: "base schema version 9", statements: [] },
    {
      from: "version 8",
      statements: [
        'DROP TABLE "typegraph_identity_transitions"',
        'DROP TABLE "typegraph_identity_transition_retention"',
      ],
      version: 8,
    },
    {
      from: "a database without a base schema marker",
      statements: ['DROP TABLE "typegraph_base_schema_versions"'],
    },
  ])(
    "upgrades $from on a writable open, keeping nodes, edges and history",
    async ({ statements, version = 9 }) => {
      const filename = await databasePath();
      const store = await createDoltliteStore(graph, {
        path: filename,
        store: { history: true },
      });
      const item = await store.nodes.Item.create({ name: "Before", count: 0 });
      const instant = await store.recordedNow();
      if (instant === undefined) throw new Error("Expected history");
      await store.nodes.Item.update(item.id, { name: "After" });
      const next = await store.nodes.Item.create({ name: "Next", count: 0 });
      const edge = await store.edges.precedes.create(item, next);
      await store.close();

      const old = new DatabaseSync(filename);
      const currentColumns = tableColumns(old);
      old.exec(
        [
          `UPDATE "typegraph_base_schema_versions" SET version = ${version}`,
          `ALTER TABLE "typegraph_recorded_clock" DROP COLUMN "${RECORDED_ERASURE_FLOOR_COLUMN}"`,
          ...statements,
        ].join(";"),
      );
      expect(tableColumns(old)).not.toEqual(currentColumns);
      old.close();
      await expect(
        createDoltliteStore(graph, { path: filename, openMode: "read-only" }),
      ).rejects.toBeInstanceOf(BaseSchemaMigrationError);

      const upgraded = await createDoltliteStore(graph, {
        path: filename,
        store: { history: true },
      });
      const added = await upgraded.nodes.Item.create({ name: "New", count: 1 });
      await expect(
        upgraded.edges.precedes.getById(edge.id),
      ).resolves.toMatchObject({ fromId: item.id, toId: next.id });
      await expect(upgraded.nodes.Item.getById(item.id)).resolves.toMatchObject(
        { name: "After" },
      );
      await expect(
        upgraded.asOfRecorded(instant).nodes.Item.getById(item.id),
      ).resolves.toMatchObject({ name: "Before" });
      const hash = commitDoltlite(upgraded, "after the upgrade");
      await upgraded.close();

      const reader = await createDoltliteStore(graph, {
        path: filename,
        openMode: "read-only",
      });
      await expect(reader.nodes.Item.getById(added.id)).resolves.toMatchObject({
        name: "New",
      });
      await reader.close();

      const current = new DatabaseSync(filename);
      expect(
        current
          .prepare('SELECT version FROM "typegraph_base_schema_versions"')
          .get(),
      ).toEqual({ version: CURRENT_BASE_SCHEMA_VERSION });
      expect(tableColumns(current)).toEqual(currentColumns);
      expect(
        current.prepare("SELECT commit_hash FROM dolt_log LIMIT 1").get(),
      ).toEqual({ commit_hash: hash });
      current.close();
    },
  );

  it("persists typed history across close/reopen and refuses a native commit inside a store transaction", async () => {
    const filename = await databasePath();
    const store = await createDoltliteStore(graph, {
      path: filename,
      vector: false,
      store: { history: true, revisionTracking: true },
    });
    cleanups.push(() => store.close());
    const item = await store.nodes.Item.create({ name: "Before", count: 0 });
    const instant = await store.recordedNow();
    if (instant === undefined) throw new Error("Expected a recorded instant");
    await expect(
      store.transaction(async (tx) => {
        await tx.nodes.Item.update(item.id, { name: "Must roll back" });
        commitDoltlite(store, "must refuse");
      }),
    ).rejects.toMatchObject({
      details: { code: "DOLTLITE_VERSION_CONTROL_IN_TRANSACTION" },
    });
    await store.nodes.Item.update(item.id, { name: "After" });
    expect(commitDoltlite(store, "checkpoint")).toMatch(/^[a-z0-9]+$/i);
    await store.close();
    const reopened = await createDoltliteStore(graph, {
      path: filename,
      vector: false,
      store: { history: true, revisionTracking: true },
    });
    cleanups.push(() => reopened.close());
    await expect(reopened.nodes.Item.getById(item.id)).resolves.toMatchObject({
      name: "After",
    });
    await expect(
      reopened.asOfRecorded(instant).nodes.Item.getById(item.id),
    ).resolves.toMatchObject({ name: "Before" });
  });

  it("refuses a competing typed writer without partial capture and succeeds on a fresh retry", async () => {
    const filename = await databasePath();
    const first = await createDoltliteStore(graph, {
      path: filename,
      vector: false,
      store: { history: true },
    });
    const second = await createDoltliteStore(graph, {
      path: filename,
      vector: false,
      store: { history: true },
    });
    cleanups.push(
      () => first.close(),
      () => second.close(),
    );
    await first.transaction(async (tx) => {
      await tx.nodes.Item.create({ name: "winner", count: 1 });
      const error: unknown = await second.nodes.Item.create({
        name: "loser",
        count: 2,
      }).catch((error_: unknown) => error_);
      expect(isSqliteWriterSlotBusy(error)).toBe(true);
    });
    const retried = await second.nodes.Item.create({ name: "retry", count: 3 });
    const rows = await first
      .query()
      .from("Item", "i")
      .select((c) => ({ name: c.i.name }))
      .execute();
    expect(rows.map((row) => row.name).toSorted()).toEqual(["retry", "winner"]);
    await expect(first.nodes.Item.getById(retried.id)).resolves.toMatchObject({
      count: 3,
    });
  });

  it("forks a native branch with history, applies semantic merge, and releases the branch", async () => {
    const filename = await databasePath();
    const { backend, connection } = await createDoltliteBackend({
      path: filename,
      vector: false,
    });
    cleanups.push(() => backend.close());
    const [store] = await createStoreWithSchema(graph, backend, {
      history: true,
      revisionTracking: true,
    });
    const item = await store.nodes.Item.create({ name: "Base", count: 0 });
    const instant = await store.recordedNow();
    if (instant === undefined) throw new Error("Expected history");
    const fork = unwrap(
      await branch(
        store,
        () => Promise.reject(new Error("Native branch must not clone")),
        undefined,
        doltliteWorkingCopyStrategy<typeof graph>(),
      ),
    );
    cleanups.push(() => fork.close());
    await fork.store.nodes.Item.update(item.id, { name: "Edited" });
    await expect(store.nodes.Item.getById(item.id)).resolves.toMatchObject({
      name: "Base",
    });
    const merged = await merge(store, [fork], {});
    expect(merged).toMatchObject({ success: true });
    await expect(store.nodes.Item.getById(item.id)).resolves.toMatchObject({
      name: "Edited",
    });
    await expect(
      store.asOfRecorded(instant).nodes.Item.getById(item.id),
    ).resolves.toMatchObject({ name: "Base" });
    await fork.close();
    const rows = connection
      .prepare(
        "SELECT name FROM dolt_branches WHERE name LIKE 'typegraph_work_%'",
      )
      .all();
    expect(rows).toEqual([]);
  });
});
