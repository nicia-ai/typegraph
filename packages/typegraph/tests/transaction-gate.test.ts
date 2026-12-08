import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  createStoreWithSchema,
  defineGraph,
  defineNode,
  UniquenessError,
} from "../src";
import { deriveBackend } from "../src/backend/derive-backend";
import { markProvenZeroRowRejection } from "../src/backend/native-transaction-handle";
import {
  classifySubObjectMember,
  doesStatementOutcomeCountAsEffect,
} from "../src/backend/transaction-gate";
import { DatabaseOperationError } from "../src/errors";
import {
  enterOperation,
  openTransactionSession,
} from "../src/store/operation-scope";
import { requireDefined } from "../src/utils/presence";
import { createTestBackend } from "./test-utils";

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
