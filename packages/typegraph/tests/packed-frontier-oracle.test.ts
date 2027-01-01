/**
 * The packed inline frontier against the two paths it stands in for: the
 * temporary working table and the `VALUES` list. All three read one database,
 * and differ only in what their backend advertises.
 */
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { createStore, defineEdge, defineGraph, defineNode } from "../src";
import {
  deriveBackend,
  projectBackendWithout,
} from "../src/backend/derive-backend";
import { createSqliteBackend } from "../src/backend/drizzle/sqlite";
import { createLocalSqliteBackend } from "../src/backend/sqlite/local";
import type { GraphBackend } from "../src/backend/types";
import { sqliteDialect } from "../src/query/dialect";
import { sql } from "../src/query/sql-fragment";
import { PACKED_WORKING_SET_MAX_BYTES } from "../src/store/algorithms/iterative-graph-operation";
import { requireDefined } from "../src/utils/presence";
import { createStatementCountingBackend } from "./statement-counting-backend";

const D1_BIND_LIMIT = 100;
/** More nodes than any one `VALUES` statement holds under that limit. */
const WIDE_LAYER = 50;
const DIRECTIONS = ["out", "in", "both"] as const;
const KINDS = ["Person", "Company"] as const;

const Person = defineNode("Person", { schema: z.object({}) });
const Company = defineNode("Company", { schema: z.object({}) });
const endpoints = [Person, Company];
const edgeSchema = { schema: z.object({ weight: z.number() }) };
const graph = defineGraph({
  id: "packed_frontier",
  nodes: { Person: { type: Person }, Company: { type: Company } },
  edges: {
    knows: {
      type: defineEdge("knows", edgeSchema),
      from: endpoints,
      to: endpoints,
    },
    owns: {
      type: defineEdge("owns", edgeSchema),
      from: endpoints,
      to: endpoints,
    },
  },
});

type Direction = (typeof DIRECTIONS)[number];
type NodeReference = Readonly<{ kind: (typeof KINDS)[number]; id: string }>;
type GraphEdge = Readonly<{
  kind: "knows" | "owns";
  from: NodeReference;
  to: NodeReference;
  weight: number;
}>;

type Harness = Readonly<{
  seed: (
    nodes: readonly NodeReference[],
    edges: readonly GraphEdge[],
  ) => Promise<void>;
  workingTable: ReturnType<typeof openStore>;
  packed: ReturnType<typeof openStore>;
  values: ReturnType<typeof openStore>;
  /** The packed store's backend, for a test that narrows it further. */
  packedBackend: GraphBackend;
  /** Statements the packed store sent. */
  statements: string[];
  close: () => Promise<void>;
}>;

function openStore(backend: GraphBackend) {
  return createStore(graph, backend);
}

function inlineOnly(backend: GraphBackend): GraphBackend {
  return projectBackendWithout(backend, ["executeTemporaryStatement"]);
}

function openHarness(): Harness {
  const { backend, db } = createLocalSqliteBackend();
  const limited = createSqliteBackend(db, {
    capabilities: { maxBindParameters: D1_BIND_LIMIT },
  });
  const statements: string[] = [];
  const packedBackend = inlineOnly(
    createStatementCountingBackend(limited, statements),
  );
  const workingTable = openStore(backend);
  return {
    async seed(nodes, edges) {
      for (const kind of KINDS)
        await workingTable.nodes[kind].bulkCreate(
          nodes
            .filter((node) => node.kind === kind)
            .map(({ id }) => ({ id, props: {} })),
        );
      for (const kind of ["knows", "owns"] as const)
        await workingTable.edges[kind].bulkCreate(
          edges
            .filter((edge) => edge.kind === kind)
            .map(({ from, to, weight }) => ({ from, to, props: { weight } })),
        );
    },
    workingTable,
    packed: openStore(packedBackend),
    packedBackend,
    values: openStore(inlineOnly(backend)),
    statements,
    close: () => backend.close(),
  };
}

async function withHarness<T>(
  run: (harness: Harness) => Promise<T>,
): Promise<T> {
  const harness = openHarness();
  try {
    return await run(harness);
  } finally {
    await harness.close();
  }
}

function countExpansions(statements: readonly string[]): number {
  return statements.filter((statement) => statement.includes("working_set("))
    .length;
}

async function runAlgorithms(
  store: Harness["packed"],
  source: NodeReference,
  target: NodeReference,
  direction: Direction,
) {
  const options = { edges: ["knows", "owns"], direction } as const;
  const weighted = { ...options, weightProperty: "weight" } as const;
  return {
    reachable: await store.algorithms.reachable(source, options),
    shortestPath: await store.algorithms.shortestPath(source, target, options),
    weightedShortestPath: await store.algorithms.weightedShortestPath(
      source,
      target,
      weighted,
    ),
    widestPathScores: await store.algorithms.widestPathScores(source, weighted),
  };
}

/** A source, two layers wide enough to be packed, and a target. */
function layeredNodes(width: number) {
  // The same ids under both kinds, so a lost or swapped kind reaches
  // another node.
  const layer = (name: string): readonly NodeReference[] =>
    Array.from({ length: width }, (_, index) => ({
      kind: requireDefined(KINDS[index % 2]),
      id: String.raw`${name}-${Math.floor(index / 2)}-"\é🦊`,
    }));
  return {
    source: { kind: "Person", id: "source" } satisfies NodeReference,
    first: layer("first"),
    second: layer("second"),
    target: { kind: "Company", id: "target" } satisfies NodeReference,
  };
}

const weightArbitrary = fc
  .integer({ min: 0, max: 20 })
  .map((value) => value / 4);
const edgeKindArbitrary = fc.constantFrom("knows" as const, "owns" as const);
const linkArbitrary = fc.record({
  from: fc.nat(),
  to: fc.nat(),
  kind: edgeKindArbitrary,
  weight: weightArbitrary,
});

const graphArbitrary = fc.record({
  orientation: fc.constantFrom("out" as const, "in" as const),
  // Source to first layer, and last of the second layer to the target.
  spokes: fc.array(linkArbitrary, {
    minLength: 2 * WIDE_LAYER,
    maxLength: 2 * WIDE_LAYER,
  }),
  middle: fc.array(linkArbitrary, {
    minLength: 2 * WIDE_LAYER,
    maxLength: 3 * WIDE_LAYER,
  }),
  extra: fc.array(linkArbitrary, { maxLength: 30 }),
});

type GeneratedGraph =
  typeof graphArbitrary extends fc.Arbitrary<infer Generated> ? Generated
  : never;

function pick(layer: readonly NodeReference[], index: number): NodeReference {
  return requireDefined(layer[index % layer.length]);
}

async function expectGeneratedGraphAgrees({
  orientation,
  spokes,
  middle,
  extra,
}: GeneratedGraph): Promise<void> {
  await withHarness(async (harness) => {
    const { source, first, second, target } = layeredNodes(WIDE_LAYER);
    const nodes = [source, ...first, ...second, target];
    const layered = [
      ...spokes.slice(0, WIDE_LAYER).map((link, index) => ({
        ...link,
        from: source,
        to: pick(first, index),
      })),
      ...middle.map((link) => ({
        ...link,
        from: pick(first, link.from),
        to: pick(second, link.to),
      })),
      ...spokes.slice(WIDE_LAYER).map((link, index) => ({
        ...link,
        from: pick(second, index),
        to: target,
      })),
    ].map((edge) =>
      orientation === "out" ? edge : { ...edge, from: edge.to, to: edge.from },
    );
    await harness.seed(nodes, [
      ...layered,
      ...extra.map((link) => ({
        ...link,
        from: pick(nodes, link.from),
        to: pick(nodes, link.to),
      })),
    ]);

    for (const direction of DIRECTIONS) {
      const expected = await runAlgorithms(
        harness.workingTable,
        source,
        target,
        direction,
      );
      expect(
        await runAlgorithms(harness.values, source, target, direction),
      ).toEqual(expected);

      harness.statements.length = 0;
      const packed = await runAlgorithms(
        harness.packed,
        source,
        target,
        direction,
      );
      expect(packed).toEqual(expected);
      if (direction === orientation || direction === "both")
        expect(
          harness.statements.some((statement) =>
            statement.includes("json_each("),
          ),
        ).toBe(true);
    }
  });
}

const frontierOracle = fc.asyncProperty(graphArbitrary, (generated) =>
  expectGeneratedGraphAgrees(generated),
);

/** A source whose first hop reaches every node of `layer`, each then `target`. */
async function seedFan(
  harness: Harness,
  layer: readonly NodeReference[],
): Promise<Readonly<{ source: NodeReference; target: NodeReference }>> {
  const { source, target } = layeredNodes(0);
  await harness.seed(
    [source, ...layer, target],
    layer.flatMap((node, index) => [
      { kind: "knows" as const, from: source, to: node, weight: index },
      { kind: "owns" as const, from: node, to: target, weight: index },
    ]),
  );
  return { source, target };
}

function people(ids: readonly string[]): readonly NodeReference[] {
  return ids.map((id) => ({ kind: "Person", id }));
}

async function expectAllPathsAgree(
  harness: Harness,
  source: NodeReference,
  target: NodeReference,
): Promise<void> {
  const expected = await runAlgorithms(
    harness.workingTable,
    source,
    target,
    "out",
  );
  for (const store of [harness.packed, harness.values])
    expect(await runAlgorithms(store, source, target, "out")).toEqual(expected);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("packed inline frontier", () => {
  it("returns what the working table and the VALUES list return", async () => {
    await fc.assert(frontierOracle, { numRuns: 10 });
  });

  it.each([
    [
      "id",
      (pairs: string) =>
        sql`SELECT 'first-0', json_extract(pair.value, '$[1]') FROM json_each(${pairs}) AS pair`,
    ],
    [
      "kind",
      (pairs: string) =>
        sql`SELECT json_extract(pair.value, '$[0]'), 'Person' FROM json_each(${pairs}) AS pair`,
    ],
  ])(
    "is reported by the oracle when its %s is wrong",
    async (_field, mutant) => {
      vi.spyOn(sqliteDialect, "textPairRows").mockImplementation((pairs) =>
        mutant(pairs),
      );
      const outcome = await fc.check(frontierOracle, {
        numRuns: 5,
        endOnFailure: true,
      });
      expect(outcome.failed).toBe(true);
      expect(String(outcome.errorInstance)).toContain("to deeply equal");
    },
  );

  it("expands a 200-node frontier in one statement, and leaves a small one as VALUES", async () => {
    await withHarness(async (harness) => {
      const layer = layeredNodes(200).first;
      const { source } = await seedFan(harness, layer);
      const nodes = await harness.packed.algorithms.reachable(source, {
        edges: ["knows", "owns"],
        maxHops: 2,
      });

      expect(nodes).toHaveLength(202);
      const expansions = harness.statements.filter((statement) =>
        statement.includes("working_set("),
      );
      expect(expansions).toHaveLength(2);
      expect(expansions[0]).toContain("(VALUES ");
      expect(expansions[1]).toContain("json_each(");
    });
  });

  it("packs the frontier without interactive transactions", async () => {
    await withHarness(async (harness) => {
      const { source, target } = await seedFan(
        harness,
        layeredNodes(200).first,
      );
      const backend = harness.packedBackend;
      const statements: string[] = [];
      const stateless = deriveBackend(backend, {
        capabilities: {
          ...backend.capabilities,
          execution: {
            ...backend.capabilities.execution,
            interactiveTransactions: false,
          },
        },
        execute: (query) => {
          statements.push(requireDefined(backend.compileSql)(query).sql);
          return backend.execute(query);
        },
      });
      const nodes = await openStore(stateless).algorithms.reachable(source, {
        edges: ["knows", "owns"],
        maxHops: 2,
      });
      expect(nodes.at(-1)).toMatchObject({ id: target.id, depth: 2 });
      expect(countExpansions(statements)).toBe(2);
    });
  });

  it("binds ids JSON may not carry as VALUES beside the packed ones", async () => {
    await withHarness(async (harness) => {
      const packedTexts = vi.spyOn(sqliteDialect, "textPairRows");
      const nulIds = ["nul\u0000a", "nul\u0000b", "nul"];
      const plainIds = Array.from({ length: 60 }, (_, index) => `n${index}`);
      const { source, target } = await seedFan(
        harness,
        people([...nulIds, ...plainIds]),
      );
      await expectAllPathsAgree(harness, source, target);

      const packedIds = packedTexts.mock.calls.flatMap(([pairs]) =>
        (JSON.parse(pairs) as [string, string][]).map(([id]) => id),
      );
      expect(packedIds).toContain("nul");
      expect(packedIds.some((id) => id.includes("\u0000"))).toBe(false);
    });
  });

  it("never packs a lone surrogate", async () => {
    await withHarness(async (harness) => {
      const packedTexts = vi.spyOn(sqliteDialect, "textPairRows");
      const ids = Array.from({ length: 60 }, (_, index) => `n${index}`);
      const { source } = await seedFan(harness, people(ids));
      // No database returns such an id; a driver that decodes one is stood in
      // for by rewriting the first hop's rows.
      const backend = harness.packedBackend;
      const rewriting = deriveBackend(backend, {
        capabilities: {
          ...backend.capabilities,
          execution: {
            ...backend.capabilities.execution,
            interactiveTransactions: false,
          },
        },
        execute: async <Row>(query: Parameters<GraphBackend["execute"]>[0]) => {
          const rows = await backend.execute<Record<string, unknown>>(query);
          return rows.map((row) =>
            row["target_id"] === "n0" ? { ...row, target_id: "\uD800" } : row,
          ) as readonly Row[];
        },
      });
      await openStore(rewriting).algorithms.reachable(source, {
        edges: ["knows", "owns"],
        maxHops: 2,
      });
      expect(packedTexts).toHaveBeenCalledTimes(1);
      const pairs = requireDefined(packedTexts.mock.calls[0])[0];
      expect(JSON.parse(pairs)).toHaveLength(59);
    });
  });

  it("caps each packed parameter by its UTF-8 bytes and still expands a longer id", async () => {
    await withHarness(async (harness) => {
      const packedTexts = vi.spyOn(sqliteDialect, "textPairRows");
      // Three bytes per character: counting UTF-16 units would exceed the cap.
      const wideIds = Array.from(
        { length: 60 },
        (_, index) => `${index}-${"語".repeat(4000)}`,
      );
      const oversizedId = "x".repeat(PACKED_WORKING_SET_MAX_BYTES);
      const { source, target } = await seedFan(
        harness,
        people([...wideIds, oversizedId]),
      );
      const nodes = await harness.packed.algorithms.reachable(source, {
        edges: ["knows", "owns"],
        maxHops: 2,
      });
      expect(nodes).toHaveLength(63);

      const texts = packedTexts.mock.calls.map(([pairs]) => pairs);
      expect(texts.length).toBeGreaterThan(1);
      for (const text of texts)
        expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(
          PACKED_WORKING_SET_MAX_BYTES,
        );
      const packedIds = texts.flatMap((text) =>
        (JSON.parse(text) as [string, string][]).map(([id]) => id),
      );
      expect(packedIds.toSorted()).toEqual(wideIds.toSorted());
      // One for the source, the packed chunks, and one for the long id.
      expect(countExpansions(harness.statements)).toBe(texts.length + 2);

      await expectAllPathsAgree(harness, source, target);
    });
  });
});
