/**
 * The claim audit judges a `.default()` field by reading its value, and Zod
 * returns that value through a getter that runs the default factory: user
 * code. An audit reads each field's default at most once, however many
 * constraints and kinds share the field, and an applying repair judges once
 * for both of the audits it runs.
 *
 * REVERT CHECK: judging each constraint's fields afresh (one judge per call
 * of `claimKeyIsRepresentationStable`, or one judgement per plan) runs the
 * factory several times per audit and fails the counts below.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";

import { createStore, defineGraph, defineNode } from "../src";
import { createTestBackend } from "./test-utils";

function tagConstraints(kind: string) {
  return [
    {
      name: `${kind}_tag`,
      fields: ["tag"],
      scope: "kind",
      collation: "binary",
    },
    {
      name: `${kind}_tag_other`,
      fields: ["tag", "other"],
      scope: "kind",
      collation: "binary",
    },
  ] as const;
}

function buildCountedGraph() {
  const reads = { count: 0 };
  // One default schema, shared by two kinds and two constraints of each.
  const tag = z.string().default(() => {
    reads.count += 1;
    return "x";
  });
  const Left = defineNode("Left", {
    schema: z.object({ tag, other: z.string() }),
  });
  const Right = defineNode("Right", {
    schema: z.object({ tag, other: z.string() }),
  });
  const graph = defineGraph({
    id: "uniqueness_claim_audit_default_reads",
    nodes: {
      Left: { type: Left, unique: tagConstraints("Left") },
      Right: { type: Right, unique: tagConstraints("Right") },
    },
    edges: {},
  });
  return { graph, reads };
}

describe("uniqueness claim audit default reads", () => {
  it("runs a default factory at most once per audit, and once per applying repair", async () => {
    const { graph, reads } = buildCountedGraph();
    const store = createStore(graph, createTestBackend());
    // Every row states the field, so no write reads the default.
    await store.nodes.Left.create({ tag: "a", other: "b" });
    await store.nodes.Right.create({ tag: "a", other: "b" });

    const counted = async (run: () => Promise<unknown>): Promise<number> => {
      reads.count = 0;
      await run();
      return reads.count;
    };
    expect({
      verify: await counted(() => store.verifyConstraintFences()),
      audit: await counted(() => store.auditConstraintFences()),
      dryRun: await counted(() => store.repairUniquenessClaims()),
      apply: await counted(() =>
        store.repairUniquenessClaims({ dryRun: false }),
      ),
    }).toEqual({ verify: 1, audit: 1, dryRun: 1, apply: 1 });
  });
});
