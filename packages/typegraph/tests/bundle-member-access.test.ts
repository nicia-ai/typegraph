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
import { formatSymbolSiteKey } from "./guards/ast-symbol-key";
import { assertRatchetCount } from "./guards/ratchet-helper";

/**
 * Per-class and total counts (`bundle-access:*`) live in
 * `tests/guards/ratchet-baselines.json` and are enforced through the shared
 * ratchet helper (`tests/guards/ratchet-helper.ts`).
 */
const GUARDED_FACADE_KEYS = [
  'store/operation-scope.ts#openSession/issueSessionGenerationStatement[executeStatement#1]=hasStatement(gateway, "executeStatement")',
  'store/operation-scope.ts#openSession/issueSessionGenerationStatement[executeStatement#2]=dispatch(gateway, "executeStatement", query)',
  'graph-merge/store-operation.ts#operateStore[executeStatement#1]=dispatch(control, "executeStatement", asCompiledWriteStatementSql(sql` INSERT INTO ${sql.identifier(storeOperationsTableName(store.revisionSchema))} (graph_id, origin, scope, idempotency_key, operation_digest, evidence) VALUES (${store.graphId}, ${request.target.owner.origin}, ${request.target.scope}, ${request.idempotencyKey}, ${operationDigest}, ${serialized}) `))',
] as const;
const ANNOTATED_RESIDUE_KEYS = [
  "backend/migrate-recorded-time.ts#requireStatements[executeStatement#1]=target.executeStatement === undefined",
  "backend/migrate-recorded-time.ts#requireStatements[executeStatement#2]=return target.executeStatement;",
  'identity/sql-target.ts#requireStatementTarget[executeStatement#1]=hasStatement(target, "executeStatement")',
  'identity/sql-target.ts#executeIdentityStatement[executeStatement#1]=dispatch(target, "executeStatement", asCompiledWriteStatementSql(statement))',
  'store/recorded-capture/guards.ts#requireCaptureStatements[executeStatement#1]=hasStatement(source, "executeStatement")',
  'store/recorded-capture/guards.ts#executeStatement[executeStatement#1]=dispatch(source, "executeStatement", asCompiledWriteStatementSql(query))',
] as const;

function rowKey(
  row: Readonly<{
    file: string;
    symbol: string;
    member: string;
    ordinal: number;
    fingerprint: string;
  }>,
): string {
  return formatSymbolSiteKey({
    file: row.file,
    symbol: row.symbol,
    kind: row.member,
    ordinal: row.ordinal,
    fingerprint: row.fingerprint,
  });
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

  it("counts all four keyed root capability facts", () => {
    expect(
      scan.rows
        .filter(
          (row) =>
            row.file === "backend/statements.ts" &&
            row.symbol === "rootBackendCapabilityFacts",
        )
        .map((row) => [row.member, row.class, row.arm]),
    ).toEqual([
      ["executeDdl", "deferred", "facade"],
      ["executeTemporaryStatement", "deferred", "facade"],
      ["findActiveEdgesBySourceV1", "reasoned", "facade"],
      ["findEdgesByMatchIdentity", "reasoned", "facade"],
    ]);
  });

  it("guards only declared facade sites whose enclosing function calls the guard", () => {
    expect(GUARDED_FACADE_SITES).toEqual([
      expect.objectContaining({
        file: "graph-merge/store-operation.ts",
        member: "executeStatement",
        guard: "requireOperationStatementMembers",
      }),
      expect.objectContaining({
        file: "store/operation-scope.ts",
        member: "executeStatement",
        guard: "hasStatement",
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
    assertRatchetCount("bundle-access:guarded-facade", guardedRows.length);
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
    assertRatchetCount("bundle-access:pilot", scan.byClass.pilot, {
      details: pilotRows.map((row) => rowKey(row)),
    });
    expect(
      pilotRows.map((row) => rowKey(row)),
      "every pilot-class row must be rewired or annotated away; none remain",
    ).toEqual([]);
  });

  it("the annotated pilot residue is exactly 6 rows over 3 (file, member) pairs", () => {
    const annotatedRows = scan.rows.filter(
      (row) => row.class === "annotated-residue",
    );
    const pairs = new Set(annotatedRows.map((row) => pairKey(row)));
    assertRatchetCount("bundle-access:annotated-residue", annotatedRows.length);
    assertRatchetCount("bundle-access:annotated-residue-pairs", pairs.size);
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
      "symbol-pinned annotated residue absent from the live scan",
    ).toEqual([]);
    const declaredKeys = new Set<string>(ANNOTATED_RESIDUE_KEYS);
    expect(
      annotatedRows
        .map((row) => rowKey(row))
        .filter((key) => !declaredKeys.has(key)),
      "undeclared annotated residue present in the live scan",
    ).toEqual([]);
  });

  it("a name match on a non-port receiver is not an access", () => {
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
    expect(
      scan.rows.some(
        (row) =>
          row.file === "store/store.ts" && row.member === "verifyContributions",
      ),
    ).toBe(false);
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
    expect(scan.byClass.reasoned).toBe(reasonedTotal);
    assertRatchetCount("bundle-access:reasoned-floor", reasonedTotal);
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
    expect(scan.byClass.deferred).toBe(deferredLiveTotal);
    assertRatchetCount("bundle-access:deferred-live-total", deferredLiveTotal);
    assertRatchetCount(
      "bundle-access:deferred-declared-total",
      deferredDeclaredTotal,
    );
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

    const sum =
      scan.byClass.pilot +
      scan.byClass["guarded-facade"] +
      scan.byClass["annotated-residue"] +
      scan.byClass["statically-required"] +
      scan.byClass.reasoned +
      scan.byClass.deferred +
      scan.byClass.excluded;
    expect(sum).toBe(scan.rows.length);
    assertRatchetCount(
      "bundle-access:statically-required",
      scan.byClass["statically-required"],
    );
    assertRatchetCount("bundle-access:total-rows", scan.rows.length);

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
    const excludedRows = scan.rows.filter((row) => row.class === "excluded");
    expect(EXCLUDED_ACCESS_SITES).toHaveLength(excludedRows.length);
    expect(scan.byClass.excluded).toBe(excludedRows.length);
    assertRatchetCount("bundle-access:excluded", excludedRows.length);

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
    expect(perMemberTotal).toBe(scan.rows.length - excludedRows.length);
  });
});
