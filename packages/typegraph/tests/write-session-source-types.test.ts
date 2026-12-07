import { describe, expect, expectTypeOf, it } from "vitest";

import type { CLAIMS } from "../src/backend/capabilities/bundle-registry";
import type { BundleVerdictOf } from "../src/backend/capabilities/resolve";
import type {
  KeyedSource,
  Operation,
  StatementSource,
} from "../src/backend/statements";
import { claimEdgeCardinalities } from "../src/store/claims/edge-claims";
import type {
  OperationEntry,
  StatementKeys,
} from "../src/store/operation-scope";
import { readEdgesConnectedToNodes } from "../src/store/operations/node-write-pipeline";
import {
  createWriteSession,
  type WriteSessionContext,
} from "../src/store/operations/write-session";
import {
  type FrameRevisionAdvance,
  resolveWriteUnitRefusal,
  type WriteTransactionContext,
  type WriteTransactionMode,
} from "../src/store/operations/write-transaction";
import type { GraphWriteLock } from "../src/store/recorded-capture/clock";

function rejectIncompleteClaimSource(
  keys: StatementKeys<"claimEdgeCardinality">,
  verdict: BundleVerdictOf<typeof CLAIMS>,
): void {
  // @ts-expect-error one claim member cannot supply the whole claims bundle
  void claimEdgeCardinalities(keys, verdict, []);
}

function rejectUnrelatedConnectedEdgeSource(
  keys: StatementKeys<"getEdge">,
): void {
  // @ts-expect-error getEdge cannot supply connected-edge lookup members
  void readEdgesConnectedToNodes("graph", keys, "Person", ["p1"]);
}

function acceptOperationInCreateWriteSession(
  ctx: WriteSessionContext &
    Pick<WriteTransactionContext, "statementExecution">,
  operation: Operation,
  lock: GraphWriteLock,
  frame: OperationEntry,
  mode: WriteTransactionMode,
  revisionAdvance: FrameRevisionAdvance | undefined,
): void {
  void createWriteSession(ctx, operation, lock, frame, mode, revisionAdvance);
}

function acceptSourceInResolveWriteUnitRefusal(
  ctx: Pick<WriteTransactionContext, "statementExecution">,
  source: StatementSource,
): void {
  void resolveWriteUnitRefusal(ctx, source);
}

type CompleteClaimKeys = KeyedSource<
  (typeof CLAIMS)["core"][number] | "claimEdgeCardinalityGuarded"
>;
type ClaimKeyArm = StatementKeys<
  (typeof CLAIMS)["core"][number] | "claimEdgeCardinalityGuarded"
>;
type StatementSourceOnly =
  ClaimKeyArm extends Parameters<typeof claimEdgeCardinalities>[0] ? false
  : true;
// @ts-expect-error a StatementSource-only signature drops the claim-key arm
const statementSourceOnly: StatementSourceOnly = true;
const completeClaimKeysAreAccepted: CompleteClaimKeys extends (
  Parameters<typeof claimEdgeCardinalities>[0]
) ?
  true
: false = true;

describe("write session source types", () => {
  it("keeps incomplete claim keys out of the claim writer", () => {
    expect(rejectIncompleteClaimSource).toBeTypeOf("function");
    expect(rejectUnrelatedConnectedEdgeSource).toBeTypeOf("function");
    expect(acceptOperationInCreateWriteSession).toBeTypeOf("function");
    expect(acceptSourceInResolveWriteUnitRefusal).toBeTypeOf("function");
    expect(statementSourceOnly).toBe(true);
    expect(completeClaimKeysAreAccepted).toBe(true);
    expectTypeOf<Parameters<typeof claimEdgeCardinalities>[0]>().toEqualTypeOf<
      KeyedSource<
        (typeof CLAIMS)["core"][number] | "claimEdgeCardinalityGuarded"
      >
    >();
    expectTypeOf<
      Parameters<typeof readEdgesConnectedToNodes>[1]
    >().toEqualTypeOf<
      KeyedSource<"findEdgesConnectedTo" | "findEdgesConnectedToNodes">
    >();
  });
});
