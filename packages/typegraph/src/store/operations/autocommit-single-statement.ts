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
import {
  fenceTargetOf,
  hasStatement,
  operationFacts,
  type StatementSource,
} from "../../backend/statements";
import type { GraphBackend } from "../../backend/types";
import { schemaHasEmbeddingFields } from "../embedding-sync";
import { getSearchableFields } from "../fulltext-sync";

/** Internal signal that a zero-row autocommit attempt needs transactional recovery. */
export class AutocommitWriteRequiresTransaction extends Error {
  constructor() {
    super("The managed autocommit attempt requires transactional recovery.");
    this.name = "AutocommitWriteRequiresTransaction";
  }
}

export type NodeAutocommitSingleStatementCandidate = Readonly<{
  backend: StatementSource;
  schemaVersion: number | undefined;
  historyEnabled: boolean;
  revisionTrackingEnabled: boolean;
  identityEnabled: boolean;
  idGenerated: boolean;
  kindRegistered: boolean;
  uniqueConstraintCount: number;
  disjointKindCount: number;
  schema: z.ZodType;
}>;

export type EdgeAutocommitSingleStatementCandidate = Readonly<{
  backend: StatementSource;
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
 * The bundled root `source`'s statements reach, when that exact root may run
 * a managed write without an explicit transaction; otherwise `undefined`.
 * The one source-typed owner of that decision: the origin evidence is keyed
 * by the backend object, so it is read on `fenceTargetOf(source)` only.
 */
export function bundledRootAutocommitBackendOf(
  source: StatementSource,
): GraphBackend | undefined {
  const target = fenceTargetOf(source);
  return isBundledRootAutocommitEligible(target) ? target : undefined;
}

/**
 * Whether `source`'s statements reach a backend whose fused schema-fenced
 * INSERT a bundled factory proved. The one source-typed owner of that
 * decision, read on `fenceTargetOf(source)` for the same reason.
 */
export function isSchemaFencedInsertEligibleSource(
  source: StatementSource,
): boolean {
  return isSchemaFencedInsertEligible(fenceTargetOf(source));
}

/**
 * Whether the selected execution boundary can safely carry a schema fence in
 * the write statement. A root backend without interactive transactions may
 * use this only when its bundled-factory provenance proves the whole path is
 * the known one-statement implementation and this operation allows direct
 * root autocommit; derived wrappers intentionally do not inherit that proof.
 */
function canUseSchemaFenceAtExecutionBoundary(
  backend: StatementSource,
  rootAutocommitAllowed: boolean,
): boolean {
  const facts = operationFacts(backend);
  if (facts.commandSession === "transaction") return true;
  if (facts.capabilities.execution.interactiveTransactions) return true;
  return (
    rootAutocommitAllowed &&
    bundledRootAutocommitBackendOf(backend) !== undefined
  );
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
            operationFacts(candidate.backend).capabilities.execution
              .unitOfWork === "batch",
        ) &&
        isSchemaFencedInsertEligibleSource(candidate.backend) &&
        !candidate.historyEnabled &&
        !candidate.revisionTrackingEnabled &&
        (!candidate.identityEnabled || candidate.idGenerated) &&
        candidate.kindRegistered &&
        candidate.uniqueConstraintCount === 0 &&
        candidate.disjointKindCount === 0 &&
        (candidate.idGenerated ?
          hasStatement(candidate.backend, "insertNodeWithSchemaFence")
        : hasStatement(candidate.backend, "insertNodeIfAbsentWithSchemaFence"))
      );
    }

    case "edge": {
      const candidate = input.candidate;
      return (
        candidate.schemaVersion !== undefined &&
        canUseSchemaFenceAtExecutionBoundary(candidate.backend, true) &&
        isSchemaFencedInsertEligibleSource(candidate.backend) &&
        !candidate.historyEnabled &&
        !candidate.revisionTrackingEnabled &&
        candidate.kindRegistered &&
        !candidate.convergesDynamically &&
        !candidate.constrained
      );
    }
  }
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
        bundledRootAutocommitBackendOf(candidate.backend) !== undefined &&
        isSchemaFencedInsertEligibleSource(candidate.backend) &&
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
        candidate.uniqueConstraintCount === 0 &&
        candidate.disjointKindCount === 0 &&
        ((
          schemaHasEmbeddingFields(candidate.schema) ||
          getSearchableFields(candidate.schema).length > 0
        ) ?
          supportsNodeInsertProjectionRequirements(candidate.backend, {
            embedding: schemaHasEmbeddingFields(candidate.schema),
            fulltext: getSearchableFields(candidate.schema).length > 0,
          })
        : hasStatement(candidate.backend, "insertNodeWithSchemaFence"))
      );
    }

    case "edge": {
      const candidate = input.candidate;
      return (
        candidate.schemaVersion !== undefined &&
        bundledRootAutocommitBackendOf(candidate.backend) !== undefined &&
        isSchemaFencedInsertEligibleSource(candidate.backend) &&
        !candidate.historyEnabled &&
        !candidate.revisionTrackingEnabled &&
        candidate.kindRegistered &&
        !candidate.convergesDynamically &&
        !candidate.constrained
      );
    }
  }
}
