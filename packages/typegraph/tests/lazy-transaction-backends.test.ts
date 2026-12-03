/**
 * The wiring of each first-party engine's lazy transaction backends: which
 * binding paths gate fulltext, that a transaction backend's members match
 * the root backend's, and that PostgreSQL's clear fence reads through the
 * transaction backend it is registered on.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

import { backendKeys } from "../src/backend/derive-backend";
import type { InternalOperationBackend } from "../src/backend/drizzle/operation-backend-core";
import { createLocalPgliteBackend } from "../src/backend/postgres/pglite";
import {
  resolveSchemaClearFence,
  type SchemaClearFenceParams,
} from "../src/backend/schema-clear-fence";
import { DEPLOYMENT_CONTRIBUTION_GRAPH_ID } from "../src/backend/table-contribution";
import type { GraphBackend } from "../src/backend/types";
import { StaleVersionError } from "../src/errors";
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

/** A graph with no committed schema version. */
const UNVERSIONED_GRAPH_ID = "lz_unversioned";

type Engine = Readonly<{
  name: string;
  open: () => Promise<GraphBackend>;
  /** Members only a transaction-scoped operation backend carries. */
  transactionOnlyMembers: readonly string[];
}>;

const openedBackends: GraphBackend[] = [];

async function openPglite(): Promise<GraphBackend> {
  const { backend } = await createLocalPgliteBackend({ vector: false });
  openedBackends.push(backend);
  return backend;
}

const ENGINES: readonly Engine[] = [
  {
    name: "sqlite",
    open: () => Promise.resolve(createTestBackend()),
    transactionOnlyMembers: [],
  },
  {
    name: "pglite",
    open: openPglite,
    transactionOnlyMembers: [
      "lockSchemaVersionAndGraphWrite",
      "upsertHeterogeneousNodes",
    ],
  },
];

function stringKeys(target: object): readonly string[] {
  return backendKeys(target).filter((key) => typeof key === "string");
}

function inlineMembers(keys: readonly string[]): readonly string[] {
  return INLINE_MEMBER_KEYS.filter((key) => keys.includes(key));
}

function clearFenceParams(
  expectedVersion: number | undefined,
): SchemaClearFenceParams {
  return {
    graphId: UNVERSIONED_GRAPH_ID,
    expectedVersion,
    mode: "acquire",
    operation: "tx.clear()",
    runSavepoint: (_savepoint, scope) => scope(),
  };
}

afterEach(async () => {
  for (const backend of openedBackends.splice(0)) await backend.close();
});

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
    const transactionOnly = transactionKeys.filter(
      (key) => !rootKeys.includes(key),
    );
    console.log(
      "inline members:",
      inlineMembers(rootKeys),
      inlineMembers(transactionKeys),
    );
    console.log("transaction-only members:", transactionOnly);
    expect(inlineMembers(transactionKeys)).toEqual(inlineMembers(rootKeys));
    expect(inlineMembers(rootKeys)).toContain("compileSql");
    expect(transactionOnly).toEqual(engine.transactionOnlyMembers);
  });
});

describe("PostgreSQL transaction-scoped clear fence", () => {
  it("reads the active schema through the transaction backend it is registered on", async () => {
    const backend = await openPglite();
    const outcome = await backend.transaction(async (tx) => {
      const getActiveSchema = vi.spyOn(tx, "getActiveSchema");
      const fence = requireDefined(resolveSchemaClearFence(tx));
      const refusal: unknown = await fence(clearFenceParams(1)).catch(
        (error: unknown) => error,
      );
      return { refusal, reads: getActiveSchema.mock.calls };
    });
    console.log("clear fence getActiveSchema reads:", outcome.reads);
    expect(outcome.refusal).toBeInstanceOf(StaleVersionError);
    expect(outcome.reads).toEqual([[UNVERSIONED_GRAPH_ID]]);
  });

  it("checks table existence through the transaction backend it is registered on", async () => {
    const backend = await openPglite();
    const outcome = await backend.transaction(async (tx) => {
      // The business transaction's object is the operation backend itself,
      // which carries the schema-write member the clear fence reads.
      const tableExists = vi.spyOn(
        tx as unknown as InternalOperationBackend,
        "tableExists",
      );
      const fence = requireDefined(resolveSchemaClearFence(tx));
      const session = await fence(clearFenceParams(undefined));
      await session.drainWriters();
      return {
        reads: tableExists.mock.calls,
        edgeClaims: tx.tableNames?.edgeClaims,
      };
    });
    console.log("clear fence tableExists reads:", outcome.reads);
    expect(outcome.reads).toEqual([[outcome.edgeClaims]]);
  });
});
