import type BetterSqlite3 from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import { createStore, defineGraph, defineNode } from "../../../src";
import { createLocalSqliteBackend } from "../../../src/backend/sqlite/local";
import { createGate } from "../../concurrency-utils";

const ChunkItem = defineNode("ChunkItem", {
  schema: z.object({ name: z.string() }),
});
const graph = defineGraph({
  id: "chunked_rollback_atomicity",
  nodes: { ChunkItem: { type: ChunkItem } },
  edges: {},
});

describe("SQLite chunked transaction rollback", () => {
  it("does not commit later chunks after a concurrent batch rolls back the engine transaction", async () => {
    // Forty-five bind parameters give five node rows per INSERT. The native
    // statement wrapper executes the first five-row INSERT, then holds its
    // returned rows before the batch member can resume its next chunk.
    const { backend, db } = createLocalSqliteBackend({
      capabilities: { maxBindParameters: 45 },
    });
    const sqlite = (db as unknown as { $client: BetterSqlite3.Database })
      .$client;
    const originalPrepare = sqlite.prepare.bind(sqlite);
    const firstChunkDone = createGate();
    const releaseFirstChunk = createGate();
    let heldChunks = 0;
    Object.defineProperty(sqlite, "prepare", {
      configurable: true,
      value: (sqlText: string) => {
        const statement = originalPrepare(sqlText);
        if (!/^\s*insert into ["`]?typegraph_nodes/i.test(sqlText))
          return statement;
        return new Proxy(statement, {
          get(target, property) {
            if (property === "all") {
              return (...params: unknown[]) => {
                const rows = target.all(...params);
                if (params.includes("survivor-0")) {
                  heldChunks += 1;
                  firstChunkDone.open();
                  return releaseFirstChunk.opened.then(() => rows);
                }
                return rows;
              };
            }
            const value: unknown = Reflect.get(target, property);
            return typeof value === "function" ?
                (...arguments_: unknown[]) =>
                  Reflect.apply(value, target, arguments_) as unknown
              : value;
          },
        });
      },
    });
    try {
      sqlite.exec(`CREATE TRIGGER rollback_chunk BEFORE INSERT ON typegraph_nodes
        WHEN NEW.graph_id = 'chunked_rollback_atomicity' AND NEW.id = 'rollback-now'
        BEGIN SELECT RAISE(ROLLBACK, 'forced engine rollback'); END`);
      const store = createStore(graph, backend);
      let rollbackSeen = false;
      const transaction = store.transaction(async (tx) => {
        const first = tx.nodes.ChunkItem.bulkCreate(
          Array.from({ length: 11 }, (_, index) => ({
            id: `survivor-${index}`,
            props: { name: `survivor-${index}` },
          })),
        );
        await firstChunkDone.opened;
        const second = tx.nodes.ChunkItem.bulkCreate([
          { id: "rollback-now", props: { name: "rollback" } },
        ]);
        const rollbackError = await second.then(
          () => "unexpected success",
          (error: unknown) => error,
        );
        rollbackSeen = rollbackError instanceof Error;
        releaseFirstChunk.open();
        await first.catch(() => "settled after refusal");
        if (rollbackError !== undefined) throw rollbackError;
      });
      await expect(transaction).rejects.toThrow();
      expect({ heldChunks, rollbackSeen }).toEqual({
        heldChunks: 1,
        rollbackSeen: true,
      });
      const committedRows = await store.nodes.ChunkItem.find();
      expect(committedRows.map((row) => row.id)).toEqual([]);
    } finally {
      releaseFirstChunk.open();
      await backend.close();
    }
  });
});
