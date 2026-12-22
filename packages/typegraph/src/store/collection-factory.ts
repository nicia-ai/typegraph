/**
 * Collection Factory for Store
 *
 * Creates typed node and edge collection proxies for both
 * Store and TransactionContext to reduce code duplication.
 */
import {
  type BATCH_POINT_READ,
  type ENDPOINT_SET_READ,
} from "../backend/capabilities/bundle-registry";
import { type BundleVerdictOf } from "../backend/capabilities/resolve";
import { type GraphDef } from "../core/define-graph";
import { KindNotFoundError } from "../errors";
import { type KindRegistry } from "../registry/kind-registry";
import { createEdgeCollection, createNodeCollection } from "./collections";
import { type EdgeOperationPort } from "./edge-operation-port";
import { type NodeOperationPort } from "./node-operation-port";
import type {
  EntryScope,
  Operation,
  StatementBackend,
} from "./operation-scope";
import type { TransactionReceiptRecorder } from "./transaction-receipt";
import { type GraphEdgeCollections, type GraphNodeCollections } from "./types";

/**
 * Creates a typed node collections proxy.
 *
 * The proxy dynamically creates NodeCollection instances for each node kind
 * when accessed.
 */
export function createNodeCollectionsProxy<G extends GraphDef>(
  graph: G,
  graphId: string,
  registry: KindRegistry,
  backend: StatementBackend,
  writes: EntryScope,
  batchPointRead: BundleVerdictOf<typeof BATCH_POINT_READ>,
  operations: NodeOperationPort<G> | (() => NodeOperationPort<G>),
  parent?: Operation,
  receiptRecorders: readonly TransactionReceiptRecorder[] = [],
): GraphNodeCollections<G> {
  let resolvedOperations: NodeOperationPort<G> | undefined;
  const collectionCache = new Map<string, unknown>();

  // The proxy dynamically returns typed collections for each key.
  // Type assertions are necessary because the proxy pattern doesn't preserve
  // the relationship between keys and their specific node types at compile time.
  return new Proxy({} as unknown as GraphNodeCollections<G>, {
    get: (_, kind: string) => {
      if (!Object.hasOwn(graph.nodes, kind)) {
        throw new KindNotFoundError(kind, "node");
      }

      const cached = collectionCache.get(kind);
      if (cached !== undefined) {
        return cached;
      }

      const collection = createNodeCollection(
        {
          graphId,
          kind,
          backend,
          writes,
          ...(parent === undefined ? {} : { parent }),
          receiptRecorders,
          batchPointRead,
        },
        (resolvedOperations ??=
          typeof operations === "function" ? operations() : operations),
      );
      collectionCache.set(kind, collection);
      return collection;
    },
  });
}

/**
 * Creates a typed edge collections proxy.
 *
 * The proxy dynamically creates EdgeCollection instances for each edge kind
 * when accessed.
 */
export function createEdgeCollectionsProxy<G extends GraphDef>(
  graph: G,
  graphId: string,
  registry: KindRegistry,
  backend: StatementBackend,
  writes: EntryScope,
  batchPointRead: BundleVerdictOf<typeof BATCH_POINT_READ>,
  endpointSetRead: BundleVerdictOf<typeof ENDPOINT_SET_READ>,
  operations: EdgeOperationPort<G> | (() => EdgeOperationPort<G>),
  parent?: Operation,
  receiptRecorders: readonly TransactionReceiptRecorder[] = [],
): GraphEdgeCollections<G> {
  let resolvedOperations: EdgeOperationPort<G> | undefined;
  const collectionCache = new Map<string, unknown>();

  // The proxy dynamically returns typed collections for each key.
  // Type assertions are necessary because the proxy pattern doesn't preserve
  // the relationship between keys and their specific edge types at compile time.
  return new Proxy({} as unknown as GraphEdgeCollections<G>, {
    get: (_, kind: string) => {
      if (!Object.hasOwn(graph.edges, kind)) {
        throw new KindNotFoundError(kind, "edge");
      }

      const cached = collectionCache.get(kind);
      if (cached !== undefined) {
        return cached;
      }

      const collection = createEdgeCollection(
        {
          graphId,
          kind,
          backend,
          writes,
          ...(parent === undefined ? {} : { parent }),
          receiptRecorders,
          batchPointRead,
          endpointSetRead,
        },
        (resolvedOperations ??=
          typeof operations === "function" ? operations() : operations),
      );
      collectionCache.set(kind, collection);
      return collection;
    },
  });
}
