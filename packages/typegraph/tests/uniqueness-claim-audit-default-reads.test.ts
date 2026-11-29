/**
 * The claim audit leaves a `.default()` field unaudited without reading its
 * value. Zod returns that value through a getter that runs the default
 * factory, user code whose one result says nothing about another's, so the
 * audit, a dry run and an applying repair never call it.
 *
 * REVERT CHECK: judging a `.default()` by the value its getter returns runs
 * the factory once per audit and fails the counts below.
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
  it("runs no default factory, and leaves the field's constraints unaudited", async () => {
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
    const report = await store.auditConstraintFences();
    expect({
      verify: await counted(() => store.verifyConstraintFences()),
      audit: await counted(() => store.auditConstraintFences()),
      dryRun: await counted(() => store.repairUniquenessClaims()),
      apply: await counted(() =>
        store.repairUniquenessClaims({ dryRun: false }),
      ),
      unaudited: report.unaudited,
    }).toEqual({
      verify: 0,
      audit: 0,
      dryRun: 0,
      apply: 0,
      unaudited: [
        { kind: "Left", constraintName: "Left_tag" },
        { kind: "Left", constraintName: "Left_tag_other" },
        { kind: "Right", constraintName: "Right_tag" },
        { kind: "Right", constraintName: "Right_tag_other" },
      ],
    });
  });
});
