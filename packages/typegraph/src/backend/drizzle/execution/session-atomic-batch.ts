import { CompilerInvariantError } from "../../../errors";
import type { NativeTransactionState } from "../../../store/native-transaction-state";
import type {
  AtomicSqlBatchExecutor,
  CompiledAtomicSqlStatement,
} from "../../capabilities/atomic-sql-program";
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
  /**
   * Dooms the native transaction the session runs on, with `failure` as
   * what doomed it: called when the program's savepoint could not be rolled
   * back, so the transaction may still hold the statements of the program
   * that ran before its failure.
   */
  doom?: ((failure: SavepointRecoveryFailure) => void) | undefined;
  /**
   * The native transaction the session runs on, resolved when a program
   * starts: the program's savepoint is recorded as established on it, and a
   * program failure rethrown after its savepoint was restored carries
   * restoration evidence bound to it (`runSessionSavepoint`).
   */
  nativeTransaction?: (() => NativeTransactionState) | undefined;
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
    doom,
    nativeTransaction,
  } = execution;
  const control = {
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
        try {
          // PostgreSQL protocol- and SQL-level prepared statements survive
          // ROLLBACK TO SAVEPOINT (verified on PostgreSQL 18), so recovery
          // restores data state without invalidating the session's cache.
          const native = nativeTransaction?.();
          return await runSessionSavepoint(
            {
              ...control,
              establishment:
                native === undefined ? undefined : { native, owner: "member" },
            },
            ATOMIC_PROGRAM_SAVEPOINT,
            async () => {
              const results: (readonly TRow[])[] = [];
              for (const statement of statements) {
                results.push(await executeCompiled<TRow>(statement));
              }
              return { action: "release", value: results };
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
          throw error;
        }
      });
    },
  };
}
