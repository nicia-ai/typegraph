/**
 * Conformance coverage for the write-fence declaration: does a real backend
 * built from a given `mechanism`/`drain` pair actually behave the way that
 * declaration promises, end to end, rather than only at the level of the
 * pure `resolveWriteFencePlan`/`requireWriteFence` functions (already
 * covered exhaustively by `tests/lock-fence-plan.test.ts`)?
 *
 * Five configurations: this lane's own bundled backend (PostgreSQL resolves
 * `{advisory, table-lock}`; SQLite resolves `engine-serialized`), plus three
 * backends derived from `buildPostgresEngineProfile` through
 * `deriveEngineProfile` with `declaredCapabilities.writeFence` overridden —
 * `{advisory, quiescent}`, `{caller-serialized}`, and
 * `{advisory, none}`. Every derived case only applies on a PostgreSQL-dialect
 * lane (SQLite and libsql skip it: there is no SQLite equivalent of "a
 * PostgreSQL profile with a different drain").
 *
 * Three things are checked wherever the configuration makes them
 * meaningful: a keyed acquisition blocks a concurrent acquisition of the
 * same key, and the read that follows observes the previous holder's
 * commit; a drain site (the identity-enablement node
 * lock, `lockIdentityEnablementNodes`) takes the table lock under
 * `"table-lock"`, takes no statement under `"quiescent"`, and refuses naming
 * the drain under `"none"`; and the session's real isolation level reaches
 * the coordination token `lockRecordedGraphWrite` mints, which match-key
 * convergence later reads back.
 *
 * Two of those need genuinely independent physical connections to mean
 * anything (a single-process engine cannot demonstrate one session blocking
 * another), so they run only when `context.serverLaneConcurrency` is `true`
 * — the two server-PostgreSQL lanes registered against a real, provisioned
 * database (`pnpm test:postgres`), never the in-process PGlite lane. Rather
 * than provision a database of their own (this module is imported by every
 * lane's shared suite at once, so a module-scoped
 * `provisionPostgresTestDatabase` call would race every one of those lanes
 * over the SAME isolated database name), they reuse
 * `context.createSerializedBackend()` twice: two independent connections to
 * the CURRENT lane's own already-migrated database. Every other assertion
 * needs only one live PostgreSQL-dialect connection and runs on an
 * in-process PGlite client, so it exercises every PostgreSQL-dialect lane
 * (the Docker lane, the `postgres-js` lane, and the zero-Docker PGlite lane)
 * regardless of `serverLaneConcurrency`.
 *
 * `row` (the portable, non-advisory keyed fence) adds two more
 * configurations, both derived the same way. `{row, quiescent, wait}` — the
 * fences relation on a lock-based engine, so a second acquirer of one key
 * blocks exactly like an advisory lock — runs assertions 2 (freshness), 3
 * (drain) and 4 (isolation fact) on both an in-process PGlite connection and
 * a real server-lane connection, plus assertion 1 (mutual exclusion) on two
 * real server-lane connections; `capabilities.writeFence` is declared
 * directly on the connection at construction (a PGlite profile derivation
 * for the in-process case, `context.createSerializedBackend({ capabilities
 * })` for the server-lane case), never retrofitted onto an already-built
 * backend, because both cases only ever exercise a KEYED lock site that reads
 * `resolveWriteFencePlan` off the object it is handed directly.
 * `{row, quiescent, commit-time}` — the fences relation on an
 * optimistic-concurrency engine: at `REPEATABLE READ`, PostgreSQL blocks the
 * second acquirer of one key on the fence row's lock and, once the holder
 * commits, raises a serialization failure (SQLSTATE 40001) from that
 * acquirer's own acquiring statement rather than letting it proceed — this
 * needs a real engine's actual commit-conflict behavior under
 * `REPEATABLE READ` (real PostgreSQL, not a simulation), so it
 * runs only on two real server-lane connections, each forced to that
 * isolation by a `deriveBackend` decorator over `transaction`/
 * `transactionWithNative`: this configuration exercises the schema-version
 * write fence, which resolves its plan off a `WriteFenceTarget` closed over
 * at CONSTRUCTION — a member no later `deriveBackend` overlay can reach — so
 * `mechanism: "row"` has to be declared on the connection from the start,
 * through `createSerializedBackend`'s own `capabilities` option, exactly like
 * `{row, quiescent, wait}` above.
 *
 * Two more `{row, quiescent, commit-time}` tests cover the two TypeGraph-
 * owned transactions that acquire this same schema-commit fence row OUTSIDE
 * `runInWriteTransaction`: graph-template instantiation's row branch and
 * `runSchemaWriteTransaction` (behind `commitSchemaVersion` and its three
 * siblings), both in `src/backend/drizzle/postgres.ts`. Both open their own
 * `db.transaction(...)` directly, bypassing the `deriveBackend` isolation
 * override above, so each test instead sets `default_transaction_isolation`
 * on the connection actually under test through `executeRaw`. Neither
 * exposes a caller-controlled pause point mid-transaction the way a managed
 * write does, so contention is constructed deterministically by a holder
 * that acquires the identical fence row directly (`holdSchemaCommitFenceRow`)
 * rather than by racing two bare calls and hoping they overlap.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  createAdapterStoreWithSchema,
  defineGraph,
  defineNode,
} from "../../../src";
import {
  type FenceSql,
  resolveWriteFencePlan,
  type WriteFenceDeclaration,
} from "../../../src/backend/capabilities/write-fence";
import {
  assertGraphCommandConvergenceIsolation,
  carryGraphCommandPortSessionMetadata,
  mintGraphCommandCoordination,
  presentFenceEvidence,
} from "../../../src/backend/command-contract";
import { deriveBackend } from "../../../src/backend/derive-backend";
import { generateVectorlessPostgresMigrationSQL } from "../../../src/backend/drizzle/ddl";
import {
  createSqlBackend,
  deriveEngineProfile,
  type SqlEngineProfile,
} from "../../../src/backend/drizzle/engine";
import { type AnyPgTransaction } from "../../../src/backend/drizzle/execution/postgres-execution";
import { buildPostgresEngineProfile } from "../../../src/backend/drizzle/postgres";
import { postgresFenceSql } from "../../../src/backend/drizzle/postgres-fence-sql";
import {
  type AdapterBackend,
  type BackendCapabilities,
  type GraphBackend,
  type GraphCommandCoordination,
  type GraphCommandPort,
} from "../../../src/backend/types";
import {
  lockIdentityEnablementNodes,
  lockIdentityGraph,
} from "../../../src/identity/service-read";
import { createSqlSchema } from "../../../src/query/compiler/schema";
import { sql } from "../../../src/query/sql-fragment";
import { asCompiledRowsSql } from "../../../src/query/sql-intent";
import {
  instantiateGraphTemplate,
  registerGraphTemplate,
} from "../../../src/schema/graph-templates";
import { lockRecordedGraphWrite } from "../../../src/store/recorded-capture";
import {
  executeGraphCommand,
  isKeyedGraphWriteLock,
} from "../../../src/store/recorded-capture/clock";
import { withBackendWrite } from "../../../src/store/statements";
import { generateId } from "../../../src/utils/id";
import { requireDefined } from "../../../src/utils/presence";
import { createLoggedPgliteClient } from "../../lock-fence-test-utils";
import { enterTransactionOperation } from "../../test-utils";
import { type IntegrationTestContext } from "./test-context";

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, milliseconds);
  });
}

/**
 * The point at which a holder transaction's lock is known to be held: its
 * holder calls `markHeld()` right after the awaited lock statement returns,
 * which the driver reports only once the server has granted the lock inside
 * that still-open transaction.
 *
 * Every concurrency test below starts its contender only after this signal,
 * never after a fixed interval. A fixed interval races the holder's own
 * first statement — a cold connection's connect, authentication and (for
 * postgres-js) type fetch all land inside it — and when the holder loses,
 * the contender runs unopposed and the test reports a fence that "never
 * blocked" when nothing was holding it yet.
 */
function createHeldSignal(): Readonly<{
  held: Promise<void>;
  markHeld: () => void;
}> {
  let markHeld: (() => void) | undefined;
  const held = new Promise<void>((resolve) => {
    markHeld = resolve;
  });
  return { held, markHeld: requireDefined(markHeld) };
}

/**
 * Waits for `held`, failing instead of hanging when `holder` settles first:
 * a holder that throws before taking its lock surfaces that error, and one
 * that commits without ever signalling is reported as such.
 */
async function waitUntilHeld(
  held: Promise<void>,
  holder: Promise<unknown>,
): Promise<void> {
  await Promise.race([
    held,
    holder.then(() => {
      throw new Error(
        "The holder transaction finished before signalling that its lock was held.",
      );
    }),
  ]);
}

/**
 * Overrides a real `buildPostgresEngineProfile` result's declared write
 * fence through `deriveEngineProfile` — never a hand-copied profile
 * literal.
 */
function deriveWriteFenceProfile(
  base: SqlEngineProfile<AnyPgTransaction>,
  writeFence: WriteFenceDeclaration,
  fenceSqlOverride?: FenceSql,
): SqlEngineProfile<AnyPgTransaction> {
  return deriveEngineProfile(base, {
    declaredCapabilities: {
      ...base.declaredCapabilities,
      writeFence,
    },
    ...(fenceSqlOverride === undefined ? {} : { fenceSql: fenceSqlOverride }),
  });
}

function withAdvisoryDrainCapabilities(
  capabilities: BackendCapabilities,
  drain: Extract<WriteFenceDeclaration, { mechanism: "advisory" }>["drain"],
): BackendCapabilities {
  return {
    ...capabilities,
    writeFence: { mechanism: "advisory", drain },
  };
}

/**
 * Overrides an already-live backend's declared write fence in place, through
 * `deriveBackend` — never a spread — for the two real-connection tests below,
 * which have a ready-made `GraphBackend` from
 * `context.createSerializedBackend()` rather than the raw Drizzle database a
 * profile needs to be built from.
 *
 * `deriveBackend` decorates the ROOT object only: `transaction` still
 * delegates to the base factory's own closure, which builds its `tx`
 * argument from the capabilities it closed over at construction, not from
 * whatever this wrapper's `capabilities` property reports. So the override
 * also replaces `transaction` itself, deriving the SAME override onto the
 * `tx` handle the real implementation hands to its callback — every lock
 * site a test below reaches runs inside `backend.transaction(...)`, and
 * without this the override would never reach `resolveWriteFencePlan` at
 * all. Each level re-derives from its OWN base capabilities (root's, or the
 * live transaction's) rather than reusing one captured copy, so a real
 * transaction's own `execution.atomicBatch: "session"` fact survives the
 * override instead of being replaced by the root's `"none"`.
 */
function deriveAdvisoryDrainOverride(
  backend: GraphBackend,
  drain: Extract<WriteFenceDeclaration, { mechanism: "advisory" }>["drain"],
): GraphBackend {
  return deriveBackend(backend, {
    capabilities: withAdvisoryDrainCapabilities(backend.capabilities, drain),
    transaction: (fn, options) =>
      backend.transaction(
        (tx) =>
          fn(
            deriveBackend(tx, {
              capabilities: withAdvisoryDrainCapabilities(
                tx.capabilities,
                drain,
              ),
            }),
          ),
        options,
      ),
  });
}

type ConformanceStatement = Readonly<{
  query: string;
  params: readonly unknown[];
}>;

/**
 * Each case that calls `createConformancePostgresFixture` boots an in-process
 * PGlite, up to four in one test. On the server lanes those cases run in the
 * default project, whose budget is sized for statements against a running
 * server, not for WASM Postgres boots under file-parallel load.
 */
const PGLITE_FIXTURE_TIMEOUT_MS = 60_000;

/**
 * A real, in-process PostgreSQL-dialect connection (PGlite, no Docker), built
 * from the one shared capture primitive
 * (`tests/lock-fence-test-utils.ts`'s `createLoggedPgliteClient`) rather than
 * a second, independent driver-patch-plus-logger implementation — as a
 * profile rather than a backend, so a test can derive it through
 * `deriveEngineProfile` afterward. Seeded with
 * `generateVectorlessPostgresMigrationSQL`, the same DDL source
 * `buildPostgresEngineProfile`'s own `{ vector: false }` call below declares
 * this backend runs without.
 */
async function createConformancePostgresFixture(): Promise<
  Readonly<{
    profile: SqlEngineProfile<AnyPgTransaction>;
    statements: ConformanceStatement[];
    close: () => Promise<void>;
  }>
> {
  const { db, statements, close } = await createLoggedPgliteClient({
    ddl: generateVectorlessPostgresMigrationSQL(),
  });
  const profile = buildPostgresEngineProfile(db, { vector: false });
  return { profile, statements, close };
}

function capturedLockTableStatement(
  statements: readonly ConformanceStatement[],
): boolean {
  return statements.some((statement) => statement.query.includes("LOCK TABLE"));
}

/**
 * The one `{row, quiescent, wait}` declaration every test in that group below
 * derives its backend from: a lock-based fences relation, so a second
 * acquirer of one key blocks exactly like an advisory lock.
 */
const ROW_QUIESCENT_WAIT_WRITE_FENCE: Extract<
  WriteFenceDeclaration,
  { mechanism: "row" }
> = { mechanism: "row", drain: "quiescent", conflict: "wait" };

/**
 * The one `{row, quiescent, commit-time}` declaration the assertion-5 group
 * below derives its backend from: an optimistic-concurrency fences relation,
 * where PostgreSQL at `REPEATABLE READ` blocks the second acquirer of one
 * key on the fence row and raises a serialization failure from that
 * acquirer's own acquiring statement once the holder commits, rather than
 * letting both proceed — the owner then retries the loser to success.
 */
const ROW_QUIESCENT_COMMIT_TIME_WRITE_FENCE: Extract<
  WriteFenceDeclaration,
  { mechanism: "row" }
> = { mechanism: "row", drain: "quiescent", conflict: "commit-time" };

/**
 * The keyed-exclusion namespace `acquireSchemaWriteFence` (the schema-commit
 * side) and graph-template instantiation's row branch (the
 * `instantiateStatement` dep) both acquire under `mechanism: "row"` —
 * `src/backend/drizzle/postgres.ts`'s private `SCHEMA_COMMIT_FENCE_NAMESPACE`.
 * Held here as a literal, the way this file already spells physical table
 * names (`typegraph_nodes`) directly elsewhere: the two tests below
 * deliberately acquire the IDENTICAL fence row those two production call
 * sites acquire, to construct genuine contention on it deterministically
 * rather than hoping two real calls happen to overlap in time.
 */
const SCHEMA_COMMIT_FENCE_NAMESPACE = "typegraph:schema-commit";

/**
 * Opens a transaction on `backend` that acquires the schema-commit fence row
 * for `graphId` — the SAME row `acquireSchemaWriteFence` and graph-template
 * instantiation's row branch acquire — calls `markHeld` once the acquisition
 * statement has returned, and holds the row until `holdOpen` resolves.
 *
 * Neither `commitSchemaVersion` nor `instantiateGraphTemplate` exposes a
 * caller-controlled pause point mid-transaction the way a managed node/edge
 * write does (which the store-owned-create test above pauses through its own
 * callback, per the module doc comment's assertion-5 paragraph): both are one
 * opaque call from open to commit. This reproduces their exact acquisition
 * statement instead, so the two tests below can hold the identical row a
 * concurrent instantiation or commit would contend on.
 */
async function holdSchemaCommitFenceRow(
  backend: AdapterBackend<unknown>,
  graphId: string,
  holdOpen: Promise<void>,
  markHeld: () => void,
): Promise<void> {
  await backend.transaction(async (tx) => {
    const plan = resolveWriteFencePlan(tx);
    if (plan.kind !== "row") {
      throw new Error(
        `Expected a row-mechanism write fence to hold, got "${plan.kind}".`,
      );
    }
    await tx.execute(
      asCompiledRowsSql(
        plan.sql.acquireKeyed(SCHEMA_COMMIT_FENCE_NAMESPACE, graphId),
      ),
    );
    markHeld();
    await holdOpen;
  });
}

/**
 * Forces every transaction `backend` opens — through either `transaction` or
 * `transactionWithNative` — to REPEATABLE READ, regardless of what the
 * caller requests (a store-owned write asks for none). Real PostgreSQL fails
 * a second writer of a row another transaction has just committed a change
 * to with a genuine `40001` on the conflicting statement the instant it
 * unblocks, rather than waiting for it and applying cleanly the way READ
 * COMMITTED does — the engine behavior a `conflict: "commit-time"`
 * declaration promises, and what `optimistic-retry` exists to recover from.
 *
 * `capabilities.writeFence` itself is never touched here: it must be
 * declared on `backend` at CONSTRUCTION (`createSerializedBackend`'s own
 * `capabilities` option, below), because the schema-version write fence this
 * configuration exercises resolves its plan off a `WriteFenceTarget` closed
 * over when the backend was built — a member no later `deriveBackend`
 * overlay can reach, unlike the keyed sites `deriveAdvisoryDrainOverride`
 * above overrides, which read `resolveWriteFencePlan` off the object they are
 * handed directly.
 */
function deriveRepeatableReadTransactions(
  backend: AdapterBackend<unknown>,
): AdapterBackend<unknown> {
  return deriveBackend(backend, {
    transaction: (fn, options) =>
      backend.transaction(fn, {
        ...options,
        isolationLevel: "repeatable_read",
      }),
    transactionWithNative: (fn, options) =>
      backend.transactionWithNative(fn, {
        ...options,
        isolationLevel: "repeatable_read",
      }),
  });
}

/**
 * The one node kind the assertion-5 store-owned-create tests below share —
 * unconstrained and history-off, so the only fence a managed create on it
 * ever takes is the schema-version write fence every schema-managed write
 * takes regardless of history or revision tracking.
 */
const ConformanceOptimisticPerson = defineNode("ConformancePerson", {
  schema: z.object({ name: z.string() }),
});

export function registerWriteFenceConformanceIntegrationTests(
  context: IntegrationTestContext,
): void {
  describe("write-fence conformance: mechanism and drain, end to end", () => {
    it("resolves this lane's own bundled mechanism and drain", () => {
      const backend = context.getBackend();
      const plan = resolveWriteFencePlan(backend);
      const expectedPlan =
        backend.dialect === "postgres" ?
          { kind: "lock", drain: "table-lock" }
        : { kind: "engine-serialized" };
      expect(plan).toMatchObject(expectedPlan);
    });

    it("the identity-enablement drain site behaves per the bundled mechanism", async () => {
      const backend = context.getBackend();
      const schema = createSqlSchema();
      const attempt =
        backend.dialect === "sqlite" ?
          withBackendWrite(backend, (operation) =>
            lockIdentityEnablementNodes(operation, schema),
          )
        : backend.transaction((tx) =>
            lockIdentityEnablementNodes(enterTransactionOperation(tx), schema),
          );
      await expect(attempt).resolves.toBeUndefined();
    });

    it(
      'derived PostgreSQL profile {advisory, quiescent}: resolves "quiescent" and the drain site takes no table lock',
      { timeout: PGLITE_FIXTURE_TIMEOUT_MS },
      async (ctx) => {
        if (context.getBackend().dialect !== "postgres") {
          ctx.skip();
          return;
        }
        const fixture = await createConformancePostgresFixture();
        try {
          const backend = createSqlBackend(
            deriveWriteFenceProfile(fixture.profile, {
              mechanism: "advisory",
              drain: "quiescent",
            }),
          );
          expect(resolveWriteFencePlan(backend)).toEqual(
            expect.objectContaining({
              kind: "lock",
              drain: "quiescent",
            }),
          );

          fixture.statements.splice(0);
          const schema = createSqlSchema();
          await backend.transaction((tx) =>
            lockIdentityEnablementNodes(enterTransactionOperation(tx), schema),
          );
          expect(capturedLockTableStatement(fixture.statements)).toBe(false);
        } finally {
          await fixture.close();
        }
      },
    );

    it(
      'derived PostgreSQL profile {caller-serialized}: resolves "caller-serialized" and the drain site takes no statement',
      { timeout: PGLITE_FIXTURE_TIMEOUT_MS },
      async (ctx) => {
        if (context.getBackend().dialect !== "postgres") {
          ctx.skip();
          return;
        }
        const fixture = await createConformancePostgresFixture();
        try {
          const backend = createSqlBackend(
            deriveWriteFenceProfile(fixture.profile, {
              mechanism: "caller-serialized",
            }),
          );
          expect(resolveWriteFencePlan(backend)).toEqual({
            kind: "caller-serialized",
          });

          fixture.statements.splice(0);
          const schema = createSqlSchema();
          await backend.transaction((tx) =>
            lockIdentityEnablementNodes(enterTransactionOperation(tx), schema),
          );
          expect(
            fixture.statements.some(
              (statement) =>
                statement.query.includes("LOCK TABLE") ||
                statement.query.includes("pg_advisory"),
            ),
          ).toBe(false);
        } finally {
          await fixture.close();
        }
      },
    );

    it(
      'derived PostgreSQL profile {advisory, none}: resolves "none" and the drain site refuses, naming the drain',
      { timeout: PGLITE_FIXTURE_TIMEOUT_MS },
      async (ctx) => {
        if (context.getBackend().dialect !== "postgres") {
          ctx.skip();
          return;
        }
        const fixture = await createConformancePostgresFixture();
        try {
          const backend = createSqlBackend(
            deriveWriteFenceProfile(fixture.profile, {
              mechanism: "advisory",
              drain: "none",
            }),
          );
          expect(resolveWriteFencePlan(backend)).toEqual(
            expect.objectContaining({
              kind: "lock",
              drain: "none",
            }),
          );

          const schema = createSqlSchema();
          await expect(
            backend.transaction((tx) =>
              lockIdentityEnablementNodes(
                enterTransactionOperation(tx),
                schema,
              ),
            ),
          ).rejects.toEqual(
            expect.objectContaining({
              details: expect.objectContaining({
                code: "WRITE_FENCE_UNAVAILABLE",
              }) as unknown,
            }),
          );
        } finally {
          await fixture.close();
        }
      },
    );

    it(
      "the session's real isolation reaches the coordination token for every advisory-mechanism config, and never for caller-serialized",
      { timeout: PGLITE_FIXTURE_TIMEOUT_MS },
      async (ctx) => {
        if (context.getBackend().dialect !== "postgres") {
          ctx.skip();
          return;
        }
        const advisoryDrains: readonly Extract<
          WriteFenceDeclaration,
          { mechanism: "advisory" }
        >["drain"][] = ["table-lock", "quiescent", "none"];
        for (const drain of advisoryDrains) {
          const fixture = await createConformancePostgresFixture();
          try {
            const backend = createSqlBackend(
              deriveWriteFenceProfile(fixture.profile, {
                mechanism: "advisory",
                drain,
              }),
            );
            const graphId = `write-fence-conformance-${generateId()}`;
            await backend.transaction(async (tx) => {
              let received: GraphCommandCoordination | undefined;
              const realPort = requireDefined(tx.commands);
              const port: GraphCommandPort = {
                session: realPort.session,
                execute(command, execution) {
                  if (execution.coordination !== "none") {
                    received = execution.coordination;
                  }
                  return realPort.execute(command, execution);
                },
              };
              carryGraphCommandPortSessionMetadata(realPort, port);
              const operation = enterTransactionOperation(
                deriveBackend(tx, { commands: port }),
              );
              const lock = await lockRecordedGraphWrite(
                operation,
                graphId,
                undefined,
              );
              await executeGraphCommand(
                operation,
                {
                  kind: "node.create",
                  plan: {
                    entity: "node",
                    params: {
                      graphId,
                      kind: "FenceProbe",
                      id: "probe",
                      props: {},
                    },
                    idGenerated: true,
                    mode: { kind: "ordinary" },
                    claims: [],
                    projections: [],
                  },
                },
                { graphId, lock },
              );
              const coordination = requireDefined(
                received,
                "an advisory-mechanism command always receives coordination",
              );
              expect(
                presentFenceEvidence(
                  realPort,
                  coordination,
                  graphId,
                  "post-fence-commits",
                ),
              ).toEqual(
                expect.objectContaining({
                  decision: "admitted",
                  acquisition: expect.objectContaining({
                    isolation: "read_committed",
                  }) as unknown,
                }),
              );
            });
          } finally {
            await fixture.close();
          }
        }

        const fixture = await createConformancePostgresFixture();
        try {
          const backend = createSqlBackend(
            deriveWriteFenceProfile(fixture.profile, {
              mechanism: "caller-serialized",
            }),
          );
          await backend.transaction(async (tx) => {
            const lock = await lockRecordedGraphWrite(
              enterTransactionOperation(tx),
              `write-fence-conformance-${generateId()}`,
              undefined,
            );
            // No key was ever acquired, so there is nothing to certify: a
            // caller-serialized mechanism never mints a coordination token.
            expect(isKeyedGraphWriteLock(lock)).toBe(false);
          });
        } finally {
          await fixture.close();
        }
      },
    );

    it(
      "a target with no isolationFactExpression refuses at construction, and an uncertified coordination refuses convergence",
      { timeout: PGLITE_FIXTURE_TIMEOUT_MS },
      async (ctx) => {
        if (context.getBackend().dialect !== "postgres") {
          ctx.skip();
          return;
        }
        const fixture = await createConformancePostgresFixture();
        try {
          const incompleteFenceSql = {
            advisoryLockExpression: postgresFenceSql.advisoryLockExpression,
            lockTables: postgresFenceSql.lockTables,
          } as unknown as FenceSql;

          // `createSqlBackend` resolves the write-fence plan eagerly at
          // construction (the same gate that lets both bundled factories
          // refuse an incomplete `fenceSql` before a caller can reach it), so
          // this declaration never produces a usable backend to test
          // `lockRecordedGraphWrite` against — the refusal is synchronous,
          // right here.
          expect(() =>
            createSqlBackend(
              deriveWriteFenceProfile(
                fixture.profile,
                { mechanism: "advisory", drain: "table-lock" },
                incompleteFenceSql,
              ),
            ),
          ).toThrow(
            expect.objectContaining({
              details: expect.objectContaining({
                code: "WRITE_FENCE_SQL_UNAVAILABLE",
                member: "isolationFactExpression",
              }) as unknown,
            }),
          );

          // A coordination that never had a real isolation fact read into it
          // (exactly what the target above could never have produced, since it
          // cannot even be constructed) fails match-key convergence's own gate
          // the same way — the fact never reaches the token, so convergence
          // never trusts it. Any working command port demonstrates the gate;
          // this reuses the fixture's own default-declared backend rather than
          // building a third one.
          const backend = createSqlBackend(fixture.profile);
          const uncertified = mintGraphCommandCoordination(
            backend.commands,
            "write-fence-conformance-uncertified",
            { isolation: "unknown", fenceRow: "advanced" },
          );
          expect(() => {
            assertGraphCommandConvergenceIsolation(
              backend.commands,
              "write-fence-conformance-uncertified",
              uncertified,
            );
          }).toThrow(
            expect.objectContaining({
              details: expect.objectContaining({
                code: "MATCH_KEY_CONVERGENCE_REQUIRES_FRESH_SNAPSHOT",
              }) as unknown,
            }),
          );
        } finally {
          await fixture.close();
        }
      },
    );

    describe("server-lane concurrency (requires genuinely independent connections: a single process cannot demonstrate one session blocking another)", () => {
      it("a keyed advisory acquisition blocks a concurrent acquisition of the same key and then sees its commit, under every advisory-mechanism drain", async (ctx) => {
        if (
          context.getBackend().dialect !== "postgres" ||
          !context.serverLaneConcurrency
        ) {
          ctx.skip();
          return;
        }
        const advisoryDrains: readonly Extract<
          WriteFenceDeclaration,
          { mechanism: "advisory" }
        >["drain"][] = ["table-lock", "quiescent", "none"];
        for (const drain of advisoryDrains) {
          const connectionA = await context.createSerializedBackend();
          const connectionB = await context.createSerializedBackend();
          try {
            const backendA = deriveAdvisoryDrainOverride(
              connectionA.backend,
              drain,
            );
            const backendB = deriveAdvisoryDrainOverride(
              connectionB.backend,
              drain,
            );
            const graphId = `write-fence-conformance-${generateId()}`;
            const nodeId = generateId();
            const marker = generateId();

            // The two transactions below share ONE key (`graphId`), so if
            // the advisory lock genuinely excludes a concurrent acquisition
            // of that key, B cannot even start reading until A commits —
            // sequential `await`s on two backends could never distinguish
            // that from B simply running after A finished on its own.
            // Mutation-proven: deleting the `acquireKeyed` call from
            // `lockIdentityGraph`'s `lock` arm (`src/identity/service-read.ts`)
            // left `stillBlocked` false, since nothing then stopped B's
            // transaction from starting immediately.
            let releaseHolder: (() => void) | undefined;
            const holdLockOpen = new Promise<void>((resolve) => {
              releaseHolder = resolve;
            });
            let holderFinished = false;
            const { held, markHeld } = createHeldSignal();
            const holderTransaction = backendA
              .transaction(async (tx) => {
                // The override must reach the transaction handle the lock
                // site actually resolves, not only the root proxy.
                expect(resolveWriteFencePlan(tx)).toMatchObject({ drain });
                await lockIdentityGraph(enterTransactionOperation(tx), graphId);
                await tx.execute(
                  asCompiledRowsSql(sql`
                    INSERT INTO typegraph_nodes
                      (graph_id, kind, id, props, created_at, updated_at)
                    VALUES
                      ('write-fence-conformance', 'ConformanceProbe', ${nodeId}, ${JSON.stringify({ marker })}::jsonb, now(), now())
                  `),
                );
                markHeld();
                await holdLockOpen;
              })
              .then(() => {
                holderFinished = true;
              });

            // Connection B races only once connection A's advisory lock is
            // held (see `createHeldSignal`).
            await waitUntilHeld(held, holderTransaction);

            const readerTransaction = backendB.transaction(async (tx) => {
              await lockIdentityGraph(enterTransactionOperation(tx), graphId);
              const rows = await tx.execute<{ props: { marker: string } }>(
                asCompiledRowsSql(sql`
                  SELECT props FROM typegraph_nodes
                  WHERE graph_id = 'write-fence-conformance' AND id = ${nodeId}
                `),
              );
              return rows[0]?.props.marker;
            });

            const stillBlocked = await Promise.race([
              readerTransaction.then(() => false),
              delay(300).then(() => true),
            ]);
            // Snapshot and release before asserting, exactly as the
            // table-lock test below does: a failing `expect` must never
            // leave connection A parked on `holdLockOpen` forever.
            const holderFinishedBeforeRelease = holderFinished;
            releaseHolder?.();
            await holderTransaction;
            const markerSeenByReader = await readerTransaction;

            expect(stillBlocked).toBe(true);
            expect(holderFinishedBeforeRelease).toBe(false);
            expect(holderFinished).toBe(true);
            expect(markerSeenByReader).toBe(marker);
          } finally {
            await connectionA.close();
            await connectionB.close();
          }
        }
      });

      it("a table-lock drain blocks a concurrent row writer until the holder commits", async (ctx) => {
        if (
          context.getBackend().dialect !== "postgres" ||
          !context.serverLaneConcurrency
        ) {
          ctx.skip();
          return;
        }
        const connectionA = await context.createSerializedBackend();
        const connectionB = await context.createSerializedBackend();
        try {
          const backendA = connectionA.backend;
          const backendB = connectionB.backend;
          const schema = createSqlSchema();
          const nodeId = generateId();

          let releaseHolder: (() => void) | undefined;
          const holdLockOpen = new Promise<void>((resolve) => {
            releaseHolder = resolve;
          });
          let holderFinished = false;
          const { held, markHeld } = createHeldSignal();
          const holderTransaction = backendA
            .transaction(async (tx) => {
              await lockIdentityEnablementNodes(
                enterTransactionOperation(tx),
                schema,
              );
              markHeld();
              await holdLockOpen;
            })
            .then(() => {
              holderFinished = true;
            });

          // Connection B races only once connection A's `LOCK TABLE` is held
          // (see `createHeldSignal`).
          await waitUntilHeld(held, holderTransaction);

          const writerTransaction = backendB.transaction((tx) =>
            tx.execute(
              asCompiledRowsSql(sql`
                INSERT INTO typegraph_nodes
                  (graph_id, kind, id, props, created_at, updated_at)
                VALUES
                  ('write-fence-conformance', 'ConformanceProbe', ${nodeId}, '{}'::jsonb, now(), now())
              `),
            ),
          );

          const stillBlocked = await Promise.race([
            writerTransaction.then(() => false),
            delay(300).then(() => true),
          ]);
          // Snapshot before releasing: if the drain never actually blocked
          // (a broken guard), `writerTransaction` already settled above and
          // holding the lock open any longer serves nothing. Releasing and
          // awaiting both transactions BEFORE any assertion — rather than
          // after — means a failing `expect` below never leaves connection
          // A's transaction parked on `holdLockOpen` forever, which would
          // otherwise hang this test's `finally` on a connection that can
          // never close.
          const holderFinishedBeforeRelease = holderFinished;
          releaseHolder?.();
          await holderTransaction;
          await writerTransaction;

          expect(stillBlocked).toBe(true);
          expect(holderFinishedBeforeRelease).toBe(false);
          expect(holderFinished).toBe(true);
        } finally {
          await connectionA.close();
          await connectionB.close();
        }
      });
    });

    describe("row mechanism: {row, quiescent, wait} and {row, quiescent, commit-time}", () => {
      it(
        'derived PostgreSQL profile {row, quiescent, wait} on PGlite: resolves "row"/"wait"; a read after re-acquiring a key observes the previous holder\'s commit (assertion 2), the drain site takes no table lock under "quiescent" (assertion 3), and the session\'s real isolation reaches the coordination token (assertion 4)',
        { timeout: PGLITE_FIXTURE_TIMEOUT_MS },
        async (ctx) => {
          if (context.getBackend().dialect !== "postgres") {
            ctx.skip();
            return;
          }
          const fixture = await createConformancePostgresFixture();
          try {
            const backend = createSqlBackend(
              deriveWriteFenceProfile(
                fixture.profile,
                ROW_QUIESCENT_WAIT_WRITE_FENCE,
              ),
            );
            expect(resolveWriteFencePlan(backend)).toEqual(
              expect.objectContaining({
                kind: "row",
                drain: "quiescent",
                conflict: "wait",
              }),
            );

            // Assertion 2: a transaction that re-acquires the SAME key
            // observes the write the previous holder already committed.
            const graphId = `write-fence-conformance-row-${generateId()}`;
            const nodeId = generateId();
            const marker = generateId();
            await backend.transaction(async (tx) => {
              await lockIdentityGraph(enterTransactionOperation(tx), graphId);
              await tx.execute(
                asCompiledRowsSql(sql`
                  INSERT INTO typegraph_nodes
                    (graph_id, kind, id, props, created_at, updated_at)
                  VALUES
                    ('write-fence-conformance', 'ConformanceProbe', ${nodeId}, ${JSON.stringify({ marker })}::jsonb, now(), now())
                `),
              );
            });
            const observedMarker = await backend.transaction(async (tx) => {
              await lockIdentityGraph(enterTransactionOperation(tx), graphId);
              const rows = await tx.execute<{ props: { marker: string } }>(
                asCompiledRowsSql(sql`
                  SELECT props FROM typegraph_nodes
                  WHERE graph_id = 'write-fence-conformance' AND id = ${nodeId}
                `),
              );
              return rows[0]?.props.marker;
            });
            expect(observedMarker).toBe(marker);

            // Assertion 3: drain "quiescent" — a table-lock site takes no
            // statement.
            fixture.statements.splice(0);
            const schema = createSqlSchema();
            await backend.transaction((tx) =>
              lockIdentityEnablementNodes(
                enterTransactionOperation(tx),
                schema,
              ),
            );
            expect(capturedLockTableStatement(fixture.statements)).toBe(false);

            // Assertion 4: the session's real isolation reaches the
            // coordination token `lockRecordedGraphWrite` mints — the row
            // mechanism's `isolationFactExpression` rides the SAME acquisition
            // statement `postgresFenceSql` already supplies.
            await backend.transaction(async (tx) => {
              let received: GraphCommandCoordination | undefined;
              const realPort = requireDefined(tx.commands);
              const port: GraphCommandPort = {
                session: realPort.session,
                execute(command, execution) {
                  if (execution.coordination !== "none") {
                    received = execution.coordination;
                  }
                  return realPort.execute(command, execution);
                },
              };
              carryGraphCommandPortSessionMetadata(realPort, port);
              const operation = enterTransactionOperation(
                deriveBackend(tx, { commands: port }),
              );
              const lock = await lockRecordedGraphWrite(
                operation,
                graphId,
                undefined,
              );
              await executeGraphCommand(
                operation,
                {
                  kind: "node.create",
                  plan: {
                    entity: "node",
                    params: {
                      graphId,
                      kind: "FenceProbe",
                      id: "probe",
                      props: {},
                    },
                    idGenerated: true,
                    mode: { kind: "ordinary" },
                    claims: [],
                    projections: [],
                  },
                },
                { graphId, lock },
              );
              const coordination = requireDefined(
                received,
                "a row-mechanism command always receives coordination",
              );
              expect(
                presentFenceEvidence(
                  realPort,
                  coordination,
                  graphId,
                  "post-fence-commits",
                ),
              ).toEqual(
                expect.objectContaining({
                  decision: "admitted",
                  acquisition: expect.objectContaining({
                    isolation: "read_committed",
                  }) as unknown,
                }),
              );
            });
          } finally {
            await fixture.close();
          }
        },
      );

      it('{row, quiescent, wait} on the server lane: resolves "row"/"wait" on a real connection; a read after re-acquiring a key observes the previous holder\'s commit (assertion 2), the drain site under "quiescent" resolves cleanly (assertion 3 — the "no LOCK TABLE statement" proof itself runs above, on PGlite, which supports statement capture), and the session\'s real isolation reaches the coordination token (assertion 4)', async (ctx) => {
        if (
          context.getBackend().dialect !== "postgres" ||
          !context.serverLaneConcurrency
        ) {
          ctx.skip();
          return;
        }
        const connection = await context.createSerializedBackend({
          capabilities: { writeFence: ROW_QUIESCENT_WAIT_WRITE_FENCE },
        });
        try {
          const backend = connection.backend;
          expect(resolveWriteFencePlan(backend)).toEqual(
            expect.objectContaining({
              kind: "row",
              drain: "quiescent",
              conflict: "wait",
            }),
          );

          const graphId = `write-fence-conformance-row-server-${generateId()}`;
          const nodeId = generateId();
          const marker = generateId();
          await backend.transaction(async (tx) => {
            await lockIdentityGraph(enterTransactionOperation(tx), graphId);
            await tx.execute(
              asCompiledRowsSql(sql`
                INSERT INTO typegraph_nodes
                  (graph_id, kind, id, props, created_at, updated_at)
                VALUES
                  ('write-fence-conformance', 'ConformanceProbe', ${nodeId}, ${JSON.stringify({ marker })}::jsonb, now(), now())
              `),
            );
          });
          const observedMarker = await backend.transaction(async (tx) => {
            await lockIdentityGraph(enterTransactionOperation(tx), graphId);
            const rows = await tx.execute<{ props: { marker: string } }>(
              asCompiledRowsSql(sql`
                SELECT props FROM typegraph_nodes
                WHERE graph_id = 'write-fence-conformance' AND id = ${nodeId}
              `),
            );
            return rows[0]?.props.marker;
          });
          expect(observedMarker).toBe(marker);

          const schema = createSqlSchema();
          await expect(
            backend.transaction((tx) =>
              lockIdentityEnablementNodes(
                enterTransactionOperation(tx),
                schema,
              ),
            ),
          ).resolves.toBeUndefined();

          await backend.transaction(async (tx) => {
            let received: GraphCommandCoordination | undefined;
            const realPort = requireDefined(tx.commands);
            const port: GraphCommandPort = {
              session: realPort.session,
              execute(command, execution) {
                if (execution.coordination !== "none") {
                  received = execution.coordination;
                }
                return realPort.execute(command, execution);
              },
            };
            carryGraphCommandPortSessionMetadata(realPort, port);
            const operation = enterTransactionOperation(
              deriveBackend(tx, { commands: port }),
            );
            const lock = await lockRecordedGraphWrite(
              operation,
              graphId,
              undefined,
            );
            await executeGraphCommand(
              operation,
              {
                kind: "node.create",
                plan: {
                  entity: "node",
                  params: {
                    graphId,
                    kind: "FenceProbe",
                    id: "probe",
                    props: {},
                  },
                  idGenerated: true,
                  mode: { kind: "ordinary" },
                  claims: [],
                  projections: [],
                },
              },
              { graphId, lock },
            );
            const coordination = requireDefined(
              received,
              "a row-mechanism command always receives coordination",
            );
            expect(
              presentFenceEvidence(
                realPort,
                coordination,
                graphId,
                "post-fence-commits",
              ),
            ).toEqual(
              expect.objectContaining({
                decision: "admitted",
                acquisition: expect.objectContaining({
                  isolation: "read_committed",
                }) as unknown,
              }),
            );
          });
        } finally {
          await connection.close();
        }
      });

      describe("server-lane concurrency (requires genuinely independent connections: a single process cannot demonstrate one session blocking another)", () => {
        it("row/quiescent/wait: a keyed row acquisition blocks a concurrent acquisition of the same key and then sees its commit (assertion 1, scoped to waiting mechanisms)", async (ctx) => {
          if (
            context.getBackend().dialect !== "postgres" ||
            !context.serverLaneConcurrency
          ) {
            ctx.skip();
            return;
          }
          const connectionA = await context.createSerializedBackend({
            capabilities: { writeFence: ROW_QUIESCENT_WAIT_WRITE_FENCE },
          });
          const connectionB = await context.createSerializedBackend({
            capabilities: { writeFence: ROW_QUIESCENT_WAIT_WRITE_FENCE },
          });
          try {
            const backendA = connectionA.backend;
            const backendB = connectionB.backend;
            const graphId = `write-fence-conformance-row-${generateId()}`;
            const nodeId = generateId();
            const marker = generateId();

            // Warm the fence row for this key BEFORE the concurrency phase,
            // uncontended, and let it commit. A real deployment's fence row
            // is essentially always already committed by the time a second
            // writer contends for it; acquiring a brand-new key below would
            // make the holder's acquisition a speculative INSERT, which
            // PostgreSQL blocks a conflicting concurrent INSERT against
            // regardless of the row's ON CONFLICT action — so this exact
            // test would pass even if `acquireKeyed`'s `DO UPDATE` were
            // replaced with a `DO NOTHING` that takes no row lock on an
            // existing row. Warming the row first forces the holder's
            // acquisition onto the `DO UPDATE` arm actually under test.
            await backendA.transaction((tx) =>
              lockIdentityGraph(enterTransactionOperation(tx), graphId),
            );

            let releaseHolder: (() => void) | undefined;
            const holdLockOpen = new Promise<void>((resolve) => {
              releaseHolder = resolve;
            });
            let holderFinished = false;
            const { held, markHeld } = createHeldSignal();
            const holderTransaction = backendA
              .transaction(async (tx) => {
                expect(resolveWriteFencePlan(tx)).toMatchObject({
                  kind: "row",
                  conflict: "wait",
                });
                await lockIdentityGraph(enterTransactionOperation(tx), graphId);
                await tx.execute(
                  asCompiledRowsSql(sql`
                    INSERT INTO typegraph_nodes
                      (graph_id, kind, id, props, created_at, updated_at)
                    VALUES
                      ('write-fence-conformance', 'ConformanceProbe', ${nodeId}, ${JSON.stringify({ marker })}::jsonb, now(), now())
                  `),
                );
                markHeld();
                await holdLockOpen;
              })
              .then(() => {
                holderFinished = true;
              });

            // Connection B races only once connection A's fence row is held
            // (see `createHeldSignal`).
            await waitUntilHeld(held, holderTransaction);

            const readerTransaction = backendB.transaction(async (tx) => {
              await lockIdentityGraph(enterTransactionOperation(tx), graphId);
              const rows = await tx.execute<{ props: { marker: string } }>(
                asCompiledRowsSql(sql`
                  SELECT props FROM typegraph_nodes
                  WHERE graph_id = 'write-fence-conformance' AND id = ${nodeId}
                `),
              );
              return rows[0]?.props.marker;
            });

            const stillBlocked = await Promise.race([
              readerTransaction.then(() => false),
              delay(300).then(() => true),
            ]);
            const holderFinishedBeforeRelease = holderFinished;
            releaseHolder?.();
            await holderTransaction;
            const markerSeenByReader = await readerTransaction;

            expect(stillBlocked).toBe(true);
            expect(holderFinishedBeforeRelease).toBe(false);
            expect(holderFinished).toBe(true);
            expect(markerSeenByReader).toBe(marker);
          } finally {
            await connectionA.close();
            await connectionB.close();
          }
        });

        it("row/quiescent/commit-time under REPEATABLE READ: two concurrent store-owned creates acquire the same fence row, the second blocks and then fails with a serialization failure once the holder commits, and the owner retries it to success within budget, with hooks observed exactly once (assertion 5)", async (ctx) => {
          if (
            context.getBackend().dialect !== "postgres" ||
            !context.serverLaneConcurrency
          ) {
            ctx.skip();
            return;
          }
          const connectionA = await context.createSerializedBackend({
            capabilities: { writeFence: ROW_QUIESCENT_COMMIT_TIME_WRITE_FENCE },
          });
          const connectionB = await context.createSerializedBackend({
            capabilities: { writeFence: ROW_QUIESCENT_COMMIT_TIME_WRITE_FENCE },
          });
          try {
            const backendA = deriveRepeatableReadTransactions(
              connectionA.backend,
            );
            const backendB = deriveRepeatableReadTransactions(
              connectionB.backend,
            );
            expect(backendA.capabilities.execution.unitOfWork).toBe(
              "optimistic-retry",
            );
            expect(backendB.capabilities.execution.unitOfWork).toBe(
              "optimistic-retry",
            );

            const graph = defineGraph({
              id: `write-fence-conformance-optimistic-${generateId()}`,
              nodes: {
                ConformancePerson: { type: ConformanceOptimisticPerson },
              },
              edges: {},
            });

            // Bootstrap the schema through A first: B joins the SAME,
            // already-committed schema version rather than racing A to
            // commit it, so the only conflict under test below is the WRITE
            // fence, never the schema commit.
            const [storeA] = await createAdapterStoreWithSchema(
              graph,
              backendA,
            );
            const starts: number[] = [];
            const ends: number[] = [];
            const errors: Error[] = [];
            const [storeB] = await createAdapterStoreWithSchema(
              graph,
              backendB,
              {
                hooks: {
                  onOperationStart: (opContext) =>
                    starts.push(opContext.attempt ?? 1),
                  onOperationEnd: () => ends.push(1),
                  onError: (_opContext, error) => errors.push(error),
                },
              },
            );

            const holderNodeId = generateId();
            const conflictingNodeId = generateId();

            // A holds the fence row open past its own create by staying
            // inside an explicit `store.transaction`, using the same
            // hold-then-observe idiom as every other concurrency test in
            // this file — deterministic, rather than hoping two bare
            // `Promise.all`-launched creates happen to overlap.
            let releaseHolder: (() => void) | undefined;
            const holdLockOpen = new Promise<void>((resolve) => {
              releaseHolder = resolve;
            });
            let holderFinished = false;
            const { held, markHeld } = createHeldSignal();
            const holderTransaction = storeA
              .transaction(async (tx) => {
                await tx.nodes.ConformancePerson.create(
                  { name: "holder" },
                  { id: holderNodeId },
                );
                markHeld();
                await holdLockOpen;
              })
              .then(() => {
                holderFinished = true;
              });

            // Connection B races only once connection A's nested create —
            // and with it the fence row it acquires — has landed (see
            // `createHeldSignal`).
            await waitUntilHeld(held, holderTransaction);

            const conflictingCreate = storeB.nodes.ConformancePerson.create(
              { name: "loser" },
              { id: conflictingNodeId },
            );

            const stillBlocked = await Promise.race([
              conflictingCreate.then(() => false),
              delay(300).then(() => true),
            ]);
            const holderFinishedBeforeRelease = holderFinished;
            releaseHolder?.();
            await holderTransaction;

            // B's attempt was genuinely blocked on A's held fence row
            // (proving the two acquisitions actually contended on ONE key),
            // and once A committed, B's blocked statement woke to a real
            // REPEATABLE READ serialization failure on the very next
            // statement. The only way `conflictingCreate` resolves rather
            // than rejects with `TransactionConflictError` after that is
            // that `runInWriteTransaction` retried the whole unit and its
            // second attempt — a fresh transaction opened past A's commit —
            // succeeded.
            const conflictingCreated = await conflictingCreate;
            expect(conflictingCreated.id).toBe(conflictingNodeId);

            expect(stillBlocked).toBe(true);
            expect(holderFinishedBeforeRelease).toBe(false);
            expect(holderFinished).toBe(true);
            // The internal retry lives entirely inside `runInWriteTransaction`:
            // the outer operation-hook boundary wraps the whole (possibly
            // replayed) unit, so `onOperationStart`/`onOperationEnd` fire
            // exactly once each on B, exactly as they do under the
            // "interactive" tier.
            expect(starts).toEqual([1]);
            expect(ends).toEqual([1]);
            expect(errors).toEqual([]);
            expect(
              await storeB.nodes.ConformancePerson.getById(
                conflictingCreated.id,
              ),
            ).toBeDefined();
          } finally {
            await connectionA.close();
            await connectionB.close();
          }
        });

        it("row/quiescent/commit-time under REPEATABLE READ: a graph-template instantiation blocked on a concurrently held fence row is replayed to success, with no raw serialization failure escaping (assertion 5, graph-template instantiation)", async (ctx) => {
          if (
            context.getBackend().dialect !== "postgres" ||
            !context.serverLaneConcurrency
          ) {
            ctx.skip();
            return;
          }
          const connectionA = await context.createSerializedBackend({
            capabilities: { writeFence: ROW_QUIESCENT_COMMIT_TIME_WRITE_FENCE },
          });
          const connectionB = await context.createSerializedBackend({
            capabilities: { writeFence: ROW_QUIESCENT_COMMIT_TIME_WRITE_FENCE },
          });
          try {
            const backendA = connectionA.backend;
            const backendB = connectionB.backend;
            expect(backendB.capabilities.execution.unitOfWork).toBe(
              "optimistic-retry",
            );
            // `instantiateGraphTemplate`'s row branch opens its own
            // `db.transaction(...)` directly (`src/backend/drizzle/postgres.ts`),
            // bypassing whatever isolation `backend.transaction(...)` would
            // otherwise be asked for — so the CONNECTION's own session default
            // is what has to be REPEATABLE READ for a blocked acquisition to
            // fail at commit-time rather than quietly proceed once unblocked.
            await requireDefined(backendB.executeRaw)(
              "SET default_transaction_isolation = 'repeatable read'",
              [],
            );

            const sourceGraph = defineGraph({
              id: `write-fence-conformance-template-source-${generateId()}`,
              nodes: {
                ConformancePerson: { type: ConformanceOptimisticPerson },
              },
              edges: {},
            });
            const [source] = await createAdapterStoreWithSchema(
              sourceGraph,
              backendA,
            );
            const template = await registerGraphTemplate(backendA, {
              templateId: `write-fence-conformance-template-${generateId()}`,
              reconciled: source.reconciledSchema,
            });
            const targetGraphId = `write-fence-conformance-template-target-${generateId()}`;

            let releaseHolder: (() => void) | undefined;
            const holdLockOpen = new Promise<void>((resolve) => {
              releaseHolder = resolve;
            });
            let holderFinished = false;
            const { held, markHeld } = createHeldSignal();
            const holderTransaction = holdSchemaCommitFenceRow(
              backendA,
              targetGraphId,
              holdLockOpen,
              markHeld,
            ).then(() => {
              holderFinished = true;
            });

            // Connection B races only once connection A's fence row is held
            // (see `createHeldSignal`).
            await waitUntilHeld(held, holderTransaction);

            const conflictingInstantiate = instantiateGraphTemplate(backendB, {
              template,
              graphId: targetGraphId,
            });

            const stillBlocked = await Promise.race([
              conflictingInstantiate.then(() => false),
              delay(300).then(() => true),
            ]);
            const holderFinishedBeforeRelease = holderFinished;
            releaseHolder?.();
            await holderTransaction;

            // B's instantiation was genuinely blocked on A's held fence row,
            // and once A committed, B's blocked acquisition woke to a real
            // REPEATABLE READ serialization failure. The only way this
            // resolves "ready" rather than rejecting with a raw driver error
            // is that the graph-template row branch retried the whole unit
            // — open, fence-row acquisition, CTE — and its second attempt,
            // opened past A's commit, succeeded.
            const result = await conflictingInstantiate;

            expect(stillBlocked).toBe(true);
            expect(holderFinishedBeforeRelease).toBe(false);
            expect(holderFinished).toBe(true);
            expect(result.status).toBe("ready");
            expect(result.schema.version).toBe(1);

            // Final-state check: re-instantiating the SAME template onto the
            // SAME graph converges on the identical schema hash rather than
            // erroring or drifting — proof the replayed attempt's rows
            // committed exactly once, not partially or twice.
            const converged = await instantiateGraphTemplate(backendA, {
              template,
              graphId: targetGraphId,
            });
            expect(converged.status).toBe("ready");
            expect(converged.schema.schema_hash).toBe(
              result.schema.schema_hash,
            );
          } finally {
            await connectionA.close();
            await connectionB.close();
          }
        });

        it("row/quiescent/commit-time under REPEATABLE READ: an initial schema commit blocked on a concurrently held fence row is replayed to success, with no raw serialization failure escaping (assertion 5, initial schema commit)", async (ctx) => {
          if (
            context.getBackend().dialect !== "postgres" ||
            !context.serverLaneConcurrency
          ) {
            ctx.skip();
            return;
          }
          const connectionA = await context.createSerializedBackend({
            capabilities: { writeFence: ROW_QUIESCENT_COMMIT_TIME_WRITE_FENCE },
          });
          const connectionB = await context.createSerializedBackend({
            capabilities: { writeFence: ROW_QUIESCENT_COMMIT_TIME_WRITE_FENCE },
          });
          try {
            const backendA = connectionA.backend;
            const backendB = connectionB.backend;
            expect(backendB.capabilities.execution.unitOfWork).toBe(
              "optimistic-retry",
            );
            // `commitSchemaVersion` (behind `createAdapterStoreWithSchema`'s
            // first open of a fresh graph) delegates to
            // `runSchemaWriteTransaction`, which opens its own
            // `db.transaction(...)` directly — see the graph-template test
            // above for why the CONNECTION's own session default, not a
            // `backend.transaction(...)` option, is what has to be
            // REPEATABLE READ here.
            await requireDefined(backendB.executeRaw)(
              "SET default_transaction_isolation = 'repeatable read'",
              [],
            );

            const graph = defineGraph({
              id: `write-fence-conformance-initial-commit-${generateId()}`,
              nodes: {
                ConformancePerson: { type: ConformanceOptimisticPerson },
              },
              edges: {},
            });

            let releaseHolder: (() => void) | undefined;
            const holdLockOpen = new Promise<void>((resolve) => {
              releaseHolder = resolve;
            });
            let holderFinished = false;
            const { held, markHeld } = createHeldSignal();
            const holderTransaction = holdSchemaCommitFenceRow(
              backendA,
              graph.id,
              holdLockOpen,
              markHeld,
            ).then(() => {
              holderFinished = true;
            });

            // Connection A's very first statement is this acquisition, so a
            // fixed wait here would race A's cold connect: B races only once
            // the fence row is held (see `createHeldSignal`).
            await waitUntilHeld(held, holderTransaction);

            const conflictingCommit = createAdapterStoreWithSchema(
              graph,
              backendB,
            );

            const stillBlocked = await Promise.race([
              conflictingCommit.then(() => false),
              delay(300).then(() => true),
            ]);
            const holderFinishedBeforeRelease = holderFinished;
            releaseHolder?.();
            await holderTransaction;

            // B's initial commit was genuinely blocked on A's held fence
            // row, and once A committed, B's blocked acquisition woke to a
            // real REPEATABLE READ serialization failure. The only way this
            // resolves rather than rejecting with a raw driver error is that
            // `runSchemaWriteTransaction` retried the whole unit — open,
            // fence-row acquisition, commit — and its second attempt,
            // opened past A's commit, succeeded.
            const [store, result] = await conflictingCommit;

            expect(stillBlocked).toBe(true);
            expect(holderFinishedBeforeRelease).toBe(false);
            expect(holderFinished).toBe(true);
            expect(result.status).toBe("initialized");
            expect(store.reconciledSchema.version).toBe(1);

            const created = await store.nodes.ConformancePerson.create({
              name: "Alice",
            });
            expect(
              await store.nodes.ConformancePerson.getById(created.id),
            ).toBeDefined();
          } finally {
            await connectionA.close();
            await connectionB.close();
          }
        });
      });
    });
  });
}
