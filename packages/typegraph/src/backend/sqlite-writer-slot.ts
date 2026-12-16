/** The shared no-op statement that acquires SQLite's transaction writer slot. */
import { sql, type SqlFragment } from "../query/sql-fragment";
import {
  asCompiledControlStatementSql,
  asCompiledWriteStatementSql,
  type CompiledStatementSql,
} from "../query/sql-intent";
import { resolveNativeTransactionState } from "../store/native-transaction-state";
import { typeGraphGlobalSymbol } from "../utils/global-symbol";
import { resolveNativeTransactionHandle } from "./native-transaction-handle";

/** No graph row changes; its UPDATE still reserves the connection's slot. */
export function engineSerializedWriterSlotStatement(
  nodesTable: SqlFragment,
): CompiledStatementSql {
  const statement = sql`UPDATE ${nodesTable} SET graph_id = graph_id WHERE 0`;
  asCompiledWriteStatementSql(statement);
  return asCompiledControlStatementSql(statement);
}

// Attach private evidence to the state the native owner already shares.
const OWNED_WRITER_SLOT = typeGraphGlobalSymbol("sqlite-owned-writer-slot-v1");

function writerGenerationState(target: object): object | undefined {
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
  if (native === undefined || Object.hasOwn(native, OWNED_WRITER_SLOT))
    return run();
  Object.defineProperty(native, OWNED_WRITER_SLOT, {
    value: true,
    configurable: true,
  });
  try {
    return await run();
  } finally {
    Reflect.deleteProperty(native, OWNED_WRITER_SLOT);
  }
}

/** Whether the held target reaches the writer generation an opener proved. */
export function hasOwnedSqliteWriterSlot(target: object): boolean {
  const native = writerGenerationState(target);
  return native !== undefined && Object.hasOwn(native, OWNED_WRITER_SLOT);
}
