import { type z } from "zod";

import { getEmbeddingDimensions } from "../core/embedding";
import { objectSchemaShape, unwrapKindObjectSchema } from "../core/kind-schema";
import {
  getSearchableMetadata,
  type SearchableMetadata,
} from "../core/searchable";
import { type KindRegistry } from "../registry/kind-registry";
import { hasOwnKey } from "../utils/object";
import { requireDefined } from "../utils/presence";
import { type ValueType } from "./ast";

const SUPPORTED_SCHEMA_TYPES = [
  "string",
  "number",
  "nan",
  "boolean",
  "date",
  "literal",
  "enum",
  "nativeEnum",
  "array",
  "tuple",
  "object",
  "record",
  "union",
  "discriminatedUnion",
  "intersection",
] as const;

type SupportedSchemaType = (typeof SUPPORTED_SCHEMA_TYPES)[number];

// Use Set<string> to allow checking arbitrary strings while maintaining type safety
const SUPPORTED_SCHEMA_TYPE_SET: ReadonlySet<string> = new Set(
  SUPPORTED_SCHEMA_TYPES,
);

function isSupportedSchemaType(type: string): type is SupportedSchemaType {
  return SUPPORTED_SCHEMA_TYPE_SET.has(type);
}

export type FieldTypeInfo = Readonly<{
  valueType: ValueType;
  nullable?: boolean;
  elementType?: ValueType | undefined;
  elementTypeInfo?: FieldTypeInfo | undefined;
  shape?: Readonly<Record<string, FieldTypeInfo>> | undefined;
  recordValueType?: FieldTypeInfo | undefined;
  /** For embedding types: the number of dimensions */
  dimensions?: number | undefined;
  /** For fulltext-searchable string types: field-level metadata */
  searchable?: SearchableMetadata | undefined;
}>;

/**
 * Answers whether every row of `childKind` satisfies `parentKind`'s schema —
 * the ontology's assignability relation, which carries the structural
 * contract.
 */
export type NodeKindAssignability = (
  childKind: string,
  parentKind: string,
) => boolean;

export type SchemaIntrospector = Readonly<{
  getFieldTypeInfo: (
    kindName: string,
    fieldName: string,
  ) => FieldTypeInfo | undefined;
  /**
   * The type of `fieldName` across every kind an alias resolves to.
   *
   * The kinds no other kind of `kindNames` subsumes — one for a kind
   * expanded through its subclasses, one per listed kind for an expanded
   * list source — decide: the answer is their agreeing declaration, and the
   * structural contract makes every row beneath them satisfy it, so a
   * subclass that omits a parent-optional property or narrows its type does
   * not make the field unusable. When no kind subsumes another, that is the
   * strict answer: `undefined` unless every kind declares the field with an
   * agreeing type. A kind that redeclares an `embedding()` field untagged (or
   * a `searchable()` field untagged) also returns the strict answer, since
   * the parent's index would not reach it.
   */
  getSharedFieldTypeInfo: (
    kindNames: readonly string[],
    fieldName: string,
  ) => FieldTypeInfo | undefined;
  getEdgeFieldTypeInfo: (
    edgeKindName: string,
    fieldName: string,
  ) => FieldTypeInfo | undefined;
  getSharedEdgeFieldTypeInfo: (
    edgeKindNames: readonly string[],
    fieldName: string,
  ) => FieldTypeInfo | undefined;
  /**
   * True iff at least one kind in `kindNames` DECLARES `fieldName` as an own
   * key of its schema shape.
   *
   * The single owner of "is this name a schema field?", asked by any layer that
   * must tell a field access apart from something else the name could mean —
   * today the select-tracking proxies, which would otherwise classify a
   * DECLARED field named `toString` / `constructor` / `valueOf` as an inherited
   * `Object.prototype` member and never track it.
   *
   * Deliberately ANY rather than every: a name one kind of a polymorphic alias
   * declares is a field access, not a prototype access. Whether the field has a
   * usable type across all of them is a separate question, answered by
   * {@link SchemaIntrospector.getSharedFieldTypeInfo}.
   */
  hasDeclaredField: (
    kindNames: readonly string[],
    fieldName: string,
  ) => boolean;
  /** Edge counterpart of {@link SchemaIntrospector.hasDeclaredField}. */
  hasDeclaredEdgeField: (
    edgeKindNames: readonly string[],
    fieldName: string,
  ) => boolean;
  /**
   * True iff every kind in `kindNames` has a known, closed property set: its
   * schema is an object whose shape is readable and whose unknown keys are
   * stripped or refused (`z.object` / `z.strictObject`). An object that
   * admits unknown keys (`z.looseObject`, `.passthrough()`, `.catchall()`),
   * a schema without a readable object shape, or an unregistered kind is
   * open: a stored row may hold a key no declaration names.
   *
   * The single owner of "can an undeclared name be a property here?". A
   * layer that refuses an undeclared name asks this first and refuses only
   * when the answer is `true`.
   */
  hasClosedPropertySet: (kindNames: readonly string[]) => boolean;
  /** Edge counterpart of {@link SchemaIntrospector.hasClosedPropertySet}. */
  hasClosedEdgePropertySet: (edgeKindNames: readonly string[]) => boolean;
  /**
   * The kinds that leave the alias `kindNames` resolves to without searchable
   * content, empty when `$fulltext` is available: each kind no other kind
   * subsumes that declares no `searchable()` field, or else any kind beneath
   * one of those that redeclares one of its `searchable()` fields untagged —
   * `.matches()` would otherwise silently miss some of them.
   */
  kindsWithoutSearchableField: (
    kindNames: readonly string[],
  ) => readonly string[];
  /**
   * The kinds of `kindNames` whose declaration of `fieldName` loses an
   * indexing tag (`searchable()` / `embedding()`) the declaration of a kind
   * subsuming it carries, or carries one it lacks. A subclass may legally
   * redeclare such a field differently (the tags are annotations, not
   * constraints), and its rows then reach no index the subsuming-kind accessor
   * reads. This is the very decision the shared-field accessor makes before it
   * trusts the subsuming declaration, so the query builder and `store.search()`
   * refuse the same kinds. A kind that omits the field holds no value there
   * and is not named.
   */
  kindsDivergingFromSubsumingDeclaration: (
    kindNames: readonly string[],
    fieldName: string,
  ) => readonly string[];
}>;

function sharedCacheKey(
  kindNames: readonly string[],
  fieldName: string,
): string {
  return `${[...kindNames].toSorted().join("|")}|${fieldName}`;
}

export function createSchemaIntrospector(
  nodeKinds: ReadonlyMap<string, { schema: z.ZodType }>,
  edgeKinds?: ReadonlyMap<string, { schema: z.ZodType }>,
  isAssignableTo?: NodeKindAssignability,
): SchemaIntrospector {
  const nodeShapeCache = new Map<
    string,
    Readonly<Record<string, FieldTypeInfo>>
  >();
  const edgeShapeCache = new Map<
    string,
    Readonly<Record<string, FieldTypeInfo>>
  >();
  // Proxy-based field accessors trigger a fresh merge on every property
  // read during a `whereNode(n => ...)` callback. For polymorphic
  // aliases with N kinds and M field accesses, that is O(N*M) per
  // compile; caching collapses it to O(1) after the first access.
  const sharedFieldTypeInfoCache = new Map<string, FieldTypeInfo | undefined>();
  const sharedEdgeFieldTypeInfoCache = new Map<
    string,
    FieldTypeInfo | undefined
  >();
  const searchableGapCache = new Map<string, readonly string[]>();
  const declaredFieldCache = new Map<string, boolean>();
  const declaredEdgeFieldCache = new Map<string, boolean>();

  function getFieldTypeInfo(
    kindName: string,
    fieldName: string,
  ): FieldTypeInfo | undefined {
    const shape = getShapeForKind(kindName);
    return shape !== undefined && hasOwnKey(shape, fieldName) ?
        shape[fieldName]
      : undefined;
  }

  /**
   * The kinds of `kindNames` no other kind of `kindNames` strictly subsumes.
   * Every other kind sits beneath at least one of them. One root for a kind
   * expanded through its subclasses, several for a list of unrelated kinds
   * (each expanded or not), and several mutually equivalent ones, which are
   * structurally interchangeable. Without an assignability relation every
   * kind is a root.
   */
  function rootKinds(kindNames: readonly string[]): readonly string[] {
    if (isAssignableTo === undefined) return kindNames;
    return kindNames.filter(
      (candidate) =>
        !kindNames.some(
          (other) =>
            other !== candidate &&
            isAssignableTo(candidate, other) &&
            !isAssignableTo(other, candidate),
        ),
    );
  }

  /** The roots, other than `kindName` itself, that `kindName` is assignable to. */
  function rootsAbove(
    kindName: string,
    roots: readonly string[],
  ): readonly string[] {
    if (isAssignableTo === undefined) return [];
    return roots.filter(
      (root) => root !== kindName && isAssignableTo(kindName, root),
    );
  }

  function mergeDeclaredFieldTypeInfos(
    kindNames: readonly string[],
    fieldName: string,
  ): FieldTypeInfo | undefined {
    const infos = kindNames
      .map((kindName) => getFieldTypeInfo(kindName, fieldName))
      .filter((info): info is FieldTypeInfo => info !== undefined);
    return infos.length !== kindNames.length || infos.length === 0 ?
        undefined
      : mergeFieldTypeInfos(infos);
  }

  /**
   * The roots' declaration of the field, and the kinds whose declaration
   * differs in its indexing tags from that of a root above them. The
   * structural contract does not see the tags (`searchable()` and
   * `embedding()` are annotations, not constraints), so a subclass may legally
   * redeclare a tagged field untagged (or tag an untagged one) — and its rows
   * then never reach the fulltext or vector index the root-typed accessor
   * reads.
   */
  function subsumingDeclaration(
    kindNames: readonly string[],
    fieldName: string,
  ): Readonly<{
    resolved: FieldTypeInfo | undefined;
    divergingKinds: readonly string[];
  }> {
    const roots = rootKinds(kindNames);
    const divergingKinds = kindNames.filter((kindName) => {
      const info = getFieldTypeInfo(kindName, fieldName);
      if (info === undefined) return false;
      return rootsAbove(kindName, roots).some((root) => {
        const reference = getFieldTypeInfo(root, fieldName);
        return reference !== undefined && !keepsIndexingTags(reference, info);
      });
    });
    return {
      resolved: mergeDeclaredFieldTypeInfos(roots, fieldName),
      divergingKinds,
    };
  }

  /**
   * The field as the roots declare it, unless a kind diverges from a root's
   * declaration's indexing tags. Those aliases fall back to the strict
   * all-kinds merge rather than silently omit rows.
   */
  function resolveFromSubsumingKinds(
    kindNames: readonly string[],
    fieldName: string,
  ): FieldTypeInfo | undefined {
    const { resolved, divergingKinds } = subsumingDeclaration(
      kindNames,
      fieldName,
    );
    return divergingKinds.length === 0 ? resolved : undefined;
  }

  function kindsDivergingFromSubsumingDeclaration(
    kindNames: readonly string[],
    fieldName: string,
  ): readonly string[] {
    return subsumingDeclaration(kindNames, fieldName).divergingKinds;
  }

  function getSharedFieldTypeInfo(
    kindNames: readonly string[],
    fieldName: string,
  ): FieldTypeInfo | undefined {
    const cacheKey = sharedCacheKey(kindNames, fieldName);
    if (sharedFieldTypeInfoCache.has(cacheKey)) {
      return sharedFieldTypeInfoCache.get(cacheKey);
    }

    const resolved =
      resolveFromSubsumingKinds(kindNames, fieldName) ??
      mergeDeclaredFieldTypeInfos(kindNames, fieldName);
    sharedFieldTypeInfoCache.set(cacheKey, resolved);
    return resolved;
  }

  function getEdgeFieldTypeInfo(
    edgeKindName: string,
    fieldName: string,
  ): FieldTypeInfo | undefined {
    const shape = getShapeForEdgeKind(edgeKindName);
    return shape !== undefined && hasOwnKey(shape, fieldName) ?
        shape[fieldName]
      : undefined;
  }

  function getSharedEdgeFieldTypeInfo(
    edgeKindNames: readonly string[],
    fieldName: string,
  ): FieldTypeInfo | undefined {
    const cacheKey = sharedCacheKey(edgeKindNames, fieldName);
    if (sharedEdgeFieldTypeInfoCache.has(cacheKey)) {
      return sharedEdgeFieldTypeInfoCache.get(cacheKey);
    }

    const infos = edgeKindNames
      .map((kindName) => getEdgeFieldTypeInfo(kindName, fieldName))
      .filter((info): info is FieldTypeInfo => info !== undefined);

    const merged =
      infos.length !== edgeKindNames.length || infos.length === 0 ?
        undefined
      : mergeFieldTypeInfos(infos);
    sharedEdgeFieldTypeInfoCache.set(cacheKey, merged);
    return merged;
  }

  function getShapeForKind(
    kindName: string,
  ): Readonly<Record<string, FieldTypeInfo>> | undefined {
    const cached = nodeShapeCache.get(kindName);
    if (cached) {
      return cached;
    }

    const kind = nodeKinds.get(kindName);
    if (!kind) {
      return undefined;
    }

    const resolved = kindShapeTypeInfo(kind.schema);
    if (resolved !== undefined) nodeShapeCache.set(kindName, resolved);
    return resolved;
  }

  function getShapeForEdgeKind(
    edgeKindName: string,
  ): Readonly<Record<string, FieldTypeInfo>> | undefined {
    if (!edgeKinds) {
      return undefined;
    }

    const cached = edgeShapeCache.get(edgeKindName);
    if (cached) {
      return cached;
    }

    const kind = edgeKinds.get(edgeKindName);
    if (!kind) {
      return undefined;
    }

    const resolved = kindShapeTypeInfo(kind.schema);
    if (resolved !== undefined) edgeShapeCache.set(edgeKindName, resolved);
    return resolved;
  }

  function hasDeclaredField(
    kindNames: readonly string[],
    fieldName: string,
  ): boolean {
    const cacheKey = sharedCacheKey(kindNames, fieldName);
    const cached = declaredFieldCache.get(cacheKey);
    if (cached !== undefined) return cached;

    const declared = kindNames.some((kindName) => {
      const shape = getShapeForKind(kindName);
      return shape !== undefined && hasOwnKey(shape, fieldName);
    });
    declaredFieldCache.set(cacheKey, declared);
    return declared;
  }

  function hasDeclaredEdgeField(
    edgeKindNames: readonly string[],
    fieldName: string,
  ): boolean {
    const cacheKey = sharedCacheKey(edgeKindNames, fieldName);
    const cached = declaredEdgeFieldCache.get(cacheKey);
    if (cached !== undefined) return cached;

    const declared = edgeKindNames.some((edgeKindName) => {
      const shape = getShapeForEdgeKind(edgeKindName);
      return shape !== undefined && hasOwnKey(shape, fieldName);
    });
    declaredEdgeFieldCache.set(cacheKey, declared);
    return declared;
  }

  function hasSearchableContent(kindName: string): boolean {
    const shape = getShapeForKind(kindName);
    return (
      shape !== undefined &&
      Object.values(shape).some((info) => info.searchable !== undefined)
    );
  }

  /**
   * Every root must declare searchable content, and its declaration decides
   * for the kinds beneath it: a kind that redeclares one of a root's
   * searchable fields untagged still holds that text, unindexed, so it is
   * named too. A kind that omits the field holds no text there.
   */
  function computeKindsWithoutSearchableField(
    kindNames: readonly string[],
  ): readonly string[] {
    const roots = rootKinds(kindNames);
    const rootsWithoutContent = roots.filter(
      (kindName) => !hasSearchableContent(kindName),
    );
    if (rootsWithoutContent.length > 0) return rootsWithoutContent;

    return kindNames.filter(
      (kindName) =>
        !roots.includes(kindName) &&
        rootsAbove(kindName, roots).some((root) =>
          Object.entries(getShapeForKind(root) ?? {}).some(
            ([fieldName, rootInfo]) => {
              const info = getFieldTypeInfo(kindName, fieldName);
              return info !== undefined && dropsSearchableTag(rootInfo, info);
            },
          ),
        ),
    );
  }

  function kindsWithoutSearchableField(
    kindNames: readonly string[],
  ): readonly string[] {
    const cacheKey = [...kindNames].toSorted().join("|");
    const cached = searchableGapCache.get(cacheKey);
    if (cached !== undefined) return cached;

    const result = computeKindsWithoutSearchableField(kindNames);
    searchableGapCache.set(cacheKey, result);
    return result;
  }

  function hasClosedPropertySet(kindNames: readonly string[]): boolean {
    return kindNames.every((kindName) =>
      isClosedObjectSchema(nodeKinds.get(kindName)?.schema),
    );
  }

  function hasClosedEdgePropertySet(edgeKindNames: readonly string[]): boolean {
    return edgeKindNames.every((edgeKindName) =>
      isClosedObjectSchema(edgeKinds?.get(edgeKindName)?.schema),
    );
  }

  return {
    getFieldTypeInfo,
    getSharedFieldTypeInfo,
    getEdgeFieldTypeInfo,
    getSharedEdgeFieldTypeInfo,
    hasDeclaredField,
    hasDeclaredEdgeField,
    hasClosedPropertySet,
    hasClosedEdgePropertySet,
    kindsWithoutSearchableField,
    kindsDivergingFromSubsumingDeclaration,
  };
}

/**
 * The field type of every property a kind's schema declares, or `undefined`
 * when the schema has no readable object shape. The one owner of a kind's
 * property typing: the introspector's per-kind accessors and the stored-props
 * read plan (`src/store/stored-date-revival.ts`) both read it.
 */
export function kindShapeTypeInfo(
  schema: z.ZodType,
): Readonly<Record<string, FieldTypeInfo>> | undefined {
  const shape = objectSchemaShape(schema);
  if (shape === undefined) return undefined;
  const enclosing: EnclosingSchemas = new Set([schema]);
  const entries = Object.entries(shape).map(
    ([key, value]) => [key, resolveFieldTypeInfo(value, enclosing)] as const,
  );
  return Object.freeze(Object.fromEntries(entries));
}

/**
 * Whether `schema` is an object with a readable shape that strips or refuses
 * unknown keys. Zod records the unknown-key policy as `def.catchall`: absent
 * for `z.object` (strip), `never` for `z.strictObject`, and the admitted value
 * type for `z.looseObject`, `.passthrough()` and `.catchall()`.
 */
function isClosedObjectSchema(schema: z.ZodType | undefined): boolean {
  const objectSchema = unwrapKindObjectSchema(schema);
  if (objectSchema === undefined) {
    return false;
  }
  const catchall = objectSchema.def.catchall as z.ZodType | undefined;
  return catchall === undefined || catchall.type === "never";
}

const registryIntrospectors = new WeakMap<KindRegistry, SchemaIntrospector>();

/**
 * The schema introspector over a registry's kinds and assignability relation,
 * built once per registry. The query builder and the `store.search()` facade
 * both ask it, so a decision about a kind set — which kinds a text or vector
 * index would miss — has one owner and one answer.
 */
export function schemaIntrospectorFor(
  registry: KindRegistry,
): SchemaIntrospector {
  const cached = registryIntrospectors.get(registry);
  if (cached !== undefined) return cached;
  const introspector = createSchemaIntrospector(
    registry.nodeKinds,
    registry.edgeKinds,
    (childKind, parentKind) => registry.isAssignableTo(childKind, parentKind),
  );
  registryIntrospectors.set(registry, introspector);
  return introspector;
}

function keepsIndexingTags(
  resolved: FieldTypeInfo,
  info: FieldTypeInfo,
): boolean {
  return (
    (info.valueType === "embedding") === (resolved.valueType === "embedding") &&
    !dropsSearchableTag(resolved, info)
  );
}

function dropsSearchableTag(
  resolved: FieldTypeInfo,
  info: FieldTypeInfo,
): boolean {
  return resolved.searchable !== undefined && info.searchable === undefined;
}

function schemaAllowsAbsence(schema: z.ZodType): boolean {
  if (
    schema.type === "optional" ||
    schema.type === "nullable" ||
    schema.type === "null" ||
    schema.type === "undefined"
  )
    return true;
  const definition = schema.def as {
    innerType?: z.ZodType;
    out?: z.ZodType;
    options?: readonly z.ZodType[];
  };
  if (schema.type === "union" && definition.options !== undefined)
    return definition.options.some((option) => schemaAllowsAbsence(option));
  if (schema.type === "pipe" && definition.out !== undefined)
    return schemaAllowsAbsence(definition.out);
  if (
    definition.innerType !== undefined &&
    schema.type !== "default" &&
    schema.type !== "prefault" &&
    schema.type !== "nonoptional"
  )
    return schemaAllowsAbsence(definition.innerType);
  return false;
}

/**
 * The schemas whose field typing is being resolved around a position: the
 * kind's schema and every schema between it and the position.
 */
type EnclosingSchemas = ReadonlySet<z.ZodType>;

/**
 * The typing of a position reached again through a cycle: a getter-recursive
 * object (`get children() { return z.array(Tree) }`), or objects recursive
 * through each other. Its schema encloses it, so resolving it would never
 * end. It is typed `unknown`, like every shape the introspector cannot follow:
 * it is queried as an untyped value and read exactly as stored, since the read
 * plan decodes nothing at or below it.
 */
const RECURSIVE_POSITION: FieldTypeInfo = Object.freeze({
  valueType: "unknown",
});

function resolveFieldTypeInfo(
  schema: z.ZodType,
  enclosing: EnclosingSchemas,
): FieldTypeInfo {
  if (enclosing.has(schema)) return RECURSIVE_POSITION;
  const info = resolveFieldTypeInfoValue(schema, enclosing);
  return schemaAllowsAbsence(schema) ? { ...info, nullable: true } : info;
}

function resolveFieldTypeInfoValue(
  schema: z.ZodType,
  outer: EnclosingSchemas,
): FieldTypeInfo {
  // Check for embedding type before unwrapping
  // (embedding metadata is attached to the outer schema)
  const embeddingDimensions = getEmbeddingDimensions(schema);
  if (embeddingDimensions !== undefined) {
    return { valueType: "embedding", dimensions: embeddingDimensions };
  }

  const searchableMetadata = getSearchableMetadata(schema);
  const searchableStringSchema =
    searchableMetadata === undefined ? undefined : (
      unwrapSearchableStringSchema(schema)
    );
  if (
    searchableMetadata !== undefined &&
    searchableStringSchema !== undefined
  ) {
    return { valueType: "string", searchable: searchableMetadata };
  }

  const unwrapped = unwrapSchema(schema);
  if (outer.has(unwrapped)) return RECURSIVE_POSITION;
  const enclosing: EnclosingSchemas = new Set([...outer, schema, unwrapped]);

  // Check embedding on unwrapped schema too (for z.optional(embedding(...)))
  const unwrappedEmbeddingDimensions = getEmbeddingDimensions(unwrapped);
  if (unwrappedEmbeddingDimensions !== undefined) {
    return { valueType: "embedding", dimensions: unwrappedEmbeddingDimensions };
  }

  // Cast to string to detach from Zod's internal type union,
  // then let the type guard narrow to our SupportedSchemaType.
  const rawType = unwrapped.type as string;

  if (!isSupportedSchemaType(rawType)) {
    return { valueType: "unknown" };
  }

  // After the type guard, rawType is SupportedSchemaType.
  const schemaType = rawType;

  // Handle each schema type individually
  if (schemaType === "string") {
    return { valueType: "string" };
  }
  if (schemaType === "number" || schemaType === "nan") {
    return { valueType: "number" };
  }
  if (schemaType === "boolean") {
    return { valueType: "boolean" };
  }
  if (schemaType === "date") {
    return { valueType: "date" };
  }
  if (schemaType === "literal") {
    const literalValue = (unwrapped.def as { value?: unknown }).value;
    return resolveLiteralTypeInfo(literalValue);
  }
  if (schemaType === "enum") {
    return { valueType: "string" };
  }
  if (schemaType === "nativeEnum") {
    const values = Object.values(
      (unwrapped.def as { values?: Record<string, unknown> }).values ?? {},
    );
    const valueType = resolveEnumValueType(values);
    return { valueType };
  }
  if (schemaType === "array") {
    const elementSchema = (unwrapped.def as { element?: z.ZodType }).element;
    const elementInfo =
      elementSchema ?
        resolveFieldTypeInfo(elementSchema, enclosing)
      : undefined;
    return {
      valueType: "array",
      elementType: elementInfo?.valueType,
      elementTypeInfo: elementInfo,
    };
  }
  if (schemaType === "tuple") {
    return {
      valueType: "array",
      elementType: "unknown",
    };
  }
  if (schemaType === "object") {
    const shape = objectSchemaShape(unwrapped);
    if (shape === undefined) {
      return { valueType: "object" };
    }
    const entries = Object.entries(shape).map(
      ([key, value]) => [key, resolveFieldTypeInfo(value, enclosing)] as const,
    );
    const resolved = Object.freeze(Object.fromEntries(entries));
    return {
      valueType: "object",
      shape: resolved,
    };
  }
  if (schemaType === "record") {
    const valueSchema = (unwrapped.def as { valueType?: z.ZodType }).valueType;
    const valueInfo =
      valueSchema ? resolveFieldTypeInfo(valueSchema, enclosing) : undefined;
    return {
      valueType: "object",
      recordValueType: valueInfo,
    };
  }
  if (schemaType === "union" || schemaType === "discriminatedUnion") {
    const unionOptions = (unwrapped.def as { options?: readonly z.ZodType[] })
      .options;
    if (!unionOptions || unionOptions.length === 0) {
      return { valueType: "unknown" };
    }
    const optionInfos = unionOptions.map((option) =>
      resolveFieldTypeInfo(option, enclosing),
    );
    return mergeFieldTypeInfos(optionInfos) ?? { valueType: "unknown" };
  }

  // Only "intersection" remains after all other cases
  const left = (unwrapped.def as { left?: z.ZodType }).left;
  const right = (unwrapped.def as { right?: z.ZodType }).right;
  if (!left || !right) {
    return { valueType: "unknown" };
  }
  const leftInfo = resolveFieldTypeInfo(left, enclosing);
  const rightInfo = resolveFieldTypeInfo(right, enclosing);
  return mergeFieldTypeInfos([leftInfo, rightInfo]) ?? { valueType: "unknown" };
}

function resolveLiteralTypeInfo(value: unknown): FieldTypeInfo {
  if (value instanceof Date) {
    return { valueType: "date" };
  }
  if (typeof value === "string") {
    return { valueType: "string" };
  }
  if (typeof value === "number") {
    return { valueType: "number" };
  }
  if (typeof value === "boolean") {
    return { valueType: "boolean" };
  }
  return { valueType: "unknown" };
}

function resolveEnumValueType(values: readonly unknown[]): ValueType {
  const uniqueTypes = new Set(values.map((value) => typeof value));
  if (uniqueTypes.size !== 1) {
    return "unknown";
  }

  const type = uniqueTypes.values().next().value;
  if (type === "string") {
    return "string";
  }
  if (type === "number") {
    return "number";
  }
  if (type === "boolean") {
    return "boolean";
  }
  return "unknown";
}

function mergeFieldTypeInfos(
  infos: readonly FieldTypeInfo[],
): FieldTypeInfo | undefined {
  const merged = mergeFieldTypeInfoValues(infos);
  return merged !== undefined && infos.some((info) => info.nullable === true) ?
      { ...merged, nullable: true }
    : merged;
}

/**
 * The typing every one of several positions agrees on — the element of each
 * array, or the value of each record, that a union's branches or a polymorphic
 * alias's kinds declare — or `undefined` when one declares none or they
 * disagree. Merged position by position ({@link mergeFieldTypeInfos}), never
 * taken from the first: a position one branch types as a date and another as
 * text is typed by neither, so a read returns it as stored whichever branch
 * comes first.
 */
function mergeNestedFieldTypeInfos(
  infos: readonly (FieldTypeInfo | undefined)[],
): FieldTypeInfo | undefined {
  const declared = infos.filter(
    (info): info is FieldTypeInfo => info !== undefined,
  );
  return declared.length === infos.length ?
      mergeFieldTypeInfos(declared)
    : undefined;
}

function mergeFieldTypeInfoValues(
  infos: readonly FieldTypeInfo[],
): FieldTypeInfo | undefined {
  const [first, ...rest] = infos;
  if (!first) {
    return undefined;
  }

  const sameValueType = rest.every(
    (info) => info.valueType === first.valueType,
  );
  if (!sameValueType) {
    return undefined;
  }

  if (first.valueType === "array") {
    const elementType =
      rest.every((info) => info.elementType === first.elementType) ?
        first.elementType
      : "unknown";
    return {
      valueType: "array",
      elementType,
      elementTypeInfo: mergeNestedFieldTypeInfos(
        infos.map((info) => info.elementTypeInfo),
      ),
    };
  }

  if (first.valueType === "object") {
    const shapes = infos
      .map((info) => info.shape)
      .filter(
        (shape): shape is Readonly<Record<string, FieldTypeInfo>> =>
          shape !== undefined,
      );

    const shape =
      shapes.length === infos.length ? intersectShapes(shapes) : undefined;

    return {
      valueType: "object",
      shape,
      recordValueType: mergeNestedFieldTypeInfos(
        infos.map((info) => info.recordValueType),
      ),
    };
  }

  // Strings: only mark the merged result as searchable if every kind
  // in the polymorphic alias declares the field as searchable. A field
  // that isn't uniformly searchable would silently search only some
  // kinds via `.matches()`.
  if (first.valueType === "string") {
    const allSearchable =
      first.searchable !== undefined &&
      rest.every((info) => info.searchable !== undefined);
    return allSearchable ?
        { valueType: "string", searchable: first.searchable }
      : { valueType: "string" };
  }

  return first;
}

function intersectShapes(
  shapes: readonly Readonly<Record<string, FieldTypeInfo>>[],
): Readonly<Record<string, FieldTypeInfo>> {
  const [first, ...rest] = shapes;
  if (!first) {
    return Object.freeze({});
  }

  const keys = Object.keys(first).filter((key) =>
    rest.every((shape) => hasOwnKey(shape, key)),
  );

  const entries = keys
    .map((key) => {
      const infos = shapes.map((shape) => requireDefined(shape[key]));
      const merged = mergeFieldTypeInfos(infos);
      if (!merged) {
        return;
      }
      return [key, merged] as const;
    })
    .filter(
      (entry): entry is readonly [string, FieldTypeInfo] => entry !== undefined,
    );

  return Object.freeze(Object.fromEntries(entries));
}

function unwrapSearchableStringSchema(
  schema: z.ZodType,
): z.ZodType | undefined {
  const type = schema.type;
  const def = schema.def as {
    innerType?: z.ZodType;
    in?: z.ZodType;
    out?: z.ZodType;
  };

  if (
    (type === "optional" ||
      type === "nullable" ||
      type === "default" ||
      type === "prefault" ||
      type === "catch" ||
      type === "readonly" ||
      type === "nonoptional" ||
      type === "success") &&
    def.innerType
  ) {
    return unwrapSearchableStringSchema(def.innerType);
  }

  if (type === "pipe") {
    return (
      (def.in === undefined ?
        undefined
      : unwrapSearchableStringSchema(def.in)) ??
      (def.out === undefined ?
        undefined
      : unwrapSearchableStringSchema(def.out))
    );
  }

  const unwrapped = unwrapSchema(schema);
  return unwrapped.type === "string" ? unwrapped : undefined;
}

function unwrapSchema(schema: z.ZodType): z.ZodType {
  const type = schema.type;
  const def = schema.def as {
    innerType?: z.ZodType;
    out?: z.ZodType;
  };

  if (
    (type === "optional" ||
      type === "nullable" ||
      type === "default" ||
      type === "prefault" ||
      type === "catch" ||
      type === "readonly" ||
      type === "nonoptional" ||
      type === "success") &&
    def.innerType
  ) {
    return unwrapSchema(def.innerType);
  }

  if (type === "pipe" && def.out) {
    return unwrapSchema(def.out);
  }

  return schema;
}
