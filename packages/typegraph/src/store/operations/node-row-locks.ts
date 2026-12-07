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
import { type BATCH_POINT_READ } from "../../backend/capabilities/bundle-registry";
import {
  type NodeRowLockPlan,
  resolveNodeRowLockPlan,
} from "../../backend/capabilities/node-row-lock-plan";
import { type BundleVerdictOf } from "../../backend/capabilities/resolve";
import { transactionReplayRequired } from "../../backend/capabilities/retried-unit";
import {
  dispatch,
  fenceTargetOf,
  operationWriteFencePlan,
  type StatementSource,
} from "../../backend/statements";
import { type NodeRow, type NodeRowLock } from "../../backend/types";
import { compareCodePoints } from "../../utils/compare";
import {
  doomNativeTransaction,
  resolveNativeTransactionState,
} from "../native-transaction-state";
import { getNodeRowsByIds } from "../node-fetch";
import { type OperationEntry } from "../operation-scope";
import { getRowsByIds } from "../row-fetch";

type BatchPointRead = BundleVerdictOf<typeof BATCH_POINT_READ>;

/** THE row-lock plan for statements that go through `source`. */
function rowLockPlanOf(source: StatementSource): NodeRowLockPlan {
  return resolveNodeRowLockPlan(operationWriteFencePlan(source));
}

/**
 * Whether a lock of `lock`'s purpose takes a statement of its own. A node
 * update's planning read (`"update"`) is taken everywhere except where the
 * backend's declared write fence admits one writer at a time, whose write
 * transaction already holds the writer slot (SQLite's `BEGIN IMMEDIATE`) when
 * the read runs; there the read stays the plain read the caller would issue
 * anyway, the same skip every other store lock site takes, read from the same
 * owner. The edge-endpoint and delete purposes keep their callers' own rules.
 */
function readsUnlocked(plan: NodeRowLockPlan, lock: NodeRowLock): boolean {
  return lock === "update" && plan.kind === "none";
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
 * A miss below an id already held takes a plain point read only. If it
 * sees a replacement, the current transaction must restart: acquiring the
 * replacement's lock here can deadlock with a writer holding it and waiting
 * on the higher id. A lower id still absent is safe to report absent. Where
 * the backend fences names (including names without rows) it already owns
 * the lower key before the first read and can safely repeat that read.
 */
export async function lockNodeRows(
  source: StatementSource,
  graphId: string,
  kind: string,
  ids: readonly string[],
  lock: NodeRowLock,
  batchPointRead?: BatchPointRead,
  /** @internal This `source`'s already-resolved write fence plan. */
  resolvedPlan?: NodeRowLockPlan,
): Promise<readonly NodeRow[]> {
  if (ids.length === 0) return [];
  const rows = await dispatch(source, "lockNodes", graphId, kind, ids, lock);
  if (lock !== "update") return rows;
  const found = new Set(rows.map((row) => row.id));
  const missed = [...new Set(ids)].filter((id) => !found.has(id));
  if (missed.length === 0) return rows;
  let highest: string | undefined;
  for (const { id } of rows) {
    if (highest === undefined || compareCodePoints(highest, id) < 0) {
      highest = id;
    }
  }
  const retry =
    (
      highest !== undefined &&
      (resolvedPlan ?? rowLockPlanOf(source)).kind === "row-lock"
    ) ?
      await forwardRowLockMisses(
        source,
        graphId,
        kind,
        missed,
        highest,
        batchPointRead,
      )
    : missed;
  if (retry.length === 0) return rows;
  return [
    ...rows,
    ...(await dispatch(source, "lockNodes", graphId, kind, retry, lock)),
  ];
}

/** Never wait for a row that sorts behind a lock this transaction holds. */
async function forwardRowLockMisses(
  source: StatementSource,
  graphId: string,
  kind: string,
  missed: readonly string[],
  highestHeld: string,
  batchPointRead: BatchPointRead | undefined,
): Promise<readonly string[]> {
  const lower: string[] = [];
  const higher: string[] = [];
  for (const id of missed) {
    (compareCodePoints(id, highestHeld) < 0 ? lower : higher).push(id);
  }
  if (lower.length === 0) return higher;

  const visible =
    batchPointRead === undefined ?
      await getRowsByIds(lower, {
        one: (id) => dispatch(source, "getNode", graphId, kind, id),
      })
    : await getNodeRowsByIds(source, batchPointRead, graphId, kind, lower);
  if (visible.size === 0) return higher;
  const error = transactionReplayRequired(
    "ordered node-row planning read",
    `A ${kind} row reappeared below held row "${highestHeld}". Retry from a fresh transaction to lock it in the correct order.`,
  );
  doomNativeTransaction(
    resolveNativeTransactionState(fenceTargetOf(source)),
    error,
  );
  throw error;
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
  source: StatementSource,
  graphId: string,
  kind: string,
  id: string,
  lock: NodeRowLock,
): Promise<NodeRow | undefined> {
  const plan = lock === "update" ? rowLockPlanOf(source) : undefined;
  if (plan !== undefined && readsUnlocked(plan, lock)) {
    return dispatch(source, "getNode", graphId, kind, id);
  }
  const rows = await lockNodeRows(
    source,
    graphId,
    kind,
    [id],
    lock,
    undefined,
    plan,
  );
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
  source: StatementSource,
  graphId: string,
  kind: string,
  ids: readonly string[],
  lock: NodeRowLock,
  unlockedRead?: () => Promise<ReadonlyMap<string, NodeRow>>,
  batchPointRead?: BatchPointRead,
): Promise<ReadonlyMap<string, NodeRow>> {
  const plan =
    unlockedRead !== undefined && lock === "update" ?
      rowLockPlanOf(source)
    : undefined;
  if (
    unlockedRead !== undefined &&
    plan !== undefined &&
    readsUnlocked(plan, lock)
  ) {
    return unlockedRead();
  }
  const rows = await lockNodeRows(
    source,
    graphId,
    kind,
    ids,
    lock,
    batchPointRead,
    plan,
  );
  return new Map(rows.map((row) => [row.id, row]));
}

/**
 * THE owner of a write's row-before-claim order across kinds: holds, with the
 * `"update"` lock ({@link lockNodeRowsById}), every row of `rowsByKind` —
 * kind by kind in code-point order, ids in code-point order within a kind —
 * and returns the rows held, by kind and id. A write that takes several
 * claims, or writes several rows planned from reads, calls this after its
 * fences and before its first claim, so a writer that holds one of these rows
 * while it waits on a key this write would claim finds this write waiting on
 * the row, not holding the key: every node writer takes rows before claims.
 *
 * Each inner map names an id and the row the caller read for it without a
 * hold, or `undefined` where it read none. Where the read takes no lock
 * ({@link lockNodeRow}) those rows stand, since the write transaction has
 * held the writer slot since they were read.
 */
export async function holdNodeRowsByKind(
  operation: OperationEntry,
  graphId: string,
  rowsByKind: ReadonlyMap<string, ReadonlyMap<string, NodeRow | undefined>>,
  batchPointRead: BatchPointRead,
): Promise<ReadonlyMap<string, ReadonlyMap<string, NodeRow>>> {
  const held = new Map<string, ReadonlyMap<string, NodeRow>>();
  const kinds = [...rowsByKind.keys()].toSorted((left, right) =>
    compareCodePoints(left, right),
  );
  for (const kind of kinds) {
    const rows = rowsByKind.get(kind) ?? new Map<string, NodeRow | undefined>();
    if (rows.size === 0) continue;
    const read = new Map(
      [...rows].flatMap(([id, row]) =>
        row === undefined ? [] : [[id, row] as const],
      ),
    );
    held.set(
      kind,
      await lockNodeRowsById(
        operation,
        graphId,
        kind,
        [...rows.keys()],
        "update",
        () => Promise.resolve(read),
        batchPointRead,
      ),
    );
  }
  return held;
}

/** `rows` grouped as {@link holdNodeRowsByKind} takes them. */
export function groupNodeRowsByKind(
  rows: readonly NodeRow[],
): ReadonlyMap<string, ReadonlyMap<string, NodeRow>> {
  const byKind = new Map<string, Map<string, NodeRow>>();
  for (const row of rows) {
    const ofKind = byKind.get(row.kind) ?? new Map<string, NodeRow>();
    ofKind.set(row.id, row);
    byKind.set(row.kind, ofKind);
  }
  return byKind;
}
