import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { findStronglyConnectedComponents } from "../../src/store/algorithms/tarjan";
import { requireDefined } from "../../src/utils/presence";
import { propertyRuns } from "./run-budget";

function compareVertices(left: number, right: number): number {
  return left - right;
}

function reachability(
  source: number,
  adjacency: readonly (readonly number[])[],
): ReadonlySet<number> {
  const reached = new Set([source]);
  for (const vertex of reached) {
    for (const target of requireDefined(adjacency[vertex])) {
      reached.add(target);
    }
  }
  return reached;
}

const directedGraph = fc
  .integer({ min: 1, max: 12 })
  .chain((size) =>
    fc.array(
      fc.array(fc.integer({ min: 0, max: size - 1 }), { maxLength: size }),
      { minLength: size, maxLength: size },
    ),
  );

describe("iterative Tarjan SCC solver", () => {
  it("agrees with mutual reachability on arbitrary directed graphs", () => {
    fc.assert(
      fc.property(directedGraph, (adjacency) => {
        const vertices = [...adjacency.keys()];
        const reachable = vertices.map((vertex) =>
          reachability(vertex, adjacency),
        );
        const canonicalGroups = vertices
          .map((vertex) =>
            vertices.filter(
              (other) =>
                requireDefined(reachable[vertex]).has(other) &&
                requireDefined(reachable[other]).has(vertex),
            ),
          )
          .filter((group, index) => group[0] === index);

        const actual = findStronglyConnectedComponents(
          vertices.toReversed(),
          (vertex) => requireDefined(adjacency[vertex]),
        ).map((members) =>
          members.toSorted((left, right) => compareVertices(left, right)),
        );

        expect(
          actual.toSorted((left, right) =>
            compareVertices(requireDefined(left[0]), requireDefined(right[0])),
          ),
        ).toEqual(canonicalGroups);
      }),
      { numRuns: propertyRuns({ ci: 150, local: 250 }) },
    );
  });

  it("partitions a cycle deeper than the JavaScript call stack", () => {
    const size = 25_000;
    const vertices = Array.from({ length: size }, (_, index) => index);
    const components = findStronglyConnectedComponents(vertices, (vertex) => [
      (vertex + 1) % size,
    ]);
    expect(components.map((component) => component.length)).toEqual([size]);
  });
});
