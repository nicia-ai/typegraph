/**
 * Resolves the compiled template a builder query executes, treating an ad-hoc
 * query as already prepared: its operand values are lifted out
 * (`query-shape.ts`) and the compiled remainder is shared by every query of
 * the same shape.
 *
 * Ownership. A template belongs to everything that decided its text: the key
 * covers the query, and a {@link CompileEnvironment} covers the rest (every
 * compile option and the function that renders the fragment). Environments
 * hang off the {@link KindRegistry} each Store builds for itself, so a
 * template never outlives its Store, never crosses graphs, and is not seen by
 * the Store an evolved schema produces.
 *
 * Trust. A lifted compile can only add a cache entry. When it throws, loses a
 * lifted value, or produces a statement that cannot run as raw text, the shape
 * is recorded as unshareable and every such query compiles from its own
 * values, which is also where an invalid query's error comes from.
 */
import { backendDerivationChain } from "../../backend/derive-backend";
import { isUnmutatedBundledLazyBackend } from "../../backend/lazy-backend";
import { type KindRegistry } from "../../registry/kind-registry";
import { getOrCreateLru } from "../../utils/lru";
import { requireDefined } from "../../utils/presence";
import { type ComposableQuery, type QueryAst } from "../ast";
import {
  compileNameCheckedQuery,
  type CompileQueryOptions,
} from "../compiler/index";
import { getDialect } from "../dialect";
import { type SqlDialect } from "../dialect/types";
import { isSqlPlaceholder, renderSql, sql } from "../sql-fragment";
import { type CompiledSelectSql } from "../sql-intent";
import { buildCompileOptions } from "./compile-options";
import {
  describeQueryShape,
  liftQueryLiterals,
  literalSlotName,
  type QueryShape,
  type QueryShapeOptions,
} from "./query-shape";
import {
  buildReadInstantTemplate,
  type CompiledTemplate,
  composableNeedsCurrentReadInstant,
  fillTemplateParams,
  type SqlCompilerBackend,
} from "./read-instant-template";
import { type QueryBuilderConfig } from "./types";

/** Templates one environment retains, least recently used evicted first. */
const MAX_TEMPLATES_PER_ENVIRONMENT = 256;

/**
 * Environments one registry retains, least recently used evicted first. A Store compiles under one or two (its
 * own backend, a decorated one); the bound only stops a caller that builds a
 * new backend wrapper per call from accumulating them.
 */
const MAX_ENVIRONMENTS_PER_REGISTRY = 8;

/** A template plus the values lifted from the query it was resolved for. */
export type StatementTemplate = CompiledTemplate &
  Readonly<{
    bindings: Readonly<Record<string, unknown>>;
    listParameters: ReadonlyMap<string, unknown>;
  }>;

type StatementTemplateRequest<Query extends ComposableQuery> = Readonly<{
  config: QueryBuilderConfig;
  query: Query;
  /**
   * Names the statement `compile` builds around the query. Two requests with
   * one tag must differ only in `config` and `query`.
   */
  statement: string;
  /** Must depend on nothing but its arguments, the graph id and the tag. */
  compile: (query: Query, options: CompileQueryOptions) => CompiledSelectSql;
}>;

type CompileEnvironment = Readonly<{
  options: CompileQueryOptions;
  renderer: unknown;
  /** `undefined` is a shape that must compile from its own values. */
  templates: Map<string, Readonly<{ shared: CompiledTemplate | undefined }>>;
}>;

const environmentsByRegistry = new WeakMap<
  KindRegistry,
  CompileEnvironment[]
>();

/**
 * The template for `request`, shared with every query of its shape where that
 * is sound and compiled for this query alone otherwise. `undefined` when the
 * backend cannot run raw SQL text or the statement cannot be templated; the
 * caller then compiles a literal statement for `backend.execute`.
 */
export function resolveStatementTemplate<Query extends ComposableQuery>(
  request: StatementTemplateRequest<Query>,
): StatementTemplate | undefined {
  const options = templateOptions(request.config);
  const shared = sharedTemplate(request, options);
  if (shared !== undefined) return shared;
  const own = compileTemplate(request, request.query, options);
  return own === undefined ? undefined : (
      { ...own, bindings: {}, listParameters: new Map() }
    );
}

/** {@link resolveStatementTemplate}, for a caller that only gains by sharing. */
export function resolveSharedTemplate<Query extends ComposableQuery>(
  request: StatementTemplateRequest<Query>,
): StatementTemplate | undefined {
  return sharedTemplate(request, templateOptions(request.config));
}

/**
 * The request for a statement whose rows are decoded by result-column name:
 * the one every row-returning builder query sends.
 */
export function rowsStatement(
  config: QueryBuilderConfig,
  query: QueryAst,
): StatementTemplateRequest<QueryAst> {
  return {
    config,
    query,
    statement: "rows",
    compile: (ast, options) =>
      compileNameCheckedQuery(
        ast,
        config.graphId,
        options,
        "decoded",
        "executed",
      ),
  };
}

/** The parameters of one execution of `template`. */
export function fillStatementTemplate(
  template: StatementTemplate,
  dialect: SqlDialect,
): unknown[] {
  return fillTemplateParams(
    template.params,
    template.bindings,
    dialect,
    template.listParameters,
  );
}

function templateOptions(config: QueryBuilderConfig): CompileQueryOptions {
  return { ...buildCompileOptions(config), readInstant: "placeholder" };
}

function sharedTemplate<Query extends ComposableQuery>(
  request: StatementTemplateRequest<Query>,
  options: CompileQueryOptions,
): StatementTemplate | undefined {
  const { config, query, statement } = request;
  if (config.backend?.compileSql === undefined) return undefined;
  const shapeOptions: QueryShapeOptions = {
    packsLiteralLists: packsLiteralLists(options.dialect ?? "sqlite"),
  };
  const shape = describeQueryShape(query, shapeOptions);
  if (shape === undefined) return undefined;

  const { templates } = environmentFor(config, options);
  const key = `${statement}:${config.graphId.length}:${config.graphId}${shape.key}`;
  const { shared } = getOrCreateLru(
    templates,
    key,
    MAX_TEMPLATES_PER_ENVIRONMENT,
    () => ({
      shared: compileShared(request, options, shape, shapeOptions),
    }),
  );
  return shared === undefined ? undefined : (
      {
        sql: shared.sql,
        params: shared.params,
        bindings: Object.fromEntries(
          shape.values.map((value, index) => [literalSlotName(index), value]),
        ),
        listParameters: shape.listSlots,
      }
    );
}

function compileTemplate<Query extends ComposableQuery>(
  request: StatementTemplateRequest<Query>,
  query: Query,
  options: CompileQueryOptions,
): CompiledTemplate | undefined {
  return buildReadInstantTemplate({
    compile: () => request.compile(query, options),
    backend: request.config.backend,
    needsReadInstant: composableNeedsCurrentReadInstant(query),
  });
}

function compileShared<Query extends ComposableQuery>(
  request: StatementTemplateRequest<Query>,
  options: CompileQueryOptions,
  shape: QueryShape,
  shapeOptions: QueryShapeOptions,
): CompiledTemplate | undefined {
  try {
    const template = compileTemplate(
      request,
      liftQueryLiterals(request.query, shapeOptions),
      options,
    );
    return template !== undefined && bindsEveryValue(template, shape) ?
        template
      : undefined;
  } catch {
    // The query's own compile runs next. It succeeds where only the lifting
    // was unsupported, and states the refusal where the query is invalid.
    return undefined;
  }
}

/**
 * Whether each lifted value is bound by the statement. One that is not was
 * consumed or dropped at compile time, so the text may depend on it.
 */
function bindsEveryValue(
  template: CompiledTemplate,
  shape: QueryShape,
): boolean {
  const bound = new Set(
    template.params
      .filter((parameter) => isSqlPlaceholder(parameter))
      .map((placeholder) => placeholder.name),
  );
  return shape.values.every((_value, index) =>
    bound.has(literalSlotName(index)),
  );
}

// ============================================================
// Compile environments
// ============================================================

type OptionComparator = (left: unknown, right: unknown) => boolean;

/**
 * How each compile option is recognised as unchanged. Options built once per
 * registry, schema or backend compare by identity; the verdict
 * `buildCompileOptions` derives afresh each time compares by content. A new
 * option does not compile here until it states its rule.
 */
const SAME_OPTION = {
  dialect: Object.is,
  schema: Object.is,
  fulltextStrategy: Object.is,
  vectorStrategy: Object.is,
  windowFunctions: Object.is,
  orderedAggregates: Object.is,
  vectorSlots: Object.is,
  fulltextLanguages: Object.is,
  recordedReadBinding: Object.is,
  readInstant: Object.is,
  identitySameIdAcrossKinds: Object.is,
  identityRegisteredKinds: Object.is,
  recursiveTraversal: sameJson,
  indexedDatePointers: Object.is,
  spellScannedKind: Object.is,
} as const satisfies Record<keyof CompileQueryOptions, OptionComparator>;

const OPTION_COMPARATORS = Object.entries(SAME_OPTION) as readonly (readonly [
  keyof CompileQueryOptions,
  OptionComparator,
])[];

function sameJson(left: unknown, right: unknown): boolean {
  return left === right || JSON.stringify(left) === JSON.stringify(right);
}

function environmentFor(
  config: QueryBuilderConfig,
  options: CompileQueryOptions,
): CompileEnvironment {
  let environments = environmentsByRegistry.get(config.registry);
  if (environments === undefined) {
    environments = [];
    environmentsByRegistry.set(config.registry, environments);
  }
  const renderer = rendererIdentity(requireDefined(config.backend));
  const index = environments.findIndex(
    (environment) =>
      environment.renderer === renderer &&
      OPTION_COMPARATORS.every(([option, same]) =>
        same(environment.options[option], options[option]),
      ),
  );
  const known = environments[index];
  if (known !== undefined) {
    // Most recently used last, so a caller that keeps minting environments
    // evicts its own rather than the one the Store works in.
    if (index !== environments.length - 1) {
      environments.splice(index, 1);
      environments.push(known);
    }
    return known;
  }
  const created: CompileEnvironment = {
    options,
    renderer,
    templates: new Map(),
  };
  environments.push(created);
  if (environments.length > MAX_ENVIRONMENTS_PER_REGISTRY) environments.shift();
  return created;
}

const BUNDLED_RENDERER = Symbol("bundled SQL renderer");

/**
 * What decides how `backend` renders a fragment. The bundled factories bind a
 * new `compileSql` per transaction, all rendering by dialect alone (which the
 * environment compares), so they share one identity. A view derived from one
 * (a recorded overlay, a hooked Store) is as bundled as the function it
 * forwards. Any other backend is known by the function it supplies.
 */
function rendererIdentity(
  backend: NonNullable<QueryBuilderConfig["backend"]>,
): unknown {
  const { compileSql } = backend;
  for (const source of backendDerivationChain(backend)) {
    if (
      isUnmutatedBundledLazyBackend(source) &&
      (source as SqlCompilerBackend).compileSql === compileSql
    )
      return BUNDLED_RENDERER;
  }
  return compileSql;
}

// ============================================================
// Dialect list packing
// ============================================================

const literalListPacking = new Map<SqlDialect, boolean>();

/**
 * Whether the dialect renders a literal `IN` list exactly as it renders one
 * bound list parameter. Observed from the adapter's own two members, so no
 * dialect is named and an adapter that changes either form is still answered
 * correctly.
 */
function packsLiteralLists(dialect: SqlDialect): boolean {
  const known = literalListPacking.get(dialect);
  if (known !== undefined) return known;
  const adapter = getDialect(dialect);
  const left = sql.identifier("probe");
  const literal = renderSql(
    adapter.inList(left, ["a", "b"], false),
    dialect,
  ).sql;
  const parameter = renderSql(
    adapter.inListParameter(left, sql.placeholder("probe"), {
      negated: false,
      elementType: "string",
    }),
    dialect,
  ).sql;
  const packs = literal === parameter;
  literalListPacking.set(dialect, packs);
  return packs;
}
