/** The session on which a capture override's delegate runs. */
const contexts = new WeakMap<object, object>();

export function bindCaptureOverrideContext(
  next: object,
  session: object,
): void {
  contexts.set(next, session);
}

export function captureOverrideContext(next: object): object | undefined {
  return contexts.get(next);
}
