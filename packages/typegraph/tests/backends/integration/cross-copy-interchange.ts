/**
 * Interchange between two copies of the same release loaded in one process.
 *
 * Two copies share runtime identity for plain Store operations through the
 * runtime port. Interchange (import, export, streamed and trusted import)
 * called on a Store another copy built is performed by that Store's own copy:
 * the call is handed over through the port, so the snapshot, its connection
 * lease, the importer's savepoints and the capture session all belong to the
 * copy that built the Store, and each case here matches the same call made by
 * the Store's own copy. Durable Store operations are refused before any
 * statement, and the long-lived stream lease is one registry for every copy,
 * so a stream one copy holds on a serialized connection refuses the other
 * copy's stream on it.
 *
 * On main two of these paths failed part-way: an acyclic edge imported into a
 * history Store ran behind the importer's own savepoint, which the Store's
 * capture surface refuses (`importGraphStream` kept the node chunk it had
 * committed), and a snapshot export streamed into another copy's
 * `importGraphStream` over one serialized connection waited on the connection
 * the snapshot held.
 */
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import type * as RootModule from "../../../src";
import {
  asNodeId,
  createStoreWithSchema,
  defineEdge,
  defineGraph,
  defineNode,
} from "../../../src";
import type * as DeriveBackendModule from "../../../src/backend/derive-backend";
import {
  deriveBackend,
  projectGraphBackend,
} from "../../../src/backend/derive-backend";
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
import * as thisCopyInterchange from "../../../src/interchange";
import {
  exportGraphStream,
  FORMAT_VERSION,
  type GraphData,
  type GraphInterchangeChunk,
  importGraph,
  importGraphStream,
  type ImportOptions,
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
  root: typeof RootModule;
  interchange: typeof InterchangeModule;
  derive: typeof DeriveBackendModule;
}>;

/**
 * A fresh copy of the package's root, interchange and backend-derivation
 * modules, from one evaluation of the module tree, as a second copy of the
 * package loads them. A lane's {@link SerializedBackendHandle} wrapper built
 * right after this, before the next reset, comes from the same copy.
 */
async function loadOtherCopy(): Promise<OtherCopy> {
  vi.resetModules();
  const root = await import("../../../src");
  const interchange = await import("../../../src/interchange");
  const derive = await import("../../../src/backend/derive-backend");
  expect(interchange.importGraph).not.toBe(importGraph);
  return { root, interchange, derive };
}

/**
 * The code a refusal carries, read off the error rather than through a class
 * check, so it reads the same whichever copy of TypeGraph raised it.
 */
function refusalCode(error: unknown): string {
  if (typeof error !== "object" || error === null) return String(error);
  const { code, details } = error as Readonly<{
    code?: unknown;
    details?: Readonly<Record<string, unknown>>;
  }>;
  const detailCode = details?.["code"];
  if (typeof detailCode === "string") return detailCode;
  return typeof code === "string" ? code : (
      Object.prototype.toString.call(error)
    );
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

/** An export document or header chunk without the instant it was taken. */
function withoutExportInstant(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((chunk: unknown) => withoutExportInstant(chunk));
  }
  if (typeof value !== "object" || value === null) return value;
  const record = value as Readonly<Record<string, unknown>>;
  if (record["type"] === "header") {
    return { ...record, header: withoutExportInstant(record["header"]) };
  }
  const { exportedAt: _exportedAt, ...rest } = record;
  return rest;
}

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
    run: async (interchange, store) =>
      withoutExportInstant(await interchange.exportGraph(store)),
  },
  {
    name: "exportGraphStream",
    seeded: true,
    run: async (interchange, store) => {
      const chunks: GraphInterchangeChunk[] = [];
      for await (const chunk of interchange.exportGraphStream(store)) {
        chunks.push(chunk);
      }
      return withoutExportInstant(chunks);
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

/** What one entry point's call came to, and what the Store holds after it. */
type EntryPointObservation = Readonly<{
  outcome: unknown;
  statements: number;
  nodes: number;
  edges: number;
}>;

/** A wrapper the import's stream-source mark cannot see through. */
async function* delegating(
  chunks: AsyncIterable<GraphInterchangeChunk>,
): AsyncIterable<GraphInterchangeChunk> {
  yield* chunks;
}

export function registerCrossCopyInterchangeIntegrationTests(
  context: IntegrationTestContext,
): void {
  /**
   * Runs `entryPoint` through `interchange` on a fresh Store this copy builds
   * (seeded by this copy for an export), counting the statements the call
   * issues.
   */
  async function observeEntryPoint(
    entryPoint: InterchangeEntryPoint,
    interchange: typeof InterchangeModule,
    history: boolean,
  ): Promise<EntryPointObservation> {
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
        await store.nodes.CcTask.create({ title: "a" }, { id: "cc-a" });
        await store.nodes.CcTask.create({ title: "b" }, { id: "cc-b" });
      }
      connection.reset();
      const outcome = await entryPoint.run(interchange, store).then(
        (value) => ({ completed: value }),
        (error: unknown) => ({ refused: refusalCode(error) }),
      );
      return {
        outcome,
        statements: connection.statements().length,
        nodes: await store.nodes.CcTask.count(),
        edges: await store.edges.ccBlockedBy.count(),
      };
    } finally {
      await connection.close();
    }
  }

  /**
   * A snapshot export of a Store this copy built, streamed by `importer`
   * into a second Store this copy built over the same serialized
   * connection: the refusal code, whether a chunk transaction was opened,
   * and how many target rows this run added: only the one write made while
   * the export is still open.
   */
  async function streamIntoSharedConnection(
    importer: typeof InterchangeModule,
  ): Promise<
    Readonly<{ outcome: unknown; chunkTransaction: boolean; tasks: number }>
  > {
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
      // A lane whose serialized connection shares the suite's tables keeps
      // what an earlier run in the same test wrote, so count this run's own.
      const tasksBefore = await target.nodes.CcTask.count();
      const exported = exportGraphStream(source)[Symbol.asyncIterator]();
      armed = true;
      const outcome = await importer
        .importGraphStream(
          target,
          { [Symbol.asyncIterator]: () => exported },
          OPTIONS,
        )
        .then(
          () => "completed",
          (error: unknown) => refusalCode(error),
        );
      const chunkTransaction = checkoutState.attempted;
      armed = false;
      // The connection is not held: a write on it completes while the export
      // stream is still open, with no cancellation first.
      await target.nodes.CcTask.create({ title: "after" });
      const tasks = (await target.nodes.CcTask.count()) - tasksBefore;
      await exported.return?.();
      return { outcome, chunkTransaction, tasks };
    } finally {
      await serialized.close();
    }
  }

  /**
   * A wrapped snapshot export of a Store this copy built, taken through
   * `exporter`'s `exportGraphStream`, streamed into a Store `targetCopy`
   * built over a wrapper of the same serialized connection that
   * `wrapperCopy`'s factory built (by default `targetCopy`'s own): the
   * stream-source mark cannot see through the wrapper, so only the
   * connection's stream lease stands between the two.
   */
  async function streamWrappedIntoOwnStoreOfCopy(
    exporter: "this" | "other",
    targetCopy: "this" | "other",
    wrapperCopy: "this" | "other" = targetCopy,
  ): Promise<
    Readonly<{ outcome: unknown; chunkTransaction: boolean; tasks: number }>
  > {
    const serialized = await context.createSerializedBackend();
    try {
      const [source] = await createStoreWithSchema(
        streamSourceGraph,
        serialized.backend,
      );
      await source.nodes.CcTask.create({ title: "a" });
      const thisCopy = {
        root: { createStoreWithSchema },
        interchange: thisCopyInterchange,
        derive: { deriveBackend },
      };
      const other =
        exporter === "other" || targetCopy === "other" ?
          await loadOtherCopy()
        : undefined;
      const copy = targetCopy === "other" ? requireDefined(other) : thisCopy;
      const exporting = exporter === "other" ? requireDefined(other) : thisCopy;
      // Built right after the copy loads, through the named copy's factory.
      const wrapper =
        wrapperCopy === "other" ?
          await serialized.createWrapperOfLoadedCopy()
        : await serialized.createWrapper();
      const checkoutState = { attempted: false };
      let armed = false;
      const [target] = await copy.root.createStoreWithSchema(
        streamTargetGraph,
        copy.derive.deriveBackend(wrapper, {
          transaction: (fn, options) => {
            if (armed) checkoutState.attempted = true;
            return wrapper.transaction(fn, options);
          },
        }),
      );
      const tasksBefore = await target.nodes.CcTask.count();
      armed = true;
      const outcome = await copy.interchange
        .importGraphStream(
          target,
          delegating(exporting.interchange.exportGraphStream(source)),
          OPTIONS,
        )
        .then(
          () => "completed",
          (error: unknown) => refusalCode(error),
        );
      const chunkTransaction = checkoutState.attempted;
      armed = false;
      await target.nodes.CcTask.create({ title: "after" });
      return {
        outcome,
        chunkTransaction,
        tasks: (await target.nodes.CcTask.count()) - tasksBefore,
      };
    } finally {
      await serialized.close();
    }
  }

  describe("interchange between two copies of one release", () => {
    for (const entryPoint of ENTRY_POINTS) {
      for (const history of [false, true]) {
        it(`another copy's ${entryPoint.name} on a ${history ? "history" : "plain"} Store comes to what the Store's own copy's does`, async () => {
          const own = await observeEntryPoint(
            entryPoint,
            thisCopyInterchange,
            history,
          );
          const other = await loadOtherCopy();
          const crossCopy = await observeEntryPoint(
            entryPoint,
            other.interchange,
            history,
          );
          expect(crossCopy).toEqual(own);
        });
      }
    }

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

    it("a snapshot export streamed into another copy's importGraphStream on one serialized connection is refused before its first chunk transaction, as by the Store's own copy", async () => {
      const own = await streamIntoSharedConnection(thisCopyInterchange);
      const other = await loadOtherCopy();
      const crossCopy = await streamIntoSharedConnection(other.interchange);
      expect({ own, crossCopy }).toEqual({
        own: {
          outcome: "INTERCHANGE_SHARED_SERIALIZED_BACKEND_SNAPSHOT",
          chunkTransaction: false,
          tasks: 1,
        },
        crossCopy: own,
      });
    });

    it("refuses a direct export to another copy before opening the source snapshot", async () => {
      const serialized = await context.createSerializedBackend();
      try {
        let snapshotOpens = 0;
        const sourceBackend = deriveBackend(serialized.backend, {
          transaction: (fn, options) => {
            snapshotOpens += 1;
            return serialized.backend.transaction(fn, options);
          },
        });
        const [source] = await createStoreWithSchema(
          streamSourceGraph,
          sourceBackend,
        );
        const copy = await loadOtherCopy();
        const [target] = await copy.root.createStoreWithSchema(
          streamTargetGraph,
          serialized.backend,
        );
        snapshotOpens = 0;
        await expect(
          copy.interchange.importGraphStream(
            target,
            exportGraphStream(source),
            OPTIONS,
          ),
        ).rejects.toMatchObject({
          details: { code: "INTERCHANGE_SHARED_SERIALIZED_BACKEND_SNAPSHOT" },
        });
        await expect(
          copy.interchange.trustedImportGraphStream(
            target,
            exportGraphStream(source),
          ),
        ).rejects.toMatchObject(
          serialized.backend.trustedImport === undefined ?
            {
              code: "TRUSTED_IMPORT_ERROR",
              details: {
                reason: "backend_unsupported",
                dialect: serialized.backend.dialect,
              },
            }
          : {
              details: {
                code: "INTERCHANGE_SHARED_SERIALIZED_BACKEND_SNAPSHOT",
              },
            },
        );
        expect(snapshotOpens).toBe(0);
      } finally {
        await serialized.close();
      }
    });

    it("honors the target's trusted import capability when called by another copy", async () => {
      const store = await context.createStore(streamTargetGraph);
      const backend = context.getBackend();
      const supported = backend.trustedImport !== undefined;
      const copy = await loadOtherCopy();
      const result = await copy.interchange
        .trustedImportGraph(store, {
          ...ENVELOPE,
          nodes: NODES,
          edges: [],
        })
        .catch((error: unknown) => error);
      expect(result).toMatchObject(
        supported ?
          { nodes: 2, edges: 0 }
        : {
            code: "TRUSTED_IMPORT_ERROR",
            details: {
              reason: "backend_unsupported",
              dialect: backend.dialect,
            },
          },
      );
      const first = await store.nodes.CcTask.getById(asNodeId("cc-a"));
      const second = await store.nodes.CcTask.getById(asNodeId("cc-b"));
      expect([first?.title, second?.title]).toEqual(
        supported ? ["a", "b"] : [undefined, undefined],
      );
    });

    it("a wrapped snapshot export streamed into another copy's own Store on one serialized connection is refused for the held connection before its first chunk transaction", async () => {
      const own = await streamWrappedIntoOwnStoreOfCopy("this", "this");
      const crossCopy = await streamWrappedIntoOwnStoreOfCopy("this", "other");
      expect({ own, crossCopy }).toEqual({
        own: {
          outcome: "INTERCHANGE_SHARED_SERIALIZED_BACKEND_SNAPSHOT",
          chunkTransaction: false,
          tasks: 1,
        },
        crossCopy: own,
      });
    });

    it("a wrapped snapshot export streamed into another copy's Store over a backend this copy built is refused for the held connection before its first chunk transaction", async () => {
      // The other copy reads the connection a backend runs on from the same
      // process-wide audit, so it finds the lease the export holds.
      const own = await streamWrappedIntoOwnStoreOfCopy("this", "this");
      const crossCopy = await streamWrappedIntoOwnStoreOfCopy(
        "this",
        "other",
        "this",
      );
      expect({ own, crossCopy }).toEqual({
        own: {
          outcome: "INTERCHANGE_SHARED_SERIALIZED_BACKEND_SNAPSHOT",
          chunkTransaction: false,
          tasks: 1,
        },
        crossCopy: own,
      });
    });

    it("another copy's wrapped snapshot export of this copy's Store holds the connection's lease, as the Store's own copy's does", async () => {
      // The export runs in the Store's own copy, which knows the connection
      // the Store's backend runs on, so its snapshot claims that connection.
      const own = await streamWrappedIntoOwnStoreOfCopy("this", "this");
      const crossCopy = await streamWrappedIntoOwnStoreOfCopy("other", "this");
      expect({ own, crossCopy }).toEqual({
        own: {
          outcome: "INTERCHANGE_SHARED_SERIALIZED_BACKEND_SNAPSHOT",
          chunkTransaction: false,
          tasks: 1,
        },
        crossCopy: own,
      });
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
                  first.error instanceof other.DurableOperationUnsupportedError,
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
          first: {
            typed: true,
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
