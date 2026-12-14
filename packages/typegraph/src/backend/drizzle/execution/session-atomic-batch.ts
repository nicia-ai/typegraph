import { CompilerInvariantError } from "../../../errors";
import {
  closeEngineSavepointRecovery,
  type EngineSavepointRecovery,
  type NativeTransactionState,
  openEngineSavepointRecovery,
} from "../../../store/native-transaction-state";
import type {
  AtomicSqlBatchExecutor,
  CompiledAtomicSqlStatement,
} from "../../capabilities/atomic-sql-program";
import { markSavepointRecoveredError } from "../../native-transaction-handle";
import {
  type DriverSavepointScope,
  runSessionSavepoint,
  type SavepointGuard,
  SavepointRecoveryFailure,
} from "../../session-savepoint";
import { settleMember } from "../../transaction-gate";
import { grantUnitCleanup } from "./transaction-execution";
import type { DispatchAdmitting, SqlExecutionAdapter } from "./types";

type SessionAtomicBatchExecution = Readonly<{
  executeCompiled: NonNullable<SqlExecutionAdapter["executeCompiled"]>;
  runExclusive: NonNullable<SqlExecutionAdapter["runExclusive"]>;
  enterDriverScope?: DriverSavepointScope | undefined;
  guardSavepoint?: SavepointGuard | undefined;
  /**
   * The adapter whose execution admits the session's statements: the
   * program savepoint's own `ROLLBACK TO` and `RELEASE` are granted the
   * program's unit token there, as the cleanup of the unit it owns.
   */
  cleanupGrantTarget?: DispatchAdmitting | undefined;
  /**
   * The native transaction the session runs on. A program binds the driver
   * rejections of its statements to its own recoverable unit there, and
   * dooms the transaction when its savepoint could not be rolled back, so the
   * transaction may still hold the statements of the program that ran before
   * its failure.
   */
  nativeState?: (() => NativeTransactionState) | undefined;
}>;

type SessionAtomicBatchAdapter = Readonly<{
  executeAtomicBatch: AtomicSqlBatchExecutor;
}>;

const ATOMIC_PROGRAM_SAVEPOINT = "typegraph_atomic_program";

/** Dooms the native transaction with a program failure it cannot restore. */
function settleProgramFailure(
  native: NativeTransactionState,
  failure: unknown,
): void {
  settleMember(native, "atomic-sql-program", "effect", undefined, false, {
    status: "unrecoverable",
    error: failure,
  });
}

/**
 * Closes a program's recoverable unit. A driver rejection the unit recorded
 * that its savepoint rollback did not restore dooms the transaction.
 */
function endEngineRecovery(
  native: NativeTransactionState,
  engineRecovery: EngineSavepointRecovery,
  restoredFailure: unknown,
): void {
  closeEngineSavepointRecovery(native, engineRecovery);
  if (
    engineRecovery.failure !== undefined &&
    engineRecovery.failure.cause !== restoredFailure
  ) {
    settleProgramFailure(native, engineRecovery.failure.cause);
  }
}

/**
 * Adapts one already-open, exclusively reservable transaction session to the
 * closed atomic-program transport.
 *
 * `runExclusive` is load-bearing: queueing each statement independently would
 * let unrelated work on the same transaction interleave with a program. The
 * returned batch owns one queue slot for the whole savepoint scope, while the
 * outer transaction owns commit and rollback. A savepoint keeps deliberate
 * constraint refusals from aborting that outer transaction before Store
 * diagnostics can translate them to typed errors. When that savepoint
 * cannot be rolled back, the program dooms the outer transaction through
 * `doom` before it rejects.
 */
export function createSessionAtomicBatchAdapter(
  execution: SessionAtomicBatchExecution,
): SessionAtomicBatchAdapter {
  const {
    executeCompiled,
    runExclusive,
    enterDriverScope,
    guardSavepoint,
    cleanupGrantTarget,
    nativeState,
  } = execution;
  const port = {
    executeControl: (statement: string) =>
      executeCompiled({ sql: statement, params: [] }),
    // `runSessionSavepoint` sends only its own savepoint's `ROLLBACK TO` and
    // `RELEASE` through the cleanup port.
    executeCleanup:
      cleanupGrantTarget === undefined ? undefined : (
        (statement: string) => {
          const compiled = { sql: statement, params: [] };
          grantUnitCleanup(
            cleanupGrantTarget.execution,
            compiled,
            statement.startsWith("ROLLBACK") ? "rollback" : "release",
          );
          return executeCompiled(compiled);
        }
      ),
    enterDriverScope,
    guardSavepoint,
  };

  return {
    async executeAtomicBatch<TRow>(
      statements: readonly CompiledAtomicSqlStatement[],
    ) {
      if (statements.length === 0) return [];
      return runExclusive(async () => {
        // Also the program's recoverable unit on the native transaction:
        // driver rejections inside it record their failure here.
        const recovery: EngineSavepointRecovery & { rolledBack: boolean } = {
          rolledBack: false,
          failure: undefined,
        };
        const native = nativeState?.();
        if (native !== undefined) openEngineSavepointRecovery(native, recovery);
        let restoredFailure: unknown;
        try {
          // PostgreSQL protocol- and SQL-level prepared statements survive
          // ROLLBACK TO SAVEPOINT (verified on PostgreSQL 18), so recovery
          // restores data state without invalidating the session's cache.
          return await runSessionSavepoint(
            port,
            ATOMIC_PROGRAM_SAVEPOINT,
            async () => {
              const results: (readonly TRow[])[] = [];
              for (const statement of statements) {
                results.push(await executeCompiled<TRow>(statement));
              }
              return { action: "release", value: results };
            },
            () => {
              recovery.rolledBack = true;
            },
          );
        } catch (error) {
          if (error instanceof SavepointRecoveryFailure) {
            // The program's earlier statements may still be applied on the
            // transaction: no session of it may commit what it holds now.
            if (native !== undefined) settleProgramFailure(native, error);
            throw new CompilerInvariantError(
              "An atomic transaction session could not restore its savepoint after a failed program.",
              {},
              { cause: error },
            );
          }
          if (recovery.rolledBack) {
            markSavepointRecoveredError(error);
            restoredFailure = error;
          }
          throw error;
        } finally {
          if (native !== undefined) {
            endEngineRecovery(native, recovery, restoredFailure);
          }
        }
      });
    },
  };
}
