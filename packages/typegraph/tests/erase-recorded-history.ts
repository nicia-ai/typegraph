/**
 * An erasure of recorded history as test SQL, for what `store.erase()` does not
 * do and its consumers must still honour: a graph without recorded relations,
 * whose journal it erases, a commit that also keeps a row of another subject at
 * the erasing revision, and a control that raises no floor. It follows
 * `EraseLock`, `EraseFind` and `EraseCommit` of `specs/HistoryErasure.tla`.
 */
import type { GraphBackend } from "../src";
import { RECORDED_ERASURE_FLOOR_COLUMN } from "../src/backend/recorded-storage";
import {
  createRecordedInstant,
  parseRecordedInstant,
  RECORDED_MAX_REVISION,
} from "../src/core/temporal";
import {
  resolveRevisionChangesTableName,
  type SqlSchema,
} from "../src/query/compiler/schema";
import { sql, type SqlFragment } from "../src/query/sql-fragment";
import { asCompiledWriteRowsSql } from "../src/query/sql-intent";
import {
  enterOperation,
  openTransactionSession,
} from "../src/store/operation-scope";
import {
  lockRecordedGraphWrite,
  readRecordedClock,
} from "../src/store/recorded-capture";
import { requireDefined } from "../src/utils/presence";

type NodeKey = Readonly<{ kind: string; id: string }>;

export type EraseOptions = Readonly<{
  /**
   * A node whose live row and open interval end in the same commit. Its history
   * is kept, so the erasing revision keeps a recorded row.
   */
  alsoDelete?: NodeKey;
  /**
   * Edges of the subject that were deleted before. The journal names an edge
   * without its endpoints, so a graph that keeps no history holds nothing that
   * ties their entries to the subject.
   */
  deletedEdges?: readonly string[];
  /** What a failing control leaves out. */
  without?: "floor";
}>;

/**
 * Removes `subject`, its incident edges and every recorded row and journal entry
 * of them, and raises the graph's erasure floor to the erasing revision. Returns
 * that revision, or `undefined` when nothing was there to erase.
 */
export async function eraseRecordedHistory(
  store: Readonly<{ graphId: string; revisionSchema: SqlSchema }>,
  backend: GraphBackend,
  subject: NodeKey,
  options: EraseOptions = {},
): Promise<number | undefined> {
  const { graphId, revisionSchema: schema } = store;
  const journal = sql.identifier(
    resolveRevisionChangesTableName(schema.tables),
  );
  const atSubject = sql`
    (
        (from_kind = ${subject.kind} AND from_id = ${subject.id})
        OR (to_kind = ${subject.kind} AND to_id = ${subject.id})
      )
  `;
  const isNode = ({ kind, id }: NodeKey) => sql`kind = ${kind} AND id = ${id}`;

  return backend.transaction(async (transaction) => {
    const target = enterOperation(openTransactionSession(transaction)).backend;
    await lockRecordedGraphWrite(target, graphId, undefined);
    const clock = parseRecordedInstant(
      requireDefined(await readRecordedClock(target, schema, graphId)),
    );
    if (clock.kind !== "typegraph") throw new Error("Expected a graph clock.");
    const revision = clock.revision + 1;

    async function remove(
      table: SqlFragment,
      where: SqlFragment,
    ): Promise<readonly Readonly<{ id: string }>[]> {
      return target.execute<Readonly<{ id: string }>>(
        asCompiledWriteRowsSql(
          sql`DELETE FROM ${table} WHERE graph_id = ${graphId} AND ${where} RETURNING id`,
        ),
      );
    }

    const edges = [
      ...(await remove(schema.edgesTable, atSubject)),
      ...(await remove(schema.recordedEdgesTable, atSubject)),
    ];
    const nodes = [
      ...(await remove(schema.nodesTable, isNode(subject))),
      ...(await remove(schema.recordedNodesTable, isNode(subject))),
    ];
    const edgeIds = [
      ...new Set([
        ...edges.map((edge) => edge.id),
        ...(options.deletedEdges ?? []),
      ]),
    ];
    const entries = [
      ...(await remove(journal, sql`entity = 'node' AND ${isNode(subject)}`)),
      ...(edgeIds.length === 0 ?
        []
      : await remove(
          journal,
          sql`entity = 'edge' AND id IN (${sql.join(
            edgeIds.map((id) => sql`${id}`),
            sql`, `,
          )})`,
        )),
    ];
    if (edges.length + nodes.length + entries.length === 0) return;

    if (options.alsoDelete !== undefined) {
      await remove(schema.nodesTable, isNode(options.alsoDelete));
      await target.execute(
        asCompiledWriteRowsSql(sql`
          UPDATE ${schema.recordedNodesTable} SET recorded_to = ${revision}
          WHERE graph_id = ${graphId} AND ${isNode(options.alsoDelete)}
            AND recorded_to = ${RECORDED_MAX_REVISION}
          RETURNING id
        `),
      );
    }
    const floor =
      options.without === "floor" ?
        sql``
      : sql`, ${sql.identifier(RECORDED_ERASURE_FLOOR_COLUMN)} = ${createRecordedInstant(revision, clock.recordedAt)}`;
    await target.execute(
      asCompiledWriteRowsSql(sql`
        UPDATE ${schema.recordedClockTable} SET revision = ${revision}${floor}
        WHERE graph_id = ${graphId} RETURNING graph_id
      `),
    );
    return revision;
  });
}
