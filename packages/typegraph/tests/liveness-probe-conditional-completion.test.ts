/**
 * A successful liveness probe clears only the uncertainty it was started for,
 * and only while that uncertainty is still current
 * (`clearNativeTransactionNeedsProbe`): a stale probe never clears a newer
 * uncertainty, never overwrites an ended or aborted engine, and never revives
 * a doomed transaction. A probe establishes liveness only.
 */
import { describe, expect, it } from "vitest";

import { admission, FAST } from "../src/backend/transaction-decision";
import { TransactionDoomedError } from "../src/errors";
import {
  clearNativeTransactionNeedsProbe,
  doomNativeTransaction,
  markNativeTransactionEngineAborted,
  markNativeTransactionEngineEnded,
  markNativeTransactionNeedsProbe,
  resolveNativeTransactionState,
} from "../src/store/native-transaction-state";

/** A fresh native state whose liveness is pending, and the probe's capture. */
function pendingUncertainty() {
  const native = resolveNativeTransactionState({});
  const original = new Error("ambiguous read failure");
  markNativeTransactionNeedsProbe(native, original);
  // What a probe started now captures as the uncertainty it answers.
  const pending = native.engine.failure;
  return { native, original, pending };
}

describe("conditional liveness probe completion", () => {
  it("clears the uncertainty the probe was started for", () => {
    const { native, pending } = pendingUncertainty();
    clearNativeTransactionNeedsProbe(native, pending);
    expect(native.engine.status).toBe("live");
    expect(admission(native, undefined)).toBe(FAST);
  });

  it("does not let a stale probe clear a newer uncertainty", () => {
    const { native, original, pending } = pendingUncertainty();
    markNativeTransactionNeedsProbe(native, new Error("newer failure"));
    clearNativeTransactionNeedsProbe(native, pending);
    expect(native.engine.status).toBe("needs-probe");
    // The first cause remains the reported one.
    expect(native.engine.failure?.cause).toBe(original);
    expect(admission(native, undefined)).toBe("needs-probe");
  });

  it("does not let a stale probe clear an uncertainty recorded after it cleared", () => {
    const { native, pending } = pendingUncertainty();
    clearNativeTransactionNeedsProbe(native, pending);
    const later = new Error("later failure");
    markNativeTransactionNeedsProbe(native, later);
    // A second completion of the same, now stale, probe.
    clearNativeTransactionNeedsProbe(native, pending);
    expect(native.engine.status).toBe("needs-probe");
    expect(native.engine.failure?.cause).toBe(later);
  });

  it("never overwrites an engine that ended while the probe ran", () => {
    const { native, pending } = pendingUncertainty();
    const ended = new Error("engine ended");
    markNativeTransactionEngineEnded(native, ended);
    clearNativeTransactionNeedsProbe(native, pending);
    expect(native.engine.status).toBe("ended");
    const decision = admission(native, undefined);
    expect(decision).toBeInstanceOf(TransactionDoomedError);
  });

  it("never overwrites an engine that aborted while the probe ran", () => {
    const { native, pending } = pendingUncertainty();
    markNativeTransactionEngineAborted(native, new Error("aborted"));
    clearNativeTransactionNeedsProbe(native, pending);
    expect(native.engine.status).toBe("aborted");
    expect(admission(native, undefined)).toBeInstanceOf(TransactionDoomedError);
  });

  it("never revives a transaction doomed while the probe ran", () => {
    const { native, pending } = pendingUncertainty();
    const doom = new Error("unproved effect failure");
    doomNativeTransaction(native, doom);
    clearNativeTransactionNeedsProbe(native, pending);
    expect(native.engine.status).toBe("needs-probe");
    const decision = admission(native, undefined);
    expect(decision).toBeInstanceOf(TransactionDoomedError);
    expect((decision as TransactionDoomedError).cause).toBe(doom);
  });
});
