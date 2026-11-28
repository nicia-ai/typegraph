/**
 * A set update's rollback unit ends with its last sidecar write; the
 * revision clock is advanced afterwards, by the write frame, as it is for
 * every write inside a caller's transaction. A clock write that fails there
 * is not covered by the unit: a caller that catches it and commits keeps the
 * update without its revision. Pinned at what it commits today (a hazard
 * main has for every write on a revision-tracked store under
 * `withTransaction()`); defect draft `fix-948-rework-defect-revision-advance`.
 */
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { it } from "vitest";
import { z } from "zod";

import { createAdapterStoreWithSchema, defineGraph, defineNode } from "../src";
import {
  createSqliteBackend,
  tables as defaultTables,
} from "../src/backend/sqlite";
import { expectObservation } from "./helpers/known-defect";

const RevisedItem = defineNode("RevisedItem", {
  schema: z.object({ label: z.string() }),
});

const revisedGraph = defineGraph({
  id: "set_update_revision_advance",
  nodes: { RevisedItem: { type: RevisedItem } },
  edges: {},
});

it("a clock write that fails after a set update's unit leaves the update committable", async () => {
  const sqlite = new Database(":memory:");
  const db = drizzle(sqlite);
  const backend = createSqliteBackend(db, {
    executionProfile: { isSync: true },
    tables: defaultTables,
  });
  const [store] = await createAdapterStoreWithSchema(revisedGraph, backend, {
    revisionTracking: true,
  });
  const item = await store.nodes.RevisedItem.create({ label: "before" });
  const before = await store.revisionNow();
  const clockTable = (
    backend.tableNames as unknown as Readonly<Record<string, string>>
  )["recordedClock"];
  sqlite.exec(
    `CREATE TRIGGER tg_clock_refuse_update BEFORE UPDATE ON "${clockTable}" BEGIN SELECT RAISE(ABORT, 'clock refused'); END`,
  );
  sqlite.exec(
    `CREATE TRIGGER tg_clock_refuse_insert BEFORE INSERT ON "${clockTable}" BEGIN SELECT RAISE(ABORT, 'clock refused'); END`,
  );

  sqlite.exec("BEGIN");
  const caught = await store
    .withTransaction(db)
    .nodes.RevisedItem.updateWhere({
      patch: { label: "after" },
      where: (candidate) => candidate.id.eq(item.id),
    })
    .then(
      () => "resolved",
      (error: unknown) => (error instanceof Error ? error.message : "thrown"),
    );
  sqlite.exec("COMMIT");
  sqlite.exec(`DROP TRIGGER tg_clock_refuse_update`);
  sqlite.exec(`DROP TRIGGER tg_clock_refuse_insert`);

  const stored = await store.nodes.RevisedItem.getById(item.id);
  expectObservation({
    lane: { driver: "better-sqlite3" },
    observed: {
      caught,
      row: [stored?.label, stored?.meta.version],
      revisionAdvanced: (await store.revisionNow()) !== before,
    },
    correct: {
      caught: "clock refused",
      row: ["before", 1],
      revisionAdvanced: false,
    },
    defects: [
      {
        label:
          "a write frame advances the revision clock outside the write's rollback unit",
        on: {},
        today: {
          caught: "clock refused",
          row: ["after", 2],
          revisionAdvanced: false,
        },
      },
    ],
  });
  sqlite.close();
});
