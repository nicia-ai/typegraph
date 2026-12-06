/**
 * C6b K2a oracles: every opener (a root operation that no `enterCall`
 * brackets) issues its statements only inside `withOpenerExtent(operation,
 * work)` brackets, no bracket spans a sibling admission, the helper refuses
 * child/running roots, the durable Store operation hook writes through the
 * session control, and site 6's adopted arm (`applyMergePlanInTransaction`)
 * runs under its enclosing `enterCall` rather than re-bracketing (ruling
 * K2A-S8).
 */
import { afterAll, describe, expect, it } from "vitest";
import { z } from "zod";

import {
  asNodeId,
  createStoreWithSchema,
  defineEdge,
  defineGraph,
  defineNode,
} from "../src";
import { deriveBackend } from "../src/backend/derive-backend";
import {
  createPostgresOperationCapability,
  type OperationAllocation,
  type OperationAllocationAccess,
  operationEvidenceCreateDdl,
  operationEvidenceRelation,
  operationEvidenceTableName,
  type PostgresWorkingCopyOperations,
} from "../src/backend/drizzle/postgres-working-copy-operations";
import type { CallId } from "../src/backend/kernel/api";
import {
  createLocalPgliteBackend,
  type LocalPgliteBackendResult,
} from "../src/backend/postgres/pglite";
import type { GraphBackend, TransactionBackend } from "../src/backend/types";
import {
  CompilerInvariantError,
  ConfigurationError,
  TransactionDoomedError,
} from "../src/errors";
import {
  applyMergePlan,
  applyMergePlanInTransaction,
  branch,
  captureStoreOperationTarget,
  mergeIncremental,
  operateStore,
  planMerge,
  type StoreOperationRequest,
} from "../src/graph-merge";
import { isErr, unwrap } from "../src/graph-merge/result";
import { asBaseVersion, asBranchId } from "../src/graph-merge/types";
import { storeOperationsTableName } from "../src/query/compiler/schema";
import {
  renderPostgres,
  sql,
  type SqlFragment,
} from "../src/query/sql-fragment";
import {
  asCompiledRowsSql,
  asCompiledStatementSql,
  type CompiledRowsSql,
  type CompiledStatementSql,
} from "../src/query/sql-intent";
import { STORE_KERNEL } from "../src/store/kernel-binding";
import {
  enterCall,
  enterOperation,
  enterTransactionOperation,
  exitCall,
  kernelOperationOf,
  kernelViewOf,
  observeOperationEffectMarks,
  type Operation,
  operationEffectMarks,
  type OperationEntry,
  operationSession,
  runSettledCall,
  withOpenerExtent,
} from "../src/store/operation-scope";
import { withTransactionPreCommitHook } from "../src/store/recorded-capture";
import { assertRecordedCaptureTransactionIsolation } from "../src/store/recorded-capture/guards";
import type { Store } from "../src/store/store";
import type {
  MeasurableTransactionContext,
  TransactionContext,
  TransactionOutcome,
} from "../src/store/types";
import { requireDefined } from "../src/utils/presence";
import { createTestBackend } from "./test-utils";

const Item = defineNode("Item", {
  schema: z.object({ name: z.string() }),
});

const links = defineEdge("links", {
  schema: z.object({}),
});

function itemGraph(id: string) {
  return defineGraph({
    id,
    nodes: {
      Item: {
        type: Item,
        unique: [
          {
            name: "item_name",
            fields: ["name"],
            scope: "kind",
            collation: "binary",
          },
        ],
      },
    },
    edges: {},
  });
}

function linkedItemGraph(id: string) {
  return defineGraph({
    id,
    nodes: {
      Item: {
        type: Item,
      },
    },
    edges: {
      links: {
        type: links,
        from: [Item],
        to: [Item],
      },
    },
  });
}

type ItemGraph = ReturnType<typeof itemGraph>;
type LinkedItemGraph = ReturnType<typeof linkedItemGraph>;

class InjectedSite4ApplyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InjectedSite4ApplyError";
  }
}

function makeRejectingThenable(reason: unknown): PromiseLike<never> {
  const target: Record<string, unknown> = {};
  // eslint-disable-next-line unicorn/no-thenable -- intentionally constructs a non-native thenable for K2-O1 (c).
  Object.defineProperty(target, "then", {
    enumerable: true,
    value(
      onFulfilled?: (value: never) => unknown,
      onRejected?: (error: unknown) => unknown,
    ): void {
      onRejected?.(reason);
      // A misbehaving thenable invoking a second callback must not
      // settle or end the bracket twice.
      onFulfilled?.("ignored" as never);
    },
  });
  return target as unknown as PromiseLike<never>;
}

function makeThrowingThenGetter(error: unknown): unknown {
  const target: Record<string, unknown> = {};
  // eslint-disable-next-line unicorn/no-thenable -- intentionally constructs a throwing `then` getter for K2-O1 (c).
  Object.defineProperty(target, "then", {
    enumerable: true,
    get(): never {
      throw error;
    },
  });
  return target;
}

type Engine = Readonly<{
  name: "SQLite" | "PGlite";
  backend: () => Promise<GraphBackend>;
  isolatedBackend: () => Promise<GraphBackend>;
}>;

let pglite: LocalPgliteBackendResult | undefined;

async function sharedPglite(): Promise<GraphBackend> {
  pglite ??= await createLocalPgliteBackend({ vector: false });
  return pglite.backend;
}

const ENGINES: readonly Engine[] = [
  {
    name: "SQLite",
    backend: () => Promise.resolve(createTestBackend()),
    isolatedBackend: () => Promise.resolve(createTestBackend()),
  },
  {
    name: "PGlite",
    backend: sharedPglite,
    isolatedBackend: async () => {
      const created = await createLocalPgliteBackend({ vector: false });
      return created.backend;
    },
  },
];

afterAll(async () => {
  await pglite?.backend.close();
});

let graphSequence = 0;

function nextGraph(): ItemGraph {
  graphSequence += 1;
  return itemGraph(`opener_extent_${graphSequence}`);
}

function nextLinkedGraph(): LinkedItemGraph {
  graphSequence += 1;
  return linkedItemGraph(`opener_extent_linked_${graphSequence}`);
}

/** Kernel call IDs currently registered on `entry`'s session. */
function registeredCalls(entry: OperationEntry): readonly CallId[] {
  return [...requireDefined(kernelViewOf(entry)).calls.keys()];
}

function sqlTextOf(query: SqlFragment): string {
  return renderPostgres(query).sql;
}

type RecordedStatement = Readonly<{
  member:
    | "execute"
    | "executeStatement"
    | "getActiveSchema"
    | "getNode"
    | "insertNode";
  phase: string;
  sqlText: string | undefined;
  calls: readonly CallId[] | undefined;
}>;

type RecordingHarness = Readonly<{
  backend: GraphBackend;
  sessionStatements: RecordedStatement[];
  rootExecuteStatements: string[];
  setProbe: (probe: Operation | undefined) => void;
  setPhase: (phase: string) => void;
  clear: () => void;
}>;

/**
 * Wraps `base` through `deriveBackend` so every statement dispatched inside a
 * transaction records the current `phase` and the live `kernelViewOf(probe)`
 * calls synchronously as the statement runs. On SQLite, optional
 * `fakeEvidenceTable` intercepts Postgres-flavored working-copy evidence SQL
 * so site 5 (`operateInAllocation`) runs end-to-end on both engines.
 */
function createRecordingBackend(
  base: GraphBackend,
  options?: Readonly<{
    fakeEvidenceTable?: string;
    onAfterEffectRead?: () => Promise<void>;
  }>,
): RecordingHarness {
  const sessionStatements: RecordedStatement[] = [];
  const rootExecuteStatements: string[] = [];
  let activeProbe: Operation | undefined;
  let currentPhase = "default";
  const fakeEvidenceTable = options?.fakeEvidenceTable;
  let fakeEvidenceInserted = false;

  const snapshotCalls = (): readonly CallId[] | undefined =>
    activeProbe === undefined ? undefined : registeredCalls(activeProbe);

  const wrapTransaction = (tx: TransactionBackend): TransactionBackend =>
    deriveBackend(tx, {
      execute: <T>(query: CompiledRowsSql): Promise<readonly T[]> => {
        const text = sqlTextOf(query);
        sessionStatements.push({
          member: "execute",
          phase: currentPhase,
          sqlText: text,
          calls: snapshotCalls(),
        });
        if (
          fakeEvidenceTable !== undefined &&
          text.includes(fakeEvidenceTable)
        ) {
          if (text.trimStart().startsWith("INSERT INTO")) {
            fakeEvidenceInserted = true;
            return tx.execute<T>(
              asCompiledRowsSql(
                sql`SELECT '1' AS sequence, 'site5-key' AS idempotency_key, 'digest-site5' AS operation_digest, '{}' AS metadata, '{"name":"from-site5"}' AS mutation, 'base:before' AS before_base, NULL AS before_revision, 'base:after' AS after_base, NULL AS after_revision, 0 AS delivered`,
              ),
            );
          }
          if (!fakeEvidenceInserted) {
            return Promise.resolve([]);
          }
          return tx.execute<T>(
            asCompiledRowsSql(
              sql`SELECT '1' AS sequence, 'site5-key' AS idempotency_key, 'digest-site5' AS operation_digest, '{}' AS metadata, '{"name":"from-site5"}' AS mutation, 'base:before' AS before_base, NULL AS before_revision, 'base:after' AS after_base, NULL AS after_revision, 0 AS delivered`,
            ),
          );
        }
        return tx.execute<T>(query);
      },
      ...(tx.executeStatement === undefined ?
        {}
      : {
          executeStatement: (query: CompiledStatementSql): Promise<void> => {
            const text = sqlTextOf(query);
            sessionStatements.push({
              member: "executeStatement",
              phase: currentPhase,
              sqlText: text,
              calls: snapshotCalls(),
            });
            return requireDefined(tx.executeStatement)(query);
          },
        }),
      getActiveSchema: (graphId: string) => {
        sessionStatements.push({
          member: "getActiveSchema",
          phase: currentPhase,
          sqlText: undefined,
          calls: snapshotCalls(),
        });
        return tx.getActiveSchema(graphId);
      },
      getNode: async (graphId: string, kind: string, id: string) => {
        sessionStatements.push({
          member: "getNode",
          phase: currentPhase,
          sqlText: undefined,
          calls: snapshotCalls(),
        });
        await options?.onAfterEffectRead?.();
        return tx.getNode(graphId, kind, id);
      },
      ...(options?.onAfterEffectRead === undefined ?
        {}
      : {
          getEdge: async (graphId: string, id: string) => {
            await requireDefined(options.onAfterEffectRead)();
            return tx.getEdge(graphId, id);
          },
          ...(tx.getEdges === undefined ?
            {}
          : {
              getEdges: async (graphId: string, ids: readonly string[]) => {
                await requireDefined(options.onAfterEffectRead)();
                return requireDefined(tx.getEdges)(graphId, ids);
              },
            }),
          ...(tx.getNodes === undefined ?
            {}
          : {
              getNodes: async (
                graphId: string,
                kind: string,
                ids: readonly string[],
              ) => {
                await requireDefined(options.onAfterEffectRead)();
                return requireDefined(tx.getNodes)(graphId, kind, ids);
              },
            }),
          findEdgesConnectedTo: async (
            params: Parameters<TransactionBackend["findEdgesConnectedTo"]>[0],
          ) => {
            await requireDefined(options.onAfterEffectRead)();
            return tx.findEdgesConnectedTo(params);
          },
        }),
      insertNode: (params) => {
        sessionStatements.push({
          member: "insertNode",
          phase: currentPhase,
          sqlText: undefined,
          calls: snapshotCalls(),
        });
        return tx.insertNode(params);
      },
    });

  const backend = deriveBackend(base, {
    ...(base.executeStatement === undefined ?
      {}
    : {
        executeStatement: (query: CompiledStatementSql): Promise<void> => {
          rootExecuteStatements.push(sqlTextOf(query));
          return requireDefined(base.executeStatement)(query);
        },
      }),
    transaction: (fn, txOptions) =>
      base.transaction((tx) => fn(wrapTransaction(tx)), txOptions),
  });

  return {
    backend,
    sessionStatements,
    rootExecuteStatements,
    setProbe: (probe) => {
      activeProbe = probe;
    },
    setPhase: (phase) => {
      currentPhase = phase;
    },
    clear: () => {
      sessionStatements.length = 0;
      rootExecuteStatements.length = 0;
    },
  };
}

/**
 * Intercepts `store.transaction` and `store.transactionWithReceipt` to mint an
 * unbracketed probe operation (`enterTransactionOperation(tx)`) at entry to
 * the site's callback, before any site extent runs. Minting the probe starts
 * no kernel call.
 */
function spyStoreTransactions(
  store: Store<ItemGraph>,
  onProbe: (probe: Operation | undefined) => void,
): Readonly<{
  lastProbe: () => Operation;
  restore: () => void;
}> {
  let latest: Operation | undefined;
  const originalTransaction = store.transaction.bind(store);
  const originalTransactionWithReceipt =
    store.transactionWithReceipt.bind(store);

  type TxOptions = Parameters<Store<ItemGraph>["transaction"]>[1];
  type ReceiptTxOptions = Parameters<
    Store<ItemGraph>["transactionWithReceipt"]
  >[1];

  const wrappedTransaction = <T>(
    fn: (tx: TransactionContext<ItemGraph>) => Promise<T>,
    options?: TxOptions,
  ): Promise<T> =>
    originalTransaction(async (tx) => {
      const probe = enterTransactionOperation(tx);
      latest = probe;
      onProbe(probe);
      try {
        return await fn(tx);
      } finally {
        onProbe(undefined);
      }
    }, options);

  const wrappedTransactionWithReceipt = <T>(
    fn: (tx: MeasurableTransactionContext<ItemGraph>) => Promise<T>,
    options?: ReceiptTxOptions,
  ): Promise<TransactionOutcome<T>> =>
    originalTransactionWithReceipt(async (tx) => {
      const probe = enterTransactionOperation(tx);
      latest = probe;
      onProbe(probe);
      try {
        return await fn(tx);
      } finally {
        onProbe(undefined);
      }
    }, options);

  Object.defineProperty(store, "transaction", {
    configurable: true,
    writable: true,
    value: wrappedTransaction,
  });
  Object.defineProperty(store, "transactionWithReceipt", {
    configurable: true,
    writable: true,
    value: wrappedTransactionWithReceipt,
  });

  return {
    lastProbe: () => requireDefined(latest, "expected a transaction probe"),
    restore: () => {
      Reflect.deleteProperty(store, "transaction");
      Reflect.deleteProperty(store, "transactionWithReceipt");
    },
  };
}

async function prepareApprovedMergePlan(
  engine: Engine,
  target: Store<ItemGraph>,
  nodeName: string,
) {
  const source = unwrap(await branch(target, () => engine.isolatedBackend()));
  try {
    await source.store.nodes.Item.create(
      { name: nodeName },
      { id: asNodeId(nodeName) },
    );
    return unwrap(await planMerge(target, [source]));
  } finally {
    await source.close();
  }
}

async function createSite5Fixture(
  engine: Engine,
  options: Readonly<{
    history?: boolean;
    failInLockSealed?: boolean;
    onLockSealed?: () => void;
    onApply?: (
      tx: Parameters<PostgresWorkingCopyOperations<ItemGraph>["apply"]>[0],
    ) => Promise<void>;
  }> = {},
) {
  const graph = nextGraph();
  const prefix = `k2a_site5_${graphSequence}`;
  const evidenceTable = operationEvidenceTableName(prefix);
  const evidenceRelation = operationEvidenceRelation("public", prefix);
  const base = await engine.backend();
  const recording = createRecordingBackend(
    base,
    engine.name === "SQLite" ? { fakeEvidenceTable: evidenceTable } : undefined,
  );
  if (engine.name === "PGlite") {
    for (const statement of operationEvidenceCreateDdl(evidenceTable)) {
      await requireDefined(base.executeStatement)(
        asCompiledStatementSql(sql.raw(statement)),
      );
    }
  }
  const [store] = await createStoreWithSchema(
    graph,
    recording.backend,
    options.history ? { history: true } : {},
  );
  const allocationId = `alloc_${graphSequence}`;
  const branchId = asBranchId(`branch_${graphSequence}`);
  const expectedOrigin = {
    allocationId,
    graphId: graph.id,
    definitionHash: "k2a-def",
    branchId,
    base: asBaseVersion("v1"),
    schemaAnchor: undefined,
    forkRevision: undefined,
  } as const;

  const allocation: OperationAllocation<ItemGraph> = {
    store,
    session: recording.backend,
    transaction: (use, txOptions) =>
      recording.backend.transaction(use, txOptions),
    evidenceRelation,
    lockSealed: async () => {
      options.onLockSealed?.();
      if (options.failInLockSealed) {
        throw new Error("site 5 lockSealed failure");
      }
      await Promise.resolve();
    },
  };

  const withAllocation: OperationAllocationAccess<ItemGraph> = (
    _descriptor,
    _descriptorVersion,
    _expectedOrigin,
    members,
  ) => members.withEvidence(allocation);

  const operations: PostgresWorkingCopyOperations<ItemGraph> = {
    graph,
    apply: async (tx, mutation) => {
      if (options.onApply !== undefined) {
        await options.onApply(tx);
      }
      const parsed = z.object({ name: z.string() }).parse(mutation);
      await tx.nodes.Item.create({ name: parsed.name });
    },
  };

  const capability = createPostgresOperationCapability(
    operations,
    withAllocation,
  );
  const locator = {
    allocationId,
  } as const;

  return {
    store,
    recording,
    capability,
    locator,
    expectedOrigin,
  };
}

describe.each(ENGINES)("opener extent brackets ($name)", (engine) => {
  describe("K2-O1: a bracket ends its call", () => {
    it("ends site 1's A bracket before apply and after operateStore returns (history and plain)", async () => {
      for (const history of [true, false]) {
        const graph = nextGraph();
        const recording = createRecordingBackend(await engine.backend());
        const [store] = await createStoreWithSchema(
          graph,
          recording.backend,
          history ? { history: true } : { revisionTracking: true },
        );
        const spy = spyStoreTransactions(store, recording.setProbe);
        try {
          let callsInCallback: readonly CallId[] | undefined;
          const target = await captureStoreOperationTarget(store);
          const input: StoreOperationRequest = {
            target,
            idempotencyKey: `o1-site1-${String(history)}`,
            metadata: {},
            mutation: { name: "item-1" },
          };
          recording.clear();
          recording.setPhase("o1-site1-A");
          const applied = unwrap(
            await operateStore(store, input, async (tx) => {
              recording.setPhase("o1-site1-callback");
              callsInCallback = registeredCalls(enterTransactionOperation(tx));
              const node = await tx.nodes.Item.create({ name: "item-1" });
              return { id: node.id };
            }),
          );
          expect(applied.outcome).toBe("applied");
          const site1ACalls = recording.sessionStatements.filter(
            (entry) =>
              entry.phase === "o1-site1-A" &&
              entry.member === "execute" &&
              entry.calls !== undefined,
          );
          expect(site1ACalls.length).toBeGreaterThan(0);
          for (const entry of site1ACalls) {
            expect(entry.calls).toHaveLength(1);
          }
          expect(callsInCallback).toEqual([]);
          expect(registeredCalls(spy.lastProbe())).toEqual([]);
        } finally {
          spy.restore();
        }
      }
    });

    it("ends sites 2 and 3 brackets before callback and after store.transaction returns (history and plain)", async () => {
      for (const history of [true, false]) {
        const graph = nextGraph();
        const [store] = await createStoreWithSchema(
          graph,
          await engine.backend(),
          history ? { history: true } : {},
        );
        let probe: Operation | undefined;
        let callsInCallback: readonly CallId[] | undefined;
        let callsInHookB: readonly CallId[] | undefined;
        const options = withTransactionPreCommitHook(store, {}, (operation) => {
          callsInHookB = registeredCalls(operation);
          return Promise.resolve();
        });
        await store.transaction(async (tx) => {
          probe = enterTransactionOperation(tx);
          callsInCallback = registeredCalls(probe);
          await tx.nodes.Item.create({ name: `o1-tx-${String(history)}` });
        }, options);
        expect(callsInCallback).toEqual([]);
        expect(callsInHookB).toHaveLength(1);
        expect(registeredCalls(requireDefined(probe))).toEqual([]);
      }
    });

    it("ends site 5's A bracket before operations.apply and after operate returns", async () => {
      let callsInApply: readonly CallId[] | undefined;
      const fixture = await createSite5Fixture(engine, {
        history: false,
        onApply: (tx) => {
          fixture.recording.setPhase("o1-site5-apply");
          callsInApply = registeredCalls(enterTransactionOperation(tx));
          return Promise.resolve();
        },
      });
      const spy = spyStoreTransactions(
        fixture.store,
        fixture.recording.setProbe,
      );
      try {
        fixture.recording.clear();
        fixture.recording.setPhase("o1-site5-A");
        const outcome = await fixture.capability.operate({
          descriptor: fixture.locator,
          descriptorVersion: 1,
          expectedOrigin: fixture.expectedOrigin,
          request: {
            idempotencyKey: "site5-key",
            operationDigest: "digest-site5",
            metadata: {},
            mutation: { name: "from-site5" },
          },
        });
        expect(outcome.outcome).toBe("applied");
        const site5ACalls = fixture.recording.sessionStatements.filter(
          (entry) =>
            entry.phase === "o1-site5-A" &&
            entry.member === "execute" &&
            entry.calls !== undefined,
        );
        expect(site5ACalls.length).toBeGreaterThan(0);
        for (const entry of site5ACalls) {
          expect(entry.calls).toHaveLength(1);
        }
        expect(callsInApply).toEqual([]);
        expect(registeredCalls(spy.lastProbe())).toEqual([]);
      } finally {
        spy.restore();
      }
    });

    it("ends site 6's A and B brackets around beforeApply/afterApply and after applyMergePlan returns", async () => {
      const graph = nextGraph();
      const recording = createRecordingBackend(await engine.backend());
      const [target] = await createStoreWithSchema(graph, recording.backend, {
        history: true,
      });
      const plan = await prepareApprovedMergePlan(engine, target, "o1-site6");
      const spy = spyStoreTransactions(target, recording.setProbe);
      try {
        let callsInBeforeApply: readonly CallId[] | undefined;
        let callsInAfterApply: readonly CallId[] | undefined;
        recording.clear();
        recording.setPhase("o1-site6-A");
        const applied = unwrap(
          await applyMergePlan(target, plan, {
            beforeApply: () => {
              callsInBeforeApply = registeredCalls(spy.lastProbe());
              recording.setPhase("o1-site6-B");
              return Promise.resolve();
            },
            afterApply: (tx) => {
              recording.setPhase("o1-site6-after");
              callsInAfterApply = registeredCalls(
                enterTransactionOperation(tx),
              );
              return Promise.resolve();
            },
          }),
        );
        expect(applied.merged.nodes).toBe(1);
        const aCalls = recording.sessionStatements.filter(
          (entry) =>
            entry.phase === "o1-site6-A" &&
            entry.calls !== undefined &&
            (entry.member === "execute" || entry.member === "getActiveSchema"),
        );
        const bCalls = recording.sessionStatements.filter(
          (entry) =>
            entry.phase === "o1-site6-B" &&
            entry.calls !== undefined &&
            (entry.member === "execute" ||
              entry.member === "getNode" ||
              entry.member === "insertNode"),
        );
        expect(aCalls.length).toBeGreaterThan(0);
        expect(bCalls.length).toBeGreaterThan(0);
        for (const entry of [...aCalls, ...bCalls]) {
          expect(entry.calls).toHaveLength(1);
        }
        expect(callsInBeforeApply).toEqual([]);
        expect(callsInAfterApply).toEqual([]);
        expect(registeredCalls(spy.lastProbe())).toEqual([]);
      } finally {
        spy.restore();
      }
    });

    it("ends the opener call when an error is thrown from inside withOpenerExtent", async () => {
      const graph = nextGraph();
      const [store] = await createStoreWithSchema(
        graph,
        await engine.backend(),
        { history: true },
      );
      await store.transaction(async (tx) => {
        const operation = enterTransactionOperation(tx);
        let callsDuringWork: readonly CallId[] | undefined;
        try {
          await expect(
            withOpenerExtent(operation, () => {
              callsDuringWork = registeredCalls(operation);
              return Promise.reject(new Error("boom inside A"));
            }),
          ).rejects.toThrow("boom inside A");
          expect(callsDuringWork).toHaveLength(1);
          expect(registeredCalls(operation)).toEqual([]);
        } finally {
          // Idempotent on the fixed path; prevents a leaked call under the
          // K2-O1 mutant from hanging transaction settlement after the
          // assertion above has already failed.
          exitCall(operation);
        }
      });
    });

    it("ends site 5's opener call when lockSealed throws inside extent A", async () => {
      let callsInLockSealed: readonly CallId[] | undefined;
      const spyHolder: {
        spy: ReturnType<typeof spyStoreTransactions> | undefined;
      } = { spy: undefined };
      const failingSite5 = await createSite5Fixture(engine, {
        history: false,
        failInLockSealed: true,
        onLockSealed: () => {
          callsInLockSealed = registeredCalls(
            requireDefined(spyHolder.spy).lastProbe(),
          );
        },
      });
      const spy = spyStoreTransactions(
        failingSite5.store,
        failingSite5.recording.setProbe,
      );
      spyHolder.spy = spy;
      try {
        await expect(
          failingSite5.capability.operate({
            descriptor: failingSite5.locator,
            descriptorVersion: 1,
            expectedOrigin: failingSite5.expectedOrigin,
            request: {
              idempotencyKey: "site5-throw",
              operationDigest: "digest-throw",
              metadata: {},
              mutation: { name: "never" },
            },
          }),
        ).rejects.toThrow("site 5 lockSealed failure");
        expect(callsInLockSealed).toHaveLength(1);
        expect(registeredCalls(spy.lastProbe())).toEqual([]);
      } finally {
        spy.restore();
      }
    });

    it("settles a post-effect throw in site 4 B like the adopted arm (K2A-EXTENT-SETTLE case a)", async () => {
      const graph = nextLinkedGraph();
      let site4Operation: Operation | undefined;
      let marksAfterNodeWrite = 0;
      let activePhase = "setup";
      let injectedThrowCount = 0;
      const recording = createRecordingBackend(await engine.backend(), {
        onAfterEffectRead: async () => {
          if (activePhase !== "site4-apply" || site4Operation === undefined) {
            return;
          }
          const op = site4Operation;
          expect(operationEffectMarks(op)).toBeGreaterThan(0);
          expect(operationEffectMarks(op)).toBe(marksAfterNodeWrite);
          const kernelOp = requireDefined(kernelOperationOf(op));
          const beforeMark = STORE_KERNEL.effectMark(kernelOp);
          await STORE_KERNEL.dispatch(kernelOp, "deleteNode", {
            graphId: graph.id,
            kind: "Item",
            id: "absent",
          });
          expect(STORE_KERNEL.effectMark(kernelOp)).toBeGreaterThan(beforeMark);
          injectedThrowCount += 1;
          throw new InjectedSite4ApplyError("site 4 B failure after row write");
        },
      });
      const [target] = await createStoreWithSchema(graph, recording.backend, {
        history: true,
      });
      await target.nodes.Item.create(
        { name: "seed" },
        { id: asNodeId("seed") },
      );
      const forkRecorded = requireDefined(await target.recordedNow());
      const branchA = unwrap(
        await branch(target, () => engine.isolatedBackend()),
      );
      const forkPoint = { recorded: forkRecorded, base: branchA.base };
      try {
        const added = await branchA.store.nodes.Item.create(
          { name: "from-branch" },
          { id: asNodeId("from-branch") },
        );
        await branchA.store.edges.links.create(
          { kind: "Item", id: asNodeId("seed") },
          { kind: "Item", id: added.id },
          {},
        );
        await target.nodes.Item.create(
          { name: "on-target" },
          { id: asNodeId("on-target") },
        );

        let openerCommitError: unknown;
        const originalTransaction = target.transaction.bind(target);
        Object.defineProperty(target, "transaction", {
          configurable: true,
          writable: true,
          value: async <T>(
            fn: (tx: TransactionContext<LinkedItemGraph>) => Promise<T>,
            txOptions?: Parameters<Store<LinkedItemGraph>["transaction"]>[1],
          ): Promise<T> => {
            try {
              return await originalTransaction(async (tx) => {
                try {
                  return await fn(tx);
                } catch (error) {
                  // Simulate a caller catching the failed apply and attempting
                  // to commit: the boundary rule must refuse commit with
                  // TransactionDoomedError on both arms.
                  if (error instanceof InjectedSite4ApplyError) {
                    return undefined as T;
                  }
                  throw error;
                }
              }, txOptions);
            } catch (commitError) {
              openerCommitError = commitError;
              throw commitError;
            }
          },
        });

        const restoreObserver = observeOperationEffectMarks((root) => {
          if (activePhase === "site4-apply" && !("transaction" in root)) {
            site4Operation = root;
            marksAfterNodeWrite = operationEffectMarks(root);
          }
        });
        try {
          activePhase = "site4-apply";
          const mergeResult = await mergeIncremental({
            forkPoint,
            target,
            branches: [branchA],
          });
          expect(injectedThrowCount).toBe(1);
          expect(isErr(mergeResult)).toBe(true);
        } finally {
          activePhase = "done";
          restoreObserver();
          Reflect.deleteProperty(target, "transaction");
        }

        const openerOp = requireDefined(
          site4Operation,
          "expected site 4 opener operation",
        );
        const openerView = requireDefined(kernelViewOf(openerOp));
        const openerKernelDoomed = openerView.doomed;
        const openerNativeDoomed =
          operationSession(openerOp).native.doom.failure !== undefined;

        // Run the same post-effect throw on the adopted arm (`runSettledCall`)
        // and verify parity across call end, kernel/native doom, and commit refusal.
        let adoptedOp: Operation | undefined;
        let adoptedCommitError: unknown;
        try {
          await target.transaction(async (tx) => {
            const op = enterCall(
              enterOperation(operationSession(enterTransactionOperation(tx))),
            );
            adoptedOp = op;
            try {
              await runSettledCall(op, async () => {
                await op.backend.deleteNode({
                  graphId: graph.id,
                  kind: "Item",
                  id: "absent",
                });
                const kernelOp = requireDefined(kernelOperationOf(op));
                await STORE_KERNEL.dispatch(kernelOp, "deleteNode", {
                  graphId: graph.id,
                  kind: "Item",
                  id: "absent",
                });
                throw new InjectedSite4ApplyError(
                  "adopted arm failure after effect",
                );
              });
            } catch (error) {
              if (!(error instanceof InjectedSite4ApplyError)) {
                throw error;
              }
            }
          });
        } catch (commitError) {
          adoptedCommitError = commitError;
        }

        const resolvedAdoptedOp = requireDefined(adoptedOp);
        const adoptedView = requireDefined(kernelViewOf(resolvedAdoptedOp));
        const adoptedKernelDoomed = adoptedView.doomed;
        const adoptedNativeDoomed =
          operationSession(resolvedAdoptedOp).native.doom.failure !== undefined;

        expect(registeredCalls(openerOp)).toEqual([]);
        expect(registeredCalls(resolvedAdoptedOp)).toEqual([]);
        expect(openerKernelDoomed).toBe(true);
        expect(openerNativeDoomed).toBe(true);
        expect(openerKernelDoomed).toBe(adoptedKernelDoomed);
        expect(openerNativeDoomed).toBe(adoptedNativeDoomed);
        // Zero kernel-vs-native doom drift on both arms.
        expect(openerKernelDoomed).toBe(openerNativeDoomed);
        expect(adoptedKernelDoomed).toBe(adoptedNativeDoomed);

        expect(openerCommitError).toBeInstanceOf(TransactionDoomedError);
        expect(adoptedCommitError).toBeInstanceOf(TransactionDoomedError);
        if (
          !(openerCommitError instanceof TransactionDoomedError) ||
          !(adoptedCommitError instanceof TransactionDoomedError)
        ) {
          throw new Error("Expected TransactionDoomedError on both arms.");
        }
        expect(openerCommitError.constructor).toBe(
          adoptedCommitError.constructor,
        );
        expect(openerCommitError.code).toBe(adoptedCommitError.code);
      } finally {
        await branchA.close();
      }
    });

    it("judges a second bracket's throw against entry marks, not OPERATION_SINCE (K2A-EXTENT-SETTLE case b)", async () => {
      for (const history of [true, false]) {
        const graph = nextGraph();
        const [store] = await createStoreWithSchema(
          graph,
          await engine.backend(),
          history ? { history: true } : {},
        );
        let openerOp: Operation | undefined;
        await store.transaction(async (tx) => {
          const operation = enterTransactionOperation(tx);
          openerOp = operation;
          // Bracket A settles a marked effect on the root operation.
          await withOpenerExtent(operation, async () => {
            await operation.backend.deleteNode({
              graphId: graph.id,
              kind: "Item",
              id: "absent",
            });
            const kernelOp = requireDefined(kernelOperationOf(operation));
            await STORE_KERNEL.dispatch(kernelOp, "deleteNode", {
              graphId: graph.id,
              kind: "Item",
              id: "absent",
            });
          });
          expect(operationEffectMarks(operation)).toBe(1);

          // Bracket B throws before issuing any effect of its own.
          await expect(
            withOpenerExtent(operation, () =>
              Promise.reject(new Error("pre-effect throw in bracket B")),
            ),
          ).rejects.toThrow("pre-effect throw in bracket B");

          // Neither kernel nor native transaction is doomed; caller handles
          // the error and commits cleanly, matching the adopted arm.
          expect(registeredCalls(operation)).toEqual([]);
          expect(requireDefined(kernelViewOf(operation)).doomed).toBe(false);
          expect(
            operationSession(operation).native.doom.failure,
          ).toBeUndefined();

          await tx.nodes.Item.create({
            name: `committed-after-b-throw-${String(history)}`,
          });
        });

        const persisted = await store
          .query()
          .from("Item", "item")
          .select((ctx) => ctx.item.name)
          .execute();
        expect(persisted).toEqual([
          `committed-after-b-throw-${String(history)}`,
        ]);
        expect(
          requireDefined(kernelViewOf(requireDefined(openerOp))).doomed,
        ).toBe(false);
      }
    });

    it("settles synchronously throwing and async-rejecting work identically after a marked effect (K2-O1 case c)", async () => {
      const base = await engine.backend();
      const syncEffectBackend = deriveBackend(base, {
        transaction: (fn, txOptions) =>
          base.transaction(
            (tx) =>
              fn(
                deriveBackend(tx, {
                  deleteNode: (params) =>
                    params.id === "sync-marked" ?
                      (undefined as unknown as Promise<void>)
                    : tx.deleteNode(params),
                }),
              ),
            txOptions,
          ),
      });

      const graph = nextGraph();
      const [store] = await createStoreWithSchema(graph, syncEffectBackend, {});

      // 1. Sync return fast path returns the value directly (non-thenable)
      // and ends its call, and a sync pre-effect throw after a prior bracket's
      // marked effect judges against the second bracket's own entry since.
      await store.transaction(async (tx) => {
        const operation = enterTransactionOperation(tx);
        const syncValue = withOpenerExtent(operation, () => "sync-ok");
        expect(syncValue).toBe("sync-ok");
        expect(registeredCalls(operation)).toEqual([]);

        // Bracket A settles 1 marked effect so bracket B enters with since = 1.
        await withOpenerExtent(operation, async () => {
          await operation.backend.deleteNode({
            graphId: graph.id,
            kind: "Item",
            id: "absent",
          });
          const kernelOp = requireDefined(kernelOperationOf(operation));
          await STORE_KERNEL.dispatch(kernelOp, "deleteNode", {
            graphId: graph.id,
            kind: "Item",
            id: "absent",
          });
        });
        expect(operationEffectMarks(operation)).toBe(1);

        // Bracket B throws synchronously before any effect of its own: nothing
        // is doomed because marks did not rise past bracket B's entry since.
        const syncPreEffectThrown = new InjectedSite4ApplyError(
          "sync pre-effect throw",
        );
        let syncPreEffectError: unknown;
        try {
          withOpenerExtent(operation, (): void => {
            throw syncPreEffectThrown;
          });
        } catch (error) {
          syncPreEffectError = error;
        }
        expect(syncPreEffectError).toBe(syncPreEffectThrown);
        expect(registeredCalls(operation)).toEqual([]);
        expect(requireDefined(kernelViewOf(operation)).doomed).toBe(false);
        expect(operationSession(operation).native.doom.failure).toBeUndefined();
      });

      // 2. Post-effect synchronous throw inside bracket B (entry since = 1).
      const syncThrown = new InjectedSite4ApplyError(
        "sync throw after marked effect",
      );
      let syncOp: Operation | undefined;
      let syncCommitError: unknown;
      let syncMarksBeforeB = -1;
      let syncMarksInB = -1;
      let syncKernelMarkDelta = -1;
      let syncGatewayResult: unknown = "unset";
      let syncKernelResult: unknown = "unset";
      let caughtSyncError: unknown;
      try {
        await store.transaction(async (tx) => {
          const operation = enterTransactionOperation(tx);
          syncOp = operation;
          // Bracket A settles 1 marked effect so bracket B enters with since = 1.
          await withOpenerExtent(operation, async () => {
            await operation.backend.deleteNode({
              graphId: graph.id,
              kind: "Item",
              id: "absent",
            });
            const kernelOp = requireDefined(kernelOperationOf(operation));
            await STORE_KERNEL.dispatch(kernelOp, "deleteNode", {
              graphId: graph.id,
              kind: "Item",
              id: "absent",
            });
          });
          syncMarksBeforeB = operationEffectMarks(operation);

          try {
            withOpenerExtent(operation, (): void => {
              syncGatewayResult = operation.backend.deleteNode({
                graphId: graph.id,
                kind: "Item",
                id: "sync-marked",
              });
              const kernelOp = requireDefined(kernelOperationOf(operation));
              const beforeMark = STORE_KERNEL.effectMark(kernelOp);
              syncKernelResult = STORE_KERNEL.dispatch(kernelOp, "deleteNode", {
                graphId: graph.id,
                kind: "Item",
                id: "sync-marked",
              });
              syncMarksInB = operationEffectMarks(operation);
              syncKernelMarkDelta =
                STORE_KERNEL.effectMark(kernelOp) - beforeMark;
              throw syncThrown;
            });
          } catch (error) {
            caughtSyncError = error;
          }
        });
      } catch (commitError) {
        syncCommitError = commitError;
      }

      expect(syncMarksBeforeB).toBe(1);
      expect(syncGatewayResult).toBeUndefined();
      expect(syncKernelResult).toBeUndefined();
      expect(syncMarksInB).toBe(2);
      expect(syncKernelMarkDelta).toBeGreaterThan(0);
      expect(caughtSyncError).toBe(syncThrown);

      // 3. Post-effect async rejection inside bracket B (entry since = 1).
      const asyncThrown = new InjectedSite4ApplyError(
        "async reject after marked effect",
      );
      let asyncOp: Operation | undefined;
      let asyncCommitError: unknown;
      let asyncMarksBeforeB = -1;
      let asyncMarksInB = -1;
      let asyncKernelMarkDelta = -1;
      let caughtAsyncError: unknown;
      try {
        await store.transaction(async (tx) => {
          const operation = enterTransactionOperation(tx);
          asyncOp = operation;
          // Bracket A settles 1 marked effect so bracket B enters with since = 1.
          await withOpenerExtent(operation, async () => {
            await operation.backend.deleteNode({
              graphId: graph.id,
              kind: "Item",
              id: "absent",
            });
            const kernelOp = requireDefined(kernelOperationOf(operation));
            await STORE_KERNEL.dispatch(kernelOp, "deleteNode", {
              graphId: graph.id,
              kind: "Item",
              id: "absent",
            });
          });
          asyncMarksBeforeB = operationEffectMarks(operation);

          try {
            await withOpenerExtent(operation, async () => {
              await operation.backend.deleteNode({
                graphId: graph.id,
                kind: "Item",
                id: "absent",
              });
              const kernelOp = requireDefined(kernelOperationOf(operation));
              const beforeMark = STORE_KERNEL.effectMark(kernelOp);
              await STORE_KERNEL.dispatch(kernelOp, "deleteNode", {
                graphId: graph.id,
                kind: "Item",
                id: "absent",
              });
              asyncMarksInB = operationEffectMarks(operation);
              asyncKernelMarkDelta =
                STORE_KERNEL.effectMark(kernelOp) - beforeMark;
              throw asyncThrown;
            });
          } catch (error) {
            caughtAsyncError = error;
          }
        });
      } catch (commitError) {
        asyncCommitError = commitError;
      }

      expect(asyncMarksBeforeB).toBe(1);
      expect(asyncMarksInB).toBe(2);
      expect(asyncKernelMarkDelta).toBeGreaterThan(0);
      expect(caughtAsyncError).toBe(asyncThrown);

      const resolvedSyncOp = requireDefined(syncOp);
      const resolvedAsyncOp = requireDefined(asyncOp);
      const syncKernelDoomed = requireDefined(
        kernelViewOf(resolvedSyncOp),
      ).doomed;
      const asyncKernelDoomed = requireDefined(
        kernelViewOf(resolvedAsyncOp),
      ).doomed;
      const syncNativeDoomed =
        operationSession(resolvedSyncOp).native.doom.failure !== undefined;
      const asyncNativeDoomed =
        operationSession(resolvedAsyncOp).native.doom.failure !== undefined;

      expect(registeredCalls(resolvedSyncOp)).toEqual([]);
      expect(registeredCalls(resolvedAsyncOp)).toEqual([]);
      // Kernel call settled as threw after effect on both arms (returned never dooms).
      expect(syncKernelDoomed).toBe(true);
      expect(asyncKernelDoomed).toBe(true);
      expect(syncNativeDoomed).toBe(true);
      expect(asyncNativeDoomed).toBe(true);
      expect(syncKernelDoomed).toBe(syncNativeDoomed);
      expect(asyncKernelDoomed).toBe(asyncNativeDoomed);

      expect(syncCommitError).toBeInstanceOf(TransactionDoomedError);
      expect(asyncCommitError).toBeInstanceOf(TransactionDoomedError);
      if (
        !(syncCommitError instanceof TransactionDoomedError) ||
        !(asyncCommitError instanceof TransactionDoomedError)
      ) {
        throw new Error("Expected TransactionDoomedError on both arms.");
      }
      expect(syncCommitError.constructor).toBe(asyncCommitError.constructor);
      expect(syncCommitError.code).toBe(asyncCommitError.code);
    });

    it("settles rejecting non-native thenables and throwing then getters as threw with bracket-entry since (K2-O1 case c)", async () => {
      const base = await engine.backend();
      const syncEffectBackend = deriveBackend(base, {
        transaction: (fn, txOptions) =>
          base.transaction(
            (tx) =>
              fn(
                deriveBackend(tx, {
                  deleteNode: (params) =>
                    params.id === "sync-marked" ?
                      (undefined as unknown as Promise<void>)
                    : tx.deleteNode(params),
                }),
              ),
            txOptions,
          ),
      });

      const graph = nextGraph();
      const [store] = await createStoreWithSchema(graph, syncEffectBackend, {});

      // 1. Pre-effect rejecting non-native thenable and throwing then getter in
      // bracket B (entry since = 1): both settle as threw, leave no open call,
      // rethrow the original error, and doom nothing because marks did not rise.
      await store.transaction(async (tx) => {
        const operation = enterTransactionOperation(tx);
        await withOpenerExtent(operation, async () => {
          await operation.backend.deleteNode({
            graphId: graph.id,
            kind: "Item",
            id: "absent",
          });
          const kernelOp = requireDefined(kernelOperationOf(operation));
          await STORE_KERNEL.dispatch(kernelOp, "deleteNode", {
            graphId: graph.id,
            kind: "Item",
            id: "absent",
          });
        });
        expect(operationEffectMarks(operation)).toBe(1);

        const thenablePreError = new InjectedSite4ApplyError(
          "non-native thenable pre-effect reject",
        );
        const rejectingThenable = makeRejectingThenable(thenablePreError);
        expect(rejectingThenable).not.toBeInstanceOf(Promise);
        let caughtThenablePreError: unknown;
        try {
          await withOpenerExtent(operation, () => rejectingThenable);
        } catch (error) {
          caughtThenablePreError = error;
        }
        expect(caughtThenablePreError).toBe(thenablePreError);
        expect(registeredCalls(operation)).toEqual([]);
        expect(requireDefined(kernelViewOf(operation)).doomed).toBe(false);
        expect(operationSession(operation).native.doom.failure).toBeUndefined();

        const getterPreError = new InjectedSite4ApplyError(
          "throwing then getter pre-effect",
        );
        let caughtGetterPreError: unknown;
        try {
          withOpenerExtent(operation, () =>
            makeThrowingThenGetter(getterPreError),
          );
        } catch (error) {
          caughtGetterPreError = error;
        }
        const callsAfterGetterPre = registeredCalls(operation);
        if (callsAfterGetterPre.length > 0) {
          // Release any leaked call so transaction teardown cannot hang before
          // the assertion below reports the failure.
          exitCall(operation);
        }
        expect(caughtGetterPreError).toBe(getterPreError);
        expect(callsAfterGetterPre).toEqual([]);
        expect(requireDefined(kernelViewOf(operation)).doomed).toBe(false);
        expect(operationSession(operation).native.doom.failure).toBeUndefined();
      });

      // 2. Post-effect rejecting non-native thenable in bracket B (entry since = 1).
      const thenablePostError = new InjectedSite4ApplyError(
        "non-native thenable post-effect reject",
      );
      let thenableOp: Operation | undefined;
      let thenableCommitError: unknown;
      let caughtThenablePostError: unknown;
      try {
        await store.transaction(async (tx) => {
          const operation = enterTransactionOperation(tx);
          thenableOp = operation;
          await withOpenerExtent(operation, async () => {
            await operation.backend.deleteNode({
              graphId: graph.id,
              kind: "Item",
              id: "absent",
            });
            const kernelOp = requireDefined(kernelOperationOf(operation));
            await STORE_KERNEL.dispatch(kernelOp, "deleteNode", {
              graphId: graph.id,
              kind: "Item",
              id: "absent",
            });
          });
          expect(operationEffectMarks(operation)).toBe(1);

          try {
            await withOpenerExtent(operation, () => {
              void operation.backend.deleteNode({
                graphId: graph.id,
                kind: "Item",
                id: "sync-marked",
              });
              const kernelOp = requireDefined(kernelOperationOf(operation));
              void STORE_KERNEL.dispatch(kernelOp, "deleteNode", {
                graphId: graph.id,
                kind: "Item",
                id: "sync-marked",
              });
              return makeRejectingThenable(thenablePostError);
            });
          } catch (error) {
            caughtThenablePostError = error;
          }
        });
      } catch (commitError) {
        thenableCommitError = commitError;
      }

      const resolvedThenableOp = requireDefined(thenableOp);
      expect(caughtThenablePostError).toBe(thenablePostError);
      expect(registeredCalls(resolvedThenableOp)).toEqual([]);
      expect(requireDefined(kernelViewOf(resolvedThenableOp)).doomed).toBe(
        true,
      );
      expect(
        operationSession(resolvedThenableOp).native.doom.failure,
      ).toBeDefined();
      expect(thenableCommitError).toBeInstanceOf(TransactionDoomedError);

      // 3. Post-effect throwing then getter in bracket B (entry since = 1).
      const getterPostError = new InjectedSite4ApplyError(
        "throwing then getter post-effect",
      );
      let getterOp: Operation | undefined;
      let getterCommitError: unknown;
      let caughtGetterPostError: unknown;
      let callsAfterGetterPost: readonly CallId[] = [];
      try {
        await store.transaction(async (tx) => {
          const operation = enterTransactionOperation(tx);
          getterOp = operation;
          await withOpenerExtent(operation, async () => {
            await operation.backend.deleteNode({
              graphId: graph.id,
              kind: "Item",
              id: "absent",
            });
            const kernelOp = requireDefined(kernelOperationOf(operation));
            await STORE_KERNEL.dispatch(kernelOp, "deleteNode", {
              graphId: graph.id,
              kind: "Item",
              id: "absent",
            });
          });
          expect(operationEffectMarks(operation)).toBe(1);

          try {
            withOpenerExtent(operation, () => {
              void operation.backend.deleteNode({
                graphId: graph.id,
                kind: "Item",
                id: "sync-marked",
              });
              const kernelOp = requireDefined(kernelOperationOf(operation));
              void STORE_KERNEL.dispatch(kernelOp, "deleteNode", {
                graphId: graph.id,
                kind: "Item",
                id: "sync-marked",
              });
              return makeThrowingThenGetter(getterPostError);
            });
          } catch (error) {
            caughtGetterPostError = error;
          }
          callsAfterGetterPost = registeredCalls(operation);
          if (callsAfterGetterPost.length > 0) {
            exitCall(operation);
          }
        });
      } catch (commitError) {
        getterCommitError = commitError;
      }

      const resolvedGetterOp = requireDefined(getterOp);
      expect(caughtGetterPostError).toBe(getterPostError);
      expect(callsAfterGetterPost).toEqual([]);
      expect(registeredCalls(resolvedGetterOp)).toEqual([]);
      expect(requireDefined(kernelViewOf(resolvedGetterOp)).doomed).toBe(true);
      expect(
        operationSession(resolvedGetterOp).native.doom.failure,
      ).toBeDefined();
      expect(getterCommitError).toBeInstanceOf(TransactionDoomedError);
    });

    it("returns undefined synchronously from assertRecordedCaptureTransactionIsolation on SQLite/read-only and rejects unsupported PostgreSQL isolation", async () => {
      const graph = nextGraph();
      const [store] = await createStoreWithSchema(
        graph,
        await engine.backend(),
        {},
      );

      const expectsPostgresCheck = engine.name === "PGlite";
      await store.transaction(async (tx) => {
        const operation = enterTransactionOperation(tx);
        const readOnlyResult = assertRecordedCaptureTransactionIsolation(
          operation,
          { accessMode: "read_only" },
        );
        expect(readOnlyResult).toBeUndefined();
        expect(readOnlyResult).not.toBeInstanceOf(Promise);

        const defaultResult =
          assertRecordedCaptureTransactionIsolation(operation);
        expect(defaultResult instanceof Promise).toBe(expectsPostgresCheck);
        await expect(Promise.resolve(defaultResult)).resolves.toBeUndefined();
      });

      const repeatableOutcome =
        expectsPostgresCheck ?
          await store.transaction(
            async (tx) => {
              const operation = enterTransactionOperation(tx);
              const unsupportedResult =
                assertRecordedCaptureTransactionIsolation(operation);
              const wasPromise = unsupportedResult instanceof Promise;
              let thrown: unknown;
              try {
                await unsupportedResult;
              } catch (error) {
                thrown = error;
              }
              return { wasPromise, thrown };
            },
            { isolationLevel: "repeatable_read" },
          )
        : undefined;
      expect(repeatableOutcome?.wasPromise ?? false).toBe(expectsPostgresCheck);
      expect(repeatableOutcome?.thrown instanceof ConfigurationError).toBe(
        expectsPostgresCheck,
      );
    });
  });

  describe("K2-O2: a bracket is present at each extent's statement", () => {
    it("registers one opener call during site 1's A extent statements", async () => {
      const graph = nextGraph();
      const recording = createRecordingBackend(await engine.backend());
      const [store] = await createStoreWithSchema(graph, recording.backend, {
        history: true,
      });
      const spy = spyStoreTransactions(store, recording.setProbe);
      try {
        const target = await captureStoreOperationTarget(store);
        const input: StoreOperationRequest = {
          target,
          idempotencyKey: "o2-site1",
          metadata: {},
          mutation: { name: "o2-item" },
        };
        recording.clear();
        recording.setPhase("site1-A");
        unwrap(
          await operateStore(store, input, async (tx) => {
            recording.setPhase("site1-callback");
            const node = await tx.nodes.Item.create({ name: "o2-item" });
            recording.setPhase("site1-post");
            return { id: node.id };
          }),
        );
        const site1AExecutes = recording.sessionStatements.filter(
          (entry) =>
            entry.phase === "site1-A" &&
            entry.member === "execute" &&
            entry.calls !== undefined,
        );
        expect(site1AExecutes.length).toBeGreaterThan(0);
        for (const entry of site1AExecutes) {
          expect(entry.calls).toHaveLength(1);
        }
      } finally {
        spy.restore();
      }
    });

    it("registers one opener call in sites 2 and 3 B brackets (pre-commit hook body)", async () => {
      for (const history of [true, false]) {
        const graph = nextGraph();
        const [store] = await createStoreWithSchema(
          graph,
          await engine.backend(),
          history ? { history: true } : {},
        );
        let hookCalls: readonly CallId[] | undefined;
        let hookOperationCall: CallId | undefined;
        let hookActive = false;
        const options = withTransactionPreCommitHook(store, {}, (operation) => {
          const view = requireDefined(kernelViewOf(operation));
          hookCalls = [...view.calls.keys()];
          const call = requireDefined(kernelOperationOf(operation));
          hookOperationCall = call.scope.call;
          hookActive = view.calls.get(call.scope.call) === "active";
          return Promise.resolve();
        });
        await store.transaction(async (tx) => {
          await tx.nodes.Item.create({ name: `o2-hook-${String(history)}` });
        }, options);
        expect(hookCalls).toHaveLength(1);
        expect(hookCalls).toEqual([hookOperationCall]);
        expect(hookActive).toBe(true);
      }
    });

    it("registers one opener call during site 4's A and B extents (commitIncrementalPlan)", async () => {
      const graph = nextGraph();
      const recording = createRecordingBackend(await engine.backend());
      const [target] = await createStoreWithSchema(graph, recording.backend, {
        history: true,
      });
      await target.nodes.Item.create(
        { name: "seed" },
        { id: asNodeId("seed") },
      );
      const forkRecorded = requireDefined(await target.recordedNow());
      const branchA = unwrap(
        await branch(target, () => engine.isolatedBackend()),
      );
      const forkPoint = { recorded: forkRecorded, base: branchA.base };
      try {
        await branchA.store.nodes.Item.create(
          { name: "from-branch" },
          { id: asNodeId("from-branch") },
        );
        // Advance target after fork so commitIncrementalPlan runs with a live diff.
        await target.nodes.Item.create(
          { name: "on-target" },
          { id: asNodeId("on-target") },
        );
        const spy = spyStoreTransactions(target, recording.setProbe);
        try {
          recording.clear();
          recording.setPhase("site4");
          const result = unwrap(
            await mergeIncremental({
              forkPoint,
              target,
              branches: [branchA],
            }),
          );
          expect(result.merged.nodes).toBe(2);
          const aStatements = recording.sessionStatements.filter(
            (entry) =>
              entry.phase === "site4" &&
              entry.member === "execute" &&
              entry.calls !== undefined,
          );
          const bStatements = recording.sessionStatements.filter(
            (entry) =>
              entry.phase === "site4" &&
              (entry.member === "getNode" || entry.member === "insertNode") &&
              entry.calls !== undefined,
          );
          expect(aStatements.length).toBeGreaterThan(0);
          expect(bStatements.length).toBeGreaterThan(0);
          const firstA = requireDefined(aStatements[0]);
          const lastB = requireDefined(bStatements.at(-1));
          expect(firstA.calls).toHaveLength(1);
          expect(lastB.calls).toHaveLength(1);
          expect(lastB.calls?.[0]).not.toBe(firstA.calls?.[0]);
          expect(registeredCalls(spy.lastProbe())).toEqual([]);
        } finally {
          spy.restore();
        }
      } finally {
        await branchA.close();
      }
    });

    it("registers one opener call during site 5's A extent statements", async () => {
      const fixture = await createSite5Fixture(engine, {
        history: false,
        onApply: () => {
          fixture.recording.setPhase("site5-apply");
          return Promise.resolve();
        },
      });
      const spy = spyStoreTransactions(
        fixture.store,
        fixture.recording.setProbe,
      );
      try {
        fixture.recording.clear();
        fixture.recording.setPhase("site5-A");
        const outcome = await fixture.capability.operate({
          descriptor: fixture.locator,
          descriptorVersion: 1,
          expectedOrigin: fixture.expectedOrigin,
          request: {
            idempotencyKey: "site5-key",
            operationDigest: "digest-site5",
            metadata: {},
            mutation: { name: "from-site5" },
          },
        });
        expect(outcome.outcome).toBe("applied");
        const site5AExecutes = fixture.recording.sessionStatements.filter(
          (entry) => entry.phase === "site5-A" && entry.member === "execute",
        );
        expect(site5AExecutes.length).toBeGreaterThan(0);
        for (const entry of site5AExecutes) {
          expect(entry.calls).toHaveLength(1);
        }
      } finally {
        spy.restore();
      }
    });

    it("registers distinct opener calls during site 6's A and B extents on applyMergePlan", async () => {
      const graph = nextGraph();
      const recording = createRecordingBackend(await engine.backend());
      const [target] = await createStoreWithSchema(graph, recording.backend, {
        history: true,
      });
      const plan = await prepareApprovedMergePlan(engine, target, "o2-site6");
      const spy = spyStoreTransactions(target, recording.setProbe);
      try {
        recording.clear();
        recording.setPhase("site6-A");
        const applied = unwrap(
          await applyMergePlan(target, plan, {
            beforeApply: () => {
              recording.setPhase("site6-B");
              return Promise.resolve();
            },
            afterApply: () => {
              recording.setPhase("site6-after");
              return Promise.resolve();
            },
          }),
        );
        expect(applied.merged.nodes).toBe(1);
        const aStatements = recording.sessionStatements.filter(
          (entry) =>
            entry.phase === "site6-A" &&
            entry.calls !== undefined &&
            (entry.member === "execute" || entry.member === "getActiveSchema"),
        );
        const bStatements = recording.sessionStatements.filter(
          (entry) =>
            entry.phase === "site6-B" &&
            entry.calls !== undefined &&
            (entry.member === "execute" ||
              entry.member === "getNode" ||
              entry.member === "insertNode"),
        );
        expect(aStatements.length).toBeGreaterThan(0);
        expect(bStatements.length).toBeGreaterThan(0);
        for (const entry of aStatements) {
          expect(entry.calls).toHaveLength(1);
        }
        for (const entry of bStatements) {
          expect(entry.calls).toHaveLength(1);
        }
        const callA = requireDefined(aStatements[0]?.calls?.[0]);
        const callB = requireDefined(bStatements[0]?.calls?.[0]);
        expect(callB).not.toBe(callA);
      } finally {
        spy.restore();
      }
    });
  });

  describe("K2-O3: withOpenerExtent refuses misuse", () => {
    it("refuses a child operation synchronously and leaves no call registered", async () => {
      const graph = nextGraph();
      const [store] = await createStoreWithSchema(
        graph,
        await engine.backend(),
        {},
      );
      await store.transaction((tx) => {
        const root = enterTransactionOperation(tx);
        const child = enterOperation(operationSession(root), root);
        expect(() =>
          withOpenerExtent(child, () => Promise.resolve("nope")),
        ).toThrow(CompilerInvariantError);
        expect(() => withOpenerExtent(child, () => "nope")).toThrow(
          CompilerInvariantError,
        );
        expect(registeredCalls(root)).toEqual([]);
        return Promise.resolve();
      });
    });

    it("refuses a nested withOpenerExtent on a running root synchronously without ending the outer call", async () => {
      const graph = nextGraph();
      const [store] = await createStoreWithSchema(
        graph,
        await engine.backend(),
        {},
      );
      await store.transaction(async (tx) => {
        const root = enterTransactionOperation(tx);
        await withOpenerExtent(root, () => {
          const outerCalls = registeredCalls(root);
          expect(outerCalls).toHaveLength(1);
          expect(() =>
            withOpenerExtent(root, () => Promise.resolve("nested")),
          ).toThrow(CompilerInvariantError);
          expect(() => withOpenerExtent(root, () => "nested")).toThrow(
            CompilerInvariantError,
          );
          // The outer call must still be live after the nested refusal.
          expect(registeredCalls(root)).toEqual(outerCalls);
          return Promise.resolve();
        });
        expect(registeredCalls(root)).toEqual([]);
      });
    });

    it("refuses a root whose call was already entered with enterCall synchronously", async () => {
      const graph = nextGraph();
      const [store] = await createStoreWithSchema(
        graph,
        await engine.backend(),
        {},
      );
      await store.transaction((tx) => {
        const root = enterCall(enterTransactionOperation(tx));
        try {
          expect(() =>
            withOpenerExtent(root, () => Promise.resolve("running")),
          ).toThrow(CompilerInvariantError);
          expect(() => withOpenerExtent(root, () => "running")).toThrow(
            CompilerInvariantError,
          );
        } finally {
          exitCall(root);
        }
        expect(registeredCalls(root)).toEqual([]);
        return Promise.resolve();
      });
    });
  });

  describe("K2-O4: store-operation pre-commit hook identity (§2.4)", () => {
    it("writes evidence through the session control and replays on history and plain Stores", async () => {
      for (const history of [true, false]) {
        const graph = nextGraph();
        const recording = createRecordingBackend(await engine.backend());
        const [store] = await createStoreWithSchema(
          graph,
          recording.backend,
          history ? { history: true } : { revisionTracking: true },
        );
        const evidenceTable = storeOperationsTableName(store.revisionSchema);
        const target = await captureStoreOperationTarget(store);
        const input: StoreOperationRequest = {
          target,
          idempotencyKey: `o4-hook-${String(history)}`,
          metadata: { arm: history ? "history" : "plain" },
          mutation: { name: `o4-item-${String(history)}` },
        };
        recording.clear();
        const applied = unwrap(
          await operateStore(store, input, async (tx) => {
            const node = await tx.nodes.Item.create({
              name: `o4-item-${String(history)}`,
            });
            return { id: node.id };
          }),
        );
        expect(applied.outcome).toBe("applied");

        const sessionEvidenceWrites = recording.sessionStatements.filter(
          (entry) =>
            entry.member === "executeStatement" &&
            entry.sqlText?.includes(evidenceTable) === true,
        );
        const rootEvidenceWrites = recording.rootExecuteStatements.filter(
          (text) => text.includes(evidenceTable),
        );
        expect(sessionEvidenceWrites.length).toBeGreaterThan(0);
        expect(rootEvidenceWrites).toEqual([]);

        const replayed = unwrap(
          await operateStore(store, input, () => {
            throw new Error("replay must not invoke mutation");
          }),
        );
        expect(replayed.outcome).toBe("replayed");
        expect(replayed.evidence).toEqual(applied.evidence);
      }
    });
  });

  describe("K2-O6: adopted merge apply is not re-bracketed (ruling K2A-S8)", () => {
    it("runs site 6's A and B under the same adopted call inside store.transaction", async () => {
      const graph = nextGraph();
      const recording = createRecordingBackend(await engine.backend());
      const [target] = await createStoreWithSchema(graph, recording.backend, {
        history: true,
      });
      const plan = await prepareApprovedMergePlan(
        engine,
        target,
        "o6-adopted-tx",
      );

      let callsAfterApply: readonly CallId[] | undefined;
      await target.transaction(async (tx) => {
        const probe = enterTransactionOperation(tx);
        recording.setProbe(probe);
        recording.clear();
        recording.setPhase("adopted-tx");
        try {
          const report = await applyMergePlanInTransaction(target, tx, plan);
          expect(report.merged.nodes).toBe(1);
          callsAfterApply = registeredCalls(probe);
        } finally {
          recording.setPhase("done");
          recording.setProbe(undefined);
        }
      });

      const aStatements = recording.sessionStatements.filter(
        (entry) =>
          entry.phase === "adopted-tx" &&
          (entry.member === "execute" || entry.member === "getActiveSchema"),
      );
      const bStatements = recording.sessionStatements.filter(
        (entry) =>
          entry.phase === "adopted-tx" &&
          (entry.member === "getNode" || entry.member === "insertNode"),
      );
      expect(aStatements.length).toBeGreaterThan(0);
      expect(bStatements.length).toBeGreaterThan(0);
      for (const entry of [...aStatements, ...bStatements]) {
        expect(entry.calls).toHaveLength(1);
      }
      const callAtA = requireDefined(aStatements[0]?.calls?.[0]);
      const callAtB = requireDefined(bStatements[0]?.calls?.[0]);
      expect(callAtB).toBe(callAtA);
      expect(callsAfterApply).toEqual([]);
    });

    it("runs site 6's A and B under the same adopted call inside operateStore", async () => {
      const graph = nextGraph();
      const recording = createRecordingBackend(await engine.backend());
      const [target] = await createStoreWithSchema(graph, recording.backend, {
        history: true,
      });
      const plan = await prepareApprovedMergePlan(
        engine,
        target,
        "o6-adopted-op",
      );
      const input: StoreOperationRequest = {
        target: await captureStoreOperationTarget(target),
        idempotencyKey: "o6-operate-merge",
        metadata: {},
        mutation: { plan: "adopted" },
      };

      let callsAfterApply: readonly CallId[] | undefined;
      const applied = unwrap(
        await operateStore(target, input, async (tx) => {
          const probe = enterTransactionOperation(tx);
          recording.setProbe(probe);
          recording.clear();
          recording.setPhase("adopted-op");
          try {
            const report = await applyMergePlanInTransaction(target, tx, plan);
            callsAfterApply = registeredCalls(probe);
            return { merged: report.merged };
          } finally {
            recording.setPhase("done");
            recording.setProbe(undefined);
          }
        }),
      );
      expect(applied.outcome).toBe("applied");

      const aStatements = recording.sessionStatements.filter(
        (entry) =>
          entry.phase === "adopted-op" &&
          (entry.member === "execute" || entry.member === "getActiveSchema"),
      );
      const bStatements = recording.sessionStatements.filter(
        (entry) =>
          entry.phase === "adopted-op" &&
          (entry.member === "getNode" || entry.member === "insertNode"),
      );
      expect(aStatements.length).toBeGreaterThan(0);
      expect(bStatements.length).toBeGreaterThan(0);
      for (const entry of [...aStatements, ...bStatements]) {
        expect(entry.calls).toHaveLength(1);
      }
      const callAtA = requireDefined(aStatements[0]?.calls?.[0]);
      const callAtB = requireDefined(bStatements[0]?.calls?.[0]);
      expect(callAtB).toBe(callAtA);
      expect(callsAfterApply).toEqual([]);
    });
  });
});
