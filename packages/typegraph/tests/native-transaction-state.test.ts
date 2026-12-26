/**
 * The native transaction a binding runs on, as the engine records it once per
 * bind and the Store resolves it, and the state every session of one native
 * transaction shares (`session.native`).
 *
 * The cross-backend shape (an opener, two plain adoptions and a history
 * adoption of one native transaction, on every lane) is in
 * `backends/integration/native-transaction-handle-probes.ts`.
 */
import { describe, expect, it } from "vitest";

import { deriveBackend } from "../src/backend/derive-backend";
import {
  type ConnectionTransactionProbe,
  createNativeTransactionToken,
  publishConnectionNativeTransaction,
  recordEngineSavepoint,
  recordNativeTransactionHandle,
  recordOpenedNativeTransaction,
  resolveBoundTransactionHandle,
  resolveNativeTransactionHandle,
  resolveNativeTransactionOfHandle,
  withWitnessedTransaction,
} from "../src/backend/native-transaction-handle";
import { resolveNativeTransactionState } from "../src/store/native-transaction-state";
import {
  openTransactionSession,
  type StoreTransactionBackend,
} from "../src/store/operation-scope";
import { createTestBackend } from "./test-utils";

/**
 * A connection whose driver reports its transaction state through `open`, as
 * better-sqlite3's `inTransaction` does.
 */
function probedConnection(): ConnectionTransactionProbe &
  Readonly<{ state: { open: boolean } }> {
  const state = { open: true };
  return {
    connection: { connection: true },
    isTransactionOpen: () => state.open,
    state,
  };
}

/** A span body that settles when the test says so. */
function heldSpan(): Readonly<{
  run: () => Promise<void>;
  end: () => void;
}> {
  const ends: (() => void)[] = [];
  return {
    run: () =>
      new Promise<void>((resolve) => {
        ends.push(resolve);
      }),
    end: () => {
      for (const end of ends) end();
    },
  };
}

/** A stand-in for a bound engine transaction backend. */
function boundBackend(): object {
  return { bound: true };
}

/** A backend bound on the connection-level handle of `connection`. */
function bindOnConnection(connection: object): object {
  const bound = boundBackend();
  recordNativeTransactionHandle(bound, {
    kind: "connection",
    handle: connection,
    connection,
    detected: true,
  });
  return bound;
}

describe("native transaction record", () => {
  it("proves a server handle only for its witnessed callback, across bindings and derivations", async () => {
    const handle = { begin: 1 };
    const descriptor = { kind: "transaction", handle } as const;
    const first = boundBackend();
    const second = boundBackend();
    const derived = deriveBackend(deriveBackend(first, {}), {});
    expect(resolveNativeTransactionOfHandle(descriptor)).toBeUndefined();
    await withWitnessedTransaction(handle, () => {
      recordNativeTransactionHandle(first, descriptor);
      recordNativeTransactionHandle(second, descriptor);
      expect(resolveNativeTransactionHandle(first)).toBe(handle);
      expect(resolveNativeTransactionHandle(second)).toBe(handle);
      expect(resolveNativeTransactionHandle(derived)).toBe(handle);
      const state = resolveNativeTransactionState(first);
      expect(resolveNativeTransactionState(second)).toBe(state);
      expect(resolveNativeTransactionState(derived)).toBe(state);
      return Promise.resolve();
    });
    expect(resolveNativeTransactionOfHandle(descriptor)).toBeUndefined();
    expect(resolveNativeTransactionHandle(derived)).toBeUndefined();
    expect(resolveBoundTransactionHandle(derived)).toBe(handle);
  });

  it("records two transaction objects that pin one driver transaction handle as that handle (proof 2)", () => {
    const pinned = { driverTransaction: 1 };
    const transaction = { begin: 1 };
    const callerSavepoint = { savepoint: 1 };
    const onTransaction = boundBackend();
    const onSavepoint = boundBackend();
    recordNativeTransactionHandle(onTransaction, {
      kind: "pinned",
      probe: "engine",
      handle: transaction,
      pinned,
      isOpen: () => true,
    });
    recordNativeTransactionHandle(onSavepoint, {
      kind: "pinned",
      probe: "engine",
      handle: callerSavepoint,
      pinned,
      isOpen: () => true,
    });
    expect(resolveNativeTransactionHandle(onTransaction)).toBe(pinned);
    expect(resolveNativeTransactionHandle(onSavepoint)).toBe(pinned);
  });

  it("never resolves a pinned driver handle again once it reported its transaction closed", () => {
    const pinned = { driverTransaction: 1 };
    const state = { open: true };
    const bind = (): object => {
      const bound = boundBackend();
      recordNativeTransactionHandle(bound, {
        kind: "pinned",
        probe: "engine",
        handle: { begin: 1 },
        pinned,
        isOpen: () => state.open,
      });
      return bound;
    };
    const before = bind();
    expect(resolveNativeTransactionHandle(before)).toBe(pinned);
    state.open = false;
    expect(resolveNativeTransactionHandle(before)).toBeUndefined();
    expect(resolveNativeTransactionHandle(bind())).toBeUndefined();
    state.open = true;
    expect(resolveNativeTransactionHandle(bind())).toBeUndefined();
  });

  it("records nothing for a backend no engine bound", () => {
    expect(resolveNativeTransactionHandle(boundBackend())).toBeUndefined();
  });

  it("records nothing for a connection the engine holds no transaction open on", () => {
    expect(
      resolveNativeTransactionHandle(bindOnConnection({ connection: true })),
    ).toBeUndefined();
  });
});

describe("native transaction record of a connection token (proof 4)", () => {
  it("identifies each engine transaction on a connection by a token of its own while it is open, and by nothing once it has ended", async () => {
    const probe = probedConnection();
    const firstToken = createNativeTransactionToken(probe);
    const inFirst = await publishConnectionNativeTransaction(firstToken, () => {
      const one = bindOnConnection(probe.connection);
      const two = bindOnConnection(probe.connection);
      expect(resolveNativeTransactionHandle(one)).toBe(firstToken);
      expect(resolveNativeTransactionHandle(two)).toBe(firstToken);
      return Promise.resolve(one);
    });
    const secondToken = createNativeTransactionToken(probe);
    await publishConnectionNativeTransaction(secondToken, () => {
      const bound = bindOnConnection(probe.connection);
      expect(resolveNativeTransactionHandle(bound)).toBe(secondToken);
      // A binding of the first transaction, resolved during the second.
      expect(resolveNativeTransactionHandle(inFirst)).toBeUndefined();
      return Promise.resolve();
    });
    expect(
      resolveNativeTransactionHandle(bindOnConnection(probe.connection)),
    ).toBeUndefined();
  });

  it("never honours a token again once the driver reported its transaction closed, even after the connection opens another", async () => {
    const probe = probedConnection();
    const token = createNativeTransactionToken(probe);
    const opener = boundBackend();
    recordOpenedNativeTransaction(opener, token);
    await publishConnectionNativeTransaction(token, () => {
      expect(resolveNativeTransactionHandle(opener)).toBe(token);
      // An implicit rollback ends the transaction inside the span.
      probe.state.open = false;
      expect(
        resolveNativeTransactionHandle(bindOnConnection(probe.connection)),
      ).toBeUndefined();
      // The caller opens a transaction of its own on the connection.
      probe.state.open = true;
      expect(
        resolveNativeTransactionHandle(bindOnConnection(probe.connection)),
      ).toBeUndefined();
      expect(resolveNativeTransactionHandle(opener)).toBeUndefined();
      return Promise.resolve();
    });
  });

  it("ends a token when a later engine transaction is published on its connection, whatever order the spans end in", async () => {
    const probe = probedConnection();
    const outerSpan = heldSpan();
    const outerToken = createNativeTransactionToken(probe);
    const opener = boundBackend();
    recordOpenedNativeTransaction(opener, outerToken);
    const outer = publishConnectionNativeTransaction(outerToken, outerSpan.run);
    expect(resolveNativeTransactionHandle(opener)).toBe(outerToken);
    // A later BEGIN succeeded on the connection: the outer transaction ended.
    const innerSpan = heldSpan();
    const innerToken = createNativeTransactionToken(probe);
    const inner = publishConnectionNativeTransaction(innerToken, innerSpan.run);
    expect(resolveNativeTransactionHandle(opener)).toBeUndefined();
    outerSpan.end();
    await outer;
    expect(
      resolveNativeTransactionHandle(bindOnConnection(probe.connection)),
    ).toBe(innerToken);
    innerSpan.end();
    await inner;
    expect(
      resolveNativeTransactionHandle(bindOnConnection(probe.connection)),
    ).toBeUndefined();
    // The inner span ending never reinstates the outer token.
    expect(resolveNativeTransactionHandle(opener)).toBeUndefined();
  });

  it("never honours a token through the connection when the driver reports no transaction state; the opener's own bind keeps it until its span ends", async () => {
    const connection = { connection: true };
    const token = createNativeTransactionToken(undefined);
    const opener = boundBackend();
    recordOpenedNativeTransaction(opener, token);
    await publishConnectionNativeTransaction(token, () => {
      expect(resolveNativeTransactionHandle(opener)).toBe(token);
      expect(
        resolveNativeTransactionHandle(bindOnConnection(connection)),
      ).toBeUndefined();
      return Promise.resolve();
    });
    expect(resolveNativeTransactionHandle(opener)).toBeUndefined();
  });
});

describe("native transaction record of a nested handle", () => {
  it("binds nested witnessed savepoints to their enclosing transaction only while each is open", async () => {
    const outer = { kind: "transaction", handle: { begin: 1 } } as const;
    const middle = { kind: "transaction", handle: { savepoint: 1 } } as const;
    const inner = { kind: "transaction", handle: { savepoint: 2 } } as const;
    const bound = boundBackend();
    await withWitnessedTransaction(outer.handle, async () => {
      recordEngineSavepoint(middle.handle, outer);
      expect(resolveNativeTransactionOfHandle(middle)).toBeUndefined();
      await withWitnessedTransaction(middle.handle, async () => {
        expect(resolveNativeTransactionOfHandle(middle)).toBe(outer.handle);
        recordEngineSavepoint(inner.handle, middle);
        await withWitnessedTransaction(inner.handle, () => {
          recordNativeTransactionHandle(bound, inner);
          expect(resolveNativeTransactionHandle(bound)).toBe(outer.handle);
          return Promise.resolve();
        });
        expect(resolveNativeTransactionOfHandle(inner)).toBeUndefined();
        expect(resolveNativeTransactionHandle(bound)).toBeUndefined();
        expect(resolveBoundTransactionHandle(bound)).toBe(inner.handle);
        expect(resolveNativeTransactionOfHandle(middle)).toBe(outer.handle);
      });
      expect(resolveNativeTransactionOfHandle(middle)).toBeUndefined();
      expect(resolveNativeTransactionOfHandle(outer)).toBe(outer.handle);
    });
  });

  it("cannot bind a server savepoint the engine never witnessed", () => {
    const bound = boundBackend();
    recordNativeTransactionHandle(bound, { kind: "transaction", handle: {} });
    expect(resolveNativeTransactionHandle(bound)).toBeUndefined();
  });

  it("records a transaction object on a connection the engine has published a live transaction on as that transaction, and nothing outside the span", async () => {
    const probe = probedConnection();
    const savepoint = { savepoint: 1 };
    const token = createNativeTransactionToken(probe);
    const bindSavepoint = (): object => {
      const bound = boundBackend();
      recordNativeTransactionHandle(bound, {
        kind: "connection",
        handle: savepoint,
        connection: probe.connection,
        detected: true,
      });
      return bound;
    };
    await publishConnectionNativeTransaction(token, () => {
      expect(resolveNativeTransactionHandle(bindSavepoint())).toBe(token);
      return Promise.resolve();
    });
    expect(resolveNativeTransactionHandle(bindSavepoint())).toBeUndefined();
  });
});

describe("native transaction state", () => {
  // The scope savepoint-local state had when it was keyed by the binding's
  // derivation root: one binding's sessions share it, no two bindings do.
  it("is the binding's state when the engine recorded nothing: shared by its sessions and derivations, by no other binding", () => {
    const unrecorded = boundBackend();
    const state = resolveNativeTransactionState(unrecorded);
    expect(resolveNativeTransactionState(unrecorded)).toBe(state);
    expect(resolveNativeTransactionState(deriveBackend(unrecorded, {}))).toBe(
      state,
    );
    expect(resolveNativeTransactionState(boundBackend())).not.toBe(state);
  });

  it("is shared by the sessions of one engine transaction, and by no session of another", async () => {
    const backend = createTestBackend();
    const states = await backend.transactionWithNative((target) => {
      const first = openTransactionSession(target);
      const second = openTransactionSession(deriveBackend(target, {}));
      expect(second.native).toBe(first.native);
      return Promise.resolve(first.native);
    });
    const next = await backend.transactionWithNative((target) =>
      Promise.resolve(openTransactionSession(target).native),
    );
    expect(next).not.toBe(states);
  });

  it("gives the sessions over a hand-written transaction backend the state of that binding, never another binding's", async () => {
    const backend = createTestBackend();
    await backend.transactionWithNative((target) => {
      // A transaction a custom backend built itself: a new object naming
      // only the members a session needs, not derived from the engine's
      // bound backend through `deriveBackend`. Nothing links it to the
      // engine's record, so the Store has no evidence it shares a native
      // transaction with any other binding: its own sessions share the
      // state of the binding.
      const handWritten: StoreTransactionBackend = {
        dialect: target.dialect,
        capabilities: target.capabilities,
      };
      const otherHandWritten: StoreTransactionBackend = {
        dialect: target.dialect,
        capabilities: target.capabilities,
      };
      const first = openTransactionSession(handWritten);
      const second = openTransactionSession(handWritten);
      expect(first.native).toBe(second.native);
      expect(first.native).not.toBe(
        openTransactionSession(otherHandWritten).native,
      );
      expect(first.native).not.toBe(openTransactionSession(target).native);
      return Promise.resolve();
    });
  });
});

/**
 * A bind on `handle`, over `connection` (detected on the handle's client
 * unless `detected` says otherwise), whose driver reports `open`.
 */
function bindOnOpenHandle(
  handle: object,
  connection: object,
  state: Readonly<{ open: boolean }>,
  detected = true,
): object {
  const bound = boundBackend();
  recordNativeTransactionHandle(bound, {
    kind: "connection",
    handle,
    connection,
    detected,
    isTransactionOpen: () => state.open,
  });
  return bound;
}

describe("native transaction record of an open detected connection (proof 5)", () => {
  it("keeps one observed generation across repeated binds until an idle observation", () => {
    const connection = { connection: true };
    const handle = { drizzle: true };
    const state = { open: true };
    const first = bindOnOpenHandle(handle, connection, state);
    const second = bindOnOpenHandle(handle, connection, state);
    const firstGeneration = resolveNativeTransactionHandle(first);
    expect(firstGeneration).toBeDefined();
    expect(firstGeneration).not.toBe(connection);
    expect(resolveNativeTransactionHandle(second)).toBe(firstGeneration);

    state.open = false;
    expect(
      resolveNativeTransactionHandle(
        bindOnOpenHandle(handle, connection, state),
      ),
    ).toBeUndefined();
    state.open = true;
    const next = bindOnOpenHandle(handle, connection, state);
    expect(resolveNativeTransactionHandle(next)).toBeDefined();
    expect(resolveNativeTransactionHandle(next)).not.toBe(firstGeneration);
    expect(resolveNativeTransactionHandle(first)).toBeUndefined();
    expect(resolveNativeTransactionHandle(second)).toBeUndefined();
  });

  it("shares an observed generation between wrappers and isolates distinct connections", () => {
    const connection = { connection: 1 };
    const otherConnection = { connection: 2 };
    const state = { open: true };
    const onOne = resolveNativeTransactionHandle(
      bindOnOpenHandle({ drizzle: 1 }, connection, state),
    );
    const onOther = resolveNativeTransactionHandle(
      bindOnOpenHandle({ drizzle: 2 }, connection, state),
    );
    const onOtherConnection = resolveNativeTransactionHandle(
      bindOnOpenHandle({ drizzle: 3 }, otherConnection, state),
    );
    expect(onOne).toBeDefined();
    expect(onOtherConnection).toBeDefined();
    expect(onOne).not.toBe(connection);
    expect(onOtherConnection).not.toBe(otherConnection);
    expect(onOne).toBe(onOther);
    expect(onOne).not.toBe(onOtherConnection);
  });

  it("records nothing for a bind on an open connection a backend only declared", () => {
    const connection = { connection: true };
    expect(
      resolveNativeTransactionHandle(
        bindOnOpenHandle({ drizzle: true }, connection, { open: true }, false),
      ),
    ).toBeUndefined();
  });

  it("records nothing for a bind on a handle whose connection has no transaction open", () => {
    const connection = { connection: true };
    expect(
      resolveNativeTransactionHandle(
        bindOnOpenHandle({ drizzle: true }, connection, { open: false }),
      ),
    ).toBeUndefined();
  });

  it("prefers a live engine token published on the connection to the handle", async () => {
    const probe = probedConnection();
    const token = createNativeTransactionToken(probe);
    const handle = { drizzle: true };
    await publishConnectionNativeTransaction(token, () => {
      const bound = bindOnOpenHandle(handle, probe.connection, { open: true });
      expect(resolveNativeTransactionHandle(bound)).toBe(token);
      return Promise.resolve();
    });
  });
});
