/** KT-5(r): session capture applies to later calls and their units. */
import { expect, it } from "vitest";

import { createKernel } from "../../src/backend/kernel";
import { createFakeBackend } from "./fake-backend";

const CHARGE = { effect: () => 0 };

// Mutant: only the first post-install call inherits the session table.
it("KT-5(r) captures later calls and units, then ends with the generation", async () => {
  const fake = createFakeBackend();
  const kernel = createKernel({});
  const session = kernel.openGeneration(
    fake.backend,
    "transaction",
    "typegraph",
    "begin",
    fake.statements,
  );
  const prior = kernel.startCall(session, CHARGE, "write");
  const captured: string[] = [];
  kernel.installSessionCaptureOverrides(session, {
    insertNode: (next, params) => {
      captured.push(params.id);
      return next(params);
    },
  });
  async function insert(operation: typeof prior, id: string): Promise<void> {
    await kernel.dispatch(operation, "insertNode", {
      graphId: "g",
      kind: "Person",
      id,
      props: {},
    });
  }
  await insert(prior, "prior");
  expect(captured).toEqual([]);
  kernel.endCall(prior, "ok", "yes");

  for (const id of ["first", "second"]) {
    const operation = kernel.startCall(session, CHARGE, "write");
    await insert(operation, id);
    kernel.endCall(operation, "ok", "yes");
  }
  const third = kernel.startCall(session, CHARGE, "write");
  const child = await kernel.openUnit(third);
  await insert(child, "child");
  await kernel.releaseUnit(child);
  kernel.endCall(third, "ok", "yes");
  expect(captured).toEqual(["first", "second", "child"]);
  await kernel.settle(session, "returned");
  await kernel.commit(session);

  const next = kernel.openGeneration(
    fake.backend,
    "transaction",
    "typegraph",
    "begin",
    fake.statements,
  );
  const after = kernel.startCall(next, CHARGE, "write");
  await insert(after, "after");
  expect(captured).toEqual(["first", "second", "child"]);
  expect(
    fake.wire.filter(
      (entry) => entry.key === "insertNode" && entry.phase === "start",
    ),
  ).toHaveLength(5);
});
