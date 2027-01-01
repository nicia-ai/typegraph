/**
 * Fluent query builder for TypeGraph.
 *
 * Provides a type-safe, chainable API for building queries.
 * Each method returns a new builder instance with expanded type information.
 *
 * This module re-exports from the builder submodules and provides the
 * createQueryBuilder factory function.
 */
import { type GraphDef } from "../core/define-graph";
import { ConfigurationError } from "../errors";
import { type KindRegistry } from "../registry/kind-registry";
import { resolveDefaultAliasExpansion } from "./builder/alias-expansion";
import {
  type CreateQueryBuilderOptions,
  type EmptyAliasMap,
  type EmptyEdgeAliasMap,
  type EmptyRecursiveAliasMap,
  QueryBuilder,
  type QueryBuilderConfig,
  type QueryBuilderState,
  type QueryCoordinateState,
} from "./builder/index";
import {
  type QueryBuilderInternalContext,
  registerQueryBuilderInternalContext,
} from "./builder/internal-context";
import {
  type QueryOperationSource,
  withQueryOperationSource,
} from "./builder/query-operation";
import { schemaIntrospectorFor } from "./schema-introspector";

// Re-export all classes
export {
  ExecutableAggregateQuery,
  ExecutableQuery,
  executeOneStatementBatch,
  QueryBuilder,
} from "./builder/index";

// Re-export aggregate helpers
export {
  avg,
  count,
  countDistinct,
  countDistinctEdges,
  countEdges,
  field,
  having,
  havingEq,
  havingGt,
  havingGte,
  havingLt,
  havingLte,
  max,
  min,
  sum,
} from "./builder/index";

// Re-export types
export type {
  AggregateResult,
  AliasMap,
  AliasOrderField,
  AssignableNodeKinds,
  BatchableQuery,
  BatchResults,
  CommonPropertyKeys,
  CompiledOneStatementRead,
  CompositionNavigationOptions,
  CompositionWholeKinds,
  DynamicEdgeAccessor,
  DynamicEdgeType,
  DynamicFieldBuilder,
  DynamicNodeAccessor,
  DynamicNodeKind,
  DynamicNodeType,
  DynamicSelectableEdge,
  DynamicSelectableNode,
  EdgeAccessor,
  EdgeMetadataAccessor,
  EdgeOrderField,
  EmbeddableOneStatementRead,
  EmptyAliasMap,
  EmptyEdgeAliasMap,
  EmptyRecursiveAliasMap,
  ExecutableOneStatementRead,
  ExpansionAliasNodeType,
  FieldAccessor,
  ForwardedExpansionAxes,
  IdentityTraversalOption,
  NodeAccessor,
  NodeAlias,
  NodeCandidateQuery,
  NodeCandidateSelection,
  NodeMetadataAccessor,
  NodeOrderField,
  NodePropsFor,
  OneStatementBatchableQuery,
  OneStatementBatchReads,
  OneStatementBatchResults,
  PaginatedResult,
  PaginateOptions,
  PropsAccessor,
  QualifiedRecursivePath,
  QualifiedRecursivePathEdge,
  QualifiedRecursivePathElement,
  QualifiedRecursivePathNode,
  QualifiedRecursivePathOption,
  QueryCoordinateState,
  RecursiveTraversalOptions,
  SelectableEdge,
  SelectableNode,
  SelectContext,
  StreamOptions,
  SubsumedNodeType,
  TraversalExpansion,
} from "./builder/index";

// ============================================================
// Factory Function
// ============================================================

/** Compiler inputs requested only by the Store's private candidate builder. */
export interface CandidateQueryInputs {
  config?: QueryBuilderConfig;
  /** Underlying control of this Store's recorded adoption, scoped to this call. */
  recordedControl?: object;
}

/**
 * Creates a new query builder for a graph.
 *
 * @param graphId - The graph identifier
 * @param registry - The kind registry for ontology lookups
 * @param options - Optional backend and dialect configuration
 * @returns A new QueryBuilder instance
 *
 * @example
 * ```typescript
 * // Without execution capability (compile only)
 * const builder = createQueryBuilder<MyGraph>("my_graph", registry);
 *
 * // With execution capability
 * const builder = createQueryBuilder<MyGraph>("my_graph", registry, {
 *   backend: myBackend,
 *   dialect: "sqlite",
 * });
 * ```
 */
type InternalCreateQueryBuilderOptions = CreateQueryBuilderOptions &
  QueryBuilderInternalContext &
  Readonly<{
    /**
     * Set by a Store building the query inside a transaction: each execution
     * enters one operation of that transaction's session through it.
     */
    operationSource?: QueryOperationSource | undefined;
  }>;

export type InitialQueryBuilder<
  G extends GraphDef,
  CoordinateState extends QueryCoordinateState = "open",
> = QueryBuilder<
  G,
  EmptyAliasMap,
  EmptyEdgeAliasMap,
  EmptyRecursiveAliasMap,
  CoordinateState
>;

export function createQueryBuilder<G extends GraphDef>(
  graphId: string,
  registry: KindRegistry,
  options?: CreateQueryBuilderOptions,
): InitialQueryBuilder<G>;
export function createQueryBuilder<G extends GraphDef>(
  graphId: string,
  registry: KindRegistry,
  options?: CreateQueryBuilderOptions,
): InitialQueryBuilder<G> {
  return createQueryBuilderWithContext<G>(graphId, registry, options);
}

export function createInternalQueryBuilder<
  G extends GraphDef,
  CoordinateState extends QueryCoordinateState = "open",
>(
  graphId: string,
  registry: KindRegistry,
  options?: InternalCreateQueryBuilderOptions,
  candidate?: CandidateQueryInputs,
): InitialQueryBuilder<G, CoordinateState> {
  return createQueryBuilderWithContext<G, CoordinateState>(
    graphId,
    registry,
    options,
    candidate,
  );
}

function createQueryBuilderWithContext<
  G extends GraphDef,
  CoordinateState extends QueryCoordinateState = "open",
>(
  graphId: string,
  registry: KindRegistry,
  options?: InternalCreateQueryBuilderOptions,
  candidate?: CandidateQueryInputs,
): InitialQueryBuilder<G, CoordinateState> {
  const schemaIntrospector = schemaIntrospectorFor(registry);
  if (options?.identityEnabled === true && registry.identity === undefined) {
    throw new ConfigurationError(
      "Identity-aware query compilation requires an identity-enabled graph registry.",
      { code: "IDENTITY_NOT_ENABLED", graphId },
      {
        suggestion:
          "Build the registry from a graph whose defineGraph(...) config includes identity.",
      },
    );
  }
  if (
    options?.identitySameIdAcrossKinds !== undefined &&
    registry.identity === undefined
  ) {
    throw new ConfigurationError(
      "identitySameIdAcrossKinds requires an identity-enabled graph registry.",
      { code: "IDENTITY_NOT_ENABLED", graphId },
      {
        suggestion:
          "Configure sameIdAcrossKinds on defineGraph(...).identity instead.",
      },
    );
  }

  // Build config, only including optional properties if defined. The
  // operation source rides on the config itself, so every query built from it
  // carries it; the internal context below is registered on that same object.
  const config: QueryBuilderConfig = withQueryOperationSource(
    {
      graphId,
      registry,
      schemaIntrospector,
      defaultTraversalExpansion:
        options?.defaultTraversalExpansion ?? "inverse",
      defaultExpansion: resolveDefaultAliasExpansion(
        options?.defaultExpansion,
        "defaultExpansion",
      ),
      identityEnabled:
        options?.identityEnabled ?? registry.identity !== undefined,
      identitySameIdAcrossKinds:
        options?.identitySameIdAcrossKinds ??
        registry.identity?.sameIdAcrossKinds ??
        "fold",
      ...(options?.backend !== undefined && { backend: options.backend }),
      ...(options?.dialect !== undefined && { dialect: options.dialect }),
      ...(options?.schema !== undefined && { schema: options.schema }),
    },
    options?.operationSource,
  );
  registerQueryBuilderInternalContext(config, {
    ...(options?.recordedReadBinding !== undefined && {
      recordedReadBinding: options.recordedReadBinding,
    }),
    ...(options?.sealedCoordinate !== undefined && {
      sealedCoordinate: options.sealedCoordinate,
    }),
    ...(options?.runtimeKindTokenResolver !== undefined && {
      runtimeKindTokenResolver: options.runtimeKindTokenResolver,
    }),
    ...(options?.expectedSchemaVersion !== undefined && {
      expectedSchemaVersion: options.expectedSchemaVersion,
    }),
    ...(options?.indexedDatePointers !== undefined && {
      indexedDatePointers: options.indexedDatePointers,
    }),
    ...(options?.spellScannedKind === true && { spellScannedKind: true }),
  });

  // A sealed coordinate (StoreView pin) seeds the temporal axis; `.temporal()`
  // then refuses to override it.
  const sealed = options?.sealedCoordinate?.valid;
  const recorded = options?.sealedCoordinate?.recorded;

  const initialState: QueryBuilderState = {
    startAlias: "",
    currentAlias: "",
    startKinds: [],
    startRequestedKinds: [],
    startExpansion: "exact",
    traversals: [],
    predicates: [],
    projection: [],
    orderBy: [],
    aggregateOrderBy: [],
    limit: undefined,
    offset: undefined,
    temporalMode: sealed?.mode ?? "current",
    asOf: sealed?.asOf,
    recordedAsOf: recorded?.asOf,
    groupBy: undefined,
    having: undefined,
    fusion: undefined,
    dynamicNodeAliases: new Set(),
    dynamicEdgeAliases: new Set(),
  };

  if (
    candidate !== undefined &&
    options?.sealedCoordinate === undefined &&
    options?.expectedSchemaVersion === undefined
  ) {
    candidate.config = config;
  }
  return new QueryBuilder(config, initialState) as InitialQueryBuilder<
    G,
    CoordinateState
  >;
}
