import { afterEach, describe, expect, it } from "vitest";

import { statementExecutionVerdict } from "../src/backend/capabilities/resolve";
import { deriveBackend } from "../src/backend/derive-backend";
import { createLocalPgliteBackend } from "../src/backend/postgres/pglite";
import {
  registerDriverSavepointScope,
  registerSavepointGuard,
  registerSavepointlessSession,
} from "../src/backend/session-savepoint";
import { createLocalSqliteBackend } from "../src/backend/sqlite/local";
import type { GraphBackend } from "../src/backend/types";
import {
  enterOperation,
  openTransactionSession,
} from "../src/store/operation-scope";
import {
  resolveWriteUnitRefusal,
  runWritesAsRollbackUnit,
} from "../src/store/operations/write-transaction";
import { requireDefined } from "../src/utils/presence";

const backends: GraphBackend[] = [];

function sqliteBackend(): Promise<GraphBackend> {
  return Promise.resolve(createLocalSqliteBackend().backend);
}

async function pgliteBackend(): Promise<GraphBackend> {
  const local = await createLocalPgliteBackend({ vector: false });
  return local.backend;
}

afterEach(async () => {
  await Promise.all(backends.splice(0).map((backend) => backend.close()));
});

describe.each([
  ["SQLite", sqliteBackend],
  ["PGlite", pgliteBackend],
])("write rollback unit on %s", (_name, makeBackend) => {
  it("sends control through the frame backend and preserves its guards", async () => {
    const backend = await makeBackend();
    backends.push(backend);
    const statementExecution = statementExecutionVerdict(backend);
    expect(statementExecution.supported).toBe(true);
    if (!statementExecution.supported) return;
    await backend.transaction(async (transaction) => {
      const receivers: object[] = [];
      const recording = deriveBackend(transaction, {
        executeStatement: async (statement) => {
          receivers.push(recording);
          return requireDefined(transaction.executeStatement)(statement);
        },
      });
      let driverScopeCalls = 0;
      let guardCalls = 0;
      registerDriverSavepointScope(recording, (scope) => {
        driverScopeCalls++;
        return scope();
      });
      registerSavepointGuard(recording, () => {
        guardCalls++;
        // eslint-disable-next-line unicorn/no-useless-undefined -- SavepointGuard requires an explicit absence of restoration work.
        return undefined;
      });
      const frame = enterOperation(openTransactionSession(recording));
      const context = { statementExecution };
      await expect(
        runWritesAsRollbackUnit(
          context,
          frame,
          "existing",
          "o1_rollback_unit",
          () => Promise.resolve(7),
          (state) => {
            throw new Error(state);
          },
        ),
      ).resolves.toBe(7);
      expect(receivers).toEqual([recording, recording]);
      expect(driverScopeCalls).toBe(1);
      expect(guardCalls).toBe(1);
      const rolledBackNode = {
        graphId: "o1_rollback",
        kind: "Person",
        id: "duplicate",
        props: { name: "First write" },
      };
      await expect(
        runWritesAsRollbackUnit(
          context,
          frame,
          "existing",
          "o1_failing_statement",
          async () => {
            await recording.insertNode(rolledBackNode);
            await recording.insertNode(rolledBackNode);
          },
          (state) => {
            throw new Error(state);
          },
        ),
      ).rejects.toThrow("a row with this identity already exists");
      expect(
        await recording.getNode(
          rolledBackNode.graphId,
          rolledBackNode.kind,
          rolledBackNode.id,
        ),
      ).toBeUndefined();
      expect(receivers.slice(2)).toEqual([recording, recording, recording]);
      expect(driverScopeCalls).toBe(2);
      expect(guardCalls).toBe(2);
      registerSavepointlessSession(recording);
      expect(resolveWriteUnitRefusal(context, frame)).toBe(
        "transaction-without-savepoints",
      );
      await expect(
        runWritesAsRollbackUnit(
          context,
          frame,
          "existing",
          "o1_savepointless_unit",
          () => Promise.resolve(9),
          (state) => {
            throw new Error(state);
          },
        ),
      ).rejects.toThrow("transaction-without-savepoints");
      expect(receivers).toHaveLength(5);
    });
  });
});
