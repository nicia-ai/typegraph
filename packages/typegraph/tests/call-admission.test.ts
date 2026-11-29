/**
 * `admitCall`: the one admission decision a call on a session passes before
 * any statement, whether it enters an operation (`enterOperation`) or a read
 * call (`enterReadCall`). Both entries refuse exactly what it refuses, so the
 * two cannot drift.
 */
import { describe, expect, it } from "vitest";

import type { TransactionBackend } from "../src/backend/types";
import { TransactionCallRefusedError } from "../src/errors";
import {
  admitCall,
  closeOperationUnit,
  enterOperation,
  enterReadCall,
  exitReadCall,
  openOperationUnit,
  openTransactionSession,
} from "../src/store/operation-scope";
import { createTestBackend } from "./test-utils";

function session() {
  return openTransactionSession({} as TransactionBackend);
}

/** What `enter` throws, as its constructor name and message. */
function thrownBy(enter: () => unknown): string {
  try {
    enter();
  } catch (error) {
    return error instanceof Error ?
        `${error.name}: ${error.message}`
      : String(error);
  }
  return "admitted";
}

describe("admitCall", () => {
  it("admits a root call on the pooled root, and refuses a child there", () => {
    const backend = createTestBackend();
    const parent = enterOperation(session());
    expect(admitCall(backend, undefined)).toEqual({ root: backend });
    const refusal =
      "TypeError: A call on the root backend cannot be the child of an operation of a transaction session.";
    expect({
      admitCall: thrownBy(() => admitCall(backend, parent)),
      enterOperation: thrownBy(() => enterOperation(backend, parent)),
      enterReadCall: thrownBy(() => enterReadCall(backend, parent)),
    }).toEqual({
      admitCall: refusal,
      enterOperation: refusal,
      enterReadCall: refusal,
    });
  });

  it("refuses a child entered on another session than its parent's, through both entries", () => {
    const own = session();
    const parent = enterOperation(session());
    const refusal =
      "TypeError: A child operation must be entered on its parent's session.";
    expect({
      admitCall: thrownBy(() => admitCall(own, parent)),
      enterOperation: thrownBy(() => enterOperation(own, parent)),
      enterReadCall: thrownBy(() => enterReadCall(own, parent)),
    }).toEqual({
      admitCall: refusal,
      enterOperation: refusal,
      enterReadCall: refusal,
    });
  });

  it("refuses a call of another root while a unit is open, and admits the unit's own child, through both entries", () => {
    const shared = session();
    const holder = enterOperation(shared);
    openOperationUnit(holder);
    try {
      const refusal = `TransactionCallRefusedError: ${new TransactionCallRefusedError("savepoint-open").message}`;
      expect({
        admitCall: thrownBy(() => admitCall(shared, undefined)),
        enterOperation: thrownBy(() => enterOperation(shared)),
        enterReadCall: thrownBy(() => enterReadCall(shared)),
      }).toEqual({
        admitCall: refusal,
        enterOperation: refusal,
        enterReadCall: refusal,
      });
      expect(admitCall(shared, holder)).toEqual({ session: shared });
      expect(thrownBy(() => enterOperation(shared, holder))).toBe("admitted");
      expect(thrownBy(() => enterReadCall(shared, holder))).toBe("admitted");
      exitReadCall(shared, holder);
    } finally {
      closeOperationUnit(holder);
    }
  });
});
