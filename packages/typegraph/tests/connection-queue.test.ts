import { AsyncLocalStorage } from "node:async_hooks";

import { afterEach, expect, it } from "vitest";

import {
  __restoreQueueTaskContextForTesting,
  __setQueueTaskContextForTesting,
  connectionQueue,
} from "../src/backend/serialized-execution-queue";
import { BackendDisposedError } from "../src/errors";
import { createGate } from "./concurrency-utils";

afterEach(() => {
  __restoreQueueTaskContextForTesting();
});

it("keeps ownership across nested resources, but releases a detached descendant", async () => {
  const resource = {};
  const first = connectionQueue(resource, "first");
  const sibling = connectionQueue(resource, "second");
  const independent = connectionQueue({}, "other");
  const detached = await first.runFrame(async () => {
    await independent.runFrame(async () => {
      await expect(
        sibling.runExclusive(() => Promise.resolve()),
      ).rejects.toMatchObject({
        details: { code: "SERIALIZED_QUEUE_REENTRANT_SUBMISSION" },
      });
    });
    return AsyncLocalStorage.snapshot();
  });
  const entered = createGate();
  const release = createGate();
  const next = first.runFrame(async () => {
    entered.open();
    await release.opened;
  });
  await entered.opened;
  const result = detached(() =>
    sibling.runExclusive(() => Promise.resolve("later")),
  );
  release.open();
  await next;
  expect(await result).toBe("later");
});

it("refuses contention without async context and releases failed frames", async () => {
  __setQueueTaskContextForTesting(undefined);
  const resource = {};
  const first = connectionQueue(resource, "first");
  const sibling = connectionQueue(resource, "second");
  const failure = new Error("rollback");
  await expect(
    first.runFrame(async () => {
      await expect(
        sibling.runExclusive(() => Promise.resolve()),
      ).rejects.toMatchObject({
        details: { code: "SERIALIZED_QUEUE_BUSY" },
      });
      throw failure;
    }),
  ).rejects.toBe(failure);
  expect(await sibling.runExclusive(() => Promise.resolve(42))).toBe(42);
});

it("settles queued calls on disposal without disposing a borrowed connection", async () => {
  const resource = {};
  const first = connectionQueue(resource, "first");
  const sibling = connectionQueue(resource, "second");
  const entered = createGate();
  const release = createGate();
  const holder = first.runFrame(async () => {
    entered.open();
    await release.opened;
  });
  await entered.opened;
  const waiting = sibling.runExclusive(() => Promise.resolve("must not run"));
  sibling.dispose();
  release.open();
  await holder;
  await expect(waiting).rejects.toBeInstanceOf(BackendDisposedError);
  await expect(first.runFrame(() => Promise.resolve("usable"))).resolves.toBe(
    "usable",
  );
});
