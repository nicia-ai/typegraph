/**
 * Aggregates that carry their own predicate.
 *
 * `count("p", { where: (p) => p.active.eq(true) })` is written before any
 * query exists to say what `p` is, so the free function keeps the callback and
 * `aggregate()` / `having()` run it with the accessor `whereNode()` /
 * `whereEdge()` would hand out for that alias. What they put in the query is an
 * ordinary `AggregateExpr` whose `filter` holds the resulting predicate; an
 * unresolved aggregate has its own `__type`, so it cannot be mistaken for one.
 */
import {
  type AnyEdgeType,
  type AnyNodeType,
  type KindEntity,
} from "../../core/types";
import { ConfigurationError } from "../../errors";
import {
  type AggregateExpr,
  type AggregateFunction,
  type ComparisonOp,
  type FieldRef,
  type LiteralValue,
  type PredicateExpression,
} from "../ast";
import { type Predicate } from "../predicates";
import { type SchemaIntrospector } from "../schema-introspector";
import { type AggregateAliasMap } from "./executable-aggregate-query";
import { type EdgeAccessor, type NodeAccessor } from "./types";
import { refuseMisplacedRelevancePredicate } from "./validation";

/**
 * The accessor an aggregate's `where` callback receives: what `whereNode()` or
 * `whereEdge()` passes for the same alias of the same query.
 *
 * Written outside `aggregate()` or `having()` the callback has no query to
 * take its alias's schema from, and sees only `id` and `kind`.
 */
export type AggregateFilterAccessor<
  Aliases extends AggregateAliasMap,
  Alias extends string,
> =
  [Aliases] extends [never] ? never
  : string extends keyof Aliases ?
    Pick<EdgeAccessor<AnyEdgeType>, "id" | "kind">
  : Alias extends keyof Aliases ?
    Aliases[Alias]["type"] extends infer Type ?
      Type extends AnyNodeType ? NodeAccessor<Type>
      : Type extends AnyEdgeType ? EdgeAccessor<Type>
      : never
    : never
  : never;

/** Options of `count`, `countDistinct`, `sum`, `avg`, `min` and `max`. */
export type AggregateOptions<
  Aliases extends AggregateAliasMap,
  Alias extends string,
> = Readonly<{
  /** Aggregates only the rows of the group this predicate holds for. */
  where: (accessor: AggregateFilterAccessor<Aliases, Alias>) => Predicate;
}>;

/** An aggregate with a `where` callback, as `count("p", { where })` returns it. */
export type FilteredAggregateExpr<
  Function extends AggregateFunction,
  Field extends FieldRef,
  Aliases extends AggregateAliasMap,
> = Readonly<{
  __type: "filtered_aggregate";
  aggregate: AggregateExpr<Function, Field>;
  where: AggregateOptions<Aliases, Field["alias"]>["where"];
  /** Type-level only: the aliases of the query this aggregate belongs to. */
  __aliases?: (aliases: Aliases) => void;
}>;

/** A filtered aggregate of any query. */
export type AnyFilteredAggregateExpr = FilteredAggregateExpr<
  AggregateFunction,
  FieldRef,
  never
>;

/** A comparison on a filtered aggregate, for `having()`. */
export type FilteredAggregateComparison<Aliases extends AggregateAliasMap> =
  Readonly<{
    __type: "filtered_aggregate_comparison";
    aggregate: FilteredAggregateExpr<AggregateFunction, FieldRef, Aliases>;
    op: ComparisonOp;
    value: LiteralValue;
  }>;

/** The outputs `aggregate({...})` accepts, before their filters are resolved. */
export type AggregateFields = Record<
  string,
  FieldRef | AggregateExpr | AnyFilteredAggregateExpr
>;

/** Refuses aggregate options that are not exactly `{ where: callback }`. */
export function assertAggregateOptions(
  operation: AggregateFunction,
  options: unknown,
): void {
  const entries =
    typeof options === "object" && options !== null ?
      Object.entries(options)
    : [];
  const [only] = entries;
  if (
    entries.length === 1 &&
    only?.[0] === "where" &&
    typeof only[1] === "function"
  )
    return;
  throw new ConfigurationError(
    `${operation}() options must be exactly { where: (alias) => predicate }.`,
    {
      code: "AGGREGATE_OPTIONS_INVALID",
      operation,
      options: entries.map(([key]) => key),
    },
  );
}

/** The accessor and kinds a filtered aggregate's alias has in one query. */
export type AggregateFilterScope = Readonly<{
  accessor: object;
  /** Whether the alias's properties are read through `field(name)`. */
  dynamic: boolean;
  entity: KindEntity;
  kindNames: readonly string[];
}>;

/** Runs a filtered aggregate's callback and checks the predicate it returns. */
export function resolveAggregateFilter(
  filtered: AnyFilteredAggregateExpr,
  scope: AggregateFilterScope | undefined,
  introspector: SchemaIntrospector,
): PredicateExpression {
  const { alias } = filtered.aggregate.field;
  const operation = filtered.aggregate.function;
  if (scope === undefined)
    throw new ConfigurationError(
      `${operation}("${alias}", { where }): "${alias}" is not an alias of this query.`,
      { code: "AGGREGATE_FILTER_ALIAS_UNKNOWN", alias, operation },
    );
  const where = filtered.where as (accessor: unknown) => unknown;
  const predicate = where(
    refuseUnknownProperties(filtered.aggregate, scope, introspector),
  );
  if (!isPredicate(predicate))
    throw new ConfigurationError(
      `${operation}("${alias}", { where }): the callback must return a predicate built from its argument, such as p.age.gt(30).`,
      { code: "AGGREGATE_FILTER_INVALID", alias, operation },
      {
        suggestion:
          "Database expressions are not accepted here; aggregate a conditional expression with aggregate((e) => ({ ... })) instead.",
      },
    );
  refuseMisplacedRelevancePredicate(predicate.__expr, "aggregate_filter");
  return predicate.__expr;
}

function isPredicate(value: unknown): value is Predicate {
  return typeof value === "object" && value !== null && "__expr" in value;
}

const SYSTEM_PROPERTIES = {
  edge: new Set(["id", "kind", "fromId", "toId", "$meta"]),
  node: new Set(["id", "kind", "$fulltext", "$meta"]),
} as const satisfies Record<KindEntity, ReadonlySet<string>>;

/**
 * The accessor with every undeclared property refused when it is read. Only a
 * closed property set proves a name cannot be stored: an open schema may hold
 * any key. A dynamic alias's `field(name)` already refuses undeclared names.
 */
function refuseUnknownProperties(
  aggregate: AggregateExpr,
  { accessor, dynamic, entity, kindNames }: AggregateFilterScope,
  introspector: SchemaIntrospector,
): object {
  const closed =
    entity === "edge" ?
      introspector.hasClosedEdgePropertySet(kindNames)
    : introspector.hasClosedPropertySet(kindNames);
  if (dynamic || !closed) return accessor;

  const { alias } = aggregate.field;
  return new Proxy(accessor, {
    get: (target, property): unknown => {
      const value: unknown = Reflect.get(target, property);
      // The accessor itself answers symbols and promise/JSON probes with
      // undefined.
      if (value === undefined || typeof property === "symbol") return value;
      const known =
        SYSTEM_PROPERTIES[entity].has(property) ||
        (entity === "edge" ?
          introspector.hasDeclaredEdgeField(kindNames, property)
        : introspector.hasDeclaredField(kindNames, property));
      if (known) return value;
      throw new ConfigurationError(
        `${aggregate.function}("${alias}", { where }): "${property}" is not a property declared by this ${entity} alias.`,
        {
          code: "AGGREGATE_FILTER_FIELD_UNKNOWN",
          alias,
          field: property,
          operation: aggregate.function,
        },
      );
    },
  });
}
