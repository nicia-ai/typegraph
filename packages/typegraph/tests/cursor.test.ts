/**
 * Cursor Encoding/Decoding Tests
 *
 * Tests for the cursor module which handles keyset pagination cursors.
 * Cursors are opaque URL-safe base64-encoded JSON containing:
 * - Version for forward compatibility
 * - Direction indicator (forward/backward)
 * - Column values at cursor position
 * - Column identifiers for validation
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  ConfigurationError,
  defineGraph,
  defineNode,
  embedding,
  searchable,
  ValidationError,
} from "../src";
import { type OrderSpec } from "../src/query/ast";
import { createQueryBuilder } from "../src/query/builder";
import {
  type VectorSlotDescriptor,
  vectorSlotKey,
} from "../src/query/compiler/schema";
import {
  buildColumnId,
  buildCursorFromRow,
  decodeCursor,
  encodeCursor,
  extractCursorValue,
  requireCursorFieldKeysCarriedExactly,
  searchCursorFingerprint,
  validateCursorColumns,
} from "../src/query/cursor";
import { pgvectorStrategy } from "../src/query/dialect/vector/pgvector-strategy";
import { sqliteVecStrategy } from "../src/query/dialect/vector/sqlite-vec-strategy";
import { buildKindRegistry } from "../src/registry";

describe("Cursor Encoding", () => {
  it("encodes cursor data to URL-safe base64", () => {
    const data = {
      v: 1,
      d: "f" as const,
      vals: ["Alice", 25],
      cols: ["p.name", "p.age"],
    };

    const encoded = encodeCursor(data);

    // Should be URL-safe (no +, /, or =)
    expect(encoded).not.toContain("+");
    expect(encoded).not.toContain("/");
    expect(encoded).not.toContain("=");

    // Should be decodable
    const decoded = decodeCursor(encoded);
    expect(decoded).toEqual(data);
  });

  it("handles special characters in values", () => {
    const data = {
      v: 1,
      d: "b" as const,
      vals: ["O'Brien", "test@example.com", "hello/world"],
      cols: ["p.name", "p.email", "p.path"],
    };

    const encoded = encodeCursor(data);
    const decoded = decodeCursor(encoded);
    expect(decoded).toEqual(data);
  });

  it("handles null and undefined values", () => {
    const data = {
      v: 1,
      d: "f" as const,
      // eslint-disable-next-line unicorn/no-null -- testing JSON null handling
      vals: [null, undefined, "value"],
      cols: ["p.a", "p.b", "p.c"],
    };

    const encoded = encodeCursor(data);
    const decoded = decodeCursor(encoded);
    // eslint-disable-next-line unicorn/no-null -- JSON serialization converts undefined to null
    expect(decoded.vals[0]).toBe(null);
    // eslint-disable-next-line unicorn/no-null -- JSON serialization converts undefined to null
    expect(decoded.vals[1]).toBe(null);
    expect(decoded.vals[2]).toBe("value");
  });

  it("handles numeric values", () => {
    const data = {
      v: 1,
      d: "f" as const,
      vals: [42, 3.14159, -100, 0],
      cols: ["p.a", "p.b", "p.c", "p.d"],
    };

    const encoded = encodeCursor(data);
    const decoded = decodeCursor(encoded);
    expect(decoded.vals).toEqual([42, 3.14159, -100, 0]);
  });
});

describe("Cursor Decoding", () => {
  it("throws ValidationError for invalid base64", () => {
    expect(() => decodeCursor("not-valid-base64!!!")).toThrow(ValidationError);
  });

  it("throws ValidationError for invalid JSON", () => {
    const invalidJson = btoa("not json");
    expect(() => decodeCursor(invalidJson)).toThrow(ValidationError);
  });

  it("throws ValidationError for unsupported version", () => {
    const futureVersion = btoa(
      JSON.stringify({
        v: 999,
        d: "f",
        vals: [],
        cols: [],
      }),
    );
    expect(() => decodeCursor(futureVersion)).toThrow(ValidationError);
    expect(() => decodeCursor(futureVersion)).toThrow(/version/i);
  });

  it("throws ValidationError for invalid direction", () => {
    const invalidDirection = btoa(
      JSON.stringify({
        v: 1,
        d: "x",
        vals: [],
        cols: [],
      }),
    );
    expect(() => decodeCursor(invalidDirection)).toThrow(ValidationError);
    expect(() => decodeCursor(invalidDirection)).toThrow(/direction/i);
  });

  it("throws ValidationError for mismatched column count", () => {
    const mismatchedCounts = btoa(
      JSON.stringify({
        v: 1,
        d: "f",
        vals: [1, 2, 3],
        cols: ["a", "b"],
      }),
    );
    expect(() => decodeCursor(mismatchedCounts)).toThrow(ValidationError);
    expect(() => decodeCursor(mismatchedCounts)).toThrow(/mismatch/i);
  });

  it("throws ValidationError for a column that is not a string", () => {
    // An object whose conversion to text throws reached a refusal's message
    // as a TypeError.
    for (const column of [{ toString: false }, 1, true]) {
      const forged = btoa(
        JSON.stringify({ v: 1, d: "f", vals: [1], cols: [column] }),
      );
      expect(() => decodeCursor(forged)).toThrow(ValidationError);
    }
  });
});

describe("buildColumnId", () => {
  it("builds column ID from field ref path", () => {
    const orderSpec: OrderSpec = {
      field: {
        __type: "field_ref",
        alias: "p",
        path: ["props", "name"],
      },
      direction: "asc",
    };

    const columnId = buildColumnId(orderSpec);
    expect(columnId).toBe("p.name");
  });

  it("handles simple paths", () => {
    const orderSpec: OrderSpec = {
      field: {
        __type: "field_ref",
        alias: "person",
        path: ["id"],
      },
      direction: "desc",
    };

    const columnId = buildColumnId(orderSpec);
    expect(columnId).toBe("person.id");
  });
});

describe("extractCursorValue", () => {
  it("extracts value from alias-keyed row using path", () => {
    const row = {
      p: { id: "123", props: { name: "Alice", age: 30 } },
    };

    // Path navigates through the nested structure
    const spec: OrderSpec = {
      field: {
        __type: "field_ref",
        alias: "p",
        path: ["props", "name"],
      },
      direction: "asc",
    };

    const value = extractCursorValue(row, spec);
    expect(value).toBe("Alice");
  });

  it("extracts id field", () => {
    const row = {
      p: { id: "123", props: { name: "Alice" } },
    };

    const spec: OrderSpec = {
      field: {
        __type: "field_ref",
        alias: "p",
        path: ["id"],
      },
      direction: "asc",
    };

    const value = extractCursorValue(row, spec);
    expect(value).toBe("123");
  });

  it("handles nested paths", () => {
    const row = {
      p: {
        props: {
          address: {
            city: "New York",
          },
        },
      },
    };

    const spec: OrderSpec = {
      field: {
        __type: "field_ref",
        alias: "p",
        path: ["props", "address", "city"],
      },
      direction: "asc",
    };

    const value = extractCursorValue(row, spec);
    expect(value).toBe("New York");
  });

  it("returns undefined for missing values", () => {
    const row = {
      p: { props: {} },
    };

    const spec: OrderSpec = {
      field: {
        __type: "field_ref",
        alias: "p",
        path: ["props", "nonexistent"],
      },
      direction: "asc",
    };

    const value = extractCursorValue(row, spec);
    expect(value).toBeUndefined();
  });
});

describe("buildCursorFromRow", () => {
  it("builds forward cursor from row", () => {
    const row = {
      p: { id: "123", props: { name: "Alice", age: 30 } },
    };

    const orderSpecs: OrderSpec[] = [
      {
        field: {
          __type: "field_ref",
          alias: "p",
          path: ["props", "name"],
        },
        direction: "asc",
      },
    ];

    const cursor = buildCursorFromRow(row, orderSpecs, "f");
    const decoded = decodeCursor(cursor);

    expect(decoded.d).toBe("f");
    expect(decoded.vals).toEqual(["Alice"]);
  });

  it("builds backward cursor from row with multiple columns", () => {
    const row = {
      p: { id: "123", props: { name: "Bob", age: 25 } },
    };

    const orderSpecs: OrderSpec[] = [
      {
        field: {
          __type: "field_ref",
          alias: "p",
          path: ["props", "name"],
        },
        direction: "asc",
      },
      {
        field: {
          __type: "field_ref",
          alias: "p",
          path: ["props", "age"],
        },
        direction: "desc",
      },
    ];

    const cursor = buildCursorFromRow(row, orderSpecs, "b");
    const decoded = decodeCursor(cursor);

    expect(decoded.d).toBe("b");
    expect(decoded.vals).toEqual(["Bob", 25]);
  });
});

describe("validateCursorColumns", () => {
  it("validates matching columns", () => {
    const cursorData = {
      v: 1,
      d: "f" as const,
      vals: ["Alice"],
      cols: ["p.name"],
    };

    const orderSpecs: OrderSpec[] = [
      {
        field: {
          __type: "field_ref",
          alias: "p",
          path: ["props", "name"],
        },
        direction: "asc",
      },
    ];

    // Should not throw
    expect(() => {
      validateCursorColumns(cursorData, orderSpecs, {
        textAdmitsNul: true,
        jsonIntegersReadAsInt64: false,
      });
    }).not.toThrow();
  });

  it("throws for column count mismatch", () => {
    const cursorData = {
      v: 1,
      d: "f" as const,
      vals: ["Alice", 30],
      cols: ["p.name", "p.age"],
    };

    const orderSpecs: OrderSpec[] = [
      {
        field: {
          __type: "field_ref",
          alias: "p",
          path: ["props", "name"],
        },
        direction: "asc",
      },
    ];

    expect(() => {
      validateCursorColumns(cursorData, orderSpecs, {
        textAdmitsNul: true,
        jsonIntegersReadAsInt64: false,
      });
    }).toThrow(ValidationError);
  });

  it("throws for column name mismatch", () => {
    const cursorData = {
      v: 1,
      d: "f" as const,
      vals: ["Alice"],
      cols: ["p.email"],
    };

    const orderSpecs: OrderSpec[] = [
      {
        field: {
          __type: "field_ref",
          alias: "p",
          path: ["props", "name"],
        },
        direction: "asc",
      },
    ];

    expect(() => {
      validateCursorColumns(cursorData, orderSpecs, {
        textAdmitsNul: true,
        jsonIntegersReadAsInt64: false,
      });
    }).toThrow(ValidationError);
  });
});

describe("searchCursorFingerprint", () => {
  const Document = defineNode("Doc", {
    schema: z.object({ title: searchable({ language: "english" }) }),
  });
  const Post = defineNode("Post", {
    schema: z.object({ title: searchable({ language: "english" }) }),
  });
  const graph = defineGraph({
    id: "fingerprint",
    nodes: { Doc: { type: Document }, Post: { type: Post } },
    edges: {},
  });
  const search = (kind: "Doc" | "Post", text: string) =>
    createQueryBuilder<typeof graph>(graph.id, buildKindRegistry(graph))
      .from(kind, "a")
      .whereNode("a", (a) => a.$fulltext.matches(text, 10))
      .select((ctx) => ({ id: ctx.a.id }))
      .toAst();

  it("tells apart searches over different kinds, texts and dialects", () => {
    const document = searchCursorFingerprint(
      search("Doc", "climate"),
      graph.id,
      { dialect: "sqlite" },
    );
    expect(
      searchCursorFingerprint(search("Doc", "climate"), graph.id, {
        dialect: "sqlite",
      }),
    ).toBe(document);
    expect(
      new Set([
        document,
        searchCursorFingerprint(search("Post", "climate"), graph.id, {
          dialect: "sqlite",
        }),
        searchCursorFingerprint(search("Doc", "report"), graph.id, {
          dialect: "sqlite",
        }),
        searchCursorFingerprint(search("Doc", "climate"), graph.id, {
          dialect: "postgres",
        }),
      ]).size,
    ).toBe(4);
  });

  const searchDocuments = (text: string) =>
    createQueryBuilder<typeof graph>(graph.id, buildKindRegistry(graph))
      .from("Doc", "d")
      .whereNode("d", (d) => d.$fulltext.matches(text, 10))
      .select((ctx) => ({ id: ctx.d.id }))
      .toAst();

  it("does not collide where a 32-bit hash did", () => {
    // Both texts hashed to 97757315 under the 32-bit fingerprint, so each
    // search accepted the other's cursor.
    for (const dialect of ["sqlite", "postgres"] as const) {
      expect(
        searchCursorFingerprint(searchDocuments("climate 2957"), graph.id, {
          dialect: dialect,
        }),
      ).not.toBe(
        searchCursorFingerprint(searchDocuments("climate 52473"), graph.id, {
          dialect: dialect,
        }),
      );
    }
  });

  it("binds the graph and the configuration the backend resolves for the search", () => {
    const Embedded = defineNode("Emb", {
      schema: z.object({
        title: searchable({ language: "english" }),
        vec: embedding(3),
      }),
    });
    const embeddedGraph = defineGraph({
      id: "fingerprint_embedded",
      nodes: { Emb: { type: Embedded } },
      edges: {},
    });
    const builder = () =>
      createQueryBuilder<typeof embeddedGraph>(
        embeddedGraph.id,
        buildKindRegistry(embeddedGraph),
      ).from("Emb", "e");
    const vectorSearch = (metric?: "cosine" | "l2") =>
      builder()
        .whereNode("e", (node) =>
          node.vec.similarTo(
            [1, 0, 0],
            5,
            metric === undefined ? {} : { metric },
          ),
        )
        .select((ctx) => ({ id: ctx.e.id }))
        .toAst();
    const hybridSearch = (
      fusion: Parameters<ReturnType<typeof builder>["fuseWith"]>[0],
    ) =>
      builder()
        .whereNode("e", (node) => node.vec.similarTo([1, 0, 0], 5))
        .whereNode("e", (node) => node.$fulltext.matches("climate", 5))
        .fuseWith(fusion)
        .select((ctx) => ({ id: ctx.e.id }))
        .toAst();
    const slots = (slot: Partial<VectorSlotDescriptor>) =>
      new Map([
        [
          vectorSlotKey("Emb", "vec"),
          {
            dimensions: 3,
            metric: "cosine" as const,
            indexType: "hnsw" as const,
            ...slot,
          },
        ],
      ]);
    const options = (
      overrides: Readonly<{
        slot?: Partial<VectorSlotDescriptor>;
        strategy?: typeof pgvectorStrategy;
        languages?: ReadonlyMap<string, string>;
      }> = {},
    ) => ({
      dialect: "postgres" as const,
      vectorStrategy: overrides.strategy ?? pgvectorStrategy,
      vectorSlots: slots(overrides.slot ?? {}),
      fulltextLanguages: overrides.languages ?? new Map([["Emb", "english"]]),
    });
    const fingerprint = searchCursorFingerprint(
      vectorSearch(),
      embeddedGraph.id,
      options(),
    );
    // The metric the slot supplies is the one the search ranks by, stated
    // or not.
    expect(
      searchCursorFingerprint(
        vectorSearch("cosine"),
        embeddedGraph.id,
        options(),
      ),
    ).toBe(fingerprint);
    // Defaulted and stated fusion constants rank alike.
    expect(
      searchCursorFingerprint(
        hybridSearch({ k: 60, weights: { vector: 1, fulltext: 1 } }),
        embeddedGraph.id,
        options(),
      ),
    ).toBe(
      searchCursorFingerprint(hybridSearch({}), embeddedGraph.id, options()),
    );
    const hybrid = searchCursorFingerprint(
      hybridSearch({}),
      embeddedGraph.id,
      options(),
    );
    expect(
      new Set([
        fingerprint,
        // Another graph.
        searchCursorFingerprint(vectorSearch(), "fingerprint_other", options()),
        // The slot supplies another metric to a search that states none.
        searchCursorFingerprint(
          vectorSearch(),
          embeddedGraph.id,
          options({ slot: { metric: "l2" } }),
        ),
        // Another dimension count or index type.
        searchCursorFingerprint(
          vectorSearch(),
          embeddedGraph.id,
          options({ slot: { dimensions: 4 } }),
        ),
        searchCursorFingerprint(
          vectorSearch(),
          embeddedGraph.id,
          options({ slot: { indexType: "ivfflat" } }),
        ),
        // Another strategy.
        searchCursorFingerprint(
          vectorSearch(),
          embeddedGraph.id,
          options({ strategy: sqliteVecStrategy }),
        ),
      ]).size,
    ).toBe(6);
    expect(
      new Set([
        hybrid,
        // Another fusion constant or declared language.
        searchCursorFingerprint(
          hybridSearch({ k: 61 }),
          embeddedGraph.id,
          options(),
        ),
        searchCursorFingerprint(
          hybridSearch({ weights: { vector: 2 } }),
          embeddedGraph.id,
          options(),
        ),
        searchCursorFingerprint(
          hybridSearch({}),
          embeddedGraph.id,
          options({ languages: new Map([["Emb", "german"]]) }),
        ),
      ]).size,
    ).toBe(4);
  });

  it("is a 128-bit digest", () => {
    expect(
      searchCursorFingerprint(search("Doc", "climate"), graph.id, {
        dialect: "sqlite",
      }),
    ).toMatch(/^[\da-f]{32}$/);
  });
});

describe("encodeCursor", () => {
  it("encodes values outside Latin-1 and decodes them unchanged", () => {
    const data = {
      v: 1,
      d: "f",
      vals: ["東京", "😀", "é"],
      cols: ["a", "b", "c"],
    } as const;
    expect(decodeCursor(encodeCursor(data))).toEqual(data);
  });
});

/**
 * A cursor carrying `valueJson` for the key `p.rank`, written as JSON text:
 * `encodeCursor` cannot stringify a value nested as deep as a test needs.
 */
function cursorCarrying(valueJson: string): string {
  return btoa(`{"v":1,"d":"f","vals":[${valueJson}],"cols":["p.rank"]}`)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

/** `"leaf"` inside `depth` nested arrays. */
function nestedArrays(depth: number): unknown {
  let value: unknown = "leaf";
  for (let level = 0; level < depth; level += 1) value = [value];
  return value;
}

describe("a cursor value nested past any depth a key holds", () => {
  // A key of unknown type carries its JSON value, which may be an array or
  // an object; one nested deeper than any stack walks must be refused as a
  // cursor not issued for the query, not escape validation as a RangeError.
  const unknownTypeKey: OrderSpec = {
    field: { __type: "field_ref", alias: "p", path: ["props", "rank"] },
    direction: "asc",
  };
  const depth = 200_000;

  for (const [shape, open, close] of [
    ["array", "[", "]"],
    ["object", '{"key":', "}"],
  ] as const) {
    it(`refuses a deeply nested ${shape} with a ValidationError`, () => {
      const cursor = cursorCarrying(
        `${open.repeat(depth)}"leaf"${close.repeat(depth)}`,
      );
      expect(() =>
        validateCursorColumns(decodeCursor(cursor), [unknownTypeKey], {
          textAdmitsNul: true,
          jsonIntegersReadAsInt64: false,
        }),
      ).toThrow(ValidationError);
    });
  }
});

describe("requireCursorFieldKeysCarriedExactly", () => {
  const key: OrderSpec = {
    field: { __type: "field_ref", alias: "p", path: ["props", "rank"] },
    direction: "asc",
  };
  function refusal(value: unknown, jsonIntegersReadAsInt64: boolean) {
    try {
      requireCursorFieldKeysCarriedExactly([value], [key], {
        jsonIntegersReadAsInt64,
      });
      return "issued";
    } catch (error) {
      return error instanceof ConfigurationError ?
          error.details["code"]
        : error;
    }
  }

  it("refuses an integer key past 2^53 where the engine reads it as a 64-bit integer, and only there", () => {
    expect(
      [
        2 ** 53 - 1,
        2 ** 53,
        -(10 ** 17 + 16),
        2 ** 63 - 1024,
        2 ** 63,
        1e21,
        0.5,
        "100000000000000020",
      ].map((value) => [refusal(value, true), refusal(value, false)]),
    ).toEqual([
      ["issued", "issued"],
      ["CURSOR_KEY_UNREPRESENTABLE", "issued"],
      ["CURSOR_KEY_UNREPRESENTABLE", "issued"],
      ["CURSOR_KEY_UNREPRESENTABLE", "issued"],
      ["issued", "issued"],
      ["issued", "issued"],
      ["issued", "issued"],
      ["issued", "issued"],
    ]);
  });

  it("refuses a key nested deeper than a cursor's validation walks, on every engine", () => {
    expect(
      [1000, 1001].map((depth) => [
        refusal(nestedArrays(depth), true),
        refusal(nestedArrays(depth), false),
      ]),
    ).toEqual([
      ["issued", "issued"],
      ["CURSOR_KEY_UNREPRESENTABLE", "CURSOR_KEY_UNREPRESENTABLE"],
    ]);
  });
});
