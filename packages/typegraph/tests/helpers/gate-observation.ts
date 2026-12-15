/**
 * Vitest-only observation seam, injected by vitest.gate-observation.ts.
 *
 * observeTransactionGateCalls(rawTransaction, callback) observes the exact
 * raw transaction backend at each gate dispatch, before the member executes.
 * The callback receives the member key, the first argument and the gate
 * route whose wrapper took the call. It may throw to inject a fault. The returned function removes that registration.
 *
 * observeBundledTrustOperations(callback) observes G2 work. Events are
 * { kind: "function", name } for calls to isTrustedBundledMember,
 * recordBundledMemberFunction, recordBundledMemberValue and
 * recordBundledBackendSnapshot, or { kind: "registry", name, operation } for
 * get/set/has/delete on BUNDLED_MEMBER_KEYS, BUNDLED_SAVEPOINT_CONTROLS and
 * COMMAND_PORT_DELEGATES. The returned function removes that registration.
 *
 * resetGateObservation() drops all registrations. Vitest calls it after every
 * test via gate-observation-reset.ts; tests can also call it explicitly.
 * Nothing in this file or its transform is part of the production build.
 */
export type GateCallObserver = (
  member: PropertyKey,
  firstArgument: unknown,
  route: GateRoute,
) => void;

/** The gate wrapper whose observation site saw the call. */
export type GateRoute =
  | "bundled-prototype"
  | "fast-command-port"
  | "gated-command-port"
  | "savepoint-guarded-command"
  | "custom-proxy"
  | "lazy-in-place"
  | "sub-object"
  | "atomic-program";

export type BundledTrustOperation =
  | Readonly<{ kind: "function"; name: string }>
  | Readonly<{ kind: "registry"; name: string; operation: string }>;

let gateObservers = new WeakMap<object, GateCallObserver>();
let trustObserver: ((operation: BundledTrustOperation) => void) | undefined;
const installedModules = new Set<"gate" | "trust">();

/** Called by each instrumented module when Vitest evaluates it. */
export function markGateObservationInstalled(module: "gate" | "trust"): void {
  installedModules.add(module);
}

function requireGateObservation(module: "gate" | "trust"): void {
  if (!installedModules.has(module)) {
    throw new Error(
      `Gate observation requires the instrumented ${module} module; run this test in the gate-observation project.`,
    );
  }
}

export function observeTransactionGateCalls(
  rawTransaction: object,
  callback: GateCallObserver,
): () => void {
  requireGateObservation("gate");
  gateObservers.set(rawTransaction, callback);
  return () => {
    if (gateObservers.get(rawTransaction) === callback) {
      gateObservers.delete(rawTransaction);
    }
  };
}

export function observeBundledTrustOperations(
  callback: (operation: BundledTrustOperation) => void,
): () => void {
  requireGateObservation("trust");
  trustObserver = callback;
  return () => {
    if (trustObserver === callback) trustObserver = undefined;
  };
}

export function resetGateObservation(): void {
  gateObservers = new WeakMap();
  trustObserver = undefined;
}

/** Called only by the Vitest-transformed transaction gate. */
export function observeGateCall(
  rawTransaction: object,
  member: PropertyKey,
  firstArgument: unknown,
  route: GateRoute,
): void {
  gateObservers.get(rawTransaction)?.(member, firstArgument, route);
}

/** Called only by the Vitest-transformed trust module. */
export function observeNamedTrustFunction(name: string): void {
  trustObserver?.({ kind: "function", name });
}

/** Called only by the Vitest-transformed trust module. */
export function observeTrustRegistryOperation(
  name: string,
  operation: string,
): void {
  trustObserver?.({ kind: "registry", name, operation });
}

/** Wraps a trust registry reference in the Vitest transform only. */
export function observeTrustRegistry<Registry extends object>(
  name: string,
  registry: Registry,
): Registry {
  return new Proxy(registry, {
    get(target, property) {
      const value: unknown = Reflect.get(target, property, target);
      if (typeof value !== "function") return value;
      if (
        property === "get" ||
        property === "set" ||
        property === "has" ||
        property === "delete"
      ) {
        return (...args: readonly unknown[]) => {
          observeTrustRegistryOperation(name, property);
          return Reflect.apply(value, target, args) as unknown;
        };
      }
      return value.bind(target) as unknown;
    },
  });
}
