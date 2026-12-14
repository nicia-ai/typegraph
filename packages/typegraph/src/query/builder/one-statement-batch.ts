import { resolveBackendFulltext } from "../../backend/capabilities/fulltext";
import { backendDerivationRoot } from "../../backend/derive-backend";
import { CompilerInvariantError, ConfigurationError } from "../../errors";
import type { StatementBackend } from "../../store/operation-scope";
import { typeGraphGlobalSymbol } from "../../utils/global-symbol";
import type { OrderSpec, QueryAst } from "../ast";
import { selectionOrderColumn } from "../compiler";
import {
  assertFulltextSearchAvailable,
  assertRepeatableApproximateSearch,
  type PagedSearchRequirement,
  pagedStatement,
} from "../compiler/search-paging";
import { getDialect } from "../dialect";
import { parseExactDoubleText } from "../dialect/exact-double-text";
import { compileOrderTerm } from "../order";
import {
  PORTABLE_COMPOUND_SELECT_TERMS_LIMIT,
  sql,
  type SqlFragment,
} from "../sql-fragment";
import { asCompiledReadRowsSql, recursivePlanCount } from "../sql-intent";
import {
  groupOneStatementBatchItems,
  type OneStatementBatchGroup,
} from "./one-statement-sharing";
import {
  enterQueryExecution,
  exitQueryExecution,
  failQueryExecution,
} from "./query-operation";
import type {
  EmbeddableOneStatementRead,
  OneStatementBatchableQuery,
  OneStatementBatchResults,
} from "./types";

/** Execution choices for a one-statement read batch. */
export type BatchOnceOptions = Readonly<{
  /** Deduplicate entity payloads among compatible subgraphs. Recommended for overlapping, payload-heavy roots. Defaults to false. */
  shareSubgraphs?: boolean;
}>;

// Internal evidence records the search permissions the page actually used.
export const BATCH_PAGED_SEARCH: unique symbol = typeGraphGlobalSymbol(
  "batch-paged-search-v1",
);

const ORDER_COLUMN = "typegraphbatchordinal";
const ORDER_KEY_PREFIX = "typegraphbatchorder";

const MAX_ONE_STATEMENT_BATCH_READS = PORTABLE_COMPOUND_SELECT_TERMS_LIMIT;

export function oneStatementBatchOrderColumn(index: number): string {
  return `${ORDER_KEY_PREFIX}${index}`;
}

/**
 * The hidden column a page's `index`-th keyset key is carried beside
 * {@link oneStatementBatchOrderColumn} in, as `DialectAdapter.batchExactDouble`
 * renders it: the exact binary text of the value where the engine returns a
 * REAL, NULL otherwise. Its name is under the reserved order-key prefix.
 */
export function oneStatementBatchExactDoubleColumn(index: number): string {
  return `${ORDER_KEY_PREFIX}exact${index}`;
}

/**
 * Whether a page's keyset key `spec` carries an exact-double companion
 * ({@link oneStatementBatchExactDoubleColumn}): every key whose value the
 * engine can return as a REAL, which is any property value, whatever type
 * the schema declares for it (a union, an unknown type, or a type a row
 * written under an earlier schema no longer matches), and any computed
 * expression. A system column (id, kind, timestamps, version) is stored as
 * text or an integer and never holds one. The one decision the projection
 * and the hidden column list both make; the reader needs none, since an
 * absent companion reads as the hidden order column's value.
 */
export function batchKeyCarriesExactDouble(spec: OrderSpec): boolean {
  return spec.field.__type !== "field_ref" || spec.field.path[0] === "props";
}

/**
 * A page's `index`-th keyset key as a `store.batchOnce()` row carries it:
 * the double the companion column's exact binary text denotes
 * (`oneStatementBatchExactDoubleColumn`, rendered by
 * `DialectAdapter.batchExactDouble`) where the engine returned a REAL, and
 * the hidden order column's value otherwise. The companion follows the
 * value, not the key's declared type, so a double held by a property typed
 * as a union reads back exactly as one held by a number property.
 */
export function readOneStatementBatchKey(
  row: Readonly<Record<string, unknown>>,
  index: number,
): unknown {
  const exact = row[oneStatementBatchExactDoubleColumn(index)];
  if (exact === null || exact === undefined)
    return row[oneStatementBatchOrderColumn(index)];
  const parsed =
    typeof exact === "string" ? parseExactDoubleText(exact) : undefined;
  if (parsed === undefined)
    throw new CompilerInvariantError(
      `A batched page's keyset key came back with an exact-double companion that is not a double's exact binary text: ${JSON.stringify(exact)}`,
      { phase: "relevance-cursor-key" },
    );
  return parsed;
}

/** One term of the order `batchOnce()` numbers an item's rows in. */
type OneStatementBatchOrder = ReturnType<
  NonNullable<
    OneStatementBatchableQuery<unknown>["compileOneStatementBatchItem"]
  >
>["orderBy"][number];

/**
 * The order `batchOnce()` numbers the rows of a query's item in when the
 * query carries a selection-order column (`selectionOrderColumn`: a
 * relevance-ordered search, compiled in the `selection-ordered` shape): that
 * column alone, which ranks the rows under the query's own ORDER BY.
 * `undefined` for any other query, whose item orders by its own terms.
 */
export function oneStatementBatchSelectionOrder(
  ast: QueryAst,
): readonly OneStatementBatchOrder[] | undefined {
  const column = selectionOrderColumn(ast);
  return column === undefined ? undefined : (
      [{ column, direction: "asc", nulls: "last" }]
    );
}

function buildOrdinalOrder(
  rowAlias: string,
  orderBy: ReturnType<
    NonNullable<
      OneStatementBatchableQuery<unknown>["compileOneStatementBatchItem"]
    >
  >["orderBy"],
): SqlFragment {
  if (orderBy.length === 0) return sql.empty();
  const row = sql.identifier(rowAlias);
  const terms = orderBy.map((order) => {
    const column = sql`${row}.${sql.identifier(order.column)}`;
    return compileOrderTerm(column, order.direction, order.nulls);
  });
  return sql`ORDER BY ${sql.join(terms, sql`, `)}`;
}

type BatchEnvelopeRow = Readonly<{
  batch_index: number | string;
  payload: unknown;
}>;

/**
 * Executes independent relational reads through one database statement.
 * `execution.backend` is what the batch is checked and compiled against; the
 * statement goes through {@link enterQueryExecution}'s target, entered once
 * every refusal has run.
 */
export async function executeOneStatementBatch<
  const Queries extends readonly EmbeddableOneStatementRead<unknown>[],
>(
  execution: Readonly<{ backend: StatementBackend }>,
  graphId: string,
  queries: Queries,
  options: BatchOnceOptions = {},
): Promise<OneStatementBatchResults<Queries>> {
  const { backend } = execution;
  if (
    options.shareSubgraphs !== undefined &&
    typeof options.shareSubgraphs !== "boolean"
  )
    throw new ConfigurationError("batchOnce shareSubgraphs must be a boolean.");
  if (queries.length === 0) return [] as OneStatementBatchResults<Queries>;
  if (queries.length > MAX_ONE_STATEMENT_BATCH_READS) {
    throw new ConfigurationError(
      `store.batchOnce() accepts at most ${MAX_ONE_STATEMENT_BATCH_READS} reads in one statement.`,
      {
        operation: "batchOnce",
        reads: queries.length,
        maxReads: MAX_ONE_STATEMENT_BATCH_READS,
      },
    );
  }
  if (!backend.capabilities.windowFunctions) {
    throw new ConfigurationError(
      "store.batchOnce() requires backend window-function support.",
      {
        operation: "batchOnce",
        capability: "windowFunctions",
        backend: backend.dialect,
      },
    );
  }
  const dialect = getDialect(backend.dialect);
  const executionTarget = backendDerivationRoot(backend);
  const items = queries.map((query) => {
    const compile = query.compileOneStatementBatchItem;
    if (compile === undefined) {
      throw new ConfigurationError(
        "Read cannot be embedded in store.batchOnce().",
        { operation: "batchOnce" },
        {
          suggestion:
            "Pass a fluent relational query or a set-oriented read returned by the store's query helpers.",
        },
      );
    }
    const item = compile.call(query);
    if (item.provenance.graphId !== graphId) {
      throw new ConfigurationError(
        "store.batchOnce() cannot combine reads from different graphs.",
        {
          operation: "batchOnce",
          expectedGraphId: graphId,
          receivedGraphId: item.provenance.graphId,
        },
      );
    }
    if (item.provenance.executionTarget !== executionTarget) {
      throw new ConfigurationError(
        "store.batchOnce() cannot rebind a read to a different database or transaction target.",
        { operation: "batchOnce", graphId },
        {
          suggestion:
            "Build fluent queries from the same Store or transaction context whose batchOnce() method executes them.",
        },
      );
    }
    const { [BATCH_PAGED_SEARCH]: requirements } = item as typeof item &
      Readonly<{ [BATCH_PAGED_SEARCH]?: readonly PagedSearchRequirement[] }>;
    for (const requirement of requirements ?? []) {
      switch (requirement.kind) {
        case "approximate-vector": {
          assertRepeatableApproximateSearch(
            pagedStatement(backend.capabilities.vector),
            requirement.site,
          );
          break;
        }
        case "fulltext": {
          assertFulltextSearchAvailable(
            resolveBackendFulltext(backend) !== false,
            backend.dialect,
          );
          break;
        }
      }
    }
    return item;
  });
  const ctes: SqlFragment[] = [];
  const branches: SqlFragment[] = [];

  for (const item of items) {
    const reservedAlias = item.outputNames.find(
      (outputName) =>
        outputName === ORDER_COLUMN || outputName.startsWith(ORDER_KEY_PREFIX),
    );
    if (reservedAlias !== undefined) {
      throw new ConfigurationError(
        `Query output alias "${reservedAlias}" is reserved by store.batchOnce().`,
        { operation: "batchOnce", alias: reservedAlias },
      );
    }
  }
  const groups = groupOneStatementBatchItems(
    items,
    options.shareSubgraphs === true,
  );
  let subgraphPlans = 0;
  let queryPlans = 0;
  let largestReadPlans = 0;
  for (const group of groups) {
    if (group.kind === "subgraph") {
      subgraphPlans++;
    } else {
      const readPlans = recursivePlanCount(group.item.query);
      queryPlans += readPlans;
      largestReadPlans = Math.max(largestReadPlans, readPlans);
    }
  }
  const recursivePlans = subgraphPlans + queryPlans;
  const maxRecursivePlans = dialect.capabilities.maxRecursiveBatchPlans;
  if (maxRecursivePlans !== undefined && recursivePlans > maxRecursivePlans) {
    throw new ConfigurationError(
      "store.batchOnce() exceeds the backend's independent recursive-plan budget.",
      {
        operation: "batchOnce",
        recursivePlans,
        subgraphPlans,
        queryPlans,
        maxRecursivePlans,
        backend: backend.dialect,
      },
      {
        suggestion:
          largestReadPlans > maxRecursivePlans ?
            "A single read exceeds the budget. Simplify that read or run it directly with execute(); splitting the batch cannot reduce that read's plan count."
          : "Split the reads into explicit batchOnce() calls, or use matching subgraph options to combine traversals. Fluent recursive stages and historical identity reconstructions each consume slots, including inside composed reads; shareSubgraphs does not combine fluent queries.",
      },
    );
  }
  for (const [index, { item }] of groups.entries()) {
    const sourceName = `typegraph_batch_source_${index}`;
    const rowsName = `typegraph_batch_rows_${index}`;
    const ordinalOrder = buildOrdinalOrder(sourceName, item.orderBy);
    ctes.push(
      sql`${sql.identifier(sourceName)} AS (${item.query})`,
      sql`${sql.identifier(rowsName)} AS (SELECT ${sql.identifier(sourceName)}.*, ROW_NUMBER() OVER (${ordinalOrder}) AS ${sql.identifier(ORDER_COLUMN)} FROM ${sql.identifier(sourceName)})`,
    );
    if (item.payloadPartitionColumn !== undefined) {
      const payloads = dialect.partitionedRowsJsonArrays(
        rowsName,
        [...item.outputNames, ...(item.hiddenOutputNames ?? [])],
        ORDER_COLUMN,
        item.payloadPartitionColumn,
      );
      branches.push(
        sql`SELECT ${index} AS batch_index, payload FROM (${payloads}) AS typegraph_batch_partitions`,
      );
      continue;
    }
    const payload = dialect.orderedRowsJsonArray(
      rowsName,
      [...item.outputNames, ...(item.hiddenOutputNames ?? [])],
      ORDER_COLUMN,
    );
    branches.push(sql`SELECT ${index} AS batch_index, ${payload} AS payload`);
  }

  const statement = asCompiledReadRowsSql(
    sql`WITH ${sql.join(ctes, sql`, `)} SELECT * FROM (${sql.join(branches, sql` UNION ALL `)}) AS typegraph_batch_envelope ORDER BY batch_index`,
  );
  const bindCount = statement.chunks.filter(
    (chunk) => chunk.kind === "parameter",
  ).length;
  const bindBudget = backend.capabilities.maxBindParameters;
  if (bindBudget !== undefined && bindCount > bindBudget) {
    throw new ConfigurationError(
      "store.batchOnce() cannot fit the requested reads in one statement's bind-parameter budget.",
      { operation: "batchOnce", bindCount, bindBudget },
      {
        suggestion:
          "Split the reads into explicit batchOnce() calls or reduce their filters. batchOnce() never chunks or falls back to sequential execution.",
      },
    );
  }
  const target = enterQueryExecution(execution);
  try {
    // Decoding runs the reads' result mappers, application selectors
    // included, so it stays inside the call: a unit a selector tries to open
    // is refused as it would be during the statement.
    return decodeBatch<Queries>(
      items.length,
      groups,
      await target.execute<BatchEnvelopeRow>(statement),
    );
  } catch (error) {
    failQueryExecution(execution, target, error);
    throw error;
  } finally {
    exitQueryExecution(execution, target);
  }
}

/** The batch's results, decoded from its envelope rows in request order. */
function decodeBatch<
  const Queries extends readonly EmbeddableOneStatementRead<unknown>[],
>(
  requests: number,
  groups: readonly OneStatementBatchGroup[],
  envelopes: readonly BatchEnvelopeRow[],
): OneStatementBatchResults<Queries> {
  const payloads = new Map<number, Record<string, unknown>[]>();
  for (const envelope of envelopes) {
    const index = Number(envelope.batch_index);
    const rows = payloads.get(index) ?? [];
    for (const row of parsePayload(envelope.payload)) rows.push(row);
    payloads.set(index, rows);
  }

  const results: unknown[] = Array.from({ length: requests });
  for (const [index, group] of groups.entries()) {
    const values = group.item.mapRows(payloads.get(index) ?? []);
    for (const [offset, requestIndex] of group.indices.entries())
      results[requestIndex] = values[offset];
  }
  return results as OneStatementBatchResults<Queries>;
}

function parsePayload(value: unknown): readonly Record<string, unknown>[] {
  const parsed: unknown =
    typeof value === "string" ? (JSON.parse(value) as unknown) : value;
  if (!Array.isArray(parsed)) {
    throw new ConfigurationError(
      "One-statement batch returned a non-array JSON payload.",
      { operation: "batchOnce" },
    );
  }
  return parsed.map((row) => {
    if (typeof row !== "object" || row === null || Array.isArray(row)) {
      throw new ConfigurationError(
        "One-statement batch returned a non-object row.",
        { operation: "batchOnce" },
      );
    }
    return row as Record<string, unknown>;
  });
}
