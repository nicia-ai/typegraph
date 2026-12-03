import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  ConfigurationError,
  createStore,
  defineEdge,
  defineGraph,
  defineNode,
  KindNotFoundError,
  ValidationError,
} from "../../../src";
import { deriveBackend } from "../../../src/backend/derive-backend";
import { GraphAlgorithmWorkingSetLimitError } from "../../../src/errors-entry";
import type { CompiledRowsSql } from "../../../src/query/sql-intent";
import type { PathNode } from "../../../src/store-entry";
import { requireDefined } from "../../../src/utils/presence";
import type { IntegrationTestContext } from "./test-context";

const Part = defineNode("Part", { schema: z.object({}) });
const Resource = defineNode("Resource", { schema: z.object({}) });
const link = defineEdge("link");
const alternate = defineEdge("alternate");
const graph = defineGraph({
  id: "strongly_connected_components",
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

function membership(
  node: PathNode,
  representative = node,
  size = 1,
  hasCycle = size > 1,
) {
  return {
    id: node.id,
    kind: node.kind,
    componentId: representative.id,
    componentKind: representative.kind,
    size,
    hasCycle,
  };
}

export function registerStronglyConnectedComponentsTests(
  context: IntegrationTestContext,
): void {
  describe("stronglyConnectedComponents", () => {
    it("partitions directed cycles, self-loops, and isolated nodes in deterministic tuple order", async () => {
      const store = await context.createStore(graph);
      const hub = await store.nodes.Part.create({}, { id: "z-hub" });
      const leaf = await store.nodes.Part.create({}, { id: "y-leaf" });
      const peer = await store.nodes.Resource.create({}, { id: "a-peer" });
      const sink = await store.nodes.Part.create({}, { id: "a-sink" });
      const loop = await store.nodes.Part.create({}, { id: "one-loop" });
      const isolated = await store.nodes.Part.create({}, { id: "isolated" });

      await store.edges.link.create(hub, leaf, {});
      await store.edges.link.create(hub, leaf, {});
      await store.edges.link.create(leaf, hub, {});
      await store.edges.link.create(hub, peer, {});
      await store.edges.link.create(peer, hub, {});
      await store.edges.link.create(peer, sink, {});
      await store.edges.link.create(loop, loop, {});
      await store.edges.alternate.create(sink, peer, {});

      const cycle = [
        membership(peer, peer, 3),
        membership(leaf, peer, 3),
        membership(hub, peer, 3),
      ];
      const selfLoop = membership(loop, loop, 1, true);
      await expect(
        store.algorithms.stronglyConnectedComponents(options),
      ).resolves.toEqual([
        ...cycle,
        membership(sink),
        membership(isolated),
        selfLoop,
      ]);
      await expect(
        store.algorithms.stronglyConnectedComponents({
          ...options,
          cyclesOnly: true,
        }),
      ).resolves.toEqual([...cycle, selfLoop]);
      await expect(
        store.algorithms.stronglyConnectedComponents({
          ...options,
          nodeKinds: ["Part", "Part"],
        }),
      ).resolves.toEqual([
        membership(sink),
        membership(isolated),
        selfLoop,
        membership(leaf, leaf, 2),
        membership(hub, leaf, 2),
      ]);
      await expect(
        store.algorithms.stronglyConnectedComponents({
          ...options,
          nodeKinds: [],
        }),
      ).resolves.toEqual([]);
      await expect(
        store.algorithms.stronglyConnectedComponents({
          edges: ["alternate", "link", "link"],
          cyclesOnly: true,
        }),
      ).resolves.toEqual([
        membership(peer, peer, 4),
        membership(sink, peer, 4),
        membership(leaf, peer, 4),
        membership(hub, peer, 4),
        selfLoop,
      ]);
    });

    it("names components and sizes them like weaklyConnectedComponents so the results join", async () => {
      const store = await context.createStore(graph);
      const part = await store.nodes.Part.create({}, { id: "z-part" });
      const resource = await store.nodes.Resource.create({}, { id: "a-res" });
      const shared = await store.nodes.Part.create({}, { id: "shared" });
      const sharedResource = await store.nodes.Resource.create(
        {},
        { id: "shared" },
      );
      const lone = await store.nodes.Part.create({}, { id: "lone" });
      await store.edges.link.create(part, resource, {});
      await store.edges.link.create(resource, part, {});
      await store.edges.link.create(shared, sharedResource, {});
      await store.edges.link.create(sharedResource, shared, {});
      await store.edges.link.create(sharedResource, sharedResource, {});
      await store.edges.link.create(lone, lone, {});

      const strong =
        await store.algorithms.stronglyConnectedComponents(options);
      const weak = await store.algorithms.weaklyConnectedComponents(options);
      expect(strong.map(({ hasCycle: _hasCycle, ...rest }) => rest)).toEqual(
        weak,
      );
      expect(strong).toEqual([
        membership(resource, resource, 2),
        membership(part, resource, 2),
        membership(lone, lone, 1, true),
        membership(shared, shared, 2),
        membership(sharedResource, shared, 2),
      ]);
      expect(Object.keys(requireDefined(strong[0])).toSorted()).toEqual([
        "componentId",
        "componentKind",
        "hasCycle",
        "id",
        "kind",
        "size",
      ]);
    });

    it("reads one bounded working set without transaction or temporary-table support", async () => {
      const store = await context.createStore(graph);
      const source = await store.nodes.Part.create({}, { id: "source" });
      const target = await store.nodes.Part.create({}, { id: "target" });
      const unselected = await store.nodes.Resource.create(
        {},
        { id: "outside" },
      );
      await store.edges.link.create(source, target, {});
      await store.edges.link.create(source, target, {});
      await store.edges.link.create(target, unselected, {});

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
          Promise.reject(new Error("SCC should use one read statement")),
        async execute<T>(query: CompiledRowsSql): Promise<readonly T[]> {
          const rows = await base.execute<T>(query);
          rowCounts.push(rows.length);
          return rows;
        },
      });
      const bounded = createStore(graph, backend);
      const selection = { ...options, nodeKinds: ["Part"] } as const;
      await expect(
        bounded.algorithms.stronglyConnectedComponents({
          ...selection,
          maxWorkingSetSize: 4,
        }),
      ).resolves.toEqual([membership(source), membership(target)]);
      await expect(
        bounded.algorithms.stronglyConnectedComponents({
          ...selection,
          maxWorkingSetSize: 4,
          cyclesOnly: true,
        }),
      ).resolves.toEqual([]);

      for (const maxWorkingSetSize of [1, 3]) {
        const overflow = bounded.algorithms.stronglyConnectedComponents({
          ...selection,
          maxWorkingSetSize,
        });
        await expect(overflow).rejects.toBeInstanceOf(
          GraphAlgorithmWorkingSetLimitError,
        );
        await expect(overflow).rejects.toMatchObject({
          code: "GRAPH_ALGORITHM_WORKING_SET_LIMIT_EXCEEDED",
          details: {
            algorithm: "stronglyConnectedComponents",
            maxWorkingSetSize,
          },
        });
      }
      expect(rowCounts).toEqual([4, 4, 2, 4]);
    });

    it("honors valid-time, recorded-time and tombstone visibility for nodes and edges", async () => {
      const store = await context.createHistoryStore(graph);
      const validFrom = "2020-01-01T00:00:00.000Z";
      const validTo = "2021-01-01T00:00:00.000Z";
      const left = await store.nodes.Part.create({}, { id: "left", validFrom });
      const right = await store.nodes.Part.create(
        {},
        { id: "right", validFrom },
      );
      const loop = await store.nodes.Part.create({}, { id: "loop", validFrom });
      const ended = await store.nodes.Part.create(
        {},
        { id: "ended", validFrom, validTo },
      );
      await store.edges.link.create(left, right, {}, { validFrom });
      await store.edges.link.create(ended, ended, {}, { validFrom });
      const beforeCycles = requireDefined(await store.recordedNow());
      await store.edges.link.create(right, left, {}, { validFrom, validTo });
      const deleted = await store.edges.link.create(
        loop,
        loop,
        {},
        { validFrom },
      );
      const beforeDelete = requireDefined(await store.recordedNow());
      await store.edges.link.delete(deleted.id);

      const cycles = { ...options, cyclesOnly: true };
      const pair = [membership(left, left, 2), membership(right, left, 2)];
      const selfLoop = membership(loop, loop, 1, true);
      const endedLoop = membership(ended, ended, 1, true);
      const validView = store.asOf(validFrom);
      await expect(
        store.algorithms.stronglyConnectedComponents(cycles),
      ).resolves.toEqual([]);
      await expect(
        validView.stronglyConnectedComponents(cycles),
      ).resolves.toEqual([endedLoop, ...pair]);
      await expect(
        store.algorithms.stronglyConnectedComponents({
          ...cycles,
          temporalMode: "asOf",
          asOf: validFrom,
        }),
      ).resolves.toEqual([endedLoop, ...pair]);
      await expect(
        store.algorithms.stronglyConnectedComponents({
          ...cycles,
          temporalMode: "includeTombstones",
        }),
      ).resolves.toEqual([endedLoop, ...pair, selfLoop]);
      await expect(
        validView
          .asOfRecorded(beforeCycles)
          .algorithms.stronglyConnectedComponents(cycles),
      ).resolves.toEqual([endedLoop]);
      await expect(
        validView
          .asOfRecorded(beforeDelete)
          .algorithms.stronglyConnectedComponents(cycles),
      ).resolves.toEqual([endedLoop, ...pair, selfLoop]);
      await expect(
        store
          .asOfRecorded(beforeDelete)
          .algorithms.stronglyConnectedComponents(cycles),
      ).resolves.toEqual([selfLoop]);
    });

    it("refuses invalid scopes, budgets and direct recorded coordinates", async () => {
      const store = await context.createStore(graph);
      const run = store.algorithms.stronglyConnectedComponents;
      await expect(run({ edges: [] })).rejects.toBeInstanceOf(
        ConfigurationError,
      );
      await expect(run({ edges: ["missing" as never] })).rejects.toBeInstanceOf(
        KindNotFoundError,
      );
      await expect(
        run({ ...options, nodeKinds: ["Missing" as never] }),
      ).rejects.toBeInstanceOf(KindNotFoundError);
      await expect(
        run({ ...options, maxWorkingSetSize: 1.5 }),
      ).rejects.toBeInstanceOf(ConfigurationError);
      await expect(
        run({
          ...options,
          temporalMode: "current",
          asOf: "2020-01-01T00:00:00.000Z",
        }),
      ).rejects.toBeInstanceOf(ValidationError);
      expect(() =>
        run({ ...options, recordedAsOf: "2020-01-01T00:00:00.000Z" } as never),
      ).toThrow(
        expect.objectContaining({
          details: {
            code: "ALGORITHM_RECORDED_ASOF_INTERNAL_ONLY",
            method: "stronglyConnectedComponents",
            recordedAsOf: "2020-01-01T00:00:00.000Z",
          },
        }),
      );
    });
  });
}
