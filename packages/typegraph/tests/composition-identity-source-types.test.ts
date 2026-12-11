/** Compile-time pins for the composition identity consumers. */
import { describe, expectTypeOf, it } from "vitest";

import type { FenceTarget, Operation } from "../src/backend/statements";
import { openCompositionWindowVerdict } from "../src/store/claims/composition-windows";
import { compositionExistenceDeferred } from "../src/store/operations/composition-create";

/** Never called: an operation must resolve its fence target inside the consumer. */
function compositionIdentityPins(operation: Operation): void {
  // @ts-expect-error an operation is not the fence target
  const target: FenceTarget = operation;
  // @ts-expect-error the deferred lookup requires resolved identity
  compositionExistenceDeferred(operation, { kind: "Part", id: "part" });
  // @ts-expect-error the window lookup requires resolved identity
  openCompositionWindowVerdict(operation);
  void target;
}

describe("composition identity consumers", () => {
  it("refuses a raw operation at compile time", () => {
    expectTypeOf(compositionIdentityPins).toBeFunction();
  });
});
