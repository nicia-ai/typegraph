/**
 * ExecutableAggregateQuery - A query with aggregate functions that can be executed.
 */

import { type z } from "zod";

import { backendDerivationRoot } from "../../backend/derive-backend";
import {
  dispatch,
  hasStatement,
  operationFacts,
} from "../../backend/statements";
import type { GraphBackend, TransactionBackend } from "../../backend/types";
import { type GraphDef } from "../../core/define-graph";
import { ConfigurationError } from "../../errors";
import { type StoreTransactionBackend } from "../../store/operation-scope";
import { createDataKeyedBag } from "../../utils/object";
import {
  type AggregateExpr,
  type AggregateOrderSpec,
  type FieldRef,
  mergeEdgeKinds,
  type QueryAst,
  type SortDirection,
} from "../ast";
import {
  compileNameCheckedQuery,
  type CompileQueryOptions,
} from "../compiler/index";
import type { DatabaseExpression } from "../expressions";
import { parseJsonPointer } from "../json-pointer";
import { type CompiledSelectSql } from "../sql-intent";
import { buildRowQueryAst } from "./ast-builder";
import { buildCompileOptions } from "./compile-options";
import { getQueryBuilderInternalContext } from "./internal-context";
import type {
  PreparedBindings,
  PreparedParameterDeclaration,
} from "./prepared-bindings";
import { hasParameterReferences } from "./prepared-query";
import { runQueryExecution } from "./query-operation";
import {
  buildQueryTemplate,
  type CompiledTemplate,
  executeTemplate,
  fillTemplateParams,
} from "./read-instant-template";
import {
  createQueryRelation,
  type ExecutableRelationQuery,
  executeRelationOn,
} from "./relation";
import { type QueryBuilderConfig, type QueryBuilderState } from "./types";
import { validateQueryRange, validateSortDirection } from "./validation";

/** Sentinel distinguishing "template not yet built" from a built `undefined`. */
const NOT_COMPUTED = Symbol("NOT_COMPUTED");

export type AggregateAliasMap = Readonly<
  Record<
    string,
    Readonly<{
      type: Readonly<{ schema: z.ZodType }>;
      optional: boolean;
    }>
  >
>;

export type AliasValue<
  Aliases extends AggregateAliasMap,
  Alias extends string,
> = Alias extends keyof Aliases ? Aliases[Alias] : never;

export type AliasSchemaValue<
  Aliases extends AggregateAliasMap,
  Alias extends string,
> = z.infer<AliasValue<Aliases, Alias>["type"]["schema"]>;

export type WithAliasOptionality<
  Value,
  Aliases extends AggregateAliasMap,
  Alias extends string,
> =
  AliasValue<Aliases, Alias>["optional"] extends true ? Value | undefined
  : Value;

export type PropertyValue<Value, Path extends readonly string[]> =
  Path extends readonly [] ? Value
  : Path extends (
    readonly [
      infer Head extends PropertyKey,
      ...infer Tail extends readonly string[],
    ]
  ) ?
    Head extends keyof Value ?
      PropertyValue<Value[Head], Tail>
    : unknown
  : unknown;

export type FieldResult<
  Field extends FieldRef,
  Aliases extends AggregateAliasMap,
> =
  Field extends (
    FieldRef<infer Declared, infer Alias, readonly string[], infer PropsPath>
  ) ?
    unknown extends Declared ?
      PropsPath extends readonly ["id"] ? string
      : PropsPath extends readonly ["kind"] ?
        AliasValue<Aliases, Alias>["type"] extends (
          Readonly<{
            kind: infer Kind;
          }>
        ) ?
          Kind
        : string
      : WithAliasOptionality<
          PropertyValue<AliasSchemaValue<Aliases, Alias>, PropsPath>,
          Aliases,
          Alias
        >
    : Declared
  : never;

export type AggregateFieldResult<
  Expression extends AggregateExpr,
  Aliases extends AggregateAliasMap,
> =
  Expression extends AggregateExpr<infer Function, infer Field> ?
    Function extends "count" | "countDistinct" ? number
    : Function extends "sum" | "avg" ? number | undefined
    : Function extends "min" | "max" ?
      unknown extends FieldResult<Field, Aliases> ? unknown
      : Exclude<FieldResult<Field, Aliases>, undefined> extends (
        string | number | Date
      ) ?
        Extract<FieldResult<Field, Aliases>, string | number | Date> | undefined
      : never
    : never
  : never;

/** Result type for aggregate queries, including SQL empty-set nullability. */
export type AggregateResult<
  R extends Record<string, FieldRef | AggregateExpr>,
  Aliases extends AggregateAliasMap = AggregateAliasMap,
> = {
  [K in keyof R]: R[K] extends AggregateExpr ?
    AggregateFieldResult<R[K], Aliases>
  : R[K] extends FieldRef ? FieldResult<R[K], Aliases>
  : never;
};

export type AggregateRelationFields<
  R extends Record<string, FieldRef | AggregateExpr>,
  Aliases extends AggregateAliasMap,
> = { [K in keyof R]: DatabaseExpression<AggregateResult<R, Aliases>[K]> };

/**
 * An aggregate query that can be executed.
 */
export class ExecutableAggregateQuery<
  G extends GraphDef,
  Aliases extends AggregateAliasMap,
  R extends Record<string, FieldRef | AggregateExpr>,
> {
  readonly #config: QueryBuilderConfig;
  readonly #state: QueryBuilderState;
  readonly #fields: R;
  // Per-instance compiled placeholder template, reused across execute() calls
  // (see #resolveTemplate). NOT_COMPUTED = not yet built; undefined = no fast
  // path.
  #template: CompiledTemplate | typeof NOT_COMPUTED | undefined = NOT_COMPUTED;

  constructor(config: QueryBuilderConfig, state: QueryBuilderState, fields: R) {
    this.#config = config;
    this.#state = state;
    this.#fields = fields;
  }

  /**
   * Builds the query AST.
   */
  toAst(): QueryAst {
    return buildRowQueryAst(this.#config, this.#state);
  }

  /**
   * Orders results by a grouped field or aggregate alias.
   *
   * `key` is one of the output names passed to `.aggregate({...})` — either
   * a grouped field (e.g. `genre`) or an aggregate alias (e.g. `bookCount`).
   * Both are ordered the same way: by referencing the SELECT-list output
   * column, since every `.aggregate()` field is projected with an alias.
   *
   * Chain multiple calls to sort by more than one key, in call order:
   * `.orderBy("genre").orderBy("bookCount", "desc")` sorts by genre first,
   * then by book count within each genre.
   *
   * @example
   * ```typescript
   * // Top 2 authors by book count
   * store.query()
   *   .from("Author", "a")
   *   .traverse("wrote", "e")
   *   .to("Book", "b")
   *   .groupByNode("a")
   *   .aggregate({ author: field("a", "name"), bookCount: count("b") })
   *   .orderBy("bookCount", "desc")
   *   .limit(2)
   *   .execute();
   * ```
   */
  orderBy<K extends keyof R & string>(
    key: K,
    direction: SortDirection = "asc",
  ): ExecutableAggregateQuery<G, Aliases, R> {
    validateSortDirection(direction);
    if (!Object.hasOwn(this.#fields, key))
      throw new ConfigurationError(
        `Aggregate orderBy() output "${key}" is not projected by this query.`,
        { operation: "aggregate.orderBy", outputName: key },
      );
    const orderSpec: AggregateOrderSpec = { outputName: key, direction };
    return new ExecutableAggregateQuery(
      this.#config,
      {
        ...this.#state,
        aggregateOrderBy: [...this.#state.aggregateOrderBy, orderSpec],
      },
      this.#fields,
    );
  }

  /**
   * Limits the number of results.
   */
  limit(n: number): ExecutableAggregateQuery<G, Aliases, R> {
    validateQueryRange(n, "limit");
    return new ExecutableAggregateQuery(
      this.#config,
      { ...this.#state, limit: n },
      this.#fields,
    );
  }

  /**
   * Offsets the results.
   */
  offset(n: number): ExecutableAggregateQuery<G, Aliases, R> {
    validateQueryRange(n, "offset");
    return new ExecutableAggregateQuery(
      this.#config,
      { ...this.#state, offset: n },
      this.#fields,
    );
  }

  /**
   * Compiles the query and returns the SQL text and parameters.
   *
   * Requires a backend to be configured (the backend determines the SQL dialect).
   * Use this for debugging, logging, or running the query with a custom executor.
   */
  toSQL(): Readonly<{ sql: string; params: readonly unknown[] }> {
    const compileSql =
      this.#config.backend === undefined ?
        undefined
      : operationFacts(this.#config.backend).compileSql;
    if (!compileSql) {
      throw new Error(
        "Cannot convert to SQL: no backend configured or backend does not support compileSql. " +
          "Use store.query() to get a backend-aware query builder.",
      );
    }
    return compileSql(this.compile());
  }

  /**
   * Compiles the query to TypeGraph's database-independent SQL fragment.
   */
  compile(): CompiledSelectSql {
    // Emits a directly-runnable statement with the read instant as a literal;
    // this is not the reusable placeholder template execute() caches (see
    // #resolveTemplate).
    const ast = this.toAst();
    return compileNameCheckedQuery(
      ast,
      this.#config.graphId,
      this.#compileOptions(),
      "decoded",
    );
  }

  /** Adapts this compatibility aggregate builder to the shared relation API. */
  asRelation(): ExecutableRelationQuery<
    AggregateRelationFields<R, Aliases>,
    AggregateResult<R, Aliases>
  > {
    const ast = this.toAst();
    const internalContext = getQueryBuilderInternalContext(this.#config);
    const columns = Object.entries(this.#fields).map(
      ([outputName, expression]) => ({
        outputName,
        valueType:
          (
            expression.__type === "aggregate" &&
            (expression.function === "count" ||
              expression.function === "countDistinct" ||
              expression.function === "sum" ||
              expression.function === "avg")
          ) ?
            ("number" as const)
          : ((expression.__type === "aggregate" ?
              expression.field.valueType
            : expression.valueType) ?? "unknown"),
        nullable: this.#aggregateOutputNullable(expression),
      }),
    );

    return createQueryRelation<
      AggregateRelationFields<R, Aliases>,
      AggregateResult<R, Aliases>
    >({
      query: ast,
      definition: {
        columns,
        fields: {} as AggregateRelationFields<R, Aliases>,
        config: this.#config,
        provenance: {
          graphId: this.#config.graphId,
          executionTarget:
            this.#config.backend === undefined ?
              undefined
            : backendDerivationRoot(this.#config.backend),
          recordedAsOf: ast.recordedAsOf,
          checked: internalContext.expectedSchemaVersion !== undefined,
          temporalCoordinate: JSON.stringify(ast.temporalMode),
        },
        decodeRow: (row) => this.#mapRow(row),
      },
      // The aggregate's output ordering reads its projected columns.
      liftOrdering: ({ aggregateOrderBy, ...unordered }, scope) => ({
        source: unordered,
        orderBy: (aggregateOrderBy ?? []).map((order) => ({
          expression: scope.columns[order.outputName as keyof R],
          direction: order.direction,
          nulls: order.direction === "asc" ? "last" : "first",
        })),
      }),
    });
  }

  /**
   * @internal Refuses, before any statement is sent, an aggregate whose
   * statement has colliding generated SQL names. `store.batch()` runs it for
   * every item before its first statement.
   */
  checkSqlNamesBeforeExecution?(): void {
    this.asRelation().checkSqlNamesBeforeExecution?.();
  }

  /**
   * Runs on the target it is given, as its relation's `executeOn` does. The
   * target is not checked against the database this query was built on.
   */
  executeOn(
    backend: GraphBackend | TransactionBackend,
  ): Promise<readonly AggregateResult<R, Aliases>[]>;
  executeOn(
    backend: GraphBackend | StoreTransactionBackend,
  ): Promise<readonly AggregateResult<R, Aliases>[]> {
    return executeRelationOn(this.asRelation(), backend);
  }

  first(): Promise<AggregateResult<R, Aliases> | undefined> {
    return this.asRelation().first();
  }

  count(): Promise<number> {
    return this.asRelation().count();
  }

  exists(): Promise<boolean> {
    return this.asRelation().exists();
  }

  prepare(): Readonly<{
    execute: (
      bindings: Readonly<Record<string, unknown>>,
    ) => Promise<readonly AggregateResult<R, Aliases>[]>;
    bind: (
      bindings: Readonly<Record<string, unknown>>,
    ) => ExecutableRelationQuery<
      AggregateRelationFields<R, Aliases>,
      AggregateResult<R, Aliases>
    >;
  }>;
  prepare<const Parameters extends PreparedParameterDeclaration>(
    parameters: Parameters,
  ): Readonly<{
    execute: (
      bindings: PreparedBindings<Parameters>,
    ) => Promise<readonly AggregateResult<R, Aliases>[]>;
    bind: (
      bindings: PreparedBindings<Parameters>,
    ) => ExecutableRelationQuery<
      AggregateRelationFields<R, Aliases>,
      AggregateResult<R, Aliases>
    >;
  }>;
  prepare(parameters?: PreparedParameterDeclaration) {
    const relation = this.asRelation();
    return parameters === undefined ?
        relation.prepare()
      : relation.prepare(parameters);
  }

  /** @internal Embedding contract consumed by `store.batchOnce()`. */
  compileOneStatementBatchItem() {
    return this.asRelation().compileOneStatementBatchItem();
  }

  #aggregateOutputNullable(expression: FieldRef | AggregateExpr): boolean {
    if (expression.__type === "aggregate")
      return (
        expression.function !== "count" &&
        expression.function !== "countDistinct"
      );

    const traversal = this.#state.traversals.find(
      (candidate) =>
        candidate.nodeAlias === expression.alias ||
        candidate.edgeAlias === expression.alias,
    );
    const aliasIsOptional = traversal?.optional ?? false;
    if (expression.path[0] !== "props" || expression.jsonPointer === undefined)
      return aliasIsOptional;

    const segments = parseJsonPointer(expression.jsonPointer);
    const [fieldName, ...nestedPath] = segments;
    if (fieldName === undefined) return aliasIsOptional;
    const kindNames =
      traversal === undefined ? this.#state.startKinds
      : traversal.edgeAlias === expression.alias ? mergeEdgeKinds(traversal)
      : traversal.nodeKinds;
    let typeInfo =
      traversal?.edgeAlias === expression.alias ?
        this.#config.schemaIntrospector.getSharedEdgeFieldTypeInfo(
          kindNames,
          fieldName,
        )
      : this.#config.schemaIntrospector.getSharedFieldTypeInfo(
          kindNames,
          fieldName,
        );
    let nullable = aliasIsOptional || (typeInfo?.nullable ?? true);
    for (const segment of nestedPath) {
      typeInfo = typeInfo?.shape?.[segment];
      nullable ||= typeInfo?.nullable ?? true;
    }
    return nullable;
  }

  #compileOptions(): CompileQueryOptions {
    return buildCompileOptions(this.#config);
  }

  /**
   * The cached placeholder template for this aggregate query, or `undefined`
   * when no fast path applies. Built once per instance; the read instant is
   * filled fresh per execution by {@link fillTemplateParams}.
   */
  #resolveTemplate(ast: QueryAst): CompiledTemplate | undefined {
    if (this.#template !== NOT_COMPUTED) return this.#template;
    const compileSql =
      this.#config.backend === undefined ?
        undefined
      : operationFacts(this.#config.backend).compileSql;
    this.#template = buildQueryTemplate(
      ast,
      this.#config.graphId,
      this.#compileOptions(),
      compileSql === undefined ? undefined : { compileSql },
    );
    return this.#template;
  }

  /**
   * Executes the query and returns typed results.
   *
   * @throws Error if no backend is configured
   */
  async execute(): Promise<readonly AggregateResult<R, Aliases>[]> {
    if (
      getQueryBuilderInternalContext(this.#config).expectedSchemaVersion !==
      undefined
    ) {
      throw new ConfigurationError(
        "Aggregate queries are unavailable inside withCheckedReads().",
        { operation: "withCheckedReads.aggregate" },
      );
    }
    const backend = this.#config.backend;
    if (!backend) {
      throw new Error(
        "Cannot execute query: no backend configured. " +
          "Use store.query() or pass a backend to createQueryBuilder().",
      );
    }

    const ast = this.toAst();
    // Aggregate queries expose no `.prepare()`, so a param() ref can never be
    // bound — reject it with clear guidance instead of a downstream "missing
    // binding" error once it reaches the template's placeholder fill.
    if (hasParameterReferences(ast)) {
      throw new Error(
        "Aggregate queries do not support param() references; bind a concrete value instead.",
      );
    }

    return runQueryExecution(
      this.#config,
      async (source) => {
        const template =
          hasStatement(source, "executeRaw") ?
            this.#resolveTemplate(ast)
          : undefined;
        const rows =
          template === undefined ?
            await dispatch<Record<string, unknown>>(
              source,
              "execute",
              compileNameCheckedQuery(
                ast,
                this.#config.graphId,
                this.#compileOptions(),
                "decoded",
              ),
            )
          : await executeTemplate(
              <Row>(sqlText: string, templateParams: readonly unknown[]) =>
                dispatch<Row>(source, "executeRaw", sqlText, templateParams),
              template,
              fillTemplateParams(
                template.params,
                {},
                this.#config.dialect ?? "sqlite",
              ),
            );

        return this.#mapResults(rows);
      },
      backend,
    );
  }

  /**
   * Maps raw database rows to typed results.
   * Handles database-specific value conversions:
   * - PostgreSQL returns bigint/numeric as strings → convert to numbers
   * - SQLite returns JSON booleans as 0/1 numbers → convert to booleans
   * - PostgreSQL returns JSON booleans as "true"/"false" strings → convert to booleans
   */
  #mapResults(
    rows: readonly Record<string, unknown>[],
  ): readonly AggregateResult<R, Aliases>[] {
    return rows.map((row) => this.#mapRow(row));
  }

  #mapRow(row: Record<string, unknown>): AggregateResult<R, Aliases> {
    // Data-keyed: the caller's aggregate/group aliases. An alias may be
    // `__proto__` (it is a caller-supplied string), and `result[key] = value`
    // on a `{}` literal would hand that key to `Object.prototype`'s setter
    // and drop the value.
    const result = createDataKeyedBag<unknown>();
    for (const key of Object.keys(this.#fields)) {
      const field = this.#fields[key];
      if (!field) continue;
      const value = row[key];

      if (field.__type === "aggregate") {
        result[key] = normalizeAggregateValue(field, value);
        continue;
      }

      result[key] = normalizeFieldValue(field, value);
    }
    // SPREAD at the boundary. The null-prototype bag is an internal write-side
    // protection, not something a caller asked for: returned as-is, an
    // aggregate row had no `toString`, no `hasOwnProperty`, and answered
    // `false` to `instanceof Object` — a public behavior regression against
    // every other row this library returns. Spread copies own properties with
    // CreateDataProperty rather than Set, so a `__proto__` ALIAS survives as
    // an own key while `Object.prototype` is restored; the same pattern
    // `rowToNode` and `buildSelectableNode` already use.
    return { ...result } as AggregateResult<R, Aliases>;
  }
}

function normalizeAggregateValue(
  expression: AggregateExpr,
  value: unknown,
): unknown {
  if (value === null) return undefined;

  if (
    expression.function === "count" ||
    expression.function === "countDistinct" ||
    expression.function === "sum" ||
    expression.function === "avg" ||
    expression.field.valueType === "number"
  ) {
    // PostgreSQL returns bigint/numeric aggregates as strings.
    return typeof value === "string" ? Number(value) : value;
  }

  if (expression.field.valueType === "boolean") {
    return normalizeBooleanValue(value);
  }

  if (expression.field.valueType === "date") {
    return normalizeDateValue(value);
  }

  return value;
}

function normalizeDateValue(value: unknown): unknown {
  if (value instanceof Date) return value;
  if (typeof value === "string" || typeof value === "number") {
    return new Date(value);
  }
  return value;
}

/**
 * Converts database-specific boolean encodings to JS booleans.
 *
 * - SQLite json_extract() returns 0/1 for JSON booleans
 * - PostgreSQL #>> returns "true"/"false" for JSON booleans
 */
function normalizeBooleanValue(value: unknown): unknown {
  if (value === null) return undefined;
  if (value === true || value === false) return value;
  if (value === 1) return true;
  if (value === 0) return false;
  if (value === "true") return true;
  if (value === "false") return false;
  if (value === "1") return true;
  if (value === "0") return false;
  return value;
}

function normalizeFieldValue(field: FieldRef, value: unknown): unknown {
  if (value === null) return undefined;

  if (field.valueType === "boolean") {
    return normalizeBooleanValue(value);
  }

  if (field.valueType === "date") {
    return normalizeDateValue(value);
  }

  return value;
}
