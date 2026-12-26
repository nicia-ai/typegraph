/**
 * The precompiled reads render each statement shape once. The portable
 * builders they stand in for are the oracle: for any parameters, both must
 * send the same text and the same parameters in the same order.
 */
import { isDeepStrictEqual } from "node:util";

import { type SQL, sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core";
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { leadingSqlText } from "../../src/backend/drizzle/execution/types";
import {
  buildCountEdgesByKind,
  buildCountNodesByKind,
  buildFindEdgesByKind,
  buildFindNodesByKind,
} from "../../src/backend/drizzle/operations/collections";
import {
  buildGetEdge,
  buildGetEdges,
} from "../../src/backend/drizzle/operations/edges";
import { buildGetNodes } from "../../src/backend/drizzle/operations/nodes";
import { createPrecompiledReads } from "../../src/backend/drizzle/operations/precompiled-read";
import type { Tables } from "../../src/backend/drizzle/operations/shared";
import { createPostgresTables } from "../../src/backend/drizzle/schema/postgres";
import { createSqliteTables } from "../../src/backend/drizzle/schema/sqlite";
import { classifyDispatchSql } from "../../src/backend/transaction-gate";
import type { FindEdgesByKindParams } from "../../src/backend/types";
import type { RenderedSql } from "../../src/query/sql-fragment";
import { requireDefined } from "../../src/utils/presence";
import { propertyRuns } from "./run-budget";

const NAMES = { nodes: 'nodes_"?β', edges: "edges_$1_雪" };
const SETUPS = [
  {
    dialect: "sqlite",
    tables: createSqliteTables(NAMES) as Tables,
    compile: (query: SQL): RenderedSql =>
      new SQLiteSyncDialect().sqlToQuery(query),
  },
  {
    dialect: "postgres",
    tables: createPostgresTables(NAMES) as Tables,
    compile: (query: SQL): RenderedSql => new PgDialect().sqlToQuery(query),
  },
] as const;

const textArb = fc.oneof(
  fc.string({ unit: "grapheme", maxLength: 12 }),
  fc.constantFrom("", "?", "$1", "'\"", "0", "🦊"),
);
const idsArb = fc.array(textArb, { minLength: 1, maxLength: 12 });
const asOf = "2026-12-16T12:34:56.789Z";
const paramsArb: fc.Arbitrary<FindEdgesByKindParams> = fc
  .tuple(
    fc.record({ graphId: textArb, kind: textArb }),
    fc.record(
      {
        fromKind: textArb,
        fromId: textArb,
        toKind: textArb,
        toId: textArb,
        after: textArb,
        limit: fc.nat(),
        offset: fc.nat(),
        excludeDeleted: fc.boolean(),
        orderBy: fc.constantFrom("id" as const, "created_at" as const),
      },
      { requiredKeys: [] },
    ),
    fc.constantFrom(
      {},
      { temporalMode: "current" as const, asOf },
      { temporalMode: "asOf" as const, asOf },
      { temporalMode: "includeEnded" as const },
      { temporalMode: "includeTombstones" as const },
    ),
  )
  .map(([required, optional, temporal]) => ({
    ...required,
    ...optional,
    ...temporal,
  }));

type Reads = ReturnType<typeof createPrecompiledReads>;
type Inputs = Readonly<{
  graphId: string;
  kind: string;
  ids: readonly string[];
  params: FindEdgesByKindParams;
}>;
const inputsArb: fc.Arbitrary<Inputs> = fc.record({
  graphId: textArb,
  kind: textArb,
  ids: idsArb,
  params: paramsArb,
});

function cachedQueries(reads: Reads, inputs: Inputs): readonly SQL[] {
  const { graphId, kind, ids, params } = inputs;
  return [
    reads.buildGetNodes(graphId, kind, ids),
    reads.buildGetEdge(graphId, requireDefined(ids[0])),
    reads.buildGetEdges(graphId, ids),
    reads.buildFindNodesByKind(params),
    reads.buildFindEdgesByKind(params),
    reads.buildCountNodesByKind(params),
    reads.buildCountEdgesByKind(params),
  ];
}

function portableQueries(tables: Tables, inputs: Inputs): readonly SQL[] {
  const { graphId, kind, ids, params } = inputs;
  return [
    buildGetNodes(tables, graphId, kind, ids),
    buildGetEdge(tables, graphId, requireDefined(ids[0])),
    buildGetEdges(tables, graphId, ids),
    buildFindNodesByKind(tables, params),
    buildFindEdgesByKind(tables, params),
    buildCountNodesByKind(tables, params),
    buildCountEdgesByKind(tables, params),
  ];
}

describe.each(SETUPS)("precompiled $dialect reads", (setup) => {
  const { tables, compile } = setup;

  it("sends what the portable builders send, for every shape and value", () => {
    const reads = createPrecompiledReads(tables, compile);
    fc.assert(
      fc.property(inputsArb, (inputs) => {
        const portable = portableQueries(tables, inputs);
        for (const [index, query] of cachedQueries(reads, inputs).entries()) {
          expect(classifyDispatchSql(leadingSqlText(query))).toBe("read");
          expect(compile(query)).toEqual(
            compile(requireDefined(portable[index])),
          );
          // Composition leaves the template and rebuilds the bound statement.
          expect(compile(sql`${query} -- ${1}`)).toEqual(
            compile(sql`${requireDefined(portable[index])} -- ${1}`),
          );
        }
      }),
      { numRuns: propertyRuns({ ci: 300, local: 200 }) },
    );
  });

  it("renders a repeated shape once and binds each call's own values", () => {
    let compilations = 0;
    const reads = createPrecompiledReads(tables, (query) => {
      compilations += 1;
      return compile(query);
    });
    const first = reads.buildGetEdges("graph", ["a", "b"]);
    const second = reads.buildGetEdges("graph", ["c", "d"]);
    expect(compile(second).params).toEqual(["graph", "c", "d"]);
    expect(compile(first).params).toEqual(["graph", "a", "b"]);
    expect(compilations).toBe(1);
  });

  it("keeps no statement for a long id list, and long lists agree", () => {
    const rendered: string[] = [];
    const reads = createPrecompiledReads(tables, (query) => {
      const statement = compile(query);
      rendered.push(statement.sql);
      return statement;
    });
    const params = { graphId: "graph", kind: "Person" } as const;
    reads.buildCountNodesByKind({
      ...params,
      temporalMode: "includeEnded",
    });
    expect(rendered).toHaveLength(1);
    for (let length = 1; length <= 300; length += 1) {
      const ids = Array.from({ length }, (_, index) => `id-${index}`);
      expect(compile(reads.buildGetNodes("graph", "Person", ids))).toEqual(
        compile(buildGetNodes(tables, "graph", "Person", ids)),
      );
      expect(compile(reads.buildGetEdges("graph", ids))).toEqual(
        compile(buildGetEdges(tables, "graph", ids)),
      );
    }
    // Only the short lists became templates, and the by-kind read outlived them.
    const templates = rendered.length;
    expect(templates).toBeLessThan(256);
    reads.buildCountNodesByKind({ ...params, temporalMode: "includeEnded" });
    expect(rendered).toHaveLength(templates);
  });

  it("keeps the values a call was made with when its inputs change later", () => {
    const reads = createPrecompiledReads(tables, compile);
    const ids = ["a", "b"];
    const params = { graphId: "graph", kind: "Person", limit: 5 };
    const queries = [
      reads.buildGetNodes("graph", "Person", ids),
      reads.buildFindNodesByKind(params),
    ];
    const expected = [
      compile(buildGetNodes(tables, "graph", "Person", ["a", "b"])),
      compile(buildFindNodesByKind(tables, { ...params })),
    ];
    ids[0] = "changed";
    params.limit = 99;
    expect(queries.map((query) => compile(query))).toEqual(expected);
    expect(queries.map((query) => compile(sql`${query}`))).toEqual(expected);
  });

  it("uses the portable builder for a value that is not text or a number", () => {
    const reads = createPrecompiledReads(tables, () => {
      throw new Error("an unbindable value reached a template");
    });
    // An untyped caller's nested statement renders as SQL, not as a parameter.
    const nested = sql`${"x"} || ${"y"}` as unknown as string;
    expect(compile(reads.buildGetEdge("graph", nested))).toEqual(
      compile(buildGetEdge(tables, "graph", nested)),
    );
    const params = { graphId: "graph", kind: nested };
    expect(compile(reads.buildFindEdgesByKind(params))).toEqual(
      compile(buildFindEdgesByKind(tables, params)),
    );
  });

  it("refuses a temporal read without its instant, as the portable builder does", () => {
    const reads = createPrecompiledReads(tables, compile);
    const params = {
      graphId: "graph",
      kind: "Person",
      temporalMode: "current",
    } as const;
    expect(() => reads.buildFindNodesByKind(params)).toThrow(
      "asOf timestamp is required",
    );
  });

  it("reports a template with a missing guard or swapped slots", () => {
    type Mutant = (query: SQL) => RenderedSql;
    const mutants: Readonly<Record<string, Mutant>> = {
      droppedTombstoneFilter: (query) => {
        const rendered = compile(query);
        return {
          ...rendered,
          sql: rendered.sql.replace(/ AND [^ ]+ IS NULL/, ""),
        };
      },
      swappedSlots: (query) => {
        const rendered = compile(query);
        const [first, second, ...rest] = rendered.params;
        return { ...rendered, params: [second, first, ...rest] };
      },
    };
    const agrees = (reads: Reads) =>
      fc.check(
        fc.property(inputsArb, (inputs) => {
          const portable = portableQueries(tables, inputs);
          return cachedQueries(reads, inputs).every((query, index) =>
            isDeepStrictEqual(
              compile(query),
              compile(requireDefined(portable[index])),
            ),
          );
        }),
        { numRuns: 100 },
      );
    expect(agrees(createPrecompiledReads(tables, compile)).failed).toBe(false);
    const undetected = Object.entries(mutants)
      .filter(
        ([, mutant]) => !agrees(createPrecompiledReads(tables, mutant)).failed,
      )
      .map(([name]) => name);
    expect(undetected).toEqual([]);
  });
});
