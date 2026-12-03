import { describe, expect, it } from "vitest";

import {
  createCommonOperationFamilies,
  type OperationBackendBatchConfig,
} from "../src/backend/drizzle/operation-backend-core";
import {
  type CommonOperationStrategy,
  createSqliteOperationStrategy,
} from "../src/backend/drizzle/operations/strategy";
import { createSqliteTables } from "../src/backend/drizzle/schema/sqlite";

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

function readMembers(strategy: CommonOperationStrategy) {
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
  }).read();
}

describe("optional operation read compatibility", () => {
  it("omits optional reads when a custom strategy has no builders", () => {
    const bundled = createSqliteOperationStrategy(
      createSqliteTables(),
      undefined,
    );
    const {
      buildFindNodesAcrossKinds,
      buildFindEdgesAcrossKinds,
      buildFindActiveEdgesBySourceV1,
      buildFindEdgesByMatchIdentity,
      ...legacy
    } = bundled;
    expect(buildFindNodesAcrossKinds).toBeTypeOf("function");
    expect(buildFindEdgesAcrossKinds).toBeTypeOf("function");
    expect(buildFindActiveEdgesBySourceV1).toBeTypeOf("function");
    expect(buildFindEdgesByMatchIdentity).toBeTypeOf("function");
    const legacyStrategy: CommonOperationStrategy = legacy;

    const legacyBackend = readMembers(legacyStrategy);
    expect(legacyBackend.findNodesAcrossKinds).toBeUndefined();
    expect(legacyBackend.findEdgesAcrossKinds).toBeUndefined();
    expect(legacyBackend.findActiveEdgesBySourceV1).toBeUndefined();
    expect(legacyBackend.findEdgesByMatchIdentity).toBeUndefined();

    const bundledBackend = readMembers(bundled);
    expect(bundledBackend.findNodesAcrossKinds).toBeTypeOf("function");
    expect(bundledBackend.findEdgesAcrossKinds).toBeTypeOf("function");
    expect(bundledBackend.findActiveEdgesBySourceV1).toBeTypeOf("function");
    expect(bundledBackend.findEdgesByMatchIdentity).toBeTypeOf("function");
  });
});
