/**
 * The write gateway: every statement a Store call dispatches inside a
 * transaction session passes one wrapper that classifies it
 * (`statement-class.ts`), refuses it once the session can no longer take it,
 * reads what a failed one did to the session, and reports a settled
 * effect-bearing dispatch to the call that made it.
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
 * Liveness (contract G3) is the session's, decided in
 * {@link dispatchThroughGateway} for both layers:
 *
 * - **Before the statement**, `nativeStatementRefusal`
 *   (`root-savepoint-units.ts`) refuses it once the transaction is doomed,
 *   once the engine ended or aborted it, and while a savepoint unit failed
 *   and has not been rolled back, except the owned recovery of a TypeGraph
 *   unit. The refusal is the dispatch's rejection: nothing is sent.
 * - **As a dispatch rejects**, the evidence the layer that ran the statement
 *   left on the error (`statement-failure-evidence.ts`) is read against the
 *   session's native transaction. An abort receipt is recorded at its level:
 *   the generation aborted, or the established unit it names failed. A
 *   restored failure records nothing. With no evidence the failure is
 *   undetermined: a SQLite session whose driver can report its transaction's
 *   end (`transaction-end-probe.ts`) asks it, and records the generation
 *   ended when it reports so; anywhere else the next admission's lazy probe
 *   decides (`write-transaction.ts`).
 */
import { CompilerInvariantError } from "../errors";
import {
  nativeTransactionAccountsForSavepoints,
  type NativeTransactionState,
  recordNativeGenerationEnd,
  recordUndeterminedNativeAbort,
} from "../store/native-transaction-state";
import { nativeStatementRefusal } from "../store/root-savepoint-units";
import { createDataKeyedBag } from "../utils/object";
import { carryAtomicMutationSessionRegistration } from "./capabilities/atomic-mutation-program";
import { hasAtomicSqlProgramRegistration } from "./capabilities/atomic-sql-program";
import {
  backendDerivationChain,
  deriveTransactionSessionBackendByMember,
} from "./derive-backend";
import {
  registerAdmittedMember,
  takeNoChangeReceipt,
} from "./no-change-receipt";
import {
  dispatchesNoStatement,
  dispatchStatementClass,
  type StatementClass,
} from "./statement-class";
import {
  abortedSavepointUnit,
  readStatementFailureEvidence,
  recordSavepointUnitFailure,
} from "./statement-failure-evidence";
import { resolveTransactionEndProbe } from "./transaction-end-probe";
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
 * What the session layer decides liveness from, as the transaction session
 * it serves holds it (`operation-scope.ts`): the native transaction the
 * session runs on, and the caller's handle it is bound over (`undefined` for
 * none).
 */
export type GatewayLiveness = Readonly<{
  native: NativeTransactionState;
  at: object | undefined;
}>;

/** One transaction session as both its gateway layers dispatch to it. */
type GatewaySession = GatewayLiveness &
  Readonly<{
    /** The undecorated session backend the layers dispatch to. */
    base: TransactionBackend;
    /**
     * Whether the session's transaction is still open, as its driver
     * reports it; `undefined` when the driver reports nothing, or did not
     * report the transaction open as the session layer was built.
     */
    isTransactionOpen: (() => boolean) | undefined;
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

// The session each gateway layer dispatches to.
const GATEWAY_SESSIONS = new WeakMap<object, GatewaySession>();

// Whether the gateway counted a failed dispatch, keyed by its error.
const GATEWAY_FAILURE_COUNTS = new WeakMap<object, boolean>();

/** @internal The gateway's failure count decision, including absent receipts. */
export function gatewayFailureCounted(
  error: unknown,
): "counted" | "uncounted" | "unrecorded" | "not-an-object" {
  if (!isObject(error)) return "not-an-object";
  const counted = GATEWAY_FAILURE_COUNTS.get(error);
  return (
    counted === undefined ? "unrecorded"
    : counted ? "counted"
    : "uncounted"
  );
}

function recordGatewayFailureCounted(error: unknown, counted: boolean): void {
  if (isObject(error)) {
    GATEWAY_FAILURE_COUNTS.set(
      error,
      GATEWAY_FAILURE_COUNTS.get(error) === true || counted,
    );
  }
}

/** @internal The gateway session's existing native refusal for this query. */
export function gatewayNativeStatementRefusal(
  gateway: TransactionBackend,
  query: unknown,
): Error | undefined {
  const session = GATEWAY_SESSIONS.get(gateway);
  if (session === undefined) {
    throw new CompilerInvariantError(
      "A native statement refusal can only be read through a session gateway.",
    );
  }
  return nativeStatementRefusal(
    session.native,
    session.at,
    query,
    session.base,
  );
}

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

/** Whether `value` is a thenable: a result the caller must await to see settle. */
export function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    (typeof value === "object" || typeof value === "function") &&
    value !== null &&
    typeof (value as Readonly<{ then?: unknown }>).then === "function"
  );
}

/**
 * The driver's own report of whether the session's transaction is open, when
 * it has one and reports the transaction open now, as the session layer is
 * built; a session that already runs outside a transaction can prove no end.
 */
function transactionOpenReport(
  base: TransactionBackend,
): (() => boolean) | undefined {
  const probe = resolveTransactionEndProbe(base);
  if (probe === undefined || probe.declaration === "none") return undefined;
  try {
    return probe.isTransactionOpen() ? probe.isTransactionOpen : undefined;
  } catch {
    return undefined;
  }
}

/** Whether the driver reports the session's transaction gone, read now. */
function transactionReportedEnded(session: GatewaySession): boolean {
  try {
    return session.isTransactionOpen?.() === false;
  } catch {
    return false;
  }
}

/**
 * Records what the dispatch that rejected with `error` did to `session`'s
 * native transaction, by the evidence the layer that ran its statement left
 * (see the module comment).
 */
function observeDispatchFailure(session: GatewaySession, error: unknown): void {
  const { native } = session;
  const evidence = readStatementFailureEvidence(error, native);
  if (evidence === undefined) {
    if (transactionReportedEnded(session))
      recordNativeGenerationEnd(native, "ended", error);
    return;
  }
  if (evidence.kind !== "aborted") return;
  const { level } = evidence;
  if (level.scope === "unit") {
    const unit = abortedSavepointUnit(native, level);
    if (unit !== undefined)
      recordSavepointUnitFailure(native, unit, "aborted", error);
    return;
  }
  // A caller's own savepoint, which TypeGraph does not count, may be the
  // level the server aborted: the failure stays undetermined there, for the
  // probe that ends the managed write session to decide.
  if (nativeTransactionAccountsForSavepoints(native, session.base))
    recordNativeGenerationEnd(native, "aborted", error);
  else recordUndeterminedNativeAbort(native, error);
}

/**
 * THE dispatch of one statement through the gateway: refused, before
 * `invoke` sends it, when `session` cannot take it; then `invoke` sends it,
 * a rejection is read for what it did to the session, and `charge` (the
 * calling root's counter, when a call layer dispatched it) is reported once
 * the dispatch settles, fulfilled or rejected, when it is effect-bearing. A
 * synchronous member stays synchronous; a refused one rejects. `query` is
 * the dispatch's first argument, which the owned recovery of a TypeGraph
 * savepoint unit is identified by. A dispatch of `attempt`, an admitted
 * member, whose value or failure carries the adapter's receipt that its whole
 * submission changed nothing ({@link leftNoChange}) is not charged.
 */
function dispatchThroughGateway(
  session: GatewaySession,
  member: string,
  statementClass: StatementClass,
  query: unknown,
  invoke: () => unknown,
  charge: GatewayCharge | undefined,
  attempt?: GatewayAttempt,
  beforeDispatch?: GatewayBeforeDispatchSlot,
): unknown {
  if (
    beforeDispatch?.beforeDispatch !== undefined &&
    !dispatchesNoStatement(member)
  ) {
    const hook = beforeDispatch.beforeDispatch;
    hook();
    if (beforeDispatch.beforeDispatch === hook) {
      beforeDispatch.beforeDispatch = undefined;
    }
  }
  dispatchObserver?.({ member, statementClass });
  const refusal = nativeStatementRefusal(
    session.native,
    session.at,
    query,
    session.base,
  );
  if (refusal !== undefined && !dispatchesNoStatement(member)) {
    recordGatewayFailureCounted(refusal, false);
    return Promise.reject(refusal);
  }
  const charged = statementClass === "effect" ? charge : undefined;
  const settle = (settled: unknown): boolean => {
    if (charged === undefined || leftNoChange(attempt, settled)) return false;
    charged();
    return true;
  };
  let result: unknown;
  try {
    result = invoke();
  } catch (error) {
    recordGatewayFailureCounted(error, settle(error));
    observeDispatchFailure(session, error);
    throw error;
  }
  if (!isPromiseLike(result)) {
    settle(result);
    return result;
  }
  if (charged === undefined) {
    const dispatched = Promise.resolve(result);
    // Registered before the caller can react to the rejection, so the
    // session's state is recorded before anything the caller dispatches next.
    void dispatched.then(undefined, (error: unknown) => {
      recordGatewayFailureCounted(error, false);
      observeDispatchFailure(session, error);
    });
    return dispatched;
  }
  return Promise.resolve(result).then(
    (value) => {
      settle(value);
      return value;
    },
    (error: unknown) => {
      recordGatewayFailureCounted(error, settle(error));
      observeDispatchFailure(session, error);
      throw error;
    },
  );
}

/** The admitted member a dispatch called, and the arguments it was called with. */
type GatewayAttempt = Readonly<{
  member: object;
  args: readonly unknown[];
}>;

/**
 * Whether `settled`, what `attempt` settled with (its value or its failure),
 * proves it left its whole submission unchanged: the adapter's one-shot
 * no-change receipt (`takeNoChangeReceipt`), carried on `settled` or, for a
 * member that returns no object, on its single argument, bound to the native
 * member `attempt` admitted and to exactly the arguments it was handed. A
 * receipt that covers only the failed chunk of a batch, earlier chunks
 * having written, proves nothing for the submission; a custom or decorated
 * member carries none.
 */
function leftNoChange(
  attempt: GatewayAttempt | undefined,
  settled: unknown,
): boolean {
  if (attempt === undefined) return false;
  const [first] = attempt.args;
  const submitted: readonly object[] =
    Array.isArray(first) ? first.filter((entry) => isObject(entry))
    : isObject(first) ? [first]
    : [];
  // A member that settles with an object answers for itself; only one that
  // returns nothing leaves its receipt on the argument it was handed.
  const subject = isObject(settled) ? settled : first;
  const receipt = takeNoChangeReceipt(subject, submitted, attempt.member);
  return receipt?.scope === "whole-submission";
}

function isObject(value: unknown): value is object {
  return typeof value === "object" && value !== null;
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
  session: GatewaySession,
  member: string,
  classified: PropertyKey,
  target: GatewayFunction,
  receiver: object,
  charge: GatewayCharge | undefined,
  beforeDispatch?: GatewayBeforeDispatchSlot,
): GatewayFunction {
  let admitted = false;
  const wrapped = new Proxy(target, {
    apply(_target, _receiver, args: unknown[]) {
      if (!admitted) {
        registerAdmittedMember(wrapped, target);
        admitted = true;
      }
      return dispatchThroughGateway(
        session,
        member,
        dispatchStatementClass(classified, args),
        args[0],
        () => Reflect.apply(target, receiver, args),
        charge,
        { member: wrapped, args },
        beforeDispatch,
      );
    },
  });
  return wrapped;
}

/** `port`, a nested operation port of a session, with every function wrapped. */
function gatewayPort(
  session: GatewaySession,
  key: string,
  port: object,
  charge: GatewayCharge | undefined,
  beforeDispatch?: GatewayBeforeDispatchSlot,
): object {
  const members = createDataKeyedBag<unknown>() as Record<PropertyKey, unknown>;
  for (const portKey of Reflect.ownKeys(port)) {
    const value: unknown = Reflect.get(port, portKey, port);
    members[portKey] =
      typeof value === "function" ?
        gatewayFunction(
          session,
          `${key}.${String(portKey)}`,
          key,
          value as GatewayFunction,
          port,
          charge,
          beforeDispatch,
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
  session: GatewaySession,
  key: PropertyKey,
  value: unknown,
  charge: GatewayCharge | undefined,
  beforeDispatch?: GatewayBeforeDispatchSlot,
): unknown {
  if (typeof key !== "string") return value;
  if (typeof value === "function")
    return gatewayFunction(
      session,
      key,
      key,
      value as GatewayFunction,
      session.base,
      charge,
      beforeDispatch,
    );
  if (GATEWAY_PORT_KEYS.has(key) && typeof value === "object" && value !== null)
    return gatewayPort(session, key, value, charge, beforeDispatch);
  return value;
}

/** The session's atomic registration, each executor dispatched through the gateway. */
function carryGatewayAtomicRegistration<T extends TransactionBackend>(
  session: GatewaySession,
  derived: T,
  charge: GatewayCharge | undefined,
  beforeDispatch?: GatewayBeforeDispatchSlot,
): T {
  const { base } = session;
  if (!hasAtomicSqlProgramRegistration(base)) return derived;
  return carryAtomicMutationSessionRegistration(
    base,
    derived,
    (seam, executor) =>
      new Proxy(executor, {
        apply(target, receiver, args: unknown[]) {
          return dispatchThroughGateway(
            session,
            `atomic.${seam}`,
            "effect",
            args[0],
            () => Reflect.apply(target as GatewayFunction, receiver, args),
            charge,
            undefined,
            beforeDispatch,
          );
        },
      }),
  );
}

/**
 * The session layer of the gateway over `base`, a transaction session's
 * backend, deciding liveness from `liveness`: see the module comment.
 */
export function deriveTransactionGateway<T extends TransactionBackend>(
  base: T,
  liveness: GatewayLiveness,
): T {
  const session: GatewaySession = {
    base,
    native: liveness.native,
    at: liveness.at,
    isTransactionOpen: transactionOpenReport(base),
  };
  const gateway = deriveTransactionSessionBackendByMember(base, (key, value) =>
    gatewayMember(session, key, value, undefined),
  );
  GATEWAY_SESSIONS.set(gateway, session);
  return carryGatewayAtomicRegistration(session, gateway, undefined);
}

/**
 * Mutable one-shot slot checked before the first statement a call layer
 * dispatches: cleared only after the hook returns normally (staying armed if
 * it throws), and skipped when `undefined` or when a member sends no
 * statement.
 */
export interface GatewayBeforeDispatchSlot {
  beforeDispatch: (() => void) | undefined;
}

/**
 * The call layer over `gateway`, a session layer
 * ({@link deriveTransactionGateway}): the same session, with every settled
 * effect-bearing dispatch reported to `charge`, and an optional one-shot
 * `beforeDispatch` slot run before the first statement dispatched through the
 * layer.
 */
export function bindGatewayCharge<T extends TransactionBackend>(
  gateway: T,
  charge: GatewayCharge,
  beforeDispatch?: GatewayBeforeDispatchSlot,
): T {
  const session = GATEWAY_SESSIONS.get(gateway);
  if (session === undefined) {
    throw new CompilerInvariantError(
      "A call can only be bound over a transaction session's gateway.",
    );
  }
  const binding = deriveTransactionSessionBackendByMember(
    session.base as T,
    (key, value) => gatewayMember(session, key, value, charge, beforeDispatch),
    gateway,
  );
  GATEWAY_SESSIONS.set(binding, session);
  CALL_LAYERS.add(binding);
  return carryGatewayAtomicRegistration(
    session,
    binding,
    charge,
    beforeDispatch,
  );
}

/**
 * Whether a call layer ({@link bindGatewayCharge}) is on `backend`'s
 * derivation chain, `backend` itself included: a backend whose every
 * effect-bearing statement is charged to that one root call. With `above`,
 * only the links derived on top of `above` count, `above` excluded: the call
 * layers a derivation of `above` added, not those `above` already stands on.
 */
export function isDerivedFromGatewayCallLayer(
  backend: object,
  above?: object,
): boolean {
  const chain = backendDerivationChain(backend);
  const added =
    above === undefined || !chain.includes(above) ?
      chain
    : chain.slice(0, chain.indexOf(above));
  return added.some((link) => CALL_LAYERS.has(link));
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
  const own = GATEWAY_SESSIONS.get(backend);
  if (own !== undefined) return own.base as unknown as Backend;
  for (const link of backendDerivationChain(backend)) {
    const session = GATEWAY_SESSIONS.get(link);
    if (session !== undefined) return session.base as unknown as Backend;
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
