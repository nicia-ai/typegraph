/**
 * Interchange between two copies of the same release loaded in one process.
 *
 * Two copies share runtime identity for Store operations through the runtime
 * port, but import, export, streaming interchange and an importer-owned
 * savepoint across two copies are unsupported. These pins record what main
 * does today on the paths named unsupported in the troubleshooting page, so
 * a change to any of them is seen:
 *
 * - `cross-copy-acyclic-edge-import`: an ordinary acyclic edge imported by
 *   another copy into a history Store runs behind the importer's own
 *   savepoint, which the Store's capture surface refuses
 *   (`RECORDED_CAPTURE_RAW_SQL_DISABLED`). `importGraph` imports nothing;
 *   `importGraphStream` has already committed the node chunk when the edge
 *   chunk is refused.
 * - `cross-copy-stream-serialized-wait`: a snapshot export streamed into
 *   another copy's `importGraphStream` over the same serialized connection is
 *   not refused: the importer's copy holds its own serialized-resource audits
 *   and stream-lease registry, so it cannot see the export's snapshot
 *   transaction, and its first chunk transaction waits on the connection that
 *   snapshot holds. The pin bounds the wait and then cancels the export so
 *   the connection is released.
 *
 * A durable Store operation (`operateStore`) another copy runs over this
 * copy's Store is refused before any statement: the evidence row is written
 * by a pre-commit hook the Store only runs when its own copy attached it, so
 * the other copy cannot prove the evidence commits with the mutation.
 */
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import {
  createStoreWithSchema,
  defineEdge,
  defineGraph,
  defineNode,
} from "../../../src";
import {
  deriveBackend,
  projectGraphBackend,
} from "../../../src/backend/derive-backend";
import { ConfigurationError, TypeGraphError } from "../../../src/errors";
import type * as GraphMergeModule from "../../../src/graph-merge";
import {
  captureStoreOperationTarget,
  getStoreOperation,
  operateStore,
  type StoreOperationApply,
  type StoreOperationRequest,
} from "../../../src/graph-merge";
import { isErr, unwrap } from "../../../src/graph-merge/result";
import type * as InterchangeModule from "../../../src/interchange";
import {
  exportGraphStream,
  FORMAT_VERSION,
  type GraphData,
  type GraphInterchangeChunk,
  type ImportOptions,
} from "../../../src/interchange";
import { requireDefined } from "../../../src/utils/presence";
import { createGate } from "../../concurrency-utils";
import { expectObservation } from "../../helpers/known-defect";
import { prefixedTableNames } from "../../helpers/traced-connection";
import type { IntegrationTestContext } from "./test-context";

const CcTask = defineNode("CcTask", {
  schema: z.object({ title: z.string() }),
});
const ccBlockedBy = defineEdge("ccBlockedBy", { schema: z.object({}) });

const acyclicGraph = defineGraph({
  id: "cross_copy_acyclic",
  nodes: { CcTask: { type: CcTask } },
  edges: {
    ccBlockedBy: {
      type: ccBlockedBy,
      from: [CcTask],
      to: [CcTask],
      acyclic: true,
    },
  },
});

const streamSourceGraph = defineGraph({
  id: "cross_copy_stream_source",
  nodes: { CcTask: { type: CcTask } },
  edges: {},
});

const streamTargetGraph = defineGraph({
  id: "cross_copy_stream_target",
  nodes: { CcTask: { type: CcTask } },
  edges: {},
});

const OPTIONS: ImportOptions = {
  onConflict: "error",
  onUnknownProperty: "error",
  validateReferences: true,
  batchSize: 100,
  refreshStatistics: false,
};

const NODES: GraphData["nodes"] = [
  { kind: "CcTask", id: "cc-a", properties: { title: "a" } },
  { kind: "CcTask", id: "cc-b", properties: { title: "b" } },
];

const EDGES: GraphData["edges"] = [
  {
    kind: "ccBlockedBy",
    id: "cc-a-b",
    from: { kind: "CcTask", id: "cc-a" },
    to: { kind: "CcTask", id: "cc-b" },
    properties: {},
  },
];

const ENVELOPE = {
  formatVersion: FORMAT_VERSION,
  exportedAt: "2026-01-01T00:00:00.000Z",
  source: { type: "external", description: "cross-copy import" },
} as const satisfies Omit<GraphData, "nodes" | "edges">;

/** A header, the node chunk, then the edge chunk: each chunk commits on its own. */
async function* acyclicChunks(): AsyncIterable<GraphInterchangeChunk> {
  await Promise.resolve();
  yield { type: "header", header: ENVELOPE };
  yield { type: "nodes", nodes: NODES };
  yield { type: "edges", edges: EDGES };
}

/** A fresh copy of the interchange module, as a second copy of the package loads it. */
async function loadOtherCopy(): Promise<typeof InterchangeModule> {
  vi.resetModules();
  return import("../../../src/interchange");
}

/** A fresh copy of the graph-merge module, as a second copy of the package loads it. */
async function loadOtherGraphMergeCopy(): Promise<typeof GraphMergeModule> {
  vi.resetModules();
  return import("../../../src/graph-merge");
}

const operationGraph = defineGraph({
  id: "cross_copy_operation",
  nodes: { CcTask: { type: CcTask } },
  edges: {},
});

const createTask: StoreOperationApply<typeof operationGraph> = async (
  tx,
  mutation,
) => {
  const command = z.object({ title: z.string() }).strict().parse(mutation);
  const node = await tx.nodes.CcTask.create({ title: command.title });
  return { id: node.id };
};

let operationTableSet = 0;

function operationTableNames() {
  operationTableSet += 1;
  return prefixedTableNames(
    `ccop_${String(process.pid)}_${String(operationTableSet)}`,
  );
}

function refusalCode(error: unknown): string {
  if (error instanceof ConfigurationError) {
    const code = error.details["code"];
    return typeof code === "string" ? code : error.code;
  }
  if (error instanceof TypeGraphError) return error.code;
  return String(error);
}

/**
 * How long the serialized-wait pin lets the import wait, from the moment its
 * chunk transaction asks for the connection, before it counts as waiting.
 */
const WAIT_BOUND_MS = 1500;

const PENDING = Symbol("pending");

/** `pending`'s outcome, or {@link PENDING} once `ms` pass first. */
async function settledWithin<T>(
  pending: Promise<T>,
  ms: number,
): Promise<Readonly<{ value: T } | { error: unknown }> | typeof PENDING> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const bound = new Promise<typeof PENDING>((resolve) => {
    timer = setTimeout(() => {
      resolve(PENDING);
    }, ms);
  });
  try {
    return await Promise.race([
      pending.then(
        (value) => ({ value }),
        (error: unknown) => ({ error }),
      ),
      bound,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export function registerCrossCopyInterchangeIntegrationTests(
  context: IntegrationTestContext,
): void {
  describe("interchange between two copies of one release (unsupported)", () => {
    it("another copy's importGraph of an acyclic edge into a history Store is refused whole", async () => {
      const other = await loadOtherCopy();
      const store = await context.createHistoryStore(acyclicGraph);
      const outcome = await other
        .importGraph(
          store,
          { ...ENVELOPE, nodes: NODES, edges: EDGES },
          OPTIONS,
        )
        .then(
          (result) => ({ errors: result.errors, edges: result.edges.created }),
          (error: unknown) => ({ refused: refusalCode(error) }),
        );
      expectObservation({
        lane: { lane: context.lane },
        observed: {
          outcome,
          nodes: await store.nodes.CcTask.count(),
          edges: await store.edges.ccBlockedBy.count(),
        },
        correct: { outcome: { errors: [], edges: 1 }, nodes: 2, edges: 1 },
        defects: [
          {
            label: "cross-copy-acyclic-edge-import",
            on: {},
            today: {
              outcome: { refused: "RECORDED_CAPTURE_RAW_SQL_DISABLED" },
              nodes: 0,
              edges: 0,
            },
          },
        ],
      });
    });

    it("another copy's importGraphStream of an acyclic edge into a history Store commits the nodes and refuses the edge chunk", async () => {
      const other = await loadOtherCopy();
      const store = await context.createHistoryStore(acyclicGraph);
      const outcome = await other
        .importGraphStream(store, acyclicChunks(), OPTIONS)
        .then(
          (result) => ({ errors: result.errors, edges: result.edges.created }),
          (error: unknown) => ({ refused: refusalCode(error) }),
        );
      expectObservation({
        lane: { lane: context.lane },
        observed: {
          outcome,
          nodes: await store.nodes.CcTask.count(),
          edges: await store.edges.ccBlockedBy.count(),
        },
        correct: { outcome: { errors: [], edges: 1 }, nodes: 2, edges: 1 },
        defects: [
          {
            label: "cross-copy-acyclic-edge-import",
            on: {},
            today: {
              outcome: { refused: "RECORDED_CAPTURE_RAW_SQL_DISABLED" },
              nodes: 2,
              edges: 0,
            },
          },
        ],
      });
    });

    it("a snapshot export streamed into another copy's importGraphStream on one serialized connection is not refused, and the import waits", async () => {
      const other = await loadOtherCopy();
      const serialized = await context.createSerializedBackend();
      try {
        const [source] = await createStoreWithSchema(
          streamSourceGraph,
          serialized.backend,
        );
        // The import's chunk transaction is the checkout that waits; the wait
        // bound starts once it is asked for, so slow startup (loading the
        // other copy, the export's first read) cannot count as waiting.
        const checkout = createGate();
        const checkoutState = { attempted: false };
        let armed = false;
        const targetBackend = projectGraphBackend(serialized.backend);
        const [target] = await createStoreWithSchema(
          streamTargetGraph,
          deriveBackend(targetBackend, {
            transaction: (fn, options) => {
              if (armed) {
                checkoutState.attempted = true;
                checkout.open();
              }
              return targetBackend.transaction(fn, options);
            },
          }),
        );
        await source.nodes.CcTask.create({ title: "a" });
        const exported = exportGraphStream(source)[Symbol.asyncIterator]();
        armed = true;
        const imported = other.importGraphStream(
          target,
          { [Symbol.asyncIterator]: () => exported },
          OPTIONS,
        );
        // Either the chunk transaction asks for the connection, or the import
        // settles without one.
        await Promise.race([
          checkout.opened,
          imported.then(
            () => "settled",
            () => "settled",
          ),
        ]);
        const first = await settledWithin(imported, WAIT_BOUND_MS);
        if (first === PENDING && !checkoutState.attempted) {
          throw new Error("The import waited before asking for a connection.");
        }
        const observed =
          first === PENDING ?
            { import: `pending after ${String(WAIT_BOUND_MS)}ms` }
          : "error" in first ?
            { import: `refused: ${refusalCode(first.error)}` }
          : { import: "completed" };
        if (first === PENDING) {
          // The cancellation: ending the export ends its snapshot transaction
          // and releases the connection the import's chunk is waiting on.
          await exported.return?.();
          const released = await settledWithin(imported, WAIT_BOUND_MS);
          if (released === PENDING) {
            throw new Error(
              "The import still waits after the export was cancelled.",
            );
          }
        }
        expectObservation({
          lane: { lane: context.lane },
          observed,
          correct: {
            import: "refused: INTERCHANGE_SHARED_SERIALIZED_BACKEND_SNAPSHOT",
          },
          defects: [
            {
              label: "cross-copy-stream-serialized-wait",
              on: {},
              today: { import: `pending after ${String(WAIT_BOUND_MS)}ms` },
            },
          ],
        });
      } finally {
        await serialized.close();
      }
    });

    it("another copy's operateStore over this copy's Store is refused before any statement", async () => {
      const other = await loadOtherGraphMergeCopy();
      const connection = await context.openTracedConnection([
        operationTableNames(),
      ]);
      try {
        const [store] = await createStoreWithSchema(
          operationGraph,
          requireDefined(connection.backends[0]),
          { history: true },
        );
        const input: StoreOperationRequest = {
          target: await captureStoreOperationTarget(store),
          idempotencyKey: "cross-copy",
          metadata: { caller: "cross-copy" },
          mutation: { title: "once" },
        };
        let applied = 0;
        const apply: StoreOperationApply<typeof operationGraph> = (
          tx,
          mutation,
        ) => {
          applied += 1;
          return createTask(tx, mutation);
        };
        connection.reset();
        const first = await other.operateStore(store, input, apply);
        const statements = connection.statements().length;
        const replay = await other.operateStore(store, input, apply);
        expect({
          first:
            isErr(first) ?
              { code: first.error.code, details: first.error.details }
            : first.data.outcome,
          replay: isErr(replay) ? replay.error.code : replay.data.outcome,
          statements,
          applied,
          tasks: await store.nodes.CcTask.count(),
          evidence: unwrap(await getStoreOperation(store, input)),
        }).toEqual({
          first: {
            code: "GRAPH_MERGE_OPERATION_UNSUPPORTED",
            details: { state: "store-from-another-copy" },
          },
          replay: "GRAPH_MERGE_OPERATION_UNSUPPORTED",
          statements: 0,
          applied: 0,
          tasks: 0,
          evidence: undefined,
        });
      } finally {
        await connection.close();
      }
    });

    it("control: this copy's operateStore over its own Store commits the mutation with its evidence", async () => {
      const connection = await context.openTracedConnection([
        operationTableNames(),
      ]);
      try {
        const [store] = await createStoreWithSchema(
          operationGraph,
          requireDefined(connection.backends[0]),
          { history: true },
        );
        const input: StoreOperationRequest = {
          target: await captureStoreOperationTarget(store),
          idempotencyKey: "same-copy",
          metadata: { caller: "cross-copy" },
          mutation: { title: "once" },
        };
        const applied = unwrap(await operateStore(store, input, createTask));
        const replayed = unwrap(
          await operateStore(store, input, () => {
            throw new Error("replay invoked the mutation");
          }),
        );
        expect({
          applied: applied.outcome,
          replayed: replayed.outcome,
          tasks: await store.nodes.CcTask.count(),
          evidence: unwrap(await getStoreOperation(store, input)),
        }).toEqual({
          applied: "applied",
          replayed: "replayed",
          tasks: 1,
          evidence: applied.evidence,
        });
      } finally {
        await connection.close();
      }
    });
  });
}
