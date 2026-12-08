import { typeGraphGlobalSymbol } from "../utils/global-symbol";

const NO_CHANGE_RECEIPT = typeGraphGlobalSymbol("no-change-receipt-v1");

/**
 * Every branch on which a bundled adapter proves a member call left each
 * table byte-identical. One entry per mint site; the cross-backend proof for
 * each lives in `tests/backends/integration/no-change-receipts.ts`, and
 * `tests/no-change-receipt-ratchet.test.ts` keeps this list equal to the
 * branches the source mints.
 *
 * - `insert-unique.foreign-holder`: a different live owner holds the key, so
 *   the upsert's conflict arm rewrote that row's own values.
 * - `insert-unique-batch.foreign-holder`: the first statement's every entry is
 *   held by a different live owner, so nothing was inserted or rewritten.
 * - `edge-claim.refused`: every claim of the call was refused, by a live
 *   incumbent edge before any statement wrote or by a foreign holder whose
 *   row the lock statement rewrote with its own values.
 * - `edge-claim-guarded.refused`: the single-claim counterpart.
 * - `node-claim-fused.conflict`: the fused node create read every claim
 *   refusal before any data-modifying CTE wrote.
 * - `command.unsupported`: the port answered before running any statement.
 * - `command.rejected`: the create's insert selected no row (dead endpoint,
 *   stale fence, occupied axis or identity, taken edge id).
 * - `node-insert-if-absent.occupied`: `ON CONFLICT DO NOTHING` returned no row.
 * - `node-insert-schema-fence.refused`: the fence predicate selected no row.
 * - `node-insert.duplicate-key`: the engine refused the statement atomically.
 * - `edge-insert.duplicate-key`: the edge counterpart.
 * - `node-update.no-row`: the one `UPDATE` matched no row.
 * - `edge-update.no-row`: the edge counterpart.
 */
export const NO_CHANGE_BRANCHES = [
  "insert-unique.foreign-holder",
  "insert-unique-batch.foreign-holder",
  "edge-claim.refused",
  "edge-claim-guarded.refused",
  "node-claim-fused.conflict",
  "command.unsupported",
  "command.rejected",
  "node-insert-if-absent.occupied",
  "node-insert-schema-fence.refused",
  "node-insert.duplicate-key",
  "edge-insert.duplicate-key",
  "node-update.no-row",
  "edge-update.no-row",
] as const;

export type NoChangeBranch = (typeof NO_CHANGE_BRANCHES)[number];

/**
 * How much of the submission the receipt covers. A multi-statement member can
 * have written earlier chunks before the refused one: `failed-chunk` proves
 * only the refused statement left nothing.
 */
type NoChangeScope = "whole-submission" | "failed-chunk";

export type NoChangeReceipt = Readonly<{
  branch: NoChangeBranch;
  scope: NoChangeScope;
}>;

/** The native member call a receipt is bound to. */
export type NativeAttempt = Readonly<{
  member: object;
  params: readonly object[];
}>;

// The adapter which mints a receipt also owns its admission wrappers.
// A custom replacement has no entry, even when it forwards to a bundled member.
// Each entry names the wrapper's own delegate. The chain is walked when a
// receipt is claimed, not folded when a wrapper registers: the gateway
// registers its wrapper lazily, at the first call, after a wrapper above it
// may already have registered over it.
const admittedMembers = new WeakMap<object, object>();
const admittedOverrides = new WeakSet<object>();

/** An override that makes exactly one `next` call with the arguments it was given and touches nothing when that call changed nothing. */
export function markAdmittedOverride(override: object): void {
  admittedOverrides.add(override);
}

export function isAdmittedOverride(override: object): boolean {
  return admittedOverrides.has(override);
}

/**
 * Records the single call a first-party wrapper makes to `delegate`, with the
 * arguments it was handed, writing nothing else when that call changes
 * nothing.
 */
export function registerAdmittedMember(
  wrapper: object,
  delegate: object,
): void {
  admittedMembers.set(wrapper, delegate);
}

/** Whether `member` is `native` or a chain of wrappers admitted down to it. */
function admitsNativeMember(member: object, native: object): boolean {
  for (
    let current: object | undefined = member;
    current !== undefined;
    current = admittedMembers.get(current)
  ) {
    if (current === native) return true;
  }
  return false;
}

type ReceiptFunction = (
  subject: object,
  submitted: readonly object[],
  member: object,
) => NoChangeReceipt | undefined;

/**
 * Attaches evidence that `attempt` left no row changed, to the error the member
 * throws or the result it returns. A member which returns no object carries it
 * on its single argument. The receipt is one-shot and only the native member,
 * or a wrapper the adapter registered for it, can consume it.
 */
export function mintNoChangeReceipt(
  mint: Readonly<{
    subject: object;
    branch: NoChangeBranch;
    attempt: NativeAttempt;
  }>,
): void {
  const { subject, branch, attempt } = mint;
  if (!Object.isExtensible(subject)) return;
  let consumed = false;
  const receipt: ReceiptFunction = (claimed, submitted, member) => {
    if (claimed !== subject || consumed) return;
    if (!admitsNativeMember(member, attempt.member)) return;
    consumed = true;
    const writes = new Set(submitted);
    if (attempt.params.length === 0 || writes.size !== submitted.length) return;
    for (const params of attempt.params) {
      if (!writes.delete(params)) return;
    }
    return {
      branch,
      scope: writes.size === 0 ? "whole-submission" : "failed-chunk",
    };
  };
  Object.defineProperty(subject, NO_CHANGE_RECEIPT, {
    value: receipt,
    configurable: true,
  });
}

/**
 * Consumes the adapter's receipt for the same member and submitted arguments.
 * A decorator may make more than one native call before it settles.
 * The versioned receipt travels on the original subject across package copies.
 */
export function takeNoChangeReceipt(
  subject: unknown,
  submitted: readonly object[],
  member: object,
): NoChangeReceipt | undefined {
  if (!(typeof subject === "object" && subject !== null)) return undefined;
  try {
    const receipt: unknown = Object.getOwnPropertyDescriptor(
      subject,
      NO_CHANGE_RECEIPT,
    )?.value;
    if (!isReceiptFunction(receipt)) return undefined;
    return asReceipt(receipt(subject, submitted, member));
  } catch {
    // The adapter threw an unknown value. Failed inspection cannot establish
    // a no-change outcome or replace the original write failure.
    return undefined;
  }
}

function isReceiptFunction(value: unknown): value is ReceiptFunction {
  return typeof value === "function";
}

function asReceipt(value: unknown): NoChangeReceipt | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { branch, scope } = value as Partial<NoChangeReceipt>;
  const knownBranch = NO_CHANGE_BRANCHES.find((known) => known === branch);
  if (
    knownBranch === undefined ||
    (scope !== "whole-submission" && scope !== "failed-chunk")
  )
    return undefined;
  return { branch: knownBranch, scope };
}
