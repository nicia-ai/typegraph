/**
 * QueryBuilder - The fluent query builder.
 */
import { backendDerivationRoot } from "../../backend/derive-backend";
import {
  type GraphDef,
  type GraphIdentityConfig,
} from "../../core/define-graph";
import {
  resolveRuntimeKindInput,
  type RuntimeEdgeKind,
  type RuntimeEdgeTypeFor,
  type RuntimeNodeKind,
} from "../../core/runtime-kind";
import {
  coordinateContext,
  describeCoordinate,
  resolveReadCoordinate,
} from "../../core/temporal";
import {
  type AnyEdgeType,
  type AnyNodeType,
  type EdgeType,
  type TemporalMode,
} from "../../core/types";
import {
  CompositionConfigurationError,
  ConfigurationError,
  KindNotFoundError,
  ValidationError,
} from "../../errors";
import { unrecognizedOptionKeyIssues } from "../../errors/validation";
import { type PolymorphicNodeType } from "../../ontology/types";
import {
  compositionEdgeKindMembers,
  compositionReadersTowards,
  compositionViaKind,
  compositionViaReach,
  type CompositionViaRef,
  partitionCompositionEdgeKindsByDirection,
} from "../../registry/composition-relation";
import { isInteropProbeKey } from "../../utils/object";
import {
  type AggregateExpr,
  type AggregateFunction,
  type FieldRef,
  type GroupBySpec,
  type HybridFusionOptions,
  mergeEdgeKinds,
  type PredicateExpression,
  type ProjectedField,
  type SortDirection,
  type TraversalDirection,
  type TraversalExpansion,
} from "../ast";
import { validateAggregateOperand } from "../compiler/aggregate-validation";
import { aliasColumnName, aliasCteName } from "../compiler/alias-names";
import {
  exceedsSqlIdentifierLimit,
  refuseCaseInsensitiveOutputKeys,
  refuseReservedOutputKeys,
  sqlIdentifierTooLongIssue,
  sqlNameRefusal,
} from "../compiler/sql-name-registry";
import {
  createOuterReferenceExpression,
  type DatabaseExpression,
} from "../expressions";
import { jsonPointer, parseJsonPointer } from "../json-pointer";
import {
  buildFieldBuilderForTypeInfo,
  createFulltextAccessor,
  fieldRef,
  type Predicate,
  stringField,
} from "../predicates";
import {
  type FieldTypeInfo,
  type SchemaIntrospector,
} from "../schema-introspector";
import {
  type AliasExpansionOptions,
  aliasOverloadTyping,
  expandKindsForAxis,
  INDEPENDENT_ALIAS_TYPING,
  resolveAliasKinds,
} from "./alias-expansion";
import { buildQueryAst } from "./ast-builder";
import {
  createDynamicFieldBuilder,
  type DynamicEdgeType,
  type DynamicNodeType,
} from "./dynamic";
import {
  ExecutableAggregateQuery,
  type ResolvedAggregateFields,
} from "./executable-aggregate-query";
import {
  type DatabaseProjection,
  ExecutableProjectionQuery,
} from "./executable-projection-query";
import { ExecutableQuery } from "./executable-query";
import {
  createExpressionAliasContext,
  type ExpressionAliasContext,
  type QueryExpressionContext,
} from "./expression-context";
import {
  assertExpressionScope,
  getExpressionScope,
  isDatabaseExpression,
} from "./expression-scope";
import { createExpressionSubqueryHelpers } from "./expression-subqueries";
import {
  type AggregateFields,
  type AggregateFilterScope,
  type AnyFilteredAggregateExpr,
  type FilteredAggregateComparison,
  type FilteredAggregateExpr,
  resolveAggregateFilter,
} from "./filtered-aggregate";
import { registerQueryBuilderInternalContext } from "./internal-context";
import { getQueryBuilderInternalContext } from "./internal-context";
import { createMetadataAccessor } from "./metadata-accessor";
import { assertSharedNodeField, resolveAliasOrderSpec } from "./order-by-field";
import { withRecursiveStopExpansion } from "./recursive-stop";
import { executeQueryTerminal } from "./terminal-query";
import {
  type DynamicNodeTypeFor,
  EXHAUSTIVE_VARIABLE_LENGTH_STATE,
  TraversalBuilder,
} from "./traversal-builder";
import {
  type AliasMap,
  type AliasNodeType,
  type AliasOrderField,
  type BaseFieldAccessor,
  type BuildRecursiveAliases,
  type EdgeAccessor,
  type EdgeAlias,
  type EdgeAliasMap,
  type EmptyAliasMap,
  type EmptyEdgeAliasMap,
  type EmptyRecursiveAliasMap,
  type ExpansionAliasNodeType,
  type ForwardedExpansionAxes,
  type ListAliasNodeType,
  type ListPolymorphicNodeType,
  type NodeAccessor,
  type NodeAlias,
  type QualifiedRecursivePathOption,
  type QueryBuilderConfig,
  type QueryBuilderState,
  type QueryCoordinateState,
  type RecursiveAliasMap,
  type RecursiveTraversalOptions,
  type SelectContext,
  type UniqueAlias,
} from "./types";
import {
  hasQuerySource,
  refuseMisplacedRelevancePredicate,
  snapshotHybridFusionOptions,
  validateHybridFusionOptions,
  validateQueryRange,
  validateQuerySource,
  validateQueryState,
  validateSortDirection,
  validateSqlIdentifier,
  validateTraversalOptions,
} from "./validation";

function resolveAggregateFieldTypeInfo(
  introspector: SchemaIntrospector,
  nodeKindNames: readonly string[] | undefined,
  edgeKindNames: readonly string[] | undefined,
  path: readonly string[],
): FieldTypeInfo | undefined {
  const [propertyName, ...nestedPath] = path;
  if (propertyName === undefined) return undefined;

  const rootTypeInfo =
    nodeKindNames === undefined ?
      edgeKindNames === undefined ?
        undefined
      : introspector.getSharedEdgeFieldTypeInfo(edgeKindNames, propertyName)
    : introspector.getSharedFieldTypeInfo(nodeKindNames, propertyName);

  function resolveNested(
    current: FieldTypeInfo | undefined,
    index: number,
  ): FieldTypeInfo | undefined {
    const segment = nestedPath[index];
    return segment === undefined ? current : (
        resolveNested(current?.shape?.[segment], index + 1)
      );
  }

  return resolveNested(rootTypeInfo, 0);
}

/**
 * Identity-aware traversal option, available only on a graph that declares an
 * identity configuration. On any other graph the property is typed `never`, so
 * setting it is a compile error (and a runtime guard rejects it as well).
 *
 * When `includeIdentityMembers` is true, the traversal's source hop matches an
 * edge attached to *any* coordinate-visible member of the source node's
 * identity class, not just the source node itself. Semantics:
 *
 * - Results are physical rows: the nodes and edges returned are the ones
 *   actually stored, never a synthesized merge of the class.
 * - Identity-class membership is resolved at the query's own coordinate, so a
 *   traversal under `asOf`/`asOfRecorded` follows only the assertions that were
 *   in force at that instant; a retracted assertion stops conducting.
 * - Within a step, physical edge ids are deduplicated. The one exception is a
 *   self-inverse edge between two folded peers (same id, different kind), which
 *   legitimately matches in both directions and is kept.
 * - Under recursion, cycle detection keys on (kind, id) rather than id alone,
 *   so passing through two folded peers is not mistaken for a revisit. Path
 *   output is unaffected: it remains an array of bare node ids.
 */
export type IdentityTraversalOption<G extends GraphDef> =
  G["identity"] extends GraphIdentityConfig ?
    Readonly<{ includeIdentityMembers?: boolean }>
  : Readonly<{ includeIdentityMembers?: never }>;

/** A nonempty list of compile-time node kinds, as `from()` accepts it. */
export type SourceKindList<G extends GraphDef> = readonly [
  keyof G["nodes"] & string,
  ...(keyof G["nodes"] & string)[],
];

/** Refuses an empty tuple while allowing arrays with a runtime length. */
export type NonEmptyEdgeKindList<Kinds extends readonly string[]> =
  [Kinds] extends [readonly []] ? never : unknown;

/** Runtime options shared by both statically named traversal methods. */
type StaticTraversalOptions = Readonly<{
  direction?: TraversalDirection;
  expand?: TraversalExpansion;
  from?: string;
  includeIdentityMembers?: boolean;
}>;

/**
 * Options shared by `parts()` and `wholes()`. There is deliberately no
 * `expand`: `expand` means "same relation, more members" (ontology
 * implying/inverse expansion), and the composition edge-kind set these
 * two steps traverse is derived from the registry's composition relation,
 * not from an expansion mode.
 */
export type CompositionNavigationOptions<Aliases extends AliasMap> = Readonly<{
  /** Alias to navigate from (defaults to current/last traversal target). */
  from?: keyof Aliases & string;
  /**
   * Maximum recursion depth, applied exactly as stated (`1` reaches only the
   * direct level). Omitted, the walk reaches the complete closure at any depth.
   */
  maxHops?: number;
  /**
   * Include recursion depth in output, as `.recursive({ depth })` takes it:
   * `true` for the default alias or a string to customize it.
   */
  depth?: RecursiveTraversalOptions["depth"];
  /**
   * Include the traversal path in output, as `.recursive({ path })` takes it:
   * `true` or an alias string for node ids, or `{ format: "qualified" }` for
   * node and edge references with each hop's direction.
   */
  path?: RecursiveTraversalOptions["path"];
  /**
   * Realize the walk through this edge only, reaching the kinds this edge
   * alone reaches from the source alias. An edge TYPE is checked at compile
   * time; a kind string is checked at runtime. A kind that realizes no
   * composition pair at the source alias itself is refused
   * (`COMPOSITION_VIA_NOT_DECLARED`), never silently dropped.
   */
  via?: CompositionViaRef;
}>;

/** Every key {@link CompositionNavigationOptions} accepts. */
const COMPOSITION_NAVIGATION_OPTION_KEYS = [
  "from",
  "maxHops",
  "depth",
  "path",
  "via",
] as const satisfies readonly (keyof CompositionNavigationOptions<AliasMap>)[];

/**
 * Refuses an option `parts()` / `wholes()` does not accept — `expand`, or a
 * misspelled `maxHops` — rather than walking as if it were absent: a dropped
 * `maxHop: 1` would silently run the unbounded closure.
 */
function assertCompositionNavigationOptionKeys(
  relation: "parts" | "wholes",
  nodeAlias: string,
  options: Readonly<Record<string, unknown>> | undefined,
): void {
  if (options === undefined) return;
  const issues = unrecognizedOptionKeyIssues(
    options,
    "options",
    COMPOSITION_NAVIGATION_OPTION_KEYS,
  );
  if (issues.length === 0) return;
  throw new ValidationError(
    `.${relation}("${nodeAlias}") does not accept ${issues.map((issue) => issue.path).join(", ")}.`,
    { issues },
    {
      suggestion: `Pass only these keys: ${COMPOSITION_NAVIGATION_OPTION_KEYS.join(", ")}. The composition edge kinds are derived from the registry, so \`expand\` is not accepted.`,
    },
  );
}

export type DynamicEdgeTypeFor<T> =
  T extends RuntimeEdgeKind ? RuntimeEdgeTypeFor<T> : DynamicEdgeType;

/** The edge type `via` narrows the edge alias to, else `DynamicEdgeType`. */
export type CompositionNavigationEdge<O> =
  O extends { via: infer V extends AnyEdgeType } ? V : DynamicEdgeType;

/**
 * The `QueryBuilder` shape `parts()`/`wholes()` return: one alias definition
 * consumed by both methods' public signatures and their internal casts, so
 * the same generic expansion is never re-spelled four times over.
 */
export type CompositionNavigationResult<
  G extends GraphDef,
  Aliases extends AliasMap,
  EdgeAliases extends EdgeAliasMap,
  RecursiveAliases extends RecursiveAliasMap,
  CoordinateState extends QueryCoordinateState,
  NA extends string,
  O,
> = QueryBuilder<
  G,
  Aliases & Record<NA, NodeAlias<DynamicNodeType>>,
  EdgeAliases & Record<`${NA}_edge`, EdgeAlias<CompositionNavigationEdge<O>>>,
  RecursiveAliases &
    BuildRecursiveAliases<
      O extends { depth: infer D extends boolean | string } ? D : false,
      O extends (
        {
          path: infer P extends boolean | string | QualifiedRecursivePathOption;
        }
      ) ?
        P
      : false,
      NA
    >,
  CoordinateState
>;

/**
 * Refuses `aggregate()` keys the result row could not carry back on every
 * engine: a key longer than 63 bytes (PostgreSQL clips it, so the value comes
 * back under another name), one in the reserved `__tg` namespace in any
 * letter case, or two keys that differ only by letter case. Keys need not be
 * identifiers otherwise; `"total count"` works.
 */
function assertAggregateKeys(keys: readonly string[]): void {
  refuseCaseInsensitiveOutputKeys(keys, "aggregate");
  refuseReservedOutputKeys(keys);
  const tooLong = keys
    .filter((key) => exceedsSqlIdentifierLimit(key))
    .map((key) => sqlIdentifierTooLongIssue(key, `the aggregate key "${key}"`));
  if (tooLong.length > 0) throw sqlNameRefusal(tooLong);
}

/**
 * Builds projected fields for a node alias (including all metadata columns).
 */
function buildNodeFields(alias: string): ProjectedField[] {
  return [
    {
      outputName: aliasColumnName(alias, "id"),
      source: fieldRef(alias, ["id"]),
    },
    {
      outputName: aliasColumnName(alias, "kind"),
      source: fieldRef(alias, ["kind"]),
    },
    {
      outputName: aliasColumnName(alias, "props"),
      source: fieldRef(alias, ["props"]),
    },
    {
      outputName: aliasColumnName(alias, "version"),
      source: fieldRef(alias, ["version"]),
    },
    {
      outputName: aliasColumnName(alias, "valid_from"),
      source: fieldRef(alias, ["valid_from"]),
    },
    {
      outputName: aliasColumnName(alias, "valid_to"),
      source: fieldRef(alias, ["valid_to"]),
    },
    {
      outputName: aliasColumnName(alias, "created_at"),
      source: fieldRef(alias, ["created_at"]),
    },
    {
      outputName: aliasColumnName(alias, "updated_at"),
      source: fieldRef(alias, ["updated_at"]),
    },
    {
      outputName: aliasColumnName(alias, "deleted_at"),
      source: fieldRef(alias, ["deleted_at"]),
    },
  ];
}

/**
 * Builds projected fields for an edge alias (including all metadata columns).
 *
 * Edge columns are stored in the traversal's node CTE (e.g., cte_c contains e_id, e_kind, etc.).
 * The nodeCteAlias parameter specifies which CTE contains these columns.
 */
function buildEdgeFields(
  edgeAlias: string,
  nodeCteAlias: string,
): ProjectedField[] {
  const cteAlias = aliasCteName(nodeCteAlias);
  return [
    {
      outputName: aliasColumnName(edgeAlias, "id"),
      source: fieldRef(edgeAlias, ["id"]),
      cteAlias,
    },
    {
      outputName: aliasColumnName(edgeAlias, "kind"),
      source: fieldRef(edgeAlias, ["kind"]),
      cteAlias,
    },
    {
      outputName: aliasColumnName(edgeAlias, "from_id"),
      source: fieldRef(edgeAlias, ["from_id"]),
      cteAlias,
    },
    {
      outputName: aliasColumnName(edgeAlias, "to_id"),
      source: fieldRef(edgeAlias, ["to_id"]),
      cteAlias,
    },
    {
      outputName: aliasColumnName(edgeAlias, "props"),
      source: fieldRef(edgeAlias, ["props"]),
      cteAlias,
    },
    {
      outputName: aliasColumnName(edgeAlias, "valid_from"),
      source: fieldRef(edgeAlias, ["valid_from"]),
      cteAlias,
    },
    {
      outputName: aliasColumnName(edgeAlias, "valid_to"),
      source: fieldRef(edgeAlias, ["valid_to"]),
      cteAlias,
    },
    {
      outputName: aliasColumnName(edgeAlias, "created_at"),
      source: fieldRef(edgeAlias, ["created_at"]),
      cteAlias,
    },
    {
      outputName: aliasColumnName(edgeAlias, "updated_at"),
      source: fieldRef(edgeAlias, ["updated_at"]),
      cteAlias,
    },
    {
      outputName: aliasColumnName(edgeAlias, "deleted_at"),
      source: fieldRef(edgeAlias, ["deleted_at"]),
      cteAlias,
    },
  ];
}

export type TemporalMethod<
  G extends GraphDef,
  Aliases extends AliasMap,
  EdgeAliases extends EdgeAliasMap,
  RecursiveAliases extends RecursiveAliasMap,
  CoordinateState extends QueryCoordinateState,
> =
  CoordinateState extends "open" ?
    (
      mode: TemporalMode,
      asOf?: string,
    ) => QueryBuilder<G, Aliases, EdgeAliases, RecursiveAliases, "open">
  : never;

/**
 * The fluent query builder.
 *
 * Type parameters accumulate as methods are chained:
 * - G: The graph definition
 * - Aliases: Map of alias names to their node kinds
 * - EdgeAliases: Map of alias names to their edge kinds (accumulated during traversals)
 */
export class QueryBuilder<
  G extends GraphDef,
  Aliases extends AliasMap = EmptyAliasMap,
  EdgeAliases extends EdgeAliasMap = EmptyEdgeAliasMap,
  RecursiveAliases extends RecursiveAliasMap = EmptyRecursiveAliasMap,
  CoordinateState extends QueryCoordinateState = "open",
> {
  readonly #config: QueryBuilderConfig;
  readonly #state: QueryBuilderState;
  readonly temporal: TemporalMethod<
    G,
    Aliases,
    EdgeAliases,
    RecursiveAliases,
    CoordinateState
  >;

  constructor(config: QueryBuilderConfig, state: QueryBuilderState) {
    validateQueryState(state);
    this.#config = config;
    this.#state = state;
    this.temporal = ((mode, asOf) =>
      this.#setTemporal(mode, asOf)) as TemporalMethod<
      G,
      Aliases,
      EdgeAliases,
      RecursiveAliases,
      CoordinateState
    >;
  }

  /**
   * Sets temporal mode.
   *
   * @param mode - The temporal mode to use
   * @param asOf - Required timestamp for "asOf" mode (ISO 8601 string).
   *   Rejected for every other mode — pinning an instant is only meaningful
   *   in "asOf" mode, so `temporal("current", t)` is a caller error, not a
   *   silently-dropped argument.
   * @throws ValidationError if mode is "asOf" but no timestamp is provided, or
   *   if an asOf is supplied with a non-"asOf" mode.
   */
  #setTemporal(
    mode: TemporalMode,
    asOf?: string,
  ): QueryBuilder<G, Aliases, EdgeAliases, RecursiveAliases, "open"> {
    const { sealedCoordinate } = getQueryBuilderInternalContext(this.#config);
    if (sealedCoordinate !== undefined) {
      const coordinate = sealedCoordinate;
      throw new ConfigurationError(
        `.temporal() is not available on a StoreView query — the view's ` +
          `temporal coordinate (${describeCoordinate(coordinate)}) is sealed. ` +
          `Re-coordinate on the live Store via store.query() or store.view(...).`,
        {
          code: "STORE_VIEW_SEALED_QUERY",
          ...coordinateContext(coordinate),
          requestedMode: mode,
        },
      );
    }
    const coordinate = resolveReadCoordinate(
      mode,
      asOf,
      `Use .temporal("asOf", "2024-01-15T10:00:00.000Z") or .temporal("current") for current time.`,
    );
    return new QueryBuilder(this.#config, {
      ...this.#state,
      temporalMode: coordinate.valid.mode,
      asOf: coordinate.valid.asOf,
    });
  }

  /**
   * Starts a query from one kind or a nonempty explicit list of kinds.
   * A list expands each listed kind under the same axis a single kind takes,
   * and scans the union; duplicates are normalized. Properties used in
   * predicates and expressions must be shared by all listed kinds.
   *
   * The alias's expansion axis is one option, `expansion` (default
   * `"subclasses"` — a supertype query is polymorphic unless
   * narrowed). `"exact"` restores the exact-kind reading; `"narrower"`
   * expands through `broader`/`narrower` instead (untyped alias — no
   * schema relationship is claimed). Omitting the option, passing `{}`, or
   * passing an explicit `undefined` all take the store default — which is
   * why the default overload's parameter spells `expansion?: undefined`
   * rather than a bare optional (`exactOptionalPropertyTypes` rejects a
   * stated `undefined` against a bare optional) and why it cannot spell the
   * whole `AliasExpansionAxis` union (it would then also capture the
   * `"exact"` and `"subclasses"` calls the overloads below type). A bag that
   * can carry an axis the call site does not pin — `AliasExpansionOptions`
   * itself, or a wrapper's optional `options?: { expansion?: "exact" |
   * "subclasses" }` — goes to the forwarded-bag overload, which types the
   * alias as the narrowest type every axis the bag can carry admits
   * (`ExpansionAliasNodeType`): untyped when it can carry `"narrower"`.
   *
   * @param kind - The node kind to start from
   * @param alias - A unique alias for this node (compile-time error if duplicate)
   */
  from<const Kinds extends SourceKindList<G>, A extends string>(
    kinds: Kinds,
    alias: UniqueAlias<A, Aliases>,
    options?: { expansion?: undefined },
  ): QueryBuilder<
    G,
    Aliases & Record<A, NodeAlias<ListAliasNodeType<G, Kinds[number]>>>,
    EdgeAliases,
    RecursiveAliases,
    CoordinateState
  >;

  from<const Kinds extends SourceKindList<G>, A extends string>(
    kinds: Kinds,
    alias: UniqueAlias<A, Aliases>,
    options: { expansion: "exact" },
  ): QueryBuilder<
    G,
    Aliases & Record<A, NodeAlias<G["nodes"][Kinds[number]]["type"]>>,
    EdgeAliases,
    RecursiveAliases,
    CoordinateState
  >;

  from<const Kinds extends SourceKindList<G>, A extends string>(
    kinds: Kinds,
    alias: UniqueAlias<A, Aliases>,
    options: { expansion: "subclasses" },
  ): QueryBuilder<
    G,
    Aliases & Record<A, NodeAlias<ListPolymorphicNodeType<G, Kinds[number]>>>,
    EdgeAliases,
    RecursiveAliases,
    CoordinateState
  >;

  /** The forwarded-bag overload. See {@link ExpansionAliasNodeType}. */
  from<
    const Kinds extends SourceKindList<G>,
    A extends string,
    O extends AliasExpansionOptions | undefined,
  >(
    kinds: Kinds,
    alias: UniqueAlias<A, Aliases>,
    options: O,
  ): QueryBuilder<
    G,
    Aliases &
      Record<
        A,
        NodeAlias<
          ExpansionAliasNodeType<
            ForwardedExpansionAxes<O>,
            G["nodes"][Kinds[number]]["type"],
            ListAliasNodeType<G, Kinds[number]>,
            ListPolymorphicNodeType<G, Kinds[number]>
          >
        >
      >,
    EdgeAliases,
    RecursiveAliases,
    CoordinateState
  >;

  from<K extends keyof G["nodes"] & string, A extends string>(
    kind: K,
    alias: UniqueAlias<A, Aliases>,
    options?: { expansion?: undefined },
  ): QueryBuilder<
    G,
    Aliases & Record<A, NodeAlias<AliasNodeType<G, K>>>,
    EdgeAliases,
    RecursiveAliases,
    CoordinateState
  >;

  from<K extends keyof G["nodes"] & string, A extends string>(
    kind: K,
    alias: UniqueAlias<A, Aliases>,
    options: { expansion: "exact" },
  ): QueryBuilder<
    G,
    Aliases & Record<A, NodeAlias<G["nodes"][K]["type"]>>,
    EdgeAliases,
    RecursiveAliases,
    CoordinateState
  >;

  from<K extends keyof G["nodes"] & string, A extends string>(
    kind: K,
    alias: UniqueAlias<A, Aliases>,
    options: { expansion: "subclasses" },
  ): QueryBuilder<
    G,
    Aliases & Record<A, NodeAlias<PolymorphicNodeType<G["nodes"][K]["type"]>>>,
    EdgeAliases,
    RecursiveAliases,
    CoordinateState
  >;

  /** The forwarded-bag overload. See {@link ExpansionAliasNodeType}. */
  from<
    K extends keyof G["nodes"] & string,
    A extends string,
    O extends AliasExpansionOptions | undefined,
  >(
    kind: K,
    alias: UniqueAlias<A, Aliases>,
    options: O,
  ): QueryBuilder<
    G,
    Aliases &
      Record<
        A,
        NodeAlias<
          ExpansionAliasNodeType<
            ForwardedExpansionAxes<O>,
            G["nodes"][K]["type"],
            AliasNodeType<G, K>,
            PolymorphicNodeType<G["nodes"][K]["type"]>
          >
        >
      >,
    EdgeAliases,
    RecursiveAliases,
    CoordinateState
  >;

  from<K extends keyof G["nodes"] & string, A extends string>(
    kind: K | readonly K[],
    alias: UniqueAlias<A, Aliases>,
    options?: AliasExpansionOptions,
  ):
    | QueryBuilder<
        G,
        Aliases & Record<A, NodeAlias>,
        EdgeAliases,
        RecursiveAliases,
        CoordinateState
      >
    | QueryBuilder<
        G,
        Aliases & Record<A, NodeAlias<AliasNodeType<G, K>>>,
        EdgeAliases,
        RecursiveAliases,
        CoordinateState
      >
    | QueryBuilder<
        G,
        Aliases & Record<A, NodeAlias<G["nodes"][K]["type"]>>,
        EdgeAliases,
        RecursiveAliases,
        CoordinateState
      >
    | QueryBuilder<
        G,
        Aliases &
          Record<A, NodeAlias<PolymorphicNodeType<G["nodes"][K]["type"]>>>,
        EdgeAliases,
        RecursiveAliases,
        CoordinateState
      > {
    validateQuerySource(this.#state, true);
    // Validate alias to prevent SQL injection
    validateSqlIdentifier(alias);
    const requestedKinds =
      typeof kind === "string" ? [kind] : [...new Set(kind)];
    if (requestedKinds.length === 0) {
      throw new ConfigurationError(
        "from() requires a nonempty source kind list.",
      );
    }
    for (const requestedKind of requestedKinds) {
      if (!this.#config.registry.hasNodeType(requestedKind)) {
        throw new KindNotFoundError(requestedKind, "node", {
          graphId: this.#config.graphId,
        });
      }
    }
    const { expansion, kinds, rowTypeRefusal } = resolveAliasKinds(
      options,
      this.#config.defaultExpansion,
      requestedKinds,
      this.#config.registry,
      aliasOverloadTyping(options, "from()"),
    );

    const newState: QueryBuilderState = {
      ...this.#state,
      startAlias: alias,
      currentAlias: alias,
      startKinds: kinds,
      startRequestedKinds: requestedKinds,
      startExpansion: expansion,
      rowTypeRefusal,
    };

    return new QueryBuilder(this.#config, newState);
  }

  /**
   * Runtime-kind sibling of `from`; accepts a kind name or Store-issued token.
   * Throws `KindNotFoundError` if the kind is not registered. String-keyed
   * predicates use the `n.field("name").number().gte(...)` discriminator.
   *
   * The runtime kind may not appear in `G["ontology"]` at all, so — unlike
   * `from()` — this always widens to {@link PolymorphicNodeType} whenever the
   * axis is not `"exact"`, rather than computing `SubsumptionAffected`.
   * `expansion: "narrower"` types the alias as an untyped {@link NodeAlias},
   * the same way `from()` does. Omitting the option, passing `{}`, and
   * passing an explicit `undefined` all take the store default.
   */
  fromDynamic<T extends string | RuntimeNodeKind, A extends string>(
    kind: T,
    alias: UniqueAlias<A, Aliases>,
    options: { expansion: "exact" },
  ): QueryBuilder<
    G,
    Aliases & Record<A, NodeAlias<DynamicNodeTypeFor<T>>>,
    EdgeAliases,
    RecursiveAliases,
    CoordinateState
  >;

  fromDynamic<T extends string | RuntimeNodeKind, A extends string>(
    kind: T,
    alias: UniqueAlias<A, Aliases>,
    options?: { expansion?: "subclasses" | undefined },
  ): QueryBuilder<
    G,
    Aliases & Record<A, NodeAlias<PolymorphicNodeType<DynamicNodeTypeFor<T>>>>,
    EdgeAliases,
    RecursiveAliases,
    CoordinateState
  >;

  /** The forwarded-bag overload. See {@link ExpansionAliasNodeType}. */
  fromDynamic<
    T extends string | RuntimeNodeKind,
    A extends string,
    O extends AliasExpansionOptions | undefined,
  >(
    kind: T,
    alias: UniqueAlias<A, Aliases>,
    options: O,
  ): QueryBuilder<
    G,
    Aliases &
      Record<
        A,
        NodeAlias<
          ExpansionAliasNodeType<
            ForwardedExpansionAxes<O>,
            DynamicNodeTypeFor<T>,
            PolymorphicNodeType<DynamicNodeTypeFor<T>>,
            PolymorphicNodeType<DynamicNodeTypeFor<T>>
          >
        >
      >,
    EdgeAliases,
    RecursiveAliases,
    CoordinateState
  >;

  fromDynamic<T extends string | RuntimeNodeKind, A extends string>(
    kind: T,
    alias: UniqueAlias<A, Aliases>,
    options?: AliasExpansionOptions,
  ): QueryBuilder<
    G,
    Aliases & Record<A, NodeAlias>,
    EdgeAliases,
    RecursiveAliases,
    CoordinateState
  > {
    validateQuerySource(this.#state, true);
    validateSqlIdentifier(alias);
    const kindName = resolveRuntimeKindInput(
      kind,
      "node",
      getQueryBuilderInternalContext(this.#config).runtimeKindTokenResolver,
    );
    if (!this.#config.registry.hasNodeType(kindName)) {
      throw new KindNotFoundError(kindName, "node", {
        graphId: this.#config.graphId,
      });
    }

    const { expansion, kinds } = resolveAliasKinds(
      options,
      this.#config.defaultExpansion,
      [kindName],
      this.#config.registry,
      INDEPENDENT_ALIAS_TYPING,
    );

    const newState: QueryBuilderState = {
      ...this.#state,
      startAlias: alias,
      currentAlias: alias,
      startKinds: kinds,
      startRequestedKinds: [kindName],
      startExpansion: expansion,
      dynamicNodeAliases: new Set([...this.#state.dynamicNodeAliases, alias]),
    };

    return new QueryBuilder(this.#config, newState);
  }

  /** Stops a recursive branch at a matching endpoint; stopping endpoints are emitted by default. */
  stopExpansion<A extends keyof Aliases & string>(
    alias: A,
    build: (node: NodeAccessor<Aliases[A]["type"]>) => Predicate,
    options: Readonly<{ emitStopNode?: boolean }> = {},
  ): QueryBuilder<G, Aliases, EdgeAliases, RecursiveAliases, CoordinateState> {
    const accessor = this.#createNodeAccessor(alias);
    const predicate = build(accessor as NodeAccessor<Aliases[A]["type"]>);
    return new QueryBuilder(
      this.#config,
      withRecursiveStopExpansion(
        this.#state,
        alias,
        predicate.__expr,
        options.emitStopNode ?? true,
      ),
    );
  }

  /** Filters completed match rows, preserving optional and recursive expansion semantics. */
  where(
    build: (
      context: QueryExpressionContext<G, Aliases, EdgeAliases, CoordinateState>,
    ) => DatabaseExpression<
      boolean | undefined,
      (keyof Aliases | keyof EdgeAliases) & string
    >,
  ): QueryBuilder<G, Aliases, EdgeAliases, RecursiveAliases, CoordinateState> {
    validateQuerySource(this.#state, false);
    const expression = build(this.#expressionContext());
    if (!isDatabaseExpression(expression))
      throw new ConfigurationError(
        "where() requires a Boolean database expression; ranked match helpers belong in whereNode().",
      );
    const predicate = this.#expressionPredicate(expression);
    const resultPredicate: PredicateExpression =
      this.#state.resultPredicate === undefined ?
        predicate
      : {
          __type: "and",
          predicates: [this.#state.resultPredicate, predicate],
        };
    return new QueryBuilder(this.#config, { ...this.#state, resultPredicate });
  }

  /**
   * Adds a WHERE clause for a node.
   */
  whereNode<A extends keyof Aliases & string>(
    alias: A,
    predicateFunction: (
      n: NodeAccessor<Aliases[A]["type"]>,
      expressions: QueryExpressionContext<
        G,
        Aliases,
        EdgeAliases,
        CoordinateState
      >,
    ) =>
      | Predicate
      | DatabaseExpression<
          boolean | undefined,
          (keyof Aliases | keyof EdgeAliases) & string
        >,
  ): QueryBuilder<G, Aliases, EdgeAliases, RecursiveAliases, CoordinateState> {
    const accessor = this.#createNodeAccessor(alias);
    const predicate = predicateFunction(
      accessor as NodeAccessor<Aliases[A]["type"]>,
      this.#expressionContext(),
    );

    const newState: QueryBuilderState = {
      ...this.#state,
      predicates: [
        ...this.#state.predicates,
        {
          targetAlias: alias,
          expression: this.#expressionPredicate(predicate),
        },
      ],
    };

    return new QueryBuilder(this.#config, newState);
  }

  /**
   * Adds a WHERE clause for an edge.
   *
   * @param alias - The edge alias to filter on
   * @param predicateFunction - A function that builds predicates using the edge accessor
   */
  whereEdge<EA extends keyof EdgeAliases & string>(
    alias: EA,
    predicateFunction: (
      edge: EdgeAccessor<EdgeAliases[EA]["type"]>,
      expressions: QueryExpressionContext<
        G,
        Aliases,
        EdgeAliases,
        CoordinateState
      >,
    ) =>
      | Predicate
      | DatabaseExpression<
          boolean | undefined,
          (keyof Aliases | keyof EdgeAliases) & string
        >,
  ): QueryBuilder<G, Aliases, EdgeAliases, RecursiveAliases, CoordinateState> {
    const accessor = this.#createEdgeAccessor(alias);
    const predicate = predicateFunction(
      accessor as EdgeAccessor<EdgeAliases[EA]["type"]>,
      this.#expressionContext(),
    );
    const expression = this.#expressionPredicate(predicate);
    refuseMisplacedRelevancePredicate(expression, "edge_predicate");

    const newState: QueryBuilderState = {
      ...this.#state,
      predicates: [
        ...this.#state.predicates,
        {
          targetAlias: alias,
          targetType: "edge",
          expression: expression,
        },
      ],
    };

    return new QueryBuilder(this.#config, newState);
  }

  /**
   * Traverses one edge kind or any kind in a nonempty list (outgoing direction).
   *
   * By default, traverses from the current node (last traversal target, or start node).
   * Use the `from` option to traverse from a different alias (fan-out pattern).
   *
   * @param options.expand - Ontology expansion mode for implying/inverse edges
   * @param options.from - Alias to traverse from (defaults to current/last traversal target)
   */
  traverse<
    const Kinds extends readonly (keyof G["edges"] & string)[],
    EA extends string,
  >(
    edgeKinds: Kinds & NonEmptyEdgeKindList<Kinds>,
    edgeAlias: EA,
    options?: {
      direction?: "out";
      expand?: TraversalExpansion;
      from?: keyof Aliases & string;
    } & IdentityTraversalOption<G>,
  ): TraversalBuilder<
    G,
    Aliases,
    EdgeAliases,
    Kinds[number],
    EA,
    "out",
    false,
    false,
    false,
    RecursiveAliases,
    CoordinateState
  >;

  traverse<
    const Kinds extends readonly (keyof G["edges"] & string)[],
    EA extends string,
  >(
    edgeKinds: Kinds & NonEmptyEdgeKindList<Kinds>,
    edgeAlias: EA,
    options: {
      direction: "in";
      expand?: TraversalExpansion;
      from?: keyof Aliases & string;
    } & IdentityTraversalOption<G>,
  ): TraversalBuilder<
    G,
    Aliases,
    EdgeAliases,
    Kinds[number],
    EA,
    "in",
    false,
    false,
    false,
    RecursiveAliases,
    CoordinateState
  >;

  traverse<EK extends keyof G["edges"] & string, EA extends string>(
    edgeKind: EK,
    edgeAlias: EA,
    options?: {
      direction?: "out";
      expand?: TraversalExpansion;
      from?: keyof Aliases & string;
    } & IdentityTraversalOption<G>,
  ): TraversalBuilder<
    G,
    Aliases,
    EdgeAliases,
    EK,
    EA,
    "out",
    false,
    false,
    false,
    RecursiveAliases,
    CoordinateState
  >;

  /**
   * Traverses an edge to another node (incoming direction).
   *
   * By default, traverses from the current node (last traversal target, or start node).
   * Use the `from` option to traverse from a different alias (fan-out pattern).
   *
   * @param options.direction - Set to "in" for incoming edge traversal
   * @param options.expand - Ontology expansion mode for implying/inverse edges
   * @param options.from - Alias to traverse from (defaults to current/last traversal target)
   */
  traverse<EK extends keyof G["edges"] & string, EA extends string>(
    edgeKind: EK,
    edgeAlias: EA,
    options: {
      direction: "in";
      expand?: TraversalExpansion;
      from?: keyof Aliases & string;
    } & IdentityTraversalOption<G>,
  ): TraversalBuilder<
    G,
    Aliases,
    EdgeAliases,
    EK,
    EA,
    "in",
    false,
    false,
    false,
    RecursiveAliases,
    CoordinateState
  >;

  traverse(
    edgeKind: string | readonly string[],
    edgeAlias: string,
    options?: StaticTraversalOptions,
  ): unknown {
    return this.#beginStaticTraversal(edgeKind, edgeAlias, false, options);
  }

  /**
   * Navigates to every composition PART transitively under the source
   * alias's kind — the declared-structure alternative to spelling
   * `.traverse(edgeKind, ...).recursive(...)` by hand over the realizing
   * edge kinds, and the one way to cross a composition relation realized by
   * more than one edge kind in a single step (a Podcast whose Episodes are
   * `episodeOf` and whose Segments are `segmentOf` still reads as one
   * `.parts(...)` call).
   *
   * Direction is derived per realizing edge kind from
   * `registry.compositionPartSide`, not fixed: a `part -> whole` edge
   * (`partSide: "from"`) is followed reversed (`"in"`) to reach parts, and a
   * `whole -> part` edge (`partSide: "to"`, the `has_*` convention) is
   * followed in its own direction (`"out"`). A relation realized by both
   * orientations compiles to one traversal step that unions them — the same
   * `inverseEdgeKinds` mechanism `{ expand: "inverse" }` already compiles to
   * a `UNION ALL` of both directions at every recursion round — so a mixed
   * relation costs nothing extra to declare and the uniform case (the common
   * one) pays nothing extra to compile.
   *
   * Recurses by default — the difference from `traverse`, which reaches only
   * the direct level — to the full transitive parts closure at any depth,
   * with no hop ceiling, rather than a bare `.recursive()`'s implicit cap;
   * a stated `maxHops` bounds the walk exactly as given (`maxHops: 1` for
   * direct parts only).
   * `via` narrows the walk to one realizing edge and to the kinds that edge
   * alone reaches. The result alias stays `DynamicNodeType`: a
   * realizing edge can admit more than one part kind, and a conditional node
   * type on this alias is not assignable back onto `QueryBuilder`. `via` as
   * an edge type does type the edge alias.
   *
   * Refuses rather than silently returning zero rows: an alias whose kind
   * declares no composition parts throws `ConfigurationError` with code
   * `COMPOSITION_NO_PARTS_DECLARED`; an `{ from }` naming an alias this
   * query does not have throws `COMPOSITION_UNKNOWN_ALIAS` instead — not the
   * former, which would misdiagnose a typo'd alias as a composition
   * problem.
   */
  parts<
    NA extends string,
    const O extends CompositionNavigationOptions<Aliases> = Record<
      string,
      never
    >,
  >(
    nodeAlias: UniqueAlias<NA, Aliases>,
    options?: O,
  ): CompositionNavigationResult<
    G,
    Aliases,
    EdgeAliases,
    RecursiveAliases,
    CoordinateState,
    NA,
    O
  > {
    return this.#navigateComposition<NA, O>("parts", nodeAlias, options);
  }

  /**
   * Navigates to every composition WHOLE transitively over the source
   * alias's kind — the mirror of {@link QueryBuilder.parts}. Direction is
   * derived the same way, flipped: a `part -> whole` edge is followed in its
   * own direction (`"out"`) and a `whole -> part` (`has_*`) edge is followed
   * reversed (`"in"`). See {@link QueryBuilder.parts} for the recursion,
   * typing, and refusal rules, which are otherwise identical.
   *
   * Refuses with `ConfigurationError` (`COMPOSITION_NO_WHOLES_DECLARED`) on
   * an alias whose kind declares no composition wholes.
   */
  wholes<
    NA extends string,
    const O extends CompositionNavigationOptions<Aliases> = Record<
      string,
      never
    >,
  >(
    nodeAlias: UniqueAlias<NA, Aliases>,
    options?: O,
  ): CompositionNavigationResult<
    G,
    Aliases,
    EdgeAliases,
    RecursiveAliases,
    CoordinateState,
    NA,
    O
  > {
    return this.#navigateComposition<NA, O>("wholes", nodeAlias, options);
  }

  /**
   * Shared body for `parts()`/`wholes()`. `relation` selects which registry
   * readers and which orientation-to-direction mapping apply; everything
   * else — refusal, edge-kind partition, the union construction, recursion —
   * is one code path so the two steps cannot drift.
   */
  #navigateComposition<
    NA extends string,
    const O extends CompositionNavigationOptions<Aliases>,
  >(
    relation: "parts" | "wholes",
    nodeAlias: UniqueAlias<NA, Aliases>,
    options: O | undefined,
  ): CompositionNavigationResult<
    G,
    Aliases,
    EdgeAliases,
    RecursiveAliases,
    CoordinateState,
    NA,
    O
  > {
    validateSqlIdentifier(nodeAlias);
    assertCompositionNavigationOptionKeys(relation, nodeAlias, options);
    const registry = this.#config.registry;
    const fromAlias = options?.from ?? this.#state.currentAlias;
    const sourceKinds = this.#getKindNamesForAlias(fromAlias);
    if (sourceKinds === undefined) {
      const knownAliases = [
        this.#state.startAlias,
        ...this.#state.traversals.map((traversal) => traversal.nodeAlias),
      ];
      throw new CompositionConfigurationError(
        `.${relation}("${nodeAlias}", { from: "${fromAlias}" }) was called, but this query has no alias "${fromAlias}". ` +
          `Known aliases: ${knownAliases.map((known) => `"${known}"`).join(", ")}.`,
        {
          code: "COMPOSITION_UNKNOWN_ALIAS",
          relation,
          alias: fromAlias,
          knownAliases,
        },
        {
          suggestion: `Pass the alias of a node already in this query as { from: ... }, e.g. one of ${knownAliases.map((known) => `"${known}"`).join(", ")}.`,
        },
      );
    }

    const { edgeKindsFrom, targetKindsFrom } = compositionReadersTowards(
      registry,
      relation,
    );

    const edgeKinds = new Set<string>();
    for (const kind of sourceKinds) {
      for (const edgeKind of edgeKindsFrom(kind)) edgeKinds.add(edgeKind);
    }
    const viaKind =
      options?.via === undefined ? undefined : compositionViaKind(options.via);
    // A walk narrowed to one edge reaches only what that edge reaches from
    // the source alias, so its target kinds are that edge's own closure, not
    // the whole composition closure. The registry readers answer in concrete
    // kinds, subclasses of every declared endpoint included, so a live row
    // whose kind is an undeclared subclass of a declared target is returned
    // rather than silently dropped.
    const viaReach =
      viaKind === undefined ? undefined : (
        compositionViaReach(registry, relation, sourceKinds, viaKind)
      );
    if (viaReach?.realized === false) {
      throw new CompositionConfigurationError(
        `.${relation}("${nodeAlias}") via "${viaKind}" realizes no composition pair for alias "${fromAlias}".`,
        {
          code: "COMPOSITION_VIA_NOT_DECLARED",
          relation,
          alias: fromAlias,
          via: viaKind,
          declaredVia: viaReach.declaredVia,
        },
        {
          suggestion: `Pass via naming one of the declared realizing edges, or omit it to walk every composition edge of this alias.`,
        },
      );
    }
    const targetKinds = new Set(
      viaReach === undefined ?
        sourceKinds.flatMap((kind) => targetKindsFrom(kind))
      : viaReach.targetKinds,
    );
    if (viaKind !== undefined) {
      edgeKinds.clear();
      edgeKinds.add(viaKind);
    }
    if (edgeKinds.size === 0) {
      const kindsLabel =
        sourceKinds.length > 0 ?
          sourceKinds.map((kind) => `"${kind}"`).join(", ")
        : "(unknown)";
      throw new CompositionConfigurationError(
        `.${relation}("${nodeAlias}") was called on alias "${fromAlias}" (kind${sourceKinds.length === 1 ? "" : "s"} ${kindsLabel}), which declares no composition ${relation}.`,
        {
          code:
            relation === "parts" ?
              "COMPOSITION_NO_PARTS_DECLARED"
            : "COMPOSITION_NO_WHOLES_DECLARED",
          alias: fromAlias,
          kinds: sourceKinds,
        },
        {
          suggestion:
            relation === "parts" ?
              `Declare a partOf/hasPart relation naming ${kindsLabel} as the whole, or call .traverse(...) directly for a non-composition relationship.`
            : `Declare a partOf/hasPart relation naming ${kindsLabel} as the part, or call .traverse(...) directly for a non-composition relationship.`,
        },
      );
    }

    // The orientation table, derived through the one shared partition
    // (`partitionCompositionEdgeKindsByDirection`) `subgraph({ composition:
    // true })` also uses, so the two navigators cannot drift on which way
    // an edge is walked or on what happens when an edge kind has no
    // recorded part side: a `part -> whole` edge ("from") reaches
    // its parts reversed ("in") and its wholes forward ("out"); a
    // `whole -> part` edge ("to") is the mirror.
    const { outEdgeKinds, inEdgeKinds } =
      partitionCompositionEdgeKindsByDirection(registry, edgeKinds, relation);

    // Uniform orientation (either set empty) needs no `inverseEdgeKinds` —
    // the direct-only compiled branch — and pays nothing beyond a plain
    // traversal; mixed orientation folds the other set in as the existing
    // union machinery's inverse branch.
    const [direction, directEdgeKinds, inverseEdgeKinds]: readonly [
      TraversalDirection,
      readonly string[],
      readonly string[],
    ] =
      outEdgeKinds.length > 0 ?
        ["out", outEdgeKinds, inEdgeKinds]
      : ["in", inEdgeKinds, []];

    const edgeAlias = `${nodeAlias}_edge`;
    validateSqlIdentifier(edgeAlias);

    // The derived edge alias is not caller-chosen the way `.traverse()`'s
    // is, so a collision is invisible to the caller until it silently
    // merges two different edge types under one alias — refuse
    // rather than let `whereEdge(edgeAlias, ...)` later target an
    // ambiguous traversal.
    if (this.#getEdgeKindNamesForAlias(edgeAlias) !== undefined) {
      throw new ConfigurationError(
        `.${relation}("${nodeAlias}") would derive the edge alias "${edgeAlias}", which this query already uses for another traversal. Choose a different alias for .${relation}("${nodeAlias}") or for the conflicting traversal.`,
        { alias: edgeAlias, relation, nodeAlias },
      );
    }

    const newState: QueryBuilderState = {
      ...this.#state,
      dynamicEdgeAliases: new Set([
        ...this.#state.dynamicEdgeAliases,
        edgeAlias,
      ]),
    };

    const traversalBuilder = new TraversalBuilder<
      G,
      AliasMap,
      EdgeAliasMap,
      string,
      string,
      TraversalDirection,
      false,
      false,
      false,
      RecursiveAliasMap,
      "open",
      DynamicEdgeType
    >(
      this.#config,
      newState,
      directEdgeKinds,
      edgeAlias,
      direction,
      fromAlias,
      inverseEdgeKinds,
      false,
      // Exhaustive until `recursive()` is given a bound to apply.
      EXHAUSTIVE_VARIABLE_LENGTH_STATE,
      undefined, // pendingEdgePredicates — default
      false,
      // A composition walk follows the rows that bind a part to its whole,
      // the same membership the cascade deletes by, not the read's window.
      compositionEdgeKindMembers(registry, edgeKinds),
    );

    // Sorted for deterministic output.
    const targetKindList = [...targetKinds].toSorted();

    // Recurse by default (the value proposition versus `traverse`), to the
    // closure rather than a bare `.recursive()`'s implicit cap: skip only
    // when the caller both asked for exactly one hop and requested neither a
    // depth nor a path column, so no accepted option is ever silently
    // dropped by the optimization.
    const wantsRecursiveOutput =
      (options?.depth ?? false) !== false || (options?.path ?? false) !== false;
    const willRecurse = !(options?.maxHops === 1 && !wantsRecursiveOutput);

    return (willRecurse ?
      traversalBuilder
        .recursive({
          ...(options?.maxHops === undefined ?
            {}
          : { maxHops: options.maxHops }),
          ...(options?.depth === undefined ? {} : { depth: options.depth }),
          ...(options?.path === undefined ? {} : { path: options.path }),
        })
        .toKindSet(targetKindList, nodeAlias)
    : traversalBuilder.toKindSet(
        targetKindList,
        nodeAlias,
      )) as unknown as CompositionNavigationResult<
      G,
      Aliases,
      EdgeAliases,
      RecursiveAliases,
      CoordinateState,
      NA,
      O
    >;
  }

  /**
   * Runtime-kind sibling of `traverse`; accepts a kind name or Store-issued
   * token. Throws `KindNotFoundError` if the edge kind is not registered.
   */
  traverseDynamic<T extends string | RuntimeEdgeKind, EA extends string>(
    edgeKind: T,
    edgeAlias: EA,
    options?: {
      direction?: TraversalDirection;
      expand?: TraversalExpansion;
      from?: keyof Aliases & string;
    } & IdentityTraversalOption<G>,
  ): TraversalBuilder<
    G,
    Aliases,
    EdgeAliases & Record<EA, EdgeAlias<DynamicEdgeTypeFor<T>>>,
    string,
    EA,
    TraversalDirection,
    false,
    false,
    false,
    RecursiveAliases,
    CoordinateState,
    DynamicEdgeTypeFor<T>
  > {
    return this.#beginDynamicTraversal(edgeKind, edgeAlias, false, options);
  }

  /**
   * Optionally traverses one edge kind or any kind in a nonempty list (LEFT JOIN semantics).
   * If no matching edge/node exists, the result will include null values.
   *
   * By default, traverses from the current node (last traversal target, or start node).
   * Use the `from` option to traverse from a different alias (fan-out pattern).
   *
   * @param options.direction - Direction of traversal: "out" (default) or "in"
   * @param options.expand - Ontology expansion mode for implying/inverse edges
   * @param options.from - Alias to traverse from (defaults to current/last traversal target)
   */
  optionalTraverse<
    const Kinds extends readonly (keyof G["edges"] & string)[],
    EA extends string,
  >(
    edgeKinds: Kinds & NonEmptyEdgeKindList<Kinds>,
    edgeAlias: EA,
    options?: {
      direction?: "out";
      expand?: TraversalExpansion;
      from?: keyof Aliases & string;
    } & IdentityTraversalOption<G>,
  ): TraversalBuilder<
    G,
    Aliases,
    EdgeAliases,
    Kinds[number],
    EA,
    "out",
    true,
    false,
    false,
    RecursiveAliases,
    CoordinateState
  >;

  optionalTraverse<
    const Kinds extends readonly (keyof G["edges"] & string)[],
    EA extends string,
  >(
    edgeKinds: Kinds & NonEmptyEdgeKindList<Kinds>,
    edgeAlias: EA,
    options: {
      direction: "in";
      expand?: TraversalExpansion;
      from?: keyof Aliases & string;
    } & IdentityTraversalOption<G>,
  ): TraversalBuilder<
    G,
    Aliases,
    EdgeAliases,
    Kinds[number],
    EA,
    "in",
    true,
    false,
    false,
    RecursiveAliases,
    CoordinateState
  >;

  optionalTraverse<EK extends keyof G["edges"] & string, EA extends string>(
    edgeKind: EK,
    edgeAlias: EA,
    options?: {
      direction?: "out";
      expand?: TraversalExpansion;
      from?: keyof Aliases & string;
    } & IdentityTraversalOption<G>,
  ): TraversalBuilder<
    G,
    Aliases,
    EdgeAliases,
    EK,
    EA,
    "out",
    true,
    false,
    false,
    RecursiveAliases,
    CoordinateState
  >;

  optionalTraverse<EK extends keyof G["edges"] & string, EA extends string>(
    edgeKind: EK,
    edgeAlias: EA,
    options: {
      direction: "in";
      expand?: TraversalExpansion;
      from?: keyof Aliases & string;
    } & IdentityTraversalOption<G>,
  ): TraversalBuilder<
    G,
    Aliases,
    EdgeAliases,
    EK,
    EA,
    "in",
    true,
    false,
    false,
    RecursiveAliases,
    CoordinateState
  >;

  optionalTraverse(
    edgeKind: string | readonly string[],
    edgeAlias: string,
    options?: StaticTraversalOptions,
  ): unknown {
    return this.#beginStaticTraversal(edgeKind, edgeAlias, true, options);
  }

  #beginStaticTraversal(
    edgeKind: string | readonly string[],
    edgeAlias: string,
    optional: boolean,
    options: StaticTraversalOptions | undefined,
  ) {
    validateSqlIdentifier(edgeAlias);
    const direction = options?.direction ?? "out";
    this.#assertIdentityTraversalAllowed(options);
    const expansion = options?.expand ?? this.#config.defaultTraversalExpansion;
    validateQuerySource(this.#state, false);
    validateTraversalOptions(direction, expansion);

    const requestedKinds =
      typeof edgeKind === "string" ?
        [edgeKind]
      : Object.freeze([...new Set(edgeKind)]);
    if (requestedKinds.length === 0) {
      const method = optional ? "optionalTraverse" : "traverse";
      throw new ConfigurationError(
        `${method}() requires a nonempty edge kind list.`,
        {
          code: "EMPTY_TRAVERSAL_EDGE_KINDS",
          edgeAlias,
        },
      );
    }
    // Scalar names retain their existing late-bound lookup behavior.
    if (typeof edgeKind !== "string") {
      for (const kind of requestedKinds) {
        if (!this.#config.registry.hasEdgeType(kind)) {
          throw new KindNotFoundError(kind, "edge", {
            graphId: this.#config.graphId,
          });
        }
      }
    }
    const { edgeKinds, inverseEdgeKinds } = this.#resolveTraversalEdgeKinds(
      requestedKinds,
      expansion,
    );

    return new TraversalBuilder(
      this.#config,
      requestedKinds.length > 1 ?
        {
          ...this.#state,
          requestedEdgeKindsByAlias: new Map(
            this.#state.requestedEdgeKindsByAlias,
          ).set(edgeAlias, requestedKinds),
        }
      : this.#state,
      edgeKinds,
      edgeAlias,
      direction,
      options?.from ?? this.#state.currentAlias,
      inverseEdgeKinds,
      optional,
      undefined, // variableLength — default
      undefined, // pendingEdgePredicates — default
      options?.includeIdentityMembers ?? false,
    );
  }

  /**
   * Runtime-kind sibling of `optionalTraverse`; accepts a kind name or
   * Store-issued token. LEFT JOIN semantics — non-matching rows produce a null
   * edge alias instead of dropping. Throws `KindNotFoundError` if the edge kind
   * is not registered.
   */
  optionalTraverseDynamic<
    T extends string | RuntimeEdgeKind,
    EA extends string,
  >(
    edgeKind: T,
    edgeAlias: EA,
    options?: {
      direction?: TraversalDirection;
      expand?: TraversalExpansion;
      from?: keyof Aliases & string;
    } & IdentityTraversalOption<G>,
  ): TraversalBuilder<
    G,
    Aliases,
    EdgeAliases & Record<EA, EdgeAlias<DynamicEdgeTypeFor<T>, true>>,
    string,
    EA,
    TraversalDirection,
    true,
    false,
    false,
    RecursiveAliases,
    CoordinateState,
    DynamicEdgeTypeFor<T>
  > {
    return this.#beginDynamicTraversal(edgeKind, edgeAlias, true, options);
  }

  /**
   * Shared body for `traverseDynamic` and `optionalTraverseDynamic`.
   * The only difference is the `optional` flag passed to the
   * `TraversalBuilder` constructor.
   */
  #beginDynamicTraversal<
    T extends string | RuntimeEdgeKind,
    EA extends string,
    Optional extends boolean,
  >(
    edgeKind: T,
    edgeAlias: EA,
    optional: Optional,
    options:
      | ({
          direction?: TraversalDirection;
          expand?: TraversalExpansion;
          from?: keyof Aliases & string;
          includeIdentityMembers?: boolean;
        } & IdentityTraversalOption<G>)
      | undefined,
  ): TraversalBuilder<
    G,
    Aliases,
    EdgeAliases & Record<EA, EdgeAlias<DynamicEdgeTypeFor<T>, Optional>>,
    string,
    EA,
    TraversalDirection,
    Optional,
    false,
    false,
    RecursiveAliases,
    CoordinateState,
    DynamicEdgeTypeFor<T>
  > {
    validateSqlIdentifier(edgeAlias);
    const edgeKindName = resolveRuntimeKindInput(
      edgeKind,
      "edge",
      getQueryBuilderInternalContext(this.#config).runtimeKindTokenResolver,
    );
    if (!this.#config.registry.hasEdgeType(edgeKindName)) {
      throw new KindNotFoundError(edgeKindName, "edge", {
        graphId: this.#config.graphId,
      });
    }

    const direction = options?.direction ?? "out";
    this.#assertIdentityTraversalAllowed(options);
    const expansion = options?.expand ?? this.#config.defaultTraversalExpansion;
    validateQuerySource(this.#state, false);
    validateTraversalOptions(direction, expansion);
    const fromAlias = options?.from ?? this.#state.currentAlias;
    const { edgeKinds, inverseEdgeKinds } = this.#resolveTraversalEdgeKinds(
      [edgeKindName],
      expansion,
    );

    const newState: QueryBuilderState = {
      ...this.#state,
      dynamicEdgeAliases: new Set([
        ...this.#state.dynamicEdgeAliases,
        edgeAlias,
      ]),
    };

    return new TraversalBuilder<
      G,
      Aliases,
      EdgeAliases & Record<EA, EdgeAlias<DynamicEdgeTypeFor<T>, Optional>>,
      string,
      EA,
      TraversalDirection,
      Optional,
      false,
      false,
      RecursiveAliases,
      CoordinateState,
      DynamicEdgeTypeFor<T>
    >(
      this.#config,
      newState,
      edgeKinds,
      edgeAlias,
      direction,
      fromAlias,
      inverseEdgeKinds,
      optional,
      undefined, // variableLength — default
      undefined, // pendingEdgePredicates — default
      options?.includeIdentityMembers ?? false,
    );
  }

  /** @internal Identifies this query's lexical expression scope. */
  getExpressionScopeIdentity(): symbol {
    return getExpressionScope(this.#config);
  }

  /**
   * @internal Refuses this builder for a `createFragment()` fragment whose
   * required aliases it does not hold: each must be a node alias here whose
   * every bound kind is the declared kind or one of its subclasses, the kinds
   * the fragment body was typed against.
   *
   * @throws ConfigurationError (`QUERY_FRAGMENT_REQUIREMENT_UNMET`)
   */
  assertFragmentRequirements(requires: Readonly<Record<string, string>>): void {
    for (const [alias, requiredKind] of Object.entries(requires)) {
      const boundKinds = this.#getKindNamesForAlias(alias);
      const admittedKinds = expandKindsForAxis(
        "subclasses",
        requiredKind,
        this.#config.registry,
      );
      if (
        boundKinds?.every((boundKind) => admittedKinds.includes(boundKind)) ===
        true
      ) {
        continue;
      }
      const bound =
        boundKinds === undefined ?
          `this query has no node alias "${alias}"`
        : `this query binds it to ${boundKinds.map((kind) => `"${kind}"`).join(", ")}`;
      throw new ConfigurationError(
        `A fragment requires alias "${alias}" to be a "${requiredKind}" node, but ${bound}.`,
        {
          code: "QUERY_FRAGMENT_REQUIREMENT_UNMET",
          alias,
          requiredKind,
          boundKinds,
        },
        {
          suggestion: `Pipe the fragment into a query whose "${alias}" alias is a "${requiredKind}" node.`,
        },
      );
    }
  }

  #expressionPredicate(
    predicate: Predicate | DatabaseExpression<boolean | undefined>,
  ): PredicateExpression {
    if ("__expr" in predicate) return predicate.__expr;
    assertExpressionScope(predicate, this.getExpressionScopeIdentity());
    if (predicate.valueType !== "boolean")
      throw new ConfigurationError(
        "A predicate requires a Boolean database expression.",
      );
    return { __type: "database_expression_predicate", expression: predicate };
  }

  #expressionContext(): QueryExpressionContext<
    G,
    Aliases,
    EdgeAliases,
    CoordinateState
  > {
    const aliases = createExpressionAliasContext<Aliases, EdgeAliases>(
      this.#config,
      this.#state,
    );
    const helpers = createExpressionSubqueryHelpers<
      QueryBuilder<
        G,
        EmptyAliasMap,
        EmptyEdgeAliasMap,
        EmptyRecursiveAliasMap,
        CoordinateState
      >,
      ExpressionAliasContext<Aliases, EdgeAliases, never>,
      (keyof Aliases | keyof EdgeAliases) & string
    >({
      parentScopeIdentity: this.getExpressionScopeIdentity(),
      parentProvenance: {
        graphId: this.#config.graphId,
        executionTarget:
          this.#config.backend === undefined ?
            undefined
          : backendDerivationRoot(this.#config.backend),
      },
      parentCoordinate: buildQueryAst(this.#config, this.#state),
      createSubquery: () => {
        const { resultPredicate: _resultPredicate, ...subqueryState } =
          this.#state;
        const config = { ...this.#config };
        registerQueryBuilderInternalContext(
          config,
          getQueryBuilderInternalContext(this.#config),
        );
        return new QueryBuilder(config, {
          ...subqueryState,
          startAlias: "",
          currentAlias: "",
          startKinds: [],
          startRequestedKinds: [],
          traversals: [],
          predicates: [],
          projection: [],
          orderBy: [],
          aggregateOrderBy: [],
          groupBy: undefined,
          having: undefined,
          limit: undefined,
          offset: undefined,
          fusion: undefined,
          dynamicNodeAliases: new Set(),
          dynamicEdgeAliases: new Set(),
        });
      },
      createOuterContext: (childScope) =>
        createExpressionAliasContext<Aliases, EdgeAliases, never>(
          this.#config,
          this.#state,
          (expression) =>
            createOuterReferenceExpression(expression, childScope),
        ),
    });
    return new Proxy(helpers, {
      get(target, key, receiver) {
        if (key === "$exists" || key === "$scalar")
          return Reflect.get(target, key, receiver);
        return Reflect.get(aliases, key);
      },
    }) as QueryExpressionContext<G, Aliases, EdgeAliases, CoordinateState>;
  }

  /** Projects database expressions; the callback runs once when building the query. */
  project<
    const Fields extends Readonly<
      Record<
        string,
        DatabaseExpression<
          unknown,
          (keyof Aliases | keyof EdgeAliases) & string
        >
      >
    >,
  >(
    build: (
      context: QueryExpressionContext<G, Aliases, EdgeAliases, CoordinateState>,
    ) => Fields,
  ): ExecutableProjectionQuery<
    Fields,
    QueryExpressionContext<G, Aliases, EdgeAliases, CoordinateState>
  > {
    return this.#project(build(this.#expressionContext()));
  }

  #project<Fields extends DatabaseProjection>(
    fields: Fields,
  ): ExecutableProjectionQuery<
    Fields,
    QueryExpressionContext<G, Aliases, EdgeAliases, CoordinateState>
  > {
    if (Object.getOwnPropertySymbols(fields).length > 0)
      throw new ConfigurationError("Projection output names must be strings.");
    const entries = Object.entries(fields);
    if (entries.length === 0)
      throw new ConfigurationError(
        "project() requires at least one database expression.",
      );
    const outputNames = entries.map(([outputName]) => outputName);
    refuseCaseInsensitiveOutputKeys(outputNames, "project");
    refuseReservedOutputKeys(outputNames);
    const projection = entries.map(([outputName, source]) => {
      validateSqlIdentifier(outputName);
      if (outputName === "typegraphschemaversion")
        throw new ConfigurationError("Projection output name is reserved.");
      if (!isDatabaseExpression(source))
        throw new ConfigurationError(
          "project() accepts database expressions; use expr.literal() for constants.",
        );
      assertExpressionScope(source, this.getExpressionScopeIdentity());
      return { outputName, source };
    });
    return new ExecutableProjectionQuery(
      this.#config,
      { ...this.#state, projection },
      fields,
      () => this.#expressionContext(),
    );
  }

  /** Counts match rows (or groups), preserving offset and limit. */
  count(): Promise<number> {
    return executeQueryTerminal(this.#config, this.#state, "count");
  }

  /** Tests whether the bounded relation contains a row. */
  async exists(): Promise<boolean> {
    return (
      (await executeQueryTerminal(this.#config, this.#state, "exists")) > 0
    );
  }

  /**
   * Selects fields to return.
   */
  select<R>(
    selectFunction: (
      context: SelectContext<Aliases, EdgeAliases, RecursiveAliases>,
    ) => R,
  ): ExecutableQuery<G, Aliases, EdgeAliases, RecursiveAliases, R> {
    // For now, project all fields from all aliases
    // A more sophisticated implementation would parse the selectFn

    // Start node fields (including metadata)
    const startFields = buildNodeFields(this.#state.startAlias);

    // Traversal node and edge fields (including metadata)
    // Edge fields are in the node's CTE, so we pass the node alias for CTE reference
    const traversalFields = this.#state.traversals.flatMap((traversal) => [
      ...buildEdgeFields(traversal.edgeAlias, traversal.nodeAlias),
      ...buildNodeFields(traversal.nodeAlias),
    ]);

    const projection = [...startFields, ...traversalFields];

    const newState: QueryBuilderState = {
      ...this.#state,
      projection,
    };

    return new ExecutableQuery(this.#config, newState, selectFunction);
  }

  /**
   * Selects fields including aggregates.
   * Use with groupBy() for aggregate queries.
   *
   * @param fields - Object mapping output names to field refs or aggregate expressions
   */
  aggregate<
    R extends Record<
      string,
      | FieldRef
      | AggregateExpr
      | FilteredAggregateExpr<
          AggregateFunction,
          FieldRef,
          Aliases & EdgeAliases
        >
    >,
  >(fields: R): ExecutableAggregateQuery<G, Aliases & EdgeAliases, R>;
  aggregate<
    const Fields extends Readonly<
      Record<
        string,
        DatabaseExpression<
          unknown,
          (keyof Aliases | keyof EdgeAliases) & string
        >
      >
    >,
  >(
    build: (
      context: QueryExpressionContext<G, Aliases, EdgeAliases, CoordinateState>,
    ) => Fields,
  ): ExecutableProjectionQuery<
    Fields,
    QueryExpressionContext<G, Aliases, EdgeAliases, CoordinateState>
  >;
  aggregate<R extends AggregateFields, Fields extends DatabaseProjection>(
    fields:
      | R
      | ((
          context: QueryExpressionContext<
            G,
            Aliases,
            EdgeAliases,
            CoordinateState
          >,
        ) => Fields),
  ):
    | ExecutableAggregateQuery<G, Aliases & EdgeAliases, R>
    | ExecutableProjectionQuery<
        Fields,
        QueryExpressionContext<G, Aliases, EdgeAliases, CoordinateState>
      > {
    if (typeof fields === "function")
      return this.#project(fields(this.#expressionContext()));
    assertAggregateKeys(Object.keys(fields));

    const resolvedFields = Object.fromEntries(
      Object.entries(fields).map(([outputName, source]) => [
        outputName,
        source.__type === "filtered_aggregate" ?
          this.#resolveFilteredAggregate(source)
        : source.__type === "aggregate" ? this.#resolveAggregate(source)
        : this.#resolveAggregateField(source),
      ]),
    ) as ResolvedAggregateFields<R>;

    const projection = Object.entries<FieldRef | AggregateExpr>(
      resolvedFields,
    ).map(([outputName, source]): ProjectedField => {
      const sourceAlias =
        source.__type === "aggregate" ? source.field.alias : source.alias;
      const edgeTraversal = this.#state.traversals.find(
        (traversal) => traversal.edgeAlias === sourceAlias,
      );
      return edgeTraversal === undefined ?
          { outputName, source }
        : {
            outputName,
            source,
            cteAlias: aliasCteName(edgeTraversal.nodeAlias),
          };
    });

    const newState: QueryBuilderState = {
      ...this.#state,
      projection,
    };

    return new ExecutableAggregateQuery<G, Aliases & EdgeAliases, R>(
      this.#config,
      newState,
      resolvedFields,
    );
  }

  /** Types an aggregate() property by its alias's schema. */
  #resolveAggregateField(fieldRef: FieldRef): FieldRef {
    if (
      fieldRef.path.length !== 1 ||
      fieldRef.path[0] !== "props" ||
      fieldRef.jsonPointer === undefined
    )
      return fieldRef;

    const segments = parseJsonPointer(fieldRef.jsonPointer);
    if (segments.length === 0) return fieldRef;

    const typeInfo = resolveAggregateFieldTypeInfo(
      this.#config.schemaIntrospector,
      this.#getKindNamesForAlias(fieldRef.alias),
      this.#getEdgeKindNamesForAlias(fieldRef.alias),
      segments,
    );
    if (typeInfo === undefined) return fieldRef;
    return {
      ...fieldRef,
      valueType: typeInfo.valueType,
      elementType: typeInfo.elementType,
    };
  }

  /** Types an aggregate's operand and checks the function can take it. */
  #resolveAggregate(aggregate: AggregateExpr): AggregateExpr {
    const field = this.#resolveAggregateField(aggregate.field);
    validateAggregateOperand(aggregate, field.valueType);
    return { ...aggregate, field };
  }

  /** Runs a filtered aggregate's callback against this query's alias. */
  #resolveFilteredAggregate(filtered: AnyFilteredAggregateExpr): AggregateExpr {
    return {
      ...this.#resolveAggregate(filtered.aggregate),
      filter: resolveAggregateFilter(
        filtered,
        this.#aggregateFilterScope(filtered.aggregate.field.alias),
        this.#config.schemaIntrospector,
      ),
    };
  }

  #aggregateFilterScope(alias: string): AggregateFilterScope | undefined {
    const nodeKindNames = this.#getKindNamesForAlias(alias);
    if (nodeKindNames !== undefined)
      return {
        accessor: this.#createNodeAccessor(alias),
        dynamic: this.#state.dynamicNodeAliases.has(alias),
        entity: "node",
        kindNames: nodeKindNames,
      };
    const edgeKindNames = this.#getEdgeKindNamesForAlias(alias);
    return edgeKindNames === undefined ? undefined : (
        {
          accessor: this.#createEdgeAccessor(alias),
          dynamic: this.#state.dynamicEdgeAliases.has(alias),
          entity: "edge",
          kindNames: edgeKindNames,
        }
      );
  }

  /**
   * Orders results.
   */
  orderBy(
    build: (
      context: QueryExpressionContext<G, Aliases, EdgeAliases, CoordinateState>,
    ) => DatabaseExpression<
      unknown,
      (keyof Aliases | keyof EdgeAliases) & string
    >,
    direction?: SortDirection,
  ): QueryBuilder<G, Aliases, EdgeAliases, RecursiveAliases, CoordinateState>;
  orderBy<A extends (keyof Aliases | keyof EdgeAliases) & string>(
    alias: A,
    field: AliasOrderField<Aliases, EdgeAliases, A>,
    direction?: SortDirection,
  ): QueryBuilder<G, Aliases, EdgeAliases, RecursiveAliases, CoordinateState>;
  orderBy(
    alias:
      | ((
          context: QueryExpressionContext<
            G,
            Aliases,
            EdgeAliases,
            CoordinateState
          >,
        ) => DatabaseExpression)
      | ((keyof Aliases | keyof EdgeAliases) & string),
    field?: string,
    direction: SortDirection = "asc",
  ): QueryBuilder<G, Aliases, EdgeAliases, RecursiveAliases, CoordinateState> {
    if (typeof alias === "function") {
      const expression = alias(this.#expressionContext());
      assertExpressionScope(expression, this.getExpressionScopeIdentity());
      const sort = field ?? "asc";
      validateSortDirection(sort);
      return new QueryBuilder(this.#config, {
        ...this.#state,
        orderBy: [
          ...this.#state.orderBy,
          { field: expression, direction: sort },
        ],
      });
    }
    if (field === undefined)
      throw new ConfigurationError("orderBy() requires a field.");
    validateSortDirection(direction);
    const orderSpec = resolveAliasOrderSpec(
      this.#config.schemaIntrospector,
      this.#state,
      alias,
      field,
      direction,
    );

    const newState: QueryBuilderState = {
      ...this.#state,
      orderBy: [...this.#state.orderBy, orderSpec],
    };

    return new QueryBuilder(this.#config, newState);
  }

  /**
   * Limits the number of results.
   */
  limit(
    n: number,
  ): QueryBuilder<G, Aliases, EdgeAliases, RecursiveAliases, CoordinateState> {
    validateQueryRange(n, "limit");
    return new QueryBuilder(this.#config, {
      ...this.#state,
      limit: n,
    });
  }

  /**
   * Offsets the results.
   */
  offset(
    n: number,
  ): QueryBuilder<G, Aliases, EdgeAliases, RecursiveAliases, CoordinateState> {
    validateQueryRange(n, "offset");
    return new QueryBuilder(this.#config, {
      ...this.#state,
      offset: n,
    });
  }

  /**
   * Groups results by the specified field.
   * Use with aggregate functions like COUNT, SUM, AVG in select().
   *
   * @param alias - The node alias to group by
   * @param field - The field name to group by
   */
  groupBy(
    build: (
      context: QueryExpressionContext<G, Aliases, EdgeAliases, CoordinateState>,
    ) =>
      | DatabaseExpression<
          unknown,
          (keyof Aliases | keyof EdgeAliases) & string
        >
      | readonly DatabaseExpression<
          unknown,
          (keyof Aliases | keyof EdgeAliases) & string
        >[],
  ): QueryBuilder<G, Aliases, EdgeAliases, RecursiveAliases, CoordinateState>;
  groupBy<A extends keyof Aliases & string>(
    alias: A,
    field: string,
  ): QueryBuilder<G, Aliases, EdgeAliases, RecursiveAliases, CoordinateState>;
  groupBy(
    alias:
      | (keyof Aliases & string)
      | ((
          context: QueryExpressionContext<
            G,
            Aliases,
            EdgeAliases,
            CoordinateState
          >,
        ) => DatabaseExpression | readonly DatabaseExpression[]),
    field?: string,
  ): QueryBuilder<G, Aliases, EdgeAliases, RecursiveAliases, CoordinateState> {
    if (typeof alias === "function") {
      const value = alias(this.#expressionContext());
      const fields: readonly DatabaseExpression[] =
        Array.isArray(value) ? value : [value as DatabaseExpression];
      if (fields.length === 0)
        throw new ConfigurationError(
          "groupBy() requires at least one database expression.",
        );
      for (const expression of fields)
        assertExpressionScope(expression, this.getExpressionScopeIdentity());
      return new QueryBuilder(this.#config, {
        ...this.#state,
        groupBy: {
          fields: [...(this.#state.groupBy?.fields ?? []), ...fields],
        },
      });
    }
    if (field === undefined)
      throw new ConfigurationError("groupBy() requires a field.");
    const kindNames = this.#getKindNamesForAlias(alias);
    const typeInfo =
      kindNames ?
        this.#config.schemaIntrospector.getSharedFieldTypeInfo(kindNames, field)
      : undefined;
    assertSharedNodeField(kindNames, field, typeInfo);

    const fieldRefValue: FieldRef = {
      __type: "field_ref",
      alias,
      path: ["props"],
      jsonPointer: jsonPointer([field]),
      valueType: typeInfo?.valueType,
      elementType: typeInfo?.elementType,
    };

    const existingFields = this.#state.groupBy?.fields ?? [];
    const newGroupBy: GroupBySpec = {
      fields: [...existingFields, fieldRefValue],
    };

    return new QueryBuilder(this.#config, {
      ...this.#state,
      groupBy: newGroupBy,
    });
  }

  /**
   * Groups results by the node ID.
   * Use when you want to group by a complete node rather than a specific field.
   *
   * @param alias - The node alias to group by (uses the node's ID)
   */
  groupByNode<A extends keyof Aliases & string>(
    alias: A,
  ): QueryBuilder<G, Aliases, EdgeAliases, RecursiveAliases, CoordinateState> {
    const fieldRefValue: FieldRef = {
      __type: "field_ref",
      alias,
      path: ["id"],
      valueType: "string",
    };

    const existingFields = this.#state.groupBy?.fields ?? [];
    const newGroupBy: GroupBySpec = {
      fields: [...existingFields, fieldRefValue],
    };

    return new QueryBuilder(this.#config, {
      ...this.#state,
      groupBy: newGroupBy,
    });
  }

  /**
   * Filters grouped results using aggregate conditions (HAVING clause).
   * Use after groupBy() to filter based on aggregate values.
   *
   * @param predicate - A predicate expression to filter groups
   */
  having(
    predicateOrBuild:
      | PredicateExpression
      | FilteredAggregateComparison<Aliases & EdgeAliases>
      | ((
          context: QueryExpressionContext<
            G,
            Aliases,
            EdgeAliases,
            CoordinateState
          >,
        ) => DatabaseExpression<
          boolean | undefined,
          (keyof Aliases | keyof EdgeAliases) & string
        >),
  ): QueryBuilder<G, Aliases, EdgeAliases, RecursiveAliases, CoordinateState> {
    const predicate =
      typeof predicateOrBuild === "function" ?
        this.#expressionPredicate(predicateOrBuild(this.#expressionContext()))
      : predicateOrBuild.__type === "filtered_aggregate_comparison" ?
        {
          __type: "aggregate_comparison" as const,
          op: predicateOrBuild.op,
          aggregate: this.#resolveFilteredAggregate(predicateOrBuild.aggregate),
          value: predicateOrBuild.value,
        }
      : predicateOrBuild;
    refuseMisplacedRelevancePredicate(predicate, "having");
    return new QueryBuilder(this.#config, {
      ...this.#state,
      having:
        this.#state.having === undefined ?
          predicate
        : { __type: "and", predicates: [this.#state.having, predicate] },
    });
  }

  /**
   * Sets fusion parameters for hybrid (vector + fulltext) queries.
   *
   * Applies only when the query contains both a `.similarTo()` and a
   * `.$fulltext.matches()` predicate. Without this call, the default is
   * RRF with k=60 and equal weights. A mismatch between `.fuseWith()`
   * configuration and the predicates on the query is caught during
   * compilation, not here.
   *
   * @example
   * ```typescript
   * store.query()
   *   .from("Document", "d")
   *   .whereNode("d", d =>
   *     d.$fulltext.matches("renewable energy", 50)
   *       .and(d.embedding.similarTo(vec, 50))
   *       .and(d.tenantId.eq(tenant))
   *   )
   *   .fuseWith({ k: 60, weights: { fulltext: 1.5 } })
   *   .limit(10)
   *   .execute();
   * ```
   */
  fuseWith(
    options: HybridFusionOptions,
  ): QueryBuilder<G, Aliases, EdgeAliases, RecursiveAliases, CoordinateState> {
    // A snapshot, validated and then kept: the query compiles and
    // fingerprints its cursor from the options supplied here, read however
    // the caller's object holds them, never from a caller object mutated
    // later.
    const fusion = snapshotHybridFusionOptions(options);
    validateHybridFusionOptions(fusion);
    return new QueryBuilder(this.#config, {
      ...this.#state,
      fusion,
    });
  }

  /**
   * Applies a query fragment to transform this builder.
   *
   * Fragments are reusable query transformations that can add predicates,
   * traversals, ordering, and other query operations. Use this for
   * composing complex queries from simpler, reusable parts.
   *
   * An inline function is typed by this builder. A `createFragment()`
   * fragment keeps every alias this builder carries and adds its own; piping
   * one into a builder that lacks an alias it requires, binds that alias at
   * another kind, or already uses an alias it adds is a compile error here.
   *
   * @example
   * ```typescript
   * // Define a reusable fragment that requires a `User` alias `u`
   * const activeUsers = createFragment<MyGraph>()({ u: "User" }, (q) =>
   *   q.whereNode("u", ({ status }) => status.eq("active"))
   * );
   *
   * // Apply the fragment
   * const results = await query()
   *   .from("User", "u")
   *   .pipe(activeUsers)
   *   .select((ctx) => ctx.u)
   *   .execute();
   * ```
   *
   * @param fragment - A function that transforms the builder
   * @returns The transformed builder
   */
  pipe<
    OutAliases extends AliasMap,
    OutEdgeAliases extends EdgeAliasMap = EdgeAliases,
    OutRecAliases extends RecursiveAliasMap = RecursiveAliases,
  >(
    fragment: (
      builder: QueryBuilder<
        G,
        Aliases,
        EdgeAliases,
        RecursiveAliases,
        CoordinateState
      >,
    ) => QueryBuilder<
      G,
      OutAliases,
      OutEdgeAliases,
      OutRecAliases,
      CoordinateState
    >,
  ): QueryBuilder<
    G,
    OutAliases,
    OutEdgeAliases,
    OutRecAliases,
    CoordinateState
  > {
    return fragment(this);
  }

  /**
   * Gets all kind names for an alias.
   */
  #getKindNamesForAlias(alias: string): readonly string[] | undefined {
    if (hasQuerySource(this.#state) && alias === this.#state.startAlias) {
      return this.#state.startKinds;
    }
    for (const traversal of this.#state.traversals) {
      if (traversal.nodeAlias === alias) {
        return traversal.nodeKinds;
      }
    }
    return undefined;
  }

  /**
   * Determines the appropriate field builder based on Zod schema type.
   */
  #getFieldBuilderForProperty(
    kindNames: readonly string[] | undefined,
    property: string,
    alias: string,
  ): BaseFieldAccessor {
    const typeInfo =
      kindNames ?
        this.#config.schemaIntrospector.getSharedFieldTypeInfo(
          kindNames,
          property,
        )
      : undefined;

    assertSharedNodeField(kindNames, property, typeInfo);
    const ref = fieldRef(alias, ["props"], {
      jsonPointer: jsonPointer([property]),
      valueType: typeInfo?.valueType,
      elementType: typeInfo?.elementType,
    });

    return this.#buildFieldBuilderForTypeInfo(ref, typeInfo);
  }

  #buildFieldBuilderForTypeInfo(
    ref: ReturnType<typeof fieldRef>,
    typeInfo: FieldTypeInfo | undefined,
  ): BaseFieldAccessor {
    return buildFieldBuilderForTypeInfo(ref, typeInfo);
  }

  #createNodeAccessor(alias: string): NodeAccessor<AnyNodeType> {
    const kindNames = this.#getKindNamesForAlias(alias);
    const idAccessor = stringField(
      fieldRef(alias, ["id"], { valueType: "string" }),
    );
    const kindAccessor = stringField(
      fieldRef(alias, ["kind"], { valueType: "string" }),
    );
    const fulltextAccessor = createFulltextAccessor(
      alias,
      kindNames === undefined ? undefined : (
        () =>
          this.#config.schemaIntrospector.kindsWithoutSearchableField(kindNames)
      ),
    );
    const metadataAccessor = createMetadataAccessor(alias, false);

    if (this.#state.dynamicNodeAliases.has(alias)) {
      return {
        id: idAccessor,
        kind: kindAccessor,
        $fulltext: fulltextAccessor,
        $meta: metadataAccessor,
        field: (name: string) =>
          createDynamicFieldBuilder(
            this.#config.schemaIntrospector,
            alias,
            name,
            kindNames,
            "node",
          ),
      } as unknown as NodeAccessor<AnyNodeType>;
    }

    // Use a Proxy to provide flattened property access
    return new Proxy({} as NodeAccessor<AnyNodeType>, {
      get: (_, property: string | symbol) => {
        // Handle symbols and special properties to avoid infinite loops
        if (typeof property === "symbol") return;

        // System fields
        if (property === "id") return idAccessor;
        if (property === "kind") return kindAccessor;
        if (property === "$fulltext") return fulltextAccessor;
        if (property === "$meta") return metadataAccessor;

        // A DECLARED field wins over the interop exemption: `toJSON` and `then`
        // are legal schema field names, and the accessor type offers them, so
        // resolving them to `undefined` here made a declared field
        // unaddressable in a predicate. Only an UNDECLARED probe resolves to
        // `undefined`, keeping the accessor safe to await or stringify.
        if (
          isInteropProbeKey(property) &&
          !(
            kindNames !== undefined &&
            this.#config.schemaIntrospector.hasDeclaredField(
              kindNames,
              property,
            )
          )
        ) {
          return;
        }

        // Schema properties
        return this.#getFieldBuilderForProperty(kindNames, property, alias);
      },
    });
  }

  /**
   * Guards `includeIdentityMembers` against a non-identity-enabled builder.
   */
  #assertIdentityTraversalAllowed(
    options: Readonly<{ includeIdentityMembers?: boolean }> | undefined,
  ): void {
    if (!options?.includeIdentityMembers || this.#config.identityEnabled) {
      return;
    }
    throw new ConfigurationError(
      "includeIdentityMembers requires an identity-enabled graph registry.",
      { code: "IDENTITY_NOT_ENABLED", graphId: this.#config.graphId },
      {
        suggestion:
          "Enable defineGraph(...).identity and build the registry from that graph.",
      },
    );
  }

  #resolveTraversalEdgeKinds(
    requestedKinds: readonly string[],
    expansion: TraversalExpansion,
  ): Readonly<{
    edgeKinds: readonly string[];
    inverseEdgeKinds: readonly string[];
  }> {
    const includeImplyingEdges =
      expansion === "implying" || expansion === "all";
    const includeInverseEdges = expansion === "inverse" || expansion === "all";
    const directKinds =
      includeImplyingEdges ?
        requestedKinds.flatMap((kind) =>
          this.#config.registry.expandImplyingEdges(kind),
        )
      : requestedKinds;
    const edgeKinds = [...new Set(directKinds)];
    const inverseEdgeKinds =
      includeInverseEdges ?
        this.#expandInverseTraversalEdgeKinds(edgeKinds, includeImplyingEdges)
      : [];
    return { edgeKinds, inverseEdgeKinds };
  }

  #expandInverseTraversalEdgeKinds(
    edgeKinds: readonly string[],
    includeImplyingEdges: boolean,
  ): readonly string[] {
    const inverseKinds = new Set<string>();

    for (const kind of edgeKinds) {
      const inverseKind = this.#config.registry.getInverseEdge(kind);
      if (inverseKind === undefined) {
        continue;
      }

      inverseKinds.add(inverseKind);

      if (!includeImplyingEdges) {
        continue;
      }

      for (const implyingKind of this.#config.registry.expandImplyingEdges(
        inverseKind,
      )) {
        inverseKinds.add(implyingKind);
      }
    }

    return [...inverseKinds];
  }

  /**
   * Gets edge kind names for an edge alias.
   */
  #getEdgeKindNamesForAlias(alias: string): readonly string[] | undefined {
    for (const traversal of this.#state.traversals) {
      if (traversal.edgeAlias === alias) {
        return mergeEdgeKinds(traversal);
      }
    }
    return undefined;
  }

  /**
   * Determines the appropriate field builder for an edge property based on Zod schema type.
   */
  #getFieldBuilderForEdgeProperty(
    edgeKindNames: readonly string[] | undefined,
    property: string,
    alias: string,
  ): BaseFieldAccessor {
    const typeInfo =
      edgeKindNames ?
        this.#config.schemaIntrospector.getSharedEdgeFieldTypeInfo(
          edgeKindNames,
          property,
        )
      : undefined;

    const ref = fieldRef(alias, ["props"], {
      jsonPointer: jsonPointer([property]),
      valueType: typeInfo?.valueType,
      elementType: typeInfo?.elementType,
    });

    return this.#buildFieldBuilderForTypeInfo(ref, typeInfo);
  }

  #createEdgeAccessor(alias: string): EdgeAccessor<EdgeType> {
    const edgeKindNames = this.#getEdgeKindNamesForAlias(alias);
    const idAccessor = stringField(
      fieldRef(alias, ["id"], { valueType: "string" }),
    );
    const kindAccessor = stringField(
      fieldRef(alias, ["kind"], { valueType: "string" }),
    );
    const fromIdAccessor = stringField(
      fieldRef(alias, ["from_id"], { valueType: "string" }),
    );
    const toIdAccessor = stringField(
      fieldRef(alias, ["to_id"], { valueType: "string" }),
    );
    const metadataAccessor = createMetadataAccessor(alias, true);

    if (this.#state.dynamicEdgeAliases.has(alias)) {
      return {
        id: idAccessor,
        kind: kindAccessor,
        fromId: fromIdAccessor,
        toId: toIdAccessor,
        $meta: metadataAccessor,
        field: (name: string) =>
          createDynamicFieldBuilder(
            this.#config.schemaIntrospector,
            alias,
            name,
            edgeKindNames,
            "edge",
          ),
      } as unknown as EdgeAccessor<EdgeType>;
    }

    // Use a Proxy to provide flattened property access
    return new Proxy({} as EdgeAccessor<EdgeType>, {
      get: (_, property: string | symbol) => {
        // Handle symbols and special properties to avoid infinite loops
        if (typeof property === "symbol") return;

        // System fields
        if (property === "id") return idAccessor;
        if (property === "kind") return kindAccessor;
        if (property === "fromId") return fromIdAccessor;
        if (property === "toId") return toIdAccessor;
        if (property === "$meta") return metadataAccessor;

        // A DECLARED field wins over the interop exemption — see
        // #createNodeAccessor.
        if (
          isInteropProbeKey(property) &&
          !(
            edgeKindNames !== undefined &&
            this.#config.schemaIntrospector.hasDeclaredEdgeField(
              edgeKindNames,
              property,
            )
          )
        ) {
          return;
        }

        // Schema properties
        return this.#getFieldBuilderForEdgeProperty(
          edgeKindNames,
          property,
          alias,
        );
      },
    });
  }
}
