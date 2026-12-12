/**
 * Every public member reachable from a transaction context is a call of the
 * context's session, a read as much as a write: refused before any statement
 * while another call's savepoint unit is open on the session, and — a read —
 * in flight from its entry until its promise settles, so a unit another call
 * tries to open meanwhile is refused.
 *
 * The audit is a ratchet. It enumerates the members a context, its
 * collections, its identity facade, its read backend and a query built on it
 * actually expose, and requires each to have a disposition here: a call (with
 * an invocation the audit runs), or not a call (with the reason, naming the
 * member whose calls it hands out). A new member without a disposition fails
 * the audit, and so does a call member that runs beside another call's unit
 * or lets a unit open beside it.
 *
 * Every call member is checked inside a savepoint unit another call holds
 * open: it must reject (never throw synchronously, when it returns a promise)
 * with `savepoint-open`, having issued no statement. Every read member is then
 * held in flight at its first statement while a unit tries to open beside it:
 * the unit must be refused with `siblings-in-flight`, and the read must still
 * succeed.
 */
import { isDeepStrictEqual } from "node:util";

import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  asEdgeId,
  asNodeId,
  count,
  createStoreWithSchema,
  defineEdge,
  defineGraph,
  defineNode,
  field,
  partOf,
} from "../../../src";
import {
  deriveBackend,
  projectBackendWithout,
} from "../../../src/backend/derive-backend";
import { GRAPH_BACKEND_PROJECTION_KEYS } from "../../../src/backend/graph-backend-keys";
import type {
  EngineRevision,
  GraphBackend,
  TransactionBackend,
} from "../../../src/backend/types";
import { TransactionDoomedError } from "../../../src/errors";
import { defineNodeIndex } from "../../../src/indexes";
import { createRetractionCapability } from "../../../src/provenance";
import { runRecordedTransactionSavepoint } from "../../../src/store/recorded-capture";
import { transactionBackend } from "../../../src/store/runtime-port";
import type { MeasurableHistoryTransactionContext } from "../../../src/store/types";
import { requireDefined } from "../../../src/utils/presence";
import { createGate } from "../../concurrency-utils";
import { savepointUnitEntry, unitMayOpen } from "../../helpers/savepoint-unit";
import type { IntegrationTestContext } from "./test-context";
import {
  gatedBackend,
  type Refusal,
  refusalOf,
  SAVEPOINT_OPEN_REFUSAL,
  savepointStatements,
  SIBLINGS_IN_FLIGHT_REFUSAL,
  type TracedCall,
  typedErrorOf,
} from "./transaction-session-hazards";

const AdItem = defineNode("AdItem", {
  schema: z.object({ label: z.string(), group: z.string() }),
});
const AdLink = defineEdge("AdLink", { schema: z.object({}) });
// A part kind, so a composition subgraph of an item has a relation to walk.
const AdPart = defineNode("AdPart", {
  schema: z.object({ label: z.string() }),
});
const adPartOf = defineEdge("adPartOf", { schema: z.object({}) });
const adItemGroup = defineNodeIndex(AdItem, {
  name: "ad_item_group",
  fields: ["group"],
});

let graphCounter = 0;

function buildGraph() {
  graphCounter += 1;
  return defineGraph({
    id: `transaction_call_admission_${graphCounter}`,
    nodes: {
      AdItem: {
        type: AdItem,
        unique: [
          {
            name: "ad_item_label",
            fields: ["label"],
            scope: "kind",
            collation: "binary",
          },
        ],
      },
      AdPart: { type: AdPart },
    },
    edges: {
      AdLink: { type: AdLink, from: [AdItem], to: [AdItem] },
      adPartOf: {
        type: adPartOf,
        from: [AdPart],
        to: [AdItem],
        cardinality: "one",
      },
    },
    ontology: [partOf(AdPart, AdItem, { via: adPartOf })],
    indexes: [adItemGroup],
    identity: { sameIdAcrossKinds: "fold" },
  });
}

type AdContext = MeasurableHistoryTransactionContext<
  ReturnType<typeof buildGraph>
>;

/**
 * `context` as the audit drives it: every transaction context the audit
 * reaches (a `transactionWithReceipt` callback's, a `measure` scope's, a
 * `transaction` callback's) is one of a history store's, with the same members.
 */
function loose(context: object): AdContext {
  return context as AdContext;
}

/** What a call member's invocation needs beyond the context. */
type Fixture = Readonly<{ anchor: EngineRevision; graphId: string }>;

type Invoke = (tx: AdContext, fixture: Fixture) => unknown;

/**
 * A member's disposition: a read call, a write call, a call that is
 * synchronous by contract, not a call (why, and whose calls it hands out),
 * or a named exemption: a member whose statements TypeGraph cannot admit,
 * and why.
 */
type Disposition =
  | Readonly<{ read: Invoke }>
  | Readonly<{ write: Invoke }>
  | Readonly<{ synchronous: Invoke }>
  | Readonly<{ notACall: string }>
  | Readonly<{ exemption: string }>;

const S1 = { kind: "AdItem", id: asNodeId<typeof AdItem>("s1") } as const;
const S2 = { kind: "AdItem", id: asNodeId<typeof AdItem>("s2") } as const;
const S1_ID = S1.id;
const L1_ID = asEdgeId<typeof AdLink>("l1");

function items(tx: AdContext) {
  return tx.query().from("AdItem", "item");
}

/**
 * The engine transaction `tx`'s session holds, as a caller hands it to a
 * public `executeOn`: a target that joins the same native transaction as a
 * session of its own, so its read is admitted on, and counted in, the call
 * state every session of that transaction shares.
 */
function heldTransaction(tx: AdContext): TransactionBackend {
  return transactionBackend(tx) as TransactionBackend;
}

function selected(tx: AdContext) {
  return items(tx)
    .select((select) => select.item.id)
    .orderBy("item", "id");
}

const CONTEXT_MEMBERS: Readonly<Record<string, Disposition>> = {
  nodes: { notACall: "a collection map: see NODE_COLLECTION_MEMBERS" },
  edges: { notACall: "a collection map: see EDGE_COLLECTION_MEMBERS" },
  writeNodeUpsertBatch: {
    write: (tx) =>
      tx.writeNodeUpsertBatch([
        {
          kind: "AdItem",
          id: asNodeId<typeof AdItem>("u1"),
          props: { label: "u1", group: "g" },
        },
      ]),
  },
  query: { notACall: "a query builder: see QUERY_TERMINALS" },
  describe: { read: (tx) => tx.describe() },
  validateStore: {
    read: (tx) => tx.validateStore({ entity: "node", kind: "AdItem" }),
  },
  batchOnce: { read: (tx) => tx.batchOnce(() => [selected(tx)] as const) },
  neighbors: { read: (tx) => tx.neighbors(S1, { edges: ["AdLink"] }) },
  countNeighbors: {
    read: (tx) => tx.countNeighbors(S1, { edges: ["AdLink"] }),
  },
  subgraph: { read: (tx) => tx.subgraph(S1, { edges: ["AdLink"] }) },
  assertUnchangedSince: {
    read: (tx, fixture) =>
      tx.assertUnchangedSince(fixture.anchor, [{ node: S1 }]),
  },
  clear: { write: (tx) => tx.clear() },
  identity: { notACall: "the identity facade: see IDENTITY_MEMBERS" },
  backend: { notACall: "the read backend: see BACKEND_MEMBERS" },
  getNodeCollection: {
    notACall: "returns this context's collection: see NODE_COLLECTION_MEMBERS",
  },
  getNodeByRef: { read: (tx) => tx.getNodeByRef(S1) },
  getEdgeCollection: {
    notACall: "returns this context's collection: see EDGE_COLLECTION_MEMBERS",
  },
  getEdgeCollectionOrThrow: {
    notACall: "returns this context's collection: see EDGE_COLLECTION_MEMBERS",
  },
  requestRecordedRevision: {
    synchronous: (tx) => {
      tx.requestRecordedRevision();
    },
  },
  sqlAvailability: { notACall: "a value" },
  sql: {
    exemption:
      "on a store without history capture or revision tracking, tx.sql hands out the native transaction handle, and TypeGraph cannot admit statements it does not send: an application statement through it is neither refused inside another call's savepoint unit nor counted as running, so the unit's rollback can undo it (documented in the overlap guide). On this audit's history store it is a guard that throws on access.",
  },
  measure: {
    notACall:
      "runs a callback over a scoped context whose members are these (audited on the scoped context)",
  },
};

const NODE_COLLECTION_MEMBERS: Readonly<Record<string, Disposition>> = {
  create: {
    write: (tx) => tx.nodes.AdItem.create({ label: "w1", group: "g" }),
  },
  createFromRecord: {
    write: (tx) =>
      tx.nodes.AdItem.createFromRecord({ label: "w2", group: "g" }),
  },
  getById: { read: (tx) => tx.nodes.AdItem.getById(S1_ID) },
  getByIds: { read: (tx) => tx.nodes.AdItem.getByIds([S1_ID]) },
  update: {
    write: (tx) => tx.nodes.AdItem.update(S1_ID, { group: "h" }),
  },
  compareAndSet: {
    write: (tx) =>
      tx.nodes.AdItem.compareAndSet(S1_ID, {
        expected: { group: "g" },
        patch: { group: "h" },
      }),
  },
  updateWhere: {
    write: (tx) =>
      tx.nodes.AdItem.updateWhere({ all: true, patch: { group: "h" } }),
  },
  reparent: {
    write: (tx) => tx.nodes.AdItem.reparent(S1_ID, {} as never),
  },
  bulkReparent: {
    write: (tx) =>
      tx.nodes.AdItem.bulkReparent([{ id: S1_ID, options: {} as never }]),
  },
  delete: { write: (tx) => tx.nodes.AdItem.delete(S1_ID) },
  hardDelete: { write: (tx) => tx.nodes.AdItem.hardDelete(S1_ID) },
  planDelete: {
    read: (tx) => tx.nodes.AdItem.planDelete(asNodeId<typeof AdItem>("s3")),
  },
  find: { read: (tx) => tx.nodes.AdItem.find() },
  count: { read: (tx) => tx.nodes.AdItem.count() },
  upsertById: {
    write: (tx) =>
      tx.nodes.AdItem.upsertById("w3", { label: "w3", group: "g" }),
  },
  upsertByIdFromRecord: {
    write: (tx) =>
      tx.nodes.AdItem.upsertByIdFromRecord("w4", { label: "w4", group: "g" }),
  },
  bulkCreate: {
    write: (tx) =>
      tx.nodes.AdItem.bulkCreate([{ props: { label: "w5", group: "g" } }]),
  },
  bulkReplaceById: {
    write: (tx) =>
      tx.nodes.AdItem.bulkReplaceById([
        { id: "s1", props: { label: "s1", group: "h" } },
      ]),
  },
  bulkUpsertById: {
    write: (tx) =>
      tx.nodes.AdItem.bulkUpsertById([
        { id: "w6", props: { label: "w6", group: "g" } },
      ]),
  },
  bulkInsert: {
    write: (tx) =>
      tx.nodes.AdItem.bulkInsert([{ props: { label: "w7", group: "g" } }]),
  },
  bulkDelete: { write: (tx) => tx.nodes.AdItem.bulkDelete([S1_ID]) },
  bulkHardDelete: {
    write: (tx) => tx.nodes.AdItem.bulkHardDelete([S1_ID]),
  },
  findByConstraint: {
    read: (tx) =>
      tx.nodes.AdItem.findByConstraint("ad_item_label", {
        label: "s1",
        group: "g",
      }),
  },
  bulkFindByConstraint: {
    read: (tx) =>
      tx.nodes.AdItem.bulkFindByConstraint("ad_item_label", [
        { props: { label: "s1", group: "g" } },
      ]),
  },
  bulkFindByIndex: {
    read: (tx) =>
      tx.nodes.AdItem.bulkFindByIndex("ad_item_group", [
        { props: { group: "g" } },
      ]),
  },
  getOrCreateByConstraint: {
    write: (tx) =>
      tx.nodes.AdItem.getOrCreateByConstraint("ad_item_label", {
        label: "w8",
        group: "g",
      }),
  },
  bulkGetOrCreateByConstraint: {
    write: (tx) =>
      tx.nodes.AdItem.bulkGetOrCreateByConstraint("ad_item_label", [
        { props: { label: "w9", group: "g" } },
      ]),
  },
};

const DEFERRED_EDGE_READ =
  "a deferred read store.batch() runs on the target it is handed, which joins as a session of its own";

const EDGE_COLLECTION_MEMBERS: Readonly<Record<string, Disposition>> = {
  create: { write: (tx) => tx.edges.AdLink.create(S2, S1, {}) },
  getById: { read: (tx) => tx.edges.AdLink.getById(L1_ID) },
  getByIds: { read: (tx) => tx.edges.AdLink.getByIds([L1_ID]) },
  update: { write: (tx) => tx.edges.AdLink.update(L1_ID, {}) },
  findFrom: { read: (tx) => tx.edges.AdLink.findFrom(S1) },
  findTo: { read: (tx) => tx.edges.AdLink.findTo(S2) },
  bulkFindFrom: { read: (tx) => tx.edges.AdLink.bulkFindFrom([S1]) },
  bulkFindTo: { read: (tx) => tx.edges.AdLink.bulkFindTo([S2]) },
  batchFindFrom: { notACall: DEFERRED_EDGE_READ },
  batchFindTo: { notACall: DEFERRED_EDGE_READ },
  batchFindByEndpoints: { notACall: DEFERRED_EDGE_READ },
  delete: { write: (tx) => tx.edges.AdLink.delete(L1_ID) },
  hardDelete: { write: (tx) => tx.edges.AdLink.hardDelete(L1_ID) },
  find: { read: (tx) => tx.edges.AdLink.find() },
  count: { read: (tx) => tx.edges.AdLink.count() },
  bulkCreate: {
    write: (tx) => tx.edges.AdLink.bulkCreate([{ from: S2, to: S1 }]),
  },
  bulkUpsertById: {
    write: (tx) =>
      tx.edges.AdLink.bulkUpsertById([
        { id: asEdgeId<typeof AdLink>("l2"), from: S2, to: S1 },
      ]),
  },
  bulkInsert: {
    write: (tx) => tx.edges.AdLink.bulkInsert([{ from: S2, to: S1 }]),
  },
  bulkDelete: { write: (tx) => tx.edges.AdLink.bulkDelete([L1_ID]) },
  bulkHardDelete: { write: (tx) => tx.edges.AdLink.bulkHardDelete([L1_ID]) },
  findByEndpoints: { read: (tx) => tx.edges.AdLink.findByEndpoints(S1, S2) },
  getOrCreateByEndpoints: {
    write: (tx) => tx.edges.AdLink.getOrCreateByEndpoints(S2, S1, {}),
  },
  bulkGetOrCreateByEndpoints: {
    write: (tx) =>
      tx.edges.AdLink.bulkGetOrCreateByEndpoints([
        { from: S2, to: S1, props: {} },
      ]),
  },
};

const IDENTITY_MEMBERS: Readonly<Record<string, Disposition>> = {
  classes: { read: (tx) => tx.identity.classes({ limit: 10 }) },
  representativeOf: { read: (tx) => tx.identity.representativeOf(S1) },
  membersOf: { read: (tx) => tx.identity.membersOf(S1) },
  nodesOf: { read: (tx) => tx.identity.nodesOf(S1) },
  areSame: { read: (tx) => tx.identity.areSame(S1, S2) },
  areDifferent: { read: (tx) => tx.identity.areDifferent(S1, S2) },
  assertionsOf: { read: (tx) => tx.identity.assertionsOf(S1) },
  explainSame: { read: (tx) => tx.identity.explainSame(S1, S2) },
  transitionsOf: { read: (tx) => tx.identity.transitionsOf(S1) },
  replay: { read: (tx) => tx.identity.replay(S1) },
  assertSame: { write: (tx) => tx.identity.assertSame(S1, S2) },
  assertDifferent: { write: (tx) => tx.identity.assertDifferent(S1, S2) },
  bulkAssertSame: {
    write: (tx) => tx.identity.bulkAssertSame([{ a: S1, b: S2 }]),
  },
  bulkAssertDifferent: {
    write: (tx) => tx.identity.bulkAssertDifferent([{ a: S1, b: S2 }]),
  },
  retractAssertion: {
    write: (tx) => tx.identity.retractAssertion("missing" as never),
  },
  retractSameAssertion: {
    write: (tx) => tx.identity.retractSameAssertion(S1, S2),
  },
  retractDifferentAssertion: {
    write: (tx) => tx.identity.retractDifferentAssertion(S1, S2),
  },
  bulkRetractAssertions: {
    write: (tx) => tx.identity.bulkRetractAssertions(["missing" as never]),
  },
};

const BACKEND_VALUE = "a value the projection exposes without a statement";

const BACKEND_MEMBERS: Readonly<Record<string, Disposition>> = {
  dialect: { notACall: BACKEND_VALUE },
  capabilities: { notACall: BACKEND_VALUE },
  tableNames: { notACall: BACKEND_VALUE },
  fulltextStrategy: { notACall: BACKEND_VALUE },
  vectorStrategy: { notACall: BACKEND_VALUE },
  compileSql: { notACall: "compiles a fragment; issues no statement" },
  getNode: {
    read: (tx, { graphId }) => tx.backend.getNode(graphId, "AdItem", "s1"),
  },
  getNodes: {
    read: (tx, { graphId }) =>
      requireDefined(tx.backend.getNodes)(graphId, "AdItem", ["s1"]),
  },
  getEdge: { read: (tx, { graphId }) => tx.backend.getEdge(graphId, "l1") },
  getEdges: {
    read: (tx, { graphId }) =>
      requireDefined(tx.backend.getEdges)(graphId, ["l1"]),
  },
  countEdgesAtEndpoint: {
    read: (tx, { graphId }) =>
      tx.backend.countEdgesAtEndpoint({
        graphId,
        edgeKind: "AdLink",
        endpoint: "from",
        endpointKind: "AdItem",
        endpointId: "s1",
      }),
  },
  edgeExistsBetween: {
    read: (tx, { graphId }) =>
      tx.backend.edgeExistsBetween({
        graphId,
        edgeKind: "AdLink",
        fromKind: "AdItem",
        fromId: "s1",
        toKind: "AdItem",
        toId: "s2",
      }),
  },
  findEdgesConnectedTo: {
    read: (tx, { graphId }) =>
      tx.backend.findEdgesConnectedTo({
        graphId,
        nodeKind: "AdItem",
        nodeId: "s1",
      }),
  },
  findNodesByKind: {
    read: (tx, { graphId }) =>
      tx.backend.findNodesByKind({ graphId, kind: "AdItem" }),
  },
  findNodesAcrossKinds: {
    read: (tx, { graphId }) =>
      requireDefined(tx.backend.findNodesAcrossKinds)({
        graphId,
        kinds: ["AdItem"],
        limit: 10,
      }),
  },
  countNodesByKind: {
    read: (tx, { graphId }) =>
      tx.backend.countNodesByKind({ graphId, kind: "AdItem" }),
  },
  findEdgesByKind: {
    read: (tx, { graphId }) =>
      tx.backend.findEdgesByKind({ graphId, kind: "AdLink" }),
  },
  findActiveEdgesBySourceV1: {
    read: (tx, { graphId }) =>
      requireDefined(tx.backend.findActiveEdgesBySourceV1)({
        graphId,
        edgeKind: "AdLink",
        fromKind: "AdItem",
        fromId: "s1",
      }),
  },
  findEdgesAcrossKinds: {
    read: (tx, { graphId }) =>
      requireDefined(tx.backend.findEdgesAcrossKinds)({
        graphId,
        kinds: ["AdLink"],
        limit: 10,
      }),
  },
  countEdgesByKind: {
    read: (tx, { graphId }) =>
      tx.backend.countEdgesByKind({ graphId, kind: "AdLink" }),
  },
  getActiveSchema: {
    read: (tx, { graphId }) => tx.backend.getActiveSchema(graphId),
  },
  getSchemaVersion: {
    read: (tx, { graphId }) => tx.backend.getSchemaVersion(graphId, 1),
  },
};

const BUILDER_STEP =
  "a builder step: returns a query whose terminals are calls";
const NO_STATEMENT = "compiles or describes the query; issues no statement";

/** The members of a selected query, and the terminals of the shapes it builds. */
const QUERY_MEMBERS: Readonly<Record<string, Disposition>> = {
  constructor: { notACall: "the class" },
  toAst: { notACall: NO_STATEMENT },
  orderBy: { notACall: BUILDER_STEP },
  limit: { notACall: BUILDER_STEP },
  offset: { notACall: BUILDER_STEP },
  pipe: { notACall: BUILDER_STEP },
  union: { notACall: `${BUILDER_STEP} (QUERY_TERMINALS: union)` },
  unionAll: { notACall: BUILDER_STEP },
  intersect: { notACall: BUILDER_STEP },
  except: { notACall: BUILDER_STEP },
  toSQL: { notACall: NO_STATEMENT },
  compile: { notACall: NO_STATEMENT },
  compileNodeCandidateIds: { notACall: NO_STATEMENT },
  prepare: { notACall: `${BUILDER_STEP} (QUERY_TERMINALS: prepared)` },
  execute: { read: (tx) => selected(tx).execute() },
  first: { read: (tx) => selected(tx).first() },
  count: { read: (tx) => selected(tx).count() },
  exists: { read: (tx) => selected(tx).exists() },
  executeChecked: { read: (tx) => selected(tx).executeChecked(1) },
  checkSqlNamesBeforeExecution: { notACall: NO_STATEMENT },
  executeOn: { read: (tx) => selected(tx).executeOn(heldTransaction(tx)) },
  oneStatementBatchProvenance: { notACall: NO_STATEMENT },
  toNodeCandidateSelection: { notACall: NO_STATEMENT },
  compileOneStatementBatchItem: { notACall: NO_STATEMENT },
  paginate: { read: (tx) => selected(tx).paginate({ first: 1 }) },
  page: { read: (tx) => selected(tx).page({ first: 1 }).execute() },
  stream: {
    read: (tx) =>
      (
        selected(tx).stream({
          batchSize: 1,
        }) as unknown as AsyncIterable<unknown>
      )
        [Symbol.asyncIterator]()
        .next(),
  },
};

/** Terminals of the other query shapes a transaction's builder produces. */
const QUERY_TERMINALS: Readonly<Record<string, Disposition>> = {
  "builder.count": { read: (tx) => items(tx).count() },
  "builder.exists": { read: (tx) => items(tx).exists() },
  "prepared.execute": { read: (tx) => selected(tx).prepare().execute() },
  "union.execute": {
    read: (tx) => selected(tx).union(selected(tx)).execute(),
  },
  "aggregate.execute": {
    read: (tx) =>
      items(tx)
        .groupBy("item", "group")
        .aggregate({ group: field("item", "group"), total: count("item") })
        .execute(),
  },
  "projection.execute": {
    read: (tx) =>
      items(tx)
        .project((fields) => ({ label: fields.item.label }))
        .execute(),
  },
  "projection.count": {
    read: (tx) =>
      items(tx)
        .project((fields) => ({ label: fields.item.label }))
        .count(),
  },
  "relation.execute": {
    read: (tx) =>
      items(tx)
        .project((fields) => ({ label: fields.item.label }))
        .asRelation()
        .map((row) => row.label)
        .execute(),
  },
  "projection.executeOn": {
    read: (tx) =>
      items(tx)
        .project((fields) => ({ label: fields.item.label }))
        .executeOn(heldTransaction(tx)),
  },
  "relation.executeOn": {
    read: (tx) =>
      items(tx)
        .project((fields) => ({ label: fields.item.label }))
        .asRelation()
        .map((row) => row.label)
        .executeOn(heldTransaction(tx)),
  },
  "union.executeOn": {
    read: (tx) =>
      selected(tx).union(selected(tx)).executeOn(heldTransaction(tx)),
  },
  "aggregate.executeOn": {
    read: (tx) =>
      items(tx)
        .groupBy("item", "group")
        .aggregate({ group: field("item", "group"), total: count("item") })
        .executeOn(heldTransaction(tx)),
  },
  "edges.batchFindFrom.executeOn": {
    read: (tx) =>
      tx.edges.AdLink.batchFindFrom(S1).executeOn(heldTransaction(tx)),
  },
  "edges.batchFindTo.executeOn": {
    read: (tx) =>
      tx.edges.AdLink.batchFindTo(S2).executeOn(heldTransaction(tx)),
  },
  "edges.batchFindByEndpoints.executeOn": {
    read: (tx) =>
      tx.edges.AdLink.batchFindByEndpoints(S1, S2).executeOn(
        heldTransaction(tx),
      ),
  },
  "relation.prepared.execute": {
    read: (tx) =>
      items(tx)
        .project((fields) => ({ label: fields.item.label }))
        .asRelation()
        .map((row) => row.label)
        .prepare()
        .execute({}),
  },
};

/**
 * Context members invoked a second way, where that way runs other
 * statements: a composition subgraph fetches its closure first, then its
 * nodes and edges at once.
 */
const ALTERNATE_INVOCATIONS: Readonly<Record<string, Disposition>> = {
  "subgraph (composition)": {
    read: (tx) =>
      tx.subgraph(S1, { edges: ["AdLink"], composition: true } as never),
  },
};

type BatchReads = Parameters<Parameters<AdContext["batchOnce"]>[0]>[0];

/**
 * The read builder `tx.batchOnce()` hands its callback, captured without
 * running the batch: the callback throws once it holds the builder, so the
 * batch rejects before any statement.
 */
function batchReads(tx: AdContext): BatchReads {
  let captured: BatchReads | undefined;
  tx.batchOnce((read) => {
    captured = read;
    throw new Error("the builder is captured; the batch does not run");
  }).catch(() => {
    // The batch's own rejection: the capture above is all this wants.
  });
  return requireDefined(captured);
}

/**
 * A read the builder built, executed on its own: the builder's reads are
 * typed compile-only, yet each carries a runtime `execute()`, and that
 * execution is a read call of the session it was built in.
 */
function executeBuilt(read: object): Promise<unknown> {
  return (read as Readonly<{ execute: () => Promise<unknown> }>).execute();
}

/** The builder's members; each builds a read whose `execute()` is a call. */
const BATCH_READ_MEMBERS: Readonly<Record<string, Disposition>> = {
  neighbors: {
    read: (tx) =>
      executeBuilt(batchReads(tx).neighbors(S1, { edges: ["AdLink"] })),
  },
  countNeighbors: {
    read: (tx) =>
      executeBuilt(batchReads(tx).countNeighbors(S1, { edges: ["AdLink"] })),
  },
  subgraph: {
    read: (tx) =>
      executeBuilt(batchReads(tx).subgraph(S1, { edges: ["AdLink"] })),
  },
};

type Surface = Readonly<{
  name: string;
  members: (tx: AdContext) => readonly string[];
  table: Readonly<Record<string, Disposition>>;
  /**
   * Members a backend may lack: the read projection offers an optional
   * member only when the transaction implements it.
   */
  optional?: ReadonlySet<string>;
}>;

function ownKeys(value: object): readonly string[] {
  return Object.keys(value).toSorted();
}

function prototypeKeys(value: object): readonly string[] {
  return Object.getOwnPropertyNames(Object.getPrototypeOf(value)).toSorted();
}

const SURFACES: readonly Surface[] = [
  { name: "tx", members: (tx) => ownKeys(tx), table: CONTEXT_MEMBERS },
  {
    name: "tx.nodes.<Kind>",
    members: (tx) => ownKeys(tx.nodes.AdItem),
    table: NODE_COLLECTION_MEMBERS,
  },
  {
    name: "tx.edges.<Kind>",
    members: (tx) => ownKeys(tx.edges.AdLink),
    table: EDGE_COLLECTION_MEMBERS,
  },
  {
    name: "tx.identity",
    members: (tx) => ownKeys(tx.identity),
    table: IDENTITY_MEMBERS,
  },
  {
    name: "tx.backend",
    members: (tx) => ownKeys(tx.backend),
    table: BACKEND_MEMBERS,
    optional: new Set([
      "tableNames",
      "fulltextStrategy",
      "vectorStrategy",
      "getNodes",
      "getEdges",
      "findNodesAcrossKinds",
      "findActiveEdgesBySourceV1",
      "findEdgesAcrossKinds",
      "compileSql",
    ]),
  },
  {
    name: "tx.batchOnce(read)",
    members: (tx) => ownKeys(batchReads(tx)),
    table: BATCH_READ_MEMBERS,
  },
  {
    name: "tx.query()...select()",
    members: (tx) => prototypeKeys(selected(tx)),
    table: QUERY_MEMBERS,
  },
];

type Call = Readonly<{
  name: string;
  kind: "read" | "write" | "synchronous";
  invoke: Invoke;
  /** Whether `tx` offers the member (an optional one may be absent). */
  offered: (tx: AdContext) => boolean;
}>;

function callsOf(
  table: Readonly<Record<string, Disposition>>,
  prefix: string,
  offered: (tx: AdContext, member: string) => boolean,
) {
  return Object.entries(table).flatMap(([member, disposition]): Call[] => {
    const name = `${prefix}.${member}`;
    const call = { name, offered: (tx: AdContext) => offered(tx, member) };
    if ("read" in disposition)
      return [{ ...call, kind: "read", invoke: disposition.read }];
    if ("write" in disposition)
      return [{ ...call, kind: "write", invoke: disposition.write }];
    if ("synchronous" in disposition)
      return [
        { ...call, kind: "synchronous", invoke: disposition.synchronous },
      ];
    return [];
  });
}

const CALLS: readonly Call[] = [
  ...SURFACES.flatMap((surface) =>
    callsOf(surface.table, surface.name, (tx, member) =>
      surface.members(tx).includes(member),
    ),
  ),
  ...callsOf(QUERY_TERMINALS, "tx.query()", () => true),
  ...callsOf(ALTERNATE_INVOCATIONS, "tx", () => true),
];

/** What one call did when invoked: how it refused, and whether synchronously. */
type Invocation = Readonly<{
  outcome: Refusal;
  threwSynchronously: boolean;
}>;

async function invocationOf(call: () => unknown): Promise<Invocation> {
  let returned: unknown;
  try {
    returned = call();
  } catch (error) {
    return { outcome: typedErrorOf(error), threwSynchronously: true };
  }
  return {
    outcome: await refusalOf(Promise.resolve(returned)),
    threwSynchronously: false,
  };
}

/**
 * What the traced backend does once each of a transaction's statements has
 * resolved, before the TypeGraph code that issued it resumes: nothing, until
 * a case sets a hook, which is handed the statement's position in the trace.
 */
type StatementControl = Readonly<{
  set: (hook: ((index: number) => void | Promise<void>) | undefined) => void;
}>;

type Harness = Readonly<{
  control: StatementControl;
  trace: readonly TracedCall[];
  statements: ReturnType<typeof savepointStatements>;
}>;

/** A store created by `create` over a traced backend, and its harness. */
async function tracedStore<Store>(
  context: IntegrationTestContext,
  create: (backend: GraphBackend) => Promise<Store>,
): Promise<Readonly<{ store: Store; harness: Harness }>> {
  const backend = context.getBackend();
  let hook: ((index: number) => void | Promise<void>) | undefined;
  const gated = gatedBackend(backend, {
    after: Object.fromEntries(
      GRAPH_BACKEND_PROJECTION_KEYS.map((key) => [
        key,
        (_args: readonly unknown[], index: number) => hook?.(index),
      ]),
    ),
  });
  const control: StatementControl = {
    set: (next) => {
      hook = next;
    },
  };
  return {
    store: await create(gated.backend),
    harness: {
      control,
      trace: gated.trace,
      statements: savepointStatements(backend),
    },
  };
}

/** A history store over a traced backend, with `s1`, `s2` and `l1`. */
async function setUp(context: IntegrationTestContext) {
  const graph = buildGraph();
  const { store, harness } = await tracedStore(context, async (backend) => {
    const [created] = await createStoreWithSchema(graph, backend, {
      history: true,
    });
    return created;
  });
  await store.nodes.AdItem.bulkCreate([
    { props: { label: "s1", group: "g" }, id: "s1" },
    { props: { label: "s2", group: "g" }, id: "s2" },
    { props: { label: "s3", group: "g" }, id: "s3" },
  ]);
  await store.edges.AdLink.create(S1, S2, {}, { id: "l1" });
  const fixture: Fixture = {
    anchor: requireDefined(await store.lineageRevisionNow()),
    graphId: graph.id,
  };
  return {
    store,
    fixture,
    harness,
    trace: harness.trace,
    statements: harness.statements,
  };
}

type UnitContext = Parameters<typeof savepointUnitEntry>[0];

/** A savepoint unit of a call of its own on `tx`'s session, which fails. */
async function siblingUnit(
  tx: UnitContext,
  harness: Harness,
): Promise<Readonly<{ unit: Refusal; unitStatements: readonly string[] }>> {
  const mark = harness.trace.length;
  const unit = await refusalOf(
    started(() => {
      const [operation] = savepointUnitEntry(tx);
      return runRecordedTransactionSavepoint(
        operation,
        operation.backend,
        harness.statements,
        "admission_audit_sibling",
        () => {
          throw new Error("the unit opened beside a running read");
        },
      );
    }),
  );
  return {
    unit,
    unitStatements: harness.trace.slice(mark).map((entry) => entry.member),
  };
}

/** `read` invoked now, as a promise that never throws synchronously. */
function started(read: () => unknown): Promise<unknown> {
  // The executor's throw rejects the promise.
  return new Promise((resolve) => {
    resolve(read());
  });
}

/**
 * `read` on `tx`, held once its statement at `position` (counted from zero,
 * in the order its statements resolve) has resolved, while a savepoint unit
 * of another call tries to open beside it: `paused` is false when `read`
 * settled first, having issued `position` statements or fewer.
 */
async function unitBesideStatement(
  tx: UnitContext,
  read: () => unknown,
  position: number,
  harness: Harness,
): Promise<
  Readonly<{
    paused: boolean;
    unit?: Refusal;
    unitStatements?: readonly string[];
    read: Refusal;
  }>
> {
  const held = createGate();
  const release = createGate();
  let earlier = position;
  harness.control.set(async () => {
    if (earlier > 0) {
      earlier -= 1;
      return;
    }
    harness.control.set(undefined);
    held.open();
    await release.opened;
  });
  const pending = refusalOf(started(read));
  const paused = await Promise.race([
    held.opened.then(() => true),
    pending.then(() => false),
  ]);
  if (!paused) {
    harness.control.set(undefined);
    return { paused, read: await pending };
  }
  const sibling = await siblingUnit(tx, harness);
  release.open();
  return { paused, ...sibling, read: await pending };
}

/** What a read held at any of its statements must observe. */
const REFUSED_BESIDE_THE_READ = {
  paused: true,
  unit: SIBLINGS_IN_FLIGHT_REFUSAL,
  unitStatements: [],
  read: { fulfilled: true },
} as const;

/** More statements than any audited read issues. */
const STATEMENT_BOUND = 64;

/**
 * Every position at which `read` was held and a unit beside it was not
 * refused, or `read` did not succeed: `read` run once per position, through
 * `runAt`, from its first statement to its last. `statements` is how many
 * `read` issued in the run that went past its end.
 */
async function admissionGapsOf(
  runAt: (
    check: (tx: UnitContext) => ReturnType<typeof unitBesideStatement>,
  ) => ReturnType<typeof unitBesideStatement>,
  read: (tx: UnitContext) => unknown,
  harness: Harness,
): Promise<Readonly<{ statements: number; gaps: readonly unknown[] }>> {
  const gaps: unknown[] = [];
  for (let position = 0; position < STATEMENT_BOUND; position += 1) {
    const observed = await runAt((tx) =>
      unitBesideStatement(tx, () => read(tx), position, harness),
    );
    if (!observed.paused) {
      if (!isDeepStrictEqual(observed.read, { fulfilled: true })) {
        gaps.push({ position, ...observed });
      }
      return { statements: position, gaps };
    }
    if (!isDeepStrictEqual(observed, REFUSED_BESIDE_THE_READ)) {
      gaps.push({ position, ...observed });
    }
  }
  return { statements: STATEMENT_BOUND, gaps };
}

/**
 * The first two statements of `read` that run at once, as positions counted
 * from `read`'s first: a statement, and the next one, issued before the first
 * had resolved. `undefined` when `read` issues its statements one at a time.
 */
async function firstConcurrentPair(
  read: () => unknown,
  harness: Harness,
): Promise<readonly [number, number] | undefined> {
  const start = harness.trace.length;
  let pair: readonly [number, number] | undefined;
  harness.control.set(async (index) => {
    // A macrotask is long enough for a statement started beside this one to
    // have been issued, on a driver that answers synchronously too.
    await new Promise((resolve) => setImmediate(resolve));
    if (pair === undefined && harness.trace.length > index + 1) {
      pair = [index - start, index + 1 - start];
    }
  });
  try {
    await refusalOf(started(read));
  } finally {
    harness.control.set(undefined);
  }
  return pair;
}

/** Whether a selector ran, and whether any of its runs found a unit could open. */
function selectorAnswers(answers: readonly boolean[] | undefined) {
  return {
    selectorRan: (answers?.length ?? 0) > 0,
    aUnitCouldOpen: answers?.includes(true) ?? false,
  };
}

const INJECTED_FAILURE = "the injected statement failure";

/**
 * `read`, whose statements at `pair` run at once: the second is held once
 * it has resolved, and the first then fails. Once every continuation of that
 * failure has run, a savepoint unit of another call tries to open; then the
 * held statement is released and `read` settles.
 */
async function unitBesideFailedFanOut(
  tx: UnitContext,
  read: () => unknown,
  pair: readonly [number, number],
  harness: Harness,
): Promise<
  Readonly<{
    unit: Refusal;
    unitStatements: readonly string[];
    read: Refusal;
  }>
> {
  const [failing, pending] = pair;
  const start = harness.trace.length;
  const siblingHeld = createGate();
  const release = createGate();
  const failed = createGate();
  const injected = new Error(INJECTED_FAILURE);
  harness.control.set(async (index) => {
    if (index === start + pending) {
      siblingHeld.open();
      await release.opened;
      return;
    }
    if (index === start + failing) {
      await siblingHeld.opened;
      failed.open();
      throw injected;
    }
  });
  const outcome = started(read).then(
    (): Refusal => ({ fulfilled: true }),
    (error: unknown): Refusal =>
      error === injected ? INJECTED_FAILURE : typedErrorOf(error),
  );
  try {
    await failed.opened;
    // Every continuation the failure schedules has run by the next
    // macrotask: a read that let its admission go with the failure has.
    await new Promise((resolve) => setImmediate(resolve));
    const sibling = await siblingUnit(tx, harness);
    release.open();
    return { ...sibling, read: await outcome };
  } finally {
    release.open();
    harness.control.set(undefined);
  }
}

const Source = defineNode("AdSource", {
  schema: z.object({
    label: z.string(),
    retracted: z.boolean().default(false),
  }),
});
const Fact = defineNode("AdFact", { schema: z.object({ label: z.string() }) });
const Justification = defineNode("AdJustification", {
  schema: z.object({ label: z.string() }),
});
const premiseOf = defineEdge("adPremiseOf");
const derives = defineEdge("adDerives");

function buildProvenanceGraph() {
  graphCounter += 1;
  return defineGraph({
    id: `transaction_call_admission_provenance_${graphCounter}`,
    nodes: {
      AdSource: { type: Source },
      AdFact: { type: Fact },
      AdJustification: { type: Justification },
    },
    edges: {
      adPremiseOf: { type: premiseOf, from: [Source], to: [Justification] },
      adDerives: { type: derives, from: [Justification], to: [Fact] },
    },
  });
}

/** A history store with one fact its one source supports, and its capability. */
async function provenanceSetUp(context: IntegrationTestContext) {
  const graph = buildProvenanceGraph();
  const { store, harness } = await tracedStore(context, async (backend) => {
    const [created] = await createStoreWithSchema(graph, backend, {
      history: true,
    });
    return created;
  });
  const source = await store.nodes.AdSource.create(
    { label: "source", retracted: false },
    { id: "source" },
  );
  const fact = await store.nodes.AdFact.create(
    { label: "fact" },
    { id: "fact" },
  );
  const justification = await store.nodes.AdJustification.create(
    { label: "justification" },
    { id: "justification" },
  );
  await store.edges.adPremiseOf.create(source, justification, {});
  await store.edges.adDerives.create(justification, fact, {});
  const provenance = createRetractionCapability(store, {
    source: { kind: "AdSource" },
    justification: { kind: "AdJustification" },
    fact: { kinds: ["AdFact"] },
    premiseOf: { kind: "adPremiseOf" },
    derives: { kind: "adDerives" },
  });
  return { store, harness, provenance, fact };
}

export function registerTransactionCallAdmissionTests(
  context: IntegrationTestContext,
): void {
  describe("transaction call admission", () => {
    it("gives every member of a transaction context a disposition", async () => {
      const { store } = await setUp(context);
      const undisposed = await store.transactionWithReceipt(async (tx) => {
        const scoped = await tx.measure((inner) =>
          Promise.resolve(
            ownKeys(inner).filter((key) => !(key in CONTEXT_MEMBERS)),
          ),
        );
        return {
          ...Object.fromEntries(
            SURFACES.map((surface) => [
              surface.name,
              surface
                .members(loose(tx))
                .filter((member) => !(member in surface.table)),
            ]),
          ),
          "tx.measure() scope": scoped.result,
        };
      });
      expect(undisposed.result).toEqual({
        ...Object.fromEntries(SURFACES.map((surface) => [surface.name, []])),
        "tx.measure() scope": [],
      });
      // And every disposition names a member that exists.
      const stale = await store.transactionWithReceipt((tx) =>
        Promise.resolve(
          SURFACES.flatMap((surface) => {
            const members = new Set(surface.members(loose(tx)));
            return Object.keys(surface.table)
              .filter(
                (member) =>
                  !members.has(member) &&
                  surface.optional?.has(member) !== true,
              )
              .map((member) => `${surface.name}.${member}`);
          }),
        ),
      );
      expect(stale.result).toEqual([]);
    });

    it("refuses every call that starts inside another call's savepoint unit, before any statement", async () => {
      const { store, fixture, trace, statements } = await setUp(context);
      const observed: Record<string, unknown> = {};
      let offered: readonly Call[] = [];
      await store.transactionWithReceipt(async (tx) => {
        offered = CALLS.filter((call) => call.offered(loose(tx)));
        const scoped = await tx.measure((inner) => Promise.resolve(inner));
        const contexts = [
          ["tx", loose(tx)],
          ["scope", loose(scoped.result)],
        ] as const;
        const [operation] = savepointUnitEntry(tx);
        await refusalOf(
          runRecordedTransactionSavepoint(
            operation,
            operation.backend,
            statements,
            "admission_audit_unit",
            async () => {
              for (const [label, target] of contexts) {
                for (const call of CALLS.filter((entry) =>
                  entry.offered(target),
                )) {
                  const mark = trace.length;
                  const invocation = await invocationOf(() =>
                    call.invoke(target, fixture),
                  );
                  observed[`${label}: ${call.name}`] = {
                    ...invocation,
                    statements: trace.slice(mark).map((entry) => entry.member),
                  };
                }
              }
              throw new Error("the audit's unit rolls back");
            },
          ),
        );
      });
      const refused = (call: Call) => ({
        outcome: SAVEPOINT_OPEN_REFUSAL,
        // A synchronous member refuses synchronously; every other returns a
        // promise that rejects.
        threwSynchronously: call.kind === "synchronous",
        statements: [],
      });
      expect(observed).toEqual(
        Object.fromEntries(
          ["tx", "scope"].flatMap((label) =>
            offered.map((call) => [`${label}: ${call.name}`, refused(call)]),
          ),
        ),
      );
    });

    it("runs a read's result selectors and relation mappers inside its call, so a unit one tries to open is refused", async () => {
      const { store, harness } = await setUp(context);
      // Whether a unit of another call could open, asked from inside the
      // selector each time it runs once the read's statement has resolved.
      const observed: Record<string, boolean[]> = {};
      await store.transaction(async (tx) => {
        const [operation] = savepointUnitEntry(tx);
        let armedFor: string | undefined;
        const selecting = () =>
          items(loose(tx)).select((select) => {
            if (armedFor !== undefined) {
              (observed[armedFor] ??= []).push(unitMayOpen(operation));
            }
            return select.item.id;
          });
        // A relation's mapper is a result selector too, run on each decoded row.
        const mapping = () =>
          items(loose(tx))
            .project((ctx) => ({ label: ctx.item.label }))
            .asRelation()
            .map((row) => {
              if (armedFor !== undefined) {
                (observed[armedFor] ??= []).push(unitMayOpen(operation));
              }
              return row.label;
            });
        const reads = {
          execute: () => selecting().execute(),
          batchOnce: () => tx.batchOnce(() => [selecting()] as const),
          "relation execute": () => mapping().execute(),
          "prepared relation execute": () => mapping().prepare().execute({}),
        } as const;
        for (const [name, read] of Object.entries(reads)) {
          harness.control.set(() => {
            armedFor = name;
          });
          await read();
          harness.control.set(undefined);
          armedFor = undefined;
        }
      });
      const reads = [
        "execute",
        "batchOnce",
        "relation execute",
        "prepared relation execute",
      ] as const;
      expect(
        Object.fromEntries(
          reads.map((name) => [name, selectorAnswers(observed[name])]),
        ),
      ).toEqual(
        Object.fromEntries(
          reads.map((name) => [
            name,
            { selectorRan: true, aUnitCouldOpen: false },
          ]),
        ),
      );
    });

    it("holds every read in flight from its first statement through its last, refusing a unit beside it at each", async () => {
      const { store, fixture, harness } = await setUp(context);
      const observed: Record<string, unknown> = {};
      let reads: readonly Call[] = [];
      await store.transaction(async (tx) => {
        reads = CALLS.filter(
          (call) => call.kind === "read" && call.offered(loose(tx)),
        );
        for (const call of reads) {
          const { statements, gaps } = await admissionGapsOf(
            (check) => check(tx),
            (target) => call.invoke(loose(target), fixture),
            harness,
          );
          observed[call.name] = { issuedStatements: statements > 0, gaps };
        }
      });
      expect(observed).toEqual(
        Object.fromEntries(
          reads.map((call) => [
            call.name,
            { issuedStatements: true, gaps: [] },
          ]),
        ),
      );
    });

    it("holds a read that runs statements at once in flight until every one settles, and rejects with the statement's own failure", async () => {
      const { store, fixture, harness } = await setUp(context);
      const offeredNames: string[] = [];
      await store.transaction((tx) => {
        for (const call of CALLS) {
          if (call.kind === "read" && call.offered(loose(tx))) {
            offeredNames.push(call.name);
          }
        }
        return Promise.resolve();
      });
      // `harness` decorates every read/raw member, which is effect-bearing
      // under CONTRACT.md Terms + G2; injecting a statement failure therefore
      // dooms each transaction at settlement while the failing fan-out still
      // rejects with the injected error and emits no unit statements.
      const observed: Record<string, unknown> = {};
      for (const name of offeredNames) {
        const call = requireDefined(CALLS.find((entry) => entry.name === name));
        const failureState = { ranFailure: false };
        const outcome = await store
          .transaction(async (tx) => {
            const read = () => call.invoke(loose(tx), fixture);
            const pair = await firstConcurrentPair(read, harness);
            if (pair === undefined) return;
            failureState.ranFailure = true;
            observed[name] = await unitBesideFailedFanOut(
              tx,
              read,
              pair,
              harness,
            );
          })
          .then(
            () => "committed" as const,
            (error: unknown) => error,
          );
        expect(
          failureState.ranFailure ?
            outcome instanceof TransactionDoomedError
          : outcome === "committed",
        ).toBe(true);
      }
      // The reads known to run two statements at once are among them, so the
      // case cannot pass by finding none.
      expect(Object.keys(observed)).toEqual(
        expect.arrayContaining([
          "tx.subgraph (composition)",
          "tx.identity.areDifferent",
        ]),
      );
      const doomedByDecoratedRead = {
        error: "TransactionDoomedError",
        code: "TRANSACTION_DOOMED",
        details: {},
        cause: `Error: ${INJECTED_FAILURE}`,
      };
      expect(observed).toEqual(
        Object.fromEntries(
          Object.keys(observed).map((name) => [
            name,
            {
              unit:
                name === "tx.subgraph (composition)" ?
                  doomedByDecoratedRead
                : SIBLINGS_IN_FLIGHT_REFUSAL,
              unitStatements: [],
              read: INJECTED_FAILURE,
            },
          ]),
        ),
      );
    });

    it("holds a fan-out in flight when one of its branches throws synchronously beside a pending one", async () => {
      // Point reads only (no `getNodes`), so `getByIds` fans out one `getNode`
      // per id. The first is held pending; the second throws synchronously,
      // as a backend member breaking its promise contract does.
      const held = createGate();
      const release = createGate();
      const thrown = new Error("the synchronous backend failure");
      let armed = false;
      let invoked = 0;
      function pointReads(raw: TransactionBackend): TransactionBackend {
        const target = projectBackendWithout(raw, [
          "getNodes",
        ]) as unknown as TransactionBackend;
        return deriveBackend(target, {
          getNode: (graphId, kind, id) => {
            if (!armed) return target.getNode(graphId, kind, id);
            invoked += 1;
            if (invoked === 1) {
              held.open();
              return release.opened.then(() =>
                target.getNode(graphId, kind, id),
              );
            }
            throw thrown;
          },
        });
      }
      const root = projectBackendWithout(context.getBackend(), [
        "getNodes",
      ]) as unknown as GraphBackend;
      const backend = deriveBackend(root, {
        transaction: (callback, options) =>
          root.transaction((raw) => callback(pointReads(raw)), options),
      });
      const [store] = await createStoreWithSchema(buildGraph(), backend, {
        history: true,
      });
      await store.nodes.AdItem.bulkCreate([
        { props: { label: "s1", group: "g" }, id: "s1" },
        { props: { label: "s2", group: "g" }, id: "s2" },
        { props: { label: "s3", group: "g" }, id: "s3" },
      ]);
      // `pointReads` decorates `getNode`, which is effect-bearing under
      // CONTRACT.md Terms + G2; its synchronous failure therefore dooms the
      // transaction at settlement.
      let observed:
        | Readonly<{
            settledBeforeItsPendingRead: boolean;
            unit: Refusal;
            read: Refusal;
          }>
        | undefined;
      await expect(
        store.transaction(async (tx) => {
          armed = true;
          let readSettled = false;
          const read = refusalOf(
            started(() => tx.nodes.AdItem.getByIds([S1.id, S2.id])),
          ).finally(() => {
            readSettled = true;
          });
          await held.opened;
          // Every continuation of the synchronous throw has run by the next
          // macrotask: a fan-out that let its admission go with it has.
          await new Promise((resolve) => setImmediate(resolve));
          armed = false;
          const settledBeforeItsPendingRead = readSettled;
          const unit = await refusalOf(
            tx.nodes.AdItem.bulkHardDelete([asNodeId<typeof AdItem>("s3")]),
          );
          release.open();
          observed = { settledBeforeItsPendingRead, unit, read: await read };
        }),
      ).rejects.toBeInstanceOf(TransactionDoomedError);
      // `pointReads` decorates `getNode` (effect-bearing under CONTRACT.md
      // Terms + G2), so its synchronous throw immediately dooms the
      // transaction; the later `bulkHardDelete` is refused with
      // `TransactionDoomedError` (carrying the synchronous throw as cause)
      // while `settledBeforeItsPendingRead: false` still proves the fan-out
      // remained in flight until the pending branch settled.
      expect(observed).toEqual({
        settledBeforeItsPendingRead: false,
        unit: {
          error: "TransactionDoomedError",
          code: "TRANSACTION_DOOMED",
          details: {},
          cause: String(thrown),
        },
        read: String(thrown),
      });
      // The refused delete removed nothing.
      expect(await store.nodes.AdItem.getById(asNodeId("s3"))).toBeDefined();
    });

    it("keeps ordinary overlap available while refusing hard deletes without rollback control", async () => {
      // Neither root nor transaction can open a savepoint. The hard-delete
      // unit refuses for its missing rollback boundary, while an ordinary
      // write can still run alongside the held read.
      let hold: (() => Promise<void>) | undefined;
      const root = projectBackendWithout(context.getBackend(), [
        "executeStatement",
      ]) as unknown as GraphBackend;
      // Only pause the `getNode` call used to hold the concurrent read open,
      // leaving `getNodes`/`getEdges` bundled so `bulkHardDelete` refuses
      // without effect and keeps the transaction usable (CONTRACT.md G1).
      const backend = deriveBackend(root, {
        transaction: (callback, options) =>
          root.transaction((raw) => {
            const stripped = projectBackendWithout(raw, [
              "executeStatement",
            ]) as unknown as TransactionBackend;
            return callback(
              deriveBackend(stripped, {
                async getNode(graphId, kind, id) {
                  const row = await stripped.getNode(graphId, kind, id);
                  const held = hold;
                  hold = undefined;
                  if (held !== undefined) await held();
                  return row;
                },
              }),
            );
          }, options),
      });
      // Operational Identity needs statement execution: a plain graph.
      graphCounter += 1;
      const graph = defineGraph({
        id: `transaction_call_admission_plain_${graphCounter}`,
        nodes: { AdItem: { type: AdItem } },
        edges: { AdLink: { type: AdLink, from: [AdItem], to: [AdItem] } },
      });
      const [store] = await createStoreWithSchema(graph, backend);
      await store.nodes.AdItem.bulkCreate([
        { props: { label: "s1", group: "g" }, id: "s1" },
        { props: { label: "s2", group: "g" }, id: "s2" },
        { props: { label: "s3", group: "g" }, id: "s3" },
      ]);
      await store.edges.AdLink.create(S1, S2, {}, { id: "l1" });
      const observed = await store.transaction(async (tx) => {
        const held = createGate();
        const release = createGate();
        hold = async () => {
          held.open();
          await release.opened;
        };
        const read = refusalOf(started(() => tx.nodes.AdItem.getById(S1_ID)));
        await held.opened;
        const nodeDelete = await refusalOf(
          tx.nodes.AdItem.bulkHardDelete([asNodeId<typeof AdItem>("s3")]),
        );
        const edgeDelete = await refusalOf(
          tx.edges.AdLink.bulkHardDelete([L1_ID]),
        );
        const ordinary = await refusalOf(
          tx.nodes.AdItem.create(
            { label: "ordinary", group: "g" },
            { id: "ordinary" },
          ),
        );
        release.open();
        return { nodeDelete, edgeDelete, ordinary, read: await read };
      });
      const missingRollback = {
        error: "UnsupportedBackendCapabilityError",
        code: "UNSUPPORTED_BACKEND_CAPABILITY",
        details: { capability: "transaction rollback control" },
      };
      expect(observed).toEqual({
        nodeDelete: missingRollback,
        edgeDelete: missingRollback,
        ordinary: { fulfilled: true },
        read: { fulfilled: true },
      });
      expect(await store.nodes.AdItem.getById(asNodeId("s3"))).toBeDefined();
      expect(await store.edges.AdLink.getById(L1_ID)).toBeDefined();
      expect(
        await store.nodes.AdItem.getById(asNodeId("ordinary")),
      ).toBeDefined();
    });

    it("releases a read whose statement handle fails to build, so a unit can open once it has rejected", async () => {
      // A getter the decoration reads on the transaction handle fails while
      // armed, so a hook-observed read that decorates the handle as it is
      // entered fails there. The decoration reads `executeRaw` and
      // `compileSql` once each; the getter is put on whichever the driver's
      // handle has. A collection's filtered read compiles a query built over
      // the context's doomed-transaction guard, a different object from the
      // handle its operation holds, so it decorates that handle at admission
      // rather than reusing a decoration built earlier.
      const failure = new Error("the handle's getter fails");
      let armed = false;
      function failingHandle(raw: TransactionBackend): TransactionBackend {
        const member =
          raw.executeRaw === undefined ? "compileSql" : "executeRaw";
        const value: unknown = raw[member];
        if (value === undefined) {
          throw new Error(
            "The transaction handle offers neither executeRaw nor compileSql.",
          );
        }
        const overrides = {};
        Object.defineProperty(overrides, member, {
          enumerable: true,
          get() {
            if (armed) throw failure;
            return value;
          },
        });
        return deriveBackend(raw, overrides);
      }
      const root = context.getBackend();
      const backend = deriveBackend(root, {
        transaction: (callback, options) =>
          root.transaction((raw) => callback(failingHandle(raw)), options),
      });
      const [store] = await createStoreWithSchema(buildGraph(), backend, {
        history: true,
        hooks: {
          onQueryStart: () => {
            // Observing queries is what decorates a read's handle.
          },
        },
      });
      await store.nodes.AdItem.bulkCreate([
        { props: { label: "s1", group: "g" }, id: "s1" },
        { props: { label: "s2", group: "g" }, id: "s2" },
      ]);
      const observed = await store.transaction(async (tx) => {
        armed = true;
        let read: Refusal;
        try {
          read = await refusalOf(
            started(() =>
              tx.nodes.AdItem.find({
                where: (item) => item.group.eq("g"),
              }),
            ),
          );
        } finally {
          armed = false;
        }
        return {
          read,
          unit: await refusalOf(
            tx.nodes.AdItem.bulkHardDelete([asNodeId<typeof AdItem>("s2")]),
          ),
        };
      });
      // The read failed where its handle was decorated, at admission: the
      // case reached the path it guards. A unit then opens beside nothing.
      expect(observed).toEqual({
        read: String(failure),
        unit: { fulfilled: true },
      });
    });

    it("holds provenance's reads in a caller's transaction in flight across their fences and every support read", async () => {
      const { store, harness, provenance, fact } =
        await provenanceSetUp(context);
      const reads = {
        "provenance.holding(tx)": (tx: UnitContext) =>
          provenance.holding(tx as never),
        "provenance.assertHolds(tx)": (tx: UnitContext) =>
          provenance.assertHolds(tx as never, [fact]),
      } as const;
      const observed: Record<string, unknown> = {};
      for (const [name, read] of Object.entries(reads)) {
        // A transaction per position: the fences a read takes are reused
        // once its transaction holds them.
        const { statements, gaps } = await admissionGapsOf(
          (check) => store.transaction((tx) => check(tx)),
          read,
          harness,
        );
        let fanOut: unknown;
        const fanOutState = { ranFailedFanOut: false };
        const fanOutOutcome = await store
          .transaction(async (tx) => {
            const pair = await firstConcurrentPair(() => read(tx), harness);
            if (pair === undefined) {
              fanOut = "one statement at a time";
              return;
            }
            fanOutState.ranFailedFanOut = true;
            fanOut = await unitBesideFailedFanOut(
              tx,
              () => read(tx),
              pair,
              harness,
            );
          })
          .then(
            () => "committed" as const,
            (error: unknown) => error,
          );
        // `tracedStore` decorates named read members (`getNodes`/`findEdges`),
        // which are effect-bearing under CONTRACT.md Terms + G2; injecting a
        // failure during `unitBesideFailedFanOut` therefore dooms settlement.
        expect(
          fanOutOutcome instanceof TransactionDoomedError ? "doomed" : (
            fanOutOutcome
          ),
        ).toBe(fanOutState.ranFailedFanOut ? "doomed" : "committed");
        observed[name] = {
          issuedStatements: statements > 1,
          gaps,
          fanOut,
        };
      }
      const failedFanOut = {
        unit: SIBLINGS_IN_FLIGHT_REFUSAL,
        unitStatements: [],
        read: INJECTED_FAILURE,
      };
      expect(observed).toEqual({
        "provenance.holding(tx)": {
          issuedStatements: true,
          gaps: [],
          fanOut: failedFanOut,
        },
        "provenance.assertHolds(tx)": {
          issuedStatements: true,
          gaps: [],
          // Its support closure loads one statement at a time.
          fanOut: "one statement at a time",
        },
      });
    });
  });
}
