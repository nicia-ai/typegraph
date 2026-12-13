import assert from "node:assert/strict";
import { createRequire } from "node:module";

import { drizzle } from "drizzle-orm/better-sqlite3";
import { z } from "zod";

const require = createRequire(import.meta.url);
const esm = {
  graph: await import("@nicia-ai/typegraph"),
  backend: await import("@nicia-ai/typegraph/backend"),
  errors: await import("@nicia-ai/typegraph/errors"),
  sqlite: await import("@nicia-ai/typegraph/adapters/drizzle/sqlite"),
};
const cjs = {
  graph: require("@nicia-ai/typegraph"),
  backend: require("@nicia-ai/typegraph/backend"),
  errors: require("@nicia-ai/typegraph/errors"),
  sqlite: require("@nicia-ai/typegraph/adapters/drizzle/sqlite"),
};
const { createLocalSqliteBackend } =
  await import("@nicia-ai/typegraph/adapters/drizzle/sqlite/local");
const Note = esm.graph.defineNode("Note", {
  schema: z.object({ text: z.string() }),
});
const graph = esm.graph.defineGraph({
  id: "packed-session",
  nodes: { Note: { type: Note } },
  edges: {},
});

async function checkSessionSharing(owner, adopter) {
  const local = createLocalSqliteBackend();
  const connection = local.db.$client;
  const wrapper = drizzle(connection);
  try {
    const [plain] = await owner.graph.createAdapterStoreWithSchema(
      graph,
      owner.sqlite.createSqliteBackend(local.db),
    );
    const [recorded] = await adopter.graph.createAdapterStoreWithSchema(
      graph,
      adopter.sqlite.createSqliteBackend(wrapper),
      { history: true },
    );
    const cause = new Error("rejected after a captured write");
    const isDoomed = (error) =>
      error.code === "TRANSACTION_DOOMED" && error.cause === cause;
    async function rejectAfterWrite(transaction) {
      await transaction.nodes.Note.create(
        { text: "discard" },
        { id: "discard" },
      );
      throw cause;
    }

    await assert.rejects(
      plain.transaction(async (transaction) => {
        await assert.rejects(
          recorded.withRecordedTransaction(transaction.sql, rejectAfterWrite),
          (error) => error === cause,
        );
        await assert.rejects(
          async () => transaction.nodes.Note.count(),
          isDoomed,
        );
        await assert.rejects(
          async () => transaction.nodes.Note.create({ text: "late" }),
          isDoomed,
        );
      }),
      isDoomed,
    );
    assert.equal(await plain.nodes.Note.count(), 0);

    // A second wrapper and an unobserved raw restart cannot establish a new generation.
    connection.exec("BEGIN IMMEDIATE");
    await assert.rejects(
      recorded.withRecordedTransaction(wrapper, rejectAfterWrite),
      (error) => error === cause,
    );
    assert.throws(() => plain.withTransaction(local.db), isDoomed);
    connection.exec("ROLLBACK");
    connection.exec("BEGIN IMMEDIATE");
    assert.throws(() => plain.withTransaction(local.db), isDoomed);
    connection.exec("ROLLBACK");

    // Establish an owned boundary on this connection, then adopt a new raw transaction.
    await plain.transaction((transaction) => transaction.nodes.Note.count());
    connection.exec("BEGIN IMMEDIATE");
    await recorded.withRecordedTransaction(wrapper, (transaction) =>
      transaction.nodes.Note.create({ text: "kept" }, { id: "kept" }),
    );
    connection.exec("COMMIT");
    assert.deepEqual(
      (await plain.nodes.Note.find()).map((note) => note.id),
      ["kept"],
    );
  } finally {
    if (connection.inTransaction) connection.exec("ROLLBACK");
    await local.backend.close();
  }
}

// Force a real duplicate in the second SQLite INSERT. A read-only overlay
// hides the incumbent during preflight, and a 16-bind native budget fits
// only one of these nine-bind rows in each chunk. The partial chunk failure
// dooms the transaction, so the prefix is not committed.
async function checkPartialChunkFailureDooms(adapter, owner) {
  const local = createLocalSqliteBackend();
  const { decorateBackend } = adapter.backend;
  const base = adapter.sqlite.createSqliteBackend(local.db, {
    capabilities: { maxBindParameters: 16 },
  });
  try {
    const [seed] = await owner.graph.createStoreWithSchema(graph, base);
    await seed.nodes.Note.create({ text: "incumbent" }, { id: "occupied" });

    let incumbentHidden = false;
    const backend = decorateBackend(base, {
      transaction(callback, options) {
        return base.transaction(
          (raw) =>
            callback(
              decorateBackend(raw, {
                async getNodes(graphId, kind, ids) {
                  const rows = await raw.getNodes(graphId, kind, ids);
                  return rows.filter((row) => {
                    if (row.id !== "occupied") return true;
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
    const store = owner.graph.createStore(graph, backend);
    await assert.rejects(
      store.transaction(async (tx) => {
        await assert.rejects(
          tx.nodes.Note.bulkCreate([
            { id: "prefix", props: { text: "complete" } },
            { id: "occupied", props: { text: "duplicate" } },
          ]),
          (error) => {
            const refusal =
              error.details?.reason === "duplicate_key" ? error : error.cause;
            assert.equal(refusal?.details?.reason, "duplicate_key");
            assert.deepEqual(refusal.details.attempted, [
              { kind: "Note", id: "occupied" },
            ]);
            return true;
          },
        );
        await assert.rejects(
          tx.nodes.Note.create({ text: "continued" }, { id: "continued" }),
          owner.errors.TransactionDoomedError,
        );
      }),
      owner.errors.TransactionDoomedError,
    );
    assert.equal(incumbentHidden, true);
    const rows = await seed.nodes.Note.find();
    assert.deepEqual(
      Object.fromEntries(rows.map(({ id, text }) => [id, text])),
      { occupied: "incumbent" },
    );
    console.log(
      `checkPartialChunkFailureDooms (${adapter === esm ? "ESM" : "CJS"}) passed`,
    );
  } finally {
    await local.backend.close();
  }
}

// An undecorated bundled adapter sees the incumbent during duplicate preflight.
// The refusal precedes every write, so the same transaction can still commit.
async function checkPreflightRefusalLeavesTransactionUsable(adapter, owner) {
  const local = createLocalSqliteBackend();
  try {
    const backend = adapter.sqlite.createSqliteBackend(local.db);
    const [store] = await owner.graph.createStoreWithSchema(graph, backend);
    await store.nodes.Note.create({ text: "incumbent" }, { id: "occupied" });

    await store.transaction(async (tx) => {
      await assert.rejects(
        tx.nodes.Note.bulkCreate([
          { id: "occupied", props: { text: "duplicate" } },
        ]),
        (error) => {
          assert.equal(error.code, "VALIDATION_ERROR");
          assert.equal(error.details?.id, "occupied");
          assert.match(error.message, /already exists/);
          return true;
        },
      );
      await tx.nodes.Note.create({ text: "continued" }, { id: "continued" });
    });

    const rows = await store.nodes.Note.find();
    assert.deepEqual(
      Object.fromEntries(rows.map(({ id, text }) => [id, text])),
      { occupied: "incumbent", continued: "continued" },
    );
    console.log(
      `checkPreflightRefusalLeavesTransactionUsable (${adapter === esm ? "ESM" : "CJS"} adapter, ${owner === esm ? "ESM" : "CJS"} Store) passed`,
    );
  } finally {
    await local.backend.close();
  }
}

await checkSessionSharing(esm, cjs);
await checkSessionSharing(cjs, esm);
await checkPartialChunkFailureDooms(esm, cjs);
await checkPartialChunkFailureDooms(cjs, esm);
for (const adapter of [esm, cjs]) {
  for (const owner of [esm, cjs]) {
    await checkPreflightRefusalLeavesTransactionUsable(adapter, owner);
  }
}
