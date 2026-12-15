import "../src/backend/transaction-gate";

import { describe, expect, it, onTestFinished } from "vitest";

import {
  isTrustedBundledMember,
  recordBundledMemberFunction,
} from "../src/backend/bundled-member-trust";
import {
  type BundledTrustOperation,
  markGateObservationInstalled,
  observeBundledTrustOperations,
  observeGateCall,
  observeNamedTrustFunction,
  observeTransactionGateCalls,
  observeTrustRegistry,
  observeTrustRegistryOperation,
} from "./helpers/gate-observation";

function memberFunction(): number {
  return 1;
}

describe("test-only gate observation", () => {
  it("observes a gate call and trust operations", () => {
    expect(markGateObservationInstalled).toBeTypeOf("function");
    const rawTransaction = {};
    let observedCalls = 0;
    const operations: BundledTrustOperation[] = [];
    observeTransactionGateCalls(rawTransaction, () => {
      observedCalls += 1;
    });
    observeGateCall(
      rawTransaction,
      "insertNode",
      undefined,
      "bundled-prototype",
    );
    expect(observedCalls).toBe(1);

    observeBundledTrustOperations((operation) => {
      operations.push(operation);
    });
    recordBundledMemberFunction("insertNode", memberFunction);
    expect(isTrustedBundledMember("insertNode", memberFunction)).toBe(true);
    expect(operations).toContainEqual({
      kind: "function",
      name: "recordBundledMemberFunction",
    });
    expect(operations).toContainEqual({
      kind: "function",
      name: "isTrustedBundledMember",
    });
    expect(operations).toContainEqual({
      kind: "registry",
      name: "BUNDLED_MEMBER_KEYS",
      operation: "set",
    });
    expect(operations).toContainEqual({
      kind: "registry",
      name: "BUNDLED_MEMBER_KEYS",
      operation: "get",
    });

    const registry = observeTrustRegistry(
      "BUNDLED_MEMBER_KEYS",
      new WeakMap<object, string>(),
    );
    registry.set(rawTransaction, "insertNode");
    expect(registry.get(rawTransaction)).toBe("insertNode");
    expect(registry.has(rawTransaction)).toBe(true);
    expect(registry.delete(rawTransaction)).toBe(true);
    observeNamedTrustFunction("recordBundledBackendSnapshot");
    observeTrustRegistryOperation("COMMAND_PORT_DELEGATES", "get");
    expect(operations).toContainEqual({
      kind: "function",
      name: "recordBundledBackendSnapshot",
    });
    expect(operations).toContainEqual({
      kind: "registry",
      name: "COMMAND_PORT_DELEGATES",
      operation: "get",
    });
  });

  it("clears both observers after each test", () => {
    const rawTransaction = {};
    let observedCalls = 0;
    const operations: BundledTrustOperation[] = [];
    observeTransactionGateCalls(rawTransaction, () => {
      observedCalls += 1;
    });
    observeBundledTrustOperations((operation) => {
      operations.push(operation);
    });
    observeGateCall(
      rawTransaction,
      "insertNode",
      undefined,
      "bundled-prototype",
    );
    expect(observedCalls).toBe(1);
    recordBundledMemberFunction("insertNode", memberFunction);
    expect(isTrustedBundledMember("insertNode", memberFunction)).toBe(true);
    expect(operations.length).toBeGreaterThan(0);

    onTestFinished(() => {
      observeGateCall(
        rawTransaction,
        "insertNode",
        undefined,
        "bundled-prototype",
      );
      expect(observedCalls).toBe(1);
      const priorOperations = operations.length;
      recordBundledMemberFunction("insertNode", memberFunction);
      expect(isTrustedBundledMember("insertNode", memberFunction)).toBe(true);
      expect(operations).toHaveLength(priorOperations);
    });
  });
});

it("rejects observers without the gate-observation plugin", () => {
  expect(() => observeTransactionGateCalls({}, () => 0)).toThrow(
    /instrumented gate module/,
  );
  expect(() => observeBundledTrustOperations(() => 0)).toThrow(
    /instrumented trust module/,
  );
});
