/**
 * A PostgreSQL backend built over a caller's transaction handle admits every
 * statement it issues on that handle (R1-SPEC D1, design §C): its
 * statistics, DDL, extension and Drizzle query-builder routes included, not
 * only the statements its transaction backends issue.
 *
 * PGlite, `createPostgresBackend(tx)`. One of the backend's own statements
 * on the handle fails with an engine error, which puts PostgreSQL in the
 * aborted-transaction state (R1-SPEC D3 records it in the driver's turn).
 * Each later route of the backend over the same handle must then be refused
 * with `TransactionDoomedError` before any statement reaches the driver,
 * and the caller's rollback leaves nothing durable. (A doom recorded on the
 * transaction is already refused on these routes by the root statement
 * refusal; an engine-reported abort is recorded only by an admitted
 * dispatch.)
 */
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";

import { createStore, defineGraph, defineNode } from "../src";
import { createPostgresBackend } from "../src/backend/postgres";
import type { GraphBackend } from "../src/backend/types";
import { TransactionDoomedError } from "../src/errors";
import { defineNodeIndex } from "../src/indexes";
import { requireDefined } from "../src/utils/presence";

const RouteItem = defineNode("RouteItem", {
  schema: z.object({ name: z.string() }),
});
const routeItemName = defineNodeIndex(RouteItem, { fields: ["name"] });
const graph = defineGraph({
  id: "caller_tx_routes_pg",
  nodes: { RouteItem: { type: RouteItem } },
  edges: {},
  indexes: [routeItemName],
});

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
    name: "extension DDL (ensureExtension)",
    run: (backend) => requireDefined(backend.ensureExtension)("pg_trgm"),
  },
  {
    name: "Drizzle query builder (index materialization registry)",
    run: (backend) =>
      requireDefined(backend.getIndexMaterializations)([routeItemName.name]),
  },
];

class CallerRollback extends Error {}

let client: PGlite;
let statements = 0;

beforeAll(async () => {
  client = await PGlite.create();
  const backend = createPostgresBackend(drizzle(client));
  await requireDefined(backend.bootstrapTables)();
  await createStore(graph, backend).nodes.RouteItem.create(
    { name: "seed" },
    { id: "seed" },
  );
  const query = client.query.bind(client);
  const exec = client.exec.bind(client);
  client.query = ((...args: Parameters<typeof query>) => {
    statements += 1;
    return query(...args);
  }) as typeof client.query;
  client.exec = (...args: Parameters<typeof exec>) => {
    statements += 1;
    return exec(...args);
  };
});

afterAll(async () => {
  await client.close();
});

describe("a backend over a caller's PostgreSQL transaction its own statement aborted", () => {
  for (const route of ROUTES) {
    it(`refuses its ${route.name} route before any statement, and nothing is durable`, async () => {
      const db = drizzle(client);
      let routeOutcome: unknown;
      let statementsAfterAbort = -1;
      const outer = await db
        .transaction(async (tx) => {
          const backend = createPostgresBackend(tx);
          const store = createStore(graph, backend);
          await store.nodes.RouteItem.create(
            { name: "inside" },
            { id: "inside" },
          );
          // An engine error on the backend's own statement: an invalid
          // interval input aborts the PostgreSQL transaction.
          const abort = await requireDefined(backend.claimIndexMaterialization)(
            {
              indexName: "idx_abort",
              graphId: graph.id,
              entity: "node",
              kind: "RouteItem",
              signature: "abort",
              schemaVersion: 1,
              token: "abort",
              leaseMs: "not a number" as unknown as number,
            },
          ).then(
            () => "claimed",
            (error: unknown) => error,
          );
          expect(abort).toBeInstanceOf(Error);
          const before = statements;
          routeOutcome = await route.run(backend).then(
            () => "ran",
            (error: unknown) => error,
          );
          statementsAfterAbort = statements - before;
          throw new CallerRollback("the caller rolls back");
        })
        .then(
          () => "committed",
          (error: unknown) => error,
        );

      expect(outer).toBeInstanceOf(CallerRollback);
      expect(routeOutcome).toBeInstanceOf(TransactionDoomedError);
      expect(statementsAfterAbort).toBe(0);
      const durable = await client.query<{ count: number }>(
        "SELECT COUNT(*)::int AS count FROM typegraph_nodes WHERE graph_id = 'caller_tx_routes_pg'",
      );
      expect(durable.rows[0]?.count).toBe(1);
    });
  }
});
