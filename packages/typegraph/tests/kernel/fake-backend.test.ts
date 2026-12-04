/** Mutation: omit effect truncation on ROLLBACK TO; the savepoint test fails. */
import { setImmediate } from "node:timers/promises";

import { describe, expect, it } from "vitest";

import { createFakeBackend } from "./fake-backend";

const NODE = { graphId: "g", kind: "Person", id: "p", props: { name: "P" } };

describe("KT fake backend", () => {
  it("shares a sequenced wire log and rolls effects back to a savepoint", async () => {
    const fake = createFakeBackend();
    await fake.backend.insertNode(NODE);
    await fake.statements.savepoint("u");
    await fake.backend.executeStatement?.({ text: "UPDATE test" } as never);
    expect(fake.effects).toHaveLength(2);
    await fake.statements.rollbackTo("u");
    expect(fake.effects.map((effect) => effect.key)).toEqual(["insertNode"]);
    await fake.statements.commit();
    expect(fake.committed.map((effect) => effect.key)).toEqual(["insertNode"]);
    expect(fake.wire.map((entry) => entry.phase)).toEqual([
      "start",
      "settle",
      "start",
      "settle",
      "start",
      "settle",
      "start",
      "settle",
      "start",
      "settle",
    ]);
  });

  it("classifies the scripted PG statement error under a savepoint", async () => {
    const fake = createFakeBackend({ engine: "pg" });
    await fake.statements.savepoint("u");
    fake.scripts.set(2, "statement-error");
    let rejected: unknown;
    try {
      await fake.backend.insertNode(NODE);
    } catch (error) {
      rejected = error;
    }
    expect(fake.statements.classifyFailure(rejected)).toEqual({
      abort: "unit",
      effect: "none",
      engineEnded: false,
    });
    expect(fake.effects).toEqual([]);
  });

  it("holds a member call until its scripted release", async () => {
    const fake = createFakeBackend();
    fake.scripts.set(1, "hold");
    const pending = fake.backend.getNode("g", "Person", "p");
    await setImmediate();
    expect(fake.wire.map((entry) => entry.phase)).toEqual(["start"]);
    fake.held.get(1)?.();
    await pending;
    await fake.idle();
    expect(fake.wire.map((entry) => entry.phase)).toEqual(["start", "settle"]);
  });
});
