import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { createStore, defineGraph, KindNotFoundError } from "../../../src";
import {
  deriveBackend,
  projectBackendWithout,
} from "../../../src/backend/derive-backend";
import { GraphAlgorithmConvergenceError } from "../../../src/errors-entry";
import { requireDefined } from "../../../src/utils/presence";
import { TEMPORAL_ANCHORS } from "../../test-utils";
import { integrationTestGraph } from "./fixtures";
import type { IntegrationTestContext } from "./test-context";

const OPTIONS = { edges: ["knows"], weightProperty: "weight" } as const;
const ORACLE_NODE_COUNT = 5;

type Edge = Readonly<{ from: number; to: number; weight: number }>;

function scoreNode<Kind extends string>(
  node: Readonly<{ kind: Kind; id: string }>,
  score: number,
) {
  return { kind: node.kind, id: node.id, score };
}

/** Enumerate simple paths, then compare their minimum edge weights. */
function widestSimplePaths(
  edges: readonly Edge[],
): ReadonlyMap<number, number> {
  const result = new Map<number, number>();

  function visit(from: number, path: readonly number[], bottleneck: number) {
    for (const edge of edges) {
      if (edge.from !== from || path.includes(edge.to)) continue;
      const score = Math.min(bottleneck, edge.weight);
      result.set(edge.to, Math.max(result.get(edge.to) ?? -Infinity, score));
      visit(edge.to, [...path, edge.to], score);
    }
  }

  visit(0, [0], Infinity);
  return result;
}

const vertexIndex = fc.integer({ min: 0, max: ORACLE_NODE_COUNT - 1 });
const directedEdges = fc.array(
  fc.record({
    from: vertexIndex,
    to: vertexIndex,
    weight: fc.integer({ min: -12, max: 12 }).map((weight) => weight / 4),
  }),
  { minLength: 4, maxLength: 16 },
);

export function registerWidestPathScoresTests(
  context: IntegrationTestContext,
): void {
  describe("widestPathScores", () => {
    it("refuses malformed source references at the API boundary", async () => {
      const store = context.getStore();
      const malformedSources = [
        "raw-id",
        // eslint-disable-next-line unicorn/no-null -- Validate invalid JavaScript input.
        null,
        undefined,
        { kind: "Person" },
        { kind: "Person", id: 1 },
        { kind: 1, id: "source" },
      ];
      for (const malformedSource of malformedSources) {
        await expect(
          store.algorithms.widestPathScores(malformedSource as never, OPTIONS),
        ).rejects.toMatchObject({
          code: "CONFIGURATION_ERROR",
          details: { code: "WIDEST_PATH_SCORES_INVALID_SOURCE" },
        });
      }
    });

    it("maximizes the bottleneck in each direction and preserves exact node identities", async () => {
      const store = context.getStore();
      const source = await store.nodes.Person.create(
        { name: "Source" },
        { id: "shared" },
      );
      const company = await store.nodes.Company.create(
        { name: "Same ID" },
        { id: "shared" },
      );
      const left = await store.nodes.Person.create(
        { name: "Left" },
        { id: "z-left" },
      );
      const right = await store.nodes.Person.create(
        { name: "Right" },
        { id: "a-right" },
      );
      const end = await store.nodes.Person.create(
        { name: "End" },
        { id: "b-end" },
      );
      const incoming = await store.nodes.Person.create(
        { name: "Only incoming" },
        { id: "c-incoming" },
      );
      await store.edges.knows.create(incoming, source, { weight: -4 });
      await store.edges.knows.create(source, left, { weight: 9 });
      await store.edges.knows.create(left, end, { weight: 0 });
      await store.edges.knows.create(source, right, { weight: 5 });
      await store.edges.knows.create(source, right, { weight: -7 });
      await store.edges.knows.create(right, end, { weight: 6 });
      await store.edges.knows.create(source, end, { weight: 4 });
      await store.edges.knows.create(end, source, { weight: -2 });
      await store.edges.knows.create(source, source, { weight: 100 });
      await store.edges.worksAt.create(end, company, { role: "Member" });

      const expectedOut = [
        scoreNode(right, 5),
        scoreNode(end, 5),
        scoreNode(company, -3),
        scoreNode(left, 9),
      ];
      const options = {
        ...OPTIONS,
        edges: ["knows", "worksAt"],
        defaultWeight: -3,
      } as const;

      const inline = createStore(
        integrationTestGraph,
        projectBackendWithout(store.backend, ["executeTemporaryStatement"]),
      );
      for (const candidate of [store, inline]) {
        await expect(
          candidate.algorithms.widestPathScores(source, options),
        ).resolves.toEqual(expectedOut);
        await expect(
          candidate.algorithms.widestPathScores(source, {
            ...options,
            direction: "in",
          }),
        ).resolves.toEqual([
          scoreNode(right, -2),
          scoreNode(end, -2),
          scoreNode(incoming, -4),
          scoreNode(left, -2),
        ]);
        await expect(
          candidate.algorithms.widestPathScores(source, {
            ...options,
            direction: "both",
          }),
        ).resolves.toEqual([
          scoreNode(right, 5),
          scoreNode(end, 5),
          scoreNode(incoming, -4),
          scoreNode(company, -3),
          scoreNode(left, 9),
        ]);
      }

      await expect(
        store.algorithms.widestPathScores(company, OPTIONS),
      ).resolves.toEqual([]);
      await expect(
        store.algorithms.widestPathScores(
          { kind: "Person", id: company.id },
          OPTIONS,
        ),
      ).resolves.toEqual(
        expectedOut.filter((score) => score.kind === "Person"),
      );
      await expect(
        store.algorithms.widestPathScores(
          { kind: "Product", id: source.id },
          OPTIONS,
        ),
      ).resolves.toEqual([]);
      await expect(
        store.algorithms.widestPathScores(
          { kind: "Unknown" as never, id: source.id },
          OPTIONS,
        ),
      ).rejects.toBeInstanceOf(KindNotFoundError);
    });

    it("uses the source and scoring options supplied at call time", async () => {
      const store = context.getStore();
      const source = await store.nodes.Person.create({ name: "Source" });
      const end = await store.nodes.Person.create({ name: "End" });
      await store.edges.knows.create(source, end, { weight: 5 });
      const reference = { kind: source.kind, id: source.id as string };
      const edges: ("knows" | "worksAt")[] = ["knows"];
      const options = { edges, weightProperty: "weight" };

      const scores = store.algorithms.widestPathScores(reference, options);
      reference.id = end.id;
      edges[0] = "worksAt";
      options.weightProperty = "since";

      await expect(scores).resolves.toEqual([scoreNode(end, 5)]);
    });

    it("audits disconnected selected edges and applies defaults only to missing weights", async () => {
      const store = context.getStore();
      const source = await store.nodes.Person.create({ name: "Source" });
      const end = await store.nodes.Person.create({ name: "End" });
      const isolated = await store.nodes.Person.create({
        name: "Disconnected",
      });
      const missingWeight = await store.edges.knows.create(
        isolated,
        isolated,
        {},
      );
      await store.edges.knows.create(source, end, { weight: 0 });

      for (const reference of [
        source,
        { kind: "Person", id: "missing" },
      ] as const) {
        await expect(
          store.algorithms.widestPathScores(reference, OPTIONS),
        ).rejects.toMatchObject({
          name: "InvalidEdgeWeightError",
          details: {
            reason: "missing",
            property: "weight",
            edgeId: missingWeight.id,
          },
        });
      }
      await expect(
        store.algorithms.widestPathScores(source, {
          ...OPTIONS,
          defaultWeight: 7,
        }),
      ).resolves.toEqual([scoreNode(end, 0)]);

      // A JSON null follows the same defaulting rule as an absent property.
      // eslint-disable-next-line unicorn/no-null -- exercise persisted JSON null.
      await store.edges.knows.create(source, end, { weight: null });
      await expect(
        store.algorithms.widestPathScores(source, {
          ...OPTIONS,
          defaultWeight: 7,
        }),
      ).resolves.toEqual([scoreNode(end, 7)]);

      await store.edges.knows.create(isolated, isolated, { since: "12" });
      await expect(
        store.algorithms.widestPathScores(source, {
          ...OPTIONS,
          weightProperty: "since",
          defaultWeight: -1,
        }),
      ).rejects.toMatchObject({
        name: "InvalidEdgeWeightError",
        details: { reason: "non_numeric", property: "since", value: "12" },
      });

      await store.edges.knows.create(isolated, isolated, {
        weight: -Number.MAX_VALUE,
      });
      await expect(
        store.algorithms.widestPathScores(source, {
          ...OPTIONS,
          defaultWeight: 0,
        }),
      ).rejects.toMatchObject({
        name: "InvalidEdgeWeightError",
        details: { reason: "out_of_range", property: "weight" },
      });
      await expect(
        store.algorithms.widestPathScores(source, {
          ...OPTIONS,
          defaultWeight: -Number.MAX_VALUE,
        }),
      ).rejects.toMatchObject({ name: "ConfigurationError" });
    });

    it("uses the valid and recorded pins for endpoints, edges, and the weight audit", async () => {
      const store = await context.createHistoryStore(integrationTestGraph);
      const { PAST, BEFORE, EDGE_ENDED } = TEMPORAL_ANCHORS;
      const source = await store.nodes.Person.create(
        { name: "Source" },
        { id: "source", validFrom: PAST },
      );
      const end = await store.nodes.Person.create(
        { name: "End" },
        { id: "end", validFrom: PAST },
      );
      const expired = await store.nodes.Person.create(
        { name: "Expired endpoint" },
        { id: "expired", validFrom: PAST, validTo: EDGE_ENDED },
      );
      await store.edges.knows.create(
        source,
        end,
        { weight: 2 },
        { validFrom: PAST },
      );
      await store.edges.knows.create(
        source,
        end,
        { weight: 8 },
        { validFrom: PAST, validTo: EDGE_ENDED },
      );
      await store.edges.knows.create(
        source,
        expired,
        { weight: 12 },
        { validFrom: PAST },
      );
      const earlyRevision = requireDefined(await store.recordedNow());
      await store.edges.knows.create(
        source,
        end,
        { weight: 10 },
        { validFrom: PAST },
      );
      await store.edges.knows.create(
        expired,
        expired,
        {},
        { validFrom: PAST, validTo: EDGE_ENDED },
      );

      await expect(
        store.algorithms.widestPathScores(source, OPTIONS),
      ).resolves.toEqual([scoreNode(end, 10)]);
      await expect(
        store.algorithms.widestPathScores(source, {
          ...OPTIONS,
          temporalMode: "asOf",
          asOf: BEFORE,
          defaultWeight: 0,
        }),
      ).resolves.toEqual([scoreNode(end, 10), scoreNode(expired, 12)]);
      await expect(
        store.algorithms.widestPathScores(source, {
          ...OPTIONS,
          recordedAsOf: earlyRevision,
        } as never),
      ).rejects.toMatchObject({
        details: {
          code: "ALGORITHM_RECORDED_ASOF_INTERNAL_ONLY",
          method: "widestPathScores",
        },
      });
      await expect(
        store.asOf(BEFORE).algorithms.widestPathScores(source, OPTIONS),
      ).rejects.toMatchObject({
        name: "InvalidEdgeWeightError",
        details: { reason: "missing" },
      });
      await expect(
        store
          .asOf(BEFORE)
          .asOfRecorded(earlyRevision)
          .widestPathScores(source, OPTIONS),
      ).resolves.toEqual([scoreNode(end, 8), scoreNode(expired, 12)]);
      await expect(
        store
          .asOfRecorded(earlyRevision)
          .algorithms.widestPathScores(source, OPTIONS),
      ).resolves.toEqual([scoreNode(end, 2)]);
      await expect(
        store.algorithms.widestPathScores(expired, OPTIONS),
      ).resolves.toEqual([]);
    });

    it("takes the option shape of weightedShortestPath and honors workingMemory", async () => {
      const store = context.getStore();
      const source = await store.nodes.Person.create({ name: "Source" });
      const end = await store.nodes.Person.create({ name: "End" });
      await store.edges.knows.create(source, end, { weight: 2 });
      await store.edges.knows.create(source, end, { weight: 7 });
      const sharedOptions = {
        edges: ["knows"],
        direction: "out",
        weightProperty: "weight",
        defaultWeight: 1,
        maxIterations: 10,
        workingMemory: "32MB",
        temporalMode: "current",
      } as const;

      await expect(
        store.algorithms.widestPathScores(source, sharedOptions),
      ).resolves.toEqual([scoreNode(end, 7)]);
      await expect(
        store.algorithms.weightedShortestPath(source, end, sharedOptions),
      ).resolves.toMatchObject({ totalWeight: 2, depth: 1 });
      await expect(
        store.algorithms.widestPathScores(source, {
          ...sharedOptions,
          workingMemory: "lots",
        }),
      ).rejects.toMatchObject({ name: "ConfigurationError" });
    });

    it("orders scores by id then kind and resolves ties and degenerate shapes", async () => {
      const store = context.getStore();
      const source = await store.nodes.Person.create(
        { name: "Source" },
        { id: "m-source" },
      );
      const low = await store.nodes.Person.create({ name: "Low" }, { id: "a" });
      const tied = await store.nodes.Person.create(
        { name: "Tied" },
        { id: "z-tied" },
      );
      const zero = await store.nodes.Person.create(
        { name: "Zero" },
        { id: "b-zero" },
      );
      const company = await store.nodes.Company.create(
        { name: "Same ID as source" },
        { id: "m-source" },
      );
      const unreachable = await store.nodes.Person.create(
        { name: "Disconnected" },
        { id: "unreachable" },
      );
      await store.edges.knows.create(source, source, { weight: 50 });
      await store.edges.knows.create(source, low, { weight: -1.5 });
      await store.edges.knows.create(source, low, { weight: -9 });
      await store.edges.knows.create(source, tied, { weight: 4 });
      await store.edges.knows.create(source, zero, { weight: 6 });
      await store.edges.knows.create(zero, tied, { weight: 4 });
      await store.edges.knows.create(zero, zero, { weight: 100 });
      await store.edges.knows.create(unreachable, unreachable, { weight: 3 });
      await store.edges.worksAt.create(low, company, { role: "Member" });

      await expect(
        store.algorithms.widestPathScores(source, {
          ...OPTIONS,
          defaultWeight: 0,
        }),
      ).resolves.toEqual([
        scoreNode(low, -1.5),
        scoreNode(zero, 6),
        scoreNode(tied, 4),
      ]);
      await expect(
        store.algorithms.widestPathScores(source, {
          edges: ["knows", "worksAt"],
          weightProperty: "weight",
          defaultWeight: 0,
        }),
      ).resolves.toEqual([
        scoreNode(low, -1.5),
        scoreNode(zero, 6),
        scoreNode(company, -1.5),
        scoreNode(tied, 4),
      ]);
    });

    it("refuses NaN, infinite, and out-of-range default weights like weightedShortestPath", async () => {
      const store = context.getStore();
      const source = await store.nodes.Person.create({ name: "Source" });
      const end = await store.nodes.Person.create({ name: "End" });
      await store.edges.knows.create(source, end, { weight: 1 });

      for (const defaultWeight of [
        Number.NaN,
        Number.POSITIVE_INFINITY,
        Number.NEGATIVE_INFINITY,
        Number.MAX_VALUE,
      ]) {
        await expect(
          store.algorithms.widestPathScores(source, {
            ...OPTIONS,
            defaultWeight,
          }),
        ).rejects.toMatchObject({
          code: "CONFIGURATION_ERROR",
          details: { defaultWeight },
        });
        await expect(
          store.algorithms.weightedShortestPath(source, end, {
            ...OPTIONS,
            defaultWeight,
          }),
        ).rejects.toMatchObject({
          code: "CONFIGURATION_ERROR",
          details: { defaultWeight },
        });
      }
    });

    it("refuses to return partial scores at the iteration limit", async () => {
      const store = context.getStore();
      const source = await store.nodes.Person.create({ name: "Source" });
      const middle = await store.nodes.Person.create(
        { name: "Middle" },
        { id: "middle" },
      );
      const end = await store.nodes.Person.create(
        { name: "End" },
        { id: "end" },
      );
      await store.edges.knows.create(source, middle, { weight: 6 });
      await store.edges.knows.create(middle, end, { weight: 3 });

      const partial = store.algorithms.widestPathScores(source, {
        ...OPTIONS,
        maxIterations: 2,
      });
      await expect(partial).rejects.toBeInstanceOf(
        GraphAlgorithmConvergenceError,
      );
      await expect(partial).rejects.toMatchObject({
        details: { algorithm: "widestPathScores", maxIterations: 2 },
      });
      await expect(
        store.algorithms.widestPathScores(source, {
          ...OPTIONS,
          maxIterations: 3,
        }),
      ).resolves.toEqual([scoreNode(end, 3), scoreNode(middle, 6)]);
    });

    it("requires an interactive transaction for a consistent audit and traversal", async () => {
      const base = context.getBackend();
      const noSnapshot = createStore(
        defineGraph({
          id: "widest_path_unpinned",
          nodes: { Person: integrationTestGraph.nodes.Person },
          edges: { knows: integrationTestGraph.edges.knows },
        }),
        deriveBackend(base, {
          capabilities: {
            ...base.capabilities,
            execution: {
              ...base.capabilities.execution,
              interactiveTransactions: false,
            },
          },
          execute: () =>
            Promise.reject(new Error("Read before capability refusal")),
        }),
      );
      await expect(
        noSnapshot.algorithms.widestPathScores(
          { kind: "Person", id: "source" },
          OPTIONS,
        ),
      ).rejects.toMatchObject({
        name: "UnsupportedBackendCapabilityError",
        details: {
          operation: "widestPathScores",
          capability: "interactiveTransactions",
        },
      });
    });

    it("refuses an autocommit connection returned by a transaction callback", async () => {
      const base = context.getStore().backend;
      const unpinned = projectBackendWithout(
        deriveBackend(base, {
          transaction: (callback) => callback(base),
        }),
        ["executeTemporaryStatement"],
      );
      const store = createStore(integrationTestGraph, unpinned);
      await expect(
        store.algorithms.widestPathScores(
          { kind: "Person", id: "source" },
          OPTIONS,
        ),
      ).rejects.toMatchObject({
        code: "UNSUPPORTED_BACKEND_CAPABILITY",
        details: { capability: "repeatableReadSnapshot", isolation: "unknown" },
      });
    });

    it.runIf(
      context.driver !== "better-sqlite3" && context.driver !== "libsql",
    )(
      "checks the effective PostgreSQL isolation before reading weights",
      async () => {
        const base = context.getStore().backend;
        const downgraded = deriveBackend(base, {
          transaction: (callback, options) =>
            base.transaction(callback, {
              ...options,
              isolationLevel: "read_committed",
            }),
        });
        for (const backend of [
          downgraded,
          projectBackendWithout(downgraded, ["executeTemporaryStatement"]),
        ]) {
          const store = createStore(integrationTestGraph, backend);
          await expect(
            store.algorithms.widestPathScores(
              { kind: "Person", id: "source" },
              OPTIONS,
            ),
          ).rejects.toMatchObject({
            code: "UNSUPPORTED_BACKEND_CAPABILITY",
            details: {
              capability: "repeatableReadSnapshot",
              isolation: "read_committed",
            },
          });
        }
      },
    );

    it("agrees with exhaustive simple paths on small directed multigraphs", async () => {
      const store = context.getStore();
      const samples = fc.sample(directedEdges, { seed: 77, numRuns: 16 });

      for (const [sampleIndex, edges] of samples.entries()) {
        const nodes = await Promise.all(
          Array.from({ length: ORACLE_NODE_COUNT }, (_, index) =>
            store.nodes.Person.create(
              { name: `Vertex ${index}` },
              { id: `widest-${sampleIndex}-${index}` },
            ),
          ),
        );
        for (const { from, to, weight } of edges) {
          await store.edges.knows.create(
            requireDefined(nodes[from]),
            requireDefined(nodes[to]),
            { weight },
          );
        }

        const oracle = widestSimplePaths(edges);
        const expected = nodes.flatMap((node, index) => {
          const score = oracle.get(index);
          return score === undefined ? [] : [scoreNode(node, score)];
        });
        expect(
          await store.algorithms.widestPathScores(
            requireDefined(nodes[0]),
            OPTIONS,
          ),
          `Edges for sample ${sampleIndex}: ${JSON.stringify(edges)}`,
        ).toEqual(expected);
      }
    });
  });
}
