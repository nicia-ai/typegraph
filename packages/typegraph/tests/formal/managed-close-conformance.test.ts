import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setImmediate } from "node:timers/promises";

import { createLocalSqliteBackend } from "@nicia-ai/typegraph/adapters/drizzle/sqlite/local";
import BetterSqlite3 from "better-sqlite3";
import { expect, it, vi } from "vitest";

import { createStoreWithSchema } from "../../src";
import { createGate } from "../concurrency-utils";
import { OUTSIDE, OwnershipTrace } from "./connection-ownership-trace";
import { graph } from "./session-scenarios";
import { sqliteTap } from "./session-taps";
import { describeConformance } from "./session-trace";

function committedMarkers(databasePath: string): ReadonlySet<string> {
  const database = new BetterSqlite3(databasePath, { readonly: true });
  try {
    const rows = database
      .prepare("SELECT id FROM typegraph_nodes WHERE deleted_at IS NULL")
      .all() as { id: string }[];
    return new Set(rows.map((row) => row.id));
  } finally {
    database.close();
  }
}

it("grants managed SQLite shutdown after the open frame commits and refuses later work", async () => {
  const directory = mkdtempSync(
    path.join(tmpdir(), "typegraph-managed-close-"),
  );
  const databasePath = path.join(directory, "graph.db");
  try {
    const { backend, db } = createLocalSqliteBackend({ path: databasePath });
    const database = (db as unknown as { $client: BetterSqlite3.Database })
      .$client;
    const trace = new OwnershipTrace(sqliteTap(database));
    const closeDriver = database.close.bind(database);
    const closeTap = vi.spyOn(database, "close").mockImplementation(() => {
      trace.observeShutdown(closeDriver);
      return database;
    });
    const bodyEntered = createGate();
    const finishBody = createGate();
    try {
      const [store] = await createStoreWithSchema(graph, backend);
      trace.attach();
      const frame = trace.issue({
        parent: OUTSIDE,
        awaited: false,
        run: ({ marker, bodySettled }) =>
          store.transaction(async (tx) => {
            try {
              await tx.nodes.Person.create(
                { email: `${marker}@x` },
                { id: marker },
              );
              bodyEntered.open();
              await finishBody.opened;
            } finally {
              bodySettled();
            }
          }),
      });
      expect(
        await Promise.race([bodyEntered.opened, frame.settled]),
      ).toBeUndefined();

      const shutdown = trace.issue({
        parent: OUTSIDE,
        awaited: false,
        run: () => backend.close(),
      });
      // Give an unqueued close time to reach the driver while the frame is held.
      await setImmediate();
      finishBody.open();
      await Promise.all([frame.settled, shutdown.settled]);

      const later = trace.issue({
        parent: OUTSIDE,
        awaited: false,
        run: ({ marker }) =>
          store.nodes.Person.create({ email: `${marker}@x` }, { id: marker }),
      });
      await later.settled;
      trace.verify(committedMarkers(databasePath));

      const result = trace.check("wait");
      if (result.status !== "conforms") {
        throw new Error(describeConformance(result, trace.observations));
      }
      expect(trace.faults).toEqual([]);
      expect(trace.observations).toContainEqual(
        expect.objectContaining({
          action: "Grant",
          params: { o: shutdown.slot },
          sql: "driver.close()",
        }),
      );
      expect(trace.reports).toEqual({
        [frame.slot]: "ok",
        [shutdown.slot]: "ok",
        [later.slot]: "refused: BackendDisposedError(BACKEND_DISPOSED)",
      });
    } finally {
      finishBody.open();
      trace.detach();
      closeTap.mockRestore();
      if (database.open) database.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
