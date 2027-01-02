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

import { describe, expect, it } from "vitest";

import {
  EXCLUDED_ACCESS_SITES,
  NOT_AN_ACCESS_SITES,
  scanBundleMemberAccesses,
  STATICALLY_REQUIRED_SITES,
} from "../scripts/bundle-member-access-scan";
import {
  type ReasonedUnbundledMember,
  UNBUNDLED_OPTIONAL_MEMBERS,
} from "../src/backend/capabilities/bundle-registry";

const PILOT_COUNT = 0;
const ANNOTATED_RESIDUE_COUNT = 7;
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
// A recorded adoption takes its two fences through the fused lock: 133 -> 134.
// An edge update's planning read selects `lockEdges` once: 134 -> 135.
// The too-long index row translation reads the table names once: 135 -> 136.
// The managed DoltLite factory bootstraps a writable file and asserts the base
// schema of a read-only one: 136 -> 138.
const REASONED_FLOOR = 138;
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
// Recorded write overlay checks member presence via `hasDefinedBackendMember`
// instead of reading optional members eagerly: 232 -> 218 live.
// Ad-hoc queries share one compiled template per shape: the template cache
// reads `compileSql` to see that the backend renders and to key its cache by
// renderer, and relation, set-operation and scalar reads each choose between
// the cached template and a fresh compile: 218 -> 222 live, 250 -> 254 declared.
// `updateEdgePropsBatch` is read by the edge write pipeline and the recorded
// overlays, declared at its live count: 222 -> 226 live, 254 -> 258 declared.
// A restoring node batch asks for `updateResolvedNodesBatch` before it is
// chosen: 226 -> 227 live.
const DEFERRED_LIVE_TOTAL = 227;
const DEFERRED_DECLARED_TOTAL = 258;
const EXCLUDED_COUNT = 5;
// Lineage source selection reads the backend's own `lineage` once instead of
// twice (the read-set fence binds it for its key-delta filter): 387 -> 386.
// One `deleteEdgesBatch` read left the edge write pipeline: 386 -> 385.
// Node bulkHardDelete (#460): one `findEdgesConnectedToNodes` and five
// `hardDeleteNodesBatch` reads: 385 -> 391.
// The shared set-update preflight removes eight duplicate reads: 391 -> 383.
// Capturing the four optional node insert members removes four duplicate reads.
// Recorded write overlay uses `hasDefinedBackendMember` for deferred optional
// members, removing 14 eager reads: 379 -> 365.
// The shared query template cache adds four reads and the fused fences of a
// recorded adoption one: 365 -> 370. An edge update's planning read selects
// `lockEdges` once: 370 -> 371. `updateEdgePropsBatch` adds four: 371 -> 375.
// The too-long index row translation reads the table names once: 375 -> 376.
// The managed DoltLite factory bootstraps or asserts the base schema: 376 -> 378.
// A restoring node batch asks for `updateResolvedNodesBatch` first: 378 -> 379.
const TOTAL_ROW_COUNT = 379;
const ANNOTATED_RESIDUE_KEYS = [
  "backend/migrate-recorded-time.ts:171#executeStatement",
  "backend/migrate-recorded-time.ts:178#executeStatement",
  "identity/sql-target.ts:101#executeStatement",
  "identity/sql-target.ts:155#executeStatement",
  "store/recorded-capture/guards.ts:81#executeStatement",
  "store/recorded-capture/guards.ts:102#executeStatement",
  "store/recorded-capture/guards.ts:262#executeStatement",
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

describe("live bundle member access scan (I6, T21)", () => {
  // Resolved once, at collection time — the same pattern
  // `tests/backend-derivation-population.test.ts` uses for its own
  // ts.Program-backed scan. Building the program costs a couple of seconds;
  // paying that cost inside the FIRST `it()` risked the default 5s per-test
  // budget under file-parallel load, even though `scanBundleMemberAccesses`
  // itself memoizes.
  const scan = scanBundleMemberAccesses();

  it("reports zero pilot-class accesses (I6 target, T22(d))", () => {
    const pilotRows = scan.rows.filter((row) => row.class === "pilot");
    expect(
      pilotRows.map((row) => rowKey(row)),
      "every pilot-class row must be rewired or annotated away; none remain",
    ).toEqual([]);
    expect(scan.byClass.pilot).toBe(PILOT_COUNT);
  });

  it("the annotated pilot residue is exactly 7 rows over 3 (file, member) pairs", () => {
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

  it("counts each captured optional node insert member once", () => {
    const nodeInsertAccesses = scan.rows.filter(
      (row) =>
        row.file === "store/insert-dispatch.ts" &&
        row.class === "deferred" &&
        row.member.startsWith("insertNode"),
    );
    expect(nodeInsertAccesses.map((row) => row.member).toSorted()).toEqual([
      "insertNodeIfAbsent",
      "insertNodeNoReturn",
      "insertNodesBatch",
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
      scan.byClass["annotated-residue"] +
      scan.byClass["statically-required"] +
      scan.byClass.reasoned +
      scan.byClass.deferred +
      scan.byClass.excluded;
    expect(sum).toBe(scan.rows.length);
    expect(scan.rows.length).toBe(TOTAL_ROW_COUNT);

    const knownClasses = new Set<string>([
      "pilot",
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
      "every scanned row must fall into exactly one of the six classes",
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
