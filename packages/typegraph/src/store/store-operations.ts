import type { GraphDef } from "../core/define-graph";
import { validityWindowContainsInstant } from "../utils/date";
import { resolveTemporalReadParams } from "./collections/temporal-read-params";
import type { StoreState } from "./store-state";
import {
  AUTO_REFRESH_STATISTICS_ROW_THRESHOLD,
  type QueryOptions,
} from "./types";

/** The single owner of the store-wide unchanged-upsert enablement decision. */
export function coalescesUnchangedUpserts<
  G extends GraphDef,
  TNativeTransaction,
>(state: StoreState<G, TNativeTransaction>): boolean {
  return state.options?.coalesceUnchangedUpserts === true;
}

/**
 * Refreshes planner statistics after an autocommit bulk write that
 * reached the configured row threshold. A refresh failure must never
 * fail the (already committed) write — it degrades to a warning.
 */
export async function maybeRefreshStatisticsAfterBulk<
  G extends GraphDef,
  TNativeTransaction,
>(state: StoreState<G, TNativeTransaction>, rowCount: number): Promise<void> {
  const configured = state.options?.autoRefreshStatistics;
  if (configured === false) return;
  const threshold = configured ?? AUTO_REFRESH_STATISTICS_ROW_THRESHOLD;
  if (rowCount < threshold) return;
  try {
    await state.store.refreshStatistics();
  } catch (error) {
    console.warn(
      "typegraph: statistics refresh after bulk write failed; run " +
        "store.refreshStatistics() to avoid stale planner statistics.",
      error,
    );
  }
}

export function temporalRowMatcher<G extends GraphDef, TNativeTransaction>(
  state: StoreState<G, TNativeTransaction>,
  options?: QueryOptions,
): (
  row: Readonly<{
    deleted_at: string | undefined;
    valid_from: string | undefined;
    valid_to: string | undefined;
  }>,
) => boolean {
  // Resolve the coordinate ONCE (via the shared resolveTemporalReadParams, so
  // the in-memory getById/getByIds filter cannot drift from the SQL-side
  // filter, and a non-canonical asOf is rejected here too). Returning a
  // predicate lets getByIds pin one instant for the whole batch instead of
  // recomputing nowIso() — and re-validating — per row.
  const { temporalMode, asOf } = resolveTemporalReadParams(
    options,
    state.graph.defaults.temporalMode,
  );

  return (row) => {
    switch (temporalMode) {
      case "current":
      case "asOf": {
        // resolveTemporalReadParams always resolves an instant for these modes.
        if (row.deleted_at || asOf === undefined) return false;
        return validityWindowContainsInstant(
          row.valid_from,
          row.valid_to,
          asOf,
        );
      }
      case "includeEnded": {
        return !row.deleted_at;
      }
      case "includeTombstones": {
        return true;
      }
    }
  };
}
