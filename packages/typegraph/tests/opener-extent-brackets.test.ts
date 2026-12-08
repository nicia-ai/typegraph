/**
 * C6b K2a oracles: every opener (a root operation that no `enterCall`
 * brackets) issues its statements only inside `withOpenerExtent(operation,
 * work)` brackets, no bracket spans a sibling admission, the helper refuses
 * child/running roots, the durable Store operation hook writes through the
 * session control, and site 6's adopted arm (`applyMergePlanInTransaction`)
 * runs under its enclosing `enterCall` rather than re-bracketing (ruling
 * K2A-S8).
 */
import { afterAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import {
  asNodeId,
  createStoreWithSchema,
  defineEdge,
  defineGraph,
  defineNode,
} from "../src";
import {
  type AtomicMutationProgramRegistration,
  registerAtomicMutationPrograms,
} from "../src/backend/capabilities/atomic-mutation-program";
import {
  registerAtomicSqlProgram,
  resolveRegisteredAtomicSqlBatchExecutor,
} from "../src/backend/capabilities/atomic-sql-program";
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
import { withOverrides } from "../src/backend/statements";
import { observeGatewayDispatches } from "../src/backend/transaction-gateway";
import type { GraphBackend, TransactionBackend } from "../src/backend/types";
import {
  CompilerInvariantError,
  ConfigurationError,
  TransactionClosedError,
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
import { recordNativeGenerationEnd } from "../src/store/native-transaction-state";
import type * as OperationScopeModule from "../src/store/operation-scope";
import {
  enterCall,
  enterOperation,
  enterTransactionOperation,
  type EntryScope,
  exitCall,
  kernelOperationOf,
  kernelViewOf,
  observeOperationEffectMarks,
  openTransactionSession,
  type Operation,
  operationEffectMarks,
  type OperationEntry,
  operationSession,
  runSettledCall,
  type StoreTransactionBackend,
  type TransactionSession,
  withKernelStep,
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

function isSession(scope: EntryScope): scope is TransactionSession {
  return "native" in scope;
}

const site4EnteredOperation = vi.hoisted(() => ({
  decorate: (operation: Operation): Operation => operation,
}));

vi.mock("../src/store/operation-scope", async (importOriginal) => {
  const actual = await importOriginal<typeof OperationScopeModule>();
  return {
    ...actual,
    enterOperation: (scope: EntryScope, parent?: Operation): OperationEntry =>
      isSession(scope) ?
        site4EnteredOperation.decorate(actual.enterOperation(scope, parent))
      : actual.enterOperation(scope, parent),
    enterTransactionOperation: (
      transaction: Parameters<typeof actual.enterTransactionOperation>[0],
    ): Operation =>
      site4EnteredOperation.decorate(
        actual.enterTransactionOperation(transaction),
      ),
  };
});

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

/**
 * Samples the process-wide monotonic kernel `CallId` sequence on a live
 * session by minting and immediately ending one probe call. The number of
 * `startCall` invocations between `before` and `after` is `after - before - 1`.
 */
function sampleKernelCallSequence(liveSession: TransactionSession): number {
  const probe = enterCall(enterOperation(liveSession));
  const id = requireDefined(kernelOperationOf(probe)).scope.call as number;
  exitCall(probe);
  return id;
}

/** Counts exact `STORE_KERNEL.startCall` invocations while `work` runs. */
async function countStartCalls<T>(
  liveSession: TransactionSession,
  work: () => T | Promise<T>,
): Promise<Readonly<{ value: T; startCalls: number }>> {
  const before = sampleKernelCallSequence(liveSession);
  const value = await work();
  const after = sampleKernelCallSequence(liveSession);
  return { value, startCalls: after - before - 1 };
}

/**
 * Marks `session`'s end handshake as begun (`typegraph.sessionEnding`), so
 * `startSessionCall` refuses any new kernel call with `CompilerInvariantError`.
 */
function beginEndHandshake(session: TransactionSession): void {
  const ending = Object.getOwnPropertySymbols(session).find(
    (key) => key.description === "typegraph.sessionEnding",
  );
  expect(ending).toBeDefined();
  expect(Reflect.get(session, requireDefined(ending))).toBe(false);
  Reflect.set(session, requireDefined(ending), true);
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
    onLockSealed?: (
      target: Parameters<OperationAllocation<ItemGraph>["lockSealed"]>[0],
    ) => void | Promise<void>;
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
    lockSealed: async (target) => {
      await options.onLockSealed?.(target);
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
    graph,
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
        let callsBeforeHookDispatch: readonly CallId[] | undefined;
        let callsAfterHookDispatch: readonly CallId[] | undefined;
        const options = withTransactionPreCommitHook(
          store,
          {},
          async (operation) => {
            callsBeforeHookDispatch = registeredCalls(operation);
            await operation.backend.getNode(graph.id, "Item", "o1-hook-probe");
            callsAfterHookDispatch = registeredCalls(operation);
          },
        );
        await store.transaction(async (tx) => {
          probe = enterTransactionOperation(tx);
          callsInCallback = registeredCalls(probe);
          await tx.nodes.Item.create({ name: `o1-tx-${String(history)}` });
        }, options);
        expect(callsInCallback).toEqual([]);
        // On history, scope.flush() already dispatched inside site 2 B before
        // the hook; on plain, site 3 B is lazy ([] before dispatch, [call] after).
        expect(callsBeforeHookDispatch).toHaveLength(history ? 1 : 0);
        expect(callsAfterHookDispatch).toHaveLength(1);
        expect(
          history ? callsAfterHookDispatch : callsBeforeHookDispatch,
        ).toEqual(history ? callsBeforeHookDispatch : []);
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
        let callsBeforeDispatch: readonly CallId[] | undefined;
        let callsAfterDispatch: readonly CallId[] | undefined;
        try {
          await expect(
            withOpenerExtent(operation, async () => {
              callsBeforeDispatch = registeredCalls(operation);
              await operation.backend.getNode(
                graph.id,
                "Item",
                "o1-throw-probe",
              );
              callsAfterDispatch = registeredCalls(operation);
              throw new Error("boom inside A");
            }),
          ).rejects.toThrow("boom inside A");
          expect(callsBeforeDispatch).toEqual([]);
          expect(callsAfterDispatch).toHaveLength(1);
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
      let callsBeforeDispatch: readonly CallId[] | undefined;
      let callsAfterDispatch: readonly CallId[] | undefined;
      const spyHolder: {
        spy: ReturnType<typeof spyStoreTransactions> | undefined;
      } = { spy: undefined };
      const failingSite5 = await createSite5Fixture(engine, {
        history: false,
        failInLockSealed: true,
        onLockSealed: async (target) => {
          const probe = requireDefined(spyHolder.spy).lastProbe();
          callsBeforeDispatch = registeredCalls(probe);
          await target.execute(asCompiledRowsSql(sql`SELECT 1`));
          callsAfterDispatch = registeredCalls(probe);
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
        expect(callsBeforeDispatch).toEqual([]);
        expect(callsAfterDispatch).toHaveLength(1);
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
      let overrideReadCount = 0;
      async function injectAfterEffectRead(): Promise<void> {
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
      }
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
        site4EnteredOperation.decorate = (operation) =>
          withOverrides(
            operation,
            {
              getNode: async (next, ...args) => {
                overrideReadCount += 1;
                if (
                  site4Operation !== undefined &&
                  operationEffectMarks(site4Operation) > 0
                )
                  await injectAfterEffectRead();
                return next(...args);
              },
              getEdge: async (next, ...args) => {
                overrideReadCount += 1;
                if (
                  site4Operation !== undefined &&
                  operationEffectMarks(site4Operation) > 0
                )
                  await injectAfterEffectRead();
                return next(...args);
              },
              getNodes: async (next, ...args) => {
                overrideReadCount += 1;
                if (
                  site4Operation !== undefined &&
                  operationEffectMarks(site4Operation) > 0
                )
                  await injectAfterEffectRead();
                return next(...args);
              },
              getEdges: async (next, ...args) => {
                overrideReadCount += 1;
                if (
                  site4Operation !== undefined &&
                  operationEffectMarks(site4Operation) > 0
                )
                  await injectAfterEffectRead();
                return next(...args);
              },
              findEdgesConnectedTo: async (next, ...args) => {
                overrideReadCount += 1;
                if (
                  site4Operation !== undefined &&
                  operationEffectMarks(site4Operation) > 0
                )
                  await injectAfterEffectRead();
                return next(...args);
              },
            },
            "restate",
          );
        try {
          activePhase = "site4-apply";
          const mergeResult = await mergeIncremental({
            forkPoint,
            target,
            branches: [branchA],
          });
          expect(overrideReadCount).toBeGreaterThan(0);
          expect(injectedThrowCount).toBe(1);
          expect(isErr(mergeResult)).toBe(true);
        } finally {
          activePhase = "done";
          restoreObserver();
          site4EnteredOperation.decorate = (operation) => operation;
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
          // K1-3xK2A-ORACLES: both effect-bearing statements charge this bracket.
          expect(operationEffectMarks(operation)).toBe(2);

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

        // Bracket A settles two marked effects so bracket B enters with since = 2.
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
        // K1-3xK2A-ORACLES: both effect-bearing statements charge this bracket.
        expect(operationEffectMarks(operation)).toBe(2);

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

      // 2. Post-effect synchronous throw inside bracket B (entry since = 2).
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
          // Bracket A settles two marked effects so bracket B enters with since = 2.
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

      // K1-3xK2A-ORACLES: both effect-bearing statements charge bracket A.
      expect(syncMarksBeforeB).toBe(2);
      expect(syncGatewayResult).toBeUndefined();
      expect(syncKernelResult).toBeUndefined();
      // K1-3xK2A-ORACLES: brackets A and B each charge two statements.
      expect(syncMarksInB).toBe(4);
      expect(syncKernelMarkDelta).toBeGreaterThan(0);
      expect(caughtSyncError).toBe(syncThrown);

      // 3. Post-effect async rejection inside bracket B (entry since = 2).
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
          // Bracket A settles two marked effects so bracket B enters with since = 2.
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

      // K1-3xK2A-ORACLES: both effect-bearing statements charge bracket A.
      expect(asyncMarksBeforeB).toBe(2);
      // K1-3xK2A-ORACLES: brackets A and B each charge two statements.
      expect(asyncMarksInB).toBe(4);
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
      // bracket B (entry since = 2): both settle as threw, leave no open call,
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
        // K1-3xK2A-ORACLES: both effect-bearing statements charge this bracket.
        expect(operationEffectMarks(operation)).toBe(2);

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

      // 2. Post-effect rejecting non-native thenable in bracket B (entry since = 2).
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
          // K1-3xK2A-ORACLES: both effect-bearing statements charge this bracket.
          expect(operationEffectMarks(operation)).toBe(2);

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

      // 3. Post-effect throwing then getter in bracket B (entry since = 2).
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
          // K1-3xK2A-ORACLES: both effect-bearing statements charge this bracket.
          expect(operationEffectMarks(operation)).toBe(2);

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

    it("starts no kernel call for a non-dispatching extent and exactly one from the first statement for a dispatching extent (K2-O1 case d)", async () => {
      const graph = nextGraph();
      const [store] = await createStoreWithSchema(
        graph,
        await engine.backend(),
        {},
      );
      await store.transaction(async (tx) => {
        const operation = enterTransactionOperation(tx);
        const session = operationSession(operation);

        // 1. Non-dispatching sync extent: startCall +0.
        const syncNoDispatch = await countStartCalls(session, () =>
          withOpenerExtent(operation, () => {
            expect(registeredCalls(operation)).toEqual([]);
            return "idle-sync";
          }),
        );
        expect(syncNoDispatch.value).toBe("idle-sync");
        expect(syncNoDispatch.startCalls).toBe(0);
        expect(registeredCalls(operation)).toEqual([]);

        // 2. Non-dispatching async extent: startCall +0.
        const asyncNoDispatch = await countStartCalls(session, () =>
          withOpenerExtent(operation, async () => {
            expect(registeredCalls(operation)).toEqual([]);
            await Promise.resolve();
            return "idle-async";
          }),
        );
        expect(asyncNoDispatch.value).toBe("idle-async");
        expect(asyncNoDispatch.startCalls).toBe(0);
        expect(registeredCalls(operation)).toEqual([]);

        // 3. Statement-free member (compileSql) dispatches nothing: startCall +0.
        const statementFree = await countStartCalls(session, () => {
          withOpenerExtent(operation, () => {
            operation.backend.compileSql?.(sql`SELECT 1`);
            expect(registeredCalls(operation)).toEqual([]);
          });
        });
        expect(statementFree.startCalls).toBe(0);
        expect(registeredCalls(operation)).toEqual([]);

        // 4. Dispatching extent: startCall +1, bracketed from its first statement.
        const observedDuringDispatch: (readonly CallId[])[] = [];
        const restoreObserver = observeGatewayDispatches(() => {
          observedDuringDispatch.push(registeredCalls(operation));
        });
        let callsBeforeFirst: readonly CallId[] | undefined;
        let callsAfterFirst: readonly CallId[] | undefined;
        let callsAfterSecond: readonly CallId[] | undefined;
        try {
          const dispatching = await countStartCalls(session, () =>
            withOpenerExtent(operation, async () => {
              callsBeforeFirst = registeredCalls(operation);
              await operation.backend.getNode(graph.id, "Item", "d-first");
              callsAfterFirst = registeredCalls(operation);
              await operation.backend.getNode(graph.id, "Item", "d-second");
              callsAfterSecond = registeredCalls(operation);
            }),
          );
          expect(dispatching.startCalls).toBe(1);
        } finally {
          restoreObserver();
        }
        expect(callsBeforeFirst).toEqual([]);
        expect(callsAfterFirst).toHaveLength(1);
        expect(callsAfterSecond).toEqual(callsAfterFirst);
        expect(observedDuringDispatch).toHaveLength(2);
        expect(observedDuringDispatch[0]).toEqual(callsAfterFirst);
        expect(observedDuringDispatch[1]).toEqual(callsAfterFirst);
        expect(registeredCalls(operation)).toEqual([]);
      });
    });

    it("matches BASE refusal class and code on an ended generation without reaching the native session (K2-O1 case f)", async () => {
      // Separate live backend/session solely to sample kernel call ids even
      // while the test session's native generation has ended.
      const counterBackend = createTestBackend();
      await counterBackend.transaction(async (counterTx) => {
        const counterSession = openTransactionSession(
          counterTx as unknown as StoreTransactionBackend,
          "adopted",
        );

        for (const endMode of ["ended", "aborted"] as const) {
          const base = await engine.backend();
          const nativeInvocations: string[] = [];
          const observedBackend = deriveBackend(base, {
            transaction: (fn, txOptions) =>
              base.transaction(
                (tx) =>
                  fn(
                    deriveBackend(tx, {
                      getNode: (graphId, kind, id) => {
                        nativeInvocations.push(`getNode:${id}`);
                        return tx.getNode(graphId, kind, id);
                      },
                    }),
                  ),
                txOptions,
              ),
          });
          const graph = nextGraph();
          const [store] = await createStoreWithSchema(
            graph,
            observedBackend,
            {},
          );

          await store.transaction(async (tx) => {
            const operation = enterTransactionOperation(tx);
            const session = operationSession(operation);
            const cause = new Error(`synthetic ${endMode}`);
            recordNativeGenerationEnd(session.native, endMode, cause);
            nativeInvocations.length = 0;

            const expectedClass =
              endMode === "ended" ?
                TransactionClosedError
              : TransactionDoomedError;
            const expectedCode =
              endMode === "ended" ? "TRANSACTION_CLOSED" : "TRANSACTION_DOOMED";

            // 1. Non-dispatching extent on the ended session: no call started,
            //    no start refusal, zero native invocations.
            const nonDispatching = await countStartCalls(counterSession, () =>
              withOpenerExtent(operation, () => "no-dispatch"),
            );
            expect(nonDispatching.value).toBe("no-dispatch");
            expect(nonDispatching.startCalls).toBe(0);
            expect(registeredCalls(operation)).toEqual([]);
            expect(nativeInvocations).toEqual([]);

            // 2. Next statement outside the extent is refused with BASE's class & code.
            let nextStatementError: unknown;
            try {
              await operation.backend.getNode(graph.id, "Item", "f-after-idle");
            } catch (error) {
              nextStatementError = error;
            }
            expect(nextStatementError).toBeInstanceOf(expectedClass);
            if (!(nextStatementError instanceof expectedClass)) {
              throw new TypeError("Expected refusal on next statement.");
            }
            expect(nextStatementError.code).toBe(expectedCode);
            expect(nativeInvocations).toEqual([]);

            // 3. Dispatching extent on the ended session: refused with BASE's
            //    exact class and code, zero statements reach the native session,
            //    and no call leaks after the extent settles.
            let dispatchingError: unknown;
            const dispatchesObserved: string[] = [];
            const restoreObserver = observeGatewayDispatches((dispatch) => {
              dispatchesObserved.push(dispatch.member);
            });
            try {
              await withOpenerExtent(operation, async () => {
                await operation.backend.getNode(
                  graph.id,
                  "Item",
                  "f-dispatching",
                );
              });
            } catch (error) {
              dispatchingError = error;
            } finally {
              restoreObserver();
            }
            expect(dispatchingError).toBeInstanceOf(expectedClass);
            if (!(dispatchingError instanceof expectedClass)) {
              throw new TypeError("Expected refusal on dispatching extent.");
            }
            expect(dispatchingError.code).toBe(expectedCode);
            expect(dispatchingError.constructor).toBe(
              nextStatementError.constructor,
            );
            expect(nativeInvocations).toEqual([]);
            expect(dispatchesObserved).toEqual(["getNode"]);
            expect(registeredCalls(operation)).toEqual([]);
            expect(requireDefined(kernelViewOf(operation)).doomed).toBe(false);
          });
        }
      });
    });

    it("propagates a start refusal when the gateway hook throws without invoking or charging (K2-O1 case f hook throw)", async () => {
      for (const alsoEndNative of [false, true]) {
        const base = await engine.backend();
        const nativeInvocations: string[] = [];
        const observedBackend = deriveBackend(base, {
          transaction: (fn, txOptions) =>
            base.transaction(
              (tx) =>
                fn(
                  deriveBackend(tx, {
                    deleteNode: (params) => {
                      nativeInvocations.push(`deleteNode:${params.id}`);
                      return tx.deleteNode(params);
                    },
                    getNode: (graphId, kind, id) => {
                      nativeInvocations.push(`getNode:${id}`);
                      return tx.getNode(graphId, kind, id);
                    },
                  }),
                ),
              txOptions,
            ),
        });
        const graph = nextGraph();
        const [store] = await createStoreWithSchema(graph, observedBackend, {});

        await store.transaction(async (tx) => {
          const operation = enterTransactionOperation(tx);
          const session = operationSession(operation);
          if (alsoEndNative) {
            recordNativeGenerationEnd(
              session.native,
              "ended",
              new Error("native ended"),
            );
          }
          beginEndHandshake(session);
          nativeInvocations.length = 0;

          const dispatchesObserved: string[] = [];
          const chargedMarks: OperationEntry[] = [];
          const restoreObserver = observeGatewayDispatches((dispatch) => {
            dispatchesObserved.push(dispatch.member);
          });
          const restoreMarks = observeOperationEffectMarks((root) => {
            chargedMarks.push(root);
          });

          let thrownAsync: unknown;
          let thrownSync: unknown;
          try {
            try {
              await withOpenerExtent(operation, async () => {
                await operation.backend.deleteNode({
                  graphId: graph.id,
                  kind: "Item",
                  id: "f-hook-throw-async",
                });
              });
            } catch (error) {
              thrownAsync = error;
            }

            try {
              withOpenerExtent(operation, () => {
                void operation.backend.deleteNode({
                  graphId: graph.id,
                  kind: "Item",
                  id: "f-hook-throw-sync",
                });
              });
            } catch (error) {
              thrownSync = error;
            }
          } finally {
            restoreMarks();
            restoreObserver();
          }

          for (const thrown of [thrownAsync, thrownSync]) {
            expect(thrown).toBeInstanceOf(CompilerInvariantError);
            if (!(thrown instanceof CompilerInvariantError)) {
              throw new TypeError(
                "Expected start refusal CompilerInvariantError.",
              );
            }
            expect(thrown.code).toBe("COMPILER_INVARIANT_ERROR");
          }
          expect(nativeInvocations).toEqual([]);
          expect(dispatchesObserved).toEqual([]);
          expect(chargedMarks).toEqual([]);
          expect(operationEffectMarks(operation)).toBe(0);
          expect(registeredCalls(operation)).toEqual([]);
        });
      }
    });

    it("keeps the gateway hook armed after a throwing start so a caught refusal followed by a second dispatch is refused again", async () => {
      const base = await engine.backend();
      const nativeInvocations: string[] = [];
      const observedBackend = deriveBackend(base, {
        transaction: (fn, txOptions) =>
          base.transaction(
            (tx) =>
              fn(
                deriveBackend(tx, {
                  deleteNode: (params) => {
                    nativeInvocations.push(`deleteNode:${params.id}`);
                    return tx.deleteNode(params);
                  },
                }),
              ),
            txOptions,
          ),
      });
      const graph = nextGraph();
      const [store] = await createStoreWithSchema(graph, observedBackend, {});

      await store.transaction(async (tx) => {
        const operation = enterTransactionOperation(tx);
        const session = operationSession(operation);
        beginEndHandshake(session);
        nativeInvocations.length = 0;

        const dispatchesObserved: string[] = [];
        const chargedMarks: OperationEntry[] = [];
        const restoreObserver = observeGatewayDispatches((dispatch) => {
          dispatchesObserved.push(dispatch.member);
        });
        const restoreMarks = observeOperationEffectMarks((root) => {
          chargedMarks.push(root);
        });

        let firstError: unknown;
        let secondError: unknown;
        let callsAfterBoth: readonly CallId[] | undefined;
        try {
          await withOpenerExtent(operation, async () => {
            try {
              await operation.backend.deleteNode({
                graphId: graph.id,
                kind: "Item",
                id: "disarm-retry-1",
              });
            } catch (error) {
              firstError = error;
            }
            try {
              await operation.backend.deleteNode({
                graphId: graph.id,
                kind: "Item",
                id: "disarm-retry-2",
              });
            } catch (error) {
              secondError = error;
            }
            callsAfterBoth = registeredCalls(operation);
          });
        } finally {
          restoreMarks();
          restoreObserver();
        }

        expect(firstError).toBeInstanceOf(CompilerInvariantError);
        expect(secondError).toBeInstanceOf(CompilerInvariantError);
        if (
          !(firstError instanceof CompilerInvariantError) ||
          !(secondError instanceof CompilerInvariantError)
        ) {
          throw new TypeError("Expected both dispatches to refuse start.");
        }
        expect(secondError.constructor).toBe(firstError.constructor);
        expect(secondError.code).toBe(firstError.code);
        expect(secondError.code).toBe("COMPILER_INVARIANT_ERROR");
        expect(callsAfterBoth).toEqual([]);
        expect(nativeInvocations).toEqual([]);
        expect(dispatchesObserved).toEqual([]);
        expect(chargedMarks).toEqual([]);
        expect(operationEffectMarks(operation)).toBe(0);
        expect(registeredCalls(operation)).toEqual([]);
      });
    });

    it("settles non-dispatching pre-dispatch throws through settleCallSince with bracket-entry since and leaves no kernel call (K2-O1 case g)", async () => {
      const counterBackend = createTestBackend();
      await counterBackend.transaction(async (counterTx) => {
        const counterSession = openTransactionSession(
          counterTx as unknown as StoreTransactionBackend,
          "adopted",
        );

        // 1. Site 5 lockSealed pre-dispatch throw: starts 0 kernel calls,
        //    rolls back cleanly (same commit outcome as BASE), no leaked call.
        let callsInSite5LockSealed: readonly CallId[] | undefined;
        const spyHolder: {
          spy: ReturnType<typeof spyStoreTransactions> | undefined;
        } = { spy: undefined };
        const failingSite5 = await createSite5Fixture(engine, {
          history: false,
          failInLockSealed: true,
          onLockSealed: () => {
            callsInSite5LockSealed = registeredCalls(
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
          const site5Before = sampleKernelCallSequence(counterSession);
          await expect(
            failingSite5.capability.operate({
              descriptor: failingSite5.locator,
              descriptorVersion: 1,
              expectedOrigin: failingSite5.expectedOrigin,
              request: {
                idempotencyKey: "site5-pre-dispatch-throw",
                operationDigest: "digest-g",
                metadata: {},
                mutation: { name: "never-written" },
              },
            }),
          ).rejects.toThrow("site 5 lockSealed failure");
          const site5After = sampleKernelCallSequence(counterSession);
          expect(site5After - site5Before - 1).toBe(0);
          expect(callsInSite5LockSealed).toEqual([]);
          expect(registeredCalls(spy.lastProbe())).toEqual([]);
          const surviving = await failingSite5.store.nodes.Item.find();
          expect(surviving).toEqual([]);
        } finally {
          spy.restore();
        }

        // 2. Bracket B pre-dispatch throw after bracket A settled 1 mark:
        //    starts 0 calls, judges against bracket B's entry since (1),
        //    dooms nothing, and the transaction commits cleanly.
        const graph = nextGraph();
        const [store] = await createStoreWithSchema(
          graph,
          await engine.backend(),
          {},
        );
        await store.transaction(async (tx) => {
          const operation = enterTransactionOperation(tx);
          await withOpenerExtent(operation, async () => {
            await operation.backend.deleteNode({
              graphId: graph.id,
              kind: "Item",
              id: "absent-g",
            });
          });
          expect(operationEffectMarks(operation)).toBe(1);

          const preDispatchError = new InjectedSite4ApplyError(
            "pre-dispatch throw in B",
          );
          let caught: unknown;
          const bResult = await countStartCalls(counterSession, () => {
            try {
              withOpenerExtent(operation, (): void => {
                throw preDispatchError;
              });
            } catch (error) {
              caught = error;
            }
          });
          expect(caught).toBe(preDispatchError);
          expect(bResult.startCalls).toBe(0);
          expect(registeredCalls(operation)).toEqual([]);
          expect(requireDefined(kernelViewOf(operation)).doomed).toBe(false);
          expect(
            operationSession(operation).native.doom.failure,
          ).toBeUndefined();
          await tx.nodes.Item.create({ name: "g-committed" });
        });
        const committedItems = await store.nodes.Item.find();
        expect(committedItems.map((item) => item.name)).toEqual([
          "g-committed",
        ]);

        // 3. Non-dispatching throw inside site 3 B pre-commit hook (after
        //    callback settled): starts 0 kernel calls, yet settleCallSince
        //    still runs and dooms the ending native transaction.
        let hookOp: Operation | undefined;
        let hookCalls: readonly CallId[] | undefined;
        const hookError = new InjectedSite4ApplyError(
          "non-dispatching hook throw",
        );
        const options = withTransactionPreCommitHook(store, {}, (operation) => {
          hookOp = operation;
          hookCalls = registeredCalls(operation);
          throw hookError;
        });
        let hookCaught: unknown;
        try {
          await store.transaction(async (tx) => {
            await tx.nodes.Item.create({ name: "g-rolled-back" });
          }, options);
        } catch (error) {
          hookCaught = error;
        }
        expect(hookCaught).toBe(hookError);
        expect(hookCalls).toEqual([]);
        const resolvedHookOp = requireDefined(hookOp);
        expect(registeredCalls(resolvedHookOp)).toEqual([]);
        expect(
          operationSession(resolvedHookOp).native.doom.failure?.cause,
        ).toBe(hookError);
        const remainingItems = await store.nodes.Item.find();
        expect(remainingItems.map((item) => item.name)).toEqual([
          "g-committed",
        ]);
      });
    });

    it("starts exactly one call and disarms the gateway hook when kernelOperationOf runs inside an armed extent (K2-O1 case h)", async () => {
      const graph = nextGraph();
      const [store] = await createStoreWithSchema(
        graph,
        await engine.backend(),
        {},
      );
      await store.transaction(async (tx) => {
        const operation = enterTransactionOperation(tx);
        const session = operationSession(operation);

        // 1. First bracket: kernelOperationOf runs before any dispatch, then two dispatches run.
        let callA: CallId | undefined;
        const first = await countStartCalls(session, () =>
          withOpenerExtent(operation, async () => {
            expect(registeredCalls(operation)).toEqual([]);
            const kernelOp = requireDefined(kernelOperationOf(operation));
            callA = kernelOp.scope.call;
            expect(registeredCalls(operation)).toEqual([callA]);
            await operation.backend.getNode(graph.id, "Item", "h-a-1");
            expect(registeredCalls(operation)).toEqual([callA]);
            await operation.backend.getNode(graph.id, "Item", "h-a-2");
            expect(registeredCalls(operation)).toEqual([callA]);
            expect(kernelOperationOf(operation)).toBe(kernelOp);
          }),
        );
        expect(first.startCalls).toBe(1);
        expect(registeredCalls(operation)).toEqual([]);

        // 2. Second bracket on the SAME root (which still holds bracket A's ended call):
        //    kernelOperationOf starts a fresh call (not A's) and disarms the gateway hook.
        let callB: CallId | undefined;
        const second = await countStartCalls(session, () =>
          withOpenerExtent(operation, async () => {
            expect(registeredCalls(operation)).toEqual([]);
            const kernelOp = requireDefined(kernelOperationOf(operation));
            callB = kernelOp.scope.call;
            expect(callB).not.toBe(callA);
            expect(registeredCalls(operation)).toEqual([callB]);
            await operation.backend.getNode(graph.id, "Item", "h-b-1");
            expect(registeredCalls(operation)).toEqual([callB]);
          }),
        );
        expect(second.startCalls).toBe(1);
        expect(registeredCalls(operation)).toEqual([]);

        // 3. Reverse order: dispatch runs first, then kernelOperationOf returns the same call.
        let callC: CallId | undefined;
        const third = await countStartCalls(session, () =>
          withOpenerExtent(operation, async () => {
            expect(registeredCalls(operation)).toEqual([]);
            await operation.backend.getNode(graph.id, "Item", "h-c-1");
            const callsAfterDispatch = registeredCalls(operation);
            expect(callsAfterDispatch).toHaveLength(1);
            callC = requireDefined(callsAfterDispatch[0]);
            expect(callC).not.toBe(callB);
            const kernelOp = requireDefined(kernelOperationOf(operation));
            expect(kernelOp.scope.call).toBe(callC);
            expect(registeredCalls(operation)).toEqual([callC]);
          }),
        );
        expect(third.startCalls).toBe(1);
        expect(registeredCalls(operation)).toEqual([]);
      });
    });

    it("starts one extent call, disarms the hook, and ends once when withKernelStep runs inside an armed extent (K2-O1 case h withKernelStep)", async () => {
      const graph = nextGraph();
      const [store] = await createStoreWithSchema(
        graph,
        await engine.backend(),
        {},
      );
      await store.transaction(async (tx) => {
        const operation = enterTransactionOperation(tx);
        const session = operationSession(operation);

        // 1. First armed bracket: withKernelStep starts the extent's own call,
        //    runs statements on it without firing the gateway hook a second
        //    time, leaves the call active after the step returns, and lets
        //    withOpenerExtent end it once (startCall == 1, endCall == 1).
        let callA: CallId | undefined;
        const first = await countStartCalls(session, () =>
          withOpenerExtent(operation, async () => {
            expect(registeredCalls(operation)).toEqual([]);
            await withKernelStep(operation, async (stepSource, kernelOp) => {
              if (!("backend" in stepSource)) {
                throw new TypeError("Expected Operation stepSource.");
              }
              const resolved = requireDefined(kernelOp);
              callA = resolved.scope.call;
              expect(registeredCalls(operation)).toEqual([callA]);
              await stepSource.backend.getNode(graph.id, "Item", "h-step-a-1");
              expect(registeredCalls(operation)).toEqual([callA]);
              expect(stepSource === operation).toBe(true);
              await operation.backend.getNode(graph.id, "Item", "h-step-a-2");
              expect(registeredCalls(operation)).toEqual([callA]);
            });
            // Step returned without ending the extent's call; hook stays disarmed.
            const activeCallA = requireDefined(callA);
            expect(registeredCalls(operation)).toEqual([activeCallA]);
            expect(
              requireDefined(kernelViewOf(operation)).calls.get(activeCallA),
            ).toBe("active");
            await operation.backend.getNode(graph.id, "Item", "h-step-a-3");
            expect(registeredCalls(operation)).toEqual([activeCallA]);
          }),
        );
        expect(first.startCalls).toBe(1);
        expect(registeredCalls(operation)).toEqual([]);

        // 2. Second armed bracket on the same root (holding bracket A's ended
        //    call): withKernelStep starts a fresh extent call, disarms the
        //    hook, and ends once at extent exit.
        let callB: CallId | undefined;
        const second = await countStartCalls(session, () =>
          withOpenerExtent(operation, async () => {
            expect(registeredCalls(operation)).toEqual([]);
            await withKernelStep(operation, async (stepSource, kernelOp) => {
              if (!("backend" in stepSource)) {
                throw new TypeError("Expected Operation stepSource.");
              }
              const resolved = requireDefined(kernelOp);
              callB = resolved.scope.call;
              expect(callB).not.toBe(callA);
              expect(registeredCalls(operation)).toEqual([callB]);
              await stepSource.backend.getNode(graph.id, "Item", "h-step-b-1");
              expect(registeredCalls(operation)).toEqual([callB]);
              expect(stepSource === operation).toBe(true);
            });
            const activeCallB = requireDefined(callB);
            expect(registeredCalls(operation)).toEqual([activeCallB]);
            expect(
              requireDefined(kernelViewOf(operation)).calls.get(activeCallB),
            ).toBe("active");
          }),
        );
        expect(second.startCalls).toBe(1);
        expect(registeredCalls(operation)).toEqual([]);

        // 3. Child operation passed to withKernelStep inside its root's armed
        //    extent: starts the root's one extent call and disarms the hook.
        const child = enterOperation(session, operation);
        let callC: CallId | undefined;
        const third = await countStartCalls(session, () =>
          withOpenerExtent(operation, async () => {
            expect(registeredCalls(operation)).toEqual([]);
            await withKernelStep(child, async (stepSource, kernelOp) => {
              if (!("backend" in stepSource)) {
                throw new TypeError("Expected Operation stepSource.");
              }
              const resolved = requireDefined(kernelOp);
              callC = resolved.scope.call;
              expect(callC).not.toBe(callB);
              expect(registeredCalls(operation)).toEqual([callC]);
              await stepSource.backend.getNode(graph.id, "Item", "h-step-c-1");
              expect(registeredCalls(operation)).toEqual([callC]);
              expect(stepSource === child).toBe(true);
            });
            const activeCallC = requireDefined(callC);
            expect(registeredCalls(operation)).toEqual([activeCallC]);
            await operation.backend.getNode(graph.id, "Item", "h-step-c-2");
            expect(registeredCalls(operation)).toEqual([activeCallC]);
          }),
        );
        expect(third.startCalls).toBe(1);
        expect(registeredCalls(operation)).toEqual([]);
      });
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
        let hookCallsBeforeDispatch: readonly CallId[] | undefined;
        let hookCallsAfterDispatch: readonly CallId[] | undefined;
        let hookOperationCall: CallId | undefined;
        let hookActive = false;
        const options = withTransactionPreCommitHook(
          store,
          {},
          async (operation) => {
            hookCallsBeforeDispatch = [
              ...requireDefined(kernelViewOf(operation)).calls.keys(),
            ];
            await operation.backend.getNode(graph.id, "Item", "o2-hook-probe");
            const viewAfter = requireDefined(kernelViewOf(operation));
            hookCallsAfterDispatch = [...viewAfter.calls.keys()];
            const call = requireDefined(kernelOperationOf(operation));
            hookOperationCall = call.scope.call;
            hookActive = viewAfter.calls.get(call.scope.call) === "active";
          },
        );
        await store.transaction(async (tx) => {
          await tx.nodes.Item.create({ name: `o2-hook-${String(history)}` });
        }, options);
        expect(hookCallsBeforeDispatch).toHaveLength(history ? 1 : 0);
        expect(
          history ? hookCallsBeforeDispatch : hookCallsAfterDispatch,
        ).toEqual([hookOperationCall]);
        expect(hookCallsAfterDispatch).toHaveLength(1);
        expect(hookCallsAfterDispatch).toEqual([hookOperationCall]);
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

    it("triggers lazy start before invoke on site 2 B flushTarget, read-only, port-path, and atomic-registration first statements (K2-O2 case e)", async () => {
      // 1. Site 2 B: call registers at the first flush statement through flushTarget.
      {
        const graph = nextGraph();
        const recording = createRecordingBackend(await engine.backend());
        const [store] = await createStoreWithSchema(graph, recording.backend, {
          history: true,
        });
        let probe: Operation | undefined;
        let callsAtCallbackEnd: readonly CallId[] | undefined;
        let site2BStartCalls = -1;
        const counterBackend = createTestBackend();
        await counterBackend.transaction(async (counterTx) => {
          const counterSession = openTransactionSession(
            counterTx as unknown as StoreTransactionBackend,
            "adopted",
          );
          let beforeFlushSeq = -1;
          try {
            recording.clear();
            recording.setPhase("e-site2-callback");
            await store.transaction(async (tx) => {
              await tx.nodes.Item.create({ name: "e-site2b-item" });
              probe = enterTransactionOperation(tx);
              recording.setProbe(probe);
              callsAtCallbackEnd = registeredCalls(probe);
              beforeFlushSeq = sampleKernelCallSequence(counterSession);
              recording.setPhase("e-site2-B");
            });
            const afterFlushSeq = sampleKernelCallSequence(counterSession);
            site2BStartCalls = afterFlushSeq - beforeFlushSeq - 1;
          } finally {
            recording.setProbe(undefined);
          }
        });
        expect(callsAtCallbackEnd).toEqual([]);
        expect(site2BStartCalls).toBe(1);
        const flushStatements = recording.sessionStatements.filter(
          (entry) => entry.phase === "e-site2-B" && entry.calls !== undefined,
        );
        expect(flushStatements.length).toBeGreaterThanOrEqual(2);
        const firstFlushCall = requireDefined(
          flushStatements[0]?.calls?.[0],
          "expected site 2 B first flush statement to run under a started call",
        );
        for (const entry of flushStatements) {
          expect(entry.calls).toEqual([firstFlushCall]);
        }
        expect(registeredCalls(requireDefined(probe))).toEqual([]);
      }

      // 2. Read-only and port-path first statements (wrapped to observe both
      //    dispatch observer AND native invoke): each moves registeredCalls
      //    from [] to [call] BEFORE invoke and adds no second call on the 2nd.
      const base = await engine.backend();
      let activeOp: Operation | undefined;
      const invokeLog: Readonly<{
        path: string;
        calls: readonly CallId[];
      }>[] = [];
      const instrumentedBackend = deriveBackend(base, {
        transaction: (fn, txOptions) =>
          base.transaction((tx) => {
            const wrapped = deriveBackend(tx, {
              getNode: (graphId, kind, id) => {
                if (activeOp !== undefined) {
                  invokeLog.push({
                    path: "read",
                    calls: registeredCalls(activeOp),
                  });
                }
                return tx.getNode(graphId, kind, id);
              },
              catalog:
                tx.catalog === undefined ?
                  undefined
                : {
                    ...tx.catalog,
                    tableExists: (tableName) => {
                      if (activeOp !== undefined) {
                        invokeLog.push({
                          path: "port",
                          calls: registeredCalls(activeOp),
                        });
                      }
                      return requireDefined(tx.catalog).tableExists(tableName);
                    },
                  },
            });
            return fn(wrapped);
          }, txOptions),
      });

      const graph = nextGraph();
      const [store] = await createStoreWithSchema(
        graph,
        instrumentedBackend,
        {},
      );
      await store.transaction(async (tx) => {
        const operation = enterTransactionOperation(tx);
        const session = operationSession(operation);
        activeOp = operation;
        try {
          // 2a. Read-only first statement
          invokeLog.length = 0;
          const readObserverCalls: (readonly CallId[])[] = [];
          const restoreReadObserver = observeGatewayDispatches(() => {
            readObserverCalls.push(registeredCalls(operation));
          });
          let readAfterFirst: readonly CallId[] | undefined;
          let readAfterSecond: readonly CallId[] | undefined;
          try {
            const readCount = await countStartCalls(session, () =>
              withOpenerExtent(operation, async () => {
                expect(registeredCalls(operation)).toEqual([]);
                await operation.backend.getNode(graph.id, "Item", "e-read-1");
                readAfterFirst = registeredCalls(operation);
                await operation.backend.getNode(graph.id, "Item", "e-read-2");
                readAfterSecond = registeredCalls(operation);
              }),
            );
            expect(readCount.startCalls).toBe(1);
          } finally {
            restoreReadObserver();
          }
          expect(readAfterFirst).toHaveLength(1);
          expect(readAfterSecond).toEqual(readAfterFirst);
          expect(readObserverCalls).toEqual([readAfterFirst, readAfterFirst]);
          expect(invokeLog).toEqual([
            { path: "read", calls: readAfterFirst },
            { path: "read", calls: readAfterFirst },
          ]);
          expect(registeredCalls(operation)).toEqual([]);

          // 2b. Port-path first statement (catalog.tableExists)
          invokeLog.length = 0;
          const portObserverCalls: (readonly CallId[])[] = [];
          const restorePortObserver = observeGatewayDispatches(() => {
            portObserverCalls.push(registeredCalls(operation));
          });
          let portAfterFirst: readonly CallId[] | undefined;
          let portAfterSecond: readonly CallId[] | undefined;
          try {
            const portCount = await countStartCalls(session, () =>
              withOpenerExtent(operation, async () => {
                expect(registeredCalls(operation)).toEqual([]);
                const catalog = requireDefined(operation.backend.catalog);
                await catalog.tableExists("typegraph_nodes");
                portAfterFirst = registeredCalls(operation);
                await catalog.tableExists("typegraph_edges");
                portAfterSecond = registeredCalls(operation);
              }),
            );
            expect(portCount.startCalls).toBe(1);
          } finally {
            restorePortObserver();
          }
          expect(portAfterFirst).toHaveLength(1);
          expect(portAfterSecond).toEqual(portAfterFirst);
          expect(portObserverCalls).toEqual([portAfterFirst, portAfterFirst]);
          expect(invokeLog).toEqual([
            { path: "port", calls: portAfterFirst },
            { path: "port", calls: portAfterFirst },
          ]);
          expect(registeredCalls(operation)).toEqual([]);
        } finally {
          activeOp = undefined;
        }
      });

      // 3. Atomic-registration first statement:
      //    On PGlite, uses the native session atomic executor directly; on
      //    SQLite (which does not register a native session atomic batch),
      //    opens a real TransactionSession over a session-atomic wrapper backed
      //    by the SQLite transaction. In both engines, registeredCalls moves
      //    from [] to [call] BEFORE dispatch/invoke, and the second statement
      //    adds no second call.
      const atomicBase = await engine.backend();
      const atomicGraph = nextGraph();
      const [atomicStore] = await createStoreWithSchema(
        atomicGraph,
        atomicBase,
        {},
      );
      await atomicStore.transaction(async (tx) => {
        const txOp = enterTransactionOperation(tx);
        const atomicOp =
          resolveRegisteredAtomicSqlBatchExecutor(txOp.backend) === undefined ?
            (() => {
              const atomicTarget = Object.create(
                txOp.backend,
              ) as TransactionBackend;
              Object.defineProperties(atomicTarget, {
                capabilities: {
                  enumerable: true,
                  value: {
                    ...txOp.backend.capabilities,
                    execution: {
                      ...txOp.backend.capabilities.execution,
                      atomicBatch: "session",
                    },
                  },
                },
                commands: {
                  enumerable: true,
                  value: {
                    session: "transaction",
                    execute: () =>
                      Promise.resolve({ kind: "unsupported" as const }),
                  },
                },
              });
              registerAtomicSqlProgram(
                atomicTarget,
                async <TRow>(
                  statements: readonly Readonly<{
                    sql: string;
                    params: readonly unknown[];
                  }>[],
                ): Promise<readonly (readonly TRow[])[]> => {
                  const results: (readonly TRow[])[] = [];
                  for (const statement of statements) {
                    results.push(
                      await requireDefined(txOp.backend.executeRaw)<TRow>(
                        statement.sql,
                        statement.params,
                      ),
                    );
                  }
                  return results;
                },
              );
              registerAtomicMutationPrograms(atomicTarget, {
                updateNodes: Object.assign(() => Promise.resolve(0), {
                  maxEntries: 1,
                }),
              } as unknown as AtomicMutationProgramRegistration);
              return enterOperation(
                openTransactionSession(
                  atomicTarget as unknown as StoreTransactionBackend,
                  "adopted",
                ),
              );
            })()
          : txOp;
        const session = operationSession(atomicOp);
        const atomicObserverEvents: Readonly<{
          member: string;
          calls: readonly CallId[];
        }>[] = [];
        const restoreAtomicObserver = observeGatewayDispatches((dispatch) => {
          if (dispatch.member === "atomic.executeAtomicBatch") {
            atomicObserverEvents.push({
              member: dispatch.member,
              calls: registeredCalls(atomicOp),
            });
          }
        });
        let atomicAfterFirst: readonly CallId[] | undefined;
        let atomicAfterSecond: readonly CallId[] | undefined;
        try {
          const atomicCount = await countStartCalls(session, () =>
            withOpenerExtent(atomicOp, async () => {
              expect(registeredCalls(atomicOp)).toEqual([]);
              const executor = requireDefined(
                resolveRegisteredAtomicSqlBatchExecutor(atomicOp.backend),
              );
              await executor([{ sql: "SELECT 1", params: [] }]);
              atomicAfterFirst = registeredCalls(atomicOp);
              await executor([{ sql: "SELECT 2", params: [] }]);
              atomicAfterSecond = registeredCalls(atomicOp);
            }),
          );
          expect(atomicCount.startCalls).toBe(1);
        } finally {
          restoreAtomicObserver();
        }
        expect(atomicAfterFirst).toHaveLength(1);
        expect(atomicAfterSecond).toEqual(atomicAfterFirst);
        expect(atomicObserverEvents).toEqual([
          { member: "atomic.executeAtomicBatch", calls: atomicAfterFirst },
          { member: "atomic.executeAtomicBatch", calls: atomicAfterFirst },
        ]);
        expect(registeredCalls(atomicOp)).toEqual([]);
      });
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
        await withOpenerExtent(root, async () => {
          // Even before the first dispatch, the outer bracket is in flight and refuses nesting.
          expect(registeredCalls(root)).toEqual([]);
          expect(() =>
            withOpenerExtent(root, () => Promise.resolve("nested-pre")),
          ).toThrow(CompilerInvariantError);
          expect(() => withOpenerExtent(root, () => "nested-pre")).toThrow(
            CompilerInvariantError,
          );
          expect(registeredCalls(root)).toEqual([]);

          await root.backend.getNode(graph.id, "Item", "o3-nested-probe");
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
