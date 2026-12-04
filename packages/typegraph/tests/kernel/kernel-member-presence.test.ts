/** KT-5(j): presence is the callable value on the operation's backend. */
import { describe, expect, it } from "vitest";

import { createKernel, kernelRefusalOf } from "../../src/backend/kernel";
import { createFakeBackend } from "./fake-backend";

const CHARGE = { effect: () => 0 };

function setup(fake: ReturnType<typeof createFakeBackend>) {
  const kernel = createKernel({});
  const session = kernel.openGeneration(
    fake.backend,
    "transaction",
    "typegraph",
    "begin",
    fake.statements,
  );
  const operation = kernel.startCall(session, CHARGE, "write");
  return { fake, kernel, session, operation };
}

function missingCode(error: unknown): string | undefined {
  return kernelRefusalOf(error)?.code;
}

describe("KT-5(j) member presence", () => {
  // Mutants: `key in backend` and `value !== undefined` replace callable-value.
  it("classifies absent, own-undefined, nonfunction and function values", () => {
    for (const [shape, expected] of [
      ["absent", false],
      ["own-undefined", false],
      ["true", false],
      ["present", true],
    ] as const) {
      const run = setup(createFakeBackend({ optionalInsert: shape }));
      expect(run.kernel.hasStatement(run.operation, "insertNodeIfAbsent")).toBe(
        expected,
      );
    }
  });

  // Mutant: hasStatement reads the getter twice.
  it("reads a getter once and dispatch refuses if its later value is absent", async () => {
    const fake = createFakeBackend({ optionalInsert: "getter" });
    const run = setup(fake);
    expect(run.kernel.hasStatement(run.operation, "insertNodeIfAbsent")).toBe(
      true,
    );
    expect(fake.decoys.optionalGetter).toBe(1);
    const alternating = createFakeBackend({
      optionalInsert: "getter-then-undefined",
    });
    const alternatingRun = setup(alternating);
    expect(
      alternatingRun.kernel.hasStatement(
        alternatingRun.operation,
        "insertNodeIfAbsent",
      ),
    ).toBe(true);
    expect(alternating.decoys.optionalGetter).toBe(1);
    const before = alternating.wire.length;
    let error: unknown;
    try {
      await alternatingRun.kernel.dispatch(
        alternatingRun.operation,
        "insertNodeIfAbsent",
        {
          graphId: "g",
          kind: "Person",
          id: "p",
          props: {},
        },
      );
    } catch (error_) {
      error = error_;
    }
    expect(missingCode(error)).toBe("MEMBER_ABSENT");
    expect(alternating.decoys.optionalGetter).toBe(2);
    expect(alternating.wire).toHaveLength(before);
  });

  // Mutant: a required key is assumed present from its TypeScript type.
  it("reads required and dotted members from the actual backend object", () => {
    const requiredFake = createFakeBackend();
    Object.defineProperty(requiredFake.backend, "getNode", {
      value: undefined,
    });
    const required = setup(requiredFake);
    expect(required.kernel.hasStatement(required.operation, "getNode")).toBe(
      false,
    );

    const absentBagFake = createFakeBackend();
    Object.defineProperty(absentBagFake.backend, "commands", {
      value: undefined,
    });
    const absentBag = setup(absentBagFake);
    expect(
      absentBag.kernel.hasStatement(absentBag.operation, "commands.execute"),
    ).toBe(false);

    const emptyBagFake = createFakeBackend();
    Object.defineProperty(emptyBagFake.backend, "commands", { value: {} });
    const emptyBag = setup(emptyBagFake);
    expect(
      emptyBag.kernel.hasStatement(emptyBag.operation, "commands.execute"),
    ).toBe(false);

    const presentBag = setup(createFakeBackend());
    expect(
      presentBag.kernel.hasStatement(presentBag.operation, "commands.execute"),
    ).toBe(true);
  });

  // Mutant: presence is read through the override stack.
  it("does not let an override create an absent key", async () => {
    const run = setup(createFakeBackend({ optionalInsert: "absent" }));
    let hits = 0;
    const overlaid = run.kernel.withOverrides(
      run.operation,
      {
        insertNodeIfAbsent: async (next, params) => {
          hits += 1;
          return next(params);
        },
      },
      "restate",
    );
    expect(run.kernel.hasStatement(overlaid, "insertNodeIfAbsent")).toBe(false);
    let error: unknown;
    try {
      await run.kernel.dispatch(overlaid, "insertNodeIfAbsent", {
        graphId: "g",
        kind: "Person",
        id: "p",
        props: {},
      });
    } catch (error_) {
      error = error_;
    }
    expect(missingCode(error)).toBe("MEMBER_ABSENT");
    expect(hits).toBe(0);
    expect(run.fake.wire).toEqual([]);
  });
});
