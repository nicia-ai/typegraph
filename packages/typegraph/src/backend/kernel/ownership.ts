/**
 * Entry admission of the kernel's own values: every entry takes a session or
 * an operation only if THIS kernel minted it. Anything else is a programming
 * error in the caller (the runtime port refuses another copy's operation
 * before it reaches the kernel, §16.9).
 */
import { CompilerInvariantError } from "../../errors";
import type { KernelOperation, KernelSession } from "./api";
import { GenerationRecord, type KernelState, OperationRecord } from "./records";

export function ownedOperation(
  kernel: KernelState,
  operation: KernelOperation,
): OperationRecord {
  if (OperationRecord.isOwnedBy(operation, kernel)) return operation;
  throw new CompilerInvariantError(
    "A kernel entry was handed an operation this kernel did not mint.",
  );
}

export function ownedSession(
  kernel: KernelState,
  session: KernelSession,
): GenerationRecord {
  if (GenerationRecord.isOwnedBy(session, kernel)) return session;
  throw new CompilerInvariantError(
    "A kernel entry was handed a session this kernel did not open.",
  );
}
