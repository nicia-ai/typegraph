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

async function openPgliteWithClient() {
  const result = await createLocalPgliteBackend({ vector: false });
  openedBackends.push(result.backend);
  return result;
}

async function openPglite(): Promise<GraphBackend> {
  const { backend } = await openPgliteWithClient();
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
    const { backend, client } = await openPgliteWithClient();
    const queries: Readonly<{ sql: string; params: readonly unknown[] }>[] = [];
    const originalTransaction = client.transaction.bind(client);
    const txSpy = vi
      .spyOn(client, "transaction")
      .mockImplementation((callback) =>
        originalTransaction((pgliteTx) => {
          const originalTxQuery = pgliteTx.query.bind(pgliteTx);
          vi.spyOn(pgliteTx, "query").mockImplementation(
            (query, params, options) => {
              queries.push({ sql: query, params: params ?? [] });
              return originalTxQuery(query, params, options);
            },
          );
          return callback(pgliteTx);
        }),
      );
    try {
      const outcome = await backend.transaction(async (tx) => {
        expect(typeof tx.getActiveSchema).toBe("function");
        const fence = requireDefined(resolveSchemaClearFence(tx));
        const refusal: unknown = await fence(clearFenceParams(1)).catch(
          (error: unknown) => error,
        );
        return { refusal };
      });
      const activeSchemaReads = queries.filter(
        (entry) =>
          entry.sql.includes("typegraph_schema_versions") &&
          entry.sql.includes("is_active") &&
          !entry.sql.includes("FOR UPDATE"),
      );
      console.log("clear fence getActiveSchema reads:", activeSchemaReads);
      expect(outcome.refusal).toBeInstanceOf(StaleVersionError);
      expect(activeSchemaReads).toHaveLength(1);
      expect(activeSchemaReads[0]?.params).toContain(UNVERSIONED_GRAPH_ID);
    } finally {
      txSpy.mockRestore();
    }
  });

  it("checks table existence through the transaction backend it is registered on", async () => {
    const { backend, client } = await openPgliteWithClient();
    const queries: Readonly<{ sql: string; params: readonly unknown[] }>[] = [];
    const originalTransaction = client.transaction.bind(client);
    const txSpy = vi
      .spyOn(client, "transaction")
      .mockImplementation((callback) =>
        originalTransaction((pgliteTx) => {
          const originalTxQuery = pgliteTx.query.bind(pgliteTx);
          vi.spyOn(pgliteTx, "query").mockImplementation(
            (query, params, options) => {
              queries.push({ sql: query, params: params ?? [] });
              return originalTxQuery(query, params, options);
            },
          );
          return callback(pgliteTx);
        }),
      );
    try {
      const outcome = await backend.transaction(async (tx) => {
        // The business transaction's object is the operation backend itself,
        // which carries the schema-write member the clear fence reads.
        expect(
          typeof (tx as unknown as InternalOperationBackend).tableExists,
        ).toBe("function");
        const fence = requireDefined(resolveSchemaClearFence(tx));
        const session = await fence(clearFenceParams(undefined));
        await session.drainWriters();
        return {
          edgeClaims: tx.tableNames?.edgeClaims,
        };
      });
      const tableExistsReads = queries.filter(
        (entry) =>
          entry.params.includes(outcome.edgeClaims) &&
          (entry.sql.includes("to_regclass") ||
            entry.sql.includes("information_schema") ||
            entry.sql.includes("pg_class")),
      );
      console.log("clear fence tableExists reads:", tableExistsReads);
      expect(tableExistsReads).toHaveLength(1);
      expect(tableExistsReads[0]?.params).toContain(outcome.edgeClaims);
    } finally {
      txSpy.mockRestore();
    }
  });
});
