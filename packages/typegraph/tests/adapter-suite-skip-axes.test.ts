/**
 * I6 baseline ratchet — records `tests/backends/adapter-test-suite.ts`'s
 * three skip axes (member-presence guards, the `skipRawQueries` option, and
 * the unguarded transaction group) as measured today, both directions, so a
 * new guard, a split conjunction, a new capability-member read (however its
 * receiver is spelled — see `adapter-suite-skip-axis-scan.ts`), or a renamed
 * option all fail loudly instead of silently widening what the kit can skip
 * unnoticed.
 */
import { describe, expect, it } from "vitest";

import {
  scanAdapterSuiteSkipAxes,
  scanCapabilityReadLinesFromSource,
} from "./adapter-suite-skip-axis-scan";
import { type SymbolSiteSpec } from "./guards/ast-symbol-key";

const ADAPTER_SUITE_FILE = "tests/backends/adapter-test-suite.ts";

type RecordedMemberGuard = SymbolSiteSpec &
  Readonly<{
    members: readonly string[];
    form: "single" | "conjunction";
  }>;

/**
 * Symbol-keyed skip-axis inventory for `tests/backends/adapter-test-suite.ts`.
 * Keyed by `(file, enclosing symbol path, site kind, ordinal)` so line-number
 * drift does not rot the pin while adding, removing, or renaming a site fails.
 */
const RECORDED_GUARDS: readonly RecordedMemberGuard[] = [
  {
    file: ADAPTER_SUITE_FILE,
    symbol:
      'createAdapterTestSuite/describe("Node Operations")/it("keeps a transaction usable after insertNodeIfAbsent finds an occupied slot")',
    kind: "single",
    ordinal: 1,
    fingerprint: "if (backend.insertNodeIfAbsent === undefined) return;",
    members: ["insertNodeIfAbsent"],
    form: "single",
  },
  {
    file: ADAPTER_SUITE_FILE,
    symbol:
      'createAdapterTestSuite/describe("Node Operations")/it("supports insertNodeNoReturn when available")',
    kind: "single",
    ordinal: 1,
    fingerprint: "if (backend.insertNodeNoReturn === undefined) return;",
    members: ["insertNodeNoReturn"],
    form: "single",
  },
  {
    file: ADAPTER_SUITE_FILE,
    symbol:
      'createAdapterTestSuite/describe("Node Operations")/it("supports insertNodesBatch when available")',
    kind: "single",
    ordinal: 1,
    fingerprint: "if (backend.insertNodesBatch === undefined) return;",
    members: ["insertNodesBatch"],
    form: "single",
  },
  {
    file: ADAPTER_SUITE_FILE,
    symbol:
      'createAdapterTestSuite/describe("Node Operations")/it("supports insertNodesBatchReturning when available")',
    kind: "single",
    ordinal: 1,
    fingerprint: "if (backend.insertNodesBatchReturning === undefined) return;",
    members: ["insertNodesBatchReturning"],
    form: "single",
  },
  {
    file: ADAPTER_SUITE_FILE,
    symbol:
      'createAdapterTestSuite/describe("Node Operations")/it("supports getNodes when available")',
    kind: "single",
    ordinal: 1,
    fingerprint: "if (backend.getNodes === undefined) return;",
    members: ["getNodes"],
    form: "single",
  },
  {
    file: ADAPTER_SUITE_FILE,
    symbol:
      'createAdapterTestSuite/describe("Edge Operations")/it("supports insertEdgeNoReturn when available")',
    kind: "single",
    ordinal: 1,
    fingerprint: "if (backend.insertEdgeNoReturn === undefined) return;",
    members: ["insertEdgeNoReturn"],
    form: "single",
  },
  {
    file: ADAPTER_SUITE_FILE,
    symbol:
      'createAdapterTestSuite/describe("Edge Operations")/it("supports insertEdgesBatch when available")',
    kind: "single",
    ordinal: 1,
    fingerprint: "if (backend.insertEdgesBatch === undefined) return;",
    members: ["insertEdgesBatch"],
    form: "single",
  },
  {
    file: ADAPTER_SUITE_FILE,
    symbol:
      'createAdapterTestSuite/describe("Edge Operations")/it("supports insertEdgesBatchReturning when available")',
    kind: "single",
    ordinal: 1,
    fingerprint: "if (backend.insertEdgesBatchReturning === undefined) return;",
    members: ["insertEdgesBatchReturning"],
    form: "single",
  },
  {
    file: ADAPTER_SUITE_FILE,
    symbol:
      'createAdapterTestSuite/describe("Edge Operations")/it("supports getEdges when available")',
    kind: "single",
    ordinal: 1,
    fingerprint: "if (backend.getEdges === undefined) return;",
    members: ["getEdges"],
    form: "single",
  },
  {
    file: ADAPTER_SUITE_FILE,
    symbol:
      'createAdapterTestSuite/describe("Query Execution")/it("supports compileSql when available")',
    kind: "single",
    ordinal: 1,
    fingerprint: "if (backend.compileSql === undefined) return;",
    members: ["compileSql"],
    form: "single",
  },
  {
    file: ADAPTER_SUITE_FILE,
    symbol:
      'createAdapterTestSuite/describe("Query Execution")/it("supports executeRaw with compiled SQL when available")',
    kind: "conjunction",
    ordinal: 1,
    fingerprint:
      "if (backend.compileSql === undefined || backend.executeRaw === undefined) return;",
    members: ["compileSql", "executeRaw"],
    form: "conjunction",
  },
];

const RECORDED_OPTION_AXIS_SITES: readonly SymbolSiteSpec[] = [
  {
    file: ADAPTER_SUITE_FILE,
    symbol: "TestSuiteOptions",
    kind: "skipRawQueries",
    ordinal: 1,
    fingerprint: "skipRawQueries?: boolean;",
  },
  {
    file: ADAPTER_SUITE_FILE,
    symbol: "createAdapterTestSuite",
    kind: "skipRawQueries",
    ordinal: 1,
    fingerprint: "skipRawQueries = false",
  },
  {
    file: ADAPTER_SUITE_FILE,
    symbol: "createAdapterTestSuite",
    kind: "skipRawQueries",
    ordinal: 2,
    fingerprint: "!skipRawQueries",
  },
];

const RECORDED_UNGUARDED_TRANSACTION_CALL_SITES: readonly SymbolSiteSpec[] = [
  {
    file: ADAPTER_SUITE_FILE,
    symbol:
      'createAdapterTestSuite/describe("Node Operations")/it("keeps a transaction usable after insertNodeIfAbsent finds an occupied slot")',
    kind: "backend.transaction",
    ordinal: 1,
    fingerprint:
      'backend.transaction(async (transaction) => { const result = await requireDefined(transaction.insertNodeIfAbsent)({ ...params, props: { name: "Duplicate" } }); expect(result).toBeUndefined(); const existing = await transaction.getNode(params.graphId, params.kind, params.id); expect(requireDefined(existing).deleted_at).toBeUndefined(); })',
  },
  {
    file: ADAPTER_SUITE_FILE,
    symbol:
      'createAdapterTestSuite/describe("Transaction Operations")/it("commits successful transactions")',
    kind: "backend.transaction",
    ordinal: 1,
    fingerprint:
      'backend.transaction(async (tx) => { await tx.insertNode({ graphId: "test_graph", kind: "Person", id: "person-1", props: { name: "Alice" } }); await tx.insertNode({ graphId: "test_graph", kind: "Person", id: "person-2", props: { name: "Bob" } }); })',
  },
  {
    file: ADAPTER_SUITE_FILE,
    symbol:
      'createAdapterTestSuite/describe("Transaction Operations")/it("rolls back failed transactions")',
    kind: "backend.transaction",
    ordinal: 1,
    fingerprint:
      'backend.transaction(async (tx) => { await tx.insertNode({ graphId: "test_graph", kind: "Person", id: "person-1", props: { name: "Alice" } }); throw new Error("Simulated failure"); })',
  },
  {
    file: ADAPTER_SUITE_FILE,
    symbol:
      'createAdapterTestSuite/describe("Transaction Operations")/it("returns value from successful transaction")',
    kind: "backend.transaction",
    ordinal: 1,
    fingerprint:
      'backend.transaction(async (tx) => { const node = await tx.insertNode({ graphId: "test_graph", kind: "Person", id: "person-1", props: { name: "Alice" } }); return node.id; })',
  },
  {
    file: ADAPTER_SUITE_FILE,
    symbol:
      'createAdapterTestSuite/describe("Transaction Operations")/it("supports mixed operations in transaction")',
    kind: "backend.transaction",
    ordinal: 1,
    fingerprint:
      'backend.transaction(async (tx) => { await tx.insertNode({ graphId: "test_graph", kind: "Person", id: "person-1", props: { name: "Alice" } }); await tx.insertNode({ graphId: "test_graph", kind: "Company", id: "company-1", props: { name: "Acme" } }); await tx.insertEdge({ graphId: "test_graph", id: "edge-1", kind: "worksAt", fromKind: "Person", fromId: "person-1", toKind: "Company", toId: "company-1", props: { role: "Engineer" } }); await tx.insertUnique({ graphId: "test_graph", nodeKind: "Person", constraintName: "name_unique", key: "Alice", nodeId: "person-1", concreteKind: "Person" }); })',
  },
];

describe("adapter suite skip axes", () => {
  it("has the recorded eleven guards (ten single, one conjunction), both directions", () => {
    const inventory = scanAdapterSuiteSkipAxes();

    expect(inventory.guards.length).toBe(11);
    expect(inventory.guards.map(({ line: _line, ...guard }) => guard)).toEqual(
      RECORDED_GUARDS,
    );

    const singleGuards = inventory.guards.filter(
      (guard) => guard.form === "single",
    );
    const conjunctionGuards = inventory.guards.filter(
      (guard) => guard.form === "conjunction",
    );
    expect(singleGuards.length).toBe(10);
    expect(conjunctionGuards.length).toBe(1);
  });

  // The population ratchet — line-insensitive.
  it("names exactly eleven distinct guarded members, both directions", () => {
    const inventory = scanAdapterSuiteSkipAxes();
    const scannedMembers = new Set(
      inventory.guards.flatMap((guard) => guard.members),
    );
    const recordedMembers = new Set(
      RECORDED_GUARDS.flatMap((guard) => guard.members),
    );

    expect(scannedMembers.size).toBe(11);
    for (const member of scannedMembers) {
      expect(
        recordedMembers.has(member),
        `unrecorded guarded member: ${member}`,
      ).toBe(true);
    }
    for (const member of recordedMembers) {
      expect(
        scannedMembers.has(member),
        `recorded member no longer guarded: ${member}`,
      ).toBe(true);
    }
  });

  it("has the recorded skipRawQueries option-axis sites", () => {
    const inventory = scanAdapterSuiteSkipAxes();
    expect(
      inventory.optionAxisSites.map(({ line: _line, ...site }) => site),
    ).toEqual(RECORDED_OPTION_AXIS_SITES);
  });

  it("reads no capability member (AST-scanned property access off backend.capabilities)", () => {
    const inventory = scanAdapterSuiteSkipAxes();
    expect(inventory.capabilityReadLines).toEqual([]);
  });

  it("has the recorded unguarded transaction call lines", () => {
    const inventory = scanAdapterSuiteSkipAxes();
    expect(
      inventory.unguardedTransactionCallSites.map(
        ({ line: _line, ...site }) => site,
      ),
    ).toEqual(RECORDED_UNGUARDED_TRANSACTION_CALL_SITES);
  });
});

/**
 * Fixture-based regression coverage for the capability-read axis's receiver
 * resolution. `scanAdapterSuiteSkipAxes()` alone can only ever prove the
 * REAL adapter suite reads no capability member today — it can never prove
 * the scanner would catch one if it appeared, since the suite has none. Each
 * of these forms was, at some point, an evasion: a direct
 * `backend.capabilities` access is the baseline the other three must match.
 */
describe("capability read line detection (fixture)", () => {
  it("catches a direct property access", () => {
    const lines = scanCapabilityReadLinesFromSource(
      "if (backend.capabilities.returning === false) return;",
    );
    expect(lines).toEqual([1]);
  });

  it("catches an optional-chained property access", () => {
    const lines = scanCapabilityReadLinesFromSource(
      "if (backend.capabilities?.returning === false) return;",
    );
    expect(lines).toEqual([1]);
  });

  it("catches a destructure directly off backend.capabilities", () => {
    const lines = scanCapabilityReadLinesFromSource(
      "const { returning } = backend.capabilities;",
    );
    expect(lines).toEqual([1]);
  });

  it("catches a property access through a local alias assigned from backend.capabilities", () => {
    const lines = scanCapabilityReadLinesFromSource(
      ["const caps = backend.capabilities;", "caps.returning;"].join("\n"),
    );
    expect(lines).toEqual([2]);
  });

  it("catches a property access through a receiver destructured off backend", () => {
    const lines = scanCapabilityReadLinesFromSource(
      [
        "const { capabilities } = backend;",
        "if (capabilities.returning === false) return;",
      ].join("\n"),
    );
    expect(lines).toEqual([2]);
  });

  it("reports no false positive for an unrelated capabilities-named local", () => {
    const lines = scanCapabilityReadLinesFromSource(
      [
        "const capabilities = { returning: true };",
        "capabilities.returning;",
      ].join("\n"),
    );
    expect(lines).toEqual([]);
  });
});
