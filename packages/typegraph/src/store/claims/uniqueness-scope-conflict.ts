/**
 * Whether the declarations of one unique constraint name can share a graph.
 *
 * A unique constraint name may be declared on more than one node kind. Each
 * declaration writes its claim at {@link uniquenessClaimAxis} and probes the
 * kinds {@link uniquenessProbeKinds} lists, both decided by the declaring kind
 * and its own `scope`. Two declarations of one name at two scopes can
 * therefore disagree about each other: a `kind`-scoped declaration probes only
 * its own kind, while a `kindWithSubClasses` declaration in the same hierarchy
 * probes the whole hierarchy. When one declaration's probe reads the other's
 * claim but not the reverse, a value held by both kinds is refused in one
 * insertion order and admitted in the other.
 *
 * This module owns that decision once. {@link uniquenessScopesCompatible} is
 * the predicate; graph definition, every schema activation, and the node claim
 * sites of a Store whose graph was not checked at definition all ask it.
 */
import { type GraphDef } from "../../core/define-graph";
import { type UniquenessScope } from "../../core/types";
import {
  registeredUniquenessScopeDeclarations,
  type UniquenessScopeDeclaration,
} from "../../core/unique-constraint-options";
import { ConfigurationError } from "../../errors";
import { type KindRegistry } from "../../registry/kind-registry";
import { groupBy } from "../../utils/array";
import { compareCodePoints } from "../../utils/compare";
import { uniquenessProbeKinds } from "./axis";

/**
 * Two declarations of one constraint name that {@link uniquenessScopesCompatible}
 * refuses. `kinds` and `scopes` are paired by position, in code-point order of
 * the kind.
 */
export type UniquenessScopeConflict = Readonly<{
  constraintName: string;
  kinds: readonly [string, string];
  scopes: readonly [UniquenessScope, UniquenessScope];
}>;

/**
 * THE predicate: two declarations of one unique constraint name are
 * compatible exactly when their probe sets ({@link uniquenessProbeKinds}) are
 * equal or disjoint.
 *
 * - **Equal**: both fold onto the same axis (the code-point minimum of one
 *   set), so their claims collide on the claim relation's primary key and
 *   either insertion order refuses the second holder.
 * - **Disjoint**: neither probe reads the axis the other writes at (each axis
 *   is a member of its own probe set), so the two key spaces are independent
 *   and either insertion order admits both holders.
 * - **Anything else** is refused. That includes the case where both probes
 *   happen to read each other's axis because the `kind`-scoped declarer sorts
 *   first in its hierarchy: the outcome is symmetric there, but it depends on
 *   kind names, so adding a kind that sorts earlier would silently turn it
 *   order-dependent. Refusing it too keeps the rule a statement about scopes
 *   and hierarchies rather than about spelling.
 */
function uniquenessScopesCompatible(
  left: UniquenessScopeDeclaration,
  right: UniquenessScopeDeclaration,
  registry: KindRegistry,
): boolean {
  const leftProbe = new Set(
    uniquenessProbeKinds(left.kind, left.scope, registry),
  );
  const rightProbe = new Set(
    uniquenessProbeKinds(right.kind, right.scope, registry),
  );
  const shared = [...rightProbe].filter((kind) => leftProbe.has(kind)).length;
  return (
    shared === 0 || (shared === leftProbe.size && shared === rightProbe.size)
  );
}

function orderedConflict(
  left: UniquenessScopeDeclaration,
  right: UniquenessScopeDeclaration,
): UniquenessScopeConflict {
  const [first, second] =
    compareCodePoints(left.kind, right.kind) <= 0 ?
      [left, right]
    : [right, left];
  return {
    constraintName: first.constraintName,
    kinds: [first.kind, second.kind],
    scopes: [first.scope, second.scope],
  };
}

function compareConflicts(
  left: UniquenessScopeConflict,
  right: UniquenessScopeConflict,
): number {
  return (
    compareCodePoints(left.constraintName, right.constraintName) ||
    compareCodePoints(left.kinds[0], right.kinds[0]) ||
    compareCodePoints(left.kinds[1], right.kinds[1])
  );
}

/**
 * Every pair of same-named declarations {@link uniquenessScopesCompatible}
 * refuses, in `(constraintName, kind, kind)` code-point order.
 *
 * `registry` is a thunk so a caller that has none yet (graph definition)
 * builds one only when some name is declared more than once: a name declared
 * once has no pair to compare.
 */
function findUniquenessScopeConflicts(
  declarations: readonly UniquenessScopeDeclaration[],
  registry: () => KindRegistry,
): readonly UniquenessScopeConflict[] {
  const byName = groupBy(
    declarations,
    (declaration) => declaration.constraintName,
  );
  // A single-kind scope forms singletons and a hierarchy scope forms
  // connected components. Within either family, sets are equal or disjoint.
  const repeated = [...byName.values()].filter(([first, ...others]) =>
    others.some((other) => other.scope !== first?.scope),
  );
  if (repeated.length === 0) return [];
  const resolved = registry();
  const conflicts: UniquenessScopeConflict[] = [];
  for (const named of repeated) {
    for (const [index, left] of named.entries()) {
      for (const right of named.slice(index + 1)) {
        if (
          left.scope !== right.scope &&
          !uniquenessScopesCompatible(left, right, resolved)
        ) {
          conflicts.push(orderedConflict(left, right));
        }
      }
    }
  }
  return conflicts.toSorted((left, right) => compareConflicts(left, right));
}

/** The typed refusal for one conflict. */
export function uniquenessScopeConflictError(
  conflict: UniquenessScopeConflict,
): ConfigurationError {
  const [firstKind, secondKind] = conflict.kinds;
  const [firstScope, secondScope] = conflict.scopes;
  return new ConfigurationError(
    `Unique constraint "${conflict.constraintName}" is declared on node kind "${firstKind}" with scope "${firstScope}" and on node kind "${secondKind}" with scope "${secondScope}". ` +
      "Their probe sets overlap without being equal. Enforcement can depend on which node is written first.",
    {
      code: "UNIQUE_CONSTRAINT_SCOPE_CONFLICT",
      constraintName: conflict.constraintName,
      kinds: conflict.kinds,
      scopes: conflict.scopes,
    },
    {
      suggestion: `Give one of the two declarations its own constraint name, or declare "${conflict.constraintName}" with the same scope on both kinds. Rows written under the conflicting declarations may already share a value; store.verifyConstraintFences() reports them.`,
    },
  );
}

/**
 * Refuses the first conflict among `declarations`.
 *
 * @throws ConfigurationError (`UNIQUE_CONSTRAINT_SCOPE_CONFLICT`)
 */
export function assertUniquenessScopesCompatible(
  declarations: readonly UniquenessScopeDeclaration[],
  registry: () => KindRegistry,
): void {
  const [conflict] = findUniquenessScopeConflicts(declarations, registry);
  if (conflict !== undefined) throw uniquenessScopeConflictError(conflict);
}

/** The graph owns the declarations and ontology. Cache only computed decisions. */
const conflictsByGraph = new WeakMap<
  GraphDef,
  readonly UniquenessScopeConflict[]
>();

export function graphUniquenessScopeConflicts(
  graph: GraphDef,
  registry: KindRegistry,
): readonly UniquenessScopeConflict[] {
  const cached = conflictsByGraph.get(graph);
  if (cached !== undefined) return cached;
  const conflicts = findUniquenessScopeConflicts(
    registeredUniquenessScopeDeclarations(graph.nodes),
    () => registry,
  );
  conflictsByGraph.set(graph, conflicts);
  return conflicts;
}

export function assertGraphUniquenessScopesCompatible(
  graph: GraphDef,
  registry: KindRegistry,
): void {
  const [conflict] = graphUniquenessScopeConflicts(graph, registry);
  if (conflict !== undefined) throw uniquenessScopeConflictError(conflict);
}
