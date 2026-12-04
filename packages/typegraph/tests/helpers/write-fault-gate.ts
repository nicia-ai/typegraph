/**
 * A backend decorator that fails the k-th call of a mutating backend member.
 *
 * The decorated backend is built with `deriveBackend` only, so it keeps the
 * source's serialized-resource audit and session declaration. It decorates the
 * root and every transaction the root opens, and it replaces each command port
 * with one whose `execute` goes through the same gate. Like every derived
 * root, it cannot take the bundled-root autocommit path: a standalone write
 * runs in a transaction the Store opens.
 *
 * A member is mutating when the backend member partition classifies it as a
 * write (`WRITE_MEMBER_KEYS`: entity rows, claim and search sidecars, bulk
 * ingestion), plus the command port and the raw-SQL members. The raw-SQL
 * members are gated because the seam cannot tell a raw read from a raw write:
 * revision, history and lock statements all travel through them.
 *
 * The gate counts only while it is armed. A fault is either `before` (the
 * member throws instead of running, as a refused statement does) or `after`
 * (the member runs, then throws, as a lost reply does).
 *
 * Each wrapper is registered as admitting its member's no-change receipts
 * (`registerAdmittedMember`): unfaulted, it makes the one call with the
 * arguments it was handed and writes nothing else, so a refusal the adapter
 * proves changed nothing is judged as it is without the gate. A faulted call
 * carries no receipt: `before` never runs the member, and `after` throws its
 * own error in place of what the member settled with.
 */
import { type GraphBackend } from "../../src";
import { deriveBackend } from "../../src/backend/derive-backend";
import { registerAdmittedMember } from "../../src/backend/no-change-receipt";
import {
  type AdapterBackend,
  type GraphCommandPort,
  type TransactionBackend,
} from "../../src/backend/types";
import { WRITE_MEMBER_KEYS } from "../../src/store/operations/write-members";

export type WriteFaultMode = "before" | "after";

type WriteFaultPlan = Readonly<{ mode: WriteFaultMode; at: number }>;

/** The raw-SQL members, any of which may carry a write. */
const RAW_SQL_MEMBERS = [
  "execute",
  "executeRaw",
  "executeStatement",
  "executeTemporaryStatement",
] as const;

/** The command port's dispatch, named as the gate records it. */
const COMMAND_PORT_MEMBER = "commands.execute";

const GATED_FUNCTION_MEMBERS: readonly string[] = [
  ...WRITE_MEMBER_KEYS.filter((member) => member !== "commands"),
  ...RAW_SQL_MEMBERS,
];

class InjectedWriteFault extends Error {
  constructor(
    readonly member: string,
    readonly ordinal: number,
    readonly mode: WriteFaultMode,
  ) {
    super(`injected ${mode} fault on mutating call #${ordinal} (${member})`);
    this.name = "InjectedWriteFault";
  }
}

export type WriteFaultGate = Readonly<{
  /** Starts counting mutating calls; `plan` fails one of them. */
  arm: (plan?: WriteFaultPlan) => void;
  disarm: () => void;
  /** The mutating members called while armed, in call order. */
  calls: () => readonly string[];
  /** Whether the armed plan's fault was raised. */
  fired: () => boolean;
}>;

type FaultGatedBackend = Readonly<{
  backend: GraphBackend;
  gate: WriteFaultGate;
}>;

type MemberFunction = (...args: readonly unknown[]) => unknown;

export function faultGatedBackend(base: GraphBackend): FaultGatedBackend {
  let armed = false;
  let plan: WriteFaultPlan | undefined;
  let fired = false;
  const calls: string[] = [];

  async function pass<T>(member: string, invoke: () => Promise<T>): Promise<T> {
    if (!armed) return invoke();
    calls.push(member);
    const ordinal = calls.length;
    const hitMode = plan?.at === ordinal ? plan.mode : undefined;
    if (hitMode === "before") {
      fired = true;
      throw new InjectedWriteFault(member, ordinal, "before");
    }
    const result = await invoke();
    if (hitMode === "after") {
      fired = true;
      throw new InjectedWriteFault(member, ordinal, "after");
    }
    return result;
  }

  function gatedMembers(
    target: GraphBackend | TransactionBackend,
  ): Record<string, unknown> {
    const members: Record<string, unknown> = {};
    const source = target as unknown as Readonly<Record<string, unknown>>;
    for (const name of GATED_FUNCTION_MEMBERS) {
      const member = source[name];
      if (typeof member !== "function") continue;
      const gated = (...args: readonly unknown[]) =>
        pass(name, () =>
          Promise.resolve((member as MemberFunction).apply(target, [...args])),
        );
      registerAdmittedMember(gated, member);
      members[name] = gated;
    }
    // Restated, not inherited: replacing `updateNode` withdraws the
    // node-update precondition unless the overlay restates it, and every
    // wrapper here forwards its arguments unchanged, so the precondition the
    // base declares still holds for each call that runs.
    members["capabilities"] = target.capabilities;
    const port = target.commands;
    const execute: GraphCommandPort["execute"] = (command, context) =>
      pass(COMMAND_PORT_MEMBER, () => port.execute(command, context));
    registerAdmittedMember(execute, port.execute);
    members["commands"] = {
      session: port.session,
      execute,
    } satisfies GraphCommandPort;
    return members;
  }

  const overlay: Record<string, unknown> = gatedMembers(base);
  overlay["transaction"] = <T>(
    run: (transaction: TransactionBackend) => Promise<T>,
    options?: Parameters<GraphBackend["transaction"]>[1],
  ): Promise<T> =>
    base.transaction(
      (transaction) =>
        run(
          deriveBackend(
            transaction,
            gatedMembers(transaction) as Partial<TransactionBackend>,
          ),
        ),
      options,
    );
  const adoptTransaction = (base as Partial<AdapterBackend<unknown>>)
    .adoptTransaction;
  if (adoptTransaction !== undefined)
    overlay["adoptTransaction"] = (native: unknown) => {
      const transaction = adoptTransaction(native);
      return deriveBackend(
        transaction,
        gatedMembers(transaction) as Partial<TransactionBackend>,
      );
    };
  const backend = deriveBackend(base, overlay as Partial<GraphBackend>);

  return {
    backend,
    gate: {
      arm: (next) => {
        armed = true;
        plan = next;
        fired = false;
        calls.length = 0;
      },
      disarm: () => {
        armed = false;
      },
      calls: () => [...calls],
      fired: () => fired,
    },
  };
}
