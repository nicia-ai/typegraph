import { describe, expect, it } from "vitest";

import {
  assertPositiveInstructionSample,
  perfGateFails,
  perfGateMode,
  shouldRewriteDetails,
  storedMetricUpdateMode,
} from "../../scripts/perf-counts/gate-decisions";

describe("perf count gate decisions", () => {
  it("records decisions without failing and preserves enforce failures", () => {
    expect(perfGateMode(undefined)).toBe("record");
    expect(perfGateFails("record", ["rise"])).toBe(false);
    expect(perfGateFails("record", ["decrease"])).toBe(false);
    expect(perfGateFails("enforce", ["rise"])).toBe(true);
    expect(perfGateFails("enforce", [])).toBe(false);
    expect(() => perfGateMode("unknown")).toThrow(
      /Unknown TYPEGRAPH_PERF_GATE value: unknown/u,
    );
  });
  it("refuses zero and negative per-write instructions on either tree", () => {
    for (const tree of ["base", "current"])
      for (const value of [0, -1])
        expect(() => {
          assertPositiveInstructionSample(value, "claim-h0", tree);
        }).toThrow(/Invalid.*instructions.*claim-h0/u);
    expect(() => {
      assertPositiveInstructionSample(1, "claim-h0", "base");
    }).not.toThrow();
  });

  it("disables stored-baseline updates after rejected instructions", () => {
    expect(storedMetricUpdateMode(true, "rejected")).toBe(false);
    expect(storedMetricUpdateMode(true, "fulfilled")).toBe(true);
    expect(storedMetricUpdateMode(false, "fulfilled")).toBe(false);
  });

  it("ignores raw allocation sampling noise in detail rewrites", () => {
    const previous = {
      calls: 2,
      statements: 3,
      awaits: 4,
      allocatedBytes: 100,
    };
    expect(
      shouldRewriteDetails(
        previous,
        { ...previous, allocatedBytes: 101 },
        false,
      ),
    ).toBe(false);
    expect(
      shouldRewriteDetails(
        previous,
        { ...previous, allocatedBytes: 101 },
        true,
      ),
    ).toBe(true);
    expect(
      shouldRewriteDetails(previous, { ...previous, calls: 3 }, false),
    ).toBe(true);
  });
});
