import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";

import { defineGraph, defineNode } from "../src";
import {
  statementExecutionVerdict,
  uniqueSidecarBatchVerdict,
} from "../src/backend/capabilities/resolve";
import {
  deriveBackend,
  projectBackendWithout,
} from "../src/backend/derive-backend";
import { createLocalPgliteBackend } from "../src/backend/postgres/pglite";
import {
  registerDriverSavepointScope,
  registerSavepointGuard,
  registerSavepointlessSession,
} from "../src/backend/session-savepoint";
import { createLocalSqliteBackend } from "../src/backend/sqlite/local";
import type { GraphBackend } from "../src/backend/types";
import { ConfigurationError } from "../src/errors";
import { sql } from "../src/query/sql-fragment";
import { asCompiledSelectSql } from "../src/query/sql-intent";
import { buildKindRegistry } from "../src/registry";
import {
  enterOperation,
  openTransactionSession,
} from "../src/store/operation-scope";
import { refuseNodeSetUpdateTarget } from "../src/store/operations/node-write-pipeline";
import {
  resolveWriteUnitRefusal,
  runWritesAsRollbackUnit,
} from "../src/store/operations/write-transaction";
import { requireDefined } from "../src/utils/presence";

const Person = defineNode("Person", { schema: z.object({ name: z.string() }) });
const graph = defineGraph({
  id: "write_session_operation",
  nodes: { Person: { type: Person } },
  edges: {},
});
const registry = buildKindRegistry(graph);
const work = {
  kind: "Person",
  schema: Person.schema,
  uniqueConstraints: [],
  patch: { name: "new" },
  unsetProperties: [],
  candidateIds: asCompiledSelectSql(
    sql`SELECT id FROM typegraph_nodes WHERE 1 = 0`,
  ),
  candidateIdColumn: "id",
  operation: "updateWhere",
} as const;

const backends: GraphBackend[] = [];

function expectRefusal(run: () => unknown, code: string): void {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigurationError);
    expect(error).toMatchObject({ details: { code, kind: "Person" } });
    return;
  }
  throw new Error(`Expected ${code}`);
}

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
  it("refuses missing set-update members before dispatch", async () => {
    const backend = await makeBackend();
    backends.push(backend);
    const context = {
      graph,
      graphId: graph.id,
      registry,
      uniqueSidecarBatch: uniqueSidecarBatchVerdict(backend),
    };
    const noSetUpdate = projectBackendWithout(backend, ["updateNodeSet"]);
    expectRefusal(
      () => refuseNodeSetUpdateTarget(context, work, noSetUpdate),
      "SET_UPDATE_UNSUPPORTED",
    );
    const noCompareAndSet = projectBackendWithout(backend, [
      "compareAndSetNode",
    ]);
    expectRefusal(
      () =>
        refuseNodeSetUpdateTarget(
          context,
          { ...work, operation: "compareAndSet", expected: {} },
          noCompareAndSet,
        ),
      "COMPARE_AND_SET_UNSUPPORTED",
    );
  });

  it("applies the bind budget only to a bundled set-update member", async () => {
    const backend = await makeBackend();
    backends.push(backend);
    const context = {
      graph,
      graphId: graph.id,
      registry,
      uniqueSidecarBatch: uniqueSidecarBatchVerdict(backend),
    };
    const budgeted = deriveBackend(backend, {
      capabilities: { ...backend.capabilities, maxBindParameters: 1 },
    });
    expectRefusal(
      () => refuseNodeSetUpdateTarget(context, work, budgeted),
      "SET_UPDATE_BIND_BUDGET_EXCEEDED",
    );
    const custom = deriveBackend(budgeted, {
      updateNodeSet: () => Promise.resolve({ affectedCount: 0, rows: [] }),
    });
    const execute = refuseNodeSetUpdateTarget(context, work, custom);
    await expect(execute()).resolves.toEqual({ affectedCount: 0, rows: [] });
  });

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
