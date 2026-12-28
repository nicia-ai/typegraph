/** Which tables one `refreshStatistics()` analyzes. */
import { describe, expect, it } from "vitest";

import { analyzedTables } from "../src/backend/drizzle/statistics-relations";

const NAMES = {
  nodes: "n",
  edges: "e",
  uniques: "u",
  fulltext: "f",
  recordedNodes: "rn",
  recordedEdges: "re",
  recordedClock: "rc",
  recordedIdentityAssertions: "ria",
  identityAssertions: "ia",
  identityClosure: "ic",
  identitySeparation: "is",
};

describe("analyzedTables", () => {
  it("covers every relation when none is named", () => {
    expect(analyzedTables(NAMES, true, undefined)).toEqual({
      core: ["n", "e", "u", "f"],
      optional: ["rn", "re", "rc", "ria", "ia", "ic", "is"],
    });
  });

  it("covers only the named relations", () => {
    expect(
      analyzedTables(NAMES, true, ["nodes", "fulltext", "recordedNodes"]),
    ).toEqual({ core: ["n", "f"], optional: ["rn"] });
    expect(analyzedTables(NAMES, true, [])).toEqual({ core: [], optional: [] });
  });

  it("analyzes no fulltext table on a backend without one", () => {
    expect(analyzedTables(NAMES, false, undefined).core).not.toContain("f");
    expect(analyzedTables(NAMES, false, ["fulltext"]).core).toEqual([]);
  });
});
