/**
 * The dispatch facades as call sites use them before the kernel lands: each
 * runs over today's call layer, and these cases pin what a converted site
 * relies on. `dispatch` reaches the member of the backend the source's
 * statements go through, on its bag for a bag key and with that backend as a
 * session-taking port's session; `hasStatement` is a callable-value test that
 * no override changes; `withOverrides` puts a table in front of the base and
 * `unoverlaid` takes every table away; `installSessionCaptureOverrides`
 * reaches operations entered after it and refuses a non-capture key;
 * `runQueryExecution` releases its execution whether `run` returns or throws;
 * `presentFenceEvidence` decides from the coordination's binding and its one
 * owner of each fence question.
 */
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";

import { defineGraph, defineNode, type GraphBackend } from "../src";
import type { EngineRevision } from "../src/backend/capabilities/lineage";
import {
  mintGraphCommandCoordination,
  presentFenceEvidence,
} from "../src/backend/command-contract";
import {
  deriveBackend,
  projectBackend,
  projectBackendWithout,
} from "../src/backend/derive-backend";
import type {
  CaptureOverrideTable,
  FenceQuestion,
} from "../src/backend/kernel/api";
import { createLocalSqliteBackend } from "../src/backend/sqlite/local";
import {
  dispatch,
  hasStatement,
  type Operation,
  operationFacts,
  unoverlaid,
  withOverrides,
} from "../src/backend/statements";
import type {
  GraphCommandPort,
  GraphWriteFenceAcquisition,
  ReleaseUniquesByOwnerParams,
} from "../src/backend/types";
import { CompilerInvariantError, ConfigurationError } from "../src/errors";
import {
  runQueryExecution,
  withQueryOperationSource,
} from "../src/query/builder/query-operation";
import {
  enterOperation,
  enterReadCall,
  exitReadCall,
  installSessionCaptureOverrides,
  openTransactionSession,
  sessionSurface,
  statementHandle,
} from "../src/store/operation-scope";
import { withRootRead, withRootWrite } from "../src/store/statements";
import { createInitializedStore } from "./test-utils";

const Tag = defineNode("Tag", { schema: z.object({ name: z.string() }) });
const graph = defineGraph({
  id: "statement_facades",
  nodes: { Tag: { type: Tag } },
  edges: {},
});

const backends: GraphBackend[] = [];
afterEach(async () => {
  await Promise.all(backends.splice(0).map((backend) => backend.close()));
});

function sqliteBackend(): GraphBackend {
  const { backend } = createLocalSqliteBackend();
  backends.push(backend);
  return backend;
}

const BASE_REVISION = "base" as EngineRevision;
const SCHEMA_WRITE_KEYS = [
  "tableExists",
  "executeSchemaDdl",
  "deleteSchemaVectorSlotContribution",
] as const;
const PLAIN_SCOPE_KEYS = [
  "dialect",
  "capabilities",
  "tableNames",
  "fulltextStrategy",
  "vectorStrategy",
  "fenceSql",
  "compileSql",
  "getNode",
] as const;

const RELEASE_NOTHING: ReleaseUniquesByOwnerParams = {
  graphId: graph.id,
  concreteKind: "Tag",
  nodeId: "absent",
  constraintNames: [],
  keep: [],
};

function tracedConfig(backend: GraphBackend) {
  const events: string[] = [];
  const config = withQueryOperationSource(
    { backend },
    {
      enter: () => {
        events.push("enter");
        return { backend, read: enterReadCall(backend) };
      },
      exit: (read) => {
        exitReadCall(read);
        events.push("exit");
      },
    },
  );
  return { config, events };
}

function commandPort(): GraphCommandPort {
  return {
    session: "transaction",
    execute: () => Promise.reject(new Error("not executed")),
  };
}

describe("dispatch and hasStatement", () => {
  it("dispatch on a root operation reaches the Store's backend", async () => {
    const store = await createInitializedStore(graph, sqliteBackend());
    const schema = await withRootRead(store, (operation) =>
      dispatch(operation, "getActiveSchema", graph.id),
    );
    expect(schema?.graph_id).toBe(graph.id);
    const version = await withRootWrite(store, (operation) =>
      dispatch(operation, "getSchemaVersion", graph.id, schema?.version ?? 0),
    );
    expect(version?.version).toBe(schema?.version);
  });

  it("hasStatement is the backend's own callable-value test, bag members included", () => {
    const backend = sqliteBackend();
    expect({
      getNode: hasStatement(backend, "getNode"),
      insertNodeIfAbsent: hasStatement(backend, "insertNodeIfAbsent"),
      tablesExist: hasStatement(backend, "catalog.tablesExist"),
      lineage: hasStatement(backend, "lineage.revision"),
    }).toEqual({
      getNode: true,
      insertNodeIfAbsent: typeof backend.insertNodeIfAbsent === "function",
      tablesExist: typeof backend.catalog?.tablesExist === "function",
      lineage: typeof backend.lineage?.revision === "function",
    });
  });

  it("dispatch refuses a member that is not a function before anything runs", async () => {
    const backend = sqliteBackend();
    const withoutMember = projectBackendWithout(backend, [
      "insertNodeIfAbsent",
    ]);
    expect(hasStatement(withoutMember, "insertNodeIfAbsent")).toBe(false);
    const refusal = await Promise.resolve()
      .then(() =>
        dispatch(withoutMember, "insertNodeIfAbsent", {
          graphId: graph.id,
          kind: "Tag",
          id: "a",
          props: {},
        }),
      )
      .catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(ConfigurationError);
    expect((refusal as ConfigurationError).details).toEqual({
      code: "MEMBER_ABSENT",
      key: "insertNodeIfAbsent",
    });
  });

  it("schema-write statement presence follows the backend object's members", async () => {
    const backend = sqliteBackend();
    await backend.transaction((transaction) => {
      const plainScope = projectBackend(transaction, PLAIN_SCOPE_KEYS);
      for (const key of SCHEMA_WRITE_KEYS) {
        expect(hasStatement(plainScope, key)).toBe(false);
      }
      return Promise.resolve();
    });

    const schemaWriteTransaction = backend.schemaWriteTransaction;
    if (schemaWriteTransaction === undefined) {
      throw new Error("SQLite backend has no schema-write transaction");
    }
    await schemaWriteTransaction(graph.id, (transaction) => {
      for (const key of SCHEMA_WRITE_KEYS) {
        expect(hasStatement(transaction, key)).toBe(true);
      }
      return Promise.resolve();
    });
  });

  it("dispatch refuses absent schema-write statements with MEMBER_ABSENT", async () => {
    const backend = sqliteBackend();
    await backend.transaction(async (transaction) => {
      const plainScope = projectBackend(transaction, PLAIN_SCOPE_KEYS);
      const refusals = await Promise.all([
        Promise.resolve()
          .then(() => dispatch(plainScope, "tableExists", "missing"))
          .catch((error: unknown) => error),
        Promise.resolve()
          .then(() =>
            dispatch(
              plainScope,
              "executeSchemaDdl",
              "CREATE TABLE missing (id TEXT)",
            ),
          )
          .catch((error: unknown) => error),
        Promise.resolve()
          .then(() =>
            dispatch(plainScope, "deleteSchemaVectorSlotContribution", {
              graphId: graph.id,
              nodeKind: "Tag",
              fieldPath: "missing",
              dimensions: 1,
              metric: "cosine",
              indexType: "none",
            }),
          )
          .catch((error: unknown) => error),
      ]);
      for (const [index, refusal] of refusals.entries()) {
        expect(refusal).toBeInstanceOf(ConfigurationError);
        expect((refusal as ConfigurationError).details).toEqual({
          code: "MEMBER_ABSENT",
          key: SCHEMA_WRITE_KEYS[index],
        });
      }
    });
  });

  it("a session-taking port receives the backend it is dispatched through as its session", async () => {
    const sessions: unknown[] = [];
    const backend = sqliteBackend();
    const withLineage = deriveBackend(backend, {
      lineage: {
        revision: (session) => {
          sessions.push(session);
          return Promise.resolve(BASE_REVISION);
        },
        changesSince: () => Promise.resolve({ kind: "unsupported" } as never),
      },
    });
    expect(await dispatch(withLineage, "lineage.revision")).toBe(BASE_REVISION);
    expect(sessions).toEqual([withLineage]);
  });
});

describe("withOverrides and unoverlaid", () => {
  it("a table runs in front of the base, reaches it through next, and unoverlaid drops it", async () => {
    const backend = sqliteBackend();
    const store = await createInitializedStore(graph, backend);
    const calls: string[] = [];
    await backend.transaction(async (transaction) => {
      const operation = enterOperation(openTransactionSession(transaction));
      const overlaid = withOverrides(
        operation,
        {
          getActiveSchema: async (next, graphId) => {
            calls.push(`override:${graphId}`);
            return next(graphId);
          },
        },
        "restate",
      );
      const viaOverride = await dispatch(overlaid, "getActiveSchema", graph.id);
      const viaBase = await dispatch(
        unoverlaid(overlaid),
        "getActiveSchema",
        graph.id,
      );
      expect(viaOverride?.version).toBe(viaBase?.version);
      expect(operationFacts(overlaid).capabilities.nodeUpdatePrecondition).toBe(
        operationFacts(operation).capabilities.nodeUpdatePrecondition,
      );
    });
    expect(calls).toEqual([`override:${graph.id}`]);
    expect(store.graphId).toBe(graph.id);
  });

  it("an override of a member the base lacks makes nothing present", async () => {
    const backend = sqliteBackend();
    const store = await createInitializedStore(
      graph,
      projectBackendWithout(backend, ["insertNodeIfAbsent"]) as GraphBackend,
    );
    await withRootRead(store, (operation: Operation) => {
      const overlaid = withOverrides(
        operation,
        { insertNodeIfAbsent: (next, params) => next(params) },
        "attenuate",
      );
      expect(hasStatement(overlaid, "insertNodeIfAbsent")).toBe(false);
      return Promise.resolve();
    });
  });

  it("a session-taking port override sees no session, and next hands it on", async () => {
    const sessions: unknown[] = [];
    const backend = sqliteBackend();
    const withLineage = deriveBackend(backend, {
      lineage: {
        revision: (session) => {
          sessions.push(session);
          return Promise.resolve(BASE_REVISION);
        },
        changesSince: () => Promise.resolve({ kind: "unsupported" } as never),
      },
    });
    const store = await createInitializedStore(graph, withLineage);
    const result = await withRootRead(store, async (operation) => {
      const overlaid = withOverrides(
        operation,
        {
          "lineage.revision": async (next, ...args) => {
            expect(args).toEqual([]);
            return `over:${await next()}` as EngineRevision;
          },
        },
        "restate",
      );
      const revision = await dispatch(overlaid, "lineage.revision");
      return { revision, handle: statementHandle(overlaid) };
    });
    expect(result.revision).toBe("over:base");
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).not.toBe(withLineage);
    expect(sessions[0]).toBe(result.handle);
  });
});

describe("installSessionCaptureOverrides", () => {
  it("refuses installation after handing out the session surface", async () => {
    const backend = sqliteBackend();
    await createInitializedStore(graph, backend);
    const captured: string[] = [];
    await backend.transaction(async (transaction) => {
      const session = openTransactionSession(transaction);
      sessionSurface(session);
      expect(() => {
        installSessionCaptureOverrides(session, {
          insertNode: async (next, params) => {
            captured.push(params.id);
            return next(params);
          },
        });
      }).toThrow(
        expect.objectContaining({
          details: { code: "SESSION_SURFACE_HANDED_OUT" },
        }),
      );
      const operation = enterOperation(session);
      await dispatch(operation, "insertNode", {
        graphId: graph.id,
        kind: "Tag",
        id: "after-handout",
        props: { name: "after" },
      });
    });
    expect(captured).toEqual([]);
  });

  it("reaches operations entered after it, not those entered before", async () => {
    const backend = sqliteBackend();
    await createInitializedStore(graph, backend);
    const captured: string[] = [];
    await backend.transaction(async (transaction) => {
      const session = openTransactionSession(transaction);
      const before = enterOperation(session);
      installSessionCaptureOverrides(session, {
        releaseUniquesByOwner: async (next, params) => {
          captured.push(params.nodeId);
          await next(params);
        },
      });
      const after = enterOperation(session);
      await dispatch(before, "releaseUniquesByOwner", RELEASE_NOTHING);
      await dispatch(after, "releaseUniquesByOwner", RELEASE_NOTHING);
      expect(operationFacts(after).capabilities.nodeUpdatePrecondition).toBe(
        backend.capabilities.nodeUpdatePrecondition,
      );
    });
    expect(captured).toEqual([RELEASE_NOTHING.nodeId]);
  });

  it("refuses a table carrying a non-capture key before installing anything", async () => {
    const backend = sqliteBackend();
    await backend.transaction(async (transaction) => {
      const session = openTransactionSession(transaction);
      const smuggled = {
        lockNodes: (next: () => Promise<void>) => next(),
      } as unknown as CaptureOverrideTable;
      expect(() => {
        installSessionCaptureOverrides(session, smuggled);
      }).toThrow(
        expect.objectContaining({
          details: { code: "CAPTURE_TABLE_KEY", key: "lockNodes" },
        }),
      );
      await Promise.resolve();
    });
  });
});

describe("runQueryExecution", () => {
  it("brackets run with the carried source and releases it once", async () => {
    const backend = sqliteBackend();
    const { config, events } = tracedConfig(backend);
    const result = await runQueryExecution(config, (source) => {
      events.push(source === backend ? "run" : "run:other");
      return Promise.resolve(1);
    });
    expect(result).toBe(1);
    expect(events).toEqual(["enter", "run", "exit"]);
  });

  it("releases the execution when run throws, and rethrows", async () => {
    const backend = sqliteBackend();
    const { config, events } = tracedConfig(backend);
    const failure = new Error("run failed");
    await expect(
      runQueryExecution(config, () => Promise.reject(failure)),
    ).rejects.toBe(failure);
    expect(events).toEqual(["enter", "exit"]);
  });

  it("runs on the fallback when the configuration names no backend, and refuses when neither does", async () => {
    const backend = sqliteBackend();
    expect(
      await runQueryExecution({}, (source) => Promise.resolve(source), backend),
    ).toBe(backend);
    await expect(
      runQueryExecution({}, () => Promise.resolve(1)),
    ).rejects.toBeInstanceOf(CompilerInvariantError);
  });
});

describe("presentFenceEvidence", () => {
  const decisions: readonly Readonly<{
    acquisition: GraphWriteFenceAcquisition;
    question: FenceQuestion;
    decision: string;
  }>[] = [
    {
      acquisition: { isolation: "read_committed", fenceRow: "none" },
      question: "post-fence-commits",
      decision: "admitted",
    },
    {
      acquisition: { isolation: "read_committed", fenceRow: "none" },
      question: "every-earlier-holder",
      decision: "admitted",
    },
    {
      acquisition: { isolation: "repeatable_read", fenceRow: "advanced" },
      question: "post-fence-commits",
      decision: "admitted",
    },
    {
      acquisition: { isolation: "repeatable_read", fenceRow: "advanced" },
      question: "every-earlier-holder",
      decision: "stale-snapshot",
    },
    {
      acquisition: { isolation: "repeatable_read", fenceRow: "none" },
      question: "post-fence-commits",
      decision: "stale-snapshot",
    },
  ];

  for (const { acquisition, question, decision } of decisions) {
    it(`${acquisition.isolation}/${acquisition.fenceRow} answers ${question} with ${decision}`, () => {
      const commands = commandPort();
      const coordination = mintGraphCommandCoordination(
        commands,
        graph.id,
        acquisition,
      );
      expect(
        presentFenceEvidence(commands, coordination, graph.id, question),
      ).toEqual({ decision, acquisition });
    });
  }

  it("refuses coordination minted for another graph or another session", () => {
    const commands = commandPort();
    const coordination = mintGraphCommandCoordination(commands, graph.id, {
      isolation: "read_committed",
      fenceRow: "none",
    });
    expect(
      presentFenceEvidence(
        commands,
        coordination,
        "other_graph",
        "post-fence-commits",
      ),
    ).toEqual({
      decision: "evidence-refused",
      refusal: { code: "EVIDENCE_OTHER_GRAPH", unit: undefined },
    });
    expect(
      presentFenceEvidence(
        commandPort(),
        coordination,
        graph.id,
        "post-fence-commits",
      ),
    ).toEqual({
      decision: "evidence-refused",
      refusal: { code: "EVIDENCE_OTHER_GENERATION", unit: undefined },
    });
  });
});
