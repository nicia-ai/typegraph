/**
 * Constraint validation module.
 *
 * Provides validation functions for enforcing graph constraints:
 * - Uniqueness constraints on node properties
 * - Cardinality constraints on edges
 * - Endpoint type constraints on edges
 * - Disjointness constraints between node kinds
 */

/**
 * Separator used between field values in composite unique keys.
 * Uses ASCII Record Separator (0x1E) — valid UTF-8 and safe for PostgreSQL
 * TEXT columns (unlike \0 which PostgreSQL rejects).
 */
const UNIQUE_KEY_SEPARATOR = "\u001E";

/** Marker for undefined/null field values in unique keys. */
const UNIQUE_KEY_NULL_MARKER = "\u001F"; // ASCII Unit Separator
import { type z } from "zod";

import { getEdgeEndpointPairs, isEdgeTargetMap } from "../core/edge-endpoints";
import { objectSchemaShape } from "../core/kind-schema";
import {
  type Collation,
  type EdgeRegistration,
  type NullCheckOp,
  type UniqueConstraint,
  type UniquenessScope,
} from "../core/types";
import {
  uniqueCollationFoldsCase,
  uniquenessScopeSpansSubclasses,
} from "../core/unique-constraint-options";
import {
  ConfigurationError,
  DisjointError,
  EndpointError,
  EndpointPairError,
} from "../errors";
import { type KindRegistry } from "../registry/kind-registry";
import { compareCodePoints } from "../utils/compare";
import { hasOwnKey, readOwnProperty } from "../utils/object";
import { isPresent } from "../utils/presence";
import {
  heldAnObjectValue,
  withRenderedDatesRevived,
} from "../utils/stored-rendering";
import { claimKeyValue, uniqueKeyValueText } from "./claim-key";

// ============================================================
// Uniqueness Validation
// ============================================================

/**
 * Renders a unique key from field values EXACTLY as given: the values joined
 * by the key separator, each as {@link uniqueKeyValueText} renders it,
 * optionally folded for case-insensitive comparison.
 *
 * This is the rendering primitive, not the key owner: a value is keyed as
 * given here, so a `Date` and its stored ISO text render differently. Every
 * key the library derives goes through {@link uniqueFieldsKey} (or
 * {@link uniqueConstraintKey}), which first puts each value in its canonical
 * claim-key rendering. It stays exported so a test can name the key a raw
 * value renders to — a claim an earlier release wrote, for instance.
 *
 * Field values are read by declared OWN key ({@link readOwnProperty}): a
 * constraint may name a field that a props bag does not carry (an absent
 * optional field), and a plain `props[field]` read would answer such a field
 * with the inherited `Object.prototype` member when the field is named after
 * one. A constraint over a field named `toString` then keyed on the inherited
 * function — `""` under `binary` (the function stringified and dropped by
 * `JSON.stringify`) and a `TypeError` under `caseInsensitive` — instead of the
 * null marker every other absent value gets.
 */
export function computeUniqueKey(
  props: Record<string, unknown>,
  fields: readonly string[],
  collation: Collation,
): string {
  return renderUniqueKey(
    fields.map((field) => ({
      value: readOwnProperty(props, field),
      heldAnObject: false,
    })),
    collation,
  );
}

/** One field's value as a key renders it (see {@link uniqueKeyValueText}). */
type KeyedFieldValue = Readonly<{ value: unknown; heldAnObject: boolean }>;

function renderUniqueKey(
  values: readonly KeyedFieldValue[],
  collation: Collation,
): string {
  return values
    .map(({ value, heldAnObject }) => {
      if (value === undefined || value === null) {
        return UNIQUE_KEY_NULL_MARKER;
      }
      const text = uniqueKeyValueText(value, heldAnObject);
      return uniqueCollationFoldsCase(collation) ? text.toLowerCase() : text;
    })
    .join(UNIQUE_KEY_SEPARATOR);
}

/**
 * THE key a set of unique fields takes for a node of a kind whose props
 * schema is `schema`: each field's value, read by own key, put in its
 * canonical claim-key rendering ({@link claimKeyValue}) through the field's
 * declared schema, then rendered.
 *
 * The rendering is the owner's, never a caller's, so the props may be a
 * write's parse output or a row as read back from storage — the two give the
 * same key for the same stored value:
 *
 *  - **a date** at a date-typed position (a `z.date()` reached through the
 *    wrappers, `z.lazy()`, a pipe whose output is a date, a union whose other
 *    branches are `null` / `undefined`, a nested object property or an array
 *    element): a `Date` and its stored ISO text key identically. At a
 *    top-level field that is the JSON-quoted ISO text
 *    (`"\"2024-01-02T03:04:05.000Z\""`), the bytes a create has always
 *    claimed; nested, it is the ISO text inside the enclosing value's JSON.
 *  - **an object** at a `z.object()` position keys with its declared keys in
 *    the shape's order, its undeclared keys after, whatever order the props
 *    carry them in (a `.default()` or `.catch()` literal, the caller's
 *    input order, PostgreSQL's `jsonb` order).
 *
 * A field the schema does not declare, or a position the walk does not reach
 * (see `./claim-key`), keys as given.
 *
 * A write's props are their stored rendering, where a `Date` is its ISO text.
 * A top-level field whose value was an object the rendering holds as a
 * primitive (`heldAnObjectValue`: a `Date`) keys as that primitive's JSON
 * text, the text the object keyed as when a write keyed its
 * schema output. A `Date` at a top-level unique field therefore claims its
 * JSON-quoted ISO text under every schema (`z.instanceof(Date)`, `z.any()`, a
 * transform, a `.overwrite()`), as every earlier release claimed it. A row
 * read back from storage holds no such record: where its schema does not read
 * the field as a date (`z.union([z.date(), z.string()])`, `z.any()`,
 * `z.unknown()`, a transform), its text keys unquoted, unlike the claim its
 * create took — the long-standing disagreement between a create's key and a
 * stored row's that the claim repair work addresses.
 */
export function uniqueFieldsKey(
  schema: z.ZodType,
  props: Record<string, unknown>,
  fields: readonly string[],
  collation: Collation,
): string {
  const shape = objectSchemaShape(schema);
  return renderUniqueKey(
    fields.map((field) => {
      const value = readOwnProperty(props, field);
      const fieldSchema =
        shape !== undefined && Object.hasOwn(shape, field) ?
          shape[field]
        : undefined;
      return {
        value:
          fieldSchema === undefined || value === undefined ?
            value
          : claimKeyValue(
              fieldSchema,
              withRenderedDatesRevived(props, field, value),
            ),
        heldAnObject: heldAnObjectValue(props, field),
      };
    }),
    collation,
  );
}

/**
 * Checks if a uniqueness constraint's where predicate passes.
 *
 * A `where` callback that does not return a predicate is REFUSED here, not
 * treated as "the constraint always applies". The same malformed clause is a
 * hard `ConfigurationError` at definition time ({@link assertWhereFieldDeclared})
 * and at persistence time (`serializeWherePredicate`); a third reading that
 * silently widened a partial constraint to a total one would let the three
 * sites disagree about the same clause — the divergence
 * {@link captureWherePredicate} exists to prevent.
 *
 * The arm SHOULD be unreachable: `defineGraph` refuses a non-predicate callback
 * before any write can evaluate it, `validateGraphExtension` refuses the
 * document form, and a constraint reconstructed from a persisted schema carries
 * a callback this module built itself. It is reachable only by handing the
 * store a constraint object that never passed a definition gate — for which
 * failing loudly is the correct answer, since the alternative is enforcing
 * uniqueness over rows the author meant to exclude.
 */
export function checkWherePredicate(
  constraint: UniqueConstraint,
  props: Record<string, unknown>,
): boolean {
  if (!constraint.where) {
    return true; // No where clause, always applies
  }

  const predicate = captureWherePredicate(constraint.where);
  if (predicate === undefined) {
    throw new ConfigurationError(
      `Unique constraint "${constraint.name}" has a \`where\` callback that does not return a predicate.`,
      { constraintName: constraint.name, fields: [...constraint.fields] },
      {
        suggestion: `Return a field predicate, e.g. \`where: (fields) => fields.${constraint.fields[0] ?? "someField"}.isNotNull()\`. A constraint built outside \`defineGraph\` bypasses the definition-time check that normally reports this.`,
      },
    );
  }

  return evaluatePredicate(predicate, props);
}

/**
 * The key a uniqueness constraint reserves for these props, or `undefined`
 * when its `where` predicate excludes them.
 *
 * THE one reading of "which key does this row hold under this constraint":
 * the claim writer derives the key it reserves from it, and the constraint
 * lookups derive both the key they probe and whether a released claim's node
 * still holds that key from it, so a lookup can never recognize a key the
 * writer would not have claimed.
 *
 * `schema` is the props schema of the kind the props belong to, and the key
 * is {@link uniqueFieldsKey}: the props may be a parse output or a stored row,
 * and no caller decides which rendering a key is derived from.
 */
export function uniqueConstraintKey(
  constraint: UniqueConstraint,
  schema: z.ZodType,
  props: Record<string, unknown>,
): string | undefined {
  return checkWherePredicate(constraint, props) ?
      uniqueFieldsKey(schema, props, constraint.fields, constraint.collation)
    : undefined;
}

/**
 * The key a release before the canonical claim-key rendering derived for a
 * constraint from a row AS STORED: each field's value exactly as the row holds
 * it, with no walk through the field's schema, or `undefined` when the
 * constraint's `where` predicate excludes the row. A date then keys as its
 * unquoted ISO text, where a create keys the quoted text.
 *
 * No write takes this key today. The uniqueness claim audit reads it as
 * evidence: a claim a holder took under it encodes the value the holder
 * stores, so it fences that value under an older form rather than some other
 * value the holder once held. Owned here, beside {@link uniqueConstraintKey},
 * so the two renderings are the key owner's alone.
 */
export function storedRowLegacyConstraintKey(
  constraint: UniqueConstraint,
  props: Record<string, unknown>,
): string | undefined {
  return checkWherePredicate(constraint, props) ?
      computeUniqueKey(props, constraint.fields, constraint.collation)
    : undefined;
}

/**
 * Whether a write moves a node's claim under a uniqueness constraint: the
 * key it holds under `before` and the key it would hold under `after` differ,
 * an absent key (the `where` predicate excludes the props) included.
 *
 * THE decision of which constraints a write to a live row must touch. Both
 * sides are keyed by {@link uniqueConstraintKey}, the one reading the claim
 * writer uses, so a constraint this answers `false` for keeps exactly the key
 * it held and its claim needs no statement — whatever fields the write named.
 * A `where` callback that names no predicate is refused by the evaluation, as
 * on every other path.
 */
export function uniqueConstraintKeyMoves(
  constraint: UniqueConstraint,
  schema: z.ZodType,
  before: Record<string, unknown>,
  after: Record<string, unknown>,
): boolean {
  return (
    uniqueConstraintKey(constraint, schema, before) !==
    uniqueConstraintKey(constraint, schema, after)
  );
}

/** The predicate a unique constraint's `where` builder returns. */
export type UniquePredicate = Readonly<{
  __type: "unique_predicate";
  field: string;
  op: NullCheckOp;
}>;

/**
 * The `where` callback as every caller of {@link captureWherePredicate} sees it:
 * a per-field builder in, whatever the author returned out.
 *
 * Deliberately looser than `UniqueConstraint["where"]`, whose builder type is
 * generic in the kind's schema — the capture is the same operation whether the
 * callback came from a typed `defineGraph` registration, a compiled
 * graph-extension document, or an untyped JavaScript caller.
 */
type UniqueWhereCallback = (
  builder: Readonly<
    Record<
      string,
      Readonly<{
        isNull: () => UniquePredicate;
        isNotNull: () => UniquePredicate;
      }>
    >
  >,
) => unknown;

/**
 * Runs a `where` callback against the shared builder and returns the predicate
 * it named, or `undefined` when the callback returned something that is not a
 * predicate.
 *
 * The single owner of "what does this `where` clause say": constraint
 * EVALUATION ({@link checkWherePredicate}), definition-time VALIDATION
 * ({@link assertWhereFieldDeclared}), and persistence-time CAPTURE
 * (`serializeWherePredicate` in src/schema/serializer.ts) all read the clause
 * through this one function, so a persisted `where`, a validated `where`, and
 * an evaluated `where` cannot disagree about which field the author named.
 */
export function captureWherePredicate(
  where: UniqueWhereCallback,
): UniquePredicate | undefined {
  const predicate = where(buildPredicateContext());
  if (
    typeof predicate !== "object" ||
    predicate === null ||
    !("__type" in predicate)
  ) {
    return undefined;
  }

  const candidate = predicate as {
    __type: unknown;
    field: unknown;
    op: unknown;
  };
  if (
    candidate.__type !== "unique_predicate" ||
    typeof candidate.field !== "string" ||
    (candidate.op !== "isNull" && candidate.op !== "isNotNull")
  ) {
    return undefined;
  }

  return {
    __type: "unique_predicate",
    field: candidate.field,
    op: candidate.op,
  };
}

/**
 * Refuses a uniqueness constraint whose `where` clause names a field the kind
 * does not declare.
 *
 * The runtime half of the builder's guard. {@link buildPredicateContext} is
 * total by design — it must answer for a DECLARED-but-absent field, which is
 * the whole point of a partial constraint — so a typo'd name cannot be caught
 * there, and the type system catches it only for typed callers
 * (`UniqueConstraintPredicateBuilder` declares exactly the schema's fields and
 * has no index signature). An untyped caller naming an undeclared field
 * otherwise gets a predicate that quietly never applies.
 *
 * Called once per constraint at graph-definition time — the single point every
 * constraint passes through before any write can evaluate it — rather than at
 * each of the write paths' `checkWherePredicate` call sites, so the refusal
 * covers every path uniformly and costs nothing per write. Mirrors
 * `validateGraphExtension`'s `UNKNOWN_UNIQUE_WHERE_FIELD` refusal, which
 * already holds the same invariant for kinds declared as JSON documents.
 */
export function assertWhereFieldDeclared(
  kind: string,
  constraint: UniqueConstraint,
  shape: Readonly<Record<string, unknown>>,
): void {
  if (!constraint.where) return;

  const predicate = captureWherePredicate(constraint.where);
  if (predicate === undefined) {
    throw new ConfigurationError(
      `Unique constraint "${constraint.name}" on node kind "${kind}" has a \`where\` callback that does not return a predicate.`,
      { kind, constraintName: constraint.name },
      {
        suggestion: `Return a field predicate, e.g. \`where: (fields) => fields.${Object.keys(shape)[0] ?? "someField"}.isNotNull()\`.`,
      },
    );
  }

  if (!hasOwnKey(shape, predicate.field)) {
    throw new ConfigurationError(
      `Unique constraint "${constraint.name}" on node kind "${kind}" has a \`where\` clause on field "${predicate.field}", which is not declared in the kind's schema.`,
      {
        kind,
        constraintName: constraint.name,
        field: predicate.field,
        declaredFields: Object.keys(shape),
      },
      {
        suggestion: `Name a declared field (${Object.keys(shape).join(", ")}) or add "${predicate.field}" to the schema.`,
      },
    );
  }
}

type PredicateContext = Readonly<
  Record<
    string,
    Readonly<{
      isNull: () => UniquePredicate;
      isNotNull: () => UniquePredicate;
    }>
  >
>;

/**
 * Builds the context a constraint's `where` callback names fields on.
 *
 * EVERY field name gets a member, because the builder type declares every
 * schema field as required (`-?` in `UniqueConstraintPredicateBuilder`) —
 * precisely so a partial constraint can ask whether an OPTIONAL field is
 * present. Populating the context from the props bag's own keys instead left a
 * declared-but-absent field with no member, and the callback's access then hit
 * whatever the context's prototype offered: `Object.prototype.toString` for a
 * field named `toString` (so naming it threw "isNull is not a function"), and
 * `undefined` for an ordinary field (so the everyday partial constraint over
 * `externalId` threw — "Cannot read properties of undefined", or "Expected a
 * defined value" through `requireDefined` — for every node written without it).
 *
 * Answering every name is safe because a name comes from the predicate author
 * (the code), never from data, and the field's VALUE is still read from the
 * props bag by own key when the predicate is evaluated — so an absent field
 * evaluates as null, which is what a partial constraint means by absent. Every
 * reader of a `where` clause goes through {@link captureWherePredicate}, which
 * builds this one context, so a persisted `where`, a validated `where`, and an
 * evaluated `where` cannot see different builders.
 *
 * The guard against a TYPO'D field name is NOT this Proxy — it must stay total
 * or a declared-but-absent field loses its member. It is
 * {@link assertWhereFieldDeclared}, which every constraint passes at
 * graph-definition time: an undeclared name is refused there with a typed
 * `ConfigurationError`, so no `where` clause naming one ever reaches
 * evaluation, from a typed or an untyped caller.
 */
function buildPredicateContext(): PredicateContext {
  return new Proxy<PredicateContext>(
    {},
    {
      get(_target, property) {
        if (typeof property === "symbol") return;
        return {
          isNull: () => ({
            __type: "unique_predicate" as const,
            field: property,
            op: "isNull" as const,
          }),
          isNotNull: () => ({
            __type: "unique_predicate" as const,
            field: property,
            op: "isNotNull" as const,
          }),
        };
      },
    },
  );
}

/**
 * Evaluates a uniqueness predicate.
 *
 * Takes a CAPTURED predicate, not an `unknown`: the "is this really a
 * predicate?" question belongs to {@link captureWherePredicate}, which is its
 * single owner. The defensive `return true` arms this function used to carry
 * were a second, quieter answer to that question — and they answered it the
 * opposite way, widening a partial constraint into a total one where the owner
 * refuses.
 */
function evaluatePredicate(
  pred: UniquePredicate,
  props: Record<string, unknown>,
): boolean {
  // Own-key read: `pred.field` is a schema field name, and a props bag that
  // does not carry it must read as absent rather than as the inherited
  // `Object.prototype` member a field named after one would otherwise find
  // (which reads as present, inverting both `isNull` and `isNotNull`).
  const value = readOwnProperty(props, pred.field);
  if (pred.op === "isNull") {
    return value === null || value === undefined;
  }
  return isPresent(value);
}

/**
 * Gets all kinds that should be checked for a uniqueness constraint.
 *
 * For "kindWithSubClasses" scope, includes the entire subclass hierarchy:
 * - The kind itself
 * - All ancestors (parent classes)
 * - All descendants of those ancestors (sibling classes)
 *
 * For "kind" scope, only the specific kind.
 */
export function getKindsForUniquenessCheck(
  baseKind: string,
  scope: UniquenessScope,
  registry: KindRegistry,
): readonly string[] {
  if (!uniquenessScopeSpansSubclasses(scope)) {
    return [baseKind];
  }

  // Get the entire connected subclass hierarchy by finding the root ancestor
  const root = rootAncestor(baseKind, registry);

  // Return the root and all its descendants (which includes baseKind and siblings)
  return registry.expandSubClasses(root);
}

/**
 * THE definition of "which kinds a `kindWithSubClasses` scope covers": the
 * registry's precomputed connected component of the UNDIRECTED `subClassOf`
 * graph containing `kind`, in code-point order.
 *
 * Kind-independent by construction — every member of a component computes the
 * same set — which is what makes a claim axis folded from it deterministic: two
 * writers of two different kinds in one hierarchy reserve the SAME row, so the
 * uniques primary key fences them against each other.
 *
 * {@link getKindsForUniquenessCheck} is deliberately NOT folded into this: it
 * walks one root's descendants, so on a multi-root hierarchy (`Employee`
 * subclassing both `Alpha` and `Zeta`) it answers differently depending on which
 * member asks, and a fold of a kind-dependent set cannot be a canonical axis.
 * This is the documented intent of that function, so the component is a superset
 * of the set it walks: the fence is never weaker than the probe, and is stronger
 * in exactly the multi-root case where the probe is inconsistent.
 */
export function subClassComponent(
  kind: string,
  registry: KindRegistry,
): readonly string[] {
  return registry.getSubClassComponent(kind);
}

/**
 * The kind whose descendants a `kindWithSubClasses` probe walks: the
 * code-point-minimum MAXIMAL element of `kind` plus its ancestors, where
 * maximal means "every ancestor of this kind is also one of its descendants",
 * i.e. nothing sits strictly above it.
 *
 * "The ancestor with no ancestors" stopped being a definition once
 * `equivalentTo` became mutual subsumption: an equivalence class is a
 * cycle in the ancestor relation, so with `Company ≡ Corporation` and no other
 * parent, neither is ancestor-free and the old recursion never terminated.
 * Picking the code-point minimum of the maximal set restores termination AND
 * removes the old iteration-order dependence — the previous code returned
 * whichever root `Set` insertion order happened to visit first.
 *
 * The probe stays deliberately narrower than the claim axis's component
 * (`subClassComponent`): see that function's note on multi-root hierarchies.
 */
function rootAncestor(kind: string, registry: KindRegistry): string {
  const candidates = [kind, ...registry.getAncestors(kind)];
  const maximal = candidates.filter((candidate) =>
    [...registry.getAncestors(candidate)].every((ancestor) =>
      registry.isSubClassOf(ancestor, candidate),
    ),
  );
  const ordered = (maximal.length > 0 ? maximal : candidates).toSorted(
    (left, right) => compareCodePoints(left, right),
  );
  return ordered[0] ?? kind;
}

// ============================================================
// Endpoint Validation
// ============================================================

/**
 * Validates that an edge's endpoints are valid node kinds.
 */
export function validateEdgeEndpoints(
  edgeKind: string,
  fromKind: string,
  toKind: string,
  registration: EdgeRegistration,
  registry: KindRegistry,
): EndpointError | EndpointPairError | undefined {
  // Check from kinds
  const validFromKinds = registration.from.map((node) => node.kind);
  if (!registry.isAssignableToAny(fromKind, validFromKinds)) {
    return new EndpointError({
      edgeKind,
      endpoint: "from",
      actualKind: fromKind,
      expectedKinds: validFromKinds,
    });
  }

  // If to is a map: validate conditional source-dependent targets
  if (isEdgeTargetMap(registration.to)) {
    const allowedTargetKinds = new Set<string>();
    for (const fromNode of registration.from) {
      if (registry.isAssignableTo(fromKind, fromNode.kind)) {
        const targets = registration.to[fromNode.kind] ?? [];
        for (const target of targets) {
          allowedTargetKinds.add(target.kind);
        }
      }
    }

    if (!registry.isAssignableToAny(toKind, [...allowedTargetKinds])) {
      return new EndpointPairError({
        edgeKind,
        fromKind,
        toKind,
        allowedPairs: getEdgeEndpointPairs(registration.from, registration.to),
      });
    }

    return undefined;
  }

  // Check to kinds for Cartesian array
  const validToKinds = registration.to.map((node) => node.kind);
  if (!registry.isAssignableToAny(toKind, validToKinds)) {
    return new EndpointError({
      edgeKind,
      endpoint: "to",
      actualKind: toKind,
      expectedKinds: validToKinds,
    });
  }

  return undefined;
}

// ============================================================
// Disjointness Validation
// ============================================================

/**
 * Checks if creating a node would violate disjointness constraints.
 *
 * @param nodeId - The node ID being created
 * @param nodeKind - The kind of the new node
 * @param existingKinds - Kinds of existing nodes with the same ID
 * @param registry - The kind registry for disjointness checks
 * @returns Error if disjoint violation, undefined if valid
 */
export function checkDisjointness(
  nodeId: string,
  nodeKind: string,
  existingKinds: readonly string[],
  registry: KindRegistry,
): DisjointError | undefined {
  for (const existingKind of existingKinds) {
    if (registry.areDisjoint(nodeKind, existingKind)) {
      return new DisjointError({
        nodeId,
        attemptedKind: nodeKind,
        conflictingKind: existingKind,
      });
    }
  }
  return undefined;
}

/**
 * Gets all disjoint kinds for a given kind.
 */
export function getDisjointKinds(
  kind: string,
  registry: KindRegistry,
): readonly string[] {
  return registry.getDisjointKinds(kind);
}
