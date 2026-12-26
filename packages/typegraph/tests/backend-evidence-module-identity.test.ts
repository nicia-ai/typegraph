import { expect, it, vi } from "vitest";
import { z } from "zod";

import { defineGraph, defineNode } from "../src/core";
import { createTestBackend } from "./test-utils";

const OwnedNode = defineNode("OwnedNode", {
  schema: z.object({ text: z.string() }),
});
const ownershipGraph = defineGraph({
  id: "mixed_gate_ownership",
  nodes: { OwnedNode: { type: OwnedNode } },
  edges: {},
});

it.each([
  {
    differentCopies: false,
    overlap: true,
    condition: "same copy with overlap",
  },
  {
    differentCopies: true,
    overlap: false,
    condition: "mixed copies without overlap",
  },
  {
    differentCopies: true,
    overlap: true,
    condition: "mixed copies with overlap",
  },
])(
  "attributes a detached bundled effect to its call owner ($condition)",
  async ({ differentCopies, overlap }) => {
    const backend = createTestBackend();
    const { createStoreWithSchema } = await import("../src/store");
    await createStoreWithSchema(ownershipGraph, backend);
    const first = await import("../src/store/operation-scope");
    if (differentCopies) vi.resetModules();
    const second = await import("../src/store/operation-scope");
    const { assertCommitNotDoomed } =
      await import("../src/store/native-transaction-state");
    expect(first.openTransactionSession === second.openTransactionSession).toBe(
      !differentCopies,
    );

    const id = "owner-check";
    const bodyFailure = new Error("failure after a detached write");
    let observedEffect: boolean | undefined;
    let siblingEffect: boolean | undefined;
    const outcome = await backend
      .transaction(async (raw) => {
        const initial = first.openTransactionSession(raw);
        const session = second.openTransactionSession(raw);
        expect(session.native).toBe(initial.native);
        const sibling =
          overlap ? first.enterCall(first.enterOperation(initial)) : undefined;
        const operation = second.enterCall(second.enterOperation(session));
        try {
          expect(session.native.calls.inFlight).toBe(overlap ? 2 : 1);
          const insert = operation.backend.insertNode;
          await insert({
            graphId: ownershipGraph.id,
            kind: "OwnedNode",
            id,
            props: { text: "belongs to this call" },
          });
          observedEffect = operation.hasEffect;
          siblingEffect = sibling?.hasEffect;
          second.failWriteCall(operation, bodyFailure);
        } finally {
          second.exitCall(operation);
          if (sibling !== undefined) first.exitCall(sibling);
        }
        assertCommitNotDoomed(session.native);
      })
      .then(
        () => "committed",
        (error: unknown) => {
          expect(error).toMatchObject({
            code: "TRANSACTION_DOOMED",
            cause: bodyFailure,
          });
          return "rolled back";
        },
      );
    const persisted = await backend.getNode(ownershipGraph.id, "OwnedNode", id);
    await backend.close();
    expect({
      observedEffect,
      siblingEffect,
      outcome,
      rowPresent: persisted !== undefined,
    }).toEqual({
      observedEffect: true,
      siblingEffect: overlap ? false : undefined,
      outcome: "rolled back",
      rowPresent: false,
    });
  },
);

function member(): boolean {
  return true;
}

function executeStatement(): Promise<void> {
  return Promise.resolve();
}

function replacement(): Promise<void> {
  return Promise.resolve();
}

function wrappedWork(): string {
  return "wrapped";
}

function userFunction(): string {
  return "user";
}

function trustedRaw(): string {
  return "trusted";
}

function untrustedRaw(): string {
  return "untrusted";
}

function replacementRaw(): string {
  return "replacement";
}

function executeAtomicRows<TRow>(): Promise<readonly (readonly TRow[])[]> {
  return Promise.resolve([]);
}

function schemaClearFence(): Promise<never> {
  return Promise.resolve({} as never);
}

function lazyGroup() {
  return { work: member, executeStatement };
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

it("keeps the exact keys of a frozen member private across copies", async () => {
  const { first, second } = await loadTrustCopies();
  const original = Object.freeze(function readRow() {
    return true;
  });
  const ownKeys = Reflect.ownKeys(original);
  const symbol = Symbol("read");
  first.recordBundledMemberFunction("getNode", original);
  second.recordBundledMemberFunction(symbol, original);
  first.recordBundledMemberFunction("getNode", original);
  expect(Reflect.ownKeys(original)).toEqual(ownKeys);

  for (const copy of [first, second]) {
    expect(copy.isTrustedBundledMember("getNode", original)).toBe(true);
    expect(copy.isTrustedBundledMember(symbol, original)).toBe(true);
    expect(copy.isTrustedBundledMember(Symbol("read"), original)).toBe(false);
    for (const wrapped of [
      original.bind(undefined),
      new Proxy(original, {}),
      () => original(),
    ]) {
      expect(copy.isTrustedBundledMember("getNode", wrapped)).toBe(false);
      expect(copy.isTrustedBundledMember(symbol, wrapped)).toBe(false);
    }
  }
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
  const token = {};
  first.registerLazyBundledSavepointResolver(
    token,
    (candidate) => candidate === owner,
    bundledControl,
  );
  expect(second.resolveBundledBaseForSession(owner)).toBe(owner);
  expect(second.resolveBundledExecuteStatementForOwner(owner)).toBe(
    executeStatement,
  );
  await import("../src/backend/lazy-backend");
});

it("keeps one lazy savepoint resolver across module copies", async () => {
  await import("../src/backend/lazy-backend");
  const { nativeTransactionRegistry } =
    await import("../src/backend/native-transaction-registry");
  const firstToken =
    nativeTransactionRegistry.lazySavepointResolvers.moduleToken;
  vi.resetModules();
  await import("../src/backend/lazy-backend");
  expect(nativeTransactionRegistry.lazySavepointResolvers.moduleToken).not.toBe(
    firstToken,
  );
  expect(
    nativeTransactionRegistry.lazySavepointResolvers.current,
  ).toBeDefined();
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

async function loadHandleCopies() {
  const first = await import("../src/backend/native-transaction-handle");
  vi.resetModules();
  const second = await import("../src/backend/native-transaction-handle");
  return { first, second };
}

it("shares bundled transaction backend evidence across module copies", async () => {
  const { first, second } = await loadHandleCopies();
  const backend = {};
  first.registerBundledTransactionBackend(backend, { skipSnapshot: true });
  expect(second.isBundledTransactionBackend(backend)).toBe(true);
});

it("shares proven zero-row rejection evidence across module copies", async () => {
  const { first, second } = await loadHandleCopies();
  const error = new Error("zero rows");
  first.markProvenZeroRowRejection(error);
  expect(second.isProvenZeroRowRejectionError(error)).toBe(true);
});

it("shares savepoint recovery evidence across module copies", async () => {
  const { first, second } = await loadHandleCopies();
  const error = new Error("recovered");
  first.markSavepointRecoveredError(error);
  expect(second.isSavepointRecoveredError(error)).toBe(true);
});

it("shares observed interval probes across module copies", async () => {
  const { first, second } = await loadHandleCopies();
  const backend = {};
  const connection = {};
  let open = true;
  first.recordNativeTransactionHandle(backend, {
    kind: "connection",
    handle: {},
    connection,
    detected: true,
    isTransactionOpen: () => open,
  });
  expect(second.isNativeTransactionEndedByEngine(backend)).toBe(false);
  open = false;
  expect(second.isNativeTransactionEndedByEngine(backend)).toBe(true);
});

it("does not trust copied, inherited or proxied fast command ports", async () => {
  const { first, second } = await loadTrustCopies();
  const port = first.markFastBundledCommandPort({ execute: executeStatement });
  for (const check of [first, second]) {
    expect(check.isFastBundledCommandPort(new Proxy(port, {}))).toBe(false);
    expect(check.isFastBundledCommandPort(Object.create(port) as object)).toBe(
      false,
    );
    expect(check.isTrustedBundledCommandPort(new Proxy(port, {}))).toBe(false);
    expect(
      check.isTrustedBundledCommandPort(Object.create(port) as object),
    ).toBe(false);
  }
});

it("does not trust decorated bundled member overrides across module copies", async () => {
  const { first, second } = await loadTrustCopies();
  const { decorateBackend } = await import("../src/backend/derive-backend");
  const root = createTestBackend();
  first.recordBundledMemberFunction("close", root.close);
  const decorated = decorateBackend(root, { close: replacement });
  for (const check of [first, second]) {
    expect(check.isTrustedBundledMember("close", root.close)).toBe(true);
    expect(check.isTrustedBundledMember("close", decorated.close)).toBe(false);
  }
});

it("shares first-party factory evidence across module copies", async () => {
  const first = await import("../src/backend/capabilities/write-fence");
  vi.resetModules();
  const second = await import("../src/backend/capabilities/write-fence");
  const backend = {};
  first.markFirstPartyFactory(backend);
  expect(second.isFirstPartyFactory(backend)).toBe(true);
});

it("shares root autocommit evidence across module copies", async () => {
  const first =
    await import("../src/backend/capabilities/autocommit-single-statement");
  vi.resetModules();
  const second =
    await import("../src/backend/capabilities/autocommit-single-statement");
  const backend = createTestBackend();
  first.markBundledRootAutocommitEligible(backend);
  expect(second.isBundledRootAutocommitEligible(backend)).toBe(true);
});

it("shares schema-fenced insert evidence across module copies", async () => {
  const first =
    await import("../src/backend/capabilities/schema-fenced-insert");
  vi.resetModules();
  const second =
    await import("../src/backend/capabilities/schema-fenced-insert");
  const backend = {};
  first.markSchemaFencedInsertEligibleUnderFence(backend, {
    kind: "lock",
    drain: "none",
    sql: {
      acquireKeyed: () => ({ sql: "", params: [] }),
      acquireKeyedWithIsolation: () => ({ sql: "", params: [] }),
      acquireDecisionFence: () => ({ sql: "", params: [] }),
    },
  } as never);
  expect(second.isSchemaFencedInsertEligible(backend)).toBe(true);
});

it("shares atomic SQL registration across module copies", async () => {
  const first = await import("../src/backend/capabilities/atomic-sql-program");
  vi.resetModules();
  const second = await import("../src/backend/capabilities/atomic-sql-program");
  const backend = createTestBackend();
  first.registerBundledAtomicSqlProgram(backend, executeAtomicRows);
  expect(second.resolveRegisteredAtomicSqlBatchExecutor(backend)).toBe(
    executeAtomicRows,
  );
});

it("shares atomic mutation registration across module copies", async () => {
  const first =
    await import("../src/backend/capabilities/atomic-mutation-program");
  vi.resetModules();
  const second =
    await import("../src/backend/capabilities/atomic-mutation-program");
  const backend = createTestBackend();
  first.registerBundledAtomicMutationPrograms(backend, {
    deleteEdges: () =>
      Promise.resolve({ affectedCount: 0, schemaFenceMatched: true }),
  });
  expect(second.resolveAtomicMutationPrograms(backend)?.deleteEdges).toBeTypeOf(
    "function",
  );
});

it("shares schema-clear fences across module copies", async () => {
  const first = await import("../src/backend/schema-clear-fence");
  vi.resetModules();
  const second = await import("../src/backend/schema-clear-fence");
  const backend = {};
  first.registerSchemaClearFence(backend, schemaClearFence);
  expect(second.resolveSchemaClearFence(backend)).toBe(schemaClearFence);
});

it("keeps shared granting stores off enumerable registry properties", async () => {
  const { nativeTransactionRegistry } =
    await import("../src/backend/native-transaction-registry");
  expect(Object.isFrozen(nativeTransactionRegistry)).toBe(true);
  expect(Object.keys(nativeTransactionRegistry)).toEqual(["layout"]);
  expect(
    Object.getOwnPropertyDescriptor(
      nativeTransactionRegistry,
      "fastBundledCommandPortBrand",
    )?.enumerable,
  ).toBe(false);
  for (const key of [
    "gateViews",
    "gateOwnerKey",
    "lazyStateKey",
    "lazyTargets",
    "lazyFrozenBundled",
    "lazyFrozenMutated",
    "lazyCapturedExecuteStatements",
  ]) {
    expect(
      Object.getOwnPropertyDescriptor(nativeTransactionRegistry, key)
        ?.enumerable,
    ).toBe(false);
  }
});

it("shares lazy identity and dispatches through the target's attached gate across copies", async () => {
  const first = await import("../src/backend/lazy-backend");
  const factory = first.createLazyBackendFactory([
    {
      name: "work",
      factoryOwned: true,
      build: lazyGroup,
    },
  ]);
  factory({}); // Record the factory shape; the next backend is lazy.
  const backend = factory({});
  expect(first.markLazyBackendBundled(backend)).toBe(true);
  vi.resetModules();
  const second = await import("../src/backend/lazy-backend");
  expect(second.getLazyBackendShapeToken(backend)).toBe(
    first.getLazyBackendShapeToken(backend),
  );
  expect(second.isUnmutatedBundledLazyBackend(backend)).toBe(true);
  expect(Reflect.set(backend, "work", replacement)).toBe(false);
  expect(
    Reflect.defineProperty(backend, "work", {
      configurable: true,
      value: replacement,
    }),
  ).toBe(false);
  expect(Reflect.deleteProperty(backend, "work")).toBe(false);
  expect(second.isUnmutatedBundledLazyBackend(backend)).toBe(true);
  const gateState = {};
  expect(
    second.tryAttachBundledLazyGate(
      backend,
      (existing) => existing === gateState,
      () => true,
      () => gateState,
      {
        wrapFunction: () => wrappedWork,
        wrapObject: (_state, _key, value) => value,
      },
    ),
  ).toBe("attached");
  const wrapped = Proxy.revocable(backend, {});
  const child = Object.create(backend) as object;
  for (const other of [wrapped.proxy, child]) {
    expect(second.isUnmutatedBundledLazyBackend(other)).toBe(false);
    expect(second.getAttachedLazyBackendGateState(other)).toBeUndefined();
  }
  wrapped.revoke();
  expect(second.getAttachedLazyBackendGateState(wrapped.proxy)).toBeUndefined();
  expect(first.getAttachedLazyBackendGateState(backend)).toBe(gateState);
  expect((backend as { work: () => string }).work()).toBe("wrapped");
});

it("keeps each lazy gate handler bound to its own target across copies", async () => {
  const first = await import("../src/backend/lazy-backend");
  const factory = first.createLazyBackendFactory([
    { name: "work", factoryOwned: true, build: () => ({ work: member }) },
  ]);
  factory({});
  const backendA = factory({});
  const backendB = factory({});
  expect(first.markLazyBackendBundled(backendA)).toBe(true);
  expect(first.markLazyBackendBundled(backendB)).toBe(true);
  vi.resetModules();
  const second = await import("../src/backend/lazy-backend");
  function attach(copy: typeof first, backend: object, label: string): void {
    const gateState = {};
    function wrapLabel(): string {
      return label;
    }
    expect(
      copy.tryAttachBundledLazyGate(
        backend,
        (existing) => existing === gateState,
        () => true,
        () => gateState,
        {
          wrapFunction: () => wrapLabel,
          wrapObject: (_state, _key, value) => value,
        },
      ),
    ).toBe("attached");
  }
  attach(second, backendA, "A");
  attach(first, backendB, "B");
  expect((backendA as { work: () => string }).work()).toBe("A");
  expect((backendB as { work: () => string }).work()).toBe("B");
});

it("records gate get wrappers only over previously trusted members across copies", async () => {
  const firstTrust = await import("../src/backend/bundled-member-trust");
  const trusted = wrappedWork;
  const untrusted = userFunction;
  firstTrust.recordBundledMemberFunction("work", trusted);
  vi.resetModules();
  const secondTrust = await import("../src/backend/bundled-member-trust");
  const gate = await import("../src/backend/transaction-gate");
  const raw = { work: trusted, user: untrusted };
  const gated = gate.wrapTransactionWithGate(
    raw as never,
    {} as never,
  ) as typeof raw;
  const wrapped = gated.work;
  const userWrapped = gated.user;
  expect(wrapped).not.toBe(trusted);
  expect(secondTrust.isTrustedBundledMember("work", wrapped)).toBe(true);
  expect(firstTrust.isTrustedBundledMember("work", wrapped)).toBe(true);
  expect(secondTrust.isTrustedBundledMember("user", userWrapped)).toBe(false);
});

it("records only the exact function built by deferred factory construction", async () => {
  const first = await import("../src/backend/lazy-backend");
  const firstTrust = await import("../src/backend/bundled-member-trust");
  const builtFunctions: (() => number)[] = [];
  const factory = first.createLazyBackendFactory([
    {
      name: "factory",
      factoryOwned: true,
      build: () => {
        const work = () => builtFunctions.length;
        builtFunctions.push(work);
        return { work };
      },
    },
    {
      name: "provisioning",
      build: () => ({ lineage: { user: userFunction } }),
    },
    {
      name: "user hook",
      eager: true,
      build: () => ({ hook: userFunction }),
    },
  ]);
  factory({});
  const backend = factory({});
  expect(first.markLazyBackendBundled(backend)).toBe(true);
  vi.resetModules();
  const secondTrust = await import("../src/backend/bundled-member-trust");
  const deferredWork = (backend as { work: () => number }).work;
  expect(builtFunctions).toHaveLength(2);
  expect(deferredWork).toBe(builtFunctions[1]);
  expect(firstTrust.isTrustedBundledMember("work", deferredWork)).toBe(true);
  expect(secondTrust.isTrustedBundledMember("work", deferredWork)).toBe(true);
  expect(firstTrust.isTrustedBundledMember("work", builtFunctions[0])).toBe(
    false,
  );
  expect((backend as { lineage: object }).lineage).toEqual({
    user: userFunction,
  });
  expect(firstTrust.isTrustedBundledMember("lineage.user", userFunction)).toBe(
    false,
  );
  expect(secondTrust.isTrustedBundledMember("lineage.user", userFunction)).toBe(
    false,
  );
  expect((backend as { hook: () => string }).hook).toBe(userFunction);
  expect(firstTrust.isTrustedBundledMember("hook", userFunction)).toBe(false);
  expect(secondTrust.isTrustedBundledMember("hook", userFunction)).toBe(false);
});

it("records a factory group stashed by a raw read when the normal read materializes it", async () => {
  const first = await import("../src/backend/lazy-backend");
  const firstTrust = await import("../src/backend/bundled-member-trust");
  const builtFunctions: (() => number)[] = [];
  const builtStatements: (() => Promise<void>)[] = [];
  const factory = first.createLazyBackendFactory([
    {
      name: "factory",
      factoryOwned: true,
      build: () => {
        const work = () => builtFunctions.length;
        const statement = (): Promise<void> => {
          work();
          return Promise.resolve();
        };
        builtFunctions.push(work);
        builtStatements.push(statement);
        return { work, executeStatement: statement };
      },
    },
  ]);
  factory({});
  const backend = factory({});
  expect(first.markLazyBackendBundled(backend)).toBe(true);
  const raw = first.readRawLazyMember(backend, "work");
  expect(builtFunctions).toHaveLength(2);
  expect(raw).toBe(builtFunctions[1]);
  expect(firstTrust.isTrustedBundledMember("work", raw)).toBe(false);
  expect((backend as { work: unknown }).work).toBe(raw);
  expect(firstTrust.isTrustedBundledMember("work", raw)).toBe(true);
  expect(firstTrust.isTrustedBundledMember("work", builtFunctions[0])).toBe(
    false,
  );
  expect(
    firstTrust.isTrustedBundledMember("executeStatement", builtStatements[1]),
  ).toBe(true);
  vi.resetModules();
  const secondTrust = await import("../src/backend/bundled-member-trust");
  expect(secondTrust.isTrustedBundledMember("work", raw)).toBe(true);
  expect(secondTrust.resolveBundledExecuteStatementForOwner(backend)).toBe(
    builtStatements[1],
  );
});

it("records only the exact eager factory function during normal materialization", async () => {
  const first = await import("../src/backend/lazy-backend");
  const firstTrust = await import("../src/backend/bundled-member-trust");
  const builtFunctions: (() => number)[] = [];
  const factory = first.createLazyBackendFactory([
    {
      name: "eager",
      eager: true,
      factoryOwned: true,
      build: () => {
        const work = () => builtFunctions.length;
        builtFunctions.push(work);
        return { work };
      },
    },
  ]);
  const backend = factory({});
  expect(first.markLazyBackendBundled(backend)).toBe(true);
  expect(first.readRawLazyMember(backend, "work")).toBe(builtFunctions[0]);
  expect(firstTrust.isTrustedBundledMember("work", builtFunctions[0])).toBe(
    false,
  );
  expect((backend as { work: unknown }).work).toBe(builtFunctions[0]);
  expect(firstTrust.isTrustedBundledMember("work", builtFunctions[0])).toBe(
    true,
  );
  vi.resetModules();
  const secondTrust = await import("../src/backend/bundled-member-trust");
  expect(secondTrust.isTrustedBundledMember("work", builtFunctions[0])).toBe(
    true,
  );
});

it("preserves frozen lazy identity and mutation evidence across copies", async () => {
  const first = await import("../src/backend/lazy-backend");
  const factory = first.createLazyBackendFactory([
    { name: "eager", eager: true, build: () => ({ work: member }) },
    { name: "late", factoryOwned: true, build: () => ({ executeStatement }) },
  ]);
  factory({});
  const bundled = factory({});
  expect(first.markLazyBackendBundled(bundled)).toBe(true);
  Object.preventExtensions(bundled);
  expect(Object.keys(bundled)).toContain("work");
  const mutated = factory({});
  expect(Reflect.set(mutated, "work", replacement)).toBe(true);
  Object.freeze(mutated);
  vi.resetModules();
  const second = await import("../src/backend/lazy-backend");
  expect(second.isUnmutatedBundledLazyBackend(bundled)).toBe(true);
  expect(second.isLazyBackendMutated(mutated)).toBe(true);
  expect(Reflect.set(bundled, "work", replacement)).toBe(false);
});

it("retains eager key order after lazy state is removed", async () => {
  const first = await import("../src/backend/lazy-backend");
  const factory = first.createLazyBackendFactory([
    {
      name: "eager",
      eager: true,
      build: (context: { alternate: boolean }) =>
        context.alternate ? { alternate: member } : { original: member },
    },
    { name: "late", build: () => ({ late: member }) },
  ]);
  factory({ alternate: false });
  const backend = factory({ alternate: true });
  Object.preventExtensions(backend);
  vi.resetModules();
  await import("../src/backend/lazy-backend");
  expect(Reflect.ownKeys(backend)).toEqual(["alternate", "late"]);
});

it("resolves the first copy's raw captured lazy statement after freezing", async () => {
  const first = await import("../src/backend/lazy-backend");
  const factory = first.createLazyBackendFactory([
    {
      name: "statement",
      factoryOwned: true,
      build: () => ({ executeStatement }),
    },
  ]);
  factory({});
  const backend = factory({});
  expect(first.markLazyBackendBundled(backend)).toBe(true);
  expect((backend as { executeStatement: unknown }).executeStatement).toBe(
    executeStatement,
  );
  expect(
    first.tryAttachBundledLazyGate(
      backend,
      () => false,
      () => true,
      () => ({}),
      {
        wrapFunction: () => replacement,
        wrapObject: (_state, _key, value) => value,
      },
    ),
  ).toBe("attached");
  expect((backend as { executeStatement: unknown }).executeStatement).toBe(
    replacement,
  );
  Object.preventExtensions(backend);
  vi.resetModules();
  await import("../src/backend/lazy-backend");
  const trust = await import("../src/backend/bundled-member-trust");
  expect(trust.resolveBundledExecuteStatementForOwner(backend)).toBe(
    executeStatement,
  );
});

it("records a custom gate raw wrapper only when its source is trusted", async () => {
  for (const mixed of [false, true]) {
    const firstTrust = await import("../src/backend/bundled-member-trust");
    firstTrust.recordBundledMemberFunction("executeRaw", trustedRaw);
    if (mixed) vi.resetModules();
    const trust = await import("../src/backend/bundled-member-trust");
    const gate = await import("../src/backend/transaction-gate");
    for (const [source, expected] of [
      [trustedRaw, true],
      [untrustedRaw, false],
    ] as const) {
      const gated = gate.wrapTransactionWithGate(
        { executeRaw: source } as never,
        {} as never,
      ) as { executeRaw: () => string };
      const wrapper = gated.executeRaw;
      expect(wrapper).not.toBe(source);
      expect(trust.isTrustedBundledMember("executeRaw", wrapper)).toBe(
        expected,
      );
    }
    vi.resetModules();
  }
});

it("refuses overridden raw members that reach the custom gate trap", async () => {
  for (const mixed of [false, true]) {
    const firstTrust = await import("../src/backend/bundled-member-trust");
    const { decorateBackend } = await import("../src/backend/derive-backend");
    const firstHandle =
      await import("../src/backend/native-transaction-handle");
    firstTrust.recordBundledMemberFunction("executeRaw", trustedRaw);
    const original = firstHandle.registerBundledTransactionBackend(
      { executeRaw: trustedRaw },
      { skipSnapshot: true },
    );
    const overridden = [
      decorateBackend(original, { executeRaw: replacementRaw }),
      Object.create(original, {
        executeRaw: { value: replacementRaw, enumerable: true },
      }) as typeof original,
      new Proxy(original, {
        get(target, key, receiver) {
          return key === "executeRaw" ? replacementRaw : (
              (Reflect.get(target, key, receiver) as unknown)
            );
        },
      }),
    ];
    if (mixed) vi.resetModules();
    const trust = await import("../src/backend/bundled-member-trust");
    const gate = await import("../src/backend/transaction-gate");
    for (const source of overridden) {
      const gated = gate.wrapTransactionWithGate(
        source as never,
        {} as never,
      ) as typeof original;
      const wrapper = gated.executeRaw;
      expect(wrapper).not.toBe(replacementRaw);
      expect
        .soft(trust.isTrustedBundledMember("executeRaw", wrapper))
        .toBe(false);
    }
    vi.resetModules();
  }
});

it("records a bound lazy gate wrapper only over its trusted source", async () => {
  for (const mixed of [false, true]) {
    const firstLazy = await import("../src/backend/lazy-backend");
    const firstTrust = await import("../src/backend/bundled-member-trust");
    const firstHandle =
      await import("../src/backend/native-transaction-handle");
    const { decorateBackend } = await import("../src/backend/derive-backend");
    const marked = firstHandle.registerBundledTransactionBackend(
      { work: wrappedWork },
      { skipSnapshot: true },
    );
    firstTrust.recordBundledMemberFunction("work", marked.work);
    const overridden = [
      decorateBackend(marked, { work: userFunction }),
      Object.create(marked, {
        work: { value: userFunction, enumerable: true },
      }) as typeof marked,
      new Proxy(marked, {
        get(target, key, receiver) {
          return key === "work" ? userFunction : (
              (Reflect.get(target, key, receiver) as unknown)
            );
        },
      }),
    ];
    const factory = firstLazy.createLazyBackendFactory([
      {
        name: "work",
        factoryOwned: true,
        build: () => ({ work: wrappedWork }),
      },
    ]);
    factory({});
    // The attached handler supplies each overridden value to the bound get trap.
    for (const [source, expected] of [
      [marked.work, true],
      ...overridden.map((backend) => [backend.work, false] as const),
    ] as const) {
      const backend = factory({});
      expect(firstLazy.markLazyBackendBundled(backend)).toBe(true);
      if (expected) firstTrust.recordBundledMemberFunction("work", source);
      const gateState = { raw: backend };
      expect(
        firstLazy.tryAttachBundledLazyGate(
          backend,
          (existing) => existing === gateState,
          () => true,
          () => gateState,
          {
            wrapFunction: () => source,
            wrapObject: (_state, _key, value) => value,
          },
        ),
      ).toBe("attached");
      if (mixed) vi.resetModules();
      const trust = await import("../src/backend/bundled-member-trust");
      const gate = await import("../src/backend/transaction-gate");
      const bound = gate.bindOperationGateTarget(
        backend as never,
        {} as never,
      ) as {
        work: () => string;
      };
      const wrapper = bound.work;
      expect(wrapper).not.toBe(source);
      expect.soft(trust.isTrustedBundledMember("work", wrapper)).toBe(expected);
    }
    vi.resetModules();
  }
});

it("shares factory evidence only with exact call views across copies", async () => {
  const first = await import("../src/store/operation-scope");
  const root = createTestBackend();
  await root.transaction(async (raw) => {
    const session = first.openTransactionSession(raw);
    const operation = first.enterCall(first.enterOperation(session));
    try {
      vi.resetModules();
      const { isFirstPartyFactory } =
        await import("../src/backend/capabilities/write-fence");
      const { isSchemaFencedInsertEligible } =
        await import("../src/backend/capabilities/schema-fenced-insert");
      const { gateEvidenceSource } =
        await import("../src/backend/native-transaction-registry");
      const target = operation.backend;
      expect(gateEvidenceSource(target)).toBe(raw);
      expect(isFirstPartyFactory(target)).toBe(true);
      expect(isSchemaFencedInsertEligible(target)).toBe(true);
      for (const copy of [
        new Proxy(target, {}),
        Object.create(target) as object,
      ]) {
        expect(gateEvidenceSource(copy)).toBe(copy);
        expect(isFirstPartyFactory(copy)).toBe(false);
        expect(isSchemaFencedInsertEligible(copy)).toBe(false);
      }
    } finally {
      first.exitCall(operation);
    }
  });
  await root.close();
});
