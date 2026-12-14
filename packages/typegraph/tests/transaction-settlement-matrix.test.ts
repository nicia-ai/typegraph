/** One outcome decision for every transaction gate route and trust level. */
import { describe, expect, it } from "vitest";

import { markProvenZeroRowRejection } from "../src/backend/native-transaction-handle";
import { admitDispatch, settleMember } from "../src/backend/transaction-gate";
import {
  DatabaseOperationError,
  TransactionDoomedError,
  UniquenessError,
} from "../src/errors";
import {
  popSavepointFrame,
  pushSavepointFrame,
  resolveNativeTransactionState,
} from "../src/store/native-transaction-state";
import {
  enterCall,
  enterOperation,
  exitCall,
  mayContinue,
  openAttemptUnit,
  openTransactionSession,
} from "../src/store/operation-scope";
import { createTestBackend } from "./test-utils";

const ROUTES = [
  { name: "custom proxy", member: "updateNode", trusted: false },
  { name: "bundled prototype fast path", member: "updateNode", trusted: true },
  { name: "lazy wrapper", member: "updateNode", trusted: true },
  { name: "bound operation target", member: "updateNode", trusted: true },
  { name: "fast command port", member: "commands.execute", trusted: true },
  { name: "gated command port", member: "commands.execute", trusted: false },
  {
    name: "savepoint-guarded custom command",
    member: "commands.execute",
    trusted: false,
  },
  { name: "sub-object", member: "catalog.get", trusted: false },
  {
    name: "atomic program",
    member: "atomicMutationProgram.createNodes",
    trusted: false,
  },
] as const;
const OUTCOMES = [
  "proven no-change refusal",
  "unproved failure",
  "failure inside restored unit",
  "engine end mid-member",
] as const;

function provenRefusal(member: string): Error {
  if (member === "commands.execute") {
    return markProvenZeroRowRejection(
      new UniquenessError({
        constraintName: "matrix_unique",
        kind: "MatrixItem",
        fields: ["name"],
        existingId: "existing",
        newId: "candidate",
      }),
    );
  }
  return markProvenZeroRowRejection(
    new DatabaseOperationError("Update node failed: no row returned", {
      operation: "update",
      entity: "node",
      reason: "no_row_returned",
    }),
  );
}

describe("gate member settlement matrix", () => {
  it.each(["resolved", "unproved", "proven no-change"] as const)(
    "unit unavailable: %s",
    async (outcome) => {
      const root = createTestBackend();
      const failure = new Error("attempt failure");
      let continuation: boolean | undefined;
      let opened: boolean | undefined;
      const completion = await root
        .transaction((raw) => {
          const session = openTransactionSession(raw);
          const sibling = enterCall(enterOperation(session));
          const attempt = enterCall(enterOperation(session));
          const native = resolveNativeTransactionState(raw);
          try {
            opened = openAttemptUnit(attempt);
            const state = {
              raw,
              native,
              bundledSavepointOwner: undefined,
              session: undefined,
              callerSession: false,
              probePromise: undefined,
              probeDispatchQuery: undefined,
              rawAtomicSqlBatch: undefined,
              rawAtomicSqlBatchBundled: false,
              rawAtomicMutationPrograms: undefined,
              rawAtomicMutationProgramsBundled: false,
            } satisfies Parameters<typeof settleMember>[0];
            settleMember(
              state,
              "updateNode",
              "effect",
              attempt,
              outcome === "proven no-change",
              outcome === "resolved" ?
                { status: "resolved", value: undefined }
              : {
                  status: "rejected",
                  isAtomicProgram: false,
                  error:
                    outcome === "proven no-change" ?
                      provenRefusal("updateNode")
                    : failure,
                },
            );
            continuation = mayContinue(attempt);
          } finally {
            exitCall(attempt);
            exitCall(sibling);
          }
          return Promise.resolve();
        })
        .then(
          () => "committed" as const,
          (error: unknown) => error,
        );
      expect(opened).toBe(false);
      expect(continuation).toBe(outcome !== "unproved");
      expect({
        result:
          completion instanceof TransactionDoomedError ? "doomed" : completion,
        cause:
          completion instanceof TransactionDoomedError ?
            completion.cause
          : undefined,
      }).toEqual(
        outcome === "unproved" ?
          { result: "doomed", cause: failure }
        : { result: "committed", cause: undefined },
      );
    },
  );

  for (const route of ROUTES) {
    for (const outcome of OUTCOMES) {
      it(`${route.name}: ${outcome}`, async () => {
        const root = createTestBackend();
        const failure =
          outcome === "proven no-change refusal" ?
            provenRefusal(route.member)
          : new Error(`${route.name}: ${outcome}`);
        const expected =
          outcome === "failure inside restored unit" ? "unit-restored"
          : outcome === "proven no-change refusal" && route.trusted ? "usable"
          : "doomed";
        let observed: "usable" | "unit-restored" | "doomed" | undefined;
        let frameStatus: string | undefined;
        const completion = await root
          .transaction((raw) => {
            const native = resolveNativeTransactionState(raw);
            const state = {
              raw,
              native,
              bundledSavepointOwner: undefined,
              session: undefined,
              callerSession: false,
              probePromise: undefined,
              probeDispatchQuery: undefined,
              rawAtomicSqlBatch: undefined,
              rawAtomicSqlBatchBundled: false,
              rawAtomicMutationPrograms: undefined,
              rawAtomicMutationProgramsBundled: false,
            } satisfies Parameters<typeof settleMember>[0];
            if (outcome === "engine end mid-member") {
              admitDispatch(
                native,
                "effect",
                () => false,
                () => false,
                undefined,
                {
                  status: "rejected",
                  error: failure,
                },
              );
            }
            const frame =
              outcome === "failure inside restored unit" ?
                pushSavepointFrame(native)
              : undefined;
            settleMember(
              state,
              route.member,
              "effect",
              undefined,
              route.trusted,
              {
                status: "rejected",
                error: failure,
                isAtomicProgram: route.name === "atomic program",
              },
            );
            if (frame !== undefined) {
              frameStatus = frame.status;
              popSavepointFrame(native, frame);
            }
            observed =
              native.doom.failure === undefined ?
                frame === undefined ?
                  "usable"
                : "unit-restored"
              : "doomed";
            return Promise.resolve();
          })
          .then(
            () => "committed" as const,
            (error: unknown) => error,
          );
        expect(observed).toBe(expected);
        expect(frameStatus).toBe(
          outcome === "failure inside restored unit" ? "pending" : undefined,
        );
        const completionKind =
          completion instanceof TransactionDoomedError ? "doomed"
          : completion === "committed" ? "committed"
          : "other";
        expect(completionKind).toBe(
          expected === "doomed" ? "doomed" : "committed",
        );
      });
    }
  }
});
