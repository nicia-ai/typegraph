import assert from "node:assert/strict";
import { createRequire } from "node:module";

import { drizzle } from "drizzle-orm/better-sqlite3";
import { z } from "zod";

const require = createRequire(import.meta.url);
const esm = {
  graph: await import("@nicia-ai/typegraph"),
  backend: await import("@nicia-ai/typegraph/backend"),
  sqlite: await import("@nicia-ai/typegraph/adapters/drizzle/sqlite"),
};
const cjs = {
  graph: require("@nicia-ai/typegraph"),
  backend: require("@nicia-ai/typegraph/backend"),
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
// only one of these nine-bind rows in each chunk, so the first chunk writes
// its row before the second is refused. A refusal after a write dooms the
// caller's transaction: the caught refusal leaves every later call refused,
// the commit rejects, and the first chunk's row is not kept.
async function checkDuplicateAfterWrittenChunkDooms(adapter, owner) {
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
    let refusal;
    const isDoomedByRefusal = (error) =>
      error.code === "TRANSACTION_DOOMED" && error.cause === refusal;
    await assert.rejects(
      store.transaction(async (tx) => {
        await assert.rejects(
          tx.nodes.Note.bulkCreate([
            { id: "prefix", props: { text: "complete" } },
            { id: "occupied", props: { text: "duplicate" } },
          ]),
          (error) => {
            refusal = error;
            const duplicate =
              error.details?.reason === "duplicate_key" ? error : error.cause;
            assert.equal(duplicate?.details?.reason, "duplicate_key");
            assert.deepEqual(duplicate.details.attempted, [
              { kind: "Note", id: "occupied" },
            ]);
            return true;
          },
        );
        await assert.rejects(
          async () => tx.nodes.Note.count(),
          isDoomedByRefusal,
        );
        await assert.rejects(
          async () =>
            tx.nodes.Note.create({ text: "continued" }, { id: "continued" }),
          isDoomedByRefusal,
        );
      }),
      isDoomedByRefusal,
    );
    assert.equal(incumbentHidden, true);
    const rows = await seed.nodes.Note.find();
    assert.deepEqual(
      Object.fromEntries(rows.map(({ id, text }) => [id, text])),
      { occupied: "incumbent" },
    );
  } finally {
    await local.backend.close();
  }
}

await checkSessionSharing(esm, cjs);
await checkSessionSharing(cjs, esm);
await checkDuplicateAfterWrittenChunkDooms(esm, cjs);
await checkDuplicateAfterWrittenChunkDooms(cjs, esm);
