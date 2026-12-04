/** KT-5(u): root autocommit generations never carry transaction failure state. */
import { describe, expect, it } from "vitest";

import { createKernel, kernelRefusalOf } from "../../src/backend/kernel";
import { CompilerInvariantError } from "../../src/errors";
import { createFakeBackend } from "./fake-backend";

const CHARGE = { effect: () => 0 };

describe("KT-5(u) autocommit generations", () => {
  // Mutant: doomOnCallEnd is applied to root autocommit calls.
  it("does not doom the root after a failed call", async () => {
    const fake = createFakeBackend();
    const kernel = createKernel({});
    const root = kernel.rootSession(fake.backend);
    const failed = kernel.startCall(root, CHARGE, "write");
    kernel.endCall(failed, "failure", "unknown");
    expect(kernel.view(root).doomed).toBe(false);
    const next = kernel.startCall(root, CHARGE, "read");
    await kernel.dispatch(next, "getNode", "g", "Person", "p");
    expect(fake.wire.at(-2)?.key).toBe("getNode");
    kernel.endCall(next, "ok", "no");
  });

  // Mutant: a root base failure consults absent classifyFailure and changes state.
  it("rethrows a root base failure by identity without state change", async () => {
    const fake = createFakeBackend();
    const kernel = createKernel({});
    const root = kernel.rootSession(fake.backend);
    const operation = kernel.startCall(root, CHARGE, "write");
    const before = kernel.view(root);
    fake.scripts.set(1, "after-effect");
    let failure: unknown;
    try {
      await kernel.dispatch(operation, "insertNode", {
        graphId: "g",
        kind: "Person",
        id: "p",
        props: {},
      });
    } catch (error_) {
      failure = error_;
    }
    expect(fake.failures.get(1)).toBeInstanceOf(Error);
    expect(failure).toBe(fake.failures.get(1));
    expect(kernel.view(root)).toEqual(before);
    kernel.endCall(operation, "failure", "unknown");
    expect(kernel.view(root).doomed).toBe(false);
  });

  // Mutant: transactional control entries accept an autocommit session.
  it("refuses transaction control entries and inconsistent generation setup", async () => {
    const fake = createFakeBackend();
    const kernel = createKernel({});
    const root = kernel.rootSession(fake.backend);
    const operation = kernel.startCall(root, CHARGE, "write");
    const wireBefore = fake.wire.length;
    await expect(kernel.openUnit(operation)).rejects.toBeInstanceOf(
      CompilerInvariantError,
    );
    await expect(kernel.settle(root, "returned")).rejects.toBeInstanceOf(
      CompilerInvariantError,
    );
    await expect(kernel.commit(root)).rejects.toBeInstanceOf(
      CompilerInvariantError,
    );
    await expect(kernel.reject(root)).rejects.toBeInstanceOf(
      CompilerInvariantError,
    );
    expect(() => {
      kernel.engineEnded(root, "ended");
    }).toThrow(CompilerInvariantError);
    expect(fake.wire).toHaveLength(wireBefore);
    expect(() =>
      kernel.openGeneration(
        fake.backend,
        "transaction",
        "typegraph",
        "begin",
        undefined,
      ),
    ).toThrow(CompilerInvariantError);
    expect(() =>
      kernel.openGeneration(
        fake.backend,
        "transaction",
        "typegraph",
        "autocommit",
        fake.statements,
      ),
    ).toThrow(CompilerInvariantError);
    kernel.endCall(operation, "ok", "no");
    let secondError: unknown;
    try {
      kernel.endCall(operation, "ok", "no");
    } catch (error_) {
      secondError = error_;
    }
    expect(kernelRefusalOf(secondError)?.code).toBe("CALL_ENDED");
  });
});
