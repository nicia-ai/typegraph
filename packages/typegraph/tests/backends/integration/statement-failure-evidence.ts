/**
 * What a failed statement leaves on its error about the transaction session
 * it ran on (`src/backend/statement-failure-evidence.ts`), observed on every
 * lane against the engine's own state:
 *
 * - a PostgreSQL server error with no unit open aborts the transaction (the
 *   next statement is refused with 25P02), and inside a savepoint unit only
 *   the unit, which its own rollback recovers;
 * - a member that rolls its own savepoint back rethrows with restoration
 *   evidence, and the transaction is live afterwards;
 * - a driver-side error carries no evidence, and the transaction is live;
 * - SQLite statement errors abort nothing, so they carry no receipt. Each
 *   SQLite transaction session instead declares whether its driver can report
 *   an engine-ended transaction (`src/backend/transaction-end-probe.ts`), and
 *   where it can, the report follows the engine.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";

import { defineGraph, defineNode } from "../../../src";
import { resolveRegisteredAtomicSqlBatchExecutor } from "../../../src/backend/capabilities/atomic-sql-program";
import { statementExecutionVerdict } from "../../../src/backend/capabilities/resolve";
import { createPostgresBackend } from "../../../src/backend/postgres";
import { readStatementFailureEvidence } from "../../../src/backend/statement-failure-evidence";
import { resolveTransactionEndProbe } from "../../../src/backend/transaction-end-probe";
import type {
  AdapterBackend,
  TransactionBackend,
} from "../../../src/backend/types";
import { sql, type SqlFragment } from "../../../src/query/sql-fragment";
import {
  asCompiledRowsSql,
  asCompiledStatementSql,
} from "../../../src/query/sql-intent";
import { resolveNativeTransactionState } from "../../../src/store/native-transaction-state";
import { runOperationUnit } from "../../../src/store/operation-scope";
import { runRecordedTransactionSavepoint } from "../../../src/store/recorded-capture";
import { errorChain } from "../../../src/utils/sql-errors";
import { savepointUnitEntry } from "../../helpers/savepoint-unit";
import { failureOf } from "./caller-transaction";
import type {
  IntegrationLaneDriver,
  IntegrationTestContext,
} from "./test-context";

const MISSING_RELATION = "typegraph_statement_failure_evidence_missing";
const UNDEFINED_TABLE_SQLSTATE = "42P01";
const FAILED_TRANSACTION_SQLSTATE = "25P02";
const ATOMIC_PROGRAM_SAVEPOINT = "typegraph_atomic_program";
const ENGINE_ENDED_TABLE = "typegraph_engine_ended_probe";
const SYNTAX_ERROR_SQLSTATE = "42601";
const OUTER_UNIT_SAVEPOINT = "test_statement_failure_outer_unit";
const INNER_UNIT_SAVEPOINT = "test_statement_failure_inner_unit";
/** A savepoint name the server rejects: its `SAVEPOINT` statement itself fails. */
const REJECTED_SAVEPOINT_NAME = "test_statement_failure_unit rejected";

const ROLLBACK = new Error("roll the test transaction back");

const POSTGRES_DRIVERS: ReadonlySet<IntegrationLaneDriver> = new Set([
  "pglite",
  "node-postgres",
  "postgres-js",
]);

/**
 * The transaction-end probe each lane's transaction session declares:
 * PostgreSQL sessions declare none, because abort receipts report there.
 */
const EXPECTED_TRANSACTION_END_PROBES: Readonly<
  Record<
    IntegrationLaneDriver,
    Readonly<{ driver: string; declaration: string }> | undefined
  >
> = {
  "better-sqlite3": {
    driver: "better-sqlite3",
    declaration: "connection-in-transaction",
  },
  libsql: {
    driver: "libsql-local-transaction",
    declaration: "transaction-handle-closed",
  },
  pglite: undefined,
  "node-postgres": undefined,
  "postgres-js": undefined,
};

const EvidenceNote = defineNode("EvidenceNote", {
  schema: z.object({ body: z.string() }),
});

const evidenceGraph = defineGraph({
  id: "statement_failure_evidence",
  nodes: { EvidenceNote: { type: EvidenceNote } },
  edges: {},
});

class DriverSideFault extends Error {
  constructor() {
    super("the driver could not serialize this value");
    this.name = "DriverSideFault";
  }
}

function throwDriverSideFault(): never {
  throw new DriverSideFault();
}

/** A bind value every driver fails to serialize before sending anything. */
function unserializableValue(): object {
  return {
    toJSON: throwDriverSideFault,
    toString: throwDriverSideFault,
    valueOf: throwDriverSideFault,
    toPostgres: throwDriverSideFault,
    [Symbol.toPrimitive]: throwDriverSideFault,
  };
}

function execute(
  session: Pick<TransactionBackend, "execute">,
  statement: SqlFragment,
): Promise<readonly Record<string, unknown>[]> {
  return session.execute(asCompiledRowsSql(statement));
}

function executeStatement(
  session: Pick<TransactionBackend, "executeStatement">,
  statement: SqlFragment,
): Promise<void> {
  const run = session.executeStatement;
  if (run === undefined) {
    return Promise.reject(new Error("Fixture requires executeStatement"));
  }
  return run(asCompiledStatementSql(statement));
}

const selectMissing = sql`SELECT * FROM ${sql.identifier(MISSING_RELATION)}`;
const selectOne = sql`SELECT 1 AS one`;

/**
 * The engine result codes along `error`'s cause chain: a PostgreSQL server
 * error's SQLSTATE (it carries a severity) or a SQLite result code.
 */
function engineCodesOf(error: unknown): readonly unknown[] {
  const codes: unknown[] = [];
  for (const link of errorChain(error)) {
    if (typeof link !== "object" || link === null) continue;
    const code: unknown = Reflect.get(link, "code");
    const isSqlite = typeof code === "string" && code.startsWith("SQLITE_");
    const isServer = typeof Reflect.get(link, "severity") === "string";
    if (isSqlite || isServer) codes.push(code);
  }
  return codes;
}

function requireStatementExecution(context: IntegrationTestContext) {
  const statements = statementExecutionVerdict(context.getBackend());
  if (!statements.supported)
    throw new Error("Fixture requires statement execution");
  return statements;
}

/**
 * Runs `body` in a transaction of `backend`, rolls it back, and returns what
 * `body` observed. Observations are asserted after the transaction: an
 * assertion failing inside it would only end it like any other failure.
 */
async function inRolledBackTransaction<T>(
  backend: AdapterBackend<unknown>,
  body: (tx: TransactionBackend) => Promise<T>,
): Promise<T> {
  let observed: Readonly<{ value: T }> | undefined;
  const outcome = await failureOf(
    backend.transaction(async (tx) => {
      observed = { value: await body(tx) };
      throw ROLLBACK;
    }),
  );
  if (outcome !== ROLLBACK || observed === undefined) throw outcome;
  return observed.value;
}

/**
 * As {@link inRolledBackTransaction}, with the driver's own transaction
 * handle, as a caller holding it would pass it to an engine.
 */
async function inRolledBackCallerTransaction<T>(
  backend: AdapterBackend<unknown>,
  body: (tx: TransactionBackend, native: unknown) => Promise<T>,
): Promise<T> {
  let observed: Readonly<{ value: T }> | undefined;
  const outcome = await failureOf(
    backend.transactionWithNative(async (tx, native) => {
      observed = { value: await body(tx, native) };
      throw ROLLBACK;
    }),
  );
  if (outcome !== ROLLBACK || observed === undefined) throw outcome;
  return observed.value;
}

export function registerStatementFailureEvidenceIntegrationTests(
  context: IntegrationTestContext,
): void {
  const isPostgres = POSTGRES_DRIVERS.has(context.driver);

  describe("Statement failure evidence", () => {
    it.runIf(isPostgres)(
      "records a server error with no unit open as aborting the transaction",
      async () => {
        const observed = await inRolledBackTransaction(
          context.getBackend(),
          async (tx) => {
            const native = resolveNativeTransactionState(tx);
            const failure = await failureOf(execute(tx, selectMissing));
            const refused = await failureOf(execute(tx, selectOne));
            return {
              failure: readStatementFailureEvidence(failure, native),
              refused: readStatementFailureEvidence(refused, native),
              unbound: readStatementFailureEvidence(
                failure,
                resolveNativeTransactionState({}),
              ),
            };
          },
        );
        expect(observed).toEqual({
          failure: {
            kind: "aborted",
            sqlState: UNDEFINED_TABLE_SQLSTATE,
            level: { scope: "transaction" },
          },
          // The receipt is the engine's own verdict: the transaction refuses
          // the next statement, and that refusal is a receipt too.
          refused: {
            kind: "aborted",
            sqlState: FAILED_TRANSACTION_SQLSTATE,
            level: { scope: "transaction" },
          },
          // Bound to the transaction that earned it.
          unbound: undefined,
        });
      },
    );

    it.skipIf(isPostgres)(
      "leaves a SQLite statement error without a receipt and the transaction live",
      async () => {
        const observed = await inRolledBackTransaction(
          context.getBackend(),
          async (tx) => {
            const native = resolveNativeTransactionState(tx);
            const failure = await failureOf(execute(tx, selectMissing));
            return {
              failed: failure instanceof Error,
              evidence: readStatementFailureEvidence(failure, native),
              next: await execute(tx, selectOne),
            };
          },
        );
        expect(observed).toEqual({
          failed: true,
          evidence: undefined,
          next: [{ one: 1 }],
        });
      },
    );

    it("records a server error after a Store unit's savepoint is established as aborting only that unit", async () => {
      const store = await context.createStore(evidenceGraph);
      const statements = requireStatementExecution(context);
      let observed: Readonly<Record<string, unknown>> = {};
      await store.transaction(async (tx) => {
        const [unit, unitBackend] = savepointUnitEntry(tx);
        const native = resolveNativeTransactionState(unitBackend);
        let inner: unknown;
        const escaped = await failureOf(
          runRecordedTransactionSavepoint(
            unit,
            unitBackend,
            statements,
            OUTER_UNIT_SAVEPOINT,
            async () => {
              inner = await failureOf(execute(unitBackend, selectMissing));
              observed = {
                inner: readStatementFailureEvidence(inner, native),
              };
              throw inner;
            },
          ),
        );
        observed = {
          ...observed,
          escapedIsInner: escaped === inner,
          escaped: readStatementFailureEvidence(escaped, native),
        };
        // Only the unit was aborted: its rollback recovered the transaction.
        await tx.nodes.EvidenceNote.create({ body: "after the unit" });
      });
      expect(observed).toEqual({
        inner:
          isPostgres ?
            {
              kind: "aborted",
              sqlState: UNDEFINED_TABLE_SQLSTATE,
              level: {
                scope: "unit",
                depth: 1,
                owner: "store",
                savepoint: OUTER_UNIT_SAVEPOINT,
              },
            }
          : undefined,
        escapedIsInner: true,
        // The unit rolled back to its savepoint before rethrowing.
        escaped: {
          kind: "restored",
          restoredBy: "session-savepoint",
          savepoint: OUTER_UNIT_SAVEPOINT,
        },
      });
      expect(await store.nodes.EvidenceNote.find()).toHaveLength(1);
    });

    it.runIf(isPostgres)(
      "records a server error inside nested Store units as aborting the innermost, at its depth",
      async () => {
        const store = await context.createStore(evidenceGraph);
        const statements = requireStatementExecution(context);
        let observed: unknown;
        await store.transaction(async (tx) => {
          const [outer, outerBackend] = savepointUnitEntry(tx);
          const native = resolveNativeTransactionState(outerBackend);
          await runRecordedTransactionSavepoint(
            outer,
            outerBackend,
            statements,
            OUTER_UNIT_SAVEPOINT,
            async () => {
              const [inner, innerBackend] = savepointUnitEntry(tx, outer);
              await failureOf(
                runRecordedTransactionSavepoint(
                  inner,
                  innerBackend,
                  statements,
                  INNER_UNIT_SAVEPOINT,
                  async () => {
                    const failure = await failureOf(
                      execute(innerBackend, selectMissing),
                    );
                    observed = readStatementFailureEvidence(failure, native);
                    throw failure;
                  },
                ),
              );
              return { action: "release", value: undefined };
            },
          );
          await tx.nodes.EvidenceNote.create({ body: "after the units" });
        });
        expect(observed).toEqual({
          kind: "aborted",
          sqlState: UNDEFINED_TABLE_SQLSTATE,
          level: {
            scope: "unit",
            depth: 2,
            owner: "store",
            savepoint: INNER_UNIT_SAVEPOINT,
          },
        });
        expect(await store.nodes.EvidenceNote.find()).toHaveLength(1);
      },
    );

    it.runIf(isPostgres)(
      "records a server error in a held unit before its savepoint as aborting the transaction",
      async () => {
        const store = await context.createStore(evidenceGraph);
        let observed: unknown;
        const outcome = await failureOf(
          store.transaction(async (tx) => {
            const [unit, unitBackend] = savepointUnitEntry(tx);
            const native = resolveNativeTransactionState(unitBackend);
            // The unit is held for admission from before the call's first
            // statement, but no savepoint protects its pre-savepoint reads.
            await runOperationUnit(unit, async () => {
              const failure = await failureOf(
                execute(unitBackend, selectMissing),
              );
              const next = await failureOf(execute(unitBackend, selectOne));
              observed = {
                failure: readStatementFailureEvidence(failure, native),
                next: readStatementFailureEvidence(next, native),
              };
            });
          }),
        );
        expect(outcome).toBeInstanceOf(Error);
        expect(observed).toEqual({
          failure: {
            kind: "aborted",
            sqlState: UNDEFINED_TABLE_SQLSTATE,
            level: { scope: "transaction" },
          },
          // The engine agrees: the whole transaction refuses what follows.
          next: {
            kind: "aborted",
            sqlState: FAILED_TRANSACTION_SQLSTATE,
            level: { scope: "transaction" },
          },
        });
        expect(await store.nodes.EvidenceNote.find()).toHaveLength(0);
      },
    );

    it.runIf(isPostgres)(
      "records a Store unit's failed SAVEPOINT statement as aborting the transaction",
      async () => {
        const store = await context.createStore(evidenceGraph);
        const statements = requireStatementExecution(context);
        let observed: unknown;
        const outcome = await failureOf(
          store.transaction(async (tx) => {
            const [unit, unitBackend] = savepointUnitEntry(tx);
            const native = resolveNativeTransactionState(unitBackend);
            let ranScope = false;
            const failure = await failureOf(
              runRecordedTransactionSavepoint(
                unit,
                unitBackend,
                statements,
                REJECTED_SAVEPOINT_NAME,
                () => {
                  ranScope = true;
                  return Promise.resolve({
                    action: "release",
                    value: undefined,
                  });
                },
              ),
            );
            const next = await failureOf(execute(unitBackend, selectOne));
            observed = {
              ranScope,
              failure: readStatementFailureEvidence(failure, native),
              next: readStatementFailureEvidence(next, native),
            };
          }),
        );
        expect(outcome).toBeInstanceOf(Error);
        expect(observed).toEqual({
          ranScope: false,
          failure: {
            kind: "aborted",
            sqlState: SYNTAX_ERROR_SQLSTATE,
            level: { scope: "transaction" },
          },
          next: {
            kind: "aborted",
            sqlState: FAILED_TRANSACTION_SQLSTATE,
            level: { scope: "transaction" },
          },
        });
      },
    );

    it.runIf(isPostgres)(
      "rethrows a failure inside an engine savepoint unit with restoration evidence",
      async () => {
        const observed = await inRolledBackCallerTransaction(
          context.getBackend(),
          async (caller, native) => {
            const engine = createPostgresBackend(native as never);
            const callerNative = resolveNativeTransactionState(caller);
            let inner: unknown;
            let innerEvidence: unknown;
            let innerRecovery: unknown;
            const escaped = await failureOf(
              engine.transaction(async (unitTx) => {
                innerRecovery = callerNative.engineSavepointRecoveries.at(-1);
                inner = await failureOf(execute(unitTx, selectMissing));
                innerEvidence = readStatementFailureEvidence(
                  inner,
                  callerNative,
                );
                throw inner;
              }),
            );
            return {
              inner: innerEvidence,
              innerRecovery,
              escapedIsInner: escaped === inner,
              escaped: readStatementFailureEvidence(escaped, callerNative),
              // The unit's rollback left the caller's transaction live.
              callerLive: await execute(caller, selectOne),
            };
          },
        );
        expect(observed.innerRecovery).toBeDefined();
        expect(observed).toEqual({
          inner: {
            kind: "aborted",
            sqlState: UNDEFINED_TABLE_SQLSTATE,
            level: {
              scope: "unit",
              depth: 1,
              owner: "engine",
              recovery: observed.innerRecovery,
            },
          },
          innerRecovery: observed.innerRecovery,
          escapedIsInner: true,
          escaped: { kind: "restored", restoredBy: "engine-unit" },
          callerLive: [{ one: 1 }],
        });
      },
    );

    it("rethrows a failed atomic-batch statement with restoration evidence", async () => {
      const observed = await inRolledBackTransaction(
        context.getBackend(),
        async (tx) => {
          const session = tx.capabilities.execution.atomicBatch === "session";
          const batch = resolveRegisteredAtomicSqlBatchExecutor(tx);
          if (batch === undefined) return { session, batch: false };
          const native = resolveNativeTransactionState(tx);
          const failure = await failureOf(
            batch([
              { sql: "SELECT 1 AS one", params: [] },
              { sql: `SELECT * FROM "${MISSING_RELATION}"`, params: [] },
            ]),
          );
          return {
            session,
            batch: true,
            failed: failure instanceof Error,
            evidence: readStatementFailureEvidence(failure, native),
            next: await execute(tx, selectOne),
          };
        },
      );
      expect(observed).toEqual(
        observed.session ?
          {
            session: true,
            batch: true,
            failed: true,
            evidence: {
              kind: "restored",
              restoredBy: "session-savepoint",
              savepoint: ATOMIC_PROGRAM_SAVEPOINT,
            },
            next: [{ one: 1 }],
          }
          // The declared gap: this session runs no atomic programs.
        : { session: false, batch: false },
      );
    });

    it("leaves a driver-side error without evidence and the transaction live", async () => {
      const observed = await inRolledBackTransaction(
        context.getBackend(),
        async (tx) => {
          const native = resolveNativeTransactionState(tx);
          const failure = await failureOf(
            execute(tx, sql`SELECT ${unserializableValue()} AS value`),
          );
          return {
            failed: failure instanceof Error,
            // Refused by the driver itself (better-sqlite3 reads an object as
            // named parameters and refuses the bind): no engine code anywhere.
            engineCodes: engineCodesOf(failure),
            evidence: readStatementFailureEvidence(failure, native),
            next: await execute(tx, selectOne),
          };
        },
      );
      expect(observed).toEqual({
        failed: true,
        engineCodes: [],
        evidence: undefined,
        next: [{ one: 1 }],
      });
    });

    it("declares whether the driver reports an engine-ended transaction", async () => {
      const observed = await inRolledBackTransaction(
        context.getBackend(),
        (tx) => {
          const probe = resolveTransactionEndProbe(tx);
          return Promise.resolve({
            declared:
              probe === undefined ? undefined : (
                { driver: probe.driver, declaration: probe.declaration }
              ),
            open:
              probe === undefined || probe.declaration === "none" ?
                undefined
              : probe.isTransactionOpen(),
          });
        },
      );
      const expected = EXPECTED_TRANSACTION_END_PROBES[context.driver];
      expect(observed).toEqual({
        declared: expected,
        open: expected === undefined ? undefined : true,
      });
    });

    it.skipIf(isPostgres)(
      "reports a SQLite transaction the engine ended through the declared probe",
      async () => {
        const backend = context.getBackend();
        const table = sql.identifier(ENGINE_ENDED_TABLE);
        const observed: {
          declaration?: string | undefined;
          openBefore?: boolean;
          conflict?: unknown;
          openAfter?: boolean;
        } = {};
        const ended = await failureOf(
          backend.transaction(async (tx) => {
            const probe = resolveTransactionEndProbe(tx);
            observed.declaration = probe?.declaration;
            if (probe === undefined || probe.declaration === "none") return;
            await executeStatement(
              tx,
              sql`CREATE TABLE ${table} (id INTEGER PRIMARY KEY)`,
            );
            await executeStatement(
              tx,
              sql`INSERT INTO ${table} (id) VALUES (1)`,
            );
            observed.openBefore = probe.isTransactionOpen();
            // The conflict clause makes the engine roll the whole transaction
            // back: the rejected statement does not say so, the probe does.
            observed.conflict = await failureOf(
              executeStatement(
                tx,
                sql`INSERT OR ROLLBACK INTO ${table} (id) VALUES (1)`,
              ),
            );
            observed.openAfter = probe.isTransactionOpen();
            throw ROLLBACK;
          }),
        );
        expect(ended).toBeInstanceOf(Error);
        expect(observed.declaration).not.toBe("none");
        expect(observed.openBefore).toBe(true);
        expect(observed.conflict).toBeInstanceOf(Error);
        expect(observed.openAfter).toBe(false);
        // The engine's rollback took the table with it.
        const remaining = await execute(
          backend,
          sql`SELECT count(*) AS tables FROM sqlite_master WHERE name = ${ENGINE_ENDED_TABLE}`,
        );
        expect(remaining).toEqual([{ tables: 0 }]);
      },
    );
  });
}
