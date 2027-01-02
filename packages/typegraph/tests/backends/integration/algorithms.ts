/**
 * Graph Algorithms Integration Tests
 *
 * Tests `store.algorithms.*` and its temporal behavior against the shared
 * integration test graph. Runs against both SQLite and PostgreSQL so the
 * dialect-specific recursive-CTE path encoding (SQLite pipe-delimited
 * strings vs Postgres text arrays), cycle detection, and temporal filter
 * generation all get exercised on each backend.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";

import {
  createStore,
  defineEdge,
  defineGraph,
  defineNode,
  implies,
  inverseOf,
  KindNotFoundError,
  type Store,
  subClassOf,
} from "../../../src";
import {
  deriveBackend,
  projectBackendWithout,
} from "../../../src/backend/derive-backend";
import type {
  GraphBackend,
  TransactionBackend,
  TransactionOptions,
} from "../../../src/backend/types";
import { GraphAlgorithmConvergenceError } from "../../../src/errors-entry";
import type {
  CompiledRowsSql,
  CompiledTemporaryStatementSql,
} from "../../../src/query/sql-intent";
import type { DegreeOptions } from "../../../src/store-entry";
import { compareCodePoints } from "../../../src/utils/compare";
import { requireDefined } from "../../../src/utils/presence";
import { createStatementCountingBackend } from "../../statement-counting-backend";
import { TEMPORAL_ANCHORS } from "../../test-utils";
import { registerFindCyclesTests } from "./find-cycles";
import { type IntegrationStore, integrationTestGraph } from "./fixtures";
import { seedKnowsChain } from "./seed-helpers";
import { registerStronglyConnectedComponentsTests } from "./strongly-connected-components";
import { type IntegrationTestContext } from "./test-context";
import { registerWidestPathScoresTests } from "./widest-path-scores";

type AlgorithmFixture = Readonly<{
  aliceId: string;
  bobId: string;
  charlieId: string;
  dianaId: string;
  eveId: string;
}>;

const NODE_KIND_INITIALIZATION_KIND_COUNT = 30;
const nodeKindInitializationNodes = Object.fromEntries(
  Array.from({ length: NODE_KIND_INITIALIZATION_KIND_COUNT }, (_, index) => {
    const kind = `BindKind${String(index).padStart(2, "0")}`;
    return [
      kind,
      {
        type: defineNode(kind, {
          schema: z.object({ name: z.string() }),
        }),
      },
    ];
  }),
);
const nodeKindInitializationGraph = defineGraph({
  id: "algorithm_node_kind_bind_budget",
  nodes: nodeKindInitializationNodes,
  edges: { connects: defineEdge("connects") },
});
const nodeKindInitializationKinds = Object.keys(
  nodeKindInitializationNodes,
).toSorted();
const nodeKindInitializationKindSet = new Set(nodeKindInitializationKinds);
type NodeKindInitializationStore = Store<typeof nodeKindInitializationGraph>;

const IdentityPerson = defineNode("IdentityPerson", {
  schema: z.object({ name: z.string() }),
});
const IdentityCompany = defineNode("IdentityCompany", {
  schema: z.object({ name: z.string() }),
});
const linked = defineEdge("linked", {
  schema: z.object({ weight: z.number() }),
});
const endpointIdentityGraph = defineGraph({
  id: "algorithm_endpoint_identity",
  nodes: {
    IdentityPerson: { type: IdentityPerson },
    IdentityCompany: { type: IdentityCompany },
  },
  edges: {
    linked: {
      type: linked,
      from: [IdentityPerson, IdentityCompany],
      to: [IdentityPerson, IdentityCompany],
    },
  },
});
const person1 = { kind: "IdentityPerson", id: "1" } as const;
const company1 = { kind: "IdentityCompany", id: "1" } as const;
const company9 = { kind: "IdentityCompany", id: "9" } as const;
const LINKED = { edges: ["linked"] } as const;
const LINKED_WEIGHT = { ...LINKED, weightProperty: "weight" } as const;

/** Person 1 -> Company 1 -> Company 9: two nodes that share the id "1". */
async function seedEndpointIdentityGraph(
  store: Store<typeof endpointIdentityGraph>,
): Promise<void> {
  await store.nodes.IdentityPerson.create({ name: "P1" }, { id: "1" });
  await store.nodes.IdentityCompany.create({ name: "C1" }, { id: "1" });
  await store.nodes.IdentityCompany.create({ name: "C9" }, { id: "9" });
  await store.edges.linked.create(person1, company1, { weight: 2 });
  await store.edges.linked.create(company1, company9, { weight: 3 });
}

type DegreeReader = Readonly<{
  degree: Store<typeof endpointIdentityGraph>["algorithms"]["degree"];
}>;

/** Outgoing, incoming and undirected degree of one node. */
async function countDegrees(
  algorithms: DegreeReader,
  node: Parameters<DegreeReader["degree"]>[0],
  options: Pick<
    DegreeOptions<typeof endpointIdentityGraph>,
    "temporalMode" | "asOf"
  > = {},
): Promise<readonly number[]> {
  return [
    await algorithms.degree(node, { ...options, direction: "out" }),
    await algorithms.degree(node, { ...options, direction: "in" }),
    await algorithms.degree(node, options),
  ];
}

/**
 * Edge property names that are ordinary object keys but carry characters
 * JSON Pointer, SQLite's JSON path, or a SQL string literal treats specially.
 * Every one must be read as the key it is, on every backend.
 */
const PATH_LIKE_WEIGHT_PROPERTIES = [
  "a/b~c",
  "it's",
  String.raw`a\b`,
  "a.b",
  "[0]",
  "-1",
  "1.5",
  "a b",
  "é",
  "tab\there",
  "bell\u0007here",
] as const;
const PATH_LIKE_STOPS = ["pl-a", "pl-b", "pl-c"] as const;
const PathLikeStop = defineNode("PathLikeStop", {
  schema: z.object({ name: z.string() }),
});
const pathLikeRoute = defineEdge("pathLikeRoute", {
  schema: z.object(
    Object.fromEntries(
      PATH_LIKE_WEIGHT_PROPERTIES.map((property) => [
        property,
        z.number().optional(),
      ]),
    ),
  ),
});

function stop(id: string) {
  return { kind: "PathLikeStop" as const, id };
}

/**
 * a -> c directly at weight 5, or through b at 1 + 1, with every weight
 * stored under `property`. The b -> c edge stores no weight at all. Each
 * property gets a graph of its own, so no other property's edges are audited.
 */
async function seedPathLikeWeightGraph(
  context: IntegrationTestContext,
  property: (typeof PATH_LIKE_WEIGHT_PROPERTIES)[number],
) {
  const store = await context.createStore(
    defineGraph({
      id: `algorithm_path_like_weight_${PATH_LIKE_WEIGHT_PROPERTIES.indexOf(property)}`,
      nodes: { PathLikeStop: { type: PathLikeStop } },
      edges: {
        pathLikeRoute: {
          type: pathLikeRoute,
          from: [PathLikeStop],
          to: [PathLikeStop],
        },
      },
    }),
  );
  for (const id of PATH_LIKE_STOPS) {
    await store.nodes.PathLikeStop.create({ name: id }, { id });
  }
  await store.edges.pathLikeRoute.create(stop("pl-a"), stop("pl-c"), {
    [property]: 5,
  });
  await store.edges.pathLikeRoute.create(stop("pl-a"), stop("pl-b"), {
    [property]: 1,
  });
  await store.edges.pathLikeRoute.create(stop("pl-b"), stop("pl-c"), {});
  return store;
}

/**
 * The seed statement binds three identifiers plus its two temporal bounds, so
 * a 28-parameter ceiling leaves room for exactly 23 node kinds per statement.
 */
const NODE_KIND_INITIALIZATION_BIND_LIMIT = 28;
const NODE_KIND_INITIALIZATION_CHUNK_SIZE = 23;
const NODE_KIND_SEED_STATEMENT =
  /^\s*INSERT INTO "typegraph_iterative_[^"]+"\s+\(graph_id, run_id, node_id, node_kind/u;

async function resolveAlgorithmFixture(
  store: IntegrationStore,
): Promise<AlgorithmFixture> {
  const byName = new Map<string, string>();
  const people = await store.nodes.Person.find();
  for (const person of people) {
    byName.set(person.name, person.id);
  }
  return {
    aliceId: requireDefined(byName.get("Alice")),
    bobId: requireDefined(byName.get("Bob")),
    charlieId: requireDefined(byName.get("Charlie")),
    dianaId: requireDefined(byName.get("Diana")),
    eveId: requireDefined(byName.get("Eve")),
  };
}

type TemporalFixture = Readonly<{
  rootId: string;
  activeId: string;
  endedId: string;
  futureId: string;
}>;

async function seedTemporalGraph(
  store: IntegrationStore,
): Promise<TemporalFixture> {
  const { PAST, EDGE_ENDED, FUTURE } = TEMPORAL_ANCHORS;

  const [root, active, ended, future] = await Promise.all([
    store.nodes.Person.create({ name: "Root" }, { validFrom: PAST }),
    store.nodes.Person.create({ name: "Active" }, { validFrom: PAST }),
    store.nodes.Person.create(
      { name: "Ended" },
      { validFrom: PAST, validTo: EDGE_ENDED },
    ),
    store.nodes.Person.create({ name: "Future" }, { validFrom: FUTURE }),
  ]);

  await Promise.all([
    store.edges.knows.create(root, active, {}, { validFrom: PAST }),
    store.edges.knows.create(
      root,
      ended,
      {},
      { validFrom: PAST, validTo: EDGE_ENDED },
    ),
    store.edges.knows.create(root, future, {}),
  ]);

  return {
    rootId: root.id,
    activeId: active.id,
    endedId: ended.id,
    futureId: future.id,
  };
}

/**
 * Anna --(weight 5)--> Clara, and a cheaper detour through Bruno (1 + 1).
 * Unweighted shortest path takes the direct edge; weighted must take the
 * detour.
 */
async function seedWeightedTriangle(store: IntegrationStore) {
  const anna = await store.nodes.Person.create({ name: "Anna" });
  const bruno = await store.nodes.Person.create({ name: "Bruno" });
  const clara = await store.nodes.Person.create({ name: "Clara" });
  await store.edges.knows.create(anna, clara, { weight: 5 });
  await store.edges.knows.create(anna, bruno, { weight: 1 });
  await store.edges.knows.create(bruno, clara, { weight: 1 });
  return { anna, bruno, clara };
}

type ReferenceEdge = Readonly<{ from: string; to: string; weight: number }>;

type ReferencePageRankInput = Readonly<{
  nodes: readonly string[];
  edges: readonly ReferenceEdge[];
  direction?: "out" | "both";
  /** Relative teleport weights; omitted for the uniform global walk. */
  seeds?: ReadonlyMap<string, number>;
  dampingFactor?: number;
}>;

const REFERENCE_PAGE_RANK_TOLERANCE = 1e-14;
const REFERENCE_PAGE_RANK_MAX_ROUNDS = 10_000;
const WEIGHTED_PAGE_RANK_TOLERANCE = 1e-12;
const WEIGHTED_PAGE_RANK_SCORE_DIGITS = 10;
/** SQLSTATE of PostgreSQL's float8 underflow ("value out of range"). */
const POSTGRES_NUMERIC_VALUE_OUT_OF_RANGE = "22003";

/**
 * Plain power iteration, the oracle for weighted PageRank: rank leaves a node
 * in proportion to its out-edge weights, a node whose out-weights sum to zero
 * hands its rank to the teleport distribution, and an undirected walk counts
 * a self-loop once. Each weight is divided by its source's total before it
 * meets a score, so only the ratio of weights matters, whatever their scale.
 */
function referencePageRank(
  input: ReferencePageRankInput,
): ReadonlyMap<string, number> {
  const dampingFactor = input.dampingFactor ?? 0.85;
  const transitions =
    input.direction === "both" ?
      input.edges.flatMap((edge) =>
        edge.from === edge.to ?
          [edge]
        : [edge, { from: edge.to, to: edge.from, weight: edge.weight }],
      )
    : input.edges;
  const outWeights = new Map<string, number>();
  for (const edge of transitions) {
    outWeights.set(edge.from, (outWeights.get(edge.from) ?? 0) + edge.weight);
  }
  const seedTotal = [...(input.seeds?.values() ?? [])].reduce(
    (total, weight) => total + weight,
    0,
  );
  const personalization = new Map(
    input.nodes.map((node) => [
      node,
      input.seeds === undefined ?
        1 / input.nodes.length
      : (input.seeds.get(node) ?? 0) / seedTotal,
    ]),
  );

  let scores: ReadonlyMap<string, number> = personalization;
  for (let round = 0; round < REFERENCE_PAGE_RANK_MAX_ROUNDS; round++) {
    const current = scores;
    const danglingMass = input.nodes
      .filter((node) => (outWeights.get(node) ?? 0) === 0)
      .reduce((total, node) => total + requireDefined(current.get(node)), 0);
    const next = new Map(
      input.nodes.map((node) => [
        node,
        requireDefined(personalization.get(node)) *
          (1 - dampingFactor + dampingFactor * danglingMass),
      ]),
    );
    for (const edge of transitions) {
      const outWeight = requireDefined(outWeights.get(edge.from));
      if (outWeight === 0) continue;
      next.set(
        edge.to,
        requireDefined(next.get(edge.to)) +
          dampingFactor *
            requireDefined(current.get(edge.from)) *
            (edge.weight / outWeight),
      );
    }
    const maximumChange = Math.max(
      ...input.nodes.map((node) =>
        Math.abs(
          requireDefined(next.get(node)) - requireDefined(current.get(node)),
        ),
      ),
    );
    scores = next;
    if (maximumChange <= REFERENCE_PAGE_RANK_TOLERANCE) return scores;
  }
  throw new Error("The reference PageRank did not converge.");
}

function expectScoresToMatchReference(
  actual: readonly Readonly<{ id: string; score: number }>[],
  reference: ReadonlyMap<string, number>,
): void {
  expect(actual.map((row) => row.id).toSorted()).toEqual(
    [...reference.keys()].toSorted(),
  );
  for (const row of actual) {
    expect(row.score, `score of ${row.id}`).toBeCloseTo(
      requireDefined(reference.get(row.id)),
      WEIGHTED_PAGE_RANK_SCORE_DIGITS,
    );
  }
}

const WEIGHTED_RANK_NODES = ["wr-a", "wr-b", "wr-c", "wr-d", "wr-e"] as const;

/**
 * Mixed weights (a, b), a self-loop (c), a zero-weight edge beside positive
 * ones (a -> d), a node whose only out-edge weighs zero (d) and a node with
 * no out-edge at all (e).
 */
const WEIGHTED_RANK_EDGES: readonly ReferenceEdge[] = [
  { from: "wr-a", to: "wr-b", weight: 3 },
  { from: "wr-a", to: "wr-c", weight: 1 },
  { from: "wr-a", to: "wr-d", weight: 0 },
  { from: "wr-b", to: "wr-c", weight: 2 },
  { from: "wr-b", to: "wr-a", weight: 0.5 },
  { from: "wr-c", to: "wr-a", weight: 1 },
  { from: "wr-c", to: "wr-c", weight: 4 },
  { from: "wr-d", to: "wr-e", weight: 0 },
];

async function seedWeightedRankGraph(store: IntegrationStore): Promise<void> {
  for (const id of WEIGHTED_RANK_NODES) {
    await store.nodes.Person.create({ name: `Weighted rank ${id}` }, { id });
  }
  for (const edge of WEIGHTED_RANK_EDGES) {
    await createWeightedRankEdge(store, edge.from, edge.to, {
      weight: edge.weight,
    });
  }
}

/**
 * Three people, with only the given edges between them, ranked by `weight`
 * and compared with the reference.
 */
async function expectWeightedRanksToMatchReference(
  store: IntegrationStore,
  edges: readonly ReferenceEdge[],
  direction: "out" | "both",
): Promise<void> {
  const nodes = ["ws-a", "ws-b", "ws-c"];
  for (const id of nodes) {
    await store.nodes.Person.create({ name: `Weight scale ${id}` }, { id });
  }
  for (const edge of edges) {
    await createWeightedRankEdge(store, edge.from, edge.to, {
      weight: edge.weight,
    });
  }

  const scores = await store.algorithms.pageRank({
    edges: ["knows"],
    nodeKinds: ["Person"],
    direction,
    weightProperty: "weight",
    tolerance: WEIGHTED_PAGE_RANK_TOLERANCE,
  });

  expectScoresToMatchReference(
    scores,
    referencePageRank({ nodes, edges, direction }),
  );
  expect(scores.reduce((total, row) => total + row.score, 0)).toBeCloseTo(
    1,
    WEIGHTED_PAGE_RANK_SCORE_DIGITS,
  );
}

async function createWeightedRankEdge(
  store: IntegrationStore,
  from: string,
  to: string,
  props: Readonly<{ weight?: number; since?: string }>,
): Promise<void> {
  await store.edges.knows.create(
    { kind: "Person", id: from },
    { kind: "Person", id: to },
    props,
  );
}

type CompiledStatement = Readonly<{
  sql: string;
  params: readonly unknown[];
}>;

function withBindLimit(
  backend: GraphBackend,
  maxBindParameters: number,
  onTemporaryStatement?: (statement: CompiledStatement) => void,
) {
  return deriveBackend(backend, {
    capabilities: { ...backend.capabilities, maxBindParameters },
    transaction<T>(
      fn: (tx: TransactionBackend) => Promise<T>,
      options?: TransactionOptions,
    ): Promise<T> {
      return backend.transaction(async (tx) => {
        const constrainedTransaction: TransactionBackend = {
          ...tx,
          capabilities: { ...tx.capabilities, maxBindParameters },
          execute<Result>(query: CompiledRowsSql): Promise<readonly Result[]> {
            assertWithinBindLimit(backend, query, maxBindParameters);
            return tx.execute<Result>(query);
          },
          async executeTemporaryStatement(
            query: CompiledTemporaryStatementSql,
          ): Promise<void> {
            const compiled = assertWithinBindLimit(
              backend,
              query,
              maxBindParameters,
            );
            onTemporaryStatement?.(compiled);
            await requireDefined(tx.executeTemporaryStatement)(query);
          },
        };
        return fn(constrainedTransaction);
      }, options);
    },
  });
}

function assertWithinBindLimit(
  backend: GraphBackend,
  query: CompiledRowsSql | CompiledTemporaryStatementSql,
  maxBindParameters: number,
): CompiledStatement {
  const compiled = requireDefined(backend.compileSql)(query);
  if (compiled.params.length > maxBindParameters) {
    throw new Error(
      `Statement used ${compiled.params.length} bind parameters; limit is ${maxBindParameters}.`,
    );
  }
  return compiled;
}

/**
 * Runs one iterative algorithm under a bind ceiling that forces the node-kind
 * initializer to split, and asserts both that it split and that the caller's
 * duplicated kind still lands on the first chunk's boundary — the only
 * arrangement in which the duplicate can prove that kinds are deduplicated
 * before they are chunked.
 */
async function expectChunkedNodeKindInitialization(
  backend: GraphBackend,
  boundaryKind: string,
  run: (store: NodeKindInitializationStore) => Promise<unknown>,
): Promise<void> {
  const initializationChunks: (readonly string[])[] = [];
  const constrainedStore = createStore(
    nodeKindInitializationGraph,
    withBindLimit(backend, NODE_KIND_INITIALIZATION_BIND_LIMIT, (statement) => {
      if (!NODE_KIND_SEED_STATEMENT.test(statement.sql)) return;
      initializationChunks.push(
        statement.params.filter(
          (parameter): parameter is string =>
            typeof parameter === "string" &&
            nodeKindInitializationKindSet.has(parameter),
        ),
      );
    }),
  );

  await run(constrainedStore);

  expect(initializationChunks.length).toBeGreaterThan(1);
  expect(requireDefined(initializationChunks[0])).toHaveLength(
    NODE_KIND_INITIALIZATION_CHUNK_SIZE,
  );
  expect(requireDefined(initializationChunks[0]).at(-1)).toBe(boundaryKind);
}

function withoutTemporaryStatements(backend: GraphBackend): GraphBackend {
  return projectBackendWithout(backend, ["executeTemporaryStatement"]);
}

export function registerAlgorithmIntegrationTests(
  context: IntegrationTestContext,
): void {
  describe("Graph Algorithms", () => {
    registerStronglyConnectedComponentsTests(context);
    registerFindCyclesTests(context);
    registerWidestPathScoresTests(context);

    it("preserves widestPathScores rounds across edge-kind chunks", async () => {
      const store = context.getStore();
      const source = await store.nodes.Person.create({ name: "source" });
      const early = await store.nodes.Person.create(
        { name: "early" },
        { id: "early" },
      );
      const via = await store.nodes.Person.create(
        { name: "via" },
        { id: "via" },
      );
      const company = await store.nodes.Company.create({ name: "target" });
      await store.edges.knows.create(source, early, { weight: 1 });
      await store.edges.knows.create(source, via, { weight: 9 });
      await store.edges.knows.create(via, early, { weight: 8 });
      await store.edges.worksAt.create(early, company, { role: "member" });

      // In round two, "knows" improves early while "worksAt" still needs
      // to expand its previous score. Both routes to company bottleneck at 0.
      // Updating the frontier between chunks would require an extra round.
      const limited = createStore(
        integrationTestGraph,
        withBindLimit(store.backend, 20),
      );
      await expect(
        limited.algorithms.widestPathScores(source, {
          edges: ["knows", "worksAt"],
          weightProperty: "weight",
          defaultWeight: 0,
          maxIterations: 3,
        }),
      ).resolves.toEqual(
        [
          { kind: "Company", id: company.id, score: 0 },
          { kind: "Person", id: early.id, score: 8 },
          { kind: "Person", id: via.id, score: 9 },
        ].toSorted((left, right) => compareCodePoints(left.id, right.id)),
      );
    });

    it("expands a frontier beyond the bind budget as one packed parameter", async () => {
      const store = context.getStore();
      const source = await store.nodes.Person.create({ name: "Source" });
      // The same ids under both kinds, with text both JSON and SQL escape.
      const ids = Array.from(
        { length: 30 },
        (_, index) =>
          String.raw`packed-${String(index).padStart(2, "0")}-'"\é🦊`,
      );
      const people = await store.nodes.Person.bulkCreate(
        ids.map((id) => ({ id, props: { name: id } })),
      );
      const companies = await store.nodes.Company.bulkCreate(
        ids.map((id) => ({ id, props: { name: id } })),
      );
      await store.edges.knows.bulkCreate(
        people.map((person, index) => ({
          from: source,
          to: person,
          props: { weight: index },
        })),
      );
      await store.edges.worksAt.bulkCreate(
        people.map((person, index) => ({
          from: person,
          to: requireDefined(companies[index]),
          props: { role: "member" },
        })),
      );

      const statements: string[] = [];
      const packed = createStore(
        integrationTestGraph,
        withoutTemporaryStatements(
          createStatementCountingBackend(
            withBindLimit(store.backend, 60),
            statements,
          ),
        ),
      );
      const options = { edges: ["knows", "worksAt"], maxHops: 2 } as const;
      const reachable = await packed.algorithms.reachable(source, options);

      expect(reachable).toHaveLength(61);
      expect(reachable).toEqual(
        await store.algorithms.reachable(source, options),
      );
      // One for the source and one for its 30 neighbors.
      expect(
        statements.filter((statement) => statement.includes("working_set(")),
      ).toHaveLength(2);

      const weighted = {
        edges: ["knows", "worksAt"],
        weightProperty: "weight",
        defaultWeight: 1,
        direction: "both",
      } as const;
      await expect(
        packed.algorithms.widestPathScores(source, weighted),
      ).resolves.toEqual(
        await store.algorithms.widestPathScores(source, weighted),
      );
      const target = requireDefined(companies.at(-1));
      await expect(
        packed.algorithms.weightedShortestPath(source, target, weighted),
      ).resolves.toEqual(
        await store.algorithms.weightedShortestPath(source, target, weighted),
      );
    });

    it("chunks every iterative node-kind initializer within the bind budget", async () => {
      const store = await context.createStore(nodeKindInitializationGraph);
      const firstKind = requireDefined(nodeKindInitializationKinds[0]);
      const lastKind = requireDefined(nodeKindInitializationKinds.at(-1));
      const boundaryDuplicateKind = requireDefined(
        nodeKindInitializationKinds[NODE_KIND_INITIALIZATION_CHUNK_SIZE - 1],
      );
      // The duplicated kind needs a node of its own: the straddling chunks
      // only collide on the working table's primary key if the repeated kind
      // actually selects a row.
      const [firstNode] = await Promise.all([
        requireDefined(store.nodes[firstKind]).create({ name: "First" }),
        requireDefined(store.nodes[lastKind]).create({ name: "Last" }),
        requireDefined(store.nodes[boundaryDuplicateKind]).create({
          name: "Boundary",
        }),
      ]);

      // The last kind of the first chunk is repeated, so without deduplication
      // ahead of chunking it lands in two chunks and its node is seeded twice,
      // violating the working table's primary key.
      const selectedKinds = [
        ...nodeKindInitializationKinds,
        boundaryDuplicateKind,
      ];
      const expectedKinds = [
        firstKind,
        lastKind,
        boundaryDuplicateKind,
      ].toSorted();

      await expectChunkedNodeKindInitialization(
        store.backend,
        boundaryDuplicateKind,
        async (scoped) => {
          const memberships = await scoped.algorithms.weaklyConnectedComponents(
            {
              edges: ["connects"],
              nodeKinds: selectedKinds,
            },
          );
          expect(memberships.map((row) => row.kind).toSorted()).toEqual(
            expectedKinds,
          );
        },
      );

      await expectChunkedNodeKindInitialization(
        store.backend,
        boundaryDuplicateKind,
        async (scoped) => {
          const memberships = await scoped.algorithms.labelPropagation({
            edges: ["connects"],
            nodeKinds: selectedKinds,
          });
          expect(memberships.map((row) => row.kind).toSorted()).toEqual(
            expectedKinds,
          );
        },
      );

      await expectChunkedNodeKindInitialization(
        store.backend,
        boundaryDuplicateKind,
        async (scoped) => {
          const scores = await scoped.algorithms.pageRank({
            edges: ["connects"],
            nodeKinds: selectedKinds,
          });
          expect(scores.map((row) => row.kind).toSorted()).toEqual(
            expectedKinds,
          );
        },
      );

      await expectChunkedNodeKindInitialization(
        store.backend,
        boundaryDuplicateKind,
        async (scoped) => {
          const scores = await scoped.algorithms.personalizedPageRank({
            dampingFactor: 0,
            edges: ["connects"],
            nodeKinds: selectedKinds,
            seeds: [{ id: firstNode.id, kind: firstKind }],
          });
          expect(scores.map((row) => row.kind).toSorted()).toEqual(
            expectedKinds,
          );
        },
      );
    });

    describe("core behaviors (seedKnowsChain: Alice→Bob→Charlie→Diana→Eve + Alice→Charlie)", () => {
      let ids: AlgorithmFixture;

      beforeEach(async () => {
        const store = context.getStore();
        await seedKnowsChain(store);
        ids = await resolveAlgorithmFixture(store);
      });

      it("shortestPath finds the direct edge, not the longer route", async () => {
        const store = context.getStore();
        const path = await store.algorithms.shortestPath(
          ids.aliceId,
          ids.charlieId,
          { edges: ["knows"] },
        );
        expect(path?.depth).toBe(1);
        expect(path?.nodes.map((n) => n.id)).toEqual([
          ids.aliceId,
          ids.charlieId,
        ]);
      });

      it("shortestPath finds a multi-hop path", async () => {
        const store = context.getStore();
        const path = await store.algorithms.shortestPath(
          ids.aliceId,
          ids.eveId,
          { edges: ["knows"] },
        );
        expect(path?.depth).toBe(3);
        expect(path?.nodes.at(0)?.id).toBe(ids.aliceId);
        expect(path?.nodes.at(-1)?.id).toBe(ids.eveId);
      });

      it("uses the same code-point predecessor tie-break in both execution paths", async () => {
        const store = context.getStore();
        const [source, bmpPredecessor, astralPredecessor, target] =
          await Promise.all([
            store.nodes.Person.create(
              { name: "Collation source" },
              { id: "bfs-collation-source" },
            ),
            store.nodes.Person.create(
              { name: "BMP predecessor" },
              { id: "bfs-collation-\uE000" },
            ),
            store.nodes.Person.create(
              { name: "Astral predecessor" },
              { id: "bfs-collation-\u{10000}" },
            ),
            store.nodes.Person.create(
              { name: "Collation target" },
              { id: "bfs-collation-target" },
            ),
          ]);
        await Promise.all([
          store.edges.knows.create(source, bmpPredecessor, {}),
          store.edges.knows.create(source, astralPredecessor, {}),
          store.edges.knows.create(bmpPredecessor, target, {}),
          store.edges.knows.create(astralPredecessor, target, {}),
        ]);

        const options = { edges: ["knows"] } as const;
        const workingTablePath = await store.algorithms.shortestPath(
          source,
          target,
          options,
        );
        const inlineStore = createStore(
          integrationTestGraph,
          withoutTemporaryStatements(store.backend),
        );
        const inlinePath = await inlineStore.algorithms.shortestPath(
          source,
          target,
          options,
        );

        const expectedIds = [source.id, bmpPredecessor.id, target.id];
        expect(workingTablePath?.nodes.map((node) => node.id)).toEqual(
          expectedIds,
        );
        expect(inlinePath).toEqual(workingTablePath);
      });

      it("shortestPath returns undefined for an unreachable target", async () => {
        const store = context.getStore();
        const path = await store.algorithms.shortestPath(
          ids.eveId,
          ids.aliceId,
          { edges: ["knows"] },
        );
        expect(path).toBeUndefined();
      });

      it("reachable returns every node reachable from source", async () => {
        const store = context.getStore();
        const reached = await store.algorithms.reachable(ids.aliceId, {
          edges: ["knows"],
        });
        const reachedIds = reached.map((r) => r.id).toSorted();
        expect(reachedIds).toEqual(
          [
            ids.aliceId,
            ids.bobId,
            ids.charlieId,
            ids.dianaId,
            ids.eveId,
          ].toSorted(),
        );
      });

      it("reachable respects maxHops", async () => {
        const store = context.getStore();
        const reached = await store.algorithms.reachable(ids.aliceId, {
          edges: ["knows"],
          maxHops: 1,
        });
        const reachedIds = reached.map((r) => r.id).toSorted();
        expect(reachedIds).toEqual(
          [ids.aliceId, ids.bobId, ids.charlieId].toSorted(),
        );
      });

      it("canReach returns true for a reachable target", async () => {
        const store = context.getStore();
        const reaches = await store.algorithms.canReach(
          ids.aliceId,
          ids.eveId,
          { edges: ["knows"] },
        );
        expect(reaches).toBe(true);
      });

      it("canReach returns false when no path exists", async () => {
        const store = context.getStore();
        const reaches = await store.algorithms.canReach(
          ids.eveId,
          ids.aliceId,
          { edges: ["knows"] },
        );
        expect(reaches).toBe(false);
      });

      it("neighbors returns the 1-hop neighborhood, source excluded", async () => {
        const store = context.getStore();
        const neighbors = await store.algorithms.neighbors(ids.aliceId, {
          edges: ["knows"],
        });
        const neighborIds = neighbors.map((n) => n.id).toSorted();
        expect(neighborIds).toEqual([ids.bobId, ids.charlieId].toSorted());
      });

      it("degree counts outgoing edges", async () => {
        const store = context.getStore();
        const degree = await store.algorithms.degree(ids.aliceId, {
          edges: ["knows"],
          direction: "out",
        });
        expect(degree).toBe(2);
      });

      it("degree counts edges in both directions (undirected)", async () => {
        const store = context.getStore();
        const degree = await store.algorithms.degree(ids.bobId, {
          edges: ["knows"],
          direction: "both",
        });
        // Alice→Bob (incoming), Bob→Charlie (outgoing)
        expect(degree).toBe(2);
      });
    });

    describe("weightedShortestPath", () => {
      it("finds the minimum-weight path, not the minimum-hop path", async () => {
        const store = context.getStore();
        const ids = await seedWeightedTriangle(store);

        const weighted = await store.algorithms.weightedShortestPath(
          ids.anna,
          ids.clara,
          { edges: ["knows"], weightProperty: "weight" },
        );
        expect(weighted?.totalWeight).toBe(2);
        expect(weighted?.depth).toBe(2);
        expect(weighted?.nodes.map((node) => node.id)).toEqual([
          ids.anna.id,
          ids.bruno.id,
          ids.clara.id,
        ]);

        const unweighted = await store.algorithms.shortestPath(
          ids.anna,
          ids.clara,
          { edges: ["knows"] },
        );
        expect(unweighted?.depth).toBe(1);
      });

      it("traverses undirected with direction 'both'", async () => {
        const store = context.getStore();
        const ids = await seedWeightedTriangle(store);

        const path = await store.algorithms.weightedShortestPath(
          ids.clara,
          ids.anna,
          { edges: ["knows"], weightProperty: "weight", direction: "both" },
        );
        expect(path?.totalWeight).toBe(2);
        expect(path?.nodes.map((node) => node.id)).toEqual([
          ids.clara.id,
          ids.bruno.id,
          ids.anna.id,
        ]);
      });

      it("fails fast on missing weights unless defaultWeight is provided", async () => {
        const store = context.getStore();
        const ids = await seedWeightedTriangle(store);
        const dora = await store.nodes.Person.create({ name: "Dora" });
        await store.edges.knows.create(ids.clara, dora, {});

        await expect(
          store.algorithms.weightedShortestPath(ids.anna, dora.id, {
            edges: ["knows"],
            weightProperty: "weight",
          }),
        ).rejects.toMatchObject({
          name: "InvalidEdgeWeightError",
          details: { reason: "missing", property: "weight" },
        });

        const withDefault = await store.algorithms.weightedShortestPath(
          ids.anna,
          dora.id,
          { edges: ["knows"], weightProperty: "weight", defaultWeight: 10 },
        );
        expect(withDefault?.totalWeight).toBe(12);
      });

      it("rejects a non-numeric weight property identically on both backends", async () => {
        const store = context.getStore();
        const anna = await store.nodes.Person.create({ name: "TextAnna" });
        const bruno = await store.nodes.Person.create({ name: "TextBruno" });
        await store.edges.knows.create(anna, bruno, { since: "2020" });

        await expect(
          store.algorithms.weightedShortestPath(anna, bruno, {
            edges: ["knows"],
            weightProperty: "since",
          }),
        ).rejects.toMatchObject({
          name: "InvalidEdgeWeightError",
          details: { reason: "non_numeric", value: "2020" },
        });
      });

      it('classifies the JSON string "null" as non-numeric, not missing', async () => {
        // Regression: PostgreSQL's text-comparison null check cannot tell a
        // JSON string "null" from a JSON null; the type-based audit must.
        const store = context.getStore();
        const anna = await store.nodes.Person.create({ name: "StrNullAnna" });
        const bruno = await store.nodes.Person.create({ name: "StrNullBruno" });
        await store.edges.knows.create(anna, bruno, { since: "null" });

        await expect(
          store.algorithms.weightedShortestPath(anna, bruno, {
            edges: ["knows"],
            weightProperty: "since",
            defaultWeight: 1,
          }),
        ).rejects.toMatchObject({
          name: "InvalidEdgeWeightError",
          details: { reason: "non_numeric", value: "null" },
        });
      });

      it("treats a JSON null weight as missing on both backends", async () => {
        const store = context.getStore();
        const anna = await store.nodes.Person.create({ name: "NullAnna" });
        const bruno = await store.nodes.Person.create({ name: "NullBruno" });
        // eslint-disable-next-line unicorn/no-null -- the JSON null value is the case under test
        await store.edges.knows.create(anna, bruno, { weight: null });

        await expect(
          store.algorithms.weightedShortestPath(anna, bruno, {
            edges: ["knows"],
            weightProperty: "weight",
          }),
        ).rejects.toMatchObject({
          name: "InvalidEdgeWeightError",
          details: { reason: "missing", property: "weight" },
        });

        const withDefault = await store.algorithms.weightedShortestPath(
          anna,
          bruno,
          { edges: ["knows"], weightProperty: "weight", defaultWeight: 4 },
        );
        expect(withDefault?.totalWeight).toBe(4);
      });

      it("accumulates fractional weights identically on both backends", async () => {
        const store = context.getStore();
        const anna = await store.nodes.Person.create({ name: "FracAnna" });
        const bruno = await store.nodes.Person.create({ name: "FracBruno" });
        const clara = await store.nodes.Person.create({ name: "FracClara" });
        await store.edges.knows.create(anna, bruno, { weight: 0.1 });
        await store.edges.knows.create(bruno, clara, { weight: 0.2 });

        const path = await store.algorithms.weightedShortestPath(anna, clara, {
          edges: ["knows"],
          weightProperty: "weight",
        });
        // Both backends must do IEEE 754 double arithmetic — a decimal
        // NUMERIC accumulation would yield exactly 0.3 and diverge.
        expect(path?.totalWeight).toBe(0.1 + 0.2);
      });

      it("reads the weight under property names that carry path or quoting characters", async () => {
        for (const weightProperty of PATH_LIKE_WEIGHT_PROPERTIES) {
          const store = await seedPathLikeWeightGraph(context, weightProperty);

          await expect(
            store.algorithms.weightedShortestPath("pl-a", "pl-c", {
              edges: ["pathLikeRoute"],
              weightProperty,
            }),
            `weightProperty ${weightProperty}`,
          ).rejects.toMatchObject({
            name: "InvalidEdgeWeightError",
            details: { reason: "missing", property: weightProperty },
          });

          const path = await store.algorithms.weightedShortestPath(
            "pl-a",
            "pl-c",
            { edges: ["pathLikeRoute"], weightProperty, defaultWeight: 1 },
          );
          expect(path?.totalWeight, `weightProperty ${weightProperty}`).toBe(2);
          expect(path?.nodes.map((node) => node.id)).toEqual([
            "pl-a",
            "pl-b",
            "pl-c",
          ]);
        }
      });

      it("honors the temporal coordinate, including through a pinned StoreView", async () => {
        const store = context.getStore();
        const { PAST, BEFORE, EDGE_ENDED } = TEMPORAL_ANCHORS;
        const anna = await store.nodes.Person.create(
          { name: "TemporalAnna" },
          { validFrom: PAST },
        );
        const bruno = await store.nodes.Person.create(
          { name: "TemporalBruno" },
          { validFrom: PAST },
        );
        // A cheap edge that ended, and a pricier one still valid.
        await store.edges.knows.create(
          anna,
          bruno,
          { weight: 1 },
          { validFrom: PAST, validTo: EDGE_ENDED },
        );
        await store.edges.knows.create(
          anna,
          bruno,
          { weight: 8 },
          { validFrom: PAST },
        );

        const current = await store.algorithms.weightedShortestPath(
          anna,
          bruno,
          { edges: ["knows"], weightProperty: "weight" },
        );
        expect(current?.totalWeight).toBe(8);

        const pinned = await store
          .asOf(BEFORE)
          .algorithms.weightedShortestPath(anna, bruno, {
            edges: ["knows"],
            weightProperty: "weight",
          });
        expect(pinned?.totalWeight).toBe(1);
      });
    });

    describe("weaklyConnectedComponents", () => {
      it("returns deterministic memberships, sizes, isolated nodes, and cross-kind identities", async () => {
        const store = context.getStore();
        const [alpha, beta, gamma, company, isolated] = await Promise.all([
          store.nodes.Person.create({ name: "WCC alpha" }, { id: "wcc-A" }),
          store.nodes.Person.create({ name: "WCC beta" }, { id: "wcc-b" }),
          store.nodes.Person.create({ name: "WCC gamma" }, { id: "wcc-c" }),
          store.nodes.Company.create({ name: "WCC company" }, { id: "wcc-b" }),
          store.nodes.Person.create({ name: "WCC isolated" }, { id: "wcc-z" }),
        ]);
        await Promise.all([
          // Reverse the intuitive order to pin weak/undirected semantics.
          store.edges.knows.create(beta, alpha, {}),
          store.edges.knows.create(beta, alpha, {}),
          store.edges.knows.create(gamma, beta, {}),
          store.edges.knows.create(gamma, gamma, {}),
          store.edges.worksAt.create(gamma, company, { role: "Founder" }),
        ]);

        const memberships = await store.algorithms.weaklyConnectedComponents({
          edges: ["knows", "worksAt"],
        });

        expect(memberships).toEqual([
          {
            id: "wcc-A",
            kind: "Person",
            componentId: "wcc-A",
            componentKind: "Person",
            size: 4,
          },
          {
            id: "wcc-b",
            kind: "Company",
            componentId: "wcc-A",
            componentKind: "Person",
            size: 4,
          },
          {
            id: "wcc-b",
            kind: "Person",
            componentId: "wcc-A",
            componentKind: "Person",
            size: 4,
          },
          {
            id: "wcc-c",
            kind: "Person",
            componentId: "wcc-A",
            componentKind: "Person",
            size: 4,
          },
          {
            id: isolated.id,
            kind: "Person",
            componentId: isolated.id,
            componentKind: "Person",
            size: 1,
          },
        ]);

        const personMemberships =
          await store.algorithms.weaklyConnectedComponents({
            edges: ["knows", "worksAt"],
            nodeKinds: ["Person"],
          });
        expect(personMemberships).toEqual([
          {
            id: "wcc-A",
            kind: "Person",
            componentId: "wcc-A",
            componentKind: "Person",
            size: 3,
          },
          {
            id: "wcc-b",
            kind: "Person",
            componentId: "wcc-A",
            componentKind: "Person",
            size: 3,
          },
          {
            id: "wcc-c",
            kind: "Person",
            componentId: "wcc-A",
            componentKind: "Person",
            size: 3,
          },
          {
            id: isolated.id,
            kind: "Person",
            componentId: isolated.id,
            componentKind: "Person",
            size: 1,
          },
        ]);
      });

      it("chooses exact binary representatives across ids and kinds", async () => {
        const store = context.getStore();
        const [upper, lower, bmp, astral, person, company] = await Promise.all([
          store.nodes.Person.create(
            { name: "Uppercase representative" },
            { id: "wcc-collation-A" },
          ),
          store.nodes.Person.create(
            { name: "Lowercase member" },
            { id: "wcc-collation-a" },
          ),
          store.nodes.Person.create(
            { name: "BMP representative" },
            { id: "wcc-collation-\uE000" },
          ),
          store.nodes.Person.create(
            { name: "Astral member" },
            { id: "wcc-collation-\u{10000}" },
          ),
          store.nodes.Person.create(
            { name: "Kind tie person" },
            { id: "wcc-collation-shared" },
          ),
          store.nodes.Company.create(
            { name: "Kind tie company" },
            { id: "wcc-collation-shared" },
          ),
        ]);
        await Promise.all([
          store.edges.knows.create(upper, lower, {}),
          store.edges.knows.create(bmp, astral, {}),
          store.edges.worksAt.create(person, company, { role: "Member" }),
        ]);

        const allMemberships = await store.algorithms.weaklyConnectedComponents(
          {
            edges: ["knows", "worksAt"],
          },
        );
        const memberships = allMemberships.filter((membership) =>
          membership.id.startsWith("wcc-collation-"),
        );

        expect(memberships).toEqual([
          {
            id: upper.id,
            kind: "Person",
            componentId: upper.id,
            componentKind: "Person",
            size: 2,
          },
          {
            id: lower.id,
            kind: "Person",
            componentId: upper.id,
            componentKind: "Person",
            size: 2,
          },
          {
            id: company.id,
            kind: "Company",
            componentId: company.id,
            componentKind: "Company",
            size: 2,
          },
          {
            id: person.id,
            kind: "Person",
            componentId: company.id,
            componentKind: "Company",
            size: 2,
          },
          {
            id: bmp.id,
            kind: "Person",
            componentId: bmp.id,
            componentKind: "Person",
            size: 2,
          },
          {
            id: astral.id,
            kind: "Person",
            componentId: bmp.id,
            componentKind: "Person",
            size: 2,
          },
        ]);
      });

      it("filters whole components at inclusive size boundaries", async () => {
        const store = context.getStore();
        const [largeA, largeB, largeC, pairA, pairB, singleton] =
          await Promise.all([
            store.nodes.Person.create(
              { name: "Large component A" },
              { id: "wcc-size-a" },
            ),
            store.nodes.Person.create(
              { name: "Large component B" },
              { id: "wcc-size-b" },
            ),
            store.nodes.Person.create(
              { name: "Large component C" },
              { id: "wcc-size-c" },
            ),
            store.nodes.Person.create(
              { name: "Pair component A" },
              { id: "wcc-size-d" },
            ),
            store.nodes.Person.create(
              { name: "Pair component B" },
              { id: "wcc-size-e" },
            ),
            store.nodes.Person.create(
              { name: "Singleton component" },
              { id: "wcc-size-f" },
            ),
          ]);
        await Promise.all([
          store.edges.knows.create(largeA, largeB, {}),
          store.edges.knows.create(largeB, largeC, {}),
          store.edges.knows.create(pairA, pairB, {}),
        ]);

        const filtered = await store.algorithms.weaklyConnectedComponents({
          edges: ["knows"],
          nodeKinds: ["Person"],
          minComponentSize: 2,
        });
        expect(filtered.map((row) => [row.id, row.size])).toEqual([
          ["wcc-size-a", 3],
          ["wcc-size-b", 3],
          ["wcc-size-c", 3],
          ["wcc-size-d", 2],
          ["wcc-size-e", 2],
        ]);

        const unbounded = await store.algorithms.weaklyConnectedComponents({
          edges: ["knows"],
          nodeKinds: ["Person"],
        });
        expect(unbounded.at(-1)).toEqual({
          id: singleton.id,
          kind: "Person",
          componentId: singleton.id,
          componentKind: "Person",
          size: 1,
        });
        await expect(
          store.algorithms.weaklyConnectedComponents({
            edges: ["knows"],
            nodeKinds: ["Person"],
            minComponentSize: 1,
          }),
        ).resolves.toEqual(unbounded);
        await expect(
          store.algorithms.weaklyConnectedComponents({
            edges: ["knows"],
            nodeKinds: ["Person"],
            minComponentSize: Number.MAX_SAFE_INTEGER,
          }),
        ).resolves.toEqual([]);
      });

      it("preserves synchronous convergence across edge-kind chunks", async () => {
        const store = context.getStore();
        const [alpha, beta, gamma] = await Promise.all([
          store.nodes.Person.create(
            { name: "Chunk alpha" },
            { id: "wcc-chunk-a" },
          ),
          store.nodes.Person.create(
            { name: "Chunk beta" },
            { id: "wcc-chunk-b" },
          ),
          store.nodes.Company.create(
            { name: "Chunk gamma" },
            { id: "wcc-chunk-c" },
          ),
        ]);
        await store.edges.knows.create(alpha, beta, {});
        await store.edges.worksAt.create(beta, gamma, { role: "Member" });

        const constrainedStore = createStore(
          integrationTestGraph,
          withBindLimit(store.backend, 28),
        );
        const limitedOptions = {
          edges: ["knows", "worksAt"],
          nodeKinds: ["Person", "Company"],
          maxIterations: 2,
        } as const;
        await expect(
          store.algorithms.weaklyConnectedComponents(limitedOptions),
        ).rejects.toMatchObject({
          code: "GRAPH_ALGORITHM_CONVERGENCE_ERROR",
          details: {
            algorithm: "weaklyConnectedComponents",
            maxIterations: 2,
          },
        });
        await expect(
          constrainedStore.algorithms.weaklyConnectedComponents(limitedOptions),
        ).rejects.toMatchObject({
          code: "GRAPH_ALGORITHM_CONVERGENCE_ERROR",
          details: {
            algorithm: "weaklyConnectedComponents",
            maxIterations: 2,
          },
        });

        const convergingOptions = { ...limitedOptions, maxIterations: 3 };
        const expected = [
          {
            id: alpha.id,
            kind: "Person",
            componentId: alpha.id,
            componentKind: "Person",
            size: 3,
          },
          {
            id: beta.id,
            kind: "Person",
            componentId: alpha.id,
            componentKind: "Person",
            size: 3,
          },
          {
            id: gamma.id,
            kind: "Company",
            componentId: alpha.id,
            componentKind: "Person",
            size: 3,
          },
        ];
        await expect(
          store.algorithms.weaklyConnectedComponents(convergingOptions),
        ).resolves.toEqual(expected);
        await expect(
          constrainedStore.algorithms.weaklyConnectedComponents(
            convergingOptions,
          ),
        ).resolves.toEqual(expected);
      });

      it("returns an empty induced subgraph for an empty node-kind scope", async () => {
        const store = context.getStore();
        await store.nodes.Person.create(
          { name: "Outside empty WCC scope" },
          { id: "empty-scope" },
        );

        await expect(
          store.algorithms.weaklyConnectedComponents({
            edges: ["knows"],
            nodeKinds: [],
          }),
        ).resolves.toEqual([]);
      });

      it("honors an explicit workingMemory budget for iterative rounds", async () => {
        // PostgreSQL applies the value as a transaction-scoped work_mem via
        // set_config(..., is_local => true); SQLite validates and ignores it.
        // Results must be identical on both backends either way.
        const store = context.getStore();
        const [left, right] = await Promise.all([
          store.nodes.Person.create({ name: "Memory left" }, { id: "mem-a" }),
          store.nodes.Person.create({ name: "Memory right" }, { id: "mem-b" }),
        ]);
        await store.edges.knows.create(left, right, {});

        const memberships = await store.algorithms.weaklyConnectedComponents({
          edges: ["knows"],
          workingMemory: "32MB",
        });
        const byId = new Map(memberships.map((row) => [row.id, row]));
        expect(byId.get("mem-a")?.componentId).toBe("mem-a");
        expect(byId.get("mem-b")?.componentId).toBe("mem-a");

        const reached = await store.algorithms.reachable("mem-a", {
          edges: ["knows"],
          workingMemory: "32MB",
        });
        expect(reached.map((row) => row.id)).toContain("mem-b");
      });

      it("throws instead of returning partial labels at the iteration limit", async () => {
        const store = context.getStore();
        const [alpha, beta, gamma] = await Promise.all([
          store.nodes.Person.create({ name: "Limit alpha" }, { id: "limit-a" }),
          store.nodes.Person.create({ name: "Limit beta" }, { id: "limit-b" }),
          store.nodes.Person.create({ name: "Limit gamma" }, { id: "limit-c" }),
        ]);
        await Promise.all([
          store.edges.knows.create(alpha, beta, {}),
          store.edges.knows.create(beta, gamma, {}),
        ]);

        await expect(
          store.algorithms.weaklyConnectedComponents({
            edges: ["knows"],
            maxIterations: 1,
          }),
        ).rejects.toBeInstanceOf(GraphAlgorithmConvergenceError);
      });
    });

    describe("labelPropagation", () => {
      it("is exact, synchronous, and independent of edge-kind chunking", async () => {
        const store = context.getStore();
        const [alpha, beta, company, delta, echo, foxtrot, isolated] =
          await Promise.all([
            store.nodes.Person.create(
              { name: "Label alpha" },
              { id: "label-a" },
            ),
            store.nodes.Person.create(
              { name: "Label beta" },
              { id: "label-b" },
            ),
            store.nodes.Company.create(
              { name: "Label company" },
              { id: "label-c" },
            ),
            store.nodes.Person.create(
              { name: "Label delta" },
              { id: "label-d" },
            ),
            store.nodes.Person.create(
              { name: "Label echo" },
              { id: "label-e" },
            ),
            store.nodes.Person.create(
              { name: "Label foxtrot" },
              { id: "label-f" },
            ),
            store.nodes.Person.create(
              { name: "Label isolated" },
              { id: "label-z" },
            ),
          ]);
        await Promise.all([
          store.edges.knows.create(alpha, beta, {}),
          store.edges.worksAt.create(beta, company, { role: "Member" }),
          store.edges.worksAt.create(alpha, company, { role: "Member" }),
          store.edges.knows.create(delta, echo, {}),
          store.edges.knows.create(echo, foxtrot, {}),
          store.edges.knows.create(foxtrot, delta, {}),
          // A duplicate and a self-loop must not multiply neighbor votes.
          store.edges.knows.create(alpha, beta, {}),
          store.edges.knows.create(alpha, alpha, {}),
        ]);
        const limitedOptions = {
          edges: ["knows", "worksAt"],
          nodeKinds: ["Person", "Company"],
          maxIterations: 2,
        } as const;
        const constrainedStore = createStore(
          integrationTestGraph,
          withBindLimit(store.backend, 28),
        );

        for (const algorithmStore of [store, constrainedStore]) {
          await expect(
            algorithmStore.algorithms.labelPropagation(limitedOptions),
          ).rejects.toMatchObject({
            code: "GRAPH_ALGORITHM_CONVERGENCE_ERROR",
            details: { algorithm: "labelPropagation", maxIterations: 2 },
          });
        }

        const expected = [
          {
            id: alpha.id,
            kind: "Person",
            labelId: alpha.id,
            labelKind: "Person",
          },
          {
            id: beta.id,
            kind: "Person",
            labelId: alpha.id,
            labelKind: "Person",
          },
          {
            id: company.id,
            kind: "Company",
            labelId: alpha.id,
            labelKind: "Person",
          },
          {
            id: delta.id,
            kind: "Person",
            labelId: delta.id,
            labelKind: "Person",
          },
          {
            id: echo.id,
            kind: "Person",
            labelId: delta.id,
            labelKind: "Person",
          },
          {
            id: foxtrot.id,
            kind: "Person",
            labelId: delta.id,
            labelKind: "Person",
          },
          {
            id: isolated.id,
            kind: "Person",
            labelId: isolated.id,
            labelKind: "Person",
          },
        ];
        const convergingOptions = { ...limitedOptions, maxIterations: 3 };
        await expect(
          store.algorithms.labelPropagation(convergingOptions),
        ).resolves.toEqual(expected);
        await expect(
          constrainedStore.algorithms.labelPropagation(convergingOptions),
        ).resolves.toEqual(expected);
      });

      it("uses binary full-node-identity ordering for label ties", async () => {
        const store = context.getStore();
        const [
          upper,
          lower,
          upperTail,
          bmp,
          astral,
          astralTail,
          person,
          company,
          kindTail,
        ] = await Promise.all([
          store.nodes.Person.create({ name: "Upper" }, { id: "label-case-A" }),
          store.nodes.Person.create({ name: "Lower" }, { id: "label-case-a" }),
          store.nodes.Person.create(
            { name: "Case tail" },
            { id: "label-case-z" },
          ),
          store.nodes.Person.create(
            { name: "BMP" },
            { id: "label-unicode-\uE000" },
          ),
          store.nodes.Person.create(
            { name: "Astral" },
            { id: "label-unicode-\u{10000}" },
          ),
          store.nodes.Person.create(
            { name: "Astral tail" },
            { id: "label-unicode-\u{10000}x" },
          ),
          store.nodes.Person.create(
            { name: "Kind tie person" },
            { id: "label-kind-shared" },
          ),
          store.nodes.Company.create(
            { name: "Kind tie company" },
            { id: "label-kind-shared" },
          ),
          store.nodes.Person.create(
            { name: "Kind tie tail" },
            { id: "label-kind-z" },
          ),
        ]);
        await Promise.all([
          store.edges.knows.create(upper, lower, {}),
          store.edges.knows.create(lower, upperTail, {}),
          store.edges.knows.create(upperTail, upper, {}),
          store.edges.knows.create(bmp, astral, {}),
          store.edges.knows.create(astral, astralTail, {}),
          store.edges.knows.create(astralTail, bmp, {}),
          store.edges.worksAt.create(person, company, { role: "Member" }),
          store.edges.knows.create(person, kindTail, {}),
          store.edges.worksAt.create(kindTail, company, { role: "Member" }),
        ]);

        const memberships = await store.algorithms.labelPropagation({
          edges: ["knows", "worksAt"],
          nodeKinds: ["Person", "Company"],
        });
        const byIdentity = new Map(
          memberships.map((row) => [`${row.kind}\u0000${row.id}`, row]),
        );
        const labelFor = (kind: string, id: string) =>
          byIdentity.get(`${kind}\u0000${id}`)?.labelId;
        expect(labelFor("Person", upper.id)).toBe(upper.id);
        expect(labelFor("Person", lower.id)).toBe(upper.id);
        expect(labelFor("Person", upperTail.id)).toBe(upper.id);
        expect(labelFor("Person", bmp.id)).toBe(bmp.id);
        expect(labelFor("Person", astral.id)).toBe(bmp.id);
        expect(labelFor("Person", astralTail.id)).toBe(bmp.id);
        for (const node of [person, company, kindTail]) {
          const membership = byIdentity.get(`${node.kind}\u0000${node.id}`);
          expect(membership?.labelId).toBe(company.id);
          expect(membership?.labelKind).toBe("Company");
        }
      });

      it("throws for the explicit two-node oscillation", async () => {
        const store = context.getStore();
        const [left, right] = await Promise.all([
          store.nodes.Person.create({ name: "Left" }, { id: "oscillate-a" }),
          store.nodes.Person.create({ name: "Right" }, { id: "oscillate-b" }),
        ]);
        await store.edges.knows.create(left, right, {});

        await expect(
          store.algorithms.labelPropagation({
            edges: ["knows"],
            nodeKinds: ["Person"],
            maxIterations: 4,
          }),
        ).rejects.toBeInstanceOf(GraphAlgorithmConvergenceError);

        // The fixed-round contract is parity-exact on both backends: a dyad
        // holds its initial labels after even round counts and the swapped
        // labels after odd round counts.
        for (const [maxIterations, expectedLeft, expectedRight] of [
          [4, left.id, right.id],
          [5, right.id, left.id],
        ] as const) {
          const memberships = await store.algorithms.labelPropagation({
            edges: ["knows"],
            nodeKinds: ["Person"],
            maxIterations,
            onMaxIterations: "return",
          });
          const labelOf = (id: string) =>
            memberships.find((row) => row.id === id)?.labelId;
          expect(labelOf(left.id)).toBe(expectedLeft);
          expect(labelOf(right.id)).toBe(expectedRight);
        }
      });
    });

    describe("PageRank", () => {
      it("matches analytic global and personalized scores", async () => {
        const store = context.getStore();
        const [alpha, beta, gamma] = await Promise.all([
          store.nodes.Person.create({ name: "Rank alpha" }, { id: "rank-a" }),
          store.nodes.Person.create({ name: "Rank beta" }, { id: "rank-b" }),
          store.nodes.Person.create({ name: "Rank gamma" }, { id: "rank-c" }),
        ]);
        await Promise.all([
          store.edges.knows.create(alpha, beta, {}),
          store.edges.knows.create(beta, gamma, {}),
          store.edges.knows.create(gamma, alpha, {}),
        ]);

        const globalScores = await store.algorithms.pageRank({
          edges: ["knows"],
          nodeKinds: ["Person"],
          tolerance: 1e-12,
        });
        expect(globalScores.map((row) => row.id)).toEqual([
          "rank-a",
          "rank-b",
          "rank-c",
        ]);
        for (const row of globalScores) {
          expect(row.score).toBeCloseTo(1 / 3, 12);
        }

        const personalizedScores = await store.algorithms.personalizedPageRank({
          edges: ["knows"],
          nodeKinds: ["Person"],
          seeds: [{ id: alpha.id, kind: "Person" }],
          tolerance: 1e-12,
          maxIterations: 200,
        });
        const byId = new Map(
          personalizedScores.map((row) => [row.id, row.score]),
        );
        const normalization = 1 + 0.85 + 0.85 ** 2;
        expect(byId.get(alpha.id)).toBeCloseTo(1 / normalization, 10);
        expect(byId.get(beta.id)).toBeCloseTo(0.85 / normalization, 10);
        expect(byId.get(gamma.id)).toBeCloseTo(0.85 ** 2 / normalization, 10);
      });

      it("applies topK after deterministic tie ordering", async () => {
        const store = context.getStore();
        const [alpha, beta] = await Promise.all([
          store.nodes.Person.create(
            { name: "Rank tie alpha" },
            { id: "rank-tie-a" },
          ),
          store.nodes.Person.create(
            { name: "Rank tie beta" },
            { id: "rank-tie-b" },
          ),
          store.nodes.Person.create(
            { name: "Rank tie gamma" },
            { id: "rank-tie-c" },
          ),
        ]);

        const unbounded = await store.algorithms.pageRank({
          edges: ["knows"],
          nodeKinds: ["Person"],
          dampingFactor: 0,
        });
        await expect(
          store.algorithms.pageRank({
            edges: ["knows"],
            nodeKinds: ["Person"],
            dampingFactor: 0,
            topK: Number.MAX_SAFE_INTEGER,
          }),
        ).resolves.toEqual(unbounded);
        const topTwo = await store.algorithms.pageRank({
          edges: ["knows"],
          nodeKinds: ["Person"],
          dampingFactor: 0,
          topK: 2,
        });
        expect(topTwo).toEqual(unbounded.slice(0, 2));
        expect(topTwo.map((row) => row.id)).toEqual([
          "rank-tie-a",
          "rank-tie-b",
        ]);

        const personalized = await store.algorithms.personalizedPageRank({
          edges: ["knows"],
          nodeKinds: ["Person"],
          dampingFactor: 0,
          seeds: [
            { id: alpha.id, kind: "Person" },
            { id: beta.id, kind: "Person" },
          ],
          topK: 1,
        });
        expect(personalized).toEqual([
          { id: alpha.id, kind: "Person", score: 0.5 },
        ]);
      });

      it("rejects invalid bounded-result options with typed errors", async () => {
        const store = context.getStore();
        const invalidBounds = [
          0,
          -1,
          1.5,
          Number.NaN,
          Number.POSITIVE_INFINITY,
          Number.MAX_SAFE_INTEGER + 1,
        ];

        for (const topK of invalidBounds) {
          await expect(
            store.algorithms.pageRank({ edges: ["knows"], topK }),
          ).rejects.toMatchObject({
            code: "CONFIGURATION_ERROR",
            details: { topK },
          });
          await expect(
            store.algorithms.personalizedPageRank({
              edges: ["knows"],
              seeds: [{ id: "unused", kind: "Person" }],
              topK,
            }),
          ).rejects.toMatchObject({
            code: "CONFIGURATION_ERROR",
            details: { topK },
          });
        }
        for (const minComponentSize of invalidBounds) {
          await expect(
            store.algorithms.weaklyConnectedComponents({
              edges: ["knows"],
              minComponentSize,
            }),
          ).rejects.toMatchObject({
            code: "CONFIGURATION_ERROR",
            details: { minComponentSize },
          });
        }
      });

      it("preserves physical-edge and self-loop weights across chunking", async () => {
        const store = context.getStore();
        const [alpha, beta, company] = await Promise.all([
          store.nodes.Person.create({ name: "Rank alpha" }, { id: "rank-a" }),
          store.nodes.Person.create({ name: "Rank beta" }, { id: "rank-b" }),
          store.nodes.Company.create(
            { name: "Rank company" },
            { id: "rank-c" },
          ),
        ]);
        await Promise.all([
          store.edges.knows.create(alpha, alpha, {}),
          store.edges.knows.create(alpha, beta, {}),
          store.edges.knows.create(alpha, beta, {}),
          store.edges.worksAt.create(beta, company, { role: "Member" }),
        ]);
        const options = {
          edges: ["knows", "worksAt"],
          nodeKinds: ["Person", "Company"],
          direction: "both",
          tolerance: 1e-12,
        } as const;

        const expected = await store.algorithms.pageRank(options);
        await expect(store.algorithms.pageRank(options)).resolves.toEqual(
          expected,
        );
        const constrainedStore = createStore(
          integrationTestGraph,
          withBindLimit(store.backend, 28),
        );
        const constrained = await constrainedStore.algorithms.pageRank(options);

        expect(constrained.map((row) => `${row.kind}\u0000${row.id}`)).toEqual(
          expected.map((row) => `${row.kind}\u0000${row.id}`),
        );
        for (const expectedRow of expected) {
          const actual = constrained.find(
            (row) => row.id === expectedRow.id && row.kind === expectedRow.kind,
          );
          expect(actual?.score).toBeCloseTo(expectedRow.score, 12);
        }
        expect(
          expected.reduce((total, row) => total + row.score, 0),
        ).toBeCloseTo(1, 10);
        const byId = new Map(expected.map((row) => [row.id, row.score]));
        expect(byId.get(alpha.id)).toBeCloseTo(0.405344795365352, 10);
        expect(byId.get(beta.id)).toBeCloseTo(0.4244066529620634, 10);
        expect(byId.get(company.id)).toBeCloseTo(0.17024855167258443, 10);
      });

      it("chunks large personalization vectors within the bind budget", async () => {
        const store = context.getStore();
        const people = await store.nodes.Person.bulkCreate(
          Array.from({ length: 12 }, (_, index) => ({
            id: `rank-seed-${String(index).padStart(2, "0")}`,
            props: { name: `Rank seed ${index}` },
          })),
        );
        const seeds = people.map((person, index) => ({
          id: person.id,
          kind: "Person" as const,
          weight: index + 1,
        }));
        const constrainedStore = createStore(
          integrationTestGraph,
          withBindLimit(store.backend, 28),
        );

        const scores = await constrainedStore.algorithms.personalizedPageRank({
          edges: ["knows"],
          nodeKinds: ["Person"],
          dampingFactor: 0,
          seeds,
        });

        expect(scores).toHaveLength(12);
        expect(scores.reduce((total, row) => total + row.score, 0)).toBeCloseTo(
          1,
          12,
        );
        expect(scores[0]?.id).toBe("rank-seed-11");
        expect(scores.at(-1)?.id).toBe("rank-seed-00");
      });

      it("qualifies personalization by full node identity", async () => {
        const store = context.getStore();
        const [person, company] = await Promise.all([
          store.nodes.Person.create(
            { name: "Rank person" },
            { id: "rank-shared" },
          ),
          store.nodes.Company.create(
            { name: "Rank company" },
            { id: "rank-shared" },
          ),
        ]);
        await store.edges.worksAt.create(person, company, { role: "Member" });

        const scores = await store.algorithms.personalizedPageRank({
          edges: ["worksAt"],
          nodeKinds: ["Person", "Company"],
          direction: "both",
          dampingFactor: 0,
          seeds: [{ id: "rank-shared", kind: "Company" }],
        });

        expect(scores).toEqual([
          { id: "rank-shared", kind: "Company", score: 1 },
          { id: "rank-shared", kind: "Person", score: 0 },
        ]);
      });

      it("distributes rank in proportion to edge weights", async () => {
        const store = context.getStore();
        await seedWeightedRankGraph(store);

        for (const direction of ["out", "both"] as const) {
          const weighted = await store.algorithms.pageRank({
            edges: ["knows"],
            nodeKinds: ["Person"],
            direction,
            weightProperty: "weight",
            tolerance: WEIGHTED_PAGE_RANK_TOLERANCE,
          });
          expectScoresToMatchReference(
            weighted,
            referencePageRank({
              nodes: WEIGHTED_RANK_NODES,
              edges: WEIGHTED_RANK_EDGES,
              direction,
            }),
          );
          expect(
            weighted.reduce((total, row) => total + row.score, 0),
          ).toBeCloseTo(1, WEIGHTED_PAGE_RANK_SCORE_DIGITS);

          // The same call without the option still walks every edge equally.
          const unweighted = await store.algorithms.pageRank({
            edges: ["knows"],
            nodeKinds: ["Person"],
            direction,
            tolerance: WEIGHTED_PAGE_RANK_TOLERANCE,
          });
          expectScoresToMatchReference(
            unweighted,
            referencePageRank({
              nodes: WEIGHTED_RANK_NODES,
              edges: WEIGHTED_RANK_EDGES.map((edge) => ({
                ...edge,
                weight: 1,
              })),
              direction,
            }),
          );
        }
      });

      it("treats zero total out-weight as a dangling node", async () => {
        const store = context.getStore();
        await seedWeightedRankGraph(store);

        const weighted = await store.algorithms.pageRank({
          edges: ["knows"],
          nodeKinds: ["Person"],
          weightProperty: "weight",
          tolerance: WEIGHTED_PAGE_RANK_TOLERANCE,
        });
        const byId = new Map(weighted.map((row) => [row.id, row.score]));

        // wr-d's only out-edge weighs zero and wr-a reaches it only through a
        // zero-weight edge, so wr-d and the edgeless wr-e both hold exactly
        // the teleport share and pass nothing along their edges.
        expect(byId.get("wr-d")).toBeCloseTo(
          requireDefined(byId.get("wr-e")),
          WEIGHTED_PAGE_RANK_SCORE_DIGITS,
        );
        const withoutZeroWeightEdges = referencePageRank({
          nodes: WEIGHTED_RANK_NODES,
          edges: WEIGHTED_RANK_EDGES.filter((edge) => edge.weight > 0),
        });
        expectScoresToMatchReference(weighted, withoutZeroWeightEdges);
      });

      it("refuses a missing edge weight unless defaultWeight supplies it", async () => {
        const store = context.getStore();
        await seedWeightedRankGraph(store);
        await createWeightedRankEdge(store, "wr-e", "wr-a", {});
        await createWeightedRankEdge(store, "wr-e", "wr-b", { weight: 1 });

        await expect(
          store.algorithms.pageRank({
            edges: ["knows"],
            nodeKinds: ["Person"],
            weightProperty: "weight",
          }),
        ).rejects.toMatchObject({
          name: "InvalidEdgeWeightError",
          details: { reason: "missing", property: "weight" },
        });

        const defaultWeight = 2;
        const withDefault = await store.algorithms.pageRank({
          edges: ["knows"],
          nodeKinds: ["Person"],
          weightProperty: "weight",
          defaultWeight,
          tolerance: WEIGHTED_PAGE_RANK_TOLERANCE,
        });
        expectScoresToMatchReference(
          withDefault,
          referencePageRank({
            nodes: WEIGHTED_RANK_NODES,
            edges: [
              ...WEIGHTED_RANK_EDGES,
              { from: "wr-e", to: "wr-a", weight: defaultWeight },
              { from: "wr-e", to: "wr-b", weight: 1 },
            ],
          }),
        );
      });

      it("combines weighted seeds with weighted edges", async () => {
        const store = context.getStore();
        await seedWeightedRankGraph(store);

        for (const direction of ["out", "both"] as const) {
          const personalized = await store.algorithms.personalizedPageRank({
            edges: ["knows"],
            nodeKinds: ["Person"],
            direction,
            weightProperty: "weight",
            seeds: [
              { id: "wr-a", kind: "Person", weight: 3 },
              { id: "wr-e", kind: "Person" },
            ],
            tolerance: WEIGHTED_PAGE_RANK_TOLERANCE,
          });
          expectScoresToMatchReference(
            personalized,
            referencePageRank({
              nodes: WEIGHTED_RANK_NODES,
              edges: WEIGHTED_RANK_EDGES,
              direction,
              seeds: new Map([
                ["wr-a", 3],
                ["wr-e", 1],
              ]),
            }),
          );
        }
      });

      it("refuses invalid edge weights and weight options before ranking", async () => {
        const store = context.getStore();
        await seedWeightedRankGraph(store);
        await createWeightedRankEdge(store, "wr-e", "wr-a", {
          weight: -1,
          since: "2020",
        });
        const seeds = [{ id: "wr-a", kind: "Person" }] as const;
        const base = { edges: ["knows"], nodeKinds: ["Person"] } as const;
        const algorithms = [
          {
            name: "pageRank",
            run: (
              weights: Readonly<{
                weightProperty?: string;
                defaultWeight?: number;
              }>,
            ) => store.algorithms.pageRank({ ...base, ...weights }),
          },
          {
            name: "personalizedPageRank",
            run: (
              weights: Readonly<{
                weightProperty?: string;
                defaultWeight?: number;
              }>,
            ) =>
              store.algorithms.personalizedPageRank({
                ...base,
                ...weights,
                seeds,
              }),
          },
        ];

        for (const algorithm of algorithms) {
          await expect(
            algorithm.run({ weightProperty: "weight" }),
          ).rejects.toMatchObject({
            name: "InvalidEdgeWeightError",
            details: { reason: "negative", property: "weight", value: "-1" },
          });
          await expect(
            algorithm.run({ weightProperty: "since", defaultWeight: 1 }),
          ).rejects.toMatchObject({
            name: "InvalidEdgeWeightError",
            details: { reason: "non_numeric", value: "2020" },
          });
          await expect(
            algorithm.run({ defaultWeight: 1 }),
          ).rejects.toMatchObject({
            code: "CONFIGURATION_ERROR",
            message: `${algorithm.name} defaultWeight requires weightProperty.`,
          });
          await expect(
            algorithm.run({ weightProperty: "" }),
          ).rejects.toMatchObject({
            code: "CONFIGURATION_ERROR",
            message: `${algorithm.name} weightProperty must be a non-empty string.`,
          });
          for (const defaultWeight of [-1, Number.NaN, Number.MAX_VALUE]) {
            await expect(
              algorithm.run({ weightProperty: "weight", defaultWeight }),
            ).rejects.toMatchObject({
              code: "CONFIGURATION_ERROR",
              details: { defaultWeight },
            });
          }
        }
      });

      it("sums integer-valued weights beyond the 64-bit integer range", async () => {
        // Each weight is stored as a JSON integer; their sum is not one.
        await expectWeightedRanksToMatchReference(
          context.getStore(),
          [
            { from: "ws-a", to: "ws-b", weight: 5e18 },
            { from: "ws-a", to: "ws-c", weight: 5e18 },
          ],
          "out",
        );
      });

      it("follows a lone edge with certainty however small its weight", async () => {
        await expectWeightedRanksToMatchReference(
          context.getStore(),
          [{ from: "ws-a", to: "ws-b", weight: Number.MIN_VALUE }],
          "out",
        );
      });

      it("keeps an undirected self-loop however small its weight", async () => {
        await expectWeightedRanksToMatchReference(
          context.getStore(),
          [{ from: "ws-a", to: "ws-a", weight: Number.MIN_VALUE }],
          "both",
        );
      });

      it("weighs an undirected self-loop once against its node's other edges", async () => {
        await expectWeightedRanksToMatchReference(
          context.getStore(),
          [
            { from: "ws-a", to: "ws-a", weight: 3 },
            { from: "ws-a", to: "ws-b", weight: 1 },
            { from: "ws-c", to: "ws-a", weight: 2 },
          ],
          "both",
        );
      });

      it("reads the weight under property names that carry path or quoting characters", async () => {
        for (const weightProperty of PATH_LIKE_WEIGHT_PROPERTIES) {
          const store = await seedPathLikeWeightGraph(context, weightProperty);
          const options = {
            edges: ["pathLikeRoute"],
            weightProperty,
            tolerance: WEIGHTED_PAGE_RANK_TOLERANCE,
          } as const;

          await expect(
            store.algorithms.pageRank(options),
            `weightProperty ${weightProperty}`,
          ).rejects.toMatchObject({
            name: "InvalidEdgeWeightError",
            details: { reason: "missing", property: weightProperty },
          });

          const defaultWeight = 3;
          const reference = {
            nodes: PATH_LIKE_STOPS,
            edges: [
              { from: "pl-a", to: "pl-c", weight: 5 },
              { from: "pl-a", to: "pl-b", weight: 1 },
              { from: "pl-b", to: "pl-c", weight: defaultWeight },
            ],
          };
          expectScoresToMatchReference(
            await store.algorithms.pageRank({ ...options, defaultWeight }),
            referencePageRank(reference),
          );
          expectScoresToMatchReference(
            await store.algorithms.personalizedPageRank({
              ...options,
              defaultWeight,
              seeds: [{ id: "pl-a", kind: "PathLikeStop" }],
            }),
            referencePageRank({
              ...reference,
              seeds: new Map([["pl-a", 1]]),
            }),
          );
        }
      });

      it("underflows a vanishing rank contribution as each engine does", async () => {
        // Each ratio is representable, but the rank that reaches wu-b through
        // one of them is too small to survive the next: the product falls
        // below the double range in the second round. No bound on a single
        // weight can prevent that, so the engines' own answers are declared:
        // SQLite rounds the product to zero, PostgreSQL raises it.
        const store = context.getStore();
        const nodes = ["wu-a", "wu-b", "wu-c", "wu-x", "wu-y"];
        const edges: readonly ReferenceEdge[] = [
          { from: "wu-a", to: "wu-b", weight: 1e-170 },
          { from: "wu-a", to: "wu-x", weight: 1 },
          { from: "wu-b", to: "wu-c", weight: 1e-170 },
          { from: "wu-b", to: "wu-y", weight: 1 },
        ];
        for (const id of nodes) {
          await store.nodes.Person.create({ name: `Underflow ${id}` }, { id });
        }
        for (const edge of edges) {
          await createWeightedRankEdge(store, edge.from, edge.to, {
            weight: edge.weight,
          });
        }
        const run = () =>
          store.algorithms.personalizedPageRank({
            edges: ["knows"],
            nodeKinds: ["Person"],
            weightProperty: "weight",
            seeds: [{ id: "wu-a", kind: "Person" }],
            tolerance: WEIGHTED_PAGE_RANK_TOLERANCE,
          });

        const outcome = await run().then(
          (scores) => ({
            vanishedScore: scores.find((row) => row.id === "wu-c")?.score,
          }),
          (error: unknown) => ({
            sqlState: (error as Readonly<{ cause?: { code?: string } }>).cause
              ?.code,
          }),
        );

        expect(outcome).toEqual(
          context.getBackend().dialect === "postgres" ?
            { sqlState: POSTGRES_NUMERIC_VALUE_OUT_OF_RANGE }
          : { vanishedScore: 0 },
        );
      });

      it("refuses a weightProperty that cannot be addressed as an object key", async () => {
        const store = context.getStore();
        const algorithms = {
          weightedShortestPath: (weightProperty: string) =>
            store.algorithms.weightedShortestPath("unused-a", "unused-b", {
              edges: ["knows"],
              weightProperty,
            }),
          pageRank: (weightProperty: string) =>
            store.algorithms.pageRank({ edges: ["knows"], weightProperty }),
          personalizedPageRank: (weightProperty: string) =>
            store.algorithms.personalizedPageRank({
              edges: ["knows"],
              weightProperty,
              seeds: [{ id: "unused-a", kind: "Person" }],
            }),
        };
        const refusals = [
          {
            weightProperty: "0",
            reason: "array_index",
            explanation:
              "an all-digit name is a JSON array index, not an object key, on some backends",
          },
          {
            weightProperty: "007",
            reason: "array_index",
            explanation:
              "an all-digit name is a JSON array index, not an object key, on some backends",
          },
          {
            weightProperty: 'a"b',
            reason: "double_quote",
            explanation:
              "a name containing a double quote is not found by the JSON path of some backends",
          },
          {
            weightProperty: "x\u0000y",
            reason: "nul_character",
            explanation:
              "a name containing a NUL character cannot be sent to every backend",
          },
          {
            weightProperty: "-",
            reason: "end_of_array",
            explanation:
              'the name "-" is the JSON Pointer end-of-array token and cannot be queried',
          },
        ];

        for (const [name, run] of Object.entries(algorithms)) {
          for (const refusal of refusals) {
            await expect(run(refusal.weightProperty)).rejects.toMatchObject({
              code: "CONFIGURATION_ERROR",
              message: `${name} weightProperty ${JSON.stringify(refusal.weightProperty)} cannot be read as an edge property: ${refusal.explanation}.`,
              details: {
                weightProperty: refusal.weightProperty,
                reason: refusal.reason,
              },
            });
          }
        }
      });

      it("audits only the edge weights visible at the temporal coordinate", async () => {
        const store = context.getStore();
        const { PAST, BEFORE, EDGE_ENDED } = TEMPORAL_ANCHORS;
        const [alpha, beta] = await Promise.all([
          store.nodes.Person.create(
            { name: "Audit temporal alpha" },
            { id: "wa-a", validFrom: PAST },
          ),
          store.nodes.Person.create(
            { name: "Audit temporal beta" },
            { id: "wa-b", validFrom: PAST },
          ),
        ]);
        await store.edges.knows.create(
          alpha,
          beta,
          { weight: 1 },
          { validFrom: PAST },
        );
        // An invalid weight that was only ever valid in the past.
        await store.edges.knows.create(
          alpha,
          beta,
          { weight: -1 },
          { validFrom: PAST, validTo: EDGE_ENDED },
        );
        const options = {
          edges: ["knows"],
          nodeKinds: ["Person"],
          weightProperty: "weight",
        } as const;
        const refusal = {
          name: "InvalidEdgeWeightError",
          details: { reason: "negative", property: "weight" },
        };

        await expect(store.algorithms.pageRank(options)).resolves.toHaveLength(
          2,
        );
        await expect(
          store.asOf(BEFORE).algorithms.pageRank(options),
        ).rejects.toMatchObject(refusal);
        await expect(
          store.algorithms.personalizedPageRank({
            ...options,
            seeds: [{ id: alpha.id, kind: "Person" }],
            temporalMode: "asOf",
            asOf: BEFORE,
          }),
        ).rejects.toMatchObject(refusal);
      });

      it("reads edge weights at the temporal coordinate, including through a pinned StoreView", async () => {
        const store = context.getStore();
        const { PAST, BEFORE, EDGE_ENDED } = TEMPORAL_ANCHORS;
        const nodes = ["wt-a", "wt-b", "wt-c"];
        for (const id of nodes) {
          await store.nodes.Person.create(
            { name: `Weighted temporal ${id}` },
            { id, validFrom: PAST },
          );
        }
        const [alpha, beta, gamma] = nodes.map((id) => ({
          kind: "Person" as const,
          id,
        }));
        // A heavy edge that ended, beside two equal ones still valid.
        await store.edges.knows.create(
          requireDefined(alpha),
          requireDefined(beta),
          { weight: 9 },
          { validFrom: PAST, validTo: EDGE_ENDED },
        );
        await store.edges.knows.create(
          requireDefined(alpha),
          requireDefined(beta),
          { weight: 1 },
          { validFrom: PAST },
        );
        await store.edges.knows.create(
          requireDefined(alpha),
          requireDefined(gamma),
          { weight: 1 },
          { validFrom: PAST },
        );
        const options = {
          edges: ["knows"],
          nodeKinds: ["Person"],
          weightProperty: "weight",
          tolerance: WEIGHTED_PAGE_RANK_TOLERANCE,
        } as const;
        const currentEdges: readonly ReferenceEdge[] = [
          { from: "wt-a", to: "wt-b", weight: 1 },
          { from: "wt-a", to: "wt-c", weight: 1 },
        ];

        expectScoresToMatchReference(
          await store.algorithms.pageRank(options),
          referencePageRank({ nodes, edges: currentEdges }),
        );
        const historical = referencePageRank({
          nodes,
          edges: [...currentEdges, { from: "wt-a", to: "wt-b", weight: 9 }],
        });
        expectScoresToMatchReference(
          await store.asOf(BEFORE).algorithms.pageRank(options),
          historical,
        );
        expectScoresToMatchReference(
          await store.algorithms.pageRank({
            ...options,
            temporalMode: "asOf",
            asOf: BEFORE,
          }),
          historical,
        );
      });

      it("throws rather than returning unconverged scores", async () => {
        const store = context.getStore();
        const [alpha, beta] = await Promise.all([
          store.nodes.Person.create({ name: "Rank alpha" }, { id: "rank-a" }),
          store.nodes.Person.create({ name: "Rank beta" }, { id: "rank-b" }),
        ]);
        await store.edges.knows.create(alpha, beta, {});

        await expect(
          store.algorithms.pageRank({
            edges: ["knows"],
            nodeKinds: ["Person"],
            maxIterations: 1,
            tolerance: 1e-15,
          }),
        ).rejects.toBeInstanceOf(GraphAlgorithmConvergenceError);
      });
    });

    describe("dense cyclic graph", () => {
      it("visits each node once instead of enumerating simple paths", async () => {
        const store = context.getStore();
        const people = await store.nodes.Person.bulkCreate(
          Array.from({ length: 9 }, (_, index) => ({
            props: { name: `Dense ${index}` },
          })),
        );
        await store.edges.knows.bulkCreate(
          people.flatMap((from) =>
            people
              .filter((to) => to.id !== from.id)
              .map((to) => ({ from, to, props: { since: "2020" } })),
          ),
        );

        const source = requireDefined(people[0]);
        const target = requireDefined(people.at(-1));
        const reached = await store.algorithms.reachable(source, {
          edges: ["knows"],
          maxHops: 8,
        });
        const neighbors = await store.algorithms.neighbors(source, {
          edges: ["knows"],
          depth: 8,
        });
        const path = await store.algorithms.shortestPath(source, target, {
          edges: ["knows"],
          maxHops: 8,
        });

        expect(reached).toHaveLength(9);
        expect(reached.filter((node) => node.depth === 1)).toHaveLength(8);
        expect(neighbors).toHaveLength(8);
        expect(path).toEqual({
          nodes: [
            { id: source.id, kind: "Person" },
            { id: target.id, kind: "Person" },
          ],
          depth: 1,
        });
        await expect(
          store.algorithms.canReach(source, target, {
            edges: ["knows"],
            maxHops: 8,
          }),
        ).resolves.toBe(true);
      });
    });

    describe("node identity", () => {
      it("keeps different node kinds that share an ID", async () => {
        const store = context.getStore();
        const source = await store.nodes.Person.create(
          { name: "Identity source" },
          { id: "algorithm-identity-source" },
        );
        const person = await store.nodes.Person.create(
          { name: "Shared person" },
          { id: "algorithm-shared-id" },
        );
        const company = await store.nodes.Company.create(
          { name: "Shared company" },
          { id: "algorithm-shared-id" },
        );
        await Promise.all([
          store.edges.knows.create(source, person, {}),
          store.edges.worksAt.create(source, company, { role: "Founder" }),
        ]);

        const reached = await store.algorithms.reachable(source, {
          edges: ["knows", "worksAt"],
          maxHops: 1,
          excludeSource: true,
        });

        expect(reached).toEqual([
          { id: "algorithm-shared-id", kind: "Company", depth: 1 },
          { id: "algorithm-shared-id", kind: "Person", depth: 1 },
        ]);
      });
    });

    for (const execution of ["working table", "inline"] as const) {
      describe(`endpoints sharing an ID (${execution})`, () => {
        let algorithms: Store<typeof endpointIdentityGraph>["algorithms"];

        beforeEach(async () => {
          const store = await context.createStore(endpointIdentityGraph);
          await seedEndpointIdentityGraph(store);
          algorithms =
            execution === "working table" ?
              store.algorithms
            : createStore(
                endpointIdentityGraph,
                projectBackendWithout(context.getBackend(), [
                  "executeTemporaryStatement",
                ]),
              ).algorithms;
        });

        it("shortestPath follows the edge between same-ID nodes", async () => {
          await expect(
            algorithms.shortestPath(person1, company1, LINKED),
          ).resolves.toEqual({ nodes: [person1, company1], depth: 1 });
          await expect(
            algorithms.shortestPath(person1, company9, LINKED),
          ).resolves.toEqual({
            nodes: [person1, company1, company9],
            depth: 2,
          });
          await expect(
            algorithms.shortestPath(company1, person1, LINKED),
          ).resolves.toBeUndefined();
          await expect(
            algorithms.shortestPath(person1, person1, LINKED),
          ).resolves.toEqual({ nodes: [person1], depth: 0 });
        });

        it("shortestPath lets a bare ID stand for every kind", async () => {
          // Both nodes are seeds on both sides; the smaller identity wins.
          await expect(
            algorithms.shortestPath("1", { id: "1" }, LINKED),
          ).resolves.toEqual({ nodes: [company1], depth: 0 });
          // The typed side decides which shared node the path holds.
          await expect(
            algorithms.shortestPath(person1, "1", LINKED),
          ).resolves.toEqual({ nodes: [person1], depth: 0 });
          await expect(
            algorithms.shortestPath("1", "9", LINKED),
          ).resolves.toEqual({ nodes: [company1, company9], depth: 1 });
        });

        it("weightedShortestPath weighs the edge between same-ID nodes", async () => {
          await expect(
            algorithms.weightedShortestPath(person1, company1, LINKED_WEIGHT),
          ).resolves.toEqual({
            nodes: [person1, company1],
            depth: 1,
            totalWeight: 2,
          });
          await expect(
            algorithms.weightedShortestPath(person1, company9, LINKED_WEIGHT),
          ).resolves.toEqual({
            nodes: [person1, company1, company9],
            depth: 2,
            totalWeight: 5,
          });
          await expect(
            algorithms.weightedShortestPath(company1, person1, LINKED_WEIGHT),
          ).resolves.toBeUndefined();
        });

        it("weightedShortestPath lets a bare ID stand for every kind", async () => {
          await expect(
            algorithms.weightedShortestPath("1", "1", LINKED_WEIGHT),
          ).resolves.toEqual({ nodes: [company1], depth: 0, totalWeight: 0 });
          await expect(
            algorithms.weightedShortestPath("1", person1, LINKED_WEIGHT),
          ).resolves.toEqual({ nodes: [person1], depth: 0, totalWeight: 0 });
          await expect(
            algorithms.weightedShortestPath("1", "9", LINKED_WEIGHT),
          ).resolves.toEqual({
            nodes: [company1, company9],
            depth: 1,
            totalWeight: 3,
          });
        });

        it("reachable and neighbors exclude the source node, not its ID", async () => {
          await expect(algorithms.reachable(person1, LINKED)).resolves.toEqual([
            { ...person1, depth: 0 },
            { ...company1, depth: 1 },
            { ...company9, depth: 2 },
          ]);
          await expect(
            algorithms.reachable(person1, { ...LINKED, excludeSource: true }),
          ).resolves.toEqual([
            { ...company1, depth: 1 },
            { ...company9, depth: 2 },
          ]);
          await expect(algorithms.neighbors(person1, LINKED)).resolves.toEqual([
            { ...company1, depth: 1 },
          ]);
          await expect(algorithms.reachable("1", LINKED)).resolves.toEqual([
            { ...company1, depth: 0 },
            { ...person1, depth: 0 },
            { ...company9, depth: 1 },
          ]);
          await expect(algorithms.neighbors("1", LINKED)).resolves.toEqual([
            { ...company9, depth: 1 },
          ]);
        });

        it("canReach tells same-ID nodes apart", async () => {
          await expect(
            algorithms.canReach(person1, company1, LINKED),
          ).resolves.toBe(true);
          await expect(
            algorithms.canReach(company1, person1, LINKED),
          ).resolves.toBe(false);
          await expect(algorithms.canReach("1", "1", LINKED)).resolves.toBe(
            true,
          );
        });

        it("degree counts one node for a typed reference and every kind for a bare ID", async () => {
          await expect(countDegrees(algorithms, person1)).resolves.toEqual([
            1, 0, 1,
          ]);
          await expect(countDegrees(algorithms, company1)).resolves.toEqual([
            1, 1, 2,
          ]);
          // Person 1 -> Company 1 has both ends at the ID and counts once.
          await expect(countDegrees(algorithms, "1")).resolves.toEqual([
            2, 1, 2,
          ]);
        });

        it("refuses an endpoint of an unregistered kind", async () => {
          const unknown = { kind: "Persn", id: "1" };
          const reads = [
            () => algorithms.shortestPath(unknown, company1, LINKED),
            () => algorithms.shortestPath(company1, unknown, LINKED),
            () =>
              algorithms.weightedShortestPath(unknown, unknown, LINKED_WEIGHT),
            () => algorithms.reachable(unknown, LINKED),
            () => algorithms.canReach(unknown, company1, LINKED),
            () => algorithms.neighbors(unknown, LINKED),
            () => algorithms.degree(unknown),
          ];
          for (const read of reads) {
            await expect(read()).rejects.toThrow(KindNotFoundError);
          }
        });
      });
    }

    it("counts the degree of same-ID nodes once per edge at a recorded instant", async () => {
      const store = await context.createHistoryStore(endpointIdentityGraph);
      await seedEndpointIdentityGraph(store);
      // Each update records another version of a node holding the ID.
      await store.nodes.IdentityPerson.update("1" as never, { name: "P1b" });
      await store.nodes.IdentityCompany.update("1" as never, { name: "C1b" });
      const pin = requireDefined(await store.recordedNow());
      const recorded = store.asOfRecorded(pin);

      await expect(recorded.degree("1")).resolves.toBe(2);
      await expect(recorded.degree("1", { direction: "out" })).resolves.toBe(2);
      await expect(recorded.degree("1", { direction: "in" })).resolves.toBe(1);
      await expect(recorded.degree(person1)).resolves.toBe(1);
      await expect(recorded.degree(company1)).resolves.toBe(2);
      await expect(
        recorded.shortestPath(person1, company1, LINKED),
      ).resolves.toEqual({ nodes: [person1, company1], depth: 1 });
    });

    describe("temporal behavior", () => {
      const { BEFORE } = TEMPORAL_ANCHORS;
      let ids: TemporalFixture;

      beforeEach(async () => {
        const store = context.getStore();
        ids = await seedTemporalGraph(store);
      });

      it("reachable defaults to current mode", async () => {
        const store = context.getStore();
        const reached = await store.algorithms.reachable(ids.rootId, {
          edges: ["knows"],
          excludeSource: true,
        });
        const reachedIds = reached.map((r) => r.id).toSorted();
        expect(reachedIds).toEqual([ids.activeId].toSorted());
      });

      it("reachable under asOf surfaces historically-valid rows", async () => {
        const store = context.getStore();
        const reached = await store.algorithms.reachable(ids.rootId, {
          edges: ["knows"],
          excludeSource: true,
          temporalMode: "asOf",
          asOf: BEFORE,
        });
        const reachedIds = reached.map((r) => r.id);
        expect(reachedIds).toContain(ids.activeId);
        expect(reachedIds).toContain(ids.endedId);
        expect(reachedIds).not.toContain(ids.futureId);
      });

      it("exposes WCC through the StoreView algorithms facade", async () => {
        const store = context.getStore();
        const current = await store.algorithms.weaklyConnectedComponents({
          edges: ["knows"],
        });
        const historical = await store
          .asOf(BEFORE)
          .algorithms.weaklyConnectedComponents({ edges: ["knows"] });

        const currentRoot = current.find((row) => row.id === ids.rootId);
        const historicalRoot = historical.find((row) => row.id === ids.rootId);
        expect(currentRoot?.size).toBe(2);
        expect(historicalRoot?.size).toBe(3);
        expect(historical.some((row) => row.id === ids.endedId)).toBe(true);
        expect(historical.some((row) => row.id === ids.futureId)).toBe(false);
      });

      it("exposes label propagation through pinned StoreView coordinates", async () => {
        const store = context.getStore();
        const people = await store.nodes.Person.find(undefined, {
          temporalMode: "includeEnded",
        });
        const active = people.find((person) => person.id === ids.activeId);
        const ended = people.find((person) => person.id === ids.endedId);
        const root = people.find((person) => person.id === ids.rootId);
        if (active === undefined || ended === undefined || root === undefined) {
          throw new Error("Temporal label-propagation fixture is incomplete.");
        }
        const currentThird = await store.nodes.Person.create({
          name: "Current label third",
        });
        await Promise.all([
          store.edges.knows.create(
            active,
            ended,
            {},
            {
              validFrom: TEMPORAL_ANCHORS.PAST,
              validTo: TEMPORAL_ANCHORS.EDGE_ENDED,
            },
          ),
          store.edges.knows.create(root, currentThird, {}),
          store.edges.knows.create(active, currentThird, {}),
        ]);

        const current = await store.algorithms.labelPropagation({
          edges: ["knows"],
          nodeKinds: ["Person"],
        });
        const historicalView = store.asOf(BEFORE);
        const historical = await historicalView.labelPropagation({
          edges: ["knows"],
          nodeKinds: ["Person"],
        });
        await expect(
          historicalView.algorithms.labelPropagation({
            edges: ["knows"],
            nodeKinds: ["Person"],
          }),
        ).resolves.toEqual(historical);

        expect(current.map((row) => row.id).toSorted()).toEqual(
          [ids.activeId, currentThird.id, ids.rootId].toSorted(),
        );
        expect(historical.map((row) => row.id).toSorted()).toEqual(
          [ids.activeId, ids.endedId, ids.rootId].toSorted(),
        );
        expect(new Set(current.map((row) => row.labelId)).size).toBe(1);
        expect(new Set(historical.map((row) => row.labelId)).size).toBe(1);
      });

      it("exposes PageRank through the StoreView algorithms facade", async () => {
        const store = context.getStore();
        const current = await store.algorithms.pageRank({ edges: ["knows"] });
        const historical = await store
          .asOf(BEFORE)
          .algorithms.personalizedPageRank({
            edges: ["knows"],
            seeds: [{ id: ids.rootId, kind: "Person" }],
          });

        expect(current.map((row) => row.id).toSorted()).toEqual(
          [ids.activeId, ids.rootId].toSorted(),
        );
        expect(historical.map((row) => row.id).toSorted()).toEqual(
          [ids.activeId, ids.endedId, ids.rootId].toSorted(),
        );
        expect(
          historical.reduce((total, row) => total + row.score, 0),
        ).toBeCloseTo(1, 10);
      });

      it("reachable under includeEnded includes validity-ended nodes and edges", async () => {
        const store = context.getStore();
        const reached = await store.algorithms.reachable(ids.rootId, {
          edges: ["knows"],
          excludeSource: true,
          temporalMode: "includeEnded",
        });
        const reachedIds = reached.map((r) => r.id).toSorted();
        expect(reachedIds).toEqual(
          [ids.activeId, ids.endedId, ids.futureId].toSorted(),
        );
      });

      it("shortestPath under asOf traverses the historical edge", async () => {
        const store = context.getStore();
        const path = await store.algorithms.shortestPath(
          ids.rootId,
          ids.endedId,
          { edges: ["knows"], temporalMode: "asOf", asOf: BEFORE },
        );
        expect(path?.depth).toBe(1);
        expect(path?.nodes.at(-1)?.id).toBe(ids.endedId);
      });

      it("canReach self-path honors the resolved temporal filter", async () => {
        const store = context.getStore();
        // Future node is not visible under current mode — canReach(a, a)
        // should return false, matching shortestPath(a, a).
        const currentSelf = await store.algorithms.canReach(
          ids.futureId,
          ids.futureId,
          { edges: ["knows"] },
        );
        expect(currentSelf).toBe(false);

        const endedSelf = await store.algorithms.canReach(
          ids.futureId,
          ids.futureId,
          { edges: ["knows"], temporalMode: "includeEnded" },
        );
        expect(endedSelf).toBe(true);
      });

      it("degree honors temporalMode for the edge count", async () => {
        const store = context.getStore();
        // Current mode excludes the expired root→ended edge, and the
        // root→future edge because its target node is not valid yet.
        const current = await store.algorithms.degree(ids.rootId, {
          edges: ["knows"],
          direction: "out",
        });
        expect(current).toBe(1);

        // includeEnded lifts the validity filter and counts all three edges.
        const ended = await store.algorithms.degree(ids.rootId, {
          edges: ["knows"],
          direction: "out",
          temporalMode: "includeEnded",
        });
        expect(ended).toBe(3);
      });

      it("rejects temporalMode: 'asOf' without asOf timestamp", async () => {
        const store = context.getStore();
        await expect(
          store.algorithms.reachable(ids.rootId, {
            edges: ["knows"],
            temporalMode: "asOf",
          }),
        ).rejects.toThrow(/asOf/);
      });
    });

    describe("degree endpoint visibility", () => {
      const { PAST, BEFORE, EDGE_ENDED } = TEMPORAL_ANCHORS;
      const ended = { kind: "IdentityCompany", id: "ended" } as const;
      const open = { validFrom: PAST } as const;

      /**
       * Every edge stays valid; only the company "ended" has expired.
       * Person 1 -> Company 9, Person 1 -> ended (twice), ended -> Person 1,
       * and a self-loop on each of Person 1 and ended.
       */
      async function seedEndedEndpoint(
        store: Store<typeof endpointIdentityGraph>,
      ): Promise<void> {
        const { nodes, edges } = store;
        await nodes.IdentityPerson.create({ name: "P1" }, { id: "1", ...open });
        await nodes.IdentityCompany.create(
          { name: "C9" },
          { id: "9", ...open },
        );
        await nodes.IdentityCompany.create(
          { name: "Ended" },
          { id: ended.id, ...open },
        );
        const weight = { weight: 1 };
        await edges.linked.create(person1, company9, weight, open);
        await edges.linked.create(person1, ended, weight, open);
        await edges.linked.create(person1, ended, weight, open);
        await edges.linked.create(ended, person1, weight, open);
        await edges.linked.create(person1, person1, weight, open);
        await edges.linked.create(ended, ended, weight, open);
        await nodes.IdentityCompany.update(
          ended.id as never,
          { name: "Ended" },
          { validTo: EDGE_ENDED },
        );
      }

      const ALL_EDGES = [4, 2, 5] as const;
      const VISIBLE_EDGES = [2, 1, 2] as const;

      it("counts an edge only when both of its nodes are visible, in every temporal mode", async () => {
        const store = await context.createStore(endpointIdentityGraph);
        await seedEndedEndpoint(store);

        for (const node of [person1, person1.id]) {
          // Parallel edges each count while their node is visible.
          for (const temporalMode of [
            "includeEnded",
            "includeTombstones",
          ] as const) {
            await expect(
              countDegrees(store.algorithms, node, { temporalMode }),
            ).resolves.toEqual(ALL_EDGES);
          }
          await expect(
            countDegrees(store.algorithms, node, {
              temporalMode: "asOf",
              asOf: BEFORE,
            }),
          ).resolves.toEqual(ALL_EDGES);
          await expect(countDegrees(store.algorithms, node)).resolves.toEqual(
            VISIBLE_EDGES,
          );
        }
      });

      it("counts nothing for a node that is not itself visible", async () => {
        const store = await context.createStore(endpointIdentityGraph);
        await seedEndedEndpoint(store);

        for (const node of [ended, ended.id]) {
          await expect(countDegrees(store.algorithms, node)).resolves.toEqual([
            0, 0, 0,
          ]);
          await expect(
            countDegrees(store.algorithms, node, {
              temporalMode: "includeEnded",
            }),
          ).resolves.toEqual([2, 3, 4]);
        }
      });

      it("reads endpoint visibility at a recorded instant without multiplying edges", async () => {
        const store = await context.createHistoryStore(endpointIdentityGraph);
        await store.nodes.IdentityPerson.create(
          { name: "P1" },
          { id: "1", ...open },
        );
        await store.nodes.IdentityCompany.create(
          { name: "C9" },
          { id: "9", ...open },
        );
        await store.edges.linked.create(person1, company9, { weight: 1 }, open);
        // Several recorded versions of both endpoint nodes.
        await store.nodes.IdentityPerson.update("1" as never, { name: "P1b" });
        await store.nodes.IdentityCompany.update("9" as never, { name: "C9b" });
        const beforeEnd = requireDefined(await store.recordedNow());
        await store.nodes.IdentityCompany.update(
          "9" as never,
          { name: "C9c" },
          { validTo: EDGE_ENDED },
        );
        const afterEnd = requireDefined(await store.recordedNow());

        for (const node of [person1, person1.id]) {
          await expect(
            countDegrees(store.asOfRecorded(beforeEnd), node),
          ).resolves.toEqual([1, 0, 1]);
          await expect(
            countDegrees(store.asOfRecorded(afterEnd), node),
          ).resolves.toEqual([0, 0, 0]);
        }
      });
    });

    describe("unregistered kinds", () => {
      it("refuses an unregistered edge kind or node-kind scope instead of answering over nothing", async () => {
        const store = context.getStore();
        const alice = await store.nodes.Person.create({ name: "Alice" });
        const bob = await store.nodes.Person.create({ name: "Bob" });
        await store.edges.knows.create(alice, bob);
        const unknownEdges = { edges: ["knowz"] } as never;
        const unknownScope = {
          edges: ["knows"],
          nodeKinds: ["Persn"],
        } as never;
        const reads: Record<string, () => Promise<unknown>> = {
          shortestPath: () =>
            store.algorithms.shortestPath(alice, bob, unknownEdges),
          weightedShortestPath: () =>
            store.algorithms.weightedShortestPath(alice, bob, {
              edges: ["knowz"],
              weight: "since",
            } as never),
          reachable: () => store.algorithms.reachable(alice, unknownEdges),
          canReach: () => store.algorithms.canReach(alice, bob, unknownEdges),
          neighbors: () => store.algorithms.neighbors(alice, unknownEdges),
          degree: () => store.algorithms.degree(alice, unknownEdges),
          labelPropagation: () =>
            store.algorithms.labelPropagation(unknownEdges),
          weaklyConnectedComponents: () =>
            store.algorithms.weaklyConnectedComponents(unknownEdges),
          pageRank: () => store.algorithms.pageRank(unknownEdges),
          "labelPropagation nodeKinds": () =>
            store.algorithms.labelPropagation(unknownScope),
          "weaklyConnectedComponents nodeKinds": () =>
            store.algorithms.weaklyConnectedComponents(unknownScope),
          "pageRank nodeKinds": () => store.algorithms.pageRank(unknownScope),
        };

        const refusals: Record<string, unknown> = {};
        for (const [name, read] of Object.entries(reads)) {
          refusals[name] = await Promise.resolve()
            .then(() => read())
            .then(
              () => "answered",
              (error: unknown) =>
                error instanceof KindNotFoundError ? error.kindName : error,
            );
        }

        expect(refusals).toEqual(
          Object.fromEntries(
            Object.keys(reads).map((name) => [
              name,
              name.endsWith("nodeKinds") ? "Persn" : "knowz",
            ]),
          ),
        );
      });
    });

    describe("semantic options (expand, expansion, resolveIdentity)", () => {
      const SemanticEntity = defineNode("SemanticEntity", {
        schema: z.object({ name: z.string() }),
      });
      const SemanticPerson = defineNode("SemanticPerson", {
        schema: z.object({ name: z.string() }),
      });
      const SemanticEngineer = defineNode("SemanticEngineer", {
        schema: z.object({ name: z.string() }),
      });
      const semKnows = defineEdge("semKnows", {
        schema: z.object({ weight: z.number().optional() }),
      });
      const semMentors = defineEdge("semMentors", {
        schema: z.object({ weight: z.number().optional() }),
      });
      const semMentoredBy = defineEdge("semMentoredBy", {
        schema: z.object({ weight: z.number().optional() }),
      });
      const semPeer = defineEdge("semPeer", {
        schema: z.object({ weight: z.number().optional() }),
      });

      const semanticGraph = defineGraph({
        id: "integration_semantic_algorithms",
        nodes: {
          SemanticEntity: { type: SemanticEntity },
          SemanticPerson: { type: SemanticPerson },
          SemanticEngineer: { type: SemanticEngineer },
        },
        edges: {
          semKnows: {
            type: semKnows,
            from: [SemanticEntity, SemanticPerson, SemanticEngineer],
            to: [SemanticEntity, SemanticPerson, SemanticEngineer],
          },
          semMentors: {
            type: semMentors,
            from: [SemanticEntity, SemanticPerson, SemanticEngineer],
            to: [SemanticEntity, SemanticPerson, SemanticEngineer],
          },
          semMentoredBy: {
            type: semMentoredBy,
            from: [SemanticEntity, SemanticPerson, SemanticEngineer],
            to: [SemanticEntity, SemanticPerson, SemanticEngineer],
          },
          semPeer: {
            type: semPeer,
            from: [SemanticEntity, SemanticPerson, SemanticEngineer],
            to: [SemanticEntity, SemanticPerson, SemanticEngineer],
          },
        },
        ontology: [
          subClassOf(SemanticPerson, SemanticEntity),
          subClassOf(SemanticEngineer, SemanticPerson),
          implies(semMentors, semKnows),
          inverseOf(semMentoredBy, semMentors),
          inverseOf(semPeer, semPeer),
        ],
        identity: { sameIdAcrossKinds: "ignore" },
      });

      it("runs every algorithm with resolveIdentity: true identically across backends", async () => {
        const store = await context.createStore(semanticGraph);
        const alice = await store.nodes.SemanticPerson.create(
          { name: "Alice" },
          { id: "alice" },
        );
        const aliceAlias = await store.nodes.SemanticEngineer.create(
          { name: "Alice Alias" },
          { id: "alice_alias" },
        );
        const bob = await store.nodes.SemanticEngineer.create(
          { name: "Bob" },
          { id: "bob" },
        );
        const carol = await store.nodes.SemanticPerson.create(
          { name: "Carol" },
          { id: "carol" },
        );

        // bob --semMentoredBy(w=4)--> aliceAlias (inverseOf semMentors -> logical aliceAlias -> bob, w=4)
        // bob --semKnows(w=2)--> carol
        // carol --semKnows(w=3)--> alice
        await store.edges.semMentoredBy.create(
          bob,
          aliceAlias,
          { weight: 4 },
          { id: "e-ba" },
        );
        await store.edges.semKnows.create(
          bob,
          carol,
          { weight: 2 },
          { id: "e-bc" },
        );
        await store.edges.semKnows.create(
          carol,
          alice,
          { weight: 3 },
          { id: "e-ca" },
        );
        await store.identity.assertSame(alice, aliceAlias);

        // Canonical class representative for {("SemanticEngineer", "alice_alias"), ("SemanticPerson", "alice")} is ("SemanticEngineer", "alice_alias").
        await expect(
          store.algorithms.canReach(alice, carol, {
            edges: ["semKnows"],
            expand: "all",
          }),
        ).resolves.toBe(false);
        await expect(
          store.algorithms.canReach(alice, carol, {
            edges: ["semKnows"],
            expand: "all",
            resolveIdentity: true,
          }),
        ).resolves.toBe(true);

        const path = await store.algorithms.shortestPath(alice, carol, {
          edges: ["semKnows"],
          expand: "all",
          resolveIdentity: true,
        });
        expect(path).toEqual({
          nodes: [
            { id: "alice_alias", kind: "SemanticEngineer" },
            { id: "bob", kind: "SemanticEngineer" },
            { id: "carol", kind: "SemanticPerson" },
          ],
          depth: 2,
        });

        const weighted = await store.algorithms.weightedShortestPath(
          alice,
          carol,
          {
            edges: ["semKnows"],
            expand: "all",
            weightProperty: "weight",
            resolveIdentity: true,
          },
        );
        expect(weighted).toEqual({
          nodes: [
            { id: "alice_alias", kind: "SemanticEngineer" },
            { id: "bob", kind: "SemanticEngineer" },
            { id: "carol", kind: "SemanticPerson" },
          ],
          depth: 2,
          totalWeight: 6,
        });

        const widest = await store.algorithms.widestPathScores(alice, {
          edges: ["semKnows"],
          expand: "all",
          weightProperty: "weight",
          resolveIdentity: true,
        });
        expect(widest).toEqual([
          { id: "bob", kind: "SemanticEngineer", score: 4 },
          { id: "carol", kind: "SemanticPerson", score: 2 },
        ]);

        const reached = await store.algorithms.reachable(alice, {
          edges: ["semKnows"],
          expand: "all",
          resolveIdentity: true,
        });
        expect(reached).toEqual([
          { id: "alice_alias", kind: "SemanticEngineer", depth: 0 },
          { id: "bob", kind: "SemanticEngineer", depth: 1 },
          { id: "carol", kind: "SemanticPerson", depth: 2 },
        ]);

        const nbrs = await store.algorithms.neighbors(alice, {
          edges: ["semKnows"],
          expand: "all",
          depth: 1,
          resolveIdentity: true,
        });
        expect(nbrs).toEqual([
          { id: "bob", kind: "SemanticEngineer", depth: 1 },
        ]);

        await expect(
          store.algorithms.degree(alice, {
            edges: ["semKnows"],
            direction: "out",
            expand: "all",
            resolveIdentity: true,
          }),
        ).resolves.toBe(1);

        const wcc = await store.algorithms.weaklyConnectedComponents({
          edges: ["semKnows"],
          expand: "all",
          nodeKinds: ["SemanticEntity"],
          expansion: "subclasses",
          resolveIdentity: true,
        });
        expect(wcc).toHaveLength(3);
        expect(new Set(wcc.map((row) => row.componentId)).size).toBe(1);

        const scc = await store.algorithms.stronglyConnectedComponents({
          edges: ["semKnows"],
          expand: "all",
          nodeKinds: ["SemanticEntity"],
          expansion: "subclasses",
          resolveIdentity: true,
        });
        expect(scc).toHaveLength(3);
        expect(scc.every((row) => row.size === 3 && row.hasCycle)).toBe(true);

        const cycles = await store.algorithms.findCycles({
          edges: ["semKnows"],
          expand: "all",
          nodeKinds: ["SemanticEntity"],
          expansion: "subclasses",
          resolveIdentity: true,
        });
        expect(cycles).toEqual({
          cycles: [
            {
              nodes: [
                { id: "alice_alias", kind: "SemanticEngineer" },
                { id: "bob", kind: "SemanticEngineer" },
                { id: "carol", kind: "SemanticPerson" },
              ],
              edges: [
                { id: "e-ba", kind: "semMentoredBy" },
                { id: "e-bc", kind: "semKnows" },
                { id: "e-ca", kind: "semKnows" },
              ],
              length: 3,
            },
          ],
          truncated: false,
        });

        const labels = await store.algorithms.labelPropagation({
          edges: ["semKnows"],
          expand: "all",
          nodeKinds: ["SemanticEntity"],
          expansion: "subclasses",
          resolveIdentity: true,
        });
        expect(labels).toHaveLength(3);
        expect(new Set(labels.map((row) => row.labelId)).size).toBe(1);

        const ranks = await store.algorithms.pageRank({
          edges: ["semKnows"],
          expand: "all",
          nodeKinds: ["SemanticEntity"],
          expansion: "subclasses",
          resolveIdentity: true,
        });
        expect(ranks).toHaveLength(3);
        expect(ranks.reduce((sum, row) => sum + row.score, 0)).toBeCloseTo(
          1,
          5,
        );

        const ppr = await store.algorithms.personalizedPageRank({
          edges: ["semKnows"],
          expand: "all",
          nodeKinds: ["SemanticEntity"],
          expansion: "subclasses",
          seeds: [{ id: alice.id, kind: "SemanticPerson", weight: 1 }],
          resolveIdentity: true,
        });
        expect(ppr).toHaveLength(3);
        expect(ppr.reduce((sum, row) => sum + row.score, 0)).toBeCloseTo(1, 5);
      });

      it("excludes single-physical-edge 2-cycles under self-inverse expansion across backends", async () => {
        const store = await context.createStore(semanticGraph);
        const a = await store.nodes.SemanticPerson.create(
          { name: "A" },
          { id: "peer-a" },
        );
        const b = await store.nodes.SemanticPerson.create(
          { name: "B" },
          { id: "peer-b" },
        );
        await store.edges.semPeer.create(a, b, {}, { id: "peer-e1" });

        await expect(
          store.algorithms.findCycles({
            edges: ["semPeer"],
            expand: "inverse",
            maxCycles: 1,
          }),
        ).resolves.toEqual({ cycles: [], truncated: false });

        await store.edges.semPeer.create(b, a, {}, { id: "peer-e2" });
        await expect(
          store.algorithms.findCycles({
            edges: ["semPeer"],
            expand: "inverse",
          }),
        ).resolves.toEqual({
          cycles: [
            {
              nodes: [
                { id: "peer-a", kind: "SemanticPerson" },
                { id: "peer-b", kind: "SemanticPerson" },
              ],
              edges: [
                { id: "peer-e1", kind: "semPeer" },
                { id: "peer-e2", kind: "semPeer" },
              ],
              length: 2,
            },
          ],
          truncated: false,
        });
      });
    });
  });
}
