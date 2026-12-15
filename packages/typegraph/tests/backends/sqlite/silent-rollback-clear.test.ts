import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import BetterSqlite3 from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import { createStore, defineGraph, defineNode } from "../../../src";
import {
  deriveBackend,
  projectGraphBackend,
} from "../../../src/backend/derive-backend";
import { createLocalSqliteBackend } from "../../../src/backend/sqlite/local";
import { TransactionDoomedError } from "../../../src/errors";
import { requireDefined } from "../../../src/utils/presence";

const ClearItem = defineNode("ClearItem", {
  schema: z.object({ name: z.string() }),
});
const graph = defineGraph({
  id: "silent_rollback_clear",
  nodes: { ClearItem: { type: ClearItem } },
  edges: {},
});

function countDurableNodes(databasePath: string): number {
  const fresh = new BetterSqlite3(databasePath, { readonly: true });
  try {
    const row = fresh
      .prepare(
        "SELECT COUNT(*) AS count FROM typegraph_nodes WHERE graph_id = ? AND deleted_at IS NULL",
      )
      .get(graph.id) as Readonly<{ count: number }>;
    return row.count;
  } finally {
    fresh.close();
  }
}

describe("SQLite silent rollback before tx.clear()", () => {
  it("does not let tx.clear()'s savepoint open and commit a new transaction", async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "tg-silent-clear-"));
    const databasePath = path.join(directory, "graph.db");
    const { backend: root, db } = createLocalSqliteBackend({
      path: databasePath,
    });
    const sqlite = (db as unknown as { $client: BetterSqlite3.Database })
      .$client;
    try {
      const seedStore = createStore(graph, root);
      await seedStore.nodes.ClearItem.create({ name: "a" }, { id: "seed-a" });
      await seedStore.nodes.ClearItem.create({ name: "b" }, { id: "seed-b" });
      expect(countDurableNodes(databasePath)).toBe(2);

      let rollbackSeen = false;
      const decorated = deriveBackend(projectGraphBackend(root), {
        transaction: (run, options) =>
          root.transaction(
            (raw) =>
              run(
                deriveBackend(raw, {
                  getNodes: async (graphId, kind, ids) => {
                    const rows = await requireDefined(raw.getNodes)(
                      graphId,
                      kind,
                      ids,
                    );
                    sqlite.exec("ROLLBACK");
                    rollbackSeen = true;
                    return rows;
                  },
                }),
              ),
            options,
          ),
      });
      const store = createStore(graph, decorated);
      const outcome = await store
        .transaction(async (tx) => {
          await tx.backend.getNodes?.(graph.id, "ClearItem", ["missing"]);
          await tx.clear();
        })
        .then(
          () => "unexpected commit" as const,
          (error: unknown) => error,
        );

      expect(rollbackSeen).toBe(true);
      // The engine transaction ended silently, so none of tx.clear()'s deletes
      // may become durable through a transaction its savepoint opened.
      expect(countDurableNodes(databasePath)).toBe(2);
      expect(outcome).toBeInstanceOf(TransactionDoomedError);
    } finally {
      await root.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
