/**
 * The statements `store.erase()` is made of, over one graph's rows: which rows
 * name the erased nodes, counted, read and deleted.
 */
import { getDialect } from "../query/dialect";
import { sql, type SqlFragment } from "../query/sql-fragment";
import {
  asCompiledReadRowsSql,
  asCompiledWriteRowsSql,
} from "../query/sql-intent";
import { chunk } from "../utils/array";
import { compareCodePoints } from "../utils/compare";
import { encodeTupleKey } from "../utils/tuple-key";
import { type OperationBackend } from "./operation-scope";

/**
 * Node ids one statement names, below the smallest bind limit a backend with
 * interactive transactions has.
 */
const ERASE_NODE_CHUNK = 200;

export type NodeKey = Readonly<{ kind: string; id: string }>;
export type NodeGroup = Readonly<{ kind: string; ids: readonly string[] }>;

/** The two columns of a relation that name one node. */
export type NodeColumns = Readonly<{ kind: string; id: string }>;

type IdRow = Readonly<{ id: string }>;

/** The distinct nodes of `references` by kind, kinds and ids in code-point order. */
export function groupByKind(
  references: readonly NodeKey[],
): readonly NodeGroup[] {
  const idsByKind = new Map<string, Set<string>>();
  for (const { kind, id } of references) {
    const ids = idsByKind.get(kind) ?? new Set<string>();
    ids.add(id);
    idsByKind.set(kind, ids);
  }
  return [...idsByKind]
    .toSorted(([left], [right]) => compareCodePoints(left, right))
    .map(([kind, ids]) => ({
      kind,
      ids: [...ids].toSorted((left, right) => compareCodePoints(left, right)),
    }));
}

/** {@link groupByKind} in groups one statement can name. */
export function statementGroups(
  references: readonly NodeKey[],
): readonly NodeGroup[] {
  return groupByKind(references).flatMap(({ kind, ids }) =>
    chunk(ids, ERASE_NODE_CHUNK).map((chunkIds) => ({ kind, ids: chunkIds })),
  );
}

/** The statement shapes every relation an erasure touches is read and cleared with. */
export function createEraseStatements(
  target: Pick<OperationBackend, "execute" | "dialect">,
  graphId: string,
) {
  const dialect = getDialect(target.dialect);

  function isAmong(
    columns: NodeColumns,
    { kind, ids }: NodeGroup,
  ): SqlFragment {
    return sql`(${sql.identifier(columns.kind)} = ${kind} AND ${dialect.inList(sql.identifier(columns.id), ids, false)})`;
  }

  /** `values` as one parameter, for a statement that reads a relation once for all. */
  function isPacked(
    column: SqlFragment,
    values: readonly string[],
  ): SqlFragment {
    return dialect.inListParameter(
      column,
      sql`${dialect.packListValue(values)}`,
      { negated: false, elementType: "string" },
    );
  }

  /** The distinct `columns` of the matching rows, each row as one key. */
  async function rowKeys(
    relation: SqlFragment,
    columns: readonly string[],
    where: SqlFragment,
  ): Promise<readonly string[]> {
    const selected = sql.join(
      columns.map((column) => sql.identifier(column)),
      sql`, `,
    );
    const rows = await target.execute<Readonly<Record<string, string>>>(
      asCompiledReadRowsSql(
        sql`SELECT DISTINCT ${selected} FROM ${relation} WHERE graph_id = ${graphId} AND ${where}`,
      ),
    );
    return rows.map((row) =>
      encodeTupleKey(columns.map((column) => String(row[column]))),
    );
  }

  async function ids(
    relation: SqlFragment,
    column: string,
    where: SqlFragment,
  ): Promise<readonly string[]> {
    const rows = await target.execute<IdRow>(
      asCompiledReadRowsSql(
        sql`SELECT DISTINCT ${sql.identifier(column)} AS id FROM ${relation} WHERE graph_id = ${graphId} AND ${where}`,
      ),
    );
    return rows.map((row) => row.id);
  }

  async function count(
    relation: SqlFragment,
    where: SqlFragment,
    countedGraphId = graphId,
  ): Promise<number> {
    const rows = await target.execute<Readonly<{ row_count: unknown }>>(
      asCompiledReadRowsSql(
        sql`SELECT count(*) AS row_count FROM ${relation} WHERE graph_id = ${countedGraphId} AND ${where}`,
      ),
    );
    return Number(rows[0]?.row_count);
  }

  /** Deletes the matching rows, and returns `returning` of each. */
  async function removeRows<Row>(
    relation: SqlFragment,
    where: SqlFragment,
    returning: SqlFragment,
  ): Promise<readonly Row[]> {
    return target.execute<Row>(
      asCompiledWriteRowsSql(
        sql`DELETE FROM ${relation} WHERE graph_id = ${graphId} AND ${where} RETURNING ${returning}`,
      ),
    );
  }

  async function remove(
    relation: SqlFragment,
    where: SqlFragment,
  ): Promise<readonly string[]> {
    const rows = await removeRows<IdRow>(relation, where, sql`id`);
    return rows.map((row) => row.id);
  }

  return { isAmong, isPacked, rowKeys, ids, count, remove, removeRows };
}
