/**
 * A portable create batch locks every stored row it writes without having
 * minted it before it takes any claim (`holdCreateBatchRows`): the rows a
 * mixed `bulkUpsertById`'s update half is planned from, and each tombstone a
 * `bulkCreate` or `bulkInsert` lands on. Every other node writer takes a row
 * before a claim; a batch that took a fresh row's claim first and then waited
 * on a row an ordinary update held while that update waited on the same key
 * closed a cycle, and PostgreSQL aborted one of the two.
 *
 * Statement order on one PGlite connection: each such row is first locked
 * before the batch's first claim insert. A later lock statement of a row the
 * batch already holds (the update half's own planning read, a resurrection's
 * read) re-reads a held row and takes no new lock. The two-connection schedules run on the server lanes in
 * the shared suite (`tests/backends/integration/held-read-consequences.ts`).
 *
 * The same order holds for the writes that take claims over several rows
 * planned from reads: a bulk get-or-create holds every revising leg's row
 * before its first leg claims, and an `importGraph` of more than one slice
 * with `onConflict: "update"` holds every row the document names before its
 * first slice claims (`holdNodeRowsByKind`).
 *
 * REVERT CHECK: with `holdCreateBatchRows` returning before it reads, the
 * mixed upsert takes the fresh row's claim before it locks the update row,
 * and the tombstone creates take the fresh row's claim before they lock the
 * tombstone. Without the get-or-create hold the second leg's row is first
 * locked after the first leg's claim; without the import hold the second
 * slice's row is first locked after the first slice's claim.
 */
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";

import { createStoreWithSchema, defineGraph, defineNode } from "../src";
import { createPostgresBackend } from "../src/backend/drizzle/postgres";
import { FORMAT_VERSION, importGraph } from "../src/interchange";

const Badge = defineNode("Badge", {
  schema: z.object({ name: z.string(), code: z.string() }),
});

const graph = defineGraph({
  id: "create_batch_row_lock_order",
  nodes: {
    Badge: {
      type: Badge,
      unique: [
        {
          name: "Badge_code",
          fields: ["code"],
          scope: "kind",
          collation: "binary",
        },
      ],
    },
  },
  edges: {},
});

type RecordedStatement = Readonly<{ sql: string; params: readonly unknown[] }>;

/** Records every statement the client runs, inside its transactions too. */
function recordQueries(client: PGlite, statements: RecordedStatement[]): void {
  const query = client.query.bind(client);
  const transaction = client.transaction.bind(client);
  client.query = ((sqlText: string, params?: unknown[], options?: never) => {
    statements.push({ sql: sqlText, params: params ?? [] });
    return query(sqlText, params, options);
  }) as PGlite["query"];
  client.transaction = ((run: Parameters<PGlite["transaction"]>[0]) =>
    transaction((tx) => {
      const txQuery = tx.query.bind(tx);
      tx.query = ((sqlText: string, params?: unknown[], options?: never) => {
        statements.push({ sql: sqlText, params: params ?? [] });
        return txQuery(sqlText, params, options);
      }) as typeof tx.query;
      return run(tx);
    })) as PGlite["transaction"];
}

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

const NODE_ROW_LOCK = /FROM "typegraph_nodes" WHERE [^;]*?FOR NO KEY UPDATE/u;

type Acquisition = Readonly<
  { kind: "node row lock"; ids: readonly string[] } | { kind: "claim" }
>;

/** The acquisitions the statements make, in order. */
function acquisitions(
  statements: readonly RecordedStatement[],
  ids: readonly string[],
): readonly Acquisition[] {
  return statements.flatMap((recorded): Acquisition[] => {
    const statement = recorded.sql.replaceAll(/\s+/gu, " ");
    if (statement.includes('INSERT INTO "typegraph_node_uniques"'))
      return [{ kind: "claim" }];
    if (NODE_ROW_LOCK.test(statement)) {
      return [
        {
          kind: "node row lock",
          // One id is a parameter; several are the text of one array.
          ids: ids.filter((id) =>
            recorded.params.some(
              (parameter) =>
                parameter === id ||
                (typeof parameter === "string" &&
                  parameter.startsWith("{") &&
                  parameter.includes(`"${id}"`)),
            ),
          ),
        },
      ];
    }
    return [];
  });
}

/**
 * When the batch first locked each of `rows`, relative to its first claim:
 * `"before"` for a row first locked before any claim statement. A later lock
 * statement of a row already held (a write's own planning read) takes no new
 * lock and orders nothing.
 */
function firstLocksRelativeToClaims(
  order: readonly Acquisition[],
  rows: readonly string[],
): Readonly<Record<string, "before" | "after" | "never">> {
  const firstClaim = order.findIndex((entry) => entry.kind === "claim");
  return Object.fromEntries(
    rows.map((id) => {
      const firstLock = order.findIndex(
        (entry) => entry.kind === "node row lock" && entry.ids.includes(id),
      );
      if (firstLock === -1) return [id, "never"];
      return [
        id,
        firstClaim === -1 || firstLock < firstClaim ? "before" : "after",
      ];
    }),
  );
}

async function openStore(options?: Readonly<{ revisionTracking: true }>) {
  const statements: RecordedStatement[] = [];
  const client = await PGlite.create();
  closers.push(() => client.close());
  recordQueries(client, statements);
  const [store] = await createStoreWithSchema(
    graph,
    createPostgresBackend(drizzle(client)),
    options,
  );
  return { store, statements };
}

describe("a portable create batch locks the rows it did not mint before any claim", () => {
  it("a mixed bulkUpsertById locks its update row before the fresh row's claim", async () => {
    const { store, statements } = await openStore();
    await store.nodes.Badge.create(
      { name: "row", code: "code-1" },
      { id: "row" },
    );

    statements.length = 0;
    await store.nodes.Badge.bulkUpsertById([
      { id: "fresh", props: { name: "fresh", code: "code-2" } },
      { id: "row", props: { name: "renamed", code: "code-3" } },
    ]);

    const order = acquisitions(statements, ["fresh", "row"]);
    expect(order.some((entry) => entry.kind === "claim")).toBe(true);
    expect(firstLocksRelativeToClaims(order, ["row"])).toEqual({
      row: "before",
    });
    expect(await store.nodes.Badge.getById("row" as never)).toMatchObject({
      name: "renamed",
      code: "code-3",
    });
  });

  for (const method of ["bulkCreate", "bulkInsert"] as const) {
    it(`a portable ${method} locks a tombstone it lands on before the fresh row's claim`, async () => {
      // Revision tracking declines the atomic create program, so the batch
      // takes the portable frame.
      const { store, statements } = await openStore({ revisionTracking: true });
      await store.nodes.Badge.create(
        { name: "row", code: "code-1" },
        { id: "row" },
      );
      await store.nodes.Badge.delete("row" as never);

      statements.length = 0;
      await store.nodes.Badge[method]([
        { id: "fresh", props: { name: "fresh", code: "code-2" } },
        { id: "row", props: { name: "revived", code: "code-3" } },
      ]);

      const order = acquisitions(statements, ["fresh", "row"]);
      expect(order.some((entry) => entry.kind === "claim")).toBe(true);
      expect(firstLocksRelativeToClaims(order, ["row"])).toEqual({
        row: "before",
      });
      expect(await store.nodes.Badge.getById("row" as never)).toMatchObject({
        name: "revived",
        code: "code-3",
      });
    });
  }

  it("a bulkGetOrCreateByConstraint with several revising legs locks every leg's row before the first leg's claim", async () => {
    const { store, statements } = await openStore();
    await store.nodes.Badge.create(
      { name: "gone", code: "code-1" },
      { id: "gone" },
    );
    await store.nodes.Badge.delete("gone" as never);
    await store.nodes.Badge.create(
      { name: "row", code: "code-2" },
      { id: "row" },
    );

    statements.length = 0;
    const results = await store.nodes.Badge.bulkGetOrCreateByConstraint(
      "Badge_code",
      [
        // The first leg resurrects its tombstone and takes its claim; the
        // second updates a row it has to lock.
        { props: { name: "revived", code: "code-1" } },
        { props: { name: "renamed", code: "code-2" } },
      ],
      { ifExists: "update" },
    );

    expect(results.map((result) => result.action)).toEqual([
      "resurrected",
      "updated",
    ]);
    const order = acquisitions(statements, ["gone", "row"]);
    expect(order.some((entry) => entry.kind === "claim")).toBe(true);
    expect(firstLocksRelativeToClaims(order, ["gone", "row"])).toEqual({
      gone: "before",
      row: "before",
    });
  });

  it("an importGraph of several slices with onConflict update locks a later slice's row before an earlier slice's claim", async () => {
    const { store, statements } = await openStore();
    await store.nodes.Badge.create(
      { name: "row", code: "code-1" },
      { id: "row" },
    );

    statements.length = 0;
    const result = await importGraph(
      store,
      {
        formatVersion: FORMAT_VERSION,
        exportedAt: new Date().toISOString(),
        source: { type: "external", description: "row lock order" },
        nodes: [
          {
            kind: "Badge",
            id: "fresh",
            properties: { name: "fresh", code: "code-2" },
          },
          {
            kind: "Badge",
            id: "row",
            properties: { name: "renamed", code: "code-1" },
          },
        ],
        edges: [],
      },
      { onConflict: "update", batchSize: 1 },
    );

    expect(result.errors).toEqual([]);
    const order = acquisitions(statements, ["fresh", "row"]);
    expect(order.some((entry) => entry.kind === "claim")).toBe(true);
    expect(firstLocksRelativeToClaims(order, ["row"])).toEqual({
      row: "before",
    });
  });
});
