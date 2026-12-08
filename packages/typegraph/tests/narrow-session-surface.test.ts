import { describe, expect, it } from "vitest";

import { deriveBackend } from "../src/backend/derive-backend";
import { gatewaySessionBackend } from "../src/backend/transaction-gateway";
import type { TransactionBackend } from "../src/backend/types";
import { CompilerInvariantError } from "../src/errors";
import {
  enterOperation,
  enterReadCall,
  exitReadCall,
  narrowSessionSurface,
  openTransactionSession,
  operationEntrySession,
  type TransactionSession,
} from "../src/store/operation-scope";
import { createTestBackend } from "./test-utils";

/** The statement surface `session` hands out now, beneath every root call's layer. */
function sessionSurface(session: TransactionSession) {
  const read = enterReadCall(session);
  exitReadCall(read);
  return read.backend;
}

/**
 * `narrowSessionSurface`: a layer that opened a transaction with its session
 * narrows what the session's later operations hand out to a guard it built
 * over the current surface. Anything not derived from that surface would drop
 * the layers beneath it, and a guard built over one root call's write-gateway
 * layer would charge that call for every later call's statements, so both are
 * refused and the session is left as it was.
 */
describe("narrowSessionSurface", () => {
  it("hands the narrowed surface to later operations of the same session, keeping earlier operations and the undecorated holding", async () => {
    const backend = createTestBackend();
    await backend.transaction((transaction: TransactionBackend) => {
      const session = openTransactionSession(transaction, "adopted");
      const earlier = enterOperation(session);
      const guarded = deriveBackend(sessionSurface(session), {});
      expect(narrowSessionSurface(session, guarded)).toBe(session);
      const later = enterOperation(session);
      // Each root call hands out its own write-gateway layer; beneath it is
      // the surface the session dispatches to.
      expect(gatewaySessionBackend(later.backend)).toBe(guarded);
      expect(gatewaySessionBackend(later.control)).toBe(transaction);
      expect(gatewaySessionBackend(earlier.backend)).toBe(transaction);
      expect(operationEntrySession(later)).toBe(session);
      return Promise.resolve();
    });
  });

  it("refuses a surface that is not derived from the current one", async () => {
    const backend = createTestBackend();
    await backend.transaction((transaction: TransactionBackend) => {
      const session = openTransactionSession(transaction, "adopted");
      const unrelated = enterOperation(
        openTransactionSession({} as TransactionBackend, "adopted"),
      ).backend;
      expect(() => narrowSessionSurface(session, unrelated)).toThrow(
        new TypeError(
          "A session's statement surface can only be narrowed to a derivation of it.",
        ),
      );
      expect(gatewaySessionBackend(enterOperation(session).backend)).toBe(
        transaction,
      );
      return Promise.resolve();
    });
  });

  it("refuses a surface derived from one root call's write-gateway layer", async () => {
    const backend = createTestBackend();
    await backend.transaction((transaction: TransactionBackend) => {
      const session = openTransactionSession(transaction, "adopted");
      const callLayer = enterOperation(session).backend;
      const overCallLayer = deriveBackend(callLayer, {});
      for (const surface of [callLayer, overCallLayer]) {
        expect(() => narrowSessionSurface(session, surface)).toThrow(
          new CompilerInvariantError(
            "A session's statement surface cannot be narrowed to a derivation of one root call's write-gateway layer.",
          ),
        );
      }
      expect(gatewaySessionBackend(enterOperation(session).backend)).toBe(
        transaction,
      );
      return Promise.resolve();
    });
  });

  it("narrows a session opened over another session's root call layer, refusing only a call layer the narrowing adds", async () => {
    const backend = createTestBackend();
    await backend.transaction((transaction: TransactionBackend) => {
      // An evolved transaction's session holds its schema-write call's handle.
      const adoptedCall = enterOperation(
        openTransactionSession(transaction, "adopted"),
      ).backend;
      const session = openTransactionSession(adoptedCall, "adopted");
      const guarded = deriveBackend(sessionSurface(session), {});
      expect(narrowSessionSurface(session, guarded)).toBe(session);
      expect(gatewaySessionBackend(enterOperation(session).backend)).toBe(
        guarded,
      );
      const overOwnCallLayer = deriveBackend(
        enterOperation(session).backend,
        {},
      );
      expect(() => narrowSessionSurface(session, overOwnCallLayer)).toThrow(
        new CompilerInvariantError(
          "A session's statement surface cannot be narrowed to a derivation of one root call's write-gateway layer.",
        ),
      );
      return Promise.resolve();
    });
  });
});
