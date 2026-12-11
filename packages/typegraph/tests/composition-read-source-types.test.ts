/**
 * Type pins for the composition reads whose read-only guarantee C6b restored:
 * each accepts a source keyed to exactly the reads it sends, and refuses a
 * source keyed to anything else. Every assertion here is checked by `tsc`;
 * the runtime body of the `it` is empty.
 */
import { describe, it } from "vitest";

import type {
  readCompositionWindowConflict,
  readCompositionWindowOverlaps,
} from "../src/store/claims/composition-windows";
import type {
  compositionFutureWindowViolations,
  compositionWindowOverlapViolations,
} from "../src/store/claims/verify";
import type { StatementKeys } from "../src/store/operation-scope";
import type { readCompositionEdgesAtRole } from "../src/store/operations/composition-cascade";
import type {
  decideCompositionAttachmentUnderFence,
  findLiveCompositionAttachment,
  findLiveCompositionWhole,
  readCompositionAttachmentsForPage,
  readCompositionFutureWindowEdges,
} from "../src/store/operations/composition-create";
import type { pageEdgesByKind } from "../src/store/row-fetch";

/** Never called: each restored read takes its own keys, and only those. */
function compositionReadSourcePins(
  edgeKindPage: StatementKeys<"findEdgesByKind">,
  connectedEdges: StatementKeys<"findEdgesConnectedTo">,
  attachmentDecision: StatementKeys<"findEdgesConnectedTo" | "getNode">,
  endpointSetEdges: StatementKeys<"findEdgesByHeterogeneousEndpointSet">,
  compositionEdges: StatementKeys<
    "findEdgesByHeterogeneousEndpointSet" | "findEdgesConnectedTo"
  >,
  writes: StatementKeys<"executeStatement">,
): void {
  const pagedEdges: Parameters<typeof pageEdgesByKind>[0] = edgeKindPage;
  // @ts-expect-error a source keyed to a write cannot page edges by kind
  const pagedEdgesFromWrites: Parameters<typeof pageEdgesByKind>[0] = writes;

  const futureEdges: Parameters<typeof readCompositionFutureWindowEdges>[0] =
    edgeKindPage;
  // @ts-expect-error a source keyed to a write cannot read future windows
  const futureEdgesFromWrites: Parameters<
    typeof readCompositionFutureWindowEdges
  >[0] = writes;

  const futureViolations: Parameters<
    typeof compositionFutureWindowViolations
  >[0] = edgeKindPage;
  // @ts-expect-error a source keyed to a write cannot audit future windows
  const futureViolationsFromWrites: Parameters<
    typeof compositionFutureWindowViolations
  >[0] = writes;

  const overlapViolations: Parameters<
    typeof compositionWindowOverlapViolations
  >[1] = edgeKindPage;
  // @ts-expect-error a source keyed to a write cannot audit window overlaps
  const overlapViolationsFromWrites: Parameters<
    typeof compositionWindowOverlapViolations
  >[1] = writes;

  const overlaps: Parameters<typeof readCompositionWindowOverlaps>[1] =
    edgeKindPage;
  // @ts-expect-error a source keyed to a write cannot read window overlaps
  const overlapsFromWrites: Parameters<
    typeof readCompositionWindowOverlaps
  >[1] = writes;

  const whole: Parameters<typeof findLiveCompositionWhole>[1] = connectedEdges;
  // @ts-expect-error a source keyed to a write cannot find a live whole
  const wholeFromWrites: Parameters<typeof findLiveCompositionWhole>[1] =
    writes;

  const attachment: Parameters<typeof findLiveCompositionAttachment>[1] =
    connectedEdges;
  // @ts-expect-error a source keyed to a write cannot find a live attachment
  const attachmentFromWrites: Parameters<
    typeof findLiveCompositionAttachment
  >[1] = writes;

  const decision: Parameters<typeof decideCompositionAttachmentUnderFence>[1] =
    attachmentDecision;
  // @ts-expect-error the attachment decision also reads the part's row
  const decisionWithoutNodeRead: Parameters<
    typeof decideCompositionAttachmentUnderFence
  >[1] = connectedEdges;

  const atRole: Parameters<typeof readCompositionEdgesAtRole>[1] =
    endpointSetEdges;
  // @ts-expect-error a source keyed to a write cannot read edges at a role
  const atRoleFromWrites: Parameters<typeof readCompositionEdgesAtRole>[1] =
    writes;

  const page: Parameters<typeof readCompositionAttachmentsForPage>[1] =
    compositionEdges;
  // @ts-expect-error a page read also falls back to per-node connected edges
  const pageWithoutFallback: Parameters<
    typeof readCompositionAttachmentsForPage
  >[1] = endpointSetEdges;

  const conflict: Parameters<typeof readCompositionWindowConflict>[1] =
    compositionEdges;
  // @ts-expect-error a source keyed to a write cannot read window conflicts
  const conflictFromWrites: Parameters<
    typeof readCompositionWindowConflict
  >[1] = writes;

  void [
    pagedEdges,
    pagedEdgesFromWrites,
    futureEdges,
    futureEdgesFromWrites,
    futureViolations,
    futureViolationsFromWrites,
    overlapViolations,
    overlapViolationsFromWrites,
    overlaps,
    overlapsFromWrites,
    whole,
    wholeFromWrites,
    attachment,
    attachmentFromWrites,
    decision,
    decisionWithoutNodeRead,
    atRole,
    atRoleFromWrites,
    page,
    pageWithoutFallback,
    conflict,
    conflictFromWrites,
  ];
}

describe("restored composition reads", () => {
  it("take a source keyed to their reads alone", () => {
    void compositionReadSourcePins;
  });
});
