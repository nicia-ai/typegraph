/**
 * THE LIVE ACCESS-INVENTORY RATCHET (I6, T21) — the live counterpart to
 * `tests/capability-operation-cover.test.ts` (T11b), which is pinned to the
 * CHECKED-IN baseline fixture and never re-scans the tree. This
 * suite calls `scanBundleMemberAccesses` directly and pins every one of the
 * six classes it partitions `src/**`'s `OptionalGraphBackendMember` accesses
 * into, so a scattered read that regresses I6's "no new pilot residue"
 * invariant — or a `deferred` ceiling a future change quietly exceeds (T21)
 * — fails here, not just in a human's re-reading of the registry.
 *
 * Every pinned constant below is re-derived from the scan itself, published
 * in the batch report alongside the reproduction command
 * (`node --import tsx scripts/bundle-member-access-scan.ts`), never
 * hand-adjusted to make a number agree with prose.
 */
import { readFileSync } from "node:fs";
import path from "node:path";

import ts from "typescript";
import { describe, expect, it } from "vitest";

import {
  classifyAccess,
  EXCLUDED_ACCESS_SITES,
  GUARDED_FACADE_SITES,
  isGuardedFacadeSite,
  NOT_AN_ACCESS_SITES,
  rewiringKey,
  scanBundleMemberAccesses,
  STATICALLY_REQUIRED_SITES,
} from "../scripts/bundle-member-access-scan";
import {
  type ReasonedUnbundledMember,
  UNBUNDLED_OPTIONAL_MEMBERS,
} from "../src/backend/capabilities/bundle-registry";

const PILOT_COUNT = 0;
const GUARDED_FACADE_COUNT = 1;
const GUARDED_FACADE_KEYS = [
  "graph-merge/store-operation.ts:551#executeStatement",
] as const;
const ANNOTATED_RESIDUE_COUNT = 6;
const ANNOTATED_RESIDUE_PAIR_COUNT = 3;
const STATICALLY_REQUIRED_COUNT = 2;
// Adopted identity evolution adds a Store DDL-factory handoff and a same-session
// catalog-driven provisioning decision, both guarded before schema commit.
// Exact-session heterogeneous node upserts add six guarded accesses across
// Store dispatch and recorded wrappers: 96 -> 102.
// Namespace forks inspect the backend's physical table names once before
// creating an isolated schema, raising the reasoned floor to 103.
// Readiness-first journal installation adds one guarded backend member access.
// The managed PostgreSQL copy checks target names and guards five optional
// schema-writing ports before handing its backend to a fixed-schema Store.
// Candidate one-active and durable edge identity planning add four accesses.
// The graph storage inventory resolves the graph-relation names once and reads
// the session isolation expression once: 123 -> 125.
// `rollbackSchema` reads the optional preflight flip once; edge acyclicity
// and composition tightening add four table-name reads: 125 -> 130.
// The managed PostgreSQL copy guards the preflight-carrying version flip
// beside its five other schema-writing ports: 130 -> 131.
// Reopening a durable working copy below the current base schema checks and
// calls adoptBaseSchema (+2), and the tightening probe reads its acyclic and
// composition relations through one table-name read (-1): 131 -> 132.
// Recorded pruning requires one backend-owned base-schema assertion: 132 -> 133.
// Lineage source selection reads the backend's own `lineage` once: 133 -> 132.
// Node bulkHardDelete (#460) reads the optional `findEdgesConnectedToNodes`
// once, in its connected-edge read: 132 -> 133.
// The recorded write overlay reads each schema-fenced node insert member once,
// to register it as the delegate its wrapper admits: 133 -> 131.
// The statement facade's facts forwarder reads `tableNames`, `fenceSql`,
// `catalog` and `recordedTime` once each for its callers: 131 -> 135.
// The CORE statement-facade conversion probes and then dispatches four members
// a hoisted local read once (the two schema-fenced node inserts and the two
// schema write locks): 135 -> 139.
// The schema, graph-template, recorded-anchor and identity-provisioning
// statement-facade conversions probe each optional member with hasStatement
// and then dispatch it by key, two reads where one was: 139 -> 152.
// The Store, materialization and graph-merge statement-facade conversions
// probe and then dispatch the same way, and the Store's clear decisions and
// index materialization dispatch `catalog.*` ports by key: 152 -> 166.
// Session capture through override tables deletes the recorded write
// overlay's own reads of the schema-fenced node inserts and the
// heterogeneous node upsert: 166 -> 162.
// The node write pipeline's statement-facade conversion probes and then
// dispatches `findEdgesConnectedToNodes`: 162 -> 163.
// Kind-removal provisioning moves behind the shared focused status-table
// provisioner, and the recorded-capture isolation guard reads `fenceSql` from
// its source's facts once: 163 -> 161.
const REASONED_FLOOR = 161;
// Cached projection/relation rows and scalar terminals use executeRaw through
// the rawStatementReuse bundle; bulk import also adds one endpoint-set read.
// Adopted vector evolution checks the root capability before fencing and
// invokes the adopted same-session facet only when the plan owes a slot.
// The resolved-node batch update reads its optional port at five guarded call
// sites and reserves one additional access in its declared ceiling.
// Namespace fork provisioning probes the fulltext/vector strategy and DDL
// executor once each, within their existing declared ceilings.
// IVFFlat materialization drops an unrecorded leftover index before building
// it, one guarded dropVectorIndex read: 228 -> 229 live, 229 -> 230 declared.
// The managed PostgreSQL copy uses its own ledger DDL executor, validates the
// source and reopened allocation vector strategies, and verifies allocation
// vector operations before exposing either copy.
// Ledger creation and its legacy-column migration now use one transaction
// session, removing two optional executeDdl accesses from the live scan. The
// control backend no longer needs an executeDdl gate, removing a third.
// The managed PostgreSQL copy decides "binds its allocation vector strategy"
// in one predicate shared by clone, reopen, and makeBackend connections, so the
// two inline copies collapse and makeBackend adds one disabled-vector probe.
// The graph storage inventory and the namespace fork's fulltext provisioning
// check each add one guarded strategy access: 236 -> 238 live, 241 -> 243
// declared.
// The composition cascade and unattached-part read each add one heterogeneous
// endpoint-set read: 238 -> 240 live, 243 -> 245 declared.
// Same-kind soft-delete sets go through one dispatcher, so the edge write
// pipeline reads the optional `deleteEdgesBatch` once instead of twice:
// 240 -> 239 live; its declared ceiling is unchanged.
// Node bulkHardDelete (#460) adds `hardDeleteNodesBatch`: its one call site
// in the node write pipeline plus a guard and a call in each recorded-capture
// write overlay, declared at its live count: 239 -> 244 live, 245 -> 250
// declared. Its batch embedding delete shares the batch sync's
// `deleteEmbedding`/`deleteEmbeddingBatch` choice, so those counts hold.
// Set updates share one sidecar preflight between entry and execution.
// That removes one duplicate access to each of the four fulltext and four
// vector members, without widening their individual ceilings.
// The insert dispatcher captures each optional node insert member once and
// calls that exact member for refusal proof: 236 -> 232 live.
// The recorded write overlay reads its optional delegate member once to
// register the wrapper that admits it: 232 -> 231 live.
// The statement facade's facts forwarder reads `compileSql`,
// `fulltextStrategy` and `vectorStrategy` once each for its callers, declared
// at one each: 231 -> 234 live, 250 -> 253 declared.
// The insert dispatcher probes and then dispatches each optional node insert
// member (four reads become eight), and the write session probes and then
// dispatches the durable edge batch insert (ceiling 8 -> 9): 234 -> 239 live,
// 253 -> 254 declared.
// The query-builder and schema statement-facade conversions probe and then
// dispatch `executeRaw` and the three contribution/vector-slot assertions, and
// read `compileSql` through `operationFacts` on each template path; import
// probes and dispatches the heterogeneous endpoint-set read and trusted
// import: 239 -> 257 live, 254 -> 272 declared.
// The Store boot and provisioning, embedding-sync, index-materialization and
// namespace-fork conversions probe and then dispatch their optional members:
// 257 -> 266 live, 272 -> 277 declared.
// Session capture through override tables deletes the recorded write
// overlay's destructured and wrapped write members and the raw write guard's
// executeDdl read, within the existing ceilings: 266 -> 244 live.
// The edge and node write-path conversions probe and then dispatch the
// heterogeneous endpoint-set read (three sites, ceiling 10 -> 13) and the
// optional batch delete, hard delete and resolved-node update members within
// their ceilings: 244 -> 251 live, 277 -> 280 declared.
// The lineage session over a source dispatches `executeRaw` by key, and the
// composition-cascade endpoint-set read probes and then dispatches its member:
// 251 -> 253 live, 280 -> 282 declared.
// Two set-update resolutions replace four presence/dispatch reads: 255 -> 253 live.
const DEFERRED_LIVE_TOTAL = 253;
const DEFERRED_DECLARED_TOTAL = 282;
const EXCLUDED_COUNT = 5;
// Lineage source selection reads the backend's own `lineage` once instead of
// twice (the read-set fence binds it for its key-delta filter): 387 -> 386.
// One `deleteEdgesBatch` read left the edge write pipeline: 386 -> 385.
// Node bulkHardDelete (#460): one `findEdgesConnectedToNodes` and five
// `hardDeleteNodesBatch` reads: 385 -> 391.
// The shared set-update preflight removes eight duplicate reads: 391 -> 383.
// Capturing the four optional node insert members removes four duplicate reads.
// The recorded write overlay reads three optional members once each: 379 -> 376.
// The statement facade's facts forwarder reads seven members once each:
// 376 -> 383. The CORE statement-facade conversion adds one probe read at
// each of nine hoisted sites: 383 -> 392. The query-builder, schema,
// recorded-anchor and identity/interchange statement-facade conversions add
// thirteen reasoned and eighteen deferred reads: 392 -> 423. The Store,
// materialization and graph-merge conversions add fourteen reasoned, nine
// deferred and one guarded-facade read: 423 -> 447. Session capture through
// override tables removes the recorded write overlay's 25 member reads and
// the raw write guard's executeStatement and executeDdl reads: 447 -> 420.
// The edge and node write-path conversions add one reasoned and seven
// deferred probe reads: 420 -> 428.
// Two set-update resolutions replace four scanned reads: 430 -> 428.
const TOTAL_ROW_COUNT = 428;
const ANNOTATED_RESIDUE_KEYS = [
  "backend/migrate-recorded-time.ts:171#executeStatement",
  "backend/migrate-recorded-time.ts:178#executeStatement",
  "identity/sql-target.ts:75#executeStatement",
  "identity/sql-target.ts:129#executeStatement",
  "store/recorded-capture/guards.ts:78#executeStatement",
  "store/recorded-capture/guards.ts:99#executeStatement",
] as const;

function rowKey(
  row: Readonly<{ file: string; line: number; member: string }>,
): string {
  return `${row.file}:${row.line}#${row.member}`;
}

function pairKey(row: Readonly<{ file: string; member: string }>): string {
  return `${row.file}#${row.member}`;
}

function readSourceFile(sourceRelativePath: string): string {
  return readFileSync(
    path.join(import.meta.dirname, "..", "src", sourceRelativePath),
    "utf8",
  );
}

function dispatchNode(sourceText: string): ts.CallExpression {
  const source = ts.createSourceFile(
    "guarded-facade-fixture.ts",
    sourceText,
    ts.ScriptTarget.Latest,
    true,
  );
  let found: ts.CallExpression | undefined;
  function visit(node: ts.Node): void {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "dispatch"
    ) {
      found = node;
    }
    ts.forEachChild(node, visit);
  }
  ts.forEachChild(source, visit);
  if (found === undefined) throw new Error("No dispatch in fixture");
  return found;
}

describe("live bundle member access scan (I6, T21)", () => {
  // Resolved once, at collection time — the same pattern
  // `tests/backend-derivation-population.test.ts` uses for its own
  // ts.Program-backed scan. Building the program costs a couple of seconds;
  // paying that cost inside the FIRST `it()` risked the default 5s per-test
  // budget under file-parallel load, even though `scanBundleMemberAccesses`
  // itself memoizes.
  const scan = scanBundleMemberAccesses();

  it("counts a literal statementMember key but ignores a variable bundle key", () => {
    const guardedClaimReads = scan.rows.filter(
      (row) =>
        row.file === "store/claims/edge-claims.ts" &&
        row.member === "claimEdgeCardinalityGuarded",
    );
    expect(guardedClaimReads).toHaveLength(1);
    expect(guardedClaimReads[0]?.arm).toBe("facade");

    const bindingLine =
      readSourceFile("backend/capabilities/bind.ts")
        .split("\n")
        .findIndex((line) => line.includes("statementMembers(source, names)")) +
      1;
    expect(bindingLine).toBeGreaterThan(0);
    expect(
      scan.rows.filter(
        (row) =>
          row.file === "backend/capabilities/bind.ts" &&
          row.line === bindingLine,
      ),
    ).toEqual([]);
  });

  it("counts the two literal set-update accessor keys", () => {
    expect(
      scan.rows
        .filter(
          (row) =>
            row.file === "store/operations/node-write-pipeline.ts" &&
            (row.member === "updateNodeSet" ||
              row.member === "compareAndSetNode"),
        )
        .map((row) => row.member),
    ).toEqual(["compareAndSetNode", "updateNodeSet"]);
  });

  it("guards only declared facade sites whose enclosing function calls the guard", () => {
    expect(GUARDED_FACADE_SITES).toEqual([
      expect.objectContaining({
        file: "graph-merge/store-operation.ts",
        member: "executeStatement",
        guard: "requireOperationStatementMembers",
      }),
    ]);

    const guarded = dispatchNode(
      'function run(source: object) { requireOperationStatementMembers(source); dispatch(source, "executeStatement"); }',
    );
    const unguarded = dispatchNode(
      'function run(source: object) { dispatch(source, "executeStatement"); }',
    );
    const guardInAnotherFunction = dispatchNode(
      'function run(source: object) { function elsewhere() { requireOperationStatementMembers(source); } dispatch(source, "executeStatement"); }',
    );
    const file = "graph-merge/store-operation.ts";
    expect(isGuardedFacadeSite(file, "executeStatement", guarded)).toBe(true);
    expect(isGuardedFacadeSite(file, "executeStatement", unguarded)).toBe(
      false,
    );
    expect(
      isGuardedFacadeSite(file, "executeStatement", guardInAnotherFunction),
    ).toBe(false);
    expect(
      isGuardedFacadeSite("store/other.ts", "executeStatement", guarded),
    ).toBe(false);
    expect(isGuardedFacadeSite(file, "executeRaw", guarded)).toBe(false);

    const bundled = new Set(["executeStatement"]);
    expect(
      classifyAccess(
        file,
        "executeStatement",
        "facade",
        guarded,
        bundled,
        new Set(),
      ),
    ).toBe("guarded-facade");
    expect(
      classifyAccess(
        file,
        "executeStatement",
        "facade",
        unguarded,
        bundled,
        new Set(),
      ),
    ).toBe("pilot");

    const guardedRows = scan.rows.filter(
      (row) => row.class === "guarded-facade",
    );
    expect(guardedRows).toHaveLength(GUARDED_FACADE_COUNT);
    expect(guardedRows.map((row) => rowKey(row))).toEqual(GUARDED_FACADE_KEYS);
    expect(
      guardedRows.every(
        (row) =>
          row.arm === "facade" &&
          GUARDED_FACADE_SITES.some(
            (site) => site.file === row.file && site.member === row.member,
          ),
      ),
    ).toBe(true);
  });

  it("a listed pair keeps its class through the facade; an unlisted file does not inherit it", () => {
    const facadeDispatch = dispatchNode(
      'function run(source: object) { dispatch(source, "executeStatement"); }',
    );
    const bundled = new Set(["executeStatement"]);
    const rewired = new Set([
      rewiringKey("identity/sql-target.ts", "executeStatement"),
    ]);
    function facadeClass(file: string): string {
      return classifyAccess(
        file,
        "executeStatement",
        "facade",
        facadeDispatch,
        bundled,
        rewired,
      );
    }
    expect({
      listedStaticallyRequiredPair: facadeClass(
        "store/materialize-removals.ts",
      ),
      listedAnnotatedResiduePair: facadeClass("identity/sql-target.ts"),
      sameMemberInAnUnlistedFile: facadeClass("store/unlisted.ts"),
    }).toEqual({
      listedStaticallyRequiredPair: "statically-required",
      listedAnnotatedResiduePair: "annotated-residue",
      sameMemberInAnUnlistedFile: "pilot",
    });
  });

  it("reports zero pilot-class accesses (I6 target, T22(d))", () => {
    const pilotRows = scan.rows.filter((row) => row.class === "pilot");
    expect(
      pilotRows.map((row) => rowKey(row)),
      "every pilot-class row must be rewired or annotated away; none remain",
    ).toEqual([]);
    expect(scan.byClass.pilot).toBe(PILOT_COUNT);
  });

  it("the annotated pilot residue is exactly 6 rows over 3 (file, member) pairs", () => {
    const annotatedRows = scan.rows.filter(
      (row) => row.class === "annotated-residue",
    );
    expect(annotatedRows.length).toBe(ANNOTATED_RESIDUE_COUNT);
    const pairs = new Set(annotatedRows.map((row) => pairKey(row)));
    expect(pairs.size).toBe(ANNOTATED_RESIDUE_PAIR_COUNT);
    expect([...pairs].toSorted()).toEqual(
      [
        "identity/sql-target.ts#executeStatement",
        "store/recorded-capture/guards.ts#executeStatement",
        "backend/migrate-recorded-time.ts#executeStatement",
      ].toSorted(),
    );
    const liveKeys = new Set(annotatedRows.map((row) => rowKey(row)));
    expect(
      ANNOTATED_RESIDUE_KEYS.filter((key) => !liveKeys.has(key)),
      "line-pinned annotated residue absent from the live scan",
    ).toEqual([]);
  });

  it("a name match on a non-port receiver is not an access", () => {
    const scannedKeys = new Set(scan.rows.map((row) => rowKey(row)));
    for (const site of NOT_AN_ACCESS_SITES) {
      // (ii) the snippet still occurs verbatim in the file, so this assertion
      // cannot pass vacuously after an unrelated edit moves the line — and it
      // lets us find the exact line the (i) check below must be absent at,
      // since some of these (file, member) pairs (guards.ts#executeStatement)
      // legitimately have OTHER, real access rows at different lines.
      const contents = readSourceFile(site.file);
      const snippetIndex = contents.indexOf(site.snippet);
      expect(
        snippetIndex,
        `expected to find the snippet ${JSON.stringify(site.snippet)} in src/${site.file}`,
      ).toBeGreaterThanOrEqual(0);
      const snippetLine = contents.slice(0, snippetIndex).split("\n").length;

      // (i) the (file, line, member) key never appears in the live scan.
      const appearsAsAccess = scan.rows.some(
        (row) =>
          row.file === site.file &&
          row.member === site.member &&
          row.line === snippetLine,
      );
      expect(
        appearsAsAccess,
        `${site.file}:${snippetLine}#${site.member} (${site.reason}) must never be reported as an access`,
      ).toBe(false);
    }
    // The fixture row the accepted mutation forces into the scan: a
    // verdict-record receiver reported as pilot only when the receiver test
    // is broken (Mutation B). Under the real receiver test it must be absent.
    expect(scannedKeys.has("store/store.ts:4373#verifyContributions")).toBe(
      false,
    );
  });

  it("every reasoned member's live count equals its declared `accesses`", () => {
    const mismatches: string[] = [];
    let reasonedTotal = 0;
    for (const [member, entry] of Object.entries(UNBUNDLED_OPTIONAL_MEMBERS)) {
      if (entry.kind !== "reasoned") continue;
      const reasoned = entry as ReasonedUnbundledMember;
      const live = scan.perMember[member] ?? 0;
      reasonedTotal += live;
      if (live !== reasoned.accesses) {
        mismatches.push(
          `${member}: live=${live} declared=${reasoned.accesses}`,
        );
      }
    }
    expect(mismatches).toEqual([]);
    expect(reasonedTotal).toBe(REASONED_FLOOR);
    expect(scan.byClass.reasoned).toBe(REASONED_FLOOR);
  });

  it("counts each optional node insert member's probe and dispatch through the facade", () => {
    const nodeInsertAccesses = scan.rows.filter(
      (row) =>
        row.file === "store/insert-dispatch.ts" &&
        row.class === "deferred" &&
        row.member.startsWith("insertNode"),
    );
    expect(nodeInsertAccesses.every((row) => row.arm === "facade")).toBe(true);
    expect(nodeInsertAccesses.map((row) => row.member).toSorted()).toEqual([
      "insertNodeIfAbsent",
      "insertNodeIfAbsent",
      "insertNodeNoReturn",
      "insertNodeNoReturn",
      "insertNodesBatch",
      "insertNodesBatch",
      "insertNodesBatchReturning",
      "insertNodesBatchReturning",
    ]);
  });

  it("no deferred member exceeds its ceiling", () => {
    const overages: string[] = [];
    let deferredLiveTotal = 0;
    let deferredDeclaredTotal = 0;
    for (const [member, entry] of Object.entries(UNBUNDLED_OPTIONAL_MEMBERS)) {
      if (entry.kind !== "deferred") continue;
      const live = scan.perMember[member] ?? 0;
      deferredLiveTotal += live;
      deferredDeclaredTotal += entry.ceiling;
      if (live > entry.ceiling) {
        const offendingLines = scan.rows
          .filter((row) => row.member === member)
          .map((row) => `${row.file}:${row.line}`)
          .join(", ");
        overages.push(
          `${member}: live=${live} exceeds ceiling=${entry.ceiling} (${offendingLines})`,
        );
      }
    }
    expect(overages).toEqual([]);
    expect(deferredLiveTotal).toBe(DEFERRED_LIVE_TOTAL);
    expect(deferredDeclaredTotal).toBe(DEFERRED_DECLARED_TOTAL);
    expect(scan.byClass.deferred).toBe(DEFERRED_LIVE_TOTAL);
  });

  it("the class partition covers every scanned row", () => {
    // STATICALLY_REQUIRED_SITES asserted positively: each must appear in the
    // scan output, so an arm-(b) regression that stops resolving them fails
    // loudly here rather than silently shrinking the bucket.
    for (const site of STATICALLY_REQUIRED_SITES) {
      const matches = scan.rows.filter(
        (row) =>
          row.file === site.file &&
          row.member === site.member &&
          row.class === "statically-required",
      );
      expect(
        matches.length,
        `expected at least one statically-required row for ${site.file}#${site.member} (${site.declaringType})`,
      ).toBeGreaterThan(0);
    }
    expect(scan.byClass["statically-required"]).toBe(STATICALLY_REQUIRED_COUNT);

    const sum =
      scan.byClass.pilot +
      scan.byClass["guarded-facade"] +
      scan.byClass["annotated-residue"] +
      scan.byClass["statically-required"] +
      scan.byClass.reasoned +
      scan.byClass.deferred +
      scan.byClass.excluded;
    expect(sum).toBe(scan.rows.length);
    expect(scan.rows.length).toBe(TOTAL_ROW_COUNT);

    const knownClasses = new Set<string>([
      "pilot",
      "guarded-facade",
      "annotated-residue",
      "statically-required",
      "reasoned",
      "deferred",
      "excluded",
    ]);
    const unclassified = scan.rows.filter(
      (row) => !knownClasses.has(row.class),
    );
    expect(
      unclassified.map((row) => rowKey(row)),
      "every scanned row must fall into exactly one declared class",
    ).toEqual([]);
  });

  it("the excluded-access inventory is exactly five sites, both directions", () => {
    expect(EXCLUDED_ACCESS_SITES).toHaveLength(5);
    expect(scan.byClass.excluded).toBe(EXCLUDED_COUNT);

    const excludedRows = scan.rows.filter((row) => row.class === "excluded");
    expect(excludedRows).toHaveLength(EXCLUDED_COUNT);

    for (const site of EXCLUDED_ACCESS_SITES) {
      // (i) every inventory row's snippet occurs verbatim in the file (a
      // vacuity guard — the same one NOT_AN_ACCESS_SITES uses above).
      const contents = readSourceFile(site.file);
      expect(
        contents.includes(site.snippet),
        `expected to find the snippet ${JSON.stringify(site.snippet)} in src/${site.file}`,
      ).toBe(true);
    }

    // (ii) per-(file, member) counts match: two rows each for the
    // trusted-import executeRaw/executeStatement carve-out, one for the
    // create-sql-backend.ts self-reference, all classified `excluded`.
    for (const member of [
      "executeRaw",
      "executeStatement",
      "lockSchemaVersionForWrite",
    ] as const) {
      const declaredCount = EXCLUDED_ACCESS_SITES.filter(
        (site) => site.member === member,
      ).length;
      const liveCount = excludedRows.filter(
        (row) => row.member === member,
      ).length;
      expect(liveCount).toBe(declaredCount);
      expect(liveCount).toBe(member === "lockSchemaVersionForWrite" ? 1 : 2);
    }

    // (iii) every excluded row is in one of the two carved-out files, and
    // neither the reasoned floor nor the deferred ceiling absorbed these
    // rows (the ruling's requirement that this be a SEVENTH bucket, not
    // folded into an existing one): `perMember` — which the
    // reasoned/deferred assertions above read — sums to the total row count
    // MINUS the five excluded rows.
    expect(
      excludedRows.every(
        (row) =>
          row.file === "backend/drizzle/trusted-import.ts" ||
          row.file === "backend/drizzle/engine/create-sql-backend.ts",
      ),
    ).toBe(true);
    const perMemberTotal = Object.values(scan.perMember).reduce(
      (sum, count) => sum + count,
      0,
    );
    expect(perMemberTotal).toBe(TOTAL_ROW_COUNT - EXCLUDED_COUNT);
  });
});
