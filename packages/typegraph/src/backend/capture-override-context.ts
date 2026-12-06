/**
 * Session-identity seam for per-Store shared capture override tables.
 *
 * A history-enabled Store builds one frozen capture override table and reuses
 * it across every recorded transaction session. Because the table's override
 * functions are shared across concurrent, nested, and adopted transactions on
 * the same Store, they cannot close over a single transaction's sink or hooks.
 *
 * Instead, each dispatch site binds the per-call `next` delegate function to
 * the session identity running that dispatch:
 * - kernel dispatch (`backend/kernel/dispatch.ts`) binds `next` to
 *   `operation.generationRecord` (the session's `KernelSession`);
 * - statement overlays (`backend/statement-members.ts`) bind `next` to the
 *   `TransactionSession` supplied by `store/operation-scope.ts`.
 *
 * When recorded capture binds a transaction scope, it registers both session
 * identities (`owner` and `captureKernelSession(owner)`) against the scope's
 * capture binding via {@link bindCaptureOverrideSession}. Each shared override
 * then resolves its own transaction's binding from `next` via
 * {@link captureOverrideTarget} and validates it with a runtime type guard.
 *
 * Both maps are `WeakMap`s keyed only by ephemeral per-call `next` closures
 * and session objects (never by backend/target ports or native handles), so
 * entries are collected automatically when calls and transactions end.
 */
const contexts = new WeakMap<object, object>();
const targets = new WeakMap<object, unknown>();

/** Associates a per-call override delegate (`next`) with its dispatch session. */
export function bindCaptureOverrideContext(
  next: object,
  session: object,
): void {
  contexts.set(next, session);
}

/**
 * Associates both the Store session and its kernel generation identity with
 * the capture binding payload for that transaction.
 */
export function bindCaptureOverrideSession(
  session: object,
  kernelSession: object,
  target: object,
): void {
  targets.set(session, target);
  targets.set(kernelSession, target);
}

/** Resolves the capture binding payload for the session that dispatched `next`. */
export function captureOverrideTarget(next: object): unknown {
  const session = contexts.get(next);
  return session === undefined ? undefined : targets.get(session);
}
