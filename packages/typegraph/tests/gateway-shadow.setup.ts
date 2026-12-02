/**
 * The write gateway's shadow differential, run under every test file.
 *
 * While the gateway runs in shadow mode it refuses nothing; the hand-placed
 * effect boundary (`withOperationEffectBoundary`) still decides
 * `possiblyApplied`. Wherever that boundary observed an effect before a
 * failure, the gateway's per-root counter must have advanced too: an effect
 * the old mechanism saw and the gateway did not is a dispatch path the
 * gateway does not wrap. Each divergence fails the test that produced it.
 */
import { afterEach } from "vitest";

import {
  observeOperationEffectShadow,
  type OperationEffectShadowRecord,
} from "../src/store/operation-scope";

const divergences: OperationEffectShadowRecord[] = [];

observeOperationEffectShadow((record) => {
  if (record.possiblyApplied && record.marks <= record.since) {
    divergences.push(record);
  }
});

afterEach(() => {
  if (divergences.length === 0) return;
  const reported = divergences.splice(0);
  const failures = reported.map((record) =>
    record.failure instanceof Error ?
      `${record.failure.name}: ${record.failure.message}`
    : String(record.failure),
  );
  throw new Error(
    `Write gateway shadow divergence: the effect boundary recorded a possible effect the gateway's root counter did not see (${reported.length}):\n${failures.join("\n")}`,
  );
});
