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
import type { AdapterBackend } from "../src/backend/types";
import {
  TransactionCallRefusedError,
  TransactionDoomedError,
} from "../src/errors";
import {
  faultGatedBackend,
  InjectedWriteFault,
} from "./helpers/write-fault-gate";
import { createTestBackend } from "./test-utils";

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

describe.each([
  ["sqlite", "executeStatement"],
  ["pglite", "execute"],
] as const)(
  "decorated %s member through an adopted transaction",
  (engine, member) => {
    it.each(["sequential", "interleaved"] as const)(
      "restores an early fault around a %s sibling",
      async (mode) => {
        const root =
          engine === "sqlite" ? createTestBackend() : (
            await createLocalPgliteBackend({ vector: false }).then(
              (created) => created.backend,
            )
          );
        try {
          const [seed] = await createStoreWithSchema(graph, root);
          const a = await seed.nodes.Note.create({ text: "a" }, { id: "a" });
          const b = await seed.nodes.Note.create({ text: "b" }, { id: "b" });
          const c = await seed.nodes.Note.create({ text: "c" }, { id: "c" });
          await seed.edges.link.create(a, b, {}, { id: "existing" });

          let shouldPause = false;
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
              return deriveBackend(transaction, {
                [member]: async (...args: readonly unknown[]) => {
                  if (shouldPause) {
                    shouldPause = false;
                    signalEntered?.();
                    await memberReleased;
                  }
                  return original(...args);
                },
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
            await rejectionOf(() =>
              tx.edges.link.create(a, c, {}, { id: "probe" }),
            );
            gate.disarm();
          });
          const ordinal = gate.calls().indexOf(member) + 1;
          expect(ordinal).toBe(1);

          let callError: unknown;
          let siblingError: unknown;
          const transactionError = await rejectionOf(() =>
            root.transactionWithNative(async (_target, native) => {
              const tx = store.withTransaction(native);
              gate.arm({ mode: "after", at: ordinal });
              shouldPause = mode === "interleaved";
              try {
                const pendingCall = rejectionOf(() =>
                  tx.edges.link.create(a, c, {}, { id: "faulted" }),
                );
                if (mode === "interleaved") {
                  await memberEntered;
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
          const notes = await seed.nodes.Note.find();
          const ids = notes.map((note) => String(note.id));
          expect(ids.includes("sibling")).toBe(siblingError === undefined);
          expect(ids).toContain("later");
          expect(ids).not.toContain("faulted");
        } finally {
          await root.close();
        }
      },
    );
  },
);
