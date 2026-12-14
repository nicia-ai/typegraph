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
 * This module is the only importer of the lifecycle functions
 * (`enterCall`, `failWriteCall`, `exitCall`, `enterReadCall`, `failReadCall`,
 * `exitReadCall`, `countReadCall`): every other module runs a call through
 * one of the runners below (`tests/call-runner-ratchet.test.ts` enforces the
 * import boundary). A call whose lifecycle cannot be one body has a named
 * variant here rather than a hand-paired bracket at its site:
 *
 * - {@link handOverCall}: an admission held across an adoption and handed
 *   over to the call that takes it, released by {@link releaseHeldCall}
 *   once the adoption's callback starts or the adoption settles;
 * - {@link holdReadMemberCall}: a transaction read member's own call,
 *   released by the member surface once its promise settles;
 * - {@link runOperationReadCall}: a read built inside a transaction, run
 *   through the query operation source's `run`;
 * - {@link runTargetRead}: the read an `executeOn` makes on a target.
 */
import type { TransactionBackend } from "../backend/types";
import {
  countReadCall,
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
  operationEntryBackend,
  operationEntrySession,
  type OperationScoped,
  ownBoundBackend,
  type StatementBackend,
  type TransactionSession,
  untrustedTargetReadOperation,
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
  settlesRejection = true,
): Promise<T> {
  enterCall(entry);
  try {
    return await body(entry);
  } catch (error) {
    // A shared provenance section's failure is not its call's effect
    // failure (`provenance/section.ts`): only an exclusive one settles it.
    if (settlesRejection) failWriteCall(entry, error);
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

/** Runs one read call's body on the backend the call admitted. */
export type ReadRunner = <T>(
  body: (backend: StatementBackend) => Promise<T>,
) => Promise<T>;

/**
 * Runs the read a public `executeOn` makes on the outside target it is
 * handed, as a read call of its own: `entry` is what `enterTargetOperation`
 * entered for that target (refused there, before any statement, on a doomed
 * native transaction or while another root call's savepoint unit is open on
 * it). Sessions over one native transaction share its call state, so a unit
 * another binding of that transaction tries to open while the read runs is
 * refused (`"siblings-in-flight"`).
 *
 * A target whose session can reach a custom or decorated read member (S5)
 * runs on a handle bound to `entry` as the read's own owner, counted as a
 * call: the member's outcome settles on that owner, never on another
 * call's, and a read that rejects after the member resolved is settled like
 * a write before its release. A target whose members are all trusted bundled
 * is only counted: its reads cannot be effect-bearing, so no owner or bound
 * handle is built for them.
 *
 * The one owner of an `executeOn` read's lifecycle: the query, projection,
 * relation, set-operation and edge batch-read terminals run their read
 * through it, after their own refusals.
 */
export async function runTargetRead<T>(
  entry: OperationEntry,
  read: (backend: StatementBackend) => Promise<T>,
): Promise<T> {
  const owned = untrustedTargetReadOperation(entry);
  if (owned !== undefined) {
    enterCall(owned);
    try {
      return await read(ownBoundBackend(owned));
    } catch (error) {
      failWriteCall(owned, error);
      throw error;
    } finally {
      exitCall(owned);
    }
  }
  countReadCall(entry);
  const session = operationEntrySession(entry);
  try {
    return await read(operationEntryBackend(entry));
  } finally {
    if (session !== undefined) exitReadCall(session);
  }
}

/**
 * Runs one read built inside a transaction on `session`, the read the query
 * operation source's `run` makes: `operation` is the operation of `session`
 * it entered, and `target` its statement target. A session that can reach a
 * custom or decorated read member (S5) counts the operation as a call of its
 * own, settles the read's rejection on it and releases it; otherwise the read
 * is only counted on the session and released.
 *
 * Counted once nothing left can throw: `target` is built before, so a read
 * whose handle failed to build rejects without ever being running.
 */
export async function runOperationReadCall<Backend extends StatementBackend, T>(
  session: TransactionSession,
  operation: Operation,
  target: Backend,
  body: (backend: Backend) => Promise<T>,
): Promise<T> {
  if (session.untrustedReadMembers) enterCall(operation);
  else countReadCall(operation);
  try {
    return await body(target);
  } catch (error) {
    if (session.untrustedReadMembers)
      failReadCall(session, undefined, target, error);
    throw error;
  } finally {
    if (session.untrustedReadMembers) exitReadCall(session, undefined, target);
    else exitReadCall(session);
  }
}

/**
 * Counts `entry`, an operation just entered for an adoption, as the
 * running call that takes over the admission `from` held (the evolution's
 * own call, when one ran first), then releases `from`: at no moment between
 * the two is no call of the adoption running, so no savepoint unit can open
 * in between. The returned entry is released with {@link releaseHeldCall}
 * once the adoption's callback starts or the adoption settles; release is
 * idempotent. Without `from` it only holds `entry`.
 */
export function handOverCall<Entry extends OperationEntry>(
  from: OperationEntry | undefined,
  entry: Entry,
): Entry {
  enterCall(entry);
  if (from !== undefined) exitCall(from);
  return entry;
}

/**
 * Releases a call {@link handOverCall} holds, or the flush call a recorded
 * adoption resumed (`resumeAdoptionForFlush`); idempotent.
 */
export function releaseHeldCall(entry: OperationEntry): void {
  exitCall(entry);
}

/**
 * A transaction read member's own call: one operation of `session`, counted
 * as running until the member's promise settles and the member surface calls
 * `release`. Its statements go through the operation's handle, bound to the
 * operation as the owner of every member outcome when the session can reach
 * a custom or decorated read member (S5).
 */
export function holdReadMemberCall(
  session: TransactionSession,
): Readonly<{ backend: StatementBackend; release: () => void }> {
  const operation = enterCall(enterOperation(session));
  return {
    backend:
      session.untrustedReadMembers ?
        ownBoundBackend(operation)
      : operation.backend,
    release: () => {
      exitCall(operation);
    },
  };
}
