/**
 * Cursor pagination of full-text, vector and hybrid queries: `paginate()`,
 * `page()` (alone and in `store.batchOnce()`) and `stream()` visit every row
 * `execute()` selects exactly once, in `execute()`'s order, forward and
 * backward, with and without the caller's `orderBy()`.
 *
 * A search orders by relevance first, so the keyset leads with the relevance
 * keys, compares them exactly as the database returned them, and positions
 * the completed match rather than the candidates the search ranks.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  ConfigurationError,
  createStore,
  defineEdge,
  defineGraph,
  defineNode,
  embedding,
  expr,
  inSubquery,
  searchable,
  subClassOf,
  ValidationError,
} from "../../../src";
import { deriveBackend } from "../../../src/backend/derive-backend";
import type { GraphBackend } from "../../../src/backend/types";
import {
  CompilerInvariantError,
  UnsupportedBackendCapabilityError,
} from "../../../src/errors";
import type { HybridFusionOptions } from "../../../src/query/ast";
import {
  oneStatementBatchExactDoubleColumn,
  oneStatementBatchOrderColumn,
  readOneStatementBatchKey,
} from "../../../src/query/builder/one-statement-batch";
import type { PaginatedResult } from "../../../src/query/builder/types";
import {
  cursorCarriesFieldKeyExactly,
  SEARCH_CURSOR_MISMATCH,
  searchCursorFingerprint,
} from "../../../src/query/cursor";
import { getDialect } from "../../../src/query/dialect";
import { fieldRef } from "../../../src/query/predicates";
import { sql } from "../../../src/query/sql-fragment";
import {
  asCompiledRowsSql,
  type CompiledRowsSql,
} from "../../../src/query/sql-intent";
import type { Store } from "../../../src/store/store";
import { requireDefined } from "../../../src/utils/presence";
import { expectObservation } from "../../helpers/known-defect";
import { propertyRuns } from "../../property/run-budget";
import { type IntegrationStore, integrationTestGraph } from "./fixtures";
import type { IntegrationTestContext } from "./test-context";

/** A store the search helpers read through: the lane's, or one over a derived backend. */
type SearchStore = Store<typeof integrationTestGraph>;

function directSearchPage(store: SearchStore, options: SearchOptions) {
  return searchArticles(store, options)
    .select((row) => ({ id: row.a.id }))
    .page({ first: 1 });
}

function nestedSearchPage(store: SearchStore, options: SearchOptions) {
  const approximate = options.approximate === true;
  return store
    .query()
    .from("Article", "a")
    .where((expressions) =>
      expressions.$exists((subquery, outer) =>
        subquery
          .from("Article", "x")
          .whereNode("x", (node) =>
            options.kind === "fulltext" ?
              node.$fulltext.matches("climate", 3)
            : node.embedding.similarTo(QUERY_VECTOR, 3, nearest(approximate)),
          )
          .whereNode("x", (_node, inner) => expr.eq(inner.x.id, outer.a.id))
          .project((inner) => ({ id: inner.x.id })),
      ),
    )
    .orderBy("a", "id", "asc")
    .select((row) => ({ id: row.a.id }))
    .page({ first: 1 });
}

/**
 * Two searchable, embedded kinds, one a subclass of the other, for a search
 * whose alias spans both. The subclass's kind sorts first.
 */
const SearchMedia = defineNode("SpMedia", {
  schema: z.object({
    title: searchable({ language: "english" }),
    embedding: embedding(4),
  }),
});
const SearchClip = defineNode("SpClip", {
  schema: z.object({
    title: searchable({ language: "english" }),
    embedding: embedding(4),
  }),
});
/**
 * A searchable kind with a numeric field an `orderBy()` can break relevance
 * ties with.
 */
const SearchScored = defineNode("SpScored", {
  schema: z.object({
    title: searchable({ language: "english" }),
    embedding: embedding(4),
    weight: z.number(),
  }),
});
const scoredSearchGraph = defineGraph({
  id: "search_pagination_scored",
  nodes: { SpScored: { type: SearchScored } },
  edges: {},
});

/**
 * A searchable, embedded kind linked to itself, for a hybrid search whose
 * full-text leg ranks the start alias and whose vector leg ranks the
 * traversal's target.
 */
const SearchLinked = defineNode("SpLinked", {
  schema: z.object({
    title: searchable({ language: "english" }),
    embedding: embedding(4),
  }),
});
const searchLink = defineEdge("spLink", { schema: z.object({}) });
const linkedSearchGraph = defineGraph({
  id: "search_pagination_linked",
  nodes: { SpLinked: { type: SearchLinked } },
  edges: {
    spLink: { type: searchLink, from: [SearchLinked], to: [SearchLinked] },
  },
});

/**
 * A searchable kind whose sort field holds a string or a number: to the
 * database its value is neither text nor a number, so every read of it must
 * agree on one SQL value.
 */
const SearchMixed = defineNode("SpMixed", {
  schema: z.object({
    title: searchable({ language: "english" }),
    rank: z.union([z.string(), z.number()]),
  }),
});
const mixedSearchGraph = defineGraph({
  id: "search_pagination_mixed",
  nodes: { SpMixed: { type: SearchMixed } },
  edges: {},
});

/**
 * {@link SearchMixed} with a field each property run filters its own rows by.
 */
const SearchAdjacent = defineNode("SpAdjacent", {
  schema: z.object({
    title: searchable({ language: "english" }),
    run: z.string(),
    rank: z.union([z.string(), z.number()]),
  }),
});
const adjacentSearchGraph = defineGraph({
  id: "search_pagination_adjacent",
  nodes: { SpAdjacent: { type: SearchAdjacent } },
  edges: {},
});

/** The double adjacent to `double` toward `direction` (`Math.nextUp` / `nextDown`). */
function adjacentDouble(double: number, direction: 1 | -1): number {
  if (double === 0) return direction * Number.MIN_VALUE;
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, double);
  const bits = view.getBigInt64(0);
  // A double's bits order its magnitude, so a step away from zero adds one.
  const awayFromZero = double > 0 === direction > 0;
  view.setBigInt64(0, awayFromZero ? bits + 1n : bits - 1n);
  return view.getFloat64(0);
}

/**
 * Doubles 15 significant digits render alike: a key that reached a cursor
 * through such text puts two rows at one position.
 */
const NEARLY_EQUAL_WEIGHTS = [0.29999999999999993, 0.3, 0.30000000000000004];

const polymorphicSearchGraph = defineGraph({
  id: "search_pagination_polymorphic",
  nodes: { SpMedia: { type: SearchMedia }, SpClip: { type: SearchClip } },
  edges: {},
  ontology: [subClassOf(SearchClip, SearchMedia)],
});

type SearchKind = "fulltext" | "vector" | "hybrid";
const SEARCH_KINDS: readonly SearchKind[] = ["fulltext", "vector", "hybrid"];

const QUERY_VECTOR = [1, 0, 0, 0];

/** A unit vector at `angle` radians from {@link QUERY_VECTOR}. */
function embeddingAt(angle: number): number[] {
  return [Math.cos(angle), Math.sin(angle), 0, 0];
}

/**
 * Five articles, most relevant first on every leg: the text repeats "climate"
 * less often and grows longer, the embedding turns further from
 * {@link QUERY_VECTOR}. `category` runs the other way, so an `orderBy()` on it
 * disagrees with relevance everywhere.
 */
const RANKED_ARTICLES = [
  ["r1", "climate climate climate climate climate", "e", 0],
  ["r2", "climate climate climate climate report", "d", 0.3],
  ["r3", "climate climate climate and a longer report text", "c", 0.6],
  [
    "r4",
    "climate climate and an even longer report text about stuff",
    "b",
    0.9,
  ],
  [
    "r5",
    "climate and a very long digression about shipping lanes harvest yields budgets",
    "a",
    1.2,
  ],
] as const;

async function seedRanked(store: IntegrationStore): Promise<void> {
  for (const [id, title, category, angle] of RANKED_ARTICLES) {
    await store.nodes.Article.create(
      {
        title,
        body: "notes",
        category,
        published: true,
        embedding: embeddingAt(angle),
      },
      { id },
    );
  }
}

function capabilitiesOf(kind: SearchKind): readonly ("fulltext" | "vector")[] {
  switch (kind) {
    case "fulltext": {
      return ["fulltext"];
    }
    case "vector": {
      return ["vector"];
    }
    case "hybrid": {
      return ["fulltext", "vector"];
    }
  }
}

function storeWith(
  context: IntegrationTestContext,
  ctx: { skip: () => void },
  kind: SearchKind,
): IntegrationStore {
  const store = context.getStore();
  for (const capability of capabilitiesOf(kind)) {
    if (store.backend.capabilities[capability]?.supported !== true) ctx.skip();
  }
  return store;
}

type SearchOptions = Readonly<{
  kind: SearchKind;
  k?: number;
  text?: string;
  approximate?: boolean;
  category?: string;
}>;

function searchArticles(store: SearchStore, options: SearchOptions) {
  const k = options.k ?? 10;
  const text = options.text ?? "climate";
  const vectorOptions =
    options.approximate === true ? { approximate: true } : {};
  const query = store
    .query()
    .from("Article", "a")
    .whereNode("a", (a) => {
      switch (options.kind) {
        case "fulltext": {
          return a.$fulltext.matches(text, k);
        }
        case "vector": {
          return a.embedding.similarTo(QUERY_VECTOR, k, vectorOptions);
        }
        case "hybrid": {
          return a.$fulltext
            .matches(text, k)
            .and(a.embedding.similarTo(QUERY_VECTOR, k, vectorOptions));
        }
      }
    });
  const { category } = options;
  return category === undefined ? query : (
      query.whereNode("a", (a) => a.category.eq(category))
    );
}

type Ordering = "relevance" | "category asc" | "category desc";
const ORDERINGS: readonly Ordering[] = [
  "relevance",
  "category asc",
  "category desc",
];

function orderedSearch(
  store: SearchStore,
  options: SearchOptions,
  ordering: Ordering,
) {
  const query = searchArticles(store, options);
  const ordered =
    ordering === "relevance" ? query
    : ordering === "category asc" ? query.orderBy("a", "category", "asc")
    : query.orderBy("a", "category", "desc");
  return ordered.select((ctx) => ({ id: ctx.a.id }));
}

type SearchQuery = ReturnType<typeof orderedSearch>;
type Row = Readonly<{ id: string }>;
type Terminal = "paginate" | "page" | "batchOnce" | "stream";
const TERMINALS: readonly Terminal[] = [
  "paginate",
  "page",
  "batchOnce",
  "stream",
];

type PageOptions = Readonly<{
  first?: number;
  last?: number;
  after?: string;
  before?: string;
}>;

async function readPage(
  store: SearchStore,
  query: () => SearchQuery,
  terminal: Exclude<Terminal, "stream">,
  options: PageOptions,
): Promise<PaginatedResult<Row>> {
  switch (terminal) {
    case "paginate": {
      return query().paginate(options);
    }
    case "page": {
      return query().page(options).execute();
    }
    case "batchOnce": {
      const [page] = await store.batchOnce(
        () => [query().page(options)] as const,
      );
      return page;
    }
  }
}

/** The guard on every walk: a broken cursor must fail, not loop. */
const MAX_PAGES = 50;

/**
 * Walks `query` to its end through `terminal`, `pageSize` rows a page,
 * forward (`first`/`after`) or backward (`last`/`before`, the pages then
 * reassembled in reading order), and returns the ids in the order read.
 */
async function walk(
  store: SearchStore,
  query: () => SearchQuery,
  terminal: Terminal,
  direction: "forward" | "backward",
  pageSize: number,
): Promise<readonly string[]> {
  if (terminal === "stream") {
    const streamed: string[] = [];
    for await (const row of query().stream({ batchSize: pageSize })) {
      streamed.push(row.id);
      if (streamed.length > MAX_PAGES * pageSize) break;
    }
    return streamed;
  }
  const pages: (readonly string[])[] = [];
  let cursor: string | undefined;
  for (let guard = 0; guard < MAX_PAGES; guard += 1) {
    const options: PageOptions =
      direction === "forward" ?
        { first: pageSize, ...(cursor === undefined ? {} : { after: cursor }) }
      : { last: pageSize, ...(cursor === undefined ? {} : { before: cursor }) };
    const page = await readPage(store, query, terminal, options);
    pages.push(page.data.map((row) => row.id));
    const more = direction === "forward" ? page.hasNextPage : page.hasPrevPage;
    cursor = direction === "forward" ? page.nextCursor : page.prevCursor;
    if (!more || cursor === undefined) break;
  }
  return direction === "forward" ? pages.flat() : pages.toReversed().flat();
}

/**
 * On PostgreSQL, gives the node-id columns the search cuts read (the
 * full-text table's and the vector strategy's table for `Article.embedding`)
 * the ICU `unicode` collation, which orders `a` before `B`, and returns
 * the restore; `undefined` on SQLite, whose text is byte-ordered by
 * definition, or where the engine has no such collation.
 */
async function linguisticSearchNodeIds(
  store: IntegrationStore,
): Promise<(() => Promise<void>) | undefined> {
  const { backend } = store;
  if (backend.dialect !== "postgres") return undefined;
  const executeDdl = backend.executeDdl;
  const fulltextTable = backend.tableNames?.fulltext;
  const vectorTable = backend.vectorStrategy?.tableName(
    integrationTestGraph.id,
    "Article",
    "embedding",
  );
  if (executeDdl === undefined || fulltextTable === undefined) return undefined;
  const [probe] = await backend.execute<{ linguistic: unknown }>(
    asCompiledRowsSql(
      sql.raw(
        `SELECT CASE WHEN 'a' COLLATE "unicode" < 'B' COLLATE "unicode" THEN 1 ELSE 0 END AS linguistic`,
      ),
    ),
  );
  if (Number(probe?.linguistic) !== 1) return undefined;
  const tables = [
    fulltextTable,
    ...(vectorTable === undefined ? [] : [vectorTable]),
  ];
  const alter = async (collation: string) => {
    for (const table of tables)
      await executeDdl(
        `ALTER TABLE "${table}" ALTER COLUMN node_id TYPE text COLLATE ${collation}`,
      );
  };
  await alter(`"unicode"`);
  return () => alter(`"default"`);
}

/**
 * The text a cursor carries for a double relevance key of the value
 * `double`, rendered by the dialect's own `relevanceCursorKey` in SQL.
 */
async function renderedRelevanceKey(
  store: IntegrationStore,
  double: number,
): Promise<string> {
  const { relevanceCursorKey } = getDialect(store.backend.dialect);
  const source = "vector_distance" as const;
  const [row] = await store.backend.execute<{ key_text: unknown }>(
    asCompiledRowsSql(
      sql`SELECT ${relevanceCursorKey.select(relevanceCursorKey.value(sql`${double}`, source), source)} AS key_text`,
    ),
  );
  const text = row?.key_text;
  if (typeof text !== "string")
    throw new Error(`The dialect rendered no key text for ${double}`);
  return text;
}

/** A refusal as a test compares it: the class name of an invariant refusal. */
function invariantRefusal(error: unknown): unknown {
  return error instanceof CompilerInvariantError ?
      "CompilerInvariantError"
    : error;
}

/** The class name of a failure, or of the driver error a query wraps. */
function failureName(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const { cause } = error;
  return cause instanceof Error ?
      `${error.name}: ${cause.name}: ${cause.message}`
    : `${error.name}: ${error.message}`;
}

/** The `similarTo()` options of an approximate or an exact search. */
function nearest(approximate: boolean): Readonly<{ approximate?: true }> {
  return approximate ? { approximate: true } : {};
}

/**
 * The ids a forward walk of `query` reads one row a page, through `paginate`,
 * failing the walk past `MAX_PAGES` pages.
 */
async function walkOneByOne(
  query: () => Readonly<{
    paginate: (
      options: PageOptions,
    ) => Promise<PaginatedResult<Readonly<{ id: string }>>>;
  }>,
): Promise<readonly string[]> {
  const ids: string[] = [];
  let cursor: string | undefined;
  for (let guard = 0; guard < MAX_PAGES; guard += 1) {
    const page = await query().paginate({
      first: 1,
      ...(cursor === undefined ? {} : { after: cursor }),
    });
    ids.push(...page.data.map((row) => row.id));
    if (!page.hasNextPage) return ids;
    cursor = page.nextCursor;
  }
  throw new Error(`The walk did not end within ${MAX_PAGES} pages`);
}

async function executedIds(query: SearchQuery): Promise<readonly string[]> {
  const rows = await query.execute();
  return rows.map((row) => row.id);
}

/** The JSON a cursor encodes. */
function decodeCursorJson(cursor: string): Record<string, unknown> {
  const base64 = cursor.replaceAll("-", "+").replaceAll("_", "/");
  return JSON.parse(
    atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, "=")),
  ) as Record<string, unknown>;
}

/**
 * Encodes cursor JSON as the library does: a UTF-16 code unit above U+00FF
 * as its JSON escape (a lone surrogate is one already), then base64.
 */
function encodeCursorJson(json: unknown): string {
  const escaped = JSON.stringify(json).replaceAll(
    /[\u0100-\uFFFF]/g,
    (unit) =>
      String.raw`\u${(unit.codePointAt(0) ?? 0).toString(16).padStart(4, "0")}`,
  );
  return btoa(escaped)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

/** A refusal to page an approximate search, as `refused: <reason>`; any other failure is thrown. */
function repeatabilityRefusal(error: unknown): string {
  if (
    error instanceof UnsupportedBackendCapabilityError &&
    error.details["capability"] === "vector.repeatableApproximateSearch"
  )
    return `refused: ${String(error.details["reason"])}`;
  throw error;
}

async function expectApproximatePagingRefusal(
  query: () => SearchQuery,
  reason: string,
): Promise<void> {
  const reads: readonly (() => Promise<unknown>)[] = [
    () => query().paginate({ first: 2 }),
    () => query().page({ last: 2 }).execute(),
    () => query().stream({ batchSize: 2 })[Symbol.asyncIterator]().next(),
  ];
  for (const read of reads) {
    const error = await Promise.resolve()
      .then(read)
      .then(
        () => "resolved without a refusal",
        (error_: unknown) => error_,
      );
    expect(error).toBeInstanceOf(UnsupportedBackendCapabilityError);
    expect((error as UnsupportedBackendCapabilityError).details).toEqual(
      expect.objectContaining({
        capability: "vector.repeatableApproximateSearch",
        reason,
      }),
    );
  }
}

/**
 * The ids `read` pages, or {@link SEARCH_CURSOR_MISMATCH} when it refuses the
 * cursor with that code; any other failure is thrown.
 */
async function readOrRefusal(
  read: () => Promise<PaginatedResult<Row>>,
): Promise<readonly string[] | typeof SEARCH_CURSOR_MISMATCH> {
  try {
    const page = await read();
    return page.data.map((row) => row.id);
  } catch (error) {
    if (
      error instanceof ValidationError &&
      error.details.issues.some(
        (issue) =>
          (issue as Readonly<{ code?: string }>).code ===
          SEARCH_CURSOR_MISMATCH,
      )
    )
      return SEARCH_CURSOR_MISMATCH;
    throw error;
  }
}

async function expectSearchCursorRefusal(
  read: () => Promise<unknown>,
): Promise<void> {
  const error = await Promise.resolve()
    .then(read)
    .then(
      () => "resolved without a refusal",
      (error_: unknown) => error_,
    );
  expect(error).toBeInstanceOf(ValidationError);
  expect((error as ValidationError).details.issues).toEqual([
    expect.objectContaining({ path: "cursor", code: SEARCH_CURSOR_MISMATCH }),
  ]);
}

type MixedStore = Store<typeof mixedSearchGraph>;

/**
 * Seeds one `SpMixed` row per rank (ids `m0`, `m1`, …), all tied on
 * relevance, and walks them one row a page, ordered by the rank in both
 * directions, as a full-text search and as a plain query, selecting the id
 * alone and the whole node.
 */
async function walkMixedRanks(
  store: MixedStore,
  ranks: readonly (string | number)[],
) {
  for (const [index, rank] of ranks.entries()) {
    await store.nodes.SpMixed.create(
      { title: "climate report", rank },
      { id: `m${index}` },
    );
  }
  const outcomes = [];
  for (const search of [true, false]) {
    for (const selection of ["id", "node"] as const) {
      for (const direction of ["asc", "desc"] as const) {
        const query = () => {
          const from = store.query().from("SpMixed", "m");
          const searched =
            search ?
              from.whereNode("m", (m) => m.$fulltext.matches("climate", 10))
            : from;
          return searched
            .orderBy("m", "rank", direction)
            .select((row) =>
              selection === "id" ?
                { id: row.m.id }
              : { id: row.m.id, node: row.m },
            );
        };
        // The walk reads rows by id alone, whatever else they hold.
        const walked = query as unknown as () => SearchQuery;
        const searchStore = store as unknown as SearchStore;
        const executed = await executedIds(walked());
        outcomes.push({
          search,
          selection,
          direction,
          executed,
          forward: await walk(searchStore, walked, "paginate", "forward", 1),
          backward: await walk(searchStore, walked, "page", "backward", 1),
          batched: await walk(searchStore, walked, "batchOnce", "forward", 1),
          stream: await walk(searchStore, walked, "stream", "forward", 1),
        });
      }
    }
  }
  return outcomes;
}

/**
 * `backend`, which answers every read with the rows of the last one it ran
 * while `replaying` holds: through either member a read is sent by, since a
 * plain page runs compiled text and a search its compiled statement.
 */
function replayingBackend(
  backend: GraphBackend,
  replaying: () => boolean,
): GraphBackend {
  let lastRows: readonly unknown[] = [];
  async function replay<T>(
    read: () => Promise<readonly T[]>,
  ): Promise<readonly T[]> {
    if (!replaying()) lastRows = await read();
    return lastRows as readonly T[];
  }
  const { executeRaw } = backend;
  return deriveBackend(backend, {
    execute: <T>(query: CompiledRowsSql) =>
      replay(() => backend.execute<T>(query)),
    ...(executeRaw === undefined ?
      {}
    : {
        executeRaw: <T>(text: string, params: readonly unknown[]) =>
          replay(() => executeRaw<T>(text, params)),
      }),
  });
}

export function registerSearchPaginationIntegrationTests(
  context: IntegrationTestContext,
): void {
  describe("Cursor pagination of a full-text, vector or hybrid query", () => {
    for (const kind of SEARCH_KINDS) {
      for (const ordering of ORDERINGS) {
        it(`${kind}, ordered by ${ordering}: every terminal and direction reads execute()'s rows once, in order`, async (ctx) => {
          const store = storeWith(context, ctx, kind);
          await seedRanked(store);
          const query = () => orderedSearch(store, { kind }, ordering);
          const executed = await executedIds(query());
          expect(executed).toHaveLength(RANKED_ARTICLES.length);

          const walks: Record<string, readonly string[]> = {};
          for (const terminal of TERMINALS) {
            for (const direction of ["forward", "backward"] as const) {
              if (terminal === "stream" && direction === "backward") continue;
              walks[`${terminal} ${direction}`] = await walk(
                store,
                query,
                terminal,
                direction,
                2,
              );
            }
          }
          expect(walks).toEqual(
            Object.fromEntries(
              Object.keys(walks).map((name) => [name, executed]),
            ),
          );
        });
      }
    }

    for (const kind of SEARCH_KINDS) {
      it(`${kind}: rows tied on every relevance key come in row-identity order on execute() and every page`, async (ctx) => {
        const store = storeWith(context, ctx, kind);
        // Identical text and embedding: every relevance key ties. The ids are
        // created out of order so insertion order cannot pass for id order.
        for (const id of ["t3", "t1", "t5", "t2", "t4"]) {
          await store.nodes.Article.create(
            {
              title: "climate report",
              body: "notes",
              category: "same",
              published: true,
              embedding: embeddingAt(0.4),
            },
            { id },
          );
        }
        const query = () => orderedSearch(store, { kind }, "relevance");
        const executed = await executedIds(query());
        expect(executed).toEqual(["t1", "t2", "t3", "t4", "t5"]);
        for (const pageSize of [1, 2, 3]) {
          expect({
            pageSize,
            forward: await walk(store, query, "paginate", "forward", pageSize),
            backward: await walk(
              store,
              query,
              "paginate",
              "backward",
              pageSize,
            ),
            batched: await walk(store, query, "batchOnce", "forward", pageSize),
          }).toEqual({
            pageSize,
            forward: executed,
            backward: executed,
            batched: executed,
          });
        }
      });
    }

    for (const kind of SEARCH_KINDS) {
      it(`${kind}: rows tied on every relevance key whose ids read as numbers or infinities page once each`, async (ctx) => {
        const store = storeWith(context, ctx, kind);
        // Text a number parser (or SQLite's literal reader) takes for a
        // number or an infinity. The hybrid node-id tiebreak is text and
        // must be compared as text, not as the numeric relevance keys are.
        const ids = ["Inf", "-Inf", "NaN", "9e999", "0", "1e3"];
        for (const id of ids) {
          await store.nodes.Article.create(
            {
              title: "climate report",
              body: "notes",
              category: "same",
              published: true,
              embedding: embeddingAt(0.4),
            },
            { id },
          );
        }
        const query = () => orderedSearch(store, { kind }, "relevance");
        const executed = await executedIds(query());
        expect(executed.toSorted()).toEqual(ids.toSorted());
        for (const pageSize of [1, 2]) {
          expect({
            pageSize,
            forward: await walk(store, query, "paginate", "forward", pageSize),
            backward: await walk(
              store,
              query,
              "paginate",
              "backward",
              pageSize,
            ),
            batched: await walk(store, query, "batchOnce", "forward", pageSize),
            streamed: await walk(store, query, "stream", "forward", pageSize),
          }).toEqual({
            pageSize,
            forward: executed,
            backward: executed,
            batched: executed,
            streamed: executed,
          });
        }
      });
    }

    for (const kind of SEARCH_KINDS) {
      it(`${kind}: a page boundary between near-tied scores compares the key exactly as the database returned it`, async (ctx) => {
        const store = storeWith(context, ctx, kind);
        // Angles a few float32 steps apart give distances that differ only
        // in their last digits, and pairs of each give exact ties. A key that
        // lost any bits on its way through the cursor (a decimal shortened
        // to 15 digits, a float parsed and printed again) moves the boundary:
        // the boundary row comes back, or its tied neighbour is skipped.
        const angles = [0.7, 0.7, 0.7000001, 0.7000002, 0.7000002, 0.7];
        // The full-text ranks are near-tied the same way: "climate" and
        // "report" sit 300, 301 or 302 words apart, which moves both a BM25
        // rank (document length) and `ts_rank_cd` (cover length) by a
        // fraction of a percent, and repeats each spacing.
        const spacings = [300, 300, 301, 302, 302, 300];
        for (const [index, angle] of angles.entries()) {
          await store.nodes.Article.create(
            {
              title: `climate ${"pad ".repeat(spacings[index] ?? 0)}report`,
              body: "notes",
              category: "near",
              published: true,
              embedding: embeddingAt(angle),
            },
            { id: `n${index}` },
          );
        }
        const query = () =>
          orderedSearch(store, { kind, text: "climate report" }, "relevance");
        const executed = await executedIds(query());
        expect(executed).toHaveLength(angles.length);
        // Three distinct ranks, each tie broken by id: the ranks differ.
        expect({ kind, executed }).toEqual({
          kind,
          executed:
            kind === "fulltext" ?
              ["n0", "n1", "n5", "n2", "n3", "n4"]
            : executed,
        });
        expect({
          forward: await walk(store, query, "paginate", "forward", 1),
          backward: await walk(store, query, "paginate", "backward", 1),
          page: await walk(store, query, "page", "forward", 1),
          batched: await walk(store, query, "batchOnce", "backward", 1),
          stream: await walk(store, query, "stream", "forward", 1),
        }).toEqual({
          forward: executed,
          backward: executed,
          page: executed,
          batched: executed,
          stream: executed,
        });
      });
    }

    for (const kind of SEARCH_KINDS) {
      it(`${kind}: pages read the candidates execute() selects within k and never page past them`, async (ctx) => {
        const store = storeWith(context, ctx, kind);
        await seedRanked(store);
        // k = 3 keeps the three most relevant of five matches. A page whose
        // cursor filtered the candidates before the top k was taken would
        // rank the remaining two in and return them.
        const query = () =>
          orderedSearch(store, { kind, k: 3 }, "category asc");
        const executed = await executedIds(query());
        expect(executed.toSorted()).toEqual(["r1", "r2", "r3"]);
        expect({
          forward: await walk(store, query, "paginate", "forward", 1),
          backward: await walk(store, query, "paginate", "backward", 2),
          batched: await walk(store, query, "batchOnce", "forward", 2),
          stream: await walk(store, query, "stream", "forward", 2),
        }).toEqual({
          forward: executed,
          backward: executed,
          batched: executed,
          stream: executed,
        });
      });
    }

    for (const kind of SEARCH_KINDS) {
      it(`${kind}: a query selecting whole nodes pages them the same way`, async (ctx) => {
        const store = storeWith(context, ctx, kind);
        await seedRanked(store);
        // Selecting the node defeats the selective-field read, so the page
        // runs through the full-row statement and its cursor path.
        const query = () =>
          searchArticles(store, { kind })
            .orderBy("a", "category", "asc")
            .select((row) => row.a);
        const nodes = await query().execute();
        const executed = nodes.map((node) => node.id);
        const read = async (direction: "forward" | "backward") => {
          const pages: (readonly string[])[] = [];
          let cursor: string | undefined;
          for (let guard = 0; guard < MAX_PAGES; guard += 1) {
            const page = await query().paginate(
              direction === "forward" ?
                { first: 2, ...(cursor === undefined ? {} : { after: cursor }) }
              : {
                  last: 2,
                  ...(cursor === undefined ? {} : { before: cursor }),
                },
            );
            pages.push(page.data.map((node) => node.id));
            const more =
              direction === "forward" ? page.hasNextPage : page.hasPrevPage;
            cursor =
              direction === "forward" ? page.nextCursor : page.prevCursor;
            if (!more || cursor === undefined) break;
          }
          return direction === "forward" ?
              pages.flat()
            : pages.toReversed().flat();
        };
        expect({
          forward: await read("forward"),
          backward: await read("backward"),
        }).toEqual({ forward: executed, backward: executed });
      });
    }

    it("an approximate vector search pages exactly the candidates its execute() returns, under-filled or not, or is refused where the engine cannot repeat it", async (ctx) => {
      const store = storeWith(context, ctx, "vector");
      await seedRanked(store);
      for (let index = 0; index < 12; index += 1) {
        await store.nodes.Article.create({
          title: "filler",
          body: "notes",
          category: "filler",
          published: true,
          embedding: embeddingAt(0.05 * index),
        });
      }
      // The category filter leaves r2 (d), r3 (c) and r4 (b) of 17 rows, and
      // k = 2 keeps the two nearest, r2 and r3, read in descending category.
      // An engine whose filtered approximate search does not guarantee a
      // full page (`filteredApproximateSearch.guaranteesFullPage`) may
      // return fewer than k; pagination reads whatever execute() selects,
      // never more. Each page after the first resumes a cursor under the
      // filter, and the cursor must position the completed match, never
      // narrow the candidates the filtered search ranks: a page whose search
      // ranked only the categories at or below its cursor's would read r4.
      const query = () =>
        searchArticles(store, { kind: "vector", k: 2, approximate: true })
          .whereNode("a", (a) => a.category.in(["b", "c", "d"]))
          .orderBy("a", "category", "desc")
          .select((row) => ({ id: row.a.id }));
      const repeatability =
        store.backend.capabilities.vector?.repeatableApproximateSearch;
      if (repeatability?.repeatable === false) {
        // An engine whose approximate search changes from run to run cannot
        // page it: each page would rank another candidate set.
        await expectApproximatePagingRefusal(query, repeatability.reason);
        return;
      }
      const executed = await executedIds(query());
      expect(executed.length).toBeLessThanOrEqual(2);
      const guaranteesFullPage =
        store.backend.capabilities.vector?.filteredApproximateSearch
          .guaranteesFullPage === true;
      expect(executed).toEqual(guaranteesFullPage ? ["r2", "r3"] : executed);
      // One row a page, so the walk resumes a filtered cursor.
      expect(executed.length).toBeGreaterThan(1);
      expect({
        forward: await walk(store, query, "paginate", "forward", 1),
        backward: await walk(store, query, "paginate", "backward", 1),
        batched: await walk(store, query, "batchOnce", "forward", 1),
        stream: await walk(store, query, "stream", "forward", 1),
      }).toEqual({
        forward: executed,
        backward: executed,
        batched: executed,
        stream: executed,
      });

      const wide = () =>
        searchArticles(store, { kind: "vector", k: 4, approximate: true })
          .orderBy("a", "category", "desc")
          .select((row) => ({ id: row.a.id }));
      const wideExecuted = await executedIds(wide());
      expect(wideExecuted.length).toBeLessThanOrEqual(4);
      expect({
        forward: await walk(store, wide, "paginate", "forward", 3),
        backward: await walk(store, wide, "paginate", "backward", 3),
      }).toEqual({ forward: wideExecuted, backward: wideExecuted });
    });

    it("refuses a page of a query whose subquery holds an approximate vector search the engine cannot repeat, and pages it exactly where the engine repeats it", async (ctx) => {
      const store = storeWith(context, ctx, "vector");
      await seedRanked(store);
      for (let index = 0; index < 12; index += 1) {
        await store.nodes.Article.create({
          title: "filler",
          body: "notes",
          category: "filler",
          published: true,
          embedding: embeddingAt(0.05 * index),
        });
      }
      // Each form keeps the outer row only when a nested search returns it
      // (the correlated forms push the correlation into that search's
      // candidates, the IN form keeps its k = 6 neighbours); each page
      // re-runs the nested search, so its candidates decide every page's
      // membership.
      const viaExists = (approximate: boolean) => () =>
        store
          .query()
          .from("Article", "a")
          .where((expressions) =>
            expressions.$exists((subquery, outer) =>
              subquery
                .from("Article", "x")
                .whereNode("x", (x) =>
                  x.embedding.similarTo(QUERY_VECTOR, 6, nearest(approximate)),
                )
                .whereNode("x", (_x, inner) => expr.eq(inner.x.id, outer.a.id))
                .project((inner) => ({ id: inner.x.id })),
            ),
          )
          .orderBy("a", "category", "asc")
          .orderBy("a", "id", "asc")
          .select((row) => ({ id: row.a.id }));
      const viaScalar = (approximate: boolean) => () =>
        store
          .query()
          .from("Article", "a")
          .where((expressions) =>
            expr.eq(
              expressions.a.id,
              expressions.$scalar((subquery, outer) =>
                subquery
                  .from("Article", "x")
                  .whereNode("x", (x) =>
                    x.embedding.similarTo(
                      QUERY_VECTOR,
                      6,
                      nearest(approximate),
                    ),
                  )
                  .whereNode("x", (_x, inner) =>
                    expr.eq(inner.x.id, outer.a.id),
                  )
                  .project((inner) => ({ id: inner.x.id }))
                  .limit(1),
              ),
            ),
          )
          .orderBy("a", "category", "asc")
          .orderBy("a", "id", "asc")
          .select((row) => ({ id: row.a.id }));
      const viaIn = (approximate: boolean) => () =>
        store
          .query()
          .from("Article", "a")
          .whereNode("a", () =>
            inSubquery(
              fieldRef("a", ["id"], { valueType: "string" }),
              store
                .query()
                .from("Article", "x")
                .whereNode("x", (x) =>
                  x.embedding.similarTo(QUERY_VECTOR, 6, nearest(approximate)),
                )
                .project((inner) => ({ id: inner.x.id }))
                .toAst(),
            ),
          )
          .orderBy("a", "category", "asc")
          .orderBy("a", "id", "asc")
          .select((row) => ({ id: row.a.id }));
      const repeatability =
        store.backend.capabilities.vector?.repeatableApproximateSearch;
      for (const form of [viaExists, viaScalar, viaIn]) {
        // An exact nested search pages exactly on every engine.
        const exact = form(false);
        const exactRows = await exact().execute();
        const exactExecuted = exactRows.map((row) => row.id);
        expect(exactExecuted.length).toBeGreaterThan(0);
        expect(await walkOneByOne(exact)).toEqual(exactExecuted);

        // execute() is not paged and runs on every engine.
        const approximate = form(true);
        const rows = await approximate().execute();
        const executed = rows.map((row) => row.id);
        // Where the engine cannot repeat the nested search, every terminal
        // refuses it before the first page is read, as it refuses the search
        // itself; elsewhere the walk reads execute()'s rows exactly.
        const walked =
          repeatability?.repeatable === false ?
            await expectApproximatePagingRefusal(
              approximate,
              repeatability.reason,
            ).then(() => executed)
          : await walkOneByOne(approximate);
        expect(walked).toEqual(executed);
      }
    });

    it("reads an approximate search's repeatability from the backend's effective declaration, not its strategy's, for a search, a nested search and a batched page", async (ctx) => {
      const laneStore = storeWith(context, ctx, "vector");
      const laneBackend = laneStore.backend;
      const strategy = laneBackend.vectorStrategy;
      const laneVector = laneBackend.capabilities.vector;
      if (strategy === undefined || laneVector === undefined) {
        ctx.skip();
        return;
      }
      await seedRanked(laneStore);
      // The backend advertises an approximate search it cannot repeat, over
      // a strategy that declares one it can: the backend's declaration is
      // the one a caller reads, so it is the one paging honors.
      const reason =
        "this backend declares its approximate search unrepeatable";
      const backend = deriveBackend(laneBackend, {
        capabilities: {
          ...laneBackend.capabilities,
          vector: {
            ...laneVector,
            repeatableApproximateSearch: { repeatable: false, reason },
          },
        },
      });
      expect(backend.capabilities.vector?.repeatableApproximateSearch).toEqual({
        repeatable: false,
        reason,
      });
      expect(backend.vectorStrategy).toBe(strategy);
      const store = createStore(integrationTestGraph, backend);
      const direct = () =>
        searchArticles(store, { kind: "vector", approximate: true })
          .orderBy("a", "category", "asc")
          .select((row) => ({ id: row.a.id }));
      const nested = () =>
        store
          .query()
          .from("Article", "a")
          .where((expressions) =>
            expressions.$exists((subquery, outer) =>
              subquery
                .from("Article", "x")
                .whereNode("x", (x) =>
                  x.embedding.similarTo(QUERY_VECTOR, 3, { approximate: true }),
                )
                .whereNode("x", (_x, inner) => expr.eq(inner.x.id, outer.a.id))
                .project((inner) => ({ id: inner.x.id })),
            ),
          )
          .orderBy("a", "category", "asc")
          .orderBy("a", "id", "asc")
          .select((row) => ({ id: row.a.id }));
      // An engine form that retrieves exactly (`searchIsExact`) is never
      // refused, whatever the backend declares.
      const retrievesApproximately = strategy.searchIsExact !== true;
      const refused = `refused: ${reason}`;
      for (const query of [direct, nested]) {
        const executed = await executedIds(query());
        expect(executed.length).toBeGreaterThan(0);
        const expected = retrievesApproximately ? refused : executed;
        expect({
          paginate: await walk(store, query, "paginate", "forward", 2).catch(
            repeatabilityRefusal,
          ),
          page: await walk(store, query, "page", "backward", 2).catch(
            repeatabilityRefusal,
          ),
          batched: await walk(store, query, "batchOnce", "forward", 2).catch(
            repeatabilityRefusal,
          ),
          stream: await walk(store, query, "stream", "forward", 2).catch(
            repeatabilityRefusal,
          ),
        }).toEqual({
          paginate: expected,
          page: expected,
          batched: expected,
          stream: expected,
        });
      }
    });

    for (const shape of ["direct", "nested", "hybrid"] as const) {
      it(`checks the destination of a batched approximate page before dispatch (${shape})`, async (ctx) => {
        const laneStore = storeWith(
          context,
          ctx,
          shape === "hybrid" ? "hybrid" : "vector",
        );
        const laneBackend = laneStore.backend;
        const declared = laneBackend.capabilities.vector;
        if (
          declared?.repeatableApproximateSearch?.repeatable !== true ||
          laneBackend.vectorStrategy?.searchIsExact === true
        ) {
          ctx.skip();
          return;
        }
        await seedRanked(laneStore);
        const reason = "the destination refuses repeatable approximate search";

        const vector = declared;

        function profile(repeatable: boolean) {
          let statements = 0;
          const backend = deriveBackend(laneBackend, {
            capabilities: {
              ...laneBackend.capabilities,
              vector:
                repeatable ? vector : (
                  {
                    ...vector,
                    repeatableApproximateSearch: { repeatable: false, reason },
                  }
                ),
            },
            execute: (query) => {
              statements++;
              return laneBackend.execute(query);
            },
          });
          return {
            store: createStore(integrationTestGraph, backend),
            statements: () => statements,
          };
        }

        const permittedSource = profile(true).store;
        const deniedSource = profile(false).store;
        const permitted = profile(true);
        const denied = profile(false);
        const page = shape === "nested" ? nestedSearchPage : directSearchPage;

        const approximateOptions: SearchOptions = {
          kind: shape === "hybrid" ? "hybrid" : "vector",
          approximate: true,
        };
        const permittedBefore = permitted.statements();
        const deniedBefore = denied.statements();
        const [approximate] = await permitted.store.batchOnce(
          () => [page(permittedSource, approximateOptions)] as const,
        );
        expect(approximate.data).toHaveLength(1);
        const refused = {
          code: "UNSUPPORTED_BACKEND_CAPABILITY",
          details: { capability: "vector.repeatableApproximateSearch", reason },
        };
        await expect(
          denied.store.batchOnce(
            () => [page(permittedSource, approximateOptions)] as const,
          ),
        ).rejects.toMatchObject(refused);
        await expect(
          denied.store.batchOnce(
            () => [page(deniedSource, approximateOptions)] as const,
          ),
        ).rejects.toMatchObject(refused);
        await expect(
          permitted.store.batchOnce(
            () => [page(deniedSource, approximateOptions)] as const,
          ),
        ).rejects.toMatchObject(refused);
        expect(permitted.statements()).toBe(permittedBefore + 1);
        expect(denied.statements()).toBe(deniedBefore);
        const [exact] = await denied.store.batchOnce(
          () => [page(permittedSource, { kind: "vector" })] as const,
        );
        expect(exact.data).toHaveLength(1);
        expect(denied.statements()).toBe(deniedBefore + 1);
      });
    }

    for (const shape of ["direct", "nested", "hybrid"] as const) {
      it(`checks the destination of a batched fulltext page before dispatch (${shape})`, async (ctx) => {
        const store = storeWith(
          context,
          ctx,
          shape === "hybrid" ? "hybrid" : "fulltext",
        );
        const { backend } = store;
        await seedRanked(store);

        const { fulltext: _fulltext, ...deniedCapabilities } =
          backend.capabilities;
        let statements = 0;
        const denied = createStore(
          integrationTestGraph,
          deriveBackend(backend, {
            capabilities: deniedCapabilities,
            execute: (query) => {
              statements++;
              return backend.execute(query);
            },
          }),
        );
        const page = shape === "nested" ? nestedSearchPage : directSearchPage;
        const options: SearchOptions =
          shape === "hybrid" ?
            { kind: "hybrid", approximate: true }
          : { kind: "fulltext" };
        if (
          shape === "hybrid" &&
          backend.capabilities.vector?.repeatableApproximateSearch
            ?.repeatable === false &&
          backend.vectorStrategy?.searchIsExact !== true
        ) {
          ctx.skip();
          return;
        }
        const [result] = await store.batchOnce(
          () => [page(store, options)] as const,
        );
        expect(result.data).toHaveLength(1);
        const refused = {
          code: "UNSUPPORTED_BACKEND_CAPABILITY",
          details: { capability: "fulltext", reason: "fulltext_unsupported" },
        };
        await expect(
          denied.batchOnce(() => [page(store, options)] as const),
        ).rejects.toMatchObject(refused);
        await expect(
          store.batchOnce(() => [page(denied, options)] as const),
        ).rejects.toMatchObject(refused);
        expect(statements).toBe(0);
      });
    }

    it("a fulltext search on a traversal's start alias pages each match row once", async (ctx) => {
      const store = storeWith(context, ctx, "fulltext");
      await seedRanked(store);
      // Two parallel edges from each article to one author: the two rows of an
      // article tie on relevance and on the author's name, so only the edge id
      // the row identity appends tells them apart, and a page of three splits
      // a pair.
      const alice = await store.nodes.Person.create({ name: "Alice" });
      for (const [id] of RANKED_ARTICLES) {
        for (let parallel = 0; parallel < 2; parallel += 1) {
          await store.edges.authoredBy.create(
            { kind: "Article", id },
            { kind: "Person", id: alice.id },
            {},
          );
        }
      }
      const query = () =>
        store
          .query()
          .from("Article", "a")
          .whereNode("a", (a) => a.$fulltext.matches("climate", 10))
          .traverse("authoredBy", "w")
          .to("Person", "p")
          .orderBy("p", "name", "desc")
          .select((row) => ({ id: `${row.a.id}:${row.w.id}` }));
      const rows = await query().execute();
      const executed = rows.map((row) => row.id);
      expect(executed).toHaveLength(RANKED_ARTICLES.length * 2);
      const pages: string[] = [];
      let cursor: string | undefined;
      for (let guard = 0; guard < MAX_PAGES; guard += 1) {
        const page = await query().paginate({
          first: 3,
          ...(cursor === undefined ? {} : { after: cursor }),
        });
        pages.push(...page.data.map((row) => row.id));
        if (!page.hasNextPage || page.nextCursor === undefined) break;
        cursor = page.nextCursor;
      }
      expect(pages).toEqual(executed);
    });

    it("pages a search and a plain query whose ids and sort values are outside Latin-1", async (ctx) => {
      const store = storeWith(context, ctx, "fulltext");
      for (const [index, id] of ["東京", "😀-doc", "é-doc", "大阪"].entries()) {
        await store.nodes.Article.create(
          {
            title: "climate report",
            body: "notes",
            category: `${id}-${index}`,
            published: true,
            embedding: embeddingAt(0.1 * index),
          },
          { id },
        );
      }
      const supported = SEARCH_KINDS.filter((kind) =>
        capabilitiesOf(kind).every(
          (capability) =>
            store.backend.capabilities[capability]?.supported === true,
        ),
      );
      for (const kind of supported) {
        const query = () => orderedSearch(store, { kind }, "relevance");
        expect({
          kind,
          forward: await walk(store, query, "paginate", "forward", 1),
          backward: await walk(store, query, "batchOnce", "backward", 1),
        }).toEqual({
          kind,
          forward: await executedIds(query()),
          backward: await executedIds(query()),
        });
      }
      const plain = () =>
        store
          .query()
          .from("Article", "a")
          .orderBy("a", "category", "asc")
          .select((row) => ({ id: row.a.id }));
      const plainRows = await plain().execute();
      const first = await plain().paginate({ first: 2 });
      const second = await plain().paginate({
        first: 2,
        after: requireCursor(first.nextCursor),
      });
      expect([...first.data, ...second.data]).toEqual(plainRows);
    });

    it("issues a cursor from a sort value that holds a NUL, where the text can hold one", async (ctx) => {
      const store = context.getStore();
      if (!getDialect(store.backend.dialect).capabilities.textAdmitsNul)
        ctx.skip();
      const kinds = SEARCH_KINDS.filter((kind) =>
        capabilitiesOf(kind).every(
          (capability) =>
            store.backend.capabilities[capability]?.supported === true,
        ),
      );
      // Tied on relevance; the category orders them, two of them past a NUL.
      for (const [id, category] of [
        ["n1", "a"],
        ["n2", "a\u0000a"],
        ["n3", "a\u0000b"],
        ["n4", "b"],
      ] as const) {
        await store.nodes.Article.create(
          {
            title: "climate report",
            body: "notes",
            category,
            published: true,
            embedding: embeddingAt(0.3),
          },
          { id },
        );
      }
      const outcomes = [];
      for (const kind of ["plain", ...kinds] as const) {
        for (const selection of ["id", "node"] as const) {
          const query = () => {
            const from =
              kind === "plain" ?
                store.query().from("Article", "a")
              : searchArticles(store, { kind });
            return from
              .orderBy("a", "category", "asc")
              .select((row) =>
                selection === "id" ?
                  { id: row.a.id }
                : { id: row.a.id, node: row.a },
              );
          };
          const walked = query;
          outcomes.push({
            kind,
            selection,
            executed: await executedIds(walked()),
            paginate: await walk(store, walked, "paginate", "forward", 1).then(
              (read) => read,
              invariantRefusal,
            ),
            batched: await walk(store, walked, "batchOnce", "forward", 1),
          });
        }
      }
      const correct = outcomes.map((outcome) => ({
        ...outcome,
        executed: ["n1", "n2", "n3", "n4"],
        paginate: ["n1", "n2", "n3", "n4"],
        batched: ["n1", "n2", "n3", "n4"],
      }));
      // libSQL's driver returns a selected text up to its first NUL, so a
      // selective page issues its cursor from "a" and its next page reads
      // n2 again; main returns that page again and again.
      expectObservation({
        lane: { driver: context.driver },
        observed: outcomes,
        correct,
        defects: [
          {
            label:
              "known defect fix5-libsql-nul (libSQL truncates a selected text at its first NUL)",
            on: { driver: ["libsql"] },
            today: correct.map((outcome) =>
              outcome.selection === "id" ?
                { ...outcome, paginate: "CompilerInvariantError" }
              : outcome,
            ),
          },
        ],
      });
    });

    it("refuses a cursor whose text its database cannot hold (a NUL on PostgreSQL, a lone surrogate anywhere) before it reaches the database, and pages a NUL where the text can hold it", async () => {
      const store = context.getStore();
      await seedRanked(store);
      const kinds = SEARCH_KINDS.filter((kind) =>
        capabilitiesOf(kind).every(
          (capability) =>
            store.backend.capabilities[capability]?.supported === true,
        ),
      );
      const { textAdmitsNul } = getDialect(store.backend.dialect).capabilities;
      const issued: (readonly [string, () => SearchQuery])[] = [
        [
          "plain",
          () =>
            store
              .query()
              .from("Article", "a")
              .orderBy("a", "category", "asc")
              .select((row) => ({ id: row.a.id })),
        ],
        ...kinds.map(
          (kind) =>
            [
              kind,
              () => orderedSearch(store, { kind }, "category asc"),
            ] as const,
        ),
      ];
      for (const [name, query] of issued) {
        const first = await query().paginate({ first: 2 });
        const json = decodeCursorJson(requireCursor(first.nextCursor));
        const vals = json["vals"] as readonly unknown[];
        // Every text key (the category, the hybrid node-id tiebreak, the
        // row's id) in turn carries a NUL, then a lone surrogate, which no
        // database stores or returns.
        const forgeries = [...vals.entries()].flatMap(
          (entry) =>
            [
              [entry, "nul"],
              [entry, "lone surrogate"],
            ] as const,
        );
        for (const [[index, value], forgedText] of forgeries) {
          const column = (json["cols"] as readonly string[])[index];
          if (
            typeof value !== "string" ||
            (String(column).startsWith("@relevance.") &&
              column !== "@relevance.hybrid_node_id")
          )
            continue;
          const forged = encodeCursorJson({
            ...json,
            vals: vals.map((entry, position) =>
              position === index ?
                `${value}${forgedText === "nul" ? "\u0000" : "\uD800"}x`
              : entry,
            ),
          });
          const outcomes = [
            await Promise.resolve()
              .then(() => query().paginate({ first: 2, after: forged }))
              .then(
                () => "page",
                (error: unknown) => error,
              ),
            await Promise.resolve()
              .then(() => query().page({ last: 2, before: forged }).execute())
              .then(
                () => "page",
                (error: unknown) => error,
              ),
          ].map((outcome) =>
            outcome === "page" ? "page"
            : (
              outcome instanceof ValidationError &&
              outcome.details.issues.every((issue) => issue.path === "cursor")
            ) ?
              "refused"
            : outcome,
          );
          expect({ name, column, forgedText, outcomes }).toEqual({
            name,
            column,
            forgedText,
            outcomes:
              forgedText === "nul" && textAdmitsNul ?
                ["page", "page"]
              : ["refused", "refused"],
          });
        }
      }
    });

    it("refuses to page a search whose rows are groups, with GROUPED_SEARCH_PAGINATION_UNSUPPORTED", async (ctx) => {
      const store = storeWith(context, ctx, "fulltext");
      await seedRanked(store);
      const grouped = () =>
        store
          .query()
          .from("Article", "a")
          .whereNode("a", (a) => a.$fulltext.matches("climate", 10))
          .groupByNode("a")
          .select((row) => ({ id: row.a.id }));
      const refusals: readonly (() => Promise<unknown>)[] = [
        () => grouped().paginate({ first: 2 }),
        () => grouped().page({ first: 2 }).execute(),
        () => grouped().stream({ batchSize: 2 })[Symbol.asyncIterator]().next(),
      ];
      for (const read of refusals) {
        const error = await Promise.resolve()
          .then(read)
          .then(
            () => "resolved without a refusal",
            (error_: unknown) => error_,
          );
        expect(error).toBeInstanceOf(ConfigurationError);
        expect((error as ConfigurationError).details).toEqual(
          expect.objectContaining({
            code: "GROUPED_SEARCH_PAGINATION_UNSUPPORTED",
          }),
        );
      }
    });

    it("refuses a cursor that does not position the search, with SEARCH_CURSOR_MISMATCH", async (ctx) => {
      const store = storeWith(context, ctx, "fulltext");
      await seedRanked(store);
      const query = () =>
        orderedSearch(store, { kind: "fulltext" }, "category asc");
      const first = await query().paginate({ first: 2 });
      const cursor = requireCursor(first.nextCursor);

      // A cursor this library issued for the same query before search
      // cursors carried their relevance keys: the caller's key and the
      // id, nothing else.
      const legacy = encodeCursorJson({
        v: 1,
        d: "f",
        vals: ["d", "r2"],
        cols: ["a.category", "a.id"],
      });
      await expectSearchCursorRefusal(() =>
        query().paginate({ after: legacy }),
      );
      await expectSearchCursorRefusal(() =>
        query().page({ after: legacy }).execute(),
      );

      // Another search's cursor, and a search's cursor on a query without one.
      await expectSearchCursorRefusal(() =>
        orderedSearch(
          store,
          { kind: "fulltext", text: "report" },
          "category asc",
        ).paginate({ after: cursor }),
      );
      await expectSearchCursorRefusal(() =>
        orderedSearch(
          store,
          { kind: "fulltext", k: 4 },
          "category asc",
        ).paginate({ after: cursor }),
      );
      await expectSearchCursorRefusal(() =>
        store
          .query()
          .from("Article", "a")
          .orderBy("a", "category", "asc")
          .select((row) => ({ id: row.a.id }))
          .paginate({ after: cursor }),
      );

      // A relevance key that is not a value this backend issued: the key is
      // carried as the text the database rendered, never as a number.
      const json = decodeCursorJson(cursor);
      const vals = json["vals"] as unknown[];
      expect(typeof vals[0]).toBe("string");
      for (const forged of [0.5, "not a score", ""]) {
        const tampered = encodeCursorJson({
          ...json,
          vals: [forged, ...vals.slice(1)],
        });
        await expectSearchCursorRefusal(() =>
          query().paginate({ after: tampered }),
        );
      }

      // The same search scored by another dialect's engine.
      const foreign = encodeCursorJson({
        ...json,
        s: searchCursorFingerprint(query().toAst(), store.graphId, {
          dialect: store.backend.dialect === "postgres" ? "sqlite" : "postgres",
        }),
      });
      await expectSearchCursorRefusal(() =>
        query().paginate({ after: foreign }),
      );

      // The cursor itself keeps working.
      const second = await query().paginate({ first: 10, after: cursor });
      expect([...first.data, ...second.data].map((row) => row.id)).toEqual(
        await executedIds(query()),
      );
    });

    for (const kind of SEARCH_KINDS) {
      it(`${kind}: a cursor resumed under other candidate filters is ${kind === "hybrid" ? "refused, as the fused scores it carries rank another candidate set" : "positioned by its scores, which no candidate filter changes"}`, async (ctx) => {
        const store = storeWith(context, ctx, kind);
        await seedRanked(store);
        // r2 (d), r3 (c) and r4 (b) are the 2nd, 3rd and 4th most relevant
        // articles on every leg. Admitting r2 moves r3 and r4 down one
        // ordinal in each leg, and so changes their fused scores, but not
        // their full-text ranks or vector distances.
        const filtered = (categories: readonly string[]) => () =>
          searchArticles(store, { kind })
            .whereNode("a", (a) => a.category.in([...categories]))
            .select((row) => ({ id: row.a.id }));
        const narrow = filtered(["c", "b"]);
        const wide = filtered(["d", "c", "b"]);
        expect(await executedIds(narrow())).toEqual(["r3", "r4"]);
        expect(await executedIds(wide())).toEqual(["r2", "r3", "r4"]);
        const first = await narrow().paginate({ first: 1 });
        expect(first.data.map((row) => row.id)).toEqual(["r3"]);
        const cursor = requireCursor(first.nextCursor);
        // The cursor keeps positioning the search it was issued for.
        expect(
          await readOrRefusal(() => narrow().paginate({ after: cursor })),
        ).toEqual(["r4"]);
        // A hybrid score is a function of the candidate set, so a cursor
        // carrying one positions nothing in another set's ranking (read
        // there, it returned r3 again). A full-text rank and a vector
        // distance are not, so the cursor reads the rows after its own.
        const resumed = {
          forward: await readOrRefusal(() =>
            wide().paginate({ first: 10, after: cursor }),
          ),
          batched: await readOrRefusal(async () => {
            const [page] = await store.batchOnce(() => [
              wide().page({ first: 10, after: cursor }),
            ]);
            return page;
          }),
        };
        const expected = kind === "hybrid" ? SEARCH_CURSOR_MISMATCH : ["r4"];
        expect(resumed).toEqual({ forward: expected, batched: expected });
      });
    }

    it("hybrid with its legs on two aliases: a cursor resumed under another candidate filter on either leg's alias is refused", async () => {
      const store = await context.createStore(linkedSearchGraph);
      const { fulltext, vector } = store.backend.capabilities;
      if (fulltext?.supported !== true || vector?.supported !== true) return;
      await store.nodes.SpLinked.create(
        { title: "climate report", embedding: embeddingAt(1.4) },
        { id: "a0" },
      );
      // b1 is the nearest target, then b2 and b3.
      for (const [index, angle] of [0.1, 0.2, 0.3].entries()) {
        const target = await store.nodes.SpLinked.create(
          { title: "shipping lanes", embedding: embeddingAt(angle) },
          { id: `b${index + 1}` },
        );
        await store.edges.spLink.create(
          { kind: "SpLinked", id: "a0" },
          target,
          {},
        );
      }
      const linked = (targets: readonly string[]) => () =>
        store
          .query()
          .from("SpLinked", "a")
          .whereNode("a", (a) => a.$fulltext.matches("climate", 10))
          .traverse("spLink", "l")
          .to("SpLinked", "b")
          .whereNode("b", (b) => b.embedding.similarTo(QUERY_VECTOR, 10))
          .whereNode("b", (b) => b.id.in([...targets]))
          .select((row) => ({ id: row.b.id }));
      const narrow = linked(["b2", "b3"]);
      const wide = linked(["b1", "b2", "b3"]);
      const walked = narrow as unknown as () => SearchQuery;
      expect(await executedIds(walked())).toEqual(["b2", "b3"]);
      // Admitting b1 moves b2 and b3 down one vector ordinal, and so changes
      // their fused scores.
      const first = await narrow().paginate({ first: 1 });
      expect(first.data.map((row) => row.id)).toEqual(["b2"]);
      const cursor = requireCursor(first.nextCursor);
      expect({
        same: await readOrRefusal(() => narrow().paginate({ after: cursor })),
        widened: await readOrRefusal(() =>
          wide().paginate({ first: 10, after: cursor }),
        ),
      }).toEqual({ same: ["b3"], widened: SEARCH_CURSOR_MISMATCH });
    });

    it("refuses a search cursor issued by an identical query over another graph", async () => {
      const first = await context.createStore(scoredSearchGraph);
      const second = await context.createStore(
        defineGraph({
          id: "search_pagination_scored_other",
          nodes: { SpScored: { type: SearchScored } },
          edges: {},
        }),
      );
      const searchable =
        first.backend.capabilities.fulltext?.supported === true;
      if (!searchable) return;
      for (const store of [first, second]) {
        for (const [index, weight] of [1, 2, 3].entries()) {
          await store.nodes.SpScored.create(
            { title: "climate report", embedding: embeddingAt(0.4), weight },
            { id: `g${index}` },
          );
        }
      }
      const query = (store: typeof first) =>
        store
          .query()
          .from("SpScored", "s")
          .whereNode("s", (s) => s.$fulltext.matches("climate", 10))
          .orderBy("s", "weight", "asc")
          .select((row) => ({ id: row.s.id }));
      const issued = await query(first).paginate({ first: 1 });
      // The cursor positions the first graph's ranking: the second graph's
      // identical query refuses it, while the first graph still accepts it.
      await expectSearchCursorRefusal(() =>
        query(second).paginate({
          first: 1,
          after: requireCursor(issued.nextCursor),
        }),
      );
      const resumed = await query(first).paginate({
        first: 10,
        after: requireCursor(issued.nextCursor),
      });
      expect([...issued.data, ...resumed.data].map((row) => row.id)).toEqual([
        "g0",
        "g1",
        "g2",
      ]);
    });

    it("keeps a query without a search on the cursor it always issued, byte for byte", async () => {
      const store = context.getStore();
      for (const [id, , category] of RANKED_ARTICLES) {
        await store.nodes.Article.create(
          { title: "plain", body: "notes", category, published: true },
          { id },
        );
      }
      const query = () =>
        store
          .query()
          .from("Article", "a")
          .orderBy("a", "category", "asc")
          .select((row) => ({ id: row.a.id }));
      const first = await query().paginate({ first: 2 });
      // Issued by the release before relevance-ordered cursors:
      // {"v":1,"d":"f","vals":["b","r4"],"cols":["a.category","a.id"]}.
      const golden =
        "eyJ2IjoxLCJkIjoiZiIsInZhbHMiOlsiYiIsInI0Il0sImNvbHMiOlsiYS5jYXRlZ29yeSIsImEuaWQiXX0";
      expect(first.data.map((row) => row.id)).toEqual(["r5", "r4"]);
      expect(first.nextCursor).toBe(golden);
      const second = await query().paginate({ first: 2, after: golden });
      expect(second.data.map((row) => row.id)).toEqual(["r3", "r2"]);
      const [batched] = await store.batchOnce(
        () => [query().page({ first: 2 })] as const,
      );
      expect(batched.nextCursor).toBe(golden);
    });

    // A hybrid score is fused from per-leg ranks, which never tie, so only
    // the full-text and vector legs leave an orderBy() key to decide.
    for (const kind of ["fulltext", "vector"] as const) {
      it(`${kind}: a batched page carries a numeric orderBy() key exactly, so rows tied on relevance whose keys differ in the last bits are each read once`, async (ctx) => {
        storeWith(context, ctx, kind);
        const store = await context.createStore(scoredSearchGraph);
        // Tied on every relevance key; only the weight orders them, and the
        // weights differ past 15 significant digits.
        for (const [index, weight] of NEARLY_EQUAL_WEIGHTS.entries()) {
          await store.nodes.SpScored.create(
            { title: "climate report", embedding: embeddingAt(0.4), weight },
            { id: `w${index}` },
          );
        }
        const query = () =>
          store
            .query()
            .from("SpScored", "s")
            .whereNode("s", (s) => {
              switch (kind) {
                case "fulltext": {
                  return s.$fulltext.matches("climate", 10);
                }
                case "vector": {
                  return s.embedding.similarTo(QUERY_VECTOR, 10);
                }
              }
            })
            .orderBy("s", "weight", "desc")
            .select((row) => ({ id: row.s.id }));
        const rows = await query().execute();
        const executed = rows.map((row) => row.id);
        expect(executed).toEqual(["w2", "w1", "w0"]);
        const read: string[] = [];
        const cursors: string[] = [];
        let cursor: string | undefined;
        for (let guard = 0; guard < 6; guard += 1) {
          const options = {
            first: 1,
            ...(cursor === undefined ? {} : { after: cursor }),
          };
          const [batched] = await store.batchOnce(
            () => [query().page(options)] as const,
          );
          const page = await query().paginate(options);
          read.push(...batched.data.map((row) => row.id));
          // The batched page issues the cursor paginate() issues.
          cursors.push(String(batched.nextCursor === page.nextCursor));
          cursor = batched.nextCursor;
          if (!batched.hasNextPage || cursor === undefined) break;
        }
        expect({ read, cursors }).toEqual({
          read: executed,
          cursors: executed.map(() => "true"),
        });
      });
    }

    it("a vector search whose k cut falls inside a tie returns the same rows on every execution, and its pages read exactly them", async (ctx) => {
      const store = storeWith(context, ctx, "vector");
      // 26 identical embeddings and k = 5: which five make the cut is decided
      // by the tiebreak inside the engine's top-k, or by the engine itself.
      const ids = Array.from({ length: 26 }, (_unused, index) =>
        String.fromCodePoint(97 + index),
      );
      for (const id of ids) {
        await store.nodes.Article.create(
          {
            title: "climate",
            body: "notes",
            category: "tied",
            published: true,
            embedding: embeddingAt(0.4),
          },
          { id },
        );
      }
      const repeatability =
        store.backend.capabilities.vector?.repeatableApproximateSearch;
      for (const approximate of [false, true]) {
        const query = () =>
          searchArticles(store, { kind: "vector", k: 5, approximate }).select(
            (row) => ({ id: row.a.id }),
          );
        if (approximate && repeatability?.repeatable === false) {
          await expectApproximatePagingRefusal(query, repeatability.reason);
          continue;
        }
        const executions = new Set<string>();
        for (let run = 0; run < 20; run += 1) {
          const rows = await executedIds(query());
          executions.add(rows.join(","));
        }
        expect({ approximate, executions: [...executions] }).toEqual({
          approximate,
          executions: [expect.any(String)],
        });
        const executed = await executedIds(query());
        expect(executed).toHaveLength(5);
        // The exact cut is total: tied distances fall back to the node id.
        expect({ approximate, executed }).toEqual({
          approximate,
          executed: approximate ? executed : ["a", "b", "c", "d", "e"],
        });
        expect({
          approximate,
          forward: await walk(store, query, "paginate", "forward", 1),
          backward: await walk(store, query, "paginate", "backward", 1),
          batched: await walk(store, query, "batchOnce", "forward", 2),
          stream: await walk(store, query, "stream", "forward", 1),
        }).toEqual({
          approximate,
          forward: executed,
          backward: executed,
          batched: executed,
          stream: executed,
        });
      }
    });

    for (const kind of SEARCH_KINDS) {
      it(`${kind}: a k cut inside a tie keeps the candidate whose id sorts first in byte order, as store.search does`, async (ctx) => {
        const store = storeWith(context, ctx, kind);
        // Tied on every leg. Byte order puts "B" (0x42) before "a" (0x61);
        // a linguistic collation puts "a" first. Created "a" first, so an
        // order that fell back to storage would keep "a" too.
        for (const id of ["a", "B"]) {
          await store.nodes.Article.create(
            {
              title: "climate",
              body: "notes",
              category: "binary",
              published: true,
              embedding: embeddingAt(0.3),
            },
            { id },
          );
        }
        // On PostgreSQL the tied ids are compared under a linguistic
        // collation, so the case fails if a cut loses its byte order.
        const restore = await linguisticSearchNodeIds(store);
        try {
          const query = () =>
            searchArticles(store, { kind, k: 1 }).select((row) => ({
              id: row.a.id,
            }));
          const facade =
            kind === "fulltext" ?
              await store.search.fulltext("Article", {
                query: "climate",
                limit: 1,
              })
            : kind === "vector" ?
              await store.search.vector("Article", {
                fieldPath: "embedding",
                queryEmbedding: QUERY_VECTOR,
                limit: 1,
              })
            : await store.search.hybrid("Article", {
                limit: 1,
                vector: {
                  fieldPath: "embedding",
                  queryEmbedding: QUERY_VECTOR,
                },
                fulltext: { query: "climate" },
              });
          expect({
            kind,
            facade: facade.map((hit) => hit.node.id),
            executed: await executedIds(query()),
            paged: await walk(store, query, "paginate", "forward", 1),
            batched: await walk(store, query, "batchOnce", "forward", 1),
          }).toEqual({
            kind,
            facade: ["B"],
            executed: ["B"],
            paged: ["B"],
            batched: ["B"],
          });
        } finally {
          await restore?.();
        }
      });

      it(`${kind}: a k cut inside a tie between two kinds' nodes with one id takes them in kind order, on execute() and every page`, async (ctx) => {
        storeWith(context, ctx, kind);
        const store = await context.createStore(polymorphicSearchGraph);
        // One id in both kinds, tied on every leg: only the kind decides
        // which of the two the k = 1 cut keeps.
        for (const create of [
          () =>
            store.nodes.SpMedia.create(
              { title: "climate", embedding: embeddingAt(0.3) },
              { id: "x" },
            ),
          () =>
            store.nodes.SpClip.create(
              { title: "climate", embedding: embeddingAt(0.3) },
              { id: "x" },
            ),
          () =>
            store.nodes.SpMedia.create(
              { title: "climate climate", embedding: embeddingAt(0) },
              { id: "w" },
            ),
        ]) {
          await create();
        }
        const search = (k: number) =>
          store
            .query()
            .from("SpMedia", "m", { expansion: "subclasses" })
            .whereNode("m", (m) => {
              switch (kind) {
                case "fulltext": {
                  return m.$fulltext.matches("climate", k);
                }
                case "vector": {
                  return m.embedding.similarTo(QUERY_VECTOR, k);
                }
                case "hybrid": {
                  return m.$fulltext
                    .matches("climate", k)
                    .and(m.embedding.similarTo(QUERY_VECTOR, k));
                }
              }
            })
            .select((row) => ({ id: `${row.m.kind}:${row.m.id}` }));
        // The walk helpers are typed for the shared graph; they only read the
        // terminals and `batchOnce`, which every store and query here has.
        const pager = store as unknown as SearchStore;
        const query = (k: number) => () => search(k) as unknown as SearchQuery;
        const executions = new Set<string>();
        for (let run = 0; run < 10; run += 1) {
          const executed = await executedIds(query(2)());
          executions.add(executed.join(","));
        }
        expect({ kind, executions: [...executions] }).toEqual({
          kind,
          executions: ["SpMedia:w,SpClip:x"],
        });
        for (const k of [2, 3]) {
          const executed = await executedIds(query(k)());
          expect({
            kind,
            k,
            forward: await walk(pager, query(k), "paginate", "forward", 1),
            backward: await walk(pager, query(k), "page", "backward", 1),
            batched: await walk(pager, query(k), "batchOnce", "forward", 1),
            stream: await walk(pager, query(k), "stream", "forward", 1),
          }).toEqual({
            kind,
            k,
            forward: executed,
            backward: executed,
            batched: executed,
            stream: executed,
          });
        }
      });
    }

    it("pages a search and a plain query ordered by a field typed as a string or a number exactly as execute() orders it, one row a page", async (ctx) => {
      storeWith(context, ctx, "fulltext");
      const store = await context.createStore(mixedSearchGraph);
      // Tied on relevance, so only the mixed field orders them. PostgreSQL
      // orders it as text (10, 2, x), its JSON values order 2, 10, x.
      const outcomes = await walkMixedRanks(store, [10, 2, "x"]);
      expect(outcomes).toEqual(
        outcomes.map((outcome) => ({
          ...outcome,
          forward: outcome.executed,
          backward: outcome.executed,
          batched: outcome.executed,
          stream: outcome.executed,
        })),
      );
    });

    it("pages a search ordered by a field typed as a string or a number by the value its ORDER BY sorts, not the row's JSON value", async (ctx) => {
      storeWith(context, ctx, "fulltext");
      const store = await context.createStore(mixedSearchGraph);
      // PostgreSQL's text for 1e21 is 1000000000000000000000, which sorts
      // before "1000000000000000000000a"; the JSON value renders as 1e+21,
      // which sorts after it.
      const outcomes = await walkMixedRanks(store, [
        1e21,
        "1000000000000000000000a",
        "x",
      ]);
      const correct = outcomes.map((outcome) => ({
        ...outcome,
        forward: outcome.executed,
        backward: outcome.executed,
        batched: outcome.executed,
        stream: outcome.executed,
      }));
      expect(outcomes.filter((outcome) => outcome.search)).toEqual(
        correct.filter((outcome) => outcome.search),
      );
      // A plain query's cursor carries the row's JSON value, as it does on
      // main, so PostgreSQL resumes after 1e21 from the text 1e+21 and skips
      // m1 wherever the walk passes m0 before m1.
      expectObservation({
        lane: { dialect: store.backend.dialect },
        observed: outcomes.filter((outcome) => !outcome.search),
        correct: correct.filter((outcome) => !outcome.search),
        defects: [
          {
            label:
              "fix5-mixed-key (a plain cursor over a field of unknown type carries its JSON value)",
            on: { dialect: ["postgres"] },
            today: correct
              .filter((outcome) => !outcome.search)
              .map((outcome) =>
                outcome.direction === "asc" ?
                  { ...outcome, forward: ["m0", "m2"], stream: ["m0", "m2"] }
                : { ...outcome, backward: ["m2", "m0"] },
              ),
          },
        ],
      });
    });

    it("pages a search and a plain query ordered by a field typed as a string or a number holding doubles that differ in the last bits, on every terminal", async (ctx) => {
      storeWith(context, ctx, "fulltext");
      const store = await context.createStore(mixedSearchGraph);
      // The key's declared type is a union, so only the value the engine
      // returns says it is a double; 15 significant digits render all three
      // alike.
      const outcomes = await walkMixedRanks(store, NEARLY_EQUAL_WEIGHTS);
      expect(outcomes).toEqual(
        outcomes.map((outcome) => ({
          ...outcome,
          executed:
            outcome.direction === "asc" ?
              ["m0", "m1", "m2"]
            : ["m2", "m1", "m0"],
          forward: outcome.executed,
          backward: outcome.executed,
          batched: outcome.executed,
          stream: outcome.executed,
        })),
      );
    });

    it("refuses a page that does not advance past its cursor instead of returning it, so stream() ends", async () => {
      const laneStore = context.getStore();
      const laneBackend = laneStore.backend;
      await seedRanked(laneStore);
      // A backend that, once armed, answers every statement with the rows
      // of the last statement it ran: the page after a cursor then reads the
      // cursor's own row again, the condition a key that does not round-trip
      // produces.
      let replaying = false;
      const store = createStore(
        integrationTestGraph,
        replayingBackend(laneBackend, () => replaying),
      );
      const kinds = SEARCH_KINDS.filter((kind) =>
        capabilitiesOf(kind).every(
          (capability) =>
            laneBackend.capabilities[capability]?.supported === true,
        ),
      );
      const queries = [
        ...kinds.map(
          (kind) =>
            [kind, () => orderedSearch(store, { kind }, "relevance")] as const,
        ),
        [
          "plain",
          () =>
            store
              .query()
              .from("Article", "a")
              .orderBy("a", "category", "desc")
              .select((row) => ({ id: row.a.id })),
        ] as const,
      ];
      const outcomes = [];
      for (const [kind, query] of queries) {
        // `own`: the cursor a page in the same direction issued. `crossed`:
        // the cursor the opposite direction issued for the same row (a
        // backward page's prevCursor passed as `after`, a forward page's
        // nextCursor as `before`), which carries the other direction tag
        // but positions the same row.
        for (const [direction, source] of [
          ["forward", "own"],
          ["backward", "own"],
          ["forward", "crossed"],
          ["backward", "crossed"],
        ] as const) {
          replaying = false;
          const issuedForward =
            (direction === "forward") === (source === "own");
          const first = await query().paginate(
            issuedForward ? { first: 1 } : { last: 1 },
          );
          const cursor = issuedForward ? first.nextCursor : first.prevCursor;
          replaying = true;
          const options =
            direction === "forward" ?
              { first: 1, after: requireCursor(cursor) }
            : { last: 1, before: requireCursor(cursor) };
          outcomes.push({
            kind,
            direction,
            source,
            paginate: await query()
              .paginate(options)
              .then(() => "page", invariantRefusal),
            page: await query()
              .page(options)
              .execute()
              .then(() => "page", invariantRefusal),
          });
        }
        const streamed: string[] = [];
        let streamOutcome: unknown = "ended";
        replaying = false;
        try {
          for await (const row of query().stream({ batchSize: 1 })) {
            streamed.push(row.id);
            // The first batch has been read; every later one replays it.
            replaying = true;
            if (streamed.length > MAX_PAGES) break;
          }
        } catch (error) {
          streamOutcome = invariantRefusal(error);
        }
        outcomes.push({ kind, stream: streamOutcome, streamed });
      }
      expect(outcomes).toEqual(
        queries.flatMap(([kind]) => [
          ...(["own", "crossed"] as const).flatMap((source) =>
            (["forward", "backward"] as const).map((direction) => ({
              kind,
              direction,
              source,
              paginate: "CompilerInvariantError",
              page: "CompilerInvariantError",
            })),
          ),
          { kind, stream: "CompilerInvariantError", streamed: ["r1"] },
        ]),
      );
    });

    it("refuses a page that does not advance past a cursor another terminal issued, whose values it spells differently", async () => {
      const laneStore = context.getStore();
      const laneBackend = laneStore.backend;
      await seedRanked(laneStore);
      let replaying = false;
      const store = createStore(
        integrationTestGraph,
        replayingBackend(laneBackend, () => replaying),
      );
      // A Boolean and a timestamp key: SQLite's batchOnce() carries the
      // Boolean as 1, PostgreSQL's the timestamp with an offset, where
      // paginate() spells them true and as a UTC instant.
      const query = () =>
        store
          .query()
          .from("Article", "a")
          .orderBy("a", "published", "asc")
          .orderBy("a", "meta.createdAt" as never, "asc")
          .select((row) => ({ id: row.a.id }));
      const outcomes = [];
      for (const direction of ["forward", "backward"] as const) {
        replaying = false;
        const pageOptions =
          direction === "forward" ? { first: 1 } : { last: 1 };
        const [batched] = await store.batchOnce(
          () => [query().page(pageOptions)] as const,
        );
        const cursor = requireCursor(
          direction === "forward" ? batched.nextCursor : batched.prevCursor,
        );
        // The same page through paginate(), whose rows the replay returns.
        const own = await query().paginate(pageOptions);
        replaying = true;
        const options =
          direction === "forward" ?
            { first: 1, after: cursor }
          : { last: 1, before: cursor };
        outcomes.push({
          direction,
          sameRow: batched.data[0]?.id === own.data[0]?.id,
          paginate: await query()
            .paginate(options)
            .then(() => "page", invariantRefusal),
        });
      }
      expect(outcomes).toEqual(
        (["forward", "backward"] as const).map((direction) => ({
          direction,
          sameRow: true,
          paginate: "CompilerInvariantError",
        })),
      );
    });

    it("pages a search through a custom strategy whose engine form is exact, approximate or not, even when it declares no approximate repeatability", async (ctx) => {
      const laneStore = storeWith(context, ctx, "vector");
      const laneBackend = laneStore.backend;
      const strategy = laneBackend.vectorStrategy;
      if (strategy === undefined) {
        ctx.skip();
        return;
      }
      await seedRanked(laneStore);
      // A strategy whose buildSearch is exact (searchIsExact) serves both
      // the exact and the approximate search through its engine form, so
      // neither retrieves approximately; it declares nothing about
      // approximate repeatability, which then reads as not repeatable.
      const {
        repeatableApproximateSearch: _undeclared,
        ...undeclaredCapabilities
      } = strategy.capabilities;
      const store = createStore(
        integrationTestGraph,
        deriveBackend(laneBackend, {
          vectorStrategy: {
            ...strategy,
            searchIsExact: true,
            capabilities: undeclaredCapabilities,
          },
        }),
      );
      for (const approximate of [false, true]) {
        const query = () =>
          searchArticles(store, { kind: "vector", approximate }).select(
            (row) => ({ id: row.a.id }),
          );
        const executed = await executedIds(query());
        expect({ approximate, executed }).toEqual({
          approximate,
          executed: ["r1", "r2", "r3", "r4", "r5"],
        });
        expect({
          approximate,
          forward: await walk(store, query, "paginate", "forward", 2),
          backward: await walk(store, query, "page", "backward", 2),
          batched: await walk(store, query, "batchOnce", "forward", 2),
          stream: await walk(store, query, "stream", "forward", 2),
        }).toEqual({
          approximate,
          forward: executed,
          backward: executed,
          batched: executed,
          stream: executed,
        });
      }
    });

    for (const kind of ["vector", "hybrid"] as const) {
      for (const ordering of ORDERINGS) {
        it(`${kind}, ordered by ${ordering}: a zero embedding, whose cosine distance is undefined, never matches the vector search, and pages read exactly execute()'s rows`, async (ctx) => {
          const store = storeWith(context, ctx, kind);
          await seedRanked(store);
          for (const id of ["z1", "z2", "z3"]) {
            await store.nodes.Article.create(
              {
                title: "climate notes",
                body: "notes",
                category: "m",
                published: true,
                embedding: [0, 0, 0, 0],
              },
              { id },
            );
          }
          // A zero embedding on a row the full-text leg does not match: only
          // the vector leg could bring it into either search.
          await store.nodes.Article.create(
            {
              title: "shipping lanes",
              body: "notes",
              category: "m",
              published: true,
              embedding: [0, 0, 0, 0],
            },
            { id: "z4" },
          );
          const query = () => orderedSearch(store, { kind }, ordering);
          const executed = await executedIds(query());
          // SQLite computes the distance as NULL and sorted it first,
          // PostgreSQL as NaN and sorted it last: neither is a neighbor. A
          // hybrid search still finds z1-z3 through its full-text leg, and
          // never z4, which only the vector leg could match.
          expect(executed.toSorted()).toEqual(
            kind === "vector" ?
              ["r1", "r2", "r3", "r4", "r5"]
            : ["r1", "r2", "r3", "r4", "r5", "z1", "z2", "z3"],
          );
          expect({
            forward: await walk(store, query, "paginate", "forward", 1),
            backward: await walk(store, query, "paginate", "backward", 1),
            page: await walk(store, query, "page", "backward", 2),
            batched: await walk(store, query, "batchOnce", "forward", 1),
            stream: await walk(store, query, "stream", "forward", 1),
          }).toEqual({
            forward: executed,
            backward: executed,
            page: executed,
            batched: executed,
            stream: executed,
          });
        });
      }
    }

    it("positions a cursor whose relevance key is NULL after every row with a value, on every key", async (ctx) => {
      const store = context.getStore();
      const kinds = SEARCH_KINDS.filter((kind) =>
        capabilitiesOf(kind).every(
          (capability) =>
            store.backend.capabilities[capability]?.supported === true,
        ),
      );
      if (kinds.length === 0) ctx.skip();
      await seedRanked(store);
      for (const kind of kinds) {
        const query = () => orderedSearch(store, { kind }, "category asc");
        const executed = await executedIds(query());
        const first = await query().paginate({ first: 2 });
        const json = decodeCursorJson(requireCursor(first.nextCursor));
        const cols = json["cols"] as readonly string[];
        const vals = json["vals"] as readonly unknown[];
        // NULL in every numeric relevance key: the least relevant place,
        // after every row (relevance NULLs sort last on every dialect).
        const atNull = encodeCursorJson({
          ...json,
          vals: vals.map((value, index) =>
            (
              cols[index] === "@relevance.hybrid_node_id" ||
              !String(cols[index]).startsWith("@relevance.")
            ) ?
              value
              // eslint-disable-next-line unicorn/no-null -- the JSON a cursor carries a NULL key as
            : null,
          ),
        });
        const after = await query().paginate({ first: 10, after: atNull });
        const before = await query().paginate({ last: 2, before: atNull });
        expect({
          kind,
          after: after.data.map((row) => row.id),
          before: before.data.map((row) => row.id),
        }).toEqual({ kind, after: [], before: executed.slice(-2) });
      }
    });

    it("a query embedding or fusion option mutated after the query is built changes neither its rows nor its cursor", async (ctx) => {
      const store = storeWith(context, ctx, "hybrid");
      await seedRanked(store);
      const embedding = [...QUERY_VECTOR];
      const fusion = { k: 60, weights: { vector: 1, fulltext: 1 } };
      const built = store
        .query()
        .from("Article", "a")
        .whereNode("a", (a) =>
          a.$fulltext
            .matches("climate", 10)
            .and(a.embedding.similarTo(embedding, 10)),
        )
        .fuseWith(fusion)
        .select((row) => ({ id: row.a.id }));
      const vectorOnly = store
        .query()
        .from("Article", "a")
        .whereNode("a", (a) => a.embedding.similarTo(embedding, 10))
        .select((row) => ({ id: row.a.id }));
      const executed = await executedIds(built);
      const vectorExecuted = await executedIds(vectorOnly);
      const first = await built.paginate({ first: 2 });
      const vectorFirst = await vectorOnly.paginate({ first: 2 });

      // Point the caller's arrays and options at the least relevant row.
      embedding.splice(0, embedding.length, ...embeddingAt(1.2));
      fusion.weights.vector = 50;
      fusion.k = 1;

      const rest = await built.paginate({
        first: 10,
        after: requireCursor(first.nextCursor),
      });
      const vectorRest = await vectorOnly.paginate({
        first: 10,
        after: requireCursor(vectorFirst.nextCursor),
      });
      expect({
        hybrid: [...first.data, ...rest.data].map((row) => row.id),
        hybridExecute: await executedIds(built),
        vector: [...vectorFirst.data, ...vectorRest.data].map((row) => row.id),
        vectorExecute: await executedIds(vectorOnly),
      }).toEqual({
        hybrid: executed,
        hybridExecute: executed,
        vector: vectorExecuted,
        vectorExecute: vectorExecuted,
      });
    });

    it("reads fuseWith() options a class exposes through prototype getters, nested weights included, as it reads the same plain object", async (ctx) => {
      const store = storeWith(context, ctx, "hybrid");
      // The full-text leg ranks r1 first, the vector leg ranks r5 first, so
      // only the weights decide the fused order.
      for (const [index, [id, title, category]] of RANKED_ARTICLES.entries()) {
        await store.nodes.Article.create(
          {
            title,
            body: "notes",
            category,
            published: true,
            embedding: embeddingAt(0.3 * (RANKED_ARTICLES.length - 1 - index)),
          },
          { id },
        );
      }
      class Weights {
        readonly #vector: number;
        readonly #fulltext: number;
        constructor(vector: number, fulltext: number) {
          this.#vector = vector;
          this.#fulltext = fulltext;
        }
        get vector(): number {
          return this.#vector;
        }
        get fulltext(): number {
          return this.#fulltext;
        }
      }
      class Fusion {
        readonly #k: number;
        readonly #weights: Weights;
        constructor(k: number, weights: Weights) {
          this.#k = k;
          this.#weights = weights;
        }
        get k(): number {
          return this.#k;
        }
        get weights(): Weights {
          return this.#weights;
        }
      }
      const query = (fusion: HybridFusionOptions) =>
        store
          .query()
          .from("Article", "a")
          .whereNode("a", (a) =>
            a.$fulltext
              .matches("climate", 10)
              .and(a.embedding.similarTo(QUERY_VECTOR, 10)),
          )
          .fuseWith(fusion)
          .select((row) => ({ id: row.a.id }));
      const outcomes = [];
      for (const [vector, fulltext] of [
        [1, 0],
        [0, 1],
      ] as const) {
        const plain = query({ k: 1, weights: { vector, fulltext } });
        const getters = query(new Fusion(1, new Weights(vector, fulltext)));
        const plainFirst = await plain.paginate({ first: 2 });
        const gettersFirst = await getters.paginate({ first: 2 });
        outcomes.push({
          weights: { vector, fulltext },
          plain: await executedIds(plain),
          getters: await executedIds(getters),
          sameCursor: gettersFirst.nextCursor === plainFirst.nextCursor,
        });
      }
      const refusal = (() => {
        try {
          query(new Fusion(-1, new Weights(1, 1)));
          return "accepted";
        } catch (error) {
          return error instanceof ValidationError ? "ValidationError" : error;
        }
      })();
      expect({ outcomes, refusal }).toEqual({
        outcomes: [
          {
            weights: { vector: 1, fulltext: 0 },
            plain: ["r5", "r4", "r3", "r2", "r1"],
            getters: ["r5", "r4", "r3", "r2", "r1"],
            sameCursor: true,
          },
          {
            weights: { vector: 0, fulltext: 1 },
            plain: ["r1", "r2", "r3", "r4", "r5"],
            getters: ["r1", "r2", "r3", "r4", "r5"],
            sameCursor: true,
          },
        ],
        refusal: "ValidationError",
      });
    });

    it("pages a hybrid search whose fused score is past the largest double exactly as execute() orders it", async (ctx) => {
      const store = storeWith(context, ctx, "hybrid");
      await seedRanked(store);
      // Valid fusion options whose fused score, weight / (k + rank) summed
      // over both legs, exceeds the largest double: PostgreSQL computes it as
      // NUMERIC, SQLite as REAL, where it is an infinity.
      const query = () =>
        searchArticles(store, { kind: "hybrid" })
          .fuseWith({
            k: 0.5,
            weights: { vector: Number.MAX_VALUE, fulltext: Number.MAX_VALUE },
          })
          .select((row) => ({ id: row.a.id }));
      const executed = await executedIds(query());
      expect(executed.toSorted()).toEqual(["r1", "r2", "r3", "r4", "r5"]);
      expect({
        forward: await walk(store, query, "paginate", "forward", 1),
        backward: await walk(store, query, "page", "backward", 2),
        batched: await walk(store, query, "batchOnce", "forward", 2),
        stream: await walk(store, query, "stream", "forward", 1),
      }).toEqual({
        forward: executed,
        backward: executed,
        batched: executed,
        stream: executed,
      });
    });

    it("pages a hybrid search whose fused scores are large finite doubles exactly as execute() orders it, one row a page", async (ctx) => {
      const store = storeWith(context, ctx, "hybrid");
      // Every order of the vector leg against the full-text leg, so the
      // fused scores take every sum of two ordinals' shares, ties included.
      const titles = [
        "climate climate climate",
        "climate climate report",
        "climate and a longer report",
      ];
      const angleOrders = [
        [0, 0.3, 0.6],
        [0, 0.6, 0.3],
        [0.3, 0, 0.6],
        [0.3, 0.6, 0],
        [0.6, 0, 0.3],
        [0.6, 0.3, 0],
      ];
      // Fused scores near 1e126: weight / (1 + ordinal) summed over the legs.
      const weight = 2.1720897273118987e126;
      const outcomes = [];
      for (const [order, angles] of angleOrders.entries()) {
        const category = `large${order}`;
        for (const [index, title] of titles.entries()) {
          await store.nodes.Article.create(
            {
              title,
              body: "notes",
              category,
              published: true,
              embedding: embeddingAt(angles[index] ?? 0),
            },
            { id: `h${order}${index}` },
          );
        }
        const query = () =>
          searchArticles(store, { kind: "hybrid", category })
            .fuseWith({ k: 1, weights: { vector: weight, fulltext: weight } })
            .select((row) => ({ id: row.a.id }));
        const executed = await executedIds(query());
        outcomes.push({
          order,
          sorted: executed.toSorted(),
          forward: await walk(store, query, "paginate", "forward", 1),
          backward: await walk(store, query, "page", "backward", 1),
          batched: await walk(store, query, "batchOnce", "forward", 1),
          stream: await walk(store, query, "stream", "forward", 1),
          executed,
        });
      }
      expect(outcomes).toEqual(
        outcomes.map(({ order, executed }) => ({
          order,
          sorted: [`h${order}0`, `h${order}1`, `h${order}2`],
          forward: executed,
          backward: executed,
          batched: executed,
          stream: executed,
          executed,
        })),
      );
    });

    it("pages a vector search whose distance is infinite exactly as execute() orders it", async (ctx) => {
      const store = storeWith(context, ctx, "vector");
      await seedRanked(store);
      // Finite single-precision components whose squared L2 distance from
      // the query overflows: the engine returns an infinite distance.
      for (const [id, sign] of [
        ["i1", 1],
        ["i2", -1],
      ] as const) {
        await store.nodes.Article.create(
          {
            title: "climate",
            body: "notes",
            category: "inf",
            published: true,
            embedding: [sign * 3e38, sign * 3e38, sign * 3e38, sign * 3e38],
          },
          { id },
        );
      }
      const query = () =>
        store
          .query()
          .from("Article", "a")
          .whereNode("a", (a) =>
            a.embedding.similarTo(QUERY_VECTOR, 10, { metric: "l2" }),
          )
          .select((row) => ({ id: row.a.id }));
      const executed = await executedIds(query());
      expect(executed.toSorted()).toEqual([
        "i1",
        "i2",
        "r1",
        "r2",
        "r3",
        "r4",
        "r5",
      ]);
      expect({
        forward: await walk(store, query, "paginate", "forward", 1),
        backward: await walk(store, query, "page", "backward", 1),
        batched: await walk(store, query, "batchOnce", "forward", 2),
        stream: await walk(store, query, "stream", "forward", 1),
      }).toEqual({
        forward: executed,
        backward: executed,
        batched: executed,
        stream: executed,
      });
    });

    it("refuses a relevance key outside what its database can represent before it reaches the database", async (ctx) => {
      const store = context.getStore();
      const kinds = SEARCH_KINDS.filter((kind) =>
        capabilitiesOf(kind).every(
          (capability) =>
            store.backend.capabilities[capability]?.supported === true,
        ),
      );
      if (kinds.length === 0) ctx.skip();
      await seedRanked(store);
      for (const kind of kinds) {
        const query = () => orderedSearch(store, { kind }, "relevance");
        const first = await query().paginate({ first: 2 });
        const json = decodeCursorJson(requireCursor(first.nextCursor));
        const vals = json["vals"] as unknown[];
        const forge = (value: string) =>
          encodeCursorJson({ ...json, vals: [value, ...vals.slice(1)] });
        // A key is compared in the type its source computes: a double for a
        // rank or distance on every engine and for SQLite's fused score, a
        // NUMERIC for PostgreSQL's fused score. PostgreSQL reads a full-text
        // rank's text as both a double and a NUMERIC (a custom strategy's
        // rank may be either), so its text must be both.
        const keyIsNumeric =
          kind === "hybrid" && store.backend.dialect === "postgres";
        const keyReadsAsNumeric =
          keyIsNumeric ||
          (kind === "fulltext" && store.backend.dialect === "postgres");
        // Out of range for a NUMERIC (and so for a double): more integer or
        // fraction digits than it holds, and their negatives.
        const outsideEveryKey = [
          "1e200000",
          "-1e200000",
          "1e-20000",
          "-1e-20000",
        ];
        for (const forged of outsideEveryKey) {
          await expectSearchCursorRefusal(() =>
            query().paginate({ first: 2, after: forge(forged) }),
          );
          await expectSearchCursorRefusal(() =>
            query()
              .page({ last: 2, before: forge(forged) })
              .execute(),
          );
        }
        // Out of range for a double (and so for every narrower type):
        // overflow, underflow to zero, and their negatives. Refused where
        // the key is a double; where it is a NUMERIC, positions above every
        // fused score (the score sorts descending, so every row follows it)
        // and below every one.
        const outsideDouble = ["1e9999", "-1e9999", "1e-400", "-1e-400"];
        const executed = await executedIds(query());
        const outcomes = [];
        for (const forged of outsideDouble) {
          outcomes.push(
            await readOrRefusal(() =>
              query().paginate({ first: 2, after: forge(forged) }),
            ),
            await readOrRefusal(() =>
              query()
                .page({ last: 2, before: forge(forged) })
                .execute(),
            ),
          );
        }
        expect({ kind, outcomes }).toEqual({
          kind,
          outcomes:
            keyIsNumeric ?
              [
                executed.slice(0, 2),
                [],
                [],
                executed.slice(-2),
                [],
                executed.slice(-2),
                [],
                executed.slice(-2),
              ]
            : outsideDouble.flatMap(() => [
                SEARCH_CURSOR_MISMATCH,
                SEARCH_CURSOR_MISMATCH,
              ]),
        });
        // A double that a NUMERIC cannot hold as written: a NUMERIC keeps
        // every written fraction digit (less the exponent), trailing zeros
        // and a zero's included, and holds at most 16383 of them. Refused
        // where the key reads as a NUMERIC; a valid position (0 or 1) where
        // it is a PostgreSQL double. SQLite carries a key only as its exact binary
        // text, so it refuses every decimal text as text it never renders.
        const outsideNumericScale = [
          "0e-20000",
          `0.${"0".repeat(20_000)}`,
          `1.${"0".repeat(16_384)}`,
          `1.5${"0".repeat(16_383)}e-1`,
        ];
        const scaleOutcomes = [];
        for (const forged of outsideNumericScale) {
          scaleOutcomes.push(
            await readOrRefusal(() =>
              query().paginate({ first: 2, after: forge(forged) }),
            ).then((outcome) =>
              outcome === SEARCH_CURSOR_MISMATCH ? outcome : "page",
            ),
          );
        }
        expect({ kind, scaleOutcomes }).toEqual({
          kind,
          scaleOutcomes: outsideNumericScale.map(() =>
            keyReadsAsNumeric || store.backend.dialect === "sqlite" ?
              SEARCH_CURSOR_MISMATCH
            : "page",
          ),
        });
        // Representable as a double but not as PostgreSQL's `real` (the type
        // `ts_rank_cd` returns): a valid position past every row, carried as
        // the dialect renders the key.
        const large = encodeCursorJson({
          ...json,
          vals: [await renderedRelevanceKey(store, 1e39), ...vals.slice(1)],
        });
        const page = await query().paginate({ first: 2, after: large });
        // Past every distance, so no vector row follows it; a rank or fused
        // score sorts descending, so every row follows it, from the first.
        expect({ kind, rows: page.data.map((row) => row.id) }).toEqual({
          kind,
          rows: kind === "vector" ? [] : executed.slice(0, 2),
        });
      }
    });

    it("pages a valid cursor or refuses it with a ValidationError, never a database error, for arbitrary and mutated cursors", async (ctx) => {
      const store = context.getStore();
      const kinds = SEARCH_KINDS.filter((kind) =>
        capabilitiesOf(kind).every(
          (capability) =>
            store.backend.capabilities[capability]?.supported === true,
        ),
      );
      if (kinds.length === 0) ctx.skip();
      await seedRanked(store);
      const issued = new Map<SearchKind, Record<string, unknown>>();
      for (const kind of kinds) {
        const first = await orderedSearch(
          store,
          { kind },
          "category asc",
        ).paginate({ first: 2 });
        issued.set(kind, decodeCursorJson(requireCursor(first.nextCursor)));
      }
      // Control characters (NUL among them) and lone surrogates, which a
      // database's text may not hold or a driver re-encodes.
      const awkwardText = fc.string({
        unit: fc
          .oneof(
            fc.integer({ min: 0, max: 0x1f }),
            fc.integer({ min: 0xd8_00, max: 0xdf_ff }),
            fc.integer({ min: 0x20, max: 0x7e }),
          )
          .map((code) => String.fromCodePoint(code)),
        maxLength: 6,
      });
      const scalar = fc.oneof(
        fc.string(),
        awkwardText,
        fc.double(),
        fc.integer(),
        fc.boolean(),
        // eslint-disable-next-line unicorn/no-null -- a JSON null in the cursor
        fc.constant(null),
        fc.constantFrom(
          "1e9999",
          "-1e9999",
          "1e-400",
          "1e39",
          "NaN",
          "Infinity",
          "-Infinity",
          "0x10",
          " 0.5",
          "0.5 ",
          "",
          "-0",
          `0.${"3".repeat(2000)}`,
          "9".repeat(400),
          // Ids and other text a number parser or SQLite's literal reader
          // takes for a number or an infinity, for every text-typed
          // position (a hybrid node-id key, a text field key).
          "Inf",
          "-Inf",
          "9e999",
          "0",
          "1e3",
        ),
      );
      const value = fc.oneof(
        scalar,
        fc.array(scalar, { maxLength: 2 }),
        fc.dictionary(fc.string(), scalar, { maxKeys: 2 }),
      );
      const cursorArbitrary = fc.oneof(
        fc.string().map((text) => ({ kind: "text", cursor: text }) as const),
        fc
          .record({
            kind: fc.constantFrom(...kinds),
            index: fc.nat(),
            value,
            field: fc.constantFrom("vals", "cols", "s", "d", "v"),
          })
          .map(({ kind, index, value: replacement, field }) => {
            const json = issued.get(kind) ?? {};
            const original = json[field];
            const mutated =
              Array.isArray(original) ?
                original.map((entry: unknown, position) =>
                  position === index % original.length ? replacement : entry,
                )
              : replacement;
            return {
              kind: "mutated",
              search: kind,
              cursor: encodeCursorJson({ ...json, [field]: mutated }),
            } as const;
          }),
      );
      await fc.assert(
        fc.asyncProperty(
          cursorArbitrary,
          fc.constantFrom<"after" | "before">("after", "before"),
          async (forged, position) => {
            const kind = forged.kind === "text" ? kinds[0] : forged.search;
            const query = orderedSearch(
              store,
              { kind: kind ?? "fulltext" },
              "category asc",
            );
            const outcome = await query
              .paginate(
                position === "after" ?
                  { first: 2, after: forged.cursor }
                : { last: 2, before: forged.cursor },
              )
              .then(
                () => "page",
                (error: unknown) => error,
              );
            expect(
              outcome === "page" || outcome instanceof ValidationError ?
                "page or ValidationError"
              : outcome,
            ).toBe("page or ValidationError");
          },
        ),
        { numRuns: propertyRuns({ ci: 200, local: 150 }) },
      );
    });

    it("carries every finite double as a relevance key and as a batched numeric key back exactly", async () => {
      const { backend } = context.getStore();
      const dialect = getDialect(backend.dialect);
      const { value, select, bind, compare } = dialect.relevanceCursorKey;
      const source = "vector_distance" as const;
      async function readRow(
        fragment: ReturnType<typeof sql>,
      ): Promise<Record<string, unknown>> {
        const [row] = await backend.execute<Record<string, unknown>>(
          asCompiledRowsSql(fragment),
        );
        return row ?? {};
      }
      // A key is carried exactly when the cursor's comparison finds the
      // double the statement computed equal to the value the cursor binds,
      // and when a batch envelope's key reads back as that double.
      async function carried(double: number) {
        const key = value(sql`${double}`, source);
        const rendered = await readRow(
          sql`WITH r AS (SELECT ${key} AS ${sql.identifier(oneStatementBatchOrderColumn(0))}, ${dialect.batchExactDouble(key)} AS ${sql.identifier(oneStatementBatchExactDoubleColumn(0))}, 1 AS o) SELECT ${select(key, source)} AS key_text, ${dialect.orderedRowsJsonArray("r", [oneStatementBatchOrderColumn(0), oneStatementBatchExactDoubleColumn(0)], "o")} AS batch`,
        );
        const text = rendered["key_text"];
        const bound = typeof text === "string" ? bind(text, source) : undefined;
        const comparison =
          bound === undefined ? undefined : (
            await readRow(
              sql`SELECT CASE WHEN ${compare(value(sql`${double}`, source), source, "=", bound)} THEN 'equal' ELSE 'unequal' END AS outcome`,
            )
          );
        const compared = comparison?.["outcome"];
        const envelope = rendered["batch"];
        const [batchRow] = (
          typeof envelope === "string" ?
            JSON.parse(envelope)
          : envelope) as readonly Readonly<Record<string, unknown>>[];
        const batched =
          batchRow === undefined ? undefined : (
            readOneStatementBatchKey(batchRow, 0)
          );
        return {
          compared,
          batched: batched === double ? "equal" : batched,
        };
      }
      const boundaries = [
        Number.MIN_VALUE,
        -Number.MIN_VALUE,
        3 * Number.MIN_VALUE,
        2 ** -1022 - Number.MIN_VALUE,
        2 ** -1022,
        2 ** -1024,
        2 ** -768,
        2 ** -256,
        1 - 2 ** -53,
        1,
        2 ** 32 - 2 ** -20,
        2 ** 32,
        2 ** 256,
        2 ** 768,
        Number.MAX_VALUE,
        -Number.MAX_VALUE,
        0.1,
        0.30000000000000004,
        2.1720897273118987e126 / 3,
        0,
      ];
      const expected = { compared: "equal", batched: "equal" };
      for (const double of boundaries)
        expect({ double, ...(await carried(double)) }).toEqual({
          double,
          ...expected,
        });
      await fc.assert(
        fc.asyncProperty(
          fc.double({ noNaN: true, noDefaultInfinity: true }),
          async (double) => {
            expect({ double, ...(await carried(double)) }).toEqual({
              double,
              ...expected,
            });
          },
        ),
        { numRuns: propertyRuns({ ci: 300, local: 200 }) },
      );
    });

    it("pages a stored number key of the largest 64-bit integer exactly, or refuses to issue a cursor for it", async () => {
      const store = await context.createStore(scoredSearchGraph);
      for (const index of [0, 1, 2]) {
        await store.nodes.SpScored.create(
          { title: "climate report", embedding: embeddingAt(0.4), weight: 1 },
          { id: `x${index}` },
        );
      }
      // JavaScript cannot write 9223372036854775807, so the key is stored by
      // SQL, as JSON another writer stored would hold it. JavaScript reads it
      // as 2 ** 63, which compares above the stored integer on every dialect
      // (SQLite holds 2 ** 63 as a REAL; PostgreSQL's jsonb number is exact).
      const nodes = requireDefined(store.backend.tableNames).nodes;
      const largest = "9223372036854775807";
      await store.backend.execute(
        asCompiledRowsSql(
          sql.raw(
            store.backend.dialect === "postgres" ?
              `UPDATE "${nodes}" SET props = jsonb_set(props, '{weight}', '${largest}'::jsonb) WHERE kind = 'SpScored' RETURNING id`
            : `UPDATE "${nodes}" SET props = json_set(props, '$.weight', ${largest}) WHERE kind = 'SpScored' RETURNING id`,
          ),
        ),
      );
      const query = () =>
        store
          .query()
          .from("SpScored", "s")
          .orderBy("s", "weight", "asc")
          .select((row) => ({ id: row.s.id }));
      const observed = await walkOneByOne(query).then(
        (ids) => (ids.join(",") === "x0,x1,x2" ? "exact or refused" : ids),
        (error: unknown) =>
          (
            error instanceof ConfigurationError &&
            error.details["code"] === "CURSOR_KEY_UNREPRESENTABLE"
          ) ?
            "exact or refused"
          : failureName(error),
      );
      expectObservation({
        lane: { driver: context.driver },
        observed,
        correct: "exact or refused",
        defects: [
          {
            label:
              "known defect fix-search-pagination-fix9-int64-max-cursor-key (a stored key of the largest 64-bit integer reads back as 2 ** 63, which the cursor carries and compares above the stored key, so a walk skips the rows tied on it)",
            on: {
              driver: [
                "better-sqlite3",
                "pglite",
                "node-postgres",
                "postgres-js",
              ],
            },
            today: ["x0"],
          },
          {
            label:
              "known defect fix-search-pagination-fix7-libsql-unsafe-integer (libSQL's driver throws a RangeError reading a selected integer past Number.MAX_SAFE_INTEGER)",
            on: { driver: ["libsql"] },
            today:
              "Error: RangeError: Received integer which cannot be safely represented as a JavaScript number",
          },
        ],
      });
    });

    it("pages a search over a stored number key of the largest 64-bit integer exactly, or refuses to issue a cursor for it", async () => {
      const store = await context.createStore(scoredSearchGraph);
      if (store.backend.capabilities.fulltext?.supported !== true) return;
      for (const index of [0, 1, 2]) {
        await store.nodes.SpScored.create(
          { title: "climate report", embedding: embeddingAt(0.4), weight: 1 },
          { id: `x${index}` },
        );
      }
      // Stored by SQL, as the plain-query case above stores it: JavaScript
      // reads 9223372036854775807 as 2 ** 63, which compares above it.
      const nodes = requireDefined(store.backend.tableNames).nodes;
      const largest = "9223372036854775807";
      await store.backend.execute(
        asCompiledRowsSql(
          sql.raw(
            store.backend.dialect === "postgres" ?
              `UPDATE "${nodes}" SET props = jsonb_set(props, '{weight}', '${largest}'::jsonb) WHERE kind = 'SpScored' RETURNING id`
            : `UPDATE "${nodes}" SET props = json_set(props, '$.weight', ${largest}) WHERE kind = 'SpScored' RETURNING id`,
          ),
        ),
      );
      const query = () =>
        store
          .query()
          .from("SpScored", "s")
          .whereNode("s", (s) => s.$fulltext.matches("climate", 10))
          .orderBy("s", "weight", "asc")
          .select((row) => ({ id: row.s.id }));
      const walked = query as unknown as () => SearchQuery;
      const executed = await executedIds(walked());
      expect([...executed].toSorted()).toEqual(["x0", "x1", "x2"]);
      const outcomes: Record<string, unknown> = {};
      for (const terminal of TERMINALS) {
        for (const direction of ["forward", "backward"] as const) {
          outcomes[`${terminal} ${direction}`] = await walk(
            store as unknown as SearchStore,
            walked,
            terminal,
            direction,
            1,
          ).then(
            (ids) =>
              ids.join(",") === executed.join(",") ? "exact or refused" : ids,
            (error: unknown) =>
              (
                error instanceof ConfigurationError &&
                error.details["code"] === "CURSOR_KEY_UNREPRESENTABLE"
              ) ?
                "exact or refused"
              : failureName(error),
          );
        }
      }
      expectObservation({
        lane: { driver: context.driver },
        observed: outcomes,
        correct: Object.fromEntries(
          Object.keys(outcomes).map((key) => [key, "exact or refused"]),
        ),
        defects: [
          {
            label:
              "known defect fix-search-pagination-fix7-libsql-unsafe-integer (libSQL's driver throws a RangeError reading a selected integer past Number.MAX_SAFE_INTEGER)",
            on: { driver: ["libsql"] },
            // A batched page reads its keys out of a JSON envelope, which
            // the driver never decodes as an integer.
            today: Object.fromEntries(
              Object.keys(outcomes).map((key) => [
                key,
                key.startsWith("batchOnce") ? "exact or refused" : (
                  "Error: RangeError: Received integer which cannot be safely represented as a JavaScript number"
                ),
              ]),
            ),
          },
        ],
      });
    });

    it("pages a number key past 2^53 exactly, or refuses at the page that would issue a cursor it cannot carry", async () => {
      const store = await context.createStore(scoredSearchGraph);
      // 10 ** 17 + 16 is written to JSON as 100000000000000020, which SQLite
      // reads back as that 64-bit integer, not as the double the row holds.
      const large = 10 ** 17 + 16;
      for (const [index, weight] of [1, large, large, 2].entries()) {
        await store.nodes.SpScored.create(
          { title: "climate report", embedding: embeddingAt(0.4), weight },
          { id: `w${index}` },
        );
      }
      const searchable =
        store.backend.capabilities.fulltext?.supported === true;
      const outcomes: Record<string, unknown> = {};
      for (const search of searchable ? [false, true] : [false]) {
        const query = () => {
          const from = store.query().from("SpScored", "s");
          const searched =
            search ?
              from.whereNode("s", (s) => s.$fulltext.matches("climate", 10))
            : from;
          return searched
            .orderBy("s", "weight", "asc")
            .select((row) => ({ id: row.s.id }));
        };
        const walked = query as unknown as () => SearchQuery;
        const executed = await executedIds(walked());
        for (const terminal of TERMINALS) {
          for (const direction of ["forward", "backward"] as const) {
            outcomes[
              `${search ? "search" : "plain"} ${terminal} ${direction}`
            ] = await walk(
              store as unknown as SearchStore,
              walked,
              terminal,
              direction,
              1,
            ).then(
              (ids) => (ids.join(",") === executed.join(",") ? "exact" : ids),
              (error: unknown) => {
                if (error instanceof ConfigurationError)
                  return error.details["code"];
                const cause = (error as { cause?: unknown }).cause;
                if (cause instanceof RangeError) return "RangeError";
                throw error;
              },
            );
          }
        }
      }
      // A cursor carrying such a key (forged, or issued by a release that
      // carried it) cannot have been issued for the query on SQLite, and is
      // refused as one that was not; PostgreSQL positions it.
      const plain = () =>
        store
          .query()
          .from("SpScored", "s")
          .orderBy("s", "weight", "asc")
          .select((row) => ({ id: row.s.id }));
      const first = await plain().paginate({ first: 1 });
      const json = decodeCursorJson(requireCursor(first.nextCursor));
      const forged = encodeCursorJson({
        ...json,
        vals: [large, ...(json["vals"] as unknown[]).slice(1)],
      });
      const resumed = await plain()
        .paginate({ first: 1, after: forged })
        .then(
          (page) => page.data.map((row) => row.id),
          (error: unknown) =>
            error instanceof ValidationError ? "ValidationError" : error,
        );
      expect({ dialect: store.backend.dialect, resumed }).toEqual({
        dialect: store.backend.dialect,
        resumed:
          store.backend.dialect === "postgres" ? ["w1"] : "ValidationError",
      });
      // PostgreSQL compares the property as the double the row holds. SQLite
      // holds it as an integer no JavaScript number equals, so the page
      // whose row a cursor would position at it refuses to issue one
      // (forward, the page reaching w1; backward, the first page, w2),
      // rather than returning a cursor that repeats w1 forward and skips it
      // backward, as main does.
      const outcome =
        store.backend.dialect === "postgres" ?
          "exact"
        : "CURSOR_KEY_UNREPRESENTABLE";
      const correct = Object.fromEntries(
        Object.keys(outcomes).map((key) => [key, outcome]),
      );
      expectObservation({
        lane: { driver: context.driver },
        observed: outcomes,
        correct,
        defects: [
          {
            label:
              "known defect fix-search-pagination-fix7-libsql-unsafe-integer (libSQL's driver throws a RangeError reading a selected integer past Number.MAX_SAFE_INTEGER)",
            on: { driver: ["libsql"] },
            // A batched page reads its keys from the JSON envelope instead.
            today: Object.fromEntries(
              Object.keys(outcomes).map((key) => [
                key,
                key.includes("batchOnce") ?
                  "CURSOR_KEY_UNREPRESENTABLE"
                : "RangeError",
              ]),
            ),
          },
        ],
      });
    });

    it("returns a page that needs no cursor for its row past 2^53, issuing only the cursors the page returns", async () => {
      const store = await context.createStore(scoredSearchGraph);
      // As above, SQLite holds 10 ** 17 + 16 as an integer no cursor carries.
      // Descending, it is the first row: a forward first page issues no
      // cursor, and a backward last page only the next cursor, for w0.
      const large = 10 ** 17 + 16;
      for (const [index, weight] of [1, large].entries()) {
        await store.nodes.SpScored.create(
          { title: "climate report", embedding: embeddingAt(0.4), weight },
          { id: `w${index}` },
        );
      }
      const searchable =
        store.backend.capabilities.fulltext?.supported === true;
      const outcomes: Record<string, unknown> = {};
      for (const search of searchable ? [false, true] : [false]) {
        const query = () => {
          const from = store.query().from("SpScored", "s");
          const searched =
            search ?
              from.whereNode("s", (s) => s.$fulltext.matches("climate", 10))
            : from;
          return searched
            .orderBy("s", "weight", "desc")
            .select((row) => ({ id: row.s.id }));
        };
        const walked = query as unknown as () => SearchQuery;
        const executed = await executedIds(walked());
        expect(executed).toEqual(["w1", "w0"]);
        for (const terminal of TERMINALS) {
          for (const direction of ["forward", "backward"] as const) {
            outcomes[
              `${search ? "search" : "plain"} ${terminal} ${direction}`
            ] = await walk(
              store as unknown as SearchStore,
              walked,
              terminal,
              direction,
              10,
            ).then(
              (ids) => (ids.join(",") === executed.join(",") ? "exact" : ids),
              (error: unknown) => {
                if (error instanceof ConfigurationError)
                  return error.details["code"];
                const cause = (error as { cause?: unknown }).cause;
                if (cause instanceof RangeError) return "RangeError";
                throw error;
              },
            );
          }
        }
      }
      const correct = Object.fromEntries(
        Object.keys(outcomes).map((key) => [key, "exact"]),
      );
      expectObservation({
        lane: { driver: context.driver },
        observed: outcomes,
        correct,
        defects: [
          {
            label:
              "known defect fix-search-pagination-fix7-libsql-unsafe-integer (libSQL's driver throws a RangeError reading a selected integer past Number.MAX_SAFE_INTEGER)",
            on: { driver: ["libsql"] },
            // A batched page reads its keys from the JSON envelope instead.
            today: Object.fromEntries(
              Object.keys(outcomes).map((key) => [
                key,
                key.includes("batchOnce") ? "exact" : "RangeError",
              ]),
            ),
          },
        ],
      });
    });

    it("returns a last forward page past a cursor whose furthest row's key is past 2^53, checking its advance without issuing a cursor for it", async () => {
      const store = await context.createStore(scoredSearchGraph);
      // Ascending, 10 ** 17 + 16 is the last row: a page of two rows read
      // past the first row's cursor returns a previous cursor for w1 and no
      // next cursor, and must still check that it advanced past w0.
      const large = 10 ** 17 + 16;
      for (const [index, weight] of [1, 2, large].entries()) {
        await store.nodes.SpScored.create(
          { title: "climate report", embedding: embeddingAt(0.4), weight },
          { id: `w${index}` },
        );
      }
      const searchable =
        store.backend.capabilities.fulltext?.supported === true;
      const outcomes: Record<string, unknown> = {};
      for (const search of searchable ? [false, true] : [false]) {
        const query = () => {
          const from = store.query().from("SpScored", "s");
          const searched =
            search ?
              from.whereNode("s", (s) => s.$fulltext.matches("climate", 10))
            : from;
          return searched
            .orderBy("s", "weight", "asc")
            .select((row) => ({ id: row.s.id }));
        };
        const walked = query as unknown as () => SearchQuery;
        const executed = await executedIds(walked());
        expect(executed).toEqual(["w0", "w1", "w2"]);
        for (const terminal of ["paginate", "page", "batchOnce"] as const) {
          const searchStore = store as unknown as SearchStore;
          outcomes[`${search ? "search" : "plain"} ${terminal}`] =
            await readPage(searchStore, walked, terminal, { first: 1 })
              .then((first) =>
                readPage(searchStore, walked, terminal, {
                  first: 2,
                  after: requireCursor(first.nextCursor),
                }).then((second) => [first, second] as const),
              )
              .then(
                ([first, second]) => {
                  const ids = [...first.data, ...second.data].map(
                    (row) => row.id,
                  );
                  return (
                      ids.join(",") === executed.join(",") &&
                        second.nextCursor === undefined &&
                        !second.hasNextPage &&
                        second.prevCursor !== undefined
                    ) ?
                      "exact"
                    : ids;
                },
                (error: unknown) => {
                  if (error instanceof ConfigurationError)
                    return error.details["code"];
                  const cause = (error as { cause?: unknown }).cause;
                  if (cause instanceof RangeError) return "RangeError";
                  throw error;
                },
              );
        }
      }
      const correct = Object.fromEntries(
        Object.keys(outcomes).map((key) => [key, "exact"]),
      );
      expectObservation({
        lane: { driver: context.driver },
        observed: outcomes,
        correct,
        defects: [
          {
            label:
              "known defect fix-search-pagination-fix7-libsql-unsafe-integer (libSQL's driver throws a RangeError reading a selected integer past Number.MAX_SAFE_INTEGER)",
            on: { driver: ["libsql"] },
            // A batched page reads its keys from the JSON envelope instead.
            today: Object.fromEntries(
              Object.keys(outcomes).map((key) => [
                key,
                key.includes("batchOnce") ? "exact" : "RangeError",
              ]),
            ),
          },
        ],
      });
    });

    it("pages a search and a plain query ordered by a field typed as a string or a number holding adjacent doubles exactly as execute() orders them, batched or not", async (ctx) => {
      storeWith(context, ctx, "fulltext");
      const store = await context.createStore(adjacentSearchGraph);
      // A plain query's cursor over a field of unknown type carries the
      // row's JSON value, which PostgreSQL compares with its own text of the
      // number (`-5e-324` against the jsonb numeric's full decimal): the
      // main defect the test of the value its ORDER BY sorts pins as
      // fix5-mixed-key. A search's cursor carries the sorted text instead.
      const plainArm = store.backend.dialect === "sqlite";
      // A key a cursor cannot carry (an integer past 2^53 that SQLite holds
      // as a 64-bit integer) is refused at the page that would issue it; the
      // test of a number key past 2^53 holds that refusal.
      const { capabilities } = getDialect(store.backend.dialect);
      const keysCarried = (double: number) =>
        [
          double,
          adjacentDouble(double, -1),
          adjacentDouble(double, 1),
          Math.trunc(double),
        ].every((key) => cursorCarriesFieldKeyExactly(key, capabilities));
      let run = 0;
      await fc.assert(
        fc.asyncProperty(
          fc.record({
            base: fc
              .double({ noNaN: true, noDefaultInfinity: true })
              .filter(
                (double) =>
                  Math.abs(double) < Number.MAX_VALUE &&
                  !Object.is(double, -0) &&
                  keysCarried(double),
              ),
            ranks: fc.array(
              fc.constantFrom("down", "base", "up", "text", "integer"),
              { minLength: 2, maxLength: 6 },
            ),
            search: plainArm ? fc.boolean() : fc.constant(true),
            order: fc.constantFrom<"asc" | "desc">("asc", "desc"),
            terminal: fc.constantFrom<Exclude<Terminal, "stream">>(
              "paginate",
              "page",
              "batchOnce",
            ),
            direction: fc.constantFrom<"forward" | "backward">(
              "forward",
              "backward",
            ),
            pageSize: fc.integer({ min: 1, max: 3 }),
          }),
          async (plan) => {
            run += 1;
            const runName = `run${run}`;
            for (const [index, choice] of plan.ranks.entries()) {
              const rank =
                choice === "down" ? adjacentDouble(plan.base, -1)
                : choice === "up" ? adjacentDouble(plan.base, 1)
                : choice === "text" ? String(plan.base)
                : choice === "integer" ? Math.trunc(plan.base) || 1
                : plan.base;
              await store.nodes.SpAdjacent.create(
                { title: "climate report", run: runName, rank },
                { id: `${runName}-${index}` },
              );
            }
            const query = () => {
              const from = store
                .query()
                .from("SpAdjacent", "m")
                .whereNode("m", (m) => m.run.eq(runName));
              const searched =
                plan.search ?
                  from.whereNode("m", (m) => m.$fulltext.matches("climate", 50))
                : from;
              return searched
                .orderBy("m", "rank", plan.order)
                .select((row) => ({ id: row.m.id }));
            };
            const walked = query as unknown as () => SearchQuery;
            const searchStore = store as unknown as SearchStore;
            const executed = await executedIds(walked());
            expect(executed).toHaveLength(plan.ranks.length);
            expect(
              await walk(
                searchStore,
                walked,
                plan.terminal,
                plan.direction,
                plan.pageSize,
              ),
            ).toEqual(executed);
          },
        ),
        { numRuns: propertyRuns({ ci: 60, local: 40 }) },
      );
    });

    it("concatenated pages equal execute() for random corpora with duplicate scores", async (ctx) => {
      const store = context.getStore();
      const capabilities = store.backend.capabilities;
      const kinds = SEARCH_KINDS.filter((kind) =>
        capabilitiesOf(kind).every(
          (capability) => capabilities[capability]?.supported === true,
        ),
      );
      if (kinds.length === 0) ctx.skip();
      let run = 0;
      await fc.assert(
        fc.asyncProperty(
          fc.record({
            // Few distinct texts and angles: scores repeat on every leg.
            articles: fc.array(
              fc.record({
                title: fc.constantFrom(
                  "climate",
                  "climate climate",
                  "climate report",
                  "solar climate notes",
                ),
                // "zero": a zero embedding, whose cosine distance is undefined.
                angle: fc.constantFrom<number | "zero">(
                  0,
                  0.2,
                  0.2,
                  0.5,
                  "zero",
                ),
                body: fc.constantFrom("alpha", "beta"),
              }),
              { minLength: 1, maxLength: 9 },
            ),
            kind: fc.constantFrom(...kinds),
            k: fc.integer({ min: 1, max: 10 }),
            ordering: fc.constantFrom<"relevance" | "body asc" | "body desc">(
              "relevance",
              "body asc",
              "body desc",
            ),
            terminal: fc.constantFrom<Terminal>(
              "paginate",
              "page",
              "batchOnce",
              "stream",
            ),
            direction: fc.constantFrom<"forward" | "backward">(
              "forward",
              "backward",
            ),
            pageSize: fc.integer({ min: 1, max: 4 }),
          }),
          async (plan) => {
            run += 1;
            // Each run's rows carry their own category, which the query
            // filters on, so runs never see each other's rows.
            const category = `run${run}`;
            for (const article of plan.articles) {
              await store.nodes.Article.create({
                title: article.title,
                body: article.body,
                category,
                published: true,
                embedding:
                  article.angle === "zero" ?
                    [0, 0, 0, 0]
                  : embeddingAt(article.angle),
              });
            }
            const query = () => {
              const search = searchArticles(store, {
                kind: plan.kind,
                k: plan.k,
                category,
              });
              const ordered =
                plan.ordering === "relevance" ? search
                : plan.ordering === "body asc" ?
                  search.orderBy("a", "body", "asc")
                : search.orderBy("a", "body", "desc");
              return ordered.select((row) => ({ id: row.a.id }));
            };
            const executed = await executedIds(query());
            const direction =
              plan.terminal === "stream" ? "forward" : plan.direction;
            expect(
              await walk(store, query, plan.terminal, direction, plan.pageSize),
            ).toEqual(executed);
          },
        ),
        { numRuns: propertyRuns({ ci: 25, local: 15 }) },
      );
    });
  });
}

function requireCursor(cursor: string | undefined): string {
  if (cursor === undefined) throw new Error("expected a cursor");
  return cursor;
}
