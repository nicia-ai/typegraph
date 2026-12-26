/**
 * Zero-dependency synchronous fulfillment helpers shared between the portable
 * transaction statement gate and bundled synchronous SQLite execution paths.
 *
 * Kept outside `drizzle/execution/` so portable entrypoints that import
 * `transaction-gate.ts` never pull `drizzle-orm` into their module graph.
 */

/** Shared fulfilled void promise returned by synchronous compiled run paths. */
export const RESOLVED_VOID_PROMISE: Promise<void> = Promise.resolve();

// eslint-disable-next-line @typescript-eslint/require-await -- converts a synchronous throw into a rejected Promise preserving the exact thrown value
export async function rejectSyncError(error: unknown): Promise<never> {
  throw error;
}

// Single-slot synchronous fulfillment capture for bundled sync SQLite paths.
// The statement gate enables capture immediately before invoking a direct
// member and clears it immediately on return, so no Promise reference is ever
// retained beyond the synchronous call stack.
let syncCaptureActive = false;
let syncCapturedPromise: Promise<unknown> | undefined;

export function beginSyncFulfilledCapture(): void {
  syncCaptureActive = true;
  syncCapturedPromise = undefined;
}

export function markSyncFulfilledPromise<T>(promise: Promise<T>): Promise<T> {
  if (syncCaptureActive) {
    syncCapturedPromise = promise;
  }
  return promise;
}

/**
 * Whether `result` is the promise a member just marked as already fulfilled,
 * read without ending the capture the statement gate opened.
 */
export function isCapturedSyncFulfilledPromise(result: unknown): boolean {
  return (
    syncCaptureActive && result !== undefined && result === syncCapturedPromise
  );
}

export function endSyncFulfilledCapture(result: unknown): boolean {
  const matched =
    syncCaptureActive && result !== undefined && result === syncCapturedPromise;
  syncCaptureActive = false;
  syncCapturedPromise = undefined;
  return matched;
}

export function clearSyncFulfilledCapture(): void {
  syncCaptureActive = false;
  syncCapturedPromise = undefined;
}
