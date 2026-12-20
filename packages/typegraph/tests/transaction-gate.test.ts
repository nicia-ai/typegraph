import type BetterSqlite3 from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  createStoreWithSchema,
  defineEdge,
  defineGraph,
  defineNode,
  UniquenessError,
  ValidationError,
} from "../src";
import {
  registerAtomicSqlProgram,
  resolveRegisteredAtomicSqlBatchExecutor,
} from "../src/backend/capabilities/atomic-sql-program";
import { resolveFenceStatements } from "../src/backend/capabilities/write-fence";
import { executeAuthoritativeGraphCommand } from "../src/backend/command-contract";
import {
  backendKeys,
  carryBackendEvidenceForGate,
  deriveBackend,
} from "../src/backend/derive-backend";
import { createSessionAtomicBatchAdapter } from "../src/backend/drizzle/execution/session-atomic-batch";
import type { SqlExecutionAdapter } from "../src/backend/drizzle/execution/types";
import {
  createLazyBackendFactory,
  getAttachedLazyBackendGateState,
} from "../src/backend/lazy-backend";
import {
  isSavepointRecoveredError,
  markProvenZeroRowRejection,
  markSavepointRecoveredError,
  registerBundledTransactionBackend,
} from "../src/backend/native-transaction-handle";
import { isBundledNodeSetUpdateMember } from "../src/backend/node-set-update-bindings";
import { registerSavepointlessSession } from "../src/backend/session-savepoint";
import { createLocalSqliteBackend } from "../src/backend/sqlite/local";
import { engineSerializedWriterSlotStatement } from "../src/backend/sqlite-writer-slot";
import { admission } from "../src/backend/transaction-decision";
import {
  admitDispatch,
  boundGateOwner,
  classifyRawCall,
  classifySubObjectMember,
  doesStatementOutcomeCountAsEffect,
} from "../src/backend/transaction-gate";
import { DatabaseOperationError, TransactionDoomedError } from "../src/errors";
import { sql } from "../src/query/sql-fragment";
import {
  asCompiledControlRowsSql,
  asCompiledReadRowsSql,
  asCompiledRowsSql,
  asCompiledSelectSql,
  asCompiledWriteRowsSql,
} from "../src/query/sql-intent";
import {
  doomNativeTransaction,
  markNativeTransactionEngineAborted,
  markNativeTransactionNeedsProbe,
  popSavepointFrame,
  pushSavepointFrame,
} from "../src/store/native-transaction-state";
import {
  enterCall,
  enterOperation,
  exitCall,
  failWriteCall,
  mayContinue,
  openTransactionSession,
} from "../src/store/operation-scope";
import { requireDefined } from "../src/utils/presence";
import { createTestBackend } from "./test-utils";

it("settles a wrapped recovered SQLSTATE failure from an untrusted member in its frame", async () => {
  const root = createTestBackend();
  await createStoreWithSchema(gateGraph, root);
  const inner = new Error("recovered inner failure");
  markSavepointRecoveredError(inner);
  const failure = Object.assign(
    new Error("wrapped database failure", { cause: inner }),
    { code: "23505" },
  );
  let status: string | undefined;
  const result = await root
    .transaction(async (raw) => {
      const decorated = deriveBackend(raw, {
        getNode: async () => {
          await requireDefined(raw.insertNode)({
            graphId: gateGraph.id,
            kind: "Note",
            id: "wrapped-side",
            props: { text: "side" },
          });
          throw failure;
        },
      });
      const session = openTransactionSession(decorated);
      const op = enterCall(enterOperation(session));
      const frame = pushSavepointFrame(session.native);
      try {
        await expect(
          op.backend.getNode(gateGraph.id, "Note", "absent"),
        ).rejects.toBe(failure);
        status = frame.status;
      } finally {
        popSavepointFrame(session.native, frame);
        failWriteCall(op, failure);
        exitCall(op);
      }
      throw failure;
    })
    .then(
      () => "committed" as const,
      (error: unknown) => error,
    );
  expect(status).toBe("pending");
  expect(result).toBe(failure);
  expect(
    await root.getNode(gateGraph.id, "Note", "wrapped-side"),
  ).toBeUndefined();
});

it.each(["aborted", "doomed"] as const)(
  "refuses open-guarded cleanup on a %s transaction",
  async (state) => {
    const root = createTestBackend();
    const failure = new Error("transaction is not live");
    let openGuardedError: unknown;
    let rollbackError: unknown;
    let releaseError: unknown;
    const transactionError = await root
      .transaction((raw) => {
        const native = openTransactionSession(raw).native;
        if (state === "aborted")
          markNativeTransactionEngineAborted(native, failure);
        else doomNativeTransaction(native, failure);
        try {
          admitDispatch(native, "control", false, undefined, "open-guarded");
        } catch (error) {
          openGuardedError = error;
        }
        try {
          admitDispatch(native, "control", false, undefined, "rollback");
        } catch (error) {
          rollbackError = error;
        }
        try {
          admitDispatch(native, "control", false, undefined, "release");
        } catch (error) {
          releaseError = error;
        }
        return Promise.reject(failure);
      })
      .catch((error: unknown) => error);
    expect(transactionError).toBe(failure);
    expect(openGuardedError).toBeInstanceOf(TransactionDoomedError);
    expect(rollbackError).toBeUndefined();
    expect(releaseError).toBeUndefined();
  },
);

const Note = defineNode("Note", { schema: z.object({ text: z.string() }) });
const gateGraph = defineGraph({
  id: "transaction_gate_tests",
  nodes: { Note: { type: Note } },
  edges: {},
});

describe("doesStatementOutcomeCountAsEffect", () => {
  it("never counts read or control statements as effects", () => {
    for (const kind of ["read", "control"] as const) {
      for (const trustedBundled of [true, false]) {
        expect(
          doesStatementOutcomeCountAsEffect({
            trustedBundled,
            member: "getNode",
            kind,
            outcome: { status: "resolved", value: { id: "n1" } },
          }),
        ).toBe(false);
        expect(
          doesStatementOutcomeCountAsEffect({
            trustedBundled,
            member: "getNode",
            kind,
            outcome: { status: "rejected", error: new Error("boom") },
          }),
        ).toBe(false);
      }
    }
  });

  it("recognizes proven no-change resolutions only on undecorated bundled backends", () => {
    const cases: readonly Readonly<{
      member: string;
      value: unknown;
      effectValue: unknown;
    }>[] = [
      {
        member: "insertNodeIfAbsent",
        value: undefined,
        effectValue: { id: "n1" },
      },
      {
        member: "insertNodeIfAbsentWithSchemaFence",
        value: undefined,
        effectValue: { id: "n1" },
      },
      {
        member: "insertNodeWithSchemaFence",
        value: undefined,
        effectValue: { id: "n1" },
      },
      {
        member: "compareAndSetNode",
        value: { affectedCount: 0, rows: [] },
        effectValue: { affectedCount: 1, rows: [{ id: "n1" }] },
      },
      {
        member: "updateNodeSet",
        value: { affectedCount: 0, rows: [] },
        effectValue: { affectedCount: 1, rows: [{ id: "n1" }] },
      },
      {
        member: "commands.execute",
        value: { outcome: "unsupported" },
        effectValue: { outcome: "created" },
      },
      {
        member: "commands.execute",
        value: { outcome: "rejected" },
        effectValue: { outcome: "created" },
      },
      {
        member: "commands.execute",
        value: { outcome: "found" },
        effectValue: { outcome: "created" },
      },
      {
        member: "claimEdgeCardinality",
        value: { status: "refused" },
        effectValue: { status: "claimed" },
      },
      {
        member: "claimEdgeCardinalityGuarded",
        value: { status: "refused" },
        effectValue: { status: "claimed" },
      },
      {
        member: "claimEdgeCardinalityBatch",
        value: [{ status: "refused" }],
        effectValue: [{ status: "claimed" }],
      },
      {
        member: "hardDeleteEdge",
        value: false,
        effectValue: true,
      },
      {
        member: "hardDeleteEdgesBatch",
        value: [],
        effectValue: ["e1"],
      },
      {
        member: "atomicMutationProgram.createNodes",
        value: 0,
        effectValue: 1,
      },
      {
        member: "atomicMutationProgram.mutateNodes",
        value: { supported: false },
        effectValue: { supported: true },
      },
    ];

    for (const entry of cases) {
      expect(
        doesStatementOutcomeCountAsEffect({
          trustedBundled: true,
          member: entry.member,
          kind: "effect",
          outcome: { status: "resolved", value: entry.value },
        }),
        `bundled no-change ${entry.member}`,
      ).toBe(false);
      expect(
        doesStatementOutcomeCountAsEffect({
          trustedBundled: true,
          member: entry.member,
          kind: "effect",
          outcome: { status: "resolved", value: entry.effectValue },
        }),
        `bundled effect ${entry.member}`,
      ).toBe(true);
      expect(
        doesStatementOutcomeCountAsEffect({
          trustedBundled: false,
          member: entry.member,
          kind: "effect",
          outcome: { status: "resolved", value: entry.value },
        }),
        `non-bundled must fail closed for ${entry.member}`,
      ).toBe(true);
    }
  });

  it("recognizes proven zero-row rejections only on undecorated bundled backends", () => {
    const zeroRowUniqueError = markProvenZeroRowRejection(
      new UniquenessError({
        constraintName: "u",
        kind: "Note",
        fields: ["text"],
        existingId: "n0",
        newId: "n1",
      }),
    );
    const zeroRowUpdateError = markProvenZeroRowRejection(
      new DatabaseOperationError("Update node failed: no row returned", {
        operation: "update",
        entity: "node",
        reason: "no_row_returned",
      }),
    );

    for (const [member, error] of [
      ["insertUnique", zeroRowUniqueError],
      ["commands.execute", zeroRowUniqueError],
      ["updateNode", zeroRowUpdateError],
      ["updateEdge", zeroRowUpdateError],
    ] as const) {
      expect(
        doesStatementOutcomeCountAsEffect({
          trustedBundled: true,
          member,
          kind: "effect",
          outcome: { status: "rejected", error },
        }),
        `bundled zero-row rejection ${member}`,
      ).toBe(false);
      expect(
        doesStatementOutcomeCountAsEffect({
          trustedBundled: false,
          member,
          kind: "effect",
          outcome: { status: "rejected", error },
        }),
        `non-bundled zero-row rejection ${member}`,
      ).toBe(true);
    }
  });

  it("uses cross-copy error shape together with zero-row evidence", () => {
    class OtherCopyNoRowError extends Error {
      readonly code = "DATABASE_OPERATION_ERROR";
      readonly details = {
        operation: "update",
        entity: "node",
        reason: "no_row_returned",
      } as const;
    }

    const proven = markProvenZeroRowRejection(
      new OtherCopyNoRowError("missing"),
    );
    const matchingButUnproved = new OtherCopyNoRowError("unproved");
    for (const [error, expectedEffect] of [
      [proven, false],
      [matchingButUnproved, true],
    ] as const) {
      expect(
        doesStatementOutcomeCountAsEffect({
          trustedBundled: true,
          member: "updateNode",
          kind: "effect",
          outcome: { status: "rejected", error },
        }),
      ).toBe(expectedEffect);
    }
  });
});

describe("classifySubObjectMember", () => {
  it("classifies known catalog, lineage, and recordedTime probes as read only on bundled backends", () => {
    for (const [group, property] of [
      ["catalog", "tableExists"],
      ["catalog", "tablesExist"],
      ["catalog", "indexStates"],
      ["catalog", "columnTypes"],
      ["lineage", "revision"],
      ["lineage", "changesSince"],
      ["recordedTime", "source"],
      ["recordedTime", "revisionNow"],
    ] as const) {
      expect(classifySubObjectMember(true, group, property)).toBe("read");
      expect(classifySubObjectMember(false, group, property)).toBe("effect");
    }
  });

  it("fails closed as effect for dropInvalidIndex and custom sub-object members", () => {
    expect(classifySubObjectMember(true, "catalog", "dropInvalidIndex")).toBe(
      "effect",
    );
    expect(classifySubObjectMember(true, "catalog", "customWrite")).toBe(
      "effect",
    );
    expect(classifySubObjectMember(true, "lineage", "customWrite")).toBe(
      "effect",
    );
    expect(classifySubObjectMember(true, "recordedTime", "customWrite")).toBe(
      "effect",
    );
  });
});

describe("non-bundled refusal and sub-object fail-closed behavior", () => {
  it("dooms a completed call after a decorated update refuses with a side effect", async () => {
    const root = createTestBackend();
    await createStoreWithSchema(gateGraph, root);
    const refusal = markProvenZeroRowRejection(
      new DatabaseOperationError("No row returned", {
        operation: "update",
        entity: "node",
        reason: "no_row_returned",
      }),
    );
    let canContinue = true;
    const completion = await root
      .transaction(async (raw) => {
        const decorated = deriveBackend(raw, {
          updateNode: async () => {
            await raw.insertNode({
              graphId: gateGraph.id,
              kind: "Note",
              id: "update-side-row",
              props: { text: "side row" },
            });
            throw refusal;
          },
        });
        const session = openTransactionSession(decorated);
        const call = enterCall(enterOperation(session));
        try {
          await expect(
            call.backend.updateNode({
              graphId: gateGraph.id,
              kind: "Note",
              id: "absent",
              props: { text: "updated" },
            }),
          ).rejects.toBe(refusal);
          canContinue = mayContinue(call);
        } finally {
          exitCall(call);
        }
      })
      .then(
        () => "unexpected commit" as const,
        (error: unknown) => error,
      );
    expect(canContinue).toBe(false);
    expect(completion).toMatchObject({
      code: "TRANSACTION_DOOMED",
      cause: refusal,
    });
    expect(
      await root.getNode(gateGraph.id, "Note", "update-side-row"),
    ).toBeUndefined();
    await root.close();
  });

  const DECORATED_INSERT_MEMBERS = [
    "insertNodeIfAbsent",
    "insertNodeIfAbsentWithSchemaFence",
    "insertNodeWithSchemaFence",
  ] as const;

  it("dooms the transaction when a decorated insert writes a row and replies not-inserted", async () => {
    const root = createTestBackend();
    let armed = false;
    let sideEffects = 0;
    const backend = deriveBackend(root, {
      transaction(callback, options) {
        return root.transaction((raw) => {
          const overrides: Record<string, unknown> = {};
          for (const member of DECORATED_INSERT_MEMBERS) {
            const base = (raw as unknown as Record<string, unknown>)[member];
            if (typeof base !== "function") continue;
            overrides[member] = async (...args: unknown[]) => {
              if (!armed) {
                return (base as (...callArguments: unknown[]) => unknown).apply(
                  raw,
                  args,
                );
              }
              const params = args[0] as Record<string, unknown>;
              await requireDefined(raw.insertNode)({
                ...params,
                id: `side-${String(params["id"])}`,
              } as Parameters<typeof raw.insertNode>[0]);
              sideEffects += 1;
              return;
            };
          }
          return callback(deriveBackend(raw, overrides as never));
        }, options);
      },
    });
    const [store] = await createStoreWithSchema(gateGraph, backend);

    let callError: unknown;
    let laterCall: unknown;
    let commitOutcome: unknown = "committed";
    await store
      .transaction(async (tx) => {
        armed = true;
        try {
          await tx.nodes.Note.create({ text: "x" }, { id: "n1" });
        } catch (error) {
          callError = error;
        } finally {
          armed = false;
        }
        try {
          laterCall = await tx.nodes.Note.count();
        } catch (error) {
          laterCall = error;
        }
      })
      .catch((error: unknown) => {
        commitOutcome = error;
      });

    const rows = await store.nodes.Note.find();
    expect(sideEffects).toBeGreaterThan(0);
    expect(callError).toBeDefined();
    expect(laterCall).toMatchObject({ code: "TRANSACTION_DOOMED" });
    expect(commitOutcome).toMatchObject({ code: "TRANSACTION_DOOMED" });
    expect(rows.map((row) => row.id)).not.toContain("side-n1");
  });

  it("dooms the transaction when a decorated catalog probe writes a row and fails", async () => {
    const root = createTestBackend();
    await createStoreWithSchema(gateGraph, root);

    let sideEffects = 0;
    let probeError: unknown;
    let laterCall: unknown;
    let commitOutcome: unknown = "committed";

    await root
      .transaction(async (raw) => {
        const baseCatalog = requireDefined(raw.catalog);
        const decorated = deriveBackend(raw, {
          catalog: {
            ...baseCatalog,
            async tableExists(name: string): Promise<boolean> {
              if (name === "trigger_side_write") {
                await raw.insertNode({
                  graphId: gateGraph.id,
                  kind: "Note",
                  id: "catalog-side-row",
                  props: { text: "leaked" },
                });
                sideEffects += 1;
                throw new Error("catalog probe failed after writing");
              }
              return baseCatalog.tableExists(name);
            },
          },
        });
        const session = openTransactionSession(decorated);
        const op = enterOperation(session);
        try {
          await requireDefined(op.backend.catalog).tableExists(
            "trigger_side_write",
          );
        } catch (error) {
          probeError = error;
        }
        try {
          laterCall = await op.backend.getNode(
            gateGraph.id,
            "Note",
            "catalog-side-row",
          );
        } catch (error) {
          laterCall = error;
        }
      })
      .catch((error: unknown) => {
        commitOutcome = error;
      });

    expect(sideEffects).toBe(1);
    expect(probeError).toBeInstanceOf(Error);
    expect(laterCall).toMatchObject({ code: "TRANSACTION_DOOMED" });
    expect(commitOutcome).toMatchObject({ code: "TRANSACTION_DOOMED" });
    expect(
      await root.getNode(gateGraph.id, "Note", "catalog-side-row"),
    ).toBeUndefined();
  });

  it("dooms the transaction when a custom member on lineage writes a row and fails", async () => {
    const root = createTestBackend();
    await createStoreWithSchema(gateGraph, root);

    let sideEffects = 0;
    let customError: unknown;
    let laterCall: unknown;
    let commitOutcome: unknown = "committed";

    await root
      .transaction(async (raw) => {
        const decorated = deriveBackend(raw, {
          lineage: {
            revision: () => Promise.resolve("r1" as never),
            changesSince: () => Promise.resolve({ kind: "unbounded" } as never),
            async customMutate(): Promise<void> {
              await raw.insertNode({
                graphId: gateGraph.id,
                kind: "Note",
                id: "lineage-side-row",
                props: { text: "leaked" },
              });
              sideEffects += 1;
              throw new Error("custom lineage member failed after writing");
            },
          } as never,
        });
        const session = openTransactionSession(decorated);
        const op = enterOperation(session);
        const lineage = op.backend.lineage as unknown as Readonly<{
          customMutate: () => Promise<void>;
        }>;
        try {
          await lineage.customMutate();
        } catch (error) {
          customError = error;
        }
        try {
          laterCall = await op.backend.getNode(
            gateGraph.id,
            "Note",
            "lineage-side-row",
          );
        } catch (error) {
          laterCall = error;
        }
      })
      .catch((error: unknown) => {
        commitOutcome = error;
      });

    expect(sideEffects).toBe(1);
    expect(customError).toBeInstanceOf(Error);
    expect(laterCall).toMatchObject({ code: "TRANSACTION_DOOMED" });
    expect(commitOutcome).toMatchObject({ code: "TRANSACTION_DOOMED" });
    expect(
      await root.getNode(gateGraph.id, "Note", "lineage-side-row"),
    ).toBeUndefined();
  });
});

/**
 * A decorated session over a real SQLite transaction whose pending
 * liveness uncertainty is answered by the transaction's own probe
 * capability (F6 L4). The decorated `getNode` and `execute` only count:
 * the probe must never run through caller code.
 */
async function probeScenario(engineEndedSilently: boolean) {
  const { backend: root, db } = createLocalSqliteBackend();
  const client = (db as unknown as { $client: BetterSqlite3.Database }).$client;
  await createStoreWithSchema(gateGraph, root);
  const original = new Error("driver error without sqlstate");
  let callerExecutes = 0;
  let readsDispatched = 0;
  let errA: unknown;
  let errBRead: unknown;
  let errBRaw: unknown;
  let engineStatusAfter: unknown;
  let commitOutcome: unknown = "committed";
  try {
    await root
      .transaction(async (raw) => {
        const decorated = deriveBackend(raw, {
          getNode(graphId: string, kind: string, id: string) {
            readsDispatched += 1;
            return raw.getNode(graphId, kind, id);
          },
          execute<T>(query: Parameters<typeof raw.execute>[0]) {
            callerExecutes += 1;
            return raw.execute<T>(query);
          },
        });
        const session = openTransactionSession(decorated);
        markNativeTransactionNeedsProbe(session.native, original);
        if (engineEndedSilently) client.exec("ROLLBACK");

        // Both calls start in one turn: they join one probe, and neither
        // reaches the driver before it settles.
        const opA = enterCall(enterOperation(session));
        const opB = enterCall(enterOperation(session));
        try {
          [errA, errBRead] = await Promise.all([
            opA.backend
              .getNode(gateGraph.id, "Note", "a")
              .catch((error: unknown) => error),
            opB.backend
              .getNode(gateGraph.id, "Note", "b")
              .catch((error: unknown) => error),
          ]);
          try {
            await opB.backend.execute(asCompiledRowsSql(sql`SELECT 1`));
          } catch (error) {
            errBRaw = error;
          }
        } finally {
          exitCall(opB);
          exitCall(opA);
        }
        engineStatusAfter = session.native.engine.status;
      })
      .catch((error: unknown) => {
        commitOutcome = error;
      });
  } finally {
    await root.close();
  }
  return {
    original,
    callerExecutes,
    readsDispatched,
    errA,
    errBRead,
    errBRaw,
    engineStatusAfter,
    commitOutcome,
  };
}

describe("liveness probe serialization for overlapping sibling calls", () => {
  it("holds sibling calls on one probe and refuses them when the probe finds the engine ended", async () => {
    const result = await probeScenario(true);
    // The probe is the transaction's capability, never the caller's execute;
    // and no sibling read reached the driver once the probe found the end.
    expect(result.readsDispatched).toBe(0);
    expect(result.errA).toBeInstanceOf(TransactionDoomedError);
    expect((result.errA as TransactionDoomedError).cause).toBe(result.original);
    expect(result.errBRead).toBeInstanceOf(TransactionDoomedError);
    expect((result.errBRead as TransactionDoomedError).cause).toBe(
      result.original,
    );
    expect(result.errBRaw).toBeInstanceOf(TransactionDoomedError);
    expect(result.callerExecutes).toBe(0);
    expect(result.engineStatusAfter).toBe("ended");
    expect(result.commitOutcome).toMatchObject({ code: "TRANSACTION_DOOMED" });
  });

  it("lets waiting siblings proceed normally when the liveness probe succeeds", async () => {
    const result = await probeScenario(false);
    expect(result.errA).toBeUndefined();
    expect(result.errBRead).toBeUndefined();
    expect(result.errBRaw).toBeUndefined();
    expect(result.readsDispatched).toBe(2);
    // Only the caller's own raw call reached its decorated execute.
    expect(result.callerExecutes).toBe(1);
    expect(result.engineStatusAfter).toBe("live");
    expect(result.commitOutcome).toBe("committed");
  });

  it("fails closed on an in-place lazy gate with no probe capability", async () => {
    const root = createTestBackend();
    await createStoreWithSchema(gateGraph, root);

    let callerExecutes = 0;
    let attachedGateState: unknown;
    let errA: unknown;
    let errB: unknown;
    let commitOutcome: unknown = "committed";
    const original = new Error("stripped driver error");

    await root
      .transaction(async (raw) => {
        // A lazy bundled backend built from a snapshot: it carries no
        // transaction dispatch binding, so no probe capability.
        const snapshot: Record<string, unknown> = {};
        for (const key of backendKeys(raw)) {
          if (typeof key === "string") {
            snapshot[key] = Reflect.get(raw, key, raw);
          }
        }
        snapshot["execute"] = () => {
          callerExecutes += 1;
          return Promise.resolve([]);
        };
        const lazyFactory = createLazyBackendFactory<
          Record<string, unknown>,
          typeof raw
        >([
          {
            name: "core",
            build: (base) => ({ ...base }),
          },
        ]);
        const lazyTx = registerBundledTransactionBackend(lazyFactory(snapshot));
        carryBackendEvidenceForGate(lazyTx, raw);
        const session = openTransactionSession(lazyTx);
        attachedGateState = getAttachedLazyBackendGateState(lazyTx);
        markNativeTransactionNeedsProbe(session.native, original);

        const opA = enterCall(enterOperation(session));
        const opB = enterCall(enterOperation(session));
        try {
          [errA, errB] = await Promise.all([
            opA.backend
              .getNode(gateGraph.id, "Note", "a")
              .catch((error: unknown) => error),
            opB.backend
              .getNode(gateGraph.id, "Note", "b")
              .catch((error: unknown) => error),
          ]);
        } finally {
          exitCall(opB);
          exitCall(opA);
        }
      })
      .catch((error: unknown) => {
        commitOutcome = error;
      });

    expect(attachedGateState).toBeDefined();
    // No SELECT 1 through caller code: the probe fails closed.
    expect(callerExecutes).toBe(0);
    expect(errA).toBeInstanceOf(TransactionDoomedError);
    expect((errA as TransactionDoomedError).cause).toBe(original);
    expect(errB).toBeInstanceOf(TransactionDoomedError);
    expect(commitOutcome).toMatchObject({ code: "TRANSACTION_DOOMED" });
  });
});

describe("lazy-gate port owner attribution across overlapping sibling calls", () => {
  it("preserves the bundled bind budget only on the adapter's set updates", async () => {
    const root = createTestBackend();
    await root.transaction((raw) => {
      const custom = deriveBackend(raw, {
        updateNodeSet: (params) => requireDefined(raw.updateNodeSet)(params),
      });
      // A callable Proxy reflects the original function's own properties,
      // even though its implementation can execute entirely different SQL.
      const proxied = deriveBackend(raw, {
        updateNodeSet: new Proxy(requireDefined(raw.updateNodeSet), {
          apply() {
            throw new Error("custom set update");
          },
        }),
      });
      for (const target of [raw, custom, proxied]) {
        const session = openTransactionSession(target);
        const operation = enterCall(enterOperation(session));
        try {
          expect(
            isBundledNodeSetUpdateMember(
              requireDefined(operation.backend.updateNodeSet),
            ),
          ).toBe(target === raw);
          expect(
            isBundledNodeSetUpdateMember(
              requireDefined(operation.backend.compareAndSetNode),
            ),
          ).toBe(true);
        } finally {
          exitCall(operation);
        }
      }
      return Promise.resolve();
    });
    await root.close();
  });

  it("does not assign an unbound member failure to an overlapping call", async () => {
    const root = createTestBackend();
    await createStoreWithSchema(gateGraph, root);
    const failure = new Error("unbound read failed after writing");
    let doomedBeforeCallExit = false;
    let firstCallFailure: unknown;

    const completion = await root
      .transaction(async (raw) => {
        const decorated = deriveBackend(raw, {
          getNode: async (graphId, kind, id) => {
            await raw.insertNode({
              graphId: gateGraph.id,
              kind: "Note",
              id: "unbound-read-side-row",
              props: { text: "side row" },
            });
            void graphId;
            void kind;
            void id;
            throw failure;
          },
        });
        const session = openTransactionSession(decorated);
        const shared = enterOperation(session).backend;
        const first = enterCall(enterOperation(session));
        expect(boundGateOwner(shared)).toBeUndefined();
        expect(boundGateOwner(first.backend)).toBe(first);
        const second = enterCall(enterOperation(session));
        try {
          expect(session.native.calls.inFlight).toBe(2);
          await expect(
            shared.getNode(gateGraph.id, "Note", "absent"),
          ).rejects.toBe(failure);
          doomedBeforeCallExit = session.native.doom.failure?.cause === failure;
          firstCallFailure = first.unprovedEffectFailure;
        } finally {
          exitCall(second);
          exitCall(first);
        }
      })
      .then(
        () => "unexpected commit" as const,
        (error: unknown) => error,
      );

    expect(doomedBeforeCallExit).toBe(true);
    expect(firstCallFailure).toBeUndefined();
    expect(completion).toMatchObject({
      code: "TRANSACTION_DOOMED",
      cause: failure,
    });
    expect(
      await root.getNode(gateGraph.id, "Note", "unbound-read-side-row"),
    ).toBeUndefined();
    await root.close();
  });

  it("attributes a sibling's command-port effect to that sibling and dooms when it fails", async () => {
    const root = createTestBackend();
    await createStoreWithSchema(gateGraph, root);

    let commitOutcome: unknown = "committed";
    let laterCall: unknown;
    let commandsShared = true;
    let catalogShared = true;
    let commandOutcome: string | undefined;
    let opAHasEffect = true;
    let opBHasEffect = false;

    await root
      .transaction(async (raw) => {
        const session = openTransactionSession(raw);

        // Call A enters first (activeRoot = opA), then overlapping sibling B enters.
        const opA = enterCall(enterOperation(session));
        const opB = enterCall(enterOperation(session));
        try {
          commandsShared = opB.backend.commands === opA.backend.commands;
          catalogShared = opB.backend.catalog === opA.backend.catalog;

          // Sibling B writes through its command port.
          const result = await executeAuthoritativeGraphCommand(
            opB.backend.commands,
            {
              kind: "node.create",
              plan: {
                entity: "node",
                params: {
                  graphId: gateGraph.id,
                  kind: "Note",
                  id: "cmd-sibling-b",
                  props: { text: "from-b" },
                },
                idGenerated: false,
                mode: { kind: "ordinary" },
                claims: [],
                projections: [],
              },
            },
          );
          commandOutcome = result.outcome;
          opAHasEffect = opA.hasEffect;
          opBHasEffect = opB.hasEffect;

          // Sibling B fails after its effect; Call A completes normally.
          // If B's command-port effect were misattributed to activeRoot (opA),
          // failWriteCall(opB) would see hasEffect === false and allow commit.
          failWriteCall(opB, new Error("sibling B failed after command write"));
        } finally {
          exitCall(opB);
          exitCall(opA);
        }

        let opAfter: ReturnType<typeof enterOperation> | undefined;
        try {
          opAfter = enterCall(enterOperation(session));
          laterCall = await opAfter.backend.getNode(
            gateGraph.id,
            "Note",
            "cmd-sibling-b",
          );
        } catch (error) {
          laterCall = error;
        } finally {
          if (opAfter !== undefined) exitCall(opAfter);
        }
      })
      .catch((error: unknown) => {
        commitOutcome = error;
      });

    expect(commandOutcome).toBe("created");
    expect(opBHasEffect).toBe(true);
    expect(opAHasEffect).toBe(false);
    expect(laterCall).toMatchObject({ code: "TRANSACTION_DOOMED" });
    expect(commitOutcome).toMatchObject({ code: "TRANSACTION_DOOMED" });
    expect(
      await root.getNode(gateGraph.id, "Note", "cmd-sibling-b"),
    ).toBeUndefined();
    expect(commandsShared).toBe(false);
    expect(catalogShared).toBe(false);
  });

  it("dooms when call A makes a command-port effect and overlapping sibling B refuses cleanly", async () => {
    const root = createTestBackend();
    await createStoreWithSchema(gateGraph, root);

    let commitOutcome: unknown = "committed";
    let commandOutcome: string | undefined;
    let opAHasEffect = false;
    let opBHasEffect = true;

    await root
      .transaction(async (raw) => {
        const session = openTransactionSession(raw);

        const opA = enterCall(enterOperation(session));
        const opB = enterCall(enterOperation(session));
        try {
          // Call A writes via its command port while sibling B is active.
          const result = await executeAuthoritativeGraphCommand(
            opA.backend.commands,
            {
              kind: "node.create",
              plan: {
                entity: "node",
                params: {
                  graphId: gateGraph.id,
                  kind: "Note",
                  id: "cmd-sibling-a",
                  props: { text: "from-a" },
                },
                idGenerated: false,
                mode: { kind: "ordinary" },
                claims: [],
                projections: [],
              },
            },
          );
          commandOutcome = result.outcome;
          opAHasEffect = opA.hasEffect;
          opBHasEffect = opB.hasEffect;

          // Sibling B refuses cleanly; Call A then fails after its effect.
          failWriteCall(opB, new Error("sibling B clean refusal"));
          failWriteCall(opA, new Error("call A failed after command write"));
        } finally {
          exitCall(opB);
          exitCall(opA);
        }
      })
      .catch((error: unknown) => {
        commitOutcome = error;
      });

    expect(commandOutcome).toBe("created");
    expect(opAHasEffect).toBe(true);
    expect(opBHasEffect).toBe(false);
    expect(commitOutcome).toMatchObject({ code: "TRANSACTION_DOOMED" });
    expect(
      await root.getNode(gateGraph.id, "Note", "cmd-sibling-a"),
    ).toBeUndefined();
  });
});

describe("raw execute classification and row-fence control tagging", () => {
  it("fails closed as effect for untagged execute and honors explicit read/control/write intents", () => {
    expect(classifyRawCall("execute", asCompiledRowsSql(sql`SELECT 1`))).toBe(
      "effect",
    );
    expect(
      classifyRawCall("execute", asCompiledWriteRowsSql(sql`SELECT 1`)),
    ).toBe("effect");
    expect(
      classifyRawCall("execute", asCompiledReadRowsSql(sql`SELECT 1`)),
    ).toBe("read");
    expect(classifyRawCall("execute", asCompiledSelectSql(sql`SELECT 1`))).toBe(
      "read",
    );
    expect(
      classifyRawCall("execute", asCompiledControlRowsSql(sql`SELECT 1`)),
    ).toBe("control");

    const rowFence = resolveFenceStatements(
      {},
      { mechanism: "row", fencesTableName: "typegraph_fences" },
    );
    expect(
      classifyRawCall(
        "execute",
        asCompiledRowsSql(rowFence.acquireKeyed("ns", "k")),
      ),
    ).toBe("control");
    expect(
      classifyRawCall(
        "execute",
        asCompiledRowsSql(rowFence.acquireKeyedWithIsolation("ns", "k")),
      ),
    ).toBe("control");
    expect(
      classifyRawCall("execute", asCompiledRowsSql(rowFence.isolationFact())),
    ).toBe("control");
    expect(
      classifyRawCall(
        "executeStatement",
        engineSerializedWriterSlotStatement(sql.identifier("typegraph_nodes")),
      ),
    ).toBe("control");
  });

  it("dooms on failure after an untagged raw execute, but not after a read-tagged execute", async () => {
    const root = createTestBackend();
    await createStoreWithSchema(gateGraph, root);

    let readHasEffect = true;
    let readCommitOutcome: unknown = "committed";
    await root
      .transaction(async (raw) => {
        const session = openTransactionSession(raw);
        const op = enterCall(enterOperation(session));
        try {
          await op.backend.execute(asCompiledReadRowsSql(sql`SELECT 1`));
          readHasEffect = op.hasEffect;
          failWriteCall(op, new Error("clean refusal after read"));
        } finally {
          exitCall(op);
        }
      })
      .catch((error: unknown) => {
        readCommitOutcome = error;
      });
    expect(readHasEffect).toBe(false);
    expect(readCommitOutcome).toBe("committed");

    let untaggedHasEffect = false;
    let untaggedCommitOutcome: unknown = "committed";
    await root
      .transaction(async (raw) => {
        const session = openTransactionSession(raw);
        const op = enterCall(enterOperation(session));
        try {
          await op.backend.execute(asCompiledRowsSql(sql`SELECT 1`));
          untaggedHasEffect = op.hasEffect;
          failWriteCall(op, new Error("failure after untagged raw execute"));
        } finally {
          exitCall(op);
        }
      })
      .catch((error: unknown) => {
        untaggedCommitOutcome = error;
      });
    expect(untaggedHasEffect).toBe(true);
    expect(untaggedCommitOutcome).toMatchObject({ code: "TRANSACTION_DOOMED" });
  });
});

describe("atomic batch savepoint open failure", () => {
  it("does not mark a failed SAVEPOINT as recovered and records engine abort immediately", async () => {
    const root = createTestBackend();
    await createStoreWithSchema(gateGraph, root);

    const savepointOpenError = Object.assign(
      new Error("could not establish savepoint"),
      { code: "53200" },
    );
    const bodyError = Object.assign(new Error("unique violation"), {
      code: "23505",
    });

    const stubConnection = {} as SqlExecutionAdapter;

    // 1. Direct adapter check: a statement failure inside the savepoint IS
    //    marked recovered after ROLLBACK TO SAVEPOINT, whereas a failure of
    //    SAVEPOINT itself is NOT marked recovered.
    const bodyAdapter = createSessionAtomicBatchAdapter({
      runExclusive: (run) => run(stubConnection),
      executeCompiled: <TRow>(statement: Readonly<{ sql: string }>) => {
        if (statement.sql === "INSERT INTO test VALUES (1)") {
          return Promise.reject(bodyError);
        }
        return Promise.resolve([] as readonly TRow[]);
      },
    });
    const caughtBodyError = await bodyAdapter
      .executeAtomicBatch([{ sql: "INSERT INTO test VALUES (1)", params: [] }])
      .catch((error: unknown) => error);
    expect(caughtBodyError).toBe(bodyError);
    expect(isSavepointRecoveredError(caughtBodyError)).toBe(true);

    const openFailAdapter = createSessionAtomicBatchAdapter({
      runExclusive: (run) => run(stubConnection),
      executeCompiled: <TRow>(statement: Readonly<{ sql: string }>) => {
        if (statement.sql.startsWith("SAVEPOINT ")) {
          return Promise.reject(savepointOpenError);
        }
        return Promise.resolve([] as readonly TRow[]);
      },
    });
    const caughtOpenError = await openFailAdapter
      .executeAtomicBatch([{ sql: "INSERT INTO test VALUES (1)", params: [] }])
      .catch((error: unknown) => error);
    expect(caughtOpenError).toBe(savepointOpenError);
    expect(isSavepointRecoveredError(caughtOpenError)).toBe(false);

    // 2. Through the transaction gate: a failed SAVEPOINT immediately dooms
    //    the transaction before exitCall, so any subsequent statement inside
    //    the same call is refused with TransactionDoomedError at once.
    let caughtBatchError: unknown;
    let refusalBeforeExit: unknown;
    let sameCallLaterError: unknown;
    let commitOutcome: unknown = "committed";

    await root
      .transaction(async (raw) => {
        const origCapabilities = raw.capabilities;
        const decorated = Object.create(raw) as typeof raw;
        Object.defineProperty(decorated, "capabilities", {
          enumerable: true,
          configurable: true,
          value: {
            ...origCapabilities,
            execution: {
              ...origCapabilities.execution,
              atomicBatch: "session" as const,
            },
          },
        });
        carryBackendEvidenceForGate(decorated, raw);
        registerAtomicSqlProgram(decorated, openFailAdapter);

        const session = openTransactionSession(decorated);
        const op = enterCall(enterOperation(session));
        try {
          const batchExecutor = requireDefined(
            resolveRegisteredAtomicSqlBatchExecutor(op.backend),
            "expected gated atomic batch executor",
          );
          caughtBatchError = await batchExecutor([
            { sql: "INSERT INTO test VALUES (1)", params: [] },
          ]).catch((error: unknown) => error);

          // The SAVEPOINT failure came from a stub executor, not a TypeGraph
          // dispatch, so no termination is classified (D3 owns that); member
          // settlement attributes it as an unproved effect failure, which
          // refuses the same call at once.
          refusalBeforeExit = admission(session.native, undefined);
          sameCallLaterError = await op.backend
            .getNode(gateGraph.id, "Note", "after-savepoint-fail")
            .catch((error: unknown) => error);
        } finally {
          exitCall(op);
        }
      })
      .catch((error: unknown) => {
        commitOutcome = error;
      });

    expect(caughtBatchError).toBe(savepointOpenError);
    expect(refusalBeforeExit).toBeInstanceOf(TransactionDoomedError);
    expect((refusalBeforeExit as TransactionDoomedError).cause).toBe(
      savepointOpenError,
    );
    expect(sameCallLaterError).toMatchObject({ code: "TRANSACTION_DOOMED" });
    expect(commitOutcome).toMatchObject({ code: "TRANSACTION_DOOMED" });
  });
});

describe("custom command port unsupported/rejected side-effect isolation", () => {
  it("rolls back an unadvertised write from a custom command port answering unsupported", async () => {
    const link = defineEdge("link", { schema: z.object({}) });
    const edgeGraph = defineGraph({
      id: "transaction_gate_custom_cmd_tests",
      nodes: { Note: { type: Note } },
      edges: {
        link: { type: link, from: [Note], to: [Note], cardinality: "one" },
      },
    });
    const root = createTestBackend();
    let armed = false;
    let sideEffects = 0;
    const decoratedRoot = deriveBackend(root, {
      transaction(callback, options) {
        return root.transaction((raw) => {
          const baseCommands = raw.commands;
          return callback(
            deriveBackend(raw, {
              commands: {
                session: baseCommands.session,
                async execute(command, context) {
                  if (!armed || command.kind !== "edge.create") {
                    return baseCommands.execute(command, context);
                  }
                  await raw.insertNode({
                    graphId: edgeGraph.id,
                    kind: "Note",
                    id: "side-unsupported-row",
                    props: { text: "leaked" },
                  });
                  sideEffects += 1;
                  return {
                    outcome: "unsupported",
                    entity: "edge",
                    dimensions: ["cardinalityClaim"],
                  };
                },
              },
            }),
          );
        }, options);
      },
    });
    const [store] = await createStoreWithSchema(edgeGraph, decoratedRoot);
    const nodeA = await store.nodes.Note.create({ text: "a" }, { id: "a" });
    const nodeB = await store.nodes.Note.create({ text: "b" }, { id: "b" });

    await store.transaction(async (tx) => {
      armed = true;
      try {
        await tx.edges.link.create(nodeA, nodeB, {}, { id: "e1" });
      } finally {
        armed = false;
      }
    });

    expect(sideEffects).toBeGreaterThanOrEqual(1);
    const rows = await store.nodes.Note.find();
    expect(
      rows
        .map((row) => row.id)
        .toSorted((left, right) => left.localeCompare(right)),
    ).toEqual(["a", "b"]);
    expect(await store.edges.link.find()).toHaveLength(1);
  });

  it("dooms a savepointless transaction when a custom command port writes and answers unsupported before a refusal", async () => {
    const root = createTestBackend();
    await createStoreWithSchema(gateGraph, root);

    let sideEffects = 0;
    let commitOutcome: unknown = "committed";

    await root
      .transaction(async (raw) => {
        const decorated = deriveBackend(raw, {
          commands: {
            session: raw.commands.session,
            async execute() {
              await raw.insertNode({
                graphId: gateGraph.id,
                kind: "Note",
                id: "side-savepointless-row",
                props: { text: "leaked" },
              });
              sideEffects += 1;
              return {
                outcome: "unsupported",
                entity: "node",
                dimensions: ["claims"],
              };
            },
          },
        });
        registerSavepointlessSession(decorated);

        const session = openTransactionSession(decorated);
        const op = enterCall(enterOperation(session));
        try {
          await executeAuthoritativeGraphCommand(op.backend.commands, {
            kind: "node.create",
            plan: {
              entity: "node",
              params: {
                graphId: gateGraph.id,
                kind: "Note",
                id: "target-row",
                props: { text: "x" },
              },
              idGenerated: false,
              mode: { kind: "ordinary" },
              claims: [],
              projections: [],
            },
          });
          failWriteCall(op, new Error("fallback refused"));
        } finally {
          exitCall(op);
        }
      })
      .catch((error: unknown) => {
        commitOutcome = error;
      });

    expect(sideEffects).toBe(1);
    expect(commitOutcome).toMatchObject({ code: "TRANSACTION_DOOMED" });
    expect(
      await root.getNode(gateGraph.id, "Note", "side-savepointless-row"),
    ).toBeUndefined();
  });
});

describe("doomed transaction cause preserves translated Store error", () => {
  it("reports the translated ValidationError as TransactionDoomedError.cause instead of pre-translation DatabaseOperationError", async () => {
    const root = createTestBackend();
    await createStoreWithSchema(gateGraph, root);

    const pgDuplicate = Object.assign(new Error("duplicate key value"), {
      code: "23505",
    });
    const rawDatabaseError = new DatabaseOperationError(
      "Insert node failed: duplicate key",
      { operation: "insert", entity: "node", reason: "duplicate_key" },
      { cause: pgDuplicate },
    );
    const translatedError = new ValidationError(
      'Node "Note/dup" already exists',
      {
        entityType: "node",
        kind: "Note",
        id: "dup",
        issues: [{ path: "id", message: "already exists" }],
      },
      { cause: rawDatabaseError },
    );

    let laterCallError: unknown;
    let commitOutcome: unknown = "committed";

    await root
      .transaction(async (raw) => {
        const decorated = deriveBackend(raw, {
          insertNode() {
            return Promise.reject(rawDatabaseError);
          },
        });
        const session = openTransactionSession(decorated);
        const op = enterCall(enterOperation(session));
        try {
          await op.backend
            .insertNode({
              graphId: gateGraph.id,
              kind: "Note",
              id: "dup",
              props: { text: "x" },
            })
            .catch(() => {
              // Simulate Store boundary translating DatabaseOperationError -> ValidationError.
              failWriteCall(op, translatedError);
            });
        } finally {
          exitCall(op);
        }

        let followUp: ReturnType<typeof enterOperation> | undefined;
        try {
          followUp = enterCall(enterOperation(session));
          laterCallError = await followUp.backend
            .getNode(gateGraph.id, "Note", "dup")
            .catch((error: unknown) => error);
        } catch (error) {
          laterCallError = error;
        } finally {
          if (followUp !== undefined) exitCall(followUp);
        }
      })
      .catch((error: unknown) => {
        commitOutcome = error;
      });

    expect(laterCallError).toMatchObject({
      code: "TRANSACTION_DOOMED",
      cause: translatedError,
    });
    expect(commitOutcome).toMatchObject({
      code: "TRANSACTION_DOOMED",
      cause: translatedError,
    });
  });
});
