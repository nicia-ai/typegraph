/**
 * The identity SEPARATION VETO.
 *
 * A `store.identity.assertDifferent(a, b)` is an integrity fact, not a recall
 * heuristic, so the veto is ON for every identity-enabled merge. Without it a
 * candidate match between two entities the ledger holds apart survives planning
 * and dies in the commit on the separation relation's ordered-pair CHECK — a
 * constraint violation at the wrong phase, naming table columns rather than the
 * two entities and the assertions that separated them.
 *
 * The facts are captured ONCE, before planning, from the merge target's own
 * identity context together with the identity assertions the merged branches
 * carry — a staged `same` joins classes, a staged `different` separates them —
 * and consumed by three application points that all read this single fact
 * set:
 *
 *   1. the candidate-edge veto, which DROPS a scored edge (recall the ledger
 *      forbids) and reports it as a typed `separation` conflict;
 *   2. the surviving-edge refusal, which fails the plan on a DEFINITIONAL edge
 *      that outlived the base and diameter guards; and
 *   3. the post-cluster assertion, which catches a TRANSITIVE fusion — `a`–`b`
 *      and `b`–`c` each clearing the threshold while `a` and `c` are held
 *      apart, so no single candidate edge is separated yet the cluster fuses
 *      all three.
 *
 * Points 2 and 3 run AFTER the guards on purpose. A forced base match whose
 * component the base guard severs never fuses anything, so refusing it up
 * front would fail a merge that is harmless; only an edge (or a cluster) that
 * survives the guards can actually collapse two separated classes.
 *
 * Capturing once is what lets the later points stay synchronous inside plan
 * construction, and what makes it structurally impossible for them to
 * disagree.
 *
 * ONE OWNER. The class-lifted `different` decision is `bulkIsSeparated`
 * (`src/identity/separation.ts`) — this module resolves each participant to its
 * current identity class and asks that one predicate, never its own SQL and
 * never a re-derivation of what "class-lifted difference" means.
 */
import { identityReferenceKey } from "../identity/reference";
import { isCurrentIdentityAssertion } from "../identity/validity-window";
import { withRootRead } from "../store/statements";
import { groupBy } from "../utils/array";
import { requireDefined } from "../utils/presence";
import { entityRef } from "./evidence";
import type { MergeKey } from "./node-key";
import { mergeKeyOf } from "./node-key";
import type {
  GraphDef,
  IdentityTransferAssertion,
  PlainNodeRef,
  Store,
} from "./typegraph-internal";
import {
  bulkIsSeparated,
  compareCodePoints,
  currentClassKey,
  loadCurrentStructuralClasses,
  loadSpanningDifferentAssertion,
  separationClassPairKey,
  separationFactsEmpty,
  storeRuntime,
} from "./typegraph-internal";
import { UnionFind } from "./union-find";

/**
 * The separation facts one merge plan is judged against: each candidate
 * participant's identity CLASS key once the merge lands, and the ordered
 * class-key pairs held as `different`.
 *
 * Evidence bound to the resource that earned it: the classes come from the
 * merge target's own identity context, the separations from that context's
 * ledger and from the assertions this plan itself is about to land, all read
 * before planning and consumed only by that plan.
 */
export type IdentitySeparationFacts = Readonly<{
  /**
   * Class key per candidate participant: its class in the target's current
   * closure, joined with every class a staged `same` assertion connects it to.
   */
  classKeyOf: ReadonlyMap<MergeKey, string>;
  /**
   * NUL-joined, code-point-ordered class-key pairs held apart, by the target's
   * relation or by a current `different` assertion a merged branch carries.
   */
  separatedClassPairs: ReadonlySet<string>;
  /**
   * For each separated pair, the `different` assertion held across it — the
   * target ledger's where it has one, a merged branch's otherwise — the
   * WITNESS a refusal names, so a caller reads WHICH assertion forbade
   * the match rather than only that something did. Resolved eagerly, but only
   * for the pairs the probe actually reported separated: a separation among
   * fusion candidates is an exceptional state, never the steady one.
   */
  separatingAssertionIdOf: ReadonlyMap<string, string>;
}>;

/** The empty facts an identity-disabled graph is judged against: nothing is separated. */
export const NO_IDENTITY_SEPARATION_FACTS: IdentitySeparationFacts = {
  classKeyOf: new Map(),
  separatedClassPairs: new Set(),
  separatingAssertionIdOf: new Map(),
};

/**
 * Every distinct unordered pair of participants that could FUSE, grouped so the
 * probe stays bounded by what the plan can actually merge.
 *
 * A merge only ever fuses within a connected component of the candidate-edge
 * graph, and the base/diameter guards only SPLIT components further — so the
 * within-group pairs are a superset of every pair the plan can put in one
 * cluster, and a strict subset of the quadratic all-participants enumeration.
 */
function fusionPairs(
  groups: readonly (readonly MergeKey[])[],
  classKeyOf: ReadonlyMap<MergeKey, string>,
): readonly Readonly<{ first: string; second: string }>[] {
  const seen = new Set<string>();
  const pairs: Readonly<{ first: string; second: string }>[] = [];
  for (const group of groups) {
    for (const [index, left] of group.entries()) {
      for (const right of group.slice(index + 1)) {
        const first = classKeyOf.get(left);
        const second = classKeyOf.get(right);
        if (first === undefined || second === undefined) continue;
        if (first === second) continue;
        const key = separationClassPairKey(first, second);
        if (seen.has(key)) continue;
        seen.add(key);
        pairs.push({ first, second });
      }
    }
  }
  return pairs;
}

/**
 * Resolves every candidate participant to the identity class it holds once the
 * merge lands, and decides which of the pairs the plan could fuse are held
 * apart: by the target's ledger ({@link bulkIsSeparated}), or by a `different`
 * assertion among `stagedAssertions`.
 *
 * `groups` are the participant sets a fusion could occur WITHIN — the connected
 * components of the candidate-edge graph. Passing the flat participant list as
 * one group is correct but quadratic; passing the components keeps the probe
 * proportional to what the plan can actually merge.
 *
 * `stagedAssertions` are the assertions the merged branches add. Only the ones
 * that hold NOW ({@link isCurrentIdentityAssertion}) bind the merge, exactly as
 * only the target ledger's current rows do — an assertion a branch retracted,
 * or ended by deleting an endpoint, is history the merge carries, not a fact
 * that forbids a match. A current assertion binds as firmly as the target's
 * own ledger:
 *
 *  - a `same` joins its endpoints' target classes, so a participant a branch
 *    asserts into a class answers for every separation that class carries — a
 *    node the target does not hold being its own class;
 *  - a `different` separates the resulting classes of its two endpoints.
 *
 * @throws {ConfigurationError} `IDENTITY_STORAGE_MISSING` when the separation
 * relation this graph's veto reads has never been provisioned or filled —
 * `bulkIsSeparated`'s refusal, surfaced here rather than answered "not
 * separated".
 */
export async function captureIdentitySeparationFacts<G extends GraphDef>(
  target: Store<G>,
  groups: readonly (readonly MergeKey[])[],
  stagedAssertions: readonly IdentityTransferAssertion[],
): Promise<IdentitySeparationFacts> {
  const participants = [...new Set(groups.flat())];
  if (participants.length === 0) return NO_IDENTITY_SEPARATION_FACTS;
  const currentStaged = stagedAssertions.filter((assertion) =>
    isCurrentIdentityAssertion(assertion),
  );
  const stagedDifferent = currentStaged.filter(
    (assertion) => assertion.relation === "different",
  );
  const stagedSame = currentStaged.filter(
    (assertion) => assertion.relation === "same",
  );
  const ctx = storeRuntime(target).identityContext();
  // The Store's identity context is built on its root backend.
  return withRootRead(target, async (operation) => {
    // A graph holding no `different` assertion can separate nothing, so the whole
    // capture — the class resolution AND the within-component pair enumeration,
    // which is quadratic in component size — is skipped for one existence probe.
    // That is the STEADY state of every graph that uses only `assertSame`, and
    // the state where the veto's cost would otherwise be pure waste.
    //
    // The probe is the ledger's answer NOW (`separationFactsEmpty`), paid on
    // every plan. A fact an earlier call on this Store handle settled cannot
    // stand in for it: a `different` asserted since — by this handle or any
    // other — is exactly what the veto exists to honor.
    //
    // Consequence, deliberately: a legacy store whose separation relation was
    // never provisioned is not refused when it holds no `different` assertion
    // either. Refusing there would be a false alarm — there is nothing for the
    // veto to read, and the identity module already treats "no live `different`
    // assertion" as proof that an empty relation is correct. A store that does
    // hold one still reaches the refusal below.
    const ledgerSeparatesNothing = await separationFactsEmpty(
      operation,
      ctx.schema,
      ctx.graphId,
      ctx.registry,
    );
    if (ledgerSeparatesNothing && stagedDifferent.length === 0) {
      return NO_IDENTITY_SEPARATION_FACTS;
    }
    const stagedEndpoints = [...stagedDifferent, ...stagedSame].flatMap(
      (assertion) => [mergeKeyOf(assertion.a), mergeKeyOf(assertion.b)],
    );
    const resolved = [...new Set([...participants, ...stagedEndpoints])];
    const resolvedEntries = resolved.map((key) => ({
      key,
      ref: entityRef(key),
    }));
    const targetClasses = await loadCurrentStructuralClasses(
      operation,
      ctx.schema,
      ctx.graphId,
      resolvedEntries.map(({ ref }) => ref),
    );
    const targetClassKeyOf = new Map<MergeKey, string>();
    const membersByTargetClassKey = new Map<string, readonly PlainNodeRef[]>();
    for (const { key, ref } of resolvedEntries) {
      // `loadCurrentStructuralClasses` keys on the identity module's OWN
      // reference key — reached here rather than re-spelled — and coalesces an
      // unclosed node onto itself, so a node belonging to no class is still
      // answered, as its own singleton class.
      const members = targetClasses.get(identityReferenceKey(ref)) ?? [ref];
      const classKey = currentClassKey(members);
      targetClassKeyOf.set(key, classKey);
      membersByTargetClassKey.set(classKey, members);
    }
    const mergedClasses = new UnionFind<string>(compareCodePoints);
    for (const classKey of membersByTargetClassKey.keys()) {
      mergedClasses.add(classKey);
    }
    for (const assertion of stagedSame) {
      mergedClasses.union(
        requireDefined(targetClassKeyOf.get(mergeKeyOf(assertion.a))),
        requireDefined(targetClassKeyOf.get(mergeKeyOf(assertion.b))),
      );
    }
    const classKeyOf = new Map<MergeKey, string>();
    for (const [key, targetClassKey] of targetClassKeyOf) {
      classKeyOf.set(key, mergedClasses.find(targetClassKey));
    }
    const targetClassKeysByClassKey = groupBy(
      membersByTargetClassKey.keys(),
      (targetClassKey) => mergedClasses.find(targetClassKey),
    );

    const separatedClassPairs = new Set<string>();
    const separatingAssertionIdOf = new Map<string, string>();
    const pairs = ledgerSeparatesNothing ? [] : fusionPairs(groups, classKeyOf);
    // The ledger holds TARGET classes apart. A resulting class a staged `same`
    // joined is separated from another when any target class inside the one is
    // separated from any target class inside the other.
    const targetPairs = pairs.flatMap((pair) =>
      (targetClassKeysByClassKey.get(pair.first) ?? []).flatMap((first) =>
        (targetClassKeysByClassKey.get(pair.second) ?? []).map((second) => ({
          pairKey: separationClassPairKey(pair.first, pair.second),
          first,
          second,
        })),
      ),
    );
    if (targetPairs.length > 0) {
      const verdicts = await bulkIsSeparated(
        operation,
        ctx.schema,
        ctx.graphId,
        targetPairs.map(({ first, second }) => ({ first, second })),
        ctx.registry,
      );
      for (const [index, targetPair] of targetPairs.entries()) {
        if (verdicts[index] !== true) continue;
        if (separatedClassPairs.has(targetPair.pairKey)) continue;
        separatedClassPairs.add(targetPair.pairKey);
        const witness = await loadSpanningDifferentAssertion(
          operation,
          ctx.schema,
          ctx.graphId,
          membersByTargetClassKey.get(targetPair.first) ?? [],
          membersByTargetClassKey.get(targetPair.second) ?? [],
        );
        if (witness !== undefined) {
          separatingAssertionIdOf.set(targetPair.pairKey, witness.id);
        }
      }
    }
    for (const assertion of stagedDifferent) {
      const first = requireDefined(classKeyOf.get(mergeKeyOf(assertion.a)));
      const second = requireDefined(classKeyOf.get(mergeKeyOf(assertion.b)));
      // An assertion inside one class is a contradiction, not a separation; the
      // plan's identity reconciliation owns that refusal.
      if (first === second) continue;
      const pairKey = separationClassPairKey(first, second);
      separatedClassPairs.add(pairKey);
      if (!separatingAssertionIdOf.has(pairKey)) {
        separatingAssertionIdOf.set(pairKey, assertion.id);
      }
    }
    return { classKeyOf, separatedClassPairs, separatingAssertionIdOf };
  });
}

/** The class-pair key for two participants, or undefined when either is unresolved or both share a class. */
function separatedPairKey(
  facts: IdentitySeparationFacts,
  a: MergeKey,
  b: MergeKey,
): string | undefined {
  const first = facts.classKeyOf.get(a);
  const second = facts.classKeyOf.get(b);
  if (first === undefined || second === undefined || first === second) {
    return undefined;
  }
  return separationClassPairKey(first, second);
}

/**
 * The `different` assertion ids a refusal should name for this pair — empty
 * when the relation reported a separation the ledger's witness could not be
 * resolved for (a mismatch the identity module's own rebuild guard owns).
 */
export function separatingAssertionIds(
  facts: IdentitySeparationFacts,
  a: MergeKey,
  b: MergeKey,
): readonly string[] {
  const key = separatedPairKey(facts, a, b);
  const witness =
    key === undefined ? undefined : facts.separatingAssertionIdOf.get(key);
  return witness === undefined ? [] : [witness];
}

/**
 * Whether the ledger holds these two candidate participants' identity classes
 * apart. A pure lookup into facts already captured — never a read — so a plan
 * builder can ask it synchronously.
 */
export function isSeparatedPair(
  facts: IdentitySeparationFacts,
  a: MergeKey,
  b: MergeKey,
): boolean {
  const key = separatedPairKey(facts, a, b);
  return key !== undefined && facts.separatedClassPairs.has(key);
}
