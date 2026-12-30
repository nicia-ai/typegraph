/**
 * The sole classifier for managed writes that may omit an explicit transaction.
 *
 * A qualifying operation has exactly one stateful SQL statement. Its schema
 * fence, and (for edges) endpoint verdict, live inside that statement. Every
 * other managed-write shape retains `runInWriteTransaction`: an option here is
 * either applied by that one statement or this classifier refuses the path.
 */
import { type z } from "zod";

import { isBundledRootAutocommitEligible } from "../../backend/capabilities/autocommit-single-statement";
import { supportsNodeInsertProjectionRequirements } from "../../backend/capabilities/node-insert-projections";
import { isSchemaFencedInsertEligible } from "../../backend/capabilities/schema-fenced-insert";
import { schemaHasEmbeddingFields } from "../embedding-sync";
import { getSearchableFields } from "../fulltext-sync";
import type { StatementBackend } from "../operation-scope";
import {
  type RecordedAutocommit,
  recordedAutocommitOf,
} from "../recorded-capture/autocommit";

/** Internal signal that a zero-row autocommit attempt needs transactional recovery. */
export class AutocommitWriteRequiresTransaction extends Error {
  constructor() {
    super("The managed autocommit attempt requires transactional recovery.");
    this.name = "AutocommitWriteRequiresTransaction";
  }
}

export type NodeAutocommitSingleStatementCandidate = Readonly<{
  backend: StatementBackend;
  schemaVersion: number | undefined;
  historyEnabled: boolean;
  revisionTrackingEnabled: boolean;
  identityEnabled: boolean;
  idGenerated: boolean;
  kindRegistered: boolean;
  uniqueConstraintCount: number;
  /**
   * Whether every constraint of the kind claims and probes the kind's own axis
   * only, so its claim row alone decides it.
   */
  uniqueClaimsAreLocal: boolean;
  disjointKindCount: number;
  schema: z.ZodType;
}>;

export type EdgeAutocommitSingleStatementCandidate = Readonly<{
  backend: StatementBackend;
  schemaVersion: number | undefined;
  historyEnabled: boolean;
  revisionTrackingEnabled: boolean;
  kindRegistered: boolean;
  convergesDynamically: boolean;
  /**
   * Whether the edge kind declares any cardinality axis, source or target, or
   * `acyclic: true` — the same {@link edgeWriteNeedsConstraintFence} fold the
   * write path itself consults. No native single-statement program applies
   * either check, so a constrained edge declines both fused paths below and
   * re-enters the portable route, which probes and refuses.
   */
  constrained: boolean;
}>;

export type AutocommitSingleStatementCandidate =
  | Readonly<{
      kind: "node";
      candidate: NodeAutocommitSingleStatementCandidate;
    }>
  | Readonly<{
      kind: "edge";
      candidate: EdgeAutocommitSingleStatementCandidate;
    }>;

/**
 * Whether the selected execution boundary can safely carry a schema fence in
 * the write statement. A root backend without interactive transactions may
 * use this only when its bundled-factory provenance proves the whole path is
 * the known one-statement implementation and this operation allows direct
 * root autocommit; derived wrappers intentionally do not inherit that proof.
 */
function canUseSchemaFenceAtExecutionBoundary(
  backend: StatementBackend,
  rootAutocommitAllowed: boolean,
): boolean {
  if (backend.capabilities.execution.interactiveTransactions) return true;
  if (backend.commands.session === "transaction") return true;
  return rootAutocommitAllowed && isBundledRootAutocommitEligible(backend);
}

/**
 * The operation-independent proof that the schema fence may be carried by
 * the first INSERT. SQL statement atomicity is the relevant guarantee here;
 * `capabilities.execution.interactiveTransactions` describes interactive transaction support and
 * is one valid boundary, but is not required for a proven bundled-root write.
 */
export function canFuseSchemaFenceInFirstWrite(
  input: AutocommitSingleStatementCandidate,
): boolean {
  switch (input.kind) {
    case "node": {
      const candidate = input.candidate;
      return (
        candidate.schemaVersion !== undefined &&
        canUseSchemaFenceAtExecutionBoundary(
          candidate.backend,
          // The id-generation gate on root autocommit exists for an
          // INTERACTIVE root's durability (a caller-supplied id retried
          // after an ambiguous failure could duplicate-conflict); an atomic
          // batch program commits its one fused statement as a unit
          // regardless of which id it carries, so a batch-tier target
          // clears this gate for a supplied id too.
          candidate.idGenerated ||
            candidate.backend.capabilities.execution.unitOfWork === "batch",
        ) &&
        isSchemaFencedInsertEligible(candidate.backend) &&
        !candidate.historyEnabled &&
        !candidate.revisionTrackingEnabled &&
        (!candidate.identityEnabled || candidate.idGenerated) &&
        candidate.kindRegistered &&
        candidate.uniqueConstraintCount === 0 &&
        candidate.disjointKindCount === 0 &&
        (candidate.idGenerated ?
          candidate.backend.insertNodeWithSchemaFence !== undefined
        : candidate.backend.insertNodeIfAbsentWithSchemaFence !== undefined)
      );
    }

    case "edge": {
      const candidate = input.candidate;
      return (
        candidate.schemaVersion !== undefined &&
        canUseSchemaFenceAtExecutionBoundary(candidate.backend, true) &&
        isSchemaFencedInsertEligible(candidate.backend) &&
        !candidate.historyEnabled &&
        !candidate.revisionTrackingEnabled &&
        candidate.kindRegistered &&
        !candidate.convergesDynamically &&
        !candidate.constrained
      );
    }
  }
}

/** Whether nodes of the kind have search or embedding rows beside their own. */
function ownsProjections({
  schema,
}: Pick<NodeAutocommitSingleStatementCandidate, "schema">): boolean {
  return (
    schemaHasEmbeddingFields(schema) || getSearchableFields(schema).length > 0
  );
}

/** Whether the backend can write those rows from the one it wrote. */
function canProjectWrittenNode({
  backend,
  schema,
}: Pick<
  NodeAutocommitSingleStatementCandidate,
  "backend" | "schema"
>): boolean {
  return supportsNodeInsertProjectionRequirements(backend, {
    embedding: schemaHasEmbeddingFields(schema),
    fulltext: getSearchableFields(schema).length > 0,
  });
}

/** One constraint, which its own claim row decides without another read. */
function hasOneLocalUniqueConstraint(
  candidate: NodeAutocommitSingleStatementCandidate,
): boolean {
  return (
    candidate.uniqueConstraintCount === 1 && candidate.uniqueClaimsAreLocal
  );
}

/**
 * Whether the one autocommit INSERT can also take the kind's uniqueness claim:
 * one constraint, decided by its own claim row, on a node with no projection
 * beside it. The claim is taken before the row, so a refused claim leaves
 * nothing written and needs no transaction to undo. The backend's own
 * `rephaseNonTransactionalNodeClaimPlan` holds each plan to the same shape.
 */
function claimsInAutocommitInsert(
  candidate: NodeAutocommitSingleStatementCandidate,
): boolean {
  return (
    hasOneLocalUniqueConstraint(candidate) &&
    candidate.backend.capabilities.atomicNodeInsertClaims === true &&
    !ownsProjections(candidate)
  );
}

/**
 * How a history store's create commits its row and its history in the one
 * statement of `recorded-capture/autocommit`, when it can: over a capture
 * backend with an autocommit path, which only a bundled root has, and with
 * nothing to write beside it but one uniqueness claim and the search and
 * embedding rows of its kind. The id may be the caller's own, unless the kind
 * has such rows: an id that was used before can have left one behind, which the
 * statement does not look for. The statement declines an id that is taken, one
 * whose earlier row left an interval open, and a key another node holds. A
 * caller that lost the reply cannot tell whether the create was committed, as it
 * cannot when it loses the reply to a `COMMIT`.
 */
export function recordedAutocommitForNodeCreate(
  candidate: NodeAutocommitSingleStatementCandidate,
): RecordedAutocommit | undefined {
  if (!candidate.historyEnabled) return undefined;
  const autocommit = recordedAutocommitOf(candidate.backend);
  if (autocommit === undefined) return undefined;
  const isOneStatement =
    candidate.schemaVersion !== undefined &&
    candidate.kindRegistered &&
    !candidate.identityEnabled &&
    (candidate.uniqueConstraintCount === 0 ||
      hasOneLocalUniqueConstraint(candidate)) &&
    candidate.disjointKindCount === 0 &&
    (!ownsProjections(candidate) || candidate.idGenerated) &&
    canProjectWrittenNode(candidate);
  return isOneStatement ? autocommit : undefined;
}

/**
 * {@link recordedAutocommitForNodeCreate} for a batch, one candidate for each
 * kind in it. Its statement carries neither a uniqueness claim nor search and
 * embedding rows.
 */
export function recordedAutocommitForNodeBatchCreate(
  candidates: readonly NodeAutocommitSingleStatementCandidate[],
): RecordedAutocommit | undefined {
  let autocommit: RecordedAutocommit | undefined;
  for (const candidate of candidates) {
    if (candidate.uniqueConstraintCount > 0 || ownsProjections(candidate))
      return undefined;
    autocommit = recordedAutocommitForNodeCreate(candidate);
    if (autocommit === undefined) return undefined;
  }
  return autocommit;
}

export type NodeUpdateAutocommitCandidate = Pick<
  NodeAutocommitSingleStatementCandidate,
  "backend" | "schemaVersion" | "historyEnabled" | "schema"
> &
  Readonly<{
    /** Whether the update replaces props alone, on a live row. */
    replacesPropsOnly: boolean;
  }>;

/**
 * How a history store's node update may commit its row and its history in one
 * statement, after a read outside any transaction. Whether it does depends on
 * the row it reads: the write session declines a change that moves a uniqueness
 * claim or removes an embedding, and the statement one whose row is no longer
 * the one that was read. A moved validity window needs the reads and refusals
 * of the transactional path.
 */
export function recordedAutocommitForNodeUpdate(
  candidate: NodeUpdateAutocommitCandidate,
): RecordedAutocommit | undefined {
  if (!candidate.historyEnabled) return undefined;
  const autocommit = recordedAutocommitOf(candidate.backend);
  if (autocommit === undefined) return undefined;
  const mayBeOneStatement =
    candidate.schemaVersion !== undefined &&
    candidate.replacesPropsOnly &&
    canProjectWrittenNode(candidate);
  return mayBeOneStatement ? autocommit : undefined;
}

/**
 * {@link recordedAutocommitForNodeCreate} for an edge, whose statement locks its
 * endpoints and declines when one is not live. An edge with a cardinality, an
 * acyclic kind or a match key needs reads and rows it does not carry.
 */
export function recordedAutocommitForEdgeCreate(
  candidate: EdgeAutocommitSingleStatementCandidate,
): RecordedAutocommit | undefined {
  const isOneStatement =
    candidate.historyEnabled &&
    candidate.schemaVersion !== undefined &&
    candidate.kindRegistered &&
    !candidate.convergesDynamically &&
    !candidate.constrained;
  return isOneStatement ? recordedAutocommitOf(candidate.backend) : undefined;
}

/**
 * {@link recordedAutocommitForNodeUpdate} for an edge. New props change neither
 * its endpoints nor its window, so its cardinality and its place in an acyclic
 * kind stand. A composition edge needs the reads its window rule holds a lock
 * for.
 */
export function recordedAutocommitForEdgeUpdate(
  candidate: Pick<
    NodeUpdateAutocommitCandidate,
    "backend" | "schemaVersion" | "historyEnabled" | "replacesPropsOnly"
  > &
    Readonly<{ composition: boolean }>,
): RecordedAutocommit | undefined {
  const mayBeOneStatement =
    candidate.historyEnabled &&
    candidate.schemaVersion !== undefined &&
    candidate.replacesPropsOnly &&
    !candidate.composition;
  return mayBeOneStatement ?
      recordedAutocommitOf(candidate.backend)
    : undefined;
}

/**
 * {@link recordedAutocommitForNodeUpdate} for the soft delete of an edge, which
 * keeps its cardinality claims. `detaches` says that it can separate a required
 * part from its whole, which only a transaction may decide.
 */
export function recordedAutocommitForEdgeDelete(
  candidate: Pick<
    NodeUpdateAutocommitCandidate,
    "backend" | "schemaVersion" | "historyEnabled"
  > &
    Readonly<{ detaches: boolean }>,
): RecordedAutocommit | undefined {
  const mayBeOneStatement =
    candidate.historyEnabled &&
    candidate.schemaVersion !== undefined &&
    !candidate.detaches;
  return mayBeOneStatement ?
      recordedAutocommitOf(candidate.backend)
    : undefined;
}

/**
 * Returns true only for a bundled root's fully fused, one-statement write.
 *
 * This deliberately does not infer an opt-in from capability names or from a
 * custom backend implementing the fused members: a custom proxy can introduce
 * arbitrary work around a member call. The private root provenance is the
 * contract that makes direct autocommit safe.
 *
 * `runAutocommitSingleStatementWritePlan`, the one caller, never passes a
 * `schemaFenceInFirstWrite` option through to its row-work — it trusts this
 * classifier's name literally: the one statement row-work emits IS the
 * schema fence. That is true only when `isSchemaFencedInsertEligible` also
 * holds for `candidate.backend`, the same gate `canFuseSchemaFenceInFirstWrite`
 * reads for the transactional fused write. Without it, a `mechanism: "row"`
 * bundled root would take this shortcut anyway (nothing else here reads
 * `writeFence` mechanism), row-work would fall through to its ordinary,
 * unfenced INSERT (the fused member's in-statement lock clause is empty
 * under `row`, and this path never calls `lockSchemaVersionForStoreWrite`
 * either), and the write would complete with no schema-version check at all.
 */
export function isAutocommitSingleStatementWrite(
  input: AutocommitSingleStatementCandidate,
): boolean {
  switch (input.kind) {
    case "node": {
      const candidate = input.candidate;
      return (
        candidate.schemaVersion !== undefined &&
        isBundledRootAutocommitEligible(candidate.backend) &&
        isSchemaFencedInsertEligible(candidate.backend) &&
        !candidate.historyEnabled &&
        !candidate.revisionTrackingEnabled &&
        !candidate.identityEnabled &&
        // Unlike `canFuseSchemaFenceInFirstWrite`'s root-autocommit test,
        // this `idGenerated` stays strict for every target, batch-tier
        // included: the eligibility check below proves only
        // `insertNodeWithSchemaFence` (the fresh-id INSERT, no duplicate
        // check), never `insertNodeIfAbsentWithSchemaFence`. A supplied id
        // needs the if-absent statement's duplicate handling regardless of
        // unitOfWork, so it takes `runHookedWritePlan`'s route instead,
        // where `canFuseSchemaFenceInFirstWrite` already selects the
        // correct statement per id.
        candidate.idGenerated &&
        candidate.kindRegistered &&
        candidate.disjointKindCount === 0 &&
        (candidate.uniqueConstraintCount === 0 ||
          claimsInAutocommitInsert(candidate)) &&
        (ownsProjections(candidate) ?
          canProjectWrittenNode(candidate)
        : candidate.backend.insertNodeWithSchemaFence !== undefined)
      );
    }

    case "edge": {
      const candidate = input.candidate;
      return (
        candidate.schemaVersion !== undefined &&
        isBundledRootAutocommitEligible(candidate.backend) &&
        isSchemaFencedInsertEligible(candidate.backend) &&
        !candidate.historyEnabled &&
        !candidate.revisionTrackingEnabled &&
        candidate.kindRegistered &&
        !candidate.convergesDynamically &&
        !candidate.constrained
      );
    }
  }
}
