/**
 * Interchange between two copies of the same release loaded in one process.
 *
 * Two copies share runtime identity for plain Store operations through the
 * runtime port. Interchange (import, export, streamed and trusted import) and
 * durable Store operations rest on state private to the copy that built the
 * Store, so a copy refuses a Store another copy built with
 * `StoreFromAnotherCopyError` (`STORE_FROM_ANOTHER_COPY`) before its first
 * statement. Each refusal here sits beside a same-copy control.
 *
 * Before the refusal, two of these paths failed part-way on main: an acyclic
 * edge imported into a history Store ran behind the importer's own savepoint,
 * which the Store's capture surface refuses (`importGraphStream` kept the
 * node chunk it had committed), and a snapshot export streamed into another
 * copy's `importGraphStream` over one serialized connection waited on the
 * connection the snapshot held.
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
import type * as ErrorsModule from "../../../src/errors";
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
  exportGraph,
  exportGraphStream,
  FORMAT_VERSION,
  type GraphData,
  type GraphInterchangeChunk,
  importGraph,
  importGraphStream,
  type ImportOptions,
  trustedImportGraph,
  trustedImportGraphStream,
} from "../../../src/interchange";
import type { Store } from "../../../src/store";
import { requireDefined } from "../../../src/utils/presence";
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

type OtherCopy = Readonly<{
  interchange: typeof InterchangeModule;
  errors: typeof ErrorsModule;
}>;

/**
 * A fresh copy of the interchange and errors modules, from one evaluation of
 * the module tree, as a second copy of the package loads them.
 */
async function loadOtherCopy(): Promise<OtherCopy> {
  vi.resetModules();
  const interchange = await import("../../../src/interchange");
  const errors = await import("../../../src/errors");
  expect(interchange.importGraph).not.toBe(importGraph);
  return { interchange, errors };
}

/** The other copy's typed refusal, or what the call did instead. */
function refusalOf(other: OtherCopy, error: unknown): unknown {
  if (error instanceof other.errors.StoreFromAnotherCopyError) {
    return { code: error.code, details: error.details };
  }
  return { unexpected: refusalCode(error) };
}

function anotherCopyRefusal(operation: string) {
  return {
    code: "STORE_FROM_ANOTHER_COPY",
    details: { state: "store-from-another-copy", operation },
  };
}

/** A fresh copy of the graph-merge and errors modules, as a second copy of the package loads them. */
async function loadOtherGraphMergeCopy(): Promise<
  typeof GraphMergeModule & Readonly<{ errors: typeof ErrorsModule }>
> {
  vi.resetModules();
  const graphMerge = await import("../../../src/graph-merge");
  const errors = await import("../../../src/errors");
  return { ...graphMerge, errors };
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

let interchangeTableSet = 0;

function interchangeTableNames() {
  interchangeTableSet += 1;
  return prefixedTableNames(
    `ccix_${String(process.pid)}_${String(interchangeTableSet)}`,
  );
}

type InterchangeEntryPoint = Readonly<{
  name: string;
  /** Whether the Store holds the document before the call (an export). */
  seeded: boolean;
  run: (
    interchange: typeof InterchangeModule,
    store: Store<typeof acyclicGraph>,
  ) => Promise<unknown>;
}>;

/** Every interchange entry point that receives a Store. */
const ENTRY_POINTS: readonly InterchangeEntryPoint[] = [
  {
    name: "importGraph",
    seeded: false,
    run: (interchange, store) =>
      interchange.importGraph(
        store,
        { ...ENVELOPE, nodes: NODES, edges: EDGES },
        OPTIONS,
      ),
  },
  {
    name: "importGraphStream",
    seeded: false,
    run: (interchange, store) =>
      interchange.importGraphStream(store, acyclicChunks(), OPTIONS),
  },
  {
    name: "exportGraph",
    seeded: true,
    run: (interchange, store) => interchange.exportGraph(store),
  },
  {
    name: "exportGraphStream",
    seeded: true,
    run: async (interchange, store) => {
      const chunks: GraphInterchangeChunk[] = [];
      for await (const chunk of interchange.exportGraphStream(store)) {
        chunks.push(chunk);
      }
      return chunks;
    },
  },
  {
    name: "trustedImportGraph",
    seeded: false,
    run: (interchange, store) =>
      interchange.trustedImportGraph(store, {
        ...ENVELOPE,
        nodes: NODES,
        edges: EDGES,
      }),
  },
  {
    name: "trustedImportGraphStream",
    seeded: false,
    run: (interchange, store) =>
      interchange.trustedImportGraphStream(store, acyclicChunks()),
  },
];

function refusalCode(error: unknown): string {
  if (error instanceof ConfigurationError) {
    const code = error.details["code"];
    return typeof code === "string" ? code : error.code;
  }
  if (error instanceof TypeGraphError) return error.code;
  return String(error);
}

export function registerCrossCopyInterchangeIntegrationTests(
  context: IntegrationTestContext,
): void {
  describe("interchange between two copies of one release", () => {
    for (const entryPoint of ENTRY_POINTS) {
      for (const history of [false, true]) {
        it(`another copy's ${entryPoint.name} on a ${history ? "history" : "plain"} Store is refused before any statement`, async () => {
          const other = await loadOtherCopy();
          const connection = await context.openTracedConnection([
            interchangeTableNames(),
          ]);
          try {
            const [store] = await createStoreWithSchema(
              acyclicGraph,
              requireDefined(connection.backends[0]),
              history ? { history: true } : {},
            );
            if (entryPoint.seeded) {
              const seeded = await importGraph(
                store,
                { ...ENVELOPE, nodes: NODES, edges: EDGES },
                OPTIONS,
              );
              if (seeded.errors.length > 0) {
                throw new Error("Seeding the Store with its own copy failed.");
              }
            }
            connection.reset();
            const outcome = await entryPoint.run(other.interchange, store).then(
              () => "completed",
              (error: unknown) => refusalOf(other, error),
            );
            const statements = connection.statements().length;
            expect({
              outcome,
              statements,
              nodes: await store.nodes.CcTask.count(),
              edges: await store.edges.ccBlockedBy.count(),
            }).toEqual({
              outcome: anotherCopyRefusal(entryPoint.name),
              statements: 0,
              nodes: entryPoint.seeded ? 2 : 0,
              edges: entryPoint.seeded ? 1 : 0,
            });
          } finally {
            await connection.close();
          }
        });
      }
    }

    it("control: this copy's importGraph of an acyclic edge into a history Store imports it", async () => {
      const store = await context.createHistoryStore(acyclicGraph);
      const result = await importGraph(
        store,
        { ...ENVELOPE, nodes: NODES, edges: EDGES },
        OPTIONS,
      );
      expect({
        errors: result.errors,
        edges: result.edges.created,
        nodes: await store.nodes.CcTask.count(),
        stored: await store.edges.ccBlockedBy.count(),
      }).toEqual({ errors: [], edges: 1, nodes: 2, stored: 1 });
    });

    it("control: this copy's importGraphStream of an acyclic edge into a history Store imports it", async () => {
      const store = await context.createHistoryStore(acyclicGraph);
      const result = await importGraphStream(store, acyclicChunks(), OPTIONS);
      expect({
        errors: result.errors,
        edges: result.edges.created,
        nodes: await store.nodes.CcTask.count(),
        stored: await store.edges.ccBlockedBy.count(),
      }).toEqual({ errors: [], edges: 1, nodes: 2, stored: 1 });
    });

    it("control: this copy's exportGraph and exportGraphStream export a history Store", async () => {
      const store = await context.createHistoryStore(acyclicGraph);
      const seeded = await importGraph(
        store,
        { ...ENVELOPE, nodes: NODES, edges: EDGES },
        OPTIONS,
      );
      expect(seeded.errors).toEqual([]);
      const document = await exportGraph(store);
      const streamed: GraphInterchangeChunk[] = [];
      for await (const chunk of exportGraphStream(store)) streamed.push(chunk);
      expect({
        nodes: document.nodes.map((node) => node.id).toSorted(),
        edges: document.edges.map((edge) => edge.id),
        streamedNodes: streamed
          .flatMap((chunk) => (chunk.type === "nodes" ? chunk.nodes : []))
          .map((node) => node.id)
          .toSorted(),
      }).toEqual({
        nodes: ["cc-a", "cc-b"],
        edges: ["cc-a-b"],
        streamedNodes: ["cc-a", "cc-b"],
      });
    });

    it("control: this copy's trusted import is not refused for the copy", async () => {
      // A history Store is refused by trusted import for its own reasons, and a
      // lane without trusted import refuses as unsupported; neither is the
      // copy refusal.
      const store = await context.createHistoryStore(acyclicGraph);
      for (const run of [
        () =>
          trustedImportGraph(store, {
            ...ENVELOPE,
            nodes: NODES,
            edges: EDGES,
          }),
        () => trustedImportGraphStream(store, acyclicChunks()),
      ]) {
        const outcome = await run().then(
          () => "completed",
          (error: unknown) => refusalCode(error),
        );
        expect(outcome).not.toBe("STORE_FROM_ANOTHER_COPY");
      }
    });

    it("a snapshot export streamed into another copy's importGraphStream on one serialized connection is refused before its first chunk transaction", async () => {
      const other = await loadOtherCopy();
      const serialized = await context.createSerializedBackend();
      try {
        const [source] = await createStoreWithSchema(
          streamSourceGraph,
          serialized.backend,
        );
        const checkoutState = { attempted: false };
        let armed = false;
        const targetBackend = projectGraphBackend(serialized.backend);
        const [target] = await createStoreWithSchema(
          streamTargetGraph,
          deriveBackend(targetBackend, {
            transaction: (fn, options) => {
              if (armed) checkoutState.attempted = true;
              return targetBackend.transaction(fn, options);
            },
          }),
        );
        await source.nodes.CcTask.create({ title: "a" });
        const exported = exportGraphStream(source)[Symbol.asyncIterator]();
        armed = true;
        const outcome = await other.interchange
          .importGraphStream(
            target,
            { [Symbol.asyncIterator]: () => exported },
            OPTIONS,
          )
          .then(
            () => "completed",
            (error: unknown) => refusalOf(other, error),
          );
        const chunkTransaction = checkoutState.attempted;
        armed = false;
        // The connection is not held: a write on it completes while the export
        // stream is still open, with no cancellation first.
        await target.nodes.CcTask.create({ title: "after" });
        expect({
          outcome,
          chunkTransaction,
          targetTasks: await target.nodes.CcTask.count(),
        }).toEqual({
          outcome: anotherCopyRefusal("importGraphStream"),
          chunkTransaction: false,
          targetTasks: 1,
        });
        await exported.return?.();
      } finally {
        await serialized.close();
      }
    });

    it("control: a snapshot export streamed into this copy's importGraphStream on one serialized connection is refused for the shared connection", async () => {
      const serialized = await context.createSerializedBackend();
      try {
        const [source] = await createStoreWithSchema(
          streamSourceGraph,
          serialized.backend,
        );
        const [target] = await createStoreWithSchema(
          streamTargetGraph,
          serialized.backend,
        );
        await source.nodes.CcTask.create({ title: "a" });
        const outcome = await importGraphStream(
          target,
          exportGraphStream(source),
          OPTIONS,
        ).then(
          () => "completed",
          (error: unknown) => refusalCode(error),
        );
        // SQLite names its one-connection snapshot refusal for the engine.
        expect(outcome).toBe(
          serialized.backend.dialect === "sqlite" ?
            "INTERCHANGE_SAME_SQLITE_BACKEND_SNAPSHOT"
          : "INTERCHANGE_SHARED_SERIALIZED_BACKEND_SNAPSHOT",
        );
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
              {
                typed:
                  first.error instanceof other.errors.StoreFromAnotherCopyError,
                code: first.error.code,
                details: first.error.details,
              }
            : first.data.outcome,
          replay: isErr(replay) ? replay.error.code : replay.data.outcome,
          statements,
          applied,
          tasks: await store.nodes.CcTask.count(),
          evidence: unwrap(await getStoreOperation(store, input)),
        }).toEqual({
          first: { typed: true, ...anotherCopyRefusal("operateStore") },
          replay: "STORE_FROM_ANOTHER_COPY",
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
