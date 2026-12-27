import type { StatisticsRelation } from "../types";

type AnalyzedTables = Readonly<{
  /** Always present. */
  core: readonly string[];
  /** Absent from a database created before the feature that added them. */
  optional: readonly string[];
}>;

const ALWAYS_PRESENT = [
  "nodes",
  "edges",
  "uniques",
  "fulltext",
] as const satisfies readonly StatisticsRelation[];

const REFRESHED_AS_A_WHOLE = [
  "recordedNodes",
  "recordedEdges",
  "recordedClock",
  "recordedIdentityAssertions",
  "identityAssertions",
  "identityClosure",
  "identitySeparation",
] as const;

type AnalyzedTableNames = Readonly<
  Record<
    (typeof ALWAYS_PRESENT)[number] | (typeof REFRESHED_AS_A_WHOLE)[number],
    string
  >
>;

/**
 * The tables one `refreshStatistics()` analyzes: every TypeGraph relation the
 * planner's choices depend on, or of those only the `requested` ones. A
 * backend without fulltext has no fulltext table, so it analyzes none.
 */
export function analyzedTables(
  tableNames: AnalyzedTableNames,
  hasFulltext: boolean,
  requested: readonly StatisticsRelation[] | undefined,
): AnalyzedTables {
  const wanted = (relation: string): boolean =>
    requested === undefined ||
    (requested as readonly string[]).includes(relation);
  return {
    core: ALWAYS_PRESENT.filter(
      (relation) =>
        wanted(relation) && (relation !== "fulltext" || hasFulltext),
    ).map((relation) => tableNames[relation]),
    optional: REFRESHED_AS_A_WHOLE.filter((relation) => wanted(relation)).map(
      (relation) => tableNames[relation],
    ),
  };
}
