/**
 * Call admission consumes the one transaction admission decision
 * (`admission`, `transaction-decision.ts`) and adds only its sibling and
 * unit restrictions. A savepoint frame whose effect failure is pending (it
 * may only be rolled back) refuses every ordinary dispatch, so a new call
 * entered while it is pending, even one of the root that owns the frame, is
 * refused at its synchronous entry with the frame's failure as the cause,
 * before it can reach any member.
 */
import { describe, expect, it } from "vitest";

import { TransactionDoomedError } from "../src/errors";
import {
  popSavepointFrame,
  pushSavepointFrame,
  recordFrameEffectFailure,
} from "../src/store/native-transaction-state";
import {
  enterCall,
  enterOperation,
  exitCall,
  openTransactionSession,
} from "../src/store/operation-scope";
import { createTestBackend } from "./test-utils";

describe("call admission while a savepoint frame is pending", () => {
  it("refuses a new call of the owning root, and a new root call, at call entry", async () => {
    const backend = createTestBackend();
    const failure = new Error("unproved effect failure in the frame");
    await backend.transaction((raw) => {
      const session = openTransactionSession(raw);
      const root = enterCall(enterOperation(session));
      const frame = pushSavepointFrame(session.native);
      try {
        expect(recordFrameEffectFailure(session.native, failure)).toBe(true);
        let child: unknown;
        try {
          enterOperation(session, root);
          child = "admitted";
        } catch (error) {
          child = error;
        }
        expect(child).toBeInstanceOf(TransactionDoomedError);
        expect((child as TransactionDoomedError).cause).toBe(failure);
        expect(() => enterOperation(session)).toThrow(TransactionDoomedError);
      } finally {
        popSavepointFrame(session.native, frame);
        exitCall(root);
      }
      return Promise.resolve();
    });
  });
});
