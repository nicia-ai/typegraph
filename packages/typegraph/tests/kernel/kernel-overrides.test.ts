/** KT-5(i): public override stack ordering, base calls and capabilities. */
import { describe, expect, it } from "vitest";

import { createKernel } from "../../src/backend/kernel";
import type {
  CaptureOverrideTable,
  ChargeSink,
} from "../../src/backend/kernel/api";
import { createFakeBackend } from "./fake-backend";

const CHARGE: ChargeSink = { effect: () => 0 };

function setup(charge?: ChargeSink, heldRead = false) {
  const fake = createFakeBackend({
    ...(heldRead ? { nodeUpdatePrecondition: "held-read" as const } : {}),
  });
  const kernel = createKernel({});
  const session = kernel.openGeneration(
    fake.backend,
    "typegraph",
    "begin",
    fake.statements,
  );
  const operation = kernel.startCall(session, charge ?? CHARGE, "write");
  return { fake, kernel, session, operation };
}

describe("KT-5(i) override stack", () => {
  it("resolves a capture layer and nested overlays in inner-to-outer order", async () => {
    const run = setup();
    const order: string[] = [];
    run.kernel.installSessionCaptureOverrides(run.session, {
      insertNode: async (next, ...args) => {
        order.push("capture-in");
        const value = await next(...args);
        order.push("capture-out");
        return value;
      },
    });
    run.kernel.endCall(run.operation, "ok", "no");
    const current = run.kernel.startCall(run.session, CHARGE, "write");
    const outer = run.kernel.withOverrides(
      current,
      {
        insertNode: async (next, ...args) => {
          order.push("outer-in");
          const value = await next(...args);
          order.push("outer-out");
          return value;
        },
      },
      "restate",
    );
    const inner = run.kernel.withOverrides(
      outer,
      {
        insertNode: async (next, ...args) => {
          order.push("inner-in");
          const value = await next(...args);
          order.push("inner-out");
          return value;
        },
      },
      "restate",
    );
    await run.kernel.dispatch(inner, "insertNode", {
      graphId: "g",
      kind: "Person",
      id: "lazy",
      props: {},
    });
    expect(order).toEqual([
      "inner-in",
      "outer-in",
      "capture-in",
      "capture-out",
      "outer-out",
      "inner-out",
    ]);
  });

  it("uses an install-time table snapshot after the caller changes its entry", async () => {
    const run = setup();
    const calls: string[] = [];
    const table = {
      insertNode: (next, ...args) => {
        calls.push("installed");
        return next(...args);
      },
    } satisfies CaptureOverrideTable;
    run.kernel.installSessionCaptureOverrides(run.session, table);
    const changed = {
      insertNode: (next, ...args) => {
        calls.push("changed");
        return next(...args);
      },
    } satisfies CaptureOverrideTable;
    Reflect.set(table, "insertNode", changed.insertNode);
    run.kernel.endCall(run.operation, "ok", "no");
    const current = run.kernel.startCall(run.session, CHARGE, "write");
    await run.kernel.dispatch(current, "insertNode", {
      graphId: "g",
      kind: "Person",
      id: "snapshot",
      props: {},
    });
    expect(calls).toEqual(["installed"]);
  });

  // Mutant: every override calls base even when it returns its own result.
  it("lets an override return without reaching the base", async () => {
    const run = setup();
    const overlaid = run.kernel.withOverrides(
      run.operation,
      { getNode: () => Promise.resolve(undefined) },
      "restate",
    );
    await expect(
      run.kernel.dispatch(overlaid, "getNode", "g", "Person", "p"),
    ).resolves.toBeUndefined();
    expect(run.fake.wire).toEqual([]);
  });

  // Mutant: next invokes the base twice.
  it("one next reaches the base exactly once", async () => {
    const run = setup();
    const overlaid = run.kernel.withOverrides(
      run.operation,
      { getNode: (next, ...args) => next(...args) },
      "restate",
    );
    await run.kernel.dispatch(overlaid, "getNode", "g", "Person", "p");
    expect(run.fake.wire.map((entry) => entry.key)).toEqual([
      "getNode",
      "getNode",
    ]);
  });

  // Mutant: lockNodes is exempted from the override stack.
  it("routes control members such as lockNodes through overrides", async () => {
    const run = setup();
    let hits = 0;
    const overlaid = run.kernel.withOverrides(
      run.operation,
      {
        lockNodes: (next, ...args) => {
          hits += 1;
          return next(...args);
        },
      },
      "restate",
    );
    await run.kernel.dispatch(
      overlaid,
      "lockNodes",
      "g",
      "Person",
      ["p"],
      "update",
    );
    expect(hits).toBe(1);
    expect(run.fake.wire.map((entry) => entry.key)).toEqual([
      "lockNodes",
      "lockNodes",
    ]);
  });

  // Mutant: unoverlaid keeps a session or operation table.
  it("unoverlaid bypasses both session and operation tables", async () => {
    const run = setup();
    let sessionHits = 0;
    let operationHits = 0;
    run.kernel.installSessionOverrides(
      run.session,
      {
        getNode: (next, ...args) => {
          sessionHits += 1;
          return next(...args);
        },
      },
      "restate",
    );
    run.kernel.endCall(run.operation, "ok", "no");
    const current = run.kernel.startCall(
      run.session,
      { effect: () => 0 },
      "read",
    );
    const overlaid = run.kernel.withOverrides(
      current,
      {
        getNode: (next, ...args) => {
          operationHits += 1;
          return next(...args);
        },
      },
      "restate",
    );
    await run.kernel.dispatch(
      run.kernel.unoverlaid(overlaid),
      "getNode",
      "g",
      "Person",
      "p",
    );
    expect(sessionHits).toBe(0);
    expect(operationHits).toBe(0);
    expect(run.fake.wire.map((entry) => entry.key)).toEqual([
      "getNode",
      "getNode",
    ]);
  });

  // Mutant: session tables become inner or operation nesting reverses.
  it("runs the last pushed table first and the session table nearest the base", async () => {
    const run = setup();
    const order: string[] = [];
    run.kernel.installSessionOverrides(
      run.session,
      {
        getNode: async (next, ...args) => {
          order.push("session-in");
          const value = await next(...args);
          order.push("session-out");
          return value;
        },
      },
      "restate",
    );
    run.kernel.endCall(run.operation, "ok", "no");
    const current = run.kernel.startCall(
      run.session,
      { effect: () => 0 },
      "read",
    );
    const first = run.kernel.withOverrides(
      current,
      {
        getNode: async (next, ...args) => {
          order.push("first-in");
          const value = await next(...args);
          order.push("first-out");
          return value;
        },
      },
      "restate",
    );
    const second = run.kernel.withOverrides(
      first,
      {
        getNode: async (next, ...args) => {
          order.push("second-in");
          const value = await next(...args);
          order.push("second-out");
          return value;
        },
      },
      "restate",
    );
    await run.kernel.dispatch(second, "getNode", "g", "Person", "p");
    expect(order).toEqual([
      "second-in",
      "first-in",
      "session-in",
      "session-out",
      "first-out",
      "second-out",
    ]);
    expect(
      run.fake.wire.filter((entry) => entry.key === "getNode"),
    ).toHaveLength(2);
  });

  // Mutant: charge runs once per override layer, not once per base statement.
  it("charges the same number of base writes with and without overrides", async () => {
    const charged: string[] = [];
    const run = setup({
      effect: (key) => {
        charged.push(key);
      },
    });
    const params = { graphId: "g", kind: "Person", id: "a", props: {} };
    await run.kernel.dispatch(run.operation, "insertNode", params);
    const overlaid = run.kernel.withOverrides(
      run.operation,
      { insertNode: (next, ...args) => next(...args) },
      "restate",
    );
    await run.kernel.dispatch(overlaid, "insertNode", { ...params, id: "b" });
    expect(charged).toEqual(["insertNode", "insertNode"]);
    expect(
      run.fake.wire.filter(
        (entry) => entry.key === "insertNode" && entry.phase === "start",
      ),
    ).toHaveLength(2);
  });

  // Mutant: attenuation ignores lockNodes and restate drops base capabilities.
  it("attenuates lock authority while restate keeps it", () => {
    const run = setup(CHARGE, true);
    expect(run.operation.capabilities.nodeUpdatePrecondition).toBe("held-read");
    const table = {
      lockNodes: (
        next: (
          ...args: Parameters<typeof run.fake.backend.lockNodes>
        ) => ReturnType<typeof run.fake.backend.lockNodes>,
        ...args: Parameters<typeof run.fake.backend.lockNodes>
      ) => next(...args),
    };
    const attenuated = run.kernel.withOverrides(
      run.operation,
      table,
      "attenuate",
    );
    const restated = run.kernel.withOverrides(run.operation, table, "restate");
    expect(attenuated.capabilities.nodeUpdatePrecondition).toBe(
      "version-and-props",
    );
    expect(restated.capabilities.nodeUpdatePrecondition).toBe("held-read");
  });
});
