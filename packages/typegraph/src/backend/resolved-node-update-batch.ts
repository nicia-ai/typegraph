/**
 * Bind parameters in one resolved node replacement statement, excluding its
 * entries: the graph, the kind, the update timestamp, and the count gate.
 */
const RESOLVED_NODE_UPDATE_BATCH_FIXED_BIND_COUNT = 4;

/**
 * Each entry contributes one relational row: id, new props, and the expected
 * version and stored props of the row it was read from.
 */
const RESOLVED_NODE_UPDATE_BATCH_ENTRY_BIND_COUNT = 4;

/**
 * In a statement that restores any row, every entry also states whether it
 * restores its row, and the window a restored row gets.
 */
const RESOLVED_NODE_RESTORE_BATCH_ENTRY_BIND_COUNT =
  RESOLVED_NODE_UPDATE_BATCH_ENTRY_BIND_COUNT + 3;

/**
 * How many entries one resolved-update statement can hold within the target's
 * advertised bind budget. An absent budget is an explicit admission that this
 * backend has no known ceiling.
 */
export function resolvedNodeUpdateBatchCapacity(
  maxBindParameters: number | undefined,
  restoresRows: boolean,
): number {
  if (maxBindParameters === undefined) return Number.MAX_SAFE_INTEGER;
  return Math.max(
    0,
    Math.floor(
      (maxBindParameters - RESOLVED_NODE_UPDATE_BATCH_FIXED_BIND_COUNT) /
        (restoresRows ?
          RESOLVED_NODE_RESTORE_BATCH_ENTRY_BIND_COUNT
        : RESOLVED_NODE_UPDATE_BATCH_ENTRY_BIND_COUNT),
    ),
  );
}

/**
 * The one owner of whether the portable resolved-update statement fits the
 * target's advertised bind budget ({@link resolvedNodeUpdateBatchCapacity}).
 */
export function resolvedNodeUpdateBatchFitsBindBudget(
  entryCount: number,
  maxBindParameters: number | undefined,
  restoresRows = false,
): boolean {
  if (!Number.isSafeInteger(entryCount) || entryCount < 1) return false;
  return (
    entryCount <=
    resolvedNodeUpdateBatchCapacity(maxBindParameters, restoresRows)
  );
}
