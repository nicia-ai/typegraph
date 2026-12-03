import { sql, type SqlFragment } from "../../sql-fragment";
import { markRecursivePlan } from "../../sql-intent";

export type RecursiveQueryEmitterInput = Readonly<{
  depthFilter: SqlFragment;
  limitOffset?: SqlFragment;
  orderBy?: SqlFragment;
  /**
   * Non-recursive CTE definitions the recursive CTE reads, in dependency order.
   * They join the same `WITH RECURSIVE` list — both dialects accept a mix.
   */
  precedingCtes?: readonly SqlFragment[];
  projection: SqlFragment;
  recursiveCte: SqlFragment;
  resultAlias?: string;
}>;

export function emitRecursiveQuerySql(
  input: RecursiveQueryEmitterInput,
): SqlFragment {
  const cteList = sql.join(
    [...(input.precedingCtes ?? []), input.recursiveCte],
    sql`, `,
  );
  const parts: SqlFragment[] = [
    sql`WITH RECURSIVE`,
    cteList,
    sql`SELECT ${input.projection}`,
    input.resultAlias === undefined ?
      sql`FROM recursive_cte`
    : sql`FROM recursive_cte AS ${sql.identifier(input.resultAlias)}`,
    input.depthFilter,
  ];

  if (input.orderBy !== undefined) {
    parts.push(input.orderBy);
  }
  if (input.limitOffset !== undefined) {
    parts.push(input.limitOffset);
  }

  const query = sql.join(parts, sql` `);
  markRecursivePlan(query);
  return query;
}
