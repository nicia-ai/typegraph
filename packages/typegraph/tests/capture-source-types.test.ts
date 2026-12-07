/**
 * Type pins for the recorded-capture guards' statement sources: each guard
 * admits exactly the statements its body sends. Every assertion here is
 * checked by `tsc`; the runtime body of each `it` is empty.
 */
import { describe, expectTypeOf, it } from "vitest";

import type { StatementKeys } from "../src/store/operation-scope";
import {
  assertRecordedCaptureTransactionIsolation,
  executeStatement,
  requireCaptureStatements,
} from "../src/store/recorded-capture/guards";

type AfterSource<Parameters_ extends readonly unknown[]> =
  Parameters_ extends readonly [unknown, ...infer Rest] ? Rest : never;

/** Never called: a capture guard takes a source keyed by what it sends. */
function captureSourcePins(
  writes: StatementKeys<"executeStatement">,
  reads: StatementKeys<"execute">,
  statement: AfterSource<Parameters<typeof executeStatement>>,
  isolation: AfterSource<
    Parameters<typeof assertRecordedCaptureTransactionIsolation>
  >,
): void {
  requireCaptureStatements(writes);
  void executeStatement(writes, ...statement);
  // @ts-expect-error a source without executeStatement cannot capture
  requireCaptureStatements(reads);
  // @ts-expect-error a source without executeStatement cannot capture
  void executeStatement(reads, ...statement);
  void assertRecordedCaptureTransactionIsolation(reads, ...isolation);
  // @ts-expect-error the isolation probe sends execute
  void assertRecordedCaptureTransactionIsolation(writes, ...isolation);
}

describe("recorded-capture guard sources", () => {
  it("admit exactly the statements each guard sends", () => {
    expectTypeOf(captureSourcePins).toBeFunction();
  });
});
