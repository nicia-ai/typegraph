/**
 * `uniquenessScopesCompatible` is the one decision about whether two
 * declarations of one unique constraint name can share a graph. This file
 * enumerates every small hierarchy and checks the property the decision
 * exists for: when it says two declarations are compatible, the second of two
 * nodes holding one value gets the same verdict whichever node is written
 * first. When it says they are not, `defineGraph` refuses the graph.
 *
 * Enumerated: every acyclic `subClassOf` relation set over three kinds, every
 * pair of declaring kinds, and every pair of scopes. The kind that declares
 * nothing is what can sort first and become a `kindWithSubClasses` claim axis
 * neither declarer is, which is how the order dependence first showed up.
 *
 * Mutation check: letting `uniquenessScopesCompatible` accept a probe set
 * that contains the other (instead of equal or disjoint) fails "both
 * insertion orders agree": the `kind` / `kindWithSubClasses` pairs then reach
 * the stores, and some disagree by order.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  ConfigurationError,
  createStore,
  defineGraph,
  defineNode,
  type NodeType,
  subClassOf,
  UniquenessError,
} from "../src";
import { type UniquenessScope } from "../src/core/types";
import { createTestBackend } from "./test-utils";

const KIND_NAMES = ["A", "B", "C"] as const;
type KindName = (typeof KIND_NAMES)[number];

const NODE_TYPES: Readonly<Record<KindName, NodeType>> = {
  A: defineNode("A", { schema: z.object({ x: z.string() }) }),
  B: defineNode("B", { schema: z.object({ x: z.string() }) }),
  C: defineNode("C", { schema: z.object({ x: z.string() }) }),
};

const SCOPES: readonly UniquenessScope[] = ["kind", "kindWithSubClasses"];

type SubClassEdge = readonly [child: KindName, parent: KindName];

const CANDIDATE_EDGES: readonly SubClassEdge[] = KIND_NAMES.flatMap((child) =>
  KIND_NAMES.filter((parent) => parent !== child).map(
    (parent) => [child, parent] as const,
  ),
);

function isAcyclic(edges: readonly SubClassEdge[]): boolean {
  const reaches = (
    from: KindName,
    to: KindName,
    seen: Set<KindName>,
  ): boolean =>
    edges.some(
      ([child, parent]) =>
        child === from &&
        (parent === to ||
          (!seen.has(parent) &&
            reaches(parent, to, new Set([...seen, parent])))),
    );
  return KIND_NAMES.every((kind) => !reaches(kind, kind, new Set([kind])));
}

/** Every acyclic subset of the six possible `subClassOf` edges. */
function hierarchies(): readonly (readonly SubClassEdge[])[] {
  const subsets: SubClassEdge[][] = [];
  for (let mask = 0; mask < 1 << CANDIDATE_EDGES.length; mask += 1) {
    const subset = CANDIDATE_EDGES.filter(
      (_edge, index) => (mask & (1 << index)) !== 0,
    );
    if (isAcyclic(subset)) subsets.push(subset);
  }
  return subsets;
}

type Declaration = Readonly<{ kind: KindName; scope: UniquenessScope }>;

type Case = Readonly<{
  edges: readonly SubClassEdge[];
  first: Declaration;
  second: Declaration;
}>;

function cases(): readonly Case[] {
  const declarerPairs = KIND_NAMES.flatMap((left, index) =>
    KIND_NAMES.slice(index + 1).map((right) => [left, right] as const),
  );
  return hierarchies().flatMap((edges) =>
    declarerPairs.flatMap(([leftKind, rightKind]) =>
      SCOPES.flatMap((leftScope) =>
        SCOPES.map((rightScope) => ({
          edges,
          first: { kind: leftKind, scope: leftScope },
          second: { kind: rightKind, scope: rightScope },
        })),
      ),
    ),
  );
}

function ontologyOf(edges: readonly SubClassEdge[]) {
  return edges.map(([child, parent]) =>
    subClassOf(NODE_TYPES[child], NODE_TYPES[parent]),
  );
}

function graphOf(testCase: Case) {
  const declared = new Map<KindName, UniquenessScope>([
    [testCase.first.kind, testCase.first.scope],
    [testCase.second.kind, testCase.second.scope],
  ]);
  const nodes = Object.fromEntries(
    KIND_NAMES.map((kind) => {
      const scope = declared.get(kind);
      return [
        kind,
        scope === undefined ?
          { type: NODE_TYPES[kind] }
        : {
            type: NODE_TYPES[kind],
            unique: [
              {
                name: "shared_x",
                fields: ["x"],
                scope,
                collation: "binary",
              } as const,
            ],
          },
      ];
    }),
  );
  return defineGraph({
    id: "scope_compatibility",
    nodes,
    edges: {},
    ontology: ontologyOf(testCase.edges),
  });
}

/** An independent oracle for these three vertices. Two declarers are connected
 * either directly or through the only other vertex. */
function expectedOutcome(testCase: Case): "invalid" | "admitted" | "refused" {
  const { first, second, edges } = testCase;
  const adjacent = (left: KindName, right: KindName): boolean =>
    edges.some(
      ([a, b]) => (a === left && b === right) || (a === right && b === left),
    );
  const connected =
    adjacent(first.kind, second.kind) ||
    KIND_NAMES.some(
      (via) => adjacent(first.kind, via) && adjacent(via, second.kind),
    );
  if (!connected) return "admitted";
  if (first.scope !== second.scope) return "invalid";
  return first.scope === "kind" ? "admitted" : "refused";
}

/** Writes one node of each kind holding one value; the second's verdict. */
async function secondVerdict(
  graph: ReturnType<typeof graphOf>,
  firstKind: KindName,
  secondKind: KindName,
): Promise<"admitted" | "refused"> {
  const store = createStore(graph, createTestBackend());
  await store.getNodeCollectionOrThrow(firstKind).create({ x: "held" });
  try {
    await store.getNodeCollectionOrThrow(secondKind).create({ x: "held" });
    return "admitted";
  } catch (error) {
    if (error instanceof UniquenessError) return "refused";
    throw error;
  }
}

function definitionRefusal(testCase: Case): unknown {
  try {
    graphOf(testCase);
  } catch (error) {
    return error;
  }
  return undefined;
}

function describeCase(testCase: Case): string {
  const edges = testCase.edges
    .map(([child, parent]) => `${child}<${parent}`)
    .join(",");
  return `{${edges}} ${testCase.first.kind}:${testCase.first.scope} ${testCase.second.kind}:${testCase.second.scope}`;
}

describe("uniquenessScopesCompatible", () => {
  const all = cases();

  it("enumerates every acyclic hierarchy over three kinds", () => {
    expect(hierarchies()).toHaveLength(25);
    expect(all).toHaveLength(25 * 3 * 4);
  });

  it("refuses exactly the connected mixed-scope pairs at defineGraph", () => {
    const mismatches: string[] = [];
    const refusedPairs: string[] = [];
    for (const testCase of all) {
      const refusal = definitionRefusal(testCase);
      if (expectedOutcome(testCase) !== "invalid") {
        if (refusal !== undefined) mismatches.push(describeCase(testCase));
        continue;
      }
      refusedPairs.push(describeCase(testCase));
      const expected = {
        code: "UNIQUE_CONSTRAINT_SCOPE_CONFLICT",
        constraintName: "shared_x",
        kinds: [testCase.first.kind, testCase.second.kind],
        scopes: [testCase.first.scope, testCase.second.scope],
      };
      const details =
        refusal instanceof ConfigurationError ? refusal.details : undefined;
      if (
        details === undefined ||
        Object.entries(expected).some(
          ([key, value]) =>
            JSON.stringify(details[key]) !== JSON.stringify(value),
        )
      ) {
        mismatches.push(describeCase(testCase));
      }
    }
    expect(mismatches).toEqual([]);
    // The reported shape: B:kind under a kindWithSubClasses C whose hierarchy
    // has a third kind, A, sorting first.
    expect(refusedPairs).toContain("{A<C,C<B} B:kind C:kindWithSubClasses");
  });

  it("both insertion orders enforce the expected key space for every compatible pair", async () => {
    const compatibleCases = all.filter(
      (testCase) => expectedOutcome(testCase) !== "invalid",
    );
    expect(compatibleCases.length).toBeGreaterThan(0);
    const disagreements: string[] = [];
    for (const testCase of compatibleCases) {
      const graph = graphOf(testCase);
      const forward = await secondVerdict(
        graph,
        testCase.first.kind,
        testCase.second.kind,
      );
      const reverse = await secondVerdict(
        graph,
        testCase.second.kind,
        testCase.first.kind,
      );
      const expected = expectedOutcome(testCase);
      if (forward !== expected || reverse !== expected) {
        disagreements.push(
          `${describeCase(testCase)}: ${forward} then ${reverse}`,
        );
      }
    }
    expect(disagreements).toEqual([]);
  });
});
