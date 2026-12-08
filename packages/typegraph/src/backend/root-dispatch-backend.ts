import type { KernelOperation } from "./kernel/api";
import type { GraphBackend } from "./types";

/** The derived member target of one root overlay's kernel operation. */
const ROOT_DISPATCH_BACKENDS = new WeakMap<KernelOperation, GraphBackend>();

export function bindRootDispatchBackend(
  operation: KernelOperation,
  backend: GraphBackend,
): void {
  ROOT_DISPATCH_BACKENDS.set(operation, backend);
}

export function rootDispatchBackendOf(
  operation: KernelOperation,
): GraphBackend | undefined {
  return ROOT_DISPATCH_BACKENDS.get(operation);
}
