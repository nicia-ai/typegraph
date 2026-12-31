import type { GraphDef } from "../../core/define-graph";
import {
  resolveRevisionChangesTableName,
  type SqlSchema,
} from "../../query/compiler/schema";
import {
  compileTemporalFilter,
  currentReadInstant,
  withPinnedReadInstant,
} from "../../query/compiler/temporal";
import { sql } from "../../query/sql-fragment";
import { asCompiledReadRowsSql } from "../../query/sql-intent";
import type { KindRegistry } from "../../registry/kind-registry";
import {
  type STORE_RUNTIME,
  storeBackend,
  type StoreRuntime,
  storeRuntime,
} from "../runtime-port";
import type { AlgorithmContext } from "./context";
import { createGraphAlgorithms, type ResolvedGraphAlgorithms } from "./index";
import type {
  FindCyclesResult,
  InternalBaseTraversalOptions,
  InternalDegreeOptions,
  InternalFindCyclesOptions,
  InternalLabelPropagationOptions,
  InternalNeighborsOptions,
  InternalPageRankOptions,
  InternalPersonalizedPageRankOptions,
  InternalReachableOptions,
  InternalShortestPathOptions,
  InternalStronglyConnectedComponentsOptions,
  InternalWeaklyConnectedComponentsOptions,
  InternalWeightedShortestPathOptions,
  InternalWidestPathScoresOptions,
  LabelPropagationMembership,
  NodeIdentifier,
  PageRankScore,
  PathNode,
  ReachableNode,
  ShortestPathResult,
  StronglyConnectedComponentMembership,
  WeaklyConnectedComponentMembership,
  WeightedShortestPathResult,
  WidestPathScore,
} from "./types";

/**
 * Outcome of an experimental accelerator attempt.
 *
 * Returning `{ handled: false }` guarantees that no partial external side
 * effect occurred and instructs TypeGraph to execute its portable SQL path.
 */
export type AcceleratorOutcome<T> =
  Readonly<{ handled: true; value: T }> | Readonly<{ handled: false }>;

/**
 * Experimental pluggable accelerator seam for TypeGraph store algorithms.
 *
 * Every method is optional and returns an {@link AcceleratorOutcome}:
 * `{ handled: true, value }` completes the call immediately; `{ handled: false }`
 * transparently falls back to TypeGraph's portable SQL execution path.
 */
export type GraphAlgorithmAccelerator<G extends GraphDef = GraphDef> =
  Readonly<{
    shortestPath?: (
      ctx: AlgorithmContext,
      from: NodeIdentifier,
      to: NodeIdentifier,
      options: InternalShortestPathOptions<G>,
    ) => Promise<AcceleratorOutcome<ShortestPathResult | undefined>>;
    weightedShortestPath?: (
      ctx: AlgorithmContext,
      from: NodeIdentifier,
      to: NodeIdentifier,
      options: InternalWeightedShortestPathOptions<G>,
    ) => Promise<AcceleratorOutcome<WeightedShortestPathResult | undefined>>;
    widestPathScores?: (
      ctx: AlgorithmContext,
      source: PathNode,
      options: InternalWidestPathScoresOptions<G>,
    ) => Promise<AcceleratorOutcome<readonly WidestPathScore[]>>;
    reachable?: (
      ctx: AlgorithmContext,
      from: NodeIdentifier,
      options: InternalReachableOptions<G>,
    ) => Promise<AcceleratorOutcome<readonly ReachableNode[]>>;
    canReach?: (
      ctx: AlgorithmContext,
      from: NodeIdentifier,
      to: NodeIdentifier,
      options: InternalBaseTraversalOptions<G>,
    ) => Promise<AcceleratorOutcome<boolean>>;
    neighbors?: (
      ctx: AlgorithmContext,
      node: NodeIdentifier,
      options: InternalNeighborsOptions<G>,
    ) => Promise<AcceleratorOutcome<readonly ReachableNode[]>>;
    degree?: (
      ctx: AlgorithmContext,
      node: NodeIdentifier,
      options: InternalDegreeOptions<G>,
    ) => Promise<AcceleratorOutcome<number>>;
    labelPropagation?: (
      ctx: AlgorithmContext,
      options: InternalLabelPropagationOptions<G>,
    ) => Promise<AcceleratorOutcome<readonly LabelPropagationMembership[]>>;
    weaklyConnectedComponents?: (
      ctx: AlgorithmContext,
      options: InternalWeaklyConnectedComponentsOptions<G>,
    ) => Promise<
      AcceleratorOutcome<readonly WeaklyConnectedComponentMembership[]>
    >;
    stronglyConnectedComponents?: (
      ctx: AlgorithmContext,
      options: InternalStronglyConnectedComponentsOptions<G>,
    ) => Promise<
      AcceleratorOutcome<readonly StronglyConnectedComponentMembership[]>
    >;
    findCycles?: (
      ctx: AlgorithmContext,
      options: InternalFindCyclesOptions<G>,
    ) => Promise<AcceleratorOutcome<FindCyclesResult>>;
    pageRank?: (
      ctx: AlgorithmContext,
      options: InternalPageRankOptions<G>,
    ) => Promise<AcceleratorOutcome<readonly PageRankScore[]>>;
    personalizedPageRank?: (
      ctx: AlgorithmContext,
      options: InternalPersonalizedPageRankOptions<G>,
    ) => Promise<AcceleratorOutcome<readonly PageRankScore[]>>;
  }>;

/**
 * Minimal store surface required to attach a {@link GraphAlgorithmAccelerator}
 * without mutating the underlying Store instance.
 */
export type AcceleratableStore<G extends GraphDef = GraphDef> = Readonly<{
  graph: G;
  graphId: string;
  registry: KindRegistry;
  revisionSchema: SqlSchema;
  [STORE_RUNTIME]?: StoreRuntime<G>;
}>;

/**
 * Returns a lightweight Store facade that routes `store.algorithms` through
 * `accelerator` while forwarding every other property and method to `store`.
 *
 * Uncommitted transaction views created via `store.transaction(...)` or
 * `store.withTransaction(...)` remain unaccelerated by construction, ensuring
 * transactional isolation stays on the database session.
 */
export function withGraphAccelerator<
  TStore extends AcceleratableStore<GraphDef>,
>(
  store: TStore,
  accelerator: GraphAlgorithmAccelerator<TStore["graph"]>,
): TStore {
  const runtime = storeRuntime(store);
  const acceleratedAlgorithms: ResolvedGraphAlgorithms<TStore["graph"]> =
    createGraphAlgorithms<TStore["graph"]>({
      graphId: store.graphId,
      graph: store.graph,
      registry: store.registry,
      backend: storeBackend(store),
      schema: store.revisionSchema,
      recordedReadBinding: runtime.recordedReadBinding,
      defaultTemporalMode: store.graph.defaults.temporalMode,
      accelerator: accelerator,
    });

  return new Proxy(store, {
    get(target, property) {
      if (property === "algorithms") {
        return acceleratedAlgorithms;
      }
      const value: unknown = Reflect.get(target, property, target);
      if (typeof value === "function") {
        const method = value as (...args: readonly unknown[]) => unknown;
        return (...args: readonly unknown[]): unknown =>
          Reflect.apply(method, target, args);
      }
      return value;
    },
  });
}

/** Alias for {@link withGraphAccelerator}. */
export const accelerateStoreAlgorithms = withGraphAccelerator;

export type AcceleratorNodeRow = Readonly<{
  id: string;
  kind: string;
}>;

export type AcceleratorEdgeRow = Readonly<{
  id: string;
  kind: string;
  from_kind: string;
  from_id: string;
  to_kind: string;
  to_id: string;
  props: string;
}>;

export type AcceleratorIdentityClosureRow = Readonly<{
  member_kind: string;
  member_id: string;
  class_kind: string;
  class_id: string;
}>;

export type AcceleratorGraphSnapshot = Readonly<{
  revision: bigint;
  journalRowCount: number;
  journalReady: boolean;
  nodes: readonly AcceleratorNodeRow[];
  edges: readonly AcceleratorEdgeRow[];
  identityClosure: readonly AcceleratorIdentityClosureRow[];
}>;

export type AcceleratorRevisionChange = Readonly<{
  revision: bigint;
  complete: boolean;
  entity: string;
  kind: string;
  id: string;
}>;

export type AcceleratorRevisionDelta = Readonly<{
  journalReady: boolean;
  complete: boolean;
  maxRevision: bigint;
  journalRowCount: number;
  changes: readonly AcceleratorRevisionChange[];
}>;

export type AcceleratorLiveFingerprint = Readonly<{
  nodeCount: number;
  nodeVersionSum: number;
  nodeMaxUpdatedAt: string;
  edgeCount: number;
  edgeMaxUpdatedAt: string;
  identityCount: number;
}>;

async function readIdentityClosureSafe(
  ctx: AlgorithmContext,
): Promise<readonly AcceleratorIdentityClosureRow[]> {
  try {
    return await ctx.backend.execute<AcceleratorIdentityClosureRow>(
      asCompiledReadRowsSql(sql`
        SELECT member_kind, member_id, class_kind, class_id
        FROM ${ctx.schema.identityClosureTable}
        WHERE graph_id = ${ctx.graphId}
      `),
    );
  } catch {
    return [];
  }
}

/**
 * Reads a consistent live snapshot of visible current-mode nodes, edges,
 * identity closure, and the revision-journal watermark for an accelerator.
 */
export async function readAcceleratorGraphSnapshot(
  ctx: AlgorithmContext,
): Promise<AcceleratorGraphSnapshot> {
  const journalReady =
    (await ctx.backend.revisionChangesJournalReady?.()) === true;
  const revisionTable = sql.identifier(
    resolveRevisionChangesTableName(ctx.schema.tables),
  );
  const queries = withPinnedReadInstant(() => {
    const now = currentReadInstant();
    const nodeFilter = compileTemporalFilter({
      mode: "current",
      tableAlias: "n",
      currentTimestamp: now,
    });
    const edgeFilter = compileTemporalFilter({
      mode: "current",
      tableAlias: "e",
      currentTimestamp: now,
    });
    return {
      nodesQuery: sql`
        SELECT n.id, n.kind
        FROM ${ctx.schema.nodesTable} n
        WHERE n.graph_id = ${ctx.graphId}
          AND ${nodeFilter}
      `,
      edgesQuery: sql`
        SELECT e.id, e.kind, e.from_kind, e.from_id, e.to_kind, e.to_id, e.props
        FROM ${ctx.schema.edgesTable} e
        WHERE e.graph_id = ${ctx.graphId}
          AND ${edgeFilter}
      `,
    };
  });

  let revision = 0n;
  let journalRowCount = 0;
  if (journalReady) {
    const revRows = await ctx.backend.execute<
      Readonly<{ max_rev: number | string | null; row_cnt: number | string }>
    >(
      asCompiledReadRowsSql(sql`
        SELECT
          COALESCE(MAX(revision), 0) AS max_rev,
          COUNT(*) AS row_cnt
        FROM ${revisionTable}
        WHERE graph_id = ${ctx.graphId}
      `),
    );
    revision = BigInt(revRows[0]?.max_rev ?? 0);
    journalRowCount = Number(revRows[0]?.row_cnt ?? 0);
  }

  const nodes = await ctx.backend.execute<AcceleratorNodeRow>(
    asCompiledReadRowsSql(queries.nodesQuery),
  );
  const edges = await ctx.backend.execute<AcceleratorEdgeRow>(
    asCompiledReadRowsSql(queries.edgesQuery),
  );
  const identityClosure = await readIdentityClosureSafe(ctx);

  return {
    revision,
    journalRowCount,
    journalReady,
    nodes,
    edges,
    identityClosure,
  };
}

/**
 * Tails `revisionChanges` entries strictly after `afterRevision` when the
 * revision-changes journal is installed.
 */
export async function readAcceleratorRevisionDelta(
  ctx: AlgorithmContext,
  afterRevision: bigint,
): Promise<AcceleratorRevisionDelta> {
  const journalReady =
    (await ctx.backend.revisionChangesJournalReady?.()) === true;
  if (!journalReady) {
    return {
      journalReady: false,
      complete: false,
      maxRevision: afterRevision,
      journalRowCount: 0,
      changes: [],
    };
  }
  const revisionTable = sql.identifier(
    resolveRevisionChangesTableName(ctx.schema.tables),
  );
  const countRows = await ctx.backend.execute<
    Readonly<{ row_cnt: number | string }>
  >(
    asCompiledReadRowsSql(sql`
      SELECT COUNT(*) AS row_cnt
      FROM ${revisionTable}
      WHERE graph_id = ${ctx.graphId}
    `),
  );
  const journalRowCount = Number(countRows[0]?.row_cnt ?? 0);
  const rows = await ctx.backend.execute<
    Readonly<{
      revision: number | string;
      complete: number | boolean;
      entity: string;
      kind: string;
      id: string;
    }>
  >(
    asCompiledReadRowsSql(sql`
      SELECT revision, complete, entity, kind, id
      FROM ${revisionTable}
      WHERE graph_id = ${ctx.graphId}
        AND revision > ${Number(afterRevision)}
      ORDER BY revision ASC
    `),
  );

  let maxRevision = afterRevision;
  let complete = true;
  const changes: AcceleratorRevisionChange[] = [];
  for (const row of rows) {
    const rev = BigInt(row.revision);
    if (rev > maxRevision) maxRevision = rev;
    const rowComplete = row.complete === true || Number(row.complete) !== 0;
    if (!rowComplete) complete = false;
    changes.push({
      revision: rev,
      complete: rowComplete,
      entity: row.entity,
      kind: row.kind,
      id: row.id,
    });
  }

  return {
    journalReady: true,
    complete,
    maxRevision,
    journalRowCount,
    changes,
  };
}

/** Point-reads current visible node rows by `(kind, id)` pairs for delta sync. */
export async function readAcceleratorNodesByKeys(
  ctx: AlgorithmContext,
  keys: readonly Readonly<{ kind: string; id: string }>[],
): Promise<readonly AcceleratorNodeRow[]> {
  if (keys.length === 0) return [];
  const results: AcceleratorNodeRow[] = [];
  const now = currentReadInstant();
  const nodeFilter = compileTemporalFilter({
    mode: "current",
    tableAlias: "n",
    currentTimestamp: now,
  });
  for (const key of keys) {
    const rows = await ctx.backend.execute<AcceleratorNodeRow>(
      asCompiledReadRowsSql(sql`
        SELECT n.id, n.kind
        FROM ${ctx.schema.nodesTable} n
        WHERE n.graph_id = ${ctx.graphId}
          AND n.kind = ${key.kind}
          AND n.id = ${key.id}
          AND ${nodeFilter}
        LIMIT 1
      `),
    );
    const first = rows[0];
    if (first !== undefined) results.push(first);
  }
  return results;
}

/** Point-reads current visible edge rows by `(kind, id)` pairs for delta sync. */
export async function readAcceleratorEdgesByKeys(
  ctx: AlgorithmContext,
  keys: readonly Readonly<{ kind: string; id: string }>[],
): Promise<readonly AcceleratorEdgeRow[]> {
  if (keys.length === 0) return [];
  const results: AcceleratorEdgeRow[] = [];
  const now = currentReadInstant();
  const edgeFilter = compileTemporalFilter({
    mode: "current",
    tableAlias: "e",
    currentTimestamp: now,
  });
  for (const key of keys) {
    const rows = await ctx.backend.execute<AcceleratorEdgeRow>(
      asCompiledReadRowsSql(sql`
        SELECT e.id, e.kind, e.from_kind, e.from_id, e.to_kind, e.to_id, e.props
        FROM ${ctx.schema.edgesTable} e
        WHERE e.graph_id = ${ctx.graphId}
          AND e.kind = ${key.kind}
          AND e.id = ${key.id}
          AND ${edgeFilter}
        LIMIT 1
      `),
    );
    const first = rows[0];
    if (first !== undefined) results.push(first);
  }
  return results;
}

/** Reads the current `identityClosure` table for delta sync after identity writes. */
export async function readAcceleratorIdentityClosure(
  ctx: AlgorithmContext,
): Promise<readonly AcceleratorIdentityClosureRow[]> {
  return readIdentityClosureSafe(ctx);
}

/**
 * Lightweight aggregate fingerprint for detecting mutations on stores without
 * the `revisionChanges` journal installed.
 */
export async function readAcceleratorLiveFingerprint(
  ctx: AlgorithmContext,
): Promise<AcceleratorLiveFingerprint> {
  const nodeRows = await ctx.backend.execute<
    Readonly<{
      cnt: number | string;
      vsum: number | string | null;
      max_upd: string | null;
    }>
  >(
    asCompiledReadRowsSql(sql`
      SELECT
        COUNT(*) AS cnt,
        COALESCE(SUM(version), 0) AS vsum,
        COALESCE(MAX(updated_at), '') AS max_upd
      FROM ${ctx.schema.nodesTable}
      WHERE graph_id = ${ctx.graphId}
        AND deleted_at IS NULL
    `),
  );
  const edgeRows = await ctx.backend.execute<
    Readonly<{
      cnt: number | string;
      max_upd: string | null;
    }>
  >(
    asCompiledReadRowsSql(sql`
      SELECT
        COUNT(*) AS cnt,
        COALESCE(MAX(updated_at), '') AS max_upd
      FROM ${ctx.schema.edgesTable}
      WHERE graph_id = ${ctx.graphId}
        AND deleted_at IS NULL
    `),
  );
  let identityCount: number;
  try {
    const idRows = await ctx.backend.execute<
      Readonly<{ cnt: number | string }>
    >(
      asCompiledReadRowsSql(sql`
        SELECT COUNT(*) AS cnt
        FROM ${ctx.schema.identityClosureTable}
        WHERE graph_id = ${ctx.graphId}
      `),
    );
    identityCount = Number(idRows[0]?.cnt ?? 0);
  } catch {
    identityCount = 0;
  }

  return {
    nodeCount: Number(nodeRows[0]?.cnt ?? 0),
    nodeVersionSum: Number(nodeRows[0]?.vsum ?? 0),
    nodeMaxUpdatedAt: nodeRows[0]?.max_upd ?? "",
    edgeCount: Number(edgeRows[0]?.cnt ?? 0),
    edgeMaxUpdatedAt: edgeRows[0]?.max_upd ?? "",
    identityCount,
  };
}
