import fc from "fast-check";
import { describe, expect, it } from "vitest";

import type { WorkingNode } from "../../src/store/algorithms/directed-working-graph";
import { enumerateElementaryCycles } from "../../src/store/algorithms/find-cycles";
import type { ElementaryCycle } from "../../src/store/algorithms/types";
import { requireDefined } from "../../src/utils/presence";
import { propertyRuns } from "./run-budget";

// Already ranked by (kind, id) in UTF-8 binary order. IDs alone cannot
// distinguish all nodes, and the second and third IDs swap in UTF-16 order.
const identities = [
  { kind: "Alpha", id: "same" },
  { kind: "Alpha", id: "\uE000" },
  { kind: "Alpha", id: "\u{10000}" },
  { kind: "Beta", id: "same" },
  { kind: "Beta", id: "z" },
  { kind: "Gamma", id: "a" },
] as const;

const hopVariants = [
  { kind: "LinkA", suffix: "first" },
  { kind: "LinkZ", suffix: "first" },
  { kind: "LinkA", suffix: "last" },
] as const;

type GraphMatrix =
  readonly (readonly (readonly (typeof hopVariants)[number][])[])[];

const matrices = fc.integer({ min: 1, max: identities.length }).chain((size) =>
  fc.array(
    fc.array(fc.subarray([...hopVariants]), {
      minLength: size,
      maxLength: size,
    }),
    { minLength: size, maxLength: size },
  ),
);

function edgeIdentity(
  from: number,
  to: number,
  variant: (typeof hopVariants)[number],
): WorkingNode["outgoing"][number]["identity"] {
  return { kind: variant.kind, id: `${from}-${to}-${variant.suffix}` };
}

function workingNodes(matrix: GraphMatrix, reverse: boolean): WorkingNode[] {
  const nodes = matrix.map((_, index): WorkingNode => ({
    identity: requireDefined(identities[index]),
    outgoing: [],
  }));
  for (const [from, row] of matrix.entries()) {
    const source = requireDefined(nodes[from]);
    for (const [to, variants] of row.entries()) {
      for (const variant of variants) {
        source.outgoing.push({
          identity: edgeIdentity(from, to, variant),
          target: requireDefined(nodes[to]),
        });
      }
    }
    if (reverse) source.outgoing.reverse();
  }
  return reverse ? nodes.toReversed() : nodes;
}

type CandidateCycle = Readonly<{ key: string; cycle: ElementaryCycle }>;

/** Exhaustive permutation oracle, independent of adjacency or SCC traversal. */
function allCycles(matrix: GraphMatrix, maxLength: number): CandidateCycle[] {
  const cycles: CandidateCycle[] = [];

  function tryPermutations(path: readonly number[]): void {
    const first = path[0];
    if (first !== undefined && path.every((vertex) => vertex >= first)) {
      const edges = path.map((from, index) => {
        const to = requireDefined(path[(index + 1) % path.length]);
        const variants = requireDefined(requireDefined(matrix[from])[to]);
        // The generator preserves the original (ID, kind) variant order.
        const representative = variants[0];
        return representative === undefined ? undefined : (
            edgeIdentity(from, to, representative)
          );
      });
      if (edges.every((edge) => edge !== undefined)) {
        cycles.push({
          key: path.join(","),
          cycle: {
            nodes: path.map((vertex) => requireDefined(identities[vertex])),
            edges,
            length: path.length,
          },
        });
      }
    }

    if (path.length >= maxLength) return;
    for (const vertex of matrix.keys()) {
      if (!path.includes(vertex)) tryPermutations([...path, vertex]);
    }
  }

  tryPermutations([]);
  return cycles;
}

function compareKeys(left: CandidateCycle, right: CandidateCycle): number {
  if (left.key === right.key) return 0;
  return left.key < right.key ? -1 : 1;
}

describe("bounded cycle enumeration on arbitrary directed multigraphs", () => {
  it("agrees with exhaustive permutations and is independent of row order", () => {
    fc.assert(
      fc.property(
        matrices,
        fc.integer({ min: 1, max: identities.length }),
        fc.integer({ min: 1, max: 20 }),
        (matrix, maxLength, maxCycles) => {
          const full = allCycles(matrix, maxLength);
          const expected = {
            // Fixed single-digit vertex ranks make these keys sort in the
            // same order as their vertex tuples, including strict prefixes.
            cycles: full
              .toSorted((left, right) => compareKeys(left, right))
              .slice(0, maxCycles)
              .toSorted(
                (left, right) =>
                  left.cycle.length - right.cycle.length ||
                  compareKeys(left, right),
              )
              .map(({ cycle }) => cycle),
            truncated: full.length > maxCycles,
          };
          const limits = { maxLength, maxCycles, maxSearchSteps: 100_000 };
          for (const reverse of [false, true]) {
            expect(
              enumerateElementaryCycles(workingNodes(matrix, reverse), limits),
            ).toEqual(expected);
          }
        },
      ),
      { numRuns: propertyRuns({ ci: 150, local: 250 }) },
    );
  });
});
