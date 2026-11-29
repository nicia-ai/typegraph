/**
 * The uniqueness claim audit runs twice under the graph's write fence in an
 * applying repair, so its cost in the holders of ONE value bounds how long
 * that fence is held. Grouping the holders of a value by claim axis and probe
 * set makes deciding which of them compete linear in the holders; comparing
 * every pair made 20,000 holders of one key take about 2.5 s with every read
 * stubbed.
 *
 * REVERT CHECK: restoring the pairwise comparison in `valueDuplicates`
 * exceeds the budget below.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";

import { defineGraph, defineNode } from "../src";
import { type NodeRow } from "../src/backend/types";
import { DEFAULT_SQL_SCHEMA } from "../src/query/compiler/schema";
import { buildKindRegistry } from "../src/registry";
import { planUniquenessClaimRepair } from "../src/store/claims/uniqueness-claim-audit";
import { type StatementBackend } from "../src/store/operation-scope";

const HOLDERS = 20_000;
/**
 * Generous: the linear audit takes a few hundred milliseconds here on an idle
 * machine, and the pairwise comparison took nearly a minute.
 */
const BUDGET_MS = 10_000;

const Tagged = defineNode("Tagged", {
  schema: z.object({ tag: z.string() }),
});

const graph = defineGraph({
  id: "uniqueness_claim_audit_bound",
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

function holderRow(index: number): NodeRow {
  return {
    graph_id: graph.id,
    kind: "Tagged",
    id: `node-${String(index).padStart(6, "0")}`,
    props: { tag: "x" },
    version: 1,
    valid_from: undefined,
    valid_to: undefined,
    created_at: "2024-01-01T00:00:00.000Z",
    updated_at: "2024-01-01T00:00:00.000Z",
    deleted_at: undefined,
  };
}

/**
 * The two reads the audit issues, stubbed: no claim rows, and every holder
 * row of the kind, served in the keyset pages it asks for.
 */
function stubbedBackend(rows: readonly NodeRow[]): StatementBackend {
  const reads = {
    execute: () => Promise.resolve([]),
    findNodesByKind: (
      params: Readonly<{ limit?: number; after?: string }>,
    ): Promise<readonly NodeRow[]> => {
      const start =
        params.after === undefined ?
          0
        : rows.findIndex((row) => row.id === params.after) + 1;
      return Promise.resolve(
        rows.slice(start, start + (params.limit ?? rows.length)),
      );
    },
  };
  return reads as unknown as StatementBackend;
}

describe("uniqueness claim audit bound", () => {
  it(`plans ${String(HOLDERS)} holders of one value within ${String(BUDGET_MS)} ms`, async () => {
    const rows = Array.from({ length: HOLDERS }, (_, index) =>
      holderRow(index),
    );
    const started = performance.now();
    const plan = await planUniquenessClaimRepair({
      graph,
      registry: buildKindRegistry(graph),
      graphId: graph.id,
      backend: stubbedBackend(rows),
      tableNames: DEFAULT_SQL_SCHEMA.tables,
      declaration: { status: "unpersisted" },
      writerEvidence: { undescribedKinds: new Set(), attested: [] },
    });
    const elapsed = performance.now() - started;
    expect({
      duplicates: plan.duplicates.map((duplicate) => duplicate.owners.length),
      blocked: plan.findings.filter(
        (entry) =>
          entry.outcome.kind === "blocked" &&
          entry.outcome.reason === "duplicate",
      ).length,
    }).toEqual({ duplicates: [HOLDERS], blocked: HOLDERS });
    expect(elapsed).toBeLessThan(BUDGET_MS);
  });
});
