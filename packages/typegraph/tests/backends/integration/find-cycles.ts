import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  ConfigurationError,
  createStore,
  defineEdge,
  defineGraph,
  defineNode,
  KindNotFoundError,
} from "../../../src";
import { deriveBackend } from "../../../src/backend/derive-backend";
import {
  GraphAlgorithmSearchLimitError,
  GraphAlgorithmWorkingSetLimitError,
} from "../../../src/errors-entry";
import type { CompiledRowsSql } from "../../../src/query/sql-intent";
import type {
  ElementaryCycle,
  PathEdge,
  PathNode,
} from "../../../src/store-entry";
import { requireDefined } from "../../../src/utils/presence";
import type { IntegrationTestContext } from "./test-context";

const Part = defineNode("Part", { schema: z.object({}) });
const Resource = defineNode("Resource", { schema: z.object({}) });
const link = defineEdge("link");
const alternate = defineEdge("alternate");
const graph = defineGraph({
  id: "find_cycles",
  nodes: { Part: { type: Part }, Resource: { type: Resource } },
  edges: {
    link: { type: link, from: [Part, Resource], to: [Part, Resource] },
    alternate: {
      type: alternate,
      from: [Part, Resource],
      to: [Part, Resource],
    },
  },
});
const options = { edges: ["link"] } as const;

function cycle(
  nodes: readonly PathNode[],
  edges: readonly PathEdge[],
): ElementaryCycle {
  return {
    nodes: nodes.map(({ id, kind }) => ({ id, kind })),
    edges: edges.map(({ id, kind }) => ({ id, kind })),
    length: nodes.length,
  };
}

export function registerFindCyclesTests(context: IntegrationTestContext): void {
  describe("findCycles", () => {
    it("orders canonical directed cycles and chooses a representative for each parallel hop", async () => {
      const store = await context.createStore(graph);
      const hub = await store.nodes.Part.create({}, { id: "z-hub" });
      const leaf = await store.nodes.Part.create({}, { id: "a-leaf" });
      const remote = await store.nodes.Resource.create({}, { id: "a-leaf" });
      const tail = await store.nodes.Part.create({}, { id: "tail" });
      const leafToHub = await store.edges.link.create(
        leaf,
        hub,
        {},
        { id: "b-parallel" },
      );
      await store.edges.link.create(leaf, hub, {}, { id: "z-parallel" });
      const preferred = await store.edges.alternate.create(
        leaf,
        hub,
        {},
        { id: "a-parallel" },
      );
      const hubToLeaf = await store.edges.link.create(hub, leaf, {});
      const hubToRemote = await store.edges.link.create(hub, remote, {});
      const remoteToLeaf = await store.edges.link.create(remote, leaf, {});
      const remoteLoop = await store.edges.link.create(remote, remote, {});
      await store.edges.link.create(hub, tail, {});

      const pair = cycle([leaf, hub], [leafToHub, hubToLeaf]);
      const triangle = cycle(
        [leaf, hub, remote],
        [leafToHub, hubToRemote, remoteToLeaf],
      );
      const loop = cycle([remote], [remoteLoop]);
      await expect(store.algorithms.findCycles(options)).resolves.toEqual({
        cycles: [loop, pair, triangle],
        truncated: false,
      });
      await expect(
        store.algorithms.findCycles({ ...options, maxLength: 2, maxCycles: 2 }),
      ).resolves.toEqual({ cycles: [loop, pair], truncated: false });
      await expect(
        store.algorithms.findCycles({ ...options, maxLength: 1 }),
      ).resolves.toEqual({ cycles: [loop], truncated: false });
      await expect(
        store.algorithms.findCycles({
          ...options,
          nodeKinds: ["Part", "Part"],
        }),
      ).resolves.toEqual({ cycles: [pair], truncated: false });
      await expect(
        store.algorithms.findCycles({ ...options, nodeKinds: [] }),
      ).resolves.toEqual({ cycles: [], truncated: false });

      const expandedPair = cycle([leaf, hub], [preferred, hubToLeaf]);
      const expandedTriangle = cycle(
        [leaf, hub, remote],
        [preferred, hubToRemote, remoteToLeaf],
      );
      await expect(
        store.algorithms.findCycles({ edges: ["link", "alternate", "link"] }),
      ).resolves.toEqual({
        cycles: [loop, expandedPair, expandedTriangle],
        truncated: false,
      });
      await expect(
        store.algorithms.findCycles({ edges: ["alternate"] }),
      ).resolves.toEqual({ cycles: [], truncated: false });
    });

    it("reports truncation only when another eligible cycle exists", async () => {
      const store = await context.createStore(graph);
      const first = await store.nodes.Part.create({}, { id: "first" });
      const second = await store.nodes.Part.create({}, { id: "second" });
      const third = await store.nodes.Part.create({}, { id: "third" });
      const firstLoop = await store.edges.link.create(first, first, {});
      const secondLoop = await store.edges.link.create(second, second, {});
      await store.edges.link.create(first, third, {});
      await store.edges.link.create(third, first, {});

      const firstCycle = cycle([first], [firstLoop]);
      const secondCycle = cycle([second], [secondLoop]);
      await expect(
        store.algorithms.findCycles({ ...options, maxLength: 1, maxCycles: 1 }),
      ).resolves.toEqual({ cycles: [firstCycle], truncated: true });
      await expect(
        store.algorithms.findCycles({ ...options, maxLength: 1, maxCycles: 2 }),
      ).resolves.toEqual({
        cycles: [firstCycle, secondCycle],
        truncated: false,
      });

      const exhausted = store.algorithms.findCycles({
        ...options,
        maxSearchSteps: 1,
      });
      await expect(exhausted).rejects.toBeInstanceOf(
        GraphAlgorithmSearchLimitError,
      );
      await expect(exhausted).rejects.toMatchObject({
        code: "GRAPH_ALGORITHM_SEARCH_LIMIT_EXCEEDED",
        details: { algorithm: "findCycles", maxSearchSteps: 1 },
      });
    });

    it("truncates shortest-first, dropping the longest cycles and the canonically last of the cut length", async () => {
      const store = await context.createStore(graph);
      const a = await store.nodes.Part.create({}, { id: "a" });
      const b = await store.nodes.Part.create({}, { id: "b" });
      const c = await store.nodes.Part.create({}, { id: "c" });
      const d = await store.nodes.Part.create({}, { id: "d" });
      const sink = await store.nodes.Part.create({}, { id: "e" });
      const ab = await store.edges.link.create(a, b, {});
      const bc = await store.edges.link.create(b, c, {});
      const ca = await store.edges.link.create(c, a, {});
      const ba = await store.edges.link.create(b, a, {});
      const de = await store.edges.link.create(d, sink, {});
      const ed = await store.edges.link.create(sink, d, {});
      const loop = await store.edges.link.create(sink, sink, {});

      const selfLoop = cycle([sink], [loop]);
      const firstPair = cycle([a, b], [ab, ba]);
      const secondPair = cycle([d, sink], [de, ed]);
      const triangle = cycle([a, b, c], [ab, bc, ca]);
      // Depth-first discovery finds the triangle from "a" before the later
      // loop, but truncation must still keep the shorter cycles.
      await expect(store.algorithms.findCycles(options)).resolves.toEqual({
        cycles: [selfLoop, firstPair, secondPair, triangle],
        truncated: false,
      });
      await expect(
        store.algorithms.findCycles({ ...options, maxCycles: 3 }),
      ).resolves.toEqual({
        cycles: [selfLoop, firstPair, secondPair],
        truncated: true,
      });
      await expect(
        store.algorithms.findCycles({ ...options, maxCycles: 2 }),
      ).resolves.toEqual({
        cycles: [selfLoop, firstPair],
        truncated: true,
      });
      await expect(
        store.algorithms.findCycles({ ...options, maxCycles: 1 }),
      ).resolves.toEqual({ cycles: [selfLoop], truncated: true });
      await expect(
        store.algorithms.findCycles({ ...options, maxCycles: 4 }),
      ).resolves.toEqual({
        cycles: [selfLoop, firstPair, secondPair, triangle],
        truncated: false,
      });
      await expect(
        store.algorithms.findCycles({ ...options, maxCycles: 3, maxLength: 2 }),
      ).resolves.toEqual({
        cycles: [selfLoop, firstPair, secondPair],
        truncated: false,
      });
    });

    it("bounds a single read on an adapter without transactions or temporary tables", async () => {
      const store = await context.createStore(graph);
      const first = await store.nodes.Part.create({}, { id: "first" });
      const second = await store.nodes.Part.create({}, { id: "second" });
      const outside = await store.nodes.Resource.create({}, { id: "outside" });
      const outward = await store.edges.link.create(first, second, {});
      const inward = await store.edges.link.create(second, first, {});
      await store.edges.link.create(first, outside, {});
      await store.edges.link.create(outside, first, {});

      const base = context.getBackend();
      const rowCounts: number[] = [];
      const backend = deriveBackend(base, {
        capabilities: {
          ...base.capabilities,
          graphAnalytics: { supported: false, mathFunctions: false },
          execution: {
            ...base.capabilities.execution,
            interactiveTransactions: false,
          },
        },
        transaction: () =>
          Promise.reject(
            new Error("findCycles requires only one read statement"),
          ),
        async execute<Result>(
          query: CompiledRowsSql,
        ): Promise<readonly Result[]> {
          const rows = await base.execute<Result>(query);
          rowCounts.push(rows.length);
          return rows;
        },
      });
      const audited = createStore(graph, backend);
      const scope = { ...options, nodeKinds: ["Part"] } as const;
      await expect(
        audited.algorithms.findCycles({ ...scope, maxWorkingSetSize: 4 }),
      ).resolves.toEqual({
        cycles: [cycle([first, second], [outward, inward])],
        truncated: false,
      });
      for (const maxWorkingSetSize of [1, 3]) {
        const overflow = audited.algorithms.findCycles({
          ...scope,
          maxWorkingSetSize,
        });
        await expect(overflow).rejects.toBeInstanceOf(
          GraphAlgorithmWorkingSetLimitError,
        );
        await expect(overflow).rejects.toMatchObject({
          code: "GRAPH_ALGORITHM_WORKING_SET_LIMIT_EXCEEDED",
          details: { algorithm: "findCycles", maxWorkingSetSize },
        });
      }
      expect(rowCounts).toEqual([4, 2, 4]);
    });

    it("honors the valid, recorded, and tombstone coordinates of the read", async () => {
      const store = await context.createHistoryStore(graph);
      const validFrom = "2020-01-01T00:00:00.000Z";
      const validTo = "2021-01-01T00:00:00.000Z";
      const left = await store.nodes.Part.create({}, { id: "left", validFrom });
      const right = await store.nodes.Part.create(
        {},
        { id: "right", validFrom },
      );
      const self = await store.nodes.Part.create({}, { id: "self", validFrom });
      const ended = await store.nodes.Part.create(
        {},
        { id: "ended", validFrom, validTo },
      );
      const endedEdge = await store.edges.link.create(
        ended,
        ended,
        {},
        { validFrom },
      );
      const forward = await store.edges.link.create(
        left,
        right,
        {},
        { validFrom },
      );
      const beforeCycles = requireDefined(await store.recordedNow());
      const back = await store.edges.link.create(
        right,
        left,
        {},
        { validFrom, validTo },
      );
      const selfEdge = await store.edges.link.create(
        self,
        self,
        {},
        { validFrom },
      );
      const beforeDeletion = requireDefined(await store.recordedNow());
      await store.edges.link.delete(selfEdge.id);

      const pair = cycle([left, right], [forward, back]);
      const endedLoop = cycle([ended], [endedEdge]);
      const deletedLoop = cycle([self], [selfEdge]);
      const pinned = store.asOf(validFrom);
      await expect(store.algorithms.findCycles(options)).resolves.toEqual({
        cycles: [],
        truncated: false,
      });
      await expect(pinned.findCycles(options)).resolves.toEqual({
        cycles: [endedLoop, pair],
        truncated: false,
      });
      await expect(
        store.algorithms.findCycles({
          ...options,
          temporalMode: "asOf",
          asOf: validFrom,
        }),
      ).resolves.toEqual({ cycles: [endedLoop, pair], truncated: false });
      await expect(
        store.algorithms.findCycles({
          ...options,
          temporalMode: "includeEnded",
        }),
      ).resolves.toEqual({ cycles: [endedLoop, pair], truncated: false });
      await expect(
        store
          .view({ mode: "includeTombstones" })
          .algorithms.findCycles(options),
      ).resolves.toEqual({
        cycles: [endedLoop, deletedLoop, pair],
        truncated: false,
      });
      await expect(
        pinned.asOfRecorded(beforeCycles).algorithms.findCycles(options),
      ).resolves.toEqual({ cycles: [endedLoop], truncated: false });
      await expect(
        pinned.asOfRecorded(beforeDeletion).findCycles(options),
      ).resolves.toEqual({
        cycles: [endedLoop, deletedLoop, pair],
        truncated: false,
      });
      await expect(
        store.asOfRecorded(beforeDeletion).algorithms.findCycles(options),
      ).resolves.toEqual({ cycles: [deletedLoop], truncated: false });
    });

    it("rejects invalid options and direct recorded-time coordinates", async () => {
      const store = await context.createStore(graph);
      const run = store.algorithms.findCycles;
      for (const budget of [
        0,
        -1,
        1.5,
        Number.POSITIVE_INFINITY,
        Number.MAX_SAFE_INTEGER + 1,
      ]) {
        for (const property of [
          "maxLength",
          "maxCycles",
          "maxWorkingSetSize",
          "maxSearchSteps",
        ] as const) {
          await expect(
            run({ ...options, [property]: budget }),
          ).rejects.toBeInstanceOf(ConfigurationError);
        }
      }
      await expect(run({ edges: [] })).rejects.toBeInstanceOf(
        ConfigurationError,
      );
      await expect(run({ edges: ["missing" as never] })).rejects.toBeInstanceOf(
        KindNotFoundError,
      );
      await expect(
        run({ ...options, nodeKinds: ["Missing" as never] }),
      ).rejects.toBeInstanceOf(KindNotFoundError);
      const recordedAsOf = "2020-01-01T00:00:00.000Z";
      expect(() => run({ ...options, recordedAsOf } as never)).toThrow(
        expect.objectContaining({
          details: {
            code: "ALGORITHM_RECORDED_ASOF_INTERNAL_ONLY",
            method: "findCycles",
            recordedAsOf,
          },
        }),
      );
    });
  });
}
