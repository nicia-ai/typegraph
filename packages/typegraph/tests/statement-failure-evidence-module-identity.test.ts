/**
 * The statement-failure evidence is shared across package copies.
 *
 * An application can load TypeGraph twice (its ESM and CJS builds, or two
 * installed copies): the layer that ran a failed statement may record its
 * evidence through one copy while another copy's gateway reads it, and a
 * refusal one copy raised in place of a statement may be classified by
 * another. Each side table therefore lives on a `typeGraphGlobalSymbol`
 * holder, and a fresh module instance (`vi.resetModules()`) must see what the
 * first one recorded.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { NativeTransactionState } from "../src/store/native-transaction-state";

/**
 * The slice of a native transaction's state the evidence module reads and
 * writes. The module keys its evidence by this object's identity, which is
 * all a cross-copy read needs to agree on.
 */
function nativeState(): NativeTransactionState {
  const slice: Pick<
    NativeTransactionState,
    "establishedSavepoints" | "failedUnits"
  > = { establishedSavepoints: [], failedUnits: [] };
  return slice as NativeTransactionState;
}

function serverError(code: string): Error {
  return Object.assign(new Error(`server error ${code}`), {
    code,
    severity: "ERROR",
  });
}

describe("statement-failure evidence across module instances", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it("reads an abort receipt another instance recorded", async () => {
    const first = await import("../src/backend/statement-failure-evidence");
    const native = nativeState();
    const failure = serverError("23505");
    first.recordPostgresStatementFailure(failure, native);

    vi.resetModules();
    const second = await import("../src/backend/statement-failure-evidence");

    expect(second.readStatementFailureEvidence(failure, native)).toEqual({
      kind: "aborted",
      sqlState: "23505",
      level: { scope: "transaction" },
    });
  });

  it("records a unit failure at the depth another instance established it", async () => {
    const first = await import("../src/backend/statement-failure-evidence");
    const native = nativeState();
    const outer = { owner: "store", savepoint: "sp_outer" } as const;
    const inner = { owner: "store", savepoint: "sp_inner" } as const;
    const closeOuter = first.establishSavepoint(native, outer);
    first.establishSavepoint(native, inner);
    closeOuter();

    vi.resetModules();
    const second = await import("../src/backend/statement-failure-evidence");
    second.recordSavepointUnitFailure(native, inner, "pending", "failed");

    expect(native.failedUnits).toEqual([
      { unit: inner, depth: 2, state: "pending", cause: "failed" },
    ]);
  });

  it("classifies a refusal another instance raised as an aborted transaction", async () => {
    const first = await import("../src/utils/sql-errors");
    const refusal = first.refusedAsAbortedTransaction(new Error("refused"));

    vi.resetModules();
    const second = await import("../src/utils/sql-errors");

    expect(second.isPostgresFailedTransactionError(refusal)).toBe(true);
  });
});
