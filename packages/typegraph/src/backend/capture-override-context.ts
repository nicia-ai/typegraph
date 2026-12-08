/**
 * Session-identity seam for per-Store shared capture override tables.
 *
 * A history-enabled Store builds one frozen capture override table and reuses
 * it across every recorded transaction session. Because the table's override
 * functions are shared across concurrent, nested, and adopted transactions on
 * the same Store, they cannot close over a single transaction's sink or hooks.
 *
 * Each transaction session carries its own capture target on
 * `session.recorded.captureTarget` (next to `session.recorded.binding`, so an
 * engine-native identity witness on the same session never overwrites a
 * capture scope's target), leaving no session-keyed side table in any layer.
 *
 * When a statement overlay (`backend/statement-members.ts`) wraps a marked
 * session-bound capture table ({@link markCaptureOverrideTable} /
 * {@link isCaptureOverrideTable}), it binds the ephemeral per-call `next`
 * delegate to the running {@link CaptureOverrideSession} via
 * {@link bindCaptureOverrideContext}. Plain overlays do not bind a session
 * and pay nothing extra. Each shared override resolves its own transaction's
 * binding from `next` via {@link captureOverrideTarget} and validates it with
 * a runtime type guard.
 */
export interface CaptureOverrideSession {
  readonly recorded: Readonly<{
    readonly captureTarget: unknown;
  }>;
}

const CAPTURE_OVERRIDE_TABLE: unique symbol = Symbol(
  "typegraph.captureOverrideTable",
);

// Keyed only by ephemeral per-call `next` delegate closures (never by a
// session, backend, or native handle), so entries collect when calls end.
const contexts = new WeakMap<object, CaptureOverrideSession>();
const captureOverrides = new WeakSet<object>();

/**
 * Marks a shared capture override table so statement overlays bind the running
 * session only for session-bound capture tables.
 */
export function markCaptureOverrideTable<T extends object>(table: T): T {
  for (const override of Object.values(table) as unknown[]) {
    if (typeof override === "function") captureOverrides.add(override);
  }
  Object.defineProperty(table, CAPTURE_OVERRIDE_TABLE, {
    value: true,
  });
  return table;
}

/** Whether an override belongs to a shared session-bound capture table. */
export function isSessionCaptureOverride(override: object): boolean {
  return captureOverrides.has(override);
}

/** Whether `table` is a shared session-bound capture override table. */
export function isCaptureOverrideTable(table: object): boolean {
  return CAPTURE_OVERRIDE_TABLE in table;
}

/** Associates a per-call override delegate (`next`) with its dispatch session. */
export function bindCaptureOverrideContext(
  next: object,
  session: CaptureOverrideSession,
): void {
  contexts.set(next, session);
}

/** Resolves the capture target carried by the session that dispatched `next`. */
export function captureOverrideTarget(next: object): unknown {
  return contexts.get(next)?.recorded.captureTarget;
}
