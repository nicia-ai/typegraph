type PerfLedgerRow = Readonly<{ id: string; family: string; owner: string }>;

export function assertPerfLedgerOwners(rows: readonly PerfLedgerRow[]): void {
  const invalid = rows
    .filter(
      (row) => row.family.startsWith("perf:") && !/^R[1-7]$/.test(row.owner),
    )
    .map((row) => `${row.id}:${row.owner}`);
  if (invalid.length > 0) {
    throw new Error(
      `Perf ledger rows require an R1–R7 owner: ${invalid.join(", ")}`,
    );
  }
}
