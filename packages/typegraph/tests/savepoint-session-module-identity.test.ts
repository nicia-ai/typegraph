import { expect, it, vi } from "vitest";

it("recognizes a savepointless session registered by another module copy", async () => {
  // The packed public API cannot mark a session savepointless; its bundled
  // driver decides that internally, so this tests the cross-copy marker itself.
  const first = await import("../src/backend/session-savepoint");
  vi.resetModules();
  const second = await import("../src/backend/session-savepoint");
  const session = {};

  first.registerSavepointlessSession(session);
  expect(second.isSavepointlessSession(session)).toBe(true);
});
