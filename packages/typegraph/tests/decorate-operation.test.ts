/**
 * `decorateOperation`: where an operation's own work decorates its handle
 * (recorded capture's overlay over a schema-commit preflight's transaction),
 * the result is an operation of the SAME session whose statements go through
 * the decoration. A replacement handle that is not a derivation of the
 * operation's handle would be a different transaction attributed to this
 * session, so it is refused.
 */
import { describe, expect, it } from "vitest";

import { deriveBackend } from "../src/backend/derive-backend";
import { gatewaySessionBackend } from "../src/backend/transaction-gateway";
import type { TransactionBackend } from "../src/backend/types";
import { CompilerInvariantError } from "../src/errors";
import {
  decorateOperation,
  enterOperation,
  enterReadCall,
  exitReadCall,
  narrowSessionSurface,
  openTransactionSession,
  operationEntrySession,
  type TransactionSession,
} from "../src/store/operation-scope";
import { createTestBackend } from "./test-utils";

async function withOperation(
  fn: (
    operation: ReturnType<typeof enterOperation<TransactionBackend>>,
  ) => void,
): Promise<void> {
  const backend = createTestBackend();
  await backend.transaction((transaction: TransactionBackend) => {
    fn(enterOperation(openTransactionSession(transaction)));
    return Promise.resolve();
  });
}

describe("decorateOperation", () => {
  it("keeps the operation's session and sends statements through the decoration", async () => {
    await withOperation((operation) => {
      const decorated = deriveBackend(operation.backend, {});
      const result = decorateOperation(operation, decorated);
      expect(result.backend).toBe(decorated);
      expect(operationEntrySession(result)).toBe(
        operationEntrySession(operation),
      );
    });
  });

  it("refuses a handle that is not derived from the operation's own", async () => {
    await withOperation((operation) => {
      const unrelated = enterOperation(
        openTransactionSession({} as TransactionBackend),
      ).backend;
      expect(() => decorateOperation(operation, unrelated)).toThrow(
        new TypeError(
          "An operation's handle can only be replaced by a derivation of it.",
        ),
      );
      expect(() => decorateOperation(operation, operation.backend)).toThrow(
        TypeError,
      );
    });
  });
});

/** The statement surface `session` hands out now, beneath every root call's layer. */
function sessionSurface(session: TransactionSession) {
  const surface = enterReadCall(session);
  exitReadCall(session);
  return surface;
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
      const session = openTransactionSession(transaction);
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
      const session = openTransactionSession(transaction);
      const unrelated = enterOperation(
        openTransactionSession({} as TransactionBackend),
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
      const session = openTransactionSession(transaction);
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
});
