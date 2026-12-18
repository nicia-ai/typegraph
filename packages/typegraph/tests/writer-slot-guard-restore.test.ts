/**
 * F6 L2: an adopted, engine-serialized SQLite write that takes its writer
 * slot through a decorated `executeStatement` runs inside a guard savepoint.
 * When a decorated member of its body fails after a possible effect inside
 * that guard:
 *
 * - the guard's successful `ROLLBACK TO` and cleanup restore the transaction
 *   (R): the failed write rejects with its original error, the member's side
 *   write is gone, and a later write in the same transaction commits;
 * - a failed `ROLLBACK TO` is a recovery failure: the transaction is doomed;
 * - a transaction the engine ended stays terminal: the guard's cleanup is
 *   refused before any SQL, and the transaction is doomed.
 */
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
import { backendKeys, deriveBackend } from "../src/backend/derive-backend";
import { createLocalSqliteBackend } from "../src/backend/sqlite/local";
import {
  hasOwnedSqliteWriterSlot,
  withOwnedSqliteWriterSlot,
} from "../src/backend/sqlite-writer-slot";
import type { AdapterBackend } from "../src/backend/types";
import { TransactionDoomedError } from "../src/errors";
import { requireDefined } from "../src/utils/presence";

const Note = defineNode("Note", { schema: z.object({ text: z.string() }) });
const link = defineEdge("link", { schema: z.object({}) });
const graph = defineGraph({
  id: "writer_slot_guard_restore",
  nodes: { Note: { type: Note } },
  // A cardinality-constrained edge: its adopted write takes the writer slot.
  edges: { link: { type: link, from: [Note], to: [Note], cardinality: "one" } },
});

type Fault = "restore" | "failed-rollback" | "engine-ended";

async function outcomeOf(work: () => Promise<unknown>): Promise<unknown> {
  try {
    await work();
    return "resolved";
  } catch (error) {
    return error;
  }
}

async function runScenario(fault: Fault) {
  const { backend: root, db } = createLocalSqliteBackend();
  const client = (db as unknown as { $client: Database.Database }).$client;
  const prepare = client.prepare.bind(client);
  let failGuardRollback = false;
  let countDispatches = false;
  let dispatchesAfterFault = 0;
  client.prepare = (source: string) => {
    if (countDispatches) dispatchesAfterFault += 1;
    if (
      failGuardRollback &&
      source.startsWith("ROLLBACK TO SAVEPOINT tg_writer_slot_guard_")
    ) {
      throw new Error("injected ROLLBACK TO failure");
    }
    return prepare(source);
  };
  try {
    const [seed] = await createStoreWithSchema(graph, root);
    const a = await seed.nodes.Note.create({ text: "a" }, { id: "a" });
    const b = await seed.nodes.Note.create({ text: "b" }, { id: "b" });

    let armed = false;
    const memberFault = new Error("decorated writer-slot member failed");
    const adapter = root as AdapterBackend<unknown>;
    const decorated = deriveBackend(adapter, {
      adoptTransaction(native) {
        const transaction = adapter.adoptTransaction(native);
        // Every member decorated (pass-through), so the write takes its
        // writer slot through a decorated `executeStatement` and runs inside
        // the guard savepoint, and its body reaches the decorated members.
        const members: Record<string, unknown> = {};
        for (const key of backendKeys(transaction)) {
          if (typeof key !== "string") continue;
          const member: unknown = Reflect.get(transaction, key);
          if (typeof member !== "function") continue;
          members[key] = (...args: readonly unknown[]): unknown =>
            Reflect.apply(member, transaction, args) as unknown;
        }
        const insertEdge = requireDefined(transaction.insertEdge);
        return deriveBackend(transaction, {
          ...members,
          insertEdge: async (params: Parameters<typeof insertEdge>[0]) => {
            if (!armed) return insertEdge(params);
            armed = false;
            // A possible effect inside the guard's body, then a failure.
            await transaction.insertNode({
              graphId: graph.id,
              kind: "Note",
              id: "side-row",
              props: { text: "side" },
            });
            if (fault === "engine-ended") client.exec("ROLLBACK");
            if (fault === "failed-rollback") failGuardRollback = true;
            countDispatches = fault !== "restore";
            throw memberFault;
          },
        } as never);
      },
    });
    const store = createAdapterStore(graph, decorated);

    let writeOutcome: unknown;
    let laterOutcome: unknown;
    const transactionOutcome = await outcomeOf(() =>
      root.transactionWithNative(async (_target, native) => {
        const tx = store.withTransaction(native);
        armed = true;
        writeOutcome = await outcomeOf(() =>
          tx.edges.link.create(a, b, {}, { id: "guarded-edge" }),
        );
        laterOutcome = await outcomeOf(() =>
          tx.nodes.Note.create({ text: "later" }, { id: "later" }),
        );
      }),
    );
    countDispatches = false;
    failGuardRollback = false;
    const notes = await seed.nodes.Note.find();
    const links = await seed.edges.link.find();
    const ids = notes.map((note) => String(note.id));
    const edges = links.map((edge) => String(edge.id));
    return {
      memberFault,
      writeOutcome,
      laterOutcome,
      transactionOutcome,
      ids,
      edges,
      dispatchesAfterFault,
    };
  } finally {
    client.prepare = prepare;
    await root.close();
  }
}

describe("decorated writer-slot guard restore (F6 L2)", () => {
  it("releases the writer slot after the callback resolves", async () => {
    const { backend } = createLocalSqliteBackend();
    try {
      await backend.transactionWithNative(
        async (target) => {
          expect(hasOwnedSqliteWriterSlot(target)).toBe(false);
          await withOwnedSqliteWriterSlot(target, () => {
            expect(hasOwnedSqliteWriterSlot(target)).toBe(true);
            return Promise.resolve();
          });
          expect(hasOwnedSqliteWriterSlot(target)).toBe(false);
        },
        { accessMode: "read_only" },
      );
    } finally {
      await backend.close();
    }
  });

  it("releases the writer slot after the callback rejects", async () => {
    const { backend } = createLocalSqliteBackend();
    try {
      await backend.transactionWithNative(
        async (target) => {
          const failure = new Error("writer-slot callback failed");
          await expect(
            withOwnedSqliteWriterSlot(target, () => {
              expect(hasOwnedSqliteWriterSlot(target)).toBe(true);
              return Promise.reject(failure);
            }),
          ).rejects.toBe(failure);
          expect(hasOwnedSqliteWriterSlot(target)).toBe(false);
        },
        { accessMode: "read_only" },
      );
    } finally {
      await backend.close();
    }
  });

  it("continues after a successful restore and commits a later write", async () => {
    const result = await runScenario("restore");
    // The failed operation still rejects with its original error.
    expect(result.writeOutcome).toBe(result.memberFault);
    expect(result.laterOutcome).toBe("resolved");
    expect(result.transactionOutcome).toBe("resolved");
    expect(result.ids).toContain("later");
    expect(result.ids).not.toContain("side-row");
    expect(result.edges).not.toContain("guarded-edge");
  });

  it("stays doomed when the guard's ROLLBACK TO fails", async () => {
    const result = await runScenario("failed-rollback");
    expect(result.writeOutcome).toBeInstanceOf(Error);
    expect(result.laterOutcome).toBeInstanceOf(TransactionDoomedError);
    expect(result.transactionOutcome).toBeInstanceOf(Error);
    expect(result.ids).not.toContain("later");
    expect(result.ids).not.toContain("side-row");
    expect(result.edges).not.toContain("guarded-edge");
  });

  it("stays doomed, sending no SQL, when the engine ended the transaction", async () => {
    const result = await runScenario("engine-ended");
    expect(result.writeOutcome).toBeInstanceOf(Error);
    expect(result.laterOutcome).toBeInstanceOf(TransactionDoomedError);
    expect((result.laterOutcome as TransactionDoomedError).cause).toBeDefined();
    expect(result.transactionOutcome).toBeInstanceOf(Error);
    // No statement reached the driver after the engine ended: neither the
    // guard's ROLLBACK TO nor the later write.
    expect(result.dispatchesAfterFault).toBe(0);
    expect(result.ids).not.toContain("later");
    expect(result.ids).not.toContain("side-row");
    expect(result.edges).not.toContain("guarded-edge");
  });
});
