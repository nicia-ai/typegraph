import {
  type BATCH_POINT_READ,
  type ENDPOINT_SET_READ,
  type UNIQUE_SIDECAR_BATCH,
} from "../backend/capabilities/bundle-registry";
import { type BundleVerdictOf } from "../backend/capabilities/resolve";
import {
  type BackendIdentity,
  type GraphBackend,
  type GraphEntityReadBackend,
  type QueryExecutionBackend,
  type RawQueryExecutionBackend,
  type SchemaReadBackend,
  type SqlCompilationBackend,
} from "../backend/types";
import {
  type EdgeKinds,
  type GraphDef,
  type NodeKinds,
} from "../core/define-graph";
import { type ReadCoordinate } from "../core/temporal";
import {
  type AnyEdgeType,
  type AnyNodeType,
  type EdgeId,
  type NodeId,
} from "../core/types";
import { ConfigurationError } from "../errors";
import { type IdentityServiceContext } from "../identity/service-types";
import {
  type IdentityDecisionProvenance,
  type IdentityTransitionCursor,
  type IdentityTransitionCut,
  type IdentityTransitionRetention,
  type IdentityTransitionTransfer,
} from "../identity/transition-log";
import { type IdentityReadFacade } from "../identity/types";
import { type TrustedImportResult } from "../interchange/trusted-import";
import {
  type ExportStreamOptionsInput,
  type GraphData,
  type GraphInterchangeChunk,
  type ImportOptions,
  type ImportResult,
} from "../interchange/types";
import { type InitialQueryBuilder } from "../query/builder";
import { type RecordedReadBinding } from "../query/compiler/schema";
import type { EvolutionPlan } from "../schema/evolution-plan";
import { typeGraphGlobalSymbol } from "../utils/global-symbol";
import { requireDefined } from "../utils/presence";
import { type InternalGraphAlgorithms } from "./algorithms";
import {
  hasTransactionRuntimeRecord,
  type Operation,
  type OperationEntry,
  requireTransactionRuntime,
  type StoreTransactionBackend,
} from "./operation-scope";
import { type NodeHardDeleteGroup } from "./operations/node-operations";
import { type NodeDeletePolicy } from "./operations/node-write-pipeline";
import type { Store } from "./store";
import {
  type InternalSubgraphOptions,
  type SubgraphCompositionSelection,
  type SubgraphProjectFor,
  type SubgraphResult,
  type SubgraphResultEdgeKinds,
} from "./subgraph";
import {
  type Edge,
  type GraphNodeReferenceInput,
  type Node,
  type RecordedAdjacencyOptions,
  type RecordedAdjacencyPage,
  type RecordedScanOptions,
  type RecordedScanPage,
  TRANSACTION_RUNTIME,
  type TransactionRuntime,
} from "./types";

export const STORE_RUNTIME: unique symbol =
  typeGraphGlobalSymbol("store-runtime-v3");

declare const STORE_RUNTIME_HANDLE: unique symbol;

/**
 * Opaque handle carried under {@link STORE_RUNTIME} on a Store. Exposes no
 * backend, session, or native transaction members.
 */
export type StoreRuntime<G extends GraphDef> = Readonly<{
  [STORE_RUNTIME_HANDLE]: G;
}>;

/**
 * @internal Operations used by Store-owned views, stored privately behind the
 * opaque {@link StoreRuntime} handle.
 */
export type InternalStoreRuntime<G extends GraphDef> = Readonly<{
  backend: GraphBackend;
  /** The Store's validated historical source, shared by all recorded reads. */
  recordedReadBinding?: RecordedReadBinding | undefined;
  /** Constructs a plan-owned resulting-schema view for outside-transaction merge planning. */
  evolutionPlanningTarget?: (plan: EvolutionPlan) => Store<G>;
  /**
   * @internal Whether TypeGraph itself performs recorded-time capture for
   * this store — recorded relations, a TypeGraph clock, the write-fence/
   * schema-lock machinery capture needs. This is `Store`'s private
   * `#captureEnabled`, distinct from the public `historyEnabled` getter
   * (which answers "was `history: true` requested," true under
   * engine-native ownership too, where the engine tracks history on its
   * own and none of the TypeGraph-relations machinery below runs). A reader
   * of a recorded relation's own columns — `recordedRelationsLineage`, the
   * trusted-import bypass refusal, a revision-anchor lineage delta, the
   * capture-only merge-transaction isolation choice — consults this member,
   * never the public getter, so it cannot be fooled by an engine-native
   * store into reading a recorded relation the engine never populates.
   *
   * Optional at this boundary for the same contravariant-reach reason as
   * `uniqueSidecarBatch` below: the one real producer (`store.ts`'s
   * constructor) always populates it, and a consumer asserts it with
   * {@link storeCaptureEnabled}.
   */
  captureEnabled?: boolean;
  /**
   * @internal The `uniqueSidecarBatch` bundle's verdict, resolved once at
   * store construction against `backend` and exposed
   * here so a Store-owned view (provenance's fact close/reopen) can build a
   * {@link file://./claims/node-claims.ts NodeClaimContext} without re-minting
   * a second verdict for the same backend — the same reason `backend` itself
   * is exposed here rather than reconstructed.
   *
   * Optional at this boundary, required after resolution — the same pattern
   * `CompileQueryOptions.recursiveTraversal` uses: the one real producer
   * (`store.ts`'s constructor) always populates it, and the one real
   * consumer (`provenance/index.ts`) asserts it with `requireDefined`. The
   * member stays optional at this boundary so the consumer's `requireDefined`
   * assertion stays truthful.
   */
  uniqueSidecarBatch?: BundleVerdictOf<typeof UNIQUE_SIDECAR_BATCH> | undefined;
  /**
   * @internal The `batchPointRead` bundle's verdict, minted once at store
   * construction and exposed for the same reason `uniqueSidecarBatch` is: a
   * Store-owned view (provenance's support computation, which reads the whole
   * rows its required parts hang from) must not re-resolve a second verdict for
   * the same backend. Bound per read against the object that read runs on, so a
   * transaction target implementing less than the store's backend falls back to
   * the per-id read the bundle declares.
   */
  batchPointRead: BundleVerdictOf<typeof BATCH_POINT_READ>;
  /**
   * @internal The `endpointSetRead` bundle's verdict, minted once at store
   * construction and exposed for the same reason `batchPointRead` is: a
   * Store-owned view (provenance's backward support closure, which reads the
   * edges arriving at a set of nodes) must not re-resolve a second verdict for
   * the same backend. Bound per read against the object that read runs on.
   */
  endpointSetRead: BundleVerdictOf<typeof ENDPOINT_SET_READ>;
  /**
   * @internal The backend this Store's queries actually execute through for
   * `target` — the Store's own backend when `target` is omitted.
   *
   * It is the SAME private construction the query path uses rather than a
   * reconstruction of it, because the object it returns is the one a lost
   * derivation corrupts: the hooked query backend is a transient local inside
   * query construction that is stored nowhere, so no other handle on it exists
   * and a regression there is invisible to every assertion about
   * {@link StoreRuntime.backend}.
   *
   * NOTE for anything asserting on it: with no query hook configured this
   * returns its argument unchanged, so a hookless Store answers with the very
   * object it was handed and a comparison against that object is a tautology.
   */
  queryBackend: (target?: OperationEntry) => GraphBackend;
  sealedQuery: (coordinate: ReadCoordinate) => InitialQueryBuilder<G, "sealed">;
  recordedNodeGetById: <N extends AnyNodeType>(
    kind: string,
    id: NodeId<N>,
    coordinate: ReadCoordinate,
  ) => Promise<Node<N> | undefined>;
  recordedNodeGetByIds: <N extends AnyNodeType>(
    kind: string,
    ids: readonly NodeId<N>[],
    coordinate: ReadCoordinate,
  ) => Promise<readonly (Node<N> | undefined)[]>;
  recordedNodeScan: <N extends AnyNodeType>(
    kind: string,
    coordinate: ReadCoordinate,
    options?: RecordedScanOptions,
  ) => Promise<RecordedScanPage<Node<N>>>;
  recordedEdgeGetById: <E extends AnyEdgeType>(
    kind: string,
    id: EdgeId<E>,
    coordinate: ReadCoordinate,
  ) => Promise<Edge<E> | undefined>;
  recordedEdgeGetByIds: <E extends AnyEdgeType>(
    kind: string,
    ids: readonly EdgeId<E>[],
    coordinate: ReadCoordinate,
  ) => Promise<readonly (Edge<E> | undefined)[]>;
  /** Optional for structurally authored runtime ports from older versions; recorded views refuse a missing reader with a typed error. */
  recordedAdjacency?: (
    root: Readonly<{ kind: string; id: string }>,
    coordinate: ReadCoordinate,
    edgeKinds: readonly string[],
    options?: RecordedAdjacencyOptions,
  ) => Promise<
    RecordedAdjacencyPage<
      Readonly<{ edge: Edge; neighbor: Readonly<{ kind: string; id: string }> }>
    >
  >;
  recordedEdgeScan: <E extends AnyEdgeType>(
    kind: string,
    coordinate: ReadCoordinate,
    options?: RecordedScanOptions,
  ) => Promise<RecordedScanPage<Edge<E>>>;
  subgraphAtCoordinate: <
    const EK extends EdgeKinds<G>,
    const NK extends NodeKinds<G> = NodeKinds<G>,
    const P extends SubgraphProjectFor<G, NK, EK, C> | undefined = undefined,
    const C extends SubgraphCompositionSelection | undefined = undefined,
  >(
    root: GraphNodeReferenceInput<G>,
    options: InternalSubgraphOptions<G, EK, NK, P, C>,
  ) => Promise<SubgraphResult<G, NK, SubgraphResultEdgeKinds<G, EK, C>, P>>;
  algorithmsAtCoordinate: (
    coordinate: ReadCoordinate,
  ) => InternalGraphAlgorithms<G>;
  identityAtCoordinate: (coordinate: ReadCoordinate) => IdentityReadFacade<G>;
  /**
   * @internal The full identity service context this Store builds writes and
   * reads against — reached by the transition-log/replay module functions
   * (`pruneIdentityTransitions`, and `store.identity.replay` /
   * `transitionsOf`), which are plain functions over
   * `IdentityServiceContext<G>` like every other identity algorithm, rather
   * than Store methods. Throws when the graph never declared `identity: {}`,
   * the same guard `identityAtCoordinate` applies.
   */
  identityContext: () => IdentityServiceContext<G>;
  rebuildIdentityClosure: () => Promise<void>;
  validateIdentity: () => Promise<void>;
  /**
   * Deletes one node under an explicit {@link NodeDeletePolicy}, going through
   * `executeNodeDelete` — the SAME entry point (fused-atomic-or-portable
   * routing included) the public collection facade uses — against `target`
   * directly. The public collection `delete(id, { expect })` takes no policy
   * by design (a merge-only flag does not belong on it, the `bulkInsert`
   * precedent), so a caller that needs a non-default policy reaches an
   * internal port instead.
   *
   * This Store-scoped variant builds its OWN operation context — an
   * immediate (unbuffered) hook runner and `attempt: 1` — so it is correct
   * only for a caller managing its own transaction directly against the raw
   * backend, or calling against the root backend with no enclosing
   * transaction at all, OUTSIDE any `store.transaction` callback: nothing
   * here is aware of a `store.transaction` in progress, so a caller invoking
   * this INSIDE one would report `onOperationEnd` for the delete immediately,
   * even if that outer transaction later rolls back. A caller already inside
   * a `store.transaction` callback MUST use
   * {@link transactionDeleteNodeWithPolicy} instead, which reaches that
   * transaction's own buffered hook runner and attempt — every production
   * caller (merge apply) does this today.
   *
   * `target` accepts the root {@link GraphBackend} itself, not only an
   * operation of a transaction, on purpose: `transactionDeleteNodeWithPolicy` is
   * always transaction-scoped, and a transaction-scoped backend never
   * exposes the fused atomic delete command (see `executeNodeDelete`'s
   * `resolveAtomicNodeDeleteBatchExecutor` call) — so calling THIS port
   * directly against the root backend is the only way, in production or in a
   * test, to exercise the routing decision between the fused and portable
   * delete paths at all.
   */
  deleteNodeWithPolicy: (
    target: OperationEntry,
    work: Readonly<{ kind: string; id: string }>,
    policy?: NodeDeletePolicy,
  ) => Promise<void>;
  /**
   * Validates one final resolved node write set, then clears the affected
   * nodes' claim rows so its upserts may take their approved keys in any order,
   * and re-takes the complete claim set once the writes have landed. It runs
   * in the operation of the caller's transaction it is handed.
   *
   * The clear is by OWNER, so it takes every claim the affected nodes hold —
   * uniqueness and `disjointWith` alike — and the rebuild therefore goes through
   * the same claim writer an ordinary create uses rather than a uniqueness-only
   * insert. See `store/claims/resolved-node-claims.ts`.
   */
  applyResolvedNodeUniqueness: <Output>(
    target: Operation,
    writes: Readonly<{
      upserts: readonly Readonly<{
        kind: string;
        id: string;
        props: Readonly<Record<string, unknown>>;
      }>[];
      releases: readonly Readonly<{ kind: string; id: string }>[];
    }>,
    apply: () => Promise<Output>,
  ) => Promise<Output>;
  /**
   * @internal Reads the graph's identity assertions in transfer shape, honoring
   * this store's SQL binding. Used by interchange export, base-version
   * fingerprinting, and merge staging/diff.
   */
  readCurrentIdentityAssertions: (
    mode: "state" | "archival",
    options?: Readonly<{
      nodeKinds?: readonly string[];
      includeDeleted?: boolean;
    }>,
  ) => Promise<
    readonly Readonly<{
      id: string;
      relation: "same" | "different";
      a: Readonly<{ kind: string; id: string }>;
      b: Readonly<{ kind: string; id: string }>;
      validFrom: string;
      validTo?: string | undefined;
      endedBy?: Readonly<{ kind: string; id: string }> | undefined;
    }>[]
  >;
  /**
   * Live nodes (registry kinds only) sharing any of the given bare ids —
   * the cross-kind peer set same-id folding would join. Used by graph-merge's
   * plan-time contradiction simulation to seed its node universe.
   */
  liveNodesSharingIds: (
    ids: readonly string[],
    target?: OperationEntry,
  ) => Promise<readonly Readonly<{ kind: string; id: string }>[]>;
  /**
   * Every stored assertion row (ended rows included) for the given assertion
   * ids — the rows the import coordinator's id-conflict check compares
   * against. Used by graph-merge to validate the one-id-one-truth invariant
   * at plan time and inside the commit transaction.
   */
  identityAssertionRowsByIds: (
    ids: readonly string[],
    target?: OperationEntry,
  ) => Promise<
    ReadonlyMap<
      string,
      Readonly<{
        id: string;
        relation: "same" | "different";
        a: Readonly<{ kind: string; id: string }>;
        b: Readonly<{ kind: string; id: string }>;
        validFrom: string;
        validTo?: string | undefined;
        endedBy?: Readonly<{ kind: string; id: string }> | undefined;
      }>
    >
  >;
  /**
   * The CURRENT structural identity class (materialized closure: folds plus
   * asserted links) of each reference, keyed by `refKey` — the
   * `JSON.stringify([kind, id])` serialization exported from
   * `identity/service`, which callers must use to probe the returned map. A
   * missing node coalesces to its singleton. Used by graph-merge's fold-peer
   * window guard to detect class-transitive drift in the plan→commit window.
   */
  structuralIdentityClasses: (
    references: readonly Readonly<{ kind: string; id: string }>[],
    target?: OperationEntry,
  ) => Promise<
    ReadonlyMap<string, readonly Readonly<{ kind: string; id: string }>[]>
  >;
  identityAssertionsAtTarget: (
    target: OperationEntry,
    mode?: "state" | "archival",
  ) => Promise<
    readonly Readonly<{
      id: string;
      relation: "same" | "different";
      a: Readonly<{ kind: string; id: string }>;
      b: Readonly<{ kind: string; id: string }>;
      validFrom: string;
      validTo?: string | undefined;
      endedBy?: Readonly<{ kind: string; id: string }> | undefined;
    }>[]
  >;
  /** Current-state or archival assertions incident to any supplied endpoint. */
  identityAssertionsTouchingAtTarget?: (
    target: OperationEntry,
    references: readonly Readonly<{ kind: string; id: string }>[],
    mode?: "state" | "archival",
    options?: Readonly<{ includeDeleted?: boolean }>,
  ) => Promise<
    readonly Readonly<{
      id: string;
      relation: "same" | "different";
      a: Readonly<{ kind: string; id: string }>;
      b: Readonly<{ kind: string; id: string }>;
      validFrom: string;
      validTo?: string | undefined;
      endedBy?: Readonly<{ kind: string; id: string }> | undefined;
    }>[]
  >;
  /** Interchange-visible assertion ID rows, with the requested archive state. */
  interchangeIdentityAssertionsByIdsAtTarget?: (
    target: OperationEntry,
    ids: readonly string[],
    mode: "state" | "archival",
    options?: Readonly<{ includeDeleted?: boolean }>,
  ) => Promise<
    readonly Readonly<{
      id: string;
      relation: "same" | "different";
      a: Readonly<{ kind: string; id: string }>;
      b: Readonly<{ kind: string; id: string }>;
      validFrom: string;
      validTo?: string | undefined;
      endedBy?: Readonly<{ kind: string; id: string }> | undefined;
    }>[]
  >;
  readIdentityAssertionPageAtTarget: (
    target: OperationEntry,
    mode: "state" | "archival",
    options: Readonly<{
      nodeKinds?: readonly string[];
      includeDeleted?: boolean;
      after?: string;
      limit: number;
    }>,
  ) => Promise<
    Readonly<{
      assertions: readonly Readonly<{
        id: string;
        relation: "same" | "different";
        a: Readonly<{ kind: string; id: string }>;
        b: Readonly<{ kind: string; id: string }>;
        validFrom: string;
        validTo?: string | undefined;
        endedBy?: Readonly<{ kind: string; id: string }> | undefined;
      }>[];
      nextAfter?: string;
      done: boolean;
    }>
  >;
  lockIdentityImportTarget: (
    target: Readonly<
      BackendIdentity &
        GraphEntityReadBackend &
        SchemaReadBackend &
        QueryExecutionBackend &
        SqlCompilationBackend &
        RawQueryExecutionBackend &
        Pick<GraphBackend, "executeStatement">
    >,
  ) => Promise<void>;
  foldImportedIdentityNodes: (
    entry: OperationEntry,
    references: readonly Readonly<{ kind: string; id: string }>[],
  ) => Promise<void>;
  /**
   * The identity half of an import update that states a node's `validTo`:
   * refuses an end an identity assertion would outlive and notes the
   * `window-end` transition, through the owner every store update runs
   * (`applyIdentityWindowEnd`). A no-op for a graph without identity or a
   * write that states no end.
   *
   * @throws {IdentityEndpointValidityError} when the end would strand an
   * assertion's window.
   */
  applyImportedNodeWindowEnd: (
    entry: OperationEntry,
    input: Readonly<{ kind: string; id: string; validTo?: string }>,
  ) => Promise<void>;
  /**
   * Detaches a node import purges AFTER `foldImportedIdentityNodes`
   * already folded it into identity for this attempt's batch — see
   * `assertImportedRequiredPartsAttached` (`src/interchange/import.ts`).
   */
  detachDeletedImportedIdentityNode: (
    entry: OperationEntry,
    reference: Readonly<{ kind: string; id: string }>,
  ) => Promise<void>;
  importIdentityAssertionsAtTarget: (
    entry: OperationEntry,
    assertions: readonly Readonly<{
      id: string;
      relation: "same" | "different";
      a: Readonly<{ kind: string; id: string }>;
      b: Readonly<{ kind: string; id: string }>;
      validFrom: string;
      validTo?: string | undefined;
      endedBy?: Readonly<{ kind: string; id: string }> | undefined;
    }>[],
    mode: "state" | "archival",
  ) => Promise<Readonly<{ created: number; skipped: number }>>;
  /**
   * @internal Reads one bounded page of a graph's ARCHIVAL identity
   * transitions, ordered oldest first — the archival export's sole reader,
   * mirroring `readIdentityAssertionPageAtTarget` above.
   */
  readIdentityTransitionPageAtTarget: (
    target: OperationEntry,
    options: Readonly<{ after?: IdentityTransitionCursor; limit: number }>,
  ) => Promise<
    Readonly<{
      transitions: readonly IdentityTransitionTransfer[];
      nextAfter?: IdentityTransitionCursor;
      done: boolean;
    }>
  >;
  /**
   * @internal Reads a graph's identity transition retention — its own prune
   * cut and the cut an archival restore carried in — for archival export.
   */
  identityTransitionRetentionAtTarget: (
    target: OperationEntry,
  ) => Promise<IdentityTransitionRetention>;
  /**
   * @internal Restores archival identity transitions inside an import
   * transaction. `carriedCut` is the archival payload's retention: the raw
   * revision below which its rows had already been pruned, recorded as this
   * graph's restored cut (see `importIdentityTransitionsIntoTarget`).
   */
  importIdentityTransitionsAtTarget: (
    entry: OperationEntry,
    transitions: readonly IdentityTransitionTransfer[],
    carriedCut: IdentityTransitionCut | undefined,
  ) => Promise<Readonly<{ created: number }>>;
  /**
   * `decision` is the governing merge decision, when the apply runs under one:
   * every identity transition the call causes carries it, so a fold a merged
   * node create triggered is attributed to the merge rather than filed as an
   * anonymous `fold`. `undefined` for an apply with no governing decision.
   */
  applyIdentityMergeAtTarget: (
    target: OperationEntry,
    retractions: readonly Readonly<{
      id: string;
      relation: "same" | "different";
      a: Readonly<{ kind: string; id: string }>;
      b: Readonly<{ kind: string; id: string }>;
      validFrom: string;
      validTo?: string | undefined;
      endedBy?: Readonly<{ kind: string; id: string }> | undefined;
    }>[],
    assertions: readonly Readonly<{
      id: string;
      relation: "same" | "different";
      a: Readonly<{ kind: string; id: string }>;
      b: Readonly<{ kind: string; id: string }>;
      validFrom: string;
      validTo?: string | undefined;
      endedBy?: Readonly<{ kind: string; id: string }> | undefined;
    }>[],
    decision?: IdentityDecisionProvenance,
  ) => Promise<Readonly<{ created: number; retracted: number }>>;
  /**
   * Proves the identity classes of `seeds` carry no contradiction in the state
   * the caller's transaction has just written — the post-write half of
   * graph-merge's identity correctness, scoped to the classes the merge
   * touched. A refusal aborts the caller's transaction; identity-disabled
   * graphs resolve immediately.
   */
  assertIdentityClassesConsistentAtTarget: (
    target: OperationEntry,
    seeds: readonly Readonly<{ kind: string; id: string }>[],
  ) => Promise<void>;
}>;

/** Optional scoped identity reads added after the original Store runtime port. */
export function hasScopedIdentityReads<G extends GraphDef>(
  runtime: InternalStoreRuntime<G>,
): runtime is InternalStoreRuntime<G> &
  Required<
    Pick<
      InternalStoreRuntime<G>,
      | "identityAssertionsTouchingAtTarget"
      | "interchangeIdentityAssertionsByIdsAtTarget"
    >
  > {
  return (
    runtime.identityAssertionsTouchingAtTarget !== undefined &&
    runtime.interchangeIdentityAssertionsByIdsAtTarget !== undefined
  );
}

const STORE_RUNTIME_RECORDS: unique symbol = typeGraphGlobalSymbol(
  "store-runtime-records-v1",
);
const globalWithStoreRuntimeRecords = globalThis as typeof globalThis &
  Readonly<{
    [STORE_RUNTIME_RECORDS]?: WeakMap<object, InternalStoreRuntime<GraphDef>>;
  }>;
const storeRuntimeRecords =
  globalWithStoreRuntimeRecords[STORE_RUNTIME_RECORDS] ??
  (() => {
    const storeRuntimeRegistry = new WeakMap<
      object,
      InternalStoreRuntime<GraphDef>
    >();
    Object.defineProperty(
      globalWithStoreRuntimeRecords,
      STORE_RUNTIME_RECORDS,
      {
        configurable: false,
        enumerable: false,
        value: storeRuntimeRegistry,
        writable: false,
      },
    );
    return storeRuntimeRegistry;
  })();

/**
 * THE refusal of a Store whose runtime port this copy of TypeGraph cannot
 * read: a Store another port version built (see {@link StoreRuntime}), or an
 * object that is not a Store. Every port read goes through it, so a mixed
 * pair of copies fails here, before any statement.
 */
export function storeRuntime<G extends GraphDef>(
  store: Readonly<{ [STORE_RUNTIME]?: StoreRuntime<G> }>,
): InternalStoreRuntime<G> {
  const handle = store[STORE_RUNTIME];
  const runtime =
    handle === undefined ? undefined : storeRuntimeRecords.get(handle);
  if (runtime === undefined) {
    throw new TypeError(
      "Cannot access this Store's runtime port. The Store may come from an incompatible TypeGraph version.",
    );
  }
  return runtime as unknown as InternalStoreRuntime<G>;
}

/**
 * The interchange entry points of one copy of TypeGraph, bound to one Store
 * that copy built. Each performs the public function of the same name on that
 * Store, in that copy: its snapshot transaction, connection lease, savepoints
 * and capture session are that copy's own, and the caller receives only data
 * and the result.
 */
export type StoreCopyInterchange = Readonly<{
  exportGraphStream: (
    options?: ExportStreamOptionsInput,
  ) => AsyncIterable<GraphInterchangeChunk>;
  importGraph: (
    data: GraphData,
    options: ImportOptions,
  ) => Promise<ImportResult>;
  importGraphStream: (
    chunks: AsyncIterable<GraphInterchangeChunk>,
    options: ImportOptions,
  ) => Promise<ImportResult>;
  trustedImportGraphStream: (
    chunks:
      AsyncIterable<GraphInterchangeChunk> | Iterable<GraphInterchangeChunk>,
  ) => Promise<TrustedImportResult>;
}>;

// Module-private: only the Store constructor adds a runtime, through
// `registerOwnStoreRuntime`, and only `isOwnStore` and `anotherCopyInterchange`
// read the set.
const ownStoreRuntimes = new WeakSet<object>();

/**
 * The interchange entry points of every Store built in this process, keyed by
 * the Store's runtime port: ONE registry for every copy of TypeGraph, under a
 * global symbol, so a copy finds the entry points of the copy that built a
 * Store it did not. Kept beside the port rather than on it so the Store's
 * declared type does not change; its symbol names the entry points' call
 * shape, and is versioned with it.
 */
const STORE_COPY_INTERCHANGE: unique symbol = typeGraphGlobalSymbol(
  "store-copy-interchange-v1",
);
const globalWithStoreCopyInterchange = globalThis as typeof globalThis &
  Readonly<{
    [STORE_COPY_INTERCHANGE]?: WeakMap<object, StoreCopyInterchange>;
  }>;
const storeCopyInterchanges =
  globalWithStoreCopyInterchange[STORE_COPY_INTERCHANGE] ??
  (() => {
    const interchangeRegistry = new WeakMap<object, StoreCopyInterchange>();
    Object.defineProperty(
      globalWithStoreCopyInterchange,
      STORE_COPY_INTERCHANGE,
      {
        configurable: false,
        enumerable: false,
        value: interchangeRegistry,
        writable: false,
      },
    );
    return interchangeRegistry;
  })();

/**
 * @internal Mints an opaque frozen {@link StoreRuntime} handle backed by
 * `runtime`, registers it as built by this copy of TypeGraph, and associates
 * this copy's interchange entry points with that handle.
 */
export function createStoreRuntimeHandle<G extends GraphDef>(
  runtime: InternalStoreRuntime<G>,
  interchange: StoreCopyInterchange,
): StoreRuntime<G> {
  const handle = Object.freeze({}) as unknown as StoreRuntime<G>;
  storeRuntimeRecords.set(
    handle,
    runtime as unknown as InternalStoreRuntime<GraphDef>,
  );
  ownStoreRuntimes.add(handle);
  storeCopyInterchanges.set(handle, interchange);
  return handle;
}

/**
 * THE test of whether this copy of TypeGraph built `store`. Another copy of
 * the same release reaches the Store through the port's global symbol, and the
 * two share plain Store operations, but that Store reads its own copy's
 * module-private option keys: an option this copy attaches by its own key (a
 * transaction pre-commit hook, and with it a durable operation's evidence) is
 * never seen there. A caller whose correctness rests on such an option refuses
 * a Store this does not recognise, before any statement.
 */
export function isOwnStore<G extends GraphDef>(
  store: Readonly<{ [STORE_RUNTIME]?: StoreRuntime<G> }>,
): boolean {
  const handle = store[STORE_RUNTIME];
  return handle !== undefined && ownStoreRuntimes.has(handle);
}

/**
 * THE decision of which copy of TypeGraph performs an interchange call on
 * `store`: `undefined` when this copy built the Store, so the caller performs
 * the call itself, or else the entry points of the copy that did, which the
 * caller hands the whole call to.
 *
 * Interchange rests on state private to the copy that built the Store: the
 * snapshot transaction and its stream lease, the importer's savepoints in the
 * session of the Store's capture overlay, the ingestion-branch registry. Only
 * that copy can manage them, so a call on another copy's Store runs there and
 * this copy receives the data or the result. A Store of an incompatible port
 * version is refused first, by {@link storeRuntime}'s `TypeError`, and a Store
 * whose copy registered no entry points of this call shape by this
 * function's own, before any statement.
 */
export function anotherCopyInterchange<G extends GraphDef>(
  store: Readonly<{ [STORE_RUNTIME]?: StoreRuntime<G> }>,
): StoreCopyInterchange | undefined {
  storeRuntime(store);
  const handle = requireDefined(store[STORE_RUNTIME]);
  if (ownStoreRuntimes.has(handle)) return undefined;
  const owningCopy = storeCopyInterchanges.get(handle);
  if (owningCopy === undefined) {
    // A Store whose copy registered no entry points under this call shape.
    throw new TypeError(
      "Cannot reach the interchange of the TypeGraph copy that built this Store. The Store may come from an incompatible TypeGraph version.",
    );
  }
  return owningCopy;
}

export function storeBackend<G extends GraphDef>(
  store: Readonly<{ [STORE_RUNTIME]?: StoreRuntime<G> }>,
): GraphBackend {
  return storeRuntime(store).backend;
}

/**
 * Whether TypeGraph itself performs recorded-time capture for `store` — see
 * {@link StoreRuntime.captureEnabled}. Consult this, never the public
 * `historyEnabled` getter, when the decision at hand is specifically about
 * TypeGraph's own recorded relations (a reader of their columns, the
 * capture-only merge-transaction isolation choice, the trusted-import
 * bypass refusal): `historyEnabled` answers "was `history: true`
 * requested," true for an engine-native store too, which never populates
 * those relations.
 */
export function storeCaptureEnabled<G extends GraphDef>(
  store: Readonly<{ [STORE_RUNTIME]?: StoreRuntime<G> }>,
): boolean {
  return requireDefined(
    storeRuntime(store).captureEnabled,
    "Cannot read this Store's capture flag. The Store may come from an incompatible TypeGraph version.",
  );
}

/**
 * The backend a Store's queries execute through — see
 * {@link StoreRuntime.queryBackend}, including its note about hookless Stores.
 */
export function storeQueryBackend<G extends GraphDef>(
  store: Readonly<{ [STORE_RUNTIME]?: StoreRuntime<G> }>,
  target?: OperationEntry,
): GraphBackend {
  return storeRuntime(store).queryBackend(target);
}

/**
 * @internal Operations held privately behind a transaction context's opaque
 * {@link TransactionRuntime} handle.
 */
export type InternalTransactionRuntime = Readonly<{
  backend: StoreTransactionBackend;
  deleteNodeWithPolicy: (
    work: Readonly<{ kind: string; id: string }>,
    policy?: NodeDeletePolicy,
  ) => Promise<void>;
  reviveNode: (work: Readonly<{ kind: string; id: string }>) => Promise<void>;
  hardDeleteNodes: (
    groups: readonly NodeHardDeleteGroup[],
    beforeWrites: (
      nodes: readonly Readonly<{ kind: string; id: string }>[],
    ) => Promise<void>,
  ) => Promise<void>;
  acquireWriteFences: (
    refusal: Readonly<{ operation: string; suggestion: string }>,
  ) => Promise<void>;
  refuseReadOnlyWriteFences?: (
    refusal: Readonly<{ operation: string; suggestion: string }>,
  ) => void;
  acquireReadFences: (operation: string) => Promise<void>;
  assertWritable: (operation: string) => void;
}>;

type TransactionRuntimePort = Readonly<{
  [TRANSACTION_RUNTIME]?: TransactionRuntime;
}>;

// Module-private: only `transactionChildSurfaceCarrier` puts a child-surface
// builder on a transaction context's runtime, and only
// `transactionChildSurface` reads one back.
const TRANSACTION_CHILD_SURFACE: unique symbol = Symbol(
  "typegraph.transactionChildSurface",
);

/**
 * A transaction's write surface whose calls are children of one call's
 * operation: the same collections, receipt chain and policy delete as the
 * context it was built from, each entering its operation with that parent.
 */
export type TransactionChildSurface = Readonly<{
  nodes: Readonly<Record<string, unknown>>;
  edges: Readonly<Record<string, unknown>>;
  deleteNodeWithPolicy: TransactionDeleteNodeWithPolicy;
}>;

type TransactionChildSurfaceBuilder = (
  parent: Operation,
) => TransactionChildSurface;

/**
 * What a transaction context's runtime carries for its child surfaces, spread
 * into the runtime where the context's surface is built: `build`, under a
 * module-private key, as {@link transactionRuntimeSession} carries the
 * session. Nothing is looked up from the object.
 */
export function transactionChildSurfaceCarrier(
  build: TransactionChildSurfaceBuilder,
): Readonly<{ [TRANSACTION_CHILD_SURFACE]: TransactionChildSurfaceBuilder }> {
  return { [TRANSACTION_CHILD_SURFACE]: build };
}

/**
 * The write surface of `transaction` whose calls run as children of
 * `parent`, the operation of a call that composes collection writes of its
 * own inside one savepoint unit (an adopted merge apply). Its writes belong to
 * `parent`'s root call, so the unit that call holds open does not refuse them,
 * while a call started beside it through `transaction` itself still is.
 */
export function transactionChildSurface(
  transaction: TransactionRuntimePort,
  parent: Operation,
): TransactionChildSurface {
  const runtime = requireTransactionRuntime<
    Readonly<{
      [TRANSACTION_CHILD_SURFACE]?: TransactionChildSurfaceBuilder;
    }>
  >(transaction);
  const build = runtime[TRANSACTION_CHILD_SURFACE];
  if (build === undefined) {
    throw new TypeError(
      "Cannot build a child surface of this transaction. The transaction may come from an incompatible TypeGraph version.",
    );
  }
  return build(parent);
}

/**
 * A node delete bound to the transaction it is invoked from — see
 * {@link transactionDeleteNodeWithPolicy}. Exported so a caller threading this
 * seam through its own call stack (merge apply) names ONE type rather than
 * redeclaring an identical structural alias that could drift from this port's
 * actual shape.
 */
export type TransactionDeleteNodeWithPolicy = (
  work: Readonly<{ kind: string; id: string }>,
  policy?: NodeDeletePolicy,
) => Promise<void>;

// The owner maps hold an identity token per Store runtime, never the runtime
// itself: ownership is decided by identity alone, and a runtime's members
// demand an operation, which a value widened to `object` would no longer.
const transactionStoreOwners = new WeakMap<object, symbol>();
const evolvedTransactionOriginalOwners = new WeakMap<object, symbol>();
const storeRuntimeTokens = new WeakMap<object, symbol>();

/** The identity token of one Store runtime, minted on first use. */
function storeRuntimeToken<G extends GraphDef>(
  runtime: InternalStoreRuntime<G>,
): symbol {
  const existing = storeRuntimeTokens.get(runtime);
  if (existing !== undefined) return existing;
  const token = Symbol("typegraph.storeRuntime");
  storeRuntimeTokens.set(runtime, token);
  return token;
}

const evolvedTransactionStores = new WeakMap<object, object>();
const activeTransactionContexts = new WeakSet<object>();
const scopedTransactionRuntimes = new WeakMap<object, object>();

/**
 * Binds a `measure` scope's own runtime to the transaction runtime it scopes.
 * The scope keeps a runtime of its own so its receipt sees its cascaded parts,
 * but it is the same callback of the same Store: ownership and liveness are
 * the scoped transaction's, so the scope ends exactly when its callback does.
 */
export function bindScopedTransactionRuntime(
  scope: TransactionRuntimePort,
  scoped: TransactionRuntimePort,
): void {
  scopedTransactionRuntimes.set(
    requireDefined(scope[TRANSACTION_RUNTIME]),
    callbackRuntimeOf(requireDefined(scoped[TRANSACTION_RUNTIME])),
  );
}

/** The runtime of the callback that owns `runtime`, through any `measure` scopes. */
function callbackRuntimeOf(runtime: object): object {
  return scopedTransactionRuntimes.get(runtime) ?? runtime;
}

/** Binds the hidden context port to the Store that created its collections. */
export function bindTransactionStore<G extends GraphDef>(
  transaction: TransactionRuntimePort,
  store: Readonly<{ [STORE_RUNTIME]?: StoreRuntime<G> }>,
): void {
  const runtime = requireDefined(transaction[TRANSACTION_RUNTIME]);
  transactionStoreOwners.set(runtime, storeRuntimeToken(storeRuntime(store)));
}

/** Binds an evolved callback to its original Store and temporary evolved view. */
export function bindEvolvedTransactionStore<TStore extends object>(
  transaction: TransactionRuntimePort,
  originalStore: TStore,
  evolvedStore: TStore,
): void {
  const runtime = requireDefined(transaction[TRANSACTION_RUNTIME]);
  transactionStoreOwners.set(
    runtime,
    storeRuntimeToken(storeRuntime(evolvedStore)),
  );
  evolvedTransactionOriginalOwners.set(
    runtime,
    storeRuntimeToken(storeRuntime(originalStore)),
  );
  evolvedTransactionStores.set(runtime, evolvedStore);
}

/**
 * Whether `value` is a transaction context some Store built — active or
 * expired, this Store's or another's. Ownership and liveness are
 * {@link activeTransactionStore}'s decision; this one only tells a context
 * apart from a value that never was one (a number, `null`, a plain object),
 * so a consumer can name that mistake instead of reporting it as a foreign
 * transaction.
 */
export function isTransactionContext(
  value: unknown,
): value is TransactionRuntimePort {
  if (typeof value !== "object" || value === null) return false;
  const handle = (value as TransactionRuntimePort)[TRANSACTION_RUNTIME];
  return handle !== undefined && hasTransactionRuntimeRecord(handle);
}

/**
 * THE ownership decision for a transaction context handed to something built
 * on `store`: the Store whose graph owns the context's callback, or
 * `undefined` when the context is not one of `store`'s.
 *
 * A context belongs to `store` only while the callback that received it is
 * still running — a context retained past its callback, or one from a
 * transaction TypeGraph never opened a callback for, answers `undefined`. A
 * `measure` scope is its callback's context. An evolved callback answers its
 * temporary evolved view, not `store`: that view's graph and schema version
 * are the ones the transaction writes against.
 *
 * One owner, so every consumer that accepts a caller's transaction — merge
 * apply, provenance's commit-time assert — refuses the same contexts.
 */
export function activeTransactionStore<TStore extends object>(
  transaction: TransactionRuntimePort,
  store: TStore,
): TStore | undefined {
  const scopeRuntime = transaction[TRANSACTION_RUNTIME];
  if (scopeRuntime === undefined) return undefined;
  const runtime = callbackRuntimeOf(scopeRuntime);
  if (!activeTransactionContexts.has(runtime)) return undefined;
  const ownerToken = storeRuntimeToken(storeRuntime(store));
  if (transactionStoreOwners.get(runtime) === ownerToken) return store;
  if (evolvedTransactionOriginalOwners.get(runtime) !== ownerToken) {
    return undefined;
  }
  return evolvedTransactionStores.get(runtime) as TStore | undefined;
}

/** Resolves the Store whose graph actually owns an active callback context. */
export function resolveEvolvedTransactionStore<TStore extends object>(
  transaction: TransactionRuntimePort,
  originalStore: TStore,
): TStore {
  const owner = activeTransactionStore(transaction, originalStore);
  if (owner === undefined) {
    throw new ConfigurationError(
      "The merge transaction must belong to an active callback of the target Store.",
      { capability: "mergeTransactionStore" },
    );
  }
  return owner;
}

/** The callback boundary owns the lifetime of every measurable context overlay. */
export async function runInTransactionContext<
  T,
  Context extends TransactionRuntimePort,
>(context: Context, fn: (context: Context) => Promise<T>): Promise<T> {
  const runtime = requireDefined(context[TRANSACTION_RUNTIME]);
  activeTransactionContexts.add(runtime);
  try {
    return await fn(context);
  } finally {
    activeTransactionContexts.delete(runtime);
  }
}

/**
 * Returns the transaction backend for privileged transaction-bound internals,
 * as the Store-facing type: a caller that issues statements on it obtains an
 * operation handle first.
 */
export function transactionBackend(
  transaction: TransactionRuntimePort,
): StoreTransactionBackend {
  return requireTransactionRuntime<InternalTransactionRuntime>(transaction)
    .backend;
}

/**
 * Soft-deletes one node under an explicit {@link NodeDeletePolicy} through
 * THIS transaction's own node-operation context — the buffered hook runner
 * and attempt number `#buildTransactionContext` already built for this
 * transaction's `nodes`/`edges`, not a freshly-minted immediate-hook context
 * scoped to the outer Store. Reaching the outer Store's own hook runner from
 * inside a caller-opened transaction would report `onOperationEnd` for a
 * delete the instant it runs even when the enclosing transaction later rolls
 * back, which is why this delete-behavior-carrying escape hatch is
 * transaction-scoped rather than Store-scoped: the public collection
 * `delete(id, { expect })` takes no policy by design (a merge-only flag does
 * not belong on it, the `bulkInsert` precedent), so a caller that needs a
 * non-default policy — today, merge apply — reaches this internal port
 * instead.
 */
export function transactionDeleteNodeWithPolicy(
  transaction: TransactionRuntimePort,
  work: Readonly<{ kind: string; id: string }>,
  policy?: NodeDeletePolicy,
): Promise<void> {
  return requireTransactionRuntime<InternalTransactionRuntime>(
    transaction,
  ).deleteNodeWithPolicy(work, policy);
}

/**
 * Revives one soft-deleted node with its stored props through THIS
 * transaction's own node-operation context — the in-frame revive owner
 * (`executeNodeRevive`), so the revival re-takes its uniqueness claims,
 * re-syncs its projections and re-enters identity as a restore exactly as the
 * write path owes, under the transaction's buffered hook runner. The inverse
 * of a soft delete through {@link transactionDeleteNodeWithPolicy}; today's
 * caller is provenance's currency reopen.
 */
export function transactionReviveNode(
  transaction: TransactionRuntimePort,
  work: Readonly<{ kind: string; id: string }>,
): Promise<void> {
  return requireTransactionRuntime<InternalTransactionRuntime>(
    transaction,
  ).reviveNode(work);
}

/**
 * Hard-deletes nodes of several kinds as one judged write through THIS
 * transaction's own node-operation context (`executeNodeHardDeleteGroups`).
 * The public collections delete one kind per call, so a later kind's refusal
 * would follow an earlier kind's writes. Today's caller is `Store.erase`.
 */
export function transactionHardDeleteNodes(
  transaction: TransactionRuntimePort,
  groups: readonly NodeHardDeleteGroup[],
  beforeWrites: (
    nodes: readonly Readonly<{ kind: string; id: string }>[],
  ) => Promise<void>,
): Promise<void> {
  return requireTransactionRuntime<InternalTransactionRuntime>(
    transaction,
  ).hardDeleteNodes(groups, beforeWrites);
}

/**
 * THIS transaction's write fences — the schema-version fence, then the
 * per-graph write lock — taken without writing through THIS transaction's own
 * node-operation context, so the acquisition is the managed write path's and
 * not a second spelling of its order. In two steps: a read-only transaction
 * is refused here, synchronously, before any statement and before the caller
 * enters anything, naming `refusal.operation` (by every runtime this release
 * builds; a runtime without `refuseReadOnlyWriteFences` refuses when the
 * fences are taken); the returned function takes
 * the fences, so a caller can take them inside a call it enters afterwards.
 * Today's callers are provenance's retraction transitions and its
 * commit-time assert, which read under those fences before, or without, a
 * write of their own.
 */
export function transactionWriteFences(
  transaction: TransactionRuntimePort,
  refusal: Readonly<{ operation: string; suggestion: string }>,
): () => Promise<void> {
  const runtime =
    requireTransactionRuntime<InternalTransactionRuntime>(transaction);
  runtime.refuseReadOnlyWriteFences?.(refusal);
  return () => runtime.acquireWriteFences(refusal);
}

/**
 * Passes THIS transaction's write gate ({@link TransactionRuntimePort}'s
 * `assertWritable`) for a write that bypasses its collections, before any
 * statement: refuses a read-only transaction, naming `operation`.
 */
export function transactionAssertWritable(
  transaction: TransactionRuntimePort,
  operation: string,
): void {
  requireTransactionRuntime<InternalTransactionRuntime>(
    transaction,
  ).assertWritable(operation);
}

/**
 * Takes the fences a multi-statement read on THIS transaction needs, without
 * writing: {@link transactionWriteFences}'s schema-version fence and
 * per-graph write lock in a transaction that can write, or the per-graph write
 * lock alone in one opened with `accessMode: "read_only"`. The transaction's
 * own read-only flag decides. In a transaction that can write, a session that
 * cannot prove its reads observe every earlier holder of the graph lock is
 * refused, naming `operation`. Today's caller is provenance's `holding(tx)`.
 */
export function transactionAcquireReadFences(
  transaction: TransactionRuntimePort,
  operation: string,
): Promise<void> {
  return requireTransactionRuntime<InternalTransactionRuntime>(
    transaction,
  ).acquireReadFences(operation);
}
