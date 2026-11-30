/**
 * The repair beside the uniqueness claim audit: performs the claim writes the
 * audit's plan proves safe, and touches nothing else.
 *
 * It writes only uniqueness claim rows, through the backend's own claim
 * members (`insertUnique`, `deleteUnique`), each addressed to one exact row.
 * No node row, edge, history row, validity window or revision is written,
 * which is what separates it from the repairs a store write can perform (an
 * update off and back, a delete and revival), each of which rewrites the
 * holder.
 *
 * What it writes is exactly the plan's `repair` entries
 * (`./uniqueness-claim-audit.ts`): a dry run and an applying run report the
 * same plan for the same state, and an entry the plan reports blocked is
 * never attempted. A live holder's claims are never released: the repair
 * only adds the claim a create derives.
 *
 * Concurrency. The applying run is one write transaction that takes the
 * graph's write fence and the schema fence of the version it planned from,
 * re-reads the active schema, row-locks every node the plan's writes depend
 * on (`lockNodes`, the lock a node delete takes), and then audits again: a
 * state a concurrent write changed between the first audit and its locks
 * makes the two plans differ, and the run is refused with nothing written.
 * Each claim it takes is fenced by the claim relation's primary key, as a
 * create's is, so a concurrent create of the same value either is refused by
 * the repaired claim or, when it claimed the key first, refuses the repair
 * with `UniquenessError`, which rolls the whole run back.
 */
import { ConfigurationError } from "../../errors";
import { compareStrings } from "../../utils/compare";
import { type ClaimOwner } from "./axis";
import {
  constraintRefKey,
  judgeUniqueConstraints,
  type PlannedUniquenessClaimFinding,
  planUniquenessClaimRepair,
  type UnauditedUniqueConstraint,
  type UniqueConstraintJudgement,
  type UniqueConstraintRef,
  type UniquenessClaimAuditContext,
  type UniquenessClaimBlockReason,
  type UniquenessClaimDeclaration,
  type UniquenessClaimFinding,
  type UniquenessClaimPlan,
  type UniquenessClaimStaleFinding,
  type UniquenessClaimWrite,
  type UniquenessReleasedClaimTakeover,
  type UniquenessValueDuplicate,
  type UniquenessWriterAttestation,
} from "./uniqueness-claim-audit";
import { compareConstraintFenceViolations } from "./verify";

/** Options for `store.repairUniquenessClaims()`. */
export type UniquenessClaimRepairOptions = Readonly<{
  /**
   * `true` (the default) plans and writes nothing; `false` applies the plan.
   */
  dryRun?: boolean;
  /**
   * The constraints whose stored data the caller states THIS Store's
   * declarations wrote, each by the kind that declares it and its name. A
   * repair writes a claim for a constraint only when it is named here: every
   * claim the repair would write is derived from this Store's declaration
   * (its key, its `where` gate, its scope), and nothing persisted
   * establishes which declaration wrote the data. The persisted schema hash
   * records each field's type, not a check, an overwrite (`.trim()`,
   * `.toLowerCase()`), a transform or a default, so a declaration that
   * dropped or added one binds `active` over data another declaration
   * wrote. Without the statement, a constraint's otherwise repairable
   * findings are blocked `declarationUnattested` and the constraint is
   * listed in `attestationRequired` (a dry run reports each, with the
   * repair it proposes in `blocked`). With it, the repair writes for the
   * constraint and lists it in `attestedByOperator`: the claims rest on the
   * caller's statement, and a false one (the data was written by a
   * declaration that keys or gates it differently) makes the repair reserve
   * keys no create of that data owed. Name a constraint only after
   * confirming that the declaration now loaded is the one that wrote its
   * data; otherwise leave the dry-run finding unrepaired.
   *
   * A value that is not an array of `{ kind, constraintName }` string pairs
   * (`UNIQUENESS_CLAIM_REPAIR_ATTESTATION_MALFORMED`), an entry naming a
   * constraint the graph does not declare
   * (`UNIQUENESS_CLAIM_REPAIR_ATTESTATION_UNKNOWN`), or one the repair never
   * writes for (`UNIQUENESS_CLAIM_REPAIR_ATTESTATION_UNNEEDED`: the audit
   * does not judge it, because it is unaudited, the backend declares no
   * claim layout, or this Store is not bound to the persisted schema) is
   * refused with `ConfigurationError` before any write. A judged constraint
   * with nothing to repair on this run accepts the statement, which then
   * authorizes no write, so a run repeated after its repair is accepted.
   */
  attestDeclarationWrote?: readonly UniqueConstraintRef[];
}>;

/**
 * `attestDeclarationWrote` as given, refused unless it is absent or an array
 * of `{ kind, constraintName }` string pairs.
 *
 * @throws ConfigurationError `UNIQUENESS_CLAIM_REPAIR_ATTESTATION_MALFORMED`
 *   when the option has another shape.
 */
export function attestationOption(
  option: unknown,
): readonly UniqueConstraintRef[] {
  if (option === undefined) return [];
  const isRef = (entry: unknown): entry is UniqueConstraintRef =>
    typeof entry === "object" &&
    entry !== null &&
    typeof (entry as Record<string, unknown>)["kind"] === "string" &&
    typeof (entry as Record<string, unknown>)["constraintName"] === "string";
  // Spreading reads a sparse array's holes as `undefined`, which
  // `every()` would skip.
  if (
    !Array.isArray(option) ||
    ![...(option as readonly unknown[])].every((entry) => isRef(entry))
  ) {
    throw new ConfigurationError(
      "repairUniquenessClaims: `attestDeclarationWrote` must be an array of " +
        "{ kind, constraintName } pairs of strings. Nothing was read or " +
        "written.",
      {
        code: "UNIQUENESS_CLAIM_REPAIR_ATTESTATION_MALFORMED",
        option: "attestDeclarationWrote",
      },
    );
  }
  return option.map((entry: UniqueConstraintRef) => ({
    kind: entry.kind,
    constraintName: entry.constraintName,
  }));
}

/** A finding the repair leaves as it is, and why. */
export type UniquenessClaimBlockedFinding = UniquenessClaimFinding &
  Readonly<{ reason: UniquenessClaimBlockReason }>;

/** What `store.repairUniquenessClaims()` found and did. */
export type UniquenessClaimRepairResult = Readonly<{
  dryRun: boolean;
  /**
   * Whether the Store's declarations are the persisted active schema's. On
   * `mismatch` nothing is judged: every list is empty and an applying run
   * is refused.
   */
  declaration: UniquenessClaimDeclaration;
  /**
   * The stale and missing claims this run re-keyed, or, on a dry run, the
   * ones an applying run would re-key.
   */
  repaired: readonly UniquenessClaimFinding[];
  /**
   * Every value two or more live nodes store under one constraint. Resolve
   * each (for example by hard-deleting one of the holders) and run again.
   */
  duplicates: readonly UniquenessValueDuplicate[];
  /**
   * The stale and missing claims the run leaves as they are, each with its
   * reason (`duplicate`, `occupied`, `unproven`).
   */
  blocked: readonly UniquenessClaimBlockedFinding[];
  /**
   * Live claims whose holder row no longer exists. Reported and never
   * released: no lock excludes a create that reuses the holder's id while a
   * repair runs, and a release would drop that create's claim.
   */
  unowned: readonly UniquenessClaimStaleFinding[];
  /**
   * Constraints the audit does not judge, because one of their fields can key
   * a value two ways (an object, a union whose branches read it differently,
   * a record, a transform, a `.default()`, a check not proven to return its
   * value, …) or their kind's object schema carries such a check. Their
   * claims are neither reported nor repaired.
   */
  unaudited: readonly UnauditedUniqueConstraint[];
  /**
   * Every released claim a repaired live holder's claim replaces (on a dry
   * run, would replace). Each names the soft-deleted or former holder that
   * `getOrCreateByConstraint()` resurrected by that claim and no longer
   * does: a live holder of the value takes precedence over it.
   */
  releasedClaimsTakenOver: readonly UniquenessReleasedClaimTakeover[];
  /**
   * The constraints with an otherwise repairable finding whose claim would
   * be derived from this Store's declaration, which the caller did not name
   * in `attestDeclarationWrote`: nothing persisted establishes that this
   * declaration wrote their data. Each such finding is in `blocked` with
   * reason `declarationUnattested`; the repair writes nothing for it. Name a
   * constraint in `attestDeclarationWrote` once the declaration now loaded
   * is confirmed to be the one that wrote its data.
   */
  attestationRequired: readonly UniquenessWriterAttestation[];
  /**
   * The constraints this run repaired (on a dry run, would repair) only on
   * the caller's statement in `attestDeclarationWrote`: their claims are the
   * operator's responsibility, not the audit's proof.
   */
  attestedByOperator: readonly UniquenessWriterAttestation[];
  /**
   * Always `true`: the plan assumes no write to the graph runs while it is
   * made and applied. An applying run refuses a holder or claim a
   * concurrent write changed before its locks, but a write it cannot see
   * may still race it where writers do not serialize with it (see
   * `repairUniquenessClaims()`): stop the graph's writers when the result
   * must establish uniqueness.
   */
  assumedNoConcurrentWriters: true;
}>;

/** The members an applying run writes and locks through. */
type RepairTarget = UniquenessClaimAuditContext["backend"];

function sortedFindings<F extends UniquenessClaimFinding>(
  findings: readonly F[],
): readonly F[] {
  return findings.toSorted((left, right) =>
    compareConstraintFenceViolations(left, right),
  );
}

/** The plan's writes, in the order the plan lists them. */
function plannedWrites(
  plan: UniquenessClaimPlan,
): readonly UniquenessClaimWrite[] {
  return plan.findings.flatMap((entry) =>
    entry.outcome.kind === "repair" ? [entry.outcome.write] : [],
  );
}

function blockedFinding(
  entry: PlannedUniquenessClaimFinding,
): readonly UniquenessClaimBlockedFinding[] {
  return entry.outcome.kind === "blocked" ?
      [{ ...entry.finding, reason: entry.outcome.reason }]
    : [];
}

function resultOf(
  plan: UniquenessClaimPlan,
  declaration: UniquenessClaimDeclaration,
  dryRun: boolean,
): UniquenessClaimRepairResult {
  return {
    dryRun,
    declaration,
    repaired: sortedFindings(
      plan.findings.flatMap((entry) =>
        entry.outcome.kind === "repair" ? [entry.finding] : [],
      ),
    ),
    duplicates: plan.duplicates.toSorted((left, right) =>
      compareConstraintFenceViolations(left, right),
    ),
    blocked: sortedFindings(
      plan.findings.flatMap((entry) => blockedFinding(entry)),
    ),
    unowned: sortedFindings(plan.unowned),
    unaudited: plan.unaudited,
    releasedClaimsTakenOver: plan.releasedClaimsTakenOver,
    attestationRequired: plan.attestationRequired,
    attestedByOperator: plan.attestedByOperator,
    assumedNoConcurrentWriters: true,
  };
}

/**
 * Refuses a statement the repair cannot honor: one naming a constraint the
 * graph does not declare, or one the repair never writes for because the
 * audit does not judge it (an unaudited constraint, a backend declaring no
 * claim layout, a Store not bound to the persisted schema). Every judged
 * constraint's writes need the statement (`writerAttestationReason`), so a
 * statement naming one is applied to whatever the run writes for it.
 * Decided from the declarations alone, before any write, so a run repeated
 * with the same statement after its repair is accepted again.
 *
 * @throws ConfigurationError `UNIQUENESS_CLAIM_REPAIR_ATTESTATION_UNKNOWN`
 * @throws ConfigurationError `UNIQUENESS_CLAIM_REPAIR_ATTESTATION_UNNEEDED`
 */
function assertAttestationsHonored(
  ctx: UniquenessClaimAuditContext,
  judgement: UniqueConstraintJudgement,
): void {
  const declared = new Set(
    judgement.declared.map((ref) => constraintRefKey(ref)),
  );
  const judged =
    ctx.declaration.status === "mismatch" || ctx.tableNames === undefined ?
      new Set<string>()
    : new Set(
        [...judgement.judgedByKind].flatMap(([kind, constraints]) =>
          constraints.map((constraint) =>
            constraintRefKey({ kind, constraintName: constraint.name }),
          ),
        ),
      );
  for (const ref of ctx.writerEvidence.attested) {
    if (!declared.has(constraintRefKey(ref))) {
      throw new ConfigurationError(
        "repairUniquenessClaims: `attestDeclarationWrote` names a unique " +
          `constraint the graph does not declare (${ref.kind}.` +
          `${ref.constraintName}). Nothing was written.`,
        {
          code: "UNIQUENESS_CLAIM_REPAIR_ATTESTATION_UNKNOWN",
          graphId: ctx.graphId,
          kind: ref.kind,
          constraintName: ref.constraintName,
        },
      );
    }
    if (!judged.has(constraintRefKey(ref))) {
      throw new ConfigurationError(
        "repairUniquenessClaims: `attestDeclarationWrote` names a unique " +
          `constraint (${ref.kind}.${ref.constraintName}) the repair never ` +
          "writes for: the audit does not judge it (it is unaudited, the " +
          "backend declares no claim layout, or this Store is not bound to " +
          "the persisted schema). Nothing was written.",
        {
          code: "UNIQUENESS_CLAIM_REPAIR_ATTESTATION_UNNEEDED",
          graphId: ctx.graphId,
          kind: ref.kind,
          constraintName: ref.constraintName,
        },
        {
          suggestion:
            "Pass only judged constraints: those a dry run lists in " +
            "attestationRequired or attestedByOperator.",
        },
      );
    }
  }
}

/** Plans and writes nothing. */
export async function planUniquenessClaimRepairResult(
  ctx: UniquenessClaimAuditContext,
): Promise<UniquenessClaimRepairResult> {
  const judgement = judgeUniqueConstraints(ctx);
  assertAttestationsHonored(ctx, judgement);
  return resultOf(
    await planUniquenessClaimRepair(ctx, judgement),
    ctx.declaration,
    true,
  );
}

/** Locks every node the plan's writes depend on, kind by kind, in id order. */
async function lockOwners(
  target: RepairTarget,
  graphId: string,
  owners: readonly ClaimOwner[],
): Promise<void> {
  const idsByKind = new Map<string, Set<string>>();
  for (const owner of owners) {
    const ids = idsByKind.get(owner.concreteKind) ?? new Set<string>();
    ids.add(owner.nodeId);
    idsByKind.set(owner.concreteKind, ids);
  }
  const kinds = [...idsByKind.keys()].toSorted((left, right) =>
    compareStrings(left, right),
  );
  for (const kind of kinds) {
    const ids = [...(idsByKind.get(kind) ?? [])].toSorted((left, right) =>
      compareStrings(left, right),
    );
    await target.lockNodes(graphId, kind, ids, "delete");
  }
}

/** Performs the plan's writes: every release first, then every claim. */
async function applyWrites(
  target: RepairTarget,
  graphId: string,
  writes: readonly UniquenessClaimWrite[],
): Promise<void> {
  const rowOf = (write: UniquenessClaimWrite) => ({
    graphId,
    nodeKind: write.axis,
    constraintName: write.constraintName,
    key: write.key,
    nodeId: write.owner.nodeId,
    concreteKind: write.owner.concreteKind,
  });
  // Releases first: a soft-deleted holder's live claim can sit on the key a
  // live holder is owed.
  for (const write of writes) {
    if (write.op === "release") await target.deleteUnique(rowOf(write));
  }
  for (const write of writes) {
    if (write.op !== "take") continue;
    await target.insertUnique(rowOf(write));
    if (write.released) await target.deleteUnique(rowOf(write));
  }
}

/**
 * Refuses a repair whose declarations are not the persisted active schema's,
 * before anything is written.
 *
 * @throws ConfigurationError `UNIQUENESS_CLAIM_REPAIR_DECLARATION_MISMATCH`
 */
export function assertUniquenessClaimDeclaration(
  graphId: string,
  declaration: UniquenessClaimDeclaration,
): void {
  if (declaration.status !== "mismatch") return;
  throw declarationMismatchError(graphId, declaration.schemaVersion);
}

function declarationMismatchError(
  graphId: string,
  schemaVersion: number | undefined,
): ConfigurationError {
  return new ConfigurationError(
    "The uniqueness claim repair was refused: this Store's declarations are " +
      `not the persisted active schema's (version ${String(schemaVersion)}), ` +
      "so claims another declaration keyed would read as stale. Nothing was " +
      "written.",
    {
      code: "UNIQUENESS_CLAIM_REPAIR_DECLARATION_MISMATCH",
      graphId,
      schemaVersion,
    },
    {
      suggestion:
        "Run the repair through a Store from createStoreWithSchema() for the " +
        "current schema, or call refreshSchema() first.",
    },
  );
}

/**
 * Audits, locks the nodes the plan's writes depend on, audits again, and
 * performs the plan's writes when the two plans agree. Runs on the write
 * transaction's target. `activeVersion` is the active schema version the
 * target reads inside the transaction, which must still be the one the
 * declaration was judged against.
 *
 * @throws ConfigurationError `UNIQUENESS_CLAIM_REPAIR_DECLARATION_MISMATCH`
 *   when the declarations are not the persisted active schema's.
 * @throws ConfigurationError `UNIQUENESS_CLAIM_REPAIR_CONCURRENT_WRITE` when
 *   a write changed the audited state while the run took its locks.
 * @throws ConfigurationError `UNIQUENESS_CLAIM_REPAIR_ATTESTATION_UNKNOWN` /
 *   `UNIQUENESS_CLAIM_REPAIR_ATTESTATION_UNNEEDED` when `attestDeclarationWrote`
 *   names a constraint the graph does not declare, or one the audit does not
 *   judge.
 * @throws UniquenessError when a concurrent write holds a key the run claims.
 */
export async function applyUniquenessClaimRepair(
  ctx: UniquenessClaimAuditContext,
  activeVersion: number | undefined,
): Promise<UniquenessClaimRepairResult> {
  assertUniquenessClaimDeclaration(ctx.graphId, ctx.declaration);
  const plannedVersion =
    ctx.declaration.status === "active" ?
      ctx.declaration.schemaVersion
    : undefined;
  if (activeVersion !== plannedVersion) {
    throw declarationMismatchError(ctx.graphId, activeVersion);
  }
  // Judged once, for both plans.
  const judgement = judgeUniqueConstraints(ctx);
  assertAttestationsHonored(ctx, judgement);
  const first = await planUniquenessClaimRepair(ctx, judgement);
  await lockOwners(ctx.backend, ctx.graphId, first.lockOwners);
  const second = await planUniquenessClaimRepair(ctx, judgement);
  const planned = resultOf(first, ctx.declaration, false);
  const locked = resultOf(second, ctx.declaration, false);
  const unchanged =
    JSON.stringify([planned, first.lockOwners]) ===
    JSON.stringify([locked, second.lockOwners]);
  if (!unchanged) {
    throw new ConfigurationError(
      "The uniqueness claim repair was refused: a concurrent write changed " +
        "a holder or a claim it audited before it could lock them. Nothing " +
        "was written.",
      {
        code: "UNIQUENESS_CLAIM_REPAIR_CONCURRENT_WRITE",
        graphId: ctx.graphId,
      },
      {
        suggestion:
          "Run store.repairUniquenessClaims({ dryRun: false }) again, " +
          "ideally with writers to this graph stopped.",
      },
    );
  }
  await applyWrites(ctx.backend, ctx.graphId, plannedWrites(second));
  return locked;
}
