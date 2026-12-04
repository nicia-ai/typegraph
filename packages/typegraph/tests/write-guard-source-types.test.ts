/**
 * Type pins for the statement sources the write guards run on: the
 * constraint checks and the acyclicity probe each take a whole statement
 * source, so an operation reaches them as it is. Every assertion here is
 * checked by `tsc`; the runtime body of each `it` is empty.
 */
import { describe, expectTypeOf, it } from "vitest";

import type { StatementSource } from "../src/backend/statements";
import type {
  AcyclicityAuditContext,
  AcyclicityProbeContext,
} from "../src/store/acyclicity";
import type { ConstraintContext } from "../src/store/constraints";
import type { StatementOperation } from "../src/store/operation-scope";

describe("write-guard statement sources", () => {
  it("runs the constraint checks on a whole statement source", () => {
    expectTypeOf<
      ConstraintContext["backend"]
    >().toEqualTypeOf<StatementSource>();
    expectTypeOf<StatementOperation>().toExtend<ConstraintContext["backend"]>();
  });

  it("runs the acyclicity probe on the audit's own source", () => {
    expectTypeOf<AcyclicityProbeContext>().toExtend<AcyclicityAuditContext>();
    expectTypeOf<
      AcyclicityProbeContext["target"]
    >().toEqualTypeOf<StatementSource>();
    expectTypeOf<StatementOperation>().toExtend<
      AcyclicityProbeContext["target"]
    >();
  });
});
