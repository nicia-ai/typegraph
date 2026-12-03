/**
 * Epoch-path evidence (§14.2, §15.8; TLA `Acquire` / `Present` of
 * `KernelGenerations`): minted from what the fence statement reported, bound
 * to the generation and the minting unit's epoch path, and presented through
 * one decision.
 */
import {
  observesEveryEarlierFenceHolder,
  observesPostFenceCommits,
} from "../command-contract";
import type { GraphWriteFenceAcquisition } from "../types";
import type {
  Evidence,
  EvidenceKind,
  EvidenceRefusal,
  FenceDecision,
  FenceQuestion,
  KernelOperation,
} from "./api";
import { ownedOperation } from "./ownership";
import type { KernelState } from "./records";
import { evidenceRefusal } from "./refusals";

/** [Acquire] Called only after the fence statement resolved, with what it reported. */
export function mintEvidence(
  kernel: KernelState,
  operation: KernelOperation,
  graphId: string,
  kind: EvidenceKind,
  acquisition: GraphWriteFenceAcquisition,
): Evidence {
  const { scope } = ownedOperation(kernel, operation);
  return Object.freeze({
    kind,
    graphId,
    generation: scope.generation,
    path: scope.path,
    acquisition,
  });
}

/** Refusals `evidenceRefusal` orders before the graph (N11). */
function precedesGraph(refusal: EvidenceRefusal): boolean {
  return (
    refusal.code === "EVIDENCE_OTHER_GENERATION" ||
    refusal.code === "EVIDENCE_GENERATION_ENDED"
  );
}

/**
 * [Present] `evidenceRefusal` decides; the graph, which only the presenter
 * names, slots in after the generation (N11).
 */
export function checkEvidence(
  kernel: KernelState,
  operation: KernelOperation,
  evidence: Evidence,
  graphId: string,
): EvidenceRefusal | undefined {
  const owned = ownedOperation(kernel, operation);
  const decided = kernel.predicates.evidenceRefusal(
    owned.generationRecord,
    evidence,
    owned.scope.path,
  );
  if (decided !== undefined && precedesGraph(decided)) return decided;
  if (evidence.graphId !== graphId) {
    return evidenceRefusal("EVIDENCE_OTHER_GRAPH", undefined);
  }
  return decided;
}

/** `question`, answered by its one owner in `command-contract.ts`. */
function answersFenceQuestion(
  acquisition: GraphWriteFenceAcquisition,
  question: FenceQuestion,
): boolean {
  return question === "post-fence-commits" ?
      observesPostFenceCommits(acquisition)
    : observesEveryEarlierFenceHolder(acquisition);
}

/** `checkEvidence`, then `question` over what the acquisition observed. */
export function presentFenceEvidence(
  kernel: KernelState,
  operation: KernelOperation,
  evidence: Evidence,
  graphId: string,
  question: FenceQuestion,
): FenceDecision {
  const refusal = checkEvidence(kernel, operation, evidence, graphId);
  if (refusal !== undefined) return { decision: "evidence-refused", refusal };
  const { acquisition } = evidence;
  return answersFenceQuestion(acquisition, question) ?
      { decision: "admitted", acquisition }
    : { decision: "stale-snapshot", acquisition };
}
