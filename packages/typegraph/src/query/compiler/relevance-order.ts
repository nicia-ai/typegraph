import type {
  AggregateOrderSpec,
  OrderSpec,
  QueryAst,
  RelevanceSortSource,
  SortDirection,
} from "../ast";
import { RELEVANCE_NULL_ORDERING } from "../order";
import { isAggregatedStatement } from "./aggregated-statement";
import {
  extractFulltextMatchPredicates,
  extractVectorSimilarityPredicates,
} from "./predicates";
import { missingRowIdentityOrder } from "./row-identity-order";
import { selectiveExtractionIsFieldValue } from "./typed-json-extract";

/**
 * One term of the relevance ORDER BY a full-text, vector or hybrid statement
 * appends. `placement` says whether the term precedes the caller's
 * `orderBy()` terms (`leading`) or breaks the ties they leave (`trailing`).
 */
export type RelevanceSortKey = Readonly<{
  source: RelevanceSortSource;
  direction: SortDirection;
  /** Where a NULL value sorts: `RELEVANCE_NULL_ORDERING`, least relevant. */
  nulls: "first" | "last";
  placement: "leading" | "trailing";
}>;

function relevanceSortKey(source: RelevanceSortSource): RelevanceSortKey {
  const nulls = RELEVANCE_NULL_ORDERING;
  switch (source) {
    case "fulltext_rank":
    case "hybrid_score": {
      return { source, direction: "desc", nulls, placement: "leading" };
    }
    case "vector_distance": {
      return { source, direction: "asc", nulls, placement: "leading" };
    }
    case "hybrid_node_id": {
      return { source, direction: "asc", nulls, placement: "trailing" };
    }
  }
}

/**
 * The relevance sort keys of the statement `ast` compiles to, in order; empty
 * for a statement without a full-text or vector predicate. The one owner of
 * "this statement is ordered by relevance": the compiler's ORDER BY and the
 * traversal-limit pushdown both read it.
 */
export function describeRelevanceOrder(
  ast: QueryAst,
): readonly RelevanceSortKey[] {
  const vector = extractVectorSimilarityPredicates(ast.predicates).length > 0;
  const fulltext = extractFulltextMatchPredicates(ast.predicates).length > 0;
  return relevanceSortSources(vector, fulltext).map((source) =>
    relevanceSortKey(source),
  );
}

/**
 * The aliases a fulltext or vector predicate targets that are the node alias
 * of an optional traversal. The one owner of "this relevance relation sits on
 * an optional side": the FROM clause joins such a relation inside the optional
 * traversal's join, so a start row whose targets all fail the search keeps
 * one row with that side absent, and the relevance ORDER BY then reads a NULL
 * value from that row and sorts it last.
 */
export function optionalRelevanceTargets(ast: QueryAst): ReadonlySet<string> {
  const targets = new Set(
    [
      ...extractVectorSimilarityPredicates(ast.predicates),
      ...extractFulltextMatchPredicates(ast.predicates),
    ].map((predicate) => predicate.field.alias),
  );
  return new Set(
    ast.traversals
      .filter(
        (traversal) => traversal.optional && targets.has(traversal.nodeAlias),
      )
      .map((traversal) => traversal.nodeAlias),
  );
}

function relevanceSortSources(
  vector: boolean,
  fulltext: boolean,
): readonly RelevanceSortSource[] {
  if (vector && fulltext) return ["hybrid_score", "hybrid_node_id"];
  if (vector) return ["vector_distance"];
  if (fulltext) return ["fulltext_rank"];
  return [];
}

/** One term of the order a full-text, vector or hybrid statement selects in. */
export type SelectionOrderKey =
  | Readonly<{ kind: "relevance"; key: RelevanceSortKey }>
  | Readonly<{ kind: "field"; spec: OrderSpec }>
  | Readonly<{ kind: "output"; spec: AggregateOrderSpec }>;

/**
 * The order a full-text, vector or hybrid statement selects its rows in, term
 * by term, forward (before `reverseSelectionOrder`); empty for a statement
 * without a relevance order. The leading relevance keys (rank DESC, distance
 * ASC, or the fused RRF score DESC), then the caller's `orderBy()` terms as
 * tiebreakers, then the trailing relevance keys (the hybrid node-id tiebreak),
 * then, when the rows are matches rather than groups, the row-identity terms
 * the caller's order does not name (`missingRowIdentityOrder`), which make the
 * order total.
 *
 * The one owner of that order: the statement's ORDER BY, its selection-order
 * column and cursor pagination's keyset all read it, so a cursor positions a
 * row exactly where `execute()` returns it.
 */
export function describeSelectionOrder(
  ast: QueryAst,
): readonly SelectionOrderKey[] {
  const keys = describeRelevanceOrder(ast);
  if (keys.length === 0) return [];
  const orderBy = ast.orderBy ?? [];
  const relevance = (placement: RelevanceSortKey["placement"]) =>
    keys
      .filter((key) => key.placement === placement)
      .map((key) => ({ kind: "relevance", key }) as const);
  const rowIdentity =
    isAggregatedStatement(ast) ?
      []
    : missingRowIdentityOrder(orderBy, {
        startAlias: ast.start.alias,
        startKinds: ast.start.kinds,
        traversals: ast.traversals,
      });
  return [
    ...relevance("leading"),
    ...orderBy.map((spec) => ({ kind: "field", spec }) as const),
    ...(ast.aggregateOrderBy ?? []).map(
      (spec) => ({ kind: "output", spec }) as const,
    ),
    ...relevance("trailing"),
    ...rowIdentity.map((spec) => ({ kind: "field", spec }) as const),
  ];
}

/**
 * The column a relevance-ordered statement compiled for a wrapping statement
 * carries the rank of its own ORDER BY in (`buildStandardSelectionOrderColumn`).
 * It is in the reserved `__tg` namespace, which no caller's output key may use.
 */
export const SELECTION_ORDER_COLUMN = "__tg_selection_order";

/**
 * The column a relevance-ordered statement compiled in the `cursor-keyed`
 * shape carries the value of its `index`-th relevance sort key in, rendered by
 * `DialectAdapter.relevanceCursorKey`, for a keyset cursor to carry.
 */
export function relevanceCursorKeyColumn(index: number): string {
  return `__tg_relevance_key_${index}`;
}

/**
 * The column a relevance-ordered statement compiled in the `cursor-keyed`
 * shape carries the value of its `index`-th field sort key in (counted
 * among the field keys of {@link describeSelectionOrder}), when that key
 * {@link carriesFieldCursorKey}.
 */
export function fieldCursorKeyColumn(index: number): string {
  return `__tg_field_key_${index}`;
}

/**
 * The column a relevance-ordered statement compiled in the `cursor-keyed`
 * shape carries the exact text of its `index`-th field sort key in (counted
 * as for {@link fieldCursorKeyColumn}), rendered by
 * `DialectAdapter.numberCursorKey.exactText`, when that key
 * {@link carriesFieldCursorKeyExactText}.
 */
export function fieldCursorKeyExactTextColumn(index: number): string {
  return `__tg_field_key_exact_${index}`;
}

/**
 * Whether a keyset cursor over a full-text, vector or hybrid statement checks
 * a field sort key against the exact text the statement projects of it
 * ({@link fieldCursorKeyExactTextColumn}) before issuing a cursor: a
 * property declared a number, which the database may hold as a value no
 * JavaScript number is (PostgreSQL's `numeric`, SQLite's INTEGER). The one
 * decision the projection and the page that reads it both make.
 */
export function carriesFieldCursorKeyExactText(spec: OrderSpec): boolean {
  const { field } = spec;
  return (
    field.__type === "field_ref" &&
    field.path[0] === "props" &&
    field.valueType === "number"
  );
}

/**
 * Whether a keyset cursor over a full-text, vector or hybrid statement reads
 * a field sort key from the statement's {@link fieldCursorKeyColumn}, the
 * value its ORDER BY term sorts by, rather than from the row it returns: a
 * property of unknown type (a union of a string and a number, say), which a
 * row returns as its JSON value while PostgreSQL orders and compares it as
 * its text. The one decision the projection and the cursor that reads it
 * both make.
 */
export function carriesFieldCursorKey(spec: OrderSpec): boolean {
  const { field } = spec;
  return (
    field.__type === "field_ref" &&
    field.path[0] === "props" &&
    !selectiveExtractionIsFieldValue(field.valueType)
  );
}

/**
 * The field ordering terms the ORDER BY of the statement `ast` compiles to
 * reads: a relevance-ordered statement's selection-order field terms
 * ({@link describeSelectionOrder}, row identity included), any other
 * statement's `orderBy`. The column-pruning pass reads it, so every column an
 * ordering term reads is carried out of its CTE.
 */
export function orderedFieldSpecs(ast: QueryAst): readonly OrderSpec[] {
  const selectionOrder = describeSelectionOrder(ast);
  if (selectionOrder.length === 0) return ast.orderBy ?? [];
  return selectionOrder.flatMap((key) =>
    key.kind === "field" ? [key.spec] : [],
  );
}
