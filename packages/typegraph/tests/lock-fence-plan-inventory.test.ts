/**
 * T17 (I8) — the write-fence decision has exactly ONE owner.
 *
 * Three ratchets, all comment-stripped AST scans over `src/**` (modelled on
 * `tests/recursive-traversal-inventory.test.ts`):
 *
 *  1. `resolveWriteFencePlan` has exactly **26** call sites — the 8 lock
 *     sites (J1-J8), the 2 construction gates (J9a recorded-clock
 *     ownership, J9b identity), the adopted-transaction writer-slot proof
 *     (J9c), the 3 consumers of the PostgreSQL schema fence (J14
 *     commit-side, J15 writer-side, J16 the writer-side clause folded into
 *     the fused managed-insert programs), the shared SQL engine
 *     factory's own resolution (J17, `createSqlBackend`), the
 *     trusted-import table lock (J18), and SQLite's own schema-commit/
 *     writer fence resolution (J19, the `row`-mechanism counterpart to
 *     J14/J15), plus adopted merge writer-slot acquisition (J20) and
 *     composed merge snapshot enforcement (J21), adopted schema fence
 *     evidence (J22), the store-owned write unit's replay decision (J23),
 *     the node-row lock omissions under a writer-serializing plan (J24
 *     SQLite's closed node-delete program, J25 hard delete's lock read, J26
 *     import's skipped-node endpoint read, J27 a composition cascade's
 *     member locks, J28 a node update's planning read), J29 SQLite adopted
 *     read-set writer-slot witness, the PostgreSQL exclusive schema-clear
 *     / unversioned-write fence (J30), and the statement facade's
 *     identity-bound `operationFacts(source).writeFencePlan` getter (J31) —
 *     enumerated in both directions, keyed on `(file, trimmed line)` so line
 *     drift cannot rot the pin. A Store site that holds a source rather than
 *     a backend reads that getter instead of calling the resolver (J6, J20,
 *     J21): the resolver tests the backend's identity, so a facts object
 *     handed to it would plan `unfenced`. Each such `.writeFencePlan` read is
 *     a site here too, so moving a decision behind the facade keeps it
 *     enumerated.
 *
 *     J18 is not one of J1-J8: those eight sites are the ones that used to
 *     spell `dialect === "postgres"` inline before this ratchet, while
 *     trusted import's PostgreSQL/SQLite split was always made by calling a
 *     different exported function per engine, never by a dialect literal.
 *     It joins the model here because its table lock now resolves the SAME
 *     plan the other lock sites do: a PostgreSQL-only table lock with no
 *     advisory lock preceding it.
 *
 *     J17 resolves the plan once, immediately after a profile's capability
 *     tail runs and before any member group is assembled, and gates
 *     `markSchemaFencedInsertEligible` on the result: a profile whose plan
 *     resolves `unfenced` earns every other mark this factory can hand out,
 *     but not that one, since the fused insert's lock clause is
 *     profile-supplied and an empty one is only correct when writers are
 *     actually serialized.
 *
 *     J14 and J15 REFUSE like J1-J8: both fence a read-then-write sequence
 *     that spans statements, so the lock is what makes the check binding
 *     through to the write, and skipping it would leave a check-then-write
 *     race rather than a slower but correct path. J16 is the ONLY degrading
 *     site, because its predicate lives INSIDE the insert statement: one
 *     statement cannot race itself, so an empty clause is correct at any
 *     isolation level — which is the posture SQLite has always run in.
 *  2. Zero dialect-literal comparisons (any `===`/`!==`/`==`/`!=` comparison
 *     with a `"postgres"`/`"sqlite"` string literal as either operand, or a
 *     `case` clause testing one — an EXACT mirror of the ESLint selectors,
 *     with no requirement that either side of the comparison, or the
 *     enclosing switch's discriminant, be named `dialect`) remain in the
 *     eight lock sites' five files. The same scan run over the
 *     two files that legitimately still branch on dialect for reasons that
 *     are NOT the pessimistic-lock decision (`backend/migrate-recorded-time.ts`
 *     DDL/column-type selection, `store/algorithms/iterative-graph-operation.ts`
 *     Postgres error-code classification and value selection) finds every row
 *     it returns NAMED — J10-J13 — so an exemption is a decision recorded
 *     here, not a silent survivor of the ratchet's own file scope. The scan
 *     itself (`scanForDialectLiterals`) lives in `./dialect-literal-scan` —
 *     `tests/dialect-literal-inventory.test.ts` runs the SAME scan over the
 *     whole of `src/**` for the ESLint ban's exemption list, so the two
 *     ratchets cannot disagree about what a dialect literal is.
 *  3. The four PostgreSQL lock-statement tokens (`pg_advisory_xact_lock`,
 *     `hashtext(`, `LOCK TABLE`, `current_setting('transaction_isolation')`)
 *     appear in exactly one module under all of `src/`,
 *     `backend/drizzle/postgres-fence-sql.ts`, which owns the spelling.
 *     Every lock site — the J-rows above, `backend/drizzle/trusted-import.ts`
 *     (J18), and the extension-install lock in `backend/drizzle/postgres.ts`
 *     — consumes a resolved plan's `fence.sql.*` instead, and the one
 *     PostgreSQL-only builder that lives outside the plan composes the
 *     resolved fence target's own `advisoryLockExpression` /
 *     `isolationFactExpression` members. The whole tree is scanned; the only
 *     permitted mentions outside the owning module are the prose rows in
 *     {@link FENCE_TOKEN_PROSE_EXEMPTIONS}, asserted both directions.
 *
 * *Mutation*: re-inline a dialect check at any lock site → fails naming the
 * file (both the "no resolveWriteFencePlan call added" half and the
 * "dialect literal reappeared" half catch this, from different angles).
 * *Mutation*: pin the `resolveWriteFencePlan` count at 10 (the number before
 * the Postgres schema fence's three consumers joined the model) → fails.
 * *Mutation*: pin it at 15 (the number before trusted import's table lock
 * joined the model) → fails. *Mutation*: re-inline
 * `pg_advisory_xact_lock(hashtext(...))` in a lock site
 * or in `operations/schema.ts` → fails naming the file. *Mutation*: empty out
 * `postgres-fence-sql.ts`'s builders → fails the module's own positive check.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import ts from "typescript";
import { describe, expect, it } from "vitest";

import {
  type FoundSite,
  parseFile,
  scanForDialectLiterals,
} from "./dialect-literal-scan";
import {
  assignSymbolOrdinals,
  diffSymbolInventory,
  enclosingSymbolPath,
  formatSymbolSiteKey,
  normalizeAstNodeText,
} from "./guards/ast-symbol-key";

const SOURCE_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../src",
);

type InventoryEntry = Readonly<{
  file: string;
  symbol: string;
  kind: string;
  ordinal: number;
  fingerprint: string;
  site: string;
  reason: string;
}>;

/** The 29 write-fence plan sites (Contract J, I8): resolver calls and facade reads. */
const CALL_SITES: readonly InventoryEntry[] = [
  {
    file: "backend/drizzle/postgres.ts",
    symbol:
      "buildPostgresEngineProfileInternal/lateMembers/transactions/adoptSchemaWriteTransaction",
    kind: "resolve-call",
    ordinal: 1,
    fingerprint: "schemaFencePlan = resolveWriteFencePlan(fenceTarget)",
    site: "J22",
    reason:
      "Adopted schema evolution refuses deployment-only serialization assertions before mutation and requires a real database lock or row fence.",
  },
  {
    file: "store/recorded-capture/clock.ts",
    symbol: "keyedRecordedGraphFence",
    kind: "resolve-call",
    ordinal: 1,
    fingerprint: "plan = resolveWriteFencePlan(target)",
    site: "J1",
    reason:
      "lockRecordedGraphWrite resolves the plan for the per-graph recorded-write advisory lock.",
  },
  {
    file: "store/recorded-capture/clock.ts",
    symbol: "lockRecordedClock",
    kind: "facade-read",
    ordinal: 1,
    fingerprint: "plan = operationFacts(source).writeFencePlan",
    site: "J2",
    reason:
      "lockRecordedClock reads the plan for TypeGraph-owned recorded-clock allocation.",
  },
  {
    file: "identity/service-read.ts",
    symbol: "lockIdentityGraph",
    kind: "facade-read",
    ordinal: 1,
    fingerprint: "plan = operationFacts(target).writeFencePlan",
    site: "J3",
    reason:
      "lockIdentityGraph reads the identity-bound plan for the per-graph identity advisory lock.",
  },
  {
    file: "identity/service-read.ts",
    symbol: "lockIdentityEnablementNodes",
    kind: "facade-read",
    ordinal: 1,
    fingerprint: "plan = operationFacts(target).writeFencePlan",
    site: "J4",
    reason:
      "lockIdentityEnablementNodes reads the identity-bound plan for the enablement drain's relation lock.",
  },
  {
    file: "identity/schema-transition.ts",
    symbol: "lockIdentityDdl",
    kind: "facade-read",
    ordinal: 1,
    fingerprint: "plan = operationFacts(source).writeFencePlan",
    site: "J5",
    reason:
      "lockIdentityDdl reads the identity-bound plan for the database-scoped identity DDL advisory lock.",
  },
  {
    file: "graph-merge/provenance-store.ts",
    symbol: "drainUnfencedRowWriters",
    kind: "facade-read",
    ordinal: 1,
    fingerprint: "plan = tx.writeFencePlan",
    site: "J6",
    reason:
      "drainUnfencedRowWriters resolves the plan for the sidecar-claim relation lock.",
  },
  {
    file: "backend/drizzle/contribution-materializations.ts",
    symbol: "createContributionMaterializer/lockContributionDdl",
    kind: "resolve-call",
    ordinal: 1,
    fingerprint: "plan = resolveWriteFencePlan(deps.fenceTarget)",
    site: "J7",
    reason:
      "lockContributionDdl resolves the plan for the database-scoped contribution DDL advisory lock.",
  },
  {
    file: "backend/drizzle/contribution-materializations.ts",
    symbol: "createContributionMaterializer/lockSharedFulltextTable",
    kind: "resolve-call",
    ordinal: 1,
    fingerprint: "plan = resolveWriteFencePlan(deps.fenceTarget)",
    site: "J8",
    reason:
      "lockSharedFulltextTable resolves the plan for the shared fulltext table's relation lock.",
  },
  {
    file: "store/store.ts",
    symbol: "StoreImplementation/constructor",
    kind: "resolve-call",
    ordinal: 1,
    fingerprint: "identityFencePlan = resolveWriteFencePlan(backend)",
    site: "J9b",
    reason:
      "The Operational Identity construction gate refuses an unfenced backend before any statement runs.",
  },
  {
    file: "store/store.ts",
    symbol: "StoreImplementation/constructor",
    kind: "resolve-call",
    ordinal: 2,
    fingerprint: "clockFencePlan = resolveWriteFencePlan(backend)",
    site: "J9a",
    reason:
      "The recorded-clock-allocation construction gate refuses an unfenced backend before any statement runs.",
  },
  {
    file: "store/operations/write-transaction.ts",
    symbol: "opensKeyedFenceTransaction",
    kind: "resolve-call",
    ordinal: 1,
    fingerprint: "plan = resolveWriteFencePlan(backend)",
    site: "J23",
    reason:
      "A store-owned transaction replays on a stale-snapshot refusal only when its graph-write fence is a keyed acquisition, whose deciding form advances the fence row; a serialized engine takes none and never replays.",
  },
  {
    file: "store/operations/write-transaction.ts",
    symbol: "ensureAdoptedWriterSlot",
    kind: "resolve-call",
    ordinal: 1,
    fingerprint: "resolveWriteFencePlan(target)",
    site: "J9c",
    reason:
      "An adopted engine-serialized transaction proves its writer slot before any constrained-write read.",
  },
  {
    file: "backend/drizzle/postgres.ts",
    symbol:
      "buildPostgresEngineProfileInternal/lateMembers/resolveSchemaCommitFence",
    kind: "resolve-call",
    ordinal: 1,
    fingerprint: "resolveWriteFencePlan(fenceTarget)",
    site: "J14",
    reason:
      "acquireSchemaWriteFence resolves the plan for the per-graph schema-commit advisory lock and its FOR UPDATE. Refuses an unfenced backend: commitSchemaVersion reads the active version and writes the flip in separate statements, and says so in its own comment.",
  },
  {
    file: "backend/drizzle/postgres.ts",
    symbol: "createPostgresOperationHelpers/lockActiveSchemaVersion",
    kind: "resolve-call",
    ordinal: 1,
    fingerprint: "resolveWriteFencePlan(fenceTarget)",
    site: "J15",
    reason:
      "lockActiveSchemaVersion resolves the plan for the managed writer's FOR SHARE on the active schema row — J14's other half, so the two must resolve one decision. Refuses an unfenced backend: the transaction HOLDS this lock across the writes it fences.",
  },
  {
    file: "backend/drizzle/postgres.ts",
    symbol: "createPostgresOperationGroups",
    kind: "resolve-call",
    ordinal: 1,
    fingerprint: "schemaFenceFusionPlan = resolveWriteFencePlan(fenceTarget)",
    site: "J16",
    reason:
      "schemaFenceInsertLockClause resolves the plan for the FOR SHARE the fused managed-insert programs carry INSIDE their own statement. The ONLY degrading site: an in-statement predicate cannot race itself, so an empty clause stays correct.",
  },
  {
    file: "backend/drizzle/engine/create-sql-backend.ts",
    symbol: "createSqlBackend",
    kind: "resolve-call",
    ordinal: 1,
    fingerprint: "fencePlan = resolveWriteFencePlan(declarationFenceTarget)",
    site: "J17",
    reason:
      "createSqlBackend resolves the plan once, from the profile's DECLARED capabilities (before its capability tail runs, since the tail needs this plan's conflict fact to derive optimistic-retry), and gates markSchemaFencedInsertEligible on the result — every dialect profile this factory assembles shares this one resolution.",
  },
  {
    file: "backend/drizzle/trusted-import.ts",
    symbol: "lockPostgresTrustedImportTables",
    kind: "resolve-call",
    ordinal: 1,
    fingerprint: "plan = resolveWriteFencePlan(backend)",
    site: "J18",
    reason:
      "lockPostgresTrustedImportTables resolves the plan for the trusted-import table lock. The one site that takes a table lock with no advisory lock preceding it — the import owns the whole node and edge relations for its duration and runs inside its own transaction.",
  },
  {
    file: "backend/drizzle/sqlite.ts",
    symbol: "createSqliteOperationGroups/build/lockSchemaVersionForWrite",
    kind: "resolve-call",
    ordinal: 1,
    fingerprint: "resolveWriteFencePlan(fenceTarget)",
    site: "J19",
    reason:
      "lockSchemaVersionForWrite resolves the plan for SQLite's schema-commit/writer fence — the SQLite counterpart to J14/J15's PostgreSQL FOR UPDATE/FOR SHARE pair. Under mechanism: \"row\" the fence row is taken as a preceding statement in the same transaction before the plain schema-version read, giving a concurrent schema commit and this write the row to contend on.",
  },
  {
    file: "graph-merge/adopted-transaction.ts",
    symbol: "assertMergeTransactionPristine",
    kind: "facade-read",
    ordinal: 1,
    fingerprint: "operationFacts(operation).writeFencePlan",
    site: "J20",
    reason:
      "Adopted merge application acquires the engine writer slot before plan decision reads, using the same writer-slot helper as constrained writes.",
  },
  {
    file: "store/operations/write-fence-prelude.ts",
    symbol: "requireFreshSnapshotAfterGraphLock",
    kind: "facade-read",
    ordinal: 1,
    fingerprint: "plan = operationFacts(source).writeFencePlan",
    site: "J21",
    reason:
      "The store write-fence prelude's one freshness decision (composed merge application, durable store operations, the read-set fence, and provenance's support reads) admits a plan that serializes writers per its caller's rule (engine-serialized always; caller-serialized for provenance only) and otherwise requires observed read-committed isolation; missing coordination evidence is refused.",
  },
  {
    file: "backend/drizzle/sqlite.ts",
    symbol: "createSqliteOperationGroups",
    kind: "resolve-call",
    ordinal: 1,
    fingerprint: "resolveWriteFencePlan(fenceTarget)",
    site: "J24",
    reason:
      "The SQLite operation layer resolves the plan into its node-row lock plan (`resolveNodeRowLockPlan`); under engine-serialized (every bundled SQLite driver) it takes no node-row locks, so the closed node-delete program omits its leading lock slots, which would lock nothing. PostgreSQL resolves the same decision off J16's plan.",
  },
  {
    file: "store/operations/node-operations.ts",
    symbol: "executeNodeHardDeleteOnOperation",
    kind: "facade-read",
    ordinal: 1,
    fingerprint: "operationFacts(target).writeFencePlan",
    site: "J25",
    reason:
      "A hard delete takes the node's delete lock before its cascade reads connected edges only where writers contend; a writer-serializing plan (engine- or caller-serialized) has no concurrent edge write to wait for, so it pays no lock statement.",
  },
  {
    file: "interchange/import.ts",
    symbol: "runImportWritePlanAttempt/frame",
    kind: "facade-read",
    ordinal: 1,
    fingerprint: "operationFacts(target).writeFencePlan",
    site: "J26",
    reason:
      "An import attempt resolves the plan once to learn whether other writers can contend for endpoint rows; under a writer-serializing plan a live node the import skipped needs no locked re-read, as before endpoint locks existed.",
  },
  {
    file: "store/operations/node-operations.ts",
    symbol: "lockCascadeMembers",
    kind: "facade-read",
    ordinal: 1,
    fingerprint: "operationFacts(target).writeFencePlan",
    site: "J27",
    reason:
      "A composition cascade reads its members' liveness through each member's delete lock, before it reads the members' connected edges, only where writers contend, the same rule as J25's hard delete; a writer-serializing plan has no concurrent write to wait for and reads the members unlocked.",
  },
  {
    file: "store/operations/node-row-locks.ts",
    symbol: "rowLockPlanOf",
    kind: "facade-read",
    ordinal: 1,
    fingerprint: "operationWriteFencePlan(source)",
    site: "J28",
    reason:
      "A node update's planning read takes the update lock, held to the update's write, only where writers contend, the same rule as J25 and J27; under a writer-serializing plan the write transaction already holds the writer slot when the read runs, so the read stays the plain getNode / getNodes read. The same plan distinguishes physical row-lock retries from keyed fences which already own missing names.",
  },
  {
    file: "store/read-set-fence.ts",
    symbol: "assertReadSetUnchangedSince",
    kind: "resolve-call",
    ordinal: 1,
    fingerprint: "resolveWriteFencePlan(txBackend)",
    site: "J29",
    reason:
      "A SQLite read-set check inside an adopted transaction needs a writer-slot witness from the same native generation before it reads.",
  },
  {
    file: "backend/drizzle/postgres.ts",
    symbol: "createPostgresOperationHelpers/resolveClearFencePlan",
    kind: "resolve-call",
    ordinal: 1,
    fingerprint: "resolvedPlan = resolveWriteFencePlan(fenceTarget)",
    site: "J30",
    reason:
      "resolveClearFencePlan resolves the PostgreSQL clear fence plan (exclusive schema-clear fence with read_committed check, advisory lock / FOR UPDATE or nonblocking upgrade, portable fence row, and unversioned clear table drain).",
  },
  {
    file: "backend/statements.ts",
    symbol: "operationWriteFencePlan",
    kind: "resolve-call",
    ordinal: 1,
    fingerprint: "resolveWriteFencePlan(target)",
    site: "J31",
    reason:
      "operationWriteFencePlan (and operationFacts' writeFencePlan getter, which delegates to it) resolves the plan on the backend a source's statements go through, the object the factory marked, so a Store site holding a source reads the identity-bound decision (J6, J20, J21, J28) without handing a facts object to the resolver.",
  },
];

/** The 5 files every lock site (J1-J8) lives in — zero dialect literals here. */
const LOCK_SITE_FILES: readonly string[] = [
  "store/recorded-capture/clock.ts",
  "identity/service-read.ts",
  "identity/schema-transition.ts",
  "graph-merge/provenance-store.ts",
  "backend/drizzle/contribution-materializations.ts",
];

/**
 * The dialect-literal rows the `(!==|===)` grep shape returns OUTSIDE the
 * lock sites — named so an exemption is a decision, not a silent survivor
 * (M-7, M-8). Re-measured directly against the combined tree: #520 moved
 * temporary-table construction and primary-key constraint naming behind the
 * backend-owned `recordedTableDdl` port, removing the two corresponding
 * dialect comparisons from `migrate-recorded-time.ts`.
 */
const NON_LOCK_EXEMPTIONS: readonly InventoryEntry[] = [
  {
    file: "backend/migrate-recorded-time.ts",
    symbol: "migrationMapDdl",
    kind: "dialect-binary",
    ordinal: 1,
    fingerprint: 'dialect === "postgres"',
    site: "J12",
    reason: "Column-type selection in a migration — not a lock.",
  },
  {
    file: "backend/migrate-recorded-time.ts",
    symbol: "migrationMapDdl",
    kind: "dialect-binary",
    ordinal: 2,
    fingerprint: 'dialect === "postgres"',
    site: "J12",
    reason: "Column-type selection in a migration — not a lock.",
  },
  {
    file: "backend/migrate-recorded-time.ts",
    symbol: "mappingMatch",
    kind: "dialect-binary",
    ordinal: 1,
    fingerprint: 'dialect === "postgres"',
    site: "J12",
    reason: "Column-type selection in a migration — not a lock.",
  },
  {
    file: "store/algorithms/iterative-graph-operation.ts",
    symbol: "runIterativeGraphOperation",
    kind: "dialect-binary",
    ordinal: 1,
    fingerprint: 'ctx.backend.dialect !== "postgres"',
    site: "J11",
    reason: "A PostgreSQL error-code classification — not a lock.",
  },
  {
    file: "store/algorithms/iterative-graph-operation.ts",
    symbol: "runWorkingTableRoundsInContext",
    kind: "dialect-binary",
    ordinal: 1,
    fingerprint: 'ctx.backend.dialect === "postgres"',
    site: "J13",
    reason: "A dialect-keyed value selection — not a lock.",
  },
];

/** Every non-lock-site file the dialect-literal scan additionally covers. */
const NON_LOCK_SCANNED_FILES: readonly string[] = [
  "backend/migrate-recorded-time.ts",
  "store/algorithms/iterative-graph-operation.ts",
];

function collectTypeScriptFiles(directory: string): readonly string[] {
  const found: string[] = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      found.push(...collectTypeScriptFiles(full));
    } else if (entry.name.endsWith(".ts")) {
      found.push(full);
    }
  }
  return found;
}

/**
 * Every bare `resolveWriteFencePlan(...)` call in `source`, every
 * `operationWriteFencePlan(...)` call outside `backend/statements.ts` (the
 * facade's own `operationFacts.writeFencePlan` getter delegates to it and is
 * counted at its underlying `resolveWriteFencePlan` call, J31), and every
 * `.writeFencePlan` read of a facts view.
 */
function scanForResolveCalls(
  file: string,
  source: string,
): readonly FoundSite[] {
  const parsed = parseFile(file, source);
  const lines = source.split("\n");
  const rawSites: Omit<FoundSite, "ordinal">[] = [];

  function visit(node: ts.Node): void {
    const isResolveCall =
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "resolveWriteFencePlan";
    const isFacadeRead =
      (ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        file !== "backend/statements.ts" &&
        node.expression.text === "operationWriteFencePlan") ||
      (ts.isPropertyAccessExpression(node) &&
        node.name.text === "writeFencePlan");
    if (isResolveCall || isFacadeRead) {
      const start = node.getStart(parsed);
      const { line } = parsed.getLineAndCharacterOfPosition(start);
      const fingerprintNode =
        (
          ts.isVariableDeclaration(node.parent) &&
          node.parent.initializer === node
        ) ?
          node.parent
        : node;
      rawSites.push({
        file,
        symbol: enclosingSymbolPath(node, parsed),
        kind: isResolveCall ? "resolve-call" : "facade-read",
        fingerprint: normalizeAstNodeText(fingerprintNode, parsed),
        lineNumber: line + 1,
        line: (lines[line] ?? "").trim(),
      });
    }
    ts.forEachChild(node, (child) => {
      visit(child);
    });
  }

  visit(parsed);
  return assignSymbolOrdinals(rawSites);
}

/** Both-directions diff by AST symbol identity `(file, symbol, kind, ordinal)`. */
function diffAgainstInventory(
  found: readonly FoundSite[],
  declared: readonly InventoryEntry[],
): Readonly<{
  undeclared: readonly FoundSite[];
  stale: readonly InventoryEntry[];
}> {
  return diffSymbolInventory(found, declared);
}

function scanFiles<T>(
  files: readonly string[],
  scanFile: (file: string, source: string) => readonly T[],
): readonly T[] {
  return files.flatMap((relativeFile) => {
    const fullPath = path.join(SOURCE_ROOT, relativeFile);
    return scanFile(relativeFile, fs.readFileSync(fullPath, "utf8"));
  });
}

function scanSourceTree<T>(
  scanFile: (file: string, source: string) => readonly T[],
): readonly T[] {
  return collectTypeScriptFiles(SOURCE_ROOT).flatMap((file) =>
    scanFile(
      path.relative(SOURCE_ROOT, file).replaceAll(path.sep, "/"),
      fs.readFileSync(file, "utf8"),
    ),
  );
}

describe("T17 — the write-fence plan has exactly 29 sites", () => {
  const found = scanSourceTree(scanForResolveCalls);
  const diff = diffAgainstInventory(found, CALL_SITES);

  it("has exactly the 29 declared sites, both directions", () => {
    expect(found).toHaveLength(29);
    expect(CALL_SITES).toHaveLength(29);
    const undeclaredReport = diff.undeclared.map(
      (site) =>
        `${formatSymbolSiteKey(site)} (${site.file}:${String(site.lineNumber)})  ${site.line}`,
    );
    if (undeclaredReport.length > 0) {
      throw new Error(
        `A write-fence plan site exists that CALL_SITES does not declare:\n\n${undeclaredReport.join("\n")}`,
      );
    }
    const staleReport = diff.stale.map(
      (entry) => `${formatSymbolSiteKey(entry)} (${entry.site})`,
    );
    if (staleReport.length > 0) {
      throw new Error(
        `These CALL_SITES entries match no write-fence plan site in src — the code moved or the site was removed:\n\n${staleReport.join("\n")}`,
      );
    }
    expect(undeclaredReport).toEqual([]);
    expect(staleReport).toEqual([]);
  });
});

describe("T17 — no dialect literal remains at a lock site; every non-lock row is named", () => {
  const lockSiteFound = scanFiles(LOCK_SITE_FILES, scanForDialectLiterals);
  const nonLockFound = scanFiles(
    NON_LOCK_SCANNED_FILES,
    scanForDialectLiterals,
  );
  const nonLockDiff = diffAgainstInventory(nonLockFound, NON_LOCK_EXEMPTIONS);

  it("has zero dialect-literal comparisons in the 5 lock-site files", () => {
    const reported = lockSiteFound.map(
      (site) => `${site.file}:${String(site.lineNumber)}  ${site.line}`,
    );
    if (reported.length > 0) {
      throw new Error(
        `A dialect literal remains at a lock site — the pessimistic-lock decision has re-acquired a second owner:\n\n${reported.join("\n")}`,
      );
    }
    expect(reported).toEqual([]);
  });

  it("names every dialect-literal row the non-lock files return, both directions", () => {
    const undeclaredReport = nonLockDiff.undeclared.map(
      (site) =>
        `${formatSymbolSiteKey(site)} (${site.file}:${String(site.lineNumber)})  ${site.line}`,
    );
    if (undeclaredReport.length > 0) {
      throw new Error(
        `A dialect-literal comparison exists that NON_LOCK_EXEMPTIONS does not name:\n\n${undeclaredReport.join("\n")}`,
      );
    }
    const staleReport = nonLockDiff.stale.map(
      (entry) => `${formatSymbolSiteKey(entry)} (${entry.site})`,
    );
    if (staleReport.length > 0) {
      throw new Error(
        `These NON_LOCK_EXEMPTIONS entries match no dialect-literal comparison in src — the code moved or was removed:\n\n${staleReport.join("\n")}`,
      );
    }
    expect(undeclaredReport).toEqual([]);
    expect(staleReport).toEqual([]);
  });
});

/**
 * The four literal PostgreSQL lock-statement tokens `postgres-fence-sql.ts`
 * is the one module in `src/` (outside `src/query/dialect/`) allowed to
 * spell — see that module's own docstring.
 */
const FENCE_TOKENS: readonly string[] = [
  "pg_advisory_xact_lock",
  "hashtext(",
  "LOCK TABLE",
  "current_setting('transaction_isolation')",
];

/** The module that owns every one of {@link FENCE_TOKENS}. */
const FENCE_MODULE_FILE = "backend/drizzle/postgres-fence-sql.ts";

/**
 * The only string or template literals anywhere under `src/`, outside
 * {@link FENCE_MODULE_FILE}, that mention one of {@link FENCE_TOKENS}. The
 * namespace fork's alias lock is a separate one-shot serialization lock and
 * is declared below; write-fence builders still have exactly one owner. The
 * whole source tree is scanned, so a new lock spelling fails here unless its
 * distinct responsibility is recorded with an exact source line and reason.
 * Asserted both directions.
 */
const FENCE_TOKEN_PROSE_EXEMPTIONS: readonly InventoryEntry[] = [
  {
    file: "graph-merge/namespace-fork.ts",
    symbol: "assertIndependentDatabase",
    kind: "fence-token",
    ordinal: 1,
    fingerprint:
      "sql`SELECT pg_advisory_xact_lock(hashtext(${graphId}), hashtext(${aliasKey}))`",
    site: "N1",
    reason:
      "Serializes allocation of one namespace alias during fork; it is not a write-fence decision or reusable fence SQL.",
  },
  {
    file: "graph-merge/namespace-fork.ts",
    symbol: "assertIndependentDatabase",
    kind: "fence-token",
    ordinal: 2,
    fingerprint:
      "sql`SELECT pg_try_advisory_xact_lock(hashtext(${graphId}), hashtext(${aliasKey})) AS acquired`",
    site: "N2",
    reason:
      "Probes namespace alias ownership during fork; it is not a write-fence decision or reusable fence SQL.",
  },
];

/** String and template-literal AST tokens — comments and identifiers never match. */
function isStringOrTemplatePart(
  node: ts.Node,
): node is ts.StringLiteral | ts.TemplateLiteralToken {
  return (
    ts.isStringLiteral(node) ||
    ts.isNoSubstitutionTemplateLiteral(node) ||
    ts.isTemplateHead(node) ||
    ts.isTemplateMiddleOrTemplateTail(node)
  );
}

/**
 * Every physical line, within a string or template-literal AST node, that
 * contains at least one of {@link FENCE_TOKENS} — an AST scan rather than a
 * plain grep so a token named in a comment (this file's own docstrings
 * above, `write-fence.ts`'s, etc.) is never mistaken for a real spelling.
 * Deduplicated by line: two tokens on the same physical line (`postgres-
 * fence-sql.ts`'s `pg_advisory_xact_lock(hashtext(` is both at once) report
 * as one site — a dedup this scan needs because it matches literal
 * SUBSTRINGS within one string/template node, not whole AST nodes the way
 * `scanForDialectLiterals` above does; that scan needs no such dedup, since
 * each `BinaryExpression` or `case` clause it counts is already its own
 * node.
 */
function fenceTokenFingerprintNode(node: ts.Node): ts.Node {
  let current: ts.Node = node;
  while (!ts.isSourceFile(current.parent)) {
    if (
      ts.isTemplateSpan(current.parent) ||
      ts.isTemplateExpression(current.parent) ||
      ts.isTaggedTemplateExpression(current.parent)
    ) {
      current = current.parent;
      continue;
    }
    break;
  }
  return current;
}

function scanForFenceTokens(
  file: string,
  source: string,
): readonly FoundSite[] {
  const parsed = parseFile(file, source);
  const lines = source.split("\n");
  const rawSites: Omit<FoundSite, "ordinal">[] = [];
  const recordedLineNumbers = new Set<number>();

  function recordAt(node: ts.Node, position: number): void {
    const { line } = parsed.getLineAndCharacterOfPosition(position);
    const lineNumber = line + 1;
    if (recordedLineNumbers.has(lineNumber)) return;
    recordedLineNumbers.add(lineNumber);
    rawSites.push({
      file,
      symbol: enclosingSymbolPath(node, parsed),
      kind: "fence-token",
      fingerprint: normalizeAstNodeText(
        fenceTokenFingerprintNode(node),
        parsed,
      ),
      lineNumber,
      line: (lines[line] ?? "").trim(),
    });
  }

  function visit(node: ts.Node): void {
    if (isStringOrTemplatePart(node)) {
      const start = node.getStart(parsed);
      const raw = source.slice(start, node.end);
      for (const token of FENCE_TOKENS) {
        let searchFrom = 0;
        for (;;) {
          const index = raw.indexOf(token, searchFrom);
          if (index === -1) break;
          recordAt(node, start + index);
          searchFrom = index + token.length;
        }
      }
    }
    ts.forEachChild(node, (child) => {
      visit(child);
    });
  }

  visit(parsed);
  return assignSymbolOrdinals(rawSites);
}

describe("T17 — the four PostgreSQL lock-statement tokens have exactly one owner", () => {
  const treeFound = scanSourceTree(scanForFenceTokens).filter(
    (site) => site.file !== FENCE_MODULE_FILE,
  );
  const proseDiff = diffAgainstInventory(
    treeFound,
    FENCE_TOKEN_PROSE_EXEMPTIONS,
  );
  const schemaFound = scanFiles(
    ["backend/drizzle/operations/schema.ts"],
    scanForFenceTokens,
  );
  const moduleFound = scanFiles([FENCE_MODULE_FILE], scanForFenceTokens);

  it(`has no fence lock-statement token anywhere under src/ outside ${FENCE_MODULE_FILE} beyond the declared prose rows`, () => {
    const reported = proseDiff.undeclared.map(
      (site) => `${site.file}:${String(site.lineNumber)}  ${site.line}`,
    );
    if (reported.length > 0) {
      throw new Error(
        `A PostgreSQL lock-statement token appears outside ${FENCE_MODULE_FILE} and is not a declared prose row — the lock spelling has re-acquired a second owner:\n\n${reported.join("\n")}`,
      );
    }
    expect(reported).toEqual([]);
  });

  it("declares no prose row that the tree no longer contains", () => {
    expect(
      proseDiff.stale.map(
        (entry) => `${formatSymbolSiteKey(entry)} (${entry.site})`,
      ),
    ).toEqual([]);
  });

  it("operations/schema.ts specifically contains none of the four tokens", () => {
    expect(schemaFound).toEqual([]);
  });

  it(`${FENCE_MODULE_FILE} spells all four lock-statement tokens`, () => {
    for (const token of FENCE_TOKENS) {
      expect(
        moduleFound.some((site) => site.line.includes(token)),
        `expected ${FENCE_MODULE_FILE} to contain "${token}"`,
      ).toBe(true);
    }
  });
});

describe("T17 — symbol key content fingerprints catch argument and order changes while surviving reformats", () => {
  it("fails when resolveWriteFencePlan arguments change (e.g. dialect override) and survives reformatting", () => {
    const baseline = [
      "function keyedRecordedGraphFence(target: unknown) {",
      "  const plan = resolveWriteFencePlan(target);",
      "  return plan;",
      "}",
    ].join("\n");
    const declared = scanForResolveCalls(
      "store/recorded-capture/clock.ts",
      baseline,
    ).map((site) => ({
      ...site,
      site: "J1",
      reason: "fixture",
    }));

    // Moving down and reformatting with comments/trailing comma preserves the key.
    const reformatted = [
      "function keyedRecordedGraphFence(target: unknown) {",
      "  // unrelated comment",
      "  const ignored = 1;",
      "  const plan = resolveWriteFencePlan(",
      "    /* inline comment */",
      "    target,",
      "  );",
      "  return [ignored, plan];",
      "}",
    ].join("\n");
    const reformattedDiff = diffAgainstInventory(
      scanForResolveCalls("store/recorded-capture/clock.ts", reformatted),
      declared,
    );
    expect(reformattedDiff.undeclared).toEqual([]);
    expect(reformattedDiff.stale).toEqual([]);

    // Changing the call argument trips both undeclared and stale.
    const mutated = [
      "function keyedRecordedGraphFence(target: Record<string, unknown>) {",
      '  const plan = resolveWriteFencePlan({ ...target, dialect: "sqlite" });',
      "  return plan;",
      "}",
    ].join("\n");
    const mutatedDiff = diffAgainstInventory(
      scanForResolveCalls("store/recorded-capture/clock.ts", mutated),
      declared,
    );
    expect(mutatedDiff.undeclared).toHaveLength(1);
    expect(mutatedDiff.stale).toHaveLength(1);
  });

  it("fails when two sites inside one function are swapped (J9a/J9b and N1/N2)", () => {
    const originalConstructor = [
      "class StoreImplementation {",
      "  constructor(backend: unknown) {",
      "    const identityFencePlan = resolveWriteFencePlan(backend);",
      "    const clockFencePlan = resolveWriteFencePlan(backend);",
      "    void identityFencePlan; void clockFencePlan;",
      "  }",
      "}",
    ].join("\n");
    const swappedConstructor = [
      "class StoreImplementation {",
      "  constructor(backend: unknown) {",
      "    const clockFencePlan = resolveWriteFencePlan(backend);",
      "    const identityFencePlan = resolveWriteFencePlan(backend);",
      "    void identityFencePlan; void clockFencePlan;",
      "  }",
      "}",
    ].join("\n");
    const declaredCtor = scanForResolveCalls(
      "store/store.ts",
      originalConstructor,
    ).map((site, index) => ({
      ...site,
      site: index === 0 ? "J9b" : "J9a",
      reason: "fixture",
    }));
    const swappedCtorDiff = diffAgainstInventory(
      scanForResolveCalls("store/store.ts", swappedConstructor),
      declaredCtor,
    );
    expect(swappedCtorDiff.undeclared).toHaveLength(2);
    expect(swappedCtorDiff.stale).toHaveLength(2);

    const originalFork = [
      "function assertIndependentDatabase(graphId: string, aliasKey: string) {",
      "  const a = sql`SELECT pg_advisory_xact_lock(hashtext(${graphId}), hashtext(${aliasKey}))`;",
      "  const b = sql`SELECT pg_try_advisory_xact_lock(hashtext(${graphId}), hashtext(${aliasKey})) AS acquired`;",
      "  return [a, b];",
      "}",
    ].join("\n");
    const swappedFork = [
      "function assertIndependentDatabase(graphId: string, aliasKey: string) {",
      "  const b = sql`SELECT pg_try_advisory_xact_lock(hashtext(${graphId}), hashtext(${aliasKey})) AS acquired`;",
      "  const a = sql`SELECT pg_advisory_xact_lock(hashtext(${graphId}), hashtext(${aliasKey}))`;",
      "  return [a, b];",
      "}",
    ].join("\n");
    const declaredFork = scanForFenceTokens(
      "graph-merge/namespace-fork.ts",
      originalFork,
    ).map((site, index) => ({
      ...site,
      site: index === 0 ? "N1" : "N2",
      reason: "fixture",
    }));
    const swappedForkDiff = diffAgainstInventory(
      scanForFenceTokens("graph-merge/namespace-fork.ts", swappedFork),
      declaredFork,
    );
    expect(swappedForkDiff.undeclared).toHaveLength(2);
    expect(swappedForkDiff.stale).toHaveLength(2);
  });
});
