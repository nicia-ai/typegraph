/**
 * The scenarios of `IndexRowTooLargeError` (#1130), run on every PostgreSQL
 * driver whose error shape the classification reads: PGlite, node-postgres and
 * postgres-js. The failures are the server's own, never simulated.
 */
import { randomBytes } from "node:crypto";

import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  defineEdge,
  defineGraph,
  defineNode,
  type GraphBackend,
  searchable,
} from "../../../src";
import { IndexRowTooLargeError } from "../../../src/errors-entry";
import { defineEdgeIndex, defineNodeIndex } from "../../../src/indexes";
import { importGraph } from "../../../src/interchange";
import {
  createStoreWithSchema,
  type HookContext,
  type MaterializeIndexesResult,
} from "../../../src/store";

const Tag = defineNode("Tag", {
  schema: z.object({ body: z.string(), alias: z.string().optional() }),
});
const Article = defineNode("Article", {
  schema: z.object({ body: z.string() }),
});
const mentions = defineEdge("mentions", {
  schema: z.object({ note: z.string() }),
});
const cites = defineEdge("cites", { schema: z.object({ note: z.string() }) });

/** Over the B-tree's own limit: PostgreSQL names the index. */
const NAMED_LENGTH = 3500;
/** Over the limit of any index row: PostgreSQL names no index. */
const UNNAMED_LENGTH = 9000;

const LENGTHS = [
  { label: "the index is named", length: NAMED_LENGTH, named: true },
  { label: "no index is named", length: UNNAMED_LENGTH, named: false },
] as const;

/** Text PostgreSQL cannot compress below the limit. */
function longText(length: number): string {
  return randomBytes(length).toString("base64").slice(0, length);
}

type GraphOptions = Readonly<{
  id: string;
  /** Names the index on `Tag.body` instead of generating its name. */
  name?: string;
  /** Adds indexes no long `body` can be refused by. */
  withUnrelatedIndexes?: boolean;
  limited?: boolean;
  withEdgeIndex?: boolean;
}>;

function buildGraph(options: GraphOptions) {
  return defineGraph({
    id: options.id,
    nodes: { Tag: { type: Tag }, Article: { type: Article } },
    edges: {
      mentions: { type: mentions, from: [Article], to: [Tag] },
      cites: { type: cites, from: [Article], to: [Article] },
    },
    indexes: [
      defineNodeIndex(Tag, {
        fields: ["body"],
        ...(options.name === undefined ? {} : { name: options.name }),
        ...(options.limited === true ? { where: (w) => w.kind.eq("Tag") } : {}),
      }),
      ...(options.withUnrelatedIndexes === true ?
        [
          // Article has no such property, and the second index leaves it out.
          defineNodeIndex(Tag, { fields: ["alias"] }),
          defineNodeIndex(Tag, {
            fields: ["body"],
            name: "idx_tg_limited",
            where: (w) => w.kind.eq("Tag"),
          }),
          defineEdgeIndex(cites, { fields: ["note"] }),
        ]
      : []),
      ...(options.withEdgeIndex === true ?
        [defineEdgeIndex(mentions, { fields: ["note"] })]
      : []),
    ],
  });
}

async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("Expected the call to reject.");
}

async function rowTooLarge(
  promise: Promise<unknown>,
): Promise<IndexRowTooLargeError> {
  const error = await rejectionOf(promise);
  expect(error).toBeInstanceOf(IndexRowTooLargeError);
  return error as IndexRowTooLargeError;
}

type OpenBackend = () => Promise<
  Readonly<{
    backend: GraphBackend;
    runSql: (statement: string) => Promise<unknown>;
  }>
>;

async function materialize(
  store: Readonly<{
    materializeIndexes: () => Promise<MaterializeIndexesResult>;
  }>,
): Promise<MaterializeIndexesResult["results"]> {
  const { results } = await store.materializeIndexes();
  return results;
}

async function openMaterializedStore(
  openBackend: OpenBackend,
  options: GraphOptions,
  history = false,
  onError?: (ctx: HookContext, error: Error) => void,
) {
  const { backend, runSql } = await openBackend();
  const graph = buildGraph(options);
  const [store] = await createStoreWithSchema(graph, backend, {
    history,
    ...(onError === undefined ? {} : { hooks: { onError } }),
  });
  const results = await materialize(store);
  expect(results.map(({ status }) => status)).toEqual(
    results.map(() => "created"),
  );
  return { backend, graph, store, results, runSql };
}

/**
 * `openBackend` opens a backend on empty TypeGraph tables with no declared
 * index, and `runSql` runs one statement on its database. `hasTrigram` says
 * whether the server can install `pg_trgm`, which the PGlite lane does not load.
 */
export function registerIndexRowTooLargeSuite(
  driver: string,
  openBackend: OpenBackend,
  hasTrigram: boolean,
): void {
  describe(`${driver}: a value too long for a declared index`, () => {
    for (const { label, length, named } of LENGTHS) {
      it(`names the declaring kind when another kind is written and ${label}`, async () => {
        const { store, results } = await openMaterializedStore(openBackend, {
          id: "foreign",
          withUnrelatedIndexes: true,
        });
        const indexName = results[0]?.indexName;

        const error = await rowTooLarge(
          store.nodes.Article.create({ body: longText(length) }),
        );

        expect(error.code).toBe("INDEX_ROW_TOO_LARGE");
        expect(error.details).toEqual({
          operation: "write",
          ...(named ? { reportedIndex: indexName } : {}),
          indexes: [
            {
              physicalName: indexName,
              indexName,
              entity: "node",
              kind: "Tag",
              fields: ["/body"],
            },
          ],
          writtenKinds: ["Article"],
        });
        expect(error.message).toContain(`kind "Tag" (property "body")`);
        expect(error.message).toContain(`another kind ("Article")`);
        expect(error.message.includes("did not name the index")).toBe(!named);
        expect(error.suggestion).toContain(
          `where: (w) => w.kind.eq("Tag"), or remove it`,
        );
        expect(error.suggestion).toContain(
          `DROP INDEX CONCURRENTLY "${indexName}"`,
        );
        expect(error.suggestion).not.toContain("searchable()");
      });

      it(`says the value is too long when the declaring kind is written and ${label}`, async () => {
        const { store } = await openMaterializedStore(openBackend, {
          id: "own",
        });
        const error = await rowTooLarge(
          store.nodes.Tag.create({ body: longText(length) }),
        );
        expect(error.details.writtenKinds).toEqual(["Tag"]);
        expect(error.message).not.toContain("another kind");
        expect(error.suggestion).toContain("searchable()");
        expect(error.suggestion).toContain(`method: "trigram"`);
        expect(error.suggestion).not.toContain("w.kind.eq");
      });
    }

    for (const history of [false, true]) {
      it(`covers every write path with history: ${history}`, async () => {
        const { store } = await openMaterializedStore(
          openBackend,
          { id: "paths", withEdgeIndex: true },
          history,
        );
        const long = longText(NAMED_LENGTH);
        const article = await store.nodes.Article.create({ body: "a" });
        const other = await store.nodes.Article.create({ body: "b" });
        const edge = await store.edges.cites.create(article, other, {
          note: "c",
        });

        const nodeWrites: readonly (() => Promise<unknown>)[] = [
          () => store.nodes.Article.create({ body: long }),
          () => store.nodes.Article.update(article.id, { body: long }),
          () => store.nodes.Article.upsertById("new", { body: long }),
          () => store.nodes.Article.upsertById(article.id, { body: long }),
          () =>
            store.nodes.Article.bulkCreate([
              { props: { body: "x" } },
              { props: { body: long } },
            ]),
          () =>
            store.nodes.Article.bulkInsert([
              { props: { body: "x" } },
              { props: { body: long } },
            ]),
          () =>
            store.nodes.Article.bulkUpsertById([
              { id: article.id, props: { body: long } },
              { id: "bulk", props: { body: "x" } },
            ]),
          () =>
            store.nodes.Article.updateWhere({
              patch: { body: long },
              where: (a) => a.body.eq("a"),
            }),
          () =>
            store.transaction((tx) => tx.nodes.Article.create({ body: long })),
        ];
        for (const write of nodeWrites) {
          const error = await rowTooLarge(write());
          expect(error.details.indexes.map(({ kind }) => kind)).toEqual([
            "Tag",
          ]);
          expect(error.details.writtenKinds).toEqual(["Article"]);
        }

        const edgeWrites: readonly (() => Promise<unknown>)[] = [
          () => store.edges.cites.create(article, other, { note: long }),
          () => store.edges.cites.update(edge.id, { note: long }),
          () =>
            store.edges.cites.bulkCreate([
              { from: article, to: other, props: { note: "x" } },
              { from: article, to: other, props: { note: long } },
            ]),
          () =>
            store.edges.cites.getOrCreateByEndpoints(other, article, {
              note: long,
            }),
          () =>
            store.transaction((tx) =>
              tx.edges.cites.create(article, other, { note: long }),
            ),
        ];
        for (const write of edgeWrites) {
          const error = await rowTooLarge(write());
          expect(error.details.indexes).toMatchObject([
            { entity: "edge", kind: "mentions", fields: ["/note"] },
          ]);
          expect(error.details.writtenKinds).toEqual(["cites"]);
        }

        expect(await store.nodes.Article.count()).toBe(2);
        expect(await store.edges.cites.count()).toBe(1);
      });
    }

    it("covers an import", async () => {
      const { store } = await openMaterializedStore(openBackend, {
        id: "import",
      });
      const error = await rowTooLarge(
        importGraph(
          store,
          {
            formatVersion: "1.0",
            exportedAt: "2026-01-01T00:00:00.000Z",
            source: { type: "external" },
            nodes: [
              {
                kind: "Article",
                id: "a",
                properties: { body: longText(UNNAMED_LENGTH) },
              },
            ],
            edges: [],
          },
          { onConflict: "error" },
        ),
      );
      expect(error.details).toMatchObject({
        indexes: [{ kind: "Tag" }],
        writtenKinds: ["Article"],
      });
      expect(await store.nodes.Article.count()).toBe(0);
    });

    it("gives the operation hook the same error", async () => {
      const reported: Error[] = [];
      const { store } = await openMaterializedStore(
        openBackend,
        { id: "hook" },
        false,
        (_ctx, error) => reported.push(error),
      );
      const error = await rowTooLarge(
        store.nodes.Article.create({ body: longText(NAMED_LENGTH) }),
      );
      expect(reported).toEqual([error]);
      expect(reported[0]).toBe(error);
    });

    it("accepts the other kind's text once the index is limited and rebuilt", async () => {
      const { backend, results, runSql } = await openMaterializedStore(
        openBackend,
        { id: "remedy" },
      );
      const indexName = results[0]?.indexName;
      const body = longText(40_000);
      const [limited] = await createStoreWithSchema(
        buildGraph({ id: "remedy", limited: true }),
        backend,
      );

      // The declared name does not depend on `where`, so the changed
      // declaration meets the index that exists.
      const [changed] = await materialize(limited);
      expect(changed).toMatchObject({ indexName, status: "failed" });
      expect(changed?.error?.message).toContain("different signature");

      const error = await rowTooLarge(limited.nodes.Article.create({ body }));
      expect(error.suggestion).toContain("already leaves other kinds out");
      expect(error.suggestion).not.toContain("w.kind.eq");

      await runSql(`DROP INDEX CONCURRENTLY "${indexName}"`);
      const [rebuilt] = await materialize(limited);
      expect(rebuilt).toMatchObject({ indexName, status: "created" });
      const article = await limited.nodes.Article.create({ body });
      const stored = await limited.nodes.Article.getById(article.id);
      expect(stored?.body).toBe(body);
      const own = await rowTooLarge(limited.nodes.Tag.create({ body }));
      expect(own.suggestion).toContain("searchable()");
    });

    it("builds a limited index under a new name beside the old one", async () => {
      const { backend, results, runSql } = await openMaterializedStore(
        openBackend,
        { id: "beside" },
      );
      const body = longText(NAMED_LENGTH);
      const [store] = await createStoreWithSchema(
        buildGraph({ id: "beside", limited: true, name: "idx_tg_beside" }),
        backend,
      );
      expect(await materialize(store)).toMatchObject([
        { indexName: "idx_tg_beside", status: "created" },
      ]);

      const oldIndex = results[0]?.indexName;
      const error = await rowTooLarge(store.nodes.Article.create({ body }));
      expect(error.details).toMatchObject({
        reportedIndex: oldIndex,
        indexes: [],
      });
      await runSql(`DROP INDEX CONCURRENTLY "${oldIndex}"`);
      await store.nodes.Article.create({ body });
    });

    it("reports a build over another kind's long text with the same remedy", async () => {
      const { backend } = await openBackend();
      const body = longText(UNNAMED_LENGTH);
      const [store] = await createStoreWithSchema(
        buildGraph({ id: "build" }),
        backend,
      );
      await store.nodes.Article.create({ body });

      const [failed] = await materialize(store);
      expect(failed?.status).toBe("failed");
      expect(failed?.error).toBeInstanceOf(IndexRowTooLargeError);
      const error = failed?.error as IndexRowTooLargeError;
      expect(error.details).toMatchObject({
        operation: "build",
        reportedIndex: failed?.indexName,
        indexes: [{ kind: "Tag", fields: ["/body"] }],
        writtenKinds: [],
      });
      expect(error.suggestion).toContain(`where: (w) => w.kind.eq("Tag")`);

      // A failed build leaves nothing to drop: writes still pass, and the
      // limited declaration builds at once.
      await store.nodes.Article.create({ body });
      const [limited] = await createStoreWithSchema(
        buildGraph({ id: "build", limited: true }),
        backend,
      );
      const [built] = await materialize(limited);
      expect(built?.status).toBe("created");

      await limited.nodes.Article.create({ body });
    });

    it("names an index that another graph declares", async () => {
      const { backend, results } = await openMaterializedStore(openBackend, {
        id: "declares",
      });
      const [store] = await createStoreWithSchema(
        defineGraph({
          id: "declares-nothing",
          nodes: { Article: { type: Article } },
          edges: {},
        }),
        backend,
      );
      const error = await rowTooLarge(
        store.nodes.Article.create({ body: longText(NAMED_LENGTH) }),
      );
      expect(error.details).toEqual({
        operation: "write",
        reportedIndex: results[0]?.indexName,
        indexes: [],
        writtenKinds: ["Article"],
      });
      expect(error.message).toContain("does not declare that index");
    });

    it("leaves a refusal by TypeGraph's own primary key as it is", async () => {
      const { store } = await openMaterializedStore(openBackend, {
        id: "primary-key",
      });
      const error = await rejectionOf(
        store.nodes.Article.create(
          { body: "short" },
          { id: longText(NAMED_LENGTH) },
        ),
      );
      expect(error).not.toBeInstanceOf(IndexRowTooLargeError);
    });

    it("accepts long text under the indexes the error recommends", async () => {
      const { backend } = await openBackend();
      const Page = defineNode("Page", {
        schema: z.object({ body: searchable(), title: z.string() }),
      });
      const [store] = await createStoreWithSchema(
        defineGraph({
          id: "alternatives",
          nodes: { Page: { type: Page } },
          edges: {},
          indexes:
            hasTrigram ?
              [defineNodeIndex(Page, { fields: ["title"], method: "trigram" })]
            : [],
        }),
        backend,
      );
      const results = await materialize(store);
      expect(results.map(({ status }) => status)).toEqual(
        hasTrigram ? ["created"] : [],
      );
      const text = longText(40_000);
      const page = await store.nodes.Page.create({ body: text, title: text });
      const stored = await store.nodes.Page.getById(page.id);
      expect(stored?.title).toBe(text);
    });
  });
}
