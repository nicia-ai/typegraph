/**
 * Compile-time key-set pins for write helpers (W-O5).
 * Every assertion here is checked by `tsc`; the runtime body of each `it` only
 * pins that the helper functions remain well-typed functions.
 */
import { describe, expectTypeOf, it } from "vitest";

import type { Operation } from "../src/backend/statements";
import type { GraphBackend } from "../src/backend/types";
import {
  edgeInsertDispatch,
  nodeInsertDispatch,
} from "../src/store/insert-dispatch";
import type { StatementKeys } from "../src/store/operation-scope";
import { assertClearValidToSupported } from "../src/store/validity-end";

/** Never called: insert dispatch requires its exact key set, while validity-end needs none. */
function insertDispatchKeySetPins(
  operation: Operation,
  graphBackend: GraphBackend,
  onlyInsertNode: StatementKeys<"insertNode">,
  onlyInsertEdge: StatementKeys<"insertEdge">,
  onlyGetNode: StatementKeys<"getNode">,
  fullNodeInsertKeys: StatementKeys<
    | "insertNode"
    | "insertNodeIfAbsent"
    | "insertNodeNoReturn"
    | "insertNodesBatch"
    | "insertNodesBatchReturning"
  >,
  fullEdgeInsertKeys: StatementKeys<
    | "insertEdge"
    | "insertEdgeNoReturn"
    | "insertEdgesBatch"
    | "insertEdgesBatchReturning"
  >,
): void {
  // @ts-expect-error nodeInsertDispatch requires the full node-insert key set
  void nodeInsertDispatch(onlyInsertNode);
  // @ts-expect-error edgeInsertDispatch requires the full edge-insert key set
  void edgeInsertDispatch(onlyInsertEdge);

  void nodeInsertDispatch(operation);
  void nodeInsertDispatch(graphBackend);
  void nodeInsertDispatch(fullNodeInsertKeys);

  void edgeInsertDispatch(operation);
  void edgeInsertDispatch(graphBackend);
  void edgeInsertDispatch(fullEdgeInsertKeys);

  assertClearValidToSupported(onlyGetNode, "node");
}

describe("write helper source key sets (W-O5)", () => {
  it("enforces insert-dispatch key sets and facts-only validity-end checks", () => {
    expectTypeOf(insertDispatchKeySetPins).toBeFunction();
  });
});
