import type {
  DatabaseExpression,
  DatabaseExpressionNode,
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
  type AcceleratorTemporalReadWindow,
  type AlgorithmContext,
  type GraphQueryPushdownAccelerator,
  readAcceleratorNodeRowsByKeys,
} from "@nicia-ai/typegraph/store";

import { compareCodePoints } from "./schema-discovery";
import { entityKey, type SemanticCsrSyncManager } from "./sync-manager";
import { nowMicros, parseRequiredAsOfMicros } from "./temporal";
import {
  type BatchTraverseQuerySpec,
  INVALID_U32,
  WasmTrappedError,
  type WcojEdgeConstraint,
  type WcojVariableSpec,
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

type ResolvedPushdownTemporal = Readonly<{
  asOfUs?: bigint | undefined;
  window: AcceleratorTemporalReadWindow;
}>;

type ExtractedEntityConstraints = Readonly<{
  ids?: readonly string[] | undefined;
  kinds?: readonly string[] | undefined;
  remaining: readonly PredicateExpression[];
}>;

type SimplePropertyFilter = Readonly<{
  alias: string;
  op: "eq" | "neq" | "gt" | "gte" | "lt" | "lte" | "in" | "notIn";
  path: readonly string[];
  values: readonly (string | number | boolean)[];
}>;

type PreparedRecursiveQuery = Readonly<{
  kind: "recursive";
  inspection: AcceleratorQueryInspection;
  ast: QueryAst;
  temporal: ResolvedPushdownTemporal;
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

type WcojOrderedVariable = Readonly<{
  aliases: readonly string[];
  kinds: readonly string[];
  pinnedIds?: readonly string[] | undefined;
  distinctFromMask: number;
}>;

type PreparedWcojQuery = Readonly<{
  kind: "wcoj";
  inspection: AcceleratorQueryInspection;
  ast: QueryAst;
  temporal: ResolvedPushdownTemporal;
  vars: readonly WcojOrderedVariable[];
  aliasToVar: ReadonlyMap<string, number>;
  edges: readonly WcojEdgeConstraint[];
  impossible: boolean;
  requiresNoCrossKindDupIds: boolean;
  propertyFilters: readonly SimplePropertyFilter[];
  orderBy: readonly OrderSpec[];
  limit?: number | undefined;
  offset?: number | undefined;
}>;

type PreparedPushdownQuery = PreparedRecursiveQuery | PreparedWcojQuery;

function resolvePushdownTemporal(
  ast: QueryAst,
  sync: SemanticCsrSyncManager,
): ResolvedPushdownTemporal | undefined {
  if (ast.recordedAsOf !== undefined) return undefined;
  if (ast.temporalMode.mode === "current") {
    return { window: { mode: "current" } };
  }
  if (ast.temporalMode.mode === "asOf") {
    if (ast.temporalMode.asOf === undefined) return undefined;
    if (!sync.temporalIndexEnabled && !sync.hasTemporal) return undefined;
    const asOfUs = parseRequiredAsOfMicros(ast.temporalMode.asOf);
    if (asOfUs === undefined) return undefined;
    return {
      asOfUs,
      window: { mode: "asOf", asOf: ast.temporalMode.asOf },
    };
  }
  return undefined;
}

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

function flattenDbExpressionAnd(
  node: DatabaseExpressionNode,
  out: DatabaseExpressionNode[],
): void {
  if (node.kind === "boolean" && node.operator === "and") {
    for (const operand of node.operands) {
      flattenDbExpressionAnd(operand.node, out);
    }
    return;
  }
  out.push(node);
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
    return { alias, op: expr.op, path: path.slice(1), values };
  }
  if (expr.right.__type !== "literal") return undefined;
  return {
    alias,
    op: expr.op,
    path: path.slice(1),
    values: [expr.right.value],
  };
}

function isSupportedOrderSpec(
  order: OrderSpec,
  allowedAliases: ReadonlySet<string>,
): boolean {
  if (order.field.__type !== "field_ref") return false;
  const { alias, path, valueType } = order.field;
  if (!allowedAliases.has(alias)) return false;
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

function prepareRecursiveQuery(
  inspection: AcceleratorQueryInspection,
  ctx: AlgorithmContext,
  sync: SemanticCsrSyncManager,
): PreparedRecursiveQuery | undefined {
  if (sync.exceedsBitmaskCapacity) return undefined;
  if (ctx.recordedReadBinding !== undefined) return undefined;
  if (inspection.graphId !== ctx.graphId) return undefined;
  if (inspection.hasParameterReferences || inspection.isCheckedRead) {
    return undefined;
  }

  const { ast } = inspection;
  const temporal = resolvePushdownTemporal(ast, sync);
  if (temporal === undefined) return undefined;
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
  if (
    traversal.includeIdentityMembers === true &&
    temporal.window.mode === "asOf"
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

  const allowedOrderAliases = new Set<string>([startAlias, nodeAlias]);
  const orderBy = ast.orderBy ?? [];
  for (const order of orderBy) {
    if (!isSupportedOrderSpec(order, allowedOrderAliases)) {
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
    kind: "recursive",
    inspection,
    ast,
    temporal,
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

function flipComparisonOp(
  op: "eq" | "neq" | "gt" | "gte" | "lt" | "lte",
): "eq" | "neq" | "gt" | "gte" | "lt" | "lte" {
  switch (op) {
    case "gt": {
      return "lt";
    }
    case "gte": {
      return "lte";
    }
    case "lt": {
      return "gt";
    }
    case "lte": {
      return "gte";
    }
    case "eq":
    case "neq": {
      return op;
    }
  }
}

function canonicalPairKey(left: string, right: string): string {
  return left < right ? `${left}\0${right}` : `${right}\0${left}`;
}

function hasCycleOrParallelEdge(
  variableCount: number,
  edges: readonly Readonly<{ src: number; dst: number }>[],
): boolean {
  if (edges.length === 0) return false;
  const parent = Array.from({ length: variableCount }, (_, index) => index);
  const find = (x: number): number => {
    let current = x;
    while (parent[current] !== current) {
      const next = parent[current] ?? current;
      parent[current] = parent[next] ?? next;
      current = next;
    }
    return current;
  };
  for (const edge of edges) {
    const ra = find(edge.src);
    const rb = find(edge.dst);
    if (ra === rb) return true;
    parent[ra] = rb;
  }
  return false;
}

/**
 * Detects non-recursive cyclic or diamond multi-traversal queries eligible for
 * Worst-Case Optimal Join (WCOJ / Leapfrog Triejoin) execution inside WASM.
 */
function prepareWcojQuery(
  inspection: AcceleratorQueryInspection,
  ctx: AlgorithmContext,
  sync: SemanticCsrSyncManager,
): PreparedWcojQuery | undefined {
  if (sync.exceedsBitmaskCapacity) return undefined;
  if (ctx.recordedReadBinding !== undefined) return undefined;
  if (inspection.graphId !== ctx.graphId) return undefined;
  if (
    inspection.hasParameterReferences ||
    inspection.isCheckedRead ||
    inspection.readsEdgeAlias
  ) {
    return undefined;
  }

  const { ast } = inspection;
  const temporal = resolvePushdownTemporal(ast, sync);
  if (temporal === undefined) return undefined;
  if (
    ast.groupBy !== undefined ||
    ast.having !== undefined ||
    ast.aggregateOrderBy !== undefined ||
    ast.reverseSelectionOrder !== undefined ||
    ast.fusion !== undefined
  ) {
    return undefined;
  }
  if (ast.traversals.length < 2 || ast.traversals.length > 6) {
    return undefined;
  }

  const edgeAliases = new Set<string>();
  const aliasKinds = new Map<string, readonly string[]>();
  const allNodeAliases: string[] = [ast.start.alias];
  aliasKinds.set(ast.start.alias, ast.start.kinds);

  for (const traversal of ast.traversals) {
    if (
      traversal.variableLength !== undefined ||
      traversal.optional ||
      traversal.compositionMembership !== undefined ||
      traversal.includeIdentityMembers === true
    ) {
      return undefined;
    }
    edgeAliases.add(traversal.edgeAlias);
    if (!aliasKinds.has(traversal.joinFromAlias)) return undefined;
    if (aliasKinds.has(traversal.nodeAlias)) return undefined;
    aliasKinds.set(traversal.nodeAlias, traversal.nodeKinds);
    allNodeAliases.push(traversal.nodeAlias);
  }

  const pinnedIdsByAlias = new Map<string, readonly string[]>();
  const pinnedKindsByAlias = new Map<string, readonly string[]>();
  const idEqualPairs: Readonly<{ left: string; right: string }>[] = [];
  const kindEqualPairs = new Set<string>();
  const idNeqPairs: Readonly<{ left: string; right: string }>[] = [];
  const propertyFilters: SimplePropertyFilter[] = [];

  const handleFieldVsLiteral = (
    field: FieldRef,
    op: "eq" | "neq" | "gt" | "gte" | "lt" | "lte" | "in" | "notIn",
    values: readonly (string | number | boolean)[],
  ): boolean => {
    if (!aliasKinds.has(field.alias)) return false;
    if (field.path.length === 1 && field.path[0] === "id") {
      if (op !== "eq" && op !== "in") return false;
      const stringValues: string[] = [];
      for (const v of values) {
        if (typeof v !== "string") return false;
        stringValues.push(v);
      }
      pinnedIdsByAlias.set(
        field.alias,
        intersectStrings(pinnedIdsByAlias.get(field.alias), stringValues),
      );
      return true;
    }
    if (field.path.length === 1 && field.path[0] === "kind") {
      if (op !== "eq" && op !== "in") return false;
      const stringValues: string[] = [];
      for (const v of values) {
        if (typeof v !== "string") return false;
        stringValues.push(v);
      }
      pinnedKindsByAlias.set(
        field.alias,
        intersectStrings(pinnedKindsByAlias.get(field.alias), stringValues),
      );
      return true;
    }
    if (field.path.length >= 2 && field.path[0] === "props") {
      propertyFilters.push({
        alias: field.alias,
        op,
        path: field.path.slice(1),
        values,
      });
      return true;
    }
    return false;
  };

  const handleFieldVsField = (
    left: FieldRef,
    op: "eq" | "neq",
    right: FieldRef,
  ): boolean => {
    if (!aliasKinds.has(left.alias) || !aliasKinds.has(right.alias)) {
      return false;
    }
    if (
      left.path.length === 1 &&
      right.path.length === 1 &&
      left.path[0] === "id" &&
      right.path[0] === "id"
    ) {
      if (op === "eq") {
        idEqualPairs.push({ left: left.alias, right: right.alias });
      } else {
        idNeqPairs.push({ left: left.alias, right: right.alias });
      }
      return true;
    }
    if (
      op === "eq" &&
      left.path.length === 1 &&
      right.path.length === 1 &&
      left.path[0] === "kind" &&
      right.path[0] === "kind"
    ) {
      kindEqualPairs.add(canonicalPairKey(left.alias, right.alias));
      return true;
    }
    return false;
  };

  const handleDbExpr = (dbExpr: DatabaseExpression): boolean => {
    const flatNodes: DatabaseExpressionNode[] = [];
    flattenDbExpressionAnd(dbExpr.node, flatNodes);
    for (const node of flatNodes) {
      if (node.kind !== "comparison") return false;
      const leftNode = node.left.node;
      const rightNode = node.right.node;
      if (leftNode.kind === "field" && rightNode.kind === "field") {
        if (node.operator !== "eq" && node.operator !== "neq") return false;
        if (
          !handleFieldVsField(leftNode.field, node.operator, rightNode.field)
        ) {
          return false;
        }
        continue;
      }
      if (leftNode.kind === "field" && rightNode.kind === "literal") {
        const value = rightNode.value;
        if (
          typeof value !== "string" &&
          typeof value !== "number" &&
          typeof value !== "boolean"
        ) {
          return false;
        }
        if (!handleFieldVsLiteral(leftNode.field, node.operator, [value])) {
          return false;
        }
        continue;
      }
      if (leftNode.kind === "literal" && rightNode.kind === "field") {
        const value = leftNode.value;
        if (
          typeof value !== "string" &&
          typeof value !== "number" &&
          typeof value !== "boolean"
        ) {
          return false;
        }
        if (
          !handleFieldVsLiteral(
            rightNode.field,
            flipComparisonOp(node.operator),
            [value],
          )
        ) {
          return false;
        }
        continue;
      }
      return false;
    }
    return true;
  };

  const handlePredicateExpr = (expr: PredicateExpression): boolean => {
    const flat: PredicateExpression[] = [];
    flattenAndExpressions(expr, flat);
    for (const item of flat) {
      if (item.__type === "database_expression_predicate") {
        if (!handleDbExpr(item.expression)) return false;
        continue;
      }
      if (item.__type === "comparison") {
        if (Array.isArray(item.right)) {
          if (item.op !== "in" && item.op !== "notIn") return false;
          const values = item.right.map((lit) => lit.value);
          if (!handleFieldVsLiteral(item.left, item.op, values)) return false;
          continue;
        }
        if (item.right.__type === "literal") {
          if (!handleFieldVsLiteral(item.left, item.op, [item.right.value])) {
            return false;
          }
          continue;
        }
        if (item.right.__type === "field_ref") {
          if (item.op !== "eq" && item.op !== "neq") return false;
          if (!handleFieldVsField(item.left, item.op, item.right)) return false;
          continue;
        }
        return false;
      }
      return false;
    }
    return true;
  };

  for (const predicate of ast.predicates) {
    if (
      predicate.targetType === "edge" ||
      edgeAliases.has(predicate.targetAlias)
    ) {
      return undefined;
    }
    if (!handlePredicateExpr(predicate.expression)) return undefined;
  }
  if (
    ast.resultPredicate !== undefined &&
    !handlePredicateExpr(ast.resultPredicate)
  )
    return undefined;

  // Union-find equivalence classes for aliases equated by `.id`
  const parent = new Map<string, string>(
    allNodeAliases.map((alias) => [alias, alias]),
  );
  const findAlias = (alias: string): string => {
    let current = alias;
    while (parent.get(current) !== current) {
      const next = parent.get(current) ?? current;
      parent.set(current, parent.get(next) ?? next);
      current = next;
    }
    return current;
  };

  let requiresNoCrossKindDupIds = false;
  for (const pair of idEqualPairs) {
    const leftKinds = aliasKinds.get(pair.left) ?? [];
    const rightKinds = aliasKinds.get(pair.right) ?? [];
    const sameSingleKind =
      leftKinds.length === 1 &&
      rightKinds.length === 1 &&
      leftKinds[0] === rightKinds[0];
    if (
      !sameSingleKind &&
      !kindEqualPairs.has(canonicalPairKey(pair.left, pair.right))
    ) {
      requiresNoCrossKindDupIds = true;
    }
    const ra = findAlias(pair.left);
    const rb = findAlias(pair.right);
    if (ra !== rb) parent.set(rb, ra);
  }

  // Group aliases by equivalence class
  const classAliasesMap = new Map<string, string[]>();
  for (const alias of allNodeAliases) {
    const root = findAlias(alias);
    const list = classAliasesMap.get(root);
    if (list === undefined) {
      classAliasesMap.set(root, [alias]);
    } else {
      list.push(alias);
    }
  }
  const classRoots = [...classAliasesMap.keys()];
  const variableCount = classRoots.length;
  if (variableCount < 2 || variableCount > 8) return undefined;

  const rawIndexByRoot = new Map<string, number>();
  for (const [index, root] of classRoots.entries()) {
    rawIndexByRoot.set(root, index);
  }

  // Map traversals onto raw equivalence-class edges and confirm cycle/diamond topology!
  const rawEdges: Readonly<{
    src: number;
    dst: number;
    fwdMask: bigint;
    invMask: bigint;
  }>[] = [];
  for (const traversal of ast.traversals) {
    const source = rawIndexByRoot.get(findAlias(traversal.joinFromAlias));
    const destination = rawIndexByRoot.get(findAlias(traversal.nodeAlias));
    if (source === undefined || destination === undefined) return undefined;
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
    rawEdges.push({ src: source, dst: destination, fwdMask, invMask });
  }

  if (!hasCycleOrParallelEdge(variableCount, rawEdges)) {
    return undefined;
  }

  // Validate orderBy aliases
  const allowedOrderAliases = new Set<string>(allNodeAliases);
  const orderBy = ast.orderBy ?? [];
  for (const order of orderBy) {
    if (!isSupportedOrderSpec(order, allowedOrderAliases)) {
      return undefined;
    }
  }

  // Compute intersected kinds and pinned IDs per raw variable
  let impossible = false;
  const rawVariables = classRoots.map((root) => {
    const aliases = classAliasesMap.get(root) ?? [root];
    let kinds: readonly string[] | undefined;
    let pinnedIds: readonly string[] | undefined;
    for (const alias of aliases) {
      const baseKinds = aliasKinds.get(alias) ?? [];
      const extraKinds = pinnedKindsByAlias.get(alias);
      const effectiveKinds =
        extraKinds === undefined ? baseKinds : (
          baseKinds.filter((k) => extraKinds.includes(k))
        );
      kinds = intersectStrings(kinds, effectiveKinds);
      const aliasPinned = pinnedIdsByAlias.get(alias);
      if (aliasPinned !== undefined) {
        pinnedIds = intersectStrings(pinnedIds, aliasPinned);
      }
    }
    const finalKinds = kinds ?? [];
    if (finalKinds.length === 0 || pinnedIds?.length === 0) {
      impossible = true;
    }
    return { aliases, kinds: finalKinds, pinnedIds };
  });

  // Greedy WCOJ join ordering:
  // 1. Pinned variables first (smallest cardinality).
  // 2. Next variable connected to the MAXIMUM number of already-ordered variables
  //    so closing vertices intersect 2+ sorted adjacency lists via SIMD128!
  const degreeByRaw = Array.from({ length: variableCount }, () => 0);
  for (const edge of rawEdges) {
    degreeByRaw[edge.src] = (degreeByRaw[edge.src] ?? 0) + 1;
    degreeByRaw[edge.dst] = (degreeByRaw[edge.dst] ?? 0) + 1;
  }

  const orderedRawIndices: number[] = [];
  const chosen = new Set<number>();
  while (orderedRawIndices.length < variableCount) {
    let bestRaw = -1;
    let bestScore = -1;
    for (let rawIndex = 0; rawIndex < variableCount; rawIndex++) {
      if (chosen.has(rawIndex)) continue;
      const rv = rawVariables[rawIndex];
      if (rv === undefined) continue;
      let backLinks = 0;
      for (const edge of rawEdges) {
        if (edge.src === rawIndex && chosen.has(edge.dst)) backLinks += 1;
        if (edge.dst === rawIndex && chosen.has(edge.src)) backLinks += 1;
      }
      const pinnedList = rv.pinnedIds;
      const pinBonus =
        pinnedList === undefined ? 0 : (
          10_000 - Math.min(9000, pinnedList.length)
        );
      const score = pinBonus + backLinks * 100 + (degreeByRaw[rawIndex] ?? 0);
      if (score > bestScore) {
        bestScore = score;
        bestRaw = rawIndex;
      }
    }
    if (bestRaw < 0) return undefined;
    chosen.add(bestRaw);
    orderedRawIndices.push(bestRaw);
  }

  const rawToOrdered = new Map<number, number>();
  for (const [orderedIndex, rawIndex] of orderedRawIndices.entries()) {
    rawToOrdered.set(rawIndex, orderedIndex);
  }

  const aliasToVariable = new Map<string, number>();
  const distinctMasks = Array.from({ length: variableCount }, () => 0);
  for (const [orderedIndex, rawIndex] of orderedRawIndices.entries()) {
    const rv = rawVariables[rawIndex];
    if (rv === undefined) continue;
    for (const alias of rv.aliases) {
      aliasToVariable.set(alias, orderedIndex);
    }
  }

  for (const pair of idNeqPairs) {
    const leftVariable = aliasToVariable.get(pair.left);
    const rightVariable = aliasToVariable.get(pair.right);
    if (leftVariable === undefined || rightVariable === undefined)
      return undefined;
    if (leftVariable === rightVariable) {
      impossible = true;
      continue;
    }
    const leftKinds = aliasKinds.get(pair.left) ?? [];
    const rightKinds = aliasKinds.get(pair.right) ?? [];
    const sameSingleKind =
      leftKinds.length === 1 &&
      rightKinds.length === 1 &&
      leftKinds[0] === rightKinds[0];
    if (!sameSingleKind) {
      requiresNoCrossKindDupIds = true;
    }
    const lo = Math.min(leftVariable, rightVariable);
    const hi = Math.max(leftVariable, rightVariable);
    distinctMasks[hi] = (distinctMasks[hi] ?? 0) | (1 << lo);
  }

  const variables: WcojOrderedVariable[] = orderedRawIndices.map(
    (rawIndex, orderedIndex) => {
      const rv = rawVariables[rawIndex];
      return {
        aliases: rv?.aliases ?? [],
        kinds: rv?.kinds ?? [],
        pinnedIds: rv?.pinnedIds,
        distinctFromMask: distinctMasks[orderedIndex] ?? 0,
      };
    },
  );

  const edges: WcojEdgeConstraint[] = rawEdges.map((edge) => ({
    srcVar: rawToOrdered.get(edge.src) ?? 0,
    dstVar: rawToOrdered.get(edge.dst) ?? 0,
    fwdMask: edge.fwdMask,
    invMask: edge.invMask,
  }));

  return {
    kind: "wcoj",
    inspection,
    ast,
    temporal,
    vars: variables,
    aliasToVar: aliasToVariable,
    edges,
    impossible,
    requiresNoCrossKindDupIds,
    propertyFilters,
    orderBy,
    limit: ast.limit,
    offset: ast.offset,
  };
}

function prepareAnyPushdownQuery(
  inspection: AcceleratorQueryInspection,
  ctx: AlgorithmContext,
  sync: SemanticCsrSyncManager,
): PreparedPushdownQuery | undefined {
  return (
    prepareRecursiveQuery(inspection, ctx, sync) ??
    prepareWcojQuery(inspection, ctx, sync)
  );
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

function writeAliasColumns(
  record: Record<string, unknown>,
  alias: string,
  row: AcceleratorHydratedNodeRow,
): void {
  record[`${alias}_id`] = row.id;
  record[`${alias}_kind`] = row.kind;
  record[`${alias}_props`] = row.props;
  record[`${alias}_version`] = row.version;
  record[`${alias}_valid_from`] = row.valid_from;
  record[`${alias}_valid_to`] = row.valid_to;
  record[`${alias}_created_at`] = row.created_at;
  record[`${alias}_updated_at`] = row.updated_at;
  record[`${alias}_deleted_at`] = row.deleted_at;
}

function sortAndSliceMatches<TMatch>(
  matches: readonly TMatch[],
  orderBy: readonly OrderSpec[],
  offset: number | undefined,
  limit: number | undefined,
  getRowForAlias: (
    match: TMatch,
    alias: string,
  ) => AcceleratorHydratedNodeRow | undefined,
  propsCache: WeakMap<AcceleratorHydratedNodeRow, Record<string, unknown>>,
): readonly TMatch[] {
  const ordered =
    orderBy.length === 0 ?
      matches
    : [...matches].toSorted((left, right) => {
        for (const order of orderBy) {
          const field = order.field as FieldRef;
          const leftNode = getRowForAlias(left, field.alias);
          const rightNode = getRowForAlias(right, field.alias);
          if (leftNode === undefined || rightNode === undefined) {
            throw new FallbackToSqlError();
          }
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
  const start = offset ?? 0;
  const end = limit === undefined ? undefined : start + limit;
  return start > 0 || end !== undefined ? ordered.slice(start, end) : ordered;
}

function temporalWindowsMatch(
  left: AcceleratorTemporalReadWindow,
  right: AcceleratorTemporalReadWindow,
): boolean {
  if (left.mode !== right.mode) return false;
  return left.mode === "asOf" && right.mode === "asOf" ?
      left.asOf === right.asOf
    : true;
}

async function executePreparedBatch(
  ctx: AlgorithmContext,
  sync: SemanticCsrSyncManager,
  prepared: readonly PreparedPushdownQuery[],
): Promise<AcceleratorOutcome<readonly (readonly unknown[])[]>> {
  const first = prepared[0];
  if (first === undefined) return { handled: false };

  // All items in a single batchOnce must share one temporal window so hydration
  // stays one flat SQL statement.
  for (const item of prepared) {
    if (!temporalWindowsMatch(first.temporal.window, item.temporal.window)) {
      return { handled: false };
    }
  }

  try {
    await sync.sync(ctx);
    const engine = sync.engine;
    const handle = sync.handle;
    if (engine === undefined || handle === 0n) {
      return { handled: false };
    }

    if (first.temporal.window.mode === "asOf") {
      if (!sync.hasTemporal || sync.hasLossyStoredTimestamp) {
        return { handled: false };
      }
    } else if (sync.hasTemporal && sync.hasLossyStoredTimestamp) {
      return { handled: false };
    }

    // Check cross-kind duplicate ID soundness for every WCOJ item before running
    for (const item of prepared) {
      if (
        item.kind === "wcoj" &&
        item.requiresNoCrossKindDupIds &&
        sync.hasCrossKindDupIds
      ) {
        return { handled: false };
      }
    }

    const effectiveAsOfUs =
      first.temporal.window.mode === "asOf" ? first.temporal.asOfUs
      : sync.hasTemporal ? nowMicros()
      : undefined;

    // Run all WASM traversals & WCOJ matches under the active valid-time window
    type RecursiveBucket = readonly Readonly<{
      source: number;
      target: number;
      depth: number;
    }>[];
    type WcojBucket = Readonly<{
      varCount: number;
      tupleCount: number;
      flatNodes: Uint32Array;
    }>;

    const recursiveResults = new Map<number, RecursiveBucket>();
    const wcojResults = new Map<number, WcojBucket>();
    const uniqueIndexSet = new Set<number>();

    const wasmFallback = await sync.withTemporalWindow(effectiveAsOfUs, () => {
      // 1. Batch all recursive queries in ONE csr_batch_traverse WASM call
      const recSlots: number[] = [];
      const recSpecs: BatchTraverseQuerySpec[] = [];
      for (const [slot, item] of prepared.entries()) {
        if (item.kind !== "recursive") continue;
        recSlots.push(slot);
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
        recSpecs.push({
          minDepth: item.minDepth,
          maxDepth: item.maxDepth,
          cyclePolicy: item.cyclePolicy,
          resolveIdentity: item.resolveIdentity,
          targetKindMask: sync.nodeKindMask(item.targetKinds),
          fwdMask: item.fwdMask,
          invMask: item.invMask,
          seeds,
          targetFilterNodes,
        });
      }

      if (recSpecs.length > 0) {
        const traversalResult = engine.batchTraverse(
          handle,
          recSpecs,
          DEFAULT_BATCH_MAX_TUPLES,
        );
        if (traversalResult.fallback) return true;
        const grouped: Readonly<{
          source: number;
          target: number;
          depth: number;
        }>[][] = recSlots.map(() => []);
        for (const tuple of traversalResult.tuples) {
          grouped[tuple.queryIdx]?.push({
            source: tuple.source,
            target: tuple.target,
            depth: tuple.depth,
          });
          uniqueIndexSet.add(tuple.source);
          uniqueIndexSet.add(tuple.target);
        }
        for (const [index, slot] of recSlots.entries()) {
          recursiveResults.set(slot, grouped[index] ?? []);
        }
      }

      // 2. Run each WCOJ cyclic/diamond query via SIMD128 Leapfrog Triejoin
      for (const [slot, item] of prepared.entries()) {
        if (item.kind !== "wcoj") continue;
        if (item.impossible) {
          wcojResults.set(slot, {
            varCount: item.vars.length,
            tupleCount: 0,
            flatNodes: new Uint32Array(0),
          });
          continue;
        }
        const wasmVariables: WcojVariableSpec[] = [];
        let emptyPin = false;
        for (const v of item.vars) {
          const pinned =
            v.pinnedIds === undefined ?
              undefined
            : resolveIndicesForKindsAndIds(sync, v.kinds, v.pinnedIds);
          if (pinned?.length === 0) {
            emptyPin = true;
          }
          wasmVariables.push({
            nodeKindMask: sync.nodeKindMask(v.kinds),
            distinctFromMask: v.distinctFromMask,
            pinnedIds: pinned,
          });
        }
        if (emptyPin) {
          wcojResults.set(slot, {
            varCount: item.vars.length,
            tupleCount: 0,
            flatNodes: new Uint32Array(0),
          });
          continue;
        }
        const matchResult = engine.wcojMatch(handle, {
          vars: wasmVariables,
          edges: item.edges,
          asOfUs: effectiveAsOfUs,
          resolveIdentity: false,
          maxTuples: DEFAULT_BATCH_MAX_TUPLES,
        });
        if (matchResult.fallback) return true;
        for (const nodeIndex of matchResult.flatNodes) {
          uniqueIndexSet.add(nodeIndex);
        }
        wcojResults.set(slot, {
          varCount: matchResult.varCount,
          tupleCount: matchResult.tupleCount,
          flatNodes: matchResult.flatNodes,
        });
      }
      return false;
    });

    if (wasmFallback) {
      return { handled: false };
    }

    if (uniqueIndexSet.size === 0) {
      return {
        handled: true,
        value: prepared.map(() => []),
      };
    }

    // Decode all distinct vertices across the entire batch in 1 WASM call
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

    // Hydrate ALL distinct nodes across the entire batch in ONE flat SQL query!
    const hydratedRows = await readAcceleratorNodeRowsByKeys(
      ctx,
      keysToHydrate,
      first.temporal.window,
    );
    const rowByKey = new Map<string, AcceleratorHydratedNodeRow>();
    for (const row of hydratedRows) {
      rowByKey.set(entityKey(row.kind, row.id), row);
    }
    const rowByVertex = new Map<number, AcceleratorHydratedNodeRow>();
    for (const [index, ref] of indexToRef.entries()) {
      const row = rowByKey.get(entityKey(ref.kind, ref.id));
      if (row !== undefined) rowByVertex.set(index, row);
    }

    const propsCache = new WeakMap<
      AcceleratorHydratedNodeRow,
      Record<string, unknown>
    >();
    const outputs: (readonly unknown[])[] = [];

    for (const [slot, item] of prepared.entries()) {
      if (item.kind === "recursive") {
        const rawTuples = recursiveResults.get(slot) ?? [];
        const hydrated: Readonly<{
          startRow: AcceleratorHydratedNodeRow;
          targetRow: AcceleratorHydratedNodeRow;
          depth: number;
        }>[] = [];
        for (const tuple of rawTuples) {
          const startRow = rowByVertex.get(tuple.source);
          const targetRow = rowByVertex.get(tuple.target);
          if (startRow === undefined || targetRow === undefined) continue;
          if (item.depthOnePropertyFilters.length > 0 && tuple.depth > 0) {
            let passed = true;
            for (const filter of item.depthOnePropertyFilters) {
              if (!matchesSimplePropertyFilter(targetRow, filter, propsCache)) {
                passed = false;
                break;
              }
            }
            if (!passed) continue;
          }
          hydrated.push({ startRow, targetRow, depth: tuple.depth });
        }
        const finalMatches = sortAndSliceMatches(
          hydrated,
          item.orderBy,
          item.offset,
          item.limit,
          (match, alias) =>
            alias === item.startAlias ? match.startRow : match.targetRow,
          propsCache,
        );
        const mappedRows = finalMatches.map((match) => {
          const record: Record<string, unknown> = {};
          writeAliasColumns(record, item.startAlias, match.startRow);
          writeAliasColumns(record, item.nodeAlias, match.targetRow);
          if (item.depthAlias !== undefined) {
            record[item.depthAlias] = match.depth;
          }
          return record;
        });
        outputs.push(item.inspection.mapRows(mappedRows));
      } else {
        const raw = wcojResults.get(slot);
        if (raw === undefined || raw.tupleCount === 0) {
          outputs.push([]);
          continue;
        }
        const hydrated: (readonly AcceleratorHydratedNodeRow[])[] = [];
        for (let tIndex = 0; tIndex < raw.tupleCount; tIndex++) {
          const base = tIndex * raw.varCount;
          const rowsForVariables: AcceleratorHydratedNodeRow[] = [];
          let complete = true;
          for (let vIndex = 0; vIndex < raw.varCount; vIndex++) {
            const nodeIndex = raw.flatNodes[base + vIndex];
            const row =
              nodeIndex === undefined ? undefined : rowByVertex.get(nodeIndex);
            if (row === undefined) {
              complete = false;
              break;
            }
            rowsForVariables.push(row);
          }
          if (!complete) continue;
          let passed = true;
          for (const filter of item.propertyFilters) {
            const vIndex = item.aliasToVar.get(filter.alias);
            const row =
              vIndex === undefined ? undefined : rowsForVariables[vIndex];
            if (
              row === undefined ||
              !matchesSimplePropertyFilter(row, filter, propsCache)
            ) {
              passed = false;
              break;
            }
          }
          if (passed) hydrated.push(rowsForVariables);
        }

        const finalMatches = sortAndSliceMatches(
          hydrated,
          item.orderBy,
          item.offset,
          item.limit,
          (rowsForVariables, alias) => {
            const vIndex = item.aliasToVar.get(alias);
            return vIndex === undefined ? undefined : rowsForVariables[vIndex];
          },
          propsCache,
        );
        const mappedRows = finalMatches.map((rowsForVariables) => {
          const record: Record<string, unknown> = {};
          for (const [vIndex, vSpec] of item.vars.entries()) {
            const row = rowsForVariables[vIndex];
            if (row === undefined) continue;
            for (const alias of vSpec.aliases) {
              writeAliasColumns(record, alias, row);
            }
          }
          return record;
        });
        outputs.push(item.inspection.mapRows(mappedRows));
      }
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
 * Builds the `GraphQueryPushdownAccelerator` backed by the WASM
 * `csr_batch_traverse` and `csr_wcoj_match` kernels + single-statement flat SQL
 * node hydration.
 */
export function createCsrQueryPushdown(
  sync: SemanticCsrSyncManager,
): GraphQueryPushdownAccelerator {
  return {
    async executeQuery(
      ctx: AlgorithmContext,
      query: AcceleratorQueryInspection,
    ): Promise<AcceleratorOutcome<readonly unknown[]>> {
      const prepared = prepareAnyPushdownQuery(query, ctx, sync);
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
        const item = prepareAnyPushdownQuery(query, ctx, sync);
        if (item === undefined) {
          return { handled: false };
        }
        prepared.push(item);
      }
      return executePreparedBatch(ctx, sync, prepared);
    },
  };
}
