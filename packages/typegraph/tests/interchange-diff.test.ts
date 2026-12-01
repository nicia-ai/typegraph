import { describe, expect, it } from "vitest";

import { ValidationError } from "../src/errors";
import {
  diffGraphs,
  FORMAT_VERSION,
  type GraphData,
  GraphDiffSchema,
  type InterchangeEdge,
  type InterchangeNode,
} from "../src/interchange";

const FIRST_INSTANT = "2026-01-01T00:00:00.000Z";
const SECOND_INSTANT = "2026-02-01T00:00:00.000Z";

const EMPTY_DIFF = {
  nodes: { added: [], removed: [], modified: [] },
  edges: { added: [], removed: [], modified: [] },
};

function snapshot(
  nodes: InterchangeNode[] = [],
  edges: InterchangeEdge[] = [],
): GraphData {
  return {
    formatVersion: FORMAT_VERSION,
    exportedAt: FIRST_INSTANT,
    source: { type: "external" },
    nodes,
    edges,
  };
}

function claim(
  id: string,
  properties: InterchangeNode["properties"] = {},
): InterchangeNode {
  return { kind: "Claim", id, properties };
}

function supports(
  id: string,
  properties: InterchangeEdge["properties"] = {},
): InterchangeEdge {
  return {
    kind: "supports",
    id,
    from: { kind: "Claim", id: "premise" },
    to: { kind: "Claim", id: "conclusion" },
    properties,
  };
}

describe("diffGraphs", () => {
  it("ignores envelope changes, nested object key order, and undefined object fields", () => {
    const base = snapshot([
      claim("claim", {
        statement: { premises: [{ a: 1, b: 2 }], conclusion: "yes" },
        absent: undefined,
      }),
    ]);
    const head = {
      ...snapshot([
        claim("claim", {
          statement: { conclusion: "yes", premises: [{ b: 2, a: 1 }] },
        }),
      ]),
      exportedAt: SECOND_INSTANT,
      source: { type: "external" as const, description: "other source" },
    };

    expect(diffGraphs(base, head)).toEqual(EMPTY_DIFF);
    expect(diffGraphs(base, head, { ignoreMeta: false })).toEqual(EMPTY_DIFF);
  });

  it("classifies and orders complete added, removed, and modified records", () => {
    const removedFirst = claim("a-removed");
    const removedLast = { ...claim("0-removed"), kind: "Source" };
    const addedFirst = claim("a-added");
    const addedLast = { ...claim("0-added"), kind: "Source" };
    const beforeFirst = claim("a-edited", { steps: ["one", "two"] });
    const beforeLast = claim("z-edited", { removed: true });
    const afterFirst = claim("a-edited", { steps: ["two", "one"] });
    const afterLast = claim("z-edited", { added: true });
    const removedEdge = supports("old");
    const addedEdge = supports("new");
    const base = snapshot(
      [removedLast, beforeLast, removedFirst, beforeFirst],
      [removedEdge],
    );
    const head = snapshot(
      [addedLast, afterLast, addedFirst, afterFirst],
      [addedEdge],
    );
    const baseBeforeDiff = structuredClone(base);
    const headBeforeDiff = structuredClone(head);

    const diff = diffGraphs(base, head);
    const changes = { properties: true, validity: false, meta: false };

    expect(diff).toEqual({
      nodes: {
        added: [addedFirst, addedLast],
        removed: [removedFirst, removedLast],
        modified: [
          { before: beforeFirst, after: afterFirst, changes },
          { before: beforeLast, after: afterLast, changes },
        ],
      },
      edges: { added: [addedEdge], removed: [removedEdge], modified: [] },
    });
    expect(GraphDiffSchema.parse(diff)).toEqual(diff);
    expect(base).toEqual(baseBeforeDiff);
    expect(head).toEqual(headBeforeDiff);
  });

  it("compares both edge endpoints and distinguishes them from property changes", () => {
    const fromBefore = supports("from");
    const toBefore = supports("to");
    const propertyBefore = supports("property", { confidence: 0.2 });
    const fromAfter = {
      ...fromBefore,
      from: { ...fromBefore.from, kind: "Evidence" },
    };
    const toAfter = {
      ...toBefore,
      to: { ...toBefore.to, id: "new-conclusion" },
    };
    const propertyAfter = supports("property", { confidence: 0.8 });

    const diff = diffGraphs(
      snapshot([], [toBefore, propertyBefore, fromBefore]),
      snapshot([], [propertyAfter, fromAfter, toAfter]),
    );

    expect(diff.edges.modified).toEqual([
      {
        before: fromBefore,
        after: fromAfter,
        changes: {
          properties: false,
          validity: false,
          meta: false,
          endpoints: true,
        },
      },
      {
        before: propertyBefore,
        after: propertyAfter,
        changes: {
          properties: true,
          validity: false,
          meta: false,
          endpoints: false,
        },
      },
      {
        before: toBefore,
        after: toAfter,
        changes: {
          properties: false,
          validity: false,
          meta: false,
          endpoints: true,
        },
      },
    ]);
  });

  it("reports node and edge metadata changes only when requested", () => {
    const nodeBefore = {
      ...claim("claim"),
      meta: { version: 1, updatedAt: FIRST_INSTANT },
    };
    const nodeAfter = {
      ...nodeBefore,
      meta: { version: 2, updatedAt: SECOND_INSTANT },
    };
    const edgeBefore = supports("edge");
    const edgeAfter = { ...edgeBefore, meta: { createdAt: FIRST_INSTANT } };
    const base = snapshot([nodeBefore], [edgeBefore]);
    const head = snapshot([nodeAfter], [edgeAfter]);

    expect(diffGraphs(base, head)).toEqual(EMPTY_DIFF);
    expect(diffGraphs(base, head, { ignoreMeta: true })).toEqual(EMPTY_DIFF);
    const diff = diffGraphs(base, head, { ignoreMeta: false });
    expect(diff.nodes.modified[0]?.changes).toEqual({
      properties: false,
      validity: false,
      meta: true,
    });
    expect(diff.edges.modified[0]?.changes).toEqual({
      properties: false,
      validity: false,
      meta: true,
      endpoints: false,
    });
  });

  it("compares validity independently of metadata, including an explicit open lower bound", () => {
    const base = snapshot([claim("claim")], [supports("edge")]);
    const head = snapshot(
      [
        // eslint-disable-next-line unicorn/no-null -- The interchange format distinguishes an explicit open lower bound from omission.
        { ...claim("claim"), validFrom: null },
      ],
      [{ ...supports("edge"), validTo: SECOND_INSTANT }],
    );
    const diff = diffGraphs(base, head);

    expect(diff.nodes.modified[0]?.changes).toEqual({
      properties: false,
      validity: true,
      meta: false,
    });
    expect(diff.edges.modified[0]?.changes).toEqual({
      properties: false,
      validity: true,
      meta: false,
      endpoints: false,
    });
  });

  it("keeps distinct kinds and IDs even when a delimiter-based key would collide", () => {
    const first = { ...claim("b\u0000c"), kind: "a" };
    const second = { ...claim("c"), kind: "a\u0000b" };
    expect(diffGraphs(snapshot([first]), snapshot([second])).nodes).toEqual({
      added: [second],
      removed: [first],
      modified: [],
    });
  });

  it("refuses duplicate keys in each snapshot even if both records are identical", () => {
    const node = claim("duplicate");
    const edge = supports("duplicate");

    expect(() => diffGraphs(snapshot([node, node]), snapshot())).toThrow(
      ValidationError,
    );
    expect(() => diffGraphs(snapshot(), snapshot([], [edge, edge]))).toThrow(
      /Duplicate .* head\.edges/,
    );
  });
});
