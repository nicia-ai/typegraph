/**
 * The wiring of each first-party engine's lazy transaction backends: which
 * binding paths gate fulltext, and that a transaction backend's members match
 * the root backend's.
 */
import { describe, expect, it } from "vitest";

import { backendKeys } from "../src/backend/derive-backend";
import { DEPLOYMENT_CONTRIBUTION_GRAPH_ID } from "../src/backend/table-contribution";
import type { GraphBackend } from "../src/backend/types";
import { requireDefined } from "../src/utils/presence";
import { createTestBackend } from "./test-utils";

/** The operation backend's inline members (`createEngineInlineMembers`). */
const INLINE_MEMBER_KEYS = [
  "capabilities",
  "dialect",
  "tableNames",
  "fulltextStrategy",
  "vectorStrategy",
  "fenceSql",
  "lockSchemaVersionForWrite",
  "compileSql",
] as const;

/**
 * Hard deletes on the reserved deployment graph id: the fulltext gate refuses
 * the id before any statement, while an ungated member runs its statements and
 * finds nothing to delete.
 */
const RESERVED_DELETE = {
  graphId: DEPLOYMENT_CONTRIBUTION_GRAPH_ID,
  kind: "Person",
  id: "person-1",
} as const;

type Engine = Readonly<{
  name: string;
  open: () => Promise<GraphBackend>;
}>;

const ENGINES: readonly Engine[] = [
  {
    name: "sqlite",
    open: () => Promise.resolve(createTestBackend()),
  },
];

function inlineMembers(keys: readonly string[]): readonly string[] {
  return INLINE_MEMBER_KEYS.filter((key) => keys.includes(key));
}

function stringKeys(target: object): readonly string[] {
  return backendKeys(target).filter((key) => typeof key === "string");
}

describe.each(ENGINES)("lazy transaction backends ($name)", (engine) => {
  it("gates hardDeleteNode and hardDeleteNodesBatch on a business transaction", async () => {
    const backend = await engine.open();
    const refusals = await backend.transaction(async (tx) =>
      Promise.allSettled([
        tx.hardDeleteNode(RESERVED_DELETE),
        requireDefined(tx.hardDeleteNodesBatch)({
          graphId: RESERVED_DELETE.graphId,
          kind: RESERVED_DELETE.kind,
          ids: [RESERVED_DELETE.id],
        }),
      ]),
    );
    console.log("gated outcomes:", refusals);
    for (const refusal of refusals) {
      expect(refusal).toMatchObject({
        status: "rejected",
        reason: { details: { code: "RESERVED_GRAPH_ID" } },
      });
    }
  });

  it("does not gate them on a schema-write bind", async () => {
    const backend = await engine.open();
    const outcomes = await requireDefined(backend.schemaWriteTransaction)(
      RESERVED_DELETE.graphId,
      async (tx) =>
        Promise.allSettled([
          tx.hardDeleteNode(RESERVED_DELETE),
          requireDefined(tx.hardDeleteNodesBatch)({
            graphId: RESERVED_DELETE.graphId,
            kind: RESERVED_DELETE.kind,
            ids: [RESERVED_DELETE.id],
          }),
        ]),
    );
    console.log("ungated outcomes:", outcomes);
    expect(outcomes.map((outcome) => outcome.status)).toEqual([
      "fulfilled",
      "fulfilled",
    ]);
  });

  it("exposes the root backend's inline members and no member the root lacks", async () => {
    const backend = await engine.open();
    const rootKeys = stringKeys(backend);
    const transactionKeys = await backend.transaction((tx) =>
      Promise.resolve(stringKeys(tx)),
    );
    console.log(
      "inline members:",
      inlineMembers(rootKeys),
      inlineMembers(transactionKeys),
    );
    console.log(
      "transaction-only members:",
      transactionKeys.filter((key) => !rootKeys.includes(key)),
    );
    expect(inlineMembers(transactionKeys)).toEqual(inlineMembers(rootKeys));
    expect(inlineMembers(rootKeys)).toContain("compileSql");
    expect(transactionKeys.filter((key) => !rootKeys.includes(key))).toEqual(
      [],
    );
  });
});
