type DetailValues = Readonly<{
  calls: number;
  statements: number;
  awaits: number;
  allocatedBytes: number;
}>;

export type PerfGateMode = "record" | "enforce";

export function perfGateMode(value: string | undefined): PerfGateMode {
  if (value === undefined || value === "record") return "record";
  if (value === "enforce") return "enforce";
  throw new Error(`Unknown TYPEGRAPH_PERF_GATE value: ${value}`);
}

export function perfGateFails(
  mode: PerfGateMode,
  reasons: readonly string[],
): boolean {
  return mode === "enforce" && reasons.length > 0;
}

export function assertPositiveInstructionSample(
  value: number,
  row: string,
  tree: string,
): void {
  if (!Number.isFinite(value) || value <= 0)
    throw new Error(
      `Invalid per-write instructions for ${row} on ${tree}: ${value}`,
    );
}

export function storedMetricUpdateMode(
  requested: boolean,
  instructionsStatus: "fulfilled" | "rejected",
): boolean {
  return requested && instructionsStatus === "fulfilled";
}

export function shouldRewriteDetails(
  previous: DetailValues,
  actual: DetailValues,
  allocationBaselineChanged: boolean,
): boolean {
  return (
    previous.calls !== actual.calls ||
    previous.statements !== actual.statements ||
    previous.awaits !== actual.awaits ||
    allocationBaselineChanged
  );
}
