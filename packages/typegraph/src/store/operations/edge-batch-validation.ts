/**
 * The in-batch cardinality accounting an edge batch validates against.
 *
 * A batch decides every row before it writes any of them, so a probe that read
 * only the database would let two rows of one batch each see "no conflict" and
 * both land — the in-batch collision. This wrapper is the state that closes
 * that: it overlays the reads a cardinality probe makes (`countEdgesAtEndpoint`,
 * `edgeExistsBetween`) with the rows the batch has already accepted, so row
 * k+1's probe sees rows 1..k and refuses per ROW rather than at the flush.
 *
 * It lives in its own module because it has two callers that reach it from
 * different directions: the store's batch create path
 * ({@link file://./edge-operations.ts prepareEdgeBatchCreates}) and
 * `interchange/import`'s edge slice. One owner of in-batch cardinality
 * accounting, not two implementations — a second copy is exactly how import's
 * edge path came to have none at all.
 *
 * It also caches the batch's endpoint rows, so each row's endpoint check reads
 * its endpoints once, under the edge-endpoint lock (see `node-row-locks.ts`).
 *
 * It is a read overlay only. The CLAIM is issued against the real backend, once
 * per batch, by the caller — a claim against this wrapper would still reach the
 * real target (`deriveBackend` forwards every non-overlaid member) but
 * would be a second, unsorted, per-row claim in addition to the batch's.
 *
 * The pending counters fold over {@link edgeCardinalityAxisReferences} — the same
 * fold the write-time probe and the real claim use — rather than re-spelling
 * each cardinality's rules inline, so a target-only declaration accumulates
 * in-batch pending state exactly as a source-only one always has. Both the
 * write side (`registerPendingEdgeForCardinality`) and the read side
 * (`countEdgesAtEndpointCached`) key a `from`/`to`-shaped axis by the exact
 * tuple `countEdgesAtEndpoint` itself reads — `(graphId, edgeKind, endpoint,
 * endpointKind, endpointId, activeOnly)` — so the two sides cannot drift
 * without one comparison in one function catching it.
 *
 * The module's second overlay, {@link createRetiringEdgeValidationBackend},
 * is the same device pointed the other way: a frame that RETIRES a row and
 * inserts its replacement prepares the replacement against a count the
 * retiring row has already left.
 */
import { deriveBackend } from "../../backend/derive-backend";
import { dispatch } from "../../backend/statements";
import {
  type CountEdgesAtEndpointParams,
  type EdgeRow,
  type GraphBackend,
  type InsertEdgeParams,
  type NodeRow,
  type NodeRowLock,
} from "../../backend/types";
import { compareCodePoints } from "../../utils/compare";
import { encodeTupleKey } from "../../utils/tuple-key";
import {
  axisCountsRow,
  edgeCardinalityAxisReferences,
  type EdgeCardinalityDeclarations,
  edgeCardinalitySpec,
  membershipCountsRow,
} from "../claims/edge-claims";
import { type WriteTarget } from "./write-session";

function buildEdgeEndpointCacheKey(
  graphId: string,
  kind: string,
  id: string,
): string {
  return encodeTupleKey([graphId, kind, id]);
}

function buildEdgeBetweenCacheKey(
  graphId: string,
  edgeKind: string,
  fromKind: string,
  fromId: string,
  toKind: string,
  toId: string,
): string {
  return encodeTupleKey([graphId, edgeKind, fromKind, fromId, toKind, toId]);
}

type EndpointCountScope = Pick<
  CountEdgesAtEndpointParams,
  "graphId" | "edgeKind" | "endpoint" | "endpointKind" | "endpointId"
>;

function endpointCountTuple(scope: EndpointCountScope): readonly string[] {
  return [
    scope.graphId,
    scope.edgeKind,
    scope.endpoint,
    scope.endpointKind,
    scope.endpointId,
  ];
}

/** The key of one endpoint's count, before the active-only choice. */
function buildEndpointKey(scope: EndpointCountScope): string {
  return encodeTupleKey(endpointCountTuple(scope));
}

function buildCountEdgesAtEndpointCacheKey(
  params: CountEdgesAtEndpointParams,
): string {
  const activeOnly = params.activeOnly === true ? "1" : "0";
  return encodeTupleKey([...endpointCountTuple(params), activeOnly]);
}

function incrementPendingCount(counts: Map<string, number>, key: string): void {
  const previous = counts.get(key) ?? 0;
  counts.set(key, previous + 1);
}

export function createEdgeBatchValidationBackend(
  backend: WriteTarget,
): Readonly<{
  backend: WriteTarget;
  registerPendingEdgeForCardinality: (
    insertParams: InsertEdgeParams,
    declarations: EdgeCardinalityDeclarations,
  ) => void;
  seedEndpointRow: (
    graphId: string,
    kind: string,
    id: string,
    row: Awaited<ReturnType<GraphBackend["getNode"]>>,
  ) => void;
  /**
   * Seeds all cardinality probes needed by one batch from a set-oriented edge
   * read. The request lists are explicit so absent sources and absent pairs
   * are cached as zero/false too; otherwise the validation loop would still
   * issue singleton probes for those negative cases.
   */
  seedCardinalityRows: (
    countRequests: readonly CountEdgesAtEndpointParams[],
    uniqueRequests: readonly Parameters<GraphBackend["edgeExistsBetween"]>[0][],
    rows: readonly EdgeRow[],
  ) => void;
}> {
  const endpointCache = new Map<
    string,
    Awaited<ReturnType<GraphBackend["getNode"]>>
  >();
  const countEdgesAtEndpointCache = new Map<string, number>();
  const edgeExistsCache = new Map<string, boolean>();
  const pendingByTarget = new Map<string, number>();
  const pendingUniqueTargets = new Set<string>();

  // Every cached endpoint row was read under the edge-endpoint lock — by the
  // batch's priming pass or by a miss below — so serving a later endpoint
  // check from the cache still answers it under a lock this transaction holds.
  //
  // The overlay reaches the base at most once per invocation, on `lockNodes`
  // alone. The endpoint ids no earlier read cached are locked in ONE call, in
  // code-point order (the order every other locker takes rows in), and an id
  // that call omits is cached as absent, so a later check of it locks nothing.
  // Any other lock passes straight through: its `"update"` retry and miss
  // forwarding belong to the caller's `lockNodeRows`, which already wraps
  // this overlay, and applying them here too would apply one decision twice.
  async function lockNodesCached(
    graphId: string,
    kind: string,
    ids: readonly string[],
    lock: NodeRowLock,
  ): Promise<readonly NodeRow[]> {
    if (lock !== "edgeEndpoint") {
      return dispatch(backend, "lockNodes", graphId, kind, ids, lock);
    }
    const uncached = [...new Set(ids)]
      .filter(
        (id) =>
          !endpointCache.has(buildEdgeEndpointCacheKey(graphId, kind, id)),
      )
      .toSorted((left, right) => compareCodePoints(left, right));
    if (uncached.length > 0) {
      const locked = await dispatch(
        backend,
        "lockNodes",
        graphId,
        kind,
        uncached,
        lock,
      );
      const lockedById = new Map(locked.map((row) => [row.id, row]));
      for (const id of uncached) {
        endpointCache.set(
          buildEdgeEndpointCacheKey(graphId, kind, id),
          lockedById.get(id),
        );
      }
    }
    return ids
      .map((id) =>
        endpointCache.get(buildEdgeEndpointCacheKey(graphId, kind, id)),
      )
      .filter((row): row is NodeRow => row !== undefined);
  }

  // Lets batch preparation prime the endpoint cache from one getNodes
  // round trip per (kind) instead of a per-edge getNode probe for each
  // from/to endpoint — mirrors seedNodeRow in createNodeBatchValidationBackend.
  // Seeding an absent result (`undefined`) is meaningful — it marks the key
  // as known-missing so the per-edge check skips the backend read. An
  // earlier lookup or seed always wins; seeding never overwrites.
  function seedEndpointRow(
    graphId: string,
    kind: string,
    id: string,
    row: Awaited<ReturnType<GraphBackend["getNode"]>>,
  ): void {
    const cacheKey = buildEdgeEndpointCacheKey(graphId, kind, id);
    if (endpointCache.has(cacheKey)) return;
    endpointCache.set(cacheKey, row);
  }

  async function countEdgesAtEndpointCached(
    params: CountEdgesAtEndpointParams,
  ): Promise<number> {
    const cacheKey = buildCountEdgesAtEndpointCacheKey(params);
    let baseCount = countEdgesAtEndpointCache.get(cacheKey);
    if (baseCount === undefined) {
      baseCount = await dispatch(backend, "countEdgesAtEndpoint", params);
      countEdgesAtEndpointCache.set(cacheKey, baseCount);
    }
    const pendingCount = pendingByTarget.get(cacheKey) ?? 0;
    return baseCount + pendingCount;
  }

  async function edgeExistsBetweenCached(
    params: Parameters<GraphBackend["edgeExistsBetween"]>[0],
  ): Promise<boolean> {
    const cacheKey = buildEdgeBetweenCacheKey(
      params.graphId,
      params.edgeKind,
      params.fromKind,
      params.fromId,
      params.toKind,
      params.toId,
    );
    if (pendingUniqueTargets.has(cacheKey)) {
      return true;
    }
    if (edgeExistsCache.has(cacheKey)) {
      return edgeExistsCache.get(cacheKey) ?? false;
    }
    const exists = await dispatch(backend, "edgeExistsBetween", params);
    edgeExistsCache.set(cacheKey, exists);
    return exists;
  }

  /**
   * Folds the row's declaration through {@link edgeCardinalityAxisReferences},
   * exactly as the write-time probe and the real claim do, and records ONE
   * pending entry per applicable axis — a `fromAndTo`-shaped axis (source
   * `unique`) into `pendingUniqueTargets`, a `from`/`to`-shaped one into
   * `pendingByTarget` under the same key `countEdgesAtEndpointCached` reads.
   * An axis that does not count this row (`axisCountsRow`: active-only, and
   * the row states a `validTo`) records nothing, matching the real claim it
   * would never take.
   */
  function registerPendingEdgeForCardinality(
    insertParams: InsertEdgeParams,
    declarations: EdgeCardinalityDeclarations,
  ): void {
    for (const ref of edgeCardinalityAxisReferences(declarations)) {
      if (!axisCountsRow(ref, insertParams)) continue;
      const spec = edgeCardinalitySpec(ref);
      if (spec.keyShape === "fromAndTo") {
        pendingUniqueTargets.add(
          buildEdgeBetweenCacheKey(
            insertParams.graphId,
            insertParams.kind,
            insertParams.fromKind,
            insertParams.fromId,
            insertParams.toKind,
            insertParams.toId,
          ),
        );
        continue;
      }
      const endpoint = spec.keyShape;
      const { endpointKind, endpointId } =
        endpoint === "from" ?
          {
            endpointKind: insertParams.fromKind,
            endpointId: insertParams.fromId,
          }
        : { endpointKind: insertParams.toKind, endpointId: insertParams.toId };
      const key = buildCountEdgesAtEndpointCacheKey({
        graphId: insertParams.graphId,
        edgeKind: insertParams.kind,
        endpoint,
        endpointKind,
        endpointId,
        activeOnly: spec.holderLiveness === "liveAndActive",
      });
      incrementPendingCount(pendingByTarget, key);
    }
  }

  function seedCardinalityRows(
    countRequests: readonly CountEdgesAtEndpointParams[],
    uniqueRequests: readonly Parameters<GraphBackend["edgeExistsBetween"]>[0][],
    rows: readonly EdgeRow[],
  ): void {
    const counts = new Map<string, Readonly<{ all: number; active: number }>>();
    const pairs = new Set<string>();
    for (const row of rows) {
      if (row.deleted_at !== undefined) continue;
      const active =
        membershipCountsRow("openRows", { validTo: row.valid_to }) ? 1 : 0;
      for (const endpoint of ["from", "to"] as const) {
        const endpointKey = buildEndpointKey({
          graphId: row.graph_id,
          edgeKind: row.kind,
          endpoint,
          endpointKind: endpoint === "from" ? row.from_kind : row.to_kind,
          endpointId: endpoint === "from" ? row.from_id : row.to_id,
        });
        const previous = counts.get(endpointKey) ?? { all: 0, active: 0 };
        counts.set(endpointKey, {
          all: previous.all + 1,
          active: previous.active + active,
        });
      }
      pairs.add(
        buildEdgeBetweenCacheKey(
          row.graph_id,
          row.kind,
          row.from_kind,
          row.from_id,
          row.to_kind,
          row.to_id,
        ),
      );
    }
    for (const params of countRequests) {
      const endpointCounts = counts.get(buildEndpointKey(params));
      const count =
        params.activeOnly === true ?
          (endpointCounts?.active ?? 0)
        : (endpointCounts?.all ?? 0);
      countEdgesAtEndpointCache.set(
        buildCountEdgesAtEndpointCacheKey(params),
        count,
      );
    }
    for (const params of uniqueRequests) {
      const exists = pairs.has(
        buildEdgeBetweenCacheKey(
          params.graphId,
          params.edgeKind,
          params.fromKind,
          params.fromId,
          params.toKind,
          params.toId,
        ),
      );
      edgeExistsCache.set(
        buildEdgeBetweenCacheKey(
          params.graphId,
          params.edgeKind,
          params.fromKind,
          params.fromId,
          params.toKind,
          params.toId,
        ),
        exists,
      );
    }
  }

  const validationBackend = deriveBackend(backend, {
    lockNodes: lockNodesCached,
    countEdgesAtEndpoint: countEdgesAtEndpointCached,
    edgeExistsBetween: edgeExistsBetweenCached,
  } satisfies Partial<WriteTarget>);

  return {
    backend: validationBackend,
    registerPendingEdgeForCardinality,
    seedEndpointRow,
    seedCardinalityRows,
  };
}

/**
 * Whether `countEdgesAtEndpoint(params)` counts `row`: the row-level rendering
 * of the exact predicate that read applies — same graph, edge kind, and
 * endpoint column pair, not deleted, and open-ended when the read is
 * `activeOnly`. Kept beside the cache key above, which mirrors the same
 * tuple, so the two renderings of one read live in one place.
 */
function countEdgesAtEndpointIncludes(
  params: CountEdgesAtEndpointParams,
  row: Pick<
    EdgeRow,
    | "graph_id"
    | "kind"
    | "from_kind"
    | "from_id"
    | "to_kind"
    | "to_id"
    | "deleted_at"
    | "valid_to"
  >,
): boolean {
  const [endpointKind, endpointId] =
    params.endpoint === "from" ?
      [row.from_kind, row.from_id]
    : [row.to_kind, row.to_id];
  return (
    row.graph_id === params.graphId &&
    row.kind === params.edgeKind &&
    endpointKind === params.endpointKind &&
    endpointId === params.endpointId &&
    row.deleted_at === undefined &&
    membershipCountsRow(params.activeOnly === true ? "openRows" : "allRows", {
      validTo: row.valid_to,
    })
  );
}

/**
 * A row a frame retires before its inserts land, and how: soft-deleted
 * (`"delete"`, a `population: "one"` incumbent), or its window ended at
 * `validTo` (`"endWindow"`, a `population: "oneActive"` incumbent).
 */
export type RetiringEdge =
  | Readonly<{ row: EdgeRow; retire: "delete" }>
  | Readonly<{ row: EdgeRow; retire: "endWindow"; validTo: string }>;

/**
 * Whether `countEdgesAtEndpoint(params)` stops counting `retiring.row` once
 * its retire lands: it counts the row now, and does not count the row's
 * retired state. A deleted row leaves every count; an ended row leaves only
 * a count that admits open rows alone (`activeOnly`) and stays in every
 * other — it is still a live row of the edge kind.
 */
function retireLeavesCount(
  params: CountEdgesAtEndpointParams,
  retiring: RetiringEdge,
): boolean {
  if (!countEdgesAtEndpointIncludes(params, retiring.row)) return false;
  if (retiring.retire === "delete") return true;
  return !countEdgesAtEndpointIncludes(params, {
    ...retiring.row,
    valid_to: retiring.validTo,
  });
}

/**
 * The frame's write target as a replacement edge's preparation must read it:
 * with `retiring` — the rows this same frame retires AFTER the preparation
 * and BEFORE the inserts — already in their retired state in every endpoint
 * count it holds.
 *
 * `reparent`'s replace arm (`prepareCompositionAttachmentMoves`,
 * `node-operations.ts`) is the caller, with the incumbent of every move in
 * its batch: preparing the replacement before the
 * incumbent is retired is what keeps a refusal the preparation raises
 * (cardinality, acyclicity, invalid edge props) from leaving the part
 * detached when the caller catches it inside an enclosing transaction, and
 * preparing it against the raw count would refuse every move whose incumbent
 * realizes the same edge kind — the incumbent still counts against the
 * part's own cardinality until it is retired. Subtracting exactly the rows
 * whose retire takes them out of a count ({@link retireLeavesCount}) yields
 * the count the inserts and their claims will see: a `population: "one"`
 * incumbent is soft-deleted and leaves every count; a `population:
 * "oneActive"` incumbent has its window ended, so it leaves an active-only
 * count but still occupies a count of every live row — a whole-side `one`
 * bound on the same realizing edge, say — exactly as the claim taken at the
 * insert will find it.
 *
 * `edgeExistsBetween` is deliberately not overlaid: an incumbent that shared
 * the replacement's `(kind, from, to)` would be the same attachment, which
 * the decision reports as `"satisfied"` and never replaces.
 */
export function createRetiringEdgeValidationBackend(
  target: WriteTarget,
  retiring: readonly RetiringEdge[],
): WriteTarget {
  if (retiring.length === 0) return target;
  return deriveBackend(target, {
    countEdgesAtEndpoint: async (
      params: CountEdgesAtEndpointParams,
    ): Promise<number> => {
      const count = await dispatch(target, "countEdgesAtEndpoint", params);
      const leaving = retiring.filter((edge) =>
        retireLeavesCount(params, edge),
      );
      return count - leaving.length;
    },
  } satisfies Partial<WriteTarget>);
}

/**
 * The frame's write target as a SET of edge row writes is judged against
 * before any of them lands: a frame that prepares every write first and issues
 * them afterwards registers each row's transition as soon as that row is
 * prepared, so the next row's cardinality and composition probes count the
 * population the earlier writes will leave, not the stored one.
 *
 * A registered transition takes the row's STORED state out of every endpoint
 * count it was in and puts its state after the write into every count that
 * state is in — through {@link countEdgesAtEndpointIncludes}, the row-level
 * rendering of the read itself, so the overlay cannot count a row the read
 * would not. A row the frame is about to INSERT registers with no stored
 * state, and a row written twice keeps its stored state and only its latest
 * one. `edgeExistsBetween` counts live rows, which an update can only add to
 * (no update soft-deletes), so it answers the stored read or any live row a
 * transition leaves on the pair.
 *
 * This generalizes {@link createRetiringEdgeValidationBackend} (a transition
 * whose later state counts nowhere) and the pending inserts of
 * {@link createEdgeBatchValidationBackend} (a transition with no stored state)
 * to the writes that do both: a resurrection or window reopen enters a count,
 * a window end leaves one.
 */
export function createEdgeTransitionValidationBackend(
  target: WriteTarget,
): Readonly<{
  backend: WriteTarget;
  registerEdgeTransition: (stored: EdgeRow | undefined, after: EdgeRow) => void;
}> {
  const transitions = new Map<
    string,
    Readonly<{ stored: EdgeRow | undefined; after: EdgeRow }>
  >();

  function registerEdgeTransition(
    stored: EdgeRow | undefined,
    after: EdgeRow,
  ): void {
    const earlier = transitions.get(after.id);
    transitions.set(after.id, {
      stored: earlier === undefined ? stored : earlier.stored,
      after,
    });
  }

  const backend = deriveBackend(target, {
    countEdgesAtEndpoint: async (
      params: CountEdgesAtEndpointParams,
    ): Promise<number> => {
      const storedCount = await dispatch(
        target,
        "countEdgesAtEndpoint",
        params,
      );
      const pendingDelta = [...transitions.values()].reduce(
        (delta, { stored, after }) =>
          delta -
          ((
            stored !== undefined && countEdgesAtEndpointIncludes(params, stored)
          ) ?
            1
          : 0) +
          (countEdgesAtEndpointIncludes(params, after) ? 1 : 0),
        0,
      );
      return storedCount + pendingDelta;
    },
    edgeExistsBetween: async (params): Promise<boolean> => {
      for (const { after } of transitions.values()) {
        if (
          after.graph_id === params.graphId &&
          after.kind === params.edgeKind &&
          after.from_kind === params.fromKind &&
          after.from_id === params.fromId &&
          after.to_kind === params.toKind &&
          after.to_id === params.toId &&
          after.deleted_at === undefined
        ) {
          return true;
        }
      }
      return dispatch(target, "edgeExistsBetween", params);
    },
  } satisfies Partial<WriteTarget>);

  return { backend, registerEdgeTransition };
}
