/**
 * The read key set: `ReadDispatchKey`, derived in `src/backend/member-access.ts`
 * from the same tables `backendMemberAccess` reads, equals this literal, and
 * the literal equals what `backendMemberAccess` says at run time for every
 * frozen dispatch key.
 */
import { describe, expect, expectTypeOf, it } from "vitest";

import {
  backendMemberAccess,
  type ReadDispatchKey,
} from "../src/backend/member-access";
import { FROZEN_DISPATCH_KEYS } from "./kernel/frozen-keys";

const READ_DISPATCH_KEYS = [
  "assertBaseSchemaCurrent",
  "assertRuntimeContributionsInitialized",
  "assertVectorSlotInitialized",
  "assertVectorSlotsInitialized",
  "catalog.columnTypes",
  "catalog.dropInvalidIndex",
  "catalog.indexStates",
  "catalog.tableExists",
  "catalog.tablesExist",
  "checkUnique",
  "checkUniqueBatch",
  "countEdgesAtEndpoint",
  "countEdgesByKind",
  "countNodesByKind",
  "edgeExistsBetween",
  "findActiveEdgesBySourceV1",
  "findEdgesAcrossKinds",
  "findEdgesByEndpointSet",
  "findEdgesByHeterogeneousEndpointSet",
  "findEdgesByKind",
  "findEdgesByMatchIdentity",
  "findEdgesConnectedTo",
  "findEdgesConnectedToNodes",
  "findNodesAcrossKinds",
  "findNodesByKind",
  "fulltextSearch",
  "getActiveSchema",
  "getAllKindRemovals",
  "getContributionMaterialization",
  "getEdge",
  "getEdges",
  "getIndexMaterialization",
  "getIndexMaterializations",
  "getNode",
  "getNodes",
  "getPendingKindRemovals",
  "getReconciliationMarker",
  "getSchemaVersion",
  "hybridSearch",
  "identityTableDdl",
  "lineage.changesSince",
  "lineage.revision",
  "probeContributions",
  "readConstraintFenceViolations",
  "recordedTableDdl",
  "recordedTime.revisionNow",
  "revisionChangesJournalReady",
  "tableExists",
  "vectorSearch",
  "verifyContributions",
] as const;

/** The backend member a dispatch key reads: a bag key reads its bag. */
function rootMember(key: string): string {
  const separator = key.indexOf(".");
  return separator === -1 ? key : key.slice(0, separator);
}

describe("ReadDispatchKey", () => {
  it("equals the committed read key set", () => {
    expectTypeOf<
      (typeof READ_DISPATCH_KEYS)[number]
    >().toEqualTypeOf<ReadDispatchKey>();
  });

  it("is sorted", () => {
    expect([...READ_DISPATCH_KEYS]).toEqual(READ_DISPATCH_KEYS.toSorted());
  });

  it("holds exactly the frozen dispatch keys backendMemberAccess classifies read", () => {
    const committed = new Set<string>(READ_DISPATCH_KEYS);
    const differing = FROZEN_DISPATCH_KEYS.filter(
      (key) =>
        (backendMemberAccess(rootMember(key)) === "read") !==
        committed.has(key),
    );
    expect(differing).toEqual([]);
  });

  it("names only frozen dispatch keys", () => {
    const frozen = new Set<string>(FROZEN_DISPATCH_KEYS);
    expect(READ_DISPATCH_KEYS.filter((key) => !frozen.has(key))).toEqual([]);
  });
});
