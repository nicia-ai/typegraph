import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { defineEdge, defineGraph, defineNode, searchable } from "../src";
import {
  claimsVerdict,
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
import type {
  ClaimEdgeCardinalityParams,
  EdgeCreateCommandResult,
  GraphBackend,
  NodeCreateCommandResult,
  TransactionBackend,
  UpdateNodeSetResult,
} from "../src/backend/types";
import { ConfigurationError } from "../src/errors";
import { sql } from "../src/query/sql-fragment";
import { asCompiledSelectSql } from "../src/query/sql-intent";
import { buildKindRegistry } from "../src/registry";
import { createStore, createStoreWithSchema } from "../src/store";
import {
  claimEdgeCardinalities,
  resolveEdgeCardinalityClaimMode,
} from "../src/store/claims/edge-claims";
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
const one = defineEdge("one", { schema: z.object({}) });
const claimGraph = defineGraph({
  id: "write_session_claim_fallback",
  nodes: { Person: { type: Person } },
  edges: {
    one: { type: one, from: [Person], to: [Person], cardinality: "one" },
  },
});
const Article = defineNode("Article", {
  schema: z.object({ title: searchable(), slug: z.string() }),
});
const related = defineEdge("related", { schema: z.object({}) });
const sessionGraph = defineGraph({
  id: "write_session_frame_operation",
  nodes: {
    Article: {
      type: Article,
      unique: [
        {
          name: "unique_slug",
          fields: ["slug"],
          scope: "kind",
          collation: "binary",
        },
      ],
    },
  },
  edges: {
    related: {
      type: related,
      from: [Article],
      to: [Article],
      cardinality: "one",
    },
  },
});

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

function firstSetUpdate(): Promise<UpdateNodeSetResult> {
  return Promise.resolve({ affectedCount: 1, rows: [] });
}

function secondSetUpdate(): Promise<UpdateNodeSetResult> {
  return Promise.resolve({ affectedCount: 2, rows: [] });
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
  it("routes session writes through the frame operation's transaction backend", async () => {
    const backend = await makeBackend();
    backends.push(backend);
    const recorded: { member: string; receiver: unknown }[] = [];
    const txBackends: unknown[] = [];

    function recordingMembers(base: GraphBackend | TransactionBackend) {
      return {
        insertNode(
          this: unknown,
          ...args: Parameters<GraphBackend["insertNode"]>
        ) {
          recorded.push({ member: "insertNode", receiver: this });
          return base.insertNode(...args);
        },
        upsertFulltext(
          this: unknown,
          ...args: Parameters<NonNullable<GraphBackend["upsertFulltext"]>>
        ) {
          recorded.push({ member: "upsertFulltext", receiver: this });
          return requireDefined(base.upsertFulltext)(...args);
        },
        insertUnique(
          this: unknown,
          ...args: Parameters<GraphBackend["insertUnique"]>
        ) {
          recorded.push({ member: "insertUnique", receiver: this });
          return base.insertUnique(...args);
        },
        claimEdgeCardinality(
          this: unknown,
          ...args: Parameters<NonNullable<GraphBackend["claimEdgeCardinality"]>>
        ) {
          recorded.push({ member: "claimEdgeCardinality", receiver: this });
          return requireDefined(base.claimEdgeCardinality)(...args);
        },
        ...(base.claimEdgeCardinalityGuarded === undefined ?
          {}
        : {
            claimEdgeCardinalityGuarded(
              this: unknown,
              ...args: Parameters<
                NonNullable<GraphBackend["claimEdgeCardinalityGuarded"]>
              >
            ) {
              recorded.push({
                member: "claimEdgeCardinalityGuarded",
                receiver: this,
              });
              return requireDefined(base.claimEdgeCardinalityGuarded)(...args);
            },
          }),
        commands: {
          session: base.commands.session,
          execute(
            command: Parameters<GraphBackend["commands"]["execute"]>[0],
            context: Parameters<GraphBackend["commands"]["execute"]>[1],
          ) {
            if (command.kind === "node.create") {
              return Promise.resolve({
                outcome: "unsupported",
                entity: "node",
                dimensions: ["projections"],
              } satisfies NodeCreateCommandResult);
            }
            if (command.kind === "edge.create") {
              return Promise.resolve({
                outcome: "unsupported",
                entity: "edge",
                dimensions: ["cardinalityClaim"],
              } satisfies EdgeCreateCommandResult);
            }
            return base.commands.execute(command, context);
          },
        },
      };
    }

    const recordingRoot = deriveBackend(backend, {
      ...recordingMembers(backend),
      transaction: (run, options) =>
        backend.transaction(async (transaction) => {
          const recordingTx = deriveBackend(
            transaction,
            recordingMembers(transaction),
          );
          txBackends.push(recordingTx);
          return run(recordingTx);
        }, options),
    });

    const [store] = await createStoreWithSchema(sessionGraph, recordingRoot);
    recorded.length = 0;
    txBackends.length = 0;
    await store.transaction(async (tx) => {
      const first = await tx.nodes.Article.create({
        title: "hello world",
        slug: "slug-1",
      });
      const second = await tx.nodes.Article.create({
        title: "second doc",
        slug: "slug-2",
      });
      await tx.edges.related.create(first, second, {});
    });

    expect(txBackends).toHaveLength(1);
    const txBackend = txBackends[0];
    const members = new Set(recorded.map((entry) => entry.member));
    expect(members.has("insertNode")).toBe(true);
    expect(members.has("upsertFulltext")).toBe(true);
    expect(members.has("insertUnique")).toBe(true);
    expect(
      members.has("claimEdgeCardinalityGuarded") ||
        members.has("claimEdgeCardinality"),
    ).toBe(true);
    for (const entry of recorded) {
      expect(entry.receiver).toBe(txBackend);
      expect(entry.receiver).not.toBe(recordingRoot);
    }

    recorded.length = 0;
    txBackends.length = 0;
    const standalone = await store.nodes.Article.create({
      title: "standalone doc",
      slug: "slug-3",
    });
    expect(txBackends).toHaveLength(1);
    const standaloneTx = txBackends[0];
    const standaloneMembers = new Set(recorded.map((entry) => entry.member));
    expect(standaloneMembers.has("insertNode")).toBe(true);
    expect(standaloneMembers.has("upsertFulltext")).toBe(true);
    expect(standaloneMembers.has("insertUnique")).toBe(true);
    for (const entry of recorded) {
      expect(entry.receiver).toBe(standaloneTx);
      expect(entry.receiver).not.toBe(recordingRoot);
    }
    expect(standalone.slug).toBe("slug-3");
  });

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

  it("reads the set-update member again when the deferred call executes", async () => {
    const backend = await makeBackend();
    backends.push(backend);
    const context = {
      graph,
      graphId: graph.id,
      registry,
      uniqueSidecarBatch: uniqueSidecarBatchVerdict(backend),
    };
    let currentMember: GraphBackend["updateNodeSet"] = firstSetUpdate;
    const dynamic = new Proxy(backend, {
      get(target, property, receiver) {
        if (property === "updateNodeSet") return currentMember;
        const forwarded: unknown = Reflect.get(target, property, receiver);
        return forwarded;
      },
    });
    const execute = refuseNodeSetUpdateTarget(context, work, dynamic);
    currentMember = secondSetUpdate;
    await expect(execute()).resolves.toEqual({ affectedCount: 2, rows: [] });
    currentMember = undefined;
    expect(() => execute()).toThrow(ConfigurationError);
    expect(() => execute()).toThrow(
      'The backend has no "updateNodeSet" member to dispatch to.',
    );
  });

  it("chooses the guarded claim only when its statement is present", async () => {
    const backend = await makeBackend();
    backends.push(backend);
    const verdict = claimsVerdict(backend);
    const guardedCalls: string[] = [];
    const ordinaryCalls: string[] = [];
    const claim = {
      direction: "source",
      cardinality: "one",
      graphId: graph.id,
      edgeKind: "knows",
      edgeId: "edge-one",
      fromKind: "Person",
      fromId: "from",
      toKind: "Person",
      toId: "to",
    } as const;
    const recording = deriveBackend(backend, {
      claimEdgeCardinalityGuarded: (params) => {
        guardedCalls.push(params.edgeId);
        return Promise.resolve({ status: "claimed" });
      },
    });
    expect(resolveEdgeCardinalityClaimMode(recording, verdict).kind).toBe(
      "guarded",
    );
    await claimEdgeCardinalities(recording, verdict, [claim]);
    expect(guardedCalls).toEqual(["edge-one"]);

    const projected = projectBackendWithout(backend, [
      "claimEdgeCardinalityGuarded",
    ]);
    const fallback = deriveBackend(projected, {
      claimEdgeCardinality: (params) => {
        ordinaryCalls.push(params.edgeId);
        return Promise.resolve({ status: "claimed" });
      },
    });
    expect(resolveEdgeCardinalityClaimMode(fallback, verdict).kind).toBe(
      "probeThenClaim",
    );
    await claimEdgeCardinalities(fallback, verdict, [claim]);
    expect(ordinaryCalls).toEqual(["edge-one"]);
  });

  it("probes once then claims once when the guarded statement is projected away", async () => {
    const backend = await makeBackend();
    backends.push(backend);
    const seed = createStore(claimGraph, backend);
    const from = await seed.nodes.Person.create({ name: "from" });
    const to = await seed.nodes.Person.create({ name: "to" });
    const probes: string[] = [];
    const claims: string[] = [];
    const events: string[] = [];
    const projected = deriveBackend(backend, {
      transaction: (run, options) =>
        backend.transaction(async (transaction) => {
          const target = projectBackendWithout(transaction, [
            "claimEdgeCardinalityGuarded",
          ]);
          return run(
            deriveBackend(target, {
              countEdgesAtEndpoint: async (params) => {
                probes.push(params.edgeKind);
                events.push("probe");
                return requireDefined(transaction.countEdgesAtEndpoint)(params);
              },
              claimEdgeCardinality: async (params) => {
                claims.push(params.edgeId);
                events.push("claim");
                return requireDefined(transaction.claimEdgeCardinality)(params);
              },
            }),
          );
        }, options),
    });
    const store = createStore(claimGraph, projected);
    const created = await store.edges.one.create(from, to, {});
    expect(probes).toEqual(["one"]);
    expect(claims).toEqual([created.id]);
    expect(events).toEqual(["probe", "claim"]);
  });

  it("claims once without a probe when the guarded statement is present", async () => {
    const backend = await makeBackend();
    backends.push(backend);
    const seed = createStore(claimGraph, backend);
    const from = await seed.nodes.Person.create({ name: "from" });
    const to = await seed.nodes.Person.create({ name: "to" });
    const probes: string[] = [];
    const guardedClaims: string[] = [];
    let guardedMemberReads = 0;
    const recording = deriveBackend(backend, {
      transaction: (run, options) =>
        backend.transaction(
          async (transaction) =>
            run(
              deriveBackend(transaction, {
                countEdgesAtEndpoint: async (params) => {
                  probes.push(params.edgeKind);
                  return requireDefined(transaction.countEdgesAtEndpoint)(
                    params,
                  );
                },
                get claimEdgeCardinalityGuarded(): NonNullable<
                  GraphBackend["claimEdgeCardinalityGuarded"]
                > {
                  guardedMemberReads++;
                  return async function guardedClaim(
                    params: ClaimEdgeCardinalityParams,
                  ) {
                    guardedClaims.push(params.edgeId);
                    return requireDefined(
                      transaction.claimEdgeCardinalityGuarded,
                    )(params);
                  };
                },
                commands: {
                  session: transaction.commands.session,
                  execute(command, context) {
                    if (
                      command.kind === "edge.create" &&
                      (command.plan.cardinalityClaims ?? []).length > 0
                    ) {
                      return Promise.resolve({
                        outcome: "unsupported",
                        entity: "edge",
                        dimensions: ["cardinalityClaim"],
                      } satisfies EdgeCreateCommandResult);
                    }
                    return transaction.commands.execute(command, context);
                  },
                },
              }),
            ),
          options,
        ),
    });
    const store = createStore(claimGraph, recording);
    const created = await store.edges.one.create(from, to, {});
    expect(probes).toEqual([]);
    expect(guardedClaims).toEqual([created.id]);
    expect(guardedMemberReads).toBe(1);
  });

  it("sends control through the frame backend and preserves its guards", async () => {
    const backend = await makeBackend();
    backends.push(backend);
    const statementExecution = statementExecutionVerdict(backend);
    expect(statementExecution.supported).toBe(true);
    if (!statementExecution.supported) return;
    await backend.transaction(async (transaction) => {
      const receivers: unknown[] = [];
      const recording = deriveBackend(transaction, {
        async executeStatement(statement) {
          receivers.push(this);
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
      const gatewayExecution = vi.spyOn(frame.backend, "executeStatement");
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
      expect(receivers).toHaveLength(2);
      for (const receiver of receivers) expect(receiver).toBe(recording);
      expect(gatewayExecution).toHaveBeenCalledTimes(2);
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
      expect(receivers).toHaveLength(5);
      for (const receiver of receivers) expect(receiver).toBe(recording);
      expect(gatewayExecution).toHaveBeenCalledTimes(5);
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
