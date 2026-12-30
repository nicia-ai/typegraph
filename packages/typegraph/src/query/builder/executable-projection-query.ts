import { backendDerivationRoot } from "../../backend/derive-backend";
import type { GraphBackend, TransactionBackend } from "../../backend/types";
import { ConfigurationError } from "../../errors";
import { type ReadRunner, runTargetRead } from "../../store/call-runner";
import {
  enterTargetOperation,
  type StatementBackend,
  type StoreTransactionBackend,
} from "../../store/operation-scope";
import { withRecordedRelationsPrecondition } from "../../utils/sql-errors";
import type { QueryAst, SortDirection, ValueType } from "../ast";
import { compileNameCheckedQuery, type CompileQueryOptions } from "../compiler";
import {
  recordedOriginColumn,
  withOriginColumn,
} from "../compiler/recorded-origin";
import { executeSchemaCheckedRead } from "../execution/schema-checked-read";
import type { DatabaseExpression } from "../expressions";
import { compileOrderTerm, resolveNullOrdering } from "../order";
import { sql } from "../sql-fragment";
import { asCompiledSelectSql, type CompiledSelectSql } from "../sql-intent";
import { buildRowQueryAst } from "./ast-builder";
import { buildCompileOptions } from "./compile-options";
import { assertExpressionScope, getExpressionScope } from "./expression-scope";
import type { ExpressionProjectionEntries } from "./expression-subqueries";
import { getQueryBuilderInternalContext } from "./internal-context";
import { oneStatementBatchSelectionOrder } from "./one-statement-batch";
import {
  bindQueryParameters,
  collectParameterMetadata,
  hasParameterReferences,
  validateQueryBindings,
} from "./prepared-query";
import { runQueryExecution } from "./query-operation";
import { fillTemplateParams } from "./read-instant-template";
import {
  createProjectionRelation,
  type ExecutableRelationQuery,
} from "./relation";
import { renderQuerySql } from "./render-query-sql";
import {
  fillStatementTemplate,
  resolveSharedTemplate,
  resolveStatementTemplate,
  rowsStatement,
  type StatementTemplate,
} from "./statement-template";
import type { QueryBuilderConfig, QueryBuilderState } from "./types";
import { validateQueryRange, validateSortDirection } from "./validation";

export type DatabaseProjection = Readonly<Record<string, DatabaseExpression>>;
export type ProjectionResult<Fields extends DatabaseProjection> = {
  -readonly [Key in keyof Fields]: Fields[Key] extends (
    DatabaseExpression<infer Value>
  ) ?
    Value
  : never;
};

/** Sentinel distinguishing a template that was not built from one that cannot be built. */
const NOT_COMPUTED = Symbol("NOT_COMPUTED");

/** Explicit SQL results: construction never executes a JavaScript row selector. */
export class ExecutableProjectionQuery<
  Fields extends DatabaseProjection,
  Context,
  Result = ProjectionResult<Fields>,
> {
  readonly #config: QueryBuilderConfig;
  readonly #state: QueryBuilderState;
  readonly #fields: Fields;
  readonly #context: () => Context;
  readonly #mapper: ((row: ProjectionResult<Fields>) => Result) | undefined;
  #rowsTemplate: StatementTemplate | undefined | typeof NOT_COMPUTED =
    NOT_COMPUTED;
  readonly #scalarTemplates = new Map<
    "count" | "exists",
    StatementTemplate | undefined
  >();

  constructor(
    config: QueryBuilderConfig,
    state: QueryBuilderState,
    fields: Fields,
    context: () => Context,
    mapper?: (row: ProjectionResult<Fields>) => Result,
  ) {
    this.#config = config;
    this.#state = state;
    this.#fields = fields;
    this.#context = context;
    this.#mapper = mapper;
  }

  #copy(
    state: QueryBuilderState,
  ): ExecutableProjectionQuery<Fields, Context, Result> {
    return new ExecutableProjectionQuery(
      this.#config,
      state,
      this.#fields,
      this.#context,
      this.#mapper,
    );
  }

  limit(value: number): ExecutableProjectionQuery<Fields, Context, Result> {
    validateQueryRange(value, "limit");
    return this.#copy({ ...this.#state, limit: value });
  }

  offset(value: number): ExecutableProjectionQuery<Fields, Context, Result> {
    validateQueryRange(value, "offset");
    return this.#copy({ ...this.#state, offset: value });
  }

  orderBy(
    build: (context: Context) => DatabaseExpression,
    direction: SortDirection = "asc",
  ): ExecutableProjectionQuery<Fields, Context, Result> {
    validateSortDirection(direction);
    const expression = build(this.#context());
    assertExpressionScope(expression, this.getExpressionScopeIdentity());
    return this.#copy({
      ...this.#state,
      orderBy: [...this.#state.orderBy, { field: expression, direction }],
    });
  }

  map<Mapped>(
    mapper: (row: Result) => Mapped,
  ): ExecutableProjectionQuery<Fields, Context, Mapped> {
    return new ExecutableProjectionQuery(
      this.#config,
      this.#state,
      this.#fields,
      this.#context,
      (row) => mapper(this.#mapRow(row)),
    );
  }

  toAst(): QueryAst {
    return buildRowQueryAst(this.#config, this.#state);
  }
  getExpressionScopeIdentity(): symbol {
    return getExpressionScope(this.#config);
  }
  getOneStatementReadProvenance() {
    return {
      graphId: this.#config.graphId,
      executionTarget:
        this.#config.backend === undefined ?
          undefined
        : backendDerivationRoot(this.#config.backend),
    };
  }
  getExpressionProjection(): ExpressionProjectionEntries<Fields> {
    if (this.#mapper !== undefined)
      throw new ConfigurationError(
        "Subqueries consume SQL projections; apply map() after the enclosing query executes.",
      );
    return Object.entries(this.#fields).map(([outputName, expression]) => ({
      outputName,
      expression,
    })) as unknown as ExpressionProjectionEntries<Fields>;
  }

  /** Enters the shared relational composition surface for derived queries and set operations. */
  asRelation(): ExecutableRelationQuery<Fields, Result> {
    return createProjectionRelation({
      config: this.#config,
      ast: this.toAst(),
      fields: this.#fields,
      checked:
        getQueryBuilderInternalContext(this.#config).expectedSchemaVersion !==
        undefined,
      mapped: this.#mapper !== undefined,
      decodeRow: (row) => this.#decodeRow(row),
    });
  }

  compile() {
    return compileNameCheckedQuery(
      this.toAst(),
      this.#config.graphId,
      buildCompileOptions(this.#config),
      "decoded",
    );
  }
  toSQL(): Readonly<{ sql: string; params: readonly unknown[] }> {
    return renderQuerySql(this.#requireBackend(), () => this.compile());
  }

  execute(): Promise<readonly Result[]> {
    this.#requireBackend();
    return this.#executeOnStatementBackend((body) =>
      this.#runExecution((backend) => body(backend)),
    );
  }
  /** Runs on an explicitly supplied target, including store.batch() transactions. */
  executeOn(
    backend: GraphBackend | TransactionBackend,
  ): Promise<readonly Result[]>;
  executeOn(
    backend: GraphBackend | StoreTransactionBackend,
  ): Promise<readonly Result[]> {
    return this.#executeOnStatementBackend((body) =>
      runTargetRead(enterTargetOperation(backend), body),
    );
  }
  /**
   * One row read: refuses an unbound query, then `run` runs the read as one
   * call on its statement target; a read that refuses enters no operation.
   * Row decoding runs inside the call, so the call settles after it.
   */
  async #executeOnStatementBackend(
    run: ReadRunner,
  ): Promise<readonly Result[]> {
    const ast = this.toAst();
    this.#assertBound(ast);
    return run(async (backend) => {
      const rows = await this.#fetchRows(backend, ast);
      return rows.map((row) => this.#decodeRow(row));
    });
  }
  async first(): Promise<Result | undefined> {
    const rows = await this.limit(
      Math.min(this.#state.limit ?? 1, 1),
    ).execute();
    return rows[0];
  }
  count(): Promise<number> {
    return this.#scalarTerminal("count");
  }
  async exists(): Promise<boolean> {
    return (await this.#scalarTerminal("exists")) > 0;
  }

  prepare(): Readonly<{
    execute: (
      bindings: Readonly<Record<string, unknown>>,
    ) => Promise<readonly Result[]>;
  }> {
    const ast = this.toAst();
    this.#requireBackend();
    // Refuse at prepare() what every execute() would refuse: the statement
    // execute() sends, checked by the function that compiles it.
    this.#compileRowsStatement(ast);
    return {
      execute: async (bindings) => {
        validateQueryBindings([ast], bindings);
        return this.#runExecution(async (backend) => {
          const rows = await this.#fetchRows(backend, ast, bindings);
          return rows.map((row) => this.#decodeRow(row));
        });
      },
    };
  }

  compileOneStatementBatchItem() {
    const backend = this.#requireBackend();
    if (
      getQueryBuilderInternalContext(this.#config).expectedSchemaVersion !==
      undefined
    )
      throw new ConfigurationError(
        "Checked projections cannot be embedded in batchOnce().",
      );
    if (this.#state.recordedAsOf !== undefined)
      throw new ConfigurationError(
        "Recorded projections cannot be embedded in batchOnce().",
      );
    const ast = this.toAst();
    this.#assertBound(ast);
    const selectionOrder = oneStatementBatchSelectionOrder(ast);
    const {
      ast: envelope,
      orderBy,
    }: ReturnType<typeof buildProjectionEnvelope> =
      selectionOrder === undefined ?
        buildProjectionEnvelope(ast)
      : { ast, orderBy: selectionOrder.map((order) => ({ ...order })) };
    return {
      // batchOnce() embeds the statement as a CTE and reads its columns by name.
      query: compileNameCheckedQuery(
        envelope,
        this.#config.graphId,
        buildCompileOptions(this.#config),
        "wrapped",
        "selection-ordered",
      ),
      provenance: {
        graphId: this.#config.graphId,
        executionTarget: backendDerivationRoot(backend),
      },
      outputNames: envelope.projection.fields.map((field) => field.outputName),
      orderBy,
      mapRows: (rows: readonly Record<string, unknown>[]) =>
        rows.map((row) => this.#decodeRow(row)),
    };
  }

  #requireBackend(): GraphBackend {
    if (this.#config.backend === undefined)
      throw new ConfigurationError(
        "Projection execution requires a backend; use store.query().",
      );
    return this.#config.backend;
  }
  /** Runs `body` as one execution of this projection (`runQueryExecution`). */
  #runExecution<T>(body: (backend: GraphBackend) => Promise<T>): Promise<T> {
    return runQueryExecution(this.#config, body, this.#requireBackend());
  }
  #assertBound(ast: QueryAst): void {
    if (hasParameterReferences(ast))
      throw new ConfigurationError(
        "Projection contains unbound parameters; use prepare().execute(bindings).",
      );
  }
  #recorded<T>(
    operation: Promise<T>,
    backend: StatementBackend = this.#requireBackend(),
  ): Promise<T> {
    return this.#state.recordedAsOf === undefined ?
        operation
      : withRecordedRelationsPrecondition(operation, {
          dialect: backend.dialect,
          surface: "recorded-projection",
        });
  }
  /** Sends the row statement; the caller has already refused an unbound read. */
  #fetchRows(
    backend: StatementBackend,
    ast: QueryAst,
    bindings?: Readonly<Record<string, unknown>>,
  ): Promise<readonly Record<string, unknown>[]> {
    const checked = getQueryBuilderInternalContext(
      this.#config,
    ).expectedSchemaVersion;
    if (checked === undefined) {
      const dialect = this.#config.dialect ?? "sqlite";
      const executeRaw = backend.executeRaw;
      const template =
        executeRaw === undefined ? undefined : this.#resolveRowsTemplate(ast);
      return this.#recorded(
        template !== undefined && executeRaw !== undefined ?
          executeRaw<Record<string, unknown>>(
            template.sql,
            // A prepared projection names its own parameters, so its template
            // holds no lifted values to combine them with.
            bindings === undefined ?
              fillStatementTemplate(template, dialect)
            : fillTemplateParams(
                template.params,
                bindings,
                dialect,
                collectParameterMetadata(ast).listParameters,
              ),
          )
        : backend.execute<Record<string, unknown>>(
            this.#compileRowsStatement(
              bindings === undefined ? ast : bindQueryParameters(ast, bindings),
            ).query,
          ),
        backend,
      );
    }
    const concreteAst =
      bindings === undefined ? ast : bindQueryParameters(ast, bindings);
    const { query: ordered, orderBy } = this.#compileRowsStatement(concreteAst);
    const resultOrderBy =
      orderBy.length === 0 ?
        sql.empty()
      : sql`ORDER BY ${sql.join(
          orderBy.map((order) =>
            compileOrderTerm(
              sql`${sql.identifier("checked_rows")}.${sql.identifier(order.column)}`,
              order.direction,
              order.nulls,
            ),
          ),
          sql`, `,
        )}`;
    return this.#recorded(
      executeSchemaCheckedRead({
        backend,
        ast: concreteAst,
        graphId: this.#config.graphId,
        expectedVersion: checked.value,
        resultOrderBy,
        rowIdentityColumn: "__tg_projection_row",
        compile: () =>
          asCompiledSelectSql(
            sql`SELECT projected.*, 1 AS __tg_projection_row FROM (${ordered}) AS projected`,
          ),
      }),
      backend,
    );
  }
  /**
   * The statement a row read sends for `ast`, refused when its generated SQL
   * names collide: the projection itself, or inside `withCheckedReads()` the
   * projection envelope the checked read selects `projected.*` from and reads
   * back by name. The one decision prepare(), the batch pre-check and every
   * execution use.
   */
  #compileRowsStatement(ast: QueryAst): Readonly<{
    query: CompiledSelectSql;
    orderBy: ReturnType<typeof buildProjectionEnvelope>["orderBy"];
  }> {
    const graphId = this.#config.graphId;
    const options = buildCompileOptions(this.#config);
    if (
      getQueryBuilderInternalContext(this.#config).expectedSchemaVersion ===
      undefined
    )
      return {
        query: compileNameCheckedQuery(
          ast,
          graphId,
          options,
          "decoded",
          "executed",
        ),
        orderBy: [],
      };
    const { ast: envelope, orderBy } = buildProjectionEnvelope(ast);
    return {
      query: compileNameCheckedQuery(
        orderBy.length === 0 ? ast : envelope,
        graphId,
        options,
        "wrapped",
      ),
      orderBy,
    };
  }

  /**
   * @internal Refuses, before any statement is sent, a projection whose row
   * statement has colliding generated SQL names. `store.batch()` runs it for
   * every item before its first statement.
   */
  checkSqlNamesBeforeExecution?(): void {
    const ast = this.toAst();
    if (hasParameterReferences(ast)) return;
    // A shared template exists only for a statement that passed this check.
    if (
      getQueryBuilderInternalContext(this.#config).expectedSchemaVersion ===
        undefined &&
      resolveSharedTemplate(rowsStatement(this.#config, ast)) !== undefined
    )
      return;
    this.#compileRowsStatement(ast);
  }

  /**
   * Resolves at most one template for this immutable projection, shared with
   * every projection of its shape where it can be. The template belongs to the configured backend compiler, while execution
   * may use a transaction derived from it; the fresh read instant is filled
   * only when the supplied backend can execute raw SQL text.
   */
  #resolveRowsTemplate(ast: QueryAst): StatementTemplate | undefined {
    if (this.#rowsTemplate !== NOT_COMPUTED) return this.#rowsTemplate;
    this.#rowsTemplate = resolveStatementTemplate(
      rowsStatement(this.#config, ast),
    );
    return this.#rowsTemplate;
  }
  async #scalarTerminal(operation: "count" | "exists"): Promise<number> {
    const ast = this.toAst();
    this.#assertBound(ast);
    this.#requireBackend();
    return this.#runExecution(async (backend) => {
      return await this.#scalarTerminalOn(backend, ast, operation);
    });
  }
  /** {@link #scalarTerminal} on the execution's admitted target. */
  async #scalarTerminalOn(
    backend: GraphBackend,
    ast: QueryAst,
    operation: "count" | "exists",
  ): Promise<number> {
    const checked = getQueryBuilderInternalContext(
      this.#config,
    ).expectedSchemaVersion;
    const { orderBy: _orderBy, ...unordered } = ast;
    const executeRaw = checked === undefined ? backend.executeRaw : undefined;
    const template =
      executeRaw === undefined ? undefined : (
        this.#resolveScalarTemplate(ast, operation)
      );
    const rows = await this.#recorded(
      checked === undefined ?
        template !== undefined && executeRaw !== undefined ?
          executeRaw<Record<string, unknown>>(
            template.sql,
            fillStatementTemplate(template, this.#config.dialect ?? "sqlite"),
          )
        : backend.execute<Record<string, unknown>>(
            this.#compileScalar(ast, operation),
          )
      : executeSchemaCheckedRead({
          backend,
          ast: unordered,
          graphId: this.#config.graphId,
          expectedVersion: checked.value,
          rowIdentityColumn: "__tg_scalar",
          compile: () => this.#compileScalar(ast, operation),
        }),
    );
    return Number(rows[0]?.["__tg_scalar"] ?? 0);
  }
  #compileScalar(
    ast: QueryAst,
    operation: "count" | "exists",
    options: CompileQueryOptions = buildCompileOptions(this.#config),
  ) {
    // The scalar wrapper reads no result column of the relation by name.
    const relation = compileNameCheckedQuery(
      ast,
      this.#config.graphId,
      options,
      "embedded",
    );
    const originColumn =
      ast.recordedAsOf === undefined ?
        undefined
      : recordedOriginColumn(options.recordedReadBinding, this.#config.graphId);
    return asCompiledSelectSql(
      operation === "count" ?
        sql`SELECT ${withOriginColumn(sql`COUNT(*) AS __tg_scalar`, originColumn)} FROM (${relation}) AS projected`
      : sql`SELECT ${withOriginColumn(sql`CASE WHEN EXISTS (${relation}) THEN 1 ELSE 0 END AS __tg_scalar`, originColumn)}`,
    );
  }
  #resolveScalarTemplate(
    ast: QueryAst,
    operation: "count" | "exists",
  ): StatementTemplate | undefined {
    if (this.#scalarTemplates.has(operation))
      return this.#scalarTemplates.get(operation);
    const template = resolveStatementTemplate({
      config: this.#config,
      query: ast,
      statement: `projection-${operation}`,
      compile: (query, options) =>
        this.#compileScalar(query, operation, options),
    });
    this.#scalarTemplates.set(operation, template);
    return template;
  }
  #decodeRow(row: Record<string, unknown>): Result {
    const decoded = Object.fromEntries(
      Object.entries(this.#fields).map(([key, expression]) => [
        key,
        decodeExpressionValue(row[key], expression),
      ]),
    ) as ProjectionResult<Fields>;
    return this.#mapRow(decoded);
  }
  #mapRow(row: ProjectionResult<Fields>): Result {
    return this.#mapper === undefined ?
        (row as unknown as Result)
      : this.#mapper(row);
  }
}

export function decodeExpressionValue(
  value: unknown,
  expression: DatabaseExpression,
): unknown {
  if (value === null || value === undefined) return undefined;
  switch (expression.valueType) {
    case "boolean":
    case "date":
    case "number":
    case "string": {
      return decodeScalarExpressionValue(value, expression.valueType);
    }
    case "object":
    case "embedding": {
      return typeof value === "string" ? (JSON.parse(value) as unknown) : value;
    }
    case "array": {
      const parsed =
        typeof value === "string" ? (JSON.parse(value) as unknown) : value;
      if (!Array.isArray(parsed) || expression.elementValueType === undefined)
        return parsed;
      const elementValueType = expression.elementValueType;
      const elementFields = expression.elementFields;
      return parsed.map((element) => {
        if (element === null || element === undefined) return;
        return elementFields === undefined ?
            decodeScalarExpressionValue(element, elementValueType)
          : decodeRecordExpressionValue(element, elementFields);
      });
    }
    case "unknown": {
      return value;
    }
  }
}

/** Decode only the explicitly projected scalar fields, preserving records whose fields are all null. */
function decodeRecordExpressionValue(
  value: unknown,
  fields: Readonly<Record<string, ValueType>>,
): Readonly<Record<string, unknown>> {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new ConfigurationError(
      "Expected a JSON object in a record collection.",
    );
  const record = value as Readonly<Record<string, unknown>>;
  return Object.fromEntries(
    Object.entries(fields).map(([key, valueType]) => {
      const field = record[key];
      return [
        key,
        field === null || field === undefined ?
          undefined
        : decodeScalarExpressionValue(field, valueType),
      ];
    }),
  );
}

function decodeScalarExpressionValue(
  value: unknown,
  valueType: ValueType,
): unknown {
  switch (valueType) {
    case "boolean": {
      return value === true || value === 1 || value === "true" || value === "1";
    }
    case "number": {
      return Number(value);
    }
    case "date": {
      return (
        value instanceof Date ? value
        : typeof value === "string" || typeof value === "number" ?
          new Date(value)
        : value
      );
    }
    case "string": {
      return value;
    }
    case "array":
    case "embedding":
    case "object":
    case "unknown": {
      return value;
    }
  }
}

/** Carries sort values through SQL envelopes without exposing them in decoded results. */
function buildProjectionEnvelope(ast: QueryAst): Readonly<{
  ast: QueryAst;
  // Spelled as `compileOneStatementBatchItem()` has always declared it.
  orderBy: {
    column: string;
    direction: SortDirection;
    nulls: "first" | "last";
  }[];
}> {
  const ordering = ast.orderBy ?? [];
  const orderBy = ordering.map((order, index) => ({
    column: `__tg_order_${index}`,
    direction: order.direction,
    nulls: resolveNullOrdering(order),
  }));
  return {
    ast: {
      ...ast,
      projection: {
        ...ast.projection,
        fields: [
          ...ast.projection.fields,
          ...ordering.map((order, index) => ({
            outputName: `__tg_order_${index}`,
            source: order.field,
          })),
        ],
      },
    },
    orderBy,
  };
}
