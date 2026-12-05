/**
 * Type pins for the search-sync family's keyed sources. Every assertion here
 * is checked by `tsc`; the runtime body of each `it` is empty.
 */
import { describe, expectTypeOf, it } from "vitest";

import { dispatch, type KeyedSource } from "../src/backend/statements";
import type { InsertNodeParams } from "../src/backend/types";
import type { EmbeddingSyncContext } from "../src/store/embedding-sync";
import {
  type FulltextSyncContext,
  syncFulltext,
} from "../src/store/fulltext-sync";
import { ensureFocusedStatusTable } from "../src/store/materialize-shared";
import type { Operation } from "../src/store/operation-scope";

declare const insertParams: InsertNodeParams;
declare const schema: Parameters<typeof syncFulltext>[1];

/** Never called: only the keyed members each context names are dispatchable. */
function keyedMemberPins(
  fulltext: FulltextSyncContext,
  embeddings: EmbeddingSyncContext,
): void {
  // @ts-expect-error a fulltext sync source carries no node-write member
  void dispatch(fulltext.backend, "insertNode", insertParams);
  // @ts-expect-error an embedding sync source carries no fulltext member
  void dispatch(embeddings.backend, "upsertFulltext", {
    graphId: "graph",
    nodeKind: "Kind",
    nodeId: "id",
    content: "content",
    language: "english",
  });
}

/** Never called: an operation is an admissible fulltext sync source. */
function operationAdmissionPins(operation: Operation): Promise<void> {
  return syncFulltext(
    { graphId: "graph", nodeKind: "Kind", nodeId: "id", backend: operation },
    schema,
    {},
  );
}

/** Never called: the status-table ensure takes its focused keys, not just the bootstrap. */
function statusTablePins(
  bootstrapOnly: KeyedSource<"bootstrapTables">,
  operation: Operation,
): void {
  // @ts-expect-error a bootstrap-only source lacks the focused ensure members
  void ensureFocusedStatusTable(bootstrapOnly, "ensureKindRemovalsTable");
  void ensureFocusedStatusTable(operation, "ensureKindRemovalsTable");
}

describe("search-sync keyed sources", () => {
  it("name only the members their sync dispatches", () => {
    expectTypeOf(keyedMemberPins).toBeFunction();
    expectTypeOf(operationAdmissionPins).toBeFunction();
    expectTypeOf(statusTablePins).toBeFunction();
    expectTypeOf<FulltextSyncContext["backend"]>().toExtend<
      KeyedSource<"upsertFulltext">
    >();
  });
});
