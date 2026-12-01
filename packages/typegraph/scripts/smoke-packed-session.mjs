import assert from "node:assert/strict";
import { createRequire } from "node:module";

import { drizzle } from "drizzle-orm/better-sqlite3";
import { z } from "zod";

const require = createRequire(import.meta.url);
const esm = {
  graph: await import("@nicia-ai/typegraph"),
  sqlite: await import("@nicia-ai/typegraph/adapters/drizzle/sqlite"),
};
const cjs = {
  graph: require("@nicia-ai/typegraph"),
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

await checkSessionSharing(esm, cjs);
await checkSessionSharing(cjs, esm);
