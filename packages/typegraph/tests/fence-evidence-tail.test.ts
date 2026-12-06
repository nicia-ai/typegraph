import { PGlite } from "@electric-sql/pglite";
import { drizzle as drizzlePglite } from "drizzle-orm/pglite";
import { describe, expect, expectTypeOf, it } from "vitest";

import {
  deriveBackend,
  projectBackendWithout,
} from "../src/backend/derive-backend";
import { generatePostgresDDL } from "../src/backend/drizzle/ddl";
import { createPostgresBackend } from "../src/backend/postgres";
import { createLocalSqliteBackend } from "../src/backend/sqlite/local";
import { dispatch, type StatementSource } from "../src/backend/statements";
import { type GraphWriteFenceAcquisition } from "../src/backend/types";
import { ConfigurationError, StaleVersionError } from "../src/errors";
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
} from "../src/store/operations/write-transaction";
import {
  createRecordedGraphLockMemo,
  type GraphWriteLock,
  isKeyedGraphWriteLock,
  lockGraphWriteByCombinedFence,
  presentGraphWriteLock,
  uncapturedGraphWriteLock,
} from "../src/store/recorded-capture/clock";
import { requireDefined } from "../src/utils/presence";
import { disableTransactions } from "./test-utils";

const ACQUISITION = {
  isolation: "read_committed",
  fenceRow: "advanced",
} satisfies GraphWriteFenceAcquisition;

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
        const operation = enterOperation(openTransactionSession(transaction));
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
          openTransactionSession(recordingTransaction),
        );
        const sibling = enterOperation(
          openTransactionSession(recordingTransaction),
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

  it("T-O4: an absent clear acquisition creates no lock or memo entry", async () => {
    const { backend } = createLocalSqliteBackend();
    try {
      await backend.transaction(async (transaction) => {
        const session = openTransactionSession(transaction);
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
        diagnoseFusedSchemaFenceNoRow(
          { graphId: "tail-stale", schemaVersion: 2 },
          source,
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
