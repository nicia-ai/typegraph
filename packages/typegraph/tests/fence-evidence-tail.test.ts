import { PGlite } from "@electric-sql/pglite";
import { drizzle as drizzlePglite } from "drizzle-orm/pglite";
import { describe, expect, expectTypeOf, it, vi } from "vitest";
import { z } from "zod";

import { createAdapterStore, defineGraph, defineNode } from "../src";
import {
  deriveBackend,
  projectBackendWithout,
} from "../src/backend/derive-backend";
import {
  generatePostgresDDL,
  generateVectorlessPostgresMigrationSQL,
} from "../src/backend/drizzle/ddl";
import { createPostgresBackend } from "../src/backend/postgres";
import { createLocalSqliteBackend } from "../src/backend/sqlite/local";
import { dispatch, type StatementSource } from "../src/backend/statements";
import { type GraphWriteFenceAcquisition } from "../src/backend/types";
import { ConfigurationError, StaleVersionError } from "../src/errors";
import { createSqlSchema } from "../src/query/compiler/schema";
import {
  enterOperation,
  kernelViewOf,
  openTransactionSession,
  type Operation,
  type ScopedStatementSource,
  withKernelStep,
} from "../src/store/operation-scope";
import {
  diagnoseFusedSchemaFenceNoRow,
  lockSchemaVersionForStoreWrite,
  runInWriteTransaction,
} from "../src/store/operations/write-transaction";
import {
  createRecordedGraphLockMemo,
  type GraphWriteLock,
  isKeyedGraphWriteLock,
  lockGraphWriteByCombinedFence,
  presentGraphWriteLock,
  uncapturedGraphWriteLock,
} from "../src/store/recorded-capture/clock";
import { withBackendRead } from "../src/store/statements";
import { requireDefined } from "../src/utils/presence";
import { disableTransactions } from "./test-utils";

const ACQUISITION = {
  isolation: "read_committed",
  fenceRow: "advanced",
} satisfies GraphWriteFenceAcquisition;

function isGraphWriteLock(value: unknown): value is GraphWriteLock {
  return typeof value === "object" && value !== null && "graphLocks" in value;
}

describe("tail fence evidence", () => {
  it("the step keeps its input source type", () => {
    const verifyTypes = (
      scoped: ScopedStatementSource,
      operation: Operation,
      plain: StatementSource,
    ): void => {
      withKernelStep(scoped, (stepSource) => {
        expectTypeOf(stepSource).toEqualTypeOf<ScopedStatementSource>();
      });
      withKernelStep(operation, (stepSource) => {
        expectTypeOf(stepSource).toEqualTypeOf<Operation>();
      });
      withKernelStep(plain, (stepSource) => {
        expectTypeOf(stepSource).toEqualTypeOf<StatementSource>();
      });
    };
    expectTypeOf(verifyTypes).toBeFunction();
  });
  it("T-O1 and T-O3: only acquired locks are keyed, and coordination is absent", async () => {
    const unkeyed = uncapturedGraphWriteLock();
    expect(isKeyedGraphWriteLock(unkeyed)).toBe(false);
    // @ts-expect-error Coordination is minted per command, not carried by a lock.
    expect(unkeyed.coordination).toBeUndefined();

    const { backend } = createLocalSqliteBackend();
    try {
      await backend.transaction(async (transaction) => {
        const operation = enterOperation(
          openTransactionSession(transaction, "adopted"),
        );
        const lock = requireDefined(
          await lockGraphWriteByCombinedFence(
            operation,
            "tail-keyed",
            () => Promise.resolve(ACQUISITION),
            undefined,
          ),
        );
        expect(isKeyedGraphWriteLock(lock)).toBe(true);
      });
    } finally {
      await backend.close();
    }
  });

  it("T-O2: the PGlite combined statement and mint share a kernel step", async () => {
    const client = await PGlite.create();
    try {
      await client.exec(generatePostgresDDL().join("\n\n"));
      await client.query(
        `INSERT INTO "typegraph_schema_versions"
          ("graph_id", "version", "schema_hash", "schema_doc", "created_at", "is_active")
         VALUES ($1, 1, 'hash', '{}', NOW(), TRUE)`,
        ["tail-step"],
      );
      const backend = createPostgresBackend(drizzlePglite(client), {
        vector: false,
      });
      await backend.transaction(async (transaction) => {
        const combined = requireDefined(
          transaction.lockSchemaVersionAndGraphWrite,
        );
        let acquired: GraphWriteFenceAcquisition | undefined;
        const recordingTransaction = deriveBackend(transaction, {
          lockSchemaVersionAndGraphWrite: async (params) => {
            const result = await combined(params);
            acquired = result;
            return result;
          },
        });
        const operation = enterOperation(
          openTransactionSession(recordingTransaction, "adopted"),
        );
        const sibling = enterOperation(
          openTransactionSession(recordingTransaction, "adopted"),
        );
        const callsAtStatement: unknown[] = [];
        const callsAfterStatement: unknown[] = [];
        const lock = requireDefined(
          await lockGraphWriteByCombinedFence(
            operation,
            "tail-step",
            async (stepSource) => {
              callsAtStatement.push(
                ...requireDefined(kernelViewOf(operation)).calls.keys(),
              );
              const acquisition = await dispatch(
                stepSource,
                "lockSchemaVersionAndGraphWrite",
                {
                  graphId: "tail-step",
                  expectedVersion: 1,
                  fenceRow: "advance",
                },
              );
              callsAfterStatement.push(
                ...requireDefined(kernelViewOf(operation)).calls.keys(),
              );
              return acquisition;
            },
            undefined,
          ),
        );
        expect(callsAtStatement).toHaveLength(1);
        expect(callsAfterStatement).toEqual(callsAtStatement);
        expect(kernelViewOf(operation)?.calls.size).toBe(0);
        expect(isKeyedGraphWriteLock(lock)).toBe(true);
        const decision = presentGraphWriteLock(
          operation,
          "tail-step",
          lock,
          "post-fence-commits",
        );
        expect(decision?.decision).toBe("admitted");
        const admittedAcquisition =
          decision?.decision === "admitted" ? decision.acquisition : undefined;
        expect(admittedAcquisition).toBe(acquired);
        expect(
          presentGraphWriteLock(
            sibling,
            "tail-step",
            lock,
            "post-fence-commits",
          ),
        ).toMatchObject({
          decision: "evidence-refused",
          refusal: { code: "EVIDENCE_OTHER_GENERATION" },
        });
      });
    } finally {
      await client.close();
    }
  }, 60_000);

  it("T-O2: the managed write frame sends its combined fence through its step source", async () => {
    const client = await PGlite.create();
    try {
      await client.exec(generatePostgresDDL().join("\n\n"));
      await client.query(
        `INSERT INTO "typegraph_schema_versions"
          ("graph_id", "version", "schema_hash", "schema_doc", "created_at", "is_active")
         VALUES ($1, 1, 'hash', '{}', NOW(), TRUE)`,
        ["tail-real-frame"],
      );
      const backend = createPostgresBackend(drizzlePglite(client), {
        vector: false,
      });
      await backend.transaction(async (transaction) => {
        const operation = enterOperation(
          openTransactionSession(transaction, "adopted"),
        );
        const actualBackend = operation.backend;
        const wrongBackend = deriveBackend(actualBackend, {
          lockSchemaVersionAndGraphWrite: () => {
            throw new Error("the frame dispatched outside its step source");
          },
        });
        Object.defineProperty(operation, "backend", {
          get(this: typeof operation): typeof actualBackend {
            return (
                this === operation &&
                  (kernelViewOf(operation)?.calls.size ?? 0) > 0
              ) ?
                wrongBackend
              : actualBackend;
          },
        });
        await runInWriteTransaction(
          {
            graphId: "tail-real-frame",
            schemaVersion: 1,
            historyEnabled: false,
            revisionTrackingEnabled: true,
            revisionSchema: createSqlSchema(backend.tableNames),
          },
          operation,
          (_frameOperation, lock) => {
            expect(isKeyedGraphWriteLock(lock)).toBe(true);
            return Promise.resolve();
          },
        );
      });
    } finally {
      await client.close();
    }
  }, 60_000);

  it("T-O4: an absent clear acquisition creates no lock or memo entry", async () => {
    const { backend } = createLocalSqliteBackend();
    try {
      await backend.transaction(async (transaction) => {
        const session = openTransactionSession(transaction, "adopted");
        const operation = enterOperation(session);
        const memo = createRecordedGraphLockMemo(session);
        const lock: GraphWriteLock | undefined =
          await lockGraphWriteByCombinedFence(
            operation,
            "tail-clear",
            () => Promise.resolve<undefined>(undefined),
            memo,
          );
        expect(memo.size).toBe(0);
        expect(lock).toBeUndefined();
        const tracked = requireDefined(
          await lockGraphWriteByCombinedFence(
            operation,
            "tail-clear",
            () => Promise.resolve(ACQUISITION),
            memo,
          ),
        );
        expect(isKeyedGraphWriteLock(tracked)).toBe(true);
        expect(memo.size).toBe(1);
      });
    } finally {
      await backend.close();
    }
  });

  it("T-O4: tracked PGlite store.clear mints one keyed lock without a capture memo", async () => {
    const client = await PGlite.create();
    try {
      await client.exec(generateVectorlessPostgresMigrationSQL());
      const backend = createPostgresBackend(drizzlePglite(client), {
        vector: false,
      });
      const Node = defineNode("ClearNode", {
        schema: z.object({ name: z.string() }),
      });
      const trackedGraph = defineGraph({
        id: "tail-clear-tracked",
        nodes: { Node: { type: Node } },
        edges: {},
      });
      const untrackedGraph = defineGraph({
        id: "tail-clear-untracked",
        nodes: { Node: { type: Node } },
        edges: {},
      });
      const tracked = createAdapterStore(trackedGraph, backend, {
        history: true,
      });
      const untracked = createAdapterStore(untrackedGraph, backend);
      const freeze = vi.spyOn(Object, "freeze");
      try {
        await tracked.clear();
        const trackedLocks = freeze.mock.results
          .map((result): unknown => result.value)
          .filter((value) => isGraphWriteLock(value));
        expect(trackedLocks).toHaveLength(1);
        expect(isKeyedGraphWriteLock(requireDefined(trackedLocks[0]))).toBe(
          true,
        );
        // T1: store.clear opens a fresh base session, without a capture memo.
        expect(trackedLocks[0]?.graphLocks).toBeUndefined();

        freeze.mockClear();
        await untracked.clear();
        expect(
          freeze.mock.results
            .map((result): unknown => result.value)
            .filter((value) => isGraphWriteLock(value)),
        ).toHaveLength(0);
      } finally {
        freeze.mockRestore();
      }
    } finally {
      await client.close();
    }
  }, 60_000);

  it("T-O5: the schema fence keeps its no-transaction refusal", async () => {
    const { backend } = createLocalSqliteBackend();
    try {
      const error = await lockSchemaVersionForStoreWrite(
        { graphId: "tail-schema", schemaVersion: 1 },
        disableTransactions(backend),
      ).catch((error_: unknown) => error_);
      expect(error).toBeInstanceOf(ConfigurationError);
      expect(error).toMatchObject({
        message:
          "Schema-managed Store writes require a transactional backend so schema changes and entity writes can share one fence.",
        details: {
          code: "SCHEMA_WRITE_FENCE_UNSUPPORTED",
          graphId: "tail-schema",
        },
      });
    } finally {
      await backend.close();
    }
  });

  it("T-O5: the schema fence keeps its missing-member refusal", async () => {
    const { backend } = createLocalSqliteBackend();
    try {
      const source = projectBackendWithout(backend, [
        "lockSchemaVersionForWrite",
      ]);
      const error = await lockSchemaVersionForStoreWrite(
        { graphId: "tail-schema", schemaVersion: 1 },
        source,
      ).catch((error_: unknown) => error_);
      expect(error).toBeInstanceOf(ConfigurationError);
      expect(error).toMatchObject({
        message:
          "This backend cannot fence schema-managed Store writes against a concurrent schema change.",
        details: {
          code: "SCHEMA_WRITE_FENCE_UNSUPPORTED",
          graphId: "tail-schema",
        },
      });
    } finally {
      await backend.close();
    }
  });

  it("T-O5: the no-row diagnosis keeps stale-version details", async () => {
    const { backend } = createLocalSqliteBackend();
    try {
      const source = deriveBackend(backend, {
        getActiveSchema: () => Promise.resolve<undefined>(undefined),
      });
      await expect(
        withBackendRead(source, (operation) =>
          diagnoseFusedSchemaFenceNoRow(
            { graphId: "tail-stale", schemaVersion: 2 },
            operation,
          ),
        ),
      ).rejects.toMatchObject({
        constructor: StaleVersionError,
        details: { graphId: "tail-stale", expected: 2, actual: 0 },
      });
    } finally {
      await backend.close();
    }
  });
});
