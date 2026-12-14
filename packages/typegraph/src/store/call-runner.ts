/**
 * THE shared lifecycle of an independent public call (R1-SPEC "Call", S6):
 * admission before the first await, settlement of the body's rejection on
 * the call's owner, and release once the body has settled.
 *
 * A call whose lifecycle is one body runs through one of these runners, so
 * it cannot be admitted and released without its rejection being settled.
 * Admission is the runner's own first step (`enterOperation(...)`,
 * `enterReadCall(...)`), which throws its refusal inside the caller's
 * promise, before anything is counted.
 *
 * The structural check (`tests/call-runner-ratchet.test.ts`) names every
 * site that still pairs the lifecycle functions by hand (an admission handed
 * over to another call, a member's enter/release protocol, a stream), with
 * the exact count of its calls, so no new hand-paired site appears unnoticed.
 */
import type { TransactionBackend } from "../backend/types";
import {
  enterCall,
  enterOperation,
  enterReadCall,
  type EntryScope,
  exitCall,
  exitReadCall,
  failReadCall,
  failWriteCall,
  type Operation,
  type OperationEntry,
  type OperationScoped,
  type StatementBackend,
  type TransactionSession,
} from "./operation-scope";

/**
 * Runs `body` as one call on `scope` (as `parent`'s child when one is
 * given): admitted with `enterOperation` inside this promise, so a refusal
 * rejects it before anything is counted; then run as {@link runEnteredCall}
 * runs an entered call. `onComplete`, when given, runs once `body` resolved,
 * still inside the call's extent.
 */
export function runCall<Engine extends TransactionBackend, T>(
  scope: TransactionSession<Engine>,
  parent: Operation | undefined,
  body: (entry: Operation<Engine>) => Promise<T>,
  onComplete?: () => void,
): Promise<T>;
export function runCall<T>(
  scope: EntryScope,
  parent: Operation | undefined,
  body: (entry: OperationEntry) => Promise<T>,
  onComplete?: () => void,
): Promise<T>;
export async function runCall<Entry extends OperationEntry, T>(
  scope: EntryScope,
  parent: Operation | undefined,
  body: (entry: Entry) => Promise<T>,
  onComplete?: () => void,
): Promise<T> {
  // `enterOperation`'s own overloads: an operation of a session is an
  // `Operation<Engine>` of that session's engine, the root scope is itself.
  const entry = enterCall(enterOperation(scope, parent)) as Entry;
  try {
    const result = await body(entry);
    onComplete?.();
    return result;
  } catch (error) {
    failWriteCall(entry, error);
    throw error;
  } finally {
    exitCall(entry);
  }
}

/**
 * Runs `body` as one call on `entry`, an operation the caller just entered
 * (`enterTransactionOperation(...)`, whose refusal has run): counted as
 * running on its native transaction until `body` settles, its rejection
 * settled on the call's owner (S6: an unproved effect failure dooms the
 * transaction, or marks the open frame or engine savepoint failed), and
 * released in `finally`. A child call (entered with a `parent`) is neither
 * counted nor settled here: it runs within, and settles on, its root call.
 */
export async function runEnteredCall<Entry extends OperationEntry, T>(
  entry: Entry,
  body: (entry: Entry) => Promise<T>,
): Promise<T> {
  enterCall(entry);
  try {
    return await body(entry);
  } catch (error) {
    failWriteCall(entry, error);
    throw error;
  } finally {
    exitCall(entry);
  }
}

/**
 * Runs `body` as one read call on `scope` (as `parent`'s child when one is
 * given): admitted before its first statement (`enterReadCall`), its
 * rejection settled on the read's own owner when it has one (S5/S6), and
 * released once it has settled. A stream runs each page as its own read.
 */
export function runReadCall<Engine extends TransactionBackend, T>(
  scope: TransactionSession<Engine>,
  parent: Operation | undefined,
  body: (backend: OperationScoped<Engine>) => Promise<T>,
): Promise<T>;
export function runReadCall<T>(
  scope: EntryScope,
  parent: Operation | undefined,
  body: (backend: StatementBackend) => Promise<T>,
): Promise<T>;
export async function runReadCall<T>(
  scope: EntryScope,
  parent: Operation | undefined,
  body: (backend: StatementBackend) => Promise<T>,
): Promise<T> {
  const backend = enterReadCall(scope, parent);
  try {
    return await body(backend);
  } catch (error) {
    failReadCall(scope, parent, backend, error);
    throw error;
  } finally {
    exitReadCall(scope, parent, backend);
  }
}
