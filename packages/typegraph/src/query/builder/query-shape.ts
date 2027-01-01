/**
 * The structural identity of a query: everything that can reach the SQL text
 * its compiler emits, with the operand values that cannot lifted out.
 *
 * {@link describeQueryShape} walks an AST once and returns a canonical `key`
 * plus the lifted values in walk order. Two queries with equal keys compile,
 * under one compile environment, to the same SQL text and the same parameter
 * list apart from the lifted values. {@link liftQueryLiterals} runs the SAME
 * walk and also rebuilds the AST with a placeholder in each lifted position,
 * so the order and the eligibility of a slot are decided in exactly one
 * place.
 *
 * What is lifted, and why it is safe:
 *
 * - A lifted operand keeps the literal node it sits in, so it compiles through
 *   the literal path: same casts, same extraction, same text. Only the bound
 *   value becomes a placeholder ({@link LiteralSlot}). The operand's declared
 *   `valueType` and JavaScript type, which do choose casts, are in the key.
 * - Everything else is written into the key verbatim: limits (the compiler
 *   does arithmetic on them), list arity where the dialect emits one
 *   placeholder per element, empty lists, JSON pointers, kinds, booleans and
 *   numbers of a database expression (emitted as SQL text).
 * - A query the walk does not describe is refused (`undefined`) and compiles
 *   as it always has: vector, full-text and relevance predicates, recorded
 *   reads, `param()` references and structured JSON literals.
 *
 * Every string is length-prefixed and every node is tagged, so the key is
 * injective: no literal, alias or kind name can imitate structure. Every node
 * type is handled by an exhaustive `switch`, and `_everyAstKeyIsWalked` fails
 * to compile when a node gains a property this module does not read.
 */
import { type Assert, type Equal } from "../../utils/type-assert";
import {
  type AggregateExpr,
  type AggregateOrderSpec,
  type ArrayPredicate,
  type BetweenPredicate,
  type ComparisonPredicate,
  type ComposableQuery,
  type FieldRef,
  type GroupBySpec,
  type LiteralValue,
  type NodePredicate,
  type ObjectPredicate,
  type OrderSpec,
  type ParameterRef,
  type PredicateExpression,
  type ProjectedField,
  type Projection,
  type QueryAst,
  type QueryStart,
  type SelectiveField,
  type SetOperation,
  type StringPredicate,
  type TemporalOptions,
  type Traversal,
  type VariableLengthSpec,
} from "../ast";
import {
  compileStringPattern,
  resolveComparisonValueType,
} from "../compiler/predicates";
import {
  type CollectExpressionNode,
  type CollectOrder,
  type DatabaseExpression,
  type DatabaseExpressionNode,
  isCollectRecordOperand,
} from "../expressions";
import { isParameterRef } from "../predicates";
import { Placeholder } from "../sql-fragment";

/**
 * The most operand values one shape lifts. A PostgreSQL `IN` list emits one
 * placeholder per element, so an unbounded list would retain an unbounded
 * statement per arity.
 */
const MAX_LIFTED_VALUES = 256;

/** The longest key worth retaining, in UTF-16 units. */
const MAX_SHAPE_KEY_LENGTH = 16_384;

const SLOT_NAME_PREFIX = "__typegraph_literal_";

/** The binding name of the `index`th lifted value. */
export function literalSlotName(index: number): string {
  return `${SLOT_NAME_PREFIX}${index}__`;
}

/**
 * The placeholder standing in for a lifted operand value. The compiler may
 * bind it and nothing else: every way a compile step could consume the value
 * instead (string or numeric coercion, JSON encoding) throws, so a lifted
 * value that would have influenced the SQL text fails the lifted compile and
 * the query compiles from its real values.
 */
class LiteralSlot extends Placeholder {
  [Symbol.toPrimitive](): never {
    return refuseSlotRead(this.name);
  }

  toJSON(): never {
    return refuseSlotRead(this.name);
  }
}

function refuseSlotRead(name: string): never {
  throw new TypeError(`Lifted literal "${name}" was read at compile time`);
}

export type QueryShape = Readonly<{
  key: string;
  /** Lifted operand values, in walk order; index `i` binds slot `i`. */
  values: readonly unknown[];
  /** Slot names whose value is a whole list the dialect packs. */
  listSlots: ReadonlyMap<string, undefined>;
}>;

export type QueryShapeOptions = Readonly<{
  /** Whether the dialect binds a literal `IN` list as one packed value. */
  packsLiteralLists: boolean;
}>;

type ShapeWalk = QueryShapeOptions & {
  key: string;
  readonly values: unknown[];
  readonly listSlots: Map<string, undefined>;
  /** Scope symbols in first-seen order: a key names a scope by its ordinal. */
  readonly scopes: symbol[];
  /** Whether the walk rebuilds the AST around placeholders. */
  readonly lifting: boolean;
  refused: boolean;
};

/** Describes `query`, or `undefined` when its SQL may depend on its values. */
export function describeQueryShape(
  query: ComposableQuery,
  options: QueryShapeOptions,
): QueryShape | undefined {
  const walk = createWalk(options, false);
  walkComposable(walk, query);
  if (
    walk.refused ||
    walk.values.length > MAX_LIFTED_VALUES ||
    walk.key.length > MAX_SHAPE_KEY_LENGTH
  )
    return undefined;
  return walk;
}

/** `query` with a placeholder in each position {@link describeQueryShape} lifts. */
export function liftQueryLiterals<Query extends ComposableQuery>(
  query: Query,
  options: QueryShapeOptions,
): Query {
  return walkComposable(createWalk(options, true), query) as Query;
}

function createWalk(options: QueryShapeOptions, lifting: boolean): ShapeWalk {
  return {
    packsLiteralLists: options.packsLiteralLists,
    key: "",
    values: [],
    listSlots: new Map(),
    scopes: [],
    lifting,
    refused: false,
  };
}

/** Reads a flag the walk's own calls set, which control flow cannot see. */
function isRefused(walk: ShapeWalk): boolean {
  return walk.refused;
}

// ============================================================
// Key encoding
// ============================================================

function text(walk: ShapeWalk, value: string | undefined): void {
  walk.key += value === undefined ? "~" : `${value.length}:${value}`;
}

/**
 * Opens a list. The terminator keeps the count apart from a length prefix that
 * follows it: without one, `[1` before `93:` reads the same as `[19` before
 * `3:`.
 */
function count(walk: ShapeWalk, length: number): void {
  walk.key += `[${length};`;
}

function texts(walk: ShapeWalk, values: readonly string[]): void {
  count(walk, values.length);
  for (const value of values) text(walk, value);
}

function flag(walk: ShapeWalk, value: boolean | undefined): void {
  walk.key +=
    value === undefined ? "~"
    : value ? "1"
    : "0";
}

function numeric(walk: ShapeWalk, value: number | undefined): void {
  walk.key +=
    value === undefined ? "~"
      // `String(-0)` is "0", but a driver binds the two differently.
    : Object.is(value, -0) ? "-0;"
    : `${value};`;
}

function scope(walk: ShapeWalk, identity: symbol | undefined): void {
  if (identity === undefined) {
    walk.key += "~";
    return;
  }
  const known = walk.scopes.indexOf(identity);
  walk.key += `${known === -1 ? walk.scopes.push(identity) - 1 : known};`;
}

// ============================================================
// Lifted values
// ============================================================

function lift(walk: ShapeWalk, value: unknown): string {
  const name = literalSlotName(walk.values.length);
  walk.values.push(value);
  return name;
}

/**
 * A slot in a position the AST types as a plain value. The cast is the one
 * place a placeholder enters such a position: the compiler interpolates the
 * value into a fragment, where a placeholder is a parameter like any other.
 */
function slotAs<Value>(name: string): Value {
  return new LiteralSlot(name) as unknown as Value;
}

/** Whether a literal binds as one scalar, whatever its value. */
function isLiftable(literal: LiteralValue): boolean {
  const type = typeof literal.value;
  return type === "string" || type === "number" || type === "boolean";
}

function walkLiteral(walk: ShapeWalk, literal: LiteralValue): LiteralValue {
  if (!isLiftable(literal)) {
    walk.refused = true;
    return literal;
  }
  text(walk, typeof literal.value);
  text(walk, literal.valueType);
  const slot = lift(walk, literal.value);
  return walk.lifting ? { ...literal, value: slotAs(slot) } : literal;
}

function walkLiterals<Literals extends readonly LiteralValue[]>(
  walk: ShapeWalk,
  literals: Literals,
): Literals {
  count(walk, literals.length);
  const lifted = literals.map((literal) => walkLiteral(walk, literal));
  return walk.lifting ? (lifted as unknown as Literals) : literals;
}

/**
 * A non-empty literal list the dialect packs into one bound value: lifted
 * whole, as the list `param()` form emits it, so its arity never reaches the
 * key. A list the literal compile refuses (mixed or structured types) is
 * refused here, so that compile states the refusal.
 */
function walkPackedList(
  walk: ShapeWalk,
  field: FieldRef,
  literals: readonly [LiteralValue, ...LiteralValue[]],
): ParameterRef | undefined {
  const [first] = literals;
  const valueType = resolveComparisonValueType(field, first);
  if (
    valueType === "array" ||
    valueType === "object" ||
    literals.some(
      (literal) =>
        !isLiftable(literal) || literal.valueType !== first.valueType,
    )
  ) {
    walk.refused = true;
    return undefined;
  }
  walk.key += "P";
  text(walk, first.valueType);
  const name = lift(
    walk,
    literals.map((literal) => literal.value),
  );
  walk.listSlots.set(name, undefined);
  return walk.lifting ? { __type: "parameter", name, valueType } : undefined;
}

function walkBound(
  walk: ShapeWalk,
  bound: LiteralValue | ParameterRef,
): LiteralValue | ParameterRef {
  if (!isParameterRef(bound)) return walkLiteral(walk, bound);
  walk.refused = true;
  return bound;
}

// ============================================================
// Fields and expressions
// ============================================================

function walkField(walk: ShapeWalk, field: FieldRef): void {
  walk.key += "f";
  text(walk, field.alias);
  texts(walk, field.path);
  text(walk, field.jsonPointer);
  text(walk, field.valueType);
  text(walk, field.elementType);
  flag(walk, field.nullable);
}

function walkAggregate(
  walk: ShapeWalk,
  aggregate: AggregateExpr,
): AggregateExpr {
  walk.key += "g";
  text(walk, aggregate.function);
  walkField(walk, aggregate.field);
  const filter = walkOptionalPredicate(walk, aggregate.filter);
  return walk.lifting && filter !== undefined ?
      { ...aggregate, filter }
    : aggregate;
}

function walkExpression<Expression extends DatabaseExpression>(
  walk: ShapeWalk,
  expression: Expression,
): Expression {
  walk.key += "x";
  text(walk, expression.valueType);
  flag(walk, expression.nullable);
  scope(walk, expression.scopeIdentity);
  // An object field's expression is a proxy that refuses property names its
  // schema does not declare, so optional properties are read only if present.
  text(
    walk,
    "arrayElementType" in expression ? expression.arrayElementType : undefined,
  );
  text(
    walk,
    "elementValueType" in expression ? expression.elementValueType : undefined,
  );
  const elementFields =
    "elementFields" in expression ? expression.elementFields : undefined;
  if (elementFields === undefined) walk.key += "~";
  else texts(walk, Object.entries(elementFields).flat());
  const node = walkExpressionNode(walk, expression.node);
  return walk.lifting ? { ...expression, node } : expression;
}

function walkExpressionNode(
  walk: ShapeWalk,
  node: DatabaseExpressionNode,
): DatabaseExpressionNode {
  text(walk, node.kind);
  switch (node.kind) {
    case "literal": {
      return walkExpressionLiteral(walk, node);
    }
    case "parameter": {
      walk.refused = true;
      return node;
    }
    case "field": {
      walkField(walk, node.field);
      return node;
    }
    case "arithmetic": {
      text(walk, node.operator);
      const left = walkExpression(walk, node.left);
      const right = walkExpression(walk, node.right);
      return walk.lifting ? { ...node, left, right } : node;
    }
    case "comparison": {
      text(walk, node.operator);
      const left = walkExpression(walk, node.left);
      const right = walkExpression(walk, node.right);
      return walk.lifting ? { ...node, left, right } : node;
    }
    case "array_contains": {
      const array = walkExpression(walk, node.array);
      const element = walkExpression(walk, node.element);
      return walk.lifting ? { ...node, array, element } : node;
    }
    case "boolean": {
      text(walk, node.operator);
      const operands = walkExpressions(walk, node.operands);
      return walk.lifting ? { ...node, operands } : node;
    }
    case "coalesce": {
      const operands = walkExpressions(walk, node.operands);
      return walk.lifting ? { ...node, operands } : node;
    }
    case "not": {
      const operand = walkExpression(walk, node.operand);
      return walk.lifting ? { ...node, operand } : node;
    }
    case "null_check": {
      text(walk, node.operator);
      const operand = walkExpression(walk, node.operand);
      return walk.lifting ? { ...node, operand } : node;
    }
    case "numeric_conversion": {
      const operand = walkExpression(walk, node.operand);
      return walk.lifting ? { ...node, operand } : node;
    }
    case "aggregate": {
      text(walk, node.operator);
      if (node.operand === undefined) {
        walk.key += "~";
        return node;
      }
      const operand = walkExpression(walk, node.operand);
      return walk.lifting ? { ...node, operand } : node;
    }
    case "collect": {
      return walkCollect(walk, node);
    }
    case "conditional": {
      const condition = walkExpression(walk, node.condition);
      const then = walkExpression(walk, node.then);
      const otherwise = walkExpression(walk, node.otherwise);
      return walk.lifting ?
          // This is AST data, never a promise-like runtime object.
          // eslint-disable-next-line unicorn/no-thenable
          { ...node, condition, then, otherwise }
        : node;
    }
    case "outer_reference": {
      scope(walk, node.outerScopeIdentity);
      const expression = walkExpression(walk, node.expression);
      return walk.lifting ? { ...node, expression } : node;
    }
    case "exists_subquery":
    case "scalar_subquery": {
      const subquery = walkQuery(walk, node.subquery);
      return walk.lifting ? { ...node, subquery } : node;
    }
  }
}

/**
 * Strings and dates bind, so they lift; the expression compiler emits a
 * `parameter` node for them exactly as it emits the literal. Booleans and
 * numbers are SQL text, and `undefined` is `NULL`, so each is part of the key.
 */
function walkExpressionLiteral(
  walk: ShapeWalk,
  node: Extract<DatabaseExpressionNode, { kind: "literal" }>,
): DatabaseExpressionNode {
  const { value } = node;
  if (value === undefined) {
    walk.key += "u";
    return node;
  }
  if (typeof value === "boolean") {
    flag(walk, value);
    return node;
  }
  if (typeof value === "number") {
    numeric(walk, value);
    return node;
  }
  if (typeof value === "string" || value instanceof Date) {
    walk.key += typeof value === "string" ? "s" : "d";
    const name = lift(walk, value);
    return walk.lifting ? { kind: "parameter", name } : node;
  }
  walk.refused = true;
  return node;
}

function walkExpressions<Expression extends DatabaseExpression>(
  walk: ShapeWalk,
  expressions: readonly Expression[],
): readonly Expression[] {
  count(walk, expressions.length);
  return expressions.map((expression) => walkExpression(walk, expression));
}

function walkCollect(
  walk: ShapeWalk,
  node: CollectExpressionNode,
): CollectExpressionNode {
  let operand = node.operand;
  if (isCollectRecordOperand(operand)) {
    const entries = Object.entries(operand.fields);
    walk.key += "r";
    count(walk, entries.length);
    const fields = entries.map(([name, expression]) => {
      text(walk, name);
      return [name, walkExpression(walk, expression)] as const;
    });
    if (walk.lifting)
      operand = { kind: "record", fields: Object.fromEntries(fields) };
  } else {
    operand = walkExpression(walk, operand);
  }
  walk.key += node.filter === undefined ? "~" : "w";
  const filter =
    node.filter === undefined ? undefined : walkExpression(walk, node.filter);
  count(walk, node.orderBy.length);
  const orderBy = node.orderBy.map((order): CollectOrder => {
    text(walk, order.direction);
    text(walk, order.nulls);
    return { ...order, expression: walkExpression(walk, order.expression) };
  });
  if (!walk.lifting) return node;
  return {
    ...node,
    operand,
    ...(filter === undefined ? {} : { filter }),
    orderBy,
  };
}

/** A position holding either a field or a database expression. */
function walkFieldOrExpression(
  walk: ShapeWalk,
  source: DatabaseExpression | FieldRef,
): DatabaseExpression | FieldRef {
  if (source.__type === "database_expression")
    return walkExpression(walk, source);
  walkField(walk, source);
  return source;
}

// ============================================================
// Predicates
// ============================================================

function walkPredicate(
  walk: ShapeWalk,
  predicate: PredicateExpression,
): PredicateExpression {
  text(walk, predicate.__type);
  switch (predicate.__type) {
    case "comparison": {
      return walkComparison(walk, predicate);
    }
    case "tuple_comparison": {
      text(walk, predicate.op);
      count(walk, predicate.fields.length);
      for (const field of predicate.fields) walkField(walk, field);
      const values = walkLiterals(walk, predicate.values);
      return walk.lifting ? { ...predicate, values } : predicate;
    }
    case "string_op": {
      return walkStringOperation(walk, predicate);
    }
    case "null_check": {
      text(walk, predicate.op);
      walkField(walk, predicate.field);
      return predicate;
    }
    case "between": {
      return walkBetween(walk, predicate);
    }
    case "array_op": {
      return walkArrayOperation(walk, predicate);
    }
    case "object_op": {
      return walkObjectOperation(walk, predicate);
    }
    case "and":
    case "or": {
      count(walk, predicate.predicates.length);
      const predicates = predicate.predicates.map((operand) =>
        walkPredicate(walk, operand),
      );
      return walk.lifting ? { ...predicate, predicates } : predicate;
    }
    case "not": {
      const operand = walkPredicate(walk, predicate.predicate);
      return walk.lifting ? { ...predicate, predicate: operand } : predicate;
    }
    case "aggregate_comparison": {
      text(walk, predicate.op);
      const aggregate = walkAggregate(walk, predicate.aggregate);
      const value = walkLiteral(walk, predicate.value);
      return walk.lifting ? { ...predicate, aggregate, value } : predicate;
    }
    case "exists": {
      flag(walk, predicate.negated);
      const subquery = walkQuery(walk, predicate.subquery);
      return walk.lifting ? { ...predicate, subquery } : predicate;
    }
    case "in_subquery": {
      flag(walk, predicate.negated);
      walkField(walk, predicate.field);
      const subquery = walkQuery(walk, predicate.subquery);
      return walk.lifting ? { ...predicate, subquery } : predicate;
    }
    case "database_expression_predicate": {
      const expression = walkExpression(walk, predicate.expression);
      return walk.lifting ? { ...predicate, expression } : predicate;
    }
    // Relevance predicates restructure the statement around their limits,
    // strategies and engine-specific scans, and may carry execution semantics
    // on the compiled object.
    case "vector_similarity":
    case "fulltext_match":
    case "relevance_comparison": {
      walk.refused = true;
      return predicate;
    }
  }
}

function walkComparison(
  walk: ShapeWalk,
  predicate: ComparisonPredicate,
): ComparisonPredicate {
  text(walk, predicate.op);
  walkField(walk, predicate.left);
  const { right } = predicate;
  if (Array.isArray(right)) {
    const [first, ...rest] = right;
    if (
      walk.packsLiteralLists &&
      first !== undefined &&
      (predicate.op === "in" || predicate.op === "notIn")
    ) {
      const packed = walkPackedList(walk, predicate.left, [first, ...rest]);
      return packed === undefined ? predicate : { ...predicate, right: packed };
    }
    const literals = walkLiterals(walk, right);
    return walk.lifting ? { ...predicate, right: literals } : predicate;
  }
  switch (right.__type) {
    case "field_ref": {
      walkField(walk, right);
      return predicate;
    }
    case "literal": {
      const literal = walkLiteral(walk, right);
      return walk.lifting ? { ...predicate, right: literal } : predicate;
    }
    case "parameter": {
      walk.refused = true;
      return predicate;
    }
  }
}

function walkStringOperation(
  walk: ShapeWalk,
  predicate: StringPredicate,
): StringPredicate {
  text(walk, predicate.op);
  walkField(walk, predicate.field);
  if (typeof predicate.pattern !== "string") {
    walk.refused = true;
    return predicate;
  }
  // The literal compile binds the escaped, wildcarded pattern, so that is the
  // value lifted; no escaping moves into SQL.
  const slot = lift(
    walk,
    compileStringPattern(predicate.op, predicate.pattern),
  );
  return walk.lifting ? { ...predicate, pattern: slotAs(slot) } : predicate;
}

function walkBetween(
  walk: ShapeWalk,
  predicate: BetweenPredicate,
): BetweenPredicate {
  walkField(walk, predicate.field);
  const lower = walkBound(walk, predicate.lower);
  const upper = walkBound(walk, predicate.upper);
  return walk.lifting ? { ...predicate, lower, upper } : predicate;
}

function walkArrayOperation(
  walk: ShapeWalk,
  predicate: ArrayPredicate,
): ArrayPredicate {
  text(walk, predicate.op);
  walkField(walk, predicate.field);
  numeric(walk, predicate.length);
  if (predicate.values === undefined) {
    walk.key += "~";
    return predicate;
  }
  const values = walkLiterals(walk, predicate.values);
  return walk.lifting ? { ...predicate, values } : predicate;
}

function walkObjectOperation(
  walk: ShapeWalk,
  predicate: ObjectPredicate,
): ObjectPredicate {
  text(walk, predicate.op);
  walkField(walk, predicate.field);
  text(walk, predicate.pointer);
  text(walk, predicate.valueType);
  text(walk, predicate.elementType);
  if (predicate.value === undefined) {
    walk.key += "~";
    return predicate;
  }
  const value = walkLiteral(walk, predicate.value);
  return walk.lifting ? { ...predicate, value } : predicate;
}

function walkOptionalPredicate(
  walk: ShapeWalk,
  predicate: PredicateExpression | undefined,
): PredicateExpression | undefined {
  if (predicate === undefined) {
    walk.key += "~";
    return undefined;
  }
  return walkPredicate(walk, predicate);
}

// ============================================================
// Statements
// ============================================================

function walkComposable(
  walk: ShapeWalk,
  query: ComposableQuery,
): ComposableQuery {
  if (!("__type" in query)) {
    walk.key += "Q";
    return walkQuery(walk, query);
  }
  walk.key += "S";
  text(walk, query.operator);
  const left = walkComposable(walk, query.left);
  const right = walkComposable(walk, query.right);
  // The compiler finds an expression's output column by object identity, which
  // no key can state: two equal expressions may be projected under two names.
  if (
    query.orderBy?.some(
      (order) => order.field.__type === "database_expression",
    ) === true
  )
    walk.refused = true;
  const orderBy = walkOrderBy(walk, query.orderBy);
  numeric(walk, query.limit);
  const offset = walkOffset(walk, query.offset);
  if (!walk.lifting) return query;
  return {
    ...query,
    left,
    right,
    ...(orderBy === undefined ? {} : { orderBy }),
    ...(offset === undefined ? {} : { offset }),
  };
}

function walkQuery(walk: ShapeWalk, ast: QueryAst): QueryAst {
  // A recorded pin reads through a caller-supplied relation binding; the
  // others belong to relevance-ordered statements.
  if (
    ast.recordedAsOf !== undefined ||
    ast.reverseSelectionOrder !== undefined ||
    ast.fusion !== undefined
  )
    walk.refused = true;
  if (walk.refused) return ast;

  walk.key += "q";
  scope(walk, ast.expressionScope);
  text(walk, ast.graphId);
  text(walk, ast.start.alias);
  texts(walk, ast.start.kinds);
  text(walk, ast.start.expansion);
  count(walk, ast.predicates.length);
  const predicates = ast.predicates.map((entry): NodePredicate => {
    text(walk, entry.targetAlias);
    text(walk, entry.targetType);
    const expression = walkPredicate(walk, entry.expression);
    return walk.lifting ? { ...entry, expression } : entry;
  });
  // A refused query needs no key: stop before the projection.
  if (isRefused(walk)) return ast;

  count(walk, ast.traversals.length);
  const traversals = ast.traversals.map((traversal) =>
    walkTraversal(walk, traversal),
  );
  const resultPredicate = walkOptionalPredicate(walk, ast.resultPredicate);
  count(walk, ast.projection.fields.length);
  const fields = ast.projection.fields.map((field) =>
    walkProjectedField(walk, field),
  );
  text(walk, ast.temporalMode.mode);
  const temporalMode = walkTemporalMode(walk, ast.temporalMode);
  const orderBy = walkOrderBy(walk, ast.orderBy);
  numeric(walk, ast.limit);
  const offset = walkOffset(walk, ast.offset);
  const groupBy = walkGroupBy(walk, ast.groupBy);
  const having = walkOptionalPredicate(walk, ast.having);
  walkAggregateOrderBy(walk, ast.aggregateOrderBy);
  walkSelectiveFields(walk, ast.selectiveFields);
  if (!walk.lifting) return ast;
  return {
    ...ast,
    predicates,
    traversals,
    projection: { ...ast.projection, fields },
    temporalMode,
    ...(resultPredicate === undefined ? {} : { resultPredicate }),
    ...(orderBy === undefined ? {} : { orderBy }),
    ...(offset === undefined ? {} : { offset }),
    ...(groupBy === undefined ? {} : { groupBy }),
    ...(having === undefined ? {} : { having }),
  };
}

function walkTemporalMode(
  walk: ShapeWalk,
  temporalMode: TemporalOptions,
): TemporalOptions {
  if (temporalMode.asOf === undefined) {
    walk.key += "~";
    return temporalMode;
  }
  walk.key += "t";
  const slot = lift(walk, temporalMode.asOf);
  return walk.lifting ? { ...temporalMode, asOf: slotAs(slot) } : temporalMode;
}

/** An offset only ever binds; whether one is stated is what shapes the SQL. */
function walkOffset(
  walk: ShapeWalk,
  offset: number | undefined,
): number | undefined {
  if (offset === undefined) {
    walk.key += "~";
    return undefined;
  }
  walk.key += "o";
  const slot = lift(walk, offset);
  return walk.lifting ? slotAs(slot) : offset;
}

function walkTraversal(walk: ShapeWalk, traversal: Traversal): Traversal {
  walk.key += "t";
  text(walk, traversal.edgeAlias);
  texts(walk, traversal.edgeKinds);
  if (traversal.inverseEdgeKinds === undefined) walk.key += "~";
  else texts(walk, traversal.inverseEdgeKinds);
  text(walk, traversal.direction);
  text(walk, traversal.nodeAlias);
  texts(walk, traversal.nodeKinds);
  text(walk, traversal.joinFromAlias);
  text(walk, traversal.joinEdgeField);
  flag(walk, traversal.optional);
  flag(walk, traversal.includeIdentityMembers);
  if (traversal.compositionMembership === undefined) walk.key += "~";
  else
    texts(
      walk,
      traversal.compositionMembership.flatMap((rule) => [
        rule.edgeKind,
        rule.membership,
      ]),
    );
  if (traversal.variableLength === undefined) {
    walk.key += "~";
    return traversal;
  }
  const variableLength = walkVariableLength(walk, traversal.variableLength);
  return walk.lifting ? { ...traversal, variableLength } : traversal;
}

function walkVariableLength(
  walk: ShapeWalk,
  spec: VariableLengthSpec,
): VariableLengthSpec {
  walk.key += "v";
  numeric(walk, spec.minDepth);
  numeric(walk, spec.maxDepth);
  flag(walk, spec.exhaustive);
  text(walk, spec.cyclePolicy);
  text(walk, spec.pathAlias);
  text(walk, spec.pathFormat);
  text(walk, spec.depthAlias);
  const { stopExpansion } = spec;
  if (stopExpansion === undefined) {
    walk.key += "~";
    return spec;
  }
  flag(walk, stopExpansion.emitStopNode);
  const expression = walkPredicate(walk, stopExpansion.expression);
  return walk.lifting ?
      { ...spec, stopExpansion: { ...stopExpansion, expression } }
    : spec;
}

function walkProjectedField(
  walk: ShapeWalk,
  field: ProjectedField,
): ProjectedField {
  text(walk, field.outputName);
  text(walk, field.cteAlias);
  flag(walk, field.batchExactDouble);
  const source =
    field.source.__type === "aggregate" ?
      walkAggregate(walk, field.source)
    : walkFieldOrExpression(walk, field.source);
  return walk.lifting ? { ...field, source } : field;
}

function walkOrderBy(
  walk: ShapeWalk,
  orderBy: readonly OrderSpec[] | undefined,
): readonly OrderSpec[] | undefined {
  if (orderBy === undefined) {
    walk.key += "~";
    return undefined;
  }
  count(walk, orderBy.length);
  const orders = orderBy.map((order) => {
    text(walk, order.direction);
    text(walk, order.nulls);
    const field = walkFieldOrExpression(walk, order.field);
    return walk.lifting ? { ...order, field } : order;
  });
  return orders;
}

function walkGroupBy(
  walk: ShapeWalk,
  groupBy: GroupBySpec | undefined,
): GroupBySpec | undefined {
  if (groupBy === undefined) {
    walk.key += "~";
    return undefined;
  }
  count(walk, groupBy.fields.length);
  const fields = groupBy.fields.map((field) =>
    walkFieldOrExpression(walk, field),
  );
  return walk.lifting ? { ...groupBy, fields } : groupBy;
}

function walkAggregateOrderBy(
  walk: ShapeWalk,
  orderBy: readonly AggregateOrderSpec[] | undefined,
): void {
  if (orderBy === undefined) {
    walk.key += "~";
    return;
  }
  count(walk, orderBy.length);
  for (const order of orderBy) {
    text(walk, order.outputName);
    text(walk, order.direction);
    text(walk, order.nulls);
  }
}

function walkSelectiveFields(
  walk: ShapeWalk,
  fields: readonly SelectiveField[] | undefined,
): void {
  if (fields === undefined) {
    walk.key += "~";
    return;
  }
  count(walk, fields.length);
  for (const field of fields) {
    text(walk, field.alias);
    text(walk, field.field);
    text(walk, field.outputName);
    flag(walk, field.isSystemField);
    text(walk, field.valueType);
  }
}

// ============================================================
// Coverage
// ============================================================

/** The properties the walk reads of each AST node, by node type. */
interface WalkedKeys {
  QueryAst:
    | "aggregateOrderBy"
    | "expressionScope"
    | "fusion"
    | "graphId"
    | "groupBy"
    | "having"
    | "limit"
    | "offset"
    | "orderBy"
    | "predicates"
    | "projection"
    | "recordedAsOf"
    | "resultPredicate"
    | "reverseSelectionOrder"
    | "selectiveFields"
    | "start"
    | "temporalMode"
    | "traversals";
  SetOperation:
    "__type" | "left" | "limit" | "offset" | "operator" | "orderBy" | "right";
  QueryStart: "alias" | "expansion" | "kinds";
  TemporalOptions: "asOf" | "mode";
  NodePredicate: "expression" | "targetAlias" | "targetType";
  Projection: "fields";
  ProjectedField: "batchExactDouble" | "cteAlias" | "outputName" | "source";
  GroupBySpec: "fields";
  OrderSpec: "direction" | "field" | "nulls";
  AggregateOrderSpec: "direction" | "nulls" | "outputName";
  SelectiveField:
    "alias" | "field" | "isSystemField" | "outputName" | "valueType";
  Traversal:
    | "compositionMembership"
    | "direction"
    | "edgeAlias"
    | "edgeKinds"
    | "includeIdentityMembers"
    | "inverseEdgeKinds"
    | "joinEdgeField"
    | "joinFromAlias"
    | "nodeAlias"
    | "nodeKinds"
    | "optional"
    | "variableLength";
  CompositionRule: "edgeKind" | "membership";
  VariableLengthSpec:
    | "cyclePolicy"
    | "depthAlias"
    | "exhaustive"
    | "maxDepth"
    | "minDepth"
    | "pathAlias"
    | "pathFormat"
    | "stopExpansion";
  StopExpansion: "emitStopNode" | "expression";
  // `__value` and `__propertyPath` are type-level phantoms.
  FieldRef:
    | "__propertyPath"
    | "__type"
    | "__value"
    | "alias"
    | "elementType"
    | "jsonPointer"
    | "nullable"
    | "path"
    | "valueType";
  LiteralValue: "__type" | "value" | "valueType";
  AggregateExpr: "__type" | "field" | "filter" | "function";
  CollectOrder: "direction" | "expression" | "nulls";
  CollectRecordOperand: "fields" | "kind";
  // `__value` and `__scope` are type-level phantoms.
  DatabaseExpression:
    | "__scope"
    | "__type"
    | "__value"
    | "arrayElementType"
    | "elementFields"
    | "elementValueType"
    | "node"
    | "nullable"
    | "scopeIdentity"
    | "valueType";
  predicates: {
    comparison: "left" | "op" | "right";
    tuple_comparison: "fields" | "op" | "values";
    string_op: "field" | "op" | "pattern";
    null_check: "field" | "op";
    between: "field" | "lower" | "upper";
    array_op: "field" | "length" | "op" | "values";
    object_op:
      "elementType" | "field" | "op" | "pointer" | "value" | "valueType";
    and: "predicates";
    or: "predicates";
    not: "predicate";
    aggregate_comparison: "aggregate" | "op" | "value";
    exists: "negated" | "subquery";
    in_subquery: "field" | "negated" | "subquery";
    database_expression_predicate: "expression";
  };
  expressions: {
    aggregate: "operand" | "operator";
    arithmetic: "left" | "operator" | "right";
    array_contains: "array" | "element";
    boolean: "operands" | "operator";
    coalesce: "operands";
    collect: "filter" | "operand" | "orderBy";
    comparison: "left" | "operator" | "right";
    conditional: "condition" | "otherwise" | "then";
    exists_subquery: "subquery";
    field: "field";
    literal: "value";
    not: "operand";
    null_check: "operand" | "operator";
    numeric_conversion: "operand";
    outer_reference: "expression" | "outerScopeIdentity";
    parameter: "name";
    scalar_subquery: "subquery";
  };
}

/** Predicates the walk refuses whole, whatever they hold. */
type RefusedPredicate =
  "fulltext_match" | "relevance_comparison" | "vector_similarity";

interface DeclaredKeys {
  QueryAst: keyof QueryAst;
  SetOperation: keyof SetOperation;
  QueryStart: keyof QueryStart;
  TemporalOptions: keyof TemporalOptions;
  NodePredicate: keyof NodePredicate;
  Projection: keyof Projection;
  ProjectedField: keyof ProjectedField;
  GroupBySpec: keyof GroupBySpec;
  OrderSpec: keyof OrderSpec;
  AggregateOrderSpec: keyof AggregateOrderSpec;
  SelectiveField: keyof SelectiveField;
  Traversal: keyof Traversal;
  CompositionRule: keyof NonNullable<
    Traversal["compositionMembership"]
  >[number];
  VariableLengthSpec: keyof VariableLengthSpec;
  StopExpansion: keyof NonNullable<VariableLengthSpec["stopExpansion"]>;
  FieldRef: keyof FieldRef;
  LiteralValue: keyof LiteralValue;
  AggregateExpr: keyof AggregateExpr;
  CollectOrder: keyof CollectOrder;
  CollectRecordOperand: keyof Exclude<
    CollectExpressionNode["operand"],
    DatabaseExpression
  >;
  DatabaseExpression: keyof DatabaseExpression;
  predicates: {
    [Type in Exclude<PredicateExpression["__type"], RefusedPredicate>]: Exclude<
      keyof Extract<PredicateExpression, { __type: Type }>,
      "__type"
    >;
  };
  expressions: {
    [Kind in DatabaseExpressionNode["kind"]]: Exclude<
      keyof Extract<DatabaseExpressionNode, { kind: Kind }>,
      "kind"
    >;
  };
}

// A property added to an AST node must be written into the key (or lifted, or
// refused) before this module compiles again.
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- compile-time assertion
type _everyAstKeyIsWalked = Assert<Equal<WalkedKeys, DeclaredKeys>>;
