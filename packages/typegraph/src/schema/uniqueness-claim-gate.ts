/**
 * The schema transitions that would leave a uniqueness constraint unenforced
 * over rows that already exist, and the refusal a commit owes for them.
 *
 * A uniqueness constraint is enforced by claim rows: each node write reserves
 * `(axis, constraint, key)` and probes the axes its scope covers. A schema
 * commit rewrites no claim rows, so a changed declaration or hierarchy can strand rows or reservations:
 *
 * - A constraint that is added or reshaped has no claim row for any existing
 *   node, so pre-existing duplicates stay and a new node duplicating an old
 *   value is accepted. This holds for a kind the commit adds as well: rows a
 *   dropped kind left behind (`discardDroppedKindRows`) become live again under
 *   a re-added kind of the same name, with no claim.
 * - Removing a declaration can leave its old reservation blocking another kind.
 * - A `kindWithSubClasses` constraint writes at the code-point minimum of the
 *   kind's subclass component and probes that component. Claims of one kind
 *   can sit at any axis of any component it belonged to while populated: a
 *   merge moves where NEW claims are written without moving old ones. So a
 *   component that loses a member sorting before the kind — a removed
 *   `subClassOf` / `equivalentTo`, a removed kind — may leave claims at an axis
 *   the kind no longer probes, whichever member was the minimum when the
 *   previous schema was written. A lost member sorting after the kind cannot
 *   hold its claims: the kind is always in its own component, so every axis it
 *   was ever written at is at or before the kind.
 *
 * Such transitions are refused while
 * the kind holds rows. A kind with no rows has no claims to strand and is
 * unaffected.
 */
import { populatedSchemaKinds } from "../backend/schema-kind-emptiness";
import { type SchemaCommitPreflightBackend } from "../backend/types";
import {
  NODE_UNIQUE_CONSTRAINT_DEFAULTS,
  uniquenessScopeSpansSubclasses,
} from "../core/unique-constraint-options";
import { MigrationError } from "../errors";
import { type KindRegistry } from "../registry/kind-registry";
import {
  compareUniquenessAxisKinds,
  uniquenessClaimAxis,
} from "../store/claims/axis";
import type { OperationScoped } from "../store/operation-scope";
import { compareStrings } from "../utils/compare";
import { hasOwnKey } from "../utils/object";
import { type OntologySnapshot } from "./ontology-change";
import { type SchemaCommitTransition } from "./types";
import { type SerializedUniqueConstraint } from "./types";
import {
  type UniqueConstraintEnforcementChange,
  uniqueConstraintTransitions,
} from "./unique-constraint-change";

/**
 * One uniqueness constraint a schema transition can only publish while the
 * kind declaring it holds no rows.
 *
 * `axis` is the claim axis the proposed schema writes the constraint at, or its prior axis for a removal.
 * `lostKinds`, on a moved axis, are the members of the kind's subclass
 * component under the previous schema that sort before the kind and are no
 * longer in it: claims of existing rows may sit at any of their axes, which the
 * kind no longer probes.
 */
export type UniquenessClaimGate =
  | Readonly<{
      cause: "constraint-added" | "constraint-reshaped" | "constraint-removed";
      kind: string;
      constraintName: string;
      axis: string;
    }>
  | Readonly<{
      cause: "claim-axis-moved";
      kind: string;
      constraintName: string;
      axis: string;
      lostKinds: readonly string[];
    }>;

/** A declaration a node kind has after the change, or loses in the change. */
type DeclaredKindConstraint = Readonly<{
  kind: string;
  constraint: SerializedUniqueConstraint;
  change: UniqueConstraintEnforcementChange | undefined;
}>;

/**
 * Every declaration in either snapshot with its transition. A kind
 * that appears only in the new snapshot has no baseline declaration, so
 * each of its constraints reads as added: the kind may still own rows a
 * previous removal left in the table.
 */
export function declaredKindUniqueConstraints(
  before: OntologySnapshot,
  after: OntologySnapshot,
): readonly DeclaredKindConstraint[] {
  const kinds = new Set([
    ...Object.keys(after.nodes),
    ...Object.keys(before.nodes),
  ]);
  return [...kinds]
    .toSorted(compareStrings)
    .flatMap((kind) =>
      uniqueConstraintTransitions(
        hasOwnKey(before.nodes, kind) ?
          (before.nodes[kind]?.uniqueConstraints ?? [])
        : [],
        hasOwnKey(after.nodes, kind) ?
          (after.nodes[kind]?.uniqueConstraints ?? [])
        : [],
        NODE_UNIQUE_CONSTRAINT_DEFAULTS,
      ).map((entry) => ({ ...entry, kind })),
    );
}

/**
 * Whether a transition can gate anything at all, decided without building a
 * registry: a declaration changed, or the ontology changed under an
 * unchanged `kindWithSubClasses` constraint (the only scope whose axis the
 * ontology decides).
 */
export function mayGateUniquenessClaims(
  constraints: readonly DeclaredKindConstraint[],
  ontologyChanged: boolean,
): boolean {
  return constraints.some(
    ({ change, constraint }) =>
      change !== undefined ||
      (ontologyChanged && uniquenessScopeSpansSubclasses(constraint.scope)),
  );
}

/**
 * The gates a transition owes, in `(kind, constraint)` order.
 *
 * An unchanged constraint is gated exactly when the proposed component lost a
 * member that sorts before the kind. A claim sits at the code-point minimum of
 * the component it was written under, which contains the kind itself, so it
 * sits at the kind or at a member before it. A component that only GAINS
 * members, or loses only later ones, keeps every such axis inside it: a merge
 * moves where new claims are written without hiding the old ones. Once an
 * earlier member is lost, the axis of any earlier claim may be the lost one,
 * and the previous schema's own axis does not tell which — an earlier merge
 * leaves claims at more than one.
 */
export function uniquenessClaimGates(
  constraints: readonly DeclaredKindConstraint[],
  beforeRegistry: KindRegistry,
  afterRegistry: KindRegistry,
): readonly UniquenessClaimGate[] {
  return constraints.flatMap(
    ({ kind, constraint, change }): readonly UniquenessClaimGate[] => {
      const axis = uniquenessClaimAxis(
        kind,
        constraint.scope,
        change === "removed" ? beforeRegistry : afterRegistry,
      );
      const named = { kind, constraintName: constraint.name, axis };
      if (change !== undefined) {
        return [
          {
            ...named,
            cause:
              change === "added" ? "constraint-added"
              : change === "removed" ? "constraint-removed"
              : "constraint-reshaped",
          },
        ];
      }
      if (!uniquenessScopeSpansSubclasses(constraint.scope)) return [];
      const proposedComponent = afterRegistry.getSubClassComponent(kind);
      const lostKinds = beforeRegistry
        .getSubClassComponent(kind)
        .filter(
          (member) =>
            compareUniquenessAxisKinds(member, kind) < 0 &&
            !proposedComponent.includes(member),
        );
      if (lostKinds.length === 0) return [];
      return [{ ...named, cause: "claim-axis-moved", lostKinds }];
    },
  );
}

function describeGate(gate: UniquenessClaimGate): string {
  const subject = `"${gate.constraintName}" on "${gate.kind}"`;
  if (gate.cause === "claim-axis-moved") {
    return `${subject} (no longer shares a subclass component with ${gate.lostKinds.map((lost) => `"${lost}"`).join(", ")}; claim axis "${gate.axis}")`;
  }
  if (gate.cause === "constraint-removed")
    return `${subject} (removed, previous claim axis "${gate.axis}")`;
  return `${subject} (${gate.cause === "constraint-added" ? "added" : "reshaped"}, claim axis "${gate.axis}")`;
}

/**
 * Refuses when any gated kind holds rows. Asks the same question over the
 * same row population `Store.evolve` requires to be empty before it accepts a
 * unique constraint on a graph-extension kind, through the same probe.
 *
 * @throws MigrationError (`reason: "unique-constraint-requires-empty-kind"`)
 *   naming every gate whose kind is populated.
 */
export async function assertUniquenessClaimGatesOpen(
  target: OperationScoped<SchemaCommitPreflightBackend>,
  transition: SchemaCommitTransition,
  gates: readonly UniquenessClaimGate[],
): Promise<void> {
  const populatedProbes = await populatedSchemaKinds(
    target,
    transition.graphId,
    [...new Set(gates.map((gate) => gate.kind))].map(
      (kind) => ({ entity: "node", kind, rows: "nonDeleted" }) as const,
    ),
  );
  const populatedKinds = new Set(populatedProbes.map((probe) => probe.kind));
  const closed = gates.filter((gate) => populatedKinds.has(gate.kind));
  if (closed.length === 0) return;
  throw new MigrationError(
    `Schema change refused: uniqueness enforcement requires these kinds to be empty: ${[...populatedKinds].map((kind) => `"${kind}"`).join(", ")}. ` +
      `${closed.map((gate) => describeGate(gate)).join("; ")}. ` +
      "A schema commit does not rewrite uniqueness claims or release reservations owned by existing rows. " +
      "Declare the constraint, and the subclass hierarchy it spans, before the kind holds rows; " +
      "otherwise delete the kind's rows (for a re-added kind, run store.materializeRemovals() to reclaim rows its removal left), commit the schema, then write them again.",
    {
      graphId: transition.graphId,
      fromVersion: transition.fromVersion,
      toVersion: transition.toVersion,
      reason: "unique-constraint-requires-empty-kind",
      constraints: closed,
    },
  );
}
