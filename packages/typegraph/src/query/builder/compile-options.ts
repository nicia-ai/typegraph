/**
 * Shared `CompileQueryOptions` construction for the executable query,
 * aggregate query, and unionable query builders. Keeps one source of
 * truth for which config fields are propagated to the compiler.
 */
import { resolveBackendFulltext } from "../../backend/capabilities/fulltext";
import { resolveRecursiveTraversal } from "../../backend/capabilities/recursive-traversal";
import { resolveEmbeddingFields } from "../../core/embedding";
import { resolveDeclaredFulltextLanguage } from "../../core/searchable";
import { identityActiveKinds } from "../../identity/service-components";
import { type KindRegistry } from "../../registry/kind-registry";
import {
  type CompileQueryOptions,
  COMPILER_DEFAULT_RECURSIVE_TRAVERSAL,
} from "../compiler/index";
import {
  type VectorSlotDescriptor,
  vectorSlotKey,
  type VectorSlotMap,
} from "../compiler/schema";
import { getQueryBuilderInternalContext } from "./internal-context";
import { type QueryBuilderConfig } from "./types";

export function buildCompileOptions(
  config: QueryBuilderConfig,
): CompileQueryOptions {
  const fulltextStrategy =
    config.backend === undefined ?
      undefined
    : resolveBackendFulltext(config.backend);
  const vectorStrategy = config.backend?.vectorStrategy;
  const { recordedReadBinding, indexedDatePointers, spellScannedKind } =
    getQueryBuilderInternalContext(config);
  return {
    dialect: config.dialect ?? "sqlite",
    schema: config.schema,
    windowFunctions: config.backend?.capabilities.windowFunctions ?? true,
    orderedAggregates:
      config.backend === undefined ?
        false
      : config.backend.capabilities.orderedAggregates === true,
    recursiveTraversal:
      config.backend === undefined ?
        COMPILER_DEFAULT_RECURSIVE_TRAVERSAL
      : resolveRecursiveTraversal(config.backend.capabilities),
    identitySameIdAcrossKinds: config.identitySameIdAcrossKinds,
    identityRegisteredKinds: registeredKinds(config.registry),
    ...(fulltextStrategy === undefined ?
      {}
    : {
        fulltextStrategy,
        ...(fulltextStrategy === false ?
          {}
        : { fulltextLanguages: fulltextLanguages(config.registry) }),
      }),
    ...(vectorStrategy === undefined ?
      {}
    : { vectorStrategy, vectorSlots: vectorSlots(config.registry) }),
    ...(recordedReadBinding === undefined ? {} : { recordedReadBinding }),
    ...(indexedDatePointers === undefined ? {} : { indexedDatePointers }),
    ...(spellScannedKind === undefined ? {} : { spellScannedKind }),
  };
}

/**
 * Derives a compile option from the registry once. `buildCompileOptions` runs
 * for every query, so an option derived anew would cost each query a walk of
 * every registered kind. A registry is immutable for its lifetime, and the one
 * result per registry is also how the statement templates recognise an
 * unchanged option (`SAME_OPTION`).
 */
function oncePerRegistry<T extends object>(
  derive: (registry: KindRegistry) => T,
): (registry: KindRegistry) => T {
  const derived = new WeakMap<KindRegistry, T>();
  return (registry) => {
    const known = derived.get(registry);
    if (known !== undefined) return known;
    const created = derive(registry);
    derived.set(registry, created);
    return created;
  };
}

const registeredKinds = oncePerRegistry<readonly string[]>((registry) => [
  ...identityActiveKinds(registry),
]);

/**
 * Each kind's DECLARED fulltext language (the winning-language rule the write
 * path applies). The `$fulltext` CTE uses it to parse queries with a CONSTANT
 * regconfig when every kind in the alias shares one declared language — the
 * per-row `websearch_to_tsquery("language", ...)` form makes the tsquery
 * non-constant, so PostgreSQL's GIN index on `tsv` can never serve the match.
 */
const fulltextLanguages = oncePerRegistry<ReadonlyMap<string, string>>(
  (registry) => {
    const languages = new Map<string, string>();
    for (const [nodeKind, nodeType] of registry.nodeKinds) {
      const language = resolveDeclaredFulltextLanguage(nodeType.schema);
      if (language !== undefined) languages.set(nodeKind, language);
    }
    return languages;
  },
);

/**
 * The compiler's {@link VectorSlotMap}, from every registered node kind's
 * embedding fields. Used only when a vector strategy is present — it tells the
 * `field.similarTo(...)` CTE which `(kind, fieldPath)` pairs back a per-field
 * table, so the UNION ALL only scans kinds that declare the field.
 */
const vectorSlots = oncePerRegistry<VectorSlotMap>((registry) => {
  const slots = new Map<string, VectorSlotDescriptor>();
  for (const [nodeKind, nodeType] of registry.nodeKinds) {
    for (const field of resolveEmbeddingFields(nodeType.schema)) {
      slots.set(vectorSlotKey(nodeKind, field.fieldPath), {
        dimensions: field.dimensions,
        metric: field.metric,
        indexType: field.indexType,
      });
    }
  }
  return slots;
});
