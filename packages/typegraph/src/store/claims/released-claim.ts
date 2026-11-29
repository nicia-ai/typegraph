/**
 * THE decision whether a RELEASED uniqueness claim still names the node that
 * owns it.
 *
 * A released claim is a soft-deleted reservation, and a delete is not the
 * only thing that releases one: an update that changes the key releases the
 * old key while its owner lives on, and a tombstone can move off the key
 * before its delete. So a released row names its node only while that node,
 * live or deleted, still holds this key under its OWN declaration of the
 * constraint: one of that name whose current scope still reads the axis the
 * claim sits at. Any other released row (owner gone, owner on another key,
 * owner no longer claiming here) is inert.
 *
 * Two readers ask it: the find and get-or-create lookups, which revive or
 * return the node a released claim names (`claimedNodeRow` in
 * `../operations/node-operations.ts`), and the uniqueness claim audit, which
 * must know whether a released claim already answers a get-or-create of a
 * value before it gives a tombstone a claim of that value
 * (`./uniqueness-claim-audit.ts`). One owner, so the audit never repairs a
 * key the lookup would read differently.
 *
 * The node's key is derived from the value it stores, through its own kind's
 * schema by the key owner (`uniqueConstraintKey`), never a re-parse.
 */
import { uniqueConstraintKey } from "../../constraints";
import { type GraphDef } from "../../core/define-graph";
import { type UniqueConstraint } from "../../core/types";
import { type KindRegistry } from "../../registry/kind-registry";
import { hasOwnKey } from "../../utils/object";
import { uniquenessProbeKinds } from "./axis";

/** Where a claim sits: its axis, its constraint and its key. */
export type ReleasedClaimPosition = Readonly<{
  axis: string;
  constraintName: string;
  key: string;
}>;

/** The node that owns a claim, as its row stores it. */
export type ReleasedClaimHolder = Readonly<{
  kind: string;
  props: Record<string, unknown>;
}>;

/**
 * The constraint a claim's OWNER declares under `constraintName`, provided its
 * current scope still reads `axis` — or `undefined`, in which case the owner
 * holds nothing under that name there.
 *
 * Related kinds may each declare a constraint of the same name over different
 * fields, collations or predicates, and a scope can change after a claim was
 * written. Whether the owner still holds a key is a question about the
 * owner's declaration, never the requesting kind's.
 */
function ownerClaimConstraint(
  graph: GraphDef,
  registry: KindRegistry,
  ownerKind: string,
  constraintName: string,
  axis: string,
): UniqueConstraint | undefined {
  if (!hasOwnKey(graph.nodes, ownerKind)) return undefined;
  const constraint = graph.nodes[ownerKind]?.unique?.find(
    (candidate) => candidate.name === constraintName,
  );
  if (constraint === undefined) return undefined;
  const coveredAxes = uniquenessProbeKinds(
    ownerKind,
    constraint.scope,
    registry,
  );
  return coveredAxes.includes(axis) ? constraint : undefined;
}

/**
 * Whether a released claim at `claim` names `holder`, the node that owns it:
 * the holder declares the constraint at that axis and the value it stores
 * keys to the claim's key.
 */
export function releasedClaimNamesHolder(
  graph: GraphDef,
  registry: KindRegistry,
  claim: ReleasedClaimPosition,
  holder: ReleasedClaimHolder,
): boolean {
  const constraint = ownerClaimConstraint(
    graph,
    registry,
    holder.kind,
    claim.constraintName,
    claim.axis,
  );
  if (constraint === undefined) return false;
  const registration = graph.nodes[holder.kind];
  if (registration === undefined) return false;
  return (
    uniqueConstraintKey(constraint, registration.type.schema, holder.props) ===
    claim.key
  );
}
