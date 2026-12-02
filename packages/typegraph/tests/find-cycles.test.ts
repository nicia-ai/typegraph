import { describe, expect, it } from "vitest";

import { GraphAlgorithmSearchLimitError } from "../src/errors";
import type { WorkingNode } from "../src/store/algorithms/directed-working-graph";
import { enumerateElementaryCycles } from "../src/store/algorithms/find-cycles";
import { requireDefined } from "../src/utils/presence";

function ring(size: number): WorkingNode[] {
  const nodes = Array.from({ length: size }, (_, index): WorkingNode => ({
    identity: { kind: "Node", id: String(index).padStart(5, "0") },
    outgoing: [],
  }));
  for (const [index, node] of nodes.entries()) {
    const target = requireDefined(nodes[(index + 1) % size]);
    node.outgoing.push({
      identity: { kind: "Link", id: `next-${index}` },
      target,
    });
  }
  return nodes;
}

describe("bounded directed cycle search", () => {
  it("uses the search budget to establish whether the cap omitted another cycle", () => {
    const first = requireDefined(ring(1)[0]);
    const second: WorkingNode = {
      identity: { kind: "Node", id: "second" },
      outgoing: [],
    };
    second.outgoing.push({
      identity: { kind: "Link", id: "self" },
      target: second,
    });
    const limits = { maxCycles: 1, maxLength: 1, maxSearchSteps: 1 };
    expect(enumerateElementaryCycles([first], limits)).toMatchObject({
      cycles: [{ length: 1 }],
      truncated: false,
    });
    expect(() => enumerateElementaryCycles([first, second], limits)).toThrow(
      GraphAlgorithmSearchLimitError,
    );
    expect(
      enumerateElementaryCycles([first, second], {
        ...limits,
        maxSearchSteps: 2,
      }),
    ).toMatchObject({ cycles: [{ length: 1 }], truncated: true });
  });

  it("bounds work even when a cyclic component has no qualifying cycle", () => {
    const nodes = ring(20);
    expect(() =>
      enumerateElementaryCycles(nodes, {
        maxLength: 19,
        maxCycles: 100,
        maxSearchSteps: 15,
      }),
    ).toThrow(GraphAlgorithmSearchLimitError);
    expect(
      enumerateElementaryCycles(nodes, {
        maxLength: 19,
        maxCycles: 100,
        maxSearchSteps: 210,
      }),
    ).toEqual({ cycles: [], truncated: false });
  });

  it("charges for the path materialized by an emitted cycle", () => {
    const nodes = ring(3);
    expect(() =>
      enumerateElementaryCycles(nodes, {
        maxLength: 3,
        maxCycles: 1,
        // Six examined hops plus two copied pairs require eight steps.
        maxSearchSteps: 7,
      }),
    ).toThrow(GraphAlgorithmSearchLimitError);
    expect(
      enumerateElementaryCycles(nodes, {
        maxLength: 3,
        maxCycles: 1,
        maxSearchSteps: 8,
      }),
    ).toMatchObject({ cycles: [{ length: 3 }], truncated: false });
  });

  it("enumerates cycles deeper than the JavaScript call stack", () => {
    const size = 25_000;
    const nodes = ring(size);
    requireDefined(nodes.at(-2)).outgoing.push({
      identity: { kind: "Link", id: "shortcut" },
      target: requireDefined(nodes[0]),
    });
    const result = enumerateElementaryCycles(nodes, {
      maxCycles: 1,
      maxLength: size,
      maxSearchSteps: size * 2,
    });
    expect(result.truncated).toBe(true);
    const cycle = requireDefined(result.cycles[0]);
    expect(cycle.length).toBe(size - 1);
    expect(cycle.nodes).toHaveLength(size - 1);
    expect(cycle.edges).toHaveLength(size - 1);
    expect(cycle.edges.at(-1)).toEqual({ kind: "Link", id: "shortcut" });
  });
});
