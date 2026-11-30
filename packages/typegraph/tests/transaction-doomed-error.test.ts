import { describe, expect, it } from "vitest";

import { TransactionDoomedError } from "../src/errors";

describe("TransactionDoomedError", () => {
  it("tells the owner of a caller-owned transaction to roll it back, and promises no rollback it cannot make", () => {
    const cause = new Error("savepoint rollback refused");
    const error = new TransactionDoomedError({ cause });
    expect({
      code: error.code,
      cause: error.cause,
      claimsNothingCommits: /will commit/i.test(error.message),
      refusedBeforeStatements: error.message.includes(
        "before it issued any statement",
      ),
      tellsOwnerToRollBack: (error.suggestion ?? "").includes(
        "roll it back yourself",
      ),
    }).toEqual({
      code: "TRANSACTION_DOOMED",
      cause,
      claimsNothingCommits: false,
      refusedBeforeStatements: true,
      tellsOwnerToRollBack: true,
    });
  });
});
