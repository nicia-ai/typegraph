import { describe, expect, it } from "vitest";
import { z } from "zod";

import { createStoreWithSchema, defineGraph, defineNode } from "../src";
import { deriveBackend } from "../src/backend/derive-backend";
import { resolveNativeTransactionHandle } from "../src/backend/native-transaction-handle";
import {
  TransactionCallRefusedError,
  TransactionClosedError,
} from "../src/errors";
import { runTargetRead } from "../src/store/call-runner";
import { scopeBackendExecution } from "../src/store/execution-lifetime";
import { resolveNativeTransactionState } from "../src/store/native-transaction-state";
import {
  closeOperationUnit,
  createOperationLayer,
  enterCall,
  enterOperation,
  enterTargetOperation,
  exitCall,
  openBoundTransactionSession,
  openOperationUnit,
  runOperationUnit,
  type StatementBackend,
} from "../src/store/operation-scope";
import { createTestBackend } from "./test-utils";

const Item = defineNode("Item", { schema: z.object({ value: z.string() }) });
const graph = defineGraph({
  id: "layer_owner",
  nodes: { Item: { type: Item } },
  edges: {},
});

describe("operation layers", () => {
  it("guards detached reads without touching unrelated custom accessors", async () => {
    const root = createTestBackend();
    const [store] = await createStoreWithSchema(graph, root);
    const { id } = await store.nodes.Item.create({ value: "probe" });
    await root.transaction(async (raw) => {
      const executeStatement = raw.executeStatement;
      if (executeStatement === undefined) {
        throw new Error("Expected the SQLite transaction statement member");
      }
      let armed = false;
      let accessorReads = 0;
      let dispatchedReads = 0;
      const custom = deriveBackend(raw, {
        get executeStatement() {
          if (armed) {
            accessorReads++;
            throw new Error("Unrelated executeStatement accessor ran");
          }
          return executeStatement;
        },
        getNode: (graphId, kind, nodeId) => {
          dispatchedReads++;
          return raw.getNode(graphId, kind, nodeId);
        },
      });
      const { session, binding: scoped } = await openBoundTransactionSession(
        custom,
        (owner, base) => {
          const scope = scopeBackendExecution(base, owner);
          return { statements: scope.backend, binding: scope };
        },
      );
      const capturedRead = scoped.backend.getNode;
      armed = true;

      await expect(
        runTargetRead(enterOperation(session), (target) =>
          target.getNode(graph.id, "Item", id),
        ),
      ).resolves.toMatchObject({ id, kind: "Item" });
      expect(dispatchedReads).toBe(1);
      scoped.seal();
      expect(() => scoped.backend.executeStatement).toThrow(
        TransactionClosedError,
      );
      expect(() => capturedRead(graph.id, "Item", id)).toThrow(
        TransactionClosedError,
      );
      expect(dispatchedReads).toBe(1);
      expect(accessorReads).toBe(0);
    });
    await root.close();
  });

  it.each(["uncounted", "counted"] as const)(
    "keeps the nested custom session's control and statements distinct when %s",
    async (mode) => {
      const root = createTestBackend();
      const [store] = await createStoreWithSchema(graph, root);
      const { id } = await store.nodes.Item.create({ value: "probe" });
      await root.transaction(async (raw) => {
        const dispatches: string[] = [];
        const custom = deriveBackend(raw, {
          getNode: (graphId, kind, nodeId) => {
            dispatches.push("custom");
            return raw.getNode(graphId, kind, nodeId);
          },
        });
        const { session: outer } = await openBoundTransactionSession(
          custom,
          (_owner, base) => ({
            statements: createOperationLayer(base, (target) =>
              deriveBackend(target, {
                getNode: (graphId, kind, nodeId) => {
                  dispatches.push("outer");
                  return target.getNode(graphId, kind, nodeId);
                },
              }),
            ),
            binding: undefined,
          }),
        );
        const outerStatements = enterOperation(outer).backend;
        const { session: inner } = await openBoundTransactionSession(
          outerStatements,
          (_owner, base) => ({
            statements: createOperationLayer(base, (target) =>
              deriveBackend(target, {
                getNode: (graphId, kind, nodeId) => {
                  dispatches.push("inner");
                  return target.getNode(graphId, kind, nodeId);
                },
              }),
            ),
            binding: undefined,
          }),
        );
        expect(resolveNativeTransactionHandle(raw)).toBeDefined();
        const native = resolveNativeTransactionState(raw);
        expect(outer.native).toBe(native);
        expect(inner.native).toBe(native);

        async function readAsSibling() {
          return runTargetRead(enterOperation(inner), (target) =>
            target.getNode(graph.id, "Item", id),
          );
        }
        const sibling = enterCall(enterOperation(outer));
        try {
          await runOperationUnit(sibling, async () => {
            await expect(readAsSibling()).rejects.toMatchObject({
              code: "TRANSACTION_CALL_REFUSED",
              details: { reason: "savepoint-open" },
            });
            expect(dispatches).toEqual([]);
          });
        } finally {
          exitCall(sibling);
        }

        const operation = enterOperation(inner);
        expect(operation.control).toBe(outerStatements);
        async function readViews(statements: StatementBackend): Promise<void> {
          expect(statements).not.toBe(operation.control);
          expect(resolveNativeTransactionState(statements)).toBe(native);
          expect(resolveNativeTransactionState(operation.control)).toBe(native);
          await expect(
            statements.getNode(graph.id, "Item", id),
          ).resolves.toMatchObject({ id, kind: "Item" });
          expect(dispatches).toEqual(["inner", "outer", "custom"]);
          dispatches.length = 0;
          await expect(
            operation.control.getNode(graph.id, "Item", id),
          ).resolves.toMatchObject({ id, kind: "Item" });
          expect(dispatches).toEqual(["outer", "custom"]);
        }

        if (mode === "counted") {
          await runTargetRead(operation, readViews);
        } else {
          await readViews(operation.backend);
        }
      });
      await root.close();
    },
  );

  it.each(["borrowed", "pending", "released"] as const)(
    "keeps the reader's effect on re-entry through a %s view",
    async (view) => {
      const root = createTestBackend();
      await createStoreWithSchema(graph, root);
      const failure = new Error("projection failed");
      let calls = 0;
      let readFailure: unknown;
      const result = await root
        .transaction(async (raw) => {
          const custom = deriveBackend(raw, {
            getNode: async (graphId, kind, id) => {
              await raw.insertNode({
                graphId,
                kind,
                id,
                props: { value: "probe" },
              });
              calls++;
              return raw.getNode(graphId, kind, id);
            },
          });
          const { session } = await openBoundTransactionSession(
            custom,
            (_owner, base) => ({
              statements: createOperationLayer(base, (target) =>
                deriveBackend(target, {
                  getNode: (graphId, kind, id) =>
                    target.getNode(graphId, kind, id),
                }),
              ),
              binding: undefined,
            }),
          );
          const first = enterOperation(session);
          if (view !== "borrowed") enterCall(first);
          if (view === "released") exitCall(first);
          try {
            await runTargetRead(
              enterTargetOperation(first.backend),
              async (target) => {
                await target.getNode(graph.id, "Item", "side");
                throw failure;
              },
            ).catch((error: unknown) => {
              readFailure = error;
            });
          } finally {
            exitCall(first);
          }
          return first.hasEffect;
        })
        .catch((error: unknown) => error);
      expect(calls).toBe(1);
      expect(readFailure).toBe(failure);
      expect(result).toMatchObject({
        code: "TRANSACTION_DOOMED",
        cause: failure,
      });
      expect(await root.getNode(graph.id, "Item", "side")).toBeUndefined();
      await root.close();
    },
  );

  it("counts a projection during reentry and releases it on failure", async () => {
    const root = createTestBackend();
    const failure = new Error("custom accessor failed");
    await root.transaction(async (raw) => {
      let armed = false;
      let refusal: unknown;
      const { session } = await openBoundTransactionSession(
        raw,
        (owner, base) => ({
          statements: createOperationLayer(base, (target) => {
            if (armed) {
              armed = false;
              const sibling = enterCall(enterOperation(owner));
              try {
                openOperationUnit(sibling);
                closeOperationUnit(sibling);
              } catch (error) {
                refusal = error;
              } finally {
                exitCall(sibling);
              }
              throw failure;
            }
            return deriveBackend(target, {});
          }),
          binding: undefined,
        }),
      );
      armed = true;
      expect(() => enterCall(enterOperation(session))).toThrow(failure);
      expect(refusal).toBeInstanceOf(TransactionCallRefusedError);
      expect(session.native.calls.inFlight).toBe(0);
      const next = enterCall(enterOperation(session));
      try {
        openOperationUnit(next);
        closeOperationUnit(next);
      } finally {
        exitCall(next);
      }
    });
    await root.close();
  });
});
