/**
 * Whether a unique-constraint declaration changes what existing rows owe.
 *
 * A uniqueness constraint is enforced by claim rows written alongside each
 * node write. Removing a declaration can strand existing reservations.
 * A constraint that is new, or whose shape differs from the one
 * its name carried before, is a constraint no existing row has a claim for —
 * so it can only be declared on a kind that holds no rows. Both the
 * graph-extension classifier (`Store.evolve` / `planEvolution`) and the
 * schema-commit preflight ask this question, about two different serialized
 * shapes of the same declaration; this is the one place it is answered.
 */
import { type Collation, type UniquenessScope } from "../core/types";
import {
  type UniqueConstraintDefaults,
  withUniqueConstraintDefaults,
} from "../core/unique-constraint-options";
import { canonicalEqual } from "./canonical";

/** How a declaration differs from the one its name carried before. */
export type UniqueConstraintEnforcementChange =
  "added" | "reshaped" | "removed";

type UniqueConstraintDeclaration = Readonly<{
  name: string;
  scope?: UniquenessScope | undefined;
  collation?: Collation | undefined;
}>;

function enforcedShape(
  constraint: UniqueConstraintDeclaration,
  defaults: UniqueConstraintDefaults,
): Readonly<Record<string, unknown>> {
  const { name: _name, ...shape } = withUniqueConstraintDefaults(
    constraint,
    defaults,
  );
  return shape;
}

/** All resulting declarations, followed by the declarations lost in this change. */
export function uniqueConstraintTransitions<
  C extends UniqueConstraintDeclaration,
>(
  existing: readonly C[],
  next: readonly C[],
  defaults: UniqueConstraintDefaults,
): readonly Readonly<{
  constraint: C;
  change: UniqueConstraintEnforcementChange | undefined;
}>[] {
  const before = new Map(
    existing.map((constraint) => [constraint.name, constraint]),
  );
  const after = new Set(next.map((constraint) => constraint.name));
  return [
    ...next.map((constraint) => {
      const previous = before.get(constraint.name);
      const change =
        previous === undefined ? ("added" as const)
        : (
          canonicalEqual(
            enforcedShape(previous, defaults),
            enforcedShape(constraint, defaults),
          )
        ) ?
          undefined
        : ("reshaped" as const);
      return { constraint, change };
    }),
    ...existing
      .filter((constraint) => !after.has(constraint.name))
      .map((constraint) => ({ constraint, change: "removed" as const })),
  ];
}
