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
import { CompilerInvariantError } from "../src/errors";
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
import { unwrap } from "../src/graph-merge/result";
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
import {
  enterCall,
  enterOperation,
  enterTransactionOperation,
  exitCall,
  kernelOperationOf,
  kernelViewOf,
  type Operation,
  type OperationEntry,
  operationSession,
  withOpenerExtent,
} from "../src/store/operation-scope";
import { withTransactionPreCommitHook } from "../src/store/recorded-capture";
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

type ItemGraph = ReturnType<typeof itemGraph>;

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
  options?: Readonly<{ fakeEvidenceTable?: string }>,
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
      getNode: (graphId: string, kind: string, id: string) => {
        sessionStatements.push({
          member: "getNode",
          phase: currentPhase,
          sqlText: undefined,
          calls: snapshotCalls(),
        });
        return tx.getNode(graphId, kind, id);
      },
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
          const applied = unwrap(
            await operateStore(store, input, async (tx) => {
              callsInCallback = registeredCalls(enterTransactionOperation(tx));
              const node = await tx.nodes.Item.create({ name: "item-1" });
              return { id: node.id };
            }),
          );
          expect(applied.outcome).toBe("applied");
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
        await store.transaction(async (tx) => {
          probe = enterTransactionOperation(tx);
          callsInCallback = registeredCalls(probe);
          await tx.nodes.Item.create({ name: `o1-tx-${String(history)}` });
        });
        expect(callsInCallback).toEqual([]);
        expect(registeredCalls(requireDefined(probe))).toEqual([]);
      }
    });

    it("ends site 5's A bracket before operations.apply and after operate returns", async () => {
      let callsInApply: readonly CallId[] | undefined;
      const fixture = await createSite5Fixture(engine, {
        history: false,
        onApply: (tx) => {
          callsInApply = registeredCalls(enterTransactionOperation(tx));
          return Promise.resolve();
        },
      });
      const spy = spyStoreTransactions(
        fixture.store,
        fixture.recording.setProbe,
      );
      try {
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
        const applied = unwrap(
          await applyMergePlan(target, plan, {
            beforeApply: () => {
              callsInBeforeApply = registeredCalls(spy.lastProbe());
              return Promise.resolve();
            },
            afterApply: (tx) => {
              callsInAfterApply = registeredCalls(
                enterTransactionOperation(tx),
              );
              return Promise.resolve();
            },
          }),
        );
        expect(applied.merged.nodes).toBe(1);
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
        try {
          await expect(
            withOpenerExtent(operation, () =>
              Promise.reject(new Error("boom inside A")),
            ),
          ).rejects.toThrow("boom inside A");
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
      const failingSite5 = await createSite5Fixture(engine, {
        history: false,
        failInLockSealed: true,
      });
      const spy = spyStoreTransactions(
        failingSite5.store,
        failingSite5.recording.setProbe,
      );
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
        expect(registeredCalls(spy.lastProbe())).toEqual([]);
      } finally {
        spy.restore();
      }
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
    it("refuses a child operation and leaves no call registered", async () => {
      const graph = nextGraph();
      const [store] = await createStoreWithSchema(
        graph,
        await engine.backend(),
        {},
      );
      await store.transaction(async (tx) => {
        const root = enterTransactionOperation(tx);
        const child = enterOperation(operationSession(root), root);
        await expect(
          withOpenerExtent(child, () => Promise.resolve("nope")),
        ).rejects.toBeInstanceOf(CompilerInvariantError);
        expect(registeredCalls(root)).toEqual([]);
      });
    });

    it("refuses a nested withOpenerExtent on a running root without ending the outer call", async () => {
      const graph = nextGraph();
      const [store] = await createStoreWithSchema(
        graph,
        await engine.backend(),
        {},
      );
      await store.transaction(async (tx) => {
        const root = enterTransactionOperation(tx);
        await withOpenerExtent(root, async () => {
          const outerCalls = registeredCalls(root);
          expect(outerCalls).toHaveLength(1);
          await expect(
            withOpenerExtent(root, () => Promise.resolve("nested")),
          ).rejects.toBeInstanceOf(CompilerInvariantError);
          // The outer call must still be live after the nested refusal.
          expect(registeredCalls(root)).toEqual(outerCalls);
        });
        expect(registeredCalls(root)).toEqual([]);
      });
    });

    it("refuses a root whose call was already entered with enterCall", async () => {
      const graph = nextGraph();
      const [store] = await createStoreWithSchema(
        graph,
        await engine.backend(),
        {},
      );
      await store.transaction(async (tx) => {
        const root = enterCall(enterTransactionOperation(tx));
        try {
          await expect(
            withOpenerExtent(root, () => Promise.resolve("running")),
          ).rejects.toBeInstanceOf(CompilerInvariantError);
        } finally {
          exitCall(root);
        }
        expect(registeredCalls(root)).toEqual([]);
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
