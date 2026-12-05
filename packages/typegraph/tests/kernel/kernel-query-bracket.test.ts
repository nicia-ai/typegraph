/** KT-5(q): runQuery ends every page with the contract's result mapping. */
import { describe, expect, it } from "vitest";

import {
  createKernel,
  DEFAULT_KERNEL_PREDICATES,
  kernelRefusalOf,
} from "../../src/backend/kernel";
import type {
  CallResult,
  KernelOperation,
  NetEffect,
} from "../../src/backend/kernel/api";
import { createFakeBackend } from "./fake-backend";

const CHARGE = { effect: () => 0 };

function setup(optionalInsert: "present" | "absent" = "present") {
  const fake = createFakeBackend({ optionalInsert });
  const seen: { result: CallResult; net: NetEffect }[] = [];
  const kernel = createKernel({
    predicates: {
      ...DEFAULT_KERNEL_PREDICATES,
      doomOnCallEnd: (view, result, net) => {
        seen.push({ result, net });
        return DEFAULT_KERNEL_PREDICATES.doomOnCallEnd(view, result, net);
      },
    },
  });
  const session = kernel.openGeneration(
    fake.backend,
    "typegraph",
    "begin",
    fake.statements,
  );
  return { fake, kernel, session, seen };
}

describe("KT-5(q) query bracket", () => {
  // Mutant: skip endCall on a returned query.
  it("(q1) returns a value and records ok/no", async () => {
    const run = setup();
    await expect(
      run.kernel.runQuery(run.session, CHARGE, () => Promise.resolve(42)),
    ).resolves.toBe(42);
    expect(run.seen).toEqual([{ result: "ok", net: "no" }]);
    expect(run.kernel.view(run.session).calls.size).toBe(0);
    const next = run.kernel.startCall(run.session, CHARGE, "read");
    expect(run.kernel.view(run.session).calls.get(next.scope.call)).toBe(
      "active",
    );
    run.kernel.endCall(next, "ok", "no");
  });

  // Mutant: every KernelRefusal maps to refused, contradicting a live active call.
  it("(q2) maps a live MEMBER_ABSENT refusal to failure/no", async () => {
    const run = setup("absent");
    let innerError: unknown;
    let outerError: unknown;
    try {
      await run.kernel.runQuery(run.session, CHARGE, async (operation) => {
        try {
          await run.kernel.dispatch(operation, "insertNodeIfAbsent", {
            graphId: "g",
            kind: "Person",
            id: "p",
            props: {},
          });
        } catch (error_) {
          innerError = error_;
          throw error_;
        }
      });
    } catch (error_) {
      outerError = error_;
    }
    expect(kernelRefusalOf(outerError)?.code).toBe("MEMBER_ABSENT");
    expect(outerError).toBe(innerError);
    expect(run.seen).toEqual([{ result: "failure", net: "no" }]);
    expect(run.kernel.view(run.session).calls.size).toBe(0);
    expect(run.kernel.view(run.session).doomed).toBe(false);
    const followUp = run.kernel.startCall(run.session, CHARGE, "read");
    await run.kernel.dispatch(followUp, "getNode", "g", "Person", "p");
    run.kernel.endCall(followUp, "ok", "no");
    await run.kernel.settle(run.session, "returned");
    await run.kernel.commit(run.session);
    expect(
      run.fake.wire
        .filter((entry) => entry.phase === "start")
        .map((entry) => entry.key),
    ).toEqual(["getNode", "COMMIT"]);
  });

  // Mutant: every KernelRefusal maps to failure, even for a refusing call.
  it("(q3a) maps an already doomed generation to refused/no", async () => {
    const run = setup();
    const failer = run.kernel.startCall(run.session, CHARGE, "write");
    run.kernel.endCall(failer, "failure", "yes");
    let invoked = false;
    let error: unknown;
    try {
      await run.kernel.runQuery(run.session, CHARGE, async (operation) => {
        invoked = true;
        await run.kernel.dispatch(operation, "getNode", "g", "Person", "p");
      });
    } catch (error_) {
      error = error_;
    }
    expect(kernelRefusalOf(error)?.code).toBe("GENERATION_DOOMED");
    expect(invoked).toBe(false);
    expect(run.seen.at(-1)).toEqual({ result: "refused", net: "no" });
    expect(run.kernel.view(run.session).calls.size).toBe(0);
  });

  // Mutant: a mid-run doom is reported as failure instead of refused.
  it("(q3b) maps a mid-run doomed generation to refused/no", async () => {
    const run = setup();
    const failer = run.kernel.startCall(run.session, CHARGE, "write");
    let error: unknown;
    try {
      await run.kernel.runQuery(run.session, CHARGE, async (operation) => {
        await run.kernel.dispatch(operation, "getNode", "g", "Person", "p");
        run.kernel.endCall(failer, "failure", "yes");
        await run.kernel.dispatch(operation, "getNode", "g", "Person", "p");
      });
    } catch (error_) {
      error = error_;
    }
    expect(kernelRefusalOf(error)?.code).toBe("GENERATION_DOOMED");
    expect(run.seen.at(-1)).toEqual({ result: "refused", net: "no" });
    expect(run.kernel.view(run.session).calls.size).toBe(0);
  });

  // Mutant: engine end is reported as failure instead of refused.
  it("(q3c) maps a mid-run engine end to refused/no", async () => {
    const run = setup();
    let error: unknown;
    try {
      await run.kernel.runQuery(run.session, CHARGE, async (operation) => {
        await run.kernel.dispatch(operation, "getNode", "g", "Person", "p");
        run.kernel.engineEnded(run.session, "ended");
        await run.kernel.dispatch(operation, "getNode", "g", "Person", "p");
      });
    } catch (error_) {
      error = error_;
    }
    expect(kernelRefusalOf(error)?.code).toBe("ENGINE_ENDED");
    expect(run.seen.at(-1)).toEqual({ result: "refused", net: "no" });
    expect(run.kernel.view(run.session).calls.size).toBe(0);
  });

  // Mutant: skip endCall on the thrown path.
  it("(q4) maps a thrown ordinary error to failure/no", async () => {
    const run = setup();
    const failure = new Error("query failure");
    await expect(
      run.kernel.runQuery(run.session, CHARGE, () => Promise.reject(failure)),
    ).rejects.toBe(failure);
    expect(run.seen).toEqual([{ result: "failure", net: "no" }]);
    expect(run.kernel.view(run.session).calls.size).toBe(0);
    expect(run.kernel.view(run.session).doomed).toBe(false);
  });

  // Mutant: a single bracket spans all stream pages.
  it("(q5) brackets each of three pages separately", async () => {
    const run = setup();
    for (const page of [1, 2, 3]) {
      await expect(
        run.kernel.runQuery(run.session, CHARGE, () => Promise.resolve(page)),
      ).resolves.toBe(page);
      expect(run.kernel.view(run.session).calls.size).toBe(0);
    }
    expect(run.seen).toEqual([
      { result: "ok", net: "no" },
      { result: "ok", net: "no" },
      { result: "ok", net: "no" },
    ]);
  });
});

/**
 * KT-5(q) through `startCall` + `endCallSettled`: a write call's bracket,
 * which the Store opens and settles itself, ends with the result `runQuery`
 * derives.
 */
async function settledBracket<T>(
  run: ReturnType<typeof setup>,
  body: (operation: KernelOperation) => Promise<T>,
): Promise<T> {
  const operation = run.kernel.startCall(run.session, CHARGE, "write");
  let value: T;
  try {
    value = await body(operation);
  } catch (error) {
    run.kernel.endCallSettled(operation, "threw", "no");
    throw error;
  }
  run.kernel.endCallSettled(operation, "returned", "no");
  return value;
}

describe("KT-5(q) through endCallSettled", () => {
  it("(q1) records a returned call as ok/no", async () => {
    const run = setup();
    await expect(settledBracket(run, () => Promise.resolve(42))).resolves.toBe(
      42,
    );
    expect(run.seen).toEqual([{ result: "ok", net: "no" }]);
    expect(run.kernel.view(run.session).calls.size).toBe(0);
  });

  it("(q2) records a live MEMBER_ABSENT refusal as failure/no", async () => {
    const run = setup("absent");
    let error: unknown;
    try {
      await settledBracket(run, (operation) =>
        run.kernel.dispatch(operation, "insertNodeIfAbsent", {
          graphId: "g",
          kind: "Person",
          id: "p",
          props: {},
        }),
      );
    } catch (error_) {
      error = error_;
    }
    expect(kernelRefusalOf(error)?.code).toBe("MEMBER_ABSENT");
    expect(run.seen).toEqual([{ result: "failure", net: "no" }]);
    expect(run.kernel.view(run.session).doomed).toBe(false);
  });

  it("(q3a) records a call started on a doomed generation as refused/no, whether it threw or returned", async () => {
    const run = setup();
    const failer = run.kernel.startCall(run.session, CHARGE, "write");
    run.kernel.endCall(failer, "failure", "yes");
    let error: unknown;
    try {
      await settledBracket(run, (operation) =>
        run.kernel.dispatch(operation, "getNode", "g", "Person", "p"),
      );
    } catch (error_) {
      error = error_;
    }
    expect(kernelRefusalOf(error)?.code).toBe("GENERATION_DOOMED");
    await expect(
      settledBracket(run, () => Promise.resolve("caught")),
    ).resolves.toBe("caught");
    expect(run.seen.slice(-2)).toEqual([
      { result: "refused", net: "no" },
      { result: "refused", net: "no" },
    ]);
    expect(run.kernel.view(run.session).calls.size).toBe(0);
  });

  it("(q3b) records a mid-call doom as refused/no", async () => {
    const run = setup();
    const failer = run.kernel.startCall(run.session, CHARGE, "write");
    let error: unknown;
    try {
      await settledBracket(run, async (operation) => {
        await run.kernel.dispatch(operation, "getNode", "g", "Person", "p");
        run.kernel.endCall(failer, "failure", "yes");
        await run.kernel.dispatch(operation, "getNode", "g", "Person", "p");
      });
    } catch (error_) {
      error = error_;
    }
    expect(kernelRefusalOf(error)?.code).toBe("GENERATION_DOOMED");
    expect(run.seen.at(-1)).toEqual({ result: "refused", net: "no" });
  });

  it("(q3c) records a mid-call engine end as refused/no", async () => {
    const run = setup();
    let error: unknown;
    try {
      await settledBracket(run, async (operation) => {
        await run.kernel.dispatch(operation, "getNode", "g", "Person", "p");
        run.kernel.engineEnded(run.session, "ended");
        await run.kernel.dispatch(operation, "getNode", "g", "Person", "p");
      });
    } catch (error_) {
      error = error_;
    }
    expect(kernelRefusalOf(error)?.code).toBe("ENGINE_ENDED");
    expect(run.seen.at(-1)).toEqual({ result: "refused", net: "no" });
  });

  it("(q4) records a thrown ordinary error as failure/no", async () => {
    const run = setup();
    const failure = new Error("write failure");
    await expect(
      settledBracket(run, () => Promise.reject(failure)),
    ).rejects.toBe(failure);
    expect(run.seen).toEqual([{ result: "failure", net: "no" }]);
    expect(run.kernel.view(run.session).doomed).toBe(false);
  });

  it("(q6) refuses to end a call twice", () => {
    const run = setup();
    const operation = run.kernel.startCall(run.session, CHARGE, "write");
    run.kernel.endCallSettled(operation, "returned", "no");
    let error: unknown;
    try {
      run.kernel.endCallSettled(operation, "returned", "no");
    } catch (error_) {
      error = error_;
    }
    expect(kernelRefusalOf(error)?.code).toBe("CALL_ENDED");
    expect(run.seen).toEqual([{ result: "ok", net: "no" }]);
  });
});
