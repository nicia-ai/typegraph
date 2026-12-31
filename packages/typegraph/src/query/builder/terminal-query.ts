/** Scalar SQL terminals preserve the relation without evaluating result selectors. */
import { ConfigurationError } from "../../errors";
import { withRecordedRelationsPrecondition } from "../../utils/sql-errors";
import type { QueryAst } from "../ast";
import { compileNameCheckedQuery, type CompileQueryOptions } from "../compiler";
import {
  recordedOriginColumn,
  withOriginColumn,
} from "../compiler/recorded-origin";
import { executeSchemaCheckedRead } from "../execution/schema-checked-read";
import { sql } from "../sql-fragment";
import { asCompiledSelectSql, type CompiledSelectSql } from "../sql-intent";
import { count } from "./aggregates";
import { buildQueryAst } from "./ast-builder";
import { buildCompileOptions } from "./compile-options";
import { getQueryBuilderInternalContext } from "./internal-context";
import { hasParameterReferences } from "./prepared-query";
import { runQueryExecution } from "./query-operation";
import {
  fillStatementTemplate,
  resolveSharedTemplate,
} from "./statement-template";
import type { QueryBuilderConfig, QueryBuilderState } from "./types";

const TERMINAL_COLUMN = "typegraph_terminal_value";

/** COUNT operates on groups when grouping is present, otherwise on match rows. */
function buildTerminalAst(
  config: QueryBuilderConfig,
  state: QueryBuilderState,
): QueryAst {
  const fields =
    state.groupBy?.fields ??
    (state.having === undefined ?
      [
        {
          __type: "field_ref" as const,
          alias: state.startAlias,
          path: ["id"],
          valueType: "string" as const,
        },
      ]
    : [count(state.startAlias)]);
  return buildQueryAst(config, {
    ...state,
    projection: fields.map((source, index) => ({
      outputName: `terminal_field_${index}`,
      source,
    })),
  });
}

/** The one statement a terminal sends for `ast`. */
function compileTerminal(
  ast: QueryAst,
  graphId: string,
  operation: "count" | "exists",
  options: CompileQueryOptions,
): CompiledSelectSql {
  // The terminal wrapper reads no result column of the relation by name.
  const relation = compileNameCheckedQuery(ast, graphId, options, "embedded");
  const originColumn =
    ast.recordedAsOf === undefined ?
      undefined
    : recordedOriginColumn(options.recordedReadBinding, graphId);
  return asCompiledSelectSql(
    operation === "count" ?
      sql`SELECT ${withOriginColumn(sql`COUNT(*) AS ${sql.identifier(TERMINAL_COLUMN)}`, originColumn)} FROM (${relation}) AS typegraph_terminal_rows`
    : sql`SELECT ${withOriginColumn(sql`CASE WHEN EXISTS (${relation}) THEN 1 ELSE 0 END AS ${sql.identifier(TERMINAL_COLUMN)}`, originColumn)}`,
  );
}

export async function executeQueryTerminal(
  config: QueryBuilderConfig,
  state: QueryBuilderState,
  operation: "count" | "exists",
): Promise<number> {
  const backend = config.backend;
  if (backend === undefined)
    throw new ConfigurationError(
      "Query terminals require an execution backend.",
      { operation },
    );
  const ast = buildTerminalAst(config, state);
  if (hasParameterReferences(ast))
    throw new ConfigurationError(
      "Query terminals require bound values; param() references cannot be executed directly.",
      { operation },
    );
  const checked = getQueryBuilderInternalContext(config).expectedSchemaVersion;
  // A shared template exists only for a statement that compiles, so holding
  // one proves this terminal cannot refuse, as compiling it does.
  const template =
    checked === undefined ?
      resolveSharedTemplate({
        config,
        query: ast,
        statement: `terminal-${operation}`,
        compile: (query, options) =>
          compileTerminal(query, config.graphId, operation, options),
      })
    : undefined;
  function compileLiteral(): CompiledSelectSql {
    return compileTerminal(
      ast,
      config.graphId,
      operation,
      buildCompileOptions(config),
    );
  }
  const literal = template === undefined ? compileLiteral() : undefined;
  const { orderBy: _orderBy, ...unorderedAst } = ast;
  // Entered once the terminal can no longer refuse: its one statement runs on
  // it. `backend` is what the configuration names, defined here.
  return runQueryExecution(
    config,
    async (target) => {
      const { executeRaw } = target;
      const rowsPromise =
        checked === undefined ?
          template !== undefined && executeRaw !== undefined ?
            executeRaw<Record<string, unknown>>(
              template.sql,
              fillStatementTemplate(template, config.dialect ?? "sqlite"),
            )
          : target.execute<Record<string, unknown>>(literal ?? compileLiteral())
        : executeSchemaCheckedRead({
            backend: target,
            ast: unorderedAst,
            graphId: config.graphId,
            expectedVersion: checked.value,
            rowIdentityColumn: TERMINAL_COLUMN,
            compile: () => literal ?? compileLiteral(),
          });
      const rows = await (state.recordedAsOf === undefined ?
        rowsPromise
      : withRecordedRelationsPrecondition(rowsPromise, {
          dialect: target.dialect,
          surface: `recorded-query-${operation}`,
        }));
      return Number(rows[0]?.[TERMINAL_COLUMN] ?? 0);
    },
    backend,
  );
}
