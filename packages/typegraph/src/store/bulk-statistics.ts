import type { StatisticsRelation } from "../backend/types";
import { getSearchableFields } from "../core/searchable";
import type { KindEntity, NodeRegistration } from "../core/types";
import type { KindRegistry } from "../registry";
import { nodeClaimSites } from "./claims/sites";

/**
 * How much a kind grows before the next automatic refresh, as a share of the
 * rows written to it by the last one. The planner's estimate of the kind is
 * then never short by more than this, and a load of any length refreshes a
 * number of times logarithmic in its size.
 */
const REFRESH_GROWTH = 0.5;

/** The relations a bulk write of one node kind fills. */
export function nodeStatisticsRelations(
  registry: KindRegistry,
  registration: NodeRegistration,
  capturesHistory: boolean,
): readonly StatisticsRelation[] {
  const { type, unique = [] } = registration;
  const relations: StatisticsRelation[] = ["nodes"];
  // A create owes every claim any other write of the kind can.
  if (nodeClaimSites(registry, type.kind, unique, "create").length > 0)
    relations.push("uniques");
  if (getSearchableFields(type.schema).length > 0) relations.push("fulltext");
  if (capturesHistory) relations.push("recordedNodes");
  return relations;
}

/** The relations a bulk write of one edge kind fills. */
export function edgeStatisticsRelations(
  capturesHistory: boolean,
): readonly StatisticsRelation[] {
  return capturesHistory ? ["edges", "recordedEdges"] : ["edges"];
}

export type BulkStatisticsSchedule = Readonly<{
  /**
   * Counts one committed bulk write and runs `refresh` when it is due.
   * Rejects as `refresh` does; the kind is then due again after another
   * `threshold` rows.
   */
  afterWrite: (
    entity: KindEntity,
    kind: string,
    rowCount: number,
    refresh: () => Promise<void>,
  ) => Promise<void>;
}>;

/**
 * Decides when a store's bulk writes refresh planner statistics. A kind is
 * first due when the store has written `threshold` rows of it, in one call or
 * in many: how many rows the relation held before is unknown, and a kind the
 * statistics have never seen is estimated at about one row. After that it is
 * due when it has grown by {@link REFRESH_GROWTH}. Growth is counted per kind,
 * so a kind loaded late is not hidden behind a large one loaded earlier.
 */
export function createBulkStatisticsSchedule(
  threshold: number,
): BulkStatisticsSchedule {
  const kinds = new Map<string, { written: number; dueAt: number }>();

  return {
    async afterWrite(entity, kind, rowCount, refresh) {
      const key = `${entity}:${kind}`;
      const growth = kinds.get(key) ?? { written: 0, dueAt: threshold };
      kinds.set(key, growth);
      growth.written += rowCount;
      if (growth.written < growth.dueAt) return;
      // Set first, so writes finishing together share one refresh.
      growth.dueAt = growth.written * (1 + REFRESH_GROWTH);
      try {
        await refresh();
      } catch (error) {
        growth.dueAt = growth.written + threshold;
        throw error;
      }
    },
  };
}
