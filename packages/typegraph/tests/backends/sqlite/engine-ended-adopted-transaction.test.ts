import type BetterSqlite3 from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  createAdapterStoreWithSchema,
  defineGraph,
  defineNode,
} from "../../../src";
import { createLocalSqliteBackend } from "../../../src/backend/sqlite/local";
import { TransactionDoomedError } from "../../../src/errors";
import { sqliteTap } from "../../formal/session-taps";

const Item = defineNode("Item", { schema: z.object({ label: z.string() }) });
const graph = defineGraph({
  id: "engine_ended_adopted_transaction",
  nodes: { Item: { type: Item } },
  edges: {},
});

describe("engine-ended adopted SQLite transaction", () => {
  for (const surface of ["backend", "store"] as const) {
    for (const action of ["read", "write"] as const) {
      it(`keeps ${surface} ${action} doomed until the owning callback ends`, async () => {
        const { backend, db } = createLocalSqliteBackend();
        const database = (db as unknown as { $client: BetterSqlite3.Database })
          .$client;
        const tap = sqliteTap(database);
        try {
          database.exec(`CREATE TRIGGER end_adopted_transaction BEFORE INSERT ON typegraph_nodes
            WHEN NEW.graph_id = 'engine_ended_adopted_transaction' AND NEW.id = 'rollback-now'
            BEGIN SELECT RAISE(ROLLBACK, 'engine ended'); END`);
          const [store] = await createAdapterStoreWithSchema(graph, backend);
          let rollbackFailure: unknown;
          let continuationFailure: unknown;
          let statements = 0;
          let observedIdle = false;
          const callbackFailure = await backend
            .transactionWithNative(async (_target, native) => {
              const adopted = backend.adoptTransaction(native);
              const adoptedStore = store.withTransaction(native);
              rollbackFailure = await adopted
                .insertNode({
                  graphId: graph.id,
                  kind: "Item",
                  id: "rollback-now",
                  props: { label: "rollback" },
                })
                .then(
                  () => "unexpected success",
                  (error: unknown) => error,
                );
              observedIdle = !database.inTransaction;

              const detach = tap.attach((_statement, execute) => {
                statements += 1;
                return execute();
              });
              try {
                const attempt =
                  surface === "backend" ?
                    action === "read" ?
                      adopted.getNode(graph.id, "Item", "missing")
                    : adopted.insertNode({
                        graphId: graph.id,
                        kind: "Item",
                        id: "later",
                        props: { label: "later" },
                      })
                  : action === "read" ?
                    adoptedStore.nodes.Item.find({ limit: 1 })
                  : adoptedStore.nodes.Item.create(
                      { label: "later" },
                      { id: "later" },
                    );
                continuationFailure = await attempt.then(
                  () => "unexpected success",
                  (error: unknown) => error,
                );
              } finally {
                detach();
              }
            })
            .then(
              () => "unexpected commit",
              (error: unknown) => error,
            );
          expect(rollbackFailure).toBeInstanceOf(Error);
          expect(observedIdle).toBe(true);
          expect(continuationFailure).toBeInstanceOf(TransactionDoomedError);
          expect(statements).toBe(0);
          expect(callbackFailure).toBeInstanceOf(TransactionDoomedError);
          expect(
            await backend.getNode(graph.id, "Item", "later"),
          ).toBeUndefined();
        } finally {
          await backend.close();
        }
      });
    }
  }
});
