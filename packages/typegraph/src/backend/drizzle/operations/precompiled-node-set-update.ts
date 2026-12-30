import { is, Placeholder, type SQL } from "drizzle-orm";

import {
  rebindSqlParameters,
  renderSql,
  sql as portableSql,
  type SqlFragment,
} from "../../../query/sql-fragment";
import type { NodeSetUpdateFragments } from "../../node-set-update-bindings";
import type {
  CompareAndSetNodeParams,
  SchemaWriteFenceParams,
  SqlDialect,
  UpdateNodeSetParams,
} from "../../types";
import { type StatementCompiler } from "./bound-statement";
import {
  buildCompareAndSetRead,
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

/** A compare-and-set as a statement embeds it, over values or placeholders. */
type CompareAndSetParts = Readonly<{
  selection: Readonly<{
    operation: "compareAndSet";
    candidateIdColumn: string;
    graphId: SqlFragment;
    kind: SqlFragment;
  }>;
  fragments: NodeSetUpdateFragments;
}>;

/**
 * Renders a statement over a compare-and-set once per shape instead of once per
 * call (see {@link createStatementTemplates}). `ownValues` are the ones `build`
 * places beside the request, as many in every call.
 *
 * The request reaches the statement as three portable fragments. Their own
 * rendered text is their part of the shape and their own parameters are the
 * values, so no second reading of the patch or the expectations decides either.
 */
function createCompareAndSetTemplates(
  tables: Tables,
  dialect: SqlDialect,
  compile: StatementCompiler,
  build: (
    parts: CompareAndSetParts,
    ownValues: readonly (BoundValue | Placeholder)[],
  ) => SQL,
): (params: CompareAndSetNodeParams, ownValues: readonly BoundValue[]) => SQL {
  const { bindValues } = createStatementTemplates(
    compile,
    MAX_COMPARE_AND_SET_TEMPLATES,
  );

  return (params, ownValues) => {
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
        ...ownValues,
        // `bindValues` builds the statement itself for any other value.
        ...(candidate.params as readonly BoundValue[]),
        ...(patch.params as readonly BoundValue[]),
        ...((expected?.params ?? []) as readonly BoundValue[]),
      ],
      ([graphId, kind, ...bound]) => {
        const inputs = bound
          .slice(ownValues.length)
          .map((value) => portableInput(value));
        return build(
          {
            selection: {
              operation,
              candidateIdColumn,
              graphId: portableInput(graphId),
              kind: portableInput(kind),
            },
            fragments: {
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
          },
          bound.slice(0, ownValues.length),
        );
      },
    );
  };
}

/**
 * The bundled set update, whose `compareAndSet` form is a template. An
 * `updateWhere` carries the caller's selection, whose text is unbounded in size
 * and variety, so it is built for its one call.
 */
export function createPrecompiledNodeSetUpdate(
  tables: Tables,
  dialect: SqlDialect,
  compile: StatementCompiler,
): (
  params: CompareAndSetNodeParams | UpdateNodeSetParams,
  timestamp: string,
) => SQL {
  const compareAndSet = createCompareAndSetTemplates(
    tables,
    dialect,
    compile,
    ({ selection, fragments }, [timestamp]) =>
      buildNodeSetUpdateStatement(
        tables,
        dialect,
        selection,
        fragments,
        timestamp as string | Placeholder,
      ),
  );
  return (params, timestamp) =>
    params.operation === "compareAndSet" ?
      compareAndSet(params, [timestamp])
    : buildUpdateNodeSet(tables, dialect, params, timestamp);
}

/** {@link buildCompareAndSetRead} as a template. */
export function createPrecompiledCompareAndSetRead(
  tables: Tables,
  dialect: SqlDialect,
  compile: StatementCompiler,
): (
  params: CompareAndSetNodeParams,
  schemaFence: SchemaWriteFenceParams,
) => SQL {
  const read = createCompareAndSetTemplates(
    tables,
    dialect,
    compile,
    ({ selection, fragments }, [graphId, expectedVersion]) =>
      buildCompareAndSetRead(tables, dialect, selection, fragments, {
        graphId: graphId as string | Placeholder,
        expectedVersion: expectedVersion as number | Placeholder,
      }),
  );
  return (params, { graphId, expectedVersion }) =>
    read(params, [graphId, expectedVersion]);
}
