/**
 * The `"optimistic-retry"` tier: a `row`-mechanism write fence with
 * `conflict: "commit-time"` derives `capabilities.execution.unitOfWork:
 * "optimistic-retry"` on an interactive backend, and every store-owned unit
 * built on `runInWriteTransaction` — plus `rebuildContribution` and the
 * index-materialization claim/record calls — replays a commit-time conflict
 * to success within budget, using the SAME fault-injection harness
 * `tests/transaction-retry.test.ts` drives the `"interactive"` tier through.
 *
 * A `row`-mechanism declaration derives `"optimistic-retry"` on BOTH bundled
 * engines once `conflict: "commit-time"` is declared
 * (`finalizeEngineCapabilities`, `src/backend/drizzle/engine/capabilities.ts`)
 * — real engine support for the `row` mechanism itself is irrelevant here,
 * since every assertion below only needs a real transaction to roll back and
 * a real fault to classify, both of which the fault injector provides on
 * either driver.
 */
import { PGlite } from "@electric-sql/pglite";
import RealDatabase from "better-sqlite3";
import { drizzle as drizzleSqlite } from "drizzle-orm/better-sqlite3";
import { drizzle as drizzlePglite } from "drizzle-orm/pglite";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";

import {
  asNodeId,
  createStoreWithSchema,
  defineEdge,
  defineGraph,
  defineNode,
  searchable,
  TransactionConflictError,
} from "../src";
import type { BackendCapabilities } from "../src/backend";
import { NODE_ROW_FENCE_NAMESPACE } from "../src/backend/capabilities/node-row-lock-plan";
import {
  isOptimisticRetryTier,
  runRetriedUnit,
} from "../src/backend/capabilities/retried-unit";
import { generateVectorlessPostgresMigrationSQL } from "../src/backend/drizzle/ddl";
import type { SqlEngineProfile } from "../src/backend/drizzle/engine";
import { createSqlBackend } from "../src/backend/drizzle/engine";
import type { AnySqliteDatabase } from "../src/backend/drizzle/execution/sqlite-execution";
import { buildPostgresEngineProfile } from "../src/backend/drizzle/postgres";
import { buildSqliteEngineProfile } from "../src/backend/drizzle/sqlite";
import { createPostgresBackend } from "../src/backend/postgres";
import { defineNodeIndex } from "../src/indexes";
import {
  FORMAT_VERSION,
  type GraphData,
  importGraph,
} from "../src/interchange";
import {
  instantiateGraphTemplate,
  registerGraphTemplate,
} from "../src/schema/graph-templates";
import {
  enterOperation,
  openTransactionSession,
} from "../src/store/operation-scope";
import {
  requiresOptimisticRetryUnit,
  resolveWriteTransactionMode,
} from "../src/store/operations/write-transaction";
import { requireDefined } from "../src/utils/presence";
import { enterRootOperation } from "./test-utils";
import {
  createTransactionFaultInjector,
  type FaultInjectableEngine,
  type TransactionFaultInjector,
  type TransactionFaultOptions,
} from "./transaction-fault-injector";

/**
 * The one `row`-mechanism, `conflict: "commit-time"` declaration every test
 * in this file derives its tier from: a portable keyed fence backed by the
 * never-dropped fences relation, whose two acquirers both proceed and the
 * loser's COMMIT fails — the ONE `conflict` value that (with an interactive
 * backend, true on both bundled engines) derives `"optimistic-retry"`.
 * `drain: "quiescent"` is the simplest legal drain for a mechanism this file
 * never exercises a drain site through.
 */
const ROW_COMMIT_TIME_WRITE_FENCE = {
  mechanism: "row",
  drain: "quiescent",
  conflict: "commit-time",
} as const;

const OPTIMISTIC_RETRY_CAPABILITIES: Partial<BackendCapabilities> = {
  writeFence: ROW_COMMIT_TIME_WRITE_FENCE,
};

/** What `failAtStatementCall`-shaped local fault triggers in this file match. */
const WRITE_STATEMENT_PATTERN = /^\s*(INSERT|UPDATE|DELETE)\b/i;

const Person = defineNode("Person", { schema: z.object({ name: z.string() }) });

const OPTIMISTIC_RETRY_GRAPH = defineGraph({
  id: "optimistic-retry-tier",
  nodes: { Person: { type: Person } },
  edges: {},
});

const ENGINES: readonly FaultInjectableEngine[] = ["sqlite", "pglite"];

const injectorsToClose: TransactionFaultInjector[] = [];
afterEach(async () => {
  await Promise.all(
    injectorsToClose.splice(0).map((injector) => injector.close()),
  );
});

/**
 * Builds a fault-injected backend declaring {@link OPTIMISTIC_RETRY_CAPABILITIES}
 * and a store on it, armed only after the store's own schema bootstrap has
 * run — exactly `transaction-retry.test.ts`'s `buildFaultyStore`, plus the
 * capabilities override and the tier assertion every caller here relies on.
 */
async function buildOptimisticRetryStore(
  engine: FaultInjectableEngine,
  faultOptions: Omit<
    Parameters<typeof createTransactionFaultInjector>[1],
    "capabilities"
  >,
  storeOptions?: Parameters<typeof createStoreWithSchema>[2],
) {
  const injector = await createTransactionFaultInjector(engine, {
    ...faultOptions,
    capabilities: OPTIMISTIC_RETRY_CAPABILITIES,
  });
  injectorsToClose.push(injector);
  expect(injector.backend.capabilities.execution.unitOfWork).toBe(
    "optimistic-retry",
  );
  const [store] = await createStoreWithSchema(
    OPTIMISTIC_RETRY_GRAPH,
    injector.backend,
    storeOptions,
  );
  injector.arm();
  return { injector, store };
}

describe.each(ENGINES)("optimistic-retry tier (%s)", (engine) => {
  it("a node create whose first commit is faulted succeeds on attempt 2, with hooks seen exactly once", async () => {
    const starts: number[] = [];
    const ends: number[] = [];
    const errors: Error[] = [];
    const { injector, store } = await buildOptimisticRetryStore(
      engine,
      { shape: "40001", failCommits: 1 },
      {
        hooks: {
          onOperationStart: (ctx) => starts.push(ctx.attempt ?? 1),
          onOperationEnd: () => ends.push(1),
          onError: (_ctx, error) => errors.push(error),
        },
      },
    );

    const created = await store.nodes.Person.create(
      { name: "Alice" },
      { id: "alice" },
    );

    expect(created.id).toBe("alice");
    // The internal retry lives entirely inside runInWriteTransaction: the
    // outer operation-hook boundary wraps the whole (possibly replayed)
    // unit, so onOperationStart/onOperationEnd fire exactly once each,
    // exactly as they do under the "interactive" tier.
    expect(injector.commitAttempts()).toBe(2);
    expect(starts).toEqual([1]);
    expect(ends).toEqual([1]);
    expect(errors).toEqual([]);
    expect(await store.nodes.Person.getById(created.id)).toBeDefined();
  });

  it("a nested unit inside store.transaction never retries on its own", async () => {
    const { injector, store } = await buildOptimisticRetryStore(engine, {
      shape: "40001",
      failAtStatementCall: 1,
    });

    let caught: unknown;
    try {
      await store.transaction(async (tx) => {
        await tx.nodes.Person.create({ name: "Alice" }, { id: "alice" });
      });
    } catch (error) {
      caught = error;
    }

    // A write inside store.transaction(fn) runs against a TransactionBackend
    // with no `transaction` member of its own — resolveWriteTransactionMode
    // reads "existing", so requiresOptimisticRetryUnit is false regardless
    // of the tier, and the conflict propagates unchanged to store.transaction
    // itself, which (with no `retry` option) allows exactly one attempt.
    expect(caught).toBeInstanceOf(TransactionConflictError);
    expect((caught as TransactionConflictError).details).toEqual({
      operation: "store.transaction()",
      attempts: 1,
    });
    expect(injector.commitAttempts()).toBe(1);
    expect(await store.nodes.Person.getById("alice" as never)).toBeUndefined();
  });

  it("import through the fault injector reports the second attempt's counts", async () => {
    const { injector, store } = await buildOptimisticRetryStore(engine, {
      shape: "40001",
      failCommits: 1,
    });

    const data: GraphData = {
      formatVersion: FORMAT_VERSION,
      exportedAt: new Date().toISOString(),
      source: { type: "external", description: "optimistic-retry test" },
      nodes: [
        { kind: "Person", id: "alice", properties: { name: "Alice" } },
        { kind: "Person", id: "bob", properties: { name: "Bob" } },
      ],
      edges: [],
    };

    const result = await importGraph(store, data, { onConflict: "skip" });

    expect(injector.commitAttempts()).toBe(2);
    expect(result.success).toBe(true);
    // The first attempt's commit conflicted after inserting both nodes for
    // real; had their counts survived into the second attempt (the bug a
    // counter hoisted outside the write-plan attempt would reintroduce),
    // this would read 4, not 2.
    expect(result.nodes.created).toBe(2);
    expect(await store.nodes.Person.count()).toBe(2);
  });
});

const knows = defineEdge("knows", { schema: z.object({}) });

const NODE_FENCE_GRAPH = defineGraph({
  id: "optimistic-retry-node-fences",
  nodes: { Person: { type: Person, onDelete: "cascade" } },
  edges: { knows: { type: knows, from: [Person], to: [Person] } },
});

const alice = { kind: "Person", id: "alice" } as const;
const bob = { kind: "Person", id: "bob" } as const;

const NODE_FENCE_KEY_PREFIX = `${NODE_ROW_FENCE_NAMESPACE}:`;

function nodeFenceKey(id: string): string {
  return `${NODE_FENCE_KEY_PREFIX}${JSON.stringify([NODE_FENCE_GRAPH.id, "Person", id])}`;
}

function nodeFenceKeyIn(params: readonly unknown[]): string | undefined {
  return params.find(
    (parameter): parameter is string =>
      typeof parameter === "string" &&
      parameter.startsWith(NODE_FENCE_KEY_PREFIX),
  );
}

/**
 * A managed store on a `row` / `commit-time` backend with alice and bob
 * already created, armed afterward, recording every node fence-row key the
 * unit under test acquires — across every attempt, in order.
 */
async function buildNodeFenceStore(
  engine: FaultInjectableEngine,
  faults: Pick<TransactionFaultOptions, "shape" | "failCommits"> &
    Readonly<{ faultFirstNodeFence?: boolean }>,
) {
  const nodeFences: string[] = [];
  const injector = await createTransactionFaultInjector(engine, {
    shape: faults.shape,
    ...(faults.failCommits === undefined ?
      {}
    : { failCommits: faults.failCommits }),
    ...(faults.faultFirstNodeFence === true ?
      {
        failAtStatementMatching: (
          _sqlText: string,
          params: readonly unknown[],
        ) => nodeFenceKeyIn(params) !== undefined,
      }
    : {}),
    onWriteStatement: (_sqlText, params) => {
      const key = nodeFenceKeyIn(params);
      if (key !== undefined) nodeFences.push(key);
    },
    capabilities: OPTIMISTIC_RETRY_CAPABILITIES,
  });
  injectorsToClose.push(injector);
  expect(injector.backend.capabilities.execution.unitOfWork).toBe(
    "optimistic-retry",
  );
  const [store] = await createStoreWithSchema(
    NODE_FENCE_GRAPH,
    injector.backend,
  );
  await store.nodes.Person.create({ name: "Alice" }, { id: alice.id });
  await store.nodes.Person.create({ name: "Bob" }, { id: bob.id });
  return { injector, store, nodeFences };
}

/**
 * Under `conflict: "commit-time"` a node fence row admits both acquirers and
 * the loser's COMMIT fails after every statement returned. The fence
 * acquisitions are statements of the unit the retry owner replays, so a
 * replay takes them again before its own endpoint or connected-edge read;
 * nothing returns a first attempt's result as final.
 *
 * *Mutation*: make `resolveNodeRowLockPlan` return `{ kind: "none" }` for a
 * `row` plan, and every `nodeFences` expectation below fails. Make
 * `requiresOptimisticRetryUnit` return `false`, and the three direct writes
 * reject with the injected fault. Restore afterward.
 */
describe.each(ENGINES)(
  "optimistic-retry tier — node fence rows (%s)",
  (engine) => {
    it("an edge create whose first commit fails replays whole: each attempt fences both endpoints, and the edge commits once", async () => {
      const { injector, store, nodeFences } = await buildNodeFenceStore(
        engine,
        {
          shape: "40001",
          failCommits: 1,
        },
      );
      injector.arm();

      await store.edges.knows.create(alice, bob, {});

      const observed = {
        commitAttempts: injector.commitAttempts(),
        nodeFences,
        edges: await store.edges.knows.count(),
      };
      console.log(
        `[${engine}] edge create, commit faulted once: ${JSON.stringify(observed)}`,
      );
      expect(observed).toEqual({
        commitAttempts: 2,
        nodeFences: [
          nodeFenceKey(alice.id),
          nodeFenceKey(bob.id),
          nodeFenceKey(alice.id),
          nodeFenceKey(bob.id),
        ],
        edges: 1,
      });
    });

    it("a node delete whose first commit fails replays whole: each attempt fences the node before its cascade", async () => {
      const { injector, store, nodeFences } = await buildNodeFenceStore(
        engine,
        {
          shape: "40001",
          failCommits: 1,
        },
      );
      await store.edges.knows.create(alice, bob, {});
      nodeFences.length = 0;
      injector.arm();

      await store.nodes.Person.delete(asNodeId<typeof Person>(bob.id));

      const observed = {
        commitAttempts: injector.commitAttempts(),
        nodeFences,
        edges: await store.edges.knows.count(),
        bobLive:
          (await store.nodes.Person.getById(
            asNodeId<typeof Person>(bob.id),
          )) !== undefined,
      };
      console.log(
        `[${engine}] node delete, commit faulted once: ${JSON.stringify(observed)}`,
      );
      expect(observed).toEqual({
        commitAttempts: 2,
        nodeFences: [nodeFenceKey(bob.id), nodeFenceKey(bob.id)],
        edges: 0,
        bobLive: false,
      });
    });

    it("a conflict on a node fence acquisition itself replays the edge create from the top", async () => {
      const { injector, store, nodeFences } = await buildNodeFenceStore(
        engine,
        {
          shape: "40001",
          faultFirstNodeFence: true,
        },
      );
      injector.arm();

      await store.edges.knows.create(alice, bob, {});

      const observed = {
        faulted: injector.lastFault() !== undefined,
        commitAttempts: injector.commitAttempts(),
        nodeFences,
        edges: await store.edges.knows.count(),
      };
      console.log(
        `[${engine}] edge create, first node fence faulted: ${JSON.stringify(observed)}`,
      );
      expect(observed).toEqual({
        faulted: true,
        commitAttempts: 2,
        // The first attempt's alice acquisition is the faulted statement.
        nodeFences: [
          nodeFenceKey(alice.id),
          nodeFenceKey(alice.id),
          nodeFenceKey(bob.id),
        ],
        edges: 1,
      });
    });

    it("an edge create inside store.transaction that exhausts its retry budget surfaces TransactionConflictError and leaves no edge", async () => {
      const { injector, store, nodeFences } = await buildNodeFenceStore(
        engine,
        {
          shape: "40001",
          failCommits: 2,
        },
      );
      injector.arm();

      let caught: unknown;
      try {
        await store.transaction((tx) => tx.edges.knows.create(alice, bob, {}), {
          retry: { attempts: 2 },
        });
      } catch (error) {
        caught = error;
      }

      const observed = {
        error:
          caught instanceof TransactionConflictError ? caught.details : caught,
        nodeFences,
        edges: await store.edges.knows.count(),
      };
      console.log(
        `[${engine}] store.transaction, both commits faulted: ${JSON.stringify(observed)}`,
      );
      expect(observed).toEqual({
        error: { operation: "store.transaction()", attempts: 2 },
        nodeFences: [
          nodeFenceKey(alice.id),
          nodeFenceKey(bob.id),
          nodeFenceKey(alice.id),
          nodeFenceKey(bob.id),
        ],
        edges: 0,
      });
    });
  },
);

describe("requiresOptimisticRetryUnit — the mode gate", () => {
  it('is true only for an opened transaction under the optimistic-retry tier; a nested unit\'s mode is always "existing"', async () => {
    const sqlite = new RealDatabase(":memory:");
    try {
      const base = buildSqliteEngineProfile(drizzleSqlite(sqlite), {
        executionProfile: { isSync: true },
      });
      const profile: SqlEngineProfile<AnySqliteDatabase> = {
        ...base,
        declaredCapabilities: {
          ...base.declaredCapabilities,
          writeFence: ROW_COMMIT_TIME_WRITE_FENCE,
        },
      };
      const backend = createSqlBackend(profile);

      expect(isOptimisticRetryTier(backend)).toBe(true);
      expect(resolveWriteTransactionMode(enterRootOperation(backend))).toBe(
        "opened",
      );
      expect(requiresOptimisticRetryUnit(backend)).toBe(true);

      await backend.transaction(async (tx) => {
        await Promise.resolve();
        // The tier is a property of the DECLARATION, unchanged inside the
        // transaction — it is the MODE that must gate the nested case.
        expect(isOptimisticRetryTier(tx)).toBe(true);
        expect(
          resolveWriteTransactionMode(
            enterOperation(openTransactionSession(tx, "adopted")),
          ),
        ).toBe("existing");
        expect(
          requiresOptimisticRetryUnit(
            enterOperation(openTransactionSession(tx, "adopted")).backend,
          ),
        ).toBe(false);
      });
    } finally {
      sqlite.close();
    }
  });
});

class CustomConflictError extends Error {}

function recognizesCustomConflict(error: unknown): boolean {
  return error instanceof CustomConflictError;
}

/** A SQLSTATE-shaped code no bundled engine emits (never 40001/40P01). */
function recognizesNonStandardConflict(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error as Error & { code?: string }).code === "TG001"
  );
}

function buildOptimisticRetrySqliteBackend(
  serializationFailure?: (error: unknown) => boolean,
) {
  const sqlite = new RealDatabase(":memory:");
  const base = buildSqliteEngineProfile(drizzleSqlite(sqlite), {
    executionProfile: { isSync: true },
  });
  const profile: SqlEngineProfile<AnySqliteDatabase> = {
    ...base,
    declaredCapabilities: {
      ...base.declaredCapabilities,
      writeFence: ROW_COMMIT_TIME_WRITE_FENCE,
    },
    ...(serializationFailure === undefined ?
      {}
    : { execution: { ...base.execution, serializationFailure } }),
  };
  return {
    backend: createSqlBackend(profile),
    close: () => sqlite.close(),
  };
}

describe("profile-declared serialization-failure classifier", () => {
  it("a classifier that recognizes a custom error shape makes the owner retry it; without it, the same shape is not retried", async () => {
    const { backend: withClassifier, close: closeWith } =
      buildOptimisticRetrySqliteBackend(recognizesCustomConflict);
    try {
      expect(withClassifier.capabilities.execution.unitOfWork).toBe(
        "optimistic-retry",
      );
      let attempts = 0;
      const result = await runRetriedUnit(
        {
          operation: "custom-classifier-test",
          attempts: 2,
          target: withClassifier,
        },
        async () => {
          await Promise.resolve();
          attempts += 1;
          if (attempts < 2) throw new CustomConflictError("custom conflict");
          return "ok";
        },
      );
      expect(result).toBe("ok");
      expect(attempts).toBe(2);
    } finally {
      closeWith();
    }

    const { backend: withoutClassifier, close: closeWithout } =
      buildOptimisticRetrySqliteBackend();
    try {
      let attempts = 0;
      await expect(
        runRetriedUnit(
          {
            operation: "custom-classifier-test",
            attempts: 2,
            target: withoutClassifier,
          },
          async () => {
            await Promise.resolve();
            attempts += 1;
            throw new CustomConflictError("custom conflict");
          },
        ),
      ).rejects.toBeInstanceOf(CustomConflictError);
      expect(attempts).toBe(1);
    } finally {
      closeWithout();
    }
  });
});

describe("optimistic-retry tier — rebuildContribution and the index-materialization claim (pglite)", () => {
  const Article = defineNode("Article", {
    schema: z.object({ title: searchable({ language: "english" }) }),
  });
  const FULLTEXT_GRAPH = defineGraph({
    id: "optimistic-retry-fulltext",
    nodes: { Article: { type: Article } },
    edges: {},
  });
  const INDEX_GRAPH = defineGraph({
    id: "optimistic-retry-index",
    nodes: { Person: { type: Person } },
    edges: {},
    indexes: [defineNodeIndex(Person, { fields: ["name"] })],
  });
  // A UNIQUE index declared over data that already violates it: the build's
  // own `CREATE UNIQUE INDEX` genuinely fails (no fault injection needed),
  // reaching the failure-path `recordIndexMaterialization` call below.
  const UNIQUE_INDEX_GRAPH = defineGraph({
    id: "optimistic-retry-unique-index",
    nodes: { Person: { type: Person } },
    edges: {},
    indexes: [defineNodeIndex(Person, { fields: ["name"], unique: true })],
  });
  const CONTRIBUTION_MARKER_TABLE = "typegraph_contribution_materializations";

  // Builds a fresh PGlite-backed backend whose first write statement after
  // arming faults with a SQLSTATE-shaped code no bundled engine uses
  // (`TG001`, never 40001/40P01), optionally declaring `serializationFailure`
  // on the profile, then attempts `rebuildContribution("fulltext")` on it.
  // `rebuildContribution` has no backend reference of its own to classify
  // against but `deps.fenceTarget` — the object `createSqlBackend` registers
  // a declared classifier on beside the backend it returns (see
  // `create-sql-backend.ts`) — so this proves the registration and the
  // `target` threaded into `rebuildContribution`'s `runRetriedUnit` call are
  // both live, not just the default SQLSTATE fallback the other
  // rebuildContribution test above already exercises.
  async function attemptRebuild(
    serializationFailure?: (error: unknown) => boolean,
  ): Promise<Readonly<{ succeeded: boolean; faulted: boolean }>> {
    const client = await PGlite.create();
    await client.exec(generateVectorlessPostgresMigrationSQL());
    let armed = false;
    let faulted = false;
    let injectedOnce = false;
    try {
      const db = drizzlePglite(client, {
        logger: {
          logQuery(query: string): void {
            if (
              !armed ||
              injectedOnce ||
              !WRITE_STATEMENT_PATTERN.test(query)
            ) {
              return;
            }
            injectedOnce = true;
            faulted = true;
            const error = new Error("injected non-standard conflict");
            (error as Error & { code: string }).code = "TG001";
            throw error;
          },
        },
      });
      const profile = buildPostgresEngineProfile(db, {
        vector: false,
        capabilities: OPTIMISTIC_RETRY_CAPABILITIES,
      });
      const backend = createSqlBackend({
        ...profile,
        ...(serializationFailure === undefined ?
          {}
        : { execution: { ...profile.execution, serializationFailure } }),
      });
      const [store] = await createStoreWithSchema(FULLTEXT_GRAPH, backend);
      await store.nodes.Article.create({ title: "hello world" });
      armed = true;
      try {
        await store.rebuildContribution("fulltext");
        return { succeeded: true, faulted };
      } catch {
        return { succeeded: false, faulted };
      }
    } finally {
      await client.close();
    }
  }

  it("rebuildContribution's pre-reads run inside the attempt: a fence-row conflict absorbed by the nested unit still redoes them (the marker read fires twice)", async () => {
    // A hand-built PGlite client and logger, rather than the shared fault
    // injector or `createLoggedPgliteClient`: `rebuildContribution`'s fence
    // opens its transaction through `db.transaction(...)` directly
    // (`runSchemaWriteTransaction`, `src/backend/drizzle/postgres.ts`),
    // bypassing the `AdapterBackend.transaction()` member the injector's
    // `failCommits` trigger wraps, and a statement issued INSIDE that
    // transaction routes through drizzle's own session — invisible to a
    // `client.query` patch, which sees only TOP-LEVEL statements (see
    // `lock-fence-test-utils.ts`'s own doc comment on the same split). Both
    // the fault trigger and the read count below therefore hook the
    // `logger` option, the one seam that sees every statement, in or out of
    // a transaction alike.
    //
    // `runSchemaWriteTransaction` opens INSIDE `rebuildContribution`'s own
    // attempt, so `runRetriedUnit` sees it as a NESTED unit: it runs its
    // fence-row acquisition exactly once and lets a conflict propagate
    // straight out, rather than retrying it internally on its own budget
    // (see the "Nesting is structural" section of `runRetriedUnit`'s JSDoc).
    // Faulting only the FIRST fence-row acquisition therefore reaches this
    // outer attempt directly, which redoes its own pre-reads on the replay
    // it takes in response.
    const client = await PGlite.create();
    await client.exec(generateVectorlessPostgresMigrationSQL());
    const statements: string[] = [];
    let armed = false;
    let statementCalls = 0;
    let faulted = false;
    function onStatement(sqlText: string): void {
      statements.push(sqlText);
      if (!armed || !WRITE_STATEMENT_PATTERN.test(sqlText)) return;
      statementCalls += 1;
      if (statementCalls === 1) {
        faulted = true;
        const error = new Error("injected 40001 fault");
        (error as Error & { code: string }).code = "40001";
        throw error;
      }
    }
    const db = drizzlePglite(client, {
      logger: {
        logQuery(query: string): void {
          onStatement(query);
        },
      },
    });
    try {
      const backend = createPostgresBackend(db, {
        vector: false,
        capabilities: OPTIMISTIC_RETRY_CAPABILITIES,
      });
      expect(backend.capabilities.execution.unitOfWork).toBe(
        "optimistic-retry",
      );
      const [store] = await createStoreWithSchema(FULLTEXT_GRAPH, backend);
      await store.nodes.Article.create({ title: "hello world" });
      statements.splice(0);

      armed = true;
      const result = await store.rebuildContribution("fulltext");

      expect(faulted).toBe(true);
      expect(result.rebuilt.length).toBeGreaterThan(0);
      const markerReads = statements.filter(
        (statement) =>
          /^\s*select/i.test(statement) &&
          statement.includes(CONTRIBUTION_MARKER_TABLE),
      );
      // Two marker reads per OUTER attempt, one for the graph activation and
      // one for the deployment-scoped physical contribution. The nested
      // `runSchemaWriteTransaction` ran once, propagated the fence-row conflict
      // unchanged, and the outer attempt redid both pre-reads on its replay.
      // Had the pre-reads stayed OUTSIDE the retried closure, this would read 2
      // regardless of how many attempts ran.
      expect(markerReads.length).toBe(4);
    } finally {
      await client.close();
    }
  });

  it("a profile-declared classifier lets rebuildContribution retry a non-standard conflict shape; without one the same shape is not retried", async () => {
    // No classifier declared: the same non-standard shape hits the default
    // SQLSTATE/message rules, which do not recognize it, so the first
    // attempt's failure propagates unchanged instead of retrying.
    const withoutClassifier = await attemptRebuild();
    expect(withoutClassifier.faulted).toBe(true);
    expect(withoutClassifier.succeeded).toBe(false);

    // The classifier is registered on `fenceTarget`, the only backend
    // reference `rebuildContribution` holds, and threaded as this unit's
    // `target` — so the one-time fault above is recognized and replayed to
    // a committed second attempt.
    const withClassifier = await attemptRebuild(recognizesNonStandardConflict);
    expect(withClassifier.faulted).toBe(true);
    expect(withClassifier.succeeded).toBe(true);
  });

  it("the claim call is retried once when the first attempt's claim upsert conflicts", async () => {
    const injector = await createTransactionFaultInjector("pglite", {
      shape: "40001",
      failAtStatementCall: 1,
      capabilities: OPTIMISTIC_RETRY_CAPABILITIES,
    });
    injectorsToClose.push(injector);
    expect(injector.backend.capabilities.execution.unitOfWork).toBe(
      "optimistic-retry",
    );
    const [store] = await createStoreWithSchema(INDEX_GRAPH, injector.backend);

    injector.arm();
    const result = await store.materializeIndexes();

    expect(result.results.some((entry) => entry.status === "failed")).toBe(
      false,
    );
    expect(result.results.every((entry) => entry.status === "created")).toBe(
      true,
    );
    expect(injector.lastFault()).toBeDefined();
  });

  it("a first-attempt conflict on the failure-path record is retried", async () => {
    const injector = await createTransactionFaultInjector("pglite", {
      shape: "40001",
      // On this driver stack, one logical write statement is observed
      // TWICE by this injector before it really executes (once via the
      // drizzle logger, once via the direct client.query patch right
      // before the call reaches PGlite) — so counts come in pairs. The
      // claim upsert is the first pair (1, 2); the build's own
      // `CREATE UNIQUE INDEX` is DDL, not a counted write statement; the
      // failure-path `recordIndexMaterialization` call is the next pair
      // (3, 4). Targeting 4 aborts the record's first attempt before any
      // real execution.
      failAtStatementCall: 4,
      capabilities: OPTIMISTIC_RETRY_CAPABILITIES,
    });
    injectorsToClose.push(injector);
    expect(injector.backend.capabilities.execution.unitOfWork).toBe(
      "optimistic-retry",
    );
    const [store] = await createStoreWithSchema(
      UNIQUE_INDEX_GRAPH,
      injector.backend,
    );
    // Duplicate `name` values, written before the unique index exists, so
    // the eventual `CREATE UNIQUE INDEX` fails for real.
    await store.nodes.Person.create({ name: "duplicate" });
    await store.nodes.Person.create({ name: "duplicate" });

    injector.arm();
    const result = await store.materializeIndexes();

    // The build itself genuinely failed (a real unique violation, not the
    // injected fault) — proving this reached the failure path at all.
    expect(result.results).toHaveLength(1);
    expect(requireDefined(result.results[0]).status).toBe("failed");
    // The injected 40001 landed on the failure-path record's first
    // attempt. Had that write not been routed through the retry owner, it
    // would have thrown out of `materializeWithClaim` uncaught instead of
    // `materializeIndexes` resolving with the failed entry above.
    expect(injector.lastFault()).toBeDefined();
  });
});

/**
 * `{ row, quiescent, wait }` — the ONE `conflict` value on `mechanism: "row"`
 * that does NOT derive `"optimistic-retry"` (`deriveUnitOfWork`,
 * `src/backend/capabilities/execution.ts`, reads `"interactive"` instead): a
 * waiting mechanism excludes the second acquirer instead of failing it at
 * commit, so there is nothing here for a retry owner to replay.
 */
const ROW_WAIT_WRITE_FENCE = {
  mechanism: "row",
  drain: "quiescent",
  conflict: "wait",
} as const;

const ROW_WAIT_CAPABILITIES: Partial<BackendCapabilities> = {
  writeFence: ROW_WAIT_WRITE_FENCE,
};

/** Matches the fences relation's own INSERT/UPDATE, never an unrelated write. */
function isFencesTableStatement(sqlText: string): boolean {
  return sqlText.includes("typegraph_fences");
}

describe("optimistic-retry tier — backend-owned units (pglite)", () => {
  const TemplateSourceGraph = defineGraph({
    id: "optimistic-retry-template-source",
    nodes: { Person: { type: Person } },
    edges: {},
  });

  it("graph-template instantiation whose first attempt's fence-row acquisition is faulted succeeds on attempt 2, with the template's rows committed exactly once", async () => {
    const injector = await createTransactionFaultInjector("pglite", {
      shape: "40001",
      failAtStatementMatching: isFencesTableStatement,
      capabilities: OPTIMISTIC_RETRY_CAPABILITIES,
    });
    injectorsToClose.push(injector);
    expect(injector.backend.capabilities.execution.unitOfWork).toBe(
      "optimistic-retry",
    );

    // Registration runs (and completes) before arming: only the
    // instantiation below is under test.
    const [, sourceResult] = await createStoreWithSchema(
      TemplateSourceGraph,
      injector.backend,
    );
    if (sourceResult.status !== "initialized") {
      throw new Error(
        `Expected a freshly initialized schema, got "${sourceResult.status}".`,
      );
    }
    const template = await registerGraphTemplate(injector.backend, {
      templateId: "optimistic-retry-template",
      reconciled: {
        graph: TemplateSourceGraph,
        version: sourceResult.version,
        hash: sourceResult.committedRow.schema_hash,
      },
    });

    injector.arm();
    const first = await instantiateGraphTemplate(injector.backend, {
      template,
      graphId: "optimistic-retry-tenant",
    });

    expect(first.status).toBe("ready");
    expect(first.schema.version).toBe(1);
    expect(injector.lastFault()).toBeDefined();

    // Re-instantiating the SAME template onto the SAME graph converges on
    // the identical schema hash rather than erroring or drifting — proof
    // the retried attempt's schema row and contribution markers committed
    // exactly once, not partially or twice: a duplicated commit would leave
    // this second call observing a different version or a content conflict.
    const second = await instantiateGraphTemplate(injector.backend, {
      template,
      graphId: "optimistic-retry-tenant",
    });
    expect(second.status).toBe("ready");
    expect(second.schema.version).toBe(first.schema.version);
    expect(second.schema.schema_hash).toBe(first.schema.schema_hash);
  });

  it("commitSchemaVersion's first attempt's fence-row acquisition is faulted and the initial schema commit still succeeds on attempt 2", async () => {
    const injector = await createTransactionFaultInjector("pglite", {
      shape: "40001",
      failAtStatementMatching: isFencesTableStatement,
      capabilities: OPTIMISTIC_RETRY_CAPABILITIES,
    });
    injectorsToClose.push(injector);
    expect(injector.backend.capabilities.execution.unitOfWork).toBe(
      "optimistic-retry",
    );

    // Armed BEFORE the store is built: the initial schema commit
    // (`commitSchemaVersion`, reached through `createStoreWithSchema`) is
    // the very first managed write, so it is the one this fault reaches.
    injector.arm();
    const [store] = await createStoreWithSchema(
      OPTIMISTIC_RETRY_GRAPH,
      injector.backend,
    );

    expect(injector.lastFault()).toBeDefined();
    const created = await store.nodes.Person.create({ name: "Alice" });
    expect(await store.nodes.Person.getById(created.id)).toBeDefined();
  });

  it("under { row, quiescent, wait } the same fence-row fault is NOT retried: one attempt, the raw conflict propagates", async () => {
    const injector = await createTransactionFaultInjector("pglite", {
      shape: "40001",
      failAtStatementMatching: isFencesTableStatement,
      capabilities: ROW_WAIT_CAPABILITIES,
    });
    injectorsToClose.push(injector);
    expect(injector.backend.capabilities.execution.unitOfWork).toBe(
      "interactive",
    );

    injector.arm();
    await expect(
      createStoreWithSchema(OPTIMISTIC_RETRY_GRAPH, injector.backend),
    ).rejects.toThrow("injected 40001 fault");

    // The fault fired exactly once and was never classified as a retryable
    // conflict for this tier: had the enrollment above been gated on
    // anything other than the tier, this would instead have resolved after
    // a second attempt, the way the `"optimistic-retry"` test above does.
    expect(injector.lastFault()).toBeDefined();
  });
});
