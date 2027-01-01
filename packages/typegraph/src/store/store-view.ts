/**
 * StoreView — a read-only `(mode, asOf)` lens over a {@link Store}.
 *
 * A `StoreView` pins a temporal coordinate and routes every supported
 * read through it, mirroring Datomic's `(d/as-of db t)` database value
 * and SQL:2011 `FOR SYSTEM_TIME AS OF`. It is *read-only by
 * construction*: mutating "the graph as of last Tuesday" is incoherent,
 * so writes stay on the live `Store`.
 *
 * The view is an explicit read context, not a single default flip — the
 * temporal seam is not uniform across surfaces (the query builder
 * hardcodes `"current"`, `subgraph` reads `graph.defaults` directly,
 * collections apply a per-call default). The view therefore injects its
 * pinned {@link ReadCoordinate} into each surface it hands out through one
 * helper ({@link withCoordinate}), so a future temporal axis (recorded
 * time) lands on every surface at once instead of splitting by surface.
 *
 * Built on the public `Store` surface (plus one internal sealed-query
 * seam), so it composes the same reads `branch()` / `merge()` consume.
 */
import { assertRecordedInstantOwnershipMatch } from "../backend/capabilities/recorded-time-ownership";
import {
  type EdgeKinds,
  type GraphDef,
  type NodeKinds,
} from "../core/define-graph";
import {
  coordinateContext,
  describeCoordinate,
  type ReadCoordinate,
  type RecordedInstant,
  resolveReadCoordinate,
  withRecordedCoordinate,
} from "../core/temporal";
import {
  type AnyEdgeType,
  type AnyNodeType,
  type TemporalMode,
} from "../core/types";
import { ConfigurationError, ValidationError } from "../errors";
import { type IdentityReadFacade } from "../identity/types";
import { type InitialQueryBuilder } from "../query/builder";
import { requireDefined } from "../utils/presence";
import {
  type BaseTraversalOptions,
  type DegreeOptions,
  type FindCyclesOptions,
  type FindCyclesResult,
  type InternalGraphAlgorithms,
  type LabelPropagationMembership,
  type LabelPropagationOptions,
  type NeighborsOptions,
  type NodeIdentifier,
  type PageRankOptions,
  type PageRankScore,
  type PersonalizedPageRankOptions,
  type ReachableNode,
  type ReachableOptions,
  type ShortestPathOptions,
  type ShortestPathResult,
  type StronglyConnectedComponentMembership,
  type StronglyConnectedComponentsOptions,
  type TemporalAlgorithmOptions,
  type WeaklyConnectedComponentMembership,
  type WeaklyConnectedComponentsOptions,
  type WeightedShortestPathOptions,
  type WeightedShortestPathResult,
  type WidestPathScore,
  type WidestPathScoresOptions,
} from "./algorithms";
import {
  CURRENT_ONLY_READ_NAMES,
  EDGE_BATCH_READ_NAMES,
  type EDGE_TEMPORAL_READ_NAMES,
  type NODE_TEMPORAL_READ_NAMES,
  type RECORDED_POINT_READ_NAMES,
} from "./collection-surface";
import {
  type InternalReadParams,
  withCoordinate,
  withValidCoordinate,
} from "./collections/temporal-read-params";
import {
  type NodeByIdReader,
  readNodeByReference,
} from "./node-reference-read";
import { storeRuntime } from "./runtime-port";
import { type StoreSearch } from "./search-facade";
import { type Store, type ViewIdentityAccess } from "./store";
import {
  type InternalSubgraphOptions,
  type SubgraphCompositionSelection,
  type SubgraphOptions,
  type SubgraphProjectFor,
  type SubgraphResult,
  type SubgraphResultEdgeKinds,
} from "./subgraph";
import {
  type BulkFindEdgesFromParams,
  type BulkFindEdgesFromResult,
  type BulkFindEdgesToParams,
  type BulkFindEdgesToResult,
  type DynamicStoreViewEdgeCollection,
  type EdgeBulkFindEndpointOptions,
  type EdgeCollection,
  type GraphNodeForKinds,
  type GraphNodeReferenceInput,
  type Node,
  type NodeCollection,
  type NodeCurrentReads,
  type RecordedAdjacencyEntry,
  type RecordedAdjacencyOptions,
  type RecordedAdjacencyPage,
  type RecordedStoreViewEdgeCollection,
  type RecordedStoreViewEdgeCollections,
  type RecordedStoreViewNodeCollection,
  type RecordedStoreViewNodeCollections,
  type StoreViewEdgeCollection,
  type StoreViewEdgeCollections,
  type StoreViewNodeCollection,
  type StoreViewNodeCollections,
} from "./types";

// ============================================================
// Public coordinate + view-scoped option types
// ============================================================

/**
 * The temporal coordinate a {@link StoreView} pins. A discriminated union on
 * `mode`: `asOf` is *required* for `"asOf"` and *rejected* (`never`) for every
 * other mode, so the type mirrors the runtime contract. `view({ mode: "asOf" })`
 * (missing timestamp) and `view({ mode: "current", asOf })` (pinning an instant
 * outside `"asOf"`) are both compile errors, not merely runtime
 * `ValidationError`s.
 */
export type StoreViewCoordinate =
  | Readonly<{ mode: "asOf"; asOf: string }>
  | Readonly<{ mode: Exclude<TemporalMode, "asOf">; asOf?: never }>;

/**
 * {@link Store.subgraph} options with the temporal axis removed — the
 * view's pinned coordinate supplies it.
 */
export type StoreViewSubgraphOptions<
  G extends GraphDef,
  EK extends EdgeKinds<G>,
  NK extends NodeKinds<G>,
  P extends SubgraphProjectFor<G, NK, EK, C> | undefined = undefined,
  C extends SubgraphCompositionSelection | undefined = undefined,
> = Omit<
  SubgraphOptions<G, EK, NK, P, C>,
  "temporalMode" | "asOf" | "recordedAsOf"
>;

/** `reachable` options with the temporal axis removed (the pin supplies it). */
export type StoreViewReachableOptions<G extends GraphDef> = Omit<
  ReachableOptions<G>,
  keyof TemporalAlgorithmOptions
>;

/** `shortestPath` options with the temporal axis removed (the pin supplies it). */
export type StoreViewShortestPathOptions<G extends GraphDef> = Omit<
  ShortestPathOptions<G>,
  keyof TemporalAlgorithmOptions
>;

/**
 * `weightedShortestPath` options with the temporal axis removed (the pin
 * supplies it).
 */
export type StoreViewWeightedShortestPathOptions<G extends GraphDef> = Omit<
  WeightedShortestPathOptions<G>,
  keyof TemporalAlgorithmOptions
>;

/** Widest-path score options pinned to the view's temporal coordinate. */
export type StoreViewWidestPathScoresOptions<G extends GraphDef> = Omit<
  WidestPathScoresOptions<G>,
  "temporalMode" | "asOf"
>;

/** `canReach` options with the temporal axis removed (the pin supplies it). */
export type StoreViewCanReachOptions<G extends GraphDef> = Omit<
  BaseTraversalOptions<G>,
  keyof TemporalAlgorithmOptions
>;

/** `neighbors` options with the temporal axis removed (the pin supplies it). */
export type StoreViewNeighborsOptions<G extends GraphDef> = Omit<
  NeighborsOptions<G>,
  keyof TemporalAlgorithmOptions
>;

/** `degree` options with the temporal axis removed (the pin supplies it). */
export type StoreViewDegreeOptions<G extends GraphDef> = Omit<
  DegreeOptions<G>,
  keyof TemporalAlgorithmOptions
>;

/** WCC options with the temporal axis removed (the view's pin supplies it). */
export type StoreViewWeaklyConnectedComponentsOptions<G extends GraphDef> =
  Omit<WeaklyConnectedComponentsOptions<G>, keyof TemporalAlgorithmOptions>;

/** SCC options with the temporal axis removed (the view's pin supplies it). */
export type StoreViewStronglyConnectedComponentsOptions<G extends GraphDef> =
  Omit<StronglyConnectedComponentsOptions<G>, keyof TemporalAlgorithmOptions>;

/** Cycle search options pinned to the view's temporal coordinate. */
export type StoreViewFindCyclesOptions<G extends GraphDef> = Omit<
  FindCyclesOptions<G>,
  keyof TemporalAlgorithmOptions
>;

/** Label-propagation options pinned to the view's temporal coordinate. */
export type StoreViewLabelPropagationOptions<G extends GraphDef> = Omit<
  LabelPropagationOptions<G>,
  keyof TemporalAlgorithmOptions
>;

/** PageRank options with the temporal axis removed (the view supplies it). */
export type StoreViewPageRankOptions<G extends GraphDef> = Omit<
  PageRankOptions<G>,
  keyof TemporalAlgorithmOptions
>;

/** Personalized PageRank options pinned to the view's temporal coordinate. */
export type StoreViewPersonalizedPageRankOptions<G extends GraphDef> = Omit<
  PersonalizedPageRankOptions<G>,
  keyof TemporalAlgorithmOptions
>;

/** Graph-algorithm facade sealed to a {@link StoreView}'s coordinate. */
export type StoreViewGraphAlgorithms<G extends GraphDef> = Readonly<{
  shortestPath: (
    from: NodeIdentifier,
    to: NodeIdentifier,
    options: StoreViewShortestPathOptions<G>,
  ) => Promise<ShortestPathResult | undefined>;
  weightedShortestPath: (
    from: NodeIdentifier,
    to: NodeIdentifier,
    options: StoreViewWeightedShortestPathOptions<G>,
  ) => Promise<WeightedShortestPathResult | undefined>;
  widestPathScores?: (
    source: Readonly<{ kind: NodeKinds<G>; id: string }>,
    options: StoreViewWidestPathScoresOptions<G>,
  ) => Promise<readonly WidestPathScore[]>;
  reachable: (
    from: NodeIdentifier,
    options: StoreViewReachableOptions<G>,
  ) => Promise<readonly ReachableNode[]>;
  canReach: (
    from: NodeIdentifier,
    to: NodeIdentifier,
    options: StoreViewCanReachOptions<G>,
  ) => Promise<boolean>;
  neighbors: (
    node: NodeIdentifier,
    options: StoreViewNeighborsOptions<G>,
  ) => Promise<readonly ReachableNode[]>;
  degree: (
    node: NodeIdentifier,
    options?: StoreViewDegreeOptions<G>,
  ) => Promise<number>;
  labelPropagation: (
    options: StoreViewLabelPropagationOptions<G>,
  ) => Promise<readonly LabelPropagationMembership[]>;
  weaklyConnectedComponents: (
    options: StoreViewWeaklyConnectedComponentsOptions<G>,
  ) => Promise<readonly WeaklyConnectedComponentMembership[]>;
  stronglyConnectedComponents: (
    options: StoreViewStronglyConnectedComponentsOptions<G>,
  ) => Promise<readonly StronglyConnectedComponentMembership[]>;
  findCycles?: (
    options: StoreViewFindCyclesOptions<G>,
  ) => Promise<FindCyclesResult>;
  pageRank: (
    options: StoreViewPageRankOptions<G>,
  ) => Promise<readonly PageRankScore[]>;
  personalizedPageRank: (
    options: StoreViewPersonalizedPageRankOptions<G>,
  ) => Promise<readonly PageRankScore[]>;
}>;

/** Pinned algorithm facade supplied by built-in StoreViews. */
export type ResolvedStoreViewGraphAlgorithms<G extends GraphDef> =
  StoreViewGraphAlgorithms<G> &
    Required<
      Pick<StoreViewGraphAlgorithms<G>, "findCycles" | "widestPathScores">
    >;

function isReadCoordinate(
  coordinate: StoreViewCoordinate | ReadCoordinate,
): coordinate is ReadCoordinate {
  return "valid" in coordinate;
}

// ============================================================
// Read-only collection wrapping
// ============================================================

/**
 * Property keys that look like member access but are JS / Promise interop
 * probes, not graph kinds or collection methods. Resolving them to
 * `undefined` keeps `view.nodes` / `view.edges` (and the refusing search
 * facade) from being mistaken for a thenable when accidentally awaited,
 * and keeps inspection / serialization from tripping the unknown-kind
 * guard.
 */
const NON_KIND_KEYS: ReadonlySet<string> = new Set([
  "then",
  "catch",
  "finally",
  "toJSON",
]);

/** The option keys a read states its own temporal coordinate with. */
const STATED_COORDINATE_KEYS = [
  "temporalMode",
  "asOf",
  "recordedAsOf",
] as const;

/**
 * Refuses a read that states its own temporal coordinate.
 *
 * The view's option types omit the temporal keys, but an untyped caller (or
 * a cast) can still state them. Answering at the pin anyway would drop a
 * stated value without a word, and honoring it would break the seal, so the
 * read is refused — the same answer `view.query().temporal(...)` gives, on a
 * `current` view and an `asOf` view alike. `stated` is whatever argument sits
 * where the live collection would take its options.
 *
 * @throws ConfigurationError (`STORE_VIEW_SEALED_COORDINATE`)
 */
function assertNoStatedCoordinate(
  method: string,
  stated: unknown,
  coordinate: ReadCoordinate,
): void {
  if (typeof stated !== "object" || stated === null) return;
  const statedKeys = STATED_COORDINATE_KEYS.filter(
    (key) => (stated as Readonly<Record<string, unknown>>)[key] !== undefined,
  );
  if (statedKeys.length === 0) return;
  throw new ConfigurationError(
    `'${method}' on a StoreView does not accept ${statedKeys.map((key) => `\`${key}\``).join(", ")} — the view's ` +
      `temporal coordinate (${describeCoordinate(coordinate)}) is sealed. ` +
      `Read at another coordinate through the live Store or store.view(...).`,
    {
      code: "STORE_VIEW_SEALED_COORDINATE",
      method,
      stated: statedKeys,
      ...coordinateContext(coordinate),
    },
  );
}

/**
 * A view read's options with the view's coordinate applied: the one place a
 * pinned read merges the two, so no read can spread the pin over a
 * coordinate its caller stated ({@link assertNoStatedCoordinate}).
 *
 * @throws ConfigurationError (`STORE_VIEW_SEALED_COORDINATE`)
 */
function pinnedOptions<Options extends object, Pin extends object>(
  method: string,
  options: Options | undefined,
  coordinate: ReadCoordinate,
  pin: Pin,
): Options & Pin {
  assertNoStatedCoordinate(method, options, coordinate);
  return { ...options, ...pin } as Options & Pin;
}

/**
 * Returns a function that refuses a write or unsupported-read method on a
 * read-only view with a descriptive error, rather than silently ignoring
 * the pin or failing with an opaque `undefined is not a function`.
 */
function createReadOnlyRefusal(
  entity: "node" | "edge",
  method: string,
  coordinate: ReadCoordinate,
): () => never {
  return () => {
    throw new ConfigurationError(
      `'${method}' is not available on a read-only StoreView (${describeCoordinate(coordinate)}). ` +
        `A time-pinned view is a read perspective — perform writes on the live Store.`,
      {
        code: "STORE_VIEW_READ_ONLY",
        entity,
        method,
        ...coordinateContext(coordinate),
      },
    );
  };
}

/**
 * Returns a function that refuses a current-state-only read (constraint /
 * index / endpoint lookup) on a *temporal* view via Promise rejection. Such
 * reads have no temporal axis — they always reflect current state — so on a
 * non-`current` pin they would silently lie. On a `current` view they are
 * delegated straight to the live collection instead of refused.
 */
function createCurrentOnlyRefusal(
  entity: "node" | "edge",
  method: string,
  coordinate: ReadCoordinate,
): () => Promise<never> {
  return () =>
    Promise.reject(
      new ConfigurationError(
        `'${method}' is not available on a StoreView (${describeCoordinate(coordinate)}). ` +
          `Constraint / index / endpoint lookups read current state only and ` +
          `cannot honor a temporal coordinate — use a current-mode view or the live Store.`,
        {
          code: "STORE_VIEW_CURRENT_ONLY",
          entity,
          method,
          ...coordinateContext(coordinate),
        },
      ),
    );
}

/**
 * Returns a function that refuses a deferred edge batch read
 * ({@link EDGE_BATCH_READ_NAMES}) on a read-only view. These reads are *reads*,
 * not writes, but they only resolve through `store.batch(...)`, which a view
 * does not expose — so the view cannot honor them. The refusal is
 * synchronous because the live method returns a `BatchableQuery` synchronously
 * (it is invoked, not awaited), so a misuse fail-louds at the call site instead
 * of being routed through the write-refusal fallthrough and mislabeled a write.
 */
function createBatchReadRefusal(
  entity: "node" | "edge",
  method: string,
  coordinate: ReadCoordinate,
): () => never {
  return () => {
    throw new ConfigurationError(
      `'${method}' is not available on a read-only StoreView (${describeCoordinate(coordinate)}). ` +
        `Batch endpoint reads resolve through store.batch(...), which a view does not expose — ` +
        `use the live Store's batch(...), or the view's findFrom / findTo / findByEndpoints for single reads.`,
      {
        code: "STORE_VIEW_BATCH_UNAVAILABLE",
        entity,
        method,
        ...coordinateContext(coordinate),
      },
    );
  };
}

function createRecordedUnsupportedRefusal(
  entity: "node" | "edge",
  method: string,
  coordinate: ReadCoordinate,
): () => Promise<never> {
  return () =>
    Promise.reject(
      new ConfigurationError(
        `'${method}' is not available on a RecordedStoreView (${describeCoordinate(coordinate)}). ` +
          `Recorded-time reads are reconstructing reads; this view exposes only query, ` +
          `subgraph, graph algorithms, and collection getById/getByIds/scan reads.`,
        {
          code: "RECORDED_STORE_VIEW_UNSUPPORTED",
          entity,
          method,
          ...coordinateContext(coordinate),
        },
      ),
    );
}

/**
 * Current-state-only collection reads: they take no temporal coordinate, so
 * the view delegates them on a `current` pin and refuses them on a temporal
 * pin rather than silently returning current data. Derived from the same
 * {@link CURRENT_ONLY_READ_NAMES} array that defines the `NodeCurrentReads`
 * type, so the runtime routing decision cannot drift from the type partition.
 */
const CURRENT_ONLY_READS: ReadonlySet<string> = new Set(
  CURRENT_ONLY_READ_NAMES,
);

/**
 * Deferred edge batch reads ({@link EDGE_BATCH_READ_NAMES}): refused on every
 * view (current or temporal) because they resolve through `store.batch(...)`,
 * which a view does not expose. Routed to {@link createBatchReadRefusal} so they
 * are categorized as reads rather than misrouted through the write fallthrough.
 */
const EDGE_BATCH_READS: ReadonlySet<string> = new Set(EDGE_BATCH_READ_NAMES);

/**
 * Wraps a `reads` object so its supported reads pass through while any other
 * method that exists on the live collection is handled by `resolveLiveOnly` —
 * the one piece that differs between the read-only (valid-time) and recorded
 * facades. The frozen target and the rejecting `set` / `defineProperty` /
 * `deleteProperty` traps make the view read-only by construction at runtime, and
 * `Object.hasOwn` — not `in` — lets inherited `Object.prototype` members
 * (`toString`, `valueOf`, …) pass straight through so coercion / logging works.
 */
function collectionReadProxy<T extends object>(
  reads: T,
  live: object,
  resolveLiveOnly: (property: string) => unknown,
): T {
  const target = Object.freeze(reads) as T;
  return new Proxy(target, {
    get(target, property, receiver) {
      if (
        typeof property === "string" &&
        !Object.hasOwn(target, property) &&
        Object.hasOwn(live, property)
      ) {
        return resolveLiveOnly(property);
      }
      return Reflect.get(target, property, receiver);
    },
    has(target, property) {
      // Mirror `get`: a property is "present" if the proxy resolves a value for
      // it — the pinned reads (own keys of target), any live-collection method
      // (delegated or refused), or an inherited Object.prototype member. Keeps
      // `"method" in view.collection` consistent with property access.
      return (
        (typeof property === "string" && Object.hasOwn(live, property)) ||
        Reflect.has(target, property)
      );
    },
    set() {
      return false;
    },
    defineProperty() {
      return false;
    },
    deleteProperty() {
      return false;
    },
  });
}

/**
 * Read-only valid-time collection facade. Writes refuse synchronously
 * ({@link createReadOnlyRefusal}); current-state-only reads refuse via Promise
 * rejection on a temporal pin but are delegated to the live collection on a
 * `current` view ({@link CURRENT_ONLY_READS}).
 */
function readOnlyCollectionProxy<T extends object>(
  reads: T,
  live: object,
  coordinate: ReadCoordinate,
  entity: "node" | "edge",
): T {
  const isCurrent = coordinate.valid.mode === "current";
  return collectionReadProxy(reads, live, (property) => {
    if (CURRENT_ONLY_READS.has(property)) {
      return isCurrent ?
          (live as Record<string, unknown>)[property]
        : createCurrentOnlyRefusal(entity, property, coordinate);
    }
    if (EDGE_BATCH_READS.has(property)) {
      return createBatchReadRefusal(entity, property, coordinate);
    }
    return createReadOnlyRefusal(entity, property, coordinate);
  });
}

/**
 * Recorded-time collection facade: any live-collection method that is not a
 * supported reconstructing read refuses uniformly.
 */
function recordedCollectionProxy<T extends object>(
  reads: T,
  live: object,
  coordinate: ReadCoordinate,
  entity: "node" | "edge",
): T {
  return collectionReadProxy(reads, live, (property) => {
    if (EDGE_BATCH_READS.has(property)) {
      return createBatchReadRefusal(entity, property, coordinate);
    }
    return createRecordedUnsupportedRefusal(entity, property, coordinate);
  });
}

function pinnedNodeCollection(
  live: NodeCollection<AnyNodeType, string>,
  coordinate: ReadCoordinate,
): StoreViewNodeCollection<AnyNodeType> {
  const temporal = withValidCoordinate(coordinate);
  // Only the temporal reads live in the literal; the proxy serves the
  // current-only reads (delegate on a `current` pin, refuse on a temporal pin).
  const reads: Omit<
    StoreViewNodeCollection<AnyNodeType>,
    keyof NodeCurrentReads<AnyNodeType>
  > &
    Readonly<{
      [
        Method in (typeof NODE_TEMPORAL_READ_NAMES)[number]
      ]: StoreViewNodeCollection<AnyNodeType>[Method];
    }> = {
    getById: async (id, stated?: unknown) => {
      assertNoStatedCoordinate("getById", stated, coordinate);
      return live.getById(id, temporal);
    },
    getByIds: async (ids, stated?: unknown) => {
      assertNoStatedCoordinate("getByIds", stated, coordinate);
      return live.getByIds(ids, temporal);
    },
    find: async (filter, stated?: unknown) => {
      assertNoStatedCoordinate("find", stated, coordinate);
      return live.find(filter, temporal);
    },
    count: async (stated?: unknown) => {
      assertNoStatedCoordinate("count", stated, coordinate);
      return live.count(temporal);
    },
  };
  return readOnlyCollectionProxy(
    reads,
    live,
    coordinate,
    "node",
  ) as StoreViewNodeCollection<AnyNodeType>;
}

function pinnedEdgeCollection(
  live: EdgeCollection<AnyEdgeType, AnyNodeType, AnyNodeType>,
  coordinate: ReadCoordinate,
): StoreViewEdgeCollection<AnyEdgeType, AnyNodeType, AnyNodeType> {
  const temporal = withValidCoordinate(coordinate);
  const reads: StoreViewEdgeCollection<AnyEdgeType, AnyNodeType, AnyNodeType> &
    Readonly<{
      [
        Method in (typeof EDGE_TEMPORAL_READ_NAMES)[number]
      ]: StoreViewEdgeCollection<AnyEdgeType, AnyNodeType, AnyNodeType>[Method];
    }> = {
    getById: async (id, stated?: unknown) => {
      assertNoStatedCoordinate("getById", stated, coordinate);
      return live.getById(id, temporal);
    },
    getByIds: async (ids, stated?: unknown) => {
      assertNoStatedCoordinate("getByIds", stated, coordinate);
      return live.getByIds(ids, temporal);
    },
    find: async (filter, stated?: unknown) => {
      assertNoStatedCoordinate("find", stated, coordinate);
      return live.find(filter, temporal);
    },
    count: async (filter, stated?: unknown) => {
      assertNoStatedCoordinate("count", stated, coordinate);
      return live.count(filter, temporal);
    },
    findFrom: async (from, stated?: unknown) => {
      assertNoStatedCoordinate("findFrom", stated, coordinate);
      return live.findFrom(from, temporal);
    },
    findTo: async (to, stated?: unknown) => {
      assertNoStatedCoordinate("findTo", stated, coordinate);
      return live.findTo(to, temporal);
    },
    bulkFindFrom: async (froms, options) =>
      live.bulkFindFrom(
        froms,
        pinnedOptions("bulkFindFrom", options, coordinate, temporal),
      ),
    bulkFindTo: async (tos, options) =>
      live.bulkFindTo(
        tos,
        pinnedOptions("bulkFindTo", options, coordinate, temporal),
      ),
    findByEndpoints: async (from, to, options, stated?: unknown) => {
      assertNoStatedCoordinate("findByEndpoints", options, coordinate);
      assertNoStatedCoordinate("findByEndpoints", stated, coordinate);
      return live.findByEndpoints(from, to, options, temporal);
    },
  };
  return readOnlyCollectionProxy(reads, live, coordinate, "edge");
}

/**
 * Builds the lazy, per-kind caching proxy that fronts the pinned
 * collections. Shared by the valid-time and recorded views' `nodes` and
 * `edges`: indexing the live proxy throws `KindNotFoundError` for an unknown
 * kind, so the view refuses an unknown kind the same way the live store does —
 * while interop probes ({@link NON_KIND_KEYS}) resolve to `undefined`. `wrap`
 * receives the resolved `kind` so the recorded view can route point reads
 * through the store's recorded seams.
 */
function pinnedCollections<L, W>(
  live: object,
  coordinate: ReadCoordinate,
  isKind: (kind: string) => boolean,
  wrap: (kind: string, liveCollection: L, coordinate: ReadCoordinate) => W,
): Record<string, W> {
  const cache = new Map<string, W>();
  return new Proxy(
    {},
    {
      get(target, kind, receiver) {
        if (typeof kind !== "string") return;
        if (!isKind(kind)) {
          if (NON_KIND_KEYS.has(kind)) return;
          if (Object.hasOwn(Object.prototype, kind)) {
            const inheritedValue: unknown = Reflect.get(target, kind, receiver);
            return inheritedValue;
          }
        }
        const cached = cache.get(kind);
        if (cached !== undefined) return cached;
        const wrapped = wrap(
          kind,
          requireDefined((live as Record<string, L>)[kind]),
          coordinate,
        );
        cache.set(kind, wrapped);
        return wrapped;
      },
    },
  );
}

function pinnedNodeCollectionsFor<G extends GraphDef, W>(
  store: Store<G>,
  coordinate: ReadCoordinate,
  wrap: (
    kind: string,
    live: NodeCollection<AnyNodeType, string>,
    coordinate: ReadCoordinate,
  ) => W,
): Record<string, W> {
  return pinnedCollections(
    store.nodes,
    coordinate,
    (kind) => Object.hasOwn(store.graph.nodes, kind),
    wrap,
  );
}

function pinnedEdgeCollectionsFor<G extends GraphDef, W>(
  store: Store<G>,
  coordinate: ReadCoordinate,
  wrap: (
    kind: string,
    live: EdgeCollection<AnyEdgeType, AnyNodeType, AnyNodeType>,
    coordinate: ReadCoordinate,
  ) => W,
): Record<string, W> {
  return pinnedCollections(
    store.edges,
    coordinate,
    (kind) => Object.hasOwn(store.graph.edges, kind),
    wrap,
  );
}

function recordedNodeCollection<G extends GraphDef>(
  store: Store<G>,
  kind: string,
  live: NodeCollection<AnyNodeType, string>,
  coordinate: ReadCoordinate,
): RecordedStoreViewNodeCollection<AnyNodeType> {
  const reads: RecordedStoreViewNodeCollection<AnyNodeType> &
    Readonly<{
      [
        Method in (typeof RECORDED_POINT_READ_NAMES)[number]
      ]: RecordedStoreViewNodeCollection<AnyNodeType>[Method];
    }> = {
    getById: async (id, stated?: unknown) => {
      assertNoStatedCoordinate("getById", stated, coordinate);
      return storeRuntime(store).recordedNodeGetById(kind, id, coordinate);
    },
    getByIds: async (ids, stated?: unknown) => {
      assertNoStatedCoordinate("getByIds", stated, coordinate);
      return storeRuntime(store).recordedNodeGetByIds(kind, ids, coordinate);
    },
    scan: async (options) => {
      assertNoStatedCoordinate("scan", options, coordinate);
      return storeRuntime(store).recordedNodeScan(kind, coordinate, options);
    },
  };
  return recordedCollectionProxy(reads, live, coordinate, "node");
}

function recordedEdgeCollection<G extends GraphDef>(
  store: Store<G>,
  kind: string,
  live: EdgeCollection<AnyEdgeType, AnyNodeType, AnyNodeType>,
  coordinate: ReadCoordinate,
): RecordedStoreViewEdgeCollection<AnyEdgeType, AnyNodeType, AnyNodeType> {
  const reads: RecordedStoreViewEdgeCollection<
    AnyEdgeType,
    AnyNodeType,
    AnyNodeType
  > &
    Readonly<{
      [
        Method in (typeof RECORDED_POINT_READ_NAMES)[number]
      ]: RecordedStoreViewEdgeCollection<
        AnyEdgeType,
        AnyNodeType,
        AnyNodeType
      >[Method];
    }> = {
    getById: async (id, stated?: unknown) => {
      assertNoStatedCoordinate("getById", stated, coordinate);
      return storeRuntime(store).recordedEdgeGetById(kind, id, coordinate);
    },
    getByIds: async (ids, stated?: unknown) => {
      assertNoStatedCoordinate("getByIds", stated, coordinate);
      return storeRuntime(store).recordedEdgeGetByIds(kind, ids, coordinate);
    },
    scan: async (options) => {
      assertNoStatedCoordinate("scan", options, coordinate);
      return storeRuntime(store).recordedEdgeScan(kind, coordinate, options);
    },
  };
  return recordedCollectionProxy(reads, live, coordinate, "edge");
}

// ============================================================
// Read-only search facade
// ============================================================

/**
 * The non-mutating read methods of {@link StoreSearch}. The `satisfies`
 * constraint binds each name to a real `StoreSearch` member, so a rename or
 * removal of one of these methods is a compile error here rather than a silent
 * routing gap. (Completeness for a *newly added* read method would need a
 * StoreSearch read/write type split, mirroring the node collection's — tracked
 * separately.)
 */
const READ_SEARCH_METHOD_NAMES = [
  "fulltext",
  "vector",
  "hybrid",
] as const satisfies readonly (keyof StoreSearch<GraphDef>)[];
const READ_SEARCH_METHODS: ReadonlySet<string> = new Set(
  READ_SEARCH_METHOD_NAMES,
);

type SearchInvocation = (...args: readonly unknown[]) => unknown;

function searchProxy<G extends GraphDef>(
  resolve: (method: string) => SearchInvocation | undefined,
): StoreSearch<G> {
  return new Proxy({} as StoreSearch<G>, {
    get(target, method, receiver) {
      // Interop probes must resolve to `undefined` so the facade is not
      // mistaken for a thenable.
      if (typeof method !== "string" || NON_KIND_KEYS.has(method)) {
        return;
      }
      // Inherited Object.prototype members (toString / valueOf / …) pass
      // through so coercion / logging of the facade stays safe.
      if (Object.hasOwn(Object.prototype, method)) {
        const inheritedValue: unknown = Reflect.get(target, method, receiver);
        return inheritedValue;
      }
      return resolve(method);
    },
    has(target, method) {
      if (typeof method !== "string") return Reflect.has(target, method);
      if (NON_KIND_KEYS.has(method)) return false;
      if (Object.hasOwn(Object.prototype, method)) return true;
      return resolve(method) !== undefined;
    },
  });
}

/**
 * Builds the error a refused search method rejects with. A `current` view
 * still refuses the mutating maintenance op (`rebuildFulltext`) because the
 * view is read-only; a non-`current` view refuses *all* search because the
 * fulltext / vector index reflects current state only and historical
 * relevance is out of scope.
 */
function searchRefusal(
  method: string,
  coordinate: ReadCoordinate,
  isCurrent: boolean,
): ConfigurationError {
  return isCurrent ?
      new ConfigurationError(
        `store.search.${method} is a maintenance write and is not available on a ` +
          `read-only StoreView. Run it on the live Store.`,
        {
          code: "STORE_VIEW_READ_ONLY",
          method,
          ...coordinateContext(coordinate),
        },
      )
    : new ConfigurationError(
        `store.search.${method} is not available on a StoreView (${describeCoordinate(coordinate)}). ` +
          `The fulltext / vector index reflects current state only; historical ` +
          `relevance is out of scope for a temporal view. Use a current-mode ` +
          `view or query the live Store.`,
        {
          code: "STORE_VIEW_SEARCH_UNSUPPORTED",
          method,
          ...coordinateContext(coordinate),
        },
      );
}

/**
 * The view's search facade. On a `current` view the read methods
 * (`fulltext` / `vector` / `hybrid`) delegate to the live `store.search`;
 * every other case refuses via Promise rejection — `rebuildFulltext` (a
 * maintenance write) on any view, and *all* search on a non-`current`
 * view. A Proxy (not a fixed literal) so a future `StoreSearch` method is
 * refused, not silently passed through, on a temporal view.
 */
function pinnedSearch<G extends GraphDef>(
  store: Store<G>,
  coordinate: ReadCoordinate,
): StoreSearch<G> {
  const isCurrent = coordinate.valid.mode === "current";
  const live =
    isCurrent ?
      (store.search as unknown as Record<string, SearchInvocation>)
    : undefined;
  return searchProxy<G>((method) => {
    if (live !== undefined && READ_SEARCH_METHODS.has(method)) {
      const liveMethod = live[method];
      if (liveMethod !== undefined) {
        return (...args: readonly unknown[]) =>
          Reflect.apply(liveMethod, live, args);
      }
    }
    return () => Promise.reject(searchRefusal(method, coordinate, isCurrent));
  });
}

/**
 * Builds the error a refused {@link RecordedStoreView} search method rejects
 * with. Unlike {@link searchRefusal}, the recorded view refuses search for
 * *every* method regardless of the composed valid-time mode, so there is no
 * `current` delegating branch.
 */
function recordedSearchRefusal(
  method: string,
  coordinate: ReadCoordinate,
): ConfigurationError {
  return new ConfigurationError(
    `store.search.${method} is not available on a RecordedStoreView (${describeCoordinate(coordinate)}). ` +
      `The fulltext / vector index reflects current state only and cannot answer a ` +
      `recorded-time query. Run search on the live Store.`,
    {
      code: "RECORDED_STORE_VIEW_SEARCH_UNSUPPORTED",
      method,
      ...coordinateContext(coordinate),
    },
  );
}

/**
 * The recorded view's search facade: every method refuses. It never delegates
 * to the live `store.search` even when the composed valid-time mode is
 * `current` — a recorded-time read reconstructs from the history relations,
 * while the fulltext / vector index reflects current state only, so serving a
 * live hit would be a silent lie. A Proxy (not a fixed literal) so a future
 * `StoreSearch` method refuses too instead of resolving to `undefined`.
 */
function recordedSearch<G extends GraphDef>(
  coordinate: ReadCoordinate,
): StoreSearch<G> {
  return searchProxy<G>(
    (method) => () => Promise.reject(recordedSearchRefusal(method, coordinate)),
  );
}

// ============================================================
// Coordinate-pinned view base
// ============================================================

/**
 * Shared base for the read-only views. Holds the pinned {@link ReadCoordinate}
 * and delegates the graph algorithms, `subgraph`, and `query` to the live store
 * with that coordinate flattened into each call. {@link StoreView} (valid-time)
 * and {@link RecordedStoreView} (recorded-time) extend it; only the surfaces
 * that genuinely differ — collections, search, and the coordinate-changing
 * helpers — live on the subclasses.
 */
export abstract class CoordinatePinnedView<G extends GraphDef> {
  protected readonly store: Store<G>;
  protected readonly coordinate: ReadCoordinate;
  #algorithmFacade: ResolvedStoreViewGraphAlgorithms<G> | undefined;
  #internalAlgorithms: InternalGraphAlgorithms<G> | undefined;

  constructor(store: Store<G>, coordinate: ReadCoordinate) {
    this.store = store;
    this.coordinate = coordinate;

    // `identity` is typed by {@link ViewIdentityAccess} on the view aliases, so
    // it is present only for graphs that declared `identity: { ... }` — a class
    // member could not be conditional that way. Installing it here keeps the
    // runtime accessor (and its IDENTITY_NOT_ENABLED refusal for JS callers)
    // while leaving the class type free of an always-present member. Mirrors
    // the `search` backstop on RecordedStoreView.
    Object.defineProperty(this, "identity", {
      enumerable: false,
      get: (): IdentityReadFacade<G> =>
        storeRuntime(this.store).identityAtCoordinate(this.coordinate),
    });
  }

  /** This view's read options with its coordinate applied ({@link pinnedOptions}). */
  #pinned<Options extends object>(
    method: string,
    options: Options | undefined,
  ): Options & InternalReadParams {
    return pinnedOptions(
      method,
      options,
      this.coordinate,
      withCoordinate(this.coordinate),
    );
  }

  /** The temporal mode this view reads in. */
  get mode(): TemporalMode {
    return this.coordinate.valid.mode;
  }

  /** The pinned valid-time `asOf` timestamp, or `undefined` for other modes. */
  get asOf(): string | undefined {
    return this.coordinate.valid.asOf;
  }

  /**
   * A query builder pinned to this view's coordinate. The temporal axis is
   * sealed: calling `.temporal(...)` on the returned builder throws, so the
   * view's coordinate cannot be overridden on a per-query basis.
   */
  query(): InitialQueryBuilder<G, "sealed"> {
    return storeRuntime(this.store).sealedQuery(this.coordinate);
  }

  /**
   * Reads the node a `{ kind, id }` reference names at this view's
   * coordinate, mirroring `Store.getNodeByRef`.
   */
  getNodeByRef<const K extends NodeKinds<G>>(
    reference: Readonly<{ kind: K; id: string }>,
  ): Promise<GraphNodeForKinds<G, K> | undefined>;
  getNodeByRef(
    reference: Readonly<{ kind: string; id: string }>,
  ): Promise<GraphNodeForKinds<G, NodeKinds<G>> | Node | undefined>;
  getNodeByRef(
    reference: Readonly<{ kind: string; id: string }>,
  ): Promise<unknown> {
    return readNodeByReference(
      this.store.graph,
      (kind) => (this.nodes as Readonly<Record<string, NodeByIdReader>>)[kind],
      reference,
    );
  }

  /** The view's pinned node collections, keyed by kind. */
  abstract get nodes(): object;

  protected internalAlgorithms(): InternalGraphAlgorithms<G> {
    this.#internalAlgorithms ??= storeRuntime(
      this.store,
    ).algorithmsAtCoordinate(this.coordinate);
    return this.#internalAlgorithms;
  }

  /** Graph algorithms pinned to this view's immutable temporal coordinate. */
  get algorithms(): ResolvedStoreViewGraphAlgorithms<G> {
    this.#algorithmFacade ??= Object.freeze({
      shortestPath: (from, to, options) => this.shortestPath(from, to, options),
      weightedShortestPath: (from, to, options) =>
        this.weightedShortestPath(from, to, options),
      widestPathScores: (source, options) =>
        this.widestPathScores(source, options),
      reachable: (from, options) => this.reachable(from, options),
      canReach: (from, to, options) => this.canReach(from, to, options),
      neighbors: (node, options) => this.neighbors(node, options),
      degree: (node, options) => this.degree(node, options),
      labelPropagation: (options) => this.labelPropagation(options),
      weaklyConnectedComponents: (options) =>
        this.weaklyConnectedComponents(options),
      stronglyConnectedComponents: (options) =>
        this.stronglyConnectedComponents(options),
      findCycles: (options) => this.findCycles(options),
      pageRank: (options) => this.pageRank(options),
      personalizedPageRank: (options) => this.personalizedPageRank(options),
    });
    return this.#algorithmFacade;
  }

  /** Extracts a subgraph at this view's pinned coordinate. */
  async subgraph<
    const EK extends EdgeKinds<G>,
    const NK extends NodeKinds<G> = NodeKinds<G>,
    const P extends SubgraphProjectFor<G, NK, EK, C> | undefined = undefined,
    const C extends SubgraphCompositionSelection | undefined = undefined,
  >(
    root: GraphNodeReferenceInput<G>,
    options: StoreViewSubgraphOptions<G, EK, NK, P, C>,
  ): Promise<SubgraphResult<G, NK, SubgraphResultEdgeKinds<G, EK, C>, P>> {
    const internalOptions = this.#pinned(
      "subgraph",
      options,
    ) as InternalSubgraphOptions<G, EK, NK, P, C>;
    return storeRuntime(this.store).subgraphAtCoordinate(root, internalOptions);
  }

  /** Shortest path between two nodes at this view's pinned coordinate. */
  async shortestPath(
    from: NodeIdentifier,
    to: NodeIdentifier,
    options: StoreViewShortestPathOptions<G>,
  ): Promise<ShortestPathResult | undefined> {
    return this.internalAlgorithms().shortestPath(
      from,
      to,
      this.#pinned("shortestPath", options),
    );
  }

  /** Minimum-total-weight path at this view's pinned coordinate. */
  async weightedShortestPath(
    from: NodeIdentifier,
    to: NodeIdentifier,
    options: StoreViewWeightedShortestPathOptions<G>,
  ): Promise<WeightedShortestPathResult | undefined> {
    return this.internalAlgorithms().weightedShortestPath(
      from,
      to,
      this.#pinned("weightedShortestPath", options),
    );
  }

  /** Widest-path scores from one source at this view's pinned coordinate. */
  async widestPathScores(
    source: Readonly<{ kind: NodeKinds<G>; id: string }>,
    options: StoreViewWidestPathScoresOptions<G>,
  ): Promise<readonly WidestPathScore[]> {
    const pinned = this.#pinned("widestPathScores", options);
    const algorithms = this.internalAlgorithms();
    if (algorithms.widestPathScores === undefined) {
      throw new ConfigurationError(
        "This Store does not supply widestPathScores.",
        {
          method: "widestPathScores",
        },
      );
    }
    return algorithms.widestPathScores(source, pinned);
  }

  /** Nodes reachable from `from` at this view's pinned coordinate. */
  async reachable(
    from: NodeIdentifier,
    options: StoreViewReachableOptions<G>,
  ): Promise<readonly ReachableNode[]> {
    return this.internalAlgorithms().reachable(
      from,
      this.#pinned("reachable", options),
    );
  }

  /** Whether `to` is reachable from `from` at this view's pinned coordinate. */
  async canReach(
    from: NodeIdentifier,
    to: NodeIdentifier,
    options: StoreViewCanReachOptions<G>,
  ): Promise<boolean> {
    return this.internalAlgorithms().canReach(
      from,
      to,
      this.#pinned("canReach", options),
    );
  }

  /** The k-hop neighborhood of `node` at this view's pinned coordinate. */
  async neighbors(
    node: NodeIdentifier,
    options: StoreViewNeighborsOptions<G>,
  ): Promise<readonly ReachableNode[]> {
    return this.internalAlgorithms().neighbors(
      node,
      this.#pinned("neighbors", options),
    );
  }

  /** Counts visible edges between visible nodes at `node`, at this view's pinned coordinate. */
  async degree(
    node: NodeIdentifier,
    options?: StoreViewDegreeOptions<G>,
  ): Promise<number> {
    return this.internalAlgorithms().degree(
      node,
      this.#pinned("degree", options),
    );
  }

  /** Deterministic label-propagation memberships at this view's coordinate. */
  async labelPropagation(
    options: StoreViewLabelPropagationOptions<G>,
  ): Promise<readonly LabelPropagationMembership[]> {
    return this.internalAlgorithms().labelPropagation(
      this.#pinned("labelPropagation", options),
    );
  }

  /** Exact WCC memberships at this view's pinned coordinate. */
  async weaklyConnectedComponents(
    options: StoreViewWeaklyConnectedComponentsOptions<G>,
  ): Promise<readonly WeaklyConnectedComponentMembership[]> {
    return this.internalAlgorithms().weaklyConnectedComponents(
      this.#pinned("weaklyConnectedComponents", options),
    );
  }

  /** Exact SCC memberships at this view's pinned coordinate. */
  async stronglyConnectedComponents(
    options: StoreViewStronglyConnectedComponentsOptions<G>,
  ): Promise<readonly StronglyConnectedComponentMembership[]> {
    const pinned = this.#pinned("stronglyConnectedComponents", options);
    const algorithms = this.internalAlgorithms();
    if (algorithms.stronglyConnectedComponents === undefined) {
      throw new ConfigurationError(
        "This Store does not supply stronglyConnectedComponents.",
        { method: "stronglyConnectedComponents" },
      );
    }
    return algorithms.stronglyConnectedComponents(pinned);
  }

  /** Bounded directed cycle enumeration at this view's pinned coordinate. */
  async findCycles(
    options: StoreViewFindCyclesOptions<G>,
  ): Promise<FindCyclesResult> {
    const pinned = this.#pinned("findCycles", options);
    const algorithms = this.internalAlgorithms();
    if (algorithms.findCycles === undefined) {
      throw new ConfigurationError("This Store does not supply findCycles.", {
        method: "findCycles",
      });
    }
    return algorithms.findCycles(pinned);
  }

  /** Global PageRank scores at this view's pinned coordinate. */
  async pageRank(
    options: StoreViewPageRankOptions<G>,
  ): Promise<readonly PageRankScore[]> {
    return this.internalAlgorithms().pageRank(
      this.#pinned("pageRank", options),
    );
  }

  /** Personalized PageRank scores at this view's pinned coordinate. */
  async personalizedPageRank(
    options: StoreViewPersonalizedPageRankOptions<G>,
  ): Promise<readonly PageRankScore[]> {
    return this.internalAlgorithms().personalizedPageRank(
      this.#pinned("personalizedPageRank", options),
    );
  }
}

// ============================================================
// StoreView
// ============================================================

/** The runtime half of {@link StoreView}; see that alias for the contract. */
export class StoreViewImplementation<
  G extends GraphDef,
> extends CoordinatePinnedView<G> {
  #nodes: StoreViewNodeCollections<G> | undefined;
  #edges: StoreViewEdgeCollections<G> | undefined;
  #search: StoreSearch<G> | undefined;

  constructor(
    store: Store<G>,
    coordinate: StoreViewCoordinate | ReadCoordinate,
  ) {
    super(
      store,
      isReadCoordinate(coordinate) ? coordinate : (
        resolveReadCoordinate(
          coordinate.mode,
          coordinate.asOf,
          'Use store.asOf("2026-01-01T00:00:00.000Z") or store.view({ mode: "asOf", asOf }).',
        )
      ),
    );
  }

  /** Dynamic endpoint reads remain bound to this view's coordinate. */
  getEdgeCollection<K extends EdgeKinds<G>>(
    kind: K,
  ): DynamicStoreViewEdgeCollection<G["edges"][K]["type"]> | undefined;
  getEdgeCollection(kind: string): DynamicStoreViewEdgeCollection | undefined;
  getEdgeCollection(kind: string): unknown {
    if (this.store.getEdgeCollection(kind) === undefined) return undefined;
    return this.edges[kind as EdgeKinds<G>];
  }

  /** Adds a recorded-time pin, returning the narrow reconstructing view. */
  asOfRecorded(recordedAsOf: RecordedInstant): RecordedStoreView<G> {
    return new RecordedStoreView(
      this.store,
      withRecordedCoordinate(this.coordinate, recordedAsOf),
    );
  }

  /** Read-only node collections pinned to this view's coordinate. */
  get nodes(): StoreViewNodeCollections<G> {
    this.#nodes ??= pinnedNodeCollectionsFor(
      this.store,
      this.coordinate,
      (_kind, live: NodeCollection<AnyNodeType, string>, coordinate) =>
        pinnedNodeCollection(live, coordinate),
    ) as unknown as StoreViewNodeCollections<G>;
    return this.#nodes;
  }

  /** Read-only edge collections pinned to this view's coordinate. */
  get edges(): StoreViewEdgeCollections<G> {
    this.#edges ??= pinnedEdgeCollectionsFor(
      this.store,
      this.coordinate,
      (
        _kind,
        live: EdgeCollection<AnyEdgeType, AnyNodeType, AnyNodeType>,
        coordinate,
      ) => pinnedEdgeCollection(live, coordinate),
    ) as unknown as StoreViewEdgeCollections<G>;
    return this.#edges;
  }

  /** Heterogeneous multi-kind edge read pinned to this view's coordinate. */
  async bulkFindEdgesFrom<const K extends EdgeKinds<G>>(
    params: BulkFindEdgesFromParams<G, K>,
    options?: Omit<EdgeBulkFindEndpointOptions, "temporalMode" | "asOf">,
  ): Promise<readonly BulkFindEdgesFromResult<G, K>[]> {
    return this.store.bulkFindEdgesFrom(
      params,
      pinnedOptions(
        "bulkFindEdgesFrom",
        options,
        this.coordinate,
        withValidCoordinate(this.coordinate),
      ),
    );
  }

  /** Inbound multi-kind edge read pinned to this view's coordinate. */
  async bulkFindEdgesTo<const K extends EdgeKinds<G>>(
    params: BulkFindEdgesToParams<G, K>,
    options?: Omit<EdgeBulkFindEndpointOptions, "temporalMode" | "asOf">,
  ): Promise<readonly BulkFindEdgesToResult<G, K>[]> {
    return this.store.bulkFindEdgesTo(
      params,
      pinnedOptions(
        "bulkFindEdgesTo",
        options,
        this.coordinate,
        withValidCoordinate(this.coordinate),
      ),
    );
  }

  /**
   * Read-only search facade. On a `current` view the read methods
   * (`fulltext` / `vector` / `hybrid`) delegate to the live `store.search`,
   * while the mutating `rebuildFulltext` is refused — the view is read-only.
   * On any non-`current` pin every search method refuses: the fulltext /
   * vector index reflects current state only, so historical relevance is
   * out of scope.
   */
  get search(): StoreSearch<G> {
    this.#search ??= pinnedSearch<G>(this.store, this.coordinate);
    return this.#search;
  }
}

/**
 * A read-only `(mode, asOf)` lens over a {@link Store}. Construct one via
 * {@link Store.asOf} (valid-time) or {@link Store.view} (any public
 * mode), never directly.
 *
 * Carries `identity` — pinned identity reads — only when the graph declared
 * `identity: { ... }`. That conditional presence is why this is a type alias
 * over an implementation class plus {@link ViewIdentityAccess} rather than a
 * class declaration, which would put the member on every graph's view.
 * `instanceof StoreView` still works.
 *
 * @example
 * ```typescript
 * const past = store.asOf("2026-01-01T00:00:00.000Z");
 * const alice = await past.nodes.Person.getById(aliceId);
 * const jobs = await past.edges.worksAt.findFrom(alice!);
 * const reach = await past.reachable(alice!, { edges: ["knows"] });
 * ```
 */
export type StoreView<G extends GraphDef> = StoreViewImplementation<G> &
  ViewIdentityAccess<G>;

export const StoreView = StoreViewImplementation as unknown as new <
  G extends GraphDef,
>(
  store: Store<G>,
  coordinate: StoreViewCoordinate | ReadCoordinate,
) => StoreView<G>;

/**
 * The runtime half of {@link RecordedStoreView}; see that alias for the
 * contract.
 */
export class RecordedStoreViewImplementation<
  G extends GraphDef,
> extends CoordinatePinnedView<G> {
  #nodes: RecordedStoreViewNodeCollections<G> | undefined;
  #edges: RecordedStoreViewEdgeCollections<G> | undefined;

  constructor(store: Store<G>, coordinate: ReadCoordinate) {
    super(store, coordinate);
    if (!store.recordedReadBound) {
      throw new ConfigurationError(
        "asOfRecorded() requires a recorded read relation.",
        { code: "ASOF_RECORDED_REQUIRES_BINDING" },
        {
          suggestion:
            "Create the store with createStore(graph, backend, { history: true }) to bind TypeGraph's built-in captured relation, or pass { recordedRead: recordedRelation({ schema }) } for an externally populated recorded relation.",
        },
      );
    }
    if (coordinate.recorded === undefined) {
      throw new ConfigurationError(
        "RecordedStoreView requires a recorded-time coordinate.",
        { code: "RECORDED_STORE_VIEW_MISSING_COORDINATE" },
      );
    }
    // Both `store.asOfRecorded(...)` and `store.asOf(...).asOfRecorded(...)`
    // construct a RecordedStoreView here, so this is the one place every
    // asOfRecorded anchor is checked against this store's own recorded-time
    // ownership before any read compiles.
    assertRecordedInstantOwnershipMatch(
      store.recordedTimeOwnership,
      coordinate.recorded.asOf,
      "asOfRecorded",
    );

    // `search` is intentionally absent from the typed recorded surface (a TS
    // caller gets a compile error). It is installed here as a runtime-only
    // backstop — invisible to the class type — so a JS caller reaching past the
    // types gets a clear refusal rather than a bare `TypeError`. The fulltext /
    // vector index reflects current state only and cannot answer a
    // recorded-time query; the facade refuses every method. Mirrors the
    // per-collection runtime refusals ({@link recordedCollectionProxy}).
    let searchBackstop: StoreSearch<G> | undefined;
    Object.defineProperty(this, "search", {
      enumerable: false,
      get(): StoreSearch<G> {
        searchBackstop ??= recordedSearch<G>(coordinate);
        return searchBackstop;
      },
    });
  }

  /**
   * Pages incident edge/neighbor pairs, outgoing before incoming and then by
   * kind/revision/id/history id. The candidateLimit bounds historical candidates examined;
   * invisible versions can produce an empty page with a continuation.
   * Self-loops occur once in both-direction mode; parallel edges stay distinct.
   */
  async adjacency<const K extends EdgeKinds<G> = EdgeKinds<G>>(
    root: GraphNodeReferenceInput<G>,
    options?: RecordedAdjacencyOptions<K>,
  ): Promise<RecordedAdjacencyPage<RecordedAdjacencyEntry<G, K>>> {
    const edgeKinds = options?.edgeKinds ?? Object.keys(this.store.graph.edges);
    if (
      !Object.hasOwn(this.store.graph.nodes, root.kind) ||
      edgeKinds.some((kind) => !Object.hasOwn(this.store.graph.edges, kind))
    ) {
      throw new ValidationError(
        "Recorded adjacency requires registered node and edge kinds.",
        { issues: [{ path: "kind", message: "Unknown graph kind." }] },
      );
    }
    const read = storeRuntime(this.store).recordedAdjacency;
    if (read === undefined)
      throw new ConfigurationError(
        "This store runtime does not support recorded adjacency.",
        {
          code: "RECORDED_ADJACENCY_UNSUPPORTED_RUNTIME",
        },
      );
    return (await read(
      root,
      this.coordinate,
      edgeKinds,
      options,
    )) as RecordedAdjacencyPage<RecordedAdjacencyEntry<G, K>>;
  }

  /** The recorded/system-time anchor this view reconstructs. */
  get asOfRecorded(): RecordedInstant {
    const recorded = this.coordinate.recorded;
    if (recorded === undefined) {
      throw new ConfigurationError(
        "RecordedStoreView requires a recorded-time coordinate.",
        { code: "RECORDED_STORE_VIEW_MISSING_COORDINATE" },
      );
    }
    return recorded.asOf;
  }

  /** Recorded-time node reconstructing-read collections. */
  get nodes(): RecordedStoreViewNodeCollections<G> {
    this.#nodes ??= pinnedNodeCollectionsFor(
      this.store,
      this.coordinate,
      (kind, live: NodeCollection<AnyNodeType, string>, coordinate) =>
        recordedNodeCollection(this.store, kind, live, coordinate),
    ) as unknown as RecordedStoreViewNodeCollections<G>;
    return this.#nodes;
  }

  /** Recorded-time edge reconstructing-read collections. */
  get edges(): RecordedStoreViewEdgeCollections<G> {
    this.#edges ??= pinnedEdgeCollectionsFor(
      this.store,
      this.coordinate,
      (
        kind,
        live: EdgeCollection<AnyEdgeType, AnyNodeType, AnyNodeType>,
        coordinate,
      ) => recordedEdgeCollection(this.store, kind, live, coordinate),
    ) as unknown as RecordedStoreViewEdgeCollections<G>;
    return this.#edges;
  }
}

/**
 * A narrow recorded-time read lens. It preserves the valid-time coordinate
 * carried by the source view and adds a recorded/system-time pin. Collection
 * reads expose point reconstruction and bounded scans; broad collection
 * predicates, endpoint reads, search, and further coordinate changes are absent
 * from the typed surface and refused by the runtime proxies for JS callers.
 *
 * Like {@link StoreView}, an alias over an implementation class so `identity`
 * is present only for identity-enabled graphs.
 */
export type RecordedStoreView<G extends GraphDef> =
  RecordedStoreViewImplementation<G> & ViewIdentityAccess<G>;

export const RecordedStoreView =
  RecordedStoreViewImplementation as unknown as new <G extends GraphDef>(
    store: Store<G>,
    coordinate: ReadCoordinate,
  ) => RecordedStoreView<G>;
