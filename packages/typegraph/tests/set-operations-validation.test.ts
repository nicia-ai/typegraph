/**
 * Tests SQLite set-operation leaf compilation and operand wrapping.
 *
 * SQLite forbids parenthesized compound operands, so each leaf is wrapped as
 * `SELECT * FROM (<leaf>)`. Because a FROM-subquery may carry its own WITH
 * clause, the tested traversal, EXISTS/IN, GROUP BY/HAVING, and per-leaf
 * ORDER BY/LIMIT/OFFSET queries compile as wrapped operands.
 * Vector and fulltext cases also check that leaf predicates are validated
 * against the caller's configured strategy on both dialects.
 */
import { describe, expect, it } from "vitest";

import { UnsupportedPredicateError } from "../src/errors";
import {
  type PredicateExpression,
  type QueryAst,
  type SetOperation,
  type VectorSimilarityPredicate,
} from "../src/query/ast";
import { compileSetOperation } from "../src/query/compiler/index";
import {
  vectorSlotKey,
  type VectorSlotMap,
} from "../src/query/compiler/schema";
import { fts5Strategy } from "../src/query/dialect/fulltext-strategy";
import { pgvectorStrategy } from "../src/query/dialect/vector/pgvector-strategy";
import { jsonPointer } from "../src/query/json-pointer";
import { toSqlString } from "./sql-test-utils";

// ============================================================
// Test Helpers
// ============================================================

function createMinimalAst(
  alias = "a",
  overrides: Partial<QueryAst> = {},
): QueryAst {
  return {
    start: {
      alias,
      kinds: ["TestKind"],
      expansion: "exact" as const,
    },
    traversals: [],
    predicates: [],
    projection: {
      fields: [
        {
          outputName: "id",
          source: {
            __type: "field_ref" as const,
            alias,
            path: ["id"] as readonly string[],
          },
        },
      ],
    },
    temporalMode: { mode: "current" },
    ...overrides,
  };
}

function createSetOperation(
  leftAst: QueryAst = createMinimalAst("a"),
  rightAst: QueryAst = createMinimalAst("b"),
): SetOperation {
  return {
    __type: "set_operation",
    operator: "union",
    left: leftAst,
    right: rightAst,
  };
}

function compileSqlite(op: SetOperation): string {
  const result = compileSetOperation(op, "test", "sqlite");
  return toSqlString(result);
}

// ============================================================
// SQLite leaf-feature support
// ============================================================

describe("SQLite set operation leaf features", () => {
  it("wraps each compound operand as a FROM-subquery", () => {
    const op = createSetOperation();

    const sql = compileSqlite(op);

    // No parenthesized compound operands; each leaf is a `SELECT * FROM (...)`.
    expect(sql).toContain("UNION");
    expect(sql).toMatch(/SELECT \* FROM \(/);
  });

  it("supports leaves with traversals", () => {
    const astWithTraversals = createMinimalAst("a", {
      traversals: [
        {
          edgeKinds: ["knows"],
          edgeAlias: "e",
          nodeKinds: ["Person"],
          nodeAlias: "friend",
          direction: "out",
          joinFromAlias: "a",
          joinEdgeField: "to_id",
          optional: false,
        },
      ],
    });

    const op = createSetOperation(astWithTraversals);

    expect(() => compileSqlite(op)).not.toThrow();
  });

  it("supports leaves with EXISTS subqueries", () => {
    const existsExpression: PredicateExpression = {
      __type: "exists",
      subquery: { ...createMinimalAst("sub"), graphId: "test" },
      negated: false,
    };

    const astWithExists = createMinimalAst("a", {
      predicates: [{ targetAlias: "a", expression: existsExpression }],
    });

    const op = createSetOperation(astWithExists);

    const sql = compileSqlite(op);
    expect(sql).toContain("EXISTS");
  });

  it("supports leaves with IN subqueries", () => {
    const inSubqueryExpression: PredicateExpression = {
      __type: "in_subquery",
      field: {
        __type: "field_ref",
        alias: "a",
        path: ["id"],
      },
      subquery: { ...createMinimalAst("sub"), graphId: "test" },
      negated: false,
    };

    const astWithInSubquery = createMinimalAst("a", {
      predicates: [{ targetAlias: "a", expression: inSubqueryExpression }],
    });

    const op = createSetOperation(astWithInSubquery);

    const sql = compileSqlite(op);
    expect(sql).toContain("IN");
  });

  it("supports leaves with GROUP BY", () => {
    const astWithGroupBy = createMinimalAst("a", {
      groupBy: {
        fields: [
          {
            __type: "field_ref",
            alias: "a",
            path: ["props", "category"],
          },
        ],
      },
    });

    const op = createSetOperation(astWithGroupBy);

    const sql = compileSqlite(op);
    expect(sql).toContain("GROUP BY");
  });

  it("supports leaves with HAVING", () => {
    const astWithHaving = createMinimalAst("a", {
      having: {
        __type: "aggregate_comparison",
        op: "gt",
        aggregate: {
          __type: "aggregate",
          function: "count",
          field: { __type: "field_ref", alias: "a", path: ["id"] },
        },
        value: { __type: "literal", value: 5 },
      },
    });

    const op = createSetOperation(astWithHaving);

    const sql = compileSqlite(op);
    expect(sql).toContain("HAVING");
  });

  it("supports leaves with per-leaf ORDER BY", () => {
    const astWithOrderBy = createMinimalAst("a", {
      orderBy: [
        {
          field: {
            __type: "field_ref",
            alias: "a",
            path: ["props", "name"],
          },
          direction: "asc",
        },
      ],
    });

    const op = createSetOperation(astWithOrderBy);

    const sql = compileSqlite(op);
    // Per-leaf ORDER BY lives inside the operand subquery, not the compound tail.
    expect(sql).toContain("ORDER BY");
  });

  it("supports leaves with per-leaf LIMIT", () => {
    const astWithLimit = createMinimalAst("a", { limit: 10 });

    const op = createSetOperation(astWithLimit);

    const sql = compileSqlite(op);
    expect(sql).toContain("LIMIT");
  });

  it("supports leaves with per-leaf OFFSET", () => {
    const astWithOffset = createMinimalAst("a", { limit: 10, offset: 5 });

    const op = createSetOperation(astWithOffset);

    const sql = compileSqlite(op);
    expect(sql).toContain("OFFSET");
  });

  it("supports a leaf combining traversal + GROUP BY", () => {
    const astWithMultiple = createMinimalAst("a", {
      traversals: [
        {
          edgeKinds: ["knows"],
          edgeAlias: "e",
          nodeKinds: ["Person"],
          nodeAlias: "friend",
          direction: "out",
          joinFromAlias: "a",
          joinEdgeField: "to_id",
          optional: false,
        },
      ],
      groupBy: {
        fields: [
          {
            __type: "field_ref",
            alias: "a",
            path: ["props", "category"],
          },
        ],
      },
    });

    const op = createSetOperation(astWithMultiple);

    expect(() => compileSqlite(op)).not.toThrow();
  });
});

// ============================================================
// Leaf vector metric validation
// ============================================================

// Each leaf compiles through the full query compiler, so a leaf's vector
// predicate is validated against the active vector strategy the same way a
// standalone query's is — the set-operation wrapper adds no validation of
// its own and needs no strategy plumbed through it.
const VECTOR_LEAF_SLOTS: VectorSlotMap = new Map([
  [
    vectorSlotKey("TestKind", "embedding"),
    { dimensions: 3, metric: "cosine", indexType: "hnsw" },
  ],
]);

function createOpWithVectorLeaf(): SetOperation {
  const vectorPredicate: VectorSimilarityPredicate = {
    __type: "vector_similarity",
    field: {
      __type: "field_ref",
      alias: "a",
      jsonPointer: jsonPointer(["embedding"]),
      path: ["props", "embedding"],
      valueType: "embedding",
    },
    limit: 8,
    metric: "inner_product",
    queryEmbedding: [0.1, 0.2, 0.3],
  };
  return createSetOperation(
    createMinimalAst("a", {
      predicates: [{ targetAlias: "a", expression: vectorPredicate }],
    }),
  );
}

describe("set operation leaf vector metric validation", () => {
  it("rejects a leaf's vector metric unsupported by the dialect fallback", () => {
    // SQLite's dialect fallback metric list is cosine/l2, so without a
    // configured strategy the inner_product leaf is rejected.
    expect(() =>
      compileSetOperation(createOpWithVectorLeaf(), "test", {
        dialect: "sqlite",
        vectorSlots: VECTOR_LEAF_SLOTS,
      }),
    ).toThrow(/inner_product.*not supported for dialect "sqlite"/);
  });

  it("honors a configured strategy that advertises the leaf's metric", () => {
    // pgvectorStrategy advertises inner_product, so the same leaf compiles
    // clean on a dialect/strategy pair that supports it.
    expect(() =>
      compileSetOperation(createOpWithVectorLeaf(), "test", {
        dialect: "postgres",
        vectorSlots: VECTOR_LEAF_SLOTS,
        vectorStrategy: pgvectorStrategy,
      }),
    ).not.toThrow();
  });
});

describe("set operation leaf fulltext strategy validation", () => {
  it("accepts a leaf refused by the default when the configured strategy supports it", () => {
    const fulltextLeaf = createMinimalAst("a", {
      predicates: [
        {
          targetAlias: "a",
          expression: {
            __type: "fulltext_match",
            field: {
              __type: "field_ref",
              alias: "a",
              path: ["$fulltext"],
            },
            query: "example",
            mode: "websearch",
            language: "english",
            limit: 5,
          },
        },
      ],
    });
    const operation = createSetOperation(fulltextLeaf);

    expect(() =>
      compileSetOperation(operation, "test", { dialect: "sqlite" }),
    ).toThrow(UnsupportedPredicateError);
    expect(() =>
      compileSetOperation(operation, "test", { dialect: "sqlite" }),
    ).toThrow(/does not honor a per-query `language` override/);
    expect(() =>
      compileSetOperation(operation, "test", {
        dialect: "sqlite",
        fulltextStrategy: {
          ...fts5Strategy,
          name: "lang_fts5",
          supportsLanguageOverride: true,
        },
      }),
    ).not.toThrow();
  });

  it("uses the configured fulltext strategy for a leaf", () => {
    const fulltextLeaf = createMinimalAst("a", {
      predicates: [
        {
          targetAlias: "a",
          expression: {
            __type: "fulltext_match",
            field: {
              __type: "field_ref",
              alias: "a",
              path: ["$fulltext"],
            },
            query: "example",
            mode: "websearch",
            language: "english",
            limit: 5,
          },
        },
      ],
    });
    const operation = createSetOperation(fulltextLeaf);

    expect(() =>
      compileSetOperation(operation, "test", { dialect: "postgres" }),
    ).not.toThrow();
    expect(() =>
      compileSetOperation(operation, "test", {
        dialect: "postgres",
        fulltextStrategy: fts5Strategy,
      }),
    ).toThrow(/does not honor a per-query `language` override/);
  });
});
