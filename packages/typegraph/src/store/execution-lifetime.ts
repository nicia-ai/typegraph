// This overlay only guards existing operation members; it does not narrow the port.
// eslint-disable-next-line no-restricted-syntax -- preserves session/resource derivation for a callback-owned backend
import { backendKeys, deriveBackend } from "../backend/derive-backend";
import { GRAPH_BACKEND_PROJECTION_KEYS } from "../backend/graph-backend-keys";
import type { TransactionBackend } from "../backend/types";
import { TransactionClosedError } from "../errors";
import { createDataKeyedBag } from "../utils/object";
import {
  createOperationLayer,
  guardTransactionSessionLifetime,
  type OperationBackend,
  type TransactionSession,
} from "./operation-scope";
import { guardRecordedSessionLifetime } from "./recorded-capture";

/** A callback-owned backend whose operations refuse execution after sealing. */
export type ScopedExecutionBackend = Readonly<{
  backend: OperationBackend;
  seal: () => void;
}>;

const NESTED_OPERATION_PORTS = new Set<PropertyKey>([
  "commands",
  "catalog",
  "lineage",
  "recordedTime",
]);

/**
 * Decorates an adopted session before any callback views are constructed.
 * A deferred operation keeps this backend, so its execution checks the scope
 * even if its query or collection was built while the callback was active.
 *
 * `session` is the session the decorated backend is the surface of: its
 * recorded binding takes the same lifetime, so a recorded control statement
 * or identity write one of its operations issues beneath the surface is
 * refused once the scope is sealed, as the surface's own members are.
 */
export function scopeBackendExecution(
  sourceBackend: OperationBackend,
  session: TransactionSession,
): ScopedExecutionBackend {
  let active = true;

  function assertActive(): void {
    if (!active) throw new TransactionClosedError();
  }

  function guardOperationPort(port: object): object {
    const members = createDataKeyedBag<unknown>() as Record<
      PropertyKey,
      unknown
    >;
    for (const key of Reflect.ownKeys(port)) {
      const value: unknown = Reflect.get(port, key, port);
      members[key] =
        typeof value === "function" ?
          (...args: readonly unknown[]) => {
            assertActive();
            return Reflect.apply(value, undefined, args) as unknown;
          }
        : value;
    }
    return members;
  }

  // Rebinding a call must not evaluate unrelated application accessors.
  // The binding fixes the available keys. Resolve each guarded value once
  // on the gate that actually owns this call, including detached methods.
  const keys = new Set<PropertyKey>([
    ...GRAPH_BACKEND_PROJECTION_KEYS,
    ...backendKeys(sourceBackend),
  ]);
  const backend = createOperationLayer(sourceBackend, (delegate) => {
    const guardedMembers = createDataKeyedBag<unknown>() as Record<
      PropertyKey,
      unknown
    >;
    for (const key of keys) {
      if (key === "capabilities" || !Reflect.has(delegate, key)) continue;
      Object.defineProperty(guardedMembers, key, {
        configurable: true,
        enumerable: true,
        get() {
          assertActive();
          const value: unknown = Reflect.get(delegate, key, delegate);
          const guarded =
            typeof value === "function" ?
              (...args: readonly unknown[]) => {
                assertActive();
                return Reflect.apply(value, undefined, args) as unknown;
              }
            : (
              NESTED_OPERATION_PORTS.has(key) &&
              typeof value === "object" &&
              value !== null
            ) ?
              guardOperationPort(value)
            : value;
          Object.defineProperty(guardedMembers, key, {
            enumerable: true,
            value: guarded,
          });
          return guarded;
        },
      });
    }

    // Restated: every guarded member forwards its arguments unchanged, so the
    // node row writes still apply the read-row predicate the source declares
    // (`nodeUpdatePrecondition`).
    if (Reflect.has(delegate, "capabilities")) {
      guardedMembers["capabilities"] = Reflect.get(
        delegate,
        "capabilities",
        delegate,
      );
    }
    return deriveBackend(
      delegate,
      guardedMembers as Partial<TransactionBackend>,
    );
  });
  guardTransactionSessionLifetime(session, assertActive);
  guardRecordedSessionLifetime(session, assertActive);
  return {
    backend,
    seal: () => {
      active = false;
    },
  };
}
