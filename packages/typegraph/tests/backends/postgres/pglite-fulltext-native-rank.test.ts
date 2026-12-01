/**
 * A custom full-text strategy's rank in the type it computes it in.
 *
 * The query builder takes its top-k candidates by the strategy's own rank,
 * so the result order and a keyset cursor must order and compare that same
 * value: a `numeric` rank that a double cannot tell apart from its neighbour
 * (1.000000000000000001 and 1.000000000000000002), and an integer rank past
 * 2^53, must keep their order through the candidate cut, the final sort and
 * every page. The standard strategy's `real` rank pages exactly through the
 * shared suite.
 */
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";

import {
  ConfigurationError,
  defineGraph,
  defineNode,
  searchable,
} from "../../../src";
import { createLocalPgliteBackend } from "../../../src/backend/postgres/pglite";
import {
  type FulltextStrategy,
  tsvectorStrategy,
} from "../../../src/query/dialect/fulltext-strategy";
import { sql } from "../../../src/query/sql-fragment";
import { createStoreWithSchema } from "../../../src/store";
import { requireDefined } from "../../../src/utils/presence";

const Note = defineNode("Note", {
  schema: z.object({ title: searchable({ language: "english" }) }),
});
const graph = defineGraph({
  id: "fulltext_native_rank",
  nodes: { Note: { type: Note } },
  edges: {},
});

/** Ranks node `a` below node `b` by `ranks`, in the SQL type `type`. */
function rankingBy(
  type: string,
  ranks: Readonly<{ a: string; b: string; c: string }>,
): FulltextStrategy {
  return {
    ...tsvectorStrategy,
    rankExpression: (tableName) => {
      const nodeId = sql`${sql.identifier(tableName)}."node_id"`;
      const typeName = sql.raw(type);
      return sql`CASE ${nodeId} WHEN 'a' THEN CAST(${ranks.a} AS ${typeName}) WHEN 'b' THEN CAST(${ranks.b} AS ${typeName}) ELSE CAST(${ranks.c} AS ${typeName}) END`;
    },
  };
}

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

async function seededStore(
  strategy: FulltextStrategy,
  setup: readonly string[] = [],
) {
  const { backend, client } = await createLocalPgliteBackend({
    fulltext: strategy,
  });
  closers.push(() => backend.close());
  for (const statement of setup) await client.exec(statement);
  const [store] = await createStoreWithSchema(graph, backend);
  for (const id of ["a", "b", "c"]) {
    await store.nodes.Note.create({ title: "climate report" }, { id });
  }
  return store;
}

type NoteStore = Awaited<ReturnType<typeof seededStore>>;

function search(store: NoteStore, k: number) {
  return store
    .query()
    .from("Note", "n")
    .whereNode("n", (n) => n.$fulltext.matches("climate", k))
    .select((row) => ({ id: row.n.id }));
}

async function executedIds(store: NoteStore, k: number) {
  const rows = await search(store, k).execute();
  return rows.map((row) => String(row.id));
}

/** Every row of the k = 3 search, one page at a time, forward. */
async function walkedIds(store: NoteStore) {
  const ids: string[] = [];
  let after: string | undefined;
  for (let pageIndex = 0; pageIndex < 5; pageIndex += 1) {
    const page = await search(store, 3).paginate({
      first: 1,
      ...(after === undefined ? {} : { after }),
    });
    ids.push(...page.data.map((row) => String(row.id)));
    if (!page.hasNextPage) return ids;
    after = page.nextCursor;
  }
  return ids;
}

/** Every row of the k = 3 search, one page at a time, backward. */
async function walkedBackwardIds(store: NoteStore) {
  const pages: string[][] = [];
  let before: string | undefined;
  for (let pageIndex = 0; pageIndex < 5; pageIndex += 1) {
    const page = await search(store, 3)
      .page({ last: 1, ...(before === undefined ? {} : { before }) })
      .execute();
    pages.unshift(page.data.map((row) => String(row.id)));
    if (!page.hasPrevPage) break;
    before = page.prevCursor;
  }
  return pages.flat();
}

describe("a custom full-text rank on PostgreSQL", () => {
  for (const [type, ranks] of [
    [
      "NUMERIC",
      { a: "1.000000000000000001", b: "1.000000000000000002", c: "0.5" },
    ],
    // 2^53 and 2^53 + 1, which round to one double.
    ["BIGINT", { a: "9007199254740992", b: "9007199254740993", c: "1" }],
  ] as const) {
    it(`${type}: the top-k cut, the result order and every page follow the rank the strategy computes`, async () => {
      const store = await seededStore(rankingBy(type, ranks));
      expect({
        executed: [
          await executedIds(store, 1),
          await executedIds(store, 2),
          await executedIds(store, 3),
        ],
        forward: await walkedIds(store),
        backward: await walkedBackwardIds(store),
      }).toEqual({
        executed: [["b"], ["b", "a"], ["b", "a", "c"]],
        forward: ["b", "a", "c"],
        backward: ["b", "a", "c"],
      });
    });
  }
});

describe("a custom full-text rank whose type is a domain over a float on PostgreSQL", () => {
  // 1.0000000000000002 is the double after 1, which a float's `numeric`
  // cast (15 significant digits) rounds to 1.
  for (const type of ["rank_double", "rank_nested_double"] as const) {
    it(`${type}: every page compares the rank as the float its domain is over`, async () => {
      const store = await seededStore(
        rankingBy(type, { a: "1", b: "1.0000000000000002", c: "0.5" }),
        [
          "CREATE DOMAIN rank_double AS DOUBLE PRECISION",
          "CREATE DOMAIN rank_nested_double AS rank_double",
        ],
      );
      expect({
        executed: await executedIds(store, 3),
        forward: await walkedIds(store),
        backward: await walkedBackwardIds(store),
      }).toEqual({
        executed: ["b", "a", "c"],
        forward: ["b", "a", "c"],
        backward: ["b", "a", "c"],
      });
    });
  }
});

describe("a custom numeric full-text rank past the double range on PostgreSQL", () => {
  it("pages the other ranks past it, and refuses to issue a cursor positioned at it", async () => {
    const store = await seededStore(
      rankingBy("NUMERIC", { a: "1", b: "2", c: "1e400" }),
    );
    const executed = await executedIds(store, 3);
    // The last page's cursor positions a; reading before it compares every
    // candidate, c's rank among them, with a's.
    const last = await search(store, 3).page({ last: 1 }).execute();
    const before = await search(store, 3)
      .page({ last: 1, before: requireDefined(last.prevCursor) })
      .execute();
    const atC = await search(store, 3)
      .paginate({ first: 1 })
      .then(
        () => "issued",
        (error: unknown) =>
          error instanceof ConfigurationError ? error.details["code"] : error,
      );
    expect({
      executed,
      last: last.data.map((row) => String(row.id)),
      before: before.data.map((row) => String(row.id)),
      atC,
    }).toEqual({
      executed: ["c", "b", "a"],
      last: ["a"],
      before: ["b"],
      atC: "SEARCH_CURSOR_KEY_UNAVAILABLE",
    });
  });
});
