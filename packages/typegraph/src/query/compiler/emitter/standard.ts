import { sql, type SqlFragment } from "../../sql-fragment";
import { bindUnresolvedColumnReads } from "../column-reads";

/**
 * A FROM clause and the WITH relations it names. An unqualified column
 * reference in the SELECT that owns the clause resolves in those relations.
 */
export type StandardFromClause = Readonly<{
  sql: SqlFragment;
  relations: readonly string[];
}>;

export type StandardQueryEmitterInput = Readonly<{
  ctes: readonly SqlFragment[];
  fromClause: StandardFromClause;
  where?: SqlFragment;
  groupBy?: SqlFragment;
  having?: SqlFragment;
  limitOffset?: SqlFragment;
  orderBy?: SqlFragment;
  projection: SqlFragment;
}>;

export function emitStandardQuerySql(
  input: StandardQueryEmitterInput,
): SqlFragment {
  const parts: SqlFragment[] = [];
  if (input.ctes.length > 0) {
    parts.push(sql`WITH ${sql.join([...input.ctes], sql`, `)}`);
  }

  const select: SqlFragment[] = [
    sql`SELECT ${input.projection}`,
    input.fromClause.sql,
  ];
  for (const clause of [
    input.where,
    input.groupBy,
    input.having,
    input.orderBy,
    input.limitOffset,
  ])
    if (clause !== undefined) select.push(clause);
  // Unqualified references in this SELECT resolve in the relations of its FROM.
  parts.push(
    bindUnresolvedColumnReads(
      sql.join(select, sql` `),
      input.fromClause.relations,
    ),
  );

  return sql.join(parts, sql` `);
}
