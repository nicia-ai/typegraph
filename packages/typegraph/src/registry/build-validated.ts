import { type GraphIdentityConfig } from "../core/define-graph";
import { type AnyEdgeType, type AnyNodeType } from "../core/types";
import { ConfigurationError } from "../errors";
import {
  META_EDGE_EQUIVALENT_TO,
  META_EDGE_SAME_AS,
  META_EDGE_SUB_CLASS_OF,
} from "../ontology/constants";
import {
  type NamedOntologyRelation,
  type OntologyKindClassification,
  validateOntologyRelations,
} from "../ontology/validation";
import { type JsonSchema } from "../schema/types";
import { requireDefined } from "../utils/presence";
import { encodeTupleKey } from "../utils/tuple-key";
import {
  buildCompositionRelation,
  EMPTY_COMPOSITION_RELATION,
} from "./composition-relation";
import { type EdgeKindFacts } from "./edge-kind-facts";
import {
  computeClosuresFromNamedOntology,
  createEmptyClosures,
  KindRegistry,
  type RegistryClosures,
} from "./kind-registry";
import { validateImpliesEndpointCompatibility } from "./validate-implies";
import { validateInverseEndpointCompatibility } from "./validate-inverse";
import {
  findStructuralSubsumptionViolations,
  type StructuralSubsumptionViolation,
} from "./validate-structural-subsumption";

/**
 * How `buildValidatedKindRegistry` treats the registry it is about to build:
 *
 * - `"enforce"` — the default, and the only mode a store actually reads or
 *   writes through. An incompatible `subClassOf`/`equivalentTo` pair throws,
 *   and so does every composition (`partOf`/`hasPart`) declaration defect.
 * - `"unenforced-baseline"` — for a registry built ONLY to diff against a
 *   proposal (the BEFORE side of `classifyOntologyChanges`,
 *   `src/schema/ontology-change.ts`). Enforcing the before-side would wedge
 *   the fix-forward migration that repairs a persisted document today's
 *   validation refuses — removing or correcting the offending relation is
 *   itself a relation change, so the diff would rebuild the (still-refused)
 *   BEFORE registry and throw before it could ever classify the fix. Two
 *   contracts are relaxed, because both postdate documents already stored:
 *   structural subsumption, and the composition declaration rules (a
 *   `partOf`/`hasPart` relation with no `via`, which realizes nothing and so
 *   contributes no composition pair, and a realizing edge the composition
 *   rules refuse). The refuse-on-load guarantee is satisfied by the live
 *   registry every commit path already builds from the code graph, and by
 *   `getSchemaChanges` reporting it via the AFTER-side build — a diff is not
 *   a load.
 *
 * `tests/structural-subsumption-enforcement.test.ts` asserts every call site
 * supplies this explicitly (never falls through to a default silently) and
 * that exactly one names `"unenforced-baseline"`.
 */
export type StructuralSubsumptionMode = "enforce" | "unenforced-baseline";

/** For each directly declared `(first, second)` pair, the meta-edges declaring it. */
function declaredSubsumptionPairs(
  ontology: readonly NamedOntologyRelation[],
): ReadonlyMap<string, ReadonlySet<string>> {
  const pairs = new Map<string, Set<string>>();
  const declare = (first: string, second: string, metaEdge: string): void => {
    const key = encodeTupleKey([first, second]);
    const metaEdges = pairs.get(key) ?? new Set<string>();
    metaEdges.add(metaEdge);
    pairs.set(key, metaEdges);
  };
  for (const relation of ontology) {
    switch (relation.metaEdge) {
      case META_EDGE_SUB_CLASS_OF: {
        declare(relation.from, relation.to, relation.metaEdge);
        break;
      }
      case META_EDGE_EQUIVALENT_TO:
      case META_EDGE_SAME_AS: {
        // Equivalence is inherently bidirectional — both directions are a
        // DECLARED relation, never a transitive-only consequence.
        declare(relation.from, relation.to, relation.metaEdge);
        declare(relation.to, relation.from, relation.metaEdge);
        break;
      }
      default: {
        break;
      }
    }
  }
  return pairs;
}

/**
 * The relation a violation is reported under: a declared pair names a
 * meta-edge that declares it, and an implied one the relations it follows
 * from. A persisted `sameAs` folds into the same equivalence class as
 * `equivalentTo`, so the class alone cannot say which the user wrote; for an
 * implied pair `equivalentTo` is named whenever the class declares it.
 */
function violatedRelationName(
  violation: StructuralSubsumptionViolation,
  declaredPairs: ReadonlyMap<string, ReadonlySet<string>>,
  ontology: readonly NamedOntologyRelation[],
  registry: KindRegistry,
): string {
  if (!violation.viaEquivalence) return META_EDGE_SUB_CLASS_OF;
  const inClass = (kind: string): boolean =>
    kind === violation.childKind ||
    registry.areEquivalent(violation.childKind, kind);
  const declaring =
    violation.declared ?
      requireDefined(
        declaredPairs.get(
          encodeTupleKey([violation.childKind, violation.parentKind]),
        ),
      )
    : new Set(
        ontology
          .filter((relation) => inClass(relation.from) && inClass(relation.to))
          .map((relation) => relation.metaEdge),
      );
  return (
    [META_EDGE_EQUIVALENT_TO, META_EDGE_SAME_AS, META_EDGE_SUB_CLASS_OF].find(
      (metaEdge) => declaring.has(metaEdge),
    ) ?? META_EDGE_EQUIVALENT_TO
  );
}

function structuralSubsumptionErrorCode(
  violation: StructuralSubsumptionViolation,
): string {
  if (violation.viaEquivalence) {
    return violation.verdict === "not-subtype" ?
        "ONTOLOGY_EQUIVALENCE_NOT_STRUCTURAL_SUBTYPE"
      : "ONTOLOGY_EQUIVALENCE_SCHEMA_INCOMPARABLE";
  }
  return violation.verdict === "not-subtype" ?
      "ONTOLOGY_SUBCLASS_NOT_STRUCTURAL_SUBTYPE"
    : "ONTOLOGY_SUBCLASS_SCHEMA_INCOMPARABLE";
}

function structuralSubsumptionSuggestion(
  violation: StructuralSubsumptionViolation,
): string {
  if (violation.verdict === "incomparable") {
    return (
      "The projected JSON Schema cannot judge this pair " +
      "($ref, allOf, not, or an unmodeled keyword) — simplify the schemas " +
      "or drop the relation."
    );
  }
  return (
    "Give the child these properties with compatible types, " +
    "or declare broader(child, parent) instead."
  );
}

function assertStructuralSubsumption(
  registry: KindRegistry,
  ontology: readonly NamedOntologyRelation[],
  nodePropertySchemas: (kind: string) => JsonSchema | undefined,
  mode: StructuralSubsumptionMode,
): void {
  if (mode !== "enforce") return;

  const declaredPairs = declaredSubsumptionPairs(ontology);
  const violations = findStructuralSubsumptionViolations(
    registry,
    (a, b) => registry.equivalenceSets.get(a)?.has(b) ?? false,
    nodePropertySchemas,
    (first, second) => declaredPairs.has(encodeTupleKey([first, second])),
  );
  if (violations.length === 0) return;

  const first = requireDefined(violations[0]);
  const relationName = violatedRelationName(
    first,
    declaredPairs,
    ontology,
    registry,
  );
  const declaredNote = first.declared ? "declared" : "implied transitively";
  throw new ConfigurationError(
    `Ontology is incoherent: ${relationName}(${first.childKind}, ${first.parentKind}) ` +
      `(${declaredNote}) is not a structural subtype of its target ` +
      `(${first.verdict}: ${first.reason}).`,
    {
      code: structuralSubsumptionErrorCode(first),
      relation: relationName,
      childKind: first.childKind,
      parentKind: first.parentKind,
      viaEquivalence: first.viaEquivalence,
      declared: first.declared,
      reason: first.reason,
      path: first.path,
      violations,
    },
    { suggestion: structuralSubsumptionSuggestion(first) },
  );
}

/** Everything {@link buildValidatedKindRegistry} needs to build a registry. */
type ValidatedKindRegistryInput = Readonly<{
  nodeKinds: ReadonlyMap<string, AnyNodeType>;
  edgeKinds: ReadonlyMap<string, AnyEdgeType>;
  ontology: readonly NamedOntologyRelation[];
  edgeFacts: ReadonlyMap<string, EdgeKindFacts>;
  identity?: GraphIdentityConfig;
  /**
   * How to tell a registered node kind from a registered edge kind, for the
   * equivalence-class check. Defaults to this input's own kind maps; the
   * schema deserializer supplies its own because it builds a registry with
   * EMPTY kind maps (it has no Zod schemas) and would otherwise classify
   * every name as neither.
   */
  kindClassification?: OntologyKindClassification;
  /**
   * Projects a registered node kind's properties to JSON Schema for the
   * structural-subsumption check. Required — not optional — so no
   * construction can silently skip the check.
   */
  nodePropertySchemas: (kind: string) => JsonSchema | undefined;
  /** See {@link StructuralSubsumptionMode}. Required for the same reason. */
  structuralSubsumption: StructuralSubsumptionMode;
}>;

export function buildValidatedKindRegistry(
  input: ValidatedKindRegistryInput,
): KindRegistry {
  const kindClassification: OntologyKindClassification =
    input.kindClassification ?? {
      isNodeKind: (name: string) => input.nodeKinds.has(name),
      isEdgeKind: (name: string) => input.edgeKinds.has(name),
    };

  if (input.ontology.length === 0) {
    const registry = new KindRegistry(
      input.nodeKinds,
      input.edgeKinds,
      createEmptyClosures(),
      input.identity,
      EMPTY_COMPOSITION_RELATION,
      input.edgeFacts,
    );
    validateImpliesEndpointCompatibility(input.edgeFacts, registry);
    return registry;
  }

  const issues = validateOntologyRelations(
    input.ontology,
    kindClassification,
  ).filter(
    (issue) =>
      input.structuralSubsumption === "enforce" ||
      issue.code !== "ONTOLOGY_COMPOSITION_VIA_REQUIRED",
  );
  if (issues.length > 0) {
    const firstIssue = requireDefined(issues[0]);
    throw new ConfigurationError(
      `Ontology is incoherent: ${firstIssue.message}`,
      {
        code: firstIssue.code,
        issues,
      },
      {
        suggestion:
          "Correct the ontology relations before constructing or loading the graph registry.",
      },
    );
  }

  const closures = computeClosuresFromNamedOntology(input.ontology);
  return buildRegistryWithComposition(input, closures);
}

/**
 * Building the registry composition attaches to takes two passes:
 * `KindRegistry` supplies `isAssignableToAny` (subclass-closure based,
 * unaffected by composition), so `buildCompositionRelation` needs a registry
 * to run against before its own result can be attached to one. The first
 * registry is validation-only and discarded; the second, identical but for
 * its `composition` field, is what every caller gets back.
 */
function buildRegistryWithComposition(
  input: Omit<ValidatedKindRegistryInput, "kindClassification">,
  closures: RegistryClosures,
): KindRegistry {
  const registryForValidation = new KindRegistry(
    input.nodeKinds,
    input.edgeKinds,
    closures,
    input.identity,
  );
  validateImpliesEndpointCompatibility(input.edgeFacts, registryForValidation);
  validateInverseEndpointCompatibility(
    input.ontology,
    input.edgeFacts,
    registryForValidation,
  );

  const { relation: composition, issues: compositionIssues } =
    buildCompositionRelation(
      input.ontology,
      input.edgeFacts,
      registryForValidation,
    );
  if (
    compositionIssues.length > 0 &&
    input.structuralSubsumption === "enforce"
  ) {
    const firstIssue = requireDefined(compositionIssues[0]);
    throw new ConfigurationError(
      `Composition ontology is incoherent: ${firstIssue.message}`,
      {
        code: firstIssue.code,
        issues: compositionIssues,
      },
      {
        suggestion:
          "Correct the partOf/hasPart declarations before constructing or loading the graph registry.",
      },
    );
  }

  const registry = new KindRegistry(
    input.nodeKinds,
    input.edgeKinds,
    closures,
    input.identity,
    composition,
    input.edgeFacts,
  );
  assertStructuralSubsumption(
    registry,
    input.ontology,
    input.nodePropertySchemas,
    input.structuralSubsumption,
  );
  return registry;
}
