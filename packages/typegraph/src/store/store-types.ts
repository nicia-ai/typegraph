import { type RecordedTimeOwnership } from "../backend/capabilities/recorded-time-ownership";
import {
  type AdapterBackend,
  type BackendCapabilities,
  type ContributionDiagnostic,
  type ContributionProbeResult,
  type ContributionRebuildResult,
  type ContributionRebuildScope,
  type ContributionRepairResult,
  type EngineRevision,
  type GraphBackend,
  type LineageDelta,
  type TransactionOptions,
} from "../backend/types";

export type StoreSchemaMetadata = Readonly<{
  schemaVersion: number | undefined;
  schemaHash: string | undefined;
}>;
import { type GraphAllocationOwner } from "../core/allocation-owner";
import {
  type EdgeKinds,
  type GraphDef,
  type GraphIdentityConfig,
  type NodeKinds,
} from "../core/define-graph";
import { type KindSchema } from "../core/kind-schema";
import {
  type RuntimeEdgeKind,
  type RuntimeNodeKind,
} from "../core/runtime-kind";
import { type RecordedInstant } from "../core/temporal";
import {
  type ExtensionEdgeDef,
  type ExtensionEdgeProperties,
  type ExtensionNodeDef,
  type ExtensionObjectSchema,
  type GraphExtension,
} from "../graph-extension/extension-types";
import type { IdentityFacade, IdentityReadFacade } from "../identity/types";
import {
  type BatchableQuery,
  type BatchResults,
  type CompiledOneStatementRead,
  type InitialQueryBuilder,
  type OneStatementBatchReads,
  type OneStatementBatchResults,
} from "../query/builder";
import type { BatchOnceOptions } from "../query/builder/one-statement-batch";
import { type SqlSchema } from "../query/compiler/schema";
import { type KindRegistry } from "../registry";
import { type EvolutionPlan } from "../schema/evolution-plan";
import { type SchemaDiff } from "../schema/migration";
import {
  type GraphAlgorithms,
  type ResolvedGraphAlgorithms,
} from "./algorithms";
import { type ConstraintFenceViolation } from "./claims/verify";
import {
  type EvolvedTransactionOptions,
  type EvolvedTransactionOutcome,
  type PlanEvolutionOptions,
  type RefreshSchemaOptions,
} from "./evolution";
import { type SchemaIntrospection } from "./introspect";
import {
  type MaterializeIndexesOptions,
  type MaterializeIndexesResult,
  type MaterializeSystemIndexesOptions,
} from "./materialize-indexes";
import {
  type MaterializeRemovalsOptions,
  type MaterializeRemovalsResult,
} from "./materialize-removals";
import { type NeighborReadOptions, type NeighborResult } from "./neighbors";
import {
  type PruneRecordedInstantsOptions,
  type PruneRecordedInstantsResult,
} from "./recorded-anchor-log";
import type { STORE_RUNTIME } from "./runtime-port";
import { type StoreRuntimeHandle } from "./runtime-port";
import type { StoreSearch } from "./search-facade";
import {
  type StoreDescription,
  type StoreValidationPage,
  type ValidateStoreOptions,
} from "./store-analysis";
import type { RecordedStoreView, StoreView } from "./store-view";
import { type StoreViewCoordinate } from "./store-view";
import {
  type SubgraphCompositionSelection,
  type SubgraphOptions,
  type SubgraphProject,
  type SubgraphProjectFor,
  type SubgraphResult,
  type SubgraphResultEdgeKinds,
} from "./subgraph";
import type { Node } from "./types";
import {
  type AdapterTransactionContext,
  type BulkFindEdgesFromParams,
  type BulkFindEdgesFromResult,
  type BulkFindEdgesToParams,
  type BulkFindEdgesToResult,
  type BulkFindRuntimeEdgesFromParams,
  type BulkFindRuntimeEdgesFromResult,
  type DynamicEdgeCollection,
  type DynamicNodeCollection,
  type EdgeBulkFindEndpointOptions,
  type GraphEdgeCollections,
  type GraphNodeCollections,
  type GraphNodeReferenceInput,
  type MeasurableAdapterTransactionContext,
  type MeasurableTransactionContext,
  type NodeReferenceLookup,
  type RuntimeEdgeCollection,
  type RuntimeNodeCollection,
  type StoreRef,
  type TransactionContext,
  type TransactionOutcome,
  type WorkingCopyOptions,
} from "./types";

/**
 * The identity surface a store carries, present only when the graph declared
 * `identity: { ... }`. Conditional *presence* (not a `never`-typed property) is
 * the encoding used everywhere identity is exposed — `tx.identity` and the
 * read-only views included — so an identity-disabled graph simply has no
 * `identity` member to reach for.
 */
export type StoreIdentityAccess<G extends GraphDef> =
  G["identity"] extends GraphIdentityConfig ?
    Readonly<{ identity: IdentityFacade<G> }>
  : Readonly<Record<never, never>>;

/** The same conditional presence for the read-only pinned views. */
export type ViewIdentityAccess<G extends GraphDef> =
  G["identity"] extends GraphIdentityConfig ?
    Readonly<{ identity: IdentityReadFacade<G> }>
  : Readonly<Record<never, never>>;

export type NodeCollectionLookup = <const K extends string>(
  kind: K,
) => DynamicNodeCollection<K> | undefined;

export interface RequiredNodeCollectionLookup {
  <T extends RuntimeNodeKind>(token: T): RuntimeNodeCollection<T>;
  <const K extends string>(kind: K): DynamicNodeCollection<K>;
}

export interface EdgeCollectionLookup<G extends GraphDef = GraphDef> {
  <K extends EdgeKinds<G>>(
    kind: K,
  ): DynamicEdgeCollection<G["edges"][K]["type"]> | undefined;
  (kind: string): DynamicEdgeCollection | undefined;
}

export interface RequiredEdgeCollectionLookup<G extends GraphDef = GraphDef> {
  <T extends RuntimeEdgeKind>(token: T): RuntimeEdgeCollection<T>;
  <K extends EdgeKinds<G>>(
    kind: K,
  ): DynamicEdgeCollection<G["edges"][K]["type"]>;
  (kind: string): DynamicEdgeCollection;
}

/**
 * Lookup for a node kind's Zod property schema.
 *
 * Known compile-time node kinds preserve their exact declared schema type
 * (for example `z.ZodObject<...>` with direct `.shape` access, or
 * `z.ZodReadonly<...>`). Dynamic `string` lookups widen to {@link KindSchema}
 * (`z.ZodObject | z.ZodReadonly<z.ZodObject>`); narrow with
 * `schema instanceof z.ZodReadonly ? schema.unwrap() : schema` before
 * reading `.shape`.
 */
export interface NodePropsSchemaLookup<G extends GraphDef = GraphDef> {
  <K extends NodeKinds<G>>(
    kind: K,
  ): G["nodes"][K]["type"]["schema"] | undefined;
  (kind: string): KindSchema | undefined;
}

/**
 * Required lookup for a node kind's Zod property schema.
 *
 * Known compile-time node kinds preserve their exact declared schema type.
 * Dynamic `string` lookups return {@link KindSchema}; narrow with
 * `schema instanceof z.ZodReadonly ? schema.unwrap() : schema` before
 * reading `.shape`.
 */
export interface RequiredNodePropsSchemaLookup<G extends GraphDef = GraphDef> {
  <K extends NodeKinds<G>>(kind: K): G["nodes"][K]["type"]["schema"];
  (kind: string): KindSchema;
}

/**
 * Lookup for an edge kind's Zod property schema.
 *
 * Known compile-time edge kinds preserve their exact declared schema type.
 * Dynamic `string` lookups return {@link KindSchema}; narrow with
 * `schema instanceof z.ZodReadonly ? schema.unwrap() : schema` before
 * reading `.shape`.
 */
export interface EdgePropsSchemaLookup<G extends GraphDef = GraphDef> {
  <K extends EdgeKinds<G>>(
    kind: K,
  ): G["edges"][K]["type"]["schema"] | undefined;
  (kind: string): KindSchema | undefined;
}

/**
 * Required lookup for an edge kind's Zod property schema.
 *
 * Known compile-time edge kinds preserve their exact declared schema type.
 * Dynamic `string` lookups return {@link KindSchema}; narrow with
 * `schema instanceof z.ZodReadonly ? schema.unwrap() : schema` before
 * reading `.shape`.
 */
export interface RequiredEdgePropsSchemaLookup<G extends GraphDef = GraphDef> {
  <K extends EdgeKinds<G>>(kind: K): G["edges"][K]["type"]["schema"];
  (kind: string): KindSchema;
}

export type CheckedReadScopeBoundary<G extends GraphDef> = Readonly<{
  query?: () => InitialQueryBuilder<G, "open">;
}>;

/** Read scope whose fluent-query executions all verify one schema version. */
export type CheckedReadScope<G extends GraphDef> = CheckedReadScopeBoundary<G> &
  Required<Pick<CheckedReadScopeBoundary<G>, "query">>;

export type StoreCore<
  G extends GraphDef,
  Algorithms extends GraphAlgorithms<G> = GraphAlgorithms<G>,
> = Readonly<{
  [STORE_RUNTIME]: StoreRuntimeHandle<G>;
  graph: G;
  graphId: string;
  capabilities: BackendCapabilities;
  registry: KindRegistry;
  historyEnabled: boolean;
  revisionTrackingEnabled: boolean;
  revisionJournalEnabled?: boolean;
  revisionSchema: SqlSchema;
  recordedReadBound: boolean;
  recordedTimeOwnership: RecordedTimeOwnership;
  workingCopyOptions: WorkingCopyOptions;
  nodes: GraphNodeCollections<G>;
  edges: GraphEdgeCollections<G>;
  algorithms: Algorithms;
  search: StoreSearch<G>;
  runtimeNodeKind: <const K extends string, const D extends ExtensionNodeDef>(
    kind: K,
    definition: D,
  ) => RuntimeNodeKind<K, ExtensionObjectSchema<D["properties"]>>;
  runtimeEdgeKind: <const K extends string, const D extends ExtensionEdgeDef>(
    kind: K,
    definition: D,
  ) => RuntimeEdgeKind<K, ExtensionObjectSchema<ExtensionEdgeProperties<D>>>;
  getNodeCollection: NodeCollectionLookup;
  getNodeCollectionOrThrow: RequiredNodeCollectionLookup;
  getNodeByRef: NodeReferenceLookup<G>;
  getEdgeCollection: EdgeCollectionLookup<G>;
  getEdgeCollectionOrThrow: RequiredEdgeCollectionLookup<G>;
  getNodePropsSchema: NodePropsSchemaLookup<G>;
  getNodePropsSchemaOrThrow: RequiredNodePropsSchemaLookup<G>;
  getEdgePropsSchema: EdgePropsSchemaLookup<G>;
  getEdgePropsSchemaOrThrow: RequiredEdgePropsSchemaLookup<G>;
  introspect: () => SchemaIntrospection;
  /** Describe the schema and current population with bounded aggregate statements. */
  describe: () => Promise<StoreDescription>;
  /** Page declared-schema violations without treating undeclared fields as invalid. */
  validateStore: (
    options: ValidateStoreOptions,
  ) => Promise<StoreValidationPage>;
  schemaChanges: () => Promise<SchemaDiff | undefined>;
  requiresMigration: () => Promise<boolean>;
  query: () => InitialQueryBuilder<G, "open">;
  withCheckedReads?: <T>(
    expectedSchemaVersion: number | undefined,
    fn: (reads: CheckedReadScope<G>) => Promise<T>,
  ) => Promise<T>;
  asOf: (asOf: string) => StoreView<G>;
  asOfRecorded: (recordedAsOf: RecordedInstant) => RecordedStoreView<G>;
  recordedNow: () => Promise<RecordedInstant | undefined>;
  /** Native write allocation, independent of external historical reads. */
  allocationOwner?: () => Promise<GraphAllocationOwner>;
  recordedReadOwner?: () => Promise<GraphAllocationOwner>;
  rotateAllocationOwner?: (
    expectedOwner: GraphAllocationOwner,
  ) => Promise<GraphAllocationOwner>;
  resolveRecordedInstant?: (
    wallTime: string,
  ) => Promise<RecordedInstant | undefined>;
  revisionNow: () => Promise<RecordedInstant | undefined>;
  view: (coordinate: StoreViewCoordinate) => StoreView<G>;
  snapshot: () => StoreView<G>;
  batch: <
    const Queries extends readonly [
      BatchableQuery<unknown>,
      BatchableQuery<unknown>,
      ...BatchableQuery<unknown>[],
    ],
  >(
    ...queries: Queries
  ) => Promise<BatchResults<Queries>>;
  batchOnce?: <const Queries extends OneStatementBatchReads>(
    build: (read: BatchReadBuilder<G>) => Queries,
    options?: BatchOnceOptions,
  ) => Promise<OneStatementBatchResults<Queries>>;
  neighbors?: <const K extends EdgeKinds<G>>(
    source: GraphNodeReferenceInput<G>,
    options: NeighborReadOptions<G, K>,
  ) => Promise<readonly NeighborResult<G, K>[]>;
  countNeighbors?: <const K extends EdgeKinds<G>>(
    source: GraphNodeReferenceInput<G>,
    options: Omit<NeighborReadOptions<G, K>, "limit" | "orderBy">,
  ) => Promise<number>;
  bulkFindEdgesFrom: <const K extends EdgeKinds<G>>(
    params: BulkFindEdgesFromParams<G, K>,
    options?: EdgeBulkFindEndpointOptions,
  ) => Promise<readonly BulkFindEdgesFromResult<G, K>[]>;
  bulkFindEdgesTo: <const K extends EdgeKinds<G>>(
    params: BulkFindEdgesToParams<G, K>,
    options?: EdgeBulkFindEndpointOptions,
  ) => Promise<readonly BulkFindEdgesToResult<G, K>[]>;
  bulkFindRuntimeEdgesFrom: <
    NT extends RuntimeNodeKind,
    ET extends RuntimeEdgeKind,
  >(
    params: BulkFindRuntimeEdgesFromParams<NT, ET>,
    options?: EdgeBulkFindEndpointOptions,
  ) => Promise<readonly BulkFindRuntimeEdgesFromResult<NT, ET>[]>;
  subgraph: <
    const EK extends EdgeKinds<G>,
    const NK extends NodeKinds<G> = NodeKinds<G>,
    const P extends SubgraphProjectFor<G, NK, EK, C> | undefined = undefined,
    const C extends SubgraphCompositionSelection | undefined = undefined,
  >(
    root: GraphNodeReferenceInput<G>,
    options: SubgraphOptions<G, EK, NK, P, C>,
  ) => Promise<SubgraphResult<G, NK, SubgraphResultEdgeKinds<G, EK, C>, P>>;
  /** Explicit allocation-log retention; concrete Stores always provide it. */
  pruneRecordedInstants?: (
    before: string,
    options?: PruneRecordedInstantsOptions,
  ) => Promise<PruneRecordedInstantsResult>;
  clear: (
    options?: Readonly<{ preserveContributionMaterializations?: boolean }>,
  ) => Promise<void>;
  refreshStatistics: () => Promise<void>;
  materializeIndexes: (
    options?: MaterializeIndexesOptions,
  ) => Promise<MaterializeIndexesResult>;
  materializeSystemIndexes: (
    options?: MaterializeSystemIndexesOptions,
  ) => Promise<MaterializeIndexesResult>;
  reembedVectorField: (
    kind: string,
    fieldPath: string,
    options?: ReembedVectorFieldOptions,
  ) => Promise<ReembedVectorFieldResult>;
  verifyContributions: () => Promise<readonly ContributionDiagnostic[]>;
  verifyConstraintFences: () => Promise<readonly ConstraintFenceViolation[]>;
  repairContributions: () => Promise<ContributionRepairResult>;
  probeContributions: () => Promise<ContributionProbeResult>;
  rebuildContribution: (
    scope: ContributionRebuildScope,
    options?: RebuildContributionOptions,
  ) => Promise<ContributionRebuildResult>;
  materializeRemovals: (
    options?: MaterializeRemovalsOptions,
  ) => Promise<MaterializeRemovalsResult>;
  close: () => Promise<void>;
}> &
  StoreIdentityAccess<G>;

/**
 * Options for {@link Store.transaction} and {@link Store.transactionWithReceipt}.
 * `retry` is TypeGraph's own option: it is read here and never forwarded to
 * the backend, which only ever sees the {@link TransactionOptions} fields.
 *
 * Without `retry`, the callback runs once; a transaction conflict the backend
 * reports (a serialization failure or deadlock) surfaces as
 * `TransactionConflictError` with `attempts: 1` instead of the raw driver
 * error. With `retry`, such a conflict re-runs the WHOLE callback from the
 * top — up to `attempts` times total — so the callback must tolerate being
 * invoked more than once: await all of its own work before returning, read
 * and write only values it creates fresh on each call (never something a
 * previous, rolled-back try left in memory), and perform no effect outside
 * its own transaction. Every hook the callback's operations fire carries the
 * 1-based attempt number that produced it; a rolled-back attempt's completed
 * operations report no `onOperationEnd` and no `onError` of their own —
 * only the attempt that actually commits (or the last one, once `attempts`
 * is exhausted) is reported.
 */
export type StoreTransactionOptions = TransactionOptions &
  Readonly<{
    /**
     * Opts the callback into replay on a transaction conflict. The total
     * number of tries, including the first. Exhausting it throws
     * `TransactionConflictError`.
     */
    retry?: Readonly<{ attempts: number }>;
  }>;

export type StoreTransactions<G extends GraphDef> = Readonly<{
  transaction: <T>(
    fn: (tx: TransactionContext<G>) => Promise<T>,
    options?: StoreTransactionOptions,
  ) => Promise<T>;
  transactionWithReceipt: <T>(
    fn: (tx: MeasurableTransactionContext<G>) => Promise<T>,
    options?: StoreTransactionOptions,
  ) => Promise<TransactionOutcome<T>>;
}>;

/** Builds cold reads that {@link Store.batchOnce} can compose in one statement. */
export type BatchReadBuilder<G extends GraphDef> = Readonly<{
  neighbors: <const K extends EdgeKinds<G>>(
    source: GraphNodeReferenceInput<G>,
    options: NeighborReadOptions<G, K>,
  ) => CompiledOneStatementRead<readonly NeighborResult<G, K>[]>;
  countNeighbors: <const K extends EdgeKinds<G>>(
    source: GraphNodeReferenceInput<G>,
    options: Omit<NeighborReadOptions<G, K>, "limit" | "orderBy">,
  ) => CompiledOneStatementRead<number>;
  subgraph: <
    const EK extends EdgeKinds<G>,
    const NK extends NodeKinds<G> = NodeKinds<G>,
    const P extends SubgraphProject<G, NK, EK> | undefined = undefined,
  >(
    root: GraphNodeReferenceInput<G>,
    options: SubgraphOptions<G, EK, NK, P>,
  ) => CompiledOneStatementRead<SubgraphResult<G, NK, EK, P>>;
}>;

export type TransactionReadMethods<G extends GraphDef> = Readonly<{
  query: () => InitialQueryBuilder<G, "open">;
  describe: () => Promise<StoreDescription>;
  validateStore: (
    options: ValidateStoreOptions,
  ) => Promise<StoreValidationPage>;
  batchOnce: <const Queries extends OneStatementBatchReads>(
    build: (read: BatchReadBuilder<G>) => Queries,
    options?: BatchOnceOptions,
  ) => Promise<OneStatementBatchResults<Queries>>;
  neighbors: <const K extends EdgeKinds<G>>(
    source: GraphNodeReferenceInput<G>,
    options: NeighborReadOptions<G, K>,
  ) => Promise<readonly NeighborResult<G, K>[]>;
  countNeighbors: <const K extends EdgeKinds<G>>(
    source: GraphNodeReferenceInput<G>,
    options: Omit<NeighborReadOptions<G, K>, "limit" | "orderBy">,
  ) => Promise<number>;
  subgraph: <
    const EK extends EdgeKinds<G>,
    const NK extends NodeKinds<G> = NodeKinds<G>,
    const P extends SubgraphProjectFor<G, NK, EK, C> | undefined = undefined,
    const C extends SubgraphCompositionSelection | undefined = undefined,
  >(
    root: GraphNodeReferenceInput<G>,
    options: SubgraphOptions<G, EK, NK, P, C>,
  ) => Promise<SubgraphResult<G, NK, SubgraphResultEdgeKinds<G, EK, C>, P>>;
}>;

export type AddedStoreReadsBoundary<G extends GraphDef> = Readonly<{
  allocationOwner?: () => Promise<GraphAllocationOwner>;
  recordedReadOwner?: () => Promise<GraphAllocationOwner>;
  resolveRecordedInstant?: (
    wallTime: string,
  ) => Promise<RecordedInstant | undefined>;
  withCheckedReads?: <T>(
    expectedSchemaVersion: number | undefined,
    fn: (reads: CheckedReadScope<G>) => Promise<T>,
  ) => Promise<T>;
  batchOnce?: <const Queries extends OneStatementBatchReads>(
    build: (read: BatchReadBuilder<G>) => Queries,
    options?: BatchOnceOptions,
  ) => Promise<OneStatementBatchResults<Queries>>;
  neighbors?: <const K extends EdgeKinds<G>>(
    source: GraphNodeReferenceInput<G>,
    options: NeighborReadOptions<G, K>,
  ) => Promise<readonly NeighborResult<G, K>[]>;
  countNeighbors?: <const K extends EdgeKinds<G>>(
    source: GraphNodeReferenceInput<G>,
    options: Omit<NeighborReadOptions<G, K>, "limit" | "orderBy">,
  ) => Promise<number>;
  lineageRevisionNow?: () => Promise<EngineRevision | undefined>;
  /** Return changed node and edge keys since a lineage revision, or `unbounded` when complete keys are unavailable. */
  changesSince?: (revision: EngineRevision) => Promise<LineageDelta>;
}>;

export type AddedStoreReadKey = keyof AddedStoreReadsBoundary<GraphDef>;

export type AddedStoreReads<G extends GraphDef> = AddedStoreReadsBoundary<G> &
  Required<Pick<AddedStoreReadsBoundary<G>, AddedStoreReadKey>>;

/** Lifecycle writes are required on concrete Stores, independently of the read boundary. */
export type ResolvedStoreCore<G extends GraphDef> = StoreCore<
  G,
  ResolvedGraphAlgorithms<G>
> &
  AddedStoreReads<G> &
  Required<Pick<StoreCore<GraphDef>, "pruneRecordedInstants">> &
  Readonly<{
    rotateAllocationOwner: (
      expectedOwner: GraphAllocationOwner,
    ) => Promise<GraphAllocationOwner>;
  }>;

/** Schema planning, reconciliation, and lifecycle operations shared by Stores. */
export interface StoreEvolution<
  G extends GraphDef,
  TStore extends StoreCore<G>,
> {
  /**
   * Prepares an immutable plan without acquiring a schema write fence.
   * The default source reads the active schema; cached planning reuses this Store's snapshot.
   * Apply the module-issued token through a compatible AdapterStore's withEvolvedTransaction().
   */
  readonly planEvolution: (
    extension: GraphExtension,
    options?: PlanEvolutionOptions,
  ) => Promise<EvolutionPlan>;
  /**
   * Reconciles this Store with committed schema metadata without writes or provisioning.
   * Call after outer commit. A cache matching minVersion skips SQL; otherwise a read
   * accepts that version or newer. Updates ref when supplied and returns the reconciled Store.
   */
  readonly refreshSchema: <TRefStore extends StoreCore<G> = TStore>(
    options?: RefreshSchemaOptions<
      TStore extends TRefStore ? TRefStore : never
    >,
  ) => Promise<TStore>;

  /** Commits an extension in a TypeGraph-owned transaction and returns the evolved Store. */
  readonly evolve: <TRefStore extends StoreCore<G> = TStore>(
    extension: GraphExtension,
    options?: Readonly<{
      ref?: TStore extends TRefStore ? StoreRef<TRefStore> : never;
      eager?: MaterializeIndexesOptions;
    }>,
  ) => Promise<TStore>;
  /** Marks kinds deprecated for introspection without restricting reads or writes; returns the updated Store. */
  readonly deprecateKinds: <TRefStore extends StoreCore<G> = TStore>(
    names: readonly string[],
    options?: Readonly<{
      ref?: TStore extends TRefStore ? StoreRef<TRefStore> : never;
    }>,
  ) => Promise<TStore>;
  /** Clears kind deprecation markers and returns the updated Store. */
  readonly undeprecateKinds: <TRefStore extends StoreCore<G> = TStore>(
    names: readonly string[],
    options?: Readonly<{
      ref?: TStore extends TRefStore ? StoreRef<TRefStore> : never;
    }>,
  ) => Promise<TStore>;
  /** Removes runtime kinds from the schema, queues physical cleanup, and returns the updated Store. */
  readonly removeKinds: <TRefStore extends StoreCore<G> = TStore>(
    names: readonly string[],
    options?: Readonly<{
      ref?: TStore extends TRefStore ? StoreRef<TRefStore> : never;
      eager?: MaterializeRemovalsOptions;
    }>,
  ) => Promise<TStore>;
}

export function syncStoreReplacementRef<
  G extends GraphDef,
  TRefStore extends StoreCore<G>,
>(ref: StoreRef<TRefStore> | undefined, replacement: StoreCore<G>): void {
  if (ref === undefined) return;
  // StoreEvolution admits only refs whose value is a supertype of the returned
  // Store flavor. Runtime implementations use one broader class for every
  // overload, so the compiler cannot recover that public conditional here.
  ref.current = replacement as unknown as TRefStore;
}

/**
 * The default TypeGraph Store contract. It contains the complete graph API and
 * graph-owned transactions while keeping adapter-native handles, backend
 * internals, and caller-owned transaction adoption out of the public surface.
 */
export type Store<G extends GraphDef> = ResolvedStoreCore<G> &
  StoreTransactions<G> &
  StoreEvolution<G, Store<G>>;

/**
 * An opaque, in-memory snapshot of a store's reconciled schema: the merged
 * compile-time + runtime-committed graph plus the committed schema version and
 * hash it reflects. Produced by {@link AdapterStore.reconciledSchema} after a
 * verified open, cached once per isolate/process, and handed to
 * {@link createAdapterStore} via `{ reconciled }` (or used implicitly by
 * {@link AdapterStore.withBackend}) to build request-scoped stores against
 * fresh connections with **zero** database round-trips. Reads and writes are
 * validated against the reconciled graph, so runtime-committed kinds seen at
 * the reconcile are honored without re-querying.
 *
 * Treat it as opaque and immutable — do not construct or mutate it. Its
 * `version` is the value to compare against {@link getCommittedSchemaVersion}
 * to detect a schema commit from another process and refresh the snapshot.
 */
export type ReconciledSchema<G extends GraphDef> = Readonly<{
  graph: G;
  version: number | undefined;
  hash: string | undefined;
}>;

/** Construction option carrying a cached {@link ReconciledSchema}. */
export type ReconciledOption<G extends GraphDef> = Readonly<{
  reconciled?: ReconciledSchema<G>;
}>;

/**
 * The reconciliation surface shared by every adapter store flavor: read the
 * cached {@link ReconciledSchema} and rebind to a fresh connection with no
 * verify round-trip. `Self` is the receiver's own surface so `withBackend`
 * preserves the store flavor (live / history / recorded-read).
 *
 * Declared as an `interface` (not a `type`): the surface aliases intersect it
 * with `Self` bound to themselves, which a `type` alias rejects as a circular
 * self-reference (TS2456) but an interface resolves lazily — the same idiom as
 * {@link StoreEvolution}.
 */
export interface AdapterStoreReconciliation<
  G extends GraphDef,
  TNativeTransaction,
  Self,
> {
  /**
   * An opaque snapshot of this store's reconciled schema. Cache it after a
   * verified open and pass it to {@link createAdapterStore} `{ reconciled }`
   * to build per-request stores with zero database round-trips.
   */
  readonly reconciledSchema: ReconciledSchema<G>;
  /**
   * Build an equivalent store bound to a fresh backend/connection, reusing
   * this store's already-reconciled schema — no verify round-trip. The
   * per-request primitive for serverless deployments that open a new
   * connection per request; the returned store validates writes against the
   * same reconciled graph as the receiver.
   */
  readonly withBackend: (backend: AdapterBackend<TNativeTransaction>) => Self;
}

/**
 * A Store with explicit adapter interoperability. Adapter entrypoints return
 * this surface so native transaction handles remain precisely typed without
 * leaking into the default Store contract.
 */
export type AdapterStore<
  G extends GraphDef,
  TNativeTransaction,
> = ResolvedStoreCore<G> &
  StoreEvolution<G, AdapterStore<G, TNativeTransaction>> &
  AdapterStoreTransactions<G, TNativeTransaction> &
  AdapterStoreReconciliation<
    G,
    TNativeTransaction,
    AdapterStore<G, TNativeTransaction>
  > &
  Readonly<{ backend: GraphBackend }>;

export type AdapterStoreTransactions<
  G extends GraphDef,
  TNativeTransaction,
> = Readonly<{
  transaction: <T>(
    fn: (tx: AdapterTransactionContext<G, TNativeTransaction>) => Promise<T>,
    options?: StoreTransactionOptions,
  ) => Promise<T>;
  transactionWithReceipt: <T>(
    fn: (
      tx: MeasurableAdapterTransactionContext<G, TNativeTransaction>,
    ) => Promise<T>,
    options?: StoreTransactionOptions,
  ) => Promise<TransactionOutcome<T>>;
  withTransaction: (
    externalTransaction: TNativeTransaction,
  ) => AdapterTransactionContext<G, TNativeTransaction>;
  withEvolvedTransaction: <T>(
    externalTransaction: TNativeTransaction,
    plan: EvolutionPlan,
    fn: (
      tx: MeasurableAdapterTransactionContext<G, TNativeTransaction>,
    ) => Promise<T>,
    options?: EvolvedTransactionOptions,
  ) => Promise<EvolvedTransactionOutcome<T>>;
  withRecordedTransaction: <T>(
    externalTransaction: TNativeTransaction,
    fn: (
      tx: MeasurableAdapterTransactionContext<G, TNativeTransaction>,
    ) => Promise<T>,
  ) => Promise<TransactionOutcome<T>>;
}>;

/**
 * Optional embedder for {@link Store.reembedVectorField}. Receives a batch of
 * the kind's nodes and returns a map of `nodeId → new embedding vector` (omit
 * an id to leave that node without an embedding). Called once per page; the
 * page size is `batchSize`.
 */
export type ReembedFunction = (
  nodes: readonly Node[],
) =>
  | Promise<ReadonlyMap<string, readonly number[]>>
  | ReadonlyMap<string, readonly number[]>;

/** Options for {@link Store.reembedVectorField}. */
export type ReembedVectorFieldOptions = Readonly<{
  /**
   * When supplied, drives a batched re-embed loop after recreating storage:
   * pages the kind's nodes, calls `embed(batch)`, and upserts the returned
   * vectors. When omitted, storage is recreated empty and the caller
   * re-embeds via normal `update()` / `upsertEmbedding` writes.
   */
  embed?: ReembedFunction;
  /** Re-embed page size. Default 200. */
  batchSize?: number;
}>;

/** Result of {@link Store.reembedVectorField}. */
export type ReembedVectorFieldResult = Readonly<{
  /** Whether the per-field storage was dropped and recreated. */
  recreated: boolean;
  /** Number of nodes whose embedding was re-written (0 without `embed`). */
  reembedded: number;
}>;

/** Options for {@link Store.rebuildContribution}. */
export type RebuildContributionOptions = Readonly<{
  /**
   * Page size for the content reconstruction pass. Default 500.
   *
   * Every page runs inside the rebuild's single transaction, so this
   * trades statement count against per-statement size rather than
   * bounding how long the transaction is held — that is set by the graph.
   */
  pageSize?: number;
}>;
