/** KT-5(l): SQLite transaction end and COMMIT reply are observable facts. */
import type Database from "better-sqlite3";
import { describe, expect, it } from "vitest";

import { createKernel, kernelRefusalOf } from "../../src/backend/kernel";
import { createLocalSqliteBackend } from "../../src/backend/sqlite/local";
import { createFakeBackend } from "./fake-backend";

const CHARGE = { effect: () => 0 };

function setup() {
  const fake = createFakeBackend({ engine: "sqlite" });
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

function insert(id: string) {
  return { graphId: "g", kind: "Person", id, props: {} };
}

describe("KT-5(l) SQLite commit backstop", () => {
  it("(l1) observed engine end blocks statements and commit", async () => {
    const run = setup();
    await run.kernel.dispatch(run.operation, "insertNode", insert("a"));
    const next = (run.fake.wire.at(-1)?.seq ?? 0) + 1;
    run.fake.scripts.set(next, "engine-ended");
    await expect(
      run.kernel.dispatch(run.operation, "insertNode", insert("b")),
    ).rejects.toThrow("scripted fake statement failure");
    expect(run.kernel.view(run.session).gen).toBe("ended");
    const before = run.fake.wire.length;
    let statementError: unknown;
    try {
      await run.kernel.dispatch(run.operation, "insertNode", insert("c"));
    } catch (error) {
      statementError = error;
    }
    expect(kernelRefusalOf(statementError)?.code).toBe("ENGINE_ENDED");
    expect(run.fake.wire).toHaveLength(before);
    run.kernel.endCall(run.operation, "failure", "yes");
    await run.kernel.settle(run.session, "returned");
    let commitError: unknown;
    try {
      await run.kernel.commit(run.session);
    } catch (error) {
      commitError = error;
    }
    expect(kernelRefusalOf(commitError)?.code).toBe("ENGINE_ENDED");
    expect(run.fake.wire).toHaveLength(before);
    expect(run.kernel.view(run.session).outcome).toBe("open");
    await run.kernel.reject(run.session);
    expect(run.kernel.view(run.session).outcome).toBe("rejected");
    expect(run.fake.committed).toEqual([]);
  });

  it("(l2) unobserved end is decided by COMMIT's reply", async () => {
    const run = setup();
    await run.kernel.dispatch(run.operation, "insertNode", insert("a"));
    await run.kernel.dispatch(run.operation, "insertNode", insert("b"));
    run.kernel.endCall(run.operation, "ok", "yes");
    await run.kernel.settle(run.session, "returned");
    const next = (run.fake.wire.at(-1)?.seq ?? 0) + 1;
    run.fake.scripts.set(next, "no-transaction");
    let commitError: unknown;
    try {
      await run.kernel.commit(run.session);
    } catch (error) {
      commitError = error;
    }
    expect(commitError).toBeInstanceOf(Error);
    expect((commitError as Error).message).toBe(
      "cannot commit - no transaction is active",
    );
    expect(kernelRefusalOf(commitError)).toBeUndefined();
    expect(run.kernel.view(run.session).outcome).toBe("rejected");
    expect(run.fake.committed).toEqual([]);
    let rejectError: unknown;
    try {
      await run.kernel.reject(run.session);
    } catch (error) {
      rejectError = error;
    }
    expect(kernelRefusalOf(rejectError)?.code).toBe("GENERATION_ENDED");
  });

  it("(l3) raw SQLite COMMIT after ROLLBACK reports no active transaction", async () => {
    const { backend, db } = createLocalSqliteBackend();
    const client = (db as unknown as Readonly<{ $client: Database.Database }>)
      .$client;
    try {
      client.exec("BEGIN");
      client.exec("ROLLBACK");
      expect(() => client.exec("COMMIT")).toThrow(
        /cannot commit - no transaction is active/,
      );
    } finally {
      await backend.close();
    }
  });
});
