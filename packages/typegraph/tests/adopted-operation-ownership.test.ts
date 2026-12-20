import type Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  createAdapterStoreWithSchema,
  defineGraph,
  defineNode,
  type TransactionContext,
} from "../src";
import { createLocalSqliteBackend } from "../src/backend/sqlite/local";
import { TransactionDoomedError, ValidationError } from "../src/errors";
import { requireDefined } from "../src/utils/presence";

describe.each([false, true])(
  "adopted SQLite operation ownership, history=%s",
  (history) => {
    it.each(["first", "second", "refusal", "neither"] as const)(
      "keeps both owners across validation reentry, failure=%s",
      async (failure) => {
        const { backend, db } = createLocalSqliteBackend();
        const database = (db as unknown as { $client: Database.Database })
          .$client;
        const hookFailure = new Error("end hook failed after insert");
        const trace: string[] = [];
        let startSibling: (() => void) | undefined;
        const Item = defineNode("Item", {
          schema: z.object({
            label: z.string().refine((value) => {
              // The first operation has already captured its target. Start
              // another counted call before the first can invoke the insert.
              if (value === "first") requireDefined(startSibling)();
              return value !== "refusal";
            }),
          }),
        });
        const graph = defineGraph({
          id: "adopted_overlap",
          nodes: { Item: { type: Item } },
          edges: {},
        });
        try {
          const [store] = await createAdapterStoreWithSchema(graph, backend, {
            history,
            hooks: {
              onOperationStart: ({ id }) => {
                trace.push(`start:${id}`);
              },
              onOperationEnd: ({ id }) => {
                if (id === failure) throw hookFailure;
              },
            },
          });
          database.function("observe_insert", (id) => {
            trace.push(`insert:${String(id)}`);
          });
          database.exec(
            "CREATE TRIGGER observe_insert AFTER INSERT ON typegraph_nodes BEGIN SELECT observe_insert(NEW.id); END",
          );

          let firstError: unknown;
          let secondError: unknown;
          let continuation: unknown;
          async function exercise(
            tx: TransactionContext<typeof graph>,
          ): Promise<void> {
            let sibling: Promise<unknown> | undefined;
            startSibling = () => {
              sibling = tx.nodes.Item.create(
                { label: failure === "refusal" ? "refusal" : "second" },
                { id: "second" },
              ).catch((error: unknown) => {
                secondError = error;
              });
            };
            await tx.nodes.Item.create(
              { label: "first" },
              { id: "first" },
            ).catch((error: unknown) => {
              firstError = error;
            });
            await requireDefined(sibling);
            continuation = await tx.nodes.Item.count().catch(
              (error: unknown) => error,
            );
          }

          const outcome = await backend
            .transactionWithNative(async (_target, native) => {
              if (history)
                await store.withRecordedTransaction(native, exercise);
              else if ("withTransaction" in store)
                await exercise(store.withTransaction(native));
              else throw new Error("Expected a plain Store");
              return "committed";
            })
            .catch((error: unknown) => error);
          expect(trace).toEqual([
            "start:first",
            "start:second",
            "insert:first",
            ...(failure === "refusal" ? [] : ["insert:second"]),
          ]);
          expect(firstError).toBe(
            failure === "first" ? hookFailure : undefined,
          );
          const refusal: unknown = expect.any(ValidationError);
          const doom: unknown = expect.any(TransactionDoomedError);
          const rollback: unknown = expect.objectContaining({
            code: "TRANSACTION_DOOMED",
            cause: hookFailure,
          });
          expect(secondError).toEqual(
            failure === "refusal" ? refusal
            : failure === "second" ? hookFailure
            : undefined,
          );
          const doomed = failure === "first" || failure === "second";
          const rows =
            doomed ? []
            : failure === "refusal" ? [{ id: "first" }]
            : [{ id: "first" }, { id: "second" }];
          expect(continuation).toEqual(doomed ? doom : rows.length);
          expect(outcome).toEqual(doomed ? rollback : "committed");
          expect(
            database
              .prepare("SELECT id FROM typegraph_nodes ORDER BY id")
              .all(),
          ).toEqual(rows);
        } finally {
          await backend.close();
        }
      },
    );
  },
);
