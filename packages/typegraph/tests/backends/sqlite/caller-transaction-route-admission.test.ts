/**
 * A backend built over a caller's transaction handle admits every statement
 * it issues on that handle (D1/D2′, design §C): its DDL, statistics
 * and Drizzle query-builder routes included, not only the statements its
 * transaction backends issue.
 *
 * libSQL, Drizzle transaction mode: `createSqliteBackend(sqlTx)`. An
 * untrusted (decorated) member silently ends the engine transaction with a
 * `ROLLBACK` of its own and resolves. Each later route of the backend over
 * the same handle must then be refused with `TransactionDoomedError` before
 * any statement reaches the driver, and nothing of the transaction is
 * durable.
 */
import { createClient } from "@libsql/client";
import { sql } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";

import { createStore, defineGraph, defineNode } from "../../../src";
import {
  deriveBackend,
  projectGraphBackend,
} from "../../../src/backend/derive-backend";
import { createSqliteBackend } from "../../../src/backend/drizzle/sqlite";
import { createLibsqlBackend } from "../../../src/backend/sqlite/libsql";
import type { GraphBackend } from "../../../src/backend/types";
import { TransactionDoomedError } from "../../../src/errors";
import { defineNodeIndex } from "../../../src/indexes";
import { requireDefined } from "../../../src/utils/presence";
import {
  cleanupTemporaryFiles,
  createTemporaryDbPath,
} from "./libsql-temporary-database";

const RouteItem = defineNode("RouteItem", {
  schema: z.object({ name: z.string() }),
});
const routeItemName = defineNodeIndex(RouteItem, { fields: ["name"] });
const graph = defineGraph({
  id: "caller_tx_routes",
  nodes: { RouteItem: { type: RouteItem } },
  edges: {},
  indexes: [routeItemName],
});

afterEach(() => {
  cleanupTemporaryFiles();
});

interface PinnedTransaction {
  execute: (...args: unknown[]) => Promise<unknown>;
  batch: (...args: unknown[]) => Promise<unknown>;
}

/** Counts every statement the driver's pinned transaction is handed. */
function countStatements(sqlTx: object): () => number {
  const pinned = (sqlTx as unknown as { session: { tx: PinnedTransaction } })
    .session.tx;
  let statements = 0;
  const execute = pinned.execute.bind(pinned);
  const batch = pinned.batch.bind(pinned);
  pinned.execute = (...args) => {
    statements += 1;
    return execute(...args);
  };
  pinned.batch = (...args) => {
    statements += 1;
    return batch(...args);
  };
  return () => statements;
}

type Route = Readonly<{
  name: string;
  run: (backend: GraphBackend) => Promise<unknown>;
}>;

const ROUTES: readonly Route[] = [
  {
    name: "statistics (refreshStatistics)",
    run: (backend) => requireDefined(backend.refreshStatistics)(),
  },
  {
    name: "DDL (bootstrapTables)",
    run: (backend) => requireDefined(backend.bootstrapTables)(),
  },
  {
    name: "Drizzle query builder (index materialization registry)",
    run: (backend) =>
      requireDefined(backend.getIndexMaterializations)([routeItemName.name]),
  },
];

function durableState(file: string) {
  const client = createClient({ url: `file:${file}` });
  return {
    async read() {
      const nodes = await client.execute(
        "SELECT COUNT(*) AS count FROM typegraph_nodes WHERE graph_id = 'caller_tx_routes'",
      );
      const stat = await client.execute(
        "SELECT COUNT(*) AS count FROM sqlite_stat1 WHERE stat NOT LIKE '1000000 %'",
      );
      return {
        nodes: Number(requireDefined(nodes.rows[0])["count"]),
        measuredIndexes: Number(requireDefined(stat.rows[0])["count"]),
      };
    },
    close: () => {
      client.close();
    },
  };
}

describe("a backend over a caller's libSQL transaction after a silent end", () => {
  for (const route of ROUTES) {
    it(`refuses its ${route.name} route before any statement, and nothing is durable`, async () => {
      const file = createTemporaryDbPath();
      const client = createClient({ url: `file:${file}` });
      const { backend: boot, db } = await createLibsqlBackend(client);
      await createStore(graph, boot).nodes.RouteItem.create(
        { name: "seed" },
        { id: "seed" },
      );
      let silentRollback = false;
      let routeOutcome: unknown;
      let statementsAfterEnd = -1;
      const outer = await db
        .transaction(async (sqlTx) => {
          const statements = countStatements(sqlTx);
          const backend = createSqliteBackend(sqlTx, {
            executionProfile: { transactionMode: "drizzle" },
          });
          const decorated = deriveBackend(projectGraphBackend(backend), {
            transaction: (run, options) =>
              backend.transaction(
                (raw) =>
                  run(
                    deriveBackend(raw, {
                      getNodes: async (graphId, kind, ids) => {
                        const rows = await requireDefined(raw.getNodes)(
                          graphId,
                          kind,
                          ids,
                        );
                        await sqlTx.run(sql`ROLLBACK`);
                        silentRollback = true;
                        return rows;
                      },
                    }),
                  ),
                options,
              ),
          });
          const store = createStore(graph, decorated);
          await store
            .transaction(async (tx) => {
              await tx.nodes.RouteItem.create(
                { name: "inside" },
                { id: "inside" },
              );
              await tx.backend.getNodes?.(graph.id, "RouteItem", ["missing"]);
            })
            .catch((error: unknown) => error);
          const before = statements();
          routeOutcome = await route.run(backend).then(
            () => "ran",
            (error: unknown) => error,
          );
          statementsAfterEnd = statements() - before;
        })
        .then(
          () => "committed",
          (error: unknown) => error,
        );

      expect(silentRollback).toBe(true);
      expect(routeOutcome).toBeInstanceOf(TransactionDoomedError);
      expect(statementsAfterEnd).toBe(0);
      expect(outer).not.toBe("committed");
      client.close();
      const durable = durableState(file);
      try {
        expect(await durable.read()).toEqual({ nodes: 1, measuredIndexes: 0 });
      } finally {
        durable.close();
      }
    });
  }
});
