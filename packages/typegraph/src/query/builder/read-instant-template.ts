/**
 * Compiled-SQL template cache keyed on the reserved read-instant placeholder.
 *
 * A "current" (live) query bakes its valid-time read instant into the compiled
 * SQL as a bound parameter. Recompiling the whole AST on every execution just
 * to refresh that one value — the behavior PR #246 introduced to fix a frozen
 * "now" — is pure waste: the SQL text is byte-identical across calls, only the
 * instant differs. This module compiles the statement ONCE in `"placeholder"`
 * mode (the read instant becomes {@link CURRENT_READ_INSTANT_PLACEHOLDER}
 * instead of a frozen value), caches the resulting `{ sql, params }`, and fills
 * a fresh instant into the placeholder on every execution via
 * {@link fillTemplateParams}.
 *
 * The fast path requires a backend that can both compile a TypeGraph `SqlFragment`
 * to text (`compileSql`) and execute pre-compiled text (`executeRaw`). Custom
 * or async backends without those members fall back to per-call recompilation,
 * exactly as before.
 */
import type { GraphBackend } from "../../backend/types";
import { ConfigurationError } from "../../errors";
import { nowIso } from "../../utils/date";
import { readOwnProperty } from "../../utils/object";
import { type ComposableQuery, type QueryAst } from "../ast";
import {
  compileNameCheckedQuery,
  type CompileQueryOptions,
} from "../compiler/index";
import { CURRENT_READ_INSTANT_PLACEHOLDER } from "../compiler/temporal";
import { getDialect } from "../dialect";
import { bindSqlValue } from "../dialect/profile";
import { type SqlDialect } from "../dialect/types";
import { isSqlPlaceholder, type SqlFragment } from "../sql-fragment";
import {
  type CompiledSelectSql,
  executeReadTemplate,
  isRawExecutable,
  registerReadTemplate,
} from "../sql-intent";

/**
 * A compiled statement ready for `executeRaw`: SQL text plus a positional
 * parameter list that may still contain unfilled named placeholder objects
 * (the read instant, and any user `param()` refs on a prepared query).
 */
export type CompiledTemplate = Readonly<{
  sql: string;
  params: readonly unknown[];
}>;

/** Compiles a TypeGraph `SqlFragment` to `{ sql, params }` without executing. */
type CompileSqlFunction = (query: SqlFragment) => CompiledTemplate;

/**
 * The receiver-free slice of a backend used to build a template.
 */
export type SqlCompilerBackend = Readonly<{ compileSql?: CompileSqlFunction }>;

/** Whether a compiled template carries the reserved read-instant placeholder. */
function templateHasReadInstant(template: CompiledTemplate): boolean {
  return template.params.some(
    (parameter) =>
      isSqlPlaceholder(parameter) &&
      parameter.name === CURRENT_READ_INSTANT_PLACEHOLDER,
  );
}

/**
 * True when a query's compiled SQL must bind a fresh "current" instant per
 * execution — i.e. it reads valid-time "current" and is not pinned to a
 * recorded instant (a recorded pin replaces the wall clock with a fixed
 * instant).
 *
 * This is the *guard's* question, not "does the statement contain a read
 * instant". An `includeEnded` or `includeTombstones` read drops node validity,
 * but if it expands identity its class relation still binds the wall clock for
 * the assertion window — so such a statement can carry a read instant while
 * this returns false. That is safe rather than stale: placeholder-mode
 * compilation templatizes every read-instant emission through the one
 * placeholder seam, and {@link fillTemplateParams} fills a fresh value on each
 * execution whether or not the guard demanded one. `false` only relaxes the
 * "the placeholder MUST be present" check, which exists to refuse caching a
 * statement that froze "now" into a literal.
 */
function queryAstNeedsCurrentReadInstant(ast: QueryAst): boolean {
  return ast.temporalMode.mode === "current" && ast.recordedAsOf === undefined;
}

/** {@link queryAstNeedsCurrentReadInstant} lifted over a set operation's operands. */
export function composableNeedsCurrentReadInstant(
  query: ComposableQuery,
): boolean {
  if ("__type" in query) {
    return (
      composableNeedsCurrentReadInstant(query.left) ||
      composableNeedsCurrentReadInstant(query.right)
    );
  }
  return queryAstNeedsCurrentReadInstant(query);
}

type BuildReadInstantTemplateArguments = Readonly<{
  /** Compiles the statement in `"placeholder"` read-instant mode. */
  compile: () => CompiledSelectSql;
  /**
   * The backend, whose `compileSql` produces the cacheable text. When it (or
   * its `compileSql`) is absent the backend has no raw-execution fast path, so
   * there is no template to build.
   */
  backend: SqlCompilerBackend | undefined;
  /**
   * Whether the source query requires a fresh instant per execution (see
   * {@link queryAstNeedsCurrentReadInstant}). Used as a correctness guard: a
   * query that needs a read instant but whose compiled template carries no
   * read-instant placeholder has frozen "now" into a literal, so it is NOT
   * safe to cache — the caller must recompile per call instead.
   */
  needsReadInstant: boolean;
}>;

/**
 * Compiles the reusable placeholder template, or returns `undefined` when the
 * statement cannot be safely cached (or the backend has no raw-execution fast
 * path).
 *
 * The `needsReadInstant` guard enforces the lesson of the #246 freshness
 * regression: if the query needs a "current" instant yet the placeholder-mode
 * compilation did not templatize one, some read-instant emission escaped the
 * placeholder seam and would freeze into the cache. Every "current" query in
 * the builder's compile pipeline binds its instant through the one placeholder
 * seam, so this branch is unreachable by construction today; it exists to fail
 * safe — degrading to correct-but-uncached — if a future emission path forgets
 * the mode, rather than resting the invariant on a whole-compiler proof.
 */
export function buildReadInstantTemplate(
  args: BuildReadInstantTemplateArguments,
): CompiledTemplate | undefined {
  const { backend } = args;
  if (backend?.compileSql === undefined) return undefined;

  const compiled = args.compile();
  // A statement whose execution semantics ride on the compiled SQL OBJECT
  // (pgvector ANN GUCs, force-custom-plan) loses them when flattened to raw
  // text, so it can't take the executeRaw fast path — the caller falls back to
  // backend.execute, which honors the brand. See isRawExecutable.
  if (!isRawExecutable(compiled)) return undefined;

  const template = backend.compileSql(compiled);
  if (args.needsReadInstant && !templateHasReadInstant(template)) {
    return undefined;
  }
  registerReadTemplate(compiled, template);
  return template;
}

/**
 * Convenience over {@link buildReadInstantTemplate} for a standard (non
 * set-operation) query: compiles `ast` in placeholder mode via
 * {@link compileNameCheckedQuery} and derives
 * {@link queryAstNeedsCurrentReadInstant}. Every caller decodes the template's
 * rows by result-column name, so the template is refused when its generated
 * SQL names collide or a decoded name would be clipped.
 * Set operations call {@link buildReadInstantTemplate} directly with their own
 * compile function and composable need-check.
 */
export function buildQueryTemplate(
  ast: QueryAst,
  graphId: string,
  compileOptions: CompileQueryOptions,
  backend: SqlCompilerBackend | undefined,
): CompiledTemplate | undefined {
  return buildReadInstantTemplate({
    compile: () =>
      compileNameCheckedQuery(
        ast,
        graphId,
        { ...compileOptions, readInstant: "placeholder" },
        "decoded",
      ),
    backend,
    needsReadInstant: queryAstNeedsCurrentReadInstant(ast),
  });
}

/** A backend's `executeRaw`, which every cached template runs through. */
type ExecuteRawFunction = NonNullable<GraphBackend["executeRaw"]>;

/**
 * Runs `template`'s text with its filled `params` through `executeRaw`,
 * classified as a read for the extent of the execution when the template
 * carries the read brand ({@link executeReadTemplate}).
 */
export function executeTemplate(
  executeRaw: ExecuteRawFunction,
  template: CompiledTemplate,
  params: readonly unknown[],
): Promise<readonly Record<string, unknown>[]> {
  return executeReadTemplate(template, () =>
    executeRaw<Record<string, unknown>>(template.sql, params),
  );
}

const EMPTY_LIST_PARAMETERS: ReadonlyMap<string, unknown> = new Map();

/**
 * Resolves a template's positional parameters for `executeRaw`, replacing
 * every {@link Placeholder} with a concrete value:
 *
 * - the reserved read-instant placeholder → a single fresh {@link nowIso}
 *   sampled once and shared by every occurrence, preserving the "one instant
 *   per statement" invariant the literal path guaranteed;
 * - a user `param()` placeholder → its binding, mapped the same way the
 *   compile path binds a literal (Date → ISO string; everything else through
 *   the dialect's `bindValue`);
 * - a list-valued `param()` placeholder (the whole right side of
 *   `in()`/`notIn()`) → the dialect's packed representation of the array, so
 *   the statement binds ONE value no matter how long the list is.
 */
export function fillTemplateParams(
  params: readonly unknown[],
  bindings: Readonly<Record<string, unknown>>,
  dialect: SqlDialect,
  listParameters: ReadonlyMap<string, unknown> = EMPTY_LIST_PARAMETERS,
): unknown[] {
  let readInstant: string | undefined;
  return params.map((parameter) => {
    if (!isSqlPlaceholder(parameter)) return parameter;

    const name = parameter.name;
    if (name === CURRENT_READ_INSTANT_PLACEHOLDER) {
      readInstant ??= nowIso();
      return readInstant;
    }

    // Own-key read: a parameter named after an `Object.prototype` member must
    // read as an absent binding, not as the inherited member (the same guard
    // `bindSqlValue`'s placeholder path applies).
    const value = readOwnProperty(bindings, name);
    if (value === undefined) {
      throw new ConfigurationError(`Missing binding for parameter "${name}"`, {
        parameterName: name,
      });
    }
    if (listParameters.has(name)) {
      assertListBinding(name, value);
      return getDialect(dialect).packListValue(value);
    }
    return bindSqlValue(value, dialect);
  });
}

/**
 * Narrows a binding destined for an `in()`/`notIn()` parameter to an array.
 * An empty array is valid — it compiles to an empty relation, matching the
 * literal `in([])` short circuit.
 */
export function assertListBinding(
  name: string,
  value: unknown,
): asserts value is readonly unknown[] {
  if (Array.isArray(value)) return;
  throw new ConfigurationError(
    `Parameter "${name}" must be an array for in()/notIn()`,
    { parameterName: name, actualType: typeof value },
  );
}
