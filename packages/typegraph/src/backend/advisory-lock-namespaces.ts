/**
 * The canonical graph-write lock namespace shared by backend SQL fusion and
 * recorded-capture's portable lock statement.
 *
 * This namespace occupies one fixed position in the global lock order. A
 * second spelling would create a disjoint exclusion set, not an optimization.
 */
export const RECORDED_GRAPH_WRITE_ADVISORY_LOCK_NAMESPACE =
  "typegraph:recorded-graph-write";

/**
 * The canonical per-graph identity lock namespace shared by identity mutations
 * and PostgreSQL transactional clears.
 *
 * This namespace occupies Position 2 in the global lock order (after Position 0
 * schema fencing and Position 1 recorded graph write locks, and before Position
 * 3 content-relation locks).
 */
export const IDENTITY_ADVISORY_LOCK_NAMESPACE = "typegraph:identity";

/**
 * The per-allocation lock of the PostgreSQL working-copy manager: every durable
 * operation, delivery mark and destroy on one allocation serializes on it. A
 * namespace of its own keeps its key space disjoint from the graph locks above,
 * whose keys are graph ids.
 */
export const WORKING_COPY_ALLOCATION_ADVISORY_LOCK_NAMESPACE =
  "typegraph:working-copy-allocation";
