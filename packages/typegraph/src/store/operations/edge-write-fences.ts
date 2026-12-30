/**
 * The write-side half of an edge's identity fence: what a kind-predicated
 * UPDATE means when it matched nothing, and the internal signal that verdict
 * produces.
 *
 * ## Why this is not in `edge-identity.ts`
 *
 * That module is the pure predicate — it compares an expectation against a row
 * and throws, and it imports nothing but the error types. The diagnosis below
 * is a different job: it READS the backend, classifies a
 * `DatabaseOperationError` raised by a write, and re-derives the predicate's
 * verdict against what it finds. Putting it there would give the identity
 * predicate a backend dependency and a write-error dependency it does not have
 * today, on the module every edge read path already imports.
 *
 * ## Why it is caller-applied, not part of the session
 *
 * The store and interchange import interpret a zero-row edge UPDATE
 * DIFFERENTLY, and both readings are deliberate: the store re-reads and either
 * converges on the row that is actually there or refuses with a typed error,
 * while import records a per-row conflict and continues to the next row. A
 * fused write unit owns the row, its fences and its sidecars — not one recovery
 * policy for every caller. So `session.reviseEdge` issues the write and lets
 * the backend's error propagate, and this wrapper is applied by the caller that
 * wants the store's reading of it.
 */
import { type EdgeRow, type GraphReadBackend } from "../../backend/types";
import { DatabaseOperationError, EdgeNotFoundError } from "../../errors";
import {
  assertEdgeIdentityMatches,
  type EdgeIdentityExpectation,
  edgeIdentityFromRow,
} from "./edge-identity";

/**
 * Internal signal: the edge is still there and still this edge, but not the row
 * the update was planned from.
 *
 * Never returned to a caller. The store's converge-and-retry loop is the only
 * code that catches it, and it does so to re-read and re-judge rather than to
 * report anything.
 */
export class EdgeUpdateTargetMoved extends Error {
  constructor(kind: string, id: string) {
    super(
      `The ${kind} edge "${id}" was replaced between this update's read and ` +
        `its write; re-resolving it. This is internal and is never returned ` +
        `to a caller.`,
    );
    this.name = "EdgeUpdateTargetMoved";
  }
}

function isEdgeUpdateNoRowError(
  error: unknown,
): error is DatabaseOperationError {
  return (
    error instanceof DatabaseOperationError &&
    error.details.operation === "update" &&
    error.details.entity === "edge" &&
    error.details.reason === "no_row_returned"
  );
}

/**
 * Reports a kind-predicated edge UPDATE that matched nothing.
 *
 * With the expected kind in the statement's `WHERE`, "no row returned" is no
 * longer only "the row vanished" — it is also "the id now resolves to a
 * different edge" (or "the row was tombstoned", for a non-resurrecting
 * update). Only this failure path pays the extra read, and it re-derives the
 * SAME verdict the pre-write check would have reached, through the same single
 * owner ({@link assertEdgeIdentityMatches}), so the caller cannot tell which of
 * the two raised it.
 *
 * A row that is present, live and still this edge is never "not found",
 * whatever the write asserted: a peer changed the props or window it was
 * planned from, or hard-deleted the row and created the same edge again, which
 * an UPDATE that waited on the old row cannot see. `revives` says the write
 * clears `deleted_at`, so a row that is still tombstoned was also a target it
 * could have matched.
 */
export async function withUnmatchedEdgeUpdateRefusal(
  graphId: string,
  target: Pick<GraphReadBackend, "getEdge">,
  id: string,
  expected: EdgeIdentityExpectation,
  revives: boolean,
  write: () => Promise<EdgeRow>,
): Promise<EdgeRow> {
  try {
    return await write();
  } catch (error) {
    if (!isEdgeUpdateNoRowError(error)) throw error;
    const current = await target.getEdge(graphId, id);
    if (current !== undefined) {
      assertEdgeIdentityMatches(
        id,
        expected,
        edgeIdentityFromRow(current),
        "update",
      );
      // It is this edge and the update could have matched it, so the update was
      // planned from a row that is no longer there. The caller above converges
      // on the row that is.
      if (current.deleted_at === undefined || revives) {
        throw new EdgeUpdateTargetMoved(expected.kind, id);
      }
    }
    // The row is gone, or still this edge but tombstoned by a concurrent
    // delete (a non-resurrecting UPDATE carries `deleted_at IS NULL`). Either
    // way the edge this update was for no longer exists to update.
    throw new EdgeNotFoundError(expected.kind, id);
  }
}
