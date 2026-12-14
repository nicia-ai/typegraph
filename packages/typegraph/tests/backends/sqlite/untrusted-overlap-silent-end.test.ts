/**
 * Behavioural acceptance for untrusted members that overlap, or keep the
 * member-facing backend, while another untrusted member silently ends the
 * SQLite engine transaction (`ROLLBACK` on the connection, then a rejection
 * with no failed dispatch of its own).
 *
 * Whatever failure another member's dispatch recorded, the silent end is
 * never taken as proof the transaction is live: each call rejects with its
 * own original error, no statement reaches the driver after the end, later
 * calls and commit are refused with `TransactionDoomedError`, and nothing the
 * transaction wrote becomes durable. These assert observable outcomes only.
 */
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
import type { TransactionBackend } from "../../../src/backend/types";
import { TransactionDoomedError } from "../../../src/errors";
import { requireDefined } from "../../../src/utils/presence";

const Item = defineNode("Item", { schema: z.object({ name: z.string() }) });
const graph = defineGraph({
  id: "untrusted_overlap_silent_end",
  nodes: { Item: { type: Item } },
  edges: {},
});

function durableIds(databasePath: string): readonly string[] {
  const fresh = new BetterSqlite3(databasePath, { readonly: true });
  try {
    const rows = fresh
      .prepare(
        "SELECT id FROM typegraph_nodes WHERE graph_id = ? AND deleted_at IS NULL ORDER BY id",
      )
      .all(graph.id) as readonly Readonly<{ id: string }>[];
    return rows.map((row) => row.id);
  } finally {
    fresh.close();
  }
}

function itemParams(id: string) {
  return { graphId: graph.id, kind: "Item", id, props: { name: id } };
}

async function outcomeOf(work: () => Promise<unknown>): Promise<unknown> {
  try {
    await work();
    return "resolved";
  } catch (error) {
    return error;
  }
}

type Hooks = Readonly<{
  /** Decorated `getNodes`: the member A. */
  memberA: (raw: TransactionBackend) => Promise<void>;
  /** Decorated `getNode`: the member B. */
  memberB: (raw: TransactionBackend) => Promise<void>;
  /** Code the decoration captured when it was built, before any invocation. */
  onDecorate?: (raw: TransactionBackend) => void;
}>;

/**
 * Runs `body` in a Store transaction over a decorated SQLite backend whose
 * `getNodes` and `getNode` run the given hooks, counting every statement the
 * driver prepares after `markEnded()` was called.
 */
async function runScenario(
  hooks: (
    control: Readonly<{
      markEnded: () => void;
      sqlite: BetterSqlite3.Database;
    }>,
  ) => Hooks,
  body: (
    tx: Readonly<{
      callA: () => Promise<unknown>;
      callB: () => Promise<unknown>;
      laterWrite: () => Promise<unknown>;
    }>,
  ) => Promise<void>,
) {
  const directory = mkdtempSync(path.join(tmpdir(), "tg-untrusted-overlap-"));
  const databasePath = path.join(directory, "graph.db");
  const { backend: root, db } = createLocalSqliteBackend({
    path: databasePath,
  });
  const sqlite = (db as unknown as { $client: BetterSqlite3.Database }).$client;
  const prepare = sqlite.prepare.bind(sqlite);
  let ended = false;
  let dispatchesAfterEnd = 0;
  sqlite.prepare = ((source: string) => {
    if (ended) dispatchesAfterEnd += 1;
    return prepare(source);
  });
  const control = {
    markEnded: () => {
      ended = true;
    },
    sqlite,
  };
  const { memberA, memberB, onDecorate } = hooks(control);
  try {
    const seed = createStore(graph, root);
    await seed.nodes.Item.create({ name: "seed" }, { id: "seed" });

    const decorated = deriveBackend(projectGraphBackend(root), {
      transaction: (run, options) =>
        root.transaction((raw) => {
          onDecorate?.(raw);
          return run(
            deriveBackend(raw, {
              getNodes: async () => {
                await memberA(raw);
                return [];
              },
              getNode: async () => {
                await memberB(raw);
                return;
              },
            }),
          );
        }, options),
    });
    const store = createStore(graph, decorated);
    const commitOutcome = await outcomeOf(() =>
      store.transaction(async (tx) => {
        await body({
          callA: () =>
            requireDefined(tx.backend.getNodes)(graph.id, "Item", ["x"]),
          callB: () => tx.backend.getNode(graph.id, "Item", "x"),
          laterWrite: () =>
            tx.nodes.Item.create({ name: "later" }, { id: "later" }),
        });
      }),
    );
    ended = false;
    return {
      commitOutcome,
      dispatchesAfterEnd,
      durable: durableIds(databasePath),
    };
  } finally {
    sqlite.prepare = prepare;
    await root.close();
    rmSync(directory, { recursive: true, force: true });
  }
}

describe("untrusted members around a silent SQLite engine end", () => {
  it("overlapping roots: a sibling's recorded dispatch failure never vouches for a silent end", async () => {
    const errorA = new Error(
      "member A failed after silently ending the engine",
    );
    let releaseA!: () => void;
    const aMayEnd = new Promise<void>((resolve) => {
      releaseA = resolve;
    });
    let aEntered!: () => void;
    const aIsInFlight = new Promise<void>((resolve) => {
      aEntered = resolve;
    });
    let outcomeA: unknown;
    let outcomeB: unknown;
    let laterOutcome: unknown;
    const result = await runScenario(
      ({ markEnded, sqlite }) => ({
        memberA: async (raw) => {
          await raw.insertNode(itemParams("written-by-a"));
          aEntered();
          await aMayEnd;
          sqlite.exec("ROLLBACK");
          markEnded();
          throw errorA;
        },
        memberB: async (raw) => {
          // A dispatch that fails without ending the transaction: a
          // primary-key violation on the seeded row.
          await raw.insertNode(itemParams("seed"));
        },
      }),
      async ({ callA, callB, laterWrite }) => {
        const pendingA = outcomeOf(callA);
        await aIsInFlight;
        outcomeB = await outcomeOf(callB);
        releaseA();
        outcomeA = await pendingA;
        laterOutcome = await outcomeOf(laterWrite);
      },
    );
    // Each call rejects with its own original error.
    expect(outcomeA).toBe(errorA);
    expect(outcomeB).toBeInstanceOf(Error);
    expect(outcomeB).not.toBeInstanceOf(TransactionDoomedError);
    // Nothing reaches the driver after the silent end.
    expect(laterOutcome).toBeInstanceOf(TransactionDoomedError);
    expect(result.dispatchesAfterEnd).toBe(0);
    expect(result.commitOutcome).toBeInstanceOf(TransactionDoomedError);
    // Only the seeded row is durable: no autocommitted write.
    expect(result.durable).toEqual(["seed"]);
  });

  it.each([
    "kept from a settled invocation",
    "captured before any invocation",
  ] as const)(
    "retained backend (%s): a late failed dispatch never vouches for a silent end",
    async (source) => {
      const errorB = new Error(
        "member B failed after silently ending the engine",
      );
      let captured: TransactionBackend | undefined;
      let lateDispatchError: unknown;
      let outcomeA: unknown;
      let outcomeB: unknown;
      let laterOutcome: unknown;
      const result = await runScenario(
        ({ markEnded, sqlite }) => ({
          onDecorate: (raw) => {
            if (source === "captured before any invocation") captured = raw;
          },
          memberA: async (raw) => {
            if (source === "kept from a settled invocation") captured = raw;
            await raw.insertNode(itemParams("written-by-a"));
          },
          memberB: async () => {
            // The retained backend's late dispatch fails without ending the
            // transaction, and the kept code catches it.
            try {
              await requireDefined(captured).insertNode(itemParams("seed"));
            } catch (error) {
              lateDispatchError = error;
            }
            sqlite.exec("ROLLBACK");
            markEnded();
            throw errorB;
          },
        }),
        async ({ callA, callB, laterWrite }) => {
          outcomeA = await outcomeOf(callA);
          outcomeB = await outcomeOf(callB);
          laterOutcome = await outcomeOf(laterWrite);
        },
      );
      expect(outcomeA).toBe("resolved");
      expect(lateDispatchError).toBeInstanceOf(Error);
      // B's call rejects with B's own error, not the late dispatch's.
      expect(outcomeB).toBe(errorB);
      expect(laterOutcome).toBeInstanceOf(TransactionDoomedError);
      expect(result.dispatchesAfterEnd).toBe(0);
      expect(result.commitOutcome).toBeInstanceOf(TransactionDoomedError);
      expect(result.durable).toEqual(["seed"]);
    },
  );
});
