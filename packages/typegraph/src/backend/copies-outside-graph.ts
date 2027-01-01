/**
 * Names of storage in a graph's own database that can hold a copy of its data
 * outside the graph's rows. Each is written by a module that `Store` does not
 * load (graph merge, the PostgreSQL working-copy manager), and read by
 * `store.erase()`, which reports them.
 */

/** The PostgreSQL working-copy manager's list of allocations. */
export const WORKING_COPY_LEDGER_TABLE = "typegraph_working_copy_allocations";

/** The node kind holding one persisted merge contribution. */
export const MERGE_PROVENANCE_KIND = "Provenance";

/**
 * Derives the sidecar graph id for a target graph. Suffixing the target's own id
 * keeps each target graph's provenance in its own `graphId`-namespaced tables on a
 * shared backend, while a single `Provenance` schema serves all of them.
 */
export function provenanceGraphId(targetGraphId: string): string {
  return `${targetGraphId}::merge-provenance`;
}
