import { describe, expect, it } from "vitest";

import { GraphAlgorithmSearchLimitError } from "../src/errors";
import type { WorkingNode } from "../src/store/algorithms/directed-working-graph";
import { enumerateElementaryCycles } from "../src/store/algorithms/find-cycles";
import { requireDefined } from "../src/utils/presence";

function ring(size: number, step: 1 | -1 = 1): WorkingNode[] {
  const nodes = Array.from({ length: size }, (_, index): WorkingNode => ({
    identity: { kind: "Node", id: String(index).padStart(5, "0") },
    outgoing: [],
  }));
  for (const [index, node] of nodes.entries()) {
    const target = requireDefined(nodes[(index + step + size) % size]);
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

  it("prunes sparse branches that cannot close within the length bound", () => {
    const nodes = ring(43);
    const first = requireDefined(nodes[0]);
    const loop = { kind: "Link", id: "self" };
    first.outgoing.push({ identity: loop, target: first });
    for (let index = 1; index + 2 < nodes.length; index += 1) {
      requireDefined(nodes[index]).outgoing.push({
        identity: { kind: "Link", id: `skip-${index}` },
        target: requireDefined(nodes[index + 2]),
      });
    }

    // Every path through the overlapping diamonds needs more than twenty
    // hops to return to the first vertex.
    for (const maxCycles of [1, 100]) {
      expect(
        enumerateElementaryCycles(nodes, {
          maxCycles,
          maxLength: 20,
          maxSearchSteps: 1_000_000,
        }),
      ).toEqual({
        cycles: [{ nodes: [first.identity], edges: [loop], length: 1 }],
        truncated: false,
      });
    }
  });

  it("bounds work even when a cyclic component has no qualifying cycle", () => {
    const nodes = ring(20);
    expect(() =>
      enumerateElementaryCycles(nodes, {
        maxLength: 19,
        maxCycles: 100,
        maxSearchSteps: 18,
      }),
    ).toThrow(GraphAlgorithmSearchLimitError);
    expect(
      enumerateElementaryCycles(nodes, {
        maxLength: 19,
        maxCycles: 100,
        maxSearchSteps: 19,
      }),
    ).toEqual({ cycles: [], truncated: false });
  });

  it("charges for the path materialized by an emitted cycle", () => {
    const nodes = ring(3);
    expect(() =>
      enumerateElementaryCycles(nodes, {
        maxLength: 3,
        maxCycles: 1,
        // Two reverse hops, three forward hops, and two copied pairs.
        maxSearchSteps: 6,
      }),
    ).toThrow(GraphAlgorithmSearchLimitError);
    expect(
      enumerateElementaryCycles(nodes, {
        maxLength: 3,
        maxCycles: 1,
        maxSearchSteps: 7,
      }),
    ).toMatchObject({ cycles: [{ length: 3 }], truncated: false });
  });

  it.each([1, -1] as const)(
    "exhausts a deep ring within a linear search budget (direction %i)",
    (step) => {
      const size = 25_000;
      const nodes = ring(size, step);
      const result = enumerateElementaryCycles(nodes, {
        maxCycles: 1,
        maxLength: size,
        maxSearchSteps: size * 3 - 2,
      });
      expect(result.truncated).toBe(false);
      const cycle = requireDefined(result.cycles[0]);
      expect(cycle.length).toBe(size);
      expect(cycle.nodes).toHaveLength(size);
      expect(cycle.edges).toHaveLength(size);
    },
  );
});
