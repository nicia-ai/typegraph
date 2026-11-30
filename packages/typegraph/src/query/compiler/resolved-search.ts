/**
 * How a full-text, vector or hybrid search is resolved against the backend
 * and the graph it compiles for: the strategy that scores it, the slot each
 * searched kind declares and the metric that slot supplies, the language a
 * full-text query is parsed in, and the fusion constants a hybrid score
 * reads. The search CTEs compile from these resolutions and a search cursor's
 * fingerprint records them (`searchCursorFingerprint`), so a cursor is bound
 * to the ranking its page was read in, never to a second spelling of it.
 */
import { type VectorMetric } from "../../backend/types";
import {
  DEFAULT_RRF_K,
  DEFAULT_RRF_WEIGHT,
  type FieldRef,
  type HybridFusionOptions,
  type NodePredicate,
  type QueryAst,
  type QueryStart,
  type TemporalOptions,
  type Traversal,
} from "../ast";
import { getDialect } from "../dialect";
import { type FulltextStrategy } from "../dialect/fulltext-strategy";
import { type SqlDialect } from "../dialect/types";
import { type VectorStrategy } from "../dialect/vector-strategy";
import { buildPredicateIndex, getPredicatesForAlias } from "./predicate-utils";
import {
  type VectorSlotDescriptor,
  vectorSlotKey,
  type VectorSlotMap,
} from "./schema";

/**
 * The full-text strategy a statement compiles `matches()` with: the backend's
 * declared strategy, else the dialect's default; `undefined` for a backend
 * built with `fulltext: false`, which declares no full-text support.
 */
export function resolveFulltextStrategy(
  dialect: SqlDialect,
  fulltextStrategy: FulltextStrategy | false | undefined,
): FulltextStrategy | undefined {
  if (fulltextStrategy === false) return undefined;
  return fulltextStrategy ?? getDialect(dialect).fulltext;
}

/**
 * The language a full-text query is parsed in: the caller's explicit
 * language, else the one declared language shared by every searched kind
 * that declares one, else `undefined` (the kinds disagree, or none declares
 * any), when each row is parsed in its own kind's language.
 */
export function resolveFulltextLanguage(
  language: string | undefined,
  fulltextLanguages: ReadonlyMap<string, string> | undefined,
  nodeKinds: readonly string[],
): string | undefined {
  if (language !== undefined) return language;
  if (fulltextLanguages === undefined) return undefined;
  const languages = new Set<string>();
  for (const kind of nodeKinds) {
    const declared = fulltextLanguages.get(kind);
    if (declared !== undefined) languages.add(declared);
  }
  if (languages.size !== 1) return undefined;
  return [...languages][0];
}

/** The reciprocal-rank-fusion constants a hybrid score is computed with. */
export type ResolvedHybridFusion = Readonly<{
  k: number;
  vectorWeight: number;
  fulltextWeight: number;
}>;

/**
 * The fusion constants of a hybrid search: each option `fuseWith()` was
 * given, else its default (`k` 60, both weights 1). RRF is the only method.
 */
export function resolveHybridFusion(
  fusion: HybridFusionOptions | undefined,
): ResolvedHybridFusion {
  return {
    k: fusion?.k ?? DEFAULT_RRF_K,
    vectorWeight: fusion?.weights?.vector ?? DEFAULT_RRF_WEIGHT,
    fulltextWeight: fusion?.weights?.fulltext ?? DEFAULT_RRF_WEIGHT,
  };
}

/**
 * The embedding field path a `similarTo()` field names, as a vector slot is
 * keyed by (`vectorSlotKey`).
 */
export function resolveEmbeddingFieldPath(field: FieldRef): string {
  if (
    field.jsonPointer !== undefined &&
    field.jsonPointer !== "" &&
    field.jsonPointer !== "/"
  ) {
    return field.jsonPointer.replace(/^\//u, "").replaceAll("/", ".");
  }

  if (field.path[0] === "props") {
    return field.path.slice(1).join(".");
  }

  return field.path.join(".");
}

/** How one searched kind's branch of a vector search retrieves and scores. */
export type ResolvedVectorBranch = Readonly<{
  kind: string;
  /** The embedding slot the kind declares for the field. */
  slot: VectorSlotDescriptor;
  /** The metric the branch scores by: the requested one, else the slot's. */
  metric: VectorMetric;
  /**
   * Whether the branch retrieves through the strategy's engine form
   * (`buildSearch`): an approximate search, or a strategy whose engine form
   * is exact, over a slot whose structure is built for the branch's metric.
   */
  engineForm: boolean;
}>;

/**
 * The branches a vector search compiles, one per searched kind that DECLARES
 * the embedding field (a kind without the slot backs no per-field table and
 * contributes no rows), each scored by the requested metric or, when none is
 * requested, by the metric the kind's slot declares (the one its ANN index
 * was built for), so a subclass-expanded union whose subkinds declare
 * different metrics scores each by its own.
 */
export function resolveVectorSearchBranches(
  input: Readonly<{
    nodeKinds: readonly string[];
    fieldPath: string;
    requestedMetric: VectorMetric | undefined;
    approximate: boolean | undefined;
    vectorSlots: VectorSlotMap | undefined;
    vectorStrategy: VectorStrategy;
  }>,
): readonly ResolvedVectorBranch[] {
  const engineFormEligible =
    input.approximate === true || input.vectorStrategy.searchIsExact === true;
  return input.nodeKinds.flatMap((kind) => {
    const slot = input.vectorSlots?.get(vectorSlotKey(kind, input.fieldPath));
    if (slot === undefined) return [];
    const metric = input.requestedMetric ?? slot.metric;
    return [
      {
        kind,
        slot,
        metric,
        engineForm: engineFormEligible && metric === slot.metric,
      },
    ];
  });
}

/**
 * What decides the candidate set a search on `alias` ranks. Each leg of the
 * search reads its candidates from `alias`'s CTE (the scoped node ids every
 * search CTE joins), which the start CTE and the traversal CTEs that lead to
 * `alias` build: from the start, those traversals, the predicates each of
 * their node and edge aliases holds (`getPredicatesForAlias`, the selection
 * the CTE builders compile), the temporal mode and the recorded-time read. A
 * traversal that does not lead to `alias`, and a predicate on the result
 * rows, filters matches after they are ranked.
 */
export type SearchCandidateScope = Readonly<{
  start: Pick<QueryStart, "alias" | "kinds">;
  traversals: readonly Traversal[];
  predicates: readonly (readonly NodePredicate[])[];
  temporalMode: TemporalOptions;
  recordedAsOf: string | undefined;
}>;

/**
 * Resolves the {@link SearchCandidateScope} of a search on `alias` in `ast`.
 * A hybrid score is the fusion of each match's ordinal in each leg, a
 * function of the candidate set, so a hybrid cursor records this
 * (`searchCursorFingerprint`); a full-text rank or a vector distance is not.
 */
export function resolveSearchCandidateScope(
  ast: QueryAst,
  alias: string,
): SearchCandidateScope {
  const predicateIndex = buildPredicateIndex(ast);
  const traversals = traversalsLeadingTo(ast, alias);
  return {
    start: { alias: ast.start.alias, kinds: ast.start.kinds },
    traversals,
    predicates: [
      getPredicatesForAlias(predicateIndex, ast.start.alias, "node"),
      ...traversals.flatMap((traversal) => [
        getPredicatesForAlias(predicateIndex, traversal.edgeAlias, "edge"),
        getPredicatesForAlias(predicateIndex, traversal.nodeAlias, "node"),
      ]),
    ],
    temporalMode: ast.temporalMode,
    recordedAsOf: ast.recordedAsOf,
  };
}

/**
 * The traversals whose CTEs `alias`'s CTE is built over, from the start: the
 * one that reaches `alias`, preceded by those that reach the alias it joins
 * from. None for the start alias.
 */
function traversalsLeadingTo(
  ast: QueryAst,
  alias: string,
): readonly Traversal[] {
  const traversal = ast.traversals.find(
    (candidate) => candidate.nodeAlias === alias,
  );
  if (traversal === undefined) return [];
  return [...traversalsLeadingTo(ast, traversal.joinFromAlias), traversal];
}
