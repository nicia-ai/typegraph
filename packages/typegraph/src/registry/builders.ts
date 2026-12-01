/**
 * Builder functions for creating KindRegistry from GraphDef.
 */
import {
  getEdgeKinds,
  getNodeKinds,
  type GraphDef,
} from "../core/define-graph";
import {
  getEdgeEndpointPairs,
  projectTargetKinds,
} from "../core/edge-endpoints";
import { effectiveTargetCardinality } from "../core/edge-integrity-options";
import {
  type AnyEdgeType,
  type AnyNodeType,
  type EdgeRegistration,
} from "../core/types";
import { type NamedOntologyRelation } from "../ontology/validation";
import { structuralSubtypeProjection } from "../schema/structural-subtype-projection";
import { buildValidatedKindRegistry } from "./build-validated";
import { compositionRelationFields } from "./composition-relation";
import { type EdgeKindFacts } from "./edge-kind-facts";
import type { KindRegistry } from "./kind-registry";

const EMPTY_NAMED_ONTOLOGY: readonly NamedOntologyRelation[] = [];

// ============================================================
// Build Registry from GraphDef
// ============================================================

/**
 * Builds a KindRegistry from a GraphDef.
 *
 * This precomputes all transitive closures for efficient runtime queries.
 *
 * @example
 * ```typescript
 * const graph = defineGraph({
 *   id: "my_graph",
 *   nodes: { Person: { type: Person }, Company: { type: Company } },
 *   edges: { worksAt: { type: worksAt, from: [Person], to: [Company] } },
 *   ontology: [subClassOf(Company, Organization)],
 * });
 *
 * const registry = buildKindRegistry(graph);
 * registry.isSubClassOf("Company", "Organization"); // true
 * ```
 */
export function buildKindRegistry<G extends GraphDef>(graph: G): KindRegistry {
  // Extract node types
  const nodeTypes = extractNodeTypes(graph);

  // Extract edge types
  const edgeTypes = extractEdgeTypes(graph);

  return buildValidatedKindRegistry({
    nodeKinds: nodeTypes,
    edgeKinds: edgeTypes,
    ontology:
      graph.ontology.length === 0 ?
        EMPTY_NAMED_ONTOLOGY
      : graph.ontology.map((relation): NamedOntologyRelation => ({
          metaEdge: relation.metaEdge.name,
          from:
            typeof relation.from === "string" ?
              relation.from
            : relation.from.kind,
          to: typeof relation.to === "string" ? relation.to : relation.to.kind,
          ...compositionRelationFields(relation),
        })),
    edgeFacts: buildGraphEdgeKindFacts(graph.edges),
    // Memoized by structuralSubtypeProjection itself (keyed on the Zod
    // schema reference), so this closure is called once per node kind per
    // registry build, not once per closure pair — the structural-subsumption
    // check's schema source for a live, compile-time graph.
    nodePropertySchemas: (kind) => {
      const nodeType = nodeTypes.get(kind);
      return nodeType === undefined ? undefined : (
          structuralSubtypeProjection(nodeType.schema)
        );
    },
    structuralSubsumption: "enforce",
    ...(graph.identity === undefined ? {} : { identity: graph.identity }),
  });
}

/**
 * Maps each registered edge kind to its declared domain/range kind names,
 * for `validateImpliesEndpointCompatibility` and for
 * `expandEdgeEndpointAllowance` (`src/registry/edge-endpoint-allowance.ts`).
 * A `Map` (rather than the plain `graph.edges` object) so a lookup for an
 * edge kind literally named "toString" or another `Object.prototype` member
 * can't resolve to an inherited member instead of `undefined`.
 *
 * The serialized-schema sibling of this adapter is
 * `buildSerializedEdgeKindFacts` (`./edge-kind-facts.ts`): the two
 * read genuinely different representations (a live `GraphDef` vs a persisted
 * document), so they stay separate, but both feed the one
 * `expandEdgeEndpointAllowance`.
 */
export function buildGraphEdgeKindFacts(
  edges: Record<string, EdgeRegistration>,
): ReadonlyMap<string, EdgeKindFacts> {
  const result = new Map<string, EdgeKindFacts>();
  for (const [kind, registration] of Object.entries(edges)) {
    result.set(kind, {
      from: registration.from.map((node) => node.kind),
      to: projectTargetKinds(registration.to),
      pairs: getEdgeEndpointPairs(registration.from, registration.to),
      cardinality: registration.cardinality ?? "many",
      targetCardinality: effectiveTargetCardinality(
        registration.targetCardinality,
      ),
    });
  }
  return result;
}

// ============================================================
// Node Kind Extraction
// ============================================================

/**
 * Extracts all node types from a GraphDef into a Map.
 */
function extractNodeTypes<G extends GraphDef>(
  graph: G,
): ReadonlyMap<string, AnyNodeType> {
  const result = new Map<string, AnyNodeType>();

  for (const typeName of getNodeKinds(graph)) {
    const registration = graph.nodes[typeName];
    if (registration === undefined) continue;
    result.set(typeName, registration.type);
  }

  return result;
}

// ============================================================
// Edge Type Extraction
// ============================================================

/**
 * Extracts all edge types from a GraphDef into a Map.
 */
function extractEdgeTypes<G extends GraphDef>(
  graph: G,
): ReadonlyMap<string, AnyEdgeType> {
  const result = new Map<string, AnyEdgeType>();

  for (const typeName of getEdgeKinds(graph)) {
    const registration = graph.edges[typeName] as EdgeRegistration;
    result.set(typeName, registration.type);
  }

  return result;
}
