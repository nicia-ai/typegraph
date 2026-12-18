/** The shared no-op statement that acquires SQLite's transaction writer slot. */
import { sql, type SqlFragment } from "../query/sql-fragment";
import {
  asCompiledControlStatementSql,
  asCompiledWriteStatementSql,
  type CompiledStatementSql,
} from "../query/sql-intent";
import {
  type NativeTransactionState,
  resolveNativeTransactionState,
  SQLITE_OWNED_WRITER_SLOT,
} from "../store/native-transaction-state";
import { resolveNativeTransactionHandle } from "./native-transaction-handle";

/** No graph row changes; its UPDATE still reserves the connection's slot. */
export function engineSerializedWriterSlotStatement(
  nodesTable: SqlFragment,
): CompiledStatementSql {
  const statement = sql`UPDATE ${nodesTable} SET graph_id = graph_id WHERE 0`;
  asCompiledWriteStatementSql(statement);
  return asCompiledControlStatementSql(statement);
}

function writerGenerationState(
  target: object,
): NativeTransactionState | undefined {
  if (resolveNativeTransactionHandle(target) === undefined) return;
  return resolveNativeTransactionState(target);
}

/**
 * Keeps the opener's witness for this native generation during its callback.
 * Only call this after a writer transaction has actually been opened.
 */
export async function withOwnedSqliteWriterSlot<T>(
  target: object,
  run: () => Promise<T>,
): Promise<T> {
  const native = writerGenerationState(target);
  if (native === undefined || native[SQLITE_OWNED_WRITER_SLOT] === true)
    return run();
  // Assign the pre-declared field; deleting a non-last property would put the
  // shared state in dictionary mode, making later transaction reads slower.
  native[SQLITE_OWNED_WRITER_SLOT] = true;
  try {
    return await run();
  } finally {
    native[SQLITE_OWNED_WRITER_SLOT] = undefined;
  }
}

/** Whether the held target reaches the writer generation an opener proved. */
export function hasOwnedSqliteWriterSlot(target: object): boolean {
  const native = writerGenerationState(target);
  return native?.[SQLITE_OWNED_WRITER_SLOT] === true;
}
