/**
 * Shared node-row fetching.
 *
 * Both collection reads (`getByIds`) and declared-index lookup hydration need
 * to fetch many node rows by id, preferring the backend's batch `getNodes`
 * and falling back to parallel `getNode` calls. Centralizing the fetch
 * mechanics keeps the two paths from drifting; each caller layers its own
 * filtering (temporal mode vs. live-only) on top.
 */
import { bindExtraIfReachable } from "../backend/capabilities/bind";
import { BATCH_POINT_READ } from "../backend/capabilities/bundle-registry";
import { type BundleVerdictOf } from "../backend/capabilities/resolve";
import { dispatch, type KeyedSource } from "../backend/statements";
import { type NodeRow as BackendNodeRow } from "../backend/types";
import { getRowsByIds } from "./row-fetch";

/** The keyed statement source {@link getNodeRowsByIds} reads through. */
export type NodeBatchReadSource = KeyedSource<"getNode" | "getNodes">;

/**
 * Fetches node rows by id into a Map keyed by id. Uses `getNodes` when
 * available, otherwise issues parallel `getNode` calls for the distinct ids.
 * Missing ids are simply absent from the returned Map. `verdict` is the
 * threaded `batchPointRead` verdict (`"node batch fetch"` operation) — bound
 * off `source`, the source the call executes through, never re-resolved here.
 */
export async function getNodeRowsByIds(
  source: NodeBatchReadSource,
  verdict: BundleVerdictOf<typeof BATCH_POINT_READ>,
  graphId: string,
  kind: string,
  ids: readonly string[],
): Promise<Map<string, BackendNodeRow>> {
  const bound = bindExtraIfReachable(
    source,
    verdict.extras.getNodes,
    BATCH_POINT_READ.id,
  );
  return getRowsByIds(ids, {
    batch:
      bound === undefined ? undefined : (
        (batchIds) => bound.getNodes(graphId, kind, batchIds)
      ),
    one: (id) => dispatch(source, "getNode", graphId, kind, id),
  });
}
