/**
 * A caller that has the root adopt its own SQLite transaction, outside a
 * Store, holds the native transaction the adopted backend dispatches into.
 * The caller can end the transaction through its own handle at any time, so
 * the native transaction has run untrusted code from the start (D2′): after
 * the caller's `ROLLBACK`, a backend write is refused before it reaches the
 * driver and nothing is durable.
 */
import type BetterSqlite3 from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  asNodeId,
  createStore,
  createStoreWithSchema,
  defineGraph,
  defineNode,
} from "../../../src";
import { createLocalSqliteBackend } from "../../../src/backend/sqlite/local";
import type {
  GraphBackend,
  TransactionBackend,
} from "../../../src/backend/types";
import { TransactionDoomedError } from "../../../src/errors";
import { requireDefined } from "../../../src/utils/presence";

const HeldItem = defineNode("HeldItem", {
  schema: z.object({ name: z.string() }),
});
const graph = defineGraph({
  id: "caller_held_transaction_d2",
  nodes: { HeldItem: { type: HeldItem } },
  edges: {},
});

function countWrites(sqlite: BetterSqlite3.Database) {
  let armed = false;
  let statements = 0;
  const originalPrepare = sqlite.prepare.bind(sqlite);
  Object.defineProperty(sqlite, "prepare", {
    configurable: true,
    value: (sqlText: string) => {
      if (armed) statements += 1;
      return originalPrepare(sqlText);
    },
  });
  return {
    arm: () => {
      armed = true;
      statements = 0;
    },
    count: () => statements,
  };
}

describe("caller-held SQLite transactions engage D2′", () => {
  it("refuses a write through a root adoption of the caller's transaction after the caller's ROLLBACK", async () => {
    const { backend: root, db } = createLocalSqliteBackend();
    const sqlite = (db as unknown as { $client: BetterSqlite3.Database })
      .$client;
    await createStoreWithSchema(graph, root);
    const counter = countWrites(sqlite);
    try {
      const adoptTransaction = requireDefined(
        (
          root as GraphBackend & {
            adoptTransaction?: (tx: unknown) => TransactionBackend;
          }
        ).adoptTransaction,
      );
      sqlite.exec("BEGIN");
      const adopted = adoptTransaction(db);
      sqlite.exec("ROLLBACK");
      counter.arm();
      const result = await adopted
        .insertNode({
          graphId: graph.id,
          kind: "HeldItem",
          id: "held-later",
          props: { name: "later" },
        })
        .then(
          () => "unexpected write" as const,
          (error: unknown) => error,
        );
      expect(result).toBeInstanceOf(TransactionDoomedError);
      expect(counter.count()).toBe(0);
      const verification = createStore(graph, root);
      expect(
        await verification.nodes.HeldItem.getById(asNodeId("held-later")),
      ).toBeUndefined();
    } finally {
      await root.close();
    }
  });
});
