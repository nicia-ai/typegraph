/**
 * The session as a backend object (§15 ruling 2, §16.9): for code the kernel
 * does not run that takes a backend, such as recorded capture's transaction
 * callback. Built once per session through `derive-backend.ts`, so the
 * serialized-resource audit follows it. Also the one narrowing of a session's
 * backend (§15 ruling 7).
 */
import { CompilerInvariantError } from "../../errors";
import {
  deriveTransactionSessionBackend,
  isBackendDerivedFrom,
} from "../derive-backend";
import { overrideTableMembers } from "../statement-members";
import type { TransactionBackend } from "../types";
import type { ChargeSink, DispatchKey, KernelSession, NetEffect } from "./api";
import { endCall, startCall, thrownCallResult } from "./calls";
import { dispatchOperation, isPromiseLike } from "./dispatch";
import { DISPATCH_KEYS } from "./keys";
import { sessionOverlayOver } from "./overrides";
import { ownedOperation, ownedSession } from "./ownership";
import type { GenerationRecord, KernelState } from "./records";
import { REFUSAL, refuse } from "./refusals";

/** Each surface call is a fresh root whose receipt nobody reads. */
const SURFACE_CHARGE: ChargeSink = Object.freeze({
  effect: () => {
    // The surface's caller holds no receipt to charge.
  },
});

/**
 * One surface member call: a call on the session, one dispatch with the
 * session's tables, and the call ended with the member's settlement.
 */
function surfaceCall(
  kernel: KernelState,
  generation: GenerationRecord,
  key: DispatchKey,
  args: readonly unknown[],
): unknown {
  const operation = startCall(kernel, generation, SURFACE_CHARGE, "write");
  const { callRecord: call } = ownedOperation(kernel, operation);
  if (call.admission !== undefined) {
    endCall(kernel, operation, "refused", "no");
    refuse(call.admission, key);
  }
  const net = (): NetEffect => (call.effects > 0 ? "yes" : "no");
  const failed = (error: unknown): never => {
    endCall(kernel, operation, thrownCallResult(generation), net());
    throw error;
  };
  let result: unknown;
  try {
    result = dispatchOperation(kernel, operation, key, args);
  } catch (error) {
    return failed(error);
  }
  if (!isPromiseLike(result)) {
    endCall(kernel, operation, "ok", net());
    return result;
  }
  return result.then((value) => {
    endCall(kernel, operation, "ok", net());
    return value;
  }, failed);
}

/**
 * The session surface: every dispatchable member the backend has, through
 * the kernel. Its facts are the session's as its tables stand now (N15), so
 * building it closes the session to session-level installs.
 *
 * Derived as a transaction session (`deriveTransactionSessionBackend`): the
 * surface forwards every argument unchanged, so the base session's
 * `atomicBatch: "session"` holds while no table is installed. Once one is,
 * the restated capabilities are the session's, already withdrawn.
 */
function typedSurfaceBackend<B extends TransactionBackend>(
  generation: GenerationRecord,
  session: KernelSession<B>,
): B {
  if (generation.backend === session.backend) return session.backend;
  if (isBackendDerivedFrom(generation.backend, session.backend)) {
    return generation.backend;
  }
  throw new CompilerInvariantError(
    "The session surface's backend is not derived from its session backend.",
  );
}

export function sessionSurface<B extends TransactionBackend>(
  kernel: KernelState,
  session: KernelSession<B>,
): B {
  const generation = ownedSession(kernel, session);
  if (generation.surface !== undefined) {
    if (!isBackendDerivedFrom(generation.surface, session.backend)) {
      throw new CompilerInvariantError(
        "The cached session surface is not derived from its session backend.",
      );
    }
    return generation.surface;
  }
  const backend = typedSurfaceBackend(generation, session);
  const table = Object.fromEntries(
    DISPATCH_KEYS.map((key) => [
      key,
      (_next: unknown, ...args: unknown[]) =>
        surfaceCall(kernel, generation, key, args),
    ]),
  );
  const { overlay } = generation;
  const restates = overlay.layers.length > 0;
  const members: Partial<TransactionBackend> = {
    ...overrideTableMembers<TransactionBackend>(backend, table, false),
    ...(restates ? { capabilities: overlay.capabilities } : {}),
  };
  generation.surfaceHandedOut = true;
  const surface = deriveTransactionSessionBackend<TransactionBackend>(
    backend,
    members,
  );
  if (!isBackendDerivedFrom(surface, session.backend)) {
    throw new CompilerInvariantError(
      "The session surface is not derived from its session backend.",
    );
  }
  generation.surface = surface;
  return surface;
}

/**
 * (§15 ruling 7) Later `startCall`s scope to `projection`, which must be
 * derived from the session's backend through `derive-backend.ts`.
 */
export function narrowSessionBackend<B extends TransactionBackend>(
  kernel: KernelState,
  session: KernelSession<B>,
  projection: B,
): void {
  const generation = ownedSession(kernel, session);
  if (!isBackendDerivedFrom(projection, generation.backend)) {
    refuse(REFUSAL.SESSION_BACKEND_NOT_DERIVED);
  }
  generation.backend = projection;
  generation.overlay = sessionOverlayOver(
    projection.capabilities,
    generation.overlay.layers,
  );
}
