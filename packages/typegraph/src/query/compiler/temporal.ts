/**
 * Temporal Filter Compilation
 *
 * Generates SQL clauses for temporal filtering based on valid_from/valid_to
 * and deleted_at timestamps. Consolidates the previously duplicated temporal
 * filter functions into a single, parameterized implementation.
 */
import { optionalRecordedInstantParts } from "../../core/temporal";
import { type TemporalMode } from "../../core/types";
import { type RowMembership } from "../../registry/row-membership";
import { nowIso } from "../../utils/date";
import { sql, type SqlFragment } from "../sql-fragment";
import { compileKindFilter } from "./predicate-utils";
import { type RecordedReadBinding, requireRecordedReadBinding } from "./schema";

/**
 * The instant every `currentReadInstant()` inside {@link withPinnedReadInstant}
 * returns. Compilation is synchronous and single-threaded, so this dynamic
 * scope needs no async-context machinery: nothing can interleave between the
 * assignment and the `finally` that clears it.
 */
let pinnedReadInstant: string | undefined;

/**
 * Compiles `emit` with one shared "current" instant.
 *
 * A set operation is a single statement whose operands are compiled
 * independently, so each operand would otherwise sample its own `nowIso()`.
 * Two instants microseconds apart mean the two halves of an `INTERSECT` or
 * `EXCEPT` disagree about whether a row created between them is current — the
 * one thing a compound SELECT, evaluated against one snapshot, must never do.
 *
 * Re-entrant: a nested set operation keeps the outer pin rather than resampling.
 */
export function withPinnedReadInstant<T>(emit: () => T): T {
  if (pinnedReadInstant !== undefined) return emit();
  pinnedReadInstant = nowIso();
  try {
    return emit();
  } finally {
    pinnedReadInstant = undefined;
  }
}

/**
 * The "current" valid-time read instant, bound as a parameter — the
 * APPLICATION clock (`nowIso()`), NOT the database clock (`NOW()`).
 *
 * `valid_from` is stamped from the application clock on write, so a "current"
 * read must compare against the same clock. Comparing `valid_from` (app clock)
 * against the database `NOW()` would hide a freshly-created row from an
 * immediately-following current read whenever the app server's clock runs
 * ahead of the database server's clock — a read-after-write consistency
 * violation on Postgres (issue #242; SQLite is single-process so it was never
 * exposed). This binds the same clock the facade search-currency filter
 * (`liveNodeIdsSubquery`) and the recorded/logical clock already use, and the
 * same form the `asOf` predicate uses (a bound ISO instant), so it needs no
 * dialect-specific expression.
 *
 * Samples the clock per call unless a {@link withPinnedReadInstant} scope is
 * open, in which case every call in that scope binds the same instant.
 */
export function currentReadInstant(): SqlFragment {
  return sql`${currentReadInstantValue()}`;
}

/** The same application clock for a freshly compiled or rebound SELECT. */
export function currentReadInstantValue(): string {
  return pinnedReadInstant ?? nowIso();
}

/**
 * How a "current" valid-time read instant is emitted into compiled SQL:
 *
 * - `"literal"` — bound as a concrete value at compile time
 *   ({@link currentReadInstant}). The instant is frozen into the compiled
 *   statement, so the statement must be recompiled to observe a newer "now".
 * - `"placeholder"` — bound as a reserved execution-time placeholder
 *   ({@link currentReadInstantPlaceholder}). The statement can be compiled
 *   once and reused across executions, filling a fresh instant each call.
 *
 * Defaults to `"literal"` everywhere except the query builder's compiled
 * template cache, which opts into `"placeholder"` so a reused/prepared query
 * never freezes "now" the way a cached literal would (the #246 regression).
 */
export type ReadInstantMode = "literal" | "placeholder";

/**
 * Reserved Drizzle placeholder name for the "current" valid-time read instant.
 * The query builder's template cache fills it with a fresh application-clock
 * value on every execution. The `__typegraph_` prefix keeps it disjoint from
 * every user `param()` name.
 */
export const CURRENT_READ_INSTANT_PLACEHOLDER =
  "__typegraph_current_read_instant__";

/**
 * The "current" read instant as a reserved execution-time placeholder rather
 * than a frozen value. Compiles to the same SQL text as
 * {@link currentReadInstant} (a bound parameter), but leaves the value unbound
 * so one compiled statement can be reused across executions with a fresh
 * instant filled in per call. See {@link CURRENT_READ_INSTANT_PLACEHOLDER}.
 */
function currentReadInstantPlaceholder(): SqlFragment {
  return sql`${sql.placeholder(CURRENT_READ_INSTANT_PLACEHOLDER)}`;
}

/** Emits the "current" read instant for the requested {@link ReadInstantMode}. */
export function currentReadInstantFor(mode: ReadInstantMode): SqlFragment {
  return mode === "placeholder" ?
      currentReadInstantPlaceholder()
    : currentReadInstant();
}

/**
 * Temporal filter options.
 */
export type TemporalFilterOptions = Readonly<{
  /** The temporal mode to apply */
  mode: TemporalMode;
  /** Timestamp for asOf queries (required when mode is "asOf") */
  asOf?: string | undefined;
  /** Optional table alias prefix for column references */
  tableAlias?: string | undefined;
  /** Optional execution-time current timestamp SQL expression */
  currentTimestamp?: SqlFragment | undefined;
  /** Recorded/system-time timestamp for recorded-pinned reads. */
  recordedAsOf?: string | undefined;
  /**
   * The recorded read binding whose `predicate` narrows the recorded rows
   * `recordedAsOf` pins to. Required whenever `recordedAsOf` is set —
   * refused otherwise, the same way every other recorded read refuses a
   * missing binding.
   */
  recordedReadBinding?: RecordedReadBinding | undefined;
}>;

/**
 * The columns {@link compileTemporalFilter} reads beyond
 * `valid_from`/`valid_to`/`deleted_at` when `recordedAsOf` is set. A narrowed
 * column projection (e.g. the recursive compiler's `<edgeAlias>_directed_edges`
 * CTE) builds its column list from this via `TemporalFilterPass.recordedColumns`
 * rather than re-deriving whether the read is recorded-pinned.
 */
export const RECORDED_TEMPORAL_COLUMNS = [
  "recorded_from",
  "recorded_to",
] as const;

/**
 * The recorded columns a read's temporal filter references, so a narrowed
 * projection of a recorded relation keeps them: {@link RECORDED_TEMPORAL_COLUMNS}
 * when the read is recorded-pinned to a source that carries them
 * (`RecordedReadSource.carriesInterval`), otherwise none. An engine-native
 * `AS OF` source has no recorded interval, and its filter reads none.
 */
export function recordedIntervalColumns(
  recordedAsOf: string | undefined,
  recordedReadBinding: RecordedReadBinding | undefined,
): readonly (typeof RECORDED_TEMPORAL_COLUMNS)[number][] {
  return (
      recordedAsOf !== undefined &&
        recordedReadBinding?.carriesInterval === true
    ) ?
      RECORDED_TEMPORAL_COLUMNS
    : [];
}

/**
 * Compiles a temporal filter to SQL.
 *
 * This is the unified temporal filter function that handles all temporal modes
 * and optional table alias prefixes. It replaces the previous three separate
 * functions (compileTemporalFilter, compileEdgeTemporalFilter, compileNodeTemporalFilter).
 *
 * @param options - Temporal filter configuration
 * @returns `SqlFragment` for the temporal filter
 *
 * @example
 * ```typescript
 * // Without table alias (for CTEs)
 * compileTemporalFilter({ mode: "current" })
 * // → deleted_at IS NULL AND (valid_from IS NULL OR ...) AND ...
 *
 * // With table alias (for JOINs)
 * compileTemporalFilter({ mode: "current", tableAlias: "e" })
 * // → e.deleted_at IS NULL AND (e.valid_from IS NULL OR ...) AND ...
 *
 * // AsOf mode
 * compileTemporalFilter({ mode: "asOf", asOf: "2024-01-01T00:00:00.000Z" })
 * // → deleted_at IS NULL AND (valid_from IS NULL OR valid_from <= '2024-01-01...') AND ...
 * ```
 */
export function compileTemporalFilter(
  options: TemporalFilterOptions,
): SqlFragment {
  const {
    mode,
    asOf,
    tableAlias,
    currentTimestamp,
    recordedAsOf,
    recordedReadBinding,
  } = options;
  const recorded = optionalRecordedInstantParts(recordedAsOf, "recordedAsOf");

  // Build column references with optional prefix
  const prefix = tableAlias ? sql.raw(`${tableAlias}.`) : sql.raw("");
  const deletedAt = sql`${prefix}deleted_at`;
  const validFrom = sql`${prefix}valid_from`;
  const validTo = sql`${prefix}valid_to`;

  const validFilter = (() => {
    switch (mode) {
      case "current": {
        // When pinned to a recorded instant, "current" valid-time means
        // valid-current *as of that recorded instant* — not the wall clock at
        // read time. Pinning here collapses
        // view({mode:'current'}).asOfRecorded(rt) to the diagonal
        // store.asOfRecorded(rt) and stops silently dropping rows that were
        // valid-current when recorded but ended before the read.
        const now =
          recorded === undefined ?
            (currentTimestamp ?? currentReadInstant())
          : sql`${recorded.recordedAt}`;
        return sql`${deletedAt} IS NULL AND (${validFrom} IS NULL OR ${validFrom} <= ${now}) AND (${validTo} IS NULL OR ${validTo} > ${now})`;
      }

      case "asOf": {
        const timestamp = requireAsOf(asOf);
        return sql`${deletedAt} IS NULL AND (${validFrom} IS NULL OR ${validFrom} <= ${timestamp}) AND (${validTo} IS NULL OR ${validTo} > ${timestamp})`;
      }

      case "includeEnded": {
        // Include records that have ended but not been deleted
        return sql`${deletedAt} IS NULL`;
      }

      case "includeTombstones": {
        // Include everything, no filter
        return sql.raw("1=1");
      }
    }
  })();

  const recordedPredicate = compileRecordedPredicate(
    prefix,
    recordedAsOf,
    recordedReadBinding,
  );
  if (recordedPredicate === undefined) return validFilter;
  return sql`(${validFilter}) AND ${recordedPredicate}`;
}

/**
 * The binding's narrowing of a recorded relation to the revision `recordedAsOf`
 * pins, or `undefined` when the read is not recorded-pinned or the binding's
 * source already reads exactly that revision (an engine-native `AS OF`).
 */
function compileRecordedPredicate(
  prefix: SqlFragment,
  recordedAsOf: string | undefined,
  recordedReadBinding: RecordedReadBinding | undefined,
): SqlFragment | undefined {
  const recorded = optionalRecordedInstantParts(recordedAsOf, "recordedAsOf");
  if (recorded === undefined) return undefined;
  const binding = requireRecordedReadBinding(
    recordedReadBinding,
    "recorded-temporal-filter",
  );
  return binding.predicate(prefix, recorded);
}

/** One edge kind and the rule deciding which of its rows are members. */
export type EdgeKindMembership = Readonly<{
  edgeKind: string;
  membership: RowMembership;
}>;

/**
 * THE SQL rendering of `membershipCountsRow`
 * (`src/store/claims/edge-claims.ts`) for rows of `members`' edge kinds, each
 * under its own rule, at a read coordinate: a non-deleted row is a member; an
 * `"openRows"` kind's row only while its window is open. Every reader of a
 * membership relation in stored rows calls this — the acyclicity walk, the
 * `subgraph({ composition })` closure and the query compiler's composition
 * navigation — so none can disagree with the cascade, the claims or each other
 * about which rows bind.
 *
 * A membership is not a validity window: an `"allRows"` row binds for its
 * whole life, ended or not. So the coordinate moves the evaluation INSTANT,
 * never the rule:
 *
 * - `"asOf"` evaluates membership at `asOf` — the row existed by then
 *   (`valid_from <= asOf`), and an `"openRows"` row had not yet ended.
 * - Every other mode evaluates it now. `includeEnded`/`includeTombstones`
 *   widen what a READ may see, not what a membership relation contains, so
 *   they do not admit an ended `"openRows"` row or a deleted one. Composition
 *   refuses a window that starts or ends later than its write, so "now" needs
 *   no instant comparison: an open row is current and an ended one is history.
 *
 * A recorded-pinned read narrows to its revision through the binding's own
 * predicate, so a source that carries no recorded interval is never asked for
 * one. Empty-window rules render no window term: a relation whose members all
 * count every row reads `deleted_at IS NULL` alone.
 */
export function compileEdgeMembershipFilters(
  options: Readonly<{
    members: readonly EdgeKindMembership[];
    tableAlias: string;
    mode: TemporalMode;
    asOf?: string | undefined;
    recordedAsOf?: string | undefined;
    recordedReadBinding?: RecordedReadBinding | undefined;
  }>,
): readonly SqlFragment[] {
  const column = (name: string): SqlFragment =>
    sql.raw(`${options.tableAlias}.${name}`);
  const instant =
    options.mode === "asOf" ? requireAsOf(options.asOf) : undefined;
  const filters: SqlFragment[] = [sql`${column("deleted_at")} IS NULL`];
  if (instant !== undefined) {
    filters.push(
      sql`(${column("valid_from")} IS NULL OR ${column("valid_from")} <= ${instant})`,
    );
  }
  const openRowsKinds = options.members
    .filter((member) => member.membership === "openRows")
    .map((member) => member.edgeKind);
  if (openRowsKinds.length > 0) {
    const isOpenRowsKind = compileKindFilter(column("kind"), openRowsKinds);
    const stillOpen =
      instant === undefined ?
        sql`${column("valid_to")} IS NULL`
      : sql`${column("valid_to")} IS NULL OR ${column("valid_to")} > ${instant}`;
    filters.push(sql`(NOT (${isOpenRowsKind}) OR ${stillOpen})`);
  }
  const recordedPredicate = compileRecordedPredicate(
    sql.raw(`${options.tableAlias}.`),
    options.recordedAsOf,
    options.recordedReadBinding,
  );
  if (recordedPredicate !== undefined) filters.push(recordedPredicate);
  return filters;
}

function requireAsOf(asOf: string | undefined): string {
  if (asOf === undefined) {
    throw new Error(`asOf timestamp is required for temporal mode "asOf"`);
  }
  return asOf;
}

/**
 * Extracts temporal options from a query AST.
 *
 * @param ast - Query AST with temporalMode
 * @param tableAlias - Optional table alias for column references
 * @returns TemporalFilterOptions for use with compileTemporalFilter
 */
export function extractTemporalOptions(
  ast: {
    temporalMode: { mode: TemporalMode; asOf?: string };
    recordedAsOf?: string;
  },
  tableAlias?: string,
): TemporalFilterOptions {
  return {
    mode: ast.temporalMode.mode,
    asOf: ast.temporalMode.asOf,
    recordedAsOf: ast.recordedAsOf,
    tableAlias,
  };
}
