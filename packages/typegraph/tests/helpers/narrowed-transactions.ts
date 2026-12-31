/**
 * A backend whose every transaction is narrowed or decorated, which is how a
 * test takes one optional member away from the store or watches it.
 */
import {
  deriveBackend,
  projectBackendWithout,
} from "../../src/backend/derive-backend";
import type { GraphBackend, TransactionBackend } from "../../src/backend/types";

/** `root`, with every transaction it opens passed through `narrow`. */
export function withTransactions(
  root: GraphBackend,
  narrow: (target: TransactionBackend) => TransactionBackend,
): GraphBackend {
  return deriveBackend(root, {
    transaction: (run, options) =>
      root.transaction((target) => run(narrow(target)), options),
  });
}

/** `root` without the optional `member`, inside its transactions too. */
export function withoutMember(
  root: GraphBackend,
  member: "updateEdgePropsBatch" | "updateResolvedNodesBatch",
): GraphBackend {
  return withTransactions(
    projectBackendWithout(root, [member]),
    (target) => projectBackendWithout(target, [member]),
  );
}
