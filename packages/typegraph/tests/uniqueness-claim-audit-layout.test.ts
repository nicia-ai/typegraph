/**
 * The uniqueness claim audit reads the claim relation by the physical name the
 * backend declares (`tableNames`). A backend that declares none may keep its
 * claims in another layout, so the audit issues no claim read there: the
 * constraint fence audit reports none of its families and lists every
 * constraint as unaudited on its result, and the repair lists every
 * constraint as unaudited and changes nothing.
 *
 * MUTATION CHECK: dropping the `tableNames === undefined` gate in
 * `planUniquenessClaimRepair` makes this backend's audit read the default
 * table, report its claims and take the missing one — both cases fail.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  createStore,
  defineGraph,
  defineNode,
  type GraphBackend,
} from "../src";
import { projectBackendWithout } from "../src/backend/derive-backend";
import { createTestBackend } from "./test-utils";

const Tagged = defineNode("Tagged", {
  schema: z.object({ tag: z.string() }),
});

const graph = defineGraph({
  id: "uniqueness_claim_audit_layout",
  nodes: {
    Tagged: {
      type: Tagged,
      unique: [
        {
          name: "Tagged_tag",
          fields: ["tag"],
          scope: "kind",
          collation: "binary",
        },
      ],
    },
  },
  edges: {},
});

describe("uniqueness claim audit on a backend that declares no table names", () => {
  it("reads no claim and changes nothing", async () => {
    const backend = createTestBackend();
    const store = createStore(graph, backend);
    const node = await store.nodes.Tagged.create({ tag: "x" });
    // A live claim no create derives in place of the one a create took.
    await backend.deleteUnique({
      graphId: graph.id,
      constraintName: "Tagged_tag",
      key: "x",
      concreteKind: "Tagged",
      nodeId: node.id,
    });
    await backend.insertUnique({
      graphId: graph.id,
      nodeKind: "Tagged",
      constraintName: "Tagged_tag",
      key: "legacy-form",
      nodeId: node.id,
      concreteKind: "Tagged",
    });

    const unnamed: GraphBackend = projectBackendWithout(backend, [
      "tableNames",
    ]);
    const unnamedStore = createStore(graph, unnamed);
    expect(await unnamedStore.verifyConstraintFences()).toEqual([]);
    // The audit's own result says it judged none of the claims.
    expect(await unnamedStore.auditConstraintFences()).toEqual({
      violations: [],
      declaration: { status: "unpersisted" },
      unaudited: [{ kind: "Tagged", constraintName: "Tagged_tag" }],
    });
    expect(
      await unnamedStore.repairUniquenessClaims({ dryRun: false }),
    ).toEqual({
      dryRun: false,
      declaration: { status: "unpersisted" },
      repaired: [],
      duplicates: [],
      blocked: [],
      unowned: [],
      unaudited: [{ kind: "Tagged", constraintName: "Tagged_tag" }],
      releasedClaimsTakenOver: [],
      attestationRequired: [],
      attestedByOperator: [],
      assumedNoConcurrentWriters: true,
    });
    expect(
      await backend.checkUnique({
        graphId: graph.id,
        nodeKind: "Tagged",
        constraintName: "Tagged_tag",
        key: "legacy-form",
      }),
    ).toMatchObject({ node_id: node.id, deleted_at: undefined });
  });
});
