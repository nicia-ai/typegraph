import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  ConfigurationError,
  createStore,
  defineEdge,
  defineGraph,
  defineNode,
  type GraphBackend,
  materializeGraph,
} from "../../../src";
import { deriveBackend } from "../../../src/backend/derive-backend";
import { createLocalSqliteBackend } from "../../../src/backend/sqlite/local";
import {
  type FindNodesByKindParams,
  type TransactionBackend,
  type TransactionOptions,
} from "../../../src/backend/types";
import { exportGraphStream } from "../../../src/interchange";
import { requireDefined } from "../../../src/utils/presence";
import { type IntegrationTestContext } from "./test-context";

const DATE = new Date("2024-05-06T07:08:09.000Z");
const Document = defineNode("Document", {
  schema: z
    .object({
      title: z.string().transform((value) => `stored ${value}`),
      publishedAt: z.date().optional(),
      events: z.array(z.object({ at: z.date() })).optional(),
      dates: z.record(z.string(), z.date()).optional(),
      pipedDate: z.string().pipe(z.coerce.date()).optional(),
      mixedEvents: z
        .union([
          z.array(z.object({ at: z.date() })),
          z.array(z.object({ at: z.string() })),
        ])
        .optional(),
      timestampText: z.iso.datetime().optional(),
    })
    .readonly(),
});
const Topic = defineNode("Topic", { schema: z.object({ label: z.string() }) });
const tagged = defineEdge("tagged", { schema: z.object({ at: z.date() }) });
const cites = defineEdge("cites");
const graph = defineGraph({
  id: "shared_typed_materialization",
  nodes: { Document: { type: Document }, Topic: { type: Topic } },
  edges: {
    tagged: { type: tagged, from: [Document], to: [Topic] },
    cites: { type: cites, from: [Document], to: [Document] },
  },
});

function observeSnapshot(
  backend: GraphBackend,
  afterFirstNodes?: () => Promise<void>,
) {
  const transactions: (TransactionOptions | undefined)[] = [];
  const nodeReads: FindNodesByKindParams[] = [];
  const reads: string[] = [];
  const reader = createStore(
    graph,
    deriveBackend(backend, {
      findNodesByKind: () => {
        throw new Error("Materialization attempted a root node read.");
      },
      findEdgesByKind: () => {
        throw new Error("Materialization attempted a root edge read.");
      },
      transaction: (callback, options) => {
        transactions.push(options);
        return backend.transaction(
          (target: TransactionBackend) =>
            callback(
              deriveBackend(target, {
                findNodesByKind: async (params) => {
                  nodeReads.push(params);
                  reads.push(params.kind);
                  const rows = await target.findNodesByKind(params);
                  if (nodeReads.length === 1) await afterFirstNodes?.();
                  return rows;
                },
                findEdgesByKind: (params) => {
                  reads.push(params.kind);
                  return target.findEdgesByKind(params);
                },
              }),
            ),
          options,
        );
      },
    }),
  );
  return { reader, transactions, nodeReads, reads };
}

const compareLocaleIds = new Intl.Collator("en", { caseFirst: "lower" })
  .compare;

/** Model a port whose native keysets use a locale collation. */
async function localeOrderedPage<Row extends Readonly<{ id: string }>>(
  read: (params: FindNodesByKindParams) => Promise<readonly Row[]>,
  params: FindNodesByKindParams,
): Promise<readonly Row[]> {
  const { after, limit, ...query } = params;
  const allRows = await read(query);
  return allRows
    .filter((row) => after === undefined || compareLocaleIds(row.id, after) > 0)
    .toSorted((left, right) => compareLocaleIds(left.id, right.id))
    .slice(0, limit);
}

async function expectConcurrentSnapshot(
  reader: GraphBackend,
  writer: GraphBackend,
): Promise<void> {
  const writingStore = createStore(graph, writer);
  const created = await writingStore.nodes.Document.create({
    title: "starting",
  });
  const topic = await writingStore.nodes.Topic.create({ label: "initial" });
  const observation = observeSnapshot(reader, async () => {
    await writingStore.transaction(async (transaction) => {
      await transaction.nodes.Topic.update(topic.id, { label: "committed" });
      await transaction.edges.tagged.create(created, topic, { at: DATE });
    });
  });
  const materialized = await materializeGraph(observation.reader);
  expect(materialized.nodes.Topic.map((row) => row.label)).toEqual(["initial"]);
  expect(materialized.edges.tagged).toEqual([]);
  expect(await writingStore.nodes.Topic.find()).toMatchObject([
    { label: "committed" },
  ]);
  expect(await writingStore.edges.tagged.find()).toHaveLength(1);
}

export function registerMaterializeGraphIntegrationTests(
  context: IntegrationTestContext,
): void {
  describe("materializeGraph", () => {
    it("revives declared dates and preserves stored transform outputs in ID order", async () => {
      const store = await context.createStore(graph);
      const topic = await store.nodes.Topic.create(
        { label: "topic" },
        { id: "topic" },
      );
      const last = await store.nodes.Document.create(
        { title: "last" },
        { id: "z" },
      );
      const first = await store.nodes.Document.create(
        {
          title: "first",
          publishedAt: DATE,
          events: [{ at: DATE }],
          dates: { scheduled: DATE },
          pipedDate: DATE.toISOString(),
          mixedEvents: [{ at: DATE.toISOString() }],
          timestampText: DATE.toISOString(),
        },
        { id: "a" },
      );
      await store.nodes.Document.create(
        { title: "future" },
        {
          id: "future",
          validFrom: "9999-12-31T00:00:00.000Z",
        },
      );
      await store.edges.tagged.create(
        last,
        topic,
        { at: DATE },
        { id: "z-edge" },
      );
      await store.edges.tagged.create(
        first,
        topic,
        { at: DATE },
        { id: "a-edge" },
      );

      const result = await materializeGraph(store);
      expect(result.nodes.Document.map((row) => row.id)).toEqual(["a", "z"]);
      expect(result.nodes.Document[0]).toMatchObject({
        title: "stored first",
        publishedAt: DATE,
        events: [{ at: DATE }],
        dates: { scheduled: DATE },
        pipedDate: DATE,
        mixedEvents: [{ at: DATE.toISOString() }],
        timestampText: DATE.toISOString(),
        meta: first.meta,
      });
      expect(result.edges.tagged.map((row) => row.id)).toEqual([
        "a-edge",
        "z-edge",
      ]);
      expect(result.edges.tagged[0]).toMatchObject({
        fromKind: "Document",
        fromId: first.id,
        toKind: "Topic",
        toId: topic.id,
        at: DATE,
      });
      expect(result.nodes.Topic).toEqual(await store.nodes.Topic.find());
      expect(result.edges.cites).toEqual([]);
    });

    it("uses a single pinned transaction and ID keysets, with bounded reads and empty excluded kinds", async () => {
      const store = await context.createStore(graph);
      const ids = Array.from(
        { length: 501 },
        (_unused, index) => `document-${String(index).padStart(3, "0")}`,
      );
      await store.nodes.Document.bulkCreate(
        ids.toReversed().map((id) => ({ props: { title: id }, id })),
      );
      await store.nodes.Topic.create({ label: "excluded" });
      const observation = observeSnapshot(store.backend);

      const result = await materializeGraph(observation.reader, {
        nodeKinds: ["Document", "Document"],
        edgeKinds: ["tagged"],
        maxRecords: 501,
      });
      expect(result.nodes.Document.map((row) => row.id)).toEqual(ids);
      expect(result.nodes.Topic).toEqual([]);
      expect(result.edges.cites).toEqual([]);
      expect(observation.transactions).toEqual([
        { accessMode: "read_only", isolationLevel: "repeatable_read" },
      ]);
      expect(observation.reads).toEqual(["Document", "Document", "tagged"]);
      expect(observation.nodeReads).toMatchObject([
        { limit: 500, orderBy: "id" },
        { limit: 2, orderBy: "id", after: "document-499" },
      ]);
      expect(observation.nodeReads[0]?.asOf).toBe(
        observation.nodeReads[1]?.asOf,
      );
    });

    it("uses code-point result order on a port with locale-ordered keysets", async () => {
      const store = await context.createStore(graph);
      const topic = await store.nodes.Topic.create({ label: "topic" });
      const ids = ["p", "P", "\u{10000}", "\uE000"];
      for (const id of ids) {
        const document = await store.nodes.Document.create(
          { title: id },
          { id },
        );
        await store.edges.tagged.create(document, topic, { at: DATE }, { id });
      }

      const backend = store.backend;
      const collated = deriveBackend(backend, {
        transaction: (callback, options) =>
          backend.transaction(
            (target: TransactionBackend) =>
              callback(
                deriveBackend(target, {
                  findNodesByKind: (params) =>
                    localeOrderedPage(target.findNodesByKind, params),
                  findEdgesByKind: (params) =>
                    localeOrderedPage(target.findEdgesByKind, params),
                }),
              ),
            options,
          ),
      });
      const result = await materializeGraph(createStore(graph, collated));
      const expected = ["P", "p", "\uE000", "\u{10000}"];
      expect(result.nodes.Document.map((row) => row.id)).toEqual(expected);
      expect(result.edges.tagged.map((row) => row.id)).toEqual(expected);
    });

    it("enforces one cap across nodes and independently selected edges", async () => {
      const store = await context.createStore(graph);
      const source = await store.nodes.Document.create({ title: "source" });
      const target = await store.nodes.Topic.create({ label: "target" });
      await store.edges.tagged.create(source, target, { at: DATE });
      await expect(
        materializeGraph(store, { maxRecords: 2 }),
      ).rejects.toMatchObject({
        name: ConfigurationError.name,
        details: { code: "MATERIALIZE_GRAPH_LIMIT_EXCEEDED", maxRecords: 2 },
      });
      await expect(
        materializeGraph(store, {
          nodeKinds: [],
          edgeKinds: ["tagged"],
          maxRecords: 1,
        }),
      ).resolves.toMatchObject({
        nodes: { Document: [], Topic: [] },
        edges: { tagged: [{ fromId: source.id, toId: target.id }], cites: [] },
      });
    });

    it("rejects invalid options before opening any transaction", async () => {
      const store = await context.createStore(graph);
      const observation = observeSnapshot(store.backend);
      await expect(
        materializeGraph(observation.reader, { maxRecords: -1 }),
      ).rejects.toMatchObject({
        details: { code: "MATERIALIZE_GRAPH_INVALID_OPTIONS" },
      });
      const unknown = { nodeKinds: ["Unknown"] } as const;
      // @ts-expect-error A JavaScript caller can supply an undeclared kind.
      const invalidKind = materializeGraph(observation.reader, unknown);
      await expect(invalidKind).rejects.toMatchObject({
        details: { code: "MATERIALIZE_GRAPH_UNKNOWN_KIND", kind: "Unknown" },
      });
      expect(observation.transactions).toEqual([]);
    });

    it("refuses an autocommit target delivered through a transaction callback", async () => {
      const store = await context.createStore(graph);
      const backend = store.backend;
      const overlaid = deriveBackend(backend, {
        transaction: (callback) => callback(backend),
      });
      await expect(
        materializeGraph(createStore(graph, overlaid)),
      ).rejects.toMatchObject({
        code: "UNSUPPORTED_BACKEND_CAPABILITY",
        details: { capability: "repeatableReadSnapshot", isolation: "unknown" },
      });
    });

    it.runIf(
      context.driver !== "better-sqlite3" && context.driver !== "libsql",
    )(
      "refuses when the server uses read committed despite the requested isolation",
      async () => {
        const store = await context.createStore(graph);
        const backend = store.backend;
        const overlaid = deriveBackend(backend, {
          transaction: (callback, options) =>
            backend.transaction(callback, {
              ...options,
              isolationLevel: "read_committed",
            }),
        });
        await expect(
          materializeGraph(createStore(graph, overlaid)),
        ).rejects.toMatchObject({
          code: "UNSUPPORTED_BACKEND_CAPABILITY",
          details: {
            capability: "repeatableReadSnapshot",
            isolation: "read_committed",
          },
        });
      },
    );

    it("refuses to share a serialized connection with a streaming export", async () => {
      const { backend, close } = await context.createSerializedBackend();
      const store = createStore(graph, backend);
      try {
        await requireDefined(backend.bootstrapTables)();
        const exportStream = exportGraphStream(store)[Symbol.asyncIterator]();
        try {
          const header = await exportStream.next();
          expect(header.value).toMatchObject({
            type: "header",
          });
          await expect(materializeGraph(store)).rejects.toMatchObject({
            details: {
              code: "SERIALIZED_GRAPH_MATERIALIZATION_CONFLICT",
              requested: "materialize-snapshot",
              heldBy: "export-snapshot",
            },
          });
        } finally {
          await exportStream.return?.();
        }
        await expect(materializeGraph(store)).resolves.toMatchObject({
          nodes: { Document: [], Topic: [] },
        });
      } finally {
        await close();
      }
    });

    it.runIf(context.serverLaneConcurrency)(
      "keeps a concurrent PostgreSQL commit out of later kind reads",
      async () => {
        const store = await context.createStore(graph);
        await expectConcurrentSnapshot(store.backend, store.backend);
      },
    );

    it.runIf(context.driver === "better-sqlite3")(
      "keeps a concurrent SQLite WAL commit out of later kind reads",
      async () => {
        const directory = await mkdtemp(
          path.join(tmpdir(), "typegraph-materialize-"),
        );
        const filePath = path.join(directory, "graph.db");
        const reader = createLocalSqliteBackend({ path: filePath });
        try {
          const writer = createLocalSqliteBackend({ path: filePath });
          try {
            await expectConcurrentSnapshot(reader.backend, writer.backend);
          } finally {
            await writer.backend.close();
          }
        } finally {
          await reader.backend.close();
          await rm(directory, { recursive: true, force: true });
        }
      },
    );
  });
}
