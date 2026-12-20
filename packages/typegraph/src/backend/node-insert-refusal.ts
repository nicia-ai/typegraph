import { typeGraphGlobalSymbol } from "../utils/global-symbol";
import { createIdentitySlot } from "../utils/identity-slot";
import type { GraphBackend, InsertNodeParams } from "./types";

const NODE_INSERT_STATEMENT_REFUSAL = typeGraphGlobalSymbol(
  "node-insert-statement-refusal-v3",
);

const INSERT_MEMBERS: ReadonlySet<PropertyKey> = new Set([
  "insertNode",
  "insertNodeNoReturn",
  "insertNodeWithSchemaFence",
  "insertNodesBatch",
  "insertNodesBatchReturning",
] satisfies (keyof GraphBackend)[]);

// The adapter which mints the statement receipt also owns its admission wrappers.
// A custom replacement has no entry, even when it forwards to a bundled member.
const admittedInsertMembers = createIdentitySlot<object>();

/** Records the single native call made by an adapter's own admission wrapper. */
export function registerAdmittedNodeInsertMember(
  key: PropertyKey,
  wrapper: object,
  delegate: object,
): void {
  if (INSERT_MEMBERS.has(key))
    admittedInsertMembers.set(
      wrapper,
      admittedInsertMembers.get(delegate) ?? delegate,
    );
}

export type NativeNodeInsertAttempt = Readonly<{
  member: object;
  params: readonly InsertNodeParams[];
}>;

type InsertStatementRefusal = "whole-submission" | "failed-chunk";

/** Evidence for the native member and statement which produced the refusal. */
export function recordNodeInsertStatementRefusal(
  error: object,
  attempt: NativeNodeInsertAttempt,
): void {
  let consumed = false;
  Object.defineProperty(error, NODE_INSERT_STATEMENT_REFUSAL, {
    value(
      refusal: object,
      submitted: readonly InsertNodeParams[],
      member: object,
    ): InsertStatementRefusal | undefined {
      if (refusal !== error || consumed) return undefined;
      if (
        member !== attempt.member &&
        admittedInsertMembers.get(member) !== attempt.member
      )
        return undefined;
      consumed = true;
      const writes = new Set(submitted);
      if (attempt.params.length === 0 || writes.size !== submitted.length)
        return undefined;
      for (const params of attempt.params) {
        if (!writes.delete(params)) return undefined;
      }
      return writes.size === 0 ? "whole-submission" : "failed-chunk";
    },
  });
}

/**
 * Consumes the adapter's statement-only refusal for the same member and submitted arguments.
 * A decorator may make more than one native call before it rejects.
 * The versioned receipt travels on the original error across package copies.
 */
export function takeNodeInsertStatementRefusal(
  error: unknown,
  submitted: readonly InsertNodeParams[],
  member: object,
): InsertStatementRefusal | undefined {
  if (!(typeof error === "object" && error !== null)) return undefined;
  try {
    const receipt: unknown = Object.getOwnPropertyDescriptor(
      error,
      NODE_INSERT_STATEMENT_REFUSAL,
    )?.value;
    if (!isReceiptFunction(receipt)) return undefined;
    const scope = receipt(error, submitted, member);
    if (scope === "whole-submission" || scope === "failed-chunk") return scope;
    return undefined;
  } catch {
    // The adapter threw an unknown value. Failed inspection cannot establish
    // a statement-only refusal or replace the original write failure.
    return undefined;
  }
}

function isReceiptFunction(
  value: unknown,
): value is (
  error: object,
  submitted: readonly InsertNodeParams[],
  member: object,
) => unknown {
  return typeof value === "function";
}
