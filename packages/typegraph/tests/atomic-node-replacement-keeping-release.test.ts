/**
 * A custom operation strategy without the keeping claim release is not offered
 * the atomic replacement of a kind with claims.
 *
 * The atomic node replacement releases a node's claims twice: before its
 * claims (keeping nothing), and after its row statements, keeping the claims
 * it took. The second pass is what releases a claim a concurrent update of the
 * same node committed while the first pass waited (see
 * `buildAtomicNodeReplacementClaimReleaseWithSchemaFence`). A strategy written
 * before that pass existed has no builder for it, so its replacement executor
 * declares no released claim family, and the store's eligibility owner then
 * sends a kind with claims down the portable replacement path, whose release
 * follows its row write.
 *
 * REVERT CHECK: declaring `claimSupport.families` regardless of the member
 * fails the first case.
 */
import { sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";

import { type AtomicSqlProgramExecutor } from "../src/backend/capabilities/atomic-sql-program";
import {
  createCommonOperationFamilies,
  type OperationBackendBatchConfig,
} from "../src/backend/drizzle/operation-backend-core";
import {
  type CommonOperationStrategy,
  createSqliteOperationStrategy,
} from "../src/backend/drizzle/operations/strategy";
import { createSqliteTables } from "../src/backend/drizzle/schema/sqlite";
import { requireDefined } from "../src/utils/presence";

const BATCH_CONFIG: OperationBackendBatchConfig = {
  checkUniqueBatchChunkSize: 10,
  edgeInsertBatchSize: 10,
  edgeSchemaFencedInsertBatchSize: 10,
  findEdgesEndpointChunkSize: 10,
  getEdgesChunkSize: 10,
  getNodesChunkSize: 10,
  nodeInsertBatchSize: 10,
  nodeSchemaFencedInsertBatchSize: 10,
  uniqueDeleteChunkSize: 10,
  uniqueInsertBatchSize: 10,
};

const NO_PROGRAM: AtomicSqlProgramExecutor = {
  execute: () => {
    throw new Error("No program expected");
  },
};

function atomicMembers(strategy: CommonOperationStrategy) {
  return createCommonOperationFamilies({
    batchConfig: BATCH_CONFIG,
    commandSession: "root",
    nodeRowLocks: { kind: "row-lock" },
    execution: {
      compile: () => {
        throw new Error("No SQL expected");
      },
      execAll: () => Promise.resolve([]),
      execGet: () => Promise.resolve(undefined),
      execRun: () => Promise.resolve(),
    },
    atomicSqlProgramExecutor: NO_PROGRAM,
    schemaFenceLockClause: sql.raw(""),
    maxBindParameters: 999,
    operationStrategy: strategy,
    rowMappers: {
      toEdgeRow: () => {
        throw new Error("No edge rows expected");
      },
      toNodeRow: () => {
        throw new Error("No node rows expected");
      },
      toSchemaVersionRow: () => {
        throw new Error("No schema rows expected");
      },
      toUniqueRow: () => {
        throw new Error("No unique rows expected");
      },
    },
  }).atomic();
}

function replacementExecutor(strategy: CommonOperationStrategy) {
  return requireDefined(
    atomicMembers(strategy).executeAtomicNodeReplacementBatch,
  );
}

describe("the atomic replacement's keeping claim release", () => {
  const bundled = createSqliteOperationStrategy(
    createSqliteTables(),
    undefined,
  );

  it("a strategy without it declares no released claim family", () => {
    const {
      buildAtomicNodeReplacementClaimReleaseKeepingWithSchemaFence: _keeping,
      ...legacy
    } = bundled;
    const legacyStrategy: CommonOperationStrategy = legacy;

    expect(replacementExecutor(legacyStrategy).releasedClaimFamilies).toEqual(
      [],
    );
  });

  it("a strategy with it declares every family its claims support", () => {
    const executor = replacementExecutor(bundled);
    const families = requireDefined(executor.claimSupport).families;
    expect(executor.releasedClaimFamilies).toEqual(families);
    expect(families.length).toBeGreaterThan(0);
  });
});

describe("atomic programs over custom row-lock strategies", () => {
  it("withholds only the programs that depend on a missing endpoint lock builder", () => {
    const bundled = createSqliteOperationStrategy(
      createSqliteTables(),
      undefined,
    );
    const { buildLockEdgeBatchEndpointsWithSchemaFence: _lock, ...legacy } =
      bundled;
    const original = atomicMembers(bundled);
    const custom = atomicMembers(legacy);
    expect(original.executeAtomicEdgeBatch).toBeDefined();
    expect(original.executeAtomicEdgeMutationProgram).toBeDefined();
    expect(custom.executeAtomicEdgeBatch).toBeUndefined();
    expect(custom.executeAtomicEdgeMutationProgram).toBeUndefined();
    expect(custom.executeAtomicNodeReplacementBatch).toBeDefined();
  });

  it("withholds the node delete rather than run the one-snapshot delete under row locks", () => {
    const bundled = createSqliteOperationStrategy(
      createSqliteTables(),
      undefined,
    );
    const { lockedNodeDelete: _delete, ...legacy } = bundled;
    const legacyStrategy: CommonOperationStrategy = legacy;
    expect(atomicMembers(bundled).executeAtomicNodeDeleteBatch).toBeDefined();
    const custom = atomicMembers(legacyStrategy);
    expect(custom.executeAtomicNodeDeleteBatch).toBeUndefined();
    expect(custom.executeAtomicNodeReplacementBatch).toBeDefined();
  });
});
