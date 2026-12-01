import { type z } from "zod";

import { type EmbeddingBrand } from "../core/embedding";
import {
  type AnyEdgeType,
  type AnyNodeType,
  type NodeProps,
} from "../core/types";
import { type CompositionRealization } from "../registry/composition-relation";

// ============================================================
// Brand Key
// ============================================================

/** Brand key for MetaEdge */
export const META_EDGE_BRAND = "__metaEdge" as const;

// ============================================================
// Meta-Edge Properties
// ============================================================

/**
 * Properties of a meta-edge.
 *
 * `transitive`/`symmetric`/`reflexive`/`inverse`/`inference` were removed
 * along with the sameAs/differentFrom factories: no registry or closure code ever read them off a `MetaEdge` —
 * every behavioral decision for a built-in meta-edge is hardcoded per literal
 * name in `collectOntologyRelations` (`src/registry/kind-registry.ts`) and
 * `classifyKnownRelationSeverity` (`src/schema/ontology-change.ts`). They
 * were serialized-introspection metadata only. See
 * `apps/docs/src/content/docs/schema-evolution.md`'s upgrade notes for the
 * migration; free-form per-relation metadata belongs in `annotations`.
 */
export type MetaEdgeProperties = Readonly<{
  description: string | undefined;
}>;

// ============================================================
// Meta-Edge Type
// ============================================================

/**
 * A meta-edge definition.
 *
 * Meta-edges represent type-level relationships (between kinds),
 * not instance-level relationships (between nodes).
 */
export type MetaEdge<K extends string = string> = Readonly<{
  [META_EDGE_BRAND]: true;
  name: K;
  properties: MetaEdgeProperties;
}>;

// ============================================================
// Ontology Relation
// ============================================================

/**
 * A relation in the ontology (instance of meta-edge between types).
 *
 * @example
 * ```typescript
 * // Podcast subClassOf Media
 * subClassOf(Podcast, Media)
 *
 * // Person equivalentTo schema:Person
 * equivalentTo(Person, "https://schema.org/Person")
 * ```
 */
export type OntologyRelation = Readonly<{
  metaEdge: MetaEdge;
  from: AnyNodeType | AnyEdgeType | string; // string for external IRIs
  to: AnyNodeType | AnyEdgeType | string;
}> &
  CompositionRealization;

// ============================================================
// Type Guards
// ============================================================

/**
 * Checks if a value is a MetaEdge.
 */
export function isMetaEdge(value: unknown): value is MetaEdge {
  return (
    typeof value === "object" &&
    value !== null &&
    META_EDGE_BRAND in value &&
    (value as Record<string, unknown>)[META_EDGE_BRAND] === true
  );
}

/**
 * Gets the type name from a NodeType, EdgeType, or IRI string.
 */
export function getTypeName(
  typeOrIri: AnyNodeType | AnyEdgeType | string,
): string {
  if (typeof typeOrIri === "string") {
    return typeOrIri;
  }
  return typeOrIri.kind;
}

// ============================================================
// Typed Subsumption
// ============================================================

/**
 * A structurally validated ontology relation. Assignable to
 * {@link OntologyRelation} unchanged (so it slots into a
 * `defineGraph({ ontology: [...] })` array with no cast), but retains the
 * meta-edge NAME literal and the `From`/`To` kind literals so
 * `G["ontology"]` — and therefore the polymorphic-alias computation in
 * `src/query/builder/types.ts` — can see which relation connects which
 * kinds.
 *
 * EVERY meta-edge factory in `core-meta-edges.ts` returns this, including
 * the IRI-routed `equivalentTo(Kind, iri)` overload (typed
 * `from: Kind, to: string`) and the composition factories. A bare
 * {@link OntologyRelation} element in a graph's ontology tuple is therefore
 * only reachable through a caller's own annotation, and
 * `SubsumptionAffected` (`src/query/builder/types.ts`) widens
 * conservatively when it sees one — it can no longer distinguish "a
 * relation that provably does not touch this kind" from "a factory whose
 * result was never typed".
 */
export type TypedOntologyRelation<
  M extends string,
  From extends AnyNodeType | AnyEdgeType | string,
  To extends AnyNodeType | AnyEdgeType | string,
> = Readonly<{
  metaEdge: MetaEdge<M>;
  from: From;
  to: To;
}> &
  CompositionRealization;

/**
 * `keyof T`, with any generic index-signature key (`[x: string]: ...`)
 * dropped — keeping only concrete, named literal keys. `z.object({})`
 * infers a props type whose `keyof` is the generic `string` (Zod4's
 * representation of "no named properties"), not a literal-key-free `{}`;
 * without this filter, `IncompatibleKeys` would iterate that generic
 * `string` pseudo-key as if it were a REQUIRED named property, comparing
 * every child property against it and reporting the whole comparison as a
 * mismatch (its `Fields` resolving to the generic `string` type rather
 * than a real property name) even for a `parent` with no named properties
 * at all. `string extends K` is true exactly for the generic index-key
 * (where `K` is itself `string`), false for every concrete literal key.
 */
export type LiteralKeysOf<T> = {
  [K in keyof T]-?: string extends K ? never : K;
}[keyof T] &
  string;

/**
 * The type-only tags a `Parent` value type carries with no runtime trace: a
 * Zod `.brand()` tag, and the `embedding()` marker ({@link EmbeddingBrand}).
 * A value satisfying the parent's schema at runtime carries them by
 * construction, so the compile-time check grants them to the child's value
 * rather than refusing a child whose own schema never stated them.
 */
export type RuntimeInvisibleTags<Parent> = (NonNullable<Parent> extends (
  Readonly<Record<typeof z.core.$brand, infer Tag>>
) ?
  Readonly<Record<typeof z.core.$brand, Tag>>
: unknown) &
  (NonNullable<Parent> extends EmbeddingBrand ? EmbeddingBrand : unknown);

/**
 * Values the type-level view never maps into: primitives (a branded primitive
 * is an intersection with an object type, so it must stop here before the
 * object arm), and built-ins whose members are methods.
 */
export type OpaqueTypeLevelValue =
  | string
  | number
  | bigint
  | boolean
  | symbol
  | Date
  | RegExp
  | Error
  | Promise<unknown>
  | ReadonlyMap<unknown, unknown>
  | ReadonlySet<unknown>
  | ((...args: never[]) => unknown);

export type TypeLevelElement<Parent> =
  NonNullable<Parent> extends readonly (infer Element)[] ? Element : unknown;

/**
 * `Child`'s value type as the compile-time check compares it with
 * `Parent`'s, recursively through array elements and object properties:
 *
 * - a `readonly` array or tuple reads as its mutable form. `.readonly()`
 *   freezes a parsed value without changing what it stores, so a
 *   `z.array(z.string()).readonly()` child stores exactly the values a
 *   `z.array(z.string())` parent does, and an `embedding()` child extends a
 *   `z.array(z.number())` parent;
 * - every {@link RuntimeInvisibleTags} tag `Parent` carries is granted, so a
 *   plain `z.string()` child extends a `z.string().brand<"Email">()` parent
 *   and a fixed-length number array extends an `embedding()`.
 *
 * Both are facts the registry's structural check cannot see either, so the
 * compile-time check, the registry and `isTypeLevelSubtype` agree on them.
 * A `null`/`undefined` member is kept as is: granting a tag to it would
 * erase it, and a child that may omit what the parent requires would then
 * pass.
 */
export type TypeLevelChild<Child, Parent> =
  Child extends null | undefined ? Child
  : (Child extends OpaqueTypeLevelValue ? Child
    : Child extends readonly (infer Element)[] ?
      number extends Child["length"] ?
        TypeLevelChild<Element, TypeLevelElement<Parent>>[]
      : {
          -readonly [Index in keyof Child]: TypeLevelChild<
            Child[Index],
            TypeLevelElement<Parent>
          >;
        }
    : Child extends object ?
      {
        [Key in keyof Child]: Key extends keyof NonNullable<Parent> ?
          TypeLevelChild<Child[Key], NonNullable<Parent>[Key]>
        : Child[Key];
      }
    : Child) &
      RuntimeInvisibleTags<Parent>;

/**
 * Every key `Parent`'s schema declares that `Child`'s schema has no
 * compatible replacement for: a property `Child` is missing while `Parent`
 * requires it, or a property both declare whose `Child` type does not fit
 * `Parent`'s. Only NAMED (literal-key) parent properties are considered —
 * see {@link LiteralKeysOf}; an index signature never represents a
 * required property in the JSON-Schema/structural-subtype sense.
 *
 * Compares PER PROPERTY (`Child[K] extends Parent[K]`), never by building a
 * `Pick<Parent, K>` object type and checking `Child extends` it as a whole —
 * TypeScript's "weak type" detection (TS2559, "has no properties in
 * common") refuses that comparison whenever `Parent` is a schema whose
 * fields are ALL optional and `Child` shares none of their names, which is
 * exactly the width-subtyping case this predicate must accept (a `subClassOf`
 * parent with a single optional field and a child that adds unrelated
 * required fields). Comparing `Child[K]` against `Parent[K]` directly for
 * one key at a time never constructs a weak object type, so it is immune to
 * that detector. Each side of the property comparison is tuple-wrapped
 * (`[Child[K]] extends [Parent[K]]`) to compare a union type as a whole
 * rather than distributing the conditional over its members. The child side
 * is compared through {@link TypeLevelChild}, which reads a `readonly` array
 * as mutable and grants the parent's type-only brands.
 */
export type IncompatibleKeys<Child, Parent> = {
  [K in LiteralKeysOf<Parent>]-?: K extends keyof Child ?
    [TypeLevelChild<Child[K], Parent[K]>] extends [Parent[K]] ?
      never
    : K
  : undefined extends Parent[K] ? never
  : K;
}[LiteralKeysOf<Parent>] &
  string;

/**
 * The relation factory a {@link StructuralSubtypeMismatch} reports for, and
 * the remedy it suggests: an equivalence that fails in one direction may
 * still hold as a `subClassOf` in the other, while a subclass that is no
 * structural subtype is a taxonomy, which `broader` models.
 */
export type StructuralSubtypeMismatchWording = Readonly<{
  subClassOf: Readonly<{
    requirement: "the child's schema must extend the parent's";
    fix: "Give the child these properties with compatible types, or declare broader(child, parent) instead.";
  }>;
  equivalentTo: Readonly<{
    requirement: "each kind's schema must extend the other's, and the first named here does not extend the second";
    fix: "Give the first kind these properties with compatible types, or declare subClassOf() in the one direction that holds.";
  }>;
}>;

/**
 * Type-level refusal carrier for `subClassOf` / `equivalentTo`: printed in
 * place of the parent/partner parameter when the first kind's schema does not
 * structurally extend the second's. A named object, not a branded `never`,
 * so the compiler error names the relation, both kinds and the offending
 * properties instead of printing "not assignable to type 'never'" — the same
 * idiom `UniqueAlias` (`src/query/builder/types.ts`) already uses for a
 * type-level refusal.
 */
export type StructuralSubtypeMismatch<
  Relation extends keyof StructuralSubtypeMismatchWording,
  ChildKind extends string,
  ParentKind extends string,
  Fields extends string,
> = Readonly<{
  __typegraphStructuralSubtypeError: `${Relation}(${ChildKind}, ${ParentKind}): ${StructuralSubtypeMismatchWording[Relation]["requirement"]}`;
  missingOrIncompatibleProperties: Fields;
  fix: StructuralSubtypeMismatchWording[Relation]["fix"];
}>;

/**
 * Resolves to `unknown` (a no-op intersection member) when `C`'s schema
 * output structurally extends `P`'s, or to a {@link StructuralSubtypeMismatch}
 * naming the incompatible fields otherwise. `NodeProps` is the Zod OUTPUT
 * type, so this sees exactly what `isProjectedSchemaSubtype`
 * (`src/schema/structural-subtype.ts`) sees when applied to the same pair's
 * projected JSON Schema, modulo the refinements, transforms, and
 * value-level constraints that projection cannot represent —
 * `tests/property/typed-subsumption-agreement.test.ts` pins the one
 * direction that must agree between the two.
 *
 * Consumed as an INTERSECTION member on the parameter
 * (`parent: P & SubClassOfCheck<C, P>`), not as the parameter's type
 * directly (`parent: SubClassOfParent<C, P>` resolving to `P` or the
 * mismatch). The direct form puts `P` only inside a conditional's BRANCH,
 * with the conditional's own CHECK also depending on `P` — a circular
 * inference TypeScript cannot always resolve, confirmed for a `parent` with
 * an EMPTY schema (`z.object({})`): `keyof {}` is `never`, so the check has
 * no structural position to infer `P` from, inference falls back to the
 * unconstrained `P extends NodeType` default, and a valid pair is refused
 * with a spurious mismatch whose field list is the generic `string` rather
 * than a real property name. The intersection form puts `P` NAKED as its
 * own member, so inference reads it directly off the argument regardless of
 * whether the check resolves — `SubClassOfCheck` only has to be
 * SATISFIABLE, never has to participate in inferring anything.
 */
export type SubClassOfCheck<C extends AnyNodeType, P extends AnyNodeType> =
  [IncompatibleKeys<NodeProps<C>, NodeProps<P>>] extends [never] ? unknown
  : StructuralSubtypeMismatch<
      "subClassOf",
      C["kind"],
      P["kind"],
      IncompatibleKeys<NodeProps<C>, NodeProps<P>>
    >;

/**
 * The `equivalentTo`/`sameAs` sibling of {@link SubClassOfCheck}: resolves to
 * `unknown` when `A` and `B`'s schemas are mutually structurally subtyping
 * (the "mutual subsumption" reading between two registered kinds), or to
 * a {@link StructuralSubtypeMismatch} naming the direction that fails and its
 * incompatible fields. Consumed the same way, as an intersection member on
 * the second parameter.
 */
export type EquivalentToCheck<A extends AnyNodeType, B extends AnyNodeType> =
  [IncompatibleKeys<NodeProps<A>, NodeProps<B>>] extends [never] ?
    [IncompatibleKeys<NodeProps<B>, NodeProps<A>>] extends [never] ?
      unknown
    : StructuralSubtypeMismatch<
        "equivalentTo",
        B["kind"],
        A["kind"],
        IncompatibleKeys<NodeProps<B>, NodeProps<A>>
      >
  : StructuralSubtypeMismatch<
      "equivalentTo",
      A["kind"],
      B["kind"],
      IncompatibleKeys<NodeProps<A>, NodeProps<B>>
    >;

/**
 * `N`, with the runtime-variable facts widened. the compile-time and registry-build structural checks guarantee that a
 * subtype row satisfies the parent's PROPERTIES; they say nothing about
 * which concrete kind produced the row, so `Node<PolymorphicNodeType<N>>`
 * keeps every property fully typed while widening the `kind` discriminant
 * to `string` and the `NodeId` brand to one an exact `NodeId<N>` is
 * assignable TO but not FROM — the safe direction. See `AliasNodeType`
 * (`src/query/builder/types.ts`) for where this is applied selectively,
 * only to aliases the ontology can actually affect.
 *
 * An intersection (`Omit<N, "kind"> & { kind: string }`), not a fresh
 * `NodeType<string, N["schema"]>` — the fresh construction drops every
 * property `N` carries beyond `schema`, including a brand a runtime-kind
 * marker type layers on TOP of `NodeType` (`DynamicNodeType`'s
 * `DYNAMIC_NODE_BRAND`, `src/query/builder/dynamic.ts`). Losing that brand
 * silently switched `fromDynamic`/`toDynamic` aliases from the dynamic
 * `.field()` accessor to the typed one. The intersection widens ONLY `kind`,
 * preserving every other property — brands included — unchanged.
 *
 * The declared kind survives in the compile-time `__nodeKind`, so the
 * widened brand stays nominal: an exact `NodeId` of `N` is assignable to it,
 * and the id of another kind with the same properties is not.
 */
export type PolymorphicNodeType<N extends AnyNodeType> = Omit<
  N,
  "kind" | "__nodeKind"
> &
  Readonly<{ kind: string; __nodeKind?: N["kind"] }>;
