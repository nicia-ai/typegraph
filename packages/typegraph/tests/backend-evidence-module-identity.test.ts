import { expect, it, vi } from "vitest";

function member(): boolean {
  return true;
}

function executeStatement(): Promise<void> {
  return Promise.resolve();
}

function bundledControl() {
  return executeStatement;
}

function guardSavepoint() {
  return member;
}

async function enterDriverScope<T>(scope: () => Promise<T>): Promise<T> {
  return scope();
}

async function loadTrustCopies() {
  const first = await import("../src/backend/bundled-member-trust");
  vi.resetModules();
  const second = await import("../src/backend/bundled-member-trust");
  return { first, second };
}

it("shares bundled member evidence across module copies", async () => {
  const { first, second } = await loadTrustCopies();
  first.recordBundledMemberFunction("insertNode", member);
  expect(second.isTrustedBundledMember("insertNode", member)).toBe(true);
  expect(second.isTrustedBundledMember("deleteNode", member)).toBe(false);
});

it("shares bundled savepoint control across module copies", async () => {
  const { first, second } = await loadTrustCopies();
  const owner = {};
  first.registerBundledSavepointControl(owner, bundledControl);
  expect(second.resolveBundledBaseForSession(owner)).toBe(owner);
  expect(second.resolveBundledExecuteStatementForOwner(owner)).toBe(
    executeStatement,
  );
});

it("shares exact command port and delegate evidence across module copies", async () => {
  const { first, second } = await loadTrustCopies();
  const port = { execute: executeStatement };
  const wrapper = {};
  first.recordTrustedBundledCommandPort(port);
  first.registerCommandPortDelegate(wrapper, () => port);
  expect(second.isTrustedBundledCommandPort(port)).toBe(true);
  expect(second.isTrustedBundledCommandPort(wrapper)).toBe(true);
  expect(second.isTrustedBundledCommandPort({ ...port })).toBe(false);
});

it("shares frozen strategy evidence across module copies", async () => {
  const { first, second } = await loadTrustCopies();
  const strategy = first.registerBundledFrozenStrategyObject("fenceSql", {
    lock: member,
  });
  expect(second.isBundledFrozenStrategyObject(strategy)).toBe(true);
  expect(second.isBundledFrozenStrategyObject({ ...strategy })).toBe(false);
});

it("shares fast command port evidence across module copies", async () => {
  const { first, second } = await loadTrustCopies();
  const port = first.markFastBundledCommandPort({
    execute: executeStatement,
  });
  expect(second.isFastBundledCommandPort(port)).toBe(true);
  expect(second.isTrustedBundledCommandPort(port)).toBe(true);
  expect(second.isFastBundledCommandPort({ ...port })).toBe(false);
});

it("shares lazy bundled savepoint resolution across module copies", async () => {
  const { first, second } = await loadTrustCopies();
  const owner = {};
  first.registerLazyBundledSavepointResolver(
    (candidate) => candidate === owner,
    bundledControl,
  );
  expect(second.resolveBundledBaseForSession(owner)).toBe(owner);
  expect(second.resolveBundledExecuteStatementForOwner(owner)).toBe(
    executeStatement,
  );
});

it("shares savepoint scope and guard evidence across module copies", async () => {
  const first = await import("../src/backend/session-savepoint");
  vi.resetModules();
  const second = await import("../src/backend/session-savepoint");
  const session = {};
  first.registerDriverSavepointScope(session, enterDriverScope);
  first.registerSavepointGuard(session, guardSavepoint);
  expect(second.resolveDriverSavepointScope(session)).toBe(enterDriverScope);
  expect(second.resolveSavepointGuard(session)).toBe(guardSavepoint);
});
