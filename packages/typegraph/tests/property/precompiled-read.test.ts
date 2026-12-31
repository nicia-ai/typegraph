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
  buildFindEdgesConnectedTo,
  buildGetEdge,
  buildGetEdges,
} from "../../src/backend/drizzle/operations/edges";
import {
  buildGetNodes,
  buildLockNodes,
} from "../../src/backend/drizzle/operations/nodes";
import { createPrecompiledReads } from "../../src/backend/drizzle/operations/precompiled-read";
import {
  bindIds,
  type Tables,
} from "../../src/backend/drizzle/operations/shared";
import { NODE_ROW_LOCK_CLAUSES } from "../../src/backend/drizzle/operations/strategy";
import { buildFindUniqueHolders } from "../../src/backend/drizzle/operations/uniques";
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

type Setup = (typeof SETUPS)[number];
type Reads = ReturnType<typeof createPrecompiledReads>;

function precompiledReads(
  { dialect, tables }: Setup,
  compile: (query: SQL) => RenderedSql,
): Reads {
  return createPrecompiledReads(
    tables,
    dialect,
    compile,
    NODE_ROW_LOCK_CLAUSES[dialect],
  );
}

function callerLock(): SQL {
  return sql.raw("FOR UPDATE NOWAIT");
}

const LOCKS = ["edgeEndpoint", "delete", "update"] as const;
type Inputs = Readonly<{
  graphId: string;
  kind: string;
  kinds: readonly string[];
  includeDeleted: boolean;
  ids: readonly string[];
  params: FindEdgesByKindParams;
}>;
const inputsArb: fc.Arbitrary<Inputs> = fc.record({
  graphId: textArb,
  kind: textArb,
  kinds: idsArb,
  includeDeleted: fc.boolean(),
  ids: idsArb,
  params: paramsArb,
});

function cachedQueries(
  { dialect }: Setup,
  reads: Reads,
  inputs: Inputs,
): readonly SQL[] {
  const { graphId, kind, ids, params } = inputs;
  const nodeId = requireDefined(ids[0]);
  return [
    ...LOCKS.map((lock) =>
      reads.buildLockNodes(
        graphId,
        kind,
        ids,
        NODE_ROW_LOCK_CLAUSES[dialect][lock],
      ),
    ),
    reads.buildFindEdgesConnectedTo({ graphId, nodeKind: kind, nodeId }),
    reads.buildGetNodes(graphId, kind, ids),
    reads.buildGetEdge(graphId, requireDefined(ids[0])),
    reads.buildGetEdges(graphId, ids),
    reads.buildFindNodesByKind(params),
    reads.buildFindEdgesByKind(params),
    reads.buildCountNodesByKind(params),
    reads.buildCountEdgesByKind(params),
    reads.buildFindUniqueHolders({
      graphId,
      constraintName: kind,
      nodeKinds: inputs.kinds,
      keys: ids,
      includeDeleted: inputs.includeDeleted,
    }),
  ];
}

function portableQueries(
  { dialect, tables }: Setup,
  inputs: Inputs,
): readonly SQL[] {
  const { graphId, kind, ids, params } = inputs;
  const nodeId = requireDefined(ids[0]);
  return [
    ...LOCKS.map((lock) =>
      buildLockNodes(
        tables,
        dialect,
        graphId,
        kind,
        bindIds(ids, dialect),
        NODE_ROW_LOCK_CLAUSES[dialect][lock],
      ),
    ),
    buildFindEdgesConnectedTo(tables, { graphId, nodeKind: kind, nodeId }),
    buildGetNodes(tables, graphId, kind, bindIds(ids, dialect)),
    buildGetEdge(tables, graphId, requireDefined(ids[0])),
    buildGetEdges(tables, graphId, bindIds(ids, dialect)),
    buildFindNodesByKind(tables, params),
    buildFindEdgesByKind(tables, params),
    buildCountNodesByKind(tables, params),
    buildCountEdgesByKind(tables, params),
    buildFindUniqueHolders(tables, {
      graphId,
      constraintName: kind,
      nodeKinds: bindIds(inputs.kinds, dialect),
      keys: bindIds(ids, dialect),
      includeDeleted: inputs.includeDeleted,
    }),
  ];
}

describe.each(SETUPS)("precompiled $dialect reads", (setup) => {
  const { tables, compile } = setup;

  it("sends what the portable builders send, for every shape and value", () => {
    const reads = precompiledReads(setup, compile);
    fc.assert(
      fc.property(inputsArb, (inputs) => {
        const portable = portableQueries(setup, inputs);
        for (const [index, query] of cachedQueries(
          setup,
          reads,
          inputs,
        ).entries()) {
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
    const reads = precompiledReads(setup, (query) => {
      compilations += 1;
      return compile(query);
    });
    const first = reads.buildGetEdges("graph", ["a", "b"]);
    const second = reads.buildGetEdges("graph", ["c", "d"]);
    const packed = setup.dialect === "postgres";
    expect(compile(second).params).toEqual(
      packed ? ["graph", '{"c","d"}'] : ["graph", "c", "d"],
    );
    expect(compile(first).params).toEqual(
      packed ? ["graph", '{"a","b"}'] : ["graph", "a", "b"],
    );
    expect(compilations).toBe(1);
    // One text for any number of ids where they are one parameter.
    reads.buildGetEdges("graph", ["a", "b", "c"]);
    expect(compilations).toBe(packed ? 1 : 2);
  });

  it("binds one id as a value, which plans as an equality without statistics", () => {
    const reads = precompiledReads(setup, compile);
    const one = compile(reads.buildGetNodes("graph", "Person", ["a"]));
    expect(one.params).toEqual(["graph", "Person", "a"]);
    expect(one.sql).not.toContain("ANY(");
  });

  it("keeps no statement for a long id list, and long lists agree", () => {
    const rendered: string[] = [];
    const reads = precompiledReads(setup, (query) => {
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
        compile(
          buildGetNodes(tables, "graph", "Person", bindIds(ids, setup.dialect)),
        ),
      );
      expect(compile(reads.buildGetEdges("graph", ids))).toEqual(
        compile(buildGetEdges(tables, "graph", bindIds(ids, setup.dialect))),
      );
      const lock = NODE_ROW_LOCK_CLAUSES[setup.dialect].delete;
      expect(
        compile(reads.buildLockNodes("graph", "Person", ids, lock)),
      ).toEqual(
        compile(
          buildLockNodes(
            tables,
            setup.dialect,
            "graph",
            "Person",
            bindIds(ids, setup.dialect),
            lock,
          ),
        ),
      );
    }
    // Only the short lists became templates, and the by-kind read outlived them.
    const templates = rendered.length;
    expect(templates).toBeLessThan(256);
    reads.buildCountNodesByKind({ ...params, temporalMode: "includeEnded" });
    expect(rendered).toHaveLength(templates);
  });

  it("keeps the values a call was made with when its inputs change later", () => {
    const reads = precompiledReads(setup, compile);
    const ids = ["a", "b"];
    const params = { graphId: "graph", kind: "Person", limit: 5 };
    const queries = [
      reads.buildGetNodes("graph", "Person", ids),
      reads.buildFindNodesByKind(params),
    ];
    const expected = [
      compile(
        buildGetNodes(
          tables,
          "graph",
          "Person",
          bindIds(["a", "b"], setup.dialect),
        ),
      ),
      compile(buildFindNodesByKind(tables, { ...params })),
    ];
    ids[0] = "changed";
    params.limit = 99;
    expect(queries.map((query) => compile(query))).toEqual(expected);
    expect(queries.map((query) => compile(sql`${query}`))).toEqual(expected);
  });

  it("uses the portable builder for a value that is not text or a number", () => {
    const reads = precompiledReads(setup, () => {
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

  it("builds a lock that is not the strategy's own for its one call", () => {
    const reads = precompiledReads(setup, () => {
      throw new Error("a caller's lock reached a template");
    });
    const args = ["graph", "Person", ["a", "b"], callerLock] as const;
    expect(compile(reads.buildLockNodes(...args))).toEqual(
      compile(
        buildLockNodes(
          tables,
          setup.dialect,
          "graph",
          "Person",
          bindIds(["a", "b"], setup.dialect),
          callerLock,
        ),
      ),
    );
  });

  it("refuses a temporal read without its instant, as the portable builder does", () => {
    const reads = precompiledReads(setup, compile);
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
          const portable = portableQueries(setup, inputs);
          return cachedQueries(setup, reads, inputs).every((query, index) =>
            isDeepStrictEqual(
              compile(query),
              compile(requireDefined(portable[index])),
            ),
          );
        }),
        { numRuns: 100 },
      );
    expect(agrees(precompiledReads(setup, compile)).failed).toBe(false);
    const undetected = Object.entries(mutants)
      .filter(([, mutant]) => !agrees(precompiledReads(setup, mutant)).failed)
      .map(([name]) => name);
    expect(undetected).toEqual([]);
  });
});
