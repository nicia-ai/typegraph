/**
 * The store's one owner of node-row locks (see {@link NodeRowLock}).
 *
 * Every store edge write that inserts or revives a live edge reads its
 * endpoints' liveness here with the `"edgeEndpoint"` lock, and every store
 * node delete reads its row(s) here with the `"delete"` lock before it reads
 * their connected edges. Fused write statements that check endpoint liveness
 * in SQL take the same endpoint lock inside the statement instead. An import
 * run with `validateReferences: false` reads no endpoints at all.
 *
 * Every portable store node update reads the row it is planned from here,
 * with the `"update"` lock, inside the write transaction that issues its row
 * write ({@link lockNodeRow}).
 */
import {
  resolveWriteFencePlan,
  serializesWriters,
  type WriteFenceTarget,
} from "../../backend/capabilities/write-fence";
import {
  type GraphBackend,
  type NodeRow,
  type NodeRowLock,
} from "../../backend/types";

type NodeRowLockMembers = Pick<GraphBackend, "lockNodes" | "getNode"> &
  WriteFenceTarget;

/**
 * Whether a lock of `lock`'s purpose takes a statement of its own. A node
 * update's planning read (`"update"`) is taken everywhere except where the
 * backend's declared write fence admits one writer at a time, whose write
 * transaction already holds the writer slot (SQLite's `BEGIN IMMEDIATE`) when
 * the read runs; there the read stays the plain read the caller would issue
 * anyway, the same skip every other store lock site takes, read from the same
 * owner. The edge-endpoint and delete purposes keep their callers' own rules.
 */
function readsUnlocked(target: WriteFenceTarget, lock: NodeRowLock): boolean {
  return lock === "update" && serializesWriters(resolveWriteFencePlan(target));
}

/**
 * Reads one kind's rows by id — live and tombstoned alike — locked for `lock`
 * until the surrounding transaction ends.
 *
 * A held planning read (`"update"`) that misses an id reads that id once more,
 * through the same locked read, before the caller is told it is absent. Under
 * PostgreSQL READ COMMITTED a locking read that waited on a row another
 * transaction deleted returns no row once that transaction commits, even when
 * the same transaction created the id again: the new row is outside the
 * waiting statement's snapshot, so the read reports absent an id that was
 * present before and after it. The second read runs on a fresh statement
 * snapshot, which holds every row the waited-on transaction committed; only an
 * id it misses too is absent. The extra statement runs only when the first
 * read misses an id, and reads only the missed ids; a read that finds every id
 * issues one statement as before. Every caller of the held read reports
 * absence from what this returns, so each inherits the second read.
 *
 * The second read takes its locks after the first read's, so in a read of
 * several ids a missed id that sorts before a held one is locked out of id
 * order. That needs the id recreated during the first read's wait and then
 * locked by a third session that next waits on a row this read holds; there
 * PostgreSQL aborts one of the two with a deadlock, where without the second
 * read this one would have reported a present id absent. A read of one id
 * cannot invert.
 */
export async function lockNodeRows(
  backend: NodeRowLockMembers,
  graphId: string,
  kind: string,
  ids: readonly string[],
  lock: NodeRowLock,
): Promise<readonly NodeRow[]> {
  if (ids.length === 0) return [];
  const rows = await backend.lockNodes(graphId, kind, ids, lock);
  if (lock !== "update") return rows;
  const found = new Set(rows.map((row) => row.id));
  const missed = [...new Set(ids)].filter((id) => !found.has(id));
  if (missed.length === 0) return rows;
  return [...rows, ...(await backend.lockNodes(graphId, kind, missed, lock))];
}

/**
 * {@link lockNodeRows} for one id.
 *
 * With `"update"` this is THE planning read of a portable node update: the
 * row its merged props, its uniqueness claim plan and its uniqueness probes
 * are all derived from, read inside the write transaction that issues the row
 * write and, where writers do not already serialize, locked until that
 * transaction ends (PostgreSQL `FOR NO KEY UPDATE`). No other session can then
 * update, move, soft-delete or hard-delete the row between this read and the
 * write, so no decision is derived from claims or props the row no longer
 * holds. The write's `version` + `props` predicate stays as the backstop.
 */
export async function lockNodeRow(
  backend: NodeRowLockMembers,
  graphId: string,
  kind: string,
  id: string,
  lock: NodeRowLock,
): Promise<NodeRow | undefined> {
  if (readsUnlocked(backend, lock)) return backend.getNode(graphId, kind, id);
  const rows = await lockNodeRows(backend, graphId, kind, [id], lock);
  return rows.find((row) => row.id === id);
}

/**
 * {@link lockNodeRows}, keyed by id. The locks are taken in code-point order
 * of `id`, so two writers locking overlapping sets cannot each hold one row
 * while waiting on the other. Where an `"update"` read takes no lock
 * ({@link lockNodeRow}), `unlockedRead` is the plain set read the caller would
 * otherwise issue; without one the backend's own ordered read stands in.
 */
export async function lockNodeRowsById(
  backend: NodeRowLockMembers,
  graphId: string,
  kind: string,
  ids: readonly string[],
  lock: NodeRowLock,
  unlockedRead?: () => Promise<ReadonlyMap<string, NodeRow>>,
): Promise<ReadonlyMap<string, NodeRow>> {
  if (unlockedRead !== undefined && readsUnlocked(backend, lock)) {
    return unlockedRead();
  }
  const rows = await lockNodeRows(backend, graphId, kind, ids, lock);
  return new Map(rows.map((row) => [row.id, row]));
}
