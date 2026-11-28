import { describe, expect, it } from "vitest";

import { type VectorCapabilities } from "../src/backend/types";
import { libsqlVectorStrategy } from "../src/query/dialect/vector/libsql-strategy";
import { pgvectorStrategy } from "../src/query/dialect/vector/pgvector-strategy";
import { sqliteVecStrategy } from "../src/query/dialect/vector/sqlite-vec-strategy";
import { resolveRepeatableApproximateSearch } from "../src/query/dialect/vector-strategy";

describe("resolveRepeatableApproximateSearch", () => {
  it("never assumes a strategy that declares nothing is repeatable", () => {
    const {
      repeatableApproximateSearch: _declared,
      ...undeclared
    }: VectorCapabilities = pgvectorStrategy.capabilities;
    expect(resolveRepeatableApproximateSearch(undeclared)).toEqual({
      repeatable: false,
      reason:
        "the vector strategy does not declare capabilities.repeatableApproximateSearch",
    });
  });

  it("declares pgvector's repeatability only for an unchanged plan and names what a caller must hold constant", () => {
    const declared = resolveRepeatableApproximateSearch(
      pgvectorStrategy.capabilities,
    );
    // The planner can switch between the index scan and an exact scan, and
    // the index's own search settings change which candidates it reads, so a
    // page walk is repeatable only while those stay as they were.
    expect({
      repeatable: declared.repeatable,
      holds: declared.repeatable ? declared.holds : undefined,
      namesSettings:
        declared.repeatable && declared.holds === "for-unchanged-plan" ?
          ["enable_indexscan", "hnsw.ef_search", "ivfflat.probes", "ANALYZE"]
            .filter((setting) => declared.holdConstant.includes(setting))
            .join(", ")
        : undefined,
    }).toEqual({
      repeatable: true,
      holds: "for-unchanged-plan",
      namesSettings:
        "enable_indexscan, hnsw.ef_search, ivfflat.probes, ANALYZE",
    });
    expect(sqliteVecStrategy.capabilities.repeatableApproximateSearch).toEqual({
      repeatable: true,
      holds: "always",
    });
  });

  it("reads each bundled strategy's own declaration", () => {
    expect(
      [pgvectorStrategy, sqliteVecStrategy, libsqlVectorStrategy].map(
        (strategy) =>
          resolveRepeatableApproximateSearch(strategy.capabilities).repeatable,
      ),
    ).toEqual([true, true, false]);
  });
});
