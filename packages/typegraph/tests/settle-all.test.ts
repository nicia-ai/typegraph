/**
 * `settleAll`: the one owner of a library fan-out. It starts every branch
 * itself, settles only once every branch has, and rejects with the first
 * failure to occur, the one `Promise.all` would reject with.
 */
import { describe, expect, it } from "vitest";

import { settleAll } from "../src/utils/settle-all";

function unreachable(): never {
  throw new Error("unreachable: a promise executor runs synchronously");
}

/** A promise and the function that rejects it. */
function deferredRejection(): Readonly<{
  promise: Promise<never>;
  reject: (error: Error) => void;
}> {
  let reject: (error: Error) => void = unreachable;
  const promise = new Promise<never>((_resolve, rejectPromise) => {
    reject = rejectPromise;
  });
  return { promise, reject };
}

/** A promise of `value` and the function that resolves it. */
function deferredValue<T>(value: T): Readonly<{
  promise: Promise<T>;
  release: () => void;
}> {
  let release: () => void = unreachable;
  const promise = new Promise<T>((resolve) => {
    release = () => {
      resolve(value);
    };
  });
  return { promise, release };
}

/**
 * The failure `combine` surfaces over two branches whose later-listed one
 * rejects first, both in the same turn.
 */
function failureOfSameTurnRejections(
  combine: "settleAll" | "Promise.all",
): Promise<string> {
  const first = deferredRejection();
  const second = deferredRejection();
  const settled =
    combine === "settleAll" ?
      settleAll([() => first.promise, () => second.promise])
    : Promise.all([first.promise, second.promise]);
  second.reject(new Error("second branch, rejected first"));
  first.reject(new Error("first branch, rejected second"));
  return rejectionOf(settled);
}

/** The message `pending` rejects with. */
async function rejectionOf(pending: Promise<unknown>): Promise<string> {
  try {
    await pending;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  return "fulfilled";
}

/**
 * The failure `combine` surfaces over a nested fan-out: the inner fan-out's
 * first branch fails while its second is still pending, then the outer
 * fan-out's own branch fails, then the inner's pending branch settles.
 */
async function failureOfNestedFanOut(
  combine: "settleAll" | "Promise.all",
): Promise<string> {
  const innerFailing = deferredRejection();
  const innerPending = deferredValue("inner pending");
  const outerFailing = deferredRejection();
  const settled =
    combine === "settleAll" ?
      settleAll([
        () =>
          settleAll([() => innerFailing.promise, () => innerPending.promise]),
        () => outerFailing.promise,
      ])
    : Promise.all([
        Promise.all([innerFailing.promise, innerPending.promise]),
        outerFailing.promise,
      ]);
  const outcome = rejectionOf(settled);
  innerFailing.reject(new Error("inner branch, failed first"));
  await new Promise((resolve) => setImmediate(resolve));
  outerFailing.reject(new Error("outer branch, failed second"));
  await new Promise((resolve) => setImmediate(resolve));
  innerPending.release();
  return outcome;
}

describe("settleAll", () => {
  it("rejects with the failure that occurred first, not the branch listed first", async () => {
    expect({
      settleAll: await failureOfSameTurnRejections("settleAll"),
      "Promise.all": await failureOfSameTurnRejections("Promise.all"),
    }).toEqual({
      settleAll: "second branch, rejected first",
      "Promise.all": "second branch, rejected first",
    });
  });

  it("turns a branch's synchronous throw into its failure, after every started sibling settles", async () => {
    const held = deferredValue("held");
    const started: string[] = [];
    let settled = false;
    const outcome = rejectionOf(
      settleAll([
        () => {
          started.push("held");
          return held.promise;
        },
        () => {
          started.push("throws");
          throw new Error("the synchronous throw");
        },
        () => {
          started.push("after");
          return "after";
        },
      ]),
    ).finally(() => {
      settled = true;
    });
    // Every branch started, in order, before the first await.
    expect(started).toEqual(["held", "throws", "after"]);
    await new Promise((resolve) => setImmediate(resolve));
    expect(settled).toBe(false);
    held.release();
    expect(await outcome).toBe("the synchronous throw");
  });

  it("rejects a nested fan-out with the failure that occurred first, as nested Promise.all does", async () => {
    expect({
      settleAll: await failureOfNestedFanOut("settleAll"),
      "Promise.all": await failureOfNestedFanOut("Promise.all"),
    }).toEqual({
      settleAll: "inner branch, failed first",
      "Promise.all": "inner branch, failed first",
    });
  });
});
