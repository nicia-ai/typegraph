/**
 * The in-process half of a write-fence promise: a FIFO queue that runs one
 * task at a time on the same JavaScript process, used wherever a backend (or
 * a `caller-serialized` write-fence declaration built on top of one) needs to
 * serialize the top-level operations it issues rather than relying on a
 * database-side lock.
 *
 * Moved out of `./drizzle/sqlite.ts` (SQLite's own per-connection queue is
 * still built by calling {@link createSerializedExecutionQueue} from there)
 * so `src/backend/drizzle/engine/create-sql-backend.ts` can build a second,
 * independent instance for a `caller-serialized` backend without importing a
 * Drizzle-specific module to get it.
 */
import { BackendDisposedError, ConfigurationError } from "../errors";
import { typeGraphGlobalSymbol } from "../utils/global-symbol";
import {
  type AsyncContextStore,
  createAsyncContextLoader,
} from "./async-context";
import { hasSnapshotLease } from "./transaction-resource";

export type SerializedExecutionQueue = Readonly<{
  dispose: () => void;
  runExclusive: <T>(task: () => Promise<T>, query?: object) => Promise<T>;
}>;

/**
 * How a queue behaves when the AsyncLocalStorage-based reentrancy detection
 * below is unavailable (or has not finished loading yet):
 *
 * - `"detect"` runs without context on a free resource. A submission
 *   while a task is active must refuse if it cannot rule out self-wait.
 * - `"require"` — reentrancy detection IS part of the promise this queue
 *   makes. A `caller-serialized` write-fence declaration says every write
 *   unit this backend issues is serialized in-process; a transaction that
 *   silently deadlocks on a nested root write (because detection happened to
 *   be unavailable on this runtime, or the loader had not yet resolved on a
 *   cold start) would falsify that promise instead of merely degrading it.
 *   Under `"require"`, an unavailable context refuses EVERY submission with
 *   `CALLER_SERIALIZED_REQUIRES_ASYNC_CONTEXT` instead of running undetected.
 */
type ReentrancyMode = "detect" | "require";

export type SerializedExecutionQueueOptions = Readonly<{
  reentrancy: ReentrancyMode;
  /**
   * Names this queue in the reentrancy / async-context refusal's message and
   * structured details — a SQLite dialect string for SQLite's own queue, or
   * `"caller-serialized"` for the in-process write-unit queue
   * `createSqlBackend` builds from a `caller-serialized` write-fence
   * declaration. Replaces a hardcoded `"sqlite"` the refusal used to report
   * regardless of which queue actually rejected the submission.
   */
  subject: string;
}>;

// eslint-disable-next-line @typescript-eslint/no-empty-function
function noop(): void {}

/** A shared promise that never settles — used to absorb post-dispose work. */
const PENDING_FOREVER: Promise<never> = new Promise<never>(noop);

function pendingForever<T>(): Promise<T> {
  return PENDING_FOREVER;
}

/**
 * Tracks every serialized queue (if any) the current async execution is
 * running a task FOR — every enclosing `runExclusive` call, not only the
 * innermost one — so a re-entrant submission to ANY of them can be rejected
 * with a typed error instead of deadlocking (the enclosing task holds the
 * queue slot until it completes, so the inner operation can never run).
 *
 * A `caller-serialized` backend built on top of SQLite nests two queue
 * instances: this module's own, and SQLite's per-connection one
 * (`sqlite.ts`'s `transaction`/`transactionWithNative` run inside BOTH).
 * `AsyncLocalStorage.run` replaces the ambient store for the DURATION of its
 * own callback — it does not merge with whatever the enclosing `run` already
 * set — so storing a single marker (as this module used to) would let the
 * inner queue's `run` shadow the outer one's marker for exactly the window a
 * reentrant submission to the OUTER queue needs it visible. Storing the SET
 * of every marker still on the stack, accumulated as each `run` nests, is
 * what keeps every enclosing queue's own reentrancy check correct regardless
 * of how many other queues are nested inside it.
 *
 * AsyncLocalStorage is loaded lazily and optionally, through the shared
 * {@link createAsyncContextLoader} — it is available on Node and on
 * Cloudflare workers with the `nodejs_als` compatibility flag. Under
 * `reentrancy: "detect"`, a runtime without it refuses busy submissions.
 * Under `"require"`, its absence is refused for every submission —
 * see {@link ReentrancyMode}.
 */
type QueueTaskContext = AsyncContextStore<ReadonlySet<object>>;

const queueTaskContextLoader = createAsyncContextLoader<ReadonlySet<object>>();

/**
 * @internal Test seam for `tests/caller-serialized-queue.test.ts`: replaces
 * the module's cached AsyncLocalStorage context and readiness state with a
 * caller-controlled value, so a test can simulate a runtime with no
 * AsyncLocalStorage (`context: undefined`) or a cold start where the loader
 * has not resolved yet (a `readyDelayMs` the test's own assertions run
 * within) deterministically, instead of racing the real dynamic
 * `import("node:async_hooks")`. Not reachable from published entrypoints.
 */
export function __setQueueTaskContextForTesting(
  context: QueueTaskContext | undefined,
  readyDelayMs = 0,
): void {
  queueTaskContextLoader.setForTesting(context, readyDelayMs);
}

/** @internal Restores the real loader after a test uses the seam above. */
export function __restoreQueueTaskContextForTesting(): void {
  queueTaskContextLoader.restoreForTesting();
}

function rejectReentrantQueueSubmission(subject: string): Promise<never> {
  return Promise.reject(
    new ConfigurationError(
      "This operation was awaited from inside a transaction running on the " +
        `same ${subject} backend and would deadlock: the transaction holds ` +
        "the backend's serialized execution slot until it completes, so " +
        "the operation could never run.",
      { code: "SERIALIZED_QUEUE_REENTRANT_SUBMISSION", subject },
      {
        suggestion:
          "Inside a store.transaction callback, use the transaction-scoped " +
          "context (tx.nodes / tx.edges / tx.backend) instead of the root " +
          "store or backend, or move the operation outside the transaction.",
      },
    ),
  );
}

/**
 * THE refusal `runExclusive` throws under `reentrancy: "require"` when the
 * AsyncLocalStorage context this queue's promise depends on never became
 * available (an unsupported runtime) or had not resolved by the time this
 * submission's turn came up. Refusing beats running without detection: a
 * `caller-serialized` in-process promise with no working reentrancy guard is
 * a promise this queue cannot actually keep.
 */
function rejectAsyncContextUnavailable(subject: string): Promise<never> {
  return Promise.reject(
    new ConfigurationError(
      `The ${subject} write-unit queue requires AsyncLocalStorage ` +
        "(node:async_hooks) to detect a reentrant submission, but it is " +
        "unavailable on this runtime, so this submission is refused rather " +
        "than run without the detection this queue's caller-serialized " +
        "promise depends on.",
      { code: "CALLER_SERIALIZED_REQUIRES_ASYNC_CONTEXT", subject },
      {
        suggestion:
          "Run on a runtime that supports node:async_hooks' " +
          "AsyncLocalStorage (Node.js, or Cloudflare Workers with the " +
          "nodejs_als compatibility flag), or avoid declaring " +
          '`writeFence.mechanism: "caller-serialized"` on this runtime.',
      },
    ),
  );
}

export function createSerializedExecutionQueue(
  options: SerializedExecutionQueueOptions,
): SerializedExecutionQueue {
  let tail: Promise<unknown> = Promise.resolve();
  let disposed = false;
  // Async descendants can outlive their parent. Only a live acquisition
  // can block its own descendants, even if the same queue is now held again.
  let active: object | undefined;

  function isDisposed(): boolean {
    return disposed;
  }

  return {
    dispose() {
      disposed = true;
    },

    runExclusive<T>(task: () => Promise<T>): Promise<T> {
      if (isDisposed()) return Promise.reject(new BackendDisposedError());
      // Synchronous, at call time, deliberately NOT deferred behind
      // `queueTaskContextLoader.ready()`: a submission made from INSIDE a
      // task this same queue is currently running only ever reaches this
      // point after `runTask` (below) already awaited that readiness promise
      // for the ENCLOSING task, so the loader's context is already resolved
      // by then. Waiting here too would let two concurrent top-level
      // submissions race the promise instead of strictly ordering by call
      // time, which is what keeps the FIFO guarantee below correct.
      if (active !== undefined) {
        const context = queueTaskContextLoader.current();
        if (context === undefined) {
          return Promise.reject(
            new ConfigurationError(
              "The connection is busy and this runtime cannot detect a self-wait.",
              { code: "SERIALIZED_QUEUE_BUSY", subject: options.subject },
            ),
          );
        }
        if (context.getStore()?.has(active) === true)
          return rejectReentrantQueueSubmission(options.subject);
      }

      // When disposed, runTask returns a never-settling promise so that no
      // rejection propagates through the 7+ async wrappers between this
      // queue and the store-level caller. A rejection here would become an
      // unhandled rejection if the caller abandoned the promise during
      // teardown — and JavaScript offers no way to `.catch()` a rejection
      // at the bottom of a chain without every async wrapper above it also
      // creating an independently-unhandled rejected promise.
      //
      // The tradeoff: an active caller whose operation was queued before
      // dispose() will see a permanently-pending promise rather than a
      // BackendDisposedError. Post-dispose submissions (the check above)
      // still reject immediately since the caller actively holds that
      // promise.
      const runTask = async (): Promise<T> => {
        if (isDisposed()) return pendingForever<T>();
        try {
          // Wait for cold-start detection before running the first task.
          // An already loaded context admits the send in this queue turn.
          if (queueTaskContextLoader.current() === undefined)
            await queueTaskContextLoader.ready();
          if (isDisposed()) return await pendingForever<T>();
          const context = queueTaskContextLoader.current();
          const taskMarker: object = {};
          active = taskMarker;
          if (context === undefined) {
            if (options.reentrancy === "require") {
              return await rejectAsyncContextUnavailable(options.subject);
            }
            return await task();
          }
          const activeMarkers = new Set(context.getStore());
          activeMarkers.add(taskMarker);
          return await context.run(activeMarkers, () => task());
        } catch (error) {
          if (isDisposed()) return await pendingForever<T>();
          throw error;
        } finally {
          active = undefined;
        }
      };
      const result = tail.then(runTask, runTask);
      tail = result.then(
        () => 0,
        () => 0,
      );
      return result;
    },
  };
}

export function runWithSerializedQueue<T>(
  queue: SerializedExecutionQueue | undefined,
  task: () => Promise<T>,
  query?: object,
): Promise<T> {
  if (queue === undefined) return task();
  return queue.runExclusive(task, query);
}

/**
 * `queue`, with `refusal` asked as each task is submitted: a submission it
 * returns an error for is rejected with that error, never queued. Disposing it disposes
 * `queue`.
 */
export function refusingSerializedExecutionQueue(
  queue: SerializedExecutionQueue,
  refusal: () => Error | undefined,
): SerializedExecutionQueue {
  return {
    dispose: () => {
      queue.dispose();
    },
    runExclusive<T>(task: () => Promise<T>, query?: object): Promise<T> {
      const refused = refusal();
      if (refused !== undefined) return Promise.reject(refused);
      return queue.runExclusive(task, query);
    },
  };
}

/**
 * Physical connection ownership outlives a backend wrapper. Keep the FIFO
 * and its context together across ESM/CJS copies, and never dispose another
 * wrapper's queue. Async context only identifies self-wait, never permission
 * to enter a transaction. Without it a busy connection refuses contention.
 */
const CONNECTION_QUEUES: unique symbol = typeGraphGlobalSymbol(
  "connection-queues-v1",
);
interface ConnectionState {
  queue: SerializedExecutionQueue;
  frame: boolean;
  snapshot: boolean;
  closed: boolean;
  readonly beforeShutdown:
    ((frame: boolean) => void | Promise<void>) | undefined;
}
const host = globalThis as typeof globalThis & {
  [CONNECTION_QUEUES]?: WeakMap<object, ConnectionState>;
};
function sharedConnections(): WeakMap<object, ConnectionState> {
  const existing = host[CONNECTION_QUEUES];
  if (existing !== undefined) return existing;
  const registry = new WeakMap<object, ConnectionState>();
  Object.defineProperty(host, CONNECTION_QUEUES, { value: registry });
  return registry;
}

const connections = sharedConnections();

function refuseDuringSnapshot(subject: string): Promise<never> {
  return Promise.reject(
    new ConfigurationError(
      "Close or finish the export snapshot before using the same connection.",
      { code: "SERIALIZED_SNAPSHOT_ACTIVE", subject },
    ),
  );
}

/**
 * Queue physical teardown behind accepted work, including frame settlement.
 * Every closer meets the FIFO before it can join another close. Otherwise a
 * transaction body could await a close already waiting for that very body.
 * Borrowed wrappers only dispose their own submissions.
 */
export function closeManagedConnection(
  resource: object,
  close: () => Promise<void>,
): Promise<void> {
  const state = connections.get(resource);
  if (state?.beforeShutdown === undefined) {
    return Promise.reject(
      new ConfigurationError(
        "The managed connection has no registered ownership probe.",
        { code: "MANAGED_CONNECTION_UNIDENTIFIED" },
      ),
    );
  }
  if (state.snapshot) return refuseDuringSnapshot("managed connection");
  const probe = state.beforeShutdown;
  return state.queue.runExclusive(async () => {
    if (state.closed) return;
    await probe(false);
    await close();
    state.closed = true;
  });
}

export type ConnectionQueue = SerializedExecutionQueue &
  Readonly<{
    runFrame: <T>(task: () => Promise<T>) => Promise<T>;
    frameOpen: () => boolean;
  }>;

export function connectionQueue(
  resource: object,
  subject: string,
  beforeDispatch?: (frame: boolean) => void | Promise<void>,
  leaseResource: object = resource,
): ConnectionQueue {
  const state = connections.get(resource) ?? {
    queue: createSerializedExecutionQueue({ subject, reentrancy: "detect" }),
    frame: false,
    snapshot: false,
    closed: false,
    // A managed factory creates the first root on a fresh connection. Keep
    // its driver probe independent of any later borrowing wrapper.
    beforeShutdown: beforeDispatch,
  };
  connections.set(resource, state);
  let disposed = false;
  function submit<T>(task: () => Promise<T>, frame: boolean): Promise<T> {
    if (disposed || state.closed)
      return Promise.reject(new BackendDisposedError());
    if (state.snapshot) return refuseDuringSnapshot(subject);
    // The consumer may submit its next operation immediately after the
    // first pull, before the FIFO starts BEGIN. Reserve the snapshot now.
    const snapshot = frame && hasSnapshotLease(leaseResource);
    if (snapshot) state.snapshot = true;
    const result = state.queue.runExclusive(async () => {
      if (disposed || state.closed) throw new BackendDisposedError();
      const preparing = beforeDispatch?.(frame);
      if (preparing !== undefined) await preparing;
      state.frame = frame;
      try {
        return await task();
      } finally {
        state.frame = false;
      }
    });
    // Admission can refuse before invoking the task, including when a
    // nested export tries to reserve its own enclosing transaction.
    if (!snapshot) return result;
    return result.finally(() => {
      state.snapshot = false;
    });
  }
  return {
    dispose() {
      disposed = true;
    },
    runExclusive: (task) => submit(task, false),
    runFrame: (task) => submit(task, true),
    frameOpen: () => state.frame,
  };
}

export function runConnectionFrame<T>(
  queue: ConnectionQueue | undefined,
  task: () => Promise<T>,
): Promise<T> {
  return queue === undefined ? task() : queue.runFrame(task);
}
