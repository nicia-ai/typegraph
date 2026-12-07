import { expect } from "vitest";

import { KERNEL_HANDLE_READ_CEILINGS } from "./kernel-handle-read-baselines";
import {
  allowedHandleStatementRead,
  type HandleStatementRead,
} from "./kernel-handle-read-recorder";

/** The same closed-set ratchet runs over each engine's unchanged KT-8 matrix. */
export function expectClosedHandleReads(
  reads: readonly HandleStatementRead[],
  engine: keyof typeof KERNEL_HANDLE_READ_CEILINGS,
): void {
  const counts = new Map<string, number>();
  for (const read of reads) {
    if (read.route !== "direct") continue;
    counts.set(read.acquisition, (counts.get(read.acquisition) ?? 0) + 1);
  }
  const ceiling = KERNEL_HANDLE_READ_CEILINGS[engine];
  const expected: Readonly<Record<string, number>> = ceiling;
  expect([...counts.keys()].toSorted(), `${engine} acquisition frames`).toEqual(
    Object.keys(ceiling).toSorted(),
  );
  for (const [frame, count] of counts)
    expect(count, `${engine}: ${frame}`).toBeLessThanOrEqual(
      expected[frame] ?? -1,
    );
  expect(
    reads.some(
      (read) =>
        read.route === "direct" &&
        allowedHandleStatementRead(read) === "flushTarget",
    ),
    `${engine} flushTarget acquisition`,
  ).toBe(true);
}
