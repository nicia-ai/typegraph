/** KT-6 K6: control, port and unoverlaid dispatches recheck liveness. */
import { describe, expect, it } from "vitest";

import { createKernel, kernelRefusalOf } from "../../src/backend/kernel";
import type { GraphCommand } from "../../src/backend/types";
import { sql } from "../../src/query/sql-fragment";
import { asCompiledStatementSql } from "../../src/query/sql-intent";
import { createFakeBackend } from "./fake-backend";
import coverage from "./late-resumption-coverage.json";

const CHARGE = { effect: () => 0 };
const COMMAND = { kind: "node.create", plan: {} } as GraphCommand;
const CONTEXT = { session: "transaction", coordination: "none" } as const;
const STATEMENT = asCompiledStatementSql(sql`UPDATE kt SET value = 1`);

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function runCase(
  engine: "sqlite" | "pg",
  gateIndex: 0 | 1 | 2,
  releasePoint: "pre" | "post",
): Promise<void> {
  const fake = createFakeBackend({ engine });
  const kernel = createKernel({});
  const session = kernel.openGeneration(
    fake.backend,
    "transaction",
    "typegraph",
    "begin",
    fake.statements,
  );
  const operation = kernel.startCall(session, CHARGE, "write");
  const bare = kernel.unoverlaid(operation);
  const parked = deferred();
  const released = deferred();
  const startFailer = deferred();
  async function gate(index: number): Promise<void> {
    if (gateIndex !== index) return;
    parked.resolve();
    await released.promise;
  }
  async function path(): Promise<void> {
    await gate(0);
    await kernel.dispatch(bare, "lockNodes", "g", "Person", ["a"], "update");
    await gate(1);
    await kernel.dispatch(bare, "commands.execute", COMMAND, CONTEXT);
    await gate(2);
    await kernel.dispatch(bare, "executeStatement", STATEMENT);
  }
  const pathPromise = path();
  const failer = async () => {
    await startFailer.promise;
    const next = (fake.wire.at(-1)?.seq ?? 0) + 1;
    fake.scripts.set(next, "after-effect");
    await kernel.dispatch(operation, "insertNode", {
      graphId: "g",
      kind: "Person",
      id: "failed",
      props: {},
    });
  };
  const group = Promise.all([pathPromise, failer()]);
  await parked.promise;
  expect(
    [...kernel.view(session).units.values()].every(
      (unit) => unit.pending === 0,
    ),
  ).toBe(true);
  startFailer.resolve();
  await expect(group).rejects.toThrow();
  kernel.endCall(operation, "failure", "yes");
  if (releasePoint === "post") {
    await kernel.settle(session, "threw");
    await kernel.reject(session);
  }
  const boundary = fake.wire.length;
  released.resolve();
  let error: unknown;
  try {
    await pathPromise;
  } catch (error_) {
    error = error_;
  }
  expect(kernelRefusalOf(error)?.code).toBe(
    releasePoint === "pre" ? "CALL_ENDED" : "GENERATION_ENDED",
  );
  expect(
    fake.wire
      .slice(boundary)
      .some((entry) =>
        ["lockNodes", "commands.execute", "executeStatement"].includes(
          entry.key,
        ),
      ),
  ).toBe(false);
  expect(fake.committed).toEqual([]);
  if (releasePoint === "pre") {
    await kernel.settle(session, "threw");
    await kernel.reject(session);
  }
}

describe("KT-6 K6 control, port and unoverlaid", () => {
  for (const engine of ["sqlite", "pg"] as const) {
    for (const gateIndex of coverage.K6.gates as readonly (0 | 1 | 2)[]) {
      for (const releasePoint of coverage.K6.releases as readonly (
        "pre" | "post"
      )[]) {
        // Mutant: a dispatch key or unoverlaid operation skips the final check.
        it(`${engine} gate ${gateIndex} ${releasePoint}`, async () => {
          await runCase(engine, gateIndex, releasePoint);
        });
      }
    }
  }
});
