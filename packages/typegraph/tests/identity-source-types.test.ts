/**
 * Type pins for what identity statements run against. Every assertion here is
 * checked by `tsc`; the runtime body of each `it` is empty.
 */
import { describe, expectTypeOf, it } from "vitest";

import type { StatementSource } from "../src/backend/statements";
import type { lockIdentityGraph } from "../src/identity/service-read";
import { type Backend } from "../src/identity/service-read";
import type { IdentityTarget } from "../src/identity/sql-target";
import type { readGraphAllocationOwner } from "../src/store/allocation-owner";
import type { StatementOperation } from "../src/store/operation-scope";
import type { readNextRecordedRevision } from "../src/store/recorded-capture/clock";

describe("IdentityTarget", () => {
  it("is a statement source, and admits an operation", () => {
    expectTypeOf<IdentityTarget>().toEqualTypeOf<StatementSource>();
    expectTypeOf<StatementOperation>().toExtend<Backend>();
  });
});

describe("the identity lock and the clock readers identity calls", () => {
  it("each take a statement source", () => {
    expectTypeOf<
      Parameters<typeof lockIdentityGraph>[0]
    >().toEqualTypeOf<StatementSource>();
    expectTypeOf<
      Parameters<typeof readNextRecordedRevision>[0]
    >().toEqualTypeOf<StatementSource>();
    expectTypeOf<
      Parameters<typeof readGraphAllocationOwner>[0]
    >().toEqualTypeOf<StatementSource>();
  });
});
