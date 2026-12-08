import { typeGraphGlobalSymbol } from "../utils/global-symbol";
import { type SqlFragment } from "./sql-fragment";

declare const SqlIntentBrand: unique symbol;

export type SqlIntent = "rows" | "statement" | "temporary-statement";

export type IntentSql<I extends SqlIntent> = SqlFragment &
  Readonly<{ [SqlIntentBrand]: I }>;

export type CompiledRowsSql = IntentSql<"rows">;
export type CompiledSelectSql = CompiledRowsSql;
export type CompiledStatementSql = IntentSql<"statement">;
export type CompiledTemporaryStatementSql = IntentSql<"temporary-statement">;

export function asCompiledRowsSql(query: SqlFragment): CompiledRowsSql {
  return query as CompiledRowsSql;
}

/**
 * THE read brand: `query` is one `SELECT` (or `WITH … SELECT`) that takes no
 * lock and calls no writing or locking function, so dispatching it is never
 * an effect (`backend/statement-class.ts`). Never apply it to DML, with or
 * without `RETURNING`, to a data-modifying CTE, to `SELECT … FOR UPDATE` /
 * `FOR SHARE`, to a `SELECT` of `pg_advisory_*`, `nextval` or `set_config`,
 * or to a generic seam that carries statements of more than one class. The
 * brand rides on this fragment object only: a statement composed from it is a
 * new fragment and starts unbranded.
 */
export function asCompiledSelectSql(query: SqlFragment): CompiledSelectSql {
  readIntentQueries.add(query);
  statementBrandObserver?.({ brand: "read", statement: query });
  return asCompiledRowsSql(query);
}

export function asCompiledStatementSql(
  query: SqlFragment,
): CompiledStatementSql {
  return query as CompiledStatementSql;
}

/**
 * Marks an internal statement that may write only connection-local temporary
 * state. This is intentionally separate from the public raw-statement intent:
 * history-enabled stores block arbitrary raw writes but iterative graph
 * operations still need to manage ephemeral working tables. Carries the
 * scratch brand ({@link asCompiledScratchRowsSql}).
 */
export function asCompiledTemporaryStatementSql(
  query: SqlFragment,
): CompiledTemporaryStatementSql {
  markScratch(query);
  return query as CompiledTemporaryStatementSql;
}

/**
 * The prefix every connection-local relation of an iterative graph operation
 * is named under: its working table, the indexes on it, and a plan's
 * auxiliary tables. A scratch-branded statement writes only relations so
 * named, which the scratch brand's test-time soundness ratchet holds it to.
 */
export const SCRATCH_RELATION_PREFIX = "typegraph_iterative_";

/**
 * THE scratch brand for a statement that returns rows: `query` writes only
 * a connection-local temporary working relation of an iterative graph
 * operation (`INSERT … RETURNING`, `UPDATE … RETURNING` on the run's working
 * table, named under {@link SCRATCH_RELATION_PREFIX}) and touches no graph,
 * sidecar or history table. Never an effect.
 */
export function asCompiledScratchRowsSql(query: SqlFragment): CompiledRowsSql {
  markScratch(query);
  return asCompiledRowsSql(query);
}

function markScratch(query: SqlFragment): void {
  scratchIntentQueries.add(query);
  statementBrandObserver?.({ brand: "scratch", statement: query });
}

/**
 * Statements that require a freshly parsed plan, including schema-sensitive
 * result projections and plans that depend on bound parameter values —
 * e.g. an id-array membership filter where the array cardinality varies
 * per call. PostgreSQL's prepared-statement machinery switches to a
 * generic (parameter-blind) plan after five executions, which for these
 * statements is catastrophically wrong (measured 21ms -> 310ms on the
 * subgraph edge fetch). Marked statements are executed unnamed so every
 * call is planned against the actual parameters; the re-parse cost is
 * ~1ms, the generic-plan cliff it avoids is 10-300ms.
 */
type SqlIntentRegistry = Readonly<{
  recursivePlanCounts?: WeakMap<SqlFragment, number>;
  columnReadNodes?: WeakMap<SqlFragment, ColumnReadNode>;
  annIndexScanQueries: WeakMap<SqlFragment, readonly string[]>;
  forceCustomPlanQueries: WeakSet<SqlFragment>;
  writeIntentQueries?: WeakSet<SqlFragment>;
  readIntentQueries?: WeakSet<SqlFragment>;
  scratchIntentQueries?: WeakSet<SqlFragment>;
  readTemplates?: WeakSet<Readonly<{ sql: string }>>;
  readTemplateTexts?: Map<string, number>;
}>;

const SQL_INTENT_REGISTRY: unique symbol = typeGraphGlobalSymbol(
  "sql-intent-registry",
);
const globalWithSqlIntentRegistry = globalThis as typeof globalThis &
  Readonly<{
    [SQL_INTENT_REGISTRY]?: SqlIntentRegistry;
  }>;
const sqlIntentRegistry =
  globalWithSqlIntentRegistry[SQL_INTENT_REGISTRY] ??
  (() => {
    const registry: SqlIntentRegistry = {
      recursivePlanCounts: new WeakMap(),
      annIndexScanQueries: new WeakMap(),
      forceCustomPlanQueries: new WeakSet(),
    };
    Object.defineProperty(globalWithSqlIntentRegistry, SQL_INTENT_REGISTRY, {
      configurable: false,
      enumerable: false,
      value: registry,
      writable: false,
    });
    return registry;
  })();

// Another package instance may have initialized the registry before this
// metadata existed. Extend that registry without replacing its intent state.
const recursivePlanCounts =
  sqlIntentRegistry.recursivePlanCounts ?? new WeakMap<SqlFragment, number>();
if (sqlIntentRegistry.recursivePlanCounts === undefined)
  Object.defineProperty(sqlIntentRegistry, "recursivePlanCounts", {
    value: recursivePlanCounts,
  });

// Statements library code runs through a raw-SQL member to write. Extended
// onto a registry another package instance initialized, as above.
const writeIntentQueries =
  sqlIntentRegistry.writeIntentQueries ?? new WeakSet<SqlFragment>();
if (sqlIntentRegistry.writeIntentQueries === undefined)
  Object.defineProperty(sqlIntentRegistry, "writeIntentQueries", {
    value: writeIntentQueries,
  });

/**
 * Marks a statement library code runs through a raw-SQL member
 * (`executeStatement`) as a write so read-only admission can refuse it.
 * Every library write that does not go through a
 * write-classified backend member is compiled through this or
 * {@link asCompiledWriteRowsSql}, at its one seam.
 */
export function asCompiledWriteStatementSql(
  query: SqlFragment,
): CompiledStatementSql {
  writeIntentQueries.add(query);
  return asCompiledStatementSql(query);
}

/**
 * {@link asCompiledWriteStatementSql} for a write that returns rows
 * (`UPDATE ... RETURNING`), run through `execute`.
 */
export function asCompiledWriteRowsSql(query: SqlFragment): CompiledRowsSql {
  writeIntentQueries.add(query);
  return asCompiledRowsSql(query);
}

/** Whether library code marked `query` as a write ({@link asCompiledWriteStatementSql}). */
export function hasWriteIntent(query: unknown): boolean {
  return (
    typeof query === "object" &&
    query !== null &&
    writeIntentQueries.has(query as SqlFragment)
  );
}

// The read and scratch brands, extended onto a registry another package
// instance initialized, as above: a statement one copy compiled is classified
// by another copy's gateway.
const readIntentQueries =
  sqlIntentRegistry.readIntentQueries ?? new WeakSet<SqlFragment>();
if (sqlIntentRegistry.readIntentQueries === undefined)
  Object.defineProperty(sqlIntentRegistry, "readIntentQueries", {
    value: readIntentQueries,
  });
const scratchIntentQueries =
  sqlIntentRegistry.scratchIntentQueries ?? new WeakSet<SqlFragment>();
if (sqlIntentRegistry.scratchIntentQueries === undefined)
  Object.defineProperty(sqlIntentRegistry, "scratchIntentQueries", {
    value: scratchIntentQueries,
  });

/** Whether `query` carries the read brand ({@link asCompiledSelectSql}). */
export function hasReadIntent(query: unknown): boolean {
  return (
    typeof query === "object" &&
    query !== null &&
    readIntentQueries.has(query as SqlFragment)
  );
}

/**
 * Whether `query` carries the scratch brand ({@link asCompiledScratchRowsSql},
 * {@link asCompiledTemporaryStatementSql}).
 */
export function hasScratchIntent(query: unknown): boolean {
  return (
    typeof query === "object" &&
    query !== null &&
    scratchIntentQueries.has(query as SqlFragment)
  );
}

/** A compiled template as {@link registerReadTemplate} brands it: its SQL text. */
type ReadTemplate = Readonly<{ sql: string }>;

// The templates minted with the read brand, extended onto a registry another
// package instance initialized, as above.
const readTemplates =
  sqlIntentRegistry.readTemplates ?? new WeakSet<ReadTemplate>();
if (sqlIntentRegistry.readTemplates === undefined)
  Object.defineProperty(sqlIntentRegistry, "readTemplates", {
    value: readTemplates,
  });

// The SQL text of every read template being executed, counted by its
// executions in flight. `executeRaw` takes text, which no object brand can
// ride on, so the read brand of a template is its exact text, and it holds
// exactly while an execution of the template does: the compiled-template
// caches keep a template as long as the query object that owns them, which
// has no eviction point, so the execution is the template text's owner.
const readTemplateTexts =
  sqlIntentRegistry.readTemplateTexts ?? new Map<string, number>();
if (sqlIntentRegistry.readTemplateTexts === undefined)
  Object.defineProperty(sqlIntentRegistry, "readTemplateTexts", {
    value: readTemplateTexts,
  });

/**
 * Brands `template`, rendered by the backend from `compiled`, as a read
 * template when `compiled` carries the read brand: while
 * {@link executeReadTemplate} runs it, an `executeRaw` of its exact text is a
 * read.
 */
export function registerReadTemplate(
  compiled: SqlFragment,
  template: ReadTemplate,
): void {
  if (!hasReadIntent(compiled)) return;
  readTemplates.add(template);
  statementBrandObserver?.({ brand: "read", statement: template.sql });
}

function registerReadTemplateText(text: string): void {
  readTemplateTexts.set(text, (readTemplateTexts.get(text) ?? 0) + 1);
}

function unregisterReadTemplateText(text: string): void {
  const count = readTemplateTexts.get(text) ?? 0;
  if (count <= 1) readTemplateTexts.delete(text);
  else readTemplateTexts.set(text, count - 1);
}

/**
 * Runs `execute`, the `executeRaw` of `template`'s text, with that text
 * registered as a read for exactly as long as the execution is in flight when
 * `template` carries the read brand ({@link registerReadTemplate}). The text
 * is unregistered when the execution settles, fulfilled or rejected, so the
 * registry holds only the texts of executions in flight.
 */
export async function executeReadTemplate<Result>(
  template: ReadTemplate,
  execute: () => Promise<Result>,
): Promise<Result> {
  if (!readTemplates.has(template)) return execute();
  registerReadTemplateText(template.sql);
  try {
    return await execute();
  } finally {
    unregisterReadTemplateText(template.sql);
  }
}

/** Whether `text` is the exact SQL text of a read template being executed. */
export function isReadTemplateText(text: unknown): boolean {
  return typeof text === "string" && readTemplateTexts.has(text);
}

/** One statement as a brand constructor minted it, for {@link observeStatementBrands}. */
export type StatementBrandMint = Readonly<{
  brand: "read" | "scratch" | "control";
  /** The branded fragment, or a read template's SQL text. */
  statement: SqlFragment | string;
}>;

let statementBrandObserver: ((mint: StatementBrandMint) => void) | undefined;

/**
 * @internal Reports a statement a brand constructor outside this module
 * (`asControlSql`) minted to {@link observeStatementBrands}.
 */
export function announceStatementBrand(mint: StatementBrandMint): void {
  statementBrandObserver?.(mint);
}

/**
 * @internal Test seam: `observer` sees every statement the read, scratch and
 * control brands are minted on, until the returned restore is called, so a test-time
 * ratchet can prove each brand sound for every statement the suite builds.
 */
export function observeStatementBrands(
  observer: (mint: StatementBrandMint) => void,
): () => void {
  const enclosing = statementBrandObserver;
  statementBrandObserver = observer;
  return () => {
    statementBrandObserver = enclosing;
  };
}

export function markForceCustomPlan(query: SqlFragment): void {
  sqlIntentRegistry.forceCustomPlanQueries.add(query);
}

export function shouldForceCustomPlan(query: SqlFragment): boolean {
  return sqlIntentRegistry.forceCustomPlanQueries.has(query);
}

/**
 * Statements whose plan includes an engine ANN index scan (the inline
 * `.similarTo(..., { approximate: true })` branch). The PostgreSQL
 * backend wraps their execution with the same pgvector GUC overrides
 * the search facade applies (`hnsw.iterative_scan = strict_order` /
 * `ivfflat.iterative_scan = relaxed_order` on pgvector >= 0.8), so a
 * filtered approximate query keeps scanning past the default ef_search
 * frontier instead of starving. Carries the slot index types so the
 * backend knows which GUCs apply. Backends without GUC semantics
 * ignore the brand.
 */
export function markAnnIndexScan(
  query: SqlFragment,
  indexTypes: readonly string[],
): void {
  sqlIntentRegistry.annIndexScanQueries.set(query, indexTypes);
}

export function annIndexScanTypes(
  query: SqlFragment,
): readonly string[] | undefined {
  return sqlIntentRegistry.annIndexScanQueries.get(query);
}

/** Compiler evidence: independent recursive plans in this fragment. */
export function recursivePlanCount(query: SqlFragment): number {
  return recursivePlanCounts.get(query) ?? 0;
}

/** Records one newly emitted recursive plan, preserving nested stages. */
export function markRecursivePlan(query: SqlFragment): void {
  recursivePlanCounts.set(query, recursivePlanCount(query) + 1);
}

/**
 * One by-name column reference a compiled statement makes, recorded by the
 * function that writes it into the SQL (`compiler/column-reads.ts`).
 */
export type SqlColumnRead = Readonly<{
  /** The column name, or `undefined` for every column (`SELECT *`). */
  name: string | undefined;
  /**
   * The relations SQL resolves the name in: the one relation a qualified
   * reference names, or every relation of the FROM an unqualified reference
   * is written under. `undefined` until the SELECT that writes an unqualified
   * reference binds it to its FROM.
   */
  relations: readonly string[] | undefined;
  /** Whether SQL writes the name with its relation. */
  qualified: boolean;
  /**
   * The expression scope of the enclosing statement a correlated reference
   * reads from; `undefined` for a read of the statement that writes it.
   */
  scope: symbol | undefined;
}>;

type ColumnReadNode = Readonly<{
  reads: readonly SqlColumnRead[];
  children: readonly ColumnReadNode[];
}>;

// Column reads ride on the fragment that spells them and on every fragment
// composed from it, as a tree shared with the sources: composing costs one
// lookup per source, not a copy of the reads.
const columnReadNodes =
  sqlIntentRegistry.columnReadNodes ??
  new WeakMap<SqlFragment, ColumnReadNode>();
if (sqlIntentRegistry.columnReadNodes === undefined)
  Object.defineProperty(sqlIntentRegistry, "columnReadNodes", {
    value: columnReadNodes,
  });

/**
 * @internal Records the column reads a freshly built fragment spells,
 * replacing any it inherited from its sources.
 */
export function setSqlColumnReads(
  fragment: SqlFragment,
  reads: readonly SqlColumnRead[],
): void {
  if (reads.length === 0) {
    columnReadNodes.delete(fragment);
    return;
  }
  columnReadNodes.set(fragment, { reads: [...reads], children: [] });
}

/** @internal Every column read a fragment's SQL spells. */
export function sqlColumnReads(
  fragment: SqlFragment,
): readonly SqlColumnRead[] {
  const root = columnReadNodes.get(fragment);
  if (root === undefined) return [];
  const reads: SqlColumnRead[] = [];
  const visited = new Set<ColumnReadNode>();
  const pending: ColumnReadNode[] = [root];
  for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
    if (visited.has(node)) continue;
    visited.add(node);
    for (const read of node.reads) reads.push(read);
    for (const child of node.children) pending.push(child);
  }
  return reads;
}

/** @internal Copies execution semantics and compiler metadata through composition. */
export function copySqlIntents(
  target: SqlFragment,
  sources: readonly SqlFragment[],
): void {
  const readNodes: ColumnReadNode[] = [];
  for (const source of sources) {
    const node = columnReadNodes.get(source);
    if (node !== undefined) readNodes.push(node);
  }
  const [onlyNode] = readNodes;
  if (readNodes.length === 1 && onlyNode !== undefined)
    columnReadNodes.set(target, onlyNode);
  else if (readNodes.length > 1)
    columnReadNodes.set(target, { reads: [], children: readNodes });
  const recursivePlans = sources.reduce(
    (count, source) => count + recursivePlanCount(source),
    0,
  );
  if (recursivePlans > 0) recursivePlanCounts.set(target, recursivePlans);
  if (sources.some((source) => shouldForceCustomPlan(source))) {
    markForceCustomPlan(target);
  }

  const indexTypes = new Set<string>();
  for (const source of sources) {
    for (const indexType of annIndexScanTypes(source) ?? []) {
      indexTypes.add(indexType);
    }
  }
  if (indexTypes.size > 0) markAnnIndexScan(target, [...indexTypes]);
}

/**
 * Whether a compiled statement can be run as raw text (`executeRaw`) without
 * losing execution semantics. Both brands above ride on the SQL *object* and
 * are honored only by `backend.execute`: the force-custom-plan flag makes
 * PostgreSQL re-plan against the actual parameters (opposed to reusing a
 * cached statement), and the ANN-scan brand drives the pgvector iterative-scan
 * GUC wrapper. A statement carrying either must not be flattened to text and
 * cached — callers fall back to `backend.execute`. Keeping this predicate
 * beside the brands means a future brand updates one place, not every caller.
 */
export function isRawExecutable(query: SqlFragment): boolean {
  return (
    !shouldForceCustomPlan(query) && annIndexScanTypes(query) === undefined
  );
}
