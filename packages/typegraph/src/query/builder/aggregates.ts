/**
 * Aggregate and HAVING Helper Functions
 *
 * Provides factory functions for creating aggregate expressions (COUNT, SUM, etc.)
 * and HAVING clause predicates for use in GROUP BY queries.
 */
import {
  type AggregateComparisonPredicate,
  type AggregateExpr,
  type AggregateFunction,
  type ComparisonOp,
  type FieldRef,
  type ValueType,
} from "../ast";
import { jsonPointer } from "../json-pointer";
import { type AggregateAliasMap } from "./executable-aggregate-query";
import {
  type AggregateOptions,
  type AnyFilteredAggregateExpr,
  assertAggregateOptions,
  type FilteredAggregateComparison,
  type FilteredAggregateExpr,
} from "./filtered-aggregate";

// ============================================================
// Aggregate Helpers
// ============================================================

/** What a count reads: the alias's id, or one property. */
export type AggregateCountField<
  Alias extends string,
  Property extends string,
> = FieldRef<
  unknown,
  Alias,
  readonly ["id"] | readonly ["props"],
  readonly [Property]
>;

/** One property of an alias. */
export type AggregatePropertyField<
  Alias extends string,
  Property extends string,
> = FieldRef<unknown, Alias, readonly ["props"], readonly [Property]>;

/** Aggregate options as the implementations see them, whatever the query. */
type AnyAggregateOptions = AggregateOptions<never, string>;

function propertyField(
  alias: string,
  field: string,
  valueType?: ValueType,
): FieldRef {
  return {
    __type: "field_ref",
    alias,
    path: ["props"],
    jsonPointer: jsonPointer([field]),
    ...(valueType === undefined ? {} : { valueType }),
  };
}

function buildAggregate<Function extends AggregateFunction>(
  aggregateFunction: Function,
  operand: FieldRef,
  options: AnyAggregateOptions | undefined,
): AggregateExpr<Function> | FilteredAggregateExpr<Function, FieldRef, never> {
  const aggregate: AggregateExpr<Function> = {
    __type: "aggregate",
    function: aggregateFunction,
    field: operand,
  };
  if (options === undefined) return aggregate;
  assertAggregateOptions(aggregateFunction, options);
  return { __type: "filtered_aggregate", aggregate, where: options.where };
}

function buildCount<Function extends "count" | "countDistinct">(
  aggregateFunction: Function,
  alias: string,
  fieldOrOptions: string | AnyAggregateOptions | undefined,
  options: AnyAggregateOptions | undefined,
): AggregateExpr<Function> | FilteredAggregateExpr<Function, FieldRef, never> {
  const field = typeof fieldOrOptions === "string" ? fieldOrOptions : undefined;
  return buildAggregate(
    aggregateFunction,
    field ?
      propertyField(alias, field)
    : { __type: "field_ref", alias, path: ["id"], valueType: "string" },
    typeof fieldOrOptions === "object" ? fieldOrOptions : options,
  );
}

/**
 * Creates a COUNT aggregate expression.
 *
 * @param alias - The node or edge alias to count
 * @param field - Optional field to count (defaults to counting nodes by ID)
 * @param options - `where` counts only the rows its predicate holds for
 *
 * @example
 * ```typescript
 * // COUNT all persons
 * count("p")
 *
 * // COUNT persons with email field
 * count("p", "email")
 *
 * // COUNT only the persons a predicate holds for, in the same scan
 * count("p", { where: (p) => p.isHighRisk.eq(true) })
 * ```
 */
export function count<
  const Alias extends string,
  const Property extends string,
>(
  alias: Alias,
  field?: Property,
): AggregateExpr<"count", AggregateCountField<Alias, Property>>;
export function count<
  const Alias extends string,
  Aliases extends AggregateAliasMap,
>(
  alias: Alias,
  options: AggregateOptions<Aliases, Alias>,
): FilteredAggregateExpr<"count", AggregateCountField<Alias, string>, Aliases>;
export function count<
  const Alias extends string,
  const Property extends string,
  Aliases extends AggregateAliasMap,
>(
  alias: Alias,
  field: Property,
  options: AggregateOptions<Aliases, Alias>,
): FilteredAggregateExpr<
  "count",
  AggregateCountField<Alias, Property>,
  Aliases
>;
export function count(
  alias: string,
  fieldOrOptions?: string | AnyAggregateOptions,
  options?: AnyAggregateOptions,
): AggregateExpr<"count"> | FilteredAggregateExpr<"count", FieldRef, never> {
  return buildCount("count", alias, fieldOrOptions, options);
}

/**
 * Creates a COUNT DISTINCT aggregate expression.
 *
 * @param alias - The node or edge alias to count
 * @param field - Optional field to count distinct values of
 * @param options - `where` counts only the rows its predicate holds for
 */
export function countDistinct<
  const Alias extends string,
  const Property extends string,
>(
  alias: Alias,
  field?: Property,
): AggregateExpr<"countDistinct", AggregateCountField<Alias, Property>>;
export function countDistinct<
  const Alias extends string,
  Aliases extends AggregateAliasMap,
>(
  alias: Alias,
  options: AggregateOptions<Aliases, Alias>,
): FilteredAggregateExpr<
  "countDistinct",
  AggregateCountField<Alias, string>,
  Aliases
>;
export function countDistinct<
  const Alias extends string,
  const Property extends string,
  Aliases extends AggregateAliasMap,
>(
  alias: Alias,
  field: Property,
  options: AggregateOptions<Aliases, Alias>,
): FilteredAggregateExpr<
  "countDistinct",
  AggregateCountField<Alias, Property>,
  Aliases
>;
export function countDistinct(
  alias: string,
  fieldOrOptions?: string | AnyAggregateOptions,
  options?: AnyAggregateOptions,
):
  | AggregateExpr<"countDistinct">
  | FilteredAggregateExpr<"countDistinct", FieldRef, never> {
  return buildCount("countDistinct", alias, fieldOrOptions, options);
}

/**
 * Creates a COUNT aggregate expression over an edge alias.
 *
 * Counts edges directly, without joining back to the target node table.
 * This has different semantics from `count(targetAlias)`:
 *
 * - `countEdges(edgeAlias)` — counts live edges, regardless of target-node
 *   temporal state. If a target node's `validTo` is in the past while its
 *   incident edges are still live, those edges are still counted.
 * - `count(targetAlias)` — counts edges whose target node is currently
 *   valid under the query's temporal mode.
 *
 * For the common case ("how many follow relationships does this user
 * have?") the edge-count semantics is what you want, and the compiler
 * can skip the target-node join entirely — measurably faster on
 * full-graph aggregates where the join dominates cost.
 *
 * @example
 * ```typescript
 * store
 *   .query()
 *   .from("User", "u")
 *   .optionalTraverse("follows", "e", { expand: "none" })
 *   .to("User", "target")
 *   .groupByNode("u")
 *   .aggregate({
 *     name: field("u", "name"),
 *     // counts edges — skips the target-node join
 *     followCount: countEdges("e"),
 *   })
 *   .execute();
 * ```
 */
export function countEdges<const Alias extends string>(
  edgeAlias: Alias,
): AggregateExpr<"count", FieldRef<unknown, Alias>> {
  return count(edgeAlias);
}

/**
 * Creates a COUNT DISTINCT aggregate expression over an edge alias.
 * See {@link countEdges} for semantics.
 *
 * Distinct-on-edge-id is equivalent to `countEdges` when the query
 * surface produces each edge exactly once, but stays meaningful under
 * polymorphic expansions and ontology-driven edge fan-outs where the
 * same edge can appear multiple times in the join output.
 */
export function countDistinctEdges<const Alias extends string>(
  edgeAlias: Alias,
): AggregateExpr<"countDistinct", FieldRef<unknown, Alias>> {
  return countDistinct(edgeAlias);
}

/**
 * Creates a SUM aggregate expression.
 *
 * @param alias - The node or edge alias
 * @param field - The numeric field to sum
 * @param options - `where` aggregates only the rows its predicate holds for
 */
export function sum<const Alias extends string, const Property extends string>(
  alias: Alias,
  field: Property,
): AggregateExpr<"sum", AggregatePropertyField<Alias, Property>>;
export function sum<
  const Alias extends string,
  const Property extends string,
  Aliases extends AggregateAliasMap,
>(
  alias: Alias,
  field: Property,
  options: AggregateOptions<Aliases, Alias>,
): FilteredAggregateExpr<
  "sum",
  AggregatePropertyField<Alias, Property>,
  Aliases
>;
export function sum(
  alias: string,
  field: string,
  options?: AnyAggregateOptions,
): AggregateExpr<"sum"> | FilteredAggregateExpr<"sum", FieldRef, never> {
  return buildAggregate("sum", propertyField(alias, field, "number"), options);
}

/**
 * Creates an AVG aggregate expression.
 *
 * @param alias - The node or edge alias
 * @param field - The numeric field to average
 * @param options - `where` aggregates only the rows its predicate holds for
 */
export function avg<const Alias extends string, const Property extends string>(
  alias: Alias,
  field: Property,
): AggregateExpr<"avg", AggregatePropertyField<Alias, Property>>;
export function avg<
  const Alias extends string,
  const Property extends string,
  Aliases extends AggregateAliasMap,
>(
  alias: Alias,
  field: Property,
  options: AggregateOptions<Aliases, Alias>,
): FilteredAggregateExpr<
  "avg",
  AggregatePropertyField<Alias, Property>,
  Aliases
>;
export function avg(
  alias: string,
  field: string,
  options?: AnyAggregateOptions,
): AggregateExpr<"avg"> | FilteredAggregateExpr<"avg", FieldRef, never> {
  return buildAggregate("avg", propertyField(alias, field, "number"), options);
}

/**
 * Creates a MIN aggregate expression.
 *
 * @param alias - The node or edge alias
 * @param field - The field to find minimum of
 * @param options - `where` aggregates only the rows its predicate holds for
 */
export function min<const Alias extends string, const Property extends string>(
  alias: Alias,
  field: Property,
): AggregateExpr<"min", AggregatePropertyField<Alias, Property>>;
export function min<
  const Alias extends string,
  const Property extends string,
  Aliases extends AggregateAliasMap,
>(
  alias: Alias,
  field: Property,
  options: AggregateOptions<Aliases, Alias>,
): FilteredAggregateExpr<
  "min",
  AggregatePropertyField<Alias, Property>,
  Aliases
>;
export function min(
  alias: string,
  field: string,
  options?: AnyAggregateOptions,
): AggregateExpr<"min"> | FilteredAggregateExpr<"min", FieldRef, never> {
  return buildAggregate("min", propertyField(alias, field), options);
}

/**
 * Creates a MAX aggregate expression.
 *
 * @param alias - The node or edge alias
 * @param field - The field to find maximum of
 * @param options - `where` aggregates only the rows its predicate holds for
 */
export function max<const Alias extends string, const Property extends string>(
  alias: Alias,
  field: Property,
): AggregateExpr<"max", AggregatePropertyField<Alias, Property>>;
export function max<
  const Alias extends string,
  const Property extends string,
  Aliases extends AggregateAliasMap,
>(
  alias: Alias,
  field: Property,
  options: AggregateOptions<Aliases, Alias>,
): FilteredAggregateExpr<
  "max",
  AggregatePropertyField<Alias, Property>,
  Aliases
>;
export function max(
  alias: string,
  field: string,
  options?: AnyAggregateOptions,
): AggregateExpr<"max"> | FilteredAggregateExpr<"max", FieldRef, never> {
  return buildAggregate("max", propertyField(alias, field), options);
}

/**
 * Creates a field reference for use in aggregate.
 *
 * @param alias - The node alias
 * @param path - Path to the field. Use "id" for node ID, "kind" for node kind,
 *               or the property name directly (e.g., "title", "year").
 *
 * @example
 * ```typescript
 * field("p", "id")      // Node ID
 * field("p", "kind")    // Node kind
 * field("p", "title")   // Property field
 * field("p", "nested", "field")  // Nested property
 * ```
 */
export function field<
  Value = unknown,
  const Alias extends string = string,
  const PropertyPath extends readonly string[] = readonly string[],
>(
  alias: Alias,
  ...path: PropertyPath
): FieldRef<
  Value,
  Alias,
  readonly ["id"] | readonly ["kind"] | readonly ["props"],
  PropertyPath
> {
  if (path.length === 0 || path[0] === "id") {
    return {
      __type: "field_ref",
      alias,
      path: ["id"],
      valueType: "string",
    };
  }
  if (path[0] === "kind") {
    return {
      __type: "field_ref",
      alias,
      path: ["kind"],
      valueType: "string",
    };
  }
  if (path[0] === "props") {
    throw new Error(
      `field(): Do not include "props" in the path. Use field("${alias}", ${path
        .slice(1)
        .map((p) => `"${p}"`)
        .join(", ")}) instead.`,
    );
  }
  return {
    __type: "field_ref",
    alias,
    path: ["props"],
    jsonPointer: jsonPointer(path),
  };
}

// ============================================================
// HAVING Helpers
// ============================================================

/**
 * Creates a HAVING predicate that compares an aggregate to a value.
 *
 * @param aggregate - The aggregate expression (count, sum, avg, etc.)
 * @param op - The comparison operator
 * @param value - The value to compare against
 *
 * @example
 * ```typescript
 * // HAVING COUNT(*) > 10
 * having(count("p"), "gt", 10)
 *
 * // HAVING AVG(salary) >= 50000
 * having(avg("p", "salary"), "gte", 50000)
 * ```
 */
export function having<Aliases extends AggregateAliasMap>(
  aggregate: FilteredAggregateExpr<AggregateFunction, FieldRef, Aliases>,
  op: ComparisonOp,
  value: number | string | boolean,
): FilteredAggregateComparison<Aliases>;
export function having(
  aggregate: AggregateExpr,
  op: ComparisonOp,
  value: number | string | boolean,
): AggregateComparisonPredicate;
export function having(
  aggregate: AggregateExpr | AnyFilteredAggregateExpr,
  op: ComparisonOp,
  value: number | string | boolean,
): AggregateComparisonPredicate | FilteredAggregateComparison<never> {
  return compareAggregate(aggregate, op, value);
}

function compareAggregate(
  aggregate: AggregateExpr | AnyFilteredAggregateExpr,
  op: ComparisonOp,
  value: number | string | boolean,
): AggregateComparisonPredicate | FilteredAggregateComparison<never> {
  const comparison = {
    op,
    value: {
      __type: "literal",
      value,
      valueType: typeof value === "number" ? "number" : "string",
    },
  } as const;
  return aggregate.__type === "aggregate" ?
      { __type: "aggregate_comparison", aggregate, ...comparison }
    : { __type: "filtered_aggregate_comparison", aggregate, ...comparison };
}

/**
 * Creates a HAVING predicate: aggregate > value
 */
export function havingGt<Aliases extends AggregateAliasMap>(
  aggregate: FilteredAggregateExpr<AggregateFunction, FieldRef, Aliases>,
  value: number,
): FilteredAggregateComparison<Aliases>;
export function havingGt(
  aggregate: AggregateExpr,
  value: number,
): AggregateComparisonPredicate;
export function havingGt(
  aggregate: AggregateExpr | AnyFilteredAggregateExpr,
  value: number,
): AggregateComparisonPredicate | FilteredAggregateComparison<never> {
  return compareAggregate(aggregate, "gt", value);
}

/**
 * Creates a HAVING predicate: aggregate >= value
 */
export function havingGte<Aliases extends AggregateAliasMap>(
  aggregate: FilteredAggregateExpr<AggregateFunction, FieldRef, Aliases>,
  value: number,
): FilteredAggregateComparison<Aliases>;
export function havingGte(
  aggregate: AggregateExpr,
  value: number,
): AggregateComparisonPredicate;
export function havingGte(
  aggregate: AggregateExpr | AnyFilteredAggregateExpr,
  value: number,
): AggregateComparisonPredicate | FilteredAggregateComparison<never> {
  return compareAggregate(aggregate, "gte", value);
}

/**
 * Creates a HAVING predicate: aggregate < value
 */
export function havingLt<Aliases extends AggregateAliasMap>(
  aggregate: FilteredAggregateExpr<AggregateFunction, FieldRef, Aliases>,
  value: number,
): FilteredAggregateComparison<Aliases>;
export function havingLt(
  aggregate: AggregateExpr,
  value: number,
): AggregateComparisonPredicate;
export function havingLt(
  aggregate: AggregateExpr | AnyFilteredAggregateExpr,
  value: number,
): AggregateComparisonPredicate | FilteredAggregateComparison<never> {
  return compareAggregate(aggregate, "lt", value);
}

/**
 * Creates a HAVING predicate: aggregate <= value
 */
export function havingLte<Aliases extends AggregateAliasMap>(
  aggregate: FilteredAggregateExpr<AggregateFunction, FieldRef, Aliases>,
  value: number,
): FilteredAggregateComparison<Aliases>;
export function havingLte(
  aggregate: AggregateExpr,
  value: number,
): AggregateComparisonPredicate;
export function havingLte(
  aggregate: AggregateExpr | AnyFilteredAggregateExpr,
  value: number,
): AggregateComparisonPredicate | FilteredAggregateComparison<never> {
  return compareAggregate(aggregate, "lte", value);
}

/**
 * Creates a HAVING predicate: aggregate = value
 */
export function havingEq<Aliases extends AggregateAliasMap>(
  aggregate: FilteredAggregateExpr<AggregateFunction, FieldRef, Aliases>,
  value: number,
): FilteredAggregateComparison<Aliases>;
export function havingEq(
  aggregate: AggregateExpr,
  value: number,
): AggregateComparisonPredicate;
export function havingEq(
  aggregate: AggregateExpr | AnyFilteredAggregateExpr,
  value: number,
): AggregateComparisonPredicate | FilteredAggregateComparison<never> {
  return compareAggregate(aggregate, "eq", value);
}
