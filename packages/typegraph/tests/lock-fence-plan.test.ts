/**
 * T15 — the write-fence plan, at each of the 8 lock sites, across 4 postures.
 *
 * Postures (the SQLite factory is exercised on a real better-sqlite3
 * connection; the other three are exercised on a real PGlite PostgreSQL
 * connection, since only a PostgreSQL-dialect connection can actually run
 * `pg_advisory_xact_lock` / `LOCK TABLE` SQL when the plan resolves to
 * `"lock"`):
 *
 *  1. SQLite factory — declared `{mechanism: "engine-serialized"}` (A1,
 *     no `drain`: that field applies only to `mechanism: "advisory"`). Every
 *     site resolves `engine-serialized`.
 *  2. PostgreSQL factory — declared `{mechanism: "advisory", drain:
 *     "table-lock"}` (A2). Every site resolves `lock`.
 *  3. declared-advisory-only — `{mechanism: "advisory", drain: "none"}`.
 *     Keyed sites (J1, J2, J3, J5, J7) succeed exactly as posture 2; drain
 *     sites (J4, J6, J8) refuse.
 *  4. undeclared non-factory (PostgreSQL dialect) — a real PostgreSQL
 *     connection wrapped so `capabilities.writeFence` is ABSENT and the
 *     first-party mark is NOT carried (M-5's defect population). Every site
 *     resolves `unfenced` and refuses — `writeFence` has no mechanism that
 *     means "no fence", so this is the only way left to reach that plan.
 *
 * J1/J2 via `lockRecordedGraphWrite`/`allocateRecordedCommit` (both exported
 * directly, called with no Store at all — the full DDL bundled backends
 * already carry every table these two touch). J3/J4 direct
 * (`lockIdentityGraph`/`lockIdentityEnablementNodes`). J5 via
 * `ensureIdentitySchemaStorage`, reached through the same "separation
 * relation dropped, live different-assertion, reopen" upgrade recipe
 * `tests/identity-separation-upgrade-heal.test.ts` uses to reach the fenced
 * DDL branch. J6 via `openProvenanceStore` on a fresh, unclaimed graph id.
 * J7/J8 via `createContributionMaterializer(...).rebuildContribution(...)`
 * with the same mock-deps technique `tests/contribution-materializer.test.ts`
 * already uses — the one pair of sites whose fence target is captured inside
 * a per-construction closure the `overlayCapabilities` wrapper cannot reach
 * (see that helper's doc in `tests/lock-fence-test-utils.ts`), so the
 * "undeclared non-factory" posture is exercised by constructing the
 * materializer directly with an unmarked, undeclared `fenceTarget` rather
 * than through a first-party factory (which, after A1/A2, can never produce
 * one).
 *
 * A ninth site, `lockPostgresTrustedImportTables` (J18 in the inventory —
 * see `tests/lock-fence-plan-inventory.test.ts`), is covered separately
 * below rather than folded into the 4-posture matrix above: it is a
 * PostgreSQL-only table lock with no advisory lock preceding it, so posture
 * 1 does not apply to it the way it does to J1-J8. Its own block covers the
 * postures that DO apply: PostgreSQL factory (lock taken, statement
 * pinned), declared-advisory-only (refuses — the `drain: "none"` pin), and
 * undeclared non-factory (refuses).
 *
 * *Mutation A*: flip `SQLITE_CAPABILITIES.writeFence.mechanism` away from
 * `"engine-serialized"` → the SQLite rows demand locks SQLite cannot take
 * (J2-J8 refuse) — those rows fail.
 * *Mutation B*: make the unmarked-absent arm derive from dialect → the
 * undeclared-non-factory rows emit advisory locks; that posture's rows fail.
 * *Mutation C*: make `requireWriteFence` ignore `requires` → the
 * declared-advisory-only J4/J6/J8 rows stop refusing and emit `LOCK TABLE`;
 * those rows fail.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  createStore,
  createStoreWithSchema,
  defineGraph,
  defineNode,
} from "../src";
import {
  requireWriteFence,
  resolveWriteFencePlan,
  type WriteFenceDeclaration,
  type WriteFenceTarget,
} from "../src/backend/capabilities/write-fence";
import { deriveBackend } from "../src/backend/derive-backend";
import {
  type ContributionMaterializerDeps,
  createContributionMaterializer,
} from "../src/backend/drizzle/contribution-materializations";
import { postgresFenceSql } from "../src/backend/drizzle/postgres-fence-sql";
import { lockPostgresTrustedImportTables } from "../src/backend/drizzle/trusted-import";
import { fts5Strategy } from "../src/backend/sqlite";
import type {
  BackendCapabilities,
  TransactionBackend,
} from "../src/backend/types";
import { CompilerInvariantError } from "../src/errors";
import { openProvenanceStore } from "../src/graph-merge";
import { ensureIdentitySchemaStorage } from "../src/identity/schema-transition";
import { rebuildIdentityClosureForContext } from "../src/identity/service";
import {
  lockIdentityEnablementNodes,
  lockIdentityGraph,
} from "../src/identity/service-read";
import { createSqlSchema } from "../src/query/compiler/schema";
import {
  renderPostgres,
  renderSqlite,
  type SqlFragment,
} from "../src/query/sql-fragment";
import { buildKindRegistry } from "../src/registry/builders";
import {
  enterOperation,
  openTransactionSession,
  type OperationEntry,
  operationSession,
} from "../src/store/operation-scope";
import {
  allocateRecordedCommit,
  createRecordedGraphLockMemo,
  lockRecordedGraphDecision,
  lockRecordedGraphWrite,
} from "../src/store/recorded-capture/clock";
import { storeRuntime } from "../src/store/runtime-port";
import { withBackendWrite } from "../src/store/statements";
import {
  ADVISORY_ONLY_CAPABILITIES,
  createLoggedPostgresBackend,
  createLoggedSqliteBackend,
  type LoggedBackend,
  overlayCapabilities,
  unfencedLoggedBackend,
} from "./lock-fence-test-utils";
import { enterTransactionOperation } from "./test-utils";

const IDENTITY_ADVISORY_LOCK = "typegraph:identity";
const IDENTITY_DDL_ADVISORY_LOCK = "typegraph:identity-ddl";
const RECORDED_GRAPH_WRITE_ADVISORY_LOCK = "typegraph:recorded-graph-write";
const RECORDED_CLOCK_ADVISORY_LOCK = "typegraph:recorded-clock";
const CONTRIBUTION_DDL_ADVISORY_LOCK = "typegraph:contribution-ddl";

const UniquelyNamedNode = defineNode("UniquelyNamedNode", {
  schema: z.object({ name: z.string() }),
});
const uniquenessGraph = defineGraph({
  id: "lock-fence-plan-uniqueness",
  nodes: {
    UniquelyNamedNode: {
      type: UniquelyNamedNode,
      unique: [
        {
          name: "unique_name",
          fields: ["name"],
          scope: "kind",
          collation: "binary",
        },
      ],
    },
  },
  edges: {},
});

/**
 * Some advisory-lock call sites interpolate the namespace key as a bound
 * parameter (`clock.ts`'s `graphAdvisoryLockSql`, `contribution-materializations.ts`'s
 * `lockContributionDdl`); `identity/service-read.ts`'s `lockIdentityGraph`
 * writes the namespace as a literal directly in the SQL text. Checking both
 * the rendered text and the bound params covers either spelling.
 */
function advisoryLockIndices(
  statements: LoggedBackend["statements"],
  key: string,
): readonly number[] {
  return statements
    .map((statement, index) => ({ statement, index }))
    .filter(
      ({ statement }) =>
        statement.query.includes("pg_advisory_xact_lock") &&
        (statement.query.includes(key) || statement.params.includes(key)),
    )
    .map(({ index }) => index);
}

function tableLockIndices(
  statements: LoggedBackend["statements"],
  tableFragment: string,
): readonly number[] {
  return statements
    .map((statement, index) => ({ statement, index }))
    .filter(
      ({ statement }) =>
        statement.query.includes("LOCK TABLE") &&
        statement.query.includes(tableFragment),
    )
    .map(({ index }) => index);
}

/**
 * A `row`-mechanism keyed acquisition against the fences relation: the
 * `INSERT INTO "typegraph_fences" ... ON CONFLICT ... RETURNING generation`
 * upsert, keyed on the `<namespace>:<key>` composite `resolveFenceStatements`
 * writes as a bound parameter (never inlined into the statement text, unlike
 * an advisory lock's namespace literal at some sites).
 */
function rowFenceAcquireIndices(
  statements: LoggedBackend["statements"],
  namespace: string,
  key: string,
): readonly number[] {
  const compositeKey = `${namespace}:${key}`;
  return statements
    .map((statement, index) => ({ statement, index }))
    .filter(
      ({ statement }) =>
        statement.query.includes("typegraph_fences") &&
        statement.query.includes("ON CONFLICT") &&
        statement.params.includes(compositeKey),
    )
    .map(({ index }) => index);
}

/**
 * The posture the conformance suite exercises on PGlite/the server lane in
 * full (`write-fence-conformance.ts`): `row` with `drain: "quiescent"` and
 * `conflict: "wait"`, applied here to J1-J8/J18 the same way `{advisory,
 * quiescent}` already is above — the fences relation stands in for the
 * advisory lock at every keyed site, and every drain site reads `quiescent`
 * exactly as it does under `advisory`.
 */
const ROW_QUIESCENT_WAIT_CAPABILITIES: NonNullable<
  BackendCapabilities["writeFence"]
> = Object.freeze({
  mechanism: "row",
  drain: "quiescent",
  conflict: "wait",
});

const Person = defineNode("Person", { schema: z.object({ name: z.string() }) });
const identityGraph = defineGraph({
  id: "lock-fence-plan-identity",
  nodes: { Person: { type: Person } },
  edges: {},
  identity: { sameIdAcrossKinds: "fold" },
});

let freshGraphCounter = 0;
function freshGraphId(): string {
  freshGraphCounter += 1;
  return `lock-fence-plan-fresh-${String(freshGraphCounter)}`;
}

describe("T15 — J1 lockRecordedGraphWrite", () => {
  it("SQLite factory: no advisory lock, no throw", async () => {
    const logged = createLoggedSqliteBackend();
    try {
      logged.reset();
      await expect(
        withBackendWrite(logged.backend, (operation) =>
          lockRecordedGraphWrite(operation, "graph-a", undefined),
        ),
      ).resolves.toBeDefined();
      expect(
        advisoryLockIndices(
          logged.statements,
          RECORDED_GRAPH_WRITE_ADVISORY_LOCK,
        ),
      ).toHaveLength(0);
    } finally {
      await logged.close();
    }
  });

  it("PostgreSQL factory: advisory lock present, no throw", async () => {
    const logged = await createLoggedPostgresBackend();
    try {
      logged.reset();
      await expect(
        withBackendWrite(logged.backend, (operation) =>
          lockRecordedGraphWrite(operation, "graph-a", undefined),
        ),
      ).resolves.toBeDefined();
      expect(
        advisoryLockIndices(
          logged.statements,
          RECORDED_GRAPH_WRITE_ADVISORY_LOCK,
        ),
      ).toHaveLength(1);
    } finally {
      await logged.close();
    }
  });

  it("declared-advisory-only: advisory lock present, no throw", async () => {
    const logged = await createLoggedPostgresBackend({
      writeFence: ADVISORY_ONLY_CAPABILITIES,
    });
    try {
      logged.reset();
      await expect(
        withBackendWrite(logged.backend, (operation) =>
          lockRecordedGraphWrite(operation, "graph-a", undefined),
        ),
      ).resolves.toBeDefined();
      expect(
        advisoryLockIndices(
          logged.statements,
          RECORDED_GRAPH_WRITE_ADVISORY_LOCK,
        ),
      ).toHaveLength(1);
    } finally {
      await logged.close();
    }
  });

  it("undeclared non-factory (postgres): refuses", async () => {
    const logged = await createLoggedPostgresBackend();
    try {
      const { writeFence: _writeFence, ...undeclared } =
        logged.backend.capabilities;
      const target = overlayCapabilities(logged.backend, undeclared);
      logged.reset();
      await expect(
        withBackendWrite(target, (operation) =>
          lockRecordedGraphWrite(operation, "graph-a", undefined),
        ),
      ).rejects.toThrow(
        expect.objectContaining({
          details: expect.objectContaining({
            code: "WRITE_FENCE_UNAVAILABLE",
          }) as unknown,
        }),
      );
      expect(
        advisoryLockIndices(
          logged.statements,
          RECORDED_GRAPH_WRITE_ADVISORY_LOCK,
        ),
      ).toHaveLength(0);
    } finally {
      await logged.close();
    }
  });

  it("declared {advisory, quiescent}: advisory lock present, no throw (advisory-lock never consults drain)", async () => {
    const logged = await createLoggedPostgresBackend({
      writeFence: { mechanism: "advisory", drain: "quiescent" },
    });
    try {
      logged.reset();
      await expect(
        withBackendWrite(logged.backend, (operation) =>
          lockRecordedGraphWrite(operation, "graph-a", undefined),
        ),
      ).resolves.toBeDefined();
      expect(
        advisoryLockIndices(
          logged.statements,
          RECORDED_GRAPH_WRITE_ADVISORY_LOCK,
        ),
      ).toHaveLength(1);
    } finally {
      await logged.close();
    }
  });

  it("declared {row, quiescent, wait}: fence row acquired against typegraph_fences, no advisory lock, no throw", async () => {
    const logged = await createLoggedPostgresBackend({
      writeFence: ROW_QUIESCENT_WAIT_CAPABILITIES,
    });
    try {
      logged.reset();
      await expect(
        withBackendWrite(logged.backend, (operation) =>
          lockRecordedGraphWrite(operation, "graph-a", undefined),
        ),
      ).resolves.toBeDefined();
      expect(
        rowFenceAcquireIndices(
          logged.statements,
          RECORDED_GRAPH_WRITE_ADVISORY_LOCK,
          "graph-a",
        ),
      ).toHaveLength(1);
      expect(
        advisoryLockIndices(
          logged.statements,
          RECORDED_GRAPH_WRITE_ADVISORY_LOCK,
        ),
      ).toHaveLength(0);
    } finally {
      await logged.close();
    }
  });

  it("declared {caller-serialized}: no advisory lock, no throw", async () => {
    const logged = await createLoggedPostgresBackend({
      writeFence: { mechanism: "caller-serialized" },
    });
    try {
      logged.reset();
      await expect(
        withBackendWrite(logged.backend, (operation) =>
          lockRecordedGraphWrite(operation, "graph-a", undefined),
        ),
      ).resolves.toBeDefined();
      expect(
        advisoryLockIndices(
          logged.statements,
          RECORDED_GRAPH_WRITE_ADVISORY_LOCK,
        ),
      ).toHaveLength(0);
    } finally {
      await logged.close();
    }
  });

  it("ordinary graph-merge uniqueness refuses an unfenced store backend", async () => {
    const logged = await createLoggedPostgresBackend();
    try {
      const store = createStore(uniquenessGraph, logged.backend);
      const unfencedTarget = unfencedLoggedBackend(logged).backend;
      logged.reset();
      await expect(
        storeRuntime(store).applyResolvedNodeUniqueness(
          // The member runs in the operation it is handed: one of a session
          // over the unfenced target, as a caller holding it would pass.
          enterOperation(openTransactionSession(unfencedTarget, "adopted")),
          {
            upserts: [
              {
                kind: "UniquelyNamedNode",
                id: "node-a",
                props: { name: "Alice" },
              },
            ],
            releases: [],
          },
          () => Promise.resolve(undefined),
        ),
      ).rejects.toThrow(
        expect.objectContaining({
          details: expect.objectContaining({
            code: "WRITE_FENCE_UNAVAILABLE",
          }) as unknown,
        }),
      );
      expect(logged.statements).toHaveLength(0);
    } finally {
      await logged.close();
    }
  });
});

describe("T15 — J1 a lock-only decision reads the memo of the session its lock was taken in", () => {
  it("updates the memo the held lock carries, and refuses a held lock paired with another session's memo before any statement", async () => {
    const logged = await createLoggedPostgresBackend();
    try {
      await logged.backend.transaction(async (target) => {
        // Two sessions' single-flight memos over one transaction, as two
        // capture scopes bind them; the locks run in an operation of the
        // first, as the Store's capture delegate runs them.
        const operation = enterTransactionOperation(target);
        const sessionMemo = createRecordedGraphLockMemo(
          operationSession(operation),
        );
        const otherSessionMemo = createRecordedGraphLockMemo(
          openTransactionSession(target, "adopted"),
        );
        const held = await lockRecordedGraphWrite(
          operation,
          "graph-a",
          sessionMemo,
        );
        expect(held.graphLocks).toBe(sessionMemo);

        // With no session memo named, the decision reads and updates the one
        // the held lock was taken into, and the other session's stays empty.
        const before = sessionMemo.get("graph-a");
        const decided = await lockRecordedGraphDecision(
          operation,
          "graph-a",
          held,
        );
        expect(decided.graphLocks).toBe(sessionMemo);
        expect(sessionMemo.get("graph-a")).not.toBe(before);
        expect(otherSessionMemo.size).toBe(0);

        logged.reset();
        await expect(
          lockRecordedGraphDecision(
            operation,
            "graph-a",
            held,
            otherSessionMemo,
          ),
        ).rejects.toBeInstanceOf(CompilerInvariantError);
        expect(logged.statements).toHaveLength(0);
        expect(otherSessionMemo.size).toBe(0);

        // The same pairing with a lock whose fence row is already advanced,
        // which the decision would otherwise hand back at no statement.
        await expect(
          lockRecordedGraphDecision(
            operation,
            "graph-a",
            decided,
            otherSessionMemo,
          ),
        ).rejects.toBeInstanceOf(CompilerInvariantError);
        expect(logged.statements).toHaveLength(0);
        expect(otherSessionMemo.size).toBe(0);
      });
    } finally {
      await logged.close();
    }
  });
});

describe("T15 — J1 a lock-only decision never takes a memo from another transaction's lock", () => {
  it("refuses a held lock earned on another transaction, before any statement on the deciding one", async () => {
    const first = await createLoggedPostgresBackend();
    const second = await createLoggedPostgresBackend();
    try {
      await first.backend.transaction(async (firstTarget) => {
        // An advanced fence in the first transaction's memo.
        const firstOperation = enterTransactionOperation(firstTarget);
        const firstMemo = createRecordedGraphLockMemo(
          operationSession(firstOperation),
        );
        const firstLock = await lockRecordedGraphDecision(
          firstOperation,
          "graph-a",
          undefined,
          firstMemo,
        );
        expect(firstLock.graphLocks).toBe(firstMemo);
        await second.backend.transaction(async (secondTarget) => {
          second.reset();
          await expect(
            lockRecordedGraphDecision(
              enterTransactionOperation(secondTarget),
              "graph-a",
              firstLock,
            ),
          ).rejects.toBeInstanceOf(CompilerInvariantError);
          expect(second.statements).toHaveLength(0);
        });
      });
    } finally {
      await first.close();
      await second.close();
    }
  });
});

describe("T15 — J1 a lock-only decision under another transaction's advanced fence, through a shared command port", () => {
  it("refuses that held lock, before any statement on either transaction", async () => {
    const first = await createLoggedPostgresBackend();
    const second = await createLoggedPostgresBackend();
    try {
      await first.backend.transaction(async (firstTarget) => {
        // An advanced fence in the first transaction's memo.
        const firstOperation = enterTransactionOperation(firstTarget);
        const firstMemo = createRecordedGraphLockMemo(
          operationSession(firstOperation),
        );
        const firstLock = await lockRecordedGraphDecision(
          firstOperation,
          "graph-a",
          undefined,
          firstMemo,
        );
        await second.backend.transaction(async (secondTarget) => {
          // A second, distinct transaction handle exposing the first
          // transaction's command-port object, as a custom adapter that
          // caches one port across its handles would. Built by hand: a
          // `deriveBackend` override would re-key that port to this session.
          const sharedPortTarget = new Proxy(secondTarget, {
            get: (handle, member): unknown =>
              member === "commands" ?
                firstTarget.commands
              : (Reflect.get(handle, member, handle) as unknown),
          });
          first.reset();
          second.reset();
          const outcome = await lockRecordedGraphDecision(
            enterTransactionOperation(sharedPortTarget),
            "graph-a",
            firstLock,
          ).then(
            (lock) =>
              lock === firstLock ? "held lock handed back" : "fenced anew",
            (error: unknown) =>
              error instanceof CompilerInvariantError ? "refused" : "other",
          );
          // The shared port's coordination is no evidence that the lock was
          // earned here: the memo it carries is the first transaction's, so
          // the second is refused rather than reading under that fence.
          expect({
            outcome,
            statements: first.statements.length + second.statements.length,
          }).toEqual({ outcome: "refused", statements: 0 });
        });
      });
    } finally {
      await first.close();
      await second.close();
    }
  });
});

describe("T15 — J1 a lock-only decision under another transaction's advanced fence taken with no memo, through a shared command port", () => {
  it("refuses the foreign lock before a decision statement", async () => {
    const first = await createLoggedPostgresBackend();
    const second = await createLoggedPostgresBackend();
    try {
      await first.backend.transaction(async (firstTarget) => {
        // An advanced fence taken with no memo: a lock that names no session.
        const firstOperation = enterTransactionOperation(firstTarget);
        const firstLock = await lockRecordedGraphDecision(
          firstOperation,
          "graph-a",
        );
        first.reset();
        await expect(
          lockRecordedGraphDecision(firstOperation, "graph-b", firstLock),
        ).rejects.toBeInstanceOf(CompilerInvariantError);
        await expect(
          lockRecordedGraphDecision(firstOperation, "graph-a", firstLock),
        ).resolves.toBe(firstLock);
        expect(first.statements).toHaveLength(0);

        await second.backend.transaction(async (secondTarget) => {
          // As in the case above, a distinct handle exposing the first
          // transaction's command-port object.
          const sharedPortTarget = new Proxy(secondTarget, {
            get: (handle, member): unknown =>
              member === "commands" ?
                firstTarget.commands
              : (Reflect.get(handle, member, handle) as unknown),
          });
          first.reset();
          second.reset();
          const outcome = await lockRecordedGraphDecision(
            enterTransactionOperation(sharedPortTarget),
            "graph-a",
            firstLock,
          ).then(
            (lock) =>
              lock === firstLock ? "held lock handed back" : "fenced anew",
            (error: unknown) =>
              error instanceof CompilerInvariantError ? "refused" : "other",
          );
          expect({
            outcome,
            statements: first.statements.length + second.statements.length,
          }).toEqual({ outcome: "refused", statements: 0 });
        });
      });
    } finally {
      await first.close();
      await second.close();
    }
  });
});

describe("T15 — J1 a shared root alone owns no keyed lock", () => {
  it("refuses a foreign lock before a decision on a sibling derived backend", async () => {
    const first = await createLoggedPostgresBackend();
    const second = await createLoggedPostgresBackend();
    try {
      await first.backend.transaction(async (firstTarget) => {
        const commands = firstTarget.commands;
        // Both custom backend surfaces descend from the same root. Their
        // statement functions are bound to two distinct transactions.
        const issuing = deriveBackend(first.backend, {
          commands,
          execute: firstTarget.execute,
        });
        const held = await lockRecordedGraphDecision(issuing, "graph-a");
        await second.backend.transaction(async (secondTarget) => {
          const sibling = deriveBackend(first.backend, {
            commands,
            execute: secondTarget.execute,
          });
          first.reset();
          second.reset();
          await expect(
            lockRecordedGraphDecision(sibling, "graph-a", held),
          ).rejects.toBeInstanceOf(CompilerInvariantError);
          await expect(
            lockRecordedGraphDecision(
              deriveBackend(issuing, {}),
              "graph-a",
              held,
            ),
          ).resolves.toBe(held);
          expect(first.statements).toHaveLength(0);
          expect(second.statements).toHaveLength(0);
        });
      });
    } finally {
      await first.close();
      await second.close();
    }
  });
});

describe("T15 — J1 a graph-lock memo serves only the transaction that filled it", () => {
  it("refuses another transaction's memo on every entry path, before any statement on the deciding one", async () => {
    const first = await createLoggedPostgresBackend();
    const second = await createLoggedPostgresBackend();
    try {
      await first.backend.transaction(async (firstTarget) => {
        // An advanced fence in the first transaction's memo.
        const firstOperation = enterTransactionOperation(firstTarget);
        const firstMemo = createRecordedGraphLockMemo(
          operationSession(firstOperation),
        );
        const firstLock = await lockRecordedGraphDecision(
          firstOperation,
          "graph-a",
          undefined,
          firstMemo,
        );
        await second.backend.transaction(async (secondTarget) => {
          const secondOperation = enterTransactionOperation(secondTarget);
          second.reset();
          // The memo named on its own, with no held lock.
          await expect(
            lockRecordedGraphDecision(
              secondOperation,
              "graph-a",
              undefined,
              firstMemo,
            ),
          ).rejects.toBeInstanceOf(CompilerInvariantError);
          // The memo and the lock it came with, together.
          await expect(
            lockRecordedGraphDecision(
              secondOperation,
              "graph-a",
              firstLock,
              firstMemo,
            ),
          ).rejects.toBeInstanceOf(CompilerInvariantError);
          // The plain write lock reads the same memo.
          await expect(
            lockRecordedGraphWrite(secondOperation, "graph-a", firstMemo),
          ).rejects.toBeInstanceOf(CompilerInvariantError);
          expect(second.statements).toHaveLength(0);
        });
      });
    } finally {
      await first.close();
      await second.close();
    }
  });
});

describe("T15 — J2 lockRecordedClock (via allocateRecordedCommit)", () => {
  const schema = createSqlSchema();

  it("SQLite factory: seed-upsert, no advisory lock", async () => {
    const logged = createLoggedSqliteBackend();
    try {
      logged.reset();
      await expect(
        withBackendWrite(logged.backend, (operation) =>
          allocateRecordedCommit(operation, schema, "graph-b", false),
        ),
      ).resolves.toBeDefined();
      expect(
        advisoryLockIndices(logged.statements, RECORDED_CLOCK_ADVISORY_LOCK),
      ).toHaveLength(0);
    } finally {
      await logged.close();
    }
  });

  it("PostgreSQL factory: advisory lock present", async () => {
    const logged = await createLoggedPostgresBackend();
    try {
      logged.reset();
      await expect(
        withBackendWrite(logged.backend, (operation) =>
          allocateRecordedCommit(operation, schema, "graph-b", false),
        ),
      ).resolves.toBeDefined();
      expect(
        advisoryLockIndices(logged.statements, RECORDED_CLOCK_ADVISORY_LOCK),
      ).toHaveLength(1);
    } finally {
      await logged.close();
    }
  });

  it("declared-advisory-only: advisory lock present", async () => {
    const logged = await createLoggedPostgresBackend({
      writeFence: ADVISORY_ONLY_CAPABILITIES,
    });
    try {
      logged.reset();
      await expect(
        withBackendWrite(logged.backend, (operation) =>
          allocateRecordedCommit(operation, schema, "graph-b", false),
        ),
      ).resolves.toBeDefined();
      expect(
        advisoryLockIndices(logged.statements, RECORDED_CLOCK_ADVISORY_LOCK),
      ).toHaveLength(1);
    } finally {
      await logged.close();
    }
  });

  it("declared {advisory, quiescent}: advisory lock present (advisory-lock never consults drain)", async () => {
    const logged = await createLoggedPostgresBackend({
      writeFence: { mechanism: "advisory", drain: "quiescent" },
    });
    try {
      logged.reset();
      await expect(
        withBackendWrite(logged.backend, (operation) =>
          allocateRecordedCommit(operation, schema, "graph-b", false),
        ),
      ).resolves.toBeDefined();
      expect(
        advisoryLockIndices(logged.statements, RECORDED_CLOCK_ADVISORY_LOCK),
      ).toHaveLength(1);
    } finally {
      await logged.close();
    }
  });

  it("declared {row, quiescent, wait}: fence row acquired against typegraph_fences, no advisory lock", async () => {
    const logged = await createLoggedPostgresBackend({
      writeFence: ROW_QUIESCENT_WAIT_CAPABILITIES,
    });
    try {
      logged.reset();
      await expect(
        withBackendWrite(logged.backend, (operation) =>
          allocateRecordedCommit(operation, schema, "graph-b", false),
        ),
      ).resolves.toBeDefined();
      expect(
        rowFenceAcquireIndices(
          logged.statements,
          RECORDED_CLOCK_ADVISORY_LOCK,
          "graph-b",
        ),
      ).toHaveLength(1);
      expect(
        advisoryLockIndices(logged.statements, RECORDED_CLOCK_ADVISORY_LOCK),
      ).toHaveLength(0);
    } finally {
      await logged.close();
    }
  });

  it.each([false, true] as const)(
    "declared {caller-serialized}: no advisory lock and no seed-UPSERT, regardless of ownsWriteLock (ownsWriteLock: %s)",
    async (ownsWriteLock) => {
      const logged = await createLoggedPostgresBackend({
        writeFence: { mechanism: "caller-serialized" },
      });
      try {
        logged.reset();
        await expect(
          withBackendWrite(logged.backend, (operation) =>
            allocateRecordedCommit(operation, schema, "graph-b", ownsWriteLock),
          ),
        ).resolves.toBeDefined();
        expect(
          advisoryLockIndices(logged.statements, RECORDED_CLOCK_ADVISORY_LOCK),
        ).toHaveLength(0);
        // Unlike `engine-serialized` (which skips the seed-UPSERT only when
        // `ownsWriteLock` is true), the seed-UPSERT is never taken here for
        // EITHER value — a `caller-serialized` promise is about the
        // deployment, not about which transaction opened this frame.
        expect(
          logged.statements.some((statement) =>
            statement.query.includes(
              "ON CONFLICT (graph_id) DO UPDATE SET revision = revision",
            ),
          ),
        ).toBe(false);
      } finally {
        await logged.close();
      }
    },
  );

  it("undeclared non-factory (postgres): refuses", async () => {
    const logged = await createLoggedPostgresBackend();
    try {
      const { writeFence: _writeFence, ...undeclared } =
        logged.backend.capabilities;
      const target = overlayCapabilities(logged.backend, undeclared);
      logged.reset();
      await expect(
        withBackendWrite(target, (operation) =>
          allocateRecordedCommit(operation, schema, "graph-b", false),
        ),
      ).rejects.toThrow(
        expect.objectContaining({
          details: expect.objectContaining({
            code: "WRITE_FENCE_UNAVAILABLE",
          }) as unknown,
        }),
      );
    } finally {
      await logged.close();
    }
  });
});

describe("T15 — J3 lockIdentityGraph", () => {
  it("SQLite factory: no advisory lock, no throw", async () => {
    const logged = createLoggedSqliteBackend();
    try {
      logged.reset();
      await expect(
        withBackendWrite(logged.backend, (operation) =>
          lockIdentityGraph(operation, "graph-c"),
        ),
      ).resolves.toBeUndefined();
      expect(
        advisoryLockIndices(logged.statements, IDENTITY_ADVISORY_LOCK),
      ).toHaveLength(0);
    } finally {
      await logged.close();
    }
  });

  it("PostgreSQL factory: advisory lock present", async () => {
    const logged = await createLoggedPostgresBackend();
    try {
      logged.reset();
      await expect(
        withBackendWrite(logged.backend, (operation) =>
          lockIdentityGraph(operation, "graph-c"),
        ),
      ).resolves.toBeUndefined();
      expect(
        advisoryLockIndices(logged.statements, IDENTITY_ADVISORY_LOCK),
      ).toHaveLength(1);
    } finally {
      await logged.close();
    }
  });

  it("declared-advisory-only: advisory lock present", async () => {
    const logged = await createLoggedPostgresBackend({
      writeFence: ADVISORY_ONLY_CAPABILITIES,
    });
    try {
      logged.reset();
      await expect(
        withBackendWrite(logged.backend, (operation) =>
          lockIdentityGraph(operation, "graph-c"),
        ),
      ).resolves.toBeUndefined();
      expect(
        advisoryLockIndices(logged.statements, IDENTITY_ADVISORY_LOCK),
      ).toHaveLength(1);
    } finally {
      await logged.close();
    }
  });

  it("declared {advisory, quiescent}: advisory lock present (advisory-lock never consults drain)", async () => {
    const logged = await createLoggedPostgresBackend({
      writeFence: { mechanism: "advisory", drain: "quiescent" },
    });
    try {
      logged.reset();
      await expect(
        withBackendWrite(logged.backend, (operation) =>
          lockIdentityGraph(operation, "graph-c"),
        ),
      ).resolves.toBeUndefined();
      expect(
        advisoryLockIndices(logged.statements, IDENTITY_ADVISORY_LOCK),
      ).toHaveLength(1);
    } finally {
      await logged.close();
    }
  });

  it("declared {row, quiescent, wait}: fence row acquired against typegraph_fences, no advisory lock", async () => {
    const logged = await createLoggedPostgresBackend({
      writeFence: ROW_QUIESCENT_WAIT_CAPABILITIES,
    });
    try {
      logged.reset();
      await expect(
        withBackendWrite(logged.backend, (operation) =>
          lockIdentityGraph(operation, "graph-c"),
        ),
      ).resolves.toBeUndefined();
      expect(
        rowFenceAcquireIndices(
          logged.statements,
          IDENTITY_ADVISORY_LOCK,
          "graph-c",
        ),
      ).toHaveLength(1);
      expect(
        advisoryLockIndices(logged.statements, IDENTITY_ADVISORY_LOCK),
      ).toHaveLength(0);
    } finally {
      await logged.close();
    }
  });

  it("declared {caller-serialized}: no advisory lock, no throw", async () => {
    const logged = await createLoggedPostgresBackend({
      writeFence: { mechanism: "caller-serialized" },
    });
    try {
      logged.reset();
      await expect(
        withBackendWrite(logged.backend, (operation) =>
          lockIdentityGraph(operation, "graph-c"),
        ),
      ).resolves.toBeUndefined();
      expect(
        advisoryLockIndices(logged.statements, IDENTITY_ADVISORY_LOCK),
      ).toHaveLength(0);
    } finally {
      await logged.close();
    }
  });

  it("undeclared non-factory (postgres): refuses", async () => {
    const logged = await createLoggedPostgresBackend();
    try {
      const { writeFence: _writeFence, ...undeclared } =
        logged.backend.capabilities;
      const target = overlayCapabilities(logged.backend, undeclared);
      await expect(
        withBackendWrite(target, (operation) =>
          lockIdentityGraph(operation, "graph-c"),
        ),
      ).rejects.toThrow(
        expect.objectContaining({
          details: expect.objectContaining({
            code: "WRITE_FENCE_UNAVAILABLE",
          }) as unknown,
        }),
      );
    } finally {
      await logged.close();
    }
  });
});

describe("T15 — J4 lockIdentityEnablementNodes", () => {
  const schema = createSqlSchema();

  it("SQLite factory: no table lock, no throw", async () => {
    const logged = createLoggedSqliteBackend();
    try {
      logged.reset();
      await expect(
        withBackendWrite(logged.backend, (operation) =>
          lockIdentityEnablementNodes(operation, schema),
        ),
      ).resolves.toBeUndefined();
      expect(tableLockIndices(logged.statements, "nodes")).toHaveLength(0);
    } finally {
      await logged.close();
    }
  });

  it("PostgreSQL factory: table lock present", async () => {
    const logged = await createLoggedPostgresBackend();
    try {
      logged.reset();
      // `LOCK TABLE` is only legal inside an explicit transaction block —
      // real callers always reach this site from inside one (identity
      // enablement runs under the backend's schema-write fence).
      await expect(
        logged.backend.transaction((tx) =>
          lockIdentityEnablementNodes(enterTransactionOperation(tx), schema),
        ),
      ).resolves.toBeUndefined();
      const lockStatements = logged.statements.filter(
        (statement) =>
          statement.query.includes("LOCK TABLE") &&
          statement.query.includes("nodes"),
      );
      expect(lockStatements).toHaveLength(1);
      // Pins the exact lock MODE this site takes — a mode swap (e.g. to
      // "access-exclusive") would still satisfy `tableLockIndices`'s
      // substring check but must fail here.
      expect(lockStatements[0]?.query).toBe(
        'LOCK TABLE "typegraph_nodes" IN SHARE MODE',
      );
    } finally {
      await logged.close();
    }
  });

  it("declared-advisory-only: refuses (needs drain: 'table-lock'), no LOCK TABLE", async () => {
    const logged = await createLoggedPostgresBackend({
      writeFence: ADVISORY_ONLY_CAPABILITIES,
    });
    try {
      logged.reset();
      await expect(
        withBackendWrite(logged.backend, (operation) =>
          lockIdentityEnablementNodes(operation, schema),
        ),
      ).rejects.toThrow(
        expect.objectContaining({
          details: expect.objectContaining({
            code: "WRITE_FENCE_UNAVAILABLE",
          }) as unknown,
        }),
      );
      expect(tableLockIndices(logged.statements, "nodes")).toHaveLength(0);
    } finally {
      await logged.close();
    }
  });

  it("declared {advisory, quiescent}: no throw, no LOCK TABLE (drain consulted before locking)", async () => {
    const logged = await createLoggedPostgresBackend({
      writeFence: { mechanism: "advisory", drain: "quiescent" },
    });
    try {
      logged.reset();
      await expect(
        withBackendWrite(logged.backend, (operation) =>
          lockIdentityEnablementNodes(operation, schema),
        ),
      ).resolves.toBeUndefined();
      expect(tableLockIndices(logged.statements, "nodes")).toHaveLength(0);
    } finally {
      await logged.close();
    }
  });

  it("declared {row, quiescent, wait}: no throw, no LOCK TABLE, no fence row acquired (a drain site is never keyed)", async () => {
    const logged = await createLoggedPostgresBackend({
      writeFence: ROW_QUIESCENT_WAIT_CAPABILITIES,
    });
    try {
      logged.reset();
      await expect(
        withBackendWrite(logged.backend, (operation) =>
          lockIdentityEnablementNodes(operation, schema),
        ),
      ).resolves.toBeUndefined();
      expect(tableLockIndices(logged.statements, "nodes")).toHaveLength(0);
      expect(logged.statements).toHaveLength(0);
    } finally {
      await logged.close();
    }
  });

  it("declared {caller-serialized}: no throw, no LOCK TABLE", async () => {
    const logged = await createLoggedPostgresBackend({
      writeFence: { mechanism: "caller-serialized" },
    });
    try {
      logged.reset();
      await expect(
        withBackendWrite(logged.backend, (operation) =>
          lockIdentityEnablementNodes(operation, schema),
        ),
      ).resolves.toBeUndefined();
      expect(tableLockIndices(logged.statements, "nodes")).toHaveLength(0);
    } finally {
      await logged.close();
    }
  });

  it("undeclared non-factory (postgres): refuses", async () => {
    const logged = await createLoggedPostgresBackend();
    try {
      const { writeFence: _writeFence, ...undeclared } =
        logged.backend.capabilities;
      const target = overlayCapabilities(logged.backend, undeclared);
      await expect(
        withBackendWrite(target, (operation) =>
          lockIdentityEnablementNodes(operation, schema),
        ),
      ).rejects.toThrow(
        expect.objectContaining({
          details: expect.objectContaining({
            code: "WRITE_FENCE_UNAVAILABLE",
          }) as unknown,
        }),
      );
    } finally {
      await logged.close();
    }
  });
});

/**
 * Seeds an identity-enabled graph with one live `different` assertion, then
 * physically drops the separation relation — the upgrade shape
 * `tests/identity-separation-upgrade-heal.test.ts` uses — so a subsequent
 * `ensureIdentitySchemaStorage(..., enablement: false, ...)` call detects
 * `separationMissing && rebuildRequired` and takes the FENCED branch that
 * calls `lockIdentityDdl` (J5).
 */
async function seedIdentityUpgrade(logged: LoggedBackend): Promise<void> {
  const [seeded] = await createStoreWithSchema(identityGraph, logged.backend);
  const alice = await seeded.nodes.Person.create(
    { name: "Alice" },
    { id: "alice" },
  );
  const bob = await seeded.nodes.Person.create({ name: "Bob" }, { id: "bob" });
  await seeded.identity.assertDifferent(alice, bob);
  await logged.execRaw("DROP TABLE typegraph_identity_separation");
}

/**
 * `ensureIdentitySchemaStorage` only takes the FENCED `provisionDerivedRelations`
 * branch (the one that calls `lockIdentityDdl`) when `recomputeDerivedRelations`
 * is supplied — absent, it takes the schema-commit branch instead
 * (`provisioningForCommit`, which hands DDL back as data for a caller's own
 * commit transaction to run, never calling `lockIdentityDdl` itself). This is
 * the same callback `store.ts:6350` supplies on the non-commit-gated path.
 */
function identityProvisioningOptions(
  schema: ReturnType<typeof createSqlSchema>,
  registry: ReturnType<typeof buildKindRegistry>,
) {
  return {
    graphId: identityGraph.id,
    enablement: false as const,
    registry,
    recomputeDerivedRelations: (entry: OperationEntry) =>
      rebuildIdentityClosureForContext(
        {
          graphId: identityGraph.id,
          registry,
          schema,
          sameIdAcrossKinds: "fold",
        },
        entry,
      ),
  };
}

describe("T15 — J5 lockIdentityDdl (via ensureIdentitySchemaStorage)", () => {
  const schema = createSqlSchema();
  const registry = buildKindRegistry(identityGraph);

  it("SQLite factory: no advisory lock, no throw", async () => {
    const logged = createLoggedSqliteBackend();
    try {
      await seedIdentityUpgrade(logged);
      logged.reset();
      await expect(
        ensureIdentitySchemaStorage(
          logged.backend,
          schema,
          identityProvisioningOptions(schema, registry),
        ),
      ).resolves.toBeDefined();
      expect(
        advisoryLockIndices(logged.statements, IDENTITY_DDL_ADVISORY_LOCK),
      ).toHaveLength(0);
    } finally {
      await logged.close();
    }
  });

  it("PostgreSQL factory: advisory lock present", async () => {
    const logged = await createLoggedPostgresBackend();
    try {
      await seedIdentityUpgrade(logged);
      logged.reset();
      await expect(
        ensureIdentitySchemaStorage(
          logged.backend,
          schema,
          identityProvisioningOptions(schema, registry),
        ),
      ).resolves.toBeDefined();
      expect(
        advisoryLockIndices(logged.statements, IDENTITY_DDL_ADVISORY_LOCK),
      ).toHaveLength(1);
    } finally {
      await logged.close();
    }
  });

  it("declared-advisory-only: advisory lock present", async () => {
    const logged = await createLoggedPostgresBackend();
    try {
      await seedIdentityUpgrade(logged);
      const target = overlayCapabilities(logged.backend, {
        ...logged.backend.capabilities,
        writeFence: ADVISORY_ONLY_CAPABILITIES,
      });
      logged.reset();
      await expect(
        ensureIdentitySchemaStorage(
          target,
          schema,
          identityProvisioningOptions(schema, registry),
        ),
      ).resolves.toBeDefined();
      expect(
        advisoryLockIndices(logged.statements, IDENTITY_DDL_ADVISORY_LOCK),
      ).toHaveLength(1);
    } finally {
      await logged.close();
    }
  });

  it("declared {advisory, quiescent}: advisory lock present (advisory-lock never consults drain)", async () => {
    const logged = await createLoggedPostgresBackend();
    try {
      await seedIdentityUpgrade(logged);
      const { writeFence: _writeFence, ...rest } = logged.backend.capabilities;
      const target = overlayCapabilities(logged.backend, {
        ...rest,
        writeFence: { mechanism: "advisory", drain: "quiescent" },
      });
      logged.reset();
      await expect(
        ensureIdentitySchemaStorage(
          target,
          schema,
          identityProvisioningOptions(schema, registry),
        ),
      ).resolves.toBeDefined();
      expect(
        advisoryLockIndices(logged.statements, IDENTITY_DDL_ADVISORY_LOCK),
      ).toHaveLength(1);
    } finally {
      await logged.close();
    }
  });

  it("declared {row, quiescent, wait}: fence row acquired against typegraph_fences, no advisory lock", async () => {
    const logged = await createLoggedPostgresBackend();
    try {
      await seedIdentityUpgrade(logged);
      const { writeFence: _writeFence, ...rest } = logged.backend.capabilities;
      const target = overlayCapabilities(logged.backend, {
        ...rest,
        writeFence: ROW_QUIESCENT_WAIT_CAPABILITIES,
      });
      logged.reset();
      await expect(
        ensureIdentitySchemaStorage(
          target,
          schema,
          identityProvisioningOptions(schema, registry),
        ),
      ).resolves.toBeDefined();
      expect(
        rowFenceAcquireIndices(
          logged.statements,
          IDENTITY_DDL_ADVISORY_LOCK,
          "0",
        ),
      ).toHaveLength(1);
      expect(
        advisoryLockIndices(logged.statements, IDENTITY_DDL_ADVISORY_LOCK),
      ).toHaveLength(0);
    } finally {
      await logged.close();
    }
  });

  it("declared {caller-serialized}: no advisory lock, no throw", async () => {
    const logged = await createLoggedPostgresBackend();
    try {
      await seedIdentityUpgrade(logged);
      const { writeFence: _writeFence, ...rest } = logged.backend.capabilities;
      const target = overlayCapabilities(logged.backend, {
        ...rest,
        writeFence: { mechanism: "caller-serialized" },
      });
      logged.reset();
      await expect(
        ensureIdentitySchemaStorage(
          target,
          schema,
          identityProvisioningOptions(schema, registry),
        ),
      ).resolves.toBeDefined();
      expect(
        advisoryLockIndices(logged.statements, IDENTITY_DDL_ADVISORY_LOCK),
      ).toHaveLength(0);
    } finally {
      await logged.close();
    }
  });

  it("undeclared non-factory (postgres): refuses", async () => {
    const logged = await createLoggedPostgresBackend();
    try {
      await seedIdentityUpgrade(logged);
      const { writeFence: _writeFence, ...undeclared } =
        logged.backend.capabilities;
      const target = overlayCapabilities(logged.backend, undeclared);
      logged.reset();
      await expect(
        ensureIdentitySchemaStorage(
          target,
          schema,
          identityProvisioningOptions(schema, registry),
        ),
      ).rejects.toThrow(
        expect.objectContaining({
          details: expect.objectContaining({
            code: "WRITE_FENCE_UNAVAILABLE",
          }) as unknown,
        }),
      );
    } finally {
      await logged.close();
    }
  });
});

describe("T15 — J6 drainUnfencedRowWriters (via openProvenanceStore)", () => {
  it("SQLite factory: no table lock, no throw", async () => {
    const logged = createLoggedSqliteBackend();
    try {
      logged.reset();
      await expect(
        openProvenanceStore(logged.backend, freshGraphId()),
      ).resolves.toBeDefined();
      expect(tableLockIndices(logged.statements, "nodes")).toHaveLength(0);
    } finally {
      await logged.close();
    }
  });

  it("PostgreSQL factory: table lock present", async () => {
    const logged = await createLoggedPostgresBackend();
    try {
      logged.reset();
      await expect(
        openProvenanceStore(logged.backend, freshGraphId()),
      ).resolves.toBeDefined();
      const lockStatements = logged.statements.filter(
        (statement) =>
          statement.query.includes("LOCK TABLE") &&
          statement.query.includes("nodes"),
      );
      expect(lockStatements).toHaveLength(1);
      // Pins the exact tables AND lock MODE this site takes — either a mode
      // swap or reverting to a single-table lock (which would reintroduce
      // the lock-upgrade deadlock `provenance-store.ts` documents) would
      // still satisfy `tableLockIndices`'s substring check but must fail
      // here.
      expect(lockStatements[0]?.query).toBe(
        'LOCK TABLE "typegraph_nodes", "typegraph_edges" IN SHARE ROW EXCLUSIVE MODE',
      );
    } finally {
      await logged.close();
    }
  });

  it("declared-advisory-only: refuses (needs drain: 'table-lock'), no LOCK TABLE", async () => {
    const logged = await createLoggedPostgresBackend({
      writeFence: ADVISORY_ONLY_CAPABILITIES,
    });
    try {
      logged.reset();
      await expect(
        openProvenanceStore(logged.backend, freshGraphId()),
      ).rejects.toThrow(
        expect.objectContaining({
          details: expect.objectContaining({
            code: "WRITE_FENCE_UNAVAILABLE",
          }) as unknown,
        }),
      );
      expect(tableLockIndices(logged.statements, "nodes")).toHaveLength(0);
    } finally {
      await logged.close();
    }
  });

  it("declared {advisory, quiescent}: no throw, no LOCK TABLE (drain consulted before locking)", async () => {
    const logged = await createLoggedPostgresBackend({
      writeFence: { mechanism: "advisory", drain: "quiescent" },
    });
    try {
      logged.reset();
      await expect(
        openProvenanceStore(logged.backend, freshGraphId()),
      ).resolves.toBeDefined();
      expect(tableLockIndices(logged.statements, "nodes")).toHaveLength(0);
    } finally {
      await logged.close();
    }
  });

  it("declared {row, quiescent, wait}: no throw, no LOCK TABLE (a drain site is never keyed)", async () => {
    const logged = await createLoggedPostgresBackend({
      writeFence: ROW_QUIESCENT_WAIT_CAPABILITIES,
    });
    try {
      logged.reset();
      await expect(
        openProvenanceStore(logged.backend, freshGraphId()),
      ).resolves.toBeDefined();
      expect(tableLockIndices(logged.statements, "nodes")).toHaveLength(0);
    } finally {
      await logged.close();
    }
  });

  it("declared {caller-serialized}: no throw, no LOCK TABLE", async () => {
    const logged = await createLoggedPostgresBackend({
      writeFence: { mechanism: "caller-serialized" },
    });
    try {
      logged.reset();
      await expect(
        openProvenanceStore(logged.backend, freshGraphId()),
      ).resolves.toBeDefined();
      expect(tableLockIndices(logged.statements, "nodes")).toHaveLength(0);
    } finally {
      await logged.close();
    }
  });

  it("undeclared non-factory (postgres): refuses", async () => {
    const logged = await createLoggedPostgresBackend();
    try {
      const { writeFence: _writeFence, ...undeclared } =
        logged.backend.capabilities;
      const target = overlayCapabilities(logged.backend, undeclared);
      await expect(openProvenanceStore(target, freshGraphId())).rejects.toThrow(
        expect.objectContaining({
          details: expect.objectContaining({
            code: "WRITE_FENCE_UNAVAILABLE",
          }) as unknown,
        }),
      );
    } finally {
      await logged.close();
    }
  });
});

/**
 * A mock `ContributionMaterializerDeps` exercising only J7/J8's fence — the
 * technique `tests/contribution-materializer.test.ts` already uses. Every
 * `execute`/`executeStatement`/`executeSchemaDdl` call is recorded as its
 * REAL rendered SQL (`renderPostgres`/`renderSqlite`), so "emitted SQL" is
 * asserted on genuine parameterized text without a live database.
 * `tableExists` reports `true` and `getMarkers`/the foreign-graph probe
 * report empty, so a successful rebuild always takes the RECREATE path —
 * the one path that takes both J7 and J8.
 */
function mockContributionDeps(
  fenceTarget: ContributionMaterializerDeps["fenceTarget"],
  statements: { query: string; params: readonly unknown[] }[],
): ContributionMaterializerDeps {
  function record(fragment: unknown): void {
    const rendered =
      fenceTarget.dialect === "postgres" ?
        renderPostgres(fragment as SqlFragment)
      : renderSqlite(fragment as SqlFragment);
    statements.push({ query: rendered.sql, params: rendered.params });
  }
  return {
    dialect: fenceTarget.dialect,
    fenceTarget,
    fulltextStrategy: fts5Strategy,
    fulltextTableName: "typegraph_node_fulltext",
    vectorStrategy: undefined,
    execDdl: () => Promise.resolve(),
    ensureMarkerTable: () => Promise.resolve(),
    getMarkers: () => Promise.resolve([]),
    recordMarker: () => Promise.resolve(),
    deleteMarker: () => Promise.resolve(),
    tableExists: () => Promise.resolve(true),
    schemaWriteTransaction: async (_graphId, fn) => {
      const tx = {
        execute: (query: unknown): Promise<readonly unknown[]> => {
          record(query);
          return Promise.resolve([]);
        },
        executeStatement: (query: unknown): Promise<void> => {
          record(query);
          return Promise.resolve();
        },
        executeSchemaDdl: (statement: string): Promise<void> => {
          statements.push({ query: statement, params: [] });
          return Promise.resolve();
        },
        recordContributionMaterialization: (): Promise<void> =>
          Promise.resolve(),
      };
      return fn(tx as never);
    },
  };
}

/** Whether any statement is the contribution-DDL advisory lock. */
function hasContributionAdvisoryLock(
  statements: readonly { query: string; params: readonly unknown[] }[],
): boolean {
  return statements.some(
    (statement) =>
      statement.query.includes("pg_advisory_xact_lock") &&
      (statement.query.includes(CONTRIBUTION_DDL_ADVISORY_LOCK) ||
        statement.params.includes(CONTRIBUTION_DDL_ADVISORY_LOCK)),
  );
}

/** Whether any statement is a `LOCK TABLE`. */
function hasTableLock(
  statements: readonly { query: string; params: readonly unknown[] }[],
): boolean {
  return statements.some((statement) => statement.query.includes("LOCK TABLE"));
}

/** Whether any statement is the contribution-DDL fence-row acquisition. */
function hasContributionRowFenceAcquire(
  statements: readonly { query: string; params: readonly unknown[] }[],
): boolean {
  const compositeKey = `${CONTRIBUTION_DDL_ADVISORY_LOCK}:0`;
  return statements.some(
    (statement) =>
      statement.query.includes("typegraph_fences") &&
      statement.query.includes("ON CONFLICT") &&
      statement.params.includes(compositeKey),
  );
}

/** The `tableNames` a hand-built `fenceTarget` needs for a `row` posture. */
const ROW_MOCK_TABLE_NAMES = {
  nodes: "typegraph_nodes",
  edges: "typegraph_edges",
  fulltext: "typegraph_node_fulltext",
  uniques: "typegraph_node_uniques",
  fences: "typegraph_fences",
} as const;

function rebuild(deps: ContributionMaterializerDeps) {
  const materializer = createContributionMaterializer(deps);
  return materializer.rebuildContribution("graph-fulltext", "fulltext", () =>
    Promise.resolve({ processed: 0, repopulated: 0, skipped: 0 }),
  );
}

describe("T15 — J7/J8 lockContributionDdl / lockSharedFulltextTable", () => {
  it("SQLite factory: no lock statements, no throw", async () => {
    const statements: { query: string; params: readonly unknown[] }[] = [];
    const deps = mockContributionDeps(
      {
        dialect: "sqlite",
        capabilities: {
          execution: {
            interactiveTransactions: true,
            atomicBatch: "none",
            unitOfWork: "interactive",
          },
          windowFunctions: true,
          writeFence: { mechanism: "engine-serialized" },
        },
      },
      statements,
    );
    await expect(rebuild(deps)).resolves.toBeDefined();
    expect(hasContributionAdvisoryLock(statements)).toBe(false);
    expect(hasTableLock(statements)).toBe(false);
  });

  it("PostgreSQL factory: contribution + table lock both present", async () => {
    const statements: { query: string; params: readonly unknown[] }[] = [];
    const deps = mockContributionDeps(
      {
        dialect: "postgres",
        capabilities: {
          execution: {
            interactiveTransactions: true,
            atomicBatch: "none",
            unitOfWork: "interactive",
          },
          windowFunctions: true,
          writeFence: { mechanism: "advisory", drain: "table-lock" },
        },
        fenceSql: postgresFenceSql,
      },
      statements,
    );
    await expect(rebuild(deps)).resolves.toBeDefined();
    expect(hasContributionAdvisoryLock(statements)).toBe(true);
    expect(hasTableLock(statements)).toBe(true);
    // Pins the exact lock MODE this site takes — a mode swap (e.g. to
    // "share") would still satisfy `hasTableLock`'s substring check but
    // must fail here.
    expect(
      statements.some(
        (statement) =>
          statement.query ===
          'LOCK TABLE "typegraph_node_fulltext" IN ACCESS EXCLUSIVE MODE',
      ),
    ).toBe(true);
  });

  it("declared-advisory-only: contribution lock present, no LOCK TABLE, refuses", async () => {
    const statements: { query: string; params: readonly unknown[] }[] = [];
    const deps = mockContributionDeps(
      {
        dialect: "postgres",
        capabilities: {
          execution: {
            interactiveTransactions: true,
            atomicBatch: "none",
            unitOfWork: "interactive",
          },
          windowFunctions: true,
          writeFence: { mechanism: "advisory", drain: "none" },
        },
        fenceSql: postgresFenceSql,
      },
      statements,
    );
    await expect(rebuild(deps)).rejects.toThrow(
      expect.objectContaining({
        details: expect.objectContaining({
          code: "WRITE_FENCE_UNAVAILABLE",
        }) as unknown,
      }),
    );
    expect(hasContributionAdvisoryLock(statements)).toBe(true);
    expect(hasTableLock(statements)).toBe(false);
  });

  it("declared {advisory, quiescent}: contribution lock present, no LOCK TABLE, no throw", async () => {
    const statements: { query: string; params: readonly unknown[] }[] = [];
    const deps = mockContributionDeps(
      {
        dialect: "postgres",
        capabilities: {
          execution: {
            interactiveTransactions: true,
            atomicBatch: "none",
            unitOfWork: "interactive",
          },
          windowFunctions: true,
          writeFence: { mechanism: "advisory", drain: "quiescent" },
        },
        fenceSql: postgresFenceSql,
      },
      statements,
    );
    await expect(rebuild(deps)).resolves.toBeDefined();
    expect(hasContributionAdvisoryLock(statements)).toBe(true);
    expect(hasTableLock(statements)).toBe(false);
  });

  it("declared {row, quiescent, wait}: fence row acquired against typegraph_fences, no advisory lock, no LOCK TABLE, no throw", async () => {
    const statements: { query: string; params: readonly unknown[] }[] = [];
    const deps = mockContributionDeps(
      {
        dialect: "postgres",
        capabilities: {
          execution: {
            interactiveTransactions: true,
            atomicBatch: "none",
            unitOfWork: "interactive",
          },
          windowFunctions: true,
          writeFence: ROW_QUIESCENT_WAIT_CAPABILITIES,
        },
        tableNames: ROW_MOCK_TABLE_NAMES,
      },
      statements,
    );
    await expect(rebuild(deps)).resolves.toBeDefined();
    expect(hasContributionRowFenceAcquire(statements)).toBe(true);
    expect(hasContributionAdvisoryLock(statements)).toBe(false);
    expect(hasTableLock(statements)).toBe(false);
  });

  it("declared {caller-serialized}: no lock statements, no throw", async () => {
    const statements: { query: string; params: readonly unknown[] }[] = [];
    const deps = mockContributionDeps(
      {
        dialect: "postgres",
        capabilities: {
          execution: {
            interactiveTransactions: true,
            atomicBatch: "none",
            unitOfWork: "interactive",
          },
          windowFunctions: true,
          writeFence: { mechanism: "caller-serialized" },
        },
        fenceSql: postgresFenceSql,
      },
      statements,
    );
    await expect(rebuild(deps)).resolves.toBeDefined();
    expect(hasContributionAdvisoryLock(statements)).toBe(false);
    expect(hasTableLock(statements)).toBe(false);
  });

  it("undeclared non-factory (postgres): refuses, no lock statement", async () => {
    const statements: { query: string; params: readonly unknown[] }[] = [];
    const deps = mockContributionDeps(
      {
        dialect: "postgres",
        capabilities: {
          execution: {
            interactiveTransactions: true,
            atomicBatch: "none",
            unitOfWork: "interactive",
          },
          windowFunctions: true,
        },
      },
      statements,
    );
    await expect(rebuild(deps)).rejects.toThrow(
      expect.objectContaining({
        details: expect.objectContaining({
          code: "WRITE_FENCE_UNAVAILABLE",
        }) as unknown,
      }),
    );
    expect(statements).toHaveLength(0);
  });
});

/**
 * A synthetic `TransactionBackend`, undeclared-non-factory in shape like
 * `mockContributionDeps`'s `fenceTarget`: only the two members
 * `lockPostgresTrustedImportTables` actually reads (`resolveWriteFencePlan`'s
 * `dialect`/`capabilities`/`fenceSql`, and `executeStatement`) are real: no
 * driver, no transaction. `executeStatement` records the rendered statement
 * the same way `mockContributionDeps`'s `record` does.
 */
function mockTrustedImportBackend(
  capabilities: TransactionBackend["capabilities"],
  statements: { query: string; params: readonly unknown[] }[],
): TransactionBackend {
  return {
    dialect: "postgres",
    capabilities,
    fenceSql: postgresFenceSql,
    executeStatement: (query: unknown): Promise<void> => {
      const rendered = renderPostgres(query as SqlFragment);
      statements.push({ query: rendered.sql, params: rendered.params });
      return Promise.resolve();
    },
  } as unknown as TransactionBackend;
}

const TRUSTED_IMPORT_TABLE_NAMES = Object.freeze({
  nodes: "typegraph_nodes",
  edges: "typegraph_edges",
});

describe("T15 — J18 lockPostgresTrustedImportTables", () => {
  it("PostgreSQL factory: table lock present, exact statement pinned", async () => {
    const statements: { query: string; params: readonly unknown[] }[] = [];
    const backend = mockTrustedImportBackend(
      {
        execution: {
          interactiveTransactions: true,
          atomicBatch: "none",
          unitOfWork: "interactive",
        },
        windowFunctions: true,
        writeFence: { mechanism: "advisory", drain: "table-lock" },
      },
      statements,
    );
    await lockPostgresTrustedImportTables(backend, TRUSTED_IMPORT_TABLE_NAMES);
    expect(hasTableLock(statements)).toBe(true);
    // Pins the exact statement text this site takes — byte-identical to what
    // it spelled inline before it started resolving the fence plan.
    expect(
      statements.some(
        (statement) =>
          statement.query ===
          'LOCK TABLE "typegraph_nodes", "typegraph_edges" IN ACCESS EXCLUSIVE MODE',
      ),
    ).toBe(true);
  });

  it("declared {advisory, quiescent}: no throw, no LOCK TABLE (drain consulted before locking)", async () => {
    const statements: { query: string; params: readonly unknown[] }[] = [];
    const backend = mockTrustedImportBackend(
      {
        execution: {
          interactiveTransactions: true,
          atomicBatch: "none",
          unitOfWork: "interactive",
        },
        windowFunctions: true,
        writeFence: { mechanism: "advisory", drain: "quiescent" },
      },
      statements,
    );
    await lockPostgresTrustedImportTables(backend, TRUSTED_IMPORT_TABLE_NAMES);
    expect(hasTableLock(statements)).toBe(false);
    expect(statements).toHaveLength(0);
  });

  it("declared {row, quiescent, wait}: no throw, no LOCK TABLE (a drain site is never keyed)", async () => {
    const statements: { query: string; params: readonly unknown[] }[] = [];
    const backend = mockTrustedImportBackend(
      {
        execution: {
          interactiveTransactions: true,
          atomicBatch: "none",
          unitOfWork: "interactive",
        },
        windowFunctions: true,
        writeFence: ROW_QUIESCENT_WAIT_CAPABILITIES,
      },
      statements,
    );
    await lockPostgresTrustedImportTables(backend, TRUSTED_IMPORT_TABLE_NAMES);
    expect(hasTableLock(statements)).toBe(false);
    expect(statements).toHaveLength(0);
  });

  it("declared {caller-serialized}: no throw, no LOCK TABLE", async () => {
    const statements: { query: string; params: readonly unknown[] }[] = [];
    const backend = mockTrustedImportBackend(
      {
        execution: {
          interactiveTransactions: true,
          atomicBatch: "none",
          unitOfWork: "interactive",
        },
        windowFunctions: true,
        writeFence: { mechanism: "caller-serialized" },
      },
      statements,
    );
    await lockPostgresTrustedImportTables(backend, TRUSTED_IMPORT_TABLE_NAMES);
    expect(hasTableLock(statements)).toBe(false);
    expect(statements).toHaveLength(0);
  });

  it("declared-advisory-only: refuses before any statement (WRITE_FENCE_UNAVAILABLE)", async () => {
    const statements: { query: string; params: readonly unknown[] }[] = [];
    const backend = mockTrustedImportBackend(
      {
        execution: {
          interactiveTransactions: true,
          atomicBatch: "none",
          unitOfWork: "interactive",
        },
        windowFunctions: true,
        writeFence: ADVISORY_ONLY_CAPABILITIES,
      },
      statements,
    );
    await expect(
      lockPostgresTrustedImportTables(backend, TRUSTED_IMPORT_TABLE_NAMES),
    ).rejects.toThrow(
      expect.objectContaining({
        details: expect.objectContaining({
          code: "WRITE_FENCE_UNAVAILABLE",
        }) as unknown,
      }),
    );
    expect(statements).toHaveLength(0);
  });

  it("undeclared non-factory: refuses before any statement", async () => {
    const statements: { query: string; params: readonly unknown[] }[] = [];
    const backend = mockTrustedImportBackend(
      {
        execution: {
          interactiveTransactions: true,
          atomicBatch: "none",
          unitOfWork: "interactive",
        },
        windowFunctions: true,
      },
      statements,
    );
    await expect(
      lockPostgresTrustedImportTables(backend, TRUSTED_IMPORT_TABLE_NAMES),
    ).rejects.toThrow(
      expect.objectContaining({
        details: expect.objectContaining({
          code: "WRITE_FENCE_UNAVAILABLE",
        }) as unknown,
      }),
    );
    expect(statements).toHaveLength(0);
  });
});

/**
 * T15 — the `writeFence` declaration itself: `requireWriteFence`'s
 * `drain`-keyed refusal, and `resolveWriteFencePlan`'s per-member
 * `WRITE_FENCE_SQL_UNAVAILABLE` refusals.
 *
 * Every target here is dialect `"postgres"` carrying `postgresFenceSql`, so
 * an `advisory` mechanism can actually resolve a `lock` plan — the mechanism
 * under test does not depend on which real dialect supplied the spelling.
 */
function writeFenceTestTarget(
  capabilities: BackendCapabilities,
): WriteFenceTarget {
  return { dialect: "postgres", capabilities, fenceSql: postgresFenceSql };
}

const MINIMAL_EXECUTION_CAPABILITIES: BackendCapabilities = Object.freeze({
  execution: Object.freeze({
    interactiveTransactions: true,
    atomicBatch: "none",
  }),
  windowFunctions: true,
});

describe("T15 — the writeFence declaration", () => {
  it('requireWriteFence under {advisory, quiescent} with "drain" returns the lock arm with drain quiescent, taking no statement itself', () => {
    const plan = resolveWriteFencePlan(
      writeFenceTestTarget({
        ...MINIMAL_EXECUTION_CAPABILITIES,
        writeFence: { mechanism: "advisory", drain: "quiescent" },
      }),
    );
    const fence = requireWriteFence(plan, "quiescent drain test", "drain");
    expect(fence).toEqual(
      expect.objectContaining({
        kind: "lock",
        drain: "quiescent",
      }),
    );
  });

  it('requireWriteFence under {advisory, none} with "drain" refuses, naming the drain', () => {
    const plan = resolveWriteFencePlan(
      writeFenceTestTarget({
        ...MINIMAL_EXECUTION_CAPABILITIES,
        writeFence: { mechanism: "advisory", drain: "none" },
      }),
    );
    let caught: unknown;
    try {
      requireWriteFence(plan, "none drain test", "drain");
    } catch (error) {
      caught = error;
    }
    expect(caught).toEqual(
      expect.objectContaining({
        details: expect.objectContaining({
          code: "WRITE_FENCE_UNAVAILABLE",
        }) as unknown,
      }),
    );
    expect((caught as Error).message).toContain('drain: "none"');
  });

  it('requireWriteFence under {advisory, quiescent} with "keyed" also returns the lock arm (keyed never consults drain)', () => {
    const plan = resolveWriteFencePlan(
      writeFenceTestTarget({
        ...MINIMAL_EXECUTION_CAPABILITIES,
        writeFence: { mechanism: "advisory", drain: "quiescent" },
      }),
    );
    expect(requireWriteFence(plan, "quiescent keyed test", "keyed")).toEqual(
      expect.objectContaining({ kind: "lock", drain: "quiescent" }),
    );
  });

  it("advisory + drain: table-lock with a fenceSql missing advisoryLockExpression refuses WRITE_FENCE_SQL_UNAVAILABLE naming that member", () => {
    let caught: unknown;
    try {
      resolveWriteFencePlan({
        dialect: "postgres",
        capabilities: {
          ...MINIMAL_EXECUTION_CAPABILITIES,
          writeFence: { mechanism: "advisory", drain: "table-lock" },
        },
        fenceSql: {
          isolationFactExpression: postgresFenceSql.isolationFactExpression,
          lockTables: postgresFenceSql.lockTables,
        } as unknown as typeof postgresFenceSql,
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toEqual(
      expect.objectContaining({
        details: expect.objectContaining({
          code: "WRITE_FENCE_SQL_UNAVAILABLE",
          member: "advisoryLockExpression",
        }) as unknown,
      }),
    );
    expect((caught as Error).message).toContain("advisoryLockExpression");
  });

  it("advisory + drain: table-lock with a fenceSql missing isolationFactExpression refuses WRITE_FENCE_SQL_UNAVAILABLE naming that member", () => {
    let caught: unknown;
    try {
      resolveWriteFencePlan({
        dialect: "postgres",
        capabilities: {
          ...MINIMAL_EXECUTION_CAPABILITIES,
          writeFence: { mechanism: "advisory", drain: "table-lock" },
        },
        fenceSql: {
          advisoryLockExpression: postgresFenceSql.advisoryLockExpression,
          lockTables: postgresFenceSql.lockTables,
        } as unknown as typeof postgresFenceSql,
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toEqual(
      expect.objectContaining({
        details: expect.objectContaining({
          code: "WRITE_FENCE_SQL_UNAVAILABLE",
          member: "isolationFactExpression",
        }) as unknown,
      }),
    );
    expect((caught as Error).message).toContain("isolationFactExpression");
  });

  it("advisory + drain: table-lock with a fenceSql missing lockTables refuses WRITE_FENCE_SQL_UNAVAILABLE naming that member and the drain", () => {
    let caught: unknown;
    try {
      resolveWriteFencePlan({
        dialect: "postgres",
        capabilities: {
          ...MINIMAL_EXECUTION_CAPABILITIES,
          writeFence: { mechanism: "advisory", drain: "table-lock" },
        },
        fenceSql: {
          advisoryLockExpression: postgresFenceSql.advisoryLockExpression,
          isolationFactExpression: postgresFenceSql.isolationFactExpression,
        } as unknown as typeof postgresFenceSql,
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toEqual(
      expect.objectContaining({
        details: expect.objectContaining({
          code: "WRITE_FENCE_SQL_UNAVAILABLE",
          member: "lockTables",
          drain: "table-lock",
        }) as unknown,
      }),
    );
    expect((caught as Error).message).toContain("lockTables");
  });

  it("advisory + drain: quiescent with the SAME fenceSql missing lockTables does NOT refuse (lockTables is only required by drain: table-lock)", () => {
    const plan = resolveWriteFencePlan({
      dialect: "postgres",
      capabilities: {
        ...MINIMAL_EXECUTION_CAPABILITIES,
        writeFence: { mechanism: "advisory", drain: "quiescent" },
      },
      fenceSql: {
        advisoryLockExpression: postgresFenceSql.advisoryLockExpression,
        isolationFactExpression: postgresFenceSql.isolationFactExpression,
      } as unknown as typeof postgresFenceSql,
    });
    expect(plan).toEqual(
      expect.objectContaining({ kind: "lock", drain: "quiescent" }),
    );
  });
});

/**
 * `resolveWriteFencePlan`'s runtime validation of a raw `writeFence` value —
 * exercised with JavaScript-shaped declarations (a string TypeScript's
 * discriminated union would reject at compile time, but a plain-JS backend
 * author or a value round-tripped through JSON can still supply at runtime).
 *
 * Mutation check: comment out the `mechanism` allowlist check inside
 * `validateWriteFenceDeclaration` (`src/backend/capabilities/write-fence.ts`)
 * — the first test below stops throwing (the invalid mechanism reaches the
 * switch's `default` arm, which then throws for a DIFFERENT reason, so the
 * `field: "mechanism"` assertion fails) — then restore it. Comment out the
 * `drain` allowlist check instead — the second test's target resolves a
 * `{ kind: "lock", drain: "orbiting" }` plan instead of throwing, which the
 * third assertion below (that no plan is ever returned) catches directly.
 */
function invalidWriteFenceTarget(writeFence: unknown): WriteFenceTarget {
  return writeFenceTestTarget({
    ...MINIMAL_EXECUTION_CAPABILITIES,
    writeFence: writeFence as WriteFenceDeclaration,
  });
}

describe("T15 — validateWriteFenceDeclaration: runtime validation of a JS-shaped declaration", () => {
  it('refuses an unrecognized "mechanism" string with WRITE_FENCE_DECLARATION_INVALID naming the field and the accepted values', () => {
    let caught: unknown;
    try {
      resolveWriteFencePlan(
        invalidWriteFenceTarget({ mechanism: "row-lock", drain: "table-lock" }),
      );
    } catch (error) {
      caught = error;
    }
    expect(caught).toEqual(
      expect.objectContaining({
        details: expect.objectContaining({
          code: "WRITE_FENCE_DECLARATION_INVALID",
          field: "mechanism",
          value: "row-lock",
          accepted: [
            "advisory",
            "row",
            "engine-serialized",
            "caller-serialized",
          ],
        }) as unknown,
      }),
    );
  });

  it('refuses an unrecognized "drain" string under mechanism: "advisory" with WRITE_FENCE_DECLARATION_INVALID naming the field, never resolving a plan (an invalid drain must never behave like "quiescent")', () => {
    let plan: unknown;
    let caught: unknown;
    try {
      plan = resolveWriteFencePlan(
        invalidWriteFenceTarget({ mechanism: "advisory", drain: "orbiting" }),
      );
    } catch (error) {
      caught = error;
    }
    expect(plan).toBeUndefined();
    expect(caught).toEqual(
      expect.objectContaining({
        details: expect.objectContaining({
          code: "WRITE_FENCE_DECLARATION_INVALID",
          field: "drain",
          value: "orbiting",
          accepted: ["table-lock", "quiescent", "none"],
        }) as unknown,
      }),
    );
  });

  it('refuses a "drain" key attached to mechanism: "engine-serialized" with WRITE_FENCE_DECLARATION_INVALID ("drain applies only to advisory")', () => {
    let caught: unknown;
    try {
      resolveWriteFencePlan(
        invalidWriteFenceTarget({
          mechanism: "engine-serialized",
          drain: "table-lock",
        }),
      );
    } catch (error) {
      caught = error;
    }
    expect(caught).toEqual(
      expect.objectContaining({
        details: expect.objectContaining({
          code: "WRITE_FENCE_DECLARATION_INVALID",
          field: "drain",
          mechanism: "engine-serialized",
        }) as unknown,
      }),
    );
    expect((caught as Error).message).toContain("applies only to");
  });

  it('refuses a "drain" key attached to mechanism: "caller-serialized" with WRITE_FENCE_DECLARATION_INVALID ("drain applies only to advisory")', () => {
    let caught: unknown;
    try {
      resolveWriteFencePlan(
        invalidWriteFenceTarget({
          mechanism: "caller-serialized",
          drain: "quiescent",
        }),
      );
    } catch (error) {
      caught = error;
    }
    expect(caught).toEqual(
      expect.objectContaining({
        details: expect.objectContaining({
          code: "WRITE_FENCE_DECLARATION_INVALID",
          field: "drain",
          mechanism: "caller-serialized",
        }) as unknown,
      }),
    );
  });

  it("createSqliteBackend refuses the same JS-shaped invalid declaration at construction, through the real factory entrypoint", () => {
    expect(() =>
      createLoggedSqliteBackend({
        writeFence: { mechanism: "row-lock", drain: "table-lock" },
      } as unknown as Partial<BackendCapabilities>),
    ).toThrow(
      expect.objectContaining({
        details: expect.objectContaining({
          code: "WRITE_FENCE_DECLARATION_INVALID",
          field: "mechanism",
        }) as unknown,
      }),
    );
  });

  it("createPostgresBackend refuses the same JS-shaped invalid declaration at construction, through the real factory entrypoint", async () => {
    await expect(
      createLoggedPostgresBackend({
        writeFence: { mechanism: "advisory", drain: "orbiting" },
      } as unknown as Partial<BackendCapabilities>),
    ).rejects.toEqual(
      expect.objectContaining({
        details: expect.objectContaining({
          code: "WRITE_FENCE_DECLARATION_INVALID",
          field: "drain",
        }) as unknown,
      }),
    );
  });
});
