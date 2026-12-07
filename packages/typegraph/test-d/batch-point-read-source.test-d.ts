/**
 * Type-level contract for the keyed batch-point read sources (B1b-O3).
 *
 * Each reader's alias admits only its own statement keys inside the reader
 * body and when binding bundle extras, while admitting both an `Operation`
 * and a `GraphBackend` at call sites.
 */
import { expectAssignable } from "tsd";

import { bindExtraIfReachable } from "../src/backend/capabilities/bind";
import {
  BATCH_POINT_READ,
  ENDPOINT_SET_READ,
} from "../src/backend/capabilities/bundle-registry";
import type { BundleVerdictOf } from "../src/backend/capabilities/resolve";
import { dispatch, type Operation } from "../src/backend/statements";
import type { GraphBackend, InsertNodeParams } from "../src/backend/types";
import type { GraphDef } from "../src/core/define-graph";
import type { MergePlanWrites } from "../src/graph-merge/plan-schema";
import { readPlannedEdgeRows } from "../src/graph-merge/plan-structure";
import {
  type EdgeBatchReadSource,
  type EndpointEdgeReadSource,
  type FindEdgeRowsByEndpointsParams,
  findEdgeRowsByEndpoints,
  getEdgeRowsByIds,
} from "../src/store/edge-fetch";
import {
  getNodeRowsByIds,
  type NodeBatchReadSource,
} from "../src/store/node-fetch";
import type { Store } from "../src/store/store";

declare const operation: Operation;
declare const graphBackend: GraphBackend;
declare const store: Store<GraphDef>;
declare const writes: MergePlanWrites;
declare const batchVerdict: BundleVerdictOf<typeof BATCH_POINT_READ>;
declare const endpointVerdict: BundleVerdictOf<typeof ENDPOINT_SET_READ>;
declare const insertNodeParams: InsertNodeParams;
declare const endpointParams: FindEdgeRowsByEndpointsParams;

export function nodeBatchSourcePins(source: NodeBatchReadSource): void {
  void dispatch(source, "getNode", "graph", "Person", "n1");
  void bindExtraIfReachable(
    source,
    batchVerdict.extras.getNodes,
    BATCH_POINT_READ.id,
  );
  // @ts-expect-error NodeBatchReadSource does not admit getEdge
  void dispatch(source, "getEdge", "graph", "e1");
  void bindExtraIfReachable(
    // @ts-expect-error NodeBatchReadSource does not admit getEdges bindings
    source,
    batchVerdict.extras.getEdges,
    BATCH_POINT_READ.id,
  );
}

export function edgeBatchSourcePins(source: EdgeBatchReadSource): void {
  void dispatch(source, "getEdge", "graph", "e1");
  void bindExtraIfReachable(
    source,
    batchVerdict.extras.getEdges,
    BATCH_POINT_READ.id,
  );
  // @ts-expect-error EdgeBatchReadSource does not admit insertNode
  void dispatch(source, "insertNode", insertNodeParams);
  void bindExtraIfReachable(
    // @ts-expect-error EdgeBatchReadSource does not admit getNodes bindings
    source,
    batchVerdict.extras.getNodes,
    BATCH_POINT_READ.id,
  );
}

export function endpointEdgeSourcePins(source: EndpointEdgeReadSource): void {
  void dispatch(source, "findEdgesByKind", {
    graphId: "graph",
    kind: "knows",
  });
  void bindExtraIfReachable(
    source,
    endpointVerdict.extras.findEdgesByEndpointSet,
    ENDPOINT_SET_READ.id,
  );
  // @ts-expect-error EndpointEdgeReadSource does not admit getNode
  void dispatch(source, "getNode", "graph", "Person", "n1");
  void bindExtraIfReachable(
    // @ts-expect-error EndpointEdgeReadSource does not admit getNodes bindings
    source,
    batchVerdict.extras.getNodes,
    BATCH_POINT_READ.id,
  );
}

expectAssignable<NodeBatchReadSource>(operation);
expectAssignable<NodeBatchReadSource>(graphBackend);
expectAssignable<EdgeBatchReadSource>(operation);
expectAssignable<EdgeBatchReadSource>(graphBackend);
expectAssignable<EndpointEdgeReadSource>(operation);
expectAssignable<EndpointEdgeReadSource>(graphBackend);

void getNodeRowsByIds(operation, batchVerdict, "graph", "Person", ["n1"]);
void getNodeRowsByIds(graphBackend, batchVerdict, "graph", "Person", ["n1"]);
void getEdgeRowsByIds(operation, batchVerdict, "graph", ["e1"]);
void getEdgeRowsByIds(graphBackend, batchVerdict, "graph", ["e1"]);
void findEdgeRowsByEndpoints(operation, endpointVerdict, endpointParams);
void findEdgeRowsByEndpoints(graphBackend, endpointVerdict, endpointParams);
void readPlannedEdgeRows(store, operation, writes);
void readPlannedEdgeRows(store, graphBackend, writes);
