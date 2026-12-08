/**
 * Type pins for the keyed sources the store read paths take. Every assertion
 * here is checked by `tsc`; the runtime body of each `it` is empty.
 */
import { describe, expectTypeOf, it } from "vitest";

import type { BackendFacts } from "../src/backend/statements";
import type { GraphBackend } from "../src/backend/types";
import type { SqlSchema } from "../src/query/compiler/schema";
import type { Operation, StatementKeys } from "../src/store/operation-scope";
import { readRecordedAdjacency } from "../src/store/recorded-adjacency";
import { lineageSessionOf } from "../src/store/recorded-capture/lineage";
import {
  graphCapturesRecordedHistory,
  recordedNodeChunkSize,
} from "../src/store/recorded-capture/relations";

type AdjacencyParams = Parameters<typeof readRecordedAdjacency>[0];

/** Never called: a lineage session reads through both executes, no fewer. */
function lineageSessionPins(
  executeOnly: StatementKeys<"execute">,
  both: StatementKeys<"execute" | "executeRaw">,
  operation: Operation,
  graphBackend: GraphBackend,
): void {
  // @ts-expect-error a source that lacks executeRaw cannot open a lineage session
  void lineageSessionOf(executeOnly);
  void lineageSessionOf(both);
  void lineageSessionOf(operation);
  void lineageSessionOf(graphBackend);
}

/** Never called: recorded adjacency dispatches execute and nothing else. */
function recordedAdjacencyPins(
  params: Omit<AdjacencyParams, "backend">,
  getNodeOnly: StatementKeys<"getNode">,
  executeOnly: StatementKeys<"execute">,
): void {
  // @ts-expect-error a source that lacks execute cannot read recorded adjacency
  void readRecordedAdjacency({ ...params, backend: getNodeOnly });
  void readRecordedAdjacency({ ...params, backend: executeOnly });
}

/** Never called: the history probe is one execute, so a raw-only source is refused. */
function historyProbePins(
  rawOnly: StatementKeys<"executeRaw">,
  operation: Operation,
  schema: SqlSchema,
): void {
  // @ts-expect-error a source that lacks execute cannot probe recorded history
  void graphCapturesRecordedHistory(rawOnly, schema, "graph");
  void graphCapturesRecordedHistory(operation, schema, "graph");
}

/** Never called: a chunk size reads a facts projection only. */
function chunkSizePins(
  factsOnly: Pick<BackendFacts, "capabilities">,
  source: Operation,
): void {
  void recordedNodeChunkSize(factsOnly);
  // @ts-expect-error an operation is not a facts projection
  void recordedNodeChunkSize(source);
}

describe("the keyed read-path sources", () => {
  it("name the statements each path dispatches", () => {
    expectTypeOf(lineageSessionPins).toBeFunction();
    expectTypeOf(recordedAdjacencyPins).toBeFunction();
    expectTypeOf(historyProbePins).toBeFunction();
    expectTypeOf(chunkSizePins).toBeFunction();
  });
});
