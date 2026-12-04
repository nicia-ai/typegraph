/**
 * Type pins for the statement sources the fence seam and the keyed facade
 * accept. Every assertion here is checked by `tsc`; the runtime body of each
 * `it` is empty.
 */
import { describe, expectTypeOf, it } from "vitest";

import type { StatementSource } from "../src/backend/statements";
import type { TransactionBackend } from "../src/backend/types";
import type {
  OperationEntry,
  ScopedStatementSource,
  StatementOperation,
} from "../src/store/operation-scope";
import { executeGraphCommand } from "../src/store/recorded-capture/clock";

describe("ScopedStatementSource", () => {
  it("admits what a mint produced and refuses a raw transaction", () => {
    expectTypeOf<TransactionBackend>().not.toExtend<ScopedStatementSource>();
    expectTypeOf<StatementOperation>().toExtend<ScopedStatementSource>();
    expectTypeOf<OperationEntry>().toExtend<ScopedStatementSource>();
  });

  it("is a statement source", () => {
    expectTypeOf<ScopedStatementSource>().toExtend<StatementSource>();
  });

  it("is what the Store's graph-command route takes", () => {
    expectTypeOf(executeGraphCommand)
      .parameter(0)
      .toEqualTypeOf<ScopedStatementSource>();
  });
});
