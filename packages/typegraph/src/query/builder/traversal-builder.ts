/**
 * TraversalBuilder - Intermediate builder for edge traversals.
 */
import { type GraphDef } from "../../core/define-graph";
import {
  resolveRuntimeKindInput,
  type RuntimeNodeKind,
  type RuntimeNodeTypeFor,
} from "../../core/runtime-kind";
import { type AnyEdgeType, type AnyNodeType } from "../../core/types";
import {
  ConfigurationError,
  EndpointError,
  KindNotFoundError,
} from "../../errors";
import { type PolymorphicNodeType } from "../../ontology/types";
import { isInteropProbeKey } from "../../utils/object";
import {
  type NodePredicate,
  type RecursiveCyclePolicy,
  type Traversal,
  type TraversalDirection,
} from "../ast";
import { MAX_EXPLICIT_RECURSIVE_DEPTH } from "../compiler";
import { jsonPointer } from "../json-pointer";
import {
  arrayField,
  baseField,
  dateField,
  fieldRef,
  numberField,
  objectField,
  type Predicate,
  stringField,
} from "../predicates";
import {
  type AliasExpansionOptions,
  aliasOverloadTyping,
  type AliasStaticTyping,
  INDEPENDENT_ALIAS_TYPING,
  resolveAliasKinds,
  type ResolvedAliasKinds,
} from "./alias-expansion";
// Type-only import to get the QueryBuilder type without runtime circular dependency
import {
  createDynamicFieldBuilder,
  type DynamicEdgeType,
  type DynamicNodeType,
} from "./dynamic";
import { getQueryBuilderInternalContext } from "./internal-context";
import { createMetadataAccessor } from "./metadata-accessor";
import { type QueryBuilder } from "./query-builder";
import {
  type AliasMap,
  type AliasNodeType,
  type BaseFieldAccessor,
  type BuildRecursiveAliases,
  type EdgeAccessor,
  type EdgeAlias,
  type EdgeAliasMap,
  type EmptyEdgeAliasMap,
  type EmptyRecursiveAliasMap,
  type ExpansionAliasNodeType,
  type ForwardedExpansionAxes,
  type NodeAlias,
  type QualifiedRecursivePathOption,
  type QueryBuilderConfig,
  type QueryBuilderState,
  type QueryCoordinateState,
  type RecursiveAliasMap,
  type RecursiveTraversalOptions,
  type UniqueAlias,
  type ValidEdgeTargets,
} from "./types";
import {
  refuseMisplacedRelevancePredicate,
  validateSqlIdentifier,
} from "./validation";

/**
 * Resolves the edge type for an edge alias based on its kind type parameter.
 *
 * For `traverse(...)`, `EK` is a literal like `"authoredBy"` and the
 * type comes from the typed graph. For string-keyed `traverseDynamic(...)`,
 * `EK` is widened to `string`, so this falls back to `DynamicEdgeType`.
 * Store-issued runtime-kind evidence overrides that fallback through the
 * `TraversalBuilder`'s `ET` parameter.
 */
export type EdgeTypeForKey<G extends GraphDef, EK> =
  string extends EK ? DynamicEdgeType
  : EK extends keyof G["edges"] & string ? G["edges"][EK]["type"]
  : DynamicEdgeType;

/** The node type a runtime node kind resolves to, or the dynamic node type. */
export type DynamicNodeTypeFor<T> =
  T extends RuntimeNodeKind ? RuntimeNodeTypeFor<T> : DynamicNodeType;

// Forward declaration - actual import would cause circular dependency
type QueryBuilderConstructor = new (
  config: QueryBuilderConfig,
  state: QueryBuilderState,
) => unknown;

// This will be set by the main builder module to avoid circular imports
let QueryBuilderClass: QueryBuilderConstructor;

/**
 * Sets the QueryBuilder class reference for use by TraversalBuilder.
 * Called during module initialization to break circular dependency.
 */
export function setQueryBuilderClass(cls: QueryBuilderConstructor): void {
  QueryBuilderClass = cls;
}

/**
 * State for variable-length traversal configuration.
 */
export interface VariableLengthState {
  enabled: boolean;
  minDepth: number;
  maxDepth: number;
  exhaustive?: boolean;
  cyclePolicy: RecursiveCyclePolicy;
  pathEnabled: boolean;
  pathAlias?: string;
  pathFormat?: "qualified";
  depthEnabled: boolean;
  depthAlias?: string;
}

/**
 * Default variable-length state (disabled).
 */
const DEFAULT_VARIABLE_LENGTH_STATE: VariableLengthState = {
  enabled: false,
  minDepth: 1,
  maxDepth: -1,
  cyclePolicy: "prevent",
  pathEnabled: false,
  depthEnabled: false,
};

/**
 * Variable-length state for a recursion that must reach the end of every path
 * unless the caller bounds it (`parts()` / `wholes()`). `recursive()` is the
 * only place that decides: a stated `maxHops` turns `exhaustive` off and applies
 * that bound exactly.
 */
export const EXHAUSTIVE_VARIABLE_LENGTH_STATE: VariableLengthState = {
  ...DEFAULT_VARIABLE_LENGTH_STATE,
  exhaustive: true,
};

function validateMaxHops(max: number): void {
  if (!Number.isFinite(max) || !Number.isInteger(max)) {
    throw new TypeError("maxHops must be a finite integer");
  }
  if (max < 1) {
    throw new Error("maxHops must be >= 1");
  }
  if (max > MAX_EXPLICIT_RECURSIVE_DEPTH) {
    throw new Error(
      `maxHops must be <= ${MAX_EXPLICIT_RECURSIVE_DEPTH}. ` +
        `Use a smaller bound to prevent runaway recursive queries.`,
    );
  }
}

function validateMinHops(min: number): void {
  if (!Number.isFinite(min) || !Number.isInteger(min)) {
    throw new TypeError("minHops must be a finite integer");
  }
  if (min < 0) {
    throw new Error("minHops must be >= 0");
  }
}

function resolveAliasOption(
  option: boolean | string | undefined,
): string | undefined {
  if (option === undefined || option === false) {
    return;
  }

  if (option === true) {
    return;
  }

  return typeof option === "string" ? option : undefined;
}

function resolvePathOption(option: unknown):
  | Readonly<{
      enabled: boolean;
      alias?: string;
      format?: "qualified";
    }>
  | undefined {
  if (option === undefined) return;
  if (option === false) return { enabled: false };
  if (option === true) return { enabled: true };
  if (typeof option === "string") return { enabled: true, alias: option };

  if (typeof option !== "object" || option === null || Array.isArray(option)) {
    throw new TypeError(
      'path must be a boolean, an alias string, or { format: "qualified", alias?: string }',
    );
  }

  const candidate = option as Readonly<{
    alias?: unknown;
    format?: unknown;
  }>;
  if (candidate.format !== "qualified") {
    throw new TypeError('path.format must be "qualified"');
  }
  if (candidate.alias !== undefined && typeof candidate.alias !== "string") {
    throw new TypeError("path.alias must be a string");
  }

  return {
    enabled: true,
    format: "qualified",
    ...(candidate.alias !== undefined && { alias: candidate.alias }),
  };
}

function withoutPathMetadata(state: VariableLengthState): VariableLengthState {
  const {
    pathAlias: _pathAlias,
    pathFormat: _pathFormat,
    ...stateWithoutPathMetadata
  } = state;
  return stateWithoutPathMetadata;
}

function withoutDepthAlias(state: VariableLengthState): VariableLengthState {
  const { depthAlias: _depthAlias, ...stateWithoutDepthAlias } = state;
  return stateWithoutDepthAlias;
}

/**
 * Intermediate builder for traversal operations.
 *
 * Type parameters track the edge kind and direction to constrain
 * which node kinds are valid targets in the `to()` method.
 */
export class TraversalBuilder<
  G extends GraphDef,
  Aliases extends AliasMap,
  EdgeAliases extends EdgeAliasMap = EmptyEdgeAliasMap,
  EK extends keyof G["edges"] & string = keyof G["edges"] & string,
  EA extends string = string,
  Dir extends TraversalDirection = "out",
  Optional extends boolean = false,
  DC extends boolean | string = false,
  PC extends boolean | string | QualifiedRecursivePathOption = false,
  RecAliases extends RecursiveAliasMap = EmptyRecursiveAliasMap,
  CoordinateState extends QueryCoordinateState = "open",
  ET extends AnyEdgeType = EdgeTypeForKey<G, EK>,
> {
  readonly #config: QueryBuilderConfig;
  readonly #state: QueryBuilderState;
  readonly #edgeKinds: readonly string[];
  readonly #inverseEdgeKinds: readonly string[];
  readonly #edgeAlias: EA;
  readonly #direction: Dir;
  readonly #fromAlias: string;
  readonly #optional: Optional;
  readonly #includeIdentityMembers: boolean;
  readonly #compositionMembership: Traversal["compositionMembership"];
  readonly #variableLength: VariableLengthState;
  readonly #pendingEdgePredicates: readonly NodePredicate[];

  constructor(
    config: QueryBuilderConfig,
    state: QueryBuilderState,
    edgeKinds: readonly string[],
    edgeAlias: EA,
    direction: Dir,
    fromAlias: string,
    inverseEdgeKinds: readonly string[] = [],
    optional: Optional = false as Optional,
    variableLength: VariableLengthState = DEFAULT_VARIABLE_LENGTH_STATE,
    pendingEdgePredicates: readonly NodePredicate[] = [],
    // Appended, never inserted: TraversalBuilder is public, so every
    // pre-existing positional slot must keep its meaning.
    includeIdentityMembers = false,
    compositionMembership?: Traversal["compositionMembership"],
  ) {
    this.#config = config;
    this.#state = state;
    this.#edgeKinds = edgeKinds;
    this.#inverseEdgeKinds = inverseEdgeKinds;
    this.#edgeAlias = edgeAlias;
    this.#direction = direction;
    this.#fromAlias = fromAlias;
    this.#optional = optional;
    this.#includeIdentityMembers = includeIdentityMembers;
    this.#compositionMembership = compositionMembership;
    this.#variableLength = variableLength;
    this.#pendingEdgePredicates = pendingEdgePredicates;
  }

  /**
   * Enables variable-length (recursive) traversal.
   * Defaults to MAX_RECURSIVE_DEPTH (10) hops with cycle prevention.
   * Use `maxHops` to override (up to MAX_EXPLICIT_RECURSIVE_DEPTH).
   */
  recursive<const O extends RecursiveTraversalOptions = Record<string, never>>(
    options?: O,
  ): TraversalBuilder<
    G,
    Aliases,
    EdgeAliases,
    EK,
    EA,
    Dir,
    Optional,
    O extends { depth: infer D extends boolean | string } ? D : DC,
    O extends (
      { path: infer P extends boolean | string | QualifiedRecursivePathOption }
    ) ?
      P
    : PC,
    RecAliases,
    CoordinateState,
    ET
  > {
    const minDepth = options?.minHops ?? this.#variableLength.minDepth;
    const maxDepth = options?.maxHops ?? this.#variableLength.maxDepth;
    validateMinHops(minDepth);
    if (options?.maxHops !== undefined) {
      validateMaxHops(maxDepth);
    }
    if (maxDepth > 0 && minDepth > maxDepth) {
      throw new Error("minHops must be <= maxHops");
    }

    const pathOption = resolvePathOption(options?.path);
    const pathAlias = pathOption?.alias;
    const depthAlias = resolveAliasOption(options?.depth);
    if (pathAlias !== undefined) validateSqlIdentifier(pathAlias);
    if (depthAlias !== undefined) validateSqlIdentifier(depthAlias);
    const cyclePolicy =
      options?.cyclePolicy ?? this.#variableLength.cyclePolicy;
    const pathState =
      pathOption === undefined ?
        this.#variableLength
      : withoutPathMetadata(this.#variableLength);
    const variableLengthState =
      options?.depth === undefined ? pathState : withoutDepthAlias(pathState);

    return new TraversalBuilder<
      G,
      Aliases,
      EdgeAliases,
      EK,
      EA,
      Dir,
      Optional,
      O extends { depth: infer D extends boolean | string } ? D : DC,
      O extends (
        {
          path: infer P extends boolean | string | QualifiedRecursivePathOption;
        }
      ) ?
        P
      : PC,
      RecAliases,
      CoordinateState,
      ET
    >(
      this.#config,
      this.#state,
      this.#edgeKinds,
      this.#edgeAlias,
      this.#direction,
      this.#fromAlias,
      this.#inverseEdgeKinds,
      this.#optional,
      {
        ...variableLengthState,
        enabled: true,
        minDepth,
        maxDepth,
        exhaustive:
          options?.maxHops === undefined &&
          this.#variableLength.exhaustive === true,
        cyclePolicy,
        ...(pathOption === undefined ?
          {}
        : {
            pathEnabled: pathOption.enabled,
            ...(pathAlias === undefined ? {} : { pathAlias }),
            ...(pathOption.format === undefined ?
              {}
            : { pathFormat: pathOption.format }),
          }),
        ...(options?.depth !== undefined && {
          depthEnabled: options.depth !== false,
          ...(depthAlias === undefined ? {} : { depthAlias }),
        }),
      },
      this.#pendingEdgePredicates,
      this.#includeIdentityMembers,
      this.#compositionMembership,
    );
  }

  /**
   * Adds a WHERE clause for the edge being traversed.
   *
   * @param alias - The edge alias to filter on (must be the current edge alias)
   * @param predicateFunction - A function that builds predicates using the edge accessor
   */
  whereEdge(
    alias: EA,
    predicateFunction: (edge: EdgeAccessor<ET>) => Predicate,
  ): TraversalBuilder<
    G,
    Aliases,
    EdgeAliases,
    EK,
    EA,
    Dir,
    Optional,
    DC,
    PC,
    RecAliases,
    CoordinateState,
    ET
  > {
    const accessor = this.#createEdgeAccessor(alias);
    const predicate = predicateFunction(accessor as EdgeAccessor<ET>);
    refuseMisplacedRelevancePredicate(predicate.__expr, "edge_predicate");

    const newPredicate: NodePredicate = {
      targetAlias: alias,
      targetType: "edge",
      expression: predicate.__expr,
    };

    return new TraversalBuilder<
      G,
      Aliases,
      EdgeAliases,
      EK,
      EA,
      Dir,
      Optional,
      DC,
      PC,
      RecAliases,
      CoordinateState,
      ET
    >(
      this.#config,
      this.#state,
      this.#edgeKinds,
      this.#edgeAlias,
      this.#direction,
      this.#fromAlias,
      this.#inverseEdgeKinds,
      this.#optional,
      this.#variableLength,
      [...this.#pendingEdgePredicates, newPredicate],
      this.#includeIdentityMembers,
      this.#compositionMembership,
    );
  }

  /**
   * Creates a type-safe accessor for edge properties.
   */
  #createEdgeAccessor(alias: string): EdgeAccessor<AnyEdgeType> {
    const allEdgeKinds = [
      ...this.#edgeKinds,
      ...this.#inverseEdgeKinds.filter(
        (kind) => !this.#edgeKinds.includes(kind),
      ),
    ];

    // Pre-compute system field accessors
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

    // Build field accessor for a schema property
    const buildFieldAccessor = (propertyName: string): BaseFieldAccessor => {
      const typeInfo =
        this.#config.schemaIntrospector.getSharedEdgeFieldTypeInfo(
          allEdgeKinds,
          propertyName,
        );

      const valueType = typeInfo?.valueType;
      const elementType = typeInfo?.elementType;

      const ref = fieldRef(alias, ["props"], {
        jsonPointer: jsonPointer([propertyName]),
        valueType,
        elementType,
      });

      switch (valueType) {
        case "string": {
          return stringField(ref) as unknown as BaseFieldAccessor;
        }
        case "number": {
          return numberField(ref) as unknown as BaseFieldAccessor;
        }
        case "boolean": {
          return baseField(ref);
        }
        case "date": {
          return dateField(ref) as unknown as BaseFieldAccessor;
        }
        case "array": {
          return arrayField(ref) as unknown as BaseFieldAccessor;
        }
        case "object": {
          return objectField(ref) as unknown as BaseFieldAccessor;
        }
        case "embedding":
        case "unknown":
        case undefined: {
          // Embedding, unknown, or unresolved type - return base field
          return baseField(ref);
        }
      }
    };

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
            allEdgeKinds,
            "edge",
          ),
      } as unknown as EdgeAccessor<AnyEdgeType>;
    }

    // Use a Proxy to provide flattened property access
    return new Proxy({} as EdgeAccessor<AnyEdgeType>, {
      get: (_, property: string | symbol) => {
        // Handle symbols and special properties to avoid infinite loops
        if (typeof property === "symbol") return;

        // System fields
        if (property === "id") return idAccessor;
        if (property === "kind") return kindAccessor;
        if (property === "fromId") return fromIdAccessor;
        if (property === "toId") return toIdAccessor;
        if (property === "$meta") return metadataAccessor;

        // A DECLARED field wins over the interop exemption: `then` and `toJSON`
        // are legal schema field names, so only an UNDECLARED probe resolves to
        // `undefined`.
        if (
          isInteropProbeKey(property) &&
          !this.#config.schemaIntrospector.hasDeclaredEdgeField(
            allEdgeKinds,
            property,
          )
        ) {
          return;
        }

        // Schema properties
        return buildFieldAccessor(property);
      },
    });
  }

  /**
   * Specifies the target node kind.
   *
   * The kind must be a valid target for this edge based on the traversal direction:
   * - "out" direction: kind must be in the edge's "to" array
   * - "in" direction: kind must be in the edge's "from" array
   *
   * The alias's expansion axis is the same one option `from()` states,
   * resolved through the same owner (`./alias-expansion.ts`): `expansion`,
   * taking the store default when the option is omitted, `{}`, or an
   * explicit `undefined`, and accepting a forwarded bag whose axis is not
   * one literal (the forwarded-bag overload, typed by
   * `ExpansionAliasNodeType`). A `"narrower"` expansion
   * additionally admits each expanded kind as an endpoint of this edge.
   *
   * @param kind - The target node kind
   * @param alias - A unique alias for this node (compile-time error if duplicate)
   */
  to<K extends ValidEdgeTargets<G, EK, Dir>, A extends string>(
    kind: K,
    alias: UniqueAlias<A, Aliases>,
    options?: { expansion?: undefined },
  ): QueryBuilder<
    G,
    Aliases & Record<A, NodeAlias<AliasNodeType<G, K & string>, Optional>>,
    EdgeAliases & Record<EA, EdgeAlias<G["edges"][EK]["type"], Optional>>,
    RecAliases & BuildRecursiveAliases<DC, PC, A, Optional>,
    CoordinateState
  >;

  to<K extends ValidEdgeTargets<G, EK, Dir>, A extends string>(
    kind: K,
    alias: UniqueAlias<A, Aliases>,
    options: { expansion: "exact" },
  ): QueryBuilder<
    G,
    Aliases & Record<A, NodeAlias<G["nodes"][K]["type"], Optional>>,
    EdgeAliases & Record<EA, EdgeAlias<G["edges"][EK]["type"], Optional>>,
    RecAliases & BuildRecursiveAliases<DC, PC, A, Optional>,
    CoordinateState
  >;

  to<K extends ValidEdgeTargets<G, EK, Dir>, A extends string>(
    kind: K,
    alias: UniqueAlias<A, Aliases>,
    options: { expansion: "subclasses" },
  ): QueryBuilder<
    G,
    Aliases &
      Record<
        A,
        NodeAlias<PolymorphicNodeType<G["nodes"][K]["type"]>, Optional>
      >,
    EdgeAliases & Record<EA, EdgeAlias<G["edges"][EK]["type"], Optional>>,
    RecAliases & BuildRecursiveAliases<DC, PC, A, Optional>,
    CoordinateState
  >;

  /** The forwarded-bag overload. See {@link ExpansionAliasNodeType}. */
  to<
    K extends ValidEdgeTargets<G, EK, Dir>,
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
            AliasNodeType<G, K & string>,
            PolymorphicNodeType<G["nodes"][K]["type"]>
          >,
          Optional
        >
      >,
    EdgeAliases & Record<EA, EdgeAlias<G["edges"][EK]["type"], Optional>>,
    RecAliases & BuildRecursiveAliases<DC, PC, A, Optional>,
    CoordinateState
  >;

  to<K extends ValidEdgeTargets<G, EK, Dir>, A extends string>(
    kind: K,
    alias: UniqueAlias<A, Aliases>,
    options?: AliasExpansionOptions,
  ):
    | QueryBuilder<
        G,
        Aliases & Record<A, NodeAlias<AnyNodeType, Optional>>,
        EdgeAliases & Record<EA, EdgeAlias<G["edges"][EK]["type"], Optional>>,
        RecAliases & BuildRecursiveAliases<DC, PC, A, Optional>,
        CoordinateState
      >
    | QueryBuilder<
        G,
        Aliases & Record<A, NodeAlias<AliasNodeType<G, K & string>, Optional>>,
        EdgeAliases & Record<EA, EdgeAlias<G["edges"][EK]["type"], Optional>>,
        RecAliases & BuildRecursiveAliases<DC, PC, A, Optional>,
        CoordinateState
      >
    | QueryBuilder<
        G,
        Aliases & Record<A, NodeAlias<G["nodes"][K]["type"], Optional>>,
        EdgeAliases & Record<EA, EdgeAlias<G["edges"][EK]["type"], Optional>>,
        RecAliases & BuildRecursiveAliases<DC, PC, A, Optional>,
        CoordinateState
      >
    | QueryBuilder<
        G,
        Aliases &
          Record<
            A,
            NodeAlias<PolymorphicNodeType<G["nodes"][K]["type"]>, Optional>
          >,
        EdgeAliases & Record<EA, EdgeAlias<G["edges"][EK]["type"], Optional>>,
        RecAliases & BuildRecursiveAliases<DC, PC, A, Optional>,
        CoordinateState
      > {
    validateSqlIdentifier(alias);

    const resolved = this.#resolveTargetKinds(
      kind,
      options,
      aliasOverloadTyping(options, "to()"),
    );

    const newState = this.#stateWithTraversal(alias, resolved);

    // Cast is safe because the overloads provide compile-time type safety
    // The runtime QueryBuilderClass is the correct implementation
    return new QueryBuilderClass(this.#config, newState) as QueryBuilder<
      G,
      Aliases & Record<A, NodeAlias<AnyNodeType, Optional>>,
      EdgeAliases & Record<EA, EdgeAlias<G["edges"][EK]["type"], Optional>>,
      RecAliases & BuildRecursiveAliases<DC, PC, A, Optional>,
      CoordinateState
    >;
  }

  /**
   * Runtime-kind sibling of `to`; accepts a kind name or Store-issued token.
   * Throws `KindNotFoundError` if the kind is not registered.
   *
   * Like `fromDynamic`, the runtime kind may not appear in `G["ontology"]`,
   * so any axis other than `"exact"` widens to {@link PolymorphicNodeType}.
   * Omitting the option, passing `{}`, and passing an explicit `undefined`
   * all take the store default.
   */
  toDynamic<T extends string | RuntimeNodeKind, A extends string>(
    kind: T,
    alias: UniqueAlias<A, Aliases>,
    options: { expansion: "exact" },
  ): QueryBuilder<
    G,
    Aliases & Record<A, NodeAlias<DynamicNodeTypeFor<T>, Optional>>,
    EdgeAliases & Record<EA, EdgeAlias<ET, Optional>>,
    RecAliases & BuildRecursiveAliases<DC, PC, A, Optional>,
    CoordinateState
  >;

  toDynamic<T extends string | RuntimeNodeKind, A extends string>(
    kind: T,
    alias: UniqueAlias<A, Aliases>,
    options?: { expansion?: "subclasses" | undefined },
  ): QueryBuilder<
    G,
    Aliases &
      Record<
        A,
        NodeAlias<PolymorphicNodeType<DynamicNodeTypeFor<T>>, Optional>
      >,
    EdgeAliases & Record<EA, EdgeAlias<ET, Optional>>,
    RecAliases & BuildRecursiveAliases<DC, PC, A, Optional>,
    CoordinateState
  >;

  /** The forwarded-bag overload. See {@link ExpansionAliasNodeType}. */
  toDynamic<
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
          >,
          Optional
        >
      >,
    EdgeAliases & Record<EA, EdgeAlias<ET, Optional>>,
    RecAliases & BuildRecursiveAliases<DC, PC, A, Optional>,
    CoordinateState
  >;

  toDynamic<T extends string | RuntimeNodeKind, A extends string>(
    kind: T,
    alias: UniqueAlias<A, Aliases>,
    options?: AliasExpansionOptions,
  ): QueryBuilder<
    G,
    Aliases & Record<A, NodeAlias<AnyNodeType, Optional>>,
    EdgeAliases & Record<EA, EdgeAlias<ET, Optional>>,
    RecAliases & BuildRecursiveAliases<DC, PC, A, Optional>,
    CoordinateState
  > {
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
    this.#assertValidEndpoint(kindName);

    const resolved = this.#resolveTargetKinds(
      kindName,
      options,
      INDEPENDENT_ALIAS_TYPING,
    );

    const baseState = this.#stateWithTraversal(alias, resolved);
    const newState: QueryBuilderState = {
      ...baseState,
      dynamicNodeAliases: new Set([...baseState.dynamicNodeAliases, alias]),
    };

    return new QueryBuilderClass(this.#config, newState) as QueryBuilder<
      G,
      Aliases & Record<A, NodeAlias<AnyNodeType, Optional>>,
      EdgeAliases & Record<EA, EdgeAlias<ET, Optional>>,
      RecAliases & BuildRecursiveAliases<DC, PC, A, Optional>,
      CoordinateState
    >;
  }

  #resolveTargetKinds(
    kind: string,
    options: AliasExpansionOptions | undefined,
    typing: AliasStaticTyping,
  ): ResolvedAliasKinds {
    const resolved = resolveAliasKinds(
      options,
      this.#config.defaultExpansion,
      [kind],
      this.#config.registry,
      typing,
    );
    if (resolved.expansion === "narrower") {
      this.#assertNarrowerEndpointsAdmitted(kind, resolved.kinds);
    }
    return resolved;
  }

  /**
   * Endpoint admission for a `to()`/`toDynamic()` alias expanded through
   * `expansion: "narrower"`. `broader`/`narrower` is NOT an assignability axis —
   * unlike subclass expansion, a narrower kind is not automatically admitted
   * by `expandEdgeEndpointAllowance` — so each expanded kind is checked
   * individually through the existing `#assertValidEndpoint` owner, and a
   * failure is re-raised as the narrower-naming error rather
   * than the generic `EndpointError`.
   *
   * @throws ConfigurationError (`ONTOLOGY_NARROWER_ENDPOINT_NOT_ADMITTED`)
   *   naming the offending kind, the root kind, and the edge kind.
   */
  #assertNarrowerEndpointsAdmitted(
    rootKind: string,
    expandedKinds: readonly string[],
  ): void {
    const edgeKind = this.#edgeKinds[0] ?? "(unknown)";
    for (const kind of expandedKinds) {
      try {
        this.#assertValidEndpoint(kind);
      } catch (error) {
        if (!(error instanceof EndpointError)) throw error;
        throw new ConfigurationError(
          `expansion: "narrower" on "${rootKind}" includes "${kind}", ` +
            `which is not an admitted endpoint of edge "${edgeKind}".`,
          {
            code: "ONTOLOGY_NARROWER_ENDPOINT_NOT_ADMITTED",
            rootKind,
            narrowerKind: kind,
            edgeKind,
          },
          {
            suggestion: `Widen edge "${edgeKind}"'s declared endpoints to admit "${kind}", or drop its broader/narrower relation to "${rootKind}".`,
            cause: error,
          },
        );
      }
    }
  }

  /**
   * Finalizes the traversal against an explicit, already-resolved set of
   * target node kinds, rather than one compile-time-known kind (`to`) or one
   * runtime-resolved kind (`toDynamic`).
   *
   * `parts()`/`wholes()` (`QueryBuilder`) are today's one caller: the
   * composition part/whole closure under a kind can itself span several node
   * kinds with different schemas, computed from the registry rather than
   * named by the query author. The alias is dynamic, like `toDynamic`, for
   * the same reason — a heterogeneous closure has no single schema to type
   * the accessor against.
   *
   * `alias` is a bare `A`, not `UniqueAlias<A, Aliases>`: `parts()`/`wholes()`
   * build the `TraversalBuilder` this runs on over the generic `AliasMap`
   * upper bound rather than the calling query's actual alias map (the
   * composition closure has already been reduced to a flat kind array by
   * then, so there is no specific `Aliases` left to check against), and
   * `keyof AliasMap` is `string` — every `A` would fail the collision check
   * vacuously. The real duplicate-alias guard already ran, against the real
   * `Aliases`, on `QueryBuilder.parts`/`.wholes`'s own public signature.
   *
   * Validates like `toDynamic`, not merely `to`'s compile-time endpoint
   * check: an empty `kinds` array refuses rather than silently compiling to
   * a filter no row can match, each kind must be registered
   * (`KindNotFoundError` otherwise), and each runs `#assertValidEndpoint`.
   * `parts()`/`wholes()`'s own registry-derived `targetKindList` pays
   * nothing for this — it is already registered and endpoint-valid by
   * construction — but `toKindSet` is a public finalizer like its siblings,
   * so it cannot skip the checks they apply.
   */
  toKindSet<A extends string>(
    kinds: readonly string[],
    alias: A,
  ): QueryBuilder<
    G,
    Aliases & Record<A, NodeAlias<DynamicNodeType, Optional>>,
    EdgeAliases & Record<EA, EdgeAlias<ET, Optional>>,
    RecAliases & BuildRecursiveAliases<DC, PC, A, Optional>,
    CoordinateState
  > {
    validateSqlIdentifier(alias);

    if (kinds.length === 0) {
      throw new ConfigurationError(
        `toKindSet(alias: "${alias}") requires at least one kind; an empty kind set would compile to a filter no row can match instead of refusing the invalid traversal.`,
        { code: "EMPTY_KIND_SET", alias },
      );
    }
    for (const kind of kinds) {
      if (!this.#config.registry.hasNodeType(kind)) {
        throw new KindNotFoundError(kind, "node", {
          graphId: this.#config.graphId,
        });
      }
      this.#assertValidEndpoint(kind);
    }

    const baseState = this.#stateWithTraversal(alias, {
      kinds,
      rowTypeRefusal: undefined,
    });
    const newState: QueryBuilderState = {
      ...baseState,
      dynamicNodeAliases: new Set([...baseState.dynamicNodeAliases, alias]),
    };

    return new QueryBuilderClass(this.#config, newState) as QueryBuilder<
      G,
      Aliases & Record<A, NodeAlias<DynamicNodeType, Optional>>,
      EdgeAliases & Record<EA, EdgeAlias<ET, Optional>>,
      RecAliases & BuildRecursiveAliases<DC, PC, A, Optional>,
      CoordinateState
    >;
  }

  /**
   * Builds the next `QueryBuilderState` after appending a traversal
   * targeting `alias` with `kinds`. Shared by `to` and `toDynamic`.
   */
  #stateWithTraversal(
    alias: string,
    {
      kinds,
      rowTypeRefusal,
    }: Pick<ResolvedAliasKinds, "kinds" | "rowTypeRefusal">,
  ): QueryBuilderState {
    // The `direction` ternaries here and in the compiler's traversal emitters
    // test for `"out"` and treat everything else as inbound. That is exhaustive
    // because a query AST's `TraversalDirection` is `"out" | "in"`: the store's
    // algorithm APIs have a three-valued union of the same name that includes
    // `"both"`, but no public builder path can put it here, and an undirected
    // query traversal is expressed with `inverseEdgeKinds` instead. Widening the
    // AST union without revisiting these ternaries would silently compile
    // `"both"` as inbound-only.
    const traversalBase: Traversal = {
      edgeAlias: this.#edgeAlias,
      edgeKinds: this.#edgeKinds,
      direction: this.#direction,
      nodeAlias: alias,
      nodeKinds: kinds,
      joinFromAlias: this.#fromAlias,
      joinEdgeField: this.#direction === "out" ? "from_id" : "to_id",
      optional: this.#optional,
      ...(this.#includeIdentityMembers ? { includeIdentityMembers: true } : {}),
      ...(this.#compositionMembership === undefined ?
        {}
      : { compositionMembership: this.#compositionMembership }),
    };

    const baseTraversal: Traversal =
      this.#inverseEdgeKinds.length > 0 ?
        { ...traversalBase, inverseEdgeKinds: this.#inverseEdgeKinds }
      : traversalBase;

    const traversal: Traversal =
      this.#variableLength.enabled ?
        {
          ...baseTraversal,
          variableLength: {
            minDepth: this.#variableLength.minDepth,
            maxDepth: this.#variableLength.maxDepth,
            ...(this.#variableLength.exhaustive === true ?
              { exhaustive: true }
            : {}),
            cyclePolicy: this.#variableLength.cyclePolicy,
            ...(this.#variableLength.pathEnabled && {
              pathAlias: this.#variableLength.pathAlias ?? `${alias}_path`,
              ...(this.#variableLength.pathFormat === undefined ?
                {}
              : {
                  pathFormat: this.#variableLength.pathFormat,
                }),
            }),
            ...(this.#variableLength.depthEnabled && {
              depthAlias: this.#variableLength.depthAlias ?? `${alias}_depth`,
            }),
          },
        }
      : baseTraversal;

    return {
      ...this.#state,
      traversals: [...this.#state.traversals, traversal],
      predicates: [...this.#state.predicates, ...this.#pendingEdgePredicates],
      currentAlias: alias,
      rowTypeRefusal: this.#state.rowTypeRefusal ?? rowTypeRefusal,
    };
  }

  /**
   * Asserts a runtime-declared target kind is a valid endpoint for the
   * current traversal. Mirrors the compile-time `ValidEdgeTargets`
   * constraint enforced by `to(...)` — without this check `toDynamic`
   * would silently accept e.g. `traverseDynamic("authoredBy") +
   * toDynamic("Document")` where authoredBy.to=[Author] and produce an
   * empty result set.
   *
   * Permissive on unions: if the target is assignable to any valid
   * endpoint across the edges being traversed, accept. Subclass
   * relationships are honored via `registry.isAssignableTo`.
   */
  #assertValidEndpoint(targetKind: string): void {
    const expectedKinds = new Set<string>();
    // The registry's edge-kind facts, not the edge type's own `from`/`to`:
    // the facts are the registration's endpoints wherever they were declared
    // (on the type, or on the graph's `{ type, from, to }` entry), and are
    // what every other endpoint decision reads.
    const collectFromEdge = (edgeName: string, side: "to" | "from"): void => {
      const facts = this.#config.registry.edgeKindFacts(edgeName);
      for (const kind of facts?.[side] ?? []) expectedKinds.add(kind);
    };
    const forwardSide = this.#direction === "out" ? "to" : "from";
    const inverseSide = this.#direction === "out" ? "from" : "to";
    for (const edgeName of this.#edgeKinds) {
      collectFromEdge(edgeName, forwardSide);
    }
    for (const edgeName of this.#inverseEdgeKinds) {
      collectFromEdge(edgeName, inverseSide);
    }

    // No endpoint facts for any traversed edge kind — nothing to validate
    // against.
    if (expectedKinds.size === 0) return;

    for (const expected of expectedKinds) {
      if (this.#config.registry.isAssignableTo(targetKind, expected)) return;
    }

    throw new EndpointError({
      edgeKind: this.#edgeKinds[0] ?? "(unknown)",
      endpoint: forwardSide,
      actualKind: targetKind,
      expectedKinds: [...expectedKinds],
    });
  }
}
