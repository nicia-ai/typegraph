/**
 * The SQLite sql-mode transaction lends its connection-shared execution
 * adapter to the transaction backend (`createTransactionBackend`) and runs
 * its own frame statements (BEGIN IMMEDIATE / COMMIT / ROLLBACK) on the root
 * execution (`runFrameStatement`), restoring the lent execution before
 * anything else can dispatch. The adapter returns to the root execution when
 * the transaction closes.
 *
 * No statement of a transaction body or backend member may reach the driver
 * unadmitted across that lend:
 *
 * - during the lend, after a silent engine end under D2′ (an untrusted
 *   member's own ROLLBACK), every route of the transaction backend is
 *   refused before the driver and nothing is durable;
 * - after close and restore, a kept transaction backend is refused before
 *   the driver: alone (the adapter is on the root execution) and while a
 *   later transaction holds the adapter on loan (its execution would admit
 *   the stale backend's statement as one of its own).
 */
import type BetterSqlite3 from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import { createStore, defineGraph, defineNode } from "../../../src";
import {
  deriveBackend,
  projectGraphBackend,
} from "../../../src/backend/derive-backend";
import { createLocalSqliteBackend } from "../../../src/backend/sqlite/local";
import type { TransactionBackend } from "../../../src/backend/types";
import {
  TransactionClosedError,
  TransactionDoomedError,
} from "../../../src/errors";
import { requireDefined } from "../../../src/utils/presence";

const LendItem = defineNode("LendItem", {
  schema: z.object({ name: z.string() }),
});
const graph = defineGraph({
  id: "sql_mode_adapter_lend",
  nodes: { LendItem: { type: LendItem } },
  edges: {},
});

/**
 * Counts every statement the better-sqlite3 connection runs (`all`, `get`,
 * `run`, `iterate` on a prepared statement, and `exec`), from `armed()` on.
 */
function countDriverStatements(sqlite: BetterSqlite3.Database) {
  let armed = false;
  let statements = 0;
  const seen: string[] = [];
  const originalPrepare = sqlite.prepare.bind(sqlite);
  const originalExec = sqlite.exec.bind(sqlite);
  Object.defineProperty(sqlite, "prepare", {
    configurable: true,
    value: (sqlText: string) => {
      const statement = originalPrepare(sqlText);
      return new Proxy(statement, {
        get(target, property) {
          const value: unknown = Reflect.get(target, property);
          if (typeof value !== "function") return value;
          return (...params: unknown[]) => {
            if (
              armed &&
              (property === "all" ||
                property === "get" ||
                property === "run" ||
                property === "iterate")
            ) {
              statements += 1;
              seen.push(sqlText);
            }
            return Reflect.apply(value, target, params) as unknown;
          };
        },
      });
    },
  });
  Object.defineProperty(sqlite, "exec", {
    configurable: true,
    value: (sqlText: string) => {
      if (armed) {
        statements += 1;
        seen.push(sqlText);
      }
      return originalExec(sqlText);
    },
  });
  return {
    arm: () => {
      armed = true;
      statements = 0;
      seen.length = 0;
    },
    disarm: () => {
      armed = false;
    },
    count: () => statements,
    seen: () => [...seen],
  };
}

function setup() {
  const { backend: root, db } = createLocalSqliteBackend();
  const sqlite = (db as unknown as { $client: BetterSqlite3.Database }).$client;
  const driver = countDriverStatements(sqlite);
  function durableIds(): readonly string[] {
    const rows = sqlite
      .prepare(
        "SELECT id FROM typegraph_nodes WHERE graph_id = 'sql_mode_adapter_lend' ORDER BY id",
      )
      .all() as readonly Readonly<{ id: string }>[];
    return rows.map((row) => row.id);
  }
  return { root, sqlite, driver, durableIds };
}

function insertParams(id: string) {
  return {
    graphId: graph.id,
    kind: "LendItem",
    id,
    props: { name: id },
  } as const;
}

type KeptRoute = Readonly<{
  name: string;
  run: (backend: TransactionBackend, id: string) => Promise<unknown>;
}>;

/** Routes of a transaction backend: a write, a read, and caller-shaped SQL. */
const KEPT_ROUTES: readonly KeptRoute[] = [
  {
    name: "insertNode",
    run: (backend, id) => backend.insertNode(insertParams(id)),
  },
  {
    name: "getNodes",
    run: (backend, id) =>
      requireDefined(backend.getNodes)(graph.id, "LendItem", [id]),
  },
  {
    name: "executeRaw",
    run: (backend, id) =>
      requireDefined(backend.executeRaw)(
        "INSERT INTO typegraph_nodes (graph_id, kind, id, props) VALUES ('sql_mode_adapter_lend', 'LendItem', ?, '{}')",
        [id],
      ),
  },
];

function outcome(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => "ran" as const,
    (error: unknown) => error,
  );
}

describe("the SQLite sql-mode adapter lend", () => {
  it("exposes none of the root backend's own-execution members on a transaction backend", async () => {
    // These members run on the root backend's construction-time execution
    // (`rootExecution` in `createSqliteBackend`), never the lent adapter's;
    // a transaction backend that carried one would dispatch past the lend.
    const { root } = setup();
    try {
      const exposed: string[] = [];
      await root.transaction((tx) => {
        for (const member of [
          "refreshStatistics",
          "bootstrapTables",
          "getIndexMaterializations",
          "recordIndexMaterialization",
          "executeDdl",
          "ensureExtension",
        ] as const) {
          if (typeof Reflect.get(tx, member) === "function") {
            exposed.push(member);
          }
        }
        return Promise.resolve();
      });
      expect(exposed).toEqual([]);
      // The control: the root backend carries them.
      expect(typeof root.refreshStatistics).toBe("function");
      expect(typeof root.bootstrapTables).toBe("function");
      expect(typeof root.getIndexMaterializations).toBe("function");
    } finally {
      await root.close();
    }
  });

  for (const route of KEPT_ROUTES) {
    it(`refuses a kept transaction backend's ${route.name} after close, before the driver`, async () => {
      const { root, driver, durableIds } = setup();
      try {
        await createStore(graph, root).nodes.LendItem.create(
          { name: "seed" },
          { id: "seed" },
        );
        let kept: TransactionBackend | undefined;
        await root.transaction(async (tx) => {
          kept = tx;
          await tx.insertNode(insertParams("inside"));
        });
        const stale = requireDefined(kept);

        driver.arm();
        const afterClose = await outcome(route.run(stale, "after-close"));
        const statementsAfterClose = driver.count();
        driver.disarm();

        expect(afterClose).toBeInstanceOf(TransactionClosedError);
        expect(statementsAfterClose).toBe(0);
        expect(durableIds()).toEqual(["inside", "seed"]);
      } finally {
        await root.close();
      }
    });

    it(`refuses a kept transaction backend's ${route.name} while a later transaction holds the adapter`, async () => {
      const { root, driver, durableIds } = setup();
      try {
        let kept: TransactionBackend | undefined;
        await root.transaction(async (tx) => {
          kept = tx;
          await tx.insertNode(insertParams("first"));
        });
        const stale = requireDefined(kept);

        let duringLend: unknown;
        let staleStatements = -1;
        await root.transaction(async (tx) => {
          await tx.insertNode(insertParams("second"));
          driver.arm();
          duringLend = await outcome(route.run(stale, "stale"));
          staleStatements = driver.count();
          driver.disarm();
        });

        expect(duringLend).toBeInstanceOf(TransactionClosedError);
        expect(staleStatements).toBe(0);
        expect(durableIds()).toEqual(["first", "second"]);
      } finally {
        await root.close();
      }
    });
  }

  it("refuses every lent-adapter route after a silent end under D2′, and nothing is durable", async () => {
    const { root, sqlite, driver, durableIds } = setup();
    try {
      let silentRollback = false;
      let lent: TransactionBackend | undefined;
      const decorated = deriveBackend(projectGraphBackend(root), {
        transaction: (run, options) =>
          root.transaction((raw) => {
            lent = raw;
            return run(
              deriveBackend(raw, {
                getNodes: async (graphId, kind, ids) => {
                  const rows = await requireDefined(raw.getNodes)(
                    graphId,
                    kind,
                    ids,
                  );
                  sqlite.exec("ROLLBACK");
                  silentRollback = true;
                  return rows;
                },
              }),
            );
          }, options),
      });
      const store = createStore(graph, decorated);
      const refusals: unknown[] = [];
      let statementsAfterEnd = -1;
      const result = await store
        .transaction(async (tx) => {
          await tx.nodes.LendItem.create({ name: "inside" }, { id: "inside" });
          await tx.backend.getNodes?.(graph.id, "LendItem", ["missing"]);
          const backend = requireDefined(lent);
          driver.arm();
          refusals.push(
            await outcome(
              tx.nodes.LendItem.create({ name: "later" }, { id: "later" }),
            ),
            await outcome(backend.insertNode(insertParams("raw-later"))),
            await outcome(
              requireDefined(backend.getNodes)(graph.id, "LendItem", [
                "inside",
              ]),
            ),
            await outcome(
              requireDefined(backend.executeRaw)(
                "INSERT INTO typegraph_nodes (graph_id, kind, id, props) VALUES ('sql_mode_adapter_lend', 'LendItem', 'raw-sql', '{}')",
                [],
              ),
            ),
          );
          statementsAfterEnd = driver.count();
          driver.disarm();
        })
        .then(
          () => "committed" as const,
          (error: unknown) => error,
        );

      expect(silentRollback).toBe(true);
      expect(refusals).toHaveLength(4);
      for (const refusal of refusals) {
        expect(refusal).toBeInstanceOf(TransactionDoomedError);
      }
      expect(statementsAfterEnd).toBe(0);
      expect(result).not.toBe("committed");
      expect(durableIds()).toEqual([]);
    } finally {
      await root.close();
    }
  });
});
