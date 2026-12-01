/**
 * TypeGraph leaves a caller's transaction settings as it found them.
 *
 * A few TypeGraph units change a PostgreSQL setting for themselves with
 * `set_config(name, value, true)`: an iterative algorithm's `workingMemory`
 * (`work_mem`), the working-copy ledger's cleanup bound (`lock_timeout`), and
 * allocation provisioning's schema pin (`search_path`). Such a change lasts
 * until the end of the transaction it runs in. On a backend built over a
 * caller's transaction the unit runs in a savepoint, and `RELEASE SAVEPOINT`
 * keeps it, so the caller would go on under TypeGraph's value.
 *
 * Every case runs in a caller's native transaction with its own `work_mem`
 * and `lock_timeout`, calls TypeGraph through a backend built over that
 * transaction, and reads the three settings back on the same transaction
 * after the call has succeeded or its failure has been caught. Each case
 * rolls the caller's transaction back at the end, so the working copies it
 * provisions leave nothing behind. The cases on a transaction TypeGraph opens
 * itself pin that the unit adds no statement there.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  createStore,
  createStoreWithSchema,
  defineEdge,
  defineGraph,
  defineNode,
} from "../../../src";
import { deriveBackend } from "../../../src/backend/derive-backend";
import { createPostgresTables } from "../../../src/backend/drizzle/schema/postgres";
import { createPostgresBackend } from "../../../src/backend/postgres";
import {
  createPostgresWorkingCopyManager,
  type PostgresWorkingCopyManager,
} from "../../../src/backend/postgres/working-copy";
import type {
  GraphBackend,
  TransactionBackend,
  TransactionOptions,
} from "../../../src/backend/types";
import {
  ConfigurationError,
  GraphAlgorithmConvergenceError,
} from "../../../src/errors-entry";
import { computeBaseVersion } from "../../../src/graph-merge/base-version";
import type { DurableBranchOrigin } from "../../../src/graph-merge/durable-branch";
import { BranchError } from "../../../src/graph-merge/errors";
import { asBranchId } from "../../../src/graph-merge/types";
import { sql } from "../../../src/query/sql-fragment";
import { asCompiledRowsSql } from "../../../src/query/sql-intent";
import { requireDefined } from "../../../src/utils/presence";
import {
  CALLER_LOCK_TIMEOUT,
  CALLER_WORK_MEM,
  currentSchema,
  failureOf,
  inCallerTransaction,
  liveAllocations,
  managerOver,
  type OverCaller,
  provisionLedger,
  type RecordedStatement,
  recordStatements,
  requirePostgres,
  run,
  userRelations,
} from "./caller-transaction";
import type { IntegrationTestContext } from "./test-context";

const SettingPerson = defineNode("SettingPerson", {
  schema: z.object({ name: z.string() }),
});
const settingKnows = defineEdge("settingKnows", { schema: z.object({}) });

let graphCounter = 0;

function buildGraph() {
  graphCounter += 1;
  return defineGraph({
    id: `transaction_local_settings_${graphCounter}`,
    nodes: { SettingPerson: { type: SettingPerson } },
    edges: {
      settingKnows: {
        type: settingKnows,
        from: [SettingPerson],
        to: [SettingPerson],
      },
    },
  });
}

type SettingGraph = ReturnType<typeof buildGraph>;

type Settings = Readonly<{
  work_mem: string;
  lock_timeout: string;
  search_path: string;
}>;

type CapturedStatement = Readonly<{ sql: string; params: readonly unknown[] }>;

async function readSettings(session: TransactionBackend): Promise<Settings> {
  const [row] = await session.execute<Settings>(
    asCompiledRowsSql(
      sql`SELECT current_setting('work_mem') AS work_mem, current_setting('lock_timeout') AS lock_timeout, current_setting('search_path') AS search_path`,
    ),
  );
  return requireDefined(row);
}

/**
 * A backend over `base` whose transactions record every statement TypeGraph
 * issues through them. The transaction is derived, so whatever the base
 * recorded about it still holds for the derived one.
 */
function capturing(base: GraphBackend): Readonly<{
  backend: GraphBackend;
  statements: CapturedStatement[];
}> {
  const compileSql = requireDefined(base.compileSql);
  const statements: CapturedStatement[] = [];
  const backend = deriveBackend(base, {
    transaction: (fn, options) =>
      base.transaction(
        (transaction) =>
          fn(
            deriveBackend(transaction, {
              execute: (query) => {
                statements.push(compileSql(query));
                return transaction.execute(query);
              },
              executeTemporaryStatement: async (query) => {
                statements.push(compileSql(query));
                await requireDefined(transaction.executeTemporaryStatement)(
                  query,
                );
              },
            }),
          ),
        options,
      ),
  });
  return { backend, statements };
}

/**
 * Every captured statement that changes or reads `setting`: a standalone read
 * of its value is a round trip too, so it counts as much as a change does.
 */
function statementsNaming(
  statements: readonly CapturedStatement[],
  setting: string,
): readonly CapturedStatement[] {
  return statements.filter(
    (statement) =>
      (statement.sql.includes("set_config") ||
        statement.sql.includes("current_setting")) &&
      (statement.sql.includes(`'${setting}'`) ||
        statement.params.includes(setting)),
  );
}

async function seededStore(backend: GraphBackend, graph: SettingGraph) {
  const [store] = await createStoreWithSchema(graph, backend);
  // The backend over a caller's handle refuses overlapping savepoint units.
  const alpha = await store.nodes.SettingPerson.create({ name: "alpha" });
  const beta = await store.nodes.SettingPerson.create({ name: "beta" });
  const gamma = await store.nodes.SettingPerson.create({ name: "gamma" });
  await store.edges.settingKnows.create(alpha, beta, {});
  await store.edges.settingKnows.create(beta, gamma, {});
  return store;
}

/**
 * The ledger calls that prepare the ledger and then issue the ledger
 * statement the preparation is for. The first three run against an
 * allocation the ledger does not hold, so each issues exactly that one
 * statement: the inventory read, the seal's update and the reopen's row
 * read. The claim is `makeBackend`'s allocation claim (the ledger INSERT),
 * whose copy is closed once it is made.
 */
const BOUNDED_LEDGER_CALLS = [
  "listUnsealedAllocations",
  "seal",
  "reopen",
  "claim",
] as const;

type BoundedLedgerCall = (typeof BOUNDED_LEDGER_CALLS)[number];

/** Recognizes the one ledger statement each bounded call is for. */
const LEDGER_STATEMENT_OF: Readonly<
  Record<BoundedLedgerCall, (statement: RecordedStatement) => boolean>
> = {
  listUnsealedAllocations: (statement) =>
    statement.sql.includes("typegraph_working_copy_allocations") &&
    statement.sql.includes("state IN ('allocating', 'ephemeral')"),
  seal: (statement) =>
    statement.sql.includes("typegraph_working_copy_allocations") &&
    statement.sql.includes("SET state = 'sealed'"),
  reopen: (statement) =>
    statement.sql.includes("typegraph_working_copy_allocations") &&
    statement.sql.includes("control_role"),
  claim: (statement) =>
    statement.sql.startsWith("INSERT INTO") &&
    statement.sql.includes("typegraph_working_copy_allocations"),
};

/**
 * Issues one bounded ledger call for an allocation `ledgerSchema`'s ledger
 * does not hold; the error it fails with, or undefined.
 */
async function issueLedgerCall(
  manager: PostgresWorkingCopyManager<SettingGraph>,
  call: BoundedLedgerCall,
  target: Readonly<{
    graph: SettingGraph;
    ledgerSchema: string;
    origin: DurableBranchOrigin;
  }>,
): Promise<unknown> {
  const locator = {
    allocationId: target.origin.allocationId,
    ledgerSchema: target.ledgerSchema,
  };
  switch (call) {
    case "listUnsealedAllocations": {
      return failureOf(
        manager.listUnsealedAllocations({ ledgerSchema: target.ledgerSchema }),
      );
    }
    case "seal": {
      return failureOf(manager.durable.seal(locator, target.origin));
    }
    case "reopen": {
      return failureOf(
        manager.durable.reopen(target.graph, locator, manager.durable.version),
      );
    }
    case "claim": {
      return failureOf(
        manager.makeBackend().then((working) => working.close()),
      );
    }
  }
}

/** An origin for an allocation no ledger holds, over `source`'s base. */
async function unheldOrigin(
  source: Awaited<ReturnType<typeof seededStore>>,
): Promise<DurableBranchOrigin> {
  const allocationId = `unheld-${globalThis.crypto.randomUUID()}`;
  return {
    allocationId,
    graphId: source.graphId,
    definitionHash: "unheld",
    branchId: asBranchId(allocationId),
    base: await computeBaseVersion(source),
    schemaAnchor: undefined,
    forkRevision: undefined,
  };
}

/**
 * Where the ledger statement `isLedgerStatement` recognizes ran relative to
 * the cleanup bound's units: each unit runs from the statement that sets the
 * bound reading the caller's prior value to the statement that restores that
 * value. A call can run several units (allocation prepares the ledger in one
 * and claims it in the next), so the statement is inside the bound only when
 * the last apply before it has not been restored by then and a restore
 * follows it.
 */
function placementInBound(
  statements: readonly RecordedStatement[],
  isLedgerStatement: (statement: RecordedStatement) => boolean,
): string {
  const isApply = (statement: RecordedStatement): boolean =>
    statement.sql.includes("current_setting") &&
    statement.params.includes("lock_timeout") &&
    statement.params.includes("5000ms");
  const isRestore = (statement: RecordedStatement): boolean =>
    !statement.sql.includes("current_setting") &&
    statement.sql.includes("set_config") &&
    statement.params.includes("lock_timeout") &&
    statement.params.includes(CALLER_LOCK_TIMEOUT);
  const ledger = statements.findIndex((statement) =>
    isLedgerStatement(statement),
  );
  if (ledger === -1) return "no ledger statement";
  const before = statements.slice(0, ledger);
  const apply = before.findLastIndex((statement) => isApply(statement));
  if (apply === -1) return "before the bound";
  const restoredSince = before
    .slice(apply)
    .some((statement) => isRestore(statement));
  if (restoredSince) return "after the bound";
  const restored = statements
    .slice(ledger)
    .some((statement) => isRestore(statement));
  return restored ? "inside the bound" : "no restore after it";
}

/** The PostgreSQL SQLSTATE an error carries, through its causes. */
function sqlStateOf(error: unknown): unknown {
  let current: unknown = error;
  while (current instanceof Error) {
    const { code } = current as Error & { code?: unknown };
    if (typeof code === "string" && /^[0-9A-Z]{5}$/u.test(code)) return code;
    current = current.cause;
  }
  return undefined;
}

/** A working-copy manager over `control` with a short cleanup bound. */
function boundedManager(
  control: GraphBackend,
  overCaller: OverCaller,
  ledgerSchema: string,
): PostgresWorkingCopyManager<SettingGraph> {
  return createPostgresWorkingCopyManager<SettingGraph>({
    control,
    connect: (names) =>
      Promise.resolve(
        overCaller({ vector: false, tables: createPostgresTables(names) }),
      ),
    cleanupLockTimeoutMs: LEDGER_BOUND_MS,
    ledgerSchemas: [ledgerSchema],
  });
}

/** The cleanup bound of the two-session case, and how long it waits at most. */
const LEDGER_BOUND_MS = 200;
const LEDGER_WATCHDOG_MS = 5000;

function elapsedAfter(milliseconds: number): Promise<"still waiting"> {
  return new Promise((resolve) => {
    // A settled race must not keep the worker alive.
    setTimeout(() => {
      resolve("still waiting");
    }, milliseconds).unref();
  });
}

export function registerTransactionLocalSettingIntegrationTests(
  context: IntegrationTestContext,
): void {
  describe("Transaction-local settings on a caller's transaction", () => {
    describe("an iterative algorithm's workingMemory", () => {
      const workingTableCallerOptions = {
        isolationLevel: "repeatable_read",
        accessMode: "read_write",
      } as const satisfies TransactionOptions;

      it("restores the caller's work_mem after the call, reading it in the statement that sets it", async (ctx) => {
        const root = requirePostgres(context, ctx);
        const graph = buildGraph();
        await seededStore(root, graph);
        const observed = await inCallerTransaction(
          root,
          async (caller, overCaller) => {
            const { backend, statements } = capturing(overCaller());
            const store = createStore(graph, backend);
            const before = await readSettings(caller);
            statements.length = 0;
            const ranks = await store.algorithms.pageRank({
              edges: ["settingKnows"],
              workingMemory: "48MB",
            });
            return {
              before,
              after: await readSettings(caller),
              ranked: ranks.length,
              workMemStatements: statementsNaming(statements, "work_mem").map(
                (statement) => ({
                  readsPrior: statement.sql.includes("current_setting"),
                  setsRequested: statement.params.includes("48MB"),
                }),
              ),
            };
          },
          workingTableCallerOptions,
        );

        expect(observed.before.work_mem).toBe(CALLER_WORK_MEM);
        expect(observed.after).toEqual(observed.before);
        expect(observed.ranked).toBe(3);
        // One statement applies the override and returns the prior value; one
        // restores it. No separate probe of the prior value.
        expect(observed.workMemStatements).toEqual([
          { readsPrior: true, setsRequested: true },
          { readsPrior: false, setsRequested: false },
        ]);
      });

      // A control, not a guard of the restore: every iterative operation runs
      // in one savepoint of the caller's transaction, on main as here, and a
      // failure rolls that savepoint back, which reverts the override without
      // any restore. No algorithm path changes work_mem outside that
      // savepoint, so no algorithm failure can tell main from this fix; the
      // failure that does is the ledger removal below, after a ledger unit
      // that succeeded.
      it("control: leaves the caller's work_mem after a caught failure, on a usable transaction", async (ctx) => {
        const root = requirePostgres(context, ctx);
        const graph = buildGraph();
        await seededStore(root, graph);
        const observed = await inCallerTransaction(
          root,
          async (caller, overCaller) => {
            const store = createStore(graph, overCaller());
            const before = await readSettings(caller);
            const failure = await failureOf(
              store.algorithms.weaklyConnectedComponents({
                edges: ["settingKnows"],
                maxIterations: 1,
                workingMemory: "48MB",
              }),
            );
            return { before, after: await readSettings(caller), failure };
          },
          workingTableCallerOptions,
        );

        expect(observed.failure).toBeInstanceOf(GraphAlgorithmConvergenceError);
        expect(observed.after).toEqual(observed.before);
      });

      it("refuses an overlapping algorithm and restores the caller's work_mem", async (ctx) => {
        const root = requirePostgres(context, ctx);
        const graph = buildGraph();
        await seededStore(root, graph);
        const observed = await inCallerTransaction(
          root,
          async (caller, overCaller) => {
            const store = createStore(graph, overCaller());
            const before = await readSettings(caller);
            // These are ordinary sibling reads and open no savepoint unit.
            const siblingReads = await Promise.all([
              store.nodes.SettingPerson.count(),
              store.nodes.SettingPerson.find().then((nodes) => nodes.length),
            ]);
            const outcomes = await Promise.allSettled([
              store.algorithms.pageRank({
                edges: ["settingKnows"],
                workingMemory: "48MB",
              }),
              store.algorithms.pageRank({
                edges: ["settingKnows"],
                workingMemory: "64MB",
              }),
            ]);
            const after = await readSettings(caller);
            return {
              before: before.work_mem,
              after: after.work_mem,
              siblingReads,
              successes: outcomes.filter(
                (outcome) => outcome.status === "fulfilled",
              ).length,
              failures: outcomes.flatMap((outcome) =>
                outcome.status === "rejected" ?
                  [outcome.reason as unknown]
                : [],
              ),
            };
          },
          workingTableCallerOptions,
        );

        expect(observed.successes).toBe(1);
        expect(observed.failures).toEqual([
          expect.objectContaining({ code: "TRANSACTION_CALL_REFUSED" }),
        ]);
        expect(observed.siblingReads).toEqual([3, 3]);
        expect(observed.before).toBe(CALLER_WORK_MEM);
        expect(observed.after).toBe(observed.before);
      });

      for (const outerOptions of [
        { isolationLevel: "read_committed", accessMode: "read_write" },
        { isolationLevel: "repeatable_read", accessMode: "read_only" },
      ] as const satisfies readonly TransactionOptions[]) {
        it(`refuses a ${outerOptions.isolationLevel}/${outerOptions.accessMode} caller before applying work_mem or running the algorithm`, async (ctx) => {
          const root = requirePostgres(context, ctx);
          const graph = buildGraph();
          await seededStore(root, graph);

          await inCallerTransaction(
            root,
            async (caller, overCaller) => {
              const { backend, statements } = capturing(overCaller());
              const store = createStore(graph, backend);
              const before = await readSettings(caller);
              const failure = await failureOf(
                store.algorithms.pageRank({
                  edges: ["settingKnows"],
                  workingMemory: "48MB",
                }),
              );

              expect(failure).toBeInstanceOf(ConfigurationError);
              expect(failure).toMatchObject({
                details: {
                  code: "NESTED_TRANSACTION_OPTIONS_MISMATCH",
                  requested: workingTableCallerOptions,
                  effective: outerOptions,
                },
              });
              expect(statements).toEqual([]);
              expect(await readSettings(caller)).toEqual(before);
            },
            outerOptions,
          );
        });
      }

      it("adds no statement on a transaction TypeGraph opens", async (ctx) => {
        const root = requirePostgres(context, ctx);
        const { backend, statements } = capturing(root);
        const store = await seededStore(backend, buildGraph());
        statements.length = 0;
        await store.algorithms.weaklyConnectedComponents({
          edges: ["settingKnows"],
          workingMemory: "48MB",
        });

        expect(
          statementsNaming(statements, "work_mem").map((statement) => ({
            readsPrior: statement.sql.includes("current_setting"),
            setsRequested: statement.params.includes("48MB"),
          })),
        ).toEqual([{ readsPrior: false, setsRequested: true }]);
      });
    });

    describe("a working-copy manager over a caller's transaction", () => {
      it("restores lock_timeout after listUnsealedAllocations", async (ctx) => {
        const root = requirePostgres(context, ctx);
        const observed = await inCallerTransaction(
          root,
          async (caller, overCaller) => {
            const manager = managerOver(
              overCaller({ vector: false }),
              overCaller,
            );
            const before = await readSettings(caller);
            const listed = await manager.listUnsealedAllocations();
            return { before, after: await readSettings(caller), listed };
          },
        );

        expect(observed.before.lock_timeout).toBe(CALLER_LOCK_TIMEOUT);
        expect(observed.listed).toEqual([]);
        expect(observed.after).toEqual(observed.before);
      });

      // The ledger exists, so the call prepares it in one unit that succeeds
      // and then enters the removal unit, which finds no row and fails. The
      // failure rolls back only the removal's own savepoint; the preparation's
      // change was kept by its release unless that unit restored it.
      it("restores lock_timeout after abortAllocation refuses an unknown allocation in an existing ledger", async (ctx) => {
        const root = requirePostgres(context, ctx);
        const observed = await inCallerTransaction(
          root,
          async (caller, overCaller) => {
            const { backend, statements } = capturing(
              overCaller({ vector: false }),
            );
            const manager = managerOver(backend, overCaller);
            await provisionLedger(manager);
            // The caller states its own value again, so what is read after
            // the call is what the call alone left behind.
            await run(
              caller,
              sql`SELECT set_config('lock_timeout', ${CALLER_LOCK_TIMEOUT}, true)`,
            );
            const before = await readSettings(caller);
            statements.length = 0;
            const failure = await failureOf(
              manager.abortAllocation(globalThis.crypto.randomUUID()),
            );
            return {
              before,
              after: await readSettings(caller),
              failure,
              enteredRemoval: statements.some(
                (statement) =>
                  statement.sql.includes(
                    "typegraph_working_copy_allocations",
                  ) && statement.sql.includes("FOR UPDATE"),
              ),
              lockTimeoutStatements: statementsNaming(
                statements,
                "lock_timeout",
              ).map((statement) => ({
                readsPrior: statement.sql.includes("current_setting"),
                setsCleanupBound: statement.params.includes("5000ms"),
              })),
            };
          },
        );

        expect(observed.before.lock_timeout).toBe(CALLER_LOCK_TIMEOUT);
        expect(observed.failure).toBeInstanceOf(BranchError);
        expect(observed.enteredRemoval).toBe(true);
        expect(observed.after).toEqual(observed.before);
        // The preparation sets the bound reading its prior in the same
        // statement and restores it; the removal sets it the same way, and
        // its failure leaves the revert to its savepoint's rollback.
        expect(observed.lockTimeoutStatements).toEqual([
          { readsPrior: true, setsCleanupBound: true },
          { readsPrior: false, setsCleanupBound: false },
          { readsPrior: true, setsCleanupBound: true },
        ]);
      });

      it("restores every setting after makeBackend and its close", async (ctx) => {
        const root = requirePostgres(context, ctx);
        const observed = await inCallerTransaction(
          root,
          async (caller, overCaller) => {
            const manager = managerOver(
              overCaller({ vector: false }),
              overCaller,
            );
            const before = await readSettings(caller);
            const working = await manager.makeBackend();
            const afterMake = await readSettings(caller);
            const live = await manager.listUnsealedAllocations();
            await working.close();
            return {
              before,
              afterMake,
              afterClose: await readSettings(caller),
              liveAllocations: live.length,
              remaining: await manager
                .listUnsealedAllocations()
                .then((listed) => listed.length),
            };
          },
        );

        expect(observed.liveAllocations).toBe(1);
        expect(observed.remaining).toBe(0);
        expect(observed.afterMake).toEqual(observed.before);
        expect(observed.afterClose).toEqual(observed.before);
      });

      it("keeps where the caller's later unqualified statements resolve", async (ctx) => {
        const root = requirePostgres(context, ctx);
        const later = `tg_setting_later_${globalThis.crypto.randomUUID().slice(0, 8)}`;
        const observed = await inCallerTransaction(
          root,
          async (caller, overCaller) => {
            // The caller's path leads with a schema it has not created yet, so
            // its current schema, where the manager allocates, is the next one.
            await run(
              caller,
              sql`SELECT set_config('search_path', ${`${later}, public`}, true)`,
            );
            const manager = managerOver(
              overCaller({ vector: false }),
              overCaller,
            );
            const working = await manager.makeBackend();
            await working.close();
            // Now the caller creates that schema and a table by an unqualified
            // name, which lands in the first existing schema of its path.
            await run(caller, sql.raw(`CREATE SCHEMA "${later}"`));
            await run(
              caller,
              sql.raw("CREATE TABLE tg_setting_probe (v integer)"),
            );
            const [created] = await run(
              caller,
              sql`SELECT n.nspname::text AS schema FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE c.relname = 'tg_setting_probe'`,
            );
            return {
              searchPath: await readSettings(caller).then(
                (settings) => settings.search_path,
              ),
              createdIn: created?.["schema"],
            };
          },
        );

        expect(observed).toEqual({
          searchPath: `${later}, public`,
          createdIn: later,
        });
      });

      // The allocation's ledger is the one in the schema it was allocated in,
      // and its removal is bound to that ledger whatever the caller's path
      // resolves by the time the copy closes.
      it("closes a live copy after the caller creates the schema leading its path", async (ctx) => {
        const root = requirePostgres(context, ctx);
        const later = `tg_setting_live_${globalThis.crypto.randomUUID().slice(0, 8)}`;
        const observed = await inCallerTransaction(
          root,
          async (caller, overCaller) => {
            const [current] = await run(
              caller,
              sql`SELECT current_schema()::text AS schema`,
            );
            const allocationSchema = String(current?.["schema"]);
            await run(
              caller,
              sql`SELECT set_config('search_path', ${`${later}, ${allocationSchema}`}, true)`,
            );
            const manager = managerOver(
              overCaller({ vector: false }),
              overCaller,
            );
            // The ledger exists before the snapshot, so the snapshot holds it.
            await provisionLedger(manager);
            const before = await userRelations(caller);
            const working = await manager.makeBackend();
            const liveBeforeClose = await liveAllocations(
              caller,
              allocationSchema,
            );
            // The new schema becomes current and holds a ledger of its own,
            // so a bare ledger name now resolves there, not to the ledger the
            // allocation was recorded in. The caller states its path again, so
            // this holds whatever the allocation left the path as.
            await run(
              caller,
              sql`SELECT set_config('search_path', ${`${later}, ${allocationSchema}`}, true)`,
            );
            await run(caller, sql.raw(`CREATE SCHEMA "${later}"`));
            await run(
              caller,
              sql.raw(
                `CREATE TABLE "${later}".typegraph_working_copy_allocations (LIKE "${allocationSchema}".typegraph_working_copy_allocations INCLUDING ALL)`,
              ),
            );
            const resolvedBeforeClose = await run(
              caller,
              sql`SELECT current_schema()::text AS schema, (SELECT n.nspname::text FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE c.oid = to_regclass(${"typegraph_working_copy_allocations"})) AS ledger`,
            );
            const close = await failureOf(working.close());
            const afterClose = await userRelations(caller);
            return {
              liveBeforeClose,
              resolvedBeforeClose: resolvedBeforeClose[0],
              close,
              liveAfterClose: await liveAllocations(caller, allocationSchema),
              before,
              after: afterClose.filter(
                (relation) => !relation.startsWith(`${later}.`),
              ),
            };
          },
        );

        expect(observed.resolvedBeforeClose).toEqual({
          schema: later,
          ledger: later,
        });
        expect(observed.liveBeforeClose).toBe(1);
        expect(observed.close).toBeUndefined();
        expect(observed.liveAfterClose).toBe(0);
        expect(observed.after).toEqual(observed.before);
      });

      it("closes a live copy after the caller drops its schema from the path", async (ctx) => {
        const root = requirePostgres(context, ctx);
        const dropped = `tg_setting_dropped_${globalThis.crypto.randomUUID().slice(0, 8)}`;
        const observed = await inCallerTransaction(
          root,
          async (caller, overCaller) => {
            const [current] = await run(
              caller,
              sql`SELECT current_schema()::text AS schema`,
            );
            const remaining = String(current?.["schema"]);
            await run(caller, sql.raw(`CREATE SCHEMA "${dropped}"`));
            await run(
              caller,
              sql`SELECT set_config('search_path', ${`${dropped}, ${remaining}`}, true)`,
            );
            const manager = managerOver(
              overCaller({ vector: false }),
              overCaller,
            );
            await provisionLedger(manager);
            const before = await userRelations(caller);
            const working = await manager.makeBackend();
            const liveBeforeClose = await liveAllocations(caller, dropped);
            // The allocation's schema leaves the path; the schema after it,
            // which may hold a ledger of its own, becomes current.
            await run(
              caller,
              sql`SELECT set_config('search_path', ${remaining}, true)`,
            );
            const close = await failureOf(working.close());
            return {
              liveBeforeClose,
              close,
              liveAfterClose: await liveAllocations(caller, dropped),
              before,
              after: await userRelations(caller),
            };
          },
        );

        expect(observed.liveBeforeClose).toBe(1);
        expect(observed.close).toBeUndefined();
        expect(observed.liveAfterClose).toBe(0);
        expect(observed.after).toEqual(observed.before);
      });

      it("restores every setting after an ephemeral copy, and after one whose connection fails", async (ctx) => {
        const root = requirePostgres(context, ctx);
        const observed = await inCallerTransaction(
          root,
          async (caller, overCaller) => {
            const graph = buildGraph();
            const source = await seededStore(
              overCaller({ vector: false }),
              graph,
            );
            const before = await readSettings(caller);

            const manager = managerOver<SettingGraph>(
              overCaller({ vector: false }),
              overCaller,
            );
            const copy = await manager.ephemeral.create(
              source,
              await computeBaseVersion(source),
            );
            const copiedRows = await copy.nodes.SettingPerson.find();
            const copied = copiedRows.length;
            await copy.close();
            const afterCopy = await readSettings(caller);

            const connectFailure = new Error("connection refused by the test");
            const failing = managerOver<SettingGraph>(
              overCaller({ vector: false }),
              overCaller,
              () => Promise.reject(connectFailure),
            );
            const failure = await failureOf(
              failing.ephemeral.create(
                source,
                await computeBaseVersion(source),
              ),
            );
            return {
              before,
              copied,
              afterCopy,
              failedWithConnectError: failure === connectFailure,
              afterFailure: await readSettings(caller),
              remaining: await manager
                .listUnsealedAllocations()
                .then((listed) => listed.length),
            };
          },
        );

        expect(observed.copied).toBe(3);
        expect(observed.failedWithConnectError).toBe(true);
        expect(observed.afterCopy).toEqual(observed.before);
        expect(observed.afterFailure).toEqual(observed.before);
        expect(observed.remaining).toBe(0);
      });

      it("runs the ledger statement of listUnsealedAllocations, seal, reopen and an allocation claim inside the cleanup bound", async (ctx) => {
        const root = requirePostgres(context, ctx);
        const observed = await inCallerTransaction(
          root,
          async (caller, overCaller) => {
            const graph = buildGraph();
            const source = await seededStore(
              overCaller({ vector: false }),
              graph,
            );
            const { backend, statements } = recordStatements(
              overCaller({ vector: false }),
            );
            const manager = managerOver<SettingGraph>(backend, overCaller);
            await provisionLedger(manager);
            const target = {
              graph,
              ledgerSchema: await currentSchema(caller),
              origin: await unheldOrigin(source),
            };
            const before = await readSettings(caller);
            const placements: Partial<Record<BoundedLedgerCall, string>> = {};
            const failures: Partial<Record<BoundedLedgerCall, boolean>> = {};
            for (const call of BOUNDED_LEDGER_CALLS) {
              statements.length = 0;
              const failure = await issueLedgerCall(manager, call, target);
              failures[call] = failure instanceof BranchError;
              placements[call] = placementInBound(
                statements,
                LEDGER_STATEMENT_OF[call],
              );
            }
            return {
              before,
              after: await readSettings(caller),
              placements,
              failures,
            };
          },
        );

        expect(observed.before.lock_timeout).toBe(CALLER_LOCK_TIMEOUT);
        // The allocation is not in the ledger: the inventory lists nothing,
        // and seal and reopen report it missing.
        expect(observed.failures).toEqual({
          listUnsealedAllocations: false,
          seal: true,
          reopen: true,
          claim: false,
        });
        expect(observed.placements).toEqual({
          listUnsealedAllocations: "inside the bound",
          seal: "inside the bound",
          reopen: "inside the bound",
          claim: "inside the bound",
        });
        expect(observed.after).toEqual(observed.before);
      });

      // Two sessions: one holds the ledger in ACCESS EXCLUSIVE mode, and the
      // caller, whose own lock_timeout is 0 (wait forever), calls through it.
      // Each call's ledger statement must give up at the manager's bound with
      // the database's lock timeout, and leave the caller's 0 in place. The
      // ledger preparation before each takes no lock on the ledger table, so
      // the statement that waits is the call's own ledger statement: for an
      // allocation, its claim.
      it("bounds a ledger statement waiting on another session's lock, on a caller transaction that would wait forever", async (ctx) => {
        const root = requirePostgres(context, ctx);
        if (!context.serverLaneConcurrency) {
          ctx.skip("a second session must hold the ledger lock");
        }
        const ledgerSchema = `tg_bound_${globalThis.crypto.randomUUID().slice(0, 8)}`;
        const graph = buildGraph();
        // The ledger is committed in a schema of its own, so the holder's
        // session sees it and no other case shares it.
        await root.transactionWithNative(async (transaction, native) => {
          await run(transaction, sql.raw(`CREATE SCHEMA "${ledgerSchema}"`));
          await run(
            transaction,
            sql`SELECT set_config('search_path', ${ledgerSchema}, true)`,
          );
          const over: OverCaller = (options) =>
            createPostgresBackend(native as never, options);
          await provisionLedger(managerOver(over({ vector: false }), over));
        });
        const holder: {
          release?: () => void;
          held?: Promise<void>;
        } = {};
        const released = new Promise<void>((resolve) => {
          holder.release = resolve;
        });
        const lockHeld = new Promise<void>((resolve) => {
          holder.held = root.transaction(async (transaction) => {
            await run(
              transaction,
              sql.raw(
                `LOCK TABLE "${ledgerSchema}".typegraph_working_copy_allocations IN ACCESS EXCLUSIVE MODE`,
              ),
            );
            resolve();
            await released;
          });
        });
        try {
          await Promise.race([lockHeld, holder.held]);
          const observed = await inCallerTransaction(
            root,
            async (caller, overCaller) => {
              await run(
                caller,
                sql`SELECT set_config('lock_timeout', '0', true)`,
              );
              const source = await seededStore(
                overCaller({ vector: false }),
                graph,
              );
              const manager = boundedManager(
                overCaller({ vector: false }),
                overCaller,
                ledgerSchema,
              );
              const target = {
                graph,
                ledgerSchema,
                origin: await unheldOrigin(source),
              };
              // An allocation is claimed in the ledger of `control`'s current
              // schema, so the claim's ledger is the one the holder locks. The
              // store above needs the suite's schema, so this follows it.
              await run(
                caller,
                sql`SELECT set_config('search_path', ${ledgerSchema}, true)`,
              );
              const before = await readSettings(caller);
              const outcomes: Partial<Record<BoundedLedgerCall, unknown>> = {};
              for (const call of BOUNDED_LEDGER_CALLS) {
                const pending = issueLedgerCall(manager, call, target);
                const settled = await Promise.race([
                  pending.then((failure) => ({
                    sqlState: sqlStateOf(failure),
                  })),
                  elapsedAfter(LEDGER_WATCHDOG_MS),
                ]);
                outcomes[call] = settled;
                if (settled === "still waiting") {
                  // Let the waiting statement finish, so the transaction can
                  // read back and roll back.
                  holder.release?.();
                  await pending;
                }
              }
              return {
                before,
                after: await readSettings(caller),
                outcomes,
              };
            },
          );

          expect(observed.before.lock_timeout).toBe("0");
          expect(observed.outcomes).toEqual({
            listUnsealedAllocations: { sqlState: "55P03" },
            seal: { sqlState: "55P03" },
            reopen: { sqlState: "55P03" },
            claim: { sqlState: "55P03" },
          });
          expect(observed.after).toEqual(observed.before);
        } finally {
          holder.release?.();
          await holder.held;
          await root.transaction(async (transaction) => {
            await run(
              transaction,
              sql.raw(`DROP SCHEMA "${ledgerSchema}" CASCADE`),
            );
          });
        }
      }, 30_000);

      it("adds no statement on a transaction TypeGraph opens", async (ctx) => {
        const root = requirePostgres(context, ctx);
        const { backend, statements } = capturing(root);
        const manager = createPostgresWorkingCopyManager({
          control: backend,
          connect: () => Promise.reject(new Error("not connected")),
        });
        await manager.listUnsealedAllocations();

        expect(
          statementsNaming(statements, "lock_timeout").map((statement) => ({
            readsPrior: statement.sql.includes("current_setting"),
            setsCleanupBound: statement.params.includes("5000ms"),
          })),
        ).toEqual([{ readsPrior: false, setsCleanupBound: true }]);
      });
    });
  });
}
