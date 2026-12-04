/**
 * Type pins for the statement sources the fence seam and the keyed facade
 * accept. Every assertion here is checked by `tsc`; the runtime body of each
 * `it` is empty.
 */
import { describe, expectTypeOf, it } from "vitest";

import {
  isFirstPartyFactory,
  resolveWriteFencePlan,
} from "../src/backend/capabilities/write-fence";
import {
  type Operation,
  operationFacts,
  type StatementSource,
} from "../src/backend/statements";
import type { TransactionBackend } from "../src/backend/types";
import type {
  OperationEntry,
  ScopedStatementSource,
  StatementOperation,
} from "../src/store/operation-scope";
import { executeGraphCommand } from "../src/store/recorded-capture/clock";

/**
 * Never called: an identity-testing resolver refuses a facts view at compile
 * time, because the view carries the decision the resolver computes.
 */
function identityResolverPins(operation: Operation): void {
  // @ts-expect-error a facts view is not the backend the factory marked
  resolveWriteFencePlan(operationFacts(operation));
  // @ts-expect-error a facts view is not the backend the factory marked
  isFirstPartyFactory(operationFacts(operation));
}

describe("an identity-testing resolver", () => {
  it("refuses a facts view at compile time", () => {
    expectTypeOf(identityResolverPins).toBeFunction();
  });
});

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
