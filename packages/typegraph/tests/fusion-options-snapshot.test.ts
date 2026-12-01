import { describe, expect, it } from "vitest";

import { snapshotHybridFusionOptions } from "../src/query/builder/validation";

describe("snapshotHybridFusionOptions", () => {
  it("reads each supported option once, so a stateful getter cannot supply two values", () => {
    const reads: string[] = [];
    // Each read returns a larger value, so a second read would change the
    // snapshot as well as the count.
    function counted(name: string, first: number) {
      let next = first;
      return () => {
        reads.push(name);
        const value = next;
        next += 1;
        return value;
      };
    }
    const vector = counted("weights.vector", 1);
    const fulltext = counted("weights.fulltext", 2);
    const k = counted("k", 10);
    const weights = {
      get vector() {
        return vector();
      },
      get fulltext() {
        return fulltext();
      },
    };
    const options = {
      get k() {
        return k();
      },
      get weights() {
        reads.push("weights");
        return weights;
      },
    };
    expect({
      snapshot: snapshotHybridFusionOptions(options),
      reads: reads.toSorted(),
    }).toEqual({
      snapshot: { k: 10, weights: { vector: 1, fulltext: 2 } },
      reads: ["k", "weights", "weights.fulltext", "weights.vector"],
    });
  });
});
