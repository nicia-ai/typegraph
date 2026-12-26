/**
 * PostgreSQL's fused schema-version + graph-advisory write fence: a single
 * statement whose graph lock only acquires once the expected active schema
 * row has been read `FOR SHARE`, so a stale schema version can never win the
 * advisory lock ahead of the read that would have diagnosed it as stale, and
 * whose optional fence-row advance only runs once that lock is held.
 * `createPostgresOperationStrategy`'s only PostgreSQL-only strategy
 * override.
 *
 * This needs `drizzle-orm` to reach the schema table, so — unlike every
 * other write-fence site — it cannot be built from a `FenceSql` bag's
 * standalone-statement members directly; `./postgres-fence-sql` stays
 * outside the Drizzle zone so portable code can import it. Instead this
 * statement takes the resolved `FenceSql` it is composing a statement for as
 * a parameter and calls its `advisoryLockExpression` / `isolationFactExpression`
 * members — the composable, no-`SELECT` forms every `FenceSql` declares —
 * converting each to Drizzle's own `SQL` at the embedding boundary. That is
 * what keeps this fused statement locking the SAME key a derived profile's
 * portable lock sites take: both read `fenceSql.advisoryLockExpression`, so
 * neither can drift to a different spelling than the other.
 */
import { getTableName, type SQL, sql } from "drizzle-orm";

import { sql as portableSql } from "../../query/sql-fragment";
import { requireDefined } from "../../utils/presence";
import {
  fenceRowAdvanceAfter,
  type FenceSql,
  readCommittedPredicate,
} from "../capabilities/write-fence";
import {
  FENCE_ACQUIRED_COLUMN,
  FENCE_ISOLATION_COLUMN,
  FENCE_ROW_GENERATION_COLUMN,
} from "../command-contract";
import type { SchemaGraphWriteFenceParams } from "../types";
import { toDrizzleSql } from "./execution/types";
import type { PostgresTables } from "./schema/postgres";

/**
 * PostgreSQL's successful schema + graph write fence in one statement.
 *
 * Both CTEs are `MATERIALIZED`, and `graph_write_lock` reads exclusively from
 * `schema_fence`: PostgreSQL therefore must finish the expected active-row
 * `FOR SHARE` lock before it may acquire the advisory lock. A stale fence
 * yields no rows and cannot acquire the graph lock. The caller interprets that
 * zero-row result through the ordinary active-version diagnostic.
 *
 * With `params.fenceRow: "advance"` — a writer that goes on to make a
 * decision only the fence protects — a third CTE, `fence_row`, advances the
 * graph's fence row. It reads exclusively from `graph_write_lock`, so the row
 * is written only after the advisory lock is held — the same lock-then-row
 * order, the same row and the same generation rule as the portable
 * acquisition (`fenceRowAdvanceAfter` is the one owner of that write). A
 * session at a snapshot isolation whose snapshot predates another decider's
 * commit fails on that row instead of proceeding. With `"leave"` the
 * statement stops at the lock, writes nothing and reports no `generation`.
 *
 * With `params.acquireOnlyAt`, a session at another isolation takes neither
 * lock: the condition is part of `schema_fence`, which every later CTE reads
 * from, and the statement answers with one `fence_acquired = FALSE` row.
 *
 * `fenceSql` is the resolved fence target's OWN spelling — the bundled
 * `postgresFenceSql` for a bundled backend, or a derived profile's own
 * `FenceSql` override — never imported directly, so a derived profile's
 * fused write and its portable lock sites always exclude on the same key.
 */
export function buildLockSchemaVersionAndGraphWrite(
  tables: PostgresTables,
  params: SchemaGraphWriteFenceParams,
  advisoryLockNamespace: string,
  fenceSql: FenceSql,
): SQL {
  const { fences, schemaVersions } = tables;
  // Both members are optional on `FenceSql` in general (a `row`-mechanism
  // target supplies neither), but this statement is only ever composed
  // behind a resolved `mechanism: "advisory"` plan — `postgres.ts` gates
  // threading `fenceSql` into `fusion` on `schemaFenceFusionPlan.kind ===
  // "lock"`, and `planFromWriteFenceDeclaration`'s `"advisory"` arm already
  // refused construction if either were missing. Asserted here, not
  // silently narrowed, so a caller that ever reaches this with a `row`
  // target's incomplete `fenceSql` fails loudly instead of embedding
  // `undefined` in the CTE.
  const advisoryLockExpression = requireDefined(
    fenceSql.advisoryLockExpression,
    "buildLockSchemaVersionAndGraphWrite: advisoryLockExpression was validated present by the resolved advisory plan",
  );
  const isolationFactExpression = requireDefined(
    fenceSql.isolationFactExpression,
    "buildLockSchemaVersionAndGraphWrite: isolationFactExpression was validated present by the resolved advisory plan",
  );
  const isolationFact = toDrizzleSql(isolationFactExpression(), "postgres");
  // `undefined`: the statement acquires at whatever isolation the session has.
  const acquireOnlyWhen =
    params.acquireOnlyAt === undefined ?
      undefined
    : toDrizzleSql(readCommittedPredicate(isolationFactExpression), "postgres");
  const schemaFenceAndGraphLock = sql`
    WITH "schema_fence" AS MATERIALIZED (
      SELECT ${schemaVersions.version}
      FROM ${schemaVersions}
      WHERE ${schemaVersions.graphId} = ${params.graphId}
        AND ${schemaVersions.version} = ${params.expectedVersion}
        AND ${schemaVersions.isActive} = TRUE${acquireOnlyWhen === undefined ? sql`` : sql` AND ${acquireOnlyWhen}`}
      FOR SHARE
    ),
    "graph_write_lock" AS MATERIALIZED (
      SELECT ${toDrizzleSql(advisoryLockExpression(advisoryLockNamespace, params.graphId), "postgres")} AS "lock_token"
      FROM "schema_fence"
    )
  `;
  const { fenceRowCte, generationColumn, finalRelation } = (() => {
    switch (params.fenceRow) {
      case "leave": {
        return {
          fenceRowCte: sql``,
          generationColumn: sql``,
          finalRelation: sql`"graph_write_lock"`,
        };
      }
      case "advance": {
        return {
          fenceRowCte: sql`
            ,
                        "fence_row" AS (
                          ${toDrizzleSql(
                            fenceRowAdvanceAfter(
                              portableSql.identifier(getTableName(fences)),
                              advisoryLockNamespace,
                              params.graphId,
                              portableSql.raw('"graph_write_lock"'),
                            ),
                            "postgres",
                          )}
                        )
          `,
          generationColumn: sql`
            "fence_row".${sql.identifier(FENCE_ROW_GENERATION_COLUMN)} AS ${sql.identifier(FENCE_ROW_GENERATION_COLUMN)},
          `,
          finalRelation: sql`"fence_row"`,
        };
      }
      default: {
        return params.fenceRow satisfies never;
      }
    }
  })();
  // A declined acquisition answers with one row of its own, so no row at all
  // still means exactly one thing: the expected schema version is not active.
  const declined =
    acquireOnlyWhen === undefined ?
      sql``
    : sql`
      UNION ALL
      SELECT FALSE,${params.fenceRow === "advance" ? sql` NULL,` : sql``} ${isolationFact}
      WHERE NOT (${acquireOnlyWhen})
    `;
  return sql`
    ${schemaFenceAndGraphLock}${fenceRowCte}
        SELECT
          TRUE AS ${sql.identifier(FENCE_ACQUIRED_COLUMN)},${generationColumn}
          ${isolationFact} AS ${sql.identifier(FENCE_ISOLATION_COLUMN)}
        FROM ${finalRelation}${declined}
  `;
}
