/** K1-S8's additive unit-name and failure-boundary results through C0. */
import { describe, expect, expectTypeOf, it } from "vitest";

import {
  deriveBackend,
  isBackendDerivedFrom,
} from "../../src/backend/derive-backend";
import { createKernel, kernelRefusalOf } from "../../src/backend/kernel";
import type { Kernel, KernelSession } from "../../src/backend/kernel/api";
import type {
  BackendCapabilities,
  TransactionBackend,
} from "../../src/backend/types";
import { createFakeBackend } from "./fake-backend";

const CHARGE = { effect: () => 0 };

function engineExtra(): string {
  return "engine-extra";
}

type EngineExtraBackend = TransactionBackend &
  Readonly<{
    engineExtra: () => string;
  }>;

function assertSurfaceType<B extends TransactionBackend>(
  kernel: Kernel,
  session: KernelSession<B>,
): B {
  return kernel.sessionSurface(session);
}

function setup(engine: "sqlite" | "pg") {
  const fake = createFakeBackend({ engine });
  const kernel = createKernel({});
  const session = kernel.openGeneration(
    fake.backend,
    "typegraph",
    "begin",
    fake.statements,
  );
  const operation = kernel.startCall(session, CHARGE, "write");
  return { fake, kernel, session, operation };
}

async function insert(
  run: ReturnType<typeof setup>,
  operation: typeof run.operation,
) {
  await run.kernel.dispatch(operation, "insertNode", {
    graphId: "g",
    kind: "Person",
    id: "p",
    props: {},
  });
}

describe("K1-S8 additive C0 contract", () => {
  it("keeps the engine-specific session surface return type", () => {
    expectTypeOf<
      EngineExtraBackend["capabilities"]
    >().toEqualTypeOf<BackendCapabilities>();
    expectTypeOf<
      TransactionBackend["capabilities"]
    >().toEqualTypeOf<BackendCapabilities>();
    const run = setup("sqlite");
    expect(assertSurfaceType(run.kernel, run.session)).toBe(
      run.kernel.sessionSurface(run.session),
    );
  });

  for (const engine of ["sqlite", "pg"] as const) {
    it(`${engine} retains extra backend members through the session surface`, () => {
      const run = setup(engine);
      Reflect.set(run.fake.backend, "engineExtra", engineExtra);
      const surface = run.kernel.sessionSurface(run.session);
      expect(Reflect.get(surface, "engineExtra")).toBe(engineExtra);
      expect(isBackendDerivedFrom(surface, run.session.backend)).toBe(true);
    });

    it(`${engine} builds a narrowed session surface over its projection`, () => {
      const run = setup(engine);
      Reflect.set(run.fake.backend, "engineExtra", engineExtra);
      const projection = deriveBackend(run.session.backend, {});
      run.kernel.narrowSessionBackend(run.session, projection);
      const surface = run.kernel.sessionSurface(run.session);
      expect(Reflect.get(surface, "engineExtra")).toBe(engineExtra);
      expect(isBackendDerivedFrom(surface, projection)).toBe(true);
    });

    it(`${engine} bound statement members follow dispatch and call liveness`, async () => {
      const run = setup(engine);
      let overrideCalls = 0;
      const overlaid = run.kernel.withOverrides(
        run.operation,
        {
          insertNode: (next, params) => {
            overrideCalls += 1;
            return next(params);
          },
        },
        "restate",
      );
      const bound = run.kernel.statementMember(overlaid, "insertNode");
      if (bound === undefined) throw new Error("Expected insertNode member");
      const first = { graphId: "g", kind: "Person", id: "p", props: {} };
      const second = { graphId: "g", kind: "Person", id: "q", props: {} };
      await bound(first);
      const afterBound = run.kernel.effectMark(run.operation);
      await run.kernel.dispatch(overlaid, "insertNode", second);
      const afterDispatch = run.kernel.effectMark(run.operation);
      expect(afterBound).toBe(1);
      expect(afterDispatch - afterBound).toBe(1);
      expect(overrideCalls).toBe(2);
      const starts = run.fake.wire.filter(
        (entry) => entry.key === "insertNode" && entry.phase === "start",
      );
      expect(starts).toHaveLength(2);

      run.kernel.endCall(run.operation, "ok", "yes");
      let refusal: unknown;
      try {
        await bound(first);
      } catch (error) {
        refusal = error;
      }
      expect(kernelRefusalOf(refusal)?.code).toBe("CALL_ENDED");
      expect(run.fake.wire).toHaveLength(starts.length * 2);
    });

    // Mutant: openUnit drops the supplied name or hard-codes its default.
    it(`${engine} issues the caller's savepoint name exactly`, async () => {
      const run = setup(engine);
      const name = "typegraph_frame_writes";
      const child = await run.kernel.openUnit(run.operation, name);
      expect(run.fake.wire[0]).toMatchObject({
        key: "SAVEPOINT",
        args: [name],
        phase: "start",
      });
      await run.kernel.releaseUnit(child);
      expect(run.fake.wire.at(-2)).toMatchObject({
        key: "RELEASE",
        args: [name],
        phase: "start",
      });
    });

    // Mutant: an omitted name is sent as undefined or a fixed name.
    it(`${engine} uses the unit id in the default savepoint name`, async () => {
      const run = setup(engine);
      const child = await run.kernel.openUnit(run.operation);
      const name = `typegraph_unit_${child.scope.unit}`;
      expect(run.fake.wire[0]).toMatchObject({
        key: "SAVEPOINT",
        args: [name],
        phase: "start",
      });
      await run.kernel.releaseUnit(child);
      expect(run.fake.wire.at(-2)).toMatchObject({
        key: "RELEASE",
        args: [name],
        phase: "start",
      });
    });

    // Mutant: failStep returns "doomed" or "unit-pending" on G1's no-effect path.
    it(`${engine} returns unchanged before any effect (G1)`, async () => {
      const run = setup(engine);
      const mark = run.kernel.effectMark(run.operation);
      const failStep: (
        ...args: Parameters<typeof run.kernel.failStep>
      ) => unknown = run.kernel.failStep;
      const outcome = failStep(run.operation, mark);
      expect(outcome).toBe("unchanged");
      expect(run.kernel.view(run.session).doomed).toBe(false);
      run.kernel.endCall(run.operation, "failure", "no");
      const next = run.kernel.startCall(run.session, CHARGE, "read");
      await run.kernel.dispatch(next, "getNode", "g", "Person", "p");
      run.kernel.endCall(next, "ok", "no");
      await run.kernel.settle(run.session, "returned");
      await run.kernel.commit(run.session);
      expect(run.fake.wire.at(-2)?.key).toBe("COMMIT");
    });

    // Mutant: failStep reports doom or unchanged instead of a recoverable unit.
    it(`${engine} returns unit-pending for an effect inside a prior unit (G2)`, async () => {
      const run = setup(engine);
      const child = await run.kernel.openUnit(run.operation);
      const mark = run.kernel.effectMark(child);
      await insert(run, child);
      const failStep: (
        ...args: Parameters<typeof run.kernel.failStep>
      ) => unknown = run.kernel.failStep;
      const outcome = failStep(child, mark);
      expect(outcome).toBe("unit-pending");
      expect(
        run.kernel.view(run.session).units.get(child.scope.unit)?.state,
      ).toBe("pending");
      const recovery = await run.kernel.rollbackUnit(child);
      expect(recovery.result).toBe("ok");
      if (recovery.result !== "ok") throw new Error("Expected recovery");
      await run.kernel.releaseUnit(recovery.operation);
      run.kernel.endCall(run.operation, "failure", "no");
      await run.kernel.settle(run.session, "returned");
      await run.kernel.commit(run.session);
      expect(run.fake.committed).toEqual([]);
    });

    // Mutant: failStep returns unchanged or unit-pending after a root effect.
    it(`${engine} returns doomed after an effect without a unit (G2)`, async () => {
      const run = setup(engine);
      const mark = run.kernel.effectMark(run.operation);
      await insert(run, run.operation);
      const failStep: (
        ...args: Parameters<typeof run.kernel.failStep>
      ) => unknown = run.kernel.failStep;
      const outcome = failStep(run.operation, mark);
      expect(outcome).toBe("doomed");
      expect(run.kernel.view(run.session).doomed).toBe(true);
      run.kernel.endCall(run.operation, "failure", "yes");
      await run.kernel.settle(run.session, "returned");
      let error: unknown;
      try {
        await run.kernel.commit(run.session);
      } catch (error_) {
        error = error_;
      }
      expect(kernelRefusalOf(error)?.code).toBe("GENERATION_DOOMED");
      await run.kernel.reject(run.session);
      expect(run.fake.committed).toEqual([]);
    });
  }
});
