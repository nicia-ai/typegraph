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
  createStoreWithSchema,
  defineEdge,
  defineGraph,
  defineNode,
  partOf,
} from "../../../src";
import {
  CompilerInvariantError,
  ConfigurationError,
} from "../../../src/errors";
import {
  applyMergePlan,
  branch,
  planMerge,
  unwrap,
} from "../../../src/graph-merge";
import { asBranchId } from "../../../src/graph-merge/types";
import { createRetractionCapability } from "../../../src/provenance";
import {
  enterOperation,
  openTransactionSession,
} from "../../../src/store/operation-scope";
import {
  fenceLockOnlyDecision,
  type GraphWriteLock,
  isKeyedGraphWriteLock,
  lockRecordedGraphWrite,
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
    });

    it("E-O2: refuses a lock minted in one transaction when presented in a later transaction", async (testContext) => {
      if (context.getBackend().dialect !== "postgres") {
        testContext.skip();
        return;
      }

      const graphId = `fe-eo2-${generateId()}`;
      let lockFromTxA: GraphWriteLock | undefined;

      await context.getBackend().transaction(async (txA) => {
        const opA = enterOperation(openTransactionSession(txA));
        lockFromTxA = await lockRecordedGraphWrite(opA, graphId, undefined);
        expect(isKeyedGraphWriteLock(lockFromTxA)).toBe(true);
      });

      const minted = requireDefined(lockFromTxA);
      await context.getBackend().transaction(async (txB) => {
        const opB = enterOperation(openTransactionSession(txB));
        await expect(
          fenceLockOnlyDecision(opB, graphId, minted, FENCE_REFUSAL),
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

    it("E-O3: refuses a lock minted for graph g1 when presented for graph g2 in the same transaction", async (testContext) => {
      if (context.getBackend().dialect !== "postgres") {
        testContext.skip();
        return;
      }

      const graphOne = `fe-eo3-g1-${generateId()}`;
      const graphTwo = `fe-eo3-g2-${generateId()}`;

      await context.getBackend().transaction(async (tx) => {
        const operation = enterOperation(openTransactionSession(tx));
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

    it("E-O5b: mixed-arm pairs keep BASE's decision in both directions", async () => {
      // Direction 1 (handle-minted -> Operation-presented):
      // provenance assertHolds in store.transaction on a history store
      // (write-transaction.ts:1501/1518 -> store.ts:5792).
      const historyStore = await context.createHistoryStore(provenanceGraph);
      const source = await historyStore.nodes.FeSource.create(
        { label: "src" },
        { id: "src-1" },
      );
      const justification = await historyStore.nodes.FeJustification.create(
        { label: "just" },
        { id: "just-1" },
      );
      const fact = await historyStore.nodes.FeFact.create(
        { label: "fact" },
        { id: "fact-1" },
      );
      await historyStore.edges.fePremiseOf.create(source, justification, {});
      await historyStore.edges.feDerives.create(justification, fact, {});

      const provenance = createRetractionCapability(historyStore, {
        source: { kinds: ["FeSource"], retractedField: "retracted" },
        justification: { kind: "FeJustification" },
        fact: { kinds: ["FeFact"] },
        premiseOf: { kind: "fePremiseOf" },
        derives: { kind: "feDerives" },
      });

      await historyStore.transaction(async (tx) => {
        await provenance.assertHolds(tx, [{ kind: "FeFact", id: fact.id }]);
      });

      // Direction 2 (Operation-minted -> handle-presented):
      // graph-merge composition orphan check followed by cascade fence
      // (merge.ts:4168 -> composition-cascade.ts:554).
      const target = await context.createStore(compositionGraph, {
        revisionTracking: true,
      });
      await target.nodes.FeWhole.create({ label: "w1" }, { id: "w1" });
      await target.nodes.FePart.create(
        { label: "p1" },
        { id: "p1", partOf: { whole: { kind: "FeWhole", id: "w1" } } },
      );
      const forked = unwrap(
        await branch(target, () => context.createIsolatedBackend(), {
          id: asBranchId("fe-eo5b-branch"),
        }),
      );
      await forked.store.nodes.FeWhole.delete(asNodeId("w1"));
      const artifact = unwrap(await planMerge(target, [forked]));
      unwrap(await applyMergePlan(target, artifact));
      expect(
        await target.nodes.FeWhole.getById(asNodeId("w1")),
      ).toBeUndefined();
      expect(await target.nodes.FePart.getById(asNodeId("p1"))).toBeUndefined();
    });

    it("E-O12: kernel decision is final when two Operation sessions share one native transaction (M1 shape)", async (testContext) => {
      if (context.getBackend().dialect !== "postgres") {
        testContext.skip();
        return;
      }

      const graphId = `fe-eo12-${generateId()}`;
      await context.getBackend().transaction(async (tx) => {
        const sessionOne = openTransactionSession(tx);
        const sessionTwo = openTransactionSession(tx);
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
