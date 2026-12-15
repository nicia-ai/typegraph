import { describe, expect, it } from "vitest";
import { z } from "zod";

import { createStoreWithSchema, defineGraph, defineNode } from "../src";
import { statementExecutionVerdict } from "../src/backend/capabilities/resolve";
import { deriveBackend } from "../src/backend/derive-backend";
import { createLocalPgliteBackend } from "../src/backend/postgres/pglite";
import { createLocalSqliteBackend } from "../src/backend/sqlite/local";
import { TransactionDoomedError, UniquenessError } from "../src/errors";
import {
  enterCall,
  enterOperation,
  exitCall,
  openTransactionSession,
} from "../src/store/operation-scope";
import { runRecordedTransactionSavepoint } from "../src/store/recorded-capture";
import { requireDefined } from "../src/utils/presence";

const Note = defineNode("Note", { schema: z.object({ text: z.string() }) });
const graph = defineGraph({
  id: "unit_unavailable_overlap",
  nodes: {
    Note: {
      type: Note,
      unique: [
        {
          name: "note_text",
          fields: ["text"],
          scope: "kind",
          collation: "binary",
        },
      ],
    },
  },
  edges: {},
});

function deferred(): Readonly<{ promise: Promise<void>; resolve: () => void }> {
  let resolve: (() => void) | undefined;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve: () => resolve?.() };
}

describe.each(["sqlite", "pglite"] as const)(
  "%s S4 unit unavailable beside a sibling root call",
  (engine) => {
    it("honors a rollback decision when the attempt unit is unavailable", async () => {
      const created =
        engine === "sqlite" ?
          createLocalSqliteBackend()
        : await createLocalPgliteBackend({ vector: false });
      const failure = new Error("rollback requested without a unit");
      try {
        await created.backend.transaction(async (raw) => {
          const statements = statementExecutionVerdict(created.backend);
          expect(statements.supported).toBe(true);
          if (!statements.supported) return;
          const session = openTransactionSession(raw);
          const sibling = enterCall(enterOperation(session));
          const attempt = enterCall(enterOperation(session));
          try {
            await expect(
              runRecordedTransactionSavepoint(
                attempt,
                attempt.control,
                statements,
                "unavailable_attempt_rollback",
                () =>
                  Promise.resolve({
                    action: "rollback",
                    value: "must-not-return",
                    cause: failure,
                  }),
                "s4-attempt",
              ),
            ).rejects.toBe(failure);
          } finally {
            exitCall(attempt);
            exitCall(sibling);
          }
        });
      } finally {
        await created.backend.close();
      }
    });
    it.each(["success", "unproved", "proven-no-change"] as const)(
      "%s",
      async (outcome) => {
        const created =
          engine === "sqlite" ?
            createLocalSqliteBackend()
          : await createLocalPgliteBackend({ vector: false });
        const root = created.backend;
        const entered = deferred();
        const release = deferred();
        const failure = new Error("decorated update failed after side write");
        let armed = false;
        let parked = false;
        let faulted = false;
        const backend = deriveBackend(root, {
          transaction(callback, options) {
            return root.transaction((raw) => {
              const insertNode = requireDefined(raw.insertNode);
              const decorated = deriveBackend(raw, {
                getNodes: async (
                  ...args: Parameters<NonNullable<typeof raw.getNodes>>
                ) => {
                  const rows = await requireDefined(raw.getNodes)(...args);
                  if (armed && !parked && args[2].includes("target")) {
                    parked = true;
                    await insertNode({
                      graphId: graph.id,
                      kind: "Note",
                      id: "sibling",
                      props: { text: "sibling" },
                    });
                    entered.resolve();
                    await release.promise;
                  }
                  return rows;
                },
                ...(outcome === "proven-no-change" ?
                  {}
                : {
                    // This wrapper delegates unchanged row predicates to raw.
                    capabilities: raw.capabilities,
                    updateNode: async (
                      ...args: Parameters<NonNullable<typeof raw.updateNode>>
                    ) => {
                      if (armed && !faulted && outcome === "unproved") {
                        faulted = true;
                        await insertNode({
                          graphId: graph.id,
                          kind: "Note",
                          id: "side",
                          props: { text: "side" },
                        });
                        throw failure;
                      }
                      return requireDefined(raw.updateNode)(...args);
                    },
                  }),
              });
              return callback(decorated);
            }, options);
          },
        });
        try {
          const [store] = await createStoreWithSchema(graph, backend);
          await store.nodes.Note.create({ text: "old" }, { id: "target" });
          await store.nodes.Note.create({ text: "taken" }, { id: "taken" });
          let callResult: unknown;
          let siblingResult: unknown;
          let laterResult: unknown;
          const transactionResult = await store
            .transaction(async (tx) => {
              armed = true;
              const sibling = requireDefined(tx.backend.getNodes)(
                graph.id,
                "Note",
                ["target"],
              ).then(
                () => "committed" as const,
                (error: unknown) => error,
              );
              try {
                await entered.promise;
                callResult = await tx.nodes.Note.update("target" as never, {
                  text: outcome === "proven-no-change" ? "taken" : "updated",
                }).then(
                  () => "updated" as const,
                  (error: unknown) => error,
                );
              } finally {
                release.resolve();
              }
              siblingResult = await sibling;
              if (outcome === "proven-no-change") {
                laterResult = await tx.nodes.Note.create(
                  { text: "later" },
                  { id: "later" },
                ).then(
                  () => "created" as const,
                  (error: unknown) => error,
                );
              }
            })
            .then(
              () => "committed" as const,
              (error: unknown) => error,
            );
          const rows = await store.nodes.Note.find();
          const ids = rows.map((row) => row.id).toSorted();
          const observed = {
            call:
              callResult === failure ? "unproved"
              : callResult instanceof UniquenessError ? "proven no-change"
              : callResult,
            sibling: outcome === "unproved" ? undefined : siblingResult,
            transaction:
              transactionResult instanceof TransactionDoomedError ? "doomed" : (
                transactionResult
              ),
            cause:
              transactionResult instanceof TransactionDoomedError ?
                transactionResult.cause
              : undefined,
            later: laterResult,
            ids,
            targetText: rows.find((row) => row.id === "target")?.text,
          };
          const expected = {
            success: {
              call: "updated",
              sibling: "committed",
              transaction: "committed",
              cause: undefined,
              later: undefined,
              ids: ["sibling", "taken", "target"],
              targetText: "updated",
            },
            unproved: {
              call: "unproved",
              sibling: undefined,
              transaction: "doomed",
              cause: failure,
              later: undefined,
              ids: ["taken", "target"],
              targetText: "old",
            },
            "proven-no-change": {
              call: "proven no-change",
              sibling: "committed",
              transaction: "committed",
              cause: undefined,
              later: "created",
              ids: ["later", "sibling", "taken", "target"],
              targetText: "old",
            },
          }[outcome];
          expect(observed).toEqual(expected);
          expect(observed.cause).toBe(
            outcome === "unproved" ? failure : undefined,
          );
        } finally {
          await created.backend.close();
        }
      },
    );
  },
);
