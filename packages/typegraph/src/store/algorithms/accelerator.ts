import {
  type GraphBackend,
  runOptionallyInTransaction,
  type TransactionBackend,
} from "../../backend/types";
import type { GraphDef } from "../../core/define-graph";
import { resolveGraphVectorSlots } from "../../core/embedding";
import {
  type AcceleratorQueryInspection,
  inspectExecutableQueryForAccelerator,
} from "../../query/builder/executable-query";
import { compileKindFilter } from "../../query/compiler/predicate-utils";
import {
  resolveRevisionChangesTableName,
  type SqlSchema,
} from "../../query/compiler/schema";
import {
  compileTemporalFilter,
  currentReadInstant,
  withPinnedReadInstant,
} from "../../query/compiler/temporal";
import { getDialect } from "../../query/dialect";
import { jsonPointer } from "../../query/json-pointer";
import { sql } from "../../query/sql-fragment";
import { asCompiledReadRowsSql } from "../../query/sql-intent";
import type { KindRegistry } from "../../registry/kind-registry";
import { isMissingTableError } from "../../utils/sql-errors";
import {
  type NodeRow as StoreNodeRow,
  rowToEdge,
  rowToNode,
} from "../row-mappers";
import {
  type STORE_RUNTIME,
  storeBackend,
  type StoreRuntime,
  storeRuntime,
} from "../runtime-port";
import type { Edge, Node } from "../types";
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

export {
  type AcceleratorQueryInspection,
  inspectExecutableQueryForAccelerator as inspectAcceleratorQuery,
} from "../../query/builder/executable-query";

/**
 * Optional query & `batchOnce()` recursive traversal pushdown seam.
 *
 * Returning `{ handled: false }` guarantees no partial side effect and routes
 * execution untouched through TypeGraph's portable SQL compiler.
 */
export type GraphQueryPushdownAccelerator = Readonly<{
  executeQuery?: (
    ctx: AlgorithmContext,
    query: AcceleratorQueryInspection,
  ) => Promise<AcceleratorOutcome<readonly unknown[]>>;
  executeBatchOnce?: (
    ctx: AlgorithmContext,
    queries: readonly AcceleratorQueryInspection[],
    options?: unknown,
  ) => Promise<AcceleratorOutcome<readonly (readonly unknown[])[]>>;
}>;

/**
 * Experimental pluggable accelerator seam for TypeGraph store algorithms.
 *
 * Every method is optional and returns an {@link AcceleratorOutcome}:
 * `{ handled: true, value }` completes the call immediately; `{ handled: false }`
 * transparently falls back to TypeGraph's portable SQL execution path.
 */
export type GraphAlgorithmAccelerator<G extends GraphDef = GraphDef> =
  Readonly<{
    queryPushdown?: GraphQueryPushdownAccelerator | undefined;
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

const ACCELERATED_QUERY_RAW = Symbol("TYPEGRAPH_ACCELERATED_QUERY_RAW");
const BATCH_READ_PROBE_SENTINEL = Symbol("TYPEGRAPH_BATCH_READ_PROBE_SENTINEL");

function unwrapAcceleratedValue<T>(value: T): T {
  if (typeof value !== "object" || value === null) return value;
  const raw = (value as Readonly<Record<symbol, unknown>>)[
    ACCELERATED_QUERY_RAW
  ];
  return (raw === undefined ? value : raw) as T;
}

function wrapQueryBuilderForPushdown(
  target: object,
  pushdown: GraphQueryPushdownAccelerator,
  ctx: AlgorithmContext,
): object {
  return new Proxy(target, {
    get(object, property) {
      if (property === ACCELERATED_QUERY_RAW) {
        return object;
      }
      if (property === "execute" && pushdown.executeQuery !== undefined) {
        const inspect = inspectExecutableQueryForAccelerator(object);
        if (inspect !== undefined) {
          const executePushdown = pushdown.executeQuery;
          const nativeExecute = Reflect.get(object, property, object) as (
            ...args: readonly unknown[]
          ) => Promise<readonly unknown[]>;
          return async (...args: readonly unknown[]): Promise<unknown> => {
            if (args.length === 0) {
              const outcome = await executePushdown(ctx, inspect);
              if (outcome.handled) {
                return outcome.value;
              }
            }
            return Reflect.apply(nativeExecute, object, args);
          };
        }
      }
      const value: unknown = Reflect.get(object, property, object);
      if (typeof value === "function") {
        const method = value as (...args: readonly unknown[]) => unknown;
        return (...args: readonly unknown[]): unknown => {
          const unwrappedArguments = args.map((argument) =>
            unwrapAcceleratedValue(argument),
          );
          const result = Reflect.apply(method, object, unwrappedArguments);
          if (
            typeof result === "object" &&
            result !== null &&
            !(result instanceof Promise) &&
            property !== "toAst" &&
            property !== "toSQL" &&
            property !== "compile" &&
            property !== "compileNodeCandidateIds" &&
            property !== "compileOneStatementBatchItem" &&
            property !== "oneStatementBatchProvenance" &&
            property !== "toNodeCandidateSelection"
          ) {
            return wrapQueryBuilderForPushdown(result, pushdown, ctx);
          }
          return result;
        };
      }
      return value;
    },
  });
}

/**
 * Returns a lightweight Store facade that routes `store.algorithms` (and
 * optionally `store.query()` / `store.batchOnce()` recursive pushdown) through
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
  const ctx = createAcceleratorContext(store);
  const acceleratedAlgorithms: ResolvedGraphAlgorithms<TStore["graph"]> =
    createGraphAlgorithms<TStore["graph"]>({
      graphId: store.graphId,
      graph: store.graph,
      registry: store.registry,
      backend: ctx.backend,
      schema: store.revisionSchema,
      recordedReadBinding: runtime.recordedReadBinding,
      defaultTemporalMode: store.graph.defaults.temporalMode,
      accelerator: accelerator,
    });
  const queryPushdown = accelerator.queryPushdown;

  return new Proxy(store, {
    get(target, property) {
      if (property === "algorithms") {
        return acceleratedAlgorithms;
      }
      if (property === "query" && queryPushdown?.executeQuery !== undefined) {
        const nativeQuery = Reflect.get(target, property, target) as (
          ...args: readonly unknown[]
        ) => unknown;
        return (...args: readonly unknown[]): unknown => {
          const builder = Reflect.apply(nativeQuery, target, args);
          if (typeof builder === "object" && builder !== null) {
            return wrapQueryBuilderForPushdown(builder, queryPushdown, ctx);
          }
          return builder;
        };
      }
      if (
        property === "batchOnce" &&
        queryPushdown?.executeBatchOnce !== undefined
      ) {
        const executeBatchOnce = queryPushdown.executeBatchOnce;
        const nativeBatchOnce = Reflect.get(target, property, target) as (
          build: (read: unknown) => readonly unknown[],
          options?: unknown,
        ) => Promise<unknown>;
        return async (
          build: (read: unknown) => readonly unknown[],
          options?: unknown,
        ): Promise<unknown> => {
          const state = { usedBuilderRead: false };
          const probeReadBuilder = {
            neighbors: (): unknown => {
              state.usedBuilderRead = true;
              return { [BATCH_READ_PROBE_SENTINEL]: true };
            },
            countNeighbors: (): unknown => {
              state.usedBuilderRead = true;
              return { [BATCH_READ_PROBE_SENTINEL]: true };
            },
            subgraph: (): unknown => {
              state.usedBuilderRead = true;
              return { [BATCH_READ_PROBE_SENTINEL]: true };
            },
          };
          const built: unknown = build(probeReadBuilder);
          if (state.usedBuilderRead || !Array.isArray(built)) {
            return Reflect.apply(nativeBatchOnce, target, [build, options]);
          }
          const builtItems = built as readonly unknown[];
          const unwrapped = builtItems.map((item) =>
            unwrapAcceleratedValue(item),
          );
          const inspections: AcceleratorQueryInspection[] = [];
          let allExecutable = unwrapped.length > 0;
          for (const item of unwrapped) {
            const inspected = inspectExecutableQueryForAccelerator(item);
            if (inspected === undefined) {
              allExecutable = false;
              break;
            }
            inspections.push(inspected);
          }
          if (allExecutable) {
            const outcome = await executeBatchOnce(ctx, inspections, options);
            if (outcome.handled) {
              return outcome.value;
            }
          }
          return Reflect.apply(nativeBatchOnce, target, [
            () => unwrapped,
            options,
          ]);
        };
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

/**
 * Builds an {@link AlgorithmContext} bound to `store` so standalone accelerator
 * methods (`vectorSearch`, `hybridGraphRag`, `triangleCount`) can sync and
 * hydrate using the exact same dialect-portable read helpers as store algorithms.
 */
export function createAcceleratorContext<G extends GraphDef>(
  store: AcceleratableStore<G>,
): AlgorithmContext {
  const backend = storeBackend(store);
  const runtime = storeRuntime(store);
  return {
    graphId: store.graphId,
    graph: store.graph,
    registry: store.registry,
    backend,
    dialect: getDialect(backend.dialect),
    schema: store.revisionSchema,
    recordedReadBinding: runtime.recordedReadBinding,
    defaultTemporalMode: store.graph.defaults.temporalMode,
  };
}

export type AcceleratorNodeRow = Readonly<{
  id: string;
  kind: string;
  embedding_raw?: unknown;
  valid_from?: Date | string | null | undefined;
  valid_to?: Date | string | null | undefined;
}>;

export type AcceleratorEdgeRow = Readonly<{
  id: string;
  kind: string;
  from_kind: string;
  from_id: string;
  to_kind: string;
  to_id: string;
  props?: string | undefined;
  valid_from?: Date | string | null | undefined;
  valid_to?: Date | string | null | undefined;
}>;

export type AcceleratorSnapshotReadOptions = Readonly<{
  /** Optional top-level node embedding property to extract during hydration. */
  vectorField?: string | undefined;
  /** Whether to select `e.props` during hydration (defaults to `true`). */
  includeEdgeProps?: boolean | undefined;
  /**
   * When `true`, reads all non-deleted rows (`deleted_at IS NULL`, including
   * ended and future-dated valid-time rows) along with `valid_from` / `valid_to`
   * so the accelerator can evaluate arbitrary `asOf` timestamps in-memory.
   */
  includeEndedValidTime?: boolean | undefined;
}>;

export type AcceleratorTemporalReadWindow =
  Readonly<{ mode: "current" }> | Readonly<{ mode: "asOf"; asOf: string }>;

export type AcceleratorEdgeWeightRow = Readonly<{
  id: string;
  kind: string;
  weight_raw: unknown;
}>;

export type AcceleratorHydratedEntities = Readonly<{
  nodes: readonly Node[];
  edges: readonly Edge[];
}>;

export type AcceleratorVectorSlot = Readonly<{
  nodeKind: string;
  fieldPath: string;
  dimensions: number;
  metric: "cosine" | "l2" | "inner_product";
}>;

/**
 * Discovers every `embedding(dims, { metric })` field declared across the
 * graph's node schemas via TypeGraph's canonical {@link resolveGraphVectorSlots}.
 */
export function resolveAcceleratorVectorSlots(
  graph: GraphDef,
): readonly AcceleratorVectorSlot[] {
  return resolveGraphVectorSlots(graph).map((slot) => ({
    nodeKind: slot.nodeKind,
    fieldPath: slot.fieldPath,
    dimensions: slot.dimensions,
    metric: slot.metric,
  }));
}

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
  edgePropsLengthSum: number;
  identityCount: number;
  nodeValidFromCount?: number | undefined;
  nodeValidToCount?: number | undefined;
  edgeValidFromCount?: number | undefined;
  edgeValidToCount?: number | undefined;
}>;

type ReadSqlTarget = Pick<GraphBackend | TransactionBackend, "execute">;

async function readIdentityClosureSafe(
  ctx: AlgorithmContext,
  target: ReadSqlTarget = ctx.backend,
): Promise<readonly AcceleratorIdentityClosureRow[]> {
  if (ctx.registry.identity === undefined) return [];
  try {
    return await target.execute<AcceleratorIdentityClosureRow>(
      asCompiledReadRowsSql(sql`
        SELECT member_kind, member_id, class_kind, class_id
        FROM ${ctx.schema.identityClosureTable}
        WHERE graph_id = ${ctx.graphId}
      `),
    );
  } catch (error) {
    if (isMissingTableError(error)) return [];
    throw error;
  }
}

/**
 * Reads a consistent live snapshot of visible current-mode nodes, edges,
 * identity closure, and the revision-journal watermark for an accelerator.
 */
export async function readAcceleratorGraphSnapshot(
  ctx: AlgorithmContext,
  options: AcceleratorSnapshotReadOptions = {},
): Promise<AcceleratorGraphSnapshot> {
  const journalReady =
    (await ctx.backend.revisionChangesJournalReady?.()) === true;
  const revisionTable = sql.identifier(
    resolveRevisionChangesTableName(ctx.schema.tables),
  );
  const vectorColumn =
    options.vectorField === undefined ?
      sql.empty()
    : sql`, ${ctx.dialect.jsonExtract(sql.raw("n.props"), jsonPointer([options.vectorField]))} AS embedding_raw`;
  const edgePropsColumn =
    options.includeEdgeProps === false ? sql.empty() : sql`, e.props`;
  const includeEnded = options.includeEndedValidTime === true;
  const nodeTemporalColumns =
    includeEnded ? sql`, n.valid_from, n.valid_to` : sql.empty();
  const edgeTemporalColumns =
    includeEnded ? sql`, e.valid_from, e.valid_to` : sql.empty();
  const queries = withPinnedReadInstant(() => {
    const now = currentReadInstant();
    const temporalMode = includeEnded ? "includeEnded" : "current";
    const nodeFilter = compileTemporalFilter({
      mode: temporalMode,
      tableAlias: "n",
      currentTimestamp: now,
    });
    const edgeFilter = compileTemporalFilter({
      mode: temporalMode,
      tableAlias: "e",
      currentTimestamp: now,
    });
    return {
      nodesQuery: sql`
        SELECT n.id, n.kind${vectorColumn}${nodeTemporalColumns}
        FROM ${ctx.schema.nodesTable} n
        WHERE n.graph_id = ${ctx.graphId}
          AND ${nodeFilter}
      `,
      edgesQuery: sql`
        SELECT e.id, e.kind, e.from_kind, e.from_id, e.to_kind, e.to_id${edgePropsColumn}${edgeTemporalColumns}
        FROM ${ctx.schema.edgesTable} e
        WHERE e.graph_id = ${ctx.graphId}
          AND ${edgeFilter}
      `,
    };
  });

  return runOptionallyInTransaction(
    ctx.backend,
    async (target) => {
      let revision = 0n;
      let journalRowCount = 0;
      if (journalReady) {
        const revRows = await target.execute<
          Readonly<{
            max_rev: number | string | null;
            row_cnt: number | string;
          }>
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

      const nodes = await target.execute<AcceleratorNodeRow>(
        asCompiledReadRowsSql(queries.nodesQuery),
      );
      const edges = await target.execute<AcceleratorEdgeRow>(
        asCompiledReadRowsSql(queries.edgesQuery),
      );
      const identityClosure = await readIdentityClosureSafe(ctx, target);

      return {
        revision,
        journalRowCount,
        journalReady,
        nodes,
        edges,
        identityClosure,
      };
    },
    {
      transaction: {
        isolationLevel: "repeatable_read",
        accessMode: "read_only",
      },
    },
  );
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

/** Batched read of current visible node rows by `(kind, id)` pairs for delta sync. */
export async function readAcceleratorNodesByKeys(
  ctx: AlgorithmContext,
  keys: readonly Readonly<{ kind: string; id: string }>[],
  options: Readonly<{
    vectorField?: string | undefined;
    includeEndedValidTime?: boolean | undefined;
  }> = {},
): Promise<readonly AcceleratorNodeRow[]> {
  if (keys.length === 0) return [];
  const uniqueIds = [...new Set(keys.map((key) => key.id))];
  const requestedKeys = new Set(
    keys.map((key) => JSON.stringify([key.kind, key.id])),
  );
  const vectorColumn =
    options.vectorField === undefined ?
      sql.empty()
    : sql`, ${ctx.dialect.jsonExtract(sql.raw("n.props"), jsonPointer([options.vectorField]))} AS embedding_raw`;
  const includeEnded = options.includeEndedValidTime === true;
  const temporalColumns =
    includeEnded ? sql`, n.valid_from, n.valid_to` : sql.empty();
  const query = withPinnedReadInstant(() => {
    const nodeFilter = compileTemporalFilter({
      mode: includeEnded ? "includeEnded" : "current",
      tableAlias: "n",
      currentTimestamp: currentReadInstant(),
    });
    const idFilter = ctx.dialect.inListParameter(
      sql`n.id`,
      sql`${ctx.dialect.packListValue(uniqueIds)}`,
      { negated: false, elementType: undefined },
    );
    return sql`
      SELECT n.id, n.kind${vectorColumn}${temporalColumns}
      FROM ${ctx.schema.nodesTable} n
      WHERE n.graph_id = ${ctx.graphId}
        AND ${idFilter}
        AND ${nodeFilter}
    `;
  });
  const rows = await ctx.backend.execute<AcceleratorNodeRow>(
    asCompiledReadRowsSql(query),
  );
  return rows.filter((row) =>
    requestedKeys.has(JSON.stringify([row.kind, row.id])),
  );
}

/** Batched read of visible edge rows by `(kind, id)` pairs for delta sync. */
export async function readAcceleratorEdgesByKeys(
  ctx: AlgorithmContext,
  keys: readonly Readonly<{ kind: string; id: string }>[],
  options: Readonly<{
    includeEdgeProps?: boolean | undefined;
    includeEndedValidTime?: boolean | undefined;
  }> = {},
): Promise<readonly AcceleratorEdgeRow[]> {
  if (keys.length === 0) return [];
  const uniqueIds = [...new Set(keys.map((key) => key.id))];
  const requestedKeys = new Set(
    keys.map((key) => JSON.stringify([key.kind, key.id])),
  );
  const edgePropsColumn =
    options.includeEdgeProps === false ? sql.empty() : sql`, e.props`;
  const includeEnded = options.includeEndedValidTime === true;
  const temporalColumns =
    includeEnded ? sql`, e.valid_from, e.valid_to` : sql.empty();
  const query = withPinnedReadInstant(() => {
    const edgeFilter = compileTemporalFilter({
      mode: includeEnded ? "includeEnded" : "current",
      tableAlias: "e",
      currentTimestamp: currentReadInstant(),
    });
    const idFilter = ctx.dialect.inListParameter(
      sql`e.id`,
      sql`${ctx.dialect.packListValue(uniqueIds)}`,
      { negated: false, elementType: undefined },
    );
    return sql`
      SELECT e.id, e.kind, e.from_kind, e.from_id, e.to_kind, e.to_id${edgePropsColumn}${temporalColumns}
      FROM ${ctx.schema.edgesTable} e
      WHERE e.graph_id = ${ctx.graphId}
        AND ${idFilter}
        AND ${edgeFilter}
    `;
  });
  const rows = await ctx.backend.execute<AcceleratorEdgeRow>(
    asCompiledReadRowsSql(query),
  );
  return rows.filter((row) =>
    requestedKeys.has(JSON.stringify([row.kind, row.id])),
  );
}

/**
 * Lazy dialect-portable weight extraction for dynamic/undeclared edge
 * `weightProperty` queries without retaining raw `e.props` in JS memory.
 */
export async function readAcceleratorEdgeWeightsByProperty(
  ctx: AlgorithmContext,
  weightProperty: string,
  edgeKinds: readonly string[],
  temporal?: AcceleratorTemporalReadWindow,
): Promise<readonly AcceleratorEdgeWeightRow[]> {
  if (edgeKinds.length === 0) return [];
  const query = withPinnedReadInstant(() => {
    const edgeFilter = compileTemporalFilter({
      mode: temporal?.mode ?? "current",
      asOf: temporal?.mode === "asOf" ? temporal.asOf : undefined,
      tableAlias: "e",
      currentTimestamp: currentReadInstant(),
    });
    const kindFilter = compileKindFilter(sql.raw("e.kind"), edgeKinds);
    return sql`
      SELECT e.id, e.kind, e.props
      FROM ${ctx.schema.edgesTable} e
      WHERE e.graph_id = ${ctx.graphId}
        AND ${kindFilter}
        AND ${edgeFilter}
    `;
  });
  const rows = await ctx.backend.execute<
    Readonly<{
      id: string;
      kind: string;
      props: string | Record<string, unknown>;
    }>
  >(asCompiledReadRowsSql(query));
  return rows.map((row) => {
    const parsed =
      typeof row.props === "string" ?
        (JSON.parse(row.props) as Record<string, unknown>)
      : row.props;
    return {
      id: row.id,
      kind: row.kind,
      weight_raw: parsed[weightProperty],
    };
  });
}

type HydrationUnionRow = Readonly<{
  entity_type: "node" | "edge";
  id: string;
  kind: string;
  from_kind: string | null;
  from_id: string | null;
  to_kind: string | null;
  to_id: string | null;
  props: StoreNodeRow["props"];
  version: number | null;
  valid_from: string | null;
  valid_to: string | null;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
}>;

/**
 * Hydrates full TypeGraph `Node` and `Edge` records for a retrieved subgraph
 * in **one single `UNION ALL` SQL statement** (1 RTT on D1 / remote Postgres).
 */
export async function readAcceleratorEntitiesForHydration(
  ctx: AlgorithmContext,
  nodeKeys: readonly Readonly<{ kind: string; id: string }>[],
  edgeKeys: readonly Readonly<{ kind: string; id: string }>[],
  temporal?: AcceleratorTemporalReadWindow,
): Promise<AcceleratorHydratedEntities> {
  const uniqueNodeIds = [...new Set(nodeKeys.map((key) => key.id))];
  const uniqueEdgeIds = [...new Set(edgeKeys.map((key) => key.id))];
  if (uniqueNodeIds.length === 0 && uniqueEdgeIds.length === 0) {
    return { nodes: [], edges: [] };
  }
  const requestedNodes = new Set(
    nodeKeys.map((key) => JSON.stringify([key.kind, key.id])),
  );
  const requestedEdges = new Set(
    edgeKeys.map((key) => JSON.stringify([key.kind, key.id])),
  );

  const query = withPinnedReadInstant(() => {
    const now = currentReadInstant();
    const mode = temporal?.mode ?? "current";
    const asOf = temporal?.mode === "asOf" ? temporal.asOf : undefined;
    const nodeFilter = compileTemporalFilter({
      mode,
      asOf,
      tableAlias: "n",
      currentTimestamp: now,
    });
    const edgeFilter = compileTemporalFilter({
      mode,
      asOf,
      tableAlias: "e",
      currentTimestamp: now,
    });
    const branches = [
      ...(uniqueNodeIds.length === 0 ?
        []
      : [
          sql`
            SELECT
              'node' AS entity_type,
              n.id,
              n.kind,
              CAST(NULL AS TEXT) AS from_kind,
              CAST(NULL AS TEXT) AS from_id,
              CAST(NULL AS TEXT) AS to_kind,
              CAST(NULL AS TEXT) AS to_id,
              n.props,
              n.version,
              n.valid_from,
              n.valid_to,
              n.created_at,
              n.updated_at,
              n.deleted_at
            FROM ${ctx.schema.nodesTable} n
            WHERE n.graph_id = ${ctx.graphId}
              AND ${ctx.dialect.inListParameter(sql`n.id`, sql`${ctx.dialect.packListValue(uniqueNodeIds)}`, { negated: false, elementType: undefined })}
              AND ${nodeFilter}
          `,
        ]),
      ...(uniqueEdgeIds.length === 0 ?
        []
      : [
          sql`
            SELECT
              'edge' AS entity_type,
              e.id,
              e.kind,
              e.from_kind,
              e.from_id,
              e.to_kind,
              e.to_id,
              e.props,
              CAST(NULL AS INTEGER) AS version,
              e.valid_from,
              e.valid_to,
              e.created_at,
              e.updated_at,
              e.deleted_at
            FROM ${ctx.schema.edgesTable} e
            WHERE e.graph_id = ${ctx.graphId}
              AND ${ctx.dialect.inListParameter(sql`e.id`, sql`${ctx.dialect.packListValue(uniqueEdgeIds)}`, { negated: false, elementType: undefined })}
              AND ${edgeFilter}
          `,
        ]),
    ];
    return sql.join(branches, sql` UNION ALL `);
  });

  const rows = await ctx.backend.execute<HydrationUnionRow>(
    asCompiledReadRowsSql(query),
  );
  const nodes: Node[] = [];
  const edges: Edge[] = [];
  for (const row of rows) {
    if (row.entity_type === "node") {
      if (requestedNodes.has(JSON.stringify([row.kind, row.id]))) {
        nodes.push(
          rowToNode({
            id: row.id,
            kind: row.kind,
            props: row.props,
            version: row.version ?? 1,
            valid_from: row.valid_from ?? undefined,
            valid_to: row.valid_to ?? undefined,
            created_at: row.created_at,
            updated_at: row.updated_at,
            deleted_at: row.deleted_at ?? undefined,
          }),
        );
      }
    } else if (
      row.from_kind !== null &&
      row.from_id !== null &&
      row.to_kind !== null &&
      row.to_id !== null &&
      requestedEdges.has(JSON.stringify([row.kind, row.id]))
    ) {
      edges.push(
        rowToEdge({
          id: row.id,
          kind: row.kind,
          from_kind: row.from_kind,
          from_id: row.from_id,
          to_kind: row.to_kind,
          to_id: row.to_id,
          props: row.props,
          valid_from: row.valid_from ?? undefined,
          valid_to: row.valid_to ?? undefined,
          created_at: row.created_at,
          updated_at: row.updated_at,
          deleted_at: row.deleted_at ?? undefined,
        }),
      );
    }
  }
  return { nodes, edges };
}

export type AcceleratorHydratedNodeRow = Readonly<{
  id: string;
  kind: string;
  props: StoreNodeRow["props"];
  version: number;
  valid_from: string | null;
  valid_to: string | null;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
}>;

/**
 * Hydrates full raw node rows for a set of `(kind, id)` keys in **one single
 * flat non-recursive SQL SELECT** using the dialect's `inListParameter`
 * (`= ANY($1)` on PostgreSQL/PGlite, `json_each` on SQLite).
 */
export async function readAcceleratorNodeRowsByKeys(
  ctx: AlgorithmContext,
  keys: readonly Readonly<{ kind: string; id: string }>[],
  temporal?: AcceleratorTemporalReadWindow,
): Promise<readonly AcceleratorHydratedNodeRow[]> {
  if (keys.length === 0) return [];
  const uniqueIds = [...new Set(keys.map((key) => key.id))];
  const requested = new Set(
    keys.map((key) => JSON.stringify([key.kind, key.id])),
  );
  const query = withPinnedReadInstant(() => {
    const now = currentReadInstant();
    const nodeFilter = compileTemporalFilter({
      mode: temporal?.mode ?? "current",
      asOf: temporal?.mode === "asOf" ? temporal.asOf : undefined,
      tableAlias: "n",
      currentTimestamp: now,
    });
    return sql`
      SELECT
        n.id,
        n.kind,
        n.props,
        n.version,
        n.valid_from,
        n.valid_to,
        n.created_at,
        n.updated_at,
        n.deleted_at
      FROM ${ctx.schema.nodesTable} n
      WHERE n.graph_id = ${ctx.graphId}
        AND ${ctx.dialect.inListParameter(sql`n.id`, sql`${ctx.dialect.packListValue(uniqueIds)}`, { negated: false, elementType: undefined })}
        AND ${nodeFilter}
    `;
  });
  const rows = await ctx.backend.execute<AcceleratorHydratedNodeRow>(
    asCompiledReadRowsSql(query),
  );
  return rows.filter((row) =>
    requested.has(JSON.stringify([row.kind, row.id])),
  );
}

/** Reads the current `identityClosure` table for delta sync after identity writes. */
export async function readAcceleratorIdentityClosure(
  ctx: AlgorithmContext,
): Promise<readonly AcceleratorIdentityClosureRow[]> {
  return readIdentityClosureSafe(ctx);
}

/**
 * Lightweight aggregate fingerprint for detecting mutations or valid-time
 * boundary crossings on stores without the `revisionChanges` journal installed.
 */
export async function readAcceleratorLiveFingerprint(
  ctx: AlgorithmContext,
  options: Readonly<{ includeEndedValidTime?: boolean | undefined }> = {},
): Promise<AcceleratorLiveFingerprint> {
  const includeEnded = options.includeEndedValidTime === true;
  const queries = withPinnedReadInstant(() => {
    const now = currentReadInstant();
    const mode = includeEnded ? "includeEnded" : "current";
    const nodeFilter = compileTemporalFilter({
      mode,
      tableAlias: "n",
      currentTimestamp: now,
    });
    const edgeFilter = compileTemporalFilter({
      mode,
      tableAlias: "e",
      currentTimestamp: now,
    });
    return {
      nodesQuery: sql`
        SELECT
          COUNT(*) AS cnt,
          COALESCE(SUM(n.version), 0) AS vsum,
          MAX(n.updated_at) AS max_upd,
          COUNT(n.valid_from) AS vf_cnt,
          COUNT(n.valid_to) AS vt_cnt
        FROM ${ctx.schema.nodesTable} n
        WHERE n.graph_id = ${ctx.graphId}
          AND ${nodeFilter}
      `,
      edgesQuery: sql`
        SELECT
          COUNT(*) AS cnt,
          MAX(e.updated_at) AS max_upd,
          COALESCE(SUM(LENGTH(CAST(e.props AS TEXT))), 0) AS props_len_sum,
          COUNT(e.valid_from) AS vf_cnt,
          COUNT(e.valid_to) AS vt_cnt
        FROM ${ctx.schema.edgesTable} e
        WHERE e.graph_id = ${ctx.graphId}
          AND ${edgeFilter}
      `,
    };
  });

  const nodeRows = await ctx.backend.execute<
    Readonly<{
      cnt: number | string;
      vsum: number | string | null;
      max_upd: Date | string | null;
      vf_cnt: number | string;
      vt_cnt: number | string;
    }>
  >(asCompiledReadRowsSql(queries.nodesQuery));
  const edgeRows = await ctx.backend.execute<
    Readonly<{
      cnt: number | string;
      max_upd: Date | string | null;
      props_len_sum: number | string | null;
      vf_cnt: number | string;
      vt_cnt: number | string;
    }>
  >(asCompiledReadRowsSql(queries.edgesQuery));

  let identityCount = 0;
  if (ctx.registry.identity !== undefined) {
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
    } catch (error) {
      if (!isMissingTableError(error)) throw error;
    }
  }

  function formatUpdatedAt(value: Date | string | null | undefined): string {
    if (value === null || value === undefined) return "";
    return value instanceof Date ? value.toISOString() : value;
  }

  return {
    nodeCount: Number(nodeRows[0]?.cnt ?? 0),
    nodeVersionSum: Number(nodeRows[0]?.vsum ?? 0),
    nodeMaxUpdatedAt: formatUpdatedAt(nodeRows[0]?.max_upd),
    edgeCount: Number(edgeRows[0]?.cnt ?? 0),
    edgeMaxUpdatedAt: formatUpdatedAt(edgeRows[0]?.max_upd),
    edgePropsLengthSum: Number(edgeRows[0]?.props_len_sum ?? 0),
    identityCount,
    nodeValidFromCount: Number(nodeRows[0]?.vf_cnt ?? 0),
    nodeValidToCount: Number(nodeRows[0]?.vt_cnt ?? 0),
    edgeValidFromCount: Number(edgeRows[0]?.vf_cnt ?? 0),
    edgeValidToCount: Number(edgeRows[0]?.vt_cnt ?? 0),
  };
}
