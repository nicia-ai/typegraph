/**
 * In-repo transitional ledger and final-stage gate (`l-final-gate.py` semantics).
 *
 * Default mode (TYPEGRAPH_LEDGER_STAGE unset):
 * - Validates `transitional-ledger.yaml` structure (unique ids, owner, stage,
 *   single-line reason, parseable removal check).
 * - Enforces `baseline === floor + sum(row.count)` across every ratchet family
 *   in `ratchet-baselines.json` and `statement-site-ledger.json`, and refuses
 *   unknown family references.
 * - Fails any row whose removal check ALREADY passes (stale row).
 *
 * Final-stage mode (`TYPEGRAPH_LEDGER_STAGE=L` or `TYPEGRAPH_LEDGER_STAGE=C7`):
 * - Stage `L`: defers only rows whose owner matches `later_than_L`; runs every
 *   other row's removal check and fails on any open row or non-deferred family
 *   above its floor.
 * - Stage `C7`: nothing is deferred; the ledger must be empty and every family
 *   must be at or below its floor.
 */
import { describe, expect, it } from "vitest";

import {
  evaluateTransitionalLedger,
  loadTransitionalLedger,
  resolveLedgerStageFromEnv,
} from "./ratchet-helper";

describe("transitional ledger", () => {
  it("parses cleanly with valid structure and row accounting", () => {
    const ledger = loadTransitionalLedger();
    expect(ledger.version).toBe(1);

    const evaluation = evaluateTransitionalLedger();
    expect(evaluation.accountingErrors).toEqual([]);
  });

  it("contains no stale rows whose removal check already passes", () => {
    const evaluation = evaluateTransitionalLedger();
    expect(evaluation.staleRows).toEqual([]);
  });

  it("honors TYPEGRAPH_LEDGER_STAGE=L|C7 final-stage semantics when set", () => {
    const stage = resolveLedgerStageFromEnv();
    if (stage === undefined) return;

    const evaluation = evaluateTransitionalLedger({ stage });
    expect(evaluation.accountingErrors).toEqual([]);
    const formattedRowFailures = evaluation.stageFailures.map(
      (failure) =>
        `[${failure.id}] (owner ${failure.owner}, stage ${failure.stage}): ${failure.failures.join("; ")}`,
    );
    expect(formattedRowFailures).toEqual([]);
    expect(evaluation.floorFailures).toEqual([]);
  });
});
