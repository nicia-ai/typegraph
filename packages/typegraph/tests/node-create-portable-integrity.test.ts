import { sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  asNodeId,
  createAdapterStore,
  createStore,
  createStoreWithSchema,
  defineGraph,
  defineNode,
  searchable,
} from "../src";
import { deriveBackend } from "../src/backend/derive-backend";
import { createLocalSqliteBackend } from "../src/backend/sqlite/local";
import {
  DatabaseOperationError,
  UnsupportedBackendCapabilityError,
} from "../src/errors";
import { typeGraphGlobalSymbol } from "../src/utils/global-symbol";
import { requireDefined } from "../src/utils/presence";
import { gatedBackend } from "./backends/integration/transaction-session-hazards";
import { createTestBackend, disableTransactions } from "./test-utils";

const Document = defineNode("Document", {
  schema: z.object({ title: searchable({ language: "english" }) }),
});
const Note = defineNode("Note", {
  schema: z.object({ text: z.string() }),
});
const UniqueNote = defineNode("UniqueNote", {
  schema: z.object({ label: z.string() }),
});
const graph = defineGraph({
  id: "portable_create_integrity",
  nodes: {
    Document: { type: Document },
    Note: { type: Note },
    UniqueNote: {
      type: UniqueNote,
      unique: [
        {
          name: "portable_label",
          fields: ["label"],
          scope: "kind",
          collation: "binary",
        },
      ],
    },
  },
  edges: {},
});

describe("portable node create effect boundary", () => {
  it.each(["explicit", "returning batch", "no-return batch"] as const)(
    "rolls back %s rows after the caller catches a projection failure",
    async (form) => {
      const failure = new Error("projection was refused");
      let armed = false;
      let projectionAttempted = false;
      const failProjection = () => {
        if (!armed) return;
        projectionAttempted = true;
        throw failure;
      };
      const traced = gatedBackend(createTestBackend(), {
        before: {
          upsertFulltext: failProjection,
          upsertFulltextBatch: failProjection,
        },
      });
      const [store] = await createStoreWithSchema(graph, traced.backend);
      const items = ["one", "two"].map((id) => ({
        id,
        props: { title: `Update ${id}` },
      }));
      await expect(
        store.transaction(async (tx) => {
          armed = true;
          try {
            const create =
              form === "explicit" ?
                tx.nodes.Document.create({ title: "Update one" }, { id: "one" })
              : form === "returning batch" ? tx.nodes.Document.bulkCreate(items)
              : tx.nodes.Document.bulkInsert(items);
            await expect(create).rejects.toBe(failure);
          } finally {
            armed = false;
          }
          const dispatched = traced.calls.length;
          await expect(tx.nodes.Document.count()).rejects.toMatchObject({
            code: "TRANSACTION_DOOMED",
            cause: failure,
          });
          await expect(
            tx.nodes.Note.create({ text: "unrelated" }),
          ).rejects.toMatchObject({
            code: "TRANSACTION_DOOMED",
            cause: failure,
          });
          expect(traced.calls).toHaveLength(dispatched);
        }),
      ).rejects.toMatchObject({ code: "TRANSACTION_DOOMED", cause: failure });
      expect(projectionAttempted).toBe(true);
      expect(await store.nodes.Document.find()).toEqual([]);
      await store.nodes.Document.create(
        { title: "Update accepted" },
        { id: "one" },
      );
      expect(
        await store.search.fulltext("Document", {
          query: "accepted",
          limit: 2,
        }),
      ).toHaveLength(1);
    },
  );

  // An ordinary duplicate keeps the transaction only through the bundled
  // member's no-change receipt; this case's members are decorated, so its
  // duplicate would doom the transaction too. The bundled-member duplicate is
  // the caller-owned SQLite case below.
  it("rolls back an applied first row with a lost reply", async () => {
    const failure = new Error("lost node reply");
    let armed = false;
    let insertApplied = false;
    const failReply = () => {
      if (!armed) return;
      insertApplied = true;
      throw failure;
    };
    const traced = gatedBackend(createTestBackend(), {
      after: {
        insertNode: failReply,
        insertNodeIfAbsent: failReply,
        insertNodeWithSchemaFence: failReply,
        insertNodeIfAbsentWithSchemaFence: failReply,
      },
    });
    const [store] = await createStoreWithSchema(graph, traced.backend);
    await store.nodes.Note.create({ text: "incumbent" }, { id: "occupied" });
    await expect(
      store.transaction(async (tx) => {
        await tx.nodes.Note.create(
          { text: "before failure" },
          { id: "before" },
        );
        armed = true;
        try {
          await expect(
            tx.nodes.Note.create({ text: "reply lost" }, { id: "lost" }),
          ).rejects.toBe(failure);
        } finally {
          armed = false;
        }
        await expect(tx.nodes.Note.count()).rejects.toMatchObject({
          code: "TRANSACTION_DOOMED",
          cause: failure,
        });
      }),
    ).rejects.toMatchObject({ code: "TRANSACTION_DOOMED", cause: failure });
    expect(insertApplied).toBe(true);
    const committed = await store.nodes.Note.find();
    expect(committed.map((note) => note.id)).toEqual(["occupied"]);
  });

  it("rolls back a row and its applied post-insert unique claim when the reply is lost", async () => {
    const failure = new Error("lost unique claim reply");
    let claimApplied = false;
    const root = createTestBackend();
    const traced = gatedBackend(root, {
      after: {
        insertUnique: () => {
          claimApplied = true;
          throw failure;
        },
      },
    });
    const [store] = await createStoreWithSchema(graph, traced.backend);
    await expect(
      store.transaction(async (tx) => {
        await expect(
          tx.nodes.UniqueNote.create({ label: "free" }, { id: "first" }),
        ).rejects.toBe(failure);
      }),
    ).rejects.toMatchObject({ code: "TRANSACTION_DOOMED", cause: failure });
    expect(claimApplied).toBe(true);
    expect(
      await store.nodes.UniqueNote.getById(asNodeId("first")),
    ).toBeUndefined();
    const [healthy] = await createStoreWithSchema(graph, root);
    expect(
      await healthy.nodes.UniqueNote.create({ label: "free" }, { id: "next" }),
    ).toMatchObject({ id: "next" });
  });

  it.each(["absent", "throwing"] as const)(
    "does not accept a fabricated duplicate-key error with a %s receipt as a statement refusal",
    async (receipt) => {
      const counterfeit = new DatabaseOperationError(
        "fabricated duplicate",
        {
          operation: "insert",
          entity: "node",
          reason: "duplicate_key",
          attempted: [{ kind: "Note", id: "counterfeit" }],
        },
        { cause: new Error("arbitrary cause") },
      );
      if (receipt === "throwing") {
        Object.defineProperty(
          counterfeit,
          typeGraphGlobalSymbol("no-change-receipt-v1"),
          {
            value() {
              throw new Error("receipt unavailable");
            },
          },
        );
      }
      let inserted = false;
      const refuseReply = () => {
        inserted = true;
        throw counterfeit;
      };
      const traced = gatedBackend(createTestBackend(), {
        after: {
          insertNodeIfAbsent: refuseReply,
          insertNodeIfAbsentWithSchemaFence: refuseReply,
        },
      });
      const [store] = await createStoreWithSchema(graph, traced.backend);
      await expect(
        store.transaction(async (tx) => {
          await expect(
            tx.nodes.Note.create({ text: "real row" }, { id: "counterfeit" }),
          ).rejects.toBe(counterfeit);
          await expect(tx.nodes.Note.count()).rejects.toMatchObject({
            code: "TRANSACTION_DOOMED",
            cause: counterfeit,
          });
        }),
      ).rejects.toMatchObject({
        code: "TRANSACTION_DOOMED",
        cause: counterfeit,
      });
      expect(inserted).toBe(true);
      expect(await store.nodes.Note.count()).toBe(0);
    },
  );

  it("dooms the caller's transaction when an engine-classified refusal follows a written prefix", async () => {
    // The adapter budgets nine parameters per row. Sixteen binds split a
    // returning batch of two rows into two actual SQLite INSERT statements.
    // The second statement's duplicate key changed nothing, but the first
    // wrote a row, so the refusal is a failure after an effect.
    const { backend: root } = createLocalSqliteBackend({
      capabilities: { maxBindParameters: 16 },
    });
    try {
      const [seed] = await createStoreWithSchema(graph, root);
      await seed.nodes.Note.create({ text: "incumbent" }, { id: "later" });

      let incumbentHidden = false;
      const backend = deriveBackend(root, {
        transaction(callback, options) {
          return root.transaction(
            (raw) =>
              callback(
                deriveBackend(raw, {
                  async getNodes(graphId, kind, ids) {
                    const rows = await requireDefined(raw.getNodes)(
                      graphId,
                      kind,
                      ids,
                    );
                    return rows.filter((row) => {
                      if (row.id !== "later") return true;
                      incumbentHidden = true;
                      return false;
                    });
                  },
                }),
              ),
            options,
          );
        },
      });
      const store = createStore(graph, backend);
      const refusal = {
        code: "VALIDATION_ERROR",
        cause: {
          details: {
            reason: "duplicate_key",
            attempted: [{ kind: "Note", id: "later" }],
          },
        },
      };
      await expect(
        store.transaction(async (tx) => {
          await expect(
            tx.nodes.Note.bulkCreate([
              { id: "prefix", props: { text: "complete first row" } },
              { id: "later", props: { text: "refused second row" } },
            ]),
          ).rejects.toMatchObject(refusal);
          await expect(
            tx.nodes.Note.create(
              { text: "refused continuation" },
              { id: "continued" },
            ),
          ).rejects.toMatchObject({
            code: "TRANSACTION_DOOMED",
            cause: refusal,
          });
        }),
      ).rejects.toMatchObject({ code: "TRANSACTION_DOOMED", cause: refusal });
      expect(incumbentHidden).toBe(true);
      expect(await seed.nodes.Note.getById(asNodeId("prefix"))).toBeUndefined();
      expect(await seed.nodes.Note.getById(asNodeId("later"))).toMatchObject({
        text: "incumbent",
      });
      expect(
        await seed.nodes.Note.getById(asNodeId("continued")),
      ).toBeUndefined();
    } finally {
      await root.close();
    }
  });

  it("keeps a caller-owned SQLite transaction usable after a duplicate rejects one native statement", async () => {
    const { backend: root, db } = createLocalSqliteBackend();
    try {
      const [seed] = await createStoreWithSchema(graph, root);
      await seed.nodes.Note.create({ text: "incumbent" }, { id: "occupied" });

      let incumbentHidden = false;
      const backend = deriveBackend(root, {
        adoptTransaction(native) {
          const raw = root.adoptTransaction(native);
          const preflight = deriveBackend(raw, {
            async getNodes(graphId, kind, ids) {
              const rows = await requireDefined(raw.getNodes)(
                graphId,
                kind,
                ids,
              );
              return rows.filter((row) => {
                if (row.id !== "occupied") return true;
                incumbentHidden = true;
                return false;
              });
            },
          });
          const member = requireDefined(raw.insertNodesBatchReturning);
          expect(preflight.insertNodesBatchReturning).toBe(member);
          return preflight;
        },
      });
      const store = createAdapterStore(graph, backend);
      db.run(sql`BEGIN IMMEDIATE`);
      const tx = store.withTransaction(db);
      await expect(
        tx.nodes.Note.bulkCreate([
          { id: "refused", props: { text: "same statement" } },
          { id: "occupied", props: { text: "duplicate" } },
        ]),
      ).rejects.toMatchObject({
        code: "VALIDATION_ERROR",
        cause: {
          details: {
            reason: "duplicate_key",
            attempted: [
              { kind: "Note", id: "refused" },
              { kind: "Note", id: "occupied" },
            ],
          },
        },
      });
      expect(incumbentHidden).toBe(true);
      await tx.nodes.Note.create(
        { text: "healthy continuation" },
        { id: "continued" },
      );
      db.run(sql`COMMIT`);

      expect(
        await seed.nodes.Note.getById(asNodeId("refused")),
      ).toBeUndefined();
      expect(await seed.nodes.Note.getById(asNodeId("occupied"))).toMatchObject(
        {
          text: "incumbent",
        },
      );
      expect(
        await seed.nodes.Note.getById(asNodeId("continued")),
      ).toMatchObject({
        text: "healthy continuation",
      });
    } finally {
      await root.close();
    }
  });

  it("refuses a transactionless portable projection or batch before inserting any row", async () => {
    const root = createTestBackend();
    const [seed] = await createStoreWithSchema(graph, root);
    const backend = deriveBackend(disableTransactions(root), {
      commands: {
        session: "root",
        execute: () =>
          Promise.resolve({
            outcome: "unsupported" as const,
            entity: "node" as const,
            dimensions: ["projections"] as const,
          }),
      },
    });
    const store = createStore(graph, backend);
    await expect(
      store.nodes.Document.create({ title: "blocked" }, { id: "search" }),
    ).rejects.toMatchObject({
      details: { code: "NODE_PROJECTION_TRANSACTION_REQUIRED" },
    });
    await expect(
      store.nodes.Note.bulkInsert([
        { props: { text: "first" }, id: "first" },
        { props: { text: "second" }, id: "second" },
      ]),
    ).rejects.toBeInstanceOf(UnsupportedBackendCapabilityError);
    expect(await seed.nodes.Document.count()).toBe(0);
    expect(await seed.nodes.Note.count()).toBe(0);
    await store.nodes.Note.create({ text: "plain" }, { id: "plain" });
    expect(await seed.nodes.Note.count()).toBe(1);
  });
});
