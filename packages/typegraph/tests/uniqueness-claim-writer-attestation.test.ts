/**
 * Whether a repair's write for a judged constraint needs the operator's
 * statement that this Store's declaration wrote the constraint's data. Every
 * write is derived from the loaded declaration, and the persisted schema
 * records no check, overwrite, transform or default, so nothing persisted
 * establishes the writer's declaration for any field kind: on a bound Store
 * and on a graph with no persisted schema every write needs it. Only a Store
 * whose declaration is not the persisted schema's (`mismatch`) judges
 * nothing, so it has no write to ask about.
 *
 * REVERT CHECK: establishing a kind whose persisted projection describes its
 * fields (the earlier per-kind judgement) returns `undefined` for the
 * `active` case and fails below.
 */
import { describe, expect, it } from "vitest";

import { writerAttestationReason } from "../src/store/claims/uniqueness-claim-audit";

describe("writerAttestationReason", () => {
  it("asks for the statement for every write a bound or unpersisted Store's repair would make", () => {
    expect({
      active: writerAttestationReason({ status: "active", schemaVersion: 1 }),
      unpersisted: writerAttestationReason({ status: "unpersisted" }),
      mismatch: writerAttestationReason({
        status: "mismatch",
        schemaVersion: 2,
      }),
    }).toEqual({
      active: "claimDerivedFromDeclaration",
      unpersisted: "claimDerivedFromDeclaration",
      mismatch: undefined,
    });
  });
});
