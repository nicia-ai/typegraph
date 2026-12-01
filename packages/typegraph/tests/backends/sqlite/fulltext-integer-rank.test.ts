/**
 * A custom full-text strategy whose rank is an INTEGER on SQLite.
 *
 * The statement sorts the rank as the engine computes it, so a cursor must
 * carry it exactly: 2^53 and 2^53 + 1 are one double apart from neither, and
 * a cursor carrying the rank as a double would put both at 2^53, skipping or
 * repeating one at a page boundary. The built-in BM25 rank and the vector
 * distances are REALs, which the shared suite pages exactly. The dialect
 * owns the key, so one driver covers both SQLite lanes (libSQL takes no
 * custom strategy).
 */
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";

import { defineGraph, defineNode, searchable } from "../../../src";
import { createLocalSqliteBackend } from "../../../src/backend/sqlite/local";
import {
  fts5Strategy,
  type FulltextStrategy,
} from "../../../src/query/dialect/fulltext-strategy";
import { sql } from "../../../src/query/sql-fragment";
import { createStoreWithSchema } from "../../../src/store";

const Note = defineNode("Note", {
  schema: z.object({ title: searchable({ language: "english" }) }),
});
const graph = defineGraph({
  id: "fulltext_integer_rank",
  nodes: { Note: { type: Note } },
  edges: {},
});

/** A strategy ranking each note by `ranks[id]`, as an INTEGER literal. */
function integerRanks(
  ranks: Readonly<Record<string, string>>,
): FulltextStrategy {
  return {
    ...fts5Strategy,
    rankExpression: (tableName) => {
      const nodeId = sql`${sql.identifier(tableName)}."node_id"`;
      const cases = Object.entries(ranks).map(
        ([id, rank]) => sql`WHEN ${sql.raw(`'${id}'`)} THEN ${sql.raw(rank)}`,
      );
      return sql`CASE ${nodeId} ${sql.join(cases, sql` `)} END`;
    },
  };
}

/**
 * Each case's ranks, and the order they sort in. In each, `a` and `b` are
 * one double but two integers, and `a` sorts after `b` on rank but before it
 * on id, so a cursor that rounds `b`'s rank to `a`'s puts `a` before the
 * boundary and skips it.
 */
const RANK_CASES = [
  {
    name: "past 2^53",
    ranks: { a: "9007199254740992", b: "9007199254740993", c: "1" },
    order: ["b", "a", "c"],
  },
  {
    // The minimum 64-bit integer, which SQLite reads its literal as.
    name: "at the minimum 64-bit integer",
    ranks: {
      a: "-9223372036854775808",
      b: "-9223372036854775807",
      c: "1",
    },
    order: ["c", "b", "a"],
  },
] as const;

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

async function seed(
  backend: Parameters<typeof createStoreWithSchema>[1],
): Promise<Awaited<ReturnType<typeof createStoreWithSchema<typeof graph>>>[0]> {
  const [store] = await createStoreWithSchema(graph, backend);
  for (const id of ["a", "b", "c"]) {
    await store.nodes.Note.create({ title: "climate report" }, { id });
  }
  return store;
}

type NoteStore = Awaited<ReturnType<typeof seed>>;

function search(store: NoteStore) {
  return store
    .query()
    .from("Note", "n")
    .whereNode("n", (n) => n.$fulltext.matches("climate", 3))
    .select((row) => ({ id: row.n.id }));
}

async function walked(store: NoteStore, direction: "forward" | "backward") {
  const pages: string[][] = [];
  let cursor: string | undefined;
  for (let pageIndex = 0; pageIndex < 5; pageIndex += 1) {
    const page =
      direction === "forward" ?
        await search(store).paginate({
          first: 1,
          ...(cursor === undefined ? {} : { after: cursor }),
        })
      : await search(store)
          .page({
            last: 1,
            ...(cursor === undefined ? {} : { before: cursor }),
          })
          .execute();
    const ids = page.data.map((row) => String(row.id));
    if (direction === "forward") pages.push(ids);
    else pages.unshift(ids);
    const more = direction === "forward" ? page.hasNextPage : page.hasPrevPage;
    cursor = direction === "forward" ? page.nextCursor : page.prevCursor;
    if (!more) break;
  }
  return pages.flat();
}

describe("a custom INTEGER full-text rank on SQLite", () => {
  for (const { name, ranks, order } of RANK_CASES) {
    it(`better-sqlite3: every page follows the rank the strategy computes, ${name}`, async () => {
      const { backend } = createLocalSqliteBackend({
        fulltext: integerRanks(ranks),
      });
      closers.push(() => backend.close());
      const store = await seed(backend);
      const rows = await search(store).execute();
      const executed = rows.map((row) => String(row.id));
      expect({
        executed,
        forward: await walked(store, "forward"),
        backward: await walked(store, "backward"),
      }).toEqual({ executed: order, forward: order, backward: order });
    });
  }
});
