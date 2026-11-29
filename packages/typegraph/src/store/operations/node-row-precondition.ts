/**
 * What a node row write states of the row it was decided from, and the one
 * refusal for a backend that cannot apply it.
 *
 * Every store node update is a read-then-write pair: its props are merged
 * over, and its uniqueness claim transition planned from, the row it read.
 * Under PostgreSQL READ COMMITTED (and on any backend that runs the read and
 * the write as separate statements) another session can commit a write to the
 * same row in between. An UPDATE predicated on identity alone then writes
 * props and claims decided from a row that is no longer there: a row holding
 * one unique value while its claim names another, and a duplicate admitted.
 *
 * The row's `version` alone does not identify what was read: a node hard
 * deleted and created again under the same id starts again at version 1, and
 * within one millisecond of the application clock its `created_at`,
 * `updated_at` and `valid_from` equal the first incarnation's too. No column
 * the row carries tells two such incarnations apart. So the write states what
 * its decisions were DERIVED from instead: the version and the stored props it
 * read. A row that holds other props matches nothing, and the caller's
 * recovery re-reads and decides again; a row recreated with the same props is,
 * for every decision the write made, the row that was read, and the write is
 * correct on it.
 */
import {
  type BackendCapabilities,
  type NodeRow,
  rowPropsToJsonText,
} from "../../backend/types";
import { ConfigurationError } from "../../errors";

/** The read-row conjunction a node row write carries in its own `WHERE`. */
export type NodeRowPrecondition = Readonly<{
  expectedVersion: number;
  expectedProps: string;
}>;

/**
 * Refuses a node update through a backend that has not declared it applies
 * {@link NodeRowPrecondition} (`capabilities.nodeUpdatePrecondition`).
 *
 * Declared data, checked before the write issues a statement, rather than an
 * observation after it: a check of the returned row runs once the row is
 * written, and a caller that catches the refusal inside `store.transaction()`
 * would commit that write. The update entry points call this on the backend
 * they were handed before they open their frame; {@link nodeRowPrecondition}
 * calls it again on the transaction target each write actually runs on.
 */
export function assertNodeUpdatePreconditionSupported(
  backend: Readonly<{ capabilities: BackendCapabilities }>,
): void {
  const declared = backend.capabilities.nodeUpdatePrecondition;
  if (declared === "version-and-props" || declared === "held-read") return;
  throw new ConfigurationError(
    'This backend does not declare capabilities.nodeUpdatePrecondition ("version-and-props" or "held-read"), so a node update cannot be bound to the row it was planned from.',
    {
      code: "NODE_UPDATE_PRECONDITION_UNSUPPORTED",
      operation: "updateNode",
      capability: "nodeUpdatePrecondition",
    },
    {
      suggestion:
        "Make the backend's updateNode add `version = expectedVersion AND props = expectedProps` to its UPDATE's WHERE clause whenever they are present (and updateResolvedNodesBatch per entry), then declare capabilities.nodeUpdatePrecondition: \"version-and-props\".",
    },
  );
}

/**
 * THE one owner of what a node row write states of `existing`, the row its
 * caller read and decided the write from. Refuses first on a backend that
 * cannot apply it, so no statement of the write runs on one.
 */
export function nodeRowPrecondition(
  backend: Readonly<{ capabilities: BackendCapabilities }>,
  existing: NodeRow,
): NodeRowPrecondition {
  assertNodeUpdatePreconditionSupported(backend);
  return {
    expectedVersion: existing.version,
    expectedProps: rowPropsToJsonText(existing.props),
  };
}

/**
 * The backstop for a backend that declares the capability and does not
 * honor it. Every store update increments the version by one, so a returned
 * row whose version is not exactly one past `existing.version` was written
 * over a newer row (or by a backend that does not increment the version).
 *
 * Called AFTER the claim transition completes, never inside its gated write:
 * the row has been written, and a refusal from inside the gate would make the
 * transition give back the claims for the props the row now holds. Raised
 * here, the row and its claims agree with each other, and the error rolls the
 * write's transaction back unless the caller catches it. It cannot see a
 * backend that ignored only `expectedProps`; the declaration is the contract.
 */
export function assertRowVersionHonored(existing: NodeRow, row: NodeRow): void {
  if (row.version === existing.version + 1) return;
  throw new ConfigurationError(
    `The backend's updateNode wrote ${existing.kind} "${existing.id}" at version ${String(row.version)}, but the store planned the write from version ${String(existing.version)}: it declares capabilities.nodeUpdatePrecondition but did not apply UpdateNodeParams.expectedVersion, so the write may have replaced a newer row.`,
    {
      operation: "updateNode",
      kind: existing.kind,
      id: existing.id,
      expectedVersion: existing.version,
      returnedVersion: row.version,
    },
    {
      suggestion:
        "A backend that declares capabilities.nodeUpdatePrecondition must add `version = expectedVersion AND props = expectedProps` to its UPDATE's WHERE clause whenever they are present.",
    },
  );
}
