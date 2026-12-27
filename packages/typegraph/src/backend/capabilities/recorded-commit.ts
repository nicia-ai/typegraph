/**
 * The recorded-commit capability: how many of a recorded commit's steps an
 * engine can run in one statement, declared as `capabilities.recordedCommit`.
 *
 * A recorded commit allocates one revision per graph and transaction, and
 * stamps every history row the transaction wrote with it. That revision is the
 * obligation. The number of statements it takes is not, so an engine declares
 * what it can fuse and TypeGraph runs the rest one statement at a time.
 */
import { type BackendCapabilities } from "../types";

/**
 * - `"per-step"`: every step is a statement of its own. The portable sequence,
 *   what an absent declaration means, and what the other levels fall back to.
 * - `"atomic-clock"`: `UPDATE ... SET ... WHERE ... RETURNING` advances the
 *   clock from the latest version of its row, never from an earlier snapshot,
 *   and returns nothing when the `WHERE` declines. Its `WHERE` and `RETURNING`
 *   accept a subquery on another table.
 * - `"single-statement"`: the above, and `WITH` accepts data-modifying
 *   statements that all run to completion whether or not they are read, that
 *   see one statement snapshot (so none sees another's writes), and that read
 *   each other through `RETURNING` and `UPDATE ... FROM`. An `INSERT ... SELECT` over a `UNION ALL`
 *   types an untyped parameter from the first arm's column.
 */
export type RecordedCommitExecution =
  "per-step" | "atomic-clock" | "single-statement";

/** THE reading of the declaration. Without `RETURNING` neither level holds. */
export function resolveRecordedCommitExecution(
  target: Readonly<{ capabilities: BackendCapabilities }>,
): RecordedCommitExecution {
  return target.capabilities.returning === false ?
      "per-step"
    : (target.capabilities.recordedCommit ?? "per-step");
}
