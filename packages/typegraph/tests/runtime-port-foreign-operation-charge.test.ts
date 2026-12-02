/**
 * An operation another copy of TypeGraph minted (an ESM and a CommonJS build
 * of one release in one process) over a statement surface this copy's session
 * built is re-entered at a Store runtime port member as a root call of that
 * session (`portOperationEntry`). This copy's effect boundaries read the write
 * gateway's counter of that root, so the effect-bearing statements dispatched
 * through the re-entered operation must advance it: the other copy's own
 * gateway charges the other copy's root, which this copy cannot read.
 */
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { createStoreWithSchema, defineGraph, defineNode } from "../src";
import type * as OperationScopeModule from "../src/store/operation-scope";
import {
  operationEffectMarks,
  operationEntryBackend,
  portOperationEntry,
} from "../src/store/operation-scope";
import { createTestBackend } from "./test-utils";

const Person = defineNode("Person", { schema: z.object({ name: z.string() }) });
const graph = defineGraph({
  id: "runtime_port_foreign_operation_charge",
  nodes: { Person: { type: Person } },
  edges: {},
});

/** A second instance of the operation-scope module: another copy's mints. */
async function foreignOperationScope(): Promise<typeof OperationScopeModule> {
  vi.resetModules();
  return import("../src/store/operation-scope");
}

describe("another copy's operation re-entered at a runtime port member", () => {
  it("charges the effect-bearing statements dispatched through it to the root call it re-enters as", async () => {
    const foreign = await foreignOperationScope();
    // A history Store's transaction statements run on its recorded-capture
    // surface, which carries the session, so the other copy's operation is
    // re-entered in that session rather than opening one of its own.
    const [store] = await createStoreWithSchema(graph, createTestBackend(), {
      history: true,
    });
    const ada = await store.nodes.Person.create({ name: "Ada" });

    const marks = await store.transaction(async (tx) => {
      const fromAnotherCopy = foreign.enterTransactionOperation(tx);
      const reentered = portOperationEntry(fromAnotherCopy);
      const before = operationEffectMarks(reentered);
      await operationEntryBackend(reentered).deleteNode({
        graphId: graph.id,
        kind: "Person",
        id: ada.id,
      });
      return {
        before,
        after: operationEffectMarks(reentered),
        anotherCopys: foreign.operationEffectMarks(fromAnotherCopy),
      };
    });

    console.log(
      "root marks: re-entered root before/after the delete, and the other copy's root:",
      marks,
    );
    expect(marks.after).toBeGreaterThan(marks.before);
    expect(await store.nodes.Person.getById(ada.id)).toBeUndefined();
  });
});
