/**
 * The Store's kernel registry: every transaction session is one kernel
 * generation, and every root call on it that a bracket counts or that reaches
 * the kernel is one kernel call, carried by the root and found through it.
 * The kernel decides nothing yet, so these cases watch its bookkeeping
 * through the `kernelViewOf` seam and the kernel operation each lookup
 * returns: which generation an operation belongs to, which call, and which
 * calls are still registered once a public call has settled.
 */
import fs, { readFileSync } from "node:fs";
import path from "node:path";

import { afterAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { UniquenessError } from "../src";
import { statementExecutionVerdict } from "../src/backend/capabilities/resolve";
import {
  deriveBackend,
  projectGraphBackend,
} from "../src/backend/derive-backend";
import { kernelRefusalOf } from "../src/backend/kernel";
import type { CallId } from "../src/backend/kernel/api";
import { createPostgresBackend } from "../src/backend/postgres";
import {
  createLocalPgliteBackend,
  type LocalPgliteBackendResult,
} from "../src/backend/postgres/pglite";
import {
  dispatch,
  fenceTargetOf,
  graphCommandPortOf,
  hasStatement,
  statementMember,
  statementMembers,
  type StatementSource,
  unoverlaid,
  withOverrides,
} from "../src/backend/statements";
import { gatewayFailureCounted } from "../src/backend/transaction-gateway";
import type { AdapterBackend, GraphBackend } from "../src/backend/types";
import { asNodeId, defineGraph, defineNode } from "../src/core";
import {
  CompilerInvariantError,
  ConfigurationError,
  TransactionDoomedError,
  UnsupportedBackendCapabilityError,
  ValidationError,
} from "../src/errors";
import {
  kernelDriftCounts,
  recordProbedAbort,
  STORE_KERNEL,
} from "../src/store/kernel-binding";
import {
  callFailed,
  enterCall,
  enterOperation,
  enterTransactionOperation,
  exitCall,
  failAtBoundary,
  installSessionCaptureOverrides,
  kernelOperationOf,
  kernelSessionOf,
  kernelViewOf,
  narrowSessionSurface,
  observeOperationEffectMarks,
  openTransactionSession,
  type Operation,
  operationEffectMarks,
  type OperationEntry,
  operationKernelEffectMark,
  operationSession,
  resumeAdoptionForFlush,
  rowOutcome,
  sessionBackendForNarrowing,
  settleCall,
  storeOperationOf,
  type TransactionSession,
  withKernelStep,
  withOpenerExtent,
} from "../src/store/operation-scope";
import { runRecordedTransactionSavepoint } from "../src/store/recorded-capture";
import { requireDefined } from "../src/utils/presence";
import { faultGatedBackend } from "./helpers/write-fault-gate";
import { createInitializedStore, createTestBackend } from "./test-utils";

const Person = defineNode("Person", {
  schema: z.object({ name: z.string() }),
});

function personGraph(id: string) {
  return defineGraph({
    id,
    nodes: {
      Person: {
        type: Person,
        unique: [
          {
            name: "person_name",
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

/** What a case sees of two Stores' bindings of one native transaction. */
type BindingCheck = (
  first: Parameters<typeof enterTransactionOperation>[0],
  second: Parameters<typeof enterTransactionOperation>[0],
) => void;

/**
 * A backend per case on SQLite; one shared PGlite engine, closed at the end.
 * `withTwoBindings` runs `check` inside one native transaction that two
 * Stores, on two graphs, have each joined.
 */
type Engine = Readonly<{
  name: string;
  backend: () => Promise<GraphBackend>;
  withTwoBindings: (check: BindingCheck) => Promise<void>;
}>;

function twoBindings<TNative>(
  open: () => Promise<AdapterBackend<TNative>>,
): Engine["withTwoBindings"] {
  return async (check) => {
    const backend = await open();
    const first = await createInitializedStore(nextGraph(), backend);
    const second = await createInitializedStore(nextGraph(), backend);
    await backend.transactionWithNative((_target, native) => {
      check(first.withTransaction(native), second.withTransaction(native));
      return Promise.resolve();
    });
  };
}

let pglite: LocalPgliteBackendResult | undefined;

async function sharedPglite(): Promise<LocalPgliteBackendResult["backend"]> {
  pglite ??= await createLocalPgliteBackend({ vector: false });
  return pglite.backend;
}

const ENGINES: readonly Engine[] = [
  {
    name: "SQLite",
    backend: () => Promise.resolve(createTestBackend()),
    withTwoBindings: twoBindings(() => Promise.resolve(createTestBackend())),
  },
  {
    name: "PGlite",
    backend: sharedPglite,
    withTwoBindings: twoBindings(sharedPglite),
  },
];

afterAll(async () => {
  await pglite?.backend.close();
});

let graphSequence = 0;

/** A fresh graph id per case, so cases sharing the PGlite engine never meet. */
function nextGraph() {
  graphSequence += 1;
  return personGraph(`kernel_binding_${graphSequence}`);
}

/** The kernel calls registered on `entry`'s session, in start order. */
function registeredCalls(entry: OperationEntry): readonly CallId[] {
  return [...requireDefined(kernelViewOf(entry)).calls.keys()];
}

/** The kernel call `source`'s statements belong to. */
function callOf(source: StatementSource): CallId {
  return requireDefined(kernelOperationOf(source)).scope.call;
}

/**
 * Records on `session` that its end handshake has begun, as the handshake
 * will: the flag is module-private, and nothing sets it yet.
 */
function beginEndHandshake(session: TransactionSession): void {
  const ending = Object.getOwnPropertySymbols(session).find(
    (key) => key.description === "typegraph.sessionEnding",
  );
  expect(ending).toBeDefined();
  expect(Reflect.get(session, requireDefined(ending))).toBe(false);
  Reflect.set(session, requireDefined(ending), true);
}

/** What a step saw of its own kernel call while it ran. */
type StepSeen = Readonly<{
  stepSource: StatementSource;
  call: CallId | undefined;
  whileRunning: readonly CallId[];
}>;

function seeStep(
  stepSource: StatementSource,
  entry: OperationEntry,
  operation: ReturnType<typeof kernelOperationOf>,
): StepSeen {
  return {
    stepSource,
    call: operation?.scope.call,
    whileRunning: registeredCalls(entry),
  };
}

/**
 * Settles one effect-class statement on `operation` through the kernel, so
 * its call's effect mark passes the mark it started with: a soft delete of a
 * node that is absent, which matches no row.
 */
async function settleEffect(
  operation: NonNullable<ReturnType<typeof kernelOperationOf>>,
  graphId: string,
): Promise<void> {
  await STORE_KERNEL.dispatch(operation, "deleteNode", {
    graphId,
    kind: "Person",
    id: "absent",
  });
}

class StepFailure extends Error {}

class RowFailure extends Error {}

function isRowFailure(error: unknown): error is RowFailure {
  return error instanceof RowFailure;
}

describe.each(ENGINES)("the Store's kernel registry on $name", (engine) => {
  describe("generations (K-O1)", () => {
    it("opens one generation per store.transaction session", async () => {
      const store = await createInitializedStore(
        nextGraph(),
        await engine.backend(),
      );
      const generationOfTransaction = () =>
        store.transaction((tx) =>
          Promise.resolve(
            requireDefined(kernelOperationOf(enterTransactionOperation(tx)))
              .scope.generation,
          ),
        );
      const generations = [
        await generationOfTransaction(),
        await generationOfTransaction(),
      ];

      expect(new Set(generations).size).toBe(2);
    });

    it("opens one generation per binding of a shared native transaction", async () => {
      await engine.withTwoBindings((first, second) => {
        const operationA = enterTransactionOperation(first);
        const operationB = enterTransactionOperation(second);
        // The two bindings share the native transaction's state: a
        // generation keyed by it would be one generation for both.
        expect(operationSession(operationA).native).toBe(
          operationSession(operationB).native,
        );

        expect(
          requireDefined(kernelOperationOf(operationA)).scope.generation,
        ).not.toBe(
          requireDefined(kernelOperationOf(operationB)).scope.generation,
        );
        expect(registeredCalls(operationA)).toEqual([callOf(operationA)]);
        expect(registeredCalls(operationB)).toEqual([callOf(operationB)]);
      });
    });
  });

  describe("one call per root call (K-O1, K-O3)", () => {
    it("resolves children, overlays and unoverlaid operations to their root's one call; handles start none", async () => {
      const store = await createInitializedStore(
        nextGraph(),
        await engine.backend(),
      );

      await store.transaction((tx) => {
        const root = enterTransactionOperation(tx);
        const session = operationSession(root);
        // The context's own operation and this root were both minted; an
        // operation used for its handles alone starts no call.
        expect(kernelOperationOf(root.backend)).toBeUndefined();
        expect(kernelOperationOf(root.control)).toBeUndefined();
        expect(registeredCalls(root)).toEqual([]);

        const child = enterOperation(session, root);
        const grandchild = enterOperation(session, child);
        const overlay = withOverrides(
          child,
          { getNode: (next, ...args) => next(...args) },
          "restate",
        );
        const derived = [
          child,
          grandchild,
          overlay,
          unoverlaid(overlay),
          unoverlaid(root),
        ];
        const calls = derived.map((operation) => callOf(operation));

        expect(calls).toEqual(derived.map(() => callOf(root)));
        expect(registeredCalls(root)).toEqual([callOf(root)]);
        return Promise.resolve();
      });
    });
  });

  describe("identity (K-O4)", () => {
    it("attributes an overlaid operation's dispatch to its session's generation", async () => {
      const graph = nextGraph();
      const store = await createInitializedStore(graph, await engine.backend());

      await store.transaction(async (tx) => {
        const root = enterTransactionOperation(tx);
        const generation = requireDefined(kernelOperationOf(root)).scope
          .generation;
        const overlay = withOverrides(
          root,
          { getNode: (next, ...args) => next(...args) },
          "restate",
        );

        await expect(
          dispatch(overlay, "getNode", graph.id, "Person", "absent"),
        ).resolves.toBeUndefined();
        expect(requireDefined(kernelOperationOf(overlay)).scope).toMatchObject({
          generation,
          call: callOf(root),
        });
        expect(kernelViewOf(overlay)).toEqual(kernelViewOf(root));
      });
    });
  });

  describe("kernel effect charge (D3)", () => {
    it("charges one kernel-dispatched write to its root call", async () => {
      const graph = nextGraph();
      const store = await createInitializedStore(graph, await engine.backend());

      await store.transaction(async (tx) => {
        const root = enterTransactionOperation(tx);
        const operation = requireDefined(kernelOperationOf(root));
        const beforeMarks = operationEffectMarks(root);
        const beforeKernel = STORE_KERNEL.effectMark(operation);
        await STORE_KERNEL.dispatch(operation, "insertNode", {
          graphId: graph.id,
          kind: "Person",
          id: "charged",
          props: { name: "Charged" },
        });
        expect(operationEffectMarks(root)).toBe(beforeMarks + 1);
        expect(STORE_KERNEL.effectMark(operation)).toBe(beforeKernel + 1);
      });
    });
  });

  describe("Store kernel savepoint units (K-O10)", () => {
    it("refuses a unit statement when the session gateway lacks executeStatement", async () => {
      const backend = await engine.backend();
      await backend.transaction(async (transaction) => {
        const missing = deriveBackend(transaction, {});
        Object.defineProperty(missing, "executeStatement", {
          value: undefined,
        });
        const root = enterOperation(openTransactionSession(missing, "adopted"));
        const operation = requireDefined(kernelOperationOf(root));
        let refusal: unknown;
        try {
          await STORE_KERNEL.openUnit(operation, "missing_unit_statement");
        } catch (error) {
          refusal = error;
        }
        expect(refusal).toBeInstanceOf(CompilerInvariantError);
        if (!(refusal instanceof CompilerInvariantError))
          throw new Error("Expected the savepoint-capability invariant");
        expect(refusal.message).toBe(
          "Kernel unit statements are issued only on savepoint-capable sessions.",
        );
      });
    });

    it("refuses the stale child and dispatches through the recovered epoch", async () => {
      const graph = nextGraph();
      const store = await createInitializedStore(graph, await engine.backend());

      await store.transaction(async (tx) => {
        const root = enterTransactionOperation(tx);
        const kernel = requireDefined(kernelOperationOf(root));
        const child = await STORE_KERNEL.openUnit(
          kernel,
          "typegraph_k1b_retry",
        );
        const recovered = await STORE_KERNEL.rollbackUnit(child);
        expect(recovered.result).toBe("ok");
        if (recovered.result !== "ok") {
          throw new Error("The Store kernel unit must recover.");
        }

        let staleError: unknown;
        try {
          await STORE_KERNEL.dispatch(
            child,
            "getNode",
            graph.id,
            "Person",
            "absent",
          );
        } catch (error) {
          staleError = error;
        }
        expect(kernelRefusalOf(staleError)?.code).toBe("UNIT_EPOCH_ADVANCED");
        await expect(
          STORE_KERNEL.dispatch(
            recovered.operation,
            "getNode",
            graph.id,
            "Person",
            "absent",
          ),
        ).resolves.toBeUndefined();
        await STORE_KERNEL.releaseUnit(recovered.operation);
      });
    });
  });

  describe("kernel and native failure agreement (K-O24/K-O26)", () => {
    it("dooms the native transaction when a root step fails after an effect", async () => {
      const graph = nextGraph();
      const store = await createInitializedStore(graph, await engine.backend());
      const beforeKernelOnly = kernelDriftCounts().kernelOnly;
      const failure = new Error("failed after write");

      await expect(
        store.transaction(async (tx) => {
          const root = enterTransactionOperation(tx);
          const since = operationEffectMarks(root);
          const kernelSince = STORE_KERNEL.effectMark(
            requireDefined(kernelOperationOf(root)),
          );
          await dispatch(root, "insertNode", {
            graphId: graph.id,
            kind: "Person",
            id: "doomed",
            props: { name: "Doomed" },
          });
          failAtBoundary(root, since, failure, kernelSince);
          expect(requireDefined(kernelViewOf(root)).doomed).toBe(true);
          let refusal: unknown;
          try {
            await dispatch(root, "getNode", graph.id, "Person", "doomed");
          } catch (error) {
            refusal = error;
          }
          expect(refusal).toBeInstanceOf(TransactionDoomedError);
          expect(kernelDriftCounts().kernelOnly).toBe(beforeKernelOnly);
        }),
      ).rejects.toBeInstanceOf(TransactionDoomedError);
    });

    it("keeps a transaction usable after a step fails without an effect", async () => {
      const graph = nextGraph();
      const store = await createInitializedStore(graph, await engine.backend());
      const failure = new Error("refused before any statement");

      await store.transaction(async (tx) => {
        const root = enterTransactionOperation(tx);
        const since = operationEffectMarks(root);
        const kernelSince = STORE_KERNEL.effectMark(
          requireDefined(kernelOperationOf(root)),
        );
        failAtBoundary(root, since, failure, kernelSince);
        expect(requireDefined(kernelViewOf(root)).doomed).toBe(false);
        await dispatch(root, "insertNode", {
          graphId: graph.id,
          kind: "Person",
          id: "after-no-effect",
          props: { name: "After no effect" },
        });
      });
      await expect(
        store.nodes.Person.getById(asNodeId<typeof Person>("after-no-effect")),
      ).resolves.toMatchObject({ name: "After no effect" });
    });

    it("keeps an effect failure counted when a sibling sees the same error before judgment", async () => {
      const failure = new Error("effect failed and sibling was refused");
      const backend = await engine.backend();
      await expect(
        backend.transaction(async (transaction) => {
          const failing = deriveBackend(transaction, {
            insertNode: () => Promise.reject(failure),
            getNode: () => Promise.reject(failure),
          });
          const session = openTransactionSession(failing, "adopted");
          const root = enterCall(enterOperation(session));
          const since = operationEffectMarks(root);
          const kernelSince = STORE_KERNEL.effectMark(
            requireDefined(kernelOperationOf(root)),
          );
          try {
            await expect(
              root.backend.insertNode({
                graphId: "receipt",
                kind: "Person",
                id: "failed",
                props: { name: "Failed" },
              }),
            ).rejects.toBe(failure);
            const sibling = enterOperation(session);
            await expect(
              sibling.backend.getNode("receipt", "Person", "failed"),
            ).rejects.toBe(failure);
            expect(gatewayFailureCounted(failure)).toBe("counted");
            failAtBoundary(root, since, failure, kernelSince);
            expect(requireDefined(kernelViewOf(root)).doomed).toBe(true);
          } finally {
            exitCall(root);
          }
        }),
      ).rejects.toBeInstanceOf(TransactionDoomedError);
    });

    it("does not reuse a prior kernel mark while a second opener extent is lazy", async () => {
      const backend = await engine.backend();
      await backend.transaction(async (transaction) => {
        const root = enterOperation(
          openTransactionSession(transaction, "adopted"),
        );
        await withOpenerExtent(root, () =>
          root.backend.deleteNode({
            graphId: "lazy-mark",
            kind: "Person",
            id: "missing",
          }),
        );
        const failure = new Error("second extent failed before dispatch");
        expect(() =>
          withOpenerExtent(root, () => {
            const child = enterOperation(operationSession(root), root);
            expect(operationKernelEffectMark(child)).toBeUndefined();
            throw failure;
          }),
        ).toThrow(failure);
        expect(requireDefined(kernelViewOf(root)).doomed).toBe(false);
        expect(operationSession(root).native.calls.inFlight).toBe(0);
      });
    });

    it("counts a decorated member's inner effect missing from the kernel mark", async () => {
      const graph = nextGraph();
      const gated = faultGatedBackend(await engine.backend());
      const store = await createInitializedStore(
        graph,
        projectGraphBackend(gated.backend),
      );
      const before = kernelDriftCounts().storeOnlyEffect;

      await expect(
        store.transaction(async (tx) => {
          gated.gate.arm({ mode: "after", at: 1 });
          let failure: unknown;
          try {
            await tx.nodes.Person.create(
              { name: "Faulted" },
              { id: "faulted" },
            );
          } catch (error) {
            failure = error;
          } finally {
            gated.gate.disarm();
          }
          expect(gated.gate.fired()).toBe(true);
          expect(failure).toBeInstanceOf(Error);
          expect(kernelDriftCounts().storeOnlyEffect).toBeGreaterThan(before);
        }),
      ).rejects.toBeInstanceOf(TransactionDoomedError);
    });
  });

  if (engine.name === "PGlite") {
    it("leaves an enclosing engine savepoint pending until its caller rolls back (K-O26)", async () => {
      const graph = nextGraph();
      const backend = await sharedPglite();
      const store = await createInitializedStore(graph, backend);
      const failure = new Error("failed inside the engine savepoint");

      await backend.transactionWithNative(async (_outer, native) => {
        const nestedBackend = createPostgresBackend(native);
        await expect(
          nestedBackend.transactionWithNative(async (_nested, savepoint) => {
            const root = enterTransactionOperation(
              store.withTransaction(savepoint),
            );
            enterCall(root);
            try {
              const since = operationEffectMarks(root);
              const kernelSince = STORE_KERNEL.effectMark(
                requireDefined(kernelOperationOf(root)),
              );
              const enclosing = operationSession(root).enclosingUnit;
              expect(enclosing?.owner).toBe("engine");
              if (enclosing?.owner !== "engine") {
                throw new Error(
                  "The caller's engine savepoint was not observed.",
                );
              }
              await dispatch(root, "insertNode", {
                graphId: graph.id,
                kind: "Person",
                id: "rolled-back",
                props: { name: "Rolled back" },
              });
              failAtBoundary(root, since, failure, kernelSince);
              expect(enclosing.recovery.failure?.cause).toBe(failure);
              expect(
                operationSession(root).native.doom.failure,
              ).toBeUndefined();
              throw failure;
            } finally {
              exitCall(root);
            }
          }),
        ).rejects.toBe(failure);
        await store
          .withTransaction(native)
          .nodes.Person.create(
            { name: "After rollback" },
            { id: "after-rollback" },
          );
      });

      await expect(
        store.nodes.Person.getById(asNodeId<typeof Person>("rolled-back")),
      ).resolves.toBeUndefined();
      await expect(
        store.nodes.Person.getById(asNodeId<typeof Person>("after-rollback")),
      ).resolves.toMatchObject({
        name: "After rollback",
      });
    });
  }

  describe("facade members (K-O20)", () => {
    it("charges direct, bound, and batch Operation writes through one call", async () => {
      const graph = nextGraph();
      const store = await createInitializedStore(graph, await engine.backend());

      await store.transaction(async (tx) => {
        const operation = enterTransactionOperation(tx);
        const bound = statementMember(operation, "deleteNode");
        const batch = statementMembers(operation, ["deleteNode"]);
        if (bound === undefined || "missing" in batch) {
          throw new Error("deleteNode must be present");
        }
        const batchMember = batch.bound["deleteNode"];
        if (typeof batchMember !== "function") {
          throw new TypeError("batch deleteNode must be callable");
        }
        const params = {
          graphId: graph.id,
          kind: "Person",
          id: "absent",
        };
        const before = operationEffectMarks(operation);
        const kernel = requireDefined(kernelOperationOf(operation));
        const beforeKernel = STORE_KERNEL.effectMark(kernel);
        await dispatch(operation, "deleteNode", params);
        expect(operationEffectMarks(operation)).toBe(before + 1);
        expect(STORE_KERNEL.effectMark(kernel)).toBe(beforeKernel + 1);
        await bound(params);
        expect(operationEffectMarks(operation)).toBe(before + 2);
        expect(STORE_KERNEL.effectMark(kernel)).toBe(beforeKernel + 2);
        await Reflect.apply(batchMember, undefined, [params]);
        expect(operationEffectMarks(operation)).toBe(before + 3);
        expect(STORE_KERNEL.effectMark(kernel)).toBe(beforeKernel + 3);
      });
    });

    it("names the first of two absent members and agrees with hasStatement", async () => {
      const backend = await engine.backend();
      await backend.transaction((transaction) => {
        const missing = deriveBackend(transaction, {});
        Object.defineProperty(missing, "getNode", { value: undefined });
        Object.defineProperty(missing, "deleteNode", { value: undefined });
        const operation = enterOperation(
          openTransactionSession(missing, "adopted"),
        );
        expect(hasStatement(operation, "getNode")).toBe(false);
        expect(hasStatement(operation, "deleteNode")).toBe(false);
        expect(statementMember(operation, "getNode")).toBeUndefined();
        expect(statementMember(operation, "deleteNode")).toBeUndefined();
        expect(statementMembers(operation, ["getNode", "deleteNode"])).toEqual({
          missing: "getNode",
        });
        return Promise.resolve();
      });
    });

    it("maps a delayed override refusal identically for bound, batch and direct calls", async () => {
      const graph = nextGraph();
      const backend = await engine.backend();
      const store = await createInitializedStore(graph, backend);
      let release: (() => void) | undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });

      await store.transaction(async (tx) => {
        const operation = enterTransactionOperation(tx);
        const session = operationSession(operation);
        const overlaid = withOverrides(
          operation,
          {
            getNode: async (next, ...args) => {
              await gate;
              return next(...args);
            },
          },
          "restate",
        );
        const bound = statementMember(overlaid, "getNode");
        if (bound === undefined) throw new Error("getNode must be present");
        const batch = statementMembers(overlaid, ["getNode"]);
        if ("missing" in batch)
          throw new Error("batch getNode must be present");
        const batchMember = batch.bound["getNode"];
        if (typeof batchMember !== "function") {
          throw new TypeError("batch getNode must be callable");
        }
        const boundError = bound(graph.id, "Person", "absent").then(
          () => "resolved",
          (error: unknown) => error,
        );
        const batchError = Promise.resolve(
          Reflect.apply(batchMember, undefined, [graph.id, "Person", "absent"]),
        ).then(
          () => "resolved",
          (error: unknown) => error,
        );
        const directError = dispatch(
          overlaid,
          "getNode",
          graph.id,
          "Person",
          "absent",
        ).then(
          () => "resolved",
          (error: unknown) => error,
        );
        recordProbedAbort(session, new Error("abort for refusal parity"));
        release?.();
        const [fromBound, fromBatch, fromDirect] = await Promise.all([
          boundError,
          batchError,
          directError,
        ]);
        expect(fromBound).toBeInstanceOf(TransactionDoomedError);
        expect(fromBatch).toBeInstanceOf(TransactionDoomedError);
        expect(fromDirect).toBeInstanceOf(TransactionDoomedError);
        if (
          !(fromBound instanceof TransactionDoomedError) ||
          !(fromBatch instanceof TransactionDoomedError) ||
          !(fromDirect instanceof TransactionDoomedError)
        ) {
          throw new Error("Expected mapped transaction refusals");
        }
        expect(fromBound.constructor).toBe(fromDirect.constructor);
        expect(fromBatch.constructor).toBe(fromBound.constructor);
        expect(fromBound.details["code"]).toBe(fromDirect.details["code"]);
        expect(fromBatch.details["code"]).toBe(fromBound.details["code"]);
      });
    });

    it("binds an overlay and a step source of one root to their own operations", async () => {
      const graph = nextGraph();
      const store = await createInitializedStore(graph, await engine.backend());
      await store.transaction(async (tx) => {
        const root = enterTransactionOperation(tx);
        const calls: string[] = [];
        const overlay = withOverrides(
          root,
          {
            getNode: async (next, ...args) => {
              calls.push("overlay");
              return next(...args);
            },
          },
          "restate",
        );
        await withKernelStep(root, async (stepSource) => {
          const stepOperation = storeOperationOf(stepSource);
          if (stepOperation === undefined) {
            throw new Error("The step source must be an operation");
          }
          const step = withOverrides(
            stepOperation,
            {
              getNode: async (next, ...args) => {
                calls.push("step");
                return next(...args);
              },
            },
            "restate",
          );
          const overlayMember = statementMember(overlay, "getNode");
          const stepMember = statementMember(step, "getNode");
          if (overlayMember === undefined || stepMember === undefined) {
            throw new Error("getNode must be present on both sources");
          }
          await overlayMember(graph.id, "Person", "absent");
          await stepMember(graph.id, "Person", "absent");
        });
        expect(calls).toEqual(["overlay", "step"]);
      });
    });
  });

  describe("kernel overlay resolution", () => {
    it("refuses an invalid capture key at install in both Store and kernel", async () => {
      const backend = await engine.backend();
      await backend.transaction((transaction) => {
        const session = openTransactionSession(transaction, "adopted");
        const invalid = {};
        Reflect.set(invalid, "getNode", () => Promise.resolve(undefined));
        Reflect.set(invalid, "getNodes", () => Promise.resolve(undefined));
        let storeError: unknown;
        try {
          installSessionCaptureOverrides(session, invalid);
        } catch (error) {
          storeError = error;
        }
        expect(storeError).toBeInstanceOf(ConfigurationError);
        if (!(storeError instanceof ConfigurationError)) {
          throw new Error("Expected the Store capture-table refusal");
        }
        expect(storeError.constructor).toBe(ConfigurationError);
        expect(kernelRefusalOf(storeError)).toBeUndefined();
        expect(storeError.details["code"]).toBe("CAPTURE_TABLE_KEY");
        expect(storeError.details["key"]).toBe("getNode");

        let kernelError: unknown;
        try {
          STORE_KERNEL.installSessionCaptureOverrides(
            kernelSessionOf(session),
            invalid,
          );
        } catch (error) {
          kernelError = error;
        }
        expect(kernelError).toBeInstanceOf(ConfigurationError);
        if (!(kernelError instanceof ConfigurationError)) {
          throw new Error("Expected the kernel capture-table refusal");
        }
        expect(kernelError.constructor.name).toBe("KernelRefusalError");
        expect(kernelRefusalOf(kernelError)?.code).toBe("CAPTURE_TABLE_KEY");
        expect(kernelRefusalOf(kernelError)?.key).toBe("getNode");
        return Promise.resolve();
      });
    });

    it("rechecks bound refusals and resolves the member once per invocation", async () => {
      const graph = nextGraph();
      const backend = await engine.backend();
      await createInitializedStore(graph, backend);
      await backend.transaction(async (transaction) => {
        let reads = 0;
        const original = transaction.deleteNode;
        const observed = deriveBackend(transaction, {});
        Object.defineProperty(observed, "deleteNode", {
          get() {
            reads += 1;
            return original;
          },
        });
        const operation = enterOperation(
          openTransactionSession(observed, "adopted"),
        );
        const overlaid = withOverrides(
          operation,
          { deleteNode: (next, ...args) => next(...args) },
          "restate",
        );
        const bound = statementMember(overlaid, "deleteNode");
        if (bound === undefined) throw new Error("deleteNode must be present");
        const afterBind = reads;
        const params = { graphId: graph.id, kind: "Person", id: "absent" };
        await bound(params);
        await bound(params);
        expect(reads - afterBind).toBe(2);
      });
    });

    it("reads an overridden plain member once when its chain calls next", async () => {
      const graph = nextGraph();
      const backend = await engine.backend();
      await createInitializedStore(graph, backend);
      await backend.transaction(async (transaction) => {
        let reads = 0;
        const original = transaction.deleteNode;
        const observed = deriveBackend(transaction, {});
        Object.defineProperty(observed, "deleteNode", {
          get() {
            reads += 1;
            return original;
          },
        });
        const operation = enterOperation(
          openTransactionSession(observed, "adopted"),
        );
        const overlaid = withOverrides(
          operation,
          { deleteNode: (next, ...args) => next(...args) },
          "restate",
        );
        const before = reads;
        await dispatch(overlaid, "deleteNode", {
          graphId: graph.id,
          kind: "Person",
          id: "absent",
        });
        expect(reads - before).toBe(1);
      });
    });

    it("shares one call's capture snapshot without sharing a later capture", async () => {
      const graph = nextGraph();
      const backend = await engine.backend();
      await backend.transaction(async (transaction) => {
        const session = openTransactionSession(transaction, "adopted");
        const root = enterOperation(session);
        const early = enterOperation(session, root);
        const earlySibling = enterOperation(session, root);

        let capturedWrites = 0;
        installSessionCaptureOverrides(session, {
          deleteNode: (next, ...args) => {
            capturedWrites += 1;
            return next(...args);
          },
        });
        const late = enterOperation(session, root);
        const lateSibling = enterOperation(session, root);
        const earlyKernel = requireDefined(kernelOperationOf(early));
        expect(kernelOperationOf(earlySibling)).toBe(earlyKernel);
        const lateKernel = requireDefined(kernelOperationOf(late));
        expect(kernelOperationOf(lateSibling)).toBe(lateKernel);
        expect(lateKernel).not.toBe(earlyKernel);

        const params = { graphId: graph.id, kind: "Person", id: "absent" };
        await dispatch(early, "deleteNode", params);
        await dispatch(late, "deleteNode", params);
        expect(capturedWrites).toBe(1);
      });
    });

    it("caches a session operation's kernel overlay and removes it with unoverlaid", async () => {
      const graph = nextGraph();
      const store = await createInitializedStore(graph, await engine.backend());

      await store.transaction(async (tx) => {
        const root = enterTransactionOperation(tx);
        let overrideCalls = 0;
        const overlaid = withOverrides(
          root,
          {
            getNode: (next, ...args) => {
              overrideCalls += 1;
              return next(...args);
            },
          },
          "restate",
        );
        const kernelOverlay = requireDefined(kernelOperationOf(overlaid));
        expect(kernelOperationOf(overlaid)).toBe(kernelOverlay);
        await STORE_KERNEL.dispatch(
          kernelOverlay,
          "getNode",
          graph.id,
          "Person",
          "absent",
        );
        expect(overrideCalls).toBe(1);

        const bare = requireDefined(kernelOperationOf(unoverlaid(overlaid)));
        await STORE_KERNEL.dispatch(
          bare,
          "getNode",
          graph.id,
          "Person",
          "absent",
        );
        expect(overrideCalls).toBe(1);
      });
    });
  });

  describe("kernel session narrowing", () => {
    it("starts later kernel calls on the narrowed session backend", async () => {
      const graph = nextGraph();
      const store = await createInitializedStore(graph, await engine.backend());

      await store.transaction((tx) => {
        const earlier = enterTransactionOperation(tx);
        const session = operationSession(earlier);
        const earlierKernel = requireDefined(kernelOperationOf(earlier));
        const held = sessionBackendForNarrowing(session);
        const projection = deriveBackend(held, {});
        narrowSessionSurface(session, projection);
        const laterKernel = requireDefined(
          kernelOperationOf(enterOperation(session)),
        );
        expect(earlierKernel.scope.backend).toBe(held);
        expect(laterKernel.scope.backend).toBe(projection);
        return Promise.resolve();
      });
    });
  });

  describe("bracketed calls end at their exit (K-O2)", () => {
    it("ends a public write's call once the write settles, leaving the unbracketed call", async () => {
      const store = await createInitializedStore(
        nextGraph(),
        await engine.backend(),
      );

      await store.transaction(async (tx) => {
        const opener = enterTransactionOperation(tx);
        const unbracketed = callOf(opener);
        const whileCharged: (readonly CallId[])[] = [];
        const restore = observeOperationEffectMarks((root) => {
          whileCharged.push(registeredCalls(root));
        });
        try {
          await tx.nodes.Person.create({ name: "Ada" });
        } finally {
          restore();
        }

        // While the write ran, its bracket's call was registered beside
        // the unbracketed one.
        const bracketed = whileCharged
          .flat()
          .filter((call) => call !== unbracketed);
        expect(bracketed.length).toBeGreaterThan(0);
        expect(registeredCalls(opener)).toEqual([unbracketed]);
      });
    });

    it("ends a public write's call when the write throws", async () => {
      const store = await createInitializedStore(
        nextGraph(),
        await engine.backend(),
      );
      await store.nodes.Person.create({ name: "Ada" });

      await store.transaction(async (tx) => {
        const opener = enterTransactionOperation(tx);
        const unbracketed = callOf(opener);
        await expect(
          tx.nodes.Person.create({ name: "Ada" }),
        ).rejects.toBeInstanceOf(UniquenessError);
        expect(registeredCalls(opener)).toEqual([unbracketed]);
      });
    });

    it("ends a public write's call when it is refused before its statements", async () => {
      const store = await createInitializedStore(
        nextGraph(),
        await engine.backend(),
      );

      await store.transaction(async (tx) => {
        const opener = enterTransactionOperation(tx);
        const unbracketed = callOf(opener);
        await expect(
          tx.nodes.Person.createFromRecord({ name: 42 }),
        ).rejects.toBeInstanceOf(ValidationError);
        expect(registeredCalls(opener)).toEqual([unbracketed]);
      });
    });

    it("starts no call for a write its transaction's access mode refuses", async () => {
      const store = await createInitializedStore(
        nextGraph(),
        await engine.backend(),
      );

      await store.transaction(
        async (tx) => {
          const opener = enterTransactionOperation(tx);
          const unbracketed = callOf(opener);
          await expect(
            tx.nodes.Person.create({ name: "Ada" }),
          ).rejects.toBeInstanceOf(UnsupportedBackendCapabilityError);
          expect(registeredCalls(opener)).toEqual([unbracketed]);
        },
        { accessMode: "read_only" },
      );
    });

    // The bracket is exited in a `finally` and asserted on after the
    // transaction: an assertion failing while a root call is counted as
    // running would leave the transaction's callback draining forever.
    it("ends a bracketed call whose row failure rowOutcome reported as a value", async () => {
      const store = await createInitializedStore(
        nextGraph(),
        await engine.backend(),
      );

      const seen = await store.transaction(async (tx) => {
        const session = operationSession(enterTransactionOperation(tx));
        const call = enterCall(enterOperation(session));
        try {
          const outcome = await rowOutcome(
            call,
            () => Promise.reject(new RowFailure("row refused")),
            isRowFailure,
          );
          return {
            call,
            ok: outcome.ok,
            own: callOf(call),
            whileBracketed: registeredCalls(call),
          };
        } finally {
          exitCall(call);
        }
      });

      expect(seen.ok).toBe(false);
      expect(seen.whileBracketed).toEqual([seen.own]);
      expect(registeredCalls(seen.call)).toEqual([]);
    });

    it("keeps a caught row failure harmless after a savepoint rolls back an effect", async () => {
      const backend = await engine.backend();
      const graph = nextGraph();
      const store = await createInitializedStore(graph, backend);
      const statements = statementExecutionVerdict(backend);
      expect(statements.supported).toBe(true);
      if (!statements.supported) return;

      await store.transaction(async (tx) => {
        const root = enterTransactionOperation(tx);
        const before = operationEffectMarks(root);
        await runRecordedTransactionSavepoint(
          root,
          root,
          statements,
          "row_outcome_rewind",
          async () => {
            await dispatch(root, "insertNode", {
              graphId: graph.id,
              kind: "Person",
              id: "rolled-back",
              props: { name: "Rolled back" },
            });
            return {
              action: "rollback" as const,
              value: undefined,
              cause: new Error("test rollback"),
            };
          },
        );
        expect(operationEffectMarks(root)).toBe(before);
        const outcome = await rowOutcome(
          root,
          () => Promise.reject(new RowFailure("caught row failure")),
          isRowFailure,
        );
        expect(outcome.ok).toBe(false);
        expect(requireDefined(kernelViewOf(root)).doomed).toBe(false);
        await dispatch(root, "insertNode", {
          graphId: graph.id,
          kind: "Person",
          id: "committed",
          props: { name: "Committed" },
        });
      });

      await expect(
        store.nodes.Person.getById(asNodeId<typeof Person>("rolled-back")),
      ).resolves.toBeUndefined();
      await expect(
        store.nodes.Person.getById(asNodeId<typeof Person>("committed")),
      ).resolves.toMatchObject({ name: "Committed" });
    });

    it("adopts a lazily started call into the bracket, and re-arms a resumed bracket with a fresh call", async () => {
      const store = await createInitializedStore(
        nextGraph(),
        await engine.backend(),
      );

      const seen = await store.transaction((tx) => {
        const session = operationSession(enterTransactionOperation(tx));
        const root = enterOperation(session);
        const lazy = callOf(root);

        enterCall(root);
        let adopted: CallId;
        let whileAdopted: readonly CallId[];
        try {
          adopted = callOf(root);
          whileAdopted = registeredCalls(root);
        } finally {
          exitCall(root);
        }
        const afterExit = registeredCalls(root);

        resumeAdoptionForFlush(root);
        let resumed: CallId;
        let whileResumed: readonly CallId[];
        try {
          resumed = callOf(root);
          whileResumed = registeredCalls(root);
        } finally {
          exitCall(root);
        }
        return Promise.resolve({
          lazy,
          adopted,
          whileAdopted,
          afterExit,
          resumed,
          whileResumed,
          afterResumed: registeredCalls(root),
        });
      });

      expect(seen.adopted).toBe(seen.lazy);
      expect(seen.whileAdopted).toEqual([seen.lazy]);
      expect(seen.afterExit).toEqual([]);
      expect(seen.resumed).not.toBe(seen.lazy);
      expect(seen.whileResumed).toEqual([seen.resumed]);
      expect(seen.afterResumed).toEqual([]);
    });
  });

  describe("call settlement (K-O5)", () => {
    it("leaves a live generation undoomed when a write throws with no effect settled", async () => {
      const store = await createInitializedStore(
        nextGraph(),
        await engine.backend(),
      );
      await store.nodes.Person.create({ name: "Ada" });

      await store.transaction(async (tx) => {
        const opener = enterTransactionOperation(tx);
        await expect(
          tx.nodes.Person.create({ name: "Ada" }),
        ).rejects.toBeInstanceOf(UniquenessError);
        expect(requireDefined(kernelViewOf(opener)).doomed).toBe(false);
        await tx.nodes.Person.create({ name: "Grace" });
      });
    });

    it("ends a step call that threw as a failure, leaving the generation undoomed", async () => {
      const store = await createInitializedStore(
        nextGraph(),
        await engine.backend(),
      );

      await store.transaction((tx) => {
        const opener = enterTransactionOperation(tx);
        expect(() =>
          withKernelStep(enterOperation(operationSession(opener)), () => {
            throw new StepFailure("step failed");
          }),
        ).toThrow(StepFailure);
        expect(requireDefined(kernelViewOf(opener)).doomed).toBe(false);
        return Promise.resolve();
      });
    });

    it("ends a root call that failed after a settled effect as a failure, dooming the generation", async () => {
      const graph = nextGraph();
      const store = await createInitializedStore(graph, await engine.backend());

      // BASE's charged facade path is the caller-visible parity witness:
      // both engines refuse commit with TRANSACTION_DOOMED after this effect.
      const refusal = await store
        .transaction(async (tx) => {
          const session = operationSession(enterTransactionOperation(tx));
          const call = enterCall(enterOperation(session));
          await settleEffect(requireDefined(kernelOperationOf(call)), graph.id);
          settleCall(call, callFailed(new StepFailure("call failed")));
          expect(requireDefined(kernelViewOf(call)).doomed).toBe(true);
        })
        .then(
          () => {
            throw new Error("The doomed transaction unexpectedly committed.");
          },
          (error: unknown) => error,
        );
      expect(refusal).toBeInstanceOf(TransactionDoomedError);
      expect(refusal).toMatchObject({ code: "TRANSACTION_DOOMED" });
    });

    it("ends a step call that rejected after a settled effect as a failure, dooming the generation", async () => {
      const graph = nextGraph();
      const store = await createInitializedStore(graph, await engine.backend());

      const doomed = await store.transaction(async (tx) => {
        const opener = enterOperation(
          operationSession(enterTransactionOperation(tx)),
        );
        await expect(
          withKernelStep(opener, async (_stepSource, operation) => {
            await settleEffect(requireDefined(operation), graph.id);
            throw new StepFailure("step failed");
          }),
        ).rejects.toBeInstanceOf(StepFailure);
        return requireDefined(kernelViewOf(opener)).doomed;
      });

      expect(doomed).toBe(true);
    });
  });

  describe("once the end handshake begins (K-O16)", () => {
    it("refuses to start a root's call, and still returns one already started", async () => {
      const store = await createInitializedStore(
        nextGraph(),
        await engine.backend(),
      );

      await store.transaction((tx) => {
        const started = enterTransactionOperation(tx);
        const startedCall = callOf(started);
        const fresh = enterTransactionOperation(tx);
        beginEndHandshake(operationSession(fresh));

        expect(() => kernelOperationOf(fresh)).toThrow(CompilerInvariantError);
        expect(callOf(started)).toBe(startedCall);
        expect(registeredCalls(started)).toEqual([startedCall]);
        return Promise.resolve();
      });
    });

    // The Store refuses the callback's late calls before the opener's own
    // post-callback work (the recorded flush, the pre-commit hook, receipts),
    // which is kernel work the handshake comes after.
    it("still starts a root's call after the callback settled", async () => {
      const store = await createInitializedStore(
        nextGraph(),
        await engine.backend(),
      );
      let fresh: Operation | undefined;
      await store.transaction((tx) => {
        fresh = enterTransactionOperation(tx);
        return Promise.resolve();
      });

      const call = callOf(requireDefined(fresh));
      expect(registeredCalls(requireDefined(fresh))).toEqual([call]);
    });
  });

  describe("kernel steps (K-O18)", () => {
    it("runs a step on an opener in a step call over the source's own handles, sync and async", async () => {
      const store = await createInitializedStore(
        nextGraph(),
        await engine.backend(),
      );

      await store.transaction(async (tx) => {
        const session = operationSession(enterTransactionOperation(tx));
        const opener = enterOperation(session);
        const sync = withKernelStep(opener, (stepSource, operation) =>
          seeStep(stepSource, opener, operation),
        );
        const afterSync = registeredCalls(opener);
        const async = await withKernelStep(
          opener,
          async (stepSource, operation) => {
            await Promise.resolve();
            return seeStep(stepSource, opener, operation);
          },
        );

        for (const seen of [sync, async]) {
          expect(seen.stepSource).not.toBe(opener);
          expect(fenceTargetOf(seen.stepSource)).toBe(fenceTargetOf(opener));
          expect(graphCommandPortOf(seen.stepSource)).toBe(
            graphCommandPortOf(opener),
          );
          expect(seen.whileRunning).toEqual([requireDefined(seen.call)]);
          expect(callOf(seen.stepSource)).toBe(seen.call);
        }
        expect(async.call).not.toBe(sync.call);
        // Each step call ended with its step, and neither became the
        // opener's: no call is left registered, unbracketed or otherwise.
        expect(afterSync).toEqual([]);
        expect(registeredCalls(opener)).toEqual([]);
      });
    });

    it("ends a step call when the step throws or rejects", async () => {
      const store = await createInitializedStore(
        nextGraph(),
        await engine.backend(),
      );

      await store.transaction(async (tx) => {
        const session = operationSession(enterTransactionOperation(tx));
        const opener = enterOperation(session);
        const whileRunning: (readonly CallId[])[] = [];

        expect(() =>
          withKernelStep(opener, () => {
            whileRunning.push(registeredCalls(opener));
            throw new StepFailure("sync step failed");
          }),
        ).toThrow(StepFailure);
        expect(registeredCalls(opener)).toEqual([]);

        await expect(
          withKernelStep(opener, async () => {
            await Promise.resolve();
            whileRunning.push(registeredCalls(opener));
            throw new StepFailure("async step failed");
          }),
        ).rejects.toBeInstanceOf(StepFailure);
        expect(registeredCalls(opener)).toEqual([]);
        expect(whileRunning.map((calls) => calls.length)).toEqual([1, 1]);
      });
    });

    it("runs a step on its root's live call, and on a fresh step call once that call ended", async () => {
      const store = await createInitializedStore(
        nextGraph(),
        await engine.backend(),
      );

      const seen = await store.transaction((tx) => {
        const session = operationSession(enterTransactionOperation(tx));
        const extent = enterOperation(session);
        const extentCall = callOf(extent);
        const onExtent = withKernelStep(
          enterOperation(session, extent),
          (stepSource, operation) => seeStep(stepSource, extent, operation),
        );

        const bracketed = enterCall(enterOperation(session));
        let onBracket: StepSeen;
        try {
          onBracket = withKernelStep(bracketed, (stepSource, operation) =>
            seeStep(stepSource, bracketed, operation),
          );
        } finally {
          exitCall(bracketed);
        }
        const bracketCall = callOf(bracketed);
        const afterExit = withKernelStep(bracketed, (stepSource, operation) =>
          seeStep(stepSource, bracketed, operation),
        );
        return Promise.resolve({
          extent,
          extentCall,
          onExtent,
          bracketed,
          bracketCall,
          onBracket,
          afterExit,
          remaining: registeredCalls(bracketed),
        });
      });

      expect(seen.onExtent.call).toBe(seen.extentCall);
      expect(seen.onBracket.stepSource).toBe(seen.bracketed);
      expect(seen.onBracket.call).toBe(seen.bracketCall);
      expect(seen.onBracket.whileRunning).toContain(seen.bracketCall);
      expect(seen.afterExit.stepSource).not.toBe(seen.bracketed);
      expect(seen.afterExit.call).not.toBe(seen.bracketCall);
      expect(seen.afterExit.whileRunning).toContain(seen.afterExit.call);
      // Only the extent's unbracketed call is still registered.
      expect(seen.remaining).toEqual([seen.extentCall]);
    });

    it("runs a step on a legacy source itself, with no kernel operation", async () => {
      const store = await createInitializedStore(
        nextGraph(),
        await engine.backend(),
      );

      await store.transaction((tx) => {
        const opener = enterTransactionOperation(tx);
        const handle = opener.backend;
        const seen = withKernelStep(handle, (stepSource, operation) => ({
          stepSource,
          operation,
        }));

        expect(seen.stepSource).toBe(handle);
        expect(seen.operation).toBeUndefined();
        expect(registeredCalls(opener)).toEqual([]);
        return Promise.resolve();
      });
    });

    it("refuses to start a step call once the end handshake begins, and still runs on a live call", async () => {
      const store = await createInitializedStore(
        nextGraph(),
        await engine.backend(),
      );

      await store.transaction((tx) => {
        const session = operationSession(enterTransactionOperation(tx));
        const extent = enterOperation(session);
        const extentCall = callOf(extent);
        const opener = enterOperation(session);
        beginEndHandshake(session);

        const unreached = vi.fn();
        expect(() => withKernelStep(opener, unreached)).toThrow(
          CompilerInvariantError,
        );
        expect(unreached).not.toHaveBeenCalled();
        expect(
          withKernelStep(extent, (_stepSource, operation) => operation),
        ).toBe(kernelOperationOf(extent));
        expect(registeredCalls(extent)).toEqual([extentCall]);
        return Promise.resolve();
      });
    });
  });

  describe("nested kernel steps (K-O21)", () => {
    it("runs a nested step on its outer step's call and source, sync and async", async () => {
      const store = await createInitializedStore(
        nextGraph(),
        await engine.backend(),
      );

      await store.transaction(async (tx) => {
        const session = operationSession(enterTransactionOperation(tx));
        const opener = enterOperation(session);
        const nestedSync = withKernelStep(opener, (outerSource, outer) =>
          withKernelStep(outerSource, (innerSource, inner) => ({
            sameSource: innerSource === outerSource,
            sameOperation: inner === outer,
            registered: registeredCalls(opener).length,
          })),
        );
        const afterSync = registeredCalls(opener);
        const nestedAsync = await withKernelStep(
          opener,
          async (outerSource, outer) =>
            withKernelStep(outerSource, async (innerSource, inner) => {
              await Promise.resolve();
              return {
                sameSource: innerSource === outerSource,
                sameOperation: inner === outer,
                registered: registeredCalls(opener).length,
              };
            }),
        );

        for (const nested of [nestedSync, nestedAsync]) {
          expect(nested).toEqual({
            sameSource: true,
            sameOperation: true,
            registered: 1,
          });
        }
        expect(afterSync).toEqual([]);
        expect(registeredCalls(opener)).toEqual([]);
      });
    });

    it("ends the outer step's call when a nested step throws", async () => {
      const store = await createInitializedStore(
        nextGraph(),
        await engine.backend(),
      );

      await store.transaction(async (tx) => {
        const session = operationSession(enterTransactionOperation(tx));
        const opener = enterOperation(session);

        expect(() =>
          withKernelStep(opener, (outerSource) =>
            withKernelStep(outerSource, () => {
              throw new StepFailure("nested sync step failed");
            }),
          ),
        ).toThrow(StepFailure);
        expect(registeredCalls(opener)).toEqual([]);

        await expect(
          withKernelStep(opener, async (outerSource) =>
            withKernelStep(outerSource, async () => {
              await Promise.resolve();
              throw new StepFailure("nested async step failed");
            }),
          ),
        ).rejects.toBeInstanceOf(StepFailure);
        expect(registeredCalls(opener)).toEqual([]);
      });
    });

    // The kernel's statement entries refuse an ended call (N11); evidence
    // binds the generation and path, not the call, so minting is not one of
    // them.
    it("runs a step on an escaped step source on its ended call, whose statements the kernel refuses", async () => {
      const graph = nextGraph();
      const store = await createInitializedStore(graph, await engine.backend());

      await store.transaction(async (tx) => {
        const session = operationSession(enterTransactionOperation(tx));
        const opener = enterOperation(session);
        const escaped = withKernelStep(opener, (stepSource) => stepSource);

        const seen = await withKernelStep(
          escaped,
          async (stepSource, operation) => {
            const registered = registeredCalls(opener).length;
            const refusal = await Promise.resolve()
              .then(() =>
                STORE_KERNEL.dispatch(
                  requireDefined(operation),
                  "getNode",
                  graph.id,
                  "Person",
                  "absent",
                ),
              )
              .then(
                () => "dispatched",
                (error: unknown) => kernelRefusalOf(error)?.code,
              );
            return { stepSource, registered, refusal };
          },
        );

        expect(seen.stepSource).toBe(escaped);
        expect(seen.registered).toBe(0);
        expect(seen.refusal).toBe("CALL_ENDED");
        expect(registeredCalls(opener)).toEqual([]);
      });
    });
  });
});

const PACKAGE_ROOT = path.resolve(import.meta.dirname, "..");

/** The `src` files below `directory` (relative to the package), recursively. */
function sourceFiles(directory: string): readonly string[] {
  return fs
    .readdirSync(path.join(PACKAGE_ROOT, directory), {
      recursive: true,
      withFileTypes: true,
    })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".ts"))
    .map((entry) =>
      path.relative(PACKAGE_ROOT, path.join(entry.parentPath, entry.name)),
    );
}

// The command session belongs to the port, which declares it; the kernel and
// the Store's binding of it keep no copy (K-O19).
describe("no command session in the kernel (K-O19)", () => {
  it("names no command session in the kernel or the Store's kernel binding", () => {
    const files = [
      ...sourceFiles("src/backend/kernel"),
      "src/store/kernel-binding.ts",
      "src/store/operation-scope.ts",
    ];
    const naming = files.filter((file) =>
      /commandSession|scope\.session/u.test(
        readFileSync(path.join(PACKAGE_ROOT, file), "utf8"),
      ),
    );

    expect(naming).toEqual([]);
  });
});
