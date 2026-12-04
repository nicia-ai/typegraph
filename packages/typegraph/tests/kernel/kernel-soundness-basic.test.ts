/** KT-5(a/c/e/f): generation lifetime and operation identity soundness. */
import { describe, expect, it } from "vitest";

import { createKernel, kernelRefusalOf } from "../../src/backend/kernel";
import type { Kernel, KernelOperation } from "../../src/backend/kernel/api";
import { createFakeBackend } from "./fake-backend";

const CHARGE = { effect: () => 0 };

function open(
  kernel: Kernel,
  fake: ReturnType<typeof createFakeBackend>,
  owner: "typegraph" | "caller" = "typegraph",
  kind: "begin" | "adopted" = "begin",
) {
  return kernel.openGeneration(
    fake.backend,
    "transaction",
    owner,
    kind,
    fake.statements,
  );
}

async function expectEndedRefusal(
  kernel: Kernel,
  operation: KernelOperation,
  fake: ReturnType<typeof createFakeBackend>,
): Promise<void> {
  const wireBefore = fake.wire.length;
  let error: unknown;
  try {
    await kernel.dispatch(operation, "getNode", "g", "Person", "p");
  } catch (error_) {
    error = error_;
  }
  expect(kernelRefusalOf(error)?.code).toBe("GENERATION_ENDED");
  expect(fake.wire).toHaveLength(wireBefore);
}

describe("KT-5 generation lifetime", () => {
  // Mutant: statementRefusal lets an old operation reach the N+1 connection.
  it("(a) an orphan from N cannot issue a statement in N+1", async () => {
    const fake = createFakeBackend();
    const kernel = createKernel({});
    const first = open(kernel, fake);
    const orphan = kernel.startCall(first, CHARGE, "write");
    kernel.endCall(orphan, "ok", "no");
    await kernel.settle(first, "threw");
    await kernel.reject(first);
    const second = open(kernel, fake);
    const current = kernel.startCall(second, CHARGE, "write");
    const wireBefore = fake.wire.length;
    await expectEndedRefusal(kernel, orphan, fake);
    expect(fake.wire).toHaveLength(wireBefore);
    await kernel.dispatch(current, "getNode", "g", "Person", "p");
    expect(fake.wire.at(-2)?.key).toBe("getNode");
    kernel.endCall(current, "ok", "no");
    await kernel.settle(second, "threw");
    await kernel.reject(second);
  });

  // Mutant: skip the ended check for a committed generation.
  it("(c) a committed operation refuses a later statement", async () => {
    const fake = createFakeBackend();
    const kernel = createKernel({});
    const session = open(kernel, fake);
    const operation = kernel.startCall(session, CHARGE, "write");
    kernel.endCall(operation, "ok", "no");
    await kernel.settle(session, "returned");
    await kernel.commit(session);
    expect(kernel.view(session).outcome).toBe("committed");
    await expectEndedRefusal(kernel, operation, fake);
  });

  // Mutant: a caller-owned adoption issues COMMIT or ROLLBACK itself.
  it("(e) adopted generations leave transaction control to the caller", async () => {
    const fake = createFakeBackend();
    const kernel = createKernel({});
    const session = open(kernel, fake, "caller", "adopted");
    const operation = kernel.startCall(session, CHARGE, "write");
    kernel.endCall(operation, "ok", "no");
    await kernel.settle(session, "returned");
    await kernel.commit(session);
    expect(
      fake.wire.filter(
        (entry) => entry.key === "COMMIT" || entry.key === "ROLLBACK",
      ),
    ).toEqual([]);
    await expectEndedRefusal(kernel, operation, fake);
  });

  it("(e) rejecting an adopted generation leaves rollback to the caller", async () => {
    const fake = createFakeBackend();
    const kernel = createKernel({});
    const session = open(kernel, fake, "caller", "adopted");
    const operation = kernel.startCall(session, CHARGE, "write");
    kernel.endCall(operation, "ok", "no");
    await kernel.settle(session, "threw");
    await kernel.reject(session);
    expect(kernel.view(session).outcome).toBe("rejected");
    expect(
      fake.wire.filter(
        (entry) => entry.key === "COMMIT" || entry.key === "ROLLBACK",
      ),
    ).toEqual([]);
    await expectEndedRefusal(kernel, operation, fake);
  });
});

describe("KT-5 operation identity", () => {
  // Mutant: isKernelOperation accepts a structural scope look-alike.
  it("(f) recognizes only operations minted by its own kernel", () => {
    const first = createKernel({});
    const second = createKernel({});
    const firstFake = createFakeBackend();
    const secondFake = createFakeBackend();
    const firstOperation = first.startCall(
      open(first, firstFake),
      CHARGE,
      "read",
    );
    const secondOperation = second.startCall(
      open(second, secondFake),
      CHARGE,
      "read",
    );
    const lookAlike = {
      scope: secondOperation.scope,
      overrides: [],
      capabilities: secondOperation.capabilities,
      charge: CHARGE,
    };
    expect(first.isKernelOperation(firstOperation)).toBe(true);
    expect(second.isKernelOperation(secondOperation)).toBe(true);
    for (const value of [
      secondOperation,
      lookAlike,
      undefined,
      // eslint-disable-next-line unicorn/no-null -- KT-5(f) explicitly checks null.
      null,
      firstFake.backend,
      {},
    ])
      expect(first.isKernelOperation(value)).toBe(false);
    for (const value of [
      firstOperation,
      lookAlike,
      undefined,
      // eslint-disable-next-line unicorn/no-null -- KT-5(f) explicitly checks null.
      null,
      secondFake.backend,
      {},
    ])
      expect(second.isKernelOperation(value)).toBe(false);
  });
});
