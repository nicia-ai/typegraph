/**
 * Cross-backend oracles for kernel fence evidence (C6b E-core):
 *
 * - E-O1: KT-5(n) through the Store (PGlite and PostgreSQL).
 * - E-O2: Generation binding across transactions.
 * - E-O3: Graph binding within one transaction.
 * - E-O5b: ECORE-S3 mixed-arm pairs keep BASE's decision.
 * - E-O12: ECORE-S3 kernel decision is final (M1 shape).
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  asNodeId,
  createStore,
  createStoreWithSchema,
  defineEdge,
  defineGraph,
  defineNode,
  partOf,
} from "../../../src";
import { statementExecutionVerdict } from "../../../src/backend/capabilities/resolve";
import { presentFenceEvidence } from "../../../src/backend/command-contract";
import { deriveBackend } from "../../../src/backend/derive-backend";
import type {
  GraphBackend,
  GraphCommandCoordination,
  GraphCommandPort,
  NodeCreateCommand,
  TransactionBackend,
} from "../../../src/backend/types";
import {
  CompilerInvariantError,
  ConfigurationError,
} from "../../../src/errors";
import {
  applyMergePlan,
  branch,
  captureStoreOperationTarget,
  operateStore,
  planMerge,
  unwrap,
} from "../../../src/graph-merge";
import { asBranchId } from "../../../src/graph-merge/types";
import { createRetractionCapability } from "../../../src/provenance";
import {
  enterOperation,
  enterTransactionOperation,
  kernelViewOf,
  openTransactionSession,
  type Operation,
  operationSession,
  type TransactionSession,
} from "../../../src/store/operation-scope";
import {
  freshSnapshotUnprovableError,
  refuseWriterBetweenSnapshotAndGraphLock,
} from "../../../src/store/operations/write-fence-prelude";
import { runRecordedTransactionSavepoint } from "../../../src/store/recorded-capture";
import {
  assertGraphWriteLockConverges,
  createRecordedGraphLockMemo,
  executeGraphCommand,
  fenceLockOnlyDecision,
  type GraphWriteLock,
  isKeyedGraphWriteLock,
  lockGraphWriteByCombinedFence,
  lockRecordedGraphDecision,
  lockRecordedGraphWrite,
  presentGraphWriteLock,
  type RecordedGraphLockMemo,
} from "../../../src/store/recorded-capture/clock";
import { generateId } from "../../../src/utils/id";
import { requireDefined } from "../../../src/utils/presence";
import { advisoryOnlyBackend } from "../../advisory-only-backend";
import { type IntegrationTestContext } from "./test-context";

const Task = defineNode("FeTask", {
  schema: z.object({ name: z.string() }),
});
const dependsOn = defineEdge("feDependsOn", { schema: z.object({}) });

const acyclicityGraph = defineGraph({
  id: "fence_evidence_acyclicity",
  nodes: { FeTask: { type: Task } },
  edges: {
    feDependsOn: {
      type: dependsOn,
      from: [Task],
      to: [Task],
      cardinality: "many",
      acyclic: true,
    },
  },
});

const Source = defineNode("FeSource", {
  schema: z.object({
    label: z.string(),
    retracted: z.boolean().default(false),
  }),
});
const Fact = defineNode("FeFact", {
  schema: z.object({ label: z.string() }),
});
const Justification = defineNode("FeJustification", {
  schema: z.object({ label: z.string() }),
});
const premiseOf = defineEdge("fePremiseOf");
const derives = defineEdge("feDerives");

const provenanceGraph = defineGraph({
  id: "fence_evidence_provenance",
  nodes: {
    FeSource: { type: Source },
    FeFact: { type: Fact },
    FeJustification: { type: Justification },
  },
  edges: {
    fePremiseOf: {
      type: premiseOf,
      from: [Source],
      to: [Justification],
    },
    feDerives: {
      type: derives,
      from: [Justification],
      to: [Fact],
    },
  },
});

const Whole = defineNode("FeWhole", {
  schema: z.object({ label: z.string() }),
});
const Part = defineNode("FePart", {
  schema: z.object({ label: z.string() }),
});
const holds = defineEdge("feHolds", { schema: z.object({}) });

const compositionGraph = defineGraph({
  id: "fence_evidence_composition",
  nodes: { FeWhole: { type: Whole }, FePart: { type: Part } },
  edges: {
    feHolds: { type: holds, from: [Part], to: [Whole], cardinality: "one" },
  },
  ontology: [partOf(Part, Whole, { via: holds, existence: "required" })],
});

const FENCE_REFUSAL = {
  code: "FENCE_EVIDENCE_REQUIRES_FRESH_SNAPSHOT",
  subject: "Fence evidence decision",
} as const;

const SAVEPOINT_NODE_COMMAND: NodeCreateCommand = {
  kind: "node.create",
  plan: {
    entity: "node",
    params: {
      graphId: "graph-a",
      kind: "FeTask",
      id: "sp-node-1",
      props: { name: "sp" },
    },
    idGenerated: true,
    mode: { kind: "ordinary" },
    claims: [],
    projections: [],
  },
};

function sessionUnbracketedSet(
  session: TransactionSession,
): ReadonlySet<unknown> {
  const symbol = Object.getOwnPropertySymbols(session).find(
    (key) => key.description === "typegraph.sessionUnbracketed",
  );
  expect(symbol).toBeDefined();
  const unbracketed: unknown = Reflect.get(session, requireDefined(symbol));
  expect(unbracketed).toBeInstanceOf(Set);
  return unbracketed as ReadonlySet<unknown>;
}

function makeFreshRecordingPort(
  onCommand: (coordination: "none" | GraphCommandCoordination) => void,
): GraphCommandPort {
  return {
    session: "transaction",
    execute(_command, context) {
      onCommand(context.coordination);
      return Promise.resolve({
        outcome: "rejected",
        entity: "node",
        reason: "unknown",
      });
    },
  };
}

function wrapTxCountingKeyedFences(
  tx: TransactionBackend,
  onFence: () => void,
): TransactionBackend {
  return deriveBackend(tx, {
    capabilities: tx.capabilities,
    execute: <Row>(
      query: Parameters<TransactionBackend["execute"]>[0],
    ): Promise<readonly Row[]> => {
      const compiled = requireDefined(tx.compileSql)(query);
      if (
        compiled.sql.includes("pg_advisory_xact_lock") &&
        compiled.params.includes("typegraph:recorded-graph-write")
      ) {
        onFence();
      }
      return tx.execute<Row>(query);
    },
    ...(tx.lockSchemaVersionAndGraphWrite === undefined ?
      {}
    : {
        lockSchemaVersionAndGraphWrite: (...args) => {
          onFence();
          return requireDefined(tx.lockSchemaVersionAndGraphWrite)(...args);
        },
      }),
  });
}

function wrapBackendCountingKeyedFences<TBackend extends GraphBackend>(
  backend: TBackend,
  onFence: () => void,
): TBackend {
  const overrides: Pick<GraphBackend, "capabilities" | "transaction"> = {
    capabilities: backend.capabilities,
    transaction: (fn, options) =>
      backend.transaction(
        (tx) => fn(wrapTxCountingKeyedFences(tx, onFence)),
        options,
      ),
  };
  return deriveBackend<GraphBackend>(backend, overrides) as TBackend;
}

export function registerFenceEvidenceIntegrationTests(
  context: IntegrationTestContext,
): void {
  describe("kernel fence evidence (C6b E-core)", () => {
    it("E-O1: KT-5(n) through the Store distinguishes fenceRow none vs advanced across isolations", async (testContext) => {
      if (context.getBackend().dialect !== "postgres") {
        testContext.skip();
        return;
      }

      const [fencedStore] = await createStoreWithSchema(
        acyclicityGraph,
        context.getBackend(),
      );
      const taskA = await fencedStore.nodes.FeTask.create({ name: "A" });
      const taskB = await fencedStore.nodes.FeTask.create({ name: "B" });
      const taskC = await fencedStore.nodes.FeTask.create({ name: "C" });
      const taskD = await fencedStore.nodes.FeTask.create({ name: "D" });

      const advisoryBackend = advisoryOnlyBackend(context.getBackend());
      const [advisoryStore] = await createStoreWithSchema(
        acyclicityGraph,
        advisoryBackend,
      );

      // repeatable_read + fenceRow "none" (advisory-only, no fences table) -> refused
      await expect(
        advisoryStore.transaction(
          async (tx) => {
            await tx.edges.feDependsOn.create(taskA, taskB, {});
          },
          { isolationLevel: "repeatable_read" },
        ),
      ).rejects.toThrow(
        expect.objectContaining({
          name: ConfigurationError.name,
          details: expect.objectContaining({
            code: "EDGE_ACYCLICITY_REQUIRES_FRESH_SNAPSHOT",
            isolation: "repeatable_read",
            fenceRow: "none",
          }) as unknown,
        }),
      );

      // read_committed + fenceRow "none" -> admitted
      await advisoryStore.transaction(
        async (tx) => {
          await tx.edges.feDependsOn.create(taskA, taskB, {});
        },
        { isolationLevel: "read_committed" },
      );

      // repeatable_read + fenceRow "advanced" (full fences table) -> admitted
      await fencedStore.transaction(
        async (tx) => {
          await tx.edges.feDependsOn.create(taskB, taskC, {});
        },
        { isolationLevel: "repeatable_read" },
      );

      // read_committed + fenceRow "advanced" -> admitted
      await fencedStore.transaction(
        async (tx) => {
          await tx.edges.feDependsOn.create(taskC, taskD, {});
        },
        { isolationLevel: "read_committed" },
      );

      // Session-rewritten isolation: caller requests read_committed, but the
      // underlying session runs at repeatable_read with fenceRow "none".
      // Must refuse from observed acquisition, never from requested isolation.
      const rewrittenAdvisory = deriveBackend<GraphBackend>(advisoryBackend, {
        transaction: (fn, options) =>
          advisoryBackend.transaction(fn, {
            ...options,
            isolationLevel: "repeatable_read",
          }),
      });
      const rewrittenStore = createStore(acyclicityGraph, rewrittenAdvisory);
      await expect(
        rewrittenStore.transaction(
          async (tx) => {
            await tx.edges.feDependsOn.create(taskA, taskD, {});
          },
          { isolationLevel: "read_committed" },
        ),
      ).rejects.toThrow(
        expect.objectContaining({
          name: ConfigurationError.name,
          details: expect.objectContaining({
            code: "EDGE_ACYCLICITY_REQUIRES_FRESH_SNAPSHOT",
            isolation: "repeatable_read",
            fenceRow: "none",
          }) as unknown,
        }),
      );

      // Kernel-arm KT-5(n) check on the same rewritten session: Operation-minted,
      // Operation-presented `fenceLockOnlyDecision` must refuse from observed
      // `acquisition` (`repeatable_read`, `fenceRow: "none"`), not requested isolation.
      await rewrittenStore.transaction(
        async (tx) => {
          const op = enterTransactionOperation(tx);
          const lock = await lockRecordedGraphWrite(
            op,
            acyclicityGraph.id,
            undefined,
          );
          await expect(
            fenceLockOnlyDecision(op, acyclicityGraph.id, lock, FENCE_REFUSAL),
          ).rejects.toThrow(
            expect.objectContaining({
              name: ConfigurationError.name,
              details: expect.objectContaining({
                code: FENCE_REFUSAL.code,
                isolation: "repeatable_read",
                fenceRow: "none",
              }) as unknown,
            }),
          );
        },
        { isolationLevel: "read_committed" },
      );
    });

    it("E-O2: refuses a lock minted in one transaction when presented in a later transaction", async (testContext) => {
      if (context.getBackend().dialect !== "postgres") {
        testContext.skip();
        return;
      }

      const eo2Graph = defineGraph({
        id: `fe-eo2-${generateId()}`,
        nodes: { FeTask: { type: Task } },
        edges: {},
      });
      const [store] = await createStoreWithSchema(
        eo2Graph,
        context.getBackend(),
      );
      let lockFromTxA: GraphWriteLock | undefined;

      await store.transaction(async (txA) => {
        const opA = enterTransactionOperation(txA);
        lockFromTxA = await lockRecordedGraphWrite(opA, eo2Graph.id, undefined);
        expect(isKeyedGraphWriteLock(lockFromTxA)).toBe(true);
      });

      const minted = requireDefined(lockFromTxA);
      await store.transaction(async (txB) => {
        const opB = enterTransactionOperation(txB);
        await expect(
          fenceLockOnlyDecision(opB, eo2Graph.id, minted, FENCE_REFUSAL),
        ).rejects.toThrow(
          expect.objectContaining({
            name: CompilerInvariantError.name,
            message:
              "A keyed graph write lock cannot serve another graph or transaction.",
            details: expect.objectContaining({
              graphId: eo2Graph.id,
              refusal: "EVIDENCE_OTHER_GENERATION",
            }) as unknown,
          }),
        );

        // Distinguish kernel arm from legacy arm via N11 precedence when both
        // generation and graph disagree: kernel checks generation first
        // (EVIDENCE_OTHER_GENERATION); legacy checks graph first (EVIDENCE_OTHER_GRAPH).
        expect(
          presentGraphWriteLock(
            opB,
            "other-graph",
            minted,
            "post-fence-commits",
          ),
        ).toEqual({
          decision: "evidence-refused",
          refusal: { code: "EVIDENCE_OTHER_GENERATION", unit: undefined },
        });
        expect(
          presentGraphWriteLock(
            opB.backend,
            "other-graph",
            minted,
            "post-fence-commits",
          ),
        ).toEqual({
          decision: "evidence-refused",
          refusal: { code: "EVIDENCE_OTHER_GRAPH", unit: undefined },
        });
      });
    });

    it("E-O3: refuses a lock minted for graph g1 when presented for graph g2 in the same transaction", async (testContext) => {
      if (context.getBackend().dialect !== "postgres") {
        testContext.skip();
        return;
      }

      const graphOne = `fe-eo3-g1-${generateId()}`;
      const graphTwo = `fe-eo3-g2-${generateId()}`;

      await context.getBackend().transaction(async (tx) => {
        const operation = enterOperation(openTransactionSession(tx, "adopted"));
        const lock = await lockRecordedGraphWrite(
          operation,
          graphOne,
          undefined,
        );
        expect(isKeyedGraphWriteLock(lock)).toBe(true);

        await expect(
          fenceLockOnlyDecision(operation, graphTwo, lock, FENCE_REFUSAL),
        ).rejects.toThrow(
          expect.objectContaining({
            name: CompilerInvariantError.name,
            message:
              "A keyed graph write lock cannot serve another graph or transaction.",
            details: expect.objectContaining({
              graphId: graphTwo,
              refusal: "EVIDENCE_OTHER_GRAPH",
            }) as unknown,
          }),
        );
      });
    });

    it("E-O4: preserves command port, kernel evidence, and memo identity across production steps with single acquisition", async (testContext) => {
      // eslint-disable-next-line unicorn/consistent-function-scoping -- This fixture belongs to E-O4 only.
      function commandFor(graphId: string): NodeCreateCommand {
        return {
          ...SAVEPOINT_NODE_COMMAND,
          plan: {
            ...SAVEPOINT_NODE_COMMAND.plan,
            params: { ...SAVEPOINT_NODE_COMMAND.plan.params, graphId },
          },
        };
      }
      if (context.getBackend().dialect !== "postgres") {
        testContext.skip();
        return;
      }

      const graphId = `fe-eo4-${generateId()}`;
      const combinedGraphId = `fe-eo4-combined-${generateId()}`;
      await context.getBackend().transaction(async (rawTx) => {
        let fenceStatements = 0;
        const portsSeen: GraphCommandPort[] = [];
        const coordinationSeen: GraphCommandCoordination[] = [];
        const recordingTx = wrapTxCountingKeyedFences(rawTx, () => {
          fenceStatements += 1;
        });
        Object.defineProperty(recordingTx, "commands", {
          configurable: true,
          enumerable: true,
          get(): GraphCommandPort {
            const fresh = makeFreshRecordingPort((coordination) => {
              if (coordination !== "none") coordinationSeen.push(coordination);
            });
            portsSeen.push(fresh);
            return fresh;
          },
        });

        const session = openTransactionSession(recordingTx, "adopted");
        const siblingSession = openTransactionSession(recordingTx, "adopted");
        const memo = createRecordedGraphLockMemo(session);
        const op = enterOperation(session);
        const siblingOp = enterOperation(siblingSession);

        const firstLock = await lockRecordedGraphWrite(op, graphId, memo);
        await executeGraphCommand(op, commandFor(graphId), {
          graphId,
          lock: firstLock,
        });
        expect(fenceStatements).toBe(1);
        expect(portsSeen).toHaveLength(1);
        expect(firstLock.graphLocks).toBe(memo);
        const port1 = requireDefined(portsSeen[0]);
        expect(
          presentFenceEvidence(
            port1,
            requireDefined(coordinationSeen[0]),
            graphId,
            "post-fence-commits",
          ).decision,
        ).toBe("admitted");
        expect(
          presentGraphWriteLock(
            siblingOp,
            graphId,
            firstLock,
            "post-fence-commits",
          ),
        ).toEqual({
          decision: "evidence-refused",
          refusal: { code: "EVIDENCE_OTHER_GENERATION", unit: undefined },
        });

        const secondLock = await lockRecordedGraphWrite(op, graphId, memo);
        await executeGraphCommand(op, commandFor(graphId), {
          graphId,
          lock: secondLock,
        });
        expect(fenceStatements).toBe(1);
        expect(portsSeen).toHaveLength(2);
        const port2 = requireDefined(portsSeen[1]);
        expect(port2).not.toBe(port1);
        expect(secondLock.graphLocks).toBe(memo);
        expect(
          presentFenceEvidence(
            port2,
            requireDefined(coordinationSeen[1]),
            graphId,
            "post-fence-commits",
          ).decision,
        ).toBe("admitted");
        expect(
          presentFenceEvidence(
            port1,
            requireDefined(coordinationSeen[1]),
            graphId,
            "post-fence-commits",
          ).decision,
        ).toBe("evidence-refused");
        expect(
          presentGraphWriteLock(
            siblingOp,
            graphId,
            secondLock,
            "post-fence-commits",
          ),
        ).toEqual({
          decision: "evidence-refused",
          refusal: { code: "EVIDENCE_OTHER_GENERATION", unit: undefined },
        });

        const combinedLock = requireDefined(
          await lockGraphWriteByCombinedFence(
            op,
            combinedGraphId,
            () =>
              Promise.resolve({
                isolation: "read_committed",
                fenceRow: "advanced",
              }),
            memo,
          ),
        );
        await executeGraphCommand(op, commandFor(combinedGraphId), {
          graphId: combinedGraphId,
          lock: combinedLock,
        });
        expect(portsSeen).toHaveLength(3);
        const port3 = requireDefined(portsSeen[2]);
        expect(combinedLock.graphLocks).toBe(memo);
        expect(
          presentFenceEvidence(
            port3,
            requireDefined(coordinationSeen[2]),
            combinedGraphId,
            "post-fence-commits",
          ).decision,
        ).toBe("admitted");

        const followUpLock = await lockRecordedGraphWrite(
          op,
          combinedGraphId,
          memo,
        );
        expect(fenceStatements).toBe(1);
        expect(followUpLock.graphLocks).toBe(memo);
      });

      let firstSessionMemo: RecordedGraphLockMemo | undefined;
      let firstSessionAcquisitions = 0;
      let secondSessionAcquisitions = 0;
      await context.getBackend().transaction(async (rawTx) => {
        const recordingTx = wrapTxCountingKeyedFences(rawTx, () => {
          firstSessionAcquisitions += 1;
        });
        const session = openTransactionSession(recordingTx, "adopted");
        firstSessionMemo = createRecordedGraphLockMemo(session);
        await lockRecordedGraphWrite(
          enterOperation(session),
          graphId,
          firstSessionMemo,
        );
      });
      await context.getBackend().transaction(async (rawTx) => {
        const recordingTx = wrapTxCountingKeyedFences(rawTx, () => {
          secondSessionAcquisitions += 1;
        });
        const session = openTransactionSession(recordingTx, "adopted");
        const operation = enterOperation(session);
        await lockRecordedGraphWrite(
          operation,
          graphId,
          createRecordedGraphLockMemo(session),
        );
        await expect(
          lockRecordedGraphWrite(
            operation,
            graphId,
            requireDefined(firstSessionMemo),
          ),
        ).rejects.toThrow(CompilerInvariantError);
      });
      expect(firstSessionAcquisitions).toBe(1);
      expect(secondSessionAcquisitions).toBe(1);
    });

    it("E-O5: leaves no extent call or unbracketed entry after operateStore writes on a keyed fence", async (testContext) => {
      if (context.getBackend().dialect !== "postgres") {
        testContext.skip();
        return;
      }

      const eo5Graph = defineGraph({
        id: `fe-eo5-${generateId()}`,
        nodes: { FeTask: { type: Task } },
        edges: {},
      });
      let fenceStatements = 0;
      const countingBackend = wrapBackendCountingKeyedFences(
        context.getBackend(),
        () => {
          fenceStatements += 1;
        },
      );
      const [store] = await createStoreWithSchema(eo5Graph, countingBackend, {
        history: true,
      });
      const target = await captureStoreOperationTarget(store);
      let capturedProbe: Operation | undefined;
      let capturedSession: TransactionSession | undefined;

      const applied = unwrap(
        await operateStore(
          store,
          {
            target,
            idempotencyKey: `fe-eo5-key-${generateId()}`,
            metadata: { caller: "fe-eo5" },
            mutation: { first: "a", second: "b" },
          },
          async (tx) => {
            await tx.nodes.FeTask.create({ name: "a" });
            await tx.nodes.FeTask.create({ name: "b" });
            const probe = enterTransactionOperation(tx);
            const txSession = operationSession(probe);
            capturedProbe = probe;
            capturedSession = txSession;
            expect(requireDefined(kernelViewOf(probe)).calls.size).toBe(0);
            expect(sessionUnbracketedSet(txSession).size).toBe(0);
            return { ok: true };
          },
        ),
      );

      expect(applied.outcome).toBe("applied");
      expect(fenceStatements).toBeGreaterThanOrEqual(1);
      expect(
        requireDefined(kernelViewOf(requireDefined(capturedProbe))).calls.size,
      ).toBe(0);
      expect(sessionUnbracketedSet(requireDefined(capturedSession)).size).toBe(
        0,
      );
    });

    it("E-O5b: mixed-arm pairs keep BASE's decision in both directions", async (testContext) => {
      if (context.getBackend().dialect !== "postgres") {
        testContext.skip();
        return;
      }

      // Direction 1 (handle-minted -> Operation-presented):
      // provenance assertHolds + explicit captured write in store.transaction
      // on a history store (write-transaction.ts:1504/1521 -> store.ts:5792).
      let direction1FenceStatements = 0;
      const [countingHistoryStore] = await createStoreWithSchema(
        provenanceGraph,
        wrapBackendCountingKeyedFences(context.getBackend(), () => {
          direction1FenceStatements += 1;
        }),
        { history: true },
      );
      const source = await countingHistoryStore.nodes.FeSource.create(
        { label: "src" },
        { id: "src-1" },
      );
      const justification =
        await countingHistoryStore.nodes.FeJustification.create(
          { label: "just" },
          { id: "just-1" },
        );
      const fact = await countingHistoryStore.nodes.FeFact.create(
        { label: "fact" },
        { id: "fact-1" },
      );
      await countingHistoryStore.edges.fePremiseOf.create(
        source,
        justification,
        {},
      );
      await countingHistoryStore.edges.feDerives.create(
        justification,
        fact,
        {},
      );

      const provenance = createRetractionCapability(countingHistoryStore, {
        source: { kinds: ["FeSource"], retractedField: "retracted" },
        justification: { kind: "FeJustification" },
        fact: { kinds: ["FeFact"] },
        premiseOf: { kind: "fePremiseOf" },
        derives: { kind: "feDerives" },
      });

      direction1FenceStatements = 0;
      await countingHistoryStore.transaction(async (tx) => {
        await provenance.assertHolds(tx, [{ kind: "FeFact", id: fact.id }]);
        await tx.nodes.FeFact.create(
          { label: "captured-under-mixed-arm" },
          { id: "fact-captured" },
        );
        // Exercise the handle-minted -> Operation-presented mixed pair on the
        // same real Postgres transaction (write-transaction.ts now passes
        // `frame` on HEAD, so pin this direction explicitly on the session too).
        const op = enterTransactionOperation(tx);
        const handleMinted = await lockRecordedGraphWrite(
          op.backend,
          provenanceGraph.id,
          undefined,
        );
        expect(isKeyedGraphWriteLock(handleMinted)).toBe(true);
        expect(
          presentGraphWriteLock(
            op,
            provenanceGraph.id,
            handleMinted,
            "every-earlier-holder",
          )?.decision,
        ).toBe("admitted");
      });
      expect(direction1FenceStatements).toBeGreaterThanOrEqual(1);
      expect(
        await countingHistoryStore.nodes.FeFact.getById(
          asNodeId("fact-captured"),
        ),
      ).toMatchObject({ label: "captured-under-mixed-arm" });

      // Direction 2 (Operation-minted -> handle-presented):
      // graph-merge composition orphan check followed by cascade fence
      // (merge.ts:4168 -> composition-cascade.ts:554).
      let direction2FenceStatements = 0;
      const [countingTarget] = await createStoreWithSchema(
        compositionGraph,
        wrapBackendCountingKeyedFences(context.getBackend(), () => {
          direction2FenceStatements += 1;
        }),
        { revisionTracking: true },
      );
      await countingTarget.nodes.FeWhole.create({ label: "w1" }, { id: "w1" });
      await countingTarget.nodes.FePart.create(
        { label: "p1" },
        { id: "p1", partOf: { whole: { kind: "FeWhole", id: "w1" } } },
      );
      const forked = unwrap(
        await branch(countingTarget, () => context.createIsolatedBackend(), {
          id: asBranchId("fe-eo5b-branch"),
        }),
      );
      await forked.store.nodes.FeWhole.delete(asNodeId("w1"));
      const artifact = unwrap(await planMerge(countingTarget, [forked]));
      direction2FenceStatements = 0;
      unwrap(await applyMergePlan(countingTarget, artifact));
      expect(direction2FenceStatements).toBeGreaterThanOrEqual(1);
      expect(
        await countingTarget.nodes.FeWhole.getById(asNodeId("w1")),
      ).toBeUndefined();
      expect(
        await countingTarget.nodes.FePart.getById(asNodeId("p1")),
      ).toBeUndefined();
    });

    it("E-O6 (savepoint rollback): kernel-arm lock minted inside a rolled-back savepoint matches BASE outcome", async (testContext) => {
      if (context.getBackend().dialect !== "postgres") {
        testContext.skip();
        return;
      }

      const graphId = `fe-eo6-sp-${generateId()}`;
      const verdict = statementExecutionVerdict(context.getBackend());
      expect(verdict.supported).toBe(true);
      if (!verdict.supported) return;
      await context.getBackend().transaction(async (tx) => {
        const session = openTransactionSession(tx, "adopted");
        const op = enterOperation(session);

        let lockInsideSavepoint: GraphWriteLock | undefined;
        await runRecordedTransactionSavepoint(
          op,
          op.backend,
          verdict,
          "fe_eo6_sp_rollback",
          async () => {
            lockInsideSavepoint = await lockRecordedGraphWrite(
              op,
              graphId,
              undefined,
            );
            return {
              action: "rollback",
              value: undefined,
              cause: new Error("rollback savepoint"),
            };
          },
        );
        const minted = requireDefined(lockInsideSavepoint);
        expect(isKeyedGraphWriteLock(minted)).toBe(true);

        // BASE 2417841c outcome: admitted across all five §3.4 consumers.
        await expect(
          fenceLockOnlyDecision(op, graphId, minted, FENCE_REFUSAL),
        ).resolves.toBeUndefined();
        await expect(
          lockRecordedGraphDecision(op, graphId, minted),
        ).resolves.toBeDefined();
        expect(() => {
          refuseWriterBetweenSnapshotAndGraphLock(
            op,
            graphId,
            minted,
            (isolation) =>
              freshSnapshotUnprovableError(
                "eo6-sp-check",
                graphId,
                isolation,
                "evidence",
              ),
          );
        }).not.toThrow();
        expect(() => {
          assertGraphWriteLockConverges(op, graphId, minted);
        }).not.toThrow();
        await expect(
          executeGraphCommand(
            op,
            {
              ...SAVEPOINT_NODE_COMMAND,
              plan: {
                ...SAVEPOINT_NODE_COMMAND.plan,
                params: {
                  ...SAVEPOINT_NODE_COMMAND.plan.params,
                  graphId,
                },
              },
            },
            { graphId, lock: minted },
          ),
        ).resolves.toBeDefined();
      });
    });

    it("E-O12: kernel decision is final when two Operation sessions share one native transaction (M1 shape)", async (testContext) => {
      if (context.getBackend().dialect !== "postgres") {
        testContext.skip();
        return;
      }

      const graphId = `fe-eo12-${generateId()}`;
      await context.getBackend().transaction(async (tx) => {
        const sessionOne = openTransactionSession(tx, "adopted");
        const sessionTwo = openTransactionSession(tx, "adopted");
        const opOne = enterOperation(sessionOne);
        const opTwo = enterOperation(sessionTwo);

        const lock = await lockRecordedGraphWrite(opOne, graphId, undefined);
        expect(isKeyedGraphWriteLock(lock)).toBe(true);

        // Both sides are on the kernel arm, over the same native transaction:
        // legacy proof would admit (equal native handle), but kernel refuses
        // EVIDENCE_OTHER_GENERATION and that refusal is final.
        await expect(
          fenceLockOnlyDecision(opTwo, graphId, lock, FENCE_REFUSAL),
        ).rejects.toThrow(
          expect.objectContaining({
            name: CompilerInvariantError.name,
            message:
              "A keyed graph write lock cannot serve another graph or transaction.",
            details: expect.objectContaining({
              graphId,
              refusal: "EVIDENCE_OTHER_GENERATION",
            }) as unknown,
          }),
        );
      });
    });
  });
}
