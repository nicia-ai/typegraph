/**
 * A backend wrapper that fails the k-th call of a mutating backend member.
 *
 * The wrapper is a Proxy over the public `GraphBackend` object. It wraps the
 * root and every transaction the root opens or adopts, and it replaces each
 * command port with one whose `execute` goes through the same gate. Every
 * other member is forwarded unchanged.
 *
 * A member is mutating when it writes entity rows, claim or search sidecars,
 * or bulk-ingests, plus the command port and the raw-SQL members. The raw-SQL
 * members are gated because the wrapper cannot tell a raw read from a raw
 * write: revision, history and lock statements all travel through them.
 *
 * The gate counts only while it is armed. A fault is either `before` (the
 * member throws instead of running, as a refused statement does) or `after`
 * (the member runs, then throws, as a lost reply does).
 */
import { type GraphBackend } from "../../src";
import { backendKeys, deriveBackend } from "../../src/backend/derive-backend";

export type WriteFaultMode = "before" | "after";

type WriteFaultPlan = Readonly<{ mode: WriteFaultMode; at: number }>;

/** Members that write graph rows, claim rows, search sidecars, or bulk-load. */
const WRITE_MEMBERS = [
  "insertNode",
  "insertNodeIfAbsent",
  "insertNodeIfAbsentWithSchemaFence",
  "insertNodeWithSchemaFence",
  "insertNodeNoReturn",
  "insertNodesBatch",
  "insertNodesBatchReturning",
  "updateNode",
  "upsertHeterogeneousNodes",
  "updateResolvedNodesBatch",
  "compareAndSetNode",
  "updateNodeSet",
  "deleteNode",
  "hardDeleteNode",
  "hardDeleteNodesBatch",
  "insertEdge",
  "insertEdgeNoReturn",
  "insertEdgesBatch",
  "insertEdgesBatchReturning",
  "insertEdgesDurableBatchReturning",
  "updateEdge",
  "updateEdgePropsBatch",
  "deleteEdge",
  "deleteEdgesBatch",
  "hardDeleteEdge",
  "hardDeleteEdgesBatch",
  "insertUnique",
  "insertUniqueBatch",
  "deleteUnique",
  "releaseUniquesByOwner",
  "hardDeleteUniquesByNodeIds",
  "hardDeleteUniquesByConstraints",
  "hardDeleteUniquesByConcreteKind",
  "claimEdgeCardinality",
  "claimEdgeCardinalityGuarded",
  "claimEdgeCardinalityBatch",
  "purgeEdgeClaims",
  "upsertEmbedding",
  "upsertEmbeddingBatch",
  "deleteEmbedding",
  "deleteEmbeddingBatch",
  "upsertFulltext",
  "upsertFulltextBatch",
  "deleteFulltext",
  "deleteFulltextBatch",
  "trustedImport",
] as const;

/** The raw-SQL members, any of which may carry a write. */
const RAW_SQL_MEMBERS = [
  "execute",
  "executeRaw",
  "executeStatement",
  "executeTemporaryStatement",
] as const;

/** The command port's dispatch, named as the gate records it. */
const COMMAND_PORT_MEMBER = "commands.execute";

const GATED_FUNCTION_MEMBERS: ReadonlySet<PropertyKey> = new Set<PropertyKey>([
  ...WRITE_MEMBERS,
  ...RAW_SQL_MEMBERS,
]);

/** The error a faulted call throws. */
export class InjectedWriteFault extends Error {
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

type CommandPort = Readonly<{
  session: unknown;
  execute: MemberFunction;
}>;

/**
 * A Proxy over `base` whose `get` answers from `overlay` first. The Proxy's
 * target is an empty shell with `base`'s prototype, so a frozen backend's
 * non-configurable members cannot trip the Proxy invariants.
 */
function overlaid<T extends object>(
  base: T,
  overlay: (property: PropertyKey, value: unknown) => unknown,
): T {
  const shell = Object.create(Reflect.getPrototypeOf(base)) as T;
  return new Proxy(shell, {
    get(_target, property) {
      return overlay(property, Reflect.get(base, property, base));
    },
    has(_target, property) {
      return Reflect.has(base, property);
    },
    ownKeys() {
      return Reflect.ownKeys(base);
    },
    getOwnPropertyDescriptor(_target, property) {
      const descriptor = Reflect.getOwnPropertyDescriptor(base, property);
      if (descriptor === undefined) return;
      if ("value" in descriptor) {
        return {
          ...descriptor,
          value: overlay(property, descriptor.value),
          configurable: true,
        };
      }
      return { ...descriptor, configurable: true };
    },
  });
}

/** Wraps `base` so every value `get` returns passes through `wrap`. */
export function forwardingBackend<T extends object>(base: T): T {
  return overlaid(base, (_property, value) => value);
}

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

  const wrappedPorts = new WeakMap<object, CommandPort>();
  function gatedPort(port: CommandPort): CommandPort {
    const known = wrappedPorts.get(port);
    if (known !== undefined) return known;
    const gated = overlaid(port, (property, value) =>
      property === "execute" && typeof value === "function" ?
        (...args: readonly unknown[]) =>
          pass(COMMAND_PORT_MEMBER, () =>
            Promise.resolve((value as MemberFunction)(...args)),
          )
      : value,
    );
    wrappedPorts.set(port, gated);
    return gated;
  }

  /** The member `gated` answers for `property`, or `member` unchanged. */
  function memberWrapper(
    property: PropertyKey,
    member: MemberFunction,
  ): MemberFunction {
    if (GATED_FUNCTION_MEMBERS.has(property)) {
      return (...args) =>
        pass(String(property), () => Promise.resolve(member(...args)));
    }
    switch (property) {
      case "transaction": {
        return (run, ...rest) =>
          member(
            (transaction: object) =>
              (run as (transaction: object) => unknown)(gated(transaction)),
            ...rest,
          );
      }
      case "transactionWithNative": {
        return (run, ...rest) =>
          member(
            (transaction: object, native: unknown) =>
              (run as (transaction: object, native: unknown) => unknown)(
                gated(transaction),
                native,
              ),
            ...rest,
          );
      }
      case "adoptTransaction": {
        return (...args) => gated(member(...args) as object);
      }
      default: {
        return member;
      }
    }
  }

  const wrappedBackends = new WeakMap<object, object>();
  function gated<T extends object>(target: T): T {
    const known = wrappedBackends.get(target);
    if (known !== undefined) return known as T;
    const overrides: Record<PropertyKey, unknown> = {};
    for (const property of backendKeys(target)) {
      if (property === "commands") {
        const port: unknown = Reflect.get(target, property, target);
        if (typeof port === "object" && port !== null) {
          overrides[property] = gatedPort(port as CommandPort);
        }
        continue;
      }
      if (
        !GATED_FUNCTION_MEMBERS.has(property) &&
        property !== "transaction" &&
        property !== "transactionWithNative" &&
        property !== "adoptTransaction"
      ) {
        continue;
      }
      const value: unknown = Reflect.get(target, property, target);
      if (typeof value === "function") {
        overrides[property] = memberWrapper(property, value as MemberFunction);
      }
    }
    if ("capabilities" in target) {
      overrides["capabilities"] = Reflect.get(target, "capabilities", target);
    }
    const wrapped = deriveBackend(target, overrides as T);
    wrappedBackends.set(target, wrapped);
    return wrapped;
  }

  return {
    backend: gated(base),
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
