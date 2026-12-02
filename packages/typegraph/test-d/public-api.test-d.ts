import {
  expectAssignable,
  expectError,
  expectNotAssignable,
  expectType,
} from "tsd";
import { z } from "zod";

import {
  type AdapterBackend,
  type BackendCapabilities,
  type ResolvedSqlTableNames,
  sql,
  type SqlTableNames,
  type TransactionReadBackend,
} from "../dist/backend";
import {
  type BatchableQuery,
  type DynamicNodeKind,
  type ExternalRecordedReadSource,
  recordedRelation,
  createSqlSchema,
  type SqlSchema,
} from "../dist/query-entry";
import type {
  BulkFindEdgesFromResult,
  DynamicEdgeCollection,
  DynamicNode,
  DynamicNodeCollection,
  DynamicNodeReference,
  EdgeBulkUpsertItem,
  GraphAlgorithms,
  InternalGraphAlgorithms,
  AdapterHistoryStore,
  AdapterHistoryTransactionContext,
  AdapterRecordedReadStore,
  AdapterStore,
  HistoryStore,
  HistoryStoreBackend,
  LiveStoreOptions,
  MeasurableAdapterHistoryTransactionContext,
  MeasurableHistoryTransactionContext,
  RecordedReadStore,
  ScopedMeasure,
  StoreRef,
  StoreViewStronglyConnectedComponentsOptions,
  StronglyConnectedComponentMembership,
  StronglyConnectedComponentsOptions,
  TransactionOutcome,
  TransactionReceipt,
} from "../dist/store-entry";
import {
  createAdapterStore,
  createAdapterStoreWithSchema,
  createStore,
  createStoreWithSchema,
  defineEdge,
  defineGraph,
  defineNode,
  type Edge,
  type EdgeId,
  type GraphBackend,
  type GraphEdgeForKinds,
  type GraphNodeForKinds,
  type NodeId,
  type NodeRef,
  type Store,
  type StoreOptions,
  type TransactionContext,
} from "..";
import {
  createVerifiedAdapterStore,
  createVerifiedStore,
  type SchemaValidationResult,
} from "../dist/schema";
import type { GraphExtension } from "../dist/graph-extension";
import {
  type IdentityAssertion,
  type IdentityAssertionResult,
  IdentityEndpointValidityError,
  type IdentityNode,
  type IdentityNodeRefInput,
  type IdentityNodeReference,
  type IdentityValidityWindow,
  IdentityValidityWindowError,
} from "../dist/identity-entry";
import {
  getEdgeKinds,
  getNodeKinds,
  type KindAnnotations,
  type RecordedInstant,
} from "../dist/core";
import {
  captureStoreOperationTarget,
  getStoreOperation,
  operateStore,
  type StoreOperationTarget,
  type StoreOperationRequest,
  type StoreOperationOutcome,
  type StoreOperationEvidence,
  type DurableOperationError,
  type Result,
} from "../dist/graph-merge";

const Person = defineNode("Person", {
  schema: z.object({
    email: z.string(),
    name: z.string(),
  }),
});

const Company = defineNode("Company", {
  schema: z.object({
    name: z.string(),
  }),
});

const Project = defineNode("Project", {
  schema: z.object({
    title: z.string(),
  }),
});

const worksAt = defineEdge("worksAt", {
  schema: z.object({
    role: z.string(),
  }),
});

const knows = defineEdge("knows");

const Incident = defineNode("Incident", {
  schema: z.object({
    title: z.string(),
  }),
  annotations: {
    ui: { titleField: "title" },
  },
});

const reportedBy = defineEdge("reportedBy", {
  annotations: {
    ui: { showInTimeline: true },
  },
});

const legacyTableNames = {
  nodes: "app_nodes",
  edges: "app_edges",
  fulltext: "app_fulltext",
  uniques: "app_uniques",
} satisfies SqlTableNames;
expectAssignable<SqlTableNames>(legacyTableNames);
const legacySchema = createSqlSchema(legacyTableNames);
expectType<SqlSchema>(legacySchema);
expectType<string>(legacySchema.tables.recordedNodes);
expectType<string>(legacySchema.tables.recordedEdges);
expectType<string>(legacySchema.tables.recordedClock);
expectAssignable<ResolvedSqlTableNames>(legacySchema.tables);
const customClaimTableNames = {
  ...legacyTableNames,
  edgeClaims: "app_edge_claims",
} satisfies SqlTableNames;
expectAssignable<SqlTableNames>(customClaimTableNames);
expectType<string>(createSqlSchema(customClaimTableNames).tables.edgeClaims);
const structurallyCompatibleSchema = {
  tables: legacySchema.tables,
  nodesTable: legacySchema.nodesTable,
  edgesTable: legacySchema.edgesTable,
  recordedNodesTable: legacySchema.recordedNodesTable,
  recordedEdgesTable: legacySchema.recordedEdgesTable,
  recordedClockTable: legacySchema.recordedClockTable,
  fulltextTable: legacySchema.fulltextTable,
};
expectNotAssignable<SqlSchema>(structurallyCompatibleSchema);
const spreadSchema = { ...legacySchema };
expectNotAssignable<SqlSchema>(spreadSchema);

// KindAnnotations rejects non-JSON values at the type level.
expectError(
  defineNode("BadBigInt", {
    schema: z.object({ name: z.string() }),
    annotations: { audit: { version: 1n } },
  }),
);
expectError(
  defineNode("BadFunction", {
    schema: z.object({ name: z.string() }),
    annotations: { onClick: () => undefined },
  }),
);
expectError(
  defineNode("BadSymbol", {
    schema: z.object({ name: z.string() }),
    annotations: { tag: Symbol("x") },
  }),
);
expectError(
  defineNode("BadUndefined", {
    schema: z.object({ name: z.string() }),
    annotations: { value: undefined },
  }),
);
expectError(
  defineNode("BadNested", {
    schema: z.object({ name: z.string() }),
    annotations: { audit: { handler: () => undefined } },
  }),
);
expectError(
  defineEdge("badEdgeBigInt", {
    annotations: { count: 99n },
  }),
);

const graph = defineGraph({
  id: "public_api_test_graph",
  nodes: {
    Person: {
      type: Person,
      unique: [
        {
          name: "email_unique",
          fields: ["email"],
          scope: "kind",
          collation: "binary",
        },
        {
          name: "name_unique",
          fields: ["name"],
          scope: "kind",
          collation: "binary",
        },
      ],
    },
    Company: { type: Company },
    Project: { type: Project },
  },
  edges: {
    worksAt: {
      type: worksAt,
      from: [Person],
      to: [Company],
    },
    knows: {
      type: knows,
      from: [Person],
      to: [Person],
    },
  },
  ontology: [],
});

const identityGraph = defineGraph({
  id: "public_api_identity_test_graph",
  nodes: {
    Person: { type: Person },
    Company: { type: Company },
  },
  edges: {},
  identity: { sameIdAcrossKinds: "fold" },
});

declare const identityStore: Store<typeof identityGraph>;
declare const identityPerson: Awaited<
  ReturnType<typeof identityStore.nodes.Person.create>
>;
const dynamicIdentityCollection =
  identityStore.getNodeCollectionOrThrow("RuntimeTag");
declare const dynamicIdentityNode: Awaited<
  ReturnType<typeof dynamicIdentityCollection.create>
>;
declare const dynamicIdentityReference: DynamicNodeReference<"RuntimeTag">;
declare const recordedInstant: RecordedInstant;

expectType<DynamicNodeCollection<"RuntimeTag">>(dynamicIdentityCollection);
expectType<DynamicNodeKind<"RuntimeTag">>(dynamicIdentityNode.kind);
expectAssignable<"RuntimeTag">(dynamicIdentityNode.kind);
expectAssignable<DynamicNode>(dynamicIdentityNode);
expectAssignable<DynamicNodeReference>(dynamicIdentityReference);
expectAssignable<IdentityNodeRefInput<typeof identityGraph>>(
  dynamicIdentityNode,
);
expectAssignable<IdentityNodeRefInput<typeof identityGraph>>(
  dynamicIdentityReference,
);
expectError(
  identityStore.identity.assertSame(identityPerson, {
    kind: "RuntimeTypo",
    id: "runtime-id",
  }),
);
expectError(
  identityStore.identity.assertSame(identityPerson, {
    kind: "RuntimeTypo",
    id: dynamicIdentityNode.id,
  }),
);
expectError(
  identityStore.identity.assertSame(identityPerson, {
    ...dynamicIdentityNode,
    kind: "RuntimeTypo",
  }),
);
expectError(
  identityStore.identity.assertSame(identityPerson, {
    ...dynamicIdentityReference,
    kind: "RuntimeTypo",
  }),
);
expectError(identityStore.identity.membersOf({ id: "missing-kind" }));
expectError(identityStore.identity.membersOf({ kind: "missing-id" }));

expectType<Promise<IdentityNodeReference<typeof identityGraph> | undefined>>(
  identityStore.identity.representativeOf(dynamicIdentityNode),
);
expectType<Promise<readonly IdentityNodeReference<typeof identityGraph>[]>>(
  identityStore.identity.membersOf(dynamicIdentityNode),
);
expectType<Promise<readonly IdentityNodeReference<typeof identityGraph>[]>>(
  identityStore.identity.membersOf(dynamicIdentityReference),
);
expectType<Promise<readonly IdentityNode<typeof identityGraph>[]>>(
  identityStore.identity.nodesOf(dynamicIdentityNode),
);
expectType<Promise<boolean>>(
  identityStore.identity.areSame(identityPerson, dynamicIdentityNode),
);
expectType<Promise<boolean>>(
  identityStore.identity.areDifferent(identityPerson, dynamicIdentityNode),
);
expectType<Promise<readonly IdentityAssertion<typeof identityGraph>[]>>(
  identityStore.identity.assertionsOf(dynamicIdentityNode),
);
expectType<Promise<IdentityAssertionResult<typeof identityGraph>>>(
  identityStore.identity.assertSame(identityPerson, dynamicIdentityNode),
);
expectType<Promise<IdentityAssertionResult<typeof identityGraph>>>(
  identityStore.identity.assertSame(identityPerson, dynamicIdentityReference),
);
expectType<Promise<IdentityAssertionResult<typeof identityGraph>>>(
  identityStore.identity.assertDifferent(identityPerson, dynamicIdentityNode),
);
expectAssignable<IdentityValidityWindow>({
  validFrom: "2020-01-01T00:00:00.000Z",
  validTo: "2021-01-01T00:00:00.000Z",
});
expectType<Promise<IdentityAssertionResult<typeof identityGraph>>>(
  identityStore.identity.assertSame(identityPerson, dynamicIdentityNode, {
    validFrom: "2020-01-01T00:00:00.000Z",
  }),
);
expectType<Promise<readonly IdentityAssertionResult<typeof identityGraph>[]>>(
  identityStore.identity.bulkAssertSame([
    {
      a: identityPerson,
      b: dynamicIdentityNode,
      validFrom: "2020-01-01T00:00:00.000Z",
      validTo: "2021-01-01T00:00:00.000Z",
    },
  ]),
);
expectAssignable<Error>(
  new IdentityValidityWindowError({
    reason: "inverted",
    validFrom: "2021-01-01T00:00:00.000Z",
    validTo: "2020-01-01T00:00:00.000Z",
    operationInstant: "2022-01-01T00:00:00.000Z",
  }),
);
expectAssignable<Error>(
  new IdentityEndpointValidityError({
    endpoint: { kind: "Person", id: "person" },
    assertionWindow: { validFrom: "2020-01-01T00:00:00.000Z" },
    endpointWindow: { validFrom: "2021-01-01T00:00:00.000Z" },
  }),
);
expectType<Promise<readonly IdentityAssertionResult<typeof identityGraph>[]>>(
  identityStore.identity.bulkAssertDifferent([
    { a: identityPerson, b: dynamicIdentityNode },
  ]),
);
expectType<Promise<IdentityAssertion<typeof identityGraph> | undefined>>(
  identityStore.identity.retractSameAssertion(
    identityPerson,
    dynamicIdentityNode,
  ),
);
expectType<Promise<IdentityAssertion<typeof identityGraph> | undefined>>(
  identityStore.identity.retractDifferentAssertion(
    identityPerson,
    dynamicIdentityNode,
  ),
);

expectType<Promise<IdentityNodeReference<typeof identityGraph> | undefined>>(
  identityStore.transaction((tx) =>
    tx.identity.representativeOf(dynamicIdentityNode),
  ),
);
expectType<DynamicNodeCollection<"RuntimeTag"> | undefined>(
  identityStore.getNodeCollection("RuntimeTag"),
);
expectType<Promise<void>>(
  identityStore.transaction(async (tx) => {
    const collection = tx.getNodeCollection("RuntimeTag");
    expectType<DynamicNodeCollection<"RuntimeTag"> | undefined>(collection);
    if (collection === undefined) return;
    const node = await collection.create({ label: "transactional" });
    await tx.identity.assertSame(identityPerson, node);
  }),
);
expectType<Promise<IdentityAssertionResult<typeof identityGraph>>>(
  identityStore.transaction((tx) =>
    tx.identity.assertSame(identityPerson, dynamicIdentityNode),
  ),
);
expectType<Promise<IdentityNodeReference<typeof identityGraph> | undefined>>(
  identityStore
    .asOf("2026-01-01T00:00:00.000Z")
    .identity.representativeOf(dynamicIdentityNode),
);
expectType<Promise<IdentityNodeReference<typeof identityGraph> | undefined>>(
  identityStore
    .asOfRecorded(recordedInstant)
    .identity.representativeOf(dynamicIdentityNode),
);
expectType<Promise<IdentityNodeReference<typeof identityGraph> | undefined>>(
  identityStore.snapshot().identity.representativeOf(dynamicIdentityNode),
);

declare const store: Store<typeof graph>;
const neighborSource = {
  kind: "Person",
  id: "person-1" as NodeId<typeof Person>,
} as const;
const oneStatementBatch = store.batchOnce((read) => {
  const neighbors = read.neighbors(neighborSource, {
    edges: ["knows"],
    orderBy: { by: "node", field: "name", direction: "desc" },
  });
  expectError(
    read.countNeighbors(neighborSource, { edges: ["knows"] }).execute(),
  );
  expectError(
    read.neighbors(neighborSource, {
      edges: ["knows"],
      orderBy: { by: "node", field: "missing" },
    }),
  );
  const subgraph = read.subgraph(neighborSource, {
    edges: ["knows", "worksAt"],
    edgeWindows: {
      knows: { direction: "both", limit: 1 },
      worksAt: { direction: "out", limit: 2 },
    },
  });
  return [neighbors, subgraph] as const;
});
expectType<Promise<number>>(
  oneStatementBatch.then(([neighbors]) => neighbors.length),
);

declare const transactionContext: TransactionContext<typeof graph>;
expectType<Promise<number>>(
  transactionContext
    .neighbors(neighborSource, { edges: ["knows"] })
    .then((neighbors) => neighbors.length),
);
expectType<Promise<number>>(
  transactionContext.countNeighbors(neighborSource, { edges: ["knows"] }),
);
expectType<Promise<number>>(
  transactionContext
    .subgraph(neighborSource, { edges: ["knows"] })
    .then((subgraph) => subgraph.nodes.length),
);
const transactionBatch = transactionContext.batchOnce((read) => [
  transactionContext
    .query()
    .from("Person", "person")
    .select((ctx) => ctx.person.name),
  read.countNeighbors(neighborSource, { edges: ["knows"] }),
]);
expectType<Promise<number>>(transactionBatch.then(([, count]) => count));
expectError(transactionContext.withCheckedReads);
expectError(store.neighborsQuery);
expectError(store.countNeighborsQuery);
expectError(store.subgraphQuery);
expectError(
  store.batchOnce(
    store
      .query()
      .from("Person", "p")
      .select((ctx) => ctx.p),
    store
      .query()
      .from("Company", "c")
      .select((ctx) => ctx.c),
  ),
);
declare const backend: GraphBackend;
type NativeTransaction = Readonly<{
  executeNative: (statement: string) => void;
}>;
type OtherNativeTransaction = Readonly<{
  executeOther: (statement: string) => void;
}>;
declare const adapterBackend: AdapterBackend<NativeTransaction>;
declare const nativeTransaction: NativeTransaction;
expectNotAssignable<AdapterBackend<OtherNativeTransaction>>(adapterBackend);
const portableStore = createStore(graph, backend);
expectType<Store<typeof graph>>(portableStore);

expectAssignable<GraphAlgorithms<typeof graph>>(
  {} as Omit<GraphAlgorithms<typeof graph>, "stronglyConnectedComponents">,
);
expectAssignable<InternalGraphAlgorithms<typeof graph>>(
  {} as Omit<
    InternalGraphAlgorithms<typeof graph>,
    "stronglyConnectedComponents"
  >,
);
const sccOptions: StronglyConnectedComponentsOptions<typeof graph> = {
  edges: ["knows"],
  nodeKinds: ["Person"],
  cyclesOnly: true,
  maxWorkingSetSize: 100,
  temporalMode: "includeEnded",
};
expectType<Promise<readonly StronglyConnectedComponentMembership[]>>(
  portableStore.algorithms.stronglyConnectedComponents(sccOptions),
);
expectError(
  portableStore.algorithms.stronglyConnectedComponents({ edges: ["missing"] }),
);
expectError(
  portableStore.algorithms.stronglyConnectedComponents({
    edges: ["knows"],
    nodeKinds: ["Missing"],
  }),
);
const sccView = portableStore.asOf("2025-01-01T00:00:00.000Z");
const sccViewOptions: StoreViewStronglyConnectedComponentsOptions<
  typeof graph
> = {
  edges: ["knows"],
  cyclesOnly: true,
};
expectType<Promise<readonly StronglyConnectedComponentMembership[]>>(
  sccView.algorithms.stronglyConnectedComponents(sccViewOptions),
);
expectType<Promise<readonly StronglyConnectedComponentMembership[]>>(
  sccView.stronglyConnectedComponents(sccViewOptions),
);
expectError(
  sccView.stronglyConnectedComponents({
    edges: ["knows"],
    temporalMode: "current",
  }),
);
expectType<BackendCapabilities>(portableStore.capabilities);
expectNotAssignable<AdapterStore<typeof graph, NativeTransaction>>(
  portableStore,
);
expectError(createAdapterStore(graph, backend));
const adapterStore = createAdapterStore(graph, adapterBackend);
expectAssignable<AdapterStore<typeof graph, NativeTransaction>>(adapterStore);
expectType<BackendCapabilities>(adapterStore.capabilities);
expectAssignable<Store<typeof graph>>(adapterStore);
expectNotAssignable<AdapterStore<typeof graph, OtherNativeTransaction>>(
  adapterStore,
);

declare const widenedStoreOptions: StoreOptions;
declare const widenedLiveStoreOptions: LiveStoreOptions;
declare const historyFlag: boolean;

const widenedPortableStore = createStore(graph, backend, widenedStoreOptions);
expectType<
  | Store<typeof graph>
  | HistoryStore<typeof graph>
  | RecordedReadStore<typeof graph>
>(widenedPortableStore);

const widenedAdapterStore = createAdapterStore(
  graph,
  adapterBackend,
  widenedStoreOptions,
);
expectType<
  | AdapterStore<typeof graph, NativeTransaction>
  | AdapterHistoryStore<typeof graph, NativeTransaction>
  | AdapterRecordedReadStore<typeof graph, NativeTransaction>
>(widenedAdapterStore);
expectError(widenedAdapterStore.withTransaction(nativeTransaction));

expectType<
  | AdapterStore<typeof graph, NativeTransaction>
  | AdapterRecordedReadStore<typeof graph, NativeTransaction>
>(createAdapterStore(graph, adapterBackend, widenedLiveStoreOptions));
expectType<
  | AdapterStore<typeof graph, NativeTransaction>
  | AdapterHistoryStore<typeof graph, NativeTransaction>
  | AdapterRecordedReadStore<typeof graph, NativeTransaction>
>(createAdapterStore(graph, adapterBackend, { history: historyFlag }));

expectType<
  Promise<
    [
      (
        | Store<typeof graph>
        | HistoryStore<typeof graph>
        | RecordedReadStore<typeof graph>
      ),
      SchemaValidationResult,
    ]
  >
>(createStoreWithSchema(graph, backend, widenedStoreOptions));
expectType<
  Promise<
    [
      (
        | AdapterStore<typeof graph, NativeTransaction>
        | AdapterHistoryStore<typeof graph, NativeTransaction>
        | AdapterRecordedReadStore<typeof graph, NativeTransaction>
      ),
      SchemaValidationResult,
    ]
  >
>(createAdapterStoreWithSchema(graph, adapterBackend, widenedStoreOptions));
expectType<
  Promise<
    [
      (
        | Store<typeof graph>
        | HistoryStore<typeof graph>
        | RecordedReadStore<typeof graph>
      ),
      SchemaValidationResult,
    ]
  >
>(createVerifiedStore(graph, backend, widenedStoreOptions));
expectType<
  Promise<
    [
      (
        | AdapterStore<typeof graph, NativeTransaction>
        | AdapterHistoryStore<typeof graph, NativeTransaction>
        | AdapterRecordedReadStore<typeof graph, NativeTransaction>
      ),
      SchemaValidationResult,
    ]
  >
>(createVerifiedAdapterStore(graph, adapterBackend, widenedStoreOptions));
declare const storeEvolutionExtension: GraphExtension;
const portableRef: StoreRef<Store<typeof graph>> = { current: portableStore };
const adapterRef: StoreRef<AdapterStore<typeof graph, NativeTransaction>> = {
  current: adapterStore,
};
expectType<Promise<Store<typeof graph>>>(
  portableStore.evolve(storeEvolutionExtension, { ref: portableRef }),
);
expectType<Promise<AdapterStore<typeof graph, NativeTransaction>>>(
  adapterStore.evolve(storeEvolutionExtension, { ref: adapterRef }),
);
expectError(portableStore.evolve(storeEvolutionExtension, { ref: adapterRef }));
expectNotAssignable<StoreRef<Store<typeof graph>>>(adapterRef);
expectNotAssignable<StoreRef<AdapterStore<typeof graph, NativeTransaction>>>(
  portableRef,
);
const multiKindQuery = store
  .query()
  .from(["Person", "Company"], "node")
  .whereNode("node", (node) => node.name.eq("shared"))
  .select((context) => context.node);
expectAssignable<
  Promise<
    readonly (
      | (Readonly<{ kind: "Person"; id: NodeId<typeof Person> }> &
          Readonly<{ email: string; name: string }>)
      | (Readonly<{ kind: "Company"; id: NodeId<typeof Company> }> &
          Readonly<{ name: string }>)
    )[]
  >
>(multiKindQuery.execute());
expectError(store.query().from([], "node"));
expectError(store.query().from(["Person", "Missing"], "node"));
declare const worksAtId: EdgeId<typeof worksAt>;
declare const worksAtEdge: Awaited<
  ReturnType<typeof store.edges.worksAt.create>
>;

// ============================================================
// Store history / recorded-read public surface
// ============================================================

const externalRecordedSource = recordedRelation({ schema: legacySchema });
expectType<ExternalRecordedReadSource>(externalRecordedSource);
expectNotAssignable<ExternalRecordedReadSource>({
  source: "external",
  schema: legacySchema,
});
expectError(recordedRelation({ schema: structurallyCompatibleSchema }));
expectError(
  recordedRelation({ schema: legacySchema, source: "typegraph-capture" }),
);
expectError(
  createStore(graph, backend, {
    schema: structurallyCompatibleSchema,
  }),
);
expectError(
  createStore(graph, backend, {
    recordedRead: { source: "external", schema: legacySchema },
  }),
);
expectError(
  createStore(graph, backend, {
    recordedRead: { source: "typegraph-capture", schema: legacySchema },
  }),
);
expectError(
  createStore(graph, backend, {
    history: true,
    recordedRead: { source: "typegraph-capture", schema: legacySchema },
  }),
);

const liveWithRecordedSource = createStore(graph, backend, {
  recordedRead: externalRecordedSource,
});
expectAssignable<RecordedReadStore<typeof graph>>(liveWithRecordedSource);
expectNotAssignable<AdapterRecordedReadStore<typeof graph, never>>(
  liveWithRecordedSource,
);
expectType<true>(liveWithRecordedSource.recordedReadBound);
const recordedReadRef: StoreRef<RecordedReadStore<typeof graph>> = {
  current: liveWithRecordedSource,
};
expectType<Promise<RecordedReadStore<typeof graph>>>(
  liveWithRecordedSource.undeprecateKinds([], { ref: recordedReadRef }),
);
const adapterRecordedReadStore = createAdapterStore(graph, adapterBackend, {
  recordedRead: externalRecordedSource,
});
expectAssignable<RecordedReadStore<typeof graph>>(adapterRecordedReadStore);
const adapterRecordedReadRef: StoreRef<
  AdapterRecordedReadStore<typeof graph, NativeTransaction>
> = { current: adapterRecordedReadStore };
expectType<Promise<AdapterRecordedReadStore<typeof graph, NativeTransaction>>>(
  adapterRecordedReadStore.undeprecateKinds([], {
    ref: adapterRecordedReadRef,
  }),
);

const historyStore = createStore(graph, backend, { history: true });
expectAssignable<HistoryStore<typeof graph>>(historyStore);
expectAssignable<RecordedReadStore<typeof graph>>(historyStore);
expectNotAssignable<AdapterHistoryStore<typeof graph, never>>(historyStore);
expectType<true>(historyStore.historyEnabled);
expectType<true>(historyStore.recordedReadBound);
expectError(historyStore.backend);
const historyRef: StoreRef<HistoryStore<typeof graph>> = {
  current: historyStore,
};
const historyAsRecordedReadRef: StoreRef<RecordedReadStore<typeof graph>> = {
  current: historyStore,
};
expectType<Promise<HistoryStore<typeof graph>>>(
  historyStore.deprecateKinds([], { ref: historyAsRecordedReadRef }),
);
expectType<Promise<HistoryStore<typeof graph>>>(
  historyStore.removeKinds([], { ref: historyRef }),
);
expectError(historyStore.deprecateKinds([], { ref: adapterRef }));

const adapterHistoryStore = createAdapterStore(graph, adapterBackend, {
  history: true,
});
expectAssignable<AdapterHistoryStore<typeof graph, NativeTransaction>>(
  adapterHistoryStore,
);
expectAssignable<HistoryStore<typeof graph>>(adapterHistoryStore);
expectType<HistoryStoreBackend>(adapterHistoryStore.backend);
expectError(adapterHistoryStore.backend.executeStatement);
expectError(adapterHistoryStore.backend.executeDdl);
expectError(adapterHistoryStore.backend.executeRaw);
expectError(adapterHistoryStore.backend.trustedImport);
expectError(adapterHistoryStore.backend.clearGraph);
expectError(adapterHistoryStore.backend.transaction);
const adapterHistoryRef: StoreRef<
  AdapterHistoryStore<typeof graph, NativeTransaction>
> = { current: adapterHistoryStore };
expectType<Promise<AdapterHistoryStore<typeof graph, NativeTransaction>>>(
  adapterHistoryStore.deprecateKinds([], { ref: adapterHistoryRef }),
);
expectNotAssignable<StoreRef<HistoryStore<typeof graph>>>(adapterHistoryRef);
expectError(
  adapterStore.evolve(storeEvolutionExtension, { ref: adapterHistoryRef }),
);

const revisionStore = createStore(graph, backend, { revisionTracking: true });
expectType<boolean>(revisionStore.revisionTrackingEnabled);

// `history: true` means TypeGraph owns capture; external recorded bindings are
// read-only sources and cannot be confused with built-in write capture.
expectError(
  createStore(graph, backend, {
    history: true,
    recordedRead: externalRecordedSource,
  }),
);
expectError(
  createStore(graph, backend, {
    history: true,
    recordedRead: undefined,
  }),
);

const liveRecordedOptions = {
  recordedRead: externalRecordedSource,
} satisfies StoreOptions;
void createStore(graph, backend, liveRecordedOptions);

// Portable transaction contexts expose only TypeGraph-owned operations and a
// read-only backend projection.
void historyStore.transaction(async (tx) => {
  expectAssignable<TransactionReadBackend>(tx.backend);
  expectError(tx.sql);
  expectError(tx.backend.insertNode);
  expectError(tx.backend.executeRaw);
  expectError(tx.backend.executeStatement);
});

// withRecordedTransaction (adopted-commit path) returns a TransactionOutcome
// carrying the receipt, and hands a measurable history context.
const recordedOutcome = adapterHistoryStore.withRecordedTransaction(
  {} as NativeTransaction,
  async (tx) => {
    expectAssignable<
      AdapterHistoryTransactionContext<typeof graph, NativeTransaction>
    >(tx);
    expectAssignable<TransactionReadBackend>(tx.backend);
    expectType<
      ScopedMeasure<
        MeasurableAdapterHistoryTransactionContext<
          typeof graph,
          NativeTransaction
        >
      >
    >(tx.measure);
    expectError(tx.sql);
    expectError(tx.backend.executeRaw);
    expectError(tx.backend.executeStatement);
    expectError(tx.backend.executeDdl?.("DROP TABLE typegraph_nodes"));
    return tx.nodes.Person.create({
      email: "alice@example.com",
      name: "Alice",
    });
  },
);
expectType<
  Promise<
    TransactionOutcome<Awaited<ReturnType<typeof store.nodes.Person.create>>>
  >
>(recordedOutcome);

void adapterStore.transaction(async (tx) => {
  if (tx.sqlAvailability === "available") {
    expectType<NativeTransaction>(tx.sql);
  }
  expectError(tx.backend.insertNode);
  expectError(tx.backend.executeRaw);
  expectError(tx.backend.executeStatement);
  expectError(tx.backend.executeDdl);
});

// transactionWithReceipt mirrors transaction()'s callback signature, but
// wraps the result in a TransactionOutcome carrying the write receipt
// alongside it.
const receiptOutcome = adapterStore.transactionWithReceipt(async (tx) => {
  if (tx.sqlAvailability === "available") {
    expectType<NativeTransaction>(tx.sql);
  }
  return tx.nodes.Person.create({ email: "alice@example.com", name: "Alice" });
});
expectType<
  Promise<
    TransactionOutcome<Awaited<ReturnType<typeof store.nodes.Person.create>>>
  >
>(receiptOutcome);
void receiptOutcome.then(({ receipt }) => {
  expectType<TransactionReceipt>(receipt);
});

// The history-store overload narrows `tx` to a measurable adapter history
// context, same as transaction() does above (plus the scoped `measure`).
void historyStore.transactionWithReceipt(async (tx) => {
  expectAssignable<TransactionReadBackend>(tx.backend);
  expectType<ScopedMeasure<MeasurableHistoryTransactionContext<typeof graph>>>(
    tx.measure,
  );
  expectError(tx.sql);
});

const nodeKinds = getNodeKinds(graph);
const edgeKinds = getEdgeKinds(graph);

expectType<readonly ("Person" | "Company" | "Project")[]>(nodeKinds);
expectType<readonly ("worksAt" | "knows")[]>(edgeKinds);

declare const graphNode: GraphNodeForKinds<typeof graph>;
declare const graphEdge: GraphEdgeForKinds<typeof graph>;
declare const companyOrProject: GraphNodeForKinds<
  typeof graph,
  "Company" | "Project"
>;
declare const employment: GraphEdgeForKinds<typeof graph, "worksAt">;

expectType<"Person" | "Company" | "Project">(graphNode.kind);
expectType<"Company" | "Project">(companyOrProject.kind);
expectType<"worksAt" | "knows">(graphEdge.kind);
expectType<"worksAt">(employment.kind);
if (graphNode.kind === "Project") {
  expectType<NodeId<typeof Project>>(graphNode.id);
  expectType<string>(graphNode.title);
}
if (graphEdge.kind === "worksAt") {
  expectType<EdgeId<typeof worksAt>>(graphEdge.id);
  expectType<NodeId<typeof Company>>(graphEdge.toId);
  expectType<string>(graphEdge.role);
}

expectType<KindAnnotations | undefined>(Incident.annotations);
expectType<KindAnnotations | undefined>(reportedBy.annotations);

expectAssignable<NodeRef>({ kind: "AnyKind", id: "node-id" });
expectAssignable<Parameters<typeof store.edges.worksAt.create>[0]>({
  kind: "Person",
  id: "person-id",
});

expectType<EdgeId<typeof worksAt>>(worksAtEdge.id);
expectType<"Person">(worksAtEdge.fromKind);
expectType<NodeId<typeof Person>>(worksAtEdge.fromId);
expectType<"Company">(worksAtEdge.toKind);
expectType<NodeId<typeof Company>>(worksAtEdge.toId);

void store.edges.worksAt.getById(worksAtId);
expectError(store.edges.knows.getById(worksAtId));

void store.nodes.Person.findByConstraint("email_unique", {
  email: "alice@example.com",
  name: "Alice",
});
void store.nodes.Person.findByConstraint("name_unique", {
  email: "alice@example.com",
  name: "Alice",
});

expectError(
  store.nodes.Person.findByConstraint("missing_constraint", {
    email: "alice@example.com",
    name: "Alice",
  }),
);

expectError(
  store.nodes.Project.findByConstraint("title_unique", {
    title: "Roadmap",
  }),
);

// ============================================================
// Edge batchFind* — published .d.ts surface
// ============================================================

declare const personRef: NodeRef<typeof Person>;
declare const companyRef: NodeRef<typeof Company>;
declare const personId: NodeId<typeof Person>;
declare const companyId: NodeId<typeof Company>;

expectType<
  Promise<readonly BulkFindEdgesFromResult<typeof graph, "worksAt" | "knows">[]>
>(
  store.bulkFindEdgesFrom({
    sources: [
      { kind: "Person", ids: [personId] },
      { kind: "Company", ids: [companyId] },
    ],
    edgeKinds: ["worksAt", "knows"],
  }),
);
// A source is a polymorphic reference too, whose `kind` is a `string`: a
// branded id under another kind name compiles, and the runtime reads the
// `(kind, id)` pair as stated. An unbranded id does not compile.
expectError(
  store.bulkFindEdgesFrom({
    sources: [{ kind: "Company", ids: ["raw-company-id"] }],
    edgeKinds: ["worksAt"],
  }),
);
expectError(
  store.bulkFindEdgesFrom({
    sources: [{ kind: "Person", ids: [personId] }],
    edgeKinds: ["missing"],
  }),
);

// batchFindFrom / batchFindTo return BatchableQuery with correct edge type
type WorksAtEdge = Edge<typeof worksAt, typeof Person, typeof Company>;

expectType<BatchableQuery<WorksAtEdge>>(
  store.edges.worksAt.batchFindFrom(personRef),
);
expectType<BatchableQuery<WorksAtEdge>>(
  store.edges.worksAt.batchFindTo(companyRef),
);
expectType<BatchableQuery<WorksAtEdge>>(
  store.edges.worksAt.batchFindByEndpoints(personRef, companyRef),
);

// Endpoint constraints are enforced on batchFind* methods
expectError(store.edges.worksAt.batchFindFrom(companyRef));
expectError(store.edges.worksAt.batchFindTo(personRef));
expectError(store.edges.worksAt.batchFindByEndpoints(companyRef, personRef));

// ============================================================
// Edge bulkUpsertById accepts plain string and branded EdgeId
// ============================================================

declare const worksAtEdgeId: EdgeId<typeof worksAt>;
declare const knowsEdgeId: EdgeId<typeof knows>;

// EdgeBulkUpsertItem preserves its 4-parameter signature (E, Pairs, Id, G)
type WorksAtPair = { from: typeof Person; to: typeof Company };
type WorksAtStringUpsertItem = EdgeBulkUpsertItem<
  typeof worksAt,
  WorksAtPair,
  string,
  typeof graph
>;
type WorksAtBrandedUpsertItem = EdgeBulkUpsertItem<
  typeof worksAt,
  WorksAtPair,
  EdgeId<typeof worksAt>,
  typeof graph
>;
declare const worksAtStringUpsertItem: WorksAtStringUpsertItem;
declare const worksAtBrandedUpsertItem: WorksAtBrandedUpsertItem;
expectType<string>(worksAtStringUpsertItem.id);
expectType<EdgeId<typeof worksAt>>(worksAtBrandedUpsertItem.id);
expectAssignable<
  Parameters<typeof store.edges.worksAt.bulkUpsertById>[0][number]
>(worksAtStringUpsertItem);
expectAssignable<
  Parameters<typeof store.edges.worksAt.bulkUpsertById>[0][number]
>(worksAtBrandedUpsertItem);

expectType<Promise<WorksAtEdge[]>>(
  store.edges.worksAt.bulkUpsertById([
    {
      id: "edge:plain",
      from: personRef,
      to: companyRef,
      props: { role: "Engineer" },
    },
    {
      id: worksAtEdgeId,
      from: personRef,
      to: companyRef,
      props: { role: "Staff" },
    },
  ]),
);
expectType<Promise<WorksAtEdge[]>>(
  transactionContext.edges.worksAt.bulkUpsertById([
    {
      id: "edge:plain",
      from: personRef,
      to: companyRef,
      props: { role: "Engineer" },
    },
    {
      id: worksAtEdgeId,
      from: personRef,
      to: companyRef,
      props: { role: "Staff" },
    },
  ]),
);

// ID-referencing edge operations stay branded on Store and TransactionContext
expectError(store.edges.worksAt.getById("edge:plain"));
expectError(store.edges.worksAt.getByIds(["edge:plain"]));
expectError(store.edges.worksAt.update("edge:plain", { role: "Lead" }));
expectError(store.edges.worksAt.delete("edge:plain"));
expectError(store.edges.worksAt.hardDelete("edge:plain"));
expectError(store.edges.worksAt.bulkDelete(["edge:plain"]));
expectError(store.edges.worksAt.bulkHardDelete(["edge:plain"]));
expectError(store.edges.worksAt.getById(knowsEdgeId));
expectError(transactionContext.edges.worksAt.getById("edge:plain"));
expectError(
  transactionContext.edges.worksAt.update("edge:plain", { role: "Lead" }),
);
expectError(transactionContext.edges.worksAt.delete("edge:plain"));

// ============================================================
// Dynamic collection — ID parameters accept plain string
// ============================================================

declare const dynamicNode: DynamicNodeCollection;
declare const dynamicEdge: DynamicEdgeCollection;
declare const plainId: string;

// DynamicNodeCollection accepts plain string for all ID methods
void dynamicNode.getById(plainId);
void dynamicNode.getByIds([plainId]);
void dynamicNode.update(plainId, {});
void dynamicNode.delete(plainId);
void dynamicNode.hardDelete(plainId);
void dynamicNode.bulkDelete([plainId]);

// DynamicEdgeCollection accepts plain string for all ID methods
void dynamicEdge.getById(plainId);
void dynamicEdge.getByIds([plainId]);
void dynamicEdge.update(plainId, {});
void dynamicEdge.delete(plainId);
void dynamicEdge.hardDelete(plainId);
void dynamicEdge.bulkDelete([plainId]);
void dynamicEdge.bulkUpsertById([
  { id: plainId, from: { kind: "X", id: "1" }, to: { kind: "Y", id: "2" } },
]);

// Known edge lookups preserve the schema; an arbitrary string uses the erased default.
expectAssignable<DynamicNodeCollection | undefined>(
  store.getNodeCollection("Person"),
);
expectType<DynamicEdgeCollection<typeof worksAt> | undefined>(
  store.getEdgeCollection("worksAt"),
);

expectType<DynamicEdgeCollection | undefined>(store.getEdgeCollection(plainId));

// ============================================================
// Graph extension — public surface published in 0.25
// ============================================================

import {
  defineGraphExtension,
  type GraphExtensionIssue,
  type GraphExtensionIssueCode,
  type IncompatibleChange,
  validateGraphExtension,
  GraphExtensionError,
  GraphExtensionUnresolvedEndpointError,
  GraphExtensionValidationError,
  GraphExtensionVersionUnsupportedError,
  IncompatibleChangeError,
  KindCollisionError,
  KindHasReferentsError,
  RemoveCompileTimeKindError,
} from "../dist/graph-extension";
import {
  defineEdgeIndex,
  defineNodeIndex,
  type EdgeIndexDeclaration,
  type IndexDeclaration,
  type NodeIndexDeclaration,
  type NodeIndexKey,
  type NodeSystemColumnName,
} from "../dist/indexes";
import type {
  MaterializeIndexesEntry,
  MaterializeIndexesResult,
} from "../dist/store-entry";
import { KindNotFoundError, TypeGraphError } from "..";
// Per-shape document types live behind the `graph-extension` subpath —
// agent-prompt builders and codegen tools reach for them explicitly.
import type {
  ExtensionArrayProperty,
  ExtensionEdgeDef,
  ExtensionNodeDef,
  ExtensionObjectOutput,
  ExtensionOntologyRelation,
  ExtensionPropertyType,
  ExtensionStringProperty,
  ExtensionUniqueConstraint,
} from "../src/graph-extension";

type NestedExtensionObject = ExtensionObjectOutput<{
  required: { type: "string" };
  optional: { type: "number"; optional: true };
}>;
expectAssignable<NestedExtensionObject>({ required: "present" });
expectAssignable<NestedExtensionObject>({
  required: "present",
  optional: 1,
});
expectNotAssignable<NestedExtensionObject>({ optional: 1 });

// defineGraphExtension accepts a typed GraphExtension.
const extension = defineGraphExtension({
  nodes: {
    Paper: {
      properties: {
        doi: {
          type: "string",
          format: "uri",
        } satisfies ExtensionStringProperty,
        embedding: {
          type: "array",
          items: { type: "number" },
          embedding: { dimensions: 384 },
        } satisfies ExtensionArrayProperty,
      },
    } satisfies ExtensionNodeDef,
  },
});
expectAssignable<GraphExtension>(extension);

// Top-level key typo `node` should be a TypeScript error — the public
// type signature now catches it at the call site instead of letting
// the runtime silently produce an empty extension.
expectError(
  defineGraphExtension({
    node: { Paper: { properties: { doi: { type: "string" } } } },
  }),
);

// validateGraphExtension keeps `unknown` input + Result return for
// callers feeding LLM-authored JSON.
declare const llmJson: unknown;
const validateResult = validateGraphExtension(llmJson, { strict: true });
expectAssignable<
  | { success: true; data: GraphExtension }
  | { success: false; error: GraphExtensionValidationError }
>(validateResult);

// GraphExtensionIssue / IssueCode shapes.
declare const issue: GraphExtensionIssue;
expectType<string>(issue.path);
expectType<string>(issue.message);
expectAssignable<GraphExtensionIssueCode>(issue.code);
expectAssignable<GraphExtensionIssueCode>("UNKNOWN_DOCUMENT_KEY" as const);
expectAssignable<GraphExtensionIssueCode>("UNSUPPORTED_STRING_FORMAT" as const);

// Edge / ontology / unique runtime types.
declare const runtimeEdge: ExtensionEdgeDef;
expectType<readonly string[]>(runtimeEdge.from);
declare const runtimeOntology: ExtensionOntologyRelation;
expectType<string>(runtimeOntology.from);
declare const runtimeUnique: ExtensionUniqueConstraint;
expectType<readonly string[]>(runtimeUnique.fields);
declare const runtimeProperty: ExtensionPropertyType;
expectAssignable<"string" | "number" | "boolean" | "enum" | "array" | "object">(
  runtimeProperty.type,
);

// StoreRef is a plain mutable handle. Compose, then evolve.
declare const evolveStore: Store<typeof graph>;
const ref: StoreRef<typeof evolveStore> = { current: evolveStore };
expectType<typeof evolveStore>(ref.current);

// Materialize-indexes result types.
declare const materializeResult: MaterializeIndexesResult;
expectType<readonly MaterializeIndexesEntry[]>(materializeResult.results);
declare const materializeEntry: MaterializeIndexesEntry;
expectAssignable<"created" | "alreadyMaterialized" | "failed" | "skipped">(
  materializeEntry.status,
);
expectAssignable<"node" | "edge" | "vector" | "system">(
  materializeEntry.entity,
);

// defineNodeIndex / defineEdgeIndex are the current 1.0 surface — the
// `(Type, { fields: [...] })` config shape, not the legacy
// `(name, fields[])` positional shape.
const nodeIndex: NodeIndexDeclaration = defineNodeIndex(Person, {
  fields: ["name"],
});
expectAssignable<IndexDeclaration>(nodeIndex);
expectType<"node">(nodeIndex.entity);

defineNodeIndex(Person, {
  keys: [
    { field: "name", direction: "desc" },
    { system: "id", direction: "asc" },
  ],
});
defineNodeIndex(Person, {
  keys: [{ system: "created_at", direction: "desc" }],
});
expectError(defineNodeIndex(Person, { keys: [] }));
expectError(
  defineNodeIndex(Person, {
    keys: [{ field: "name", system: "id", direction: "asc" }],
  }),
);
expectError(
  defineNodeIndex(Person, {
    keys: [{ field: "name", direction: "asc" }],
    fields: ["name"],
  }),
);
expectError(
  defineNodeIndex(Person, {
    keys: [{ field: "name", direction: "asc" }],
    keySystemColumns: ["id"],
  }),
);
expectError(
  defineNodeIndex(Person, {
    keys: [{ field: "name", direction: "asc" }],
    unique: true,
  }),
);
expectError(
  defineNodeIndex(Person, {
    keys: [{ field: "name", direction: "asc" }],
    method: "trigram",
  }),
);
expectError(
  defineNodeIndex(Person, {
    keys: [{ system: "from_id", direction: "asc" }],
  }),
);
expectAssignable<NodeIndexDeclaration>({
  ...nodeIndex,
  keys: [{ type: "system", column: "created_at", direction: "desc" }],
});
expectError(
  expectAssignable<NodeIndexDeclaration>({
    ...nodeIndex,
    keys: [{ type: "system", column: "from_id", direction: "asc" }],
  }),
);
type NormalizedSystemIndexColumn = Extract<
  NodeIndexKey,
  { type: "system" }
>["column"];
declare const normalizedSystemIndexColumn: NormalizedSystemIndexColumn;
declare const nodeSystemColumnName: NodeSystemColumnName;
expectType<NodeSystemColumnName>(normalizedSystemIndexColumn);
expectType<NormalizedSystemIndexColumn>(nodeSystemColumnName);

const edgeIndex: EdgeIndexDeclaration = defineEdgeIndex(worksAt, {
  fields: ["role"],
});
expectAssignable<IndexDeclaration>(edgeIndex);
expectType<"edge">(edgeIndex.entity);

// ============================================================
// Search facade — graph-extension-kind ergonomics
// ============================================================

// `store.search.{fulltext,vector,hybrid,rebuildFulltext}` accepts
// any string for the kind argument. The hit's `node` type narrows
// to the concrete typed node when the literal is a compile-time
// kind, and widens to the base `Node` for graph-extension kinds (no cast
// required).

import { type Node } from "..";

// Typed through a call, not `ReturnType<typeof store.search.fulltext<K>>`:
// that reads the last overload, which is the widened one an options value of
// the library's own option type takes.
async function searchPeople() {
  return store.search.fulltext("Person", { query: "x", limit: 1 });
}
async function searchPapers() {
  return store.search.fulltext("Paper", { query: "x", limit: 1 });
}
declare const personHits: Awaited<ReturnType<typeof searchPeople>>;
declare const runtimeHits: Awaited<ReturnType<typeof searchPapers>>;

// Compile-time kind narrows to Node<typeof Person>.
expectAssignable<Node<typeof Person>>(personHits[0]!.node);

// Graph-extension kind widens to base Node — assignable to Node, not narrowed.
expectAssignable<Node>(runtimeHits[0]!.node);

// vector + hybrid follow the same pattern.
async function vectorSearchPapers() {
  return store.search.vector("Paper", {
    fieldPath: "embedding",
    queryEmbedding: [0, 1],
    limit: 1,
  });
}
declare const vectorHits: Awaited<ReturnType<typeof vectorSearchPapers>>;
expectAssignable<Node>(vectorHits[0]!.node);

async function hybridSearch<K extends "Paper" | "Person">(kind: K) {
  return store.search.hybrid(kind, {
    limit: 1,
    vector: { fieldPath: "embedding", queryEmbedding: [0, 1] },
    fulltext: { query: "x" },
  });
}
declare const hybridHits: Awaited<ReturnType<typeof hybridSearch<"Paper">>>;
expectAssignable<Node>(hybridHits[0]!.node);

// Compile-time hybrid narrows.
declare const compileTimeHybrid: Awaited<
  ReturnType<typeof hybridSearch<"Person">>
>;
expectAssignable<Node<typeof Person>>(compileTimeHybrid[0]!.node);

// ============================================================
// Error class hierarchy — every public error is reachable as
// TypeGraphError, and the GraphExtension family is reachable as
// GraphExtensionError. Pinning these guards against an accidental
// inheritance flip during refactors.
// ============================================================

declare const graphExtensionError: GraphExtensionError;
expectAssignable<TypeGraphError>(graphExtensionError);
expectType<string>(graphExtensionError.code);

// Validation error: structured `issues` list with frozen entries.
declare const validationError: GraphExtensionValidationError;
expectAssignable<GraphExtensionError>(validationError);
expectType<readonly GraphExtensionIssue[]>(validationError.issues);
expectType<"GRAPH_EXTENSION_INVALID">(validationError.code);

// Version-unsupported error: persisted/current numeric majors.
declare const versionError: GraphExtensionVersionUnsupportedError;
expectAssignable<GraphExtensionError>(versionError);
expectType<number>(versionError.persistedVersion);
expectType<number>(versionError.currentVersion);
expectType<"GRAPH_EXTENSION_VERSION_UNSUPPORTED">(versionError.code);

// Unresolved endpoint: edge + side + endpoint kind name.
declare const unresolvedEndpointError: GraphExtensionUnresolvedEndpointError;
expectAssignable<GraphExtensionError>(unresolvedEndpointError);
expectType<string>(unresolvedEndpointError.edgeKind);
expectType<"from" | "to">(unresolvedEndpointError.side);
expectType<string>(unresolvedEndpointError.endpoint);
expectType<"GRAPH_EXTENSION_UNRESOLVED_ENDPOINT">(unresolvedEndpointError.code);

// Kind-collision: declared kind name shadows a compile-time kind.
declare const kindCollisionError: KindCollisionError;
expectAssignable<GraphExtensionError>(kindCollisionError);
expectType<string>(kindCollisionError.kindName);
expectType<"node" | "edge">(kindCollisionError.entity);
expectType<"KIND_COLLISION">(kindCollisionError.code);

// Incompatible-change: structured `changes` list (one entry per delta).
declare const incompatibleError: IncompatibleChangeError;
expectAssignable<GraphExtensionError>(incompatibleError);
expectType<readonly IncompatibleChange[]>(incompatibleError.changes);
expectType<"INCOMPATIBLE_CHANGE">(incompatibleError.code);

// Kind-has-referents: removeKinds blocked by a referent declaration.
// Carries the structured `referents` list so a UI can show every
// compile-time edge / ontology declaration that points at the kind.
declare const referentsError: KindHasReferentsError;
expectAssignable<GraphExtensionError>(referentsError);
expectType<string>(referentsError.kindName);
expectType<"KIND_HAS_REFERENTS">(referentsError.code);
expectAssignable<
  readonly Readonly<{
    type: "compile-time-edge" | "compile-time-ontology";
    name: string;
  }>[]
>(referentsError.referents);

// Remove-compile-time-kind: removeKinds attempted against a static kind.
declare const removeCompileTimeError: RemoveCompileTimeKindError;
expectAssignable<GraphExtensionError>(removeCompileTimeError);
expectType<string>(removeCompileTimeError.kindName);
expectType<"node" | "edge">(removeCompileTimeError.entity);
expectType<"REMOVE_COMPILE_TIME_KIND">(removeCompileTimeError.code);

// Kind-not-found is general (not in the GraphExtension hierarchy)
// but carries the same kindName / entity discriminators.
declare const notFoundError: KindNotFoundError;
expectAssignable<TypeGraphError>(notFoundError);
expectType<string>(notFoundError.kindName);
expectType<"node" | "edge">(notFoundError.entity);

// `instanceof` checks narrow to the concrete subclass — the abstract
// base's `code: string` widens to `string`, but each concrete class
// pins its `code` as a literal, so the narrowed branch can branch on
// the field. A consumer can catch the family with one
// `instanceof GraphExtensionError`, then switch on `error.code` for
// per-subclass handling.
function classifyExtensionError(error: GraphExtensionError): string {
  if (error instanceof GraphExtensionValidationError) {
    expectType<"GRAPH_EXTENSION_INVALID">(error.code);
    return error.issues.length.toString();
  }
  if (error instanceof GraphExtensionVersionUnsupportedError) {
    expectType<"GRAPH_EXTENSION_VERSION_UNSUPPORTED">(error.code);
    return `v${error.persistedVersion}`;
  }
  if (error instanceof GraphExtensionUnresolvedEndpointError) {
    expectType<"GRAPH_EXTENSION_UNRESOLVED_ENDPOINT">(error.code);
    return error.edgeKind;
  }
  if (error instanceof KindCollisionError) {
    expectType<"KIND_COLLISION">(error.code);
    return error.kindName;
  }
  if (error instanceof KindHasReferentsError) {
    expectType<"KIND_HAS_REFERENTS">(error.code);
    return `${error.kindName} (${error.referents.length} referents)`;
  }
  if (error instanceof IncompatibleChangeError) {
    expectType<"INCOMPATIBLE_CHANGE">(error.code);
    return error.changes.length.toString();
  }
  if (error instanceof RemoveCompileTimeKindError) {
    expectType<"REMOVE_COMPILE_TIME_KIND">(error.code);
    return error.kindName;
  }
  return "unknown";
}
expectType<(error: GraphExtensionError) => string>(classifyExtensionError);

// Ordinary durable outcomes are accessible without importing branch lifecycle APIs.
expectType<Promise<StoreOperationTarget>>(captureStoreOperationTarget(store));
declare const persistedOperationRequest: StoreOperationRequest;
expectType<
  Promise<Result<StoreOperationEvidence | undefined, DurableOperationError>>
>(getStoreOperation(store, persistedOperationRequest));
expectType<Promise<Result<StoreOperationOutcome, DurableOperationError>>>(
  operateStore(store, persistedOperationRequest, (tx, mutation) => {
    void tx.nodes;
    return Promise.resolve(mutation);
  }),
);
