/**
 * Every kind of position a cursor can sort by resumes where `execute()`
 * orders the rows, through every terminal, forward and backward, as a plain
 * query and as a full-text search: a node property, an edge property and a
 * system column, of each value type a property can hold.
 *
 * A cursor carries a key in the form its terminal read it, and its
 * validation holds that form to the declared type of the key's position. The
 * two must resolve the position through one lookup, or a terminal issues a
 * cursor its own validation refuses: PostgreSQL returns a selected number as
 * numeric text, which a position read as "of unknown type" carried as text.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  ConfigurationError,
  defineEdge,
  defineGraph,
  defineNode,
  searchable,
} from "../../../src";
import { UnsupportedPredicateError } from "../../../src/errors";
import type { PaginatedResult } from "../../../src/query/builder/types";
import type { IntegrationTestContext } from "./test-context";

const SortSource = defineNode("SortSource", {
  schema: z.object({
    title: searchable({ language: "english" }),
    weight: z.number(),
    at: z.date(),
    label: z.string(),
    flag: z.boolean(),
    tags: z.array(z.string()).optional(),
    shape: z.object({ size: z.number() }).optional(),
  }),
});
const SortTarget = defineNode("SortTarget", {
  schema: z.object({ name: z.string() }),
});
const sortLink = defineEdge("sortLink", {
  schema: z.object({
    weight: z.number(),
    at: z.date(),
    label: z.string(),
    flag: z.boolean(),
  }),
});
const sortPositionGraph = defineGraph({
  id: "cursor_sort_positions",
  nodes: {
    SortSource: { type: SortSource },
    SortTarget: { type: SortTarget },
  },
  edges: {
    sortLink: { type: sortLink, from: [SortSource], to: [SortTarget] },
  },
});

/**
 * Five rows whose keys tie in pairs on every field, so a cursor that
 * positions a tie wrongly repeats or skips a row. A weight of zero is an
 * INTEGER key on SQLite, whose exact text a search page checks.
 */
const ROWS = [
  { weight: 2, at: "2024-03-01T00:00:00.000Z", label: "b", flag: true },
  { weight: 0, at: "2024-01-01T00:00:00.000Z", label: "a", flag: false },
  { weight: 2, at: "2024-03-01T00:00:00.000Z", label: "b", flag: true },
  { weight: 3.5, at: "2024-05-01T12:30:00.000Z", label: "c", flag: false },
  { weight: 0, at: "2024-01-01T00:00:00.000Z", label: "a", flag: true },
] as const;

type Row = Readonly<{ id: string }>;
type PageOptions = Readonly<{
  first?: number;
  last?: number;
  after?: string;
  before?: string;
}>;
type PagedQuery = Readonly<{
  execute: () => Promise<readonly Row[]>;
  paginate: (options: PageOptions) => Promise<PaginatedResult<Row>>;
  page: (options: PageOptions) => Readonly<{
    execute: () => Promise<PaginatedResult<Row>>;
  }>;
  stream: (options: Readonly<{ batchSize: number }>) => AsyncIterable<Row>;
}>;
type BatchingStore = Readonly<{
  batchOnce: (
    build: () => readonly [unknown],
  ) => Promise<readonly [PaginatedResult<Row>]>;
}>;

type Terminal = "paginate" | "page" | "batchOnce" | "stream";
const TERMINALS: readonly Terminal[] = [
  "paginate",
  "page",
  "batchOnce",
  "stream",
];

const MAX_PAGES = 30;

async function readPage(
  store: BatchingStore,
  query: () => PagedQuery,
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

/** The ids a walk of `query` reads, in reading order. */
async function walk(
  store: BatchingStore,
  query: () => PagedQuery,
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

/** The outcome of a walk: `"exact"` when it reads `execute()`'s rows, else what it read or threw. */
async function walkOutcome(
  store: BatchingStore,
  query: () => PagedQuery,
  terminal: Terminal,
  direction: "forward" | "backward",
): Promise<unknown> {
  const rows = await query().execute();
  const executed = rows.map((row) => row.id);
  return walk(store, query, terminal, direction, 2).then(
    (ids) => (ids.join(",") === executed.join(",") ? "exact" : ids),
    (error: unknown) =>
      error instanceof Error ? `${error.name}: ${error.message}` : error,
  );
}

/** A property every sortable value type of a node or edge holds. */
const PROPERTY_FIELDS = ["weight", "at", "label", "flag"] as const;
/** The system columns of a node and of an edge alias a cursor can sort by. */
const SHARED_SYSTEM_FIELDS = [
  "id",
  "kind",
  "meta.validFrom",
  "meta.validTo",
  "meta.createdAt",
  "meta.updatedAt",
  "meta.deletedAt",
] as const;
const NODE_SYSTEM_FIELDS = [...SHARED_SYSTEM_FIELDS, "meta.version"] as const;
const EDGE_SYSTEM_FIELDS = [...SHARED_SYSTEM_FIELDS, "fromId", "toId"] as const;

type Position = Readonly<{ alias: "s" | "l"; field: string }>;

/** Every sortable position: each property and system column of the node alias and the edge alias. */
const POSITIONS: readonly Position[] = [
  ...[...PROPERTY_FIELDS, ...NODE_SYSTEM_FIELDS].map((field) => ({
    alias: "s" as const,
    field,
  })),
  ...[...PROPERTY_FIELDS, ...EDGE_SYSTEM_FIELDS].map((field) => ({
    alias: "l" as const,
    field,
  })),
];

export function registerCursorSortPositionIntegrationTests(
  context: IntegrationTestContext,
): void {
  describe("A cursor over every kind of sort position", () => {
    for (const { alias, field } of POSITIONS) {
      it(`resumes where execute() orders the rows by ${alias === "s" ? "the node's" : "the edge's"} ${field}, plain and searched`, async () => {
        const store = await context.createStore(sortPositionGraph);
        const target = await store.nodes.SortTarget.create(
          { name: "t" },
          { id: "t" },
        );
        for (const [index, row] of ROWS.entries()) {
          const props = { ...row, at: new Date(row.at) };
          const source = await store.nodes.SortSource.create(
            { title: "climate report", ...props },
            { id: `s${index}` },
          );
          await store.edges.sortLink.create(source, target, props, {
            id: `l${index}`,
          });
        }
        const searchable =
          store.backend.capabilities.fulltext?.supported === true;
        const outcomes: Record<string, unknown> = {};
        for (const search of searchable ? [false, true] : [false]) {
          for (const order of ["asc", "desc"] as const) {
            for (const selection of ["id", "whole"] as const) {
              const query = () => {
                const from = store.query().from("SortSource", "s");
                const searched =
                  search ?
                    from.whereNode("s", (s) =>
                      s.$fulltext.matches("climate", 10),
                    )
                  : from;
                // The row identity breaks the position's ties, so
                // execute() orders the rows as a cursor walk reads them.
                const ordered = searched
                  .traverse("sortLink", "l")
                  .to("SortTarget", "t")
                  .orderBy(alias, field as never, order)
                  .orderBy("s", "id", "asc");
                return (selection === "id" ?
                  ordered.select((row) => ({ id: row.s.id }))
                : ordered.select((row) => ({
                    id: row.s.id,
                    source: row.s,
                    link: row.l,
                  }))) as unknown as PagedQuery;
              };
              for (const terminal of TERMINALS) {
                for (const direction of ["forward", "backward"] as const) {
                  if (terminal === "stream" && direction === "backward")
                    continue;
                  outcomes[
                    `${search ? "search" : "plain"} ${order} ${selection} ${terminal} ${direction}`
                  ] = await walkOutcome(
                    store as unknown as BatchingStore,
                    query,
                    terminal,
                    direction,
                  );
                }
              }
            }
          }
        }
        expect(
          Object.entries(outcomes).filter(([, outcome]) => outcome !== "exact"),
        ).toEqual([]);
        // Every terminal, direction, order and selection walked, searched
        // where the backend searches.
        expect(Object.keys(outcomes)).toHaveLength(searchable ? 56 : 28);
      });
    }

    it("refuses a sort by an array or object property or by a database expression with a typed error on every terminal", async () => {
      const store = await context.createStore(sortPositionGraph);
      await store.nodes.SortSource.create(
        {
          title: "climate report",
          ...ROWS[0],
          at: new Date(ROWS[0].at),
          tags: ["x"],
          shape: { size: 1 },
        },
        { id: "s0" },
      );
      const searchable =
        store.backend.capabilities.fulltext?.supported === true;
      const refusals: Record<string, unknown> = {};
      for (const search of searchable ? [false, true] : [false]) {
        for (const position of ["tags", "shape", "expression"] as const) {
          const query = () => {
            const from = store.query().from("SortSource", "s");
            const searched =
              search ?
                from.whereNode("s", (s) => s.$fulltext.matches("climate", 10))
              : from;
            const ordered =
              position === "expression" ?
                searched.orderBy((row) => row.s.weight)
              : searched.orderBy("s", position);
            return ordered.select((row) => ({
              id: row.s.id,
            })) as unknown as PagedQuery;
          };
          for (const terminal of TERMINALS) {
            refusals[`${search ? "search" : "plain"} ${position} ${terminal}`] =
              await walk(
                store as unknown as BatchingStore,
                query,
                terminal,
                "forward",
                1,
              ).then(
                () => "read without a refusal",
                (error: unknown) =>
                  error instanceof UnsupportedPredicateError ?
                    "UnsupportedPredicateError"
                  : error instanceof ConfigurationError ? error.message
                  : error,
              );
          }
        }
      }
      expect(refusals).toEqual(
        Object.fromEntries(
          Object.keys(refusals).map((key) => [
            key,
            expectedRefusal(requireWord(key, 1)),
          ]),
        ),
      );
      expect(Object.keys(refusals)).toHaveLength(searchable ? 24 : 12);
    });
  });
}

/** The refusal of a sort a cursor cannot position, by its position. */
function expectedRefusal(position: string): string {
  return position === "expression" ?
      "Cursor pagination does not support database-expression ordering."
    : "UnsupportedPredicateError";
}

function requireWord(text: string, index: number): string {
  const word = text.split(" ")[index];
  if (word === undefined) throw new Error(`"${text}" has no word ${index}`);
  return word;
}
