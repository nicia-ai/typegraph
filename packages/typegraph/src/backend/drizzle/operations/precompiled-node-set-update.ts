import { is, Placeholder, type SQL } from "drizzle-orm";

import {
  rebindSqlParameters,
  renderSql,
  sql as portableSql,
  type SqlFragment,
} from "../../../query/sql-fragment";
import type {
  CompareAndSetNodeParams,
  SqlDialect,
  UpdateNodeSetParams,
} from "../../types";
import { type StatementCompiler } from "./bound-statement";
import {
  buildNodeSetUpdateStatement,
  buildUpdateNodeSet,
  nodeSetUpdateFragmentsFor,
} from "./nodes";
import type { Tables } from "./shared";
import {
  type BoundValue,
  createStatementTemplates,
} from "./statement-templates";

/**
 * Bounds each strategy's templates. One shape is a kind's candidate query with
 * the properties a call patches and expects.
 */
const MAX_COMPARE_AND_SET_TEMPLATES = 128;

/** A template input as the portable fragments spell it. */
function portableInput(value: BoundValue | Placeholder): SqlFragment {
  return is(value, Placeholder) ?
      portableSql.placeholder(value.name)
    : portableSql`${value}`;
}

/**
 * The bundled set update, whose `compareAndSet` form is rendered once per
 * statement shape instead of once per call (see
 * {@link createStatementTemplates}).
 *
 * Its request reaches the statement as three portable fragments. Their own
 * rendered text is their part of the shape and their own parameters are the
 * values, so no second reading of the patch or the expectations decides
 * either. An `updateWhere` carries the caller's selection, whose text is
 * unbounded in size and variety, so it is built for its one call.
 */
export function createPrecompiledNodeSetUpdate(
  tables: Tables,
  dialect: SqlDialect,
  compile: StatementCompiler,
): (
  params: CompareAndSetNodeParams | UpdateNodeSetParams,
  timestamp: string,
) => SQL {
  const { bindValues } = createStatementTemplates(
    compile,
    MAX_COMPARE_AND_SET_TEMPLATES,
  );

  return (params, timestamp) => {
    if (params.operation !== "compareAndSet")
      return buildUpdateNodeSet(tables, dialect, params, timestamp);

    const { operation, candidateIdColumn } = params;
    const fragments = nodeSetUpdateFragmentsFor(tables, dialect, params);
    const { candidateIds, patchedProps, expectations } = fragments;
    const candidate = renderSql(candidateIds, dialect);
    const patch = renderSql(patchedProps, dialect);
    const expected =
      expectations === undefined ? undefined : renderSql(expectations, dialect);
    const patchStart = candidate.params.length;
    const expectedStart = patchStart + patch.params.length;

    return bindValues(
      JSON.stringify([
        candidateIdColumn,
        candidate.sql,
        patch.sql,
        expected?.sql,
        patchStart,
        expectedStart,
      ]),
      [
        params.graphId,
        params.kind,
        timestamp,
        // `bindValues` builds the statement itself for any other value.
        ...(candidate.params as readonly BoundValue[]),
        ...(patch.params as readonly BoundValue[]),
        ...((expected?.params ?? []) as readonly BoundValue[]),
      ],
      ([graphId, kind, boundTimestamp, ...bound]) => {
        const inputs = bound.map((value) => portableInput(value));
        return buildNodeSetUpdateStatement(
          tables,
          dialect,
          {
            operation,
            candidateIdColumn,
            graphId: portableInput(graphId),
            kind: portableInput(kind),
          },
          {
            candidateIds: rebindSqlParameters(
              candidateIds,
              inputs.slice(0, patchStart),
            ),
            patchedProps: rebindSqlParameters(
              patchedProps,
              inputs.slice(patchStart, expectedStart),
            ),
            expectations:
              expectations === undefined ? undefined : (
                rebindSqlParameters(expectations, inputs.slice(expectedStart))
              ),
          },
          boundTimestamp,
        );
      },
    );
  };
}
