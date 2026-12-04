/** KT-4: selected public-API traces against the bounded generation model. */
import { readFileSync } from "node:fs";
import path from "node:path";

import { conform } from "everystate";
import { describe, expect, it } from "vitest";

import { createKernel, kernelRefusalOf } from "../../src/backend/kernel";
import { createFakeBackend } from "./fake-backend";

const SPEC_DIR = path.resolve(import.meta.dirname, "../../specs");
const MODULES = {
  TransactionSession: readFileSync(
    path.join(SPEC_DIR, "TransactionSession.tla"),
    "utf8",
  ),
  KernelGenerations: readFileSync(
    path.join(SPEC_DIR, "KernelGenerations.tla"),
    "utf8",
  ),
};
const CHARGE = { effect: () => 0 };
const DEPTH12_SAMPLE_SEED = 20_261_204;
const DEPTH12_SAMPLE = readFileSync(
  path.join(import.meta.dirname, "kt4-depth12-sample.jsonl"),
  "utf8",
)
  .trim()
  .split("\n")
  .map(
    (line) => JSON.parse(line) as Readonly<{ index: number; trace: string[] }>,
  );

function configFor(engine: "sqlite" | "pg"): string {
  return readFileSync(
    path.join(
      SPEC_DIR,
      engine === "sqlite" ? "KernelGenerations.cfg" : "KernelGenerationsPg.cfg",
    ),
    "utf8",
  );
}

function checkTrace(
  engine: "sqlite" | "pg",
  trace: readonly Readonly<{
    action: string;
    state?: Readonly<Record<string, string | number | boolean>>;
  }>[],
): void {
  expect(trace.length).toBeLessThanOrEqual(12);
  const verdict = conform({
    root: "KernelGenerations",
    modules: MODULES,
    config: configFor(engine),
    trace: [...trace],
  });
  expect(verdict.status).toBe("conforms");
}

describe("KT-4 kernel generation traces", () => {
  for (const engine of ["sqlite", "pg"] as const) {
    it(`${engine} conforms on 2,000 seeded depth-12 model traces`, () => {
      expect(DEPTH12_SAMPLE).toHaveLength(2000);
      expect(new Set(DEPTH12_SAMPLE.map(({ index }) => index)).size).toBe(2000);
      const config = configFor(engine);
      for (const { index, trace } of DEPTH12_SAMPLE) {
        expect(trace).toHaveLength(12);
        const verdict = conform({
          root: "KernelGenerations",
          modules: MODULES,
          config,
          trace: trace.map((action) => ({ action })),
        });
        if (verdict.status !== "conforms")
          throw new Error(
            `${engine} seed=${DEPTH12_SAMPLE_SEED} edge=${index} trace=${trace.join(" -> ")} verdict=${JSON.stringify(verdict)}`,
          );
      }
    }, 180_000);

    // Mutant: stale V operations pass statement path-currency checks.
    it(`${engine} refuses a V operation from before V's rollback`, async () => {
      const fake = createFakeBackend({ engine });
      const kernel = createKernel({});
      const session = kernel.openGeneration(
        fake.backend,
        "transaction",
        "typegraph",
        "begin",
        fake.statements,
      );
      const root = kernel.startCall(session, CHARGE, "write");
      const u = await kernel.openUnit(root);
      const v = await kernel.openUnit(u);
      const recovery = await kernel.rollbackUnit(v);
      expect(recovery.result).toBe("ok");
      const wireBefore = fake.wire.length;
      let error: unknown;
      try {
        await kernel.dispatch(v, "getNode", "g", "Person", "p");
      } catch (error_) {
        error = error_;
      }
      expect(kernelRefusalOf(error)?.code).toBe("UNIT_EPOCH_ADVANCED");
      expect(fake.wire).toHaveLength(wireBefore);
      expect(kernel.view(session).units.get(v.scope.unit)?.epoch).toBe(1);
      checkTrace(engine, [
        { action: "KOpenUOperation", state: { u: "open", epoch: 0 } },
        { action: "KOpenV", state: { v: "open" } },
        { action: "KOpenVOperation", state: { opUnit: "V" } },
        { action: "KRollbackV", state: { epochV: 1 } },
        { action: "KDispatchStaleV", state: { sent: 0 } },
      ]);
    });

    // Mutant: endCall with a held unit leaves it open or sends a statement.
    it(`${engine} dooms and fails a unit held at call end`, async () => {
      const fake = createFakeBackend({ engine });
      const kernel = createKernel({});
      const session = kernel.openGeneration(
        fake.backend,
        "transaction",
        "typegraph",
        "begin",
        fake.statements,
      );
      const root = kernel.startCall(session, CHARGE, "write");
      const child = await kernel.openUnit(root);
      const wireBefore = fake.wire.length;
      kernel.endCall(root, "failure", "unknown");
      expect(fake.wire).toHaveLength(wireBefore);
      expect(kernel.view(session).doomed).toBe(true);
      expect(kernel.view(session).units.get(child.scope.unit)?.state).toBe(
        "failed",
      );
      checkTrace(engine, [
        { action: "KOpenUOperation", state: { u: "open" } },
        {
          action: "KEndCallHoldingUnit",
          state: { u: "failed", unitDoomed: true, sent: 0 },
        },
      ]);
    });

    // Mutant: N's operation is accepted while N+1 lives on the same backend.
    it(`${engine} refuses N's operation during N+1`, async () => {
      const fake = createFakeBackend({ engine });
      const kernel = createKernel({});
      const first = kernel.openGeneration(
        fake.backend,
        "transaction",
        "typegraph",
        "begin",
        fake.statements,
      );
      const old = kernel.startCall(first, CHARGE, "read");
      kernel.endCall(old, "ok", "no");
      await kernel.settle(first, "threw");
      await kernel.reject(first);
      const second = kernel.openGeneration(
        fake.backend,
        "transaction",
        "typegraph",
        "begin",
        fake.statements,
      );
      expect(kernel.view(second).gen).toBe("live");
      const wireBefore = fake.wire.length;
      let error: unknown;
      try {
        await kernel.dispatch(old, "getNode", "g", "Person", "p");
      } catch (error_) {
        error = error_;
      }
      expect(kernelRefusalOf(error)?.code).toBe("GENERATION_ENDED");
      expect(fake.wire).toHaveLength(wireBefore);
      checkTrace(engine, [
        { action: "KEndGeneration", state: { live: false } },
        {
          action: "KStartNextGeneration",
          state: { generation: 2, live: true },
        },
        { action: "KDispatchOldGeneration", state: { sent: 0 } },
      ]);
    });
  }
});
