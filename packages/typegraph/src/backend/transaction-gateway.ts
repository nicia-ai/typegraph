/**
 * The write gateway: every statement a Store call dispatches inside a
 * transaction session passes one wrapper that classifies it
 * (`statement-class.ts`) and reports a settled effect-bearing dispatch to the
 * call that made it.
 *
 * Two layers, both derived through `derive-backend.ts` so every proof the
 * session's backend carries is reached along the derivation chain:
 *
 * - **Session layer** ({@link deriveTransactionGateway}), once per
 *   transaction session: every member, every member of a nested operation
 *   port (`commands`, the probe bags) and every executor of the session's
 *   atomic registration (the batch transport and each mutation program
 *   family) is wrapped. Built the way `holdBindingMembers` is: no
 *   `capabilities` override, so an `atomicBatch: "session"` declaration and
 *   `nodeUpdatePrecondition` survive; arguments forwarded unchanged; the
 *   adapter's node-insert refusal receipts still bind to the wrapped insert
 *   members (`registerAdmittedMember`). The session layer has no
 *   call to report to: what it dispatches for its own reads is classified and
 *   charged to no one.
 * - **Call layer** ({@link bindGatewayCharge}), per root call, minted lazily
 *   and recorded as derived from the session layer. It wraps the session's
 *   own members as the session layer does (one hop per member read) and
 *   dispatches through the same one dispatch, charging the call's own
 *   counter on every settled effect-bearing dispatch. The counter belongs to
 *   the caller (`operation-scope.ts` keeps it on the root operation), never
 *   to the session, since sibling root calls run concurrently on one
 *   session.
 *
 * In this slice the gateway refuses nothing: {@link dispatchThroughGateway}
 * is where the session's liveness refusals and abort receipts will be decided,
 * before the statement and as it settles.
 */
import { CompilerInvariantError } from "../errors";
import { createDataKeyedBag } from "../utils/object";
import { carryAtomicMutationSessionRegistration } from "./capabilities/atomic-mutation-program";
import { hasAtomicSqlProgramRegistration } from "./capabilities/atomic-sql-program";
import {
  backendDerivationChain,
  deriveTransactionSessionBackendByMember,
} from "./derive-backend";
import { registerAdmittedMember } from "./no-change-receipt";
import { dispatchStatementClass, type StatementClass } from "./statement-class";
import type { TransactionBackend } from "./types";

/** Reports one settled effect-bearing dispatch to the call that made it. */
export type GatewayCharge = () => void;

/** One dispatch as the gateway classified it, for {@link observeGatewayDispatches}. */
export type GatewayDispatch = Readonly<{
  /** The member, `port.member` for a nested port, or `atomic.<seam>`. */
  member: string;
  statementClass: StatementClass;
}>;

/**
 * The nested operation ports whose functions issue statements as a member
 * does; each function is classified by its port's key.
 */
const GATEWAY_PORT_KEYS: ReadonlySet<PropertyKey> = new Set([
  "commands",
  "catalog",
  "lineage",
  "recordedTime",
]);

// The undecorated session backend each gateway layer dispatches to.
const GATEWAY_BASES = new WeakMap<object, TransactionBackend>();

// The call layers `bindGatewayCharge` minted: each charges one root call.
const CALL_LAYERS = new WeakSet<object>();

let dispatchObserver: ((dispatch: GatewayDispatch) => void) | undefined;

/**
 * @internal Test seam: `observer` sees every dispatch the gateway classifies,
 * until the returned restore is called.
 */
export function observeGatewayDispatches(
  observer: (dispatch: GatewayDispatch) => void,
): () => void {
  const enclosing = dispatchObserver;
  dispatchObserver = observer;
  return () => {
    dispatchObserver = enclosing;
  };
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    (typeof value === "object" || typeof value === "function") &&
    value !== null &&
    typeof (value as Readonly<{ then?: unknown }>).then === "function"
  );
}

/**
 * THE dispatch of one statement through the gateway: `invoke` sends it, and
 * `charge` (the calling root's counter, when a call layer dispatched it) is
 * reported once the dispatch settles, fulfilled or rejected, when it is
 * effect-bearing. A synchronous member stays synchronous.
 */
function dispatchThroughGateway(
  member: string,
  statementClass: StatementClass,
  invoke: () => unknown,
  charge: GatewayCharge | undefined,
): unknown {
  dispatchObserver?.({ member, statementClass });
  if (statementClass !== "effect" || charge === undefined) return invoke();
  let result: unknown;
  try {
    result = invoke();
  } catch (error) {
    charge();
    throw error;
  }
  if (!isPromiseLike(result)) {
    charge();
    return result;
  }
  return Promise.resolve(result).then(
    (value) => {
      charge();
      return value;
    },
    (error: unknown) => {
      charge();
      throw error;
    },
  );
}

type GatewayFunction = (...args: readonly unknown[]) => unknown;

/**
 * `target` dispatched through the gateway as `member`, classified as
 * `classified`. A `Proxy` with an `apply` trap, so the metadata the adapter
 * marked the member with (its own properties, read by brand) stays readable
 * on what the gateway hands out. It is registered as an admitted member of
 * `target` (`registerAdmittedMember`) as it is first called, before the call
 * runs: a receipt binds to the member that was called, so a wrapper only read
 * (a capability probe) never needs the entry.
 */
function gatewayFunction(
  member: string,
  classified: PropertyKey,
  target: GatewayFunction,
  receiver: object,
  charge: GatewayCharge | undefined,
): GatewayFunction {
  let admitted = false;
  const wrapped = new Proxy(target, {
    apply(_target, _receiver, args: unknown[]) {
      if (!admitted) {
        registerAdmittedMember(wrapped, target);
        admitted = true;
      }
      return dispatchThroughGateway(
        member,
        dispatchStatementClass(classified, args),
        () => Reflect.apply(target, receiver, args),
        charge,
      );
    },
  });
  return wrapped;
}

/** `port`, a nested operation port of a session, with every function wrapped. */
function gatewayPort(
  key: string,
  port: object,
  charge: GatewayCharge | undefined,
): object {
  const members = createDataKeyedBag<unknown>() as Record<PropertyKey, unknown>;
  for (const portKey of Reflect.ownKeys(port)) {
    const value: unknown = Reflect.get(port, portKey, port);
    members[portKey] =
      typeof value === "function" ?
        gatewayFunction(
          `${key}.${String(portKey)}`,
          key,
          value as GatewayFunction,
          port,
          charge,
        )
      : value;
  }
  return members;
}

/**
 * The member a gateway layer hands out for `key`: the session's own `value`
 * wrapped when it is a function or a nested operation port, and `value`
 * itself otherwise (a description, `capabilities`).
 */
function gatewayMember(
  key: PropertyKey,
  value: unknown,
  base: TransactionBackend,
  charge: GatewayCharge | undefined,
): unknown {
  if (typeof key !== "string") return value;
  if (typeof value === "function")
    return gatewayFunction(key, key, value as GatewayFunction, base, charge);
  if (GATEWAY_PORT_KEYS.has(key) && typeof value === "object" && value !== null)
    return gatewayPort(key, value, charge);
  return value;
}

/** The session's atomic registration, each executor dispatched through the gateway. */
function carryGatewayAtomicRegistration<T extends TransactionBackend>(
  base: TransactionBackend,
  derived: T,
  charge: GatewayCharge | undefined,
): T {
  if (!hasAtomicSqlProgramRegistration(base)) return derived;
  return carryAtomicMutationSessionRegistration(
    base,
    derived,
    (seam, executor) =>
      new Proxy(executor, {
        apply(target, receiver, args: unknown[]) {
          return dispatchThroughGateway(
            `atomic.${seam}`,
            "effect",
            () => Reflect.apply(target as GatewayFunction, receiver, args),
            charge,
          );
        },
      }),
  );
}

/**
 * The session layer of the gateway over `base`, a transaction session's
 * backend: see the module comment.
 */
export function deriveTransactionGateway<T extends TransactionBackend>(
  base: T,
): T {
  const gateway = deriveTransactionSessionBackendByMember(base, (key, value) =>
    gatewayMember(key, value, base, undefined),
  );
  GATEWAY_BASES.set(gateway, base);
  return carryGatewayAtomicRegistration(base, gateway, undefined);
}

/**
 * The call layer over `gateway`, a session layer
 * ({@link deriveTransactionGateway}): the same session, with every settled
 * effect-bearing dispatch reported to `charge`.
 */
export function bindGatewayCharge<T extends TransactionBackend>(
  gateway: T,
  charge: GatewayCharge,
): T {
  const base = GATEWAY_BASES.get(gateway);
  if (base === undefined) {
    throw new CompilerInvariantError(
      "A call can only be bound over a transaction session's gateway.",
    );
  }
  const binding = deriveTransactionSessionBackendByMember(
    base as T,
    (key, value) => gatewayMember(key, value, base, charge),
    gateway,
  );
  GATEWAY_BASES.set(binding, base);
  CALL_LAYERS.add(binding);
  return carryGatewayAtomicRegistration(base, binding, charge);
}

/**
 * Whether a call layer ({@link bindGatewayCharge}) is on `backend`'s
 * derivation chain, `backend` itself included: a backend whose every
 * effect-bearing statement is charged to that one root call.
 */
export function isDerivedFromGatewayCallLayer(backend: object): boolean {
  return backendDerivationChain(backend).some((link) => CALL_LAYERS.has(link));
}

/**
 * The session backend `backend` dispatches to: beneath the nearest gateway
 * layer on its derivation chain (a session layer, a call layer bound over
 * one, or either beneath a derivation such as a decorated operation's
 * handle), and `backend` itself when no gateway layer is on it. The identity
 * a per-session memo keys by, so the call layers of one session share one
 * entry, and the session object an engine member that takes a session
 * argument (`recordedTime.revisionNow`, `lineage`) is handed, as it was
 * before the gateway existed.
 */
export function gatewaySessionBackend<Backend extends object>(
  backend: Backend,
): Backend {
  const own = GATEWAY_BASES.get(backend);
  if (own !== undefined) return own as unknown as Backend;
  for (const link of backendDerivationChain(backend)) {
    const base = GATEWAY_BASES.get(link);
    if (base !== undefined) return base as unknown as Backend;
  }
  return backend;
}

/**
 * THE "same session backend" decision: whether `candidate` dispatches to the
 * session backend `owner` dispatches to ({@link gatewaySessionBackend}), or to
 * a derivation of it. Every comparison of two handles of one transaction
 * session (sibling root calls each hold their own call layer) is this one.
 */
export function isSameSessionBackend(
  candidate: object,
  owner: object,
): boolean {
  const session = gatewaySessionBackend(owner);
  return backendDerivationChain(gatewaySessionBackend(candidate)).includes(
    session,
  );
}
