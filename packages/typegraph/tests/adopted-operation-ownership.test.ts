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
import { sqliteTap } from "./formal/session-taps";

describe.each(
  [false, true].flatMap((history) =>
    (["witnessed", "manual", "queued"] as const).map((route) => ({
      history,
      route,
    })),
  ),
)(
  "adopted SQLite operation ownership, history=$history, route=$route",
  ({ history, route }) => {
    it.each(["first", "second", "refusal", "neither"] as const)(
      "keeps both owners across validation reentry, failure=%s",
      async (failure) => {
        const { backend, db } = createLocalSqliteBackend();
        const database = (db as unknown as { $client: Database.Database })
          .$client;
        const hookFailure = new Error("end hook failed after insert");
        const trace: string[] = [];
        const started: string[] = [];
        const manual = route !== "witnessed";
        let startSibling: (() => void) | undefined;
        const Item = defineNode("Item", {
          schema: z.object({
            label: z.string().refine((value) => {
              // The first operation has already captured its target. Start
              // another counted call before the first can invoke the insert.
              if (value === "first") {
                const start = requireDefined(startSibling);
                if (route === "queued") queueMicrotask(start);
                else start();
              }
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
                started.push(requireDefined(id));
                trace.push(`start:${id}`);
              },
              onOperationEnd: ({ id }) => {
                if (
                  (failure === "first" && id === started[0]) ||
                  (failure === "second" && id === started[1])
                )
                  throw hookFailure;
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
                manual ? undefined : { id: "second" },
              ).catch((error: unknown) => {
                secondError = error;
              });
            };
            await tx.nodes.Item.create(
              { label: "first" },
              manual ? undefined : { id: "first" },
            ).catch((error: unknown) => {
              firstError = error;
            });
            await requireDefined(sibling);
            continuation = await tx.nodes.Item.count().catch(
              (error: unknown) => error,
            );
          }

          // The original Drizzle handle after BEGIN uses the in-place
          // adopter. A witnessed native transaction exercises a different gate.
          let callerStillOwnsTransaction = false;
          async function runManual(): Promise<string> {
            database.exec("BEGIN");
            try {
              if (history) await store.withRecordedTransaction(db, exercise);
              else if ("withTransaction" in store) {
                await exercise(store.withTransaction(db));
                if (continuation instanceof Error) throw continuation;
              } else throw new Error("Expected a plain Store");
              callerStillOwnsTransaction = database.inTransaction;
              database.exec("COMMIT");
              return "committed";
            } finally {
              if (database.inTransaction) {
                callerStillOwnsTransaction = true;
                database.exec("ROLLBACK");
              }
            }
          }
          const outcome = await (
            manual ? runManual() : (
              backend.transactionWithNative(async (_target, native) => {
                if (history)
                  await store.withRecordedTransaction(native, exercise);
                else if ("withTransaction" in store)
                  await exercise(store.withTransaction(native));
                else throw new Error("Expected a plain Store");
                return "committed";
              })
            )).catch((error: unknown) => error);
          expect(callerStillOwnsTransaction).toBe(manual);
          expect(started).toHaveLength(2);
          expect(new Set(started).size).toBe(2);
          const first = requireDefined(started[0]);
          const second = requireDefined(started[1]);
          expect(first === "first").toBe(!manual);
          expect(second === "second").toBe(!manual);
          expect(trace).toEqual([
            `start:${first}`,
            `start:${second}`,
            `insert:${first}`,
            ...(failure === "refusal" ? [] : [`insert:${second}`]),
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
            : failure === "refusal" ? [{ id: first }]
            : [{ id: first }, { id: second }];
          expect(continuation).toEqual(doomed ? doom : rows.length);
          expect(outcome).toEqual(doomed ? rollback : "committed");
          expect(
            database
              .prepare("SELECT id FROM typegraph_nodes ORDER BY rowid")
              .all(),
          ).toEqual(rows);
          const recorded = database
            .prepare("SELECT id FROM typegraph_recorded_nodes")
            .all();
          const expectedHistory = history ? rows : [];
          expect(recorded).toHaveLength(expectedHistory.length);
          expect(recorded).toEqual(expect.arrayContaining(expectedHistory));
        } finally {
          await backend.close();
        }
      },
    );
  },
);

// A successful driver return is insufficient to attribute effects. A SQLite
// trigger can reject the INSERT while retaining the row in the caller's frame.
it.each([false, true])(
  "refuses to continue after a caught physical write failure, history=%s",
  async (history) => {
    const Item = defineNode("Item", {
      schema: z.object({ label: z.string().min(1) }),
    });
    const graph = defineGraph({
      id: "adopted_rejection",
      nodes: { Item: { type: Item } },
      edges: {},
    });
    const { backend, db } = createLocalSqliteBackend();
    const client = (db as unknown as { $client: Database.Database }).$client;
    try {
      const [store] = await createAdapterStoreWithSchema(graph, backend, {
        history,
      });
      client.exec(
        "CREATE TRIGGER fail_after AFTER INSERT ON typegraph_nodes BEGIN SELECT RAISE(FAIL, 'failed after insert'); END",
      );
      client.exec("BEGIN");
      async function exercise(
        tx: TransactionContext<typeof graph>,
      ): Promise<void> {
        await expect(
          tx.nodes.Item.create({ label: "" }),
        ).rejects.toBeInstanceOf(ValidationError);
        expect(await tx.nodes.Item.count()).toBe(0);
        await expect(
          tx.nodes.Item.create({ label: "pending" }),
        ).rejects.toThrow("failed after insert");
        expect(
          client.prepare("SELECT count(*) AS n FROM typegraph_nodes").get(),
        ).toEqual({ n: 1 });
        const sent: string[] = [];
        const detach = sqliteTap(client).attach((statement, execute) => {
          sent.push(statement);
          return execute();
        });
        try {
          await expect(tx.nodes.Item.count()).rejects.toBeInstanceOf(
            TransactionDoomedError,
          );
          expect(sent).toEqual([]);
        } finally {
          detach();
        }
      }
      let failure: unknown;
      if (history) {
        failure = await store
          .withRecordedTransaction(db, exercise)
          .catch((error: unknown) => error);
      } else if ("withTransaction" in store) {
        await exercise(store.withTransaction(db));
      } else throw new Error("Expected a plain Store");
      const doom: unknown = expect.any(TransactionDoomedError);
      expect(failure).toEqual(history ? doom : undefined);
      expect(client.inTransaction).toBe(true);
      client.exec("ROLLBACK");
      expect(await store.nodes.Item.count()).toBe(0);
      expect(
        client.prepare("SELECT id FROM typegraph_recorded_nodes").all(),
      ).toEqual([]);
    } finally {
      if (client.inTransaction) client.exec("ROLLBACK");
      await backend.close();
    }
  },
);
