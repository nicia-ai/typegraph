/** Compile-time pins for the node helpers widened to statement sources. */
import { describe, expect, expectTypeOf, it } from "vitest";

import type { Operation } from "../src/backend/statements";
import type { GraphDef } from "../src/core/define-graph";
import {
  assertNodeKindUpdateSupported,
  executeNodeBulkFindByConstraint,
  executeNodeFindByConstraint,
  type NodeOperationContext,
} from "../src/store/operations/node-operations";

/** Never called: the three helpers accept an operation without a raw backend. */
function nodeSourcePins(
  ctx: NodeOperationContext<GraphDef>,
  operation: Operation,
): void {
  assertNodeKindUpdateSupported(ctx, "Item", operation);
  void executeNodeFindByConstraint(ctx, "Item", "key", {}, operation);
  void executeNodeBulkFindByConstraint(ctx, "Item", "key", [], operation);
}

describe("node operation sources", () => {
  it("accepts an operation at all three source parameters", () => {
    expectTypeOf(nodeSourcePins).toBeFunction();
  });
});

/** The six entry arms use the root write bracket exercised by root-entry-brackets. */
describe("node entry root arms", () => {
  const entryFunctions = [
    "executeNodeCreateInternal",
    "executeNodeUpsertUpdate",
    "executeNodeRevive",
    "executeNodeHardDelete",
    "executeNodeGetOrCreateByConstraint",
    "executeNodeBulkGetOrCreateByConstraint",
  ] as const;

  it.each(entryFunctions)("brackets %s with withBackendWrite", async (name) => {
    const { readFile } = await import("node:fs/promises");
    const source = await readFile(
      new URL("../src/store/operations/node-operations.ts", import.meta.url),
      "utf8",
    );
    const start = source.indexOf(`function ${name}<`);
    expect(start).toBeGreaterThanOrEqual(0);
    const nextFunction = source.indexOf("\nexport ", start + 1);
    const body = source.slice(
      start,
      nextFunction === -1 ? undefined : nextFunction,
    );
    expect(body).toContain("withBackendWrite(entry, (operation) =>");
  });
});
