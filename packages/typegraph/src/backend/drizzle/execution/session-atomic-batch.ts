import { CompilerInvariantError } from "../../../errors";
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
import type { SqlExecutionAdapter } from "./types";

type SessionAtomicBatchExecution = Readonly<{
  executeCompiled: NonNullable<SqlExecutionAdapter["executeCompiled"]>;
  runExclusive: NonNullable<SqlExecutionAdapter["runExclusive"]>;
  enterDriverScope?: DriverSavepointScope | undefined;
  guardSavepoint?: SavepointGuard | undefined;
  /** Binds driver rejection evidence to this program's recoverable unit. */
  beginRecovery: () => (restoredFailure?: unknown) => void;
  /**
   * Dooms the native transaction the session runs on, with `failure` as
   * what doomed it: called when the program's savepoint could not be rolled
   * back, so the transaction may still hold the statements of the program
   * that ran before its failure.
   */
  doom?: ((failure: SavepointRecoveryFailure) => void) | undefined;
}>;

type SessionAtomicBatchAdapter = Readonly<{
  executeAtomicBatch: AtomicSqlBatchExecutor;
}>;

const ATOMIC_PROGRAM_SAVEPOINT = "typegraph_atomic_program";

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
    beginRecovery,
    doom,
  } = execution;
  const port = {
    executeControl: (statement: string) =>
      executeCompiled({ sql: statement, params: [] }),
    enterDriverScope,
    guardSavepoint,
  };

  return {
    async executeAtomicBatch<TRow>(
      statements: readonly CompiledAtomicSqlStatement[],
    ) {
      if (statements.length === 0) return [];
      return runExclusive(async () => {
        const recovery = { rolledBack: false };
        const endRecovery = beginRecovery();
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
            doom?.(error);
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
          endRecovery(restoredFailure);
        }
      });
    },
  };
}
