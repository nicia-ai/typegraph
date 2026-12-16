import type Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  createAdapterStore,
  createStoreWithSchema,
  defineEdge,
  defineGraph,
  defineNode,
} from "../src";
import { deriveBackend } from "../src/backend/derive-backend";
import { createLocalPgliteBackend } from "../src/backend/postgres/pglite";
import { createLocalSqliteBackend } from "../src/backend/sqlite/local";
import type { AdapterBackend } from "../src/backend/types";
import {
  TransactionCallRefusedError,
  TransactionDoomedError,
} from "../src/errors";
import { requireDefined } from "../src/utils/presence";
import {
  faultGatedBackend,
  InjectedWriteFault,
} from "./helpers/write-fault-gate";
import {
  recordPgliteDriver,
  recordSqliteDriver,
} from "./helpers/write-shape-recorder";
import { toSqlString } from "./sql-test-utils";

const Note = defineNode("Note", { schema: z.object({ text: z.string() }) });
const link = defineEdge("link", { schema: z.object({}) });
const graph = defineGraph({
  id: "decorated_member_guard_siblings",
  nodes: { Note: { type: Note } },
  edges: { link: { type: link, from: [Note], to: [Note], cardinality: "one" } },
});

async function rejectionOf(work: () => Promise<unknown>): Promise<unknown> {
  try {
    await work();
    return undefined;
  } catch (error) {
    return error;
  }
}

function noDriverFault(): undefined {
  return;
}

describe.each([
  ["sqlite", "executeStatement"],
  ["pglite", "execute"],
] as const)(
  "decorated %s member through an adopted transaction",
  (engine, member) => {
    it.each(["sequential", "interleaved"] as const)(
      "restores an early fault around a %s sibling",
      async (mode) => {
        const driverControls: string[] = [];
        const decoratedControls: string[] = [];
        const recordStatement = (event: { source: string; text?: string }) => {
          if (
            event.source === "sql" &&
            /^(?:SAVEPOINT|ROLLBACK TO SAVEPOINT|RELEASE SAVEPOINT) tg_writer_slot_guard_/u.test(
              event.text ?? "",
            )
          ) {
            driverControls.push(event.text ?? "");
          }
        };
        const created =
          engine === "sqlite" ?
            createLocalSqliteBackend()
          : await createLocalPgliteBackend({ vector: false });
        const root = created.backend;
        if ("client" in created) {
          recordPgliteDriver(created.client, recordStatement, noDriverFault);
        } else {
          const client = (
            created.db as unknown as { $client: Database.Database }
          ).$client;
          recordSqliteDriver(client, recordStatement, noDriverFault);
        }
        try {
          const [seed] = await createStoreWithSchema(graph, root);
          const a = await seed.nodes.Note.create({ text: "a" }, { id: "a" });
          const b = await seed.nodes.Note.create({ text: "b" }, { id: "b" });
          const c = await seed.nodes.Note.create({ text: "c" }, { id: "c" });
          await seed.edges.link.create(a, b, {}, { id: "existing" });

          let shouldPause = false;
          let shouldWriteFaultedRow = false;
          let signalEntered: (() => void) | undefined;
          let releaseMember: (() => void) | undefined;
          const memberEntered = new Promise<void>((resolve) => {
            signalEntered = resolve;
          });
          const memberReleased = new Promise<void>((resolve) => {
            releaseMember = resolve;
          });
          const adapter = root as AdapterBackend<unknown>;
          const decorated = deriveBackend(adapter, {
            adoptTransaction(native) {
              const transaction = adapter.adoptTransaction(native);
              const original = Reflect.get(
                transaction,
                member,
                transaction,
              ) as (...args: readonly unknown[]) => Promise<unknown>;
              const originalControl = requireDefined(
                transaction.executeStatement,
              );
              function recordDecoratedControl(statement: unknown): void {
                if (typeof statement !== "object" || statement === null) return;
                const text = toSqlString(
                  statement as Parameters<typeof originalControl>[0],
                  engine === "sqlite" ? "sqlite" : "postgres",
                );
                if (
                  /^(?:SAVEPOINT|ROLLBACK TO SAVEPOINT|RELEASE SAVEPOINT) tg_writer_slot_guard_/u.test(
                    text,
                  )
                ) {
                  decoratedControls.push(text);
                }
              }
              return deriveBackend(transaction, {
                [member]: async (...args: readonly unknown[]) => {
                  recordDecoratedControl(args[0]);
                  if (shouldWriteFaultedRow) {
                    shouldWriteFaultedRow = false;
                    await transaction.insertNode({
                      graphId: graph.id,
                      kind: "Note",
                      id: "faulted",
                      props: { text: "faulted" },
                    });
                  }
                  if (shouldPause) {
                    shouldPause = false;
                    signalEntered?.();
                    await memberReleased;
                  }
                  return original(...args);
                },
                ...(member === "execute" ?
                  {
                    executeStatement: async (
                      query: Parameters<typeof originalControl>[0],
                    ) => {
                      recordDecoratedControl(query);
                      await originalControl(query);
                    },
                  }
                : {}),
              } as never);
            },
          });
          const { backend, gate } = faultGatedBackend(decorated);
          const store = createAdapterStore(
            graph,
            backend as AdapterBackend<unknown>,
          );
          await root.transactionWithNative(async (_target, native) => {
            const tx = store.withTransaction(native);
            gate.arm();
            await tx.edges.link.create(b, c, {}, { id: "probe" });
            gate.disarm();
          });
          const controlCallsBeforeWrite = decoratedControls.filter(
            (statement) => statement.startsWith("SAVEPOINT "),
          ).length;
          const ordinal =
            gate
              .calls()
              .findIndex(
                (calledMember, index) =>
                  calledMember === member && index >= controlCallsBeforeWrite,
              ) + 1;
          expect(ordinal).toBeGreaterThan(0);
          driverControls.length = 0;
          decoratedControls.length = 0;

          let callError: unknown;
          let siblingError: unknown;
          const transactionError = await rejectionOf(() =>
            root.transactionWithNative(async (_target, native) => {
              const tx = store.withTransaction(native);
              gate.arm({ mode: "after", at: ordinal });
              shouldPause = mode === "interleaved";
              shouldWriteFaultedRow = true;
              try {
                const pendingCall = rejectionOf(() =>
                  tx.edges.link.create(c, a, {}, { id: "faulted-edge" }),
                );
                if (mode === "interleaved") {
                  let waitTimer: ReturnType<typeof setTimeout> | undefined;
                  try {
                    await Promise.race([
                      memberEntered,
                      new Promise<never>((_resolve, reject) => {
                        waitTimer = setTimeout(() => {
                          reject(
                            new Error("Decorated member was never entered"),
                          );
                        }, 3000);
                      }),
                    ]);
                  } finally {
                    clearTimeout(waitTimer);
                  }
                  const pendingSibling = rejectionOf(() =>
                    tx.nodes.Note.create(
                      { text: "sibling" },
                      { id: "sibling" },
                    ),
                  );
                  releaseMember?.();
                  callError = await pendingCall;
                  siblingError = await pendingSibling;
                } else {
                  callError = await pendingCall;
                  siblingError = await rejectionOf(() =>
                    tx.nodes.Note.create(
                      { text: "sibling" },
                      { id: "sibling" },
                    ),
                  );
                }
              } finally {
                releaseMember?.();
                gate.disarm();
              }
              expect(gate.fired()).toBe(true);
              await tx.nodes.Note.create({ text: "later" }, { id: "later" });
            }),
          );
          expect(callError).toBeInstanceOf(InjectedWriteFault);
          expect(siblingError).not.toBeInstanceOf(TransactionDoomedError);
          expect(
            siblingError === undefined ||
              (mode === "interleaved" &&
                siblingError instanceof TransactionCallRefusedError),
          ).toBe(true);
          expect(transactionError).toBeUndefined();
          const ownerControls = driverControls.filter(
            (statement) => !decoratedControls.includes(statement),
          );
          expect(
            ownerControls.some((statement) =>
              statement.startsWith("SAVEPOINT "),
            ),
          ).toBe(true);
          const notes = await seed.nodes.Note.find();
          const ids = notes.map((note) => String(note.id));
          expect(ids.includes("sibling")).toBe(siblingError === undefined);
          expect(ids).toContain("later");
          expect(ids).not.toContain("faulted");
          expect(
            ownerControls.some((statement) =>
              statement.startsWith("ROLLBACK TO SAVEPOINT "),
            ),
          ).toBe(true);
          expect(
            ownerControls.some((statement) => statement.startsWith("RELEASE ")),
          ).toBe(true);
          expect(decoratedControls).toEqual([]);
        } finally {
          await root.close();
        }
      },
    );
  },
);
