import type {
  FieldRef,
  LiteralValue,
  OrderSpec,
  PredicateExpression,
  QueryAst,
} from "@nicia-ai/typegraph/query";
import {
  type AcceleratorHydratedNodeRow,
  type AcceleratorOutcome,
  type AcceleratorQueryInspection,
  type AlgorithmContext,
  type GraphQueryPushdownAccelerator,
  readAcceleratorNodeRowsByKeys,
} from "@nicia-ai/typegraph/store";

import { compareCodePoints } from "./schema-discovery";
import { entityKey, type SemanticCsrSyncManager } from "./sync-manager";
import {
  type BatchTraverseQuerySpec,
  INVALID_U32,
  WasmTrappedError,
} from "./wasm-bridge";

const DEFAULT_MAX_RECURSIVE_DEPTH = 10;
const MAX_EXPLICIT_RECURSIVE_DEPTH = 1000;
const MAX_PUSHED_SEEDS_PER_QUERY = 256;
const DEFAULT_BATCH_MAX_TUPLES = 100_000;

class FallbackToSqlError extends Error {
  constructor() {
    super("Fallback to portable SQL");
    this.name = "FallbackToSqlError";
  }
}

type ExtractedEntityConstraints = Readonly<{
  ids?: readonly string[] | undefined;
  kinds?: readonly string[] | undefined;
  remaining: readonly PredicateExpression[];
}>;

type SimplePropertyFilter = Readonly<{
  op: "eq" | "neq" | "gt" | "gte" | "lt" | "lte" | "in" | "notIn";
  path: readonly string[];
  values: readonly (string | number | boolean)[];
}>;

type PreparedPushdownQuery = Readonly<{
  inspection: AcceleratorQueryInspection;
  ast: QueryAst;
  startAlias: string;
  startKinds: readonly string[];
  startIds: readonly string[];
  nodeAlias: string;
  targetKinds: readonly string[];
  targetFilterIds?: readonly string[] | undefined;
  depthOnePropertyFilters: readonly SimplePropertyFilter[];
  minDepth: number;
  maxDepth: number;
  cyclePolicy: "prevent" | "allow";
  resolveIdentity: boolean;
  fwdMask: bigint;
  invMask: bigint;
  depthAlias?: string | undefined;
  orderBy: readonly OrderSpec[];
  limit?: number | undefined;
  offset?: number | undefined;
}>;

function intersectStrings(
  left: readonly string[] | undefined,
  right: readonly string[],
): readonly string[] {
  if (left === undefined) return [...new Set(right)];
  const rightSet = new Set(right);
  return left.filter((item) => rightSet.has(item));
}

function flattenAndExpressions(
  expr: PredicateExpression,
  out: PredicateExpression[],
): void {
  if (expr.__type === "and") {
    for (const child of expr.predicates) {
      flattenAndExpressions(child, out);
    }
    return;
  }
  out.push(expr);
}

function extractStringLiterals(
  right:
    FieldRef | LiteralValue | LiteralValue[] | Readonly<{ __type: string }>,
): readonly string[] | undefined {
  if (Array.isArray(right)) {
    const out: string[] = [];
    for (const item of right) {
      if (typeof item.value !== "string") {
        return undefined;
      }
      out.push(item.value);
    }
    return out;
  }
  if (right.__type === "literal" && "value" in right) {
    return typeof right.value === "string" ? [right.value] : undefined;
  }
  return undefined;
}

function extractEntityConstraints(
  alias: string,
  expressions: readonly PredicateExpression[],
): ExtractedEntityConstraints | undefined {
  let ids: readonly string[] | undefined;
  let kinds: readonly string[] | undefined;
  const remaining: PredicateExpression[] = [];
  const flat: PredicateExpression[] = [];
  for (const expr of expressions) {
    flattenAndExpressions(expr, flat);
  }

  for (const expr of flat) {
    if (
      expr.__type === "comparison" &&
      expr.left.alias === alias &&
      expr.left.path.length === 1 &&
      (expr.op === "eq" || expr.op === "in")
    ) {
      const field = expr.left.path[0];
      if (field === "id") {
        const values = extractStringLiterals(expr.right);
        if (values === undefined) return undefined;
        ids = intersectStrings(ids, values);
        continue;
      }
      if (field === "kind") {
        const values = extractStringLiterals(expr.right);
        if (values === undefined) return undefined;
        kinds = intersectStrings(kinds, values);
        continue;
      }
    }
    remaining.push(expr);
  }

  return { ids, kinds, remaining };
}

function parseSimplePropertyFilter(
  alias: string,
  expr: PredicateExpression,
): SimplePropertyFilter | undefined {
  if (expr.__type !== "comparison") return undefined;
  if (expr.left.alias !== alias) {
    return undefined;
  }
  const path = expr.left.path;
  if (path.length < 2 || path[0] !== "props") return undefined;
  if (Array.isArray(expr.right)) {
    if (expr.op !== "in" && expr.op !== "notIn") return undefined;
    const values: (string | number | boolean)[] = [];
    for (const item of expr.right) {
      values.push(item.value);
    }
    return { op: expr.op, path: path.slice(1), values };
  }
  if (expr.right.__type !== "literal") return undefined;
  return {
    op: expr.op,
    path: path.slice(1),
    values: [expr.right.value],
  };
}

function isSupportedOrderSpec(
  order: OrderSpec,
  startAlias: string,
  nodeAlias: string,
): boolean {
  if (order.field.__type !== "field_ref") return false;
  const { alias, path, valueType } = order.field;
  if (alias !== startAlias && alias !== nodeAlias) return false;
  if (
    valueType === "object" ||
    valueType === "array" ||
    valueType === "embedding"
  ) {
    return false;
  }
  if (path.length === 0) return false;
  const head = path[0];
  if (head === "props") return path.length >= 2;
  if (
    head === "id" ||
    head === "kind" ||
    head === "version" ||
    head === "created_at" ||
    head === "createdAt" ||
    head === "updated_at" ||
    head === "updatedAt" ||
    head === "valid_from" ||
    head === "validFrom" ||
    head === "valid_to" ||
    head === "validTo" ||
    head === "deleted_at" ||
    head === "deletedAt"
  ) {
    return path.length === 1;
  }
  if (head === "meta" && path.length === 2) {
    return true;
  }
  return false;
}

function preparePushdownQuery(
  inspection: AcceleratorQueryInspection,
  ctx: AlgorithmContext,
  sync: SemanticCsrSyncManager,
): PreparedPushdownQuery | undefined {
  if (sync.exceedsBitmaskCapacity) return undefined;
  if (ctx.recordedReadBinding !== undefined) return undefined;
  if (inspection.graphId !== ctx.graphId) return undefined;
  if (inspection.hasParameterReferences || inspection.isCheckedRead) {
    return undefined;
  }

  const { ast } = inspection;
  if (ast.temporalMode.mode !== "current" || ast.recordedAsOf !== undefined) {
    return undefined;
  }
  if (
    ast.groupBy !== undefined ||
    ast.having !== undefined ||
    ast.resultPredicate !== undefined ||
    ast.aggregateOrderBy !== undefined ||
    ast.reverseSelectionOrder !== undefined ||
    ast.fusion !== undefined
  ) {
    return undefined;
  }
  if (ast.traversals.length !== 1) return undefined;

  const traversal = ast.traversals[0];
  if (traversal === undefined) return undefined;
  const vl = traversal.variableLength;
  if (
    vl === undefined ||
    traversal.optional ||
    traversal.compositionMembership !== undefined ||
    traversal.joinFromAlias !== ast.start.alias ||
    vl.stopExpansion !== undefined ||
    vl.pathAlias !== undefined ||
    vl.pathFormat !== undefined
  ) {
    return undefined;
  }

  // Defer invalid depth combinations to SQL so TypeGraph throws its exact error.
  if (vl.minDepth < 0 || vl.maxDepth > MAX_EXPLICIT_RECURSIVE_DEPTH) {
    return undefined;
  }
  const cyclePolicy = vl.cyclePolicy === "allow" ? "allow" : "prevent";
  if (vl.exhaustive === true && (cyclePolicy === "allow" || vl.maxDepth > 0)) {
    return undefined;
  }
  const maxDepth =
    vl.exhaustive === true ? INVALID_U32
    : vl.maxDepth > 0 ? vl.maxDepth
    : DEFAULT_MAX_RECURSIVE_DEPTH;

  const startAlias = ast.start.alias;
  const nodeAlias = traversal.nodeAlias;

  const startExprs: PredicateExpression[] = [];
  const targetExprs: PredicateExpression[] = [];
  for (const predicate of ast.predicates) {
    if (
      predicate.targetType === "edge" ||
      predicate.targetAlias === traversal.edgeAlias
    ) {
      return undefined;
    }
    if (predicate.targetAlias === startAlias) {
      startExprs.push(predicate.expression);
    } else if (predicate.targetAlias === nodeAlias) {
      targetExprs.push(predicate.expression);
    } else {
      return undefined;
    }
  }

  const startConstraints = extractEntityConstraints(startAlias, startExprs);
  if (
    startConstraints === undefined ||
    startConstraints.remaining.length > 0 ||
    startConstraints.ids === undefined ||
    startConstraints.ids.length > MAX_PUSHED_SEEDS_PER_QUERY
  ) {
    return undefined;
  }

  const startAllowedKinds = startConstraints.kinds;
  const startKinds =
    startAllowedKinds === undefined ?
      ast.start.kinds
    : ast.start.kinds.filter((kind) => startAllowedKinds.includes(kind));

  const targetConstraints = extractEntityConstraints(nodeAlias, targetExprs);
  if (targetConstraints === undefined) return undefined;

  const depthOnePropertyFilters: SimplePropertyFilter[] = [];
  if (targetConstraints.remaining.length > 0) {
    // TypeGraph's recursive.ts applies targetNodePredicates on EVERY intermediate
    // hop. Only depth-1 traversals have no intermediate hops, so JSON props filters
    // on maxDepth >= 2 cleanly fall back to SQL for 100% soundness.
    if (maxDepth !== 1) return undefined;
    for (const expr of targetConstraints.remaining) {
      const parsed = parseSimplePropertyFilter(nodeAlias, expr);
      if (parsed === undefined) return undefined;
      depthOnePropertyFilters.push(parsed);
    }
  }

  const targetAllowedKinds = targetConstraints.kinds;
  const targetKinds =
    targetAllowedKinds === undefined ?
      traversal.nodeKinds
    : traversal.nodeKinds.filter((kind) => targetAllowedKinds.includes(kind));

  const orderBy = ast.orderBy ?? [];
  for (const order of orderBy) {
    if (!isSupportedOrderSpec(order, startAlias, nodeAlias)) {
      return undefined;
    }
  }

  const directKinds = [...new Set(traversal.edgeKinds)];
  const inverseKinds =
    traversal.inverseEdgeKinds === undefined ?
      []
    : [...new Set(traversal.inverseEdgeKinds)];
  const fwdMask =
    traversal.direction === "out" ?
      sync.edgeKindMask(directKinds)
    : sync.edgeKindMask(inverseKinds);
  const invMask =
    traversal.direction === "out" ?
      sync.edgeKindMask(inverseKinds)
    : sync.edgeKindMask(directKinds);

  return {
    inspection,
    ast,
    startAlias,
    startKinds,
    startIds: startConstraints.ids,
    nodeAlias,
    targetKinds,
    targetFilterIds: targetConstraints.ids,
    depthOnePropertyFilters,
    minDepth: vl.minDepth,
    maxDepth,
    cyclePolicy,
    resolveIdentity: traversal.includeIdentityMembers === true,
    fwdMask,
    invMask,
    depthAlias: vl.depthAlias,
    orderBy,
    limit: ast.limit,
    offset: ast.offset,
  };
}

function resolveIndicesForKindsAndIds(
  sync: SemanticCsrSyncManager,
  kinds: readonly string[],
  ids: readonly string[],
): readonly number[] {
  const seen = new Set<number>();
  const out: number[] = [];
  for (const id of ids) {
    for (const kind of kinds) {
      const index = sync.lookupNodeIndex(kind, id);
      if (index !== undefined && !seen.has(index)) {
        seen.add(index);
        out.push(index);
      }
    }
  }
  return out;
}

function parsePropsCached(
  row: AcceleratorHydratedNodeRow,
  cache: WeakMap<AcceleratorHydratedNodeRow, Record<string, unknown>>,
): Record<string, unknown> {
  const cached = cache.get(row);
  if (cached !== undefined) return cached;
  let parsed: Record<string, unknown>;
  if (typeof row.props === "string") {
    try {
      const raw: unknown = JSON.parse(row.props);
      parsed =
        typeof raw === "object" && raw !== null ?
          (raw as Record<string, unknown>)
        : {};
    } catch {
      parsed = {};
    }
  } else {
    parsed = typeof row.props === "object" ? row.props : {};
  }
  cache.set(row, parsed);
  return parsed;
}

function readNestedProperty(
  props: Record<string, unknown>,
  path: readonly string[],
): unknown {
  let current: unknown = props;
  for (const segment of path) {
    if (typeof current !== "object" || current === null) return undefined;
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

function readOrderValue(
  row: AcceleratorHydratedNodeRow,
  field: FieldRef,
  propsCache: WeakMap<AcceleratorHydratedNodeRow, Record<string, unknown>>,
): unknown {
  const path = field.path;
  const head = path[0];
  if (head === "props") {
    return readNestedProperty(parsePropsCached(row, propsCache), path.slice(1));
  }
  const key = head === "meta" ? path[1] : head;
  switch (key) {
    case "id": {
      return row.id;
    }
    case "kind": {
      return row.kind;
    }
    case "version": {
      return row.version;
    }
    case "createdAt":
    case "created_at": {
      return row.created_at;
    }
    case "updatedAt":
    case "updated_at": {
      return row.updated_at;
    }
    case "validFrom":
    case "valid_from": {
      return row.valid_from ?? undefined;
    }
    case "validTo":
    case "valid_to": {
      return row.valid_to ?? undefined;
    }
    case "deletedAt":
    case "deleted_at": {
      return row.deleted_at ?? undefined;
    }
    case undefined:
    default: {
      throw new FallbackToSqlError();
    }
  }
}

function compareScalarsPortable(left: unknown, right: unknown): number {
  if (typeof left === "string" && typeof right === "string") {
    return compareCodePoints(left, right);
  }
  if (typeof left === "number" && typeof right === "number") {
    if (Number.isNaN(left) || Number.isNaN(right)) {
      throw new FallbackToSqlError();
    }
    return (
      left < right ? -1
      : left > right ? 1
      : 0
    );
  }
  if (typeof left === "boolean" && typeof right === "boolean") {
    return (
      left === right ? 0
      : left ? 1
      : -1
    );
  }
  throw new FallbackToSqlError();
}

function matchesSimplePropertyFilter(
  row: AcceleratorHydratedNodeRow,
  filter: SimplePropertyFilter,
  propsCache: WeakMap<AcceleratorHydratedNodeRow, Record<string, unknown>>,
): boolean {
  const actual = readNestedProperty(
    parsePropsCached(row, propsCache),
    filter.path,
  );
  if (actual === undefined || actual === null) return false;
  switch (filter.op) {
    case "eq": {
      return actual === filter.values[0];
    }
    case "neq": {
      return actual !== filter.values[0];
    }
    case "in": {
      return filter.values.includes(actual as string | number | boolean);
    }
    case "notIn": {
      return !filter.values.includes(actual as string | number | boolean);
    }
    case "gt": {
      return compareScalarsPortable(actual, filter.values[0]) > 0;
    }
    case "gte": {
      return compareScalarsPortable(actual, filter.values[0]) >= 0;
    }
    case "lt": {
      return compareScalarsPortable(actual, filter.values[0]) < 0;
    }
    case "lte": {
      return compareScalarsPortable(actual, filter.values[0]) <= 0;
    }
  }
}

function buildMappedSqlRow(
  startAlias: string,
  startRow: AcceleratorHydratedNodeRow,
  nodeAlias: string,
  targetRow: AcceleratorHydratedNodeRow,
  depthAlias: string | undefined,
  depth: number,
): Record<string, unknown> {
  const record: Record<string, unknown> = {
    [`${startAlias}_id`]: startRow.id,
    [`${startAlias}_kind`]: startRow.kind,
    [`${startAlias}_props`]: startRow.props,
    [`${startAlias}_version`]: startRow.version,
    [`${startAlias}_valid_from`]: startRow.valid_from,
    [`${startAlias}_valid_to`]: startRow.valid_to,
    [`${startAlias}_created_at`]: startRow.created_at,
    [`${startAlias}_updated_at`]: startRow.updated_at,
    [`${startAlias}_deleted_at`]: startRow.deleted_at,
    [`${nodeAlias}_id`]: targetRow.id,
    [`${nodeAlias}_kind`]: targetRow.kind,
    [`${nodeAlias}_props`]: targetRow.props,
    [`${nodeAlias}_version`]: targetRow.version,
    [`${nodeAlias}_valid_from`]: targetRow.valid_from,
    [`${nodeAlias}_valid_to`]: targetRow.valid_to,
    [`${nodeAlias}_created_at`]: targetRow.created_at,
    [`${nodeAlias}_updated_at`]: targetRow.updated_at,
    [`${nodeAlias}_deleted_at`]: targetRow.deleted_at,
  };
  if (depthAlias !== undefined) {
    record[depthAlias] = depth;
  }
  return record;
}

type HydratedMatch = Readonly<{
  startRow: AcceleratorHydratedNodeRow;
  targetRow: AcceleratorHydratedNodeRow;
  depth: number;
}>;

async function executePreparedBatch(
  ctx: AlgorithmContext,
  sync: SemanticCsrSyncManager,
  prepared: readonly PreparedPushdownQuery[],
): Promise<AcceleratorOutcome<readonly (readonly unknown[])[]>> {
  try {
    await sync.sync(ctx);
    const engine = sync.engine;
    const handle = sync.handle;
    if (engine === undefined || handle === 0n) {
      return { handled: false };
    }

    const specs: BatchTraverseQuerySpec[] = prepared.map((item) => {
      const seeds = resolveIndicesForKindsAndIds(
        sync,
        item.startKinds,
        item.startIds,
      );
      const targetFilterNodes =
        item.targetFilterIds === undefined ?
          undefined
        : resolveIndicesForKindsAndIds(
            sync,
            item.targetKinds,
            item.targetFilterIds,
          );
      return {
        minDepth: item.minDepth,
        maxDepth: item.maxDepth,
        cyclePolicy: item.cyclePolicy,
        resolveIdentity: item.resolveIdentity,
        targetKindMask: sync.nodeKindMask(item.targetKinds),
        fwdMask: item.fwdMask,
        invMask: item.invMask,
        seeds,
        targetFilterNodes,
      };
    });

    const traversalResult = engine.batchTraverse(
      handle,
      specs,
      DEFAULT_BATCH_MAX_TUPLES,
    );
    if (traversalResult.fallback) {
      return { handled: false };
    }

    const { tuples } = traversalResult;
    if (tuples.length === 0) {
      return {
        handled: true,
        value: prepared.map(() => []),
      };
    }

    // Collect every distinct vertex index referenced across the entire batch
    const uniqueIndexSet = new Set<number>();
    for (const tuple of tuples) {
      uniqueIndexSet.add(tuple.source);
      uniqueIndexSet.add(tuple.target);
    }
    const uniqueIndices = [...uniqueIndexSet];
    const decodedReferences = sync.decodeNodes(uniqueIndices);
    const indexToRef = new Map<
      number,
      Readonly<{ kind: string; id: string }>
    >();
    const keysToHydrate: Readonly<{ kind: string; id: string }>[] = [];
    for (const [position, index] of uniqueIndices.entries()) {
      const ref = decodedReferences[position];
      if (ref !== undefined) {
        indexToRef.set(index, ref);
        keysToHydrate.push(ref);
      }
    }

    // Hydrate ALL distinct start & target nodes in ONE flat non-recursive SQL query!
    const hydratedRows = await readAcceleratorNodeRowsByKeys(
      ctx,
      keysToHydrate,
    );
    const rowByKey = new Map<string, AcceleratorHydratedNodeRow>();
    for (const row of hydratedRows) {
      rowByKey.set(entityKey(row.kind, row.id), row);
    }

    // Bucket matched tuples by query index
    const buckets: HydratedMatch[][] = prepared.map(() => []);
    for (const tuple of tuples) {
      const sourceRef = indexToRef.get(tuple.source);
      const targetRef = indexToRef.get(tuple.target);
      if (sourceRef === undefined || targetRef === undefined) continue;
      const startRow = rowByKey.get(entityKey(sourceRef.kind, sourceRef.id));
      const targetRow = rowByKey.get(entityKey(targetRef.kind, targetRef.id));
      if (startRow === undefined || targetRow === undefined) continue;
      buckets[tuple.queryIdx]?.push({
        startRow,
        targetRow,
        depth: tuple.depth,
      });
    }

    const propsCache = new WeakMap<
      AcceleratorHydratedNodeRow,
      Record<string, unknown>
    >();
    const outputs: (readonly unknown[])[] = [];

    for (const [queryIndex, item] of prepared.entries()) {
      const rawMatches = buckets[queryIndex];
      if (rawMatches === undefined) {
        outputs.push([]);
        continue;
      }

      let matches = rawMatches;
      if (item.depthOnePropertyFilters.length > 0) {
        matches = matches.filter((match) => {
          if (match.depth === 0) return true;
          for (const filter of item.depthOnePropertyFilters) {
            if (
              !matchesSimplePropertyFilter(match.targetRow, filter, propsCache)
            ) {
              return false;
            }
          }
          return true;
        });
      }

      if (item.orderBy.length > 0) {
        matches = [...matches].toSorted((left, right) => {
          for (const order of item.orderBy) {
            const field = order.field as FieldRef;
            const leftNode =
              field.alias === item.startAlias ? left.startRow : left.targetRow;
            const rightNode =
              field.alias === item.startAlias ?
                right.startRow
              : right.targetRow;
            const leftValue = readOrderValue(leftNode, field, propsCache);
            const rightValue = readOrderValue(rightNode, field, propsCache);
            const leftNull = leftValue === undefined || leftValue === null;
            const rightNull = rightValue === undefined || rightValue === null;
            if (leftNull && rightNull) continue;
            const nulls =
              order.nulls ?? (order.direction === "asc" ? "last" : "first");
            if (leftNull) return nulls === "first" ? -1 : 1;
            if (rightNull) return nulls === "first" ? 1 : -1;
            const cmp = compareScalarsPortable(leftValue, rightValue);
            if (cmp !== 0) {
              return order.direction === "asc" ? cmp : -cmp;
            }
          }
          return 0;
        });
      }

      const start = item.offset ?? 0;
      const end = item.limit === undefined ? undefined : start + item.limit;
      const sliced =
        start > 0 || end !== undefined ? matches.slice(start, end) : matches;

      const mappedRows = sliced.map((match) =>
        buildMappedSqlRow(
          item.startAlias,
          match.startRow,
          item.nodeAlias,
          match.targetRow,
          item.depthAlias,
          match.depth,
        ),
      );
      outputs.push(item.inspection.mapRows(mappedRows));
    }

    return { handled: true, value: outputs };
  } catch (error) {
    if (error instanceof FallbackToSqlError) {
      return { handled: false };
    }
    if (error instanceof WasmTrappedError) {
      sync.discardLatchedInstance();
      return { handled: false };
    }
    throw error;
  }
}

/**
 * Builds the `GraphQueryPushdownAccelerator` backed by Blood WASM's
 * `csr_batch_traverse` kernel + single-statement flat SQL node hydration.
 */
export function createBloodCsrQueryPushdown(
  sync: SemanticCsrSyncManager,
): GraphQueryPushdownAccelerator {
  return {
    async executeQuery(
      ctx: AlgorithmContext,
      query: AcceleratorQueryInspection,
    ): Promise<AcceleratorOutcome<readonly unknown[]>> {
      const prepared = preparePushdownQuery(query, ctx, sync);
      if (prepared === undefined) return { handled: false };
      const outcome = await executePreparedBatch(ctx, sync, [prepared]);
      if (!outcome.handled) return { handled: false };
      return { handled: true, value: outcome.value[0] ?? [] };
    },

    async executeBatchOnce(
      ctx: AlgorithmContext,
      queries: readonly AcceleratorQueryInspection[],
      options?: unknown,
    ): Promise<AcceleratorOutcome<readonly (readonly unknown[])[]>> {
      // Strictly all-or-nothing: preserve batchOnce's exact-one-statement contract.
      if (queries.length === 0) return { handled: false };
      if (
        options !== undefined &&
        typeof options === "object" &&
        options !== null &&
        "shareSubgraphs" in options
      ) {
        const share = (options as Readonly<{ shareSubgraphs?: unknown }>)
          .shareSubgraphs;
        if (share !== undefined && typeof share !== "boolean") {
          return { handled: false };
        }
      }
      const prepared: PreparedPushdownQuery[] = [];
      for (const query of queries) {
        const item = preparePushdownQuery(query, ctx, sync);
        if (item === undefined) {
          return { handled: false };
        }
        prepared.push(item);
      }
      return executePreparedBatch(ctx, sync, prepared);
    },
  };
}
