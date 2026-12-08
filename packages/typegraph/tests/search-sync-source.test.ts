/**
 * The search-sync family writes through the keyed source it is handed. A
 * recording overlay on an operation observes each fulltext and embedding
 * write; a rebuild page's writes land on that page's own transaction.
 */
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";

import { defineGraph, defineNode, embedding, searchable } from "../src";
import {
  deriveBackend,
  deriveTransactionSessionBackend,
} from "../src/backend/derive-backend";
import { createLocalPgliteBackend } from "../src/backend/postgres/pglite";
import { createLocalSqliteBackend } from "../src/backend/sqlite/local";
import { type Operation, withOverrides } from "../src/backend/statements";
import type {
  GraphBackend,
  TransactionBackend,
  UpsertEmbeddingParams,
  UpsertFulltextParams,
} from "../src/backend/types";
import { createStoreWithSchema } from "../src/store";
import { syncEmbeddings } from "../src/store/embedding-sync";
import { syncFulltext } from "../src/store/fulltext-sync";
import {
  enterOperation,
  openTransactionSession,
} from "../src/store/operation-scope";
import { requireDefined } from "../src/utils/presence";

const GRAPH_ID = "search_sync_source";
const ROOT_RECEIVER = "root";

const Document = defineNode("Document", {
  schema: z.object({
    title: searchable({ language: "english" }),
    body: searchable({ language: "english" }),
  }),
});

const Vectorized = defineNode("Vectorized", {
  schema: z.object({
    first: embedding(2),
    second: embedding(2),
  }),
});

const Plain = defineNode("Plain", { schema: z.object({ name: z.string() }) });

const graph = defineGraph({
  id: GRAPH_ID,
  nodes: {
    Document: { type: Document },
    Vectorized: { type: Vectorized },
    Plain: { type: Plain },
  },
  edges: {},
});

type Fixture = Readonly<{ backend: GraphBackend }>;

const closers: (() => Promise<void>)[] = [];

afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()));
});

function sqliteFixture(): Fixture {
  const { backend } = createLocalSqliteBackend();
  closers.push(() => backend.close());
  return { backend };
}

async function pgliteFixture(): Promise<Fixture> {
  const { backend } = await createLocalPgliteBackend();
  closers.push(() => backend.close());
  return { backend };
}

async function withOperation<T>(
  backend: GraphBackend,
  body: (operation: Operation) => Promise<T>,
): Promise<T> {
  return backend.transaction((transaction) =>
    body(enterOperation(openTransactionSession(transaction, "adopted"))),
  );
}

const DIALECTS: readonly (readonly [
  string,
  () => Fixture | Promise<Fixture>,
])[] = [
  ["SQLite", sqliteFixture],
  ["PGlite", pgliteFixture],
];

describe.each(DIALECTS)("search-sync source routing on %s", (_name, open) => {
  it("syncFulltext upserts through the operation it is handed", async () => {
    const { backend } = await open();
    const upserts: UpsertFulltextParams[] = [];
    await withOperation(backend, async (operation) => {
      const recording = withOverrides(
        operation,
        {
          upsertFulltext: (_next, params) => {
            upserts.push(params);
            return Promise.resolve();
          },
        },
        "restate",
      );
      await syncFulltext(
        {
          graphId: GRAPH_ID,
          nodeKind: "Document",
          nodeId: "d1",
          backend: recording,
        },
        Document.schema,
        { title: "Climate report", body: "Global warming analysis" },
      );
    });
    expect(upserts).toHaveLength(1);
    expect(upserts[0]).toMatchObject({
      graphId: GRAPH_ID,
      nodeKind: "Document",
      nodeId: "d1",
      language: "english",
    });
    expect(upserts[0]?.content).toContain("Climate report");
    expect(upserts[0]?.content).toContain("Global warming analysis");
  });

  it("syncFulltext records nothing for a kind with no searchable field", async () => {
    const { backend } = await open();
    const upserts: UpsertFulltextParams[] = [];
    await withOperation(backend, async (operation) => {
      const recording = withOverrides(
        operation,
        {
          upsertFulltext: (_next, params) => {
            upserts.push(params);
            return Promise.resolve();
          },
        },
        "restate",
      );
      await syncFulltext(
        {
          graphId: GRAPH_ID,
          nodeKind: "Plain",
          nodeId: "p1",
          backend: recording,
        },
        Plain.schema,
        { name: "plain" },
      );
    });
    expect(upserts).toEqual([]);
  });
});

describe("search-sync source routing on PGlite embeddings", () => {
  it("syncEmbeddings upserts once per embedding field through the operation", async () => {
    const { backend } = await pgliteFixture();
    const upserts: UpsertEmbeddingParams[] = [];
    await withOperation(backend, async (operation) => {
      const recording = withOverrides(
        operation,
        {
          upsertEmbedding: (_next, params) => {
            upserts.push(params);
            return Promise.resolve();
          },
        },
        "restate",
      );
      await syncEmbeddings(
        {
          graphId: GRAPH_ID,
          nodeKind: "Vectorized",
          nodeId: "v1",
          backend: recording,
        },
        Vectorized.schema,
        { first: [1, 0], second: [0, 1] },
      );
    });
    expect(upserts.map((call) => call.fieldPath)).toEqual(["first", "second"]);
    expect(upserts.map((call) => call.embedding)).toEqual([
      [1, 0],
      [0, 1],
    ]);
  });
});

describe.each(DIALECTS)("fulltext rebuild paging on %s", (_name, open) => {
  it("writes each page on that page's own transaction and never on the root", async () => {
    const { backend } = await open();
    const writes: string[] = [];
    let transactionCount = 0;

    const root = backend;
    const observing: GraphBackend = deriveBackend(root, {
      upsertFulltext: (params) => {
        writes.push(ROOT_RECEIVER);
        return requireDefined(root.upsertFulltext)(params);
      },
      upsertFulltextBatch: (params) => {
        writes.push(ROOT_RECEIVER);
        return requireDefined(root.upsertFulltextBatch)(params);
      },
      transaction: (body, options) =>
        root.transaction((transaction: TransactionBackend) => {
          transactionCount += 1;
          const label = `tx${transactionCount}`;
          return body(
            deriveTransactionSessionBackend(transaction, {
              upsertFulltext: (params) => {
                writes.push(label);
                return requireDefined(transaction.upsertFulltext)(params);
              },
              upsertFulltextBatch: (params) => {
                writes.push(label);
                return requireDefined(transaction.upsertFulltextBatch)(params);
              },
            }),
          );
        }, options),
    });

    const [store] = await createStoreWithSchema(graph, observing);
    await store.nodes.Document.create(
      { title: "one", body: "alpha" },
      { id: "a" },
    );
    await store.nodes.Document.create(
      { title: "two", body: "beta" },
      { id: "b" },
    );
    writes.splice(0);
    transactionCount = 0;

    await store.search.rebuildFulltext("Document", { pageSize: 1 });

    expect(writes).not.toContain(ROOT_RECEIVER);
    expect(new Set(writes).size).toBeGreaterThanOrEqual(2);
    expect(writes.every((label) => label.startsWith("tx"))).toBe(true);
  });
});
