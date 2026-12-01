import fc from "fast-check";
import { describe, expect, it } from "vitest";

import {
  diffGraphs,
  FORMAT_VERSION,
  type GraphData,
} from "../../src/interchange";

const EMPTY = {
  formatVersion: FORMAT_VERSION,
  exportedAt: "2026-01-01T00:00:00.000Z",
  source: { type: "external" },
  nodes: [],
  edges: [],
} satisfies GraphData;

describe("diffGraphs properties", () => {
  it("ignores object insertion order at any nesting level", () => {
    fc.assert(
      fc.property(fc.jsonValue(), fc.jsonValue(), (left, right) => {
        const node = { kind: "Claim", id: "claim" };
        const base = {
          ...EMPTY,
          nodes: [{ ...node, properties: { items: [{ left, right }] } }],
        };
        const head = {
          ...EMPTY,
          nodes: [{ ...node, properties: { items: [{ right, left }] } }],
        };

        expect(diffGraphs(base, head).nodes.modified).toEqual([]);
      }),
    );
  });

  it("produces the same ordered entity changes for either snapshot's input order", () => {
    const nodeKeys = fc.uniqueArray(
      fc.record({
        kind: fc.string({ minLength: 1 }),
        id: fc.string({ minLength: 1 }),
      }),
      { selector: (key) => JSON.stringify([key.kind, key.id]), minLength: 2 },
    );
    fc.assert(
      fc.property(nodeKeys, (keys) => {
        const nodes = keys.map((key) => ({
          ...key,
          properties: { done: false },
        }));
        const base = { ...EMPTY, nodes };
        const head = {
          ...EMPTY,
          nodes: nodes.map((node) => ({ ...node, properties: { done: true } })),
        };
        const diff = diffGraphs(base, head);

        expect(diff.nodes.modified).toHaveLength(keys.length);
        expect(
          diffGraphs(
            { ...base, nodes: base.nodes.toReversed() },
            { ...head, nodes: head.nodes.toReversed() },
          ),
        ).toEqual(diff);
      }),
    );
  });
});
