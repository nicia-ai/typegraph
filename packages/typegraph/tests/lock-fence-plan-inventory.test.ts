/**
 * T17 (I8) — the write-fence decision has exactly ONE owner.
 *
 * Three ratchets, all comment-stripped AST scans over `src/**` (modelled on
 * `tests/recursive-traversal-inventory.test.ts`):
 *
 *  1. `resolveWriteFencePlan` has exactly **34** call sites — the 8 lock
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
 *     read-set writer-slot witness, and the PostgreSQL exclusive schema-clear
 *     / unversioned-write fence (J30), and whether a capture scope's graph
 *     lock reports the isolation (J31), the history-carrying create programs
 *     (J32), a removal's vector-table lock (J33), whether an edge update's
 *     planning read needs a row lock (J34), and whether a statement can carry
 *     the schema fence, for a transaction's mutation programs (J35) and the
 *     store's node upsert batch (J36) — enumerated in both directions, keyed
 *     on `(file, trimmed line)` so line drift cannot rot the pin.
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
 *     race rather than a slower but correct path. J16 withholds the
 *     fused statement instead: a version check inside the write reads the
 *     statement's snapshot, so without a lock it is correct only where
 *     writers run one at a time, and elsewhere the store takes J15 first.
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

const SOURCE_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../src",
);

type InventoryEntry = Readonly<{
  file: string;
  line: string;
  site: string;
  reason: string;
}>;

/** The 34 `resolveWriteFencePlan` call sites (Contract J, I8). */
const CALL_SITES: readonly InventoryEntry[] = [
  {
    file: "backend/drizzle/postgres.ts",
    line: "statementCarriesSchemaFence(resolveWriteFencePlan(backend))",
    site: "J35",
    reason:
      "A transaction backend registers the bundled atomic mutation programs only where a statement carries the schema fence; they check the schema version beside their write and take no fence row.",
  },
  {
    file: "store/store.ts",
    line: "if (!statementCarriesSchemaFence(resolveWriteFencePlan(txBackend))) {",
    site: "J36",
    reason:
      "writeNodeUpsertBatch has no portable form to fall back to, so it takes the schema fence as its own statement first where the batch statement cannot carry it.",
  },
  {
    file: "store/operations/edge-operations.ts",
    line: "serializesWriters(resolveWriteFencePlan(target))",
    site: "J34",
    reason:
      "writerSlotHoldsEdgeReads skips the edge row lock, and the predicate that replaces it, where the engine already admits one writer at a time.",
  },
  {
    file: "backend/drizzle/postgres.ts",
    line: "const schemaFencePlan = resolveWriteFencePlan(fenceTarget);",
    site: "J22",
    reason:
      "Adopted schema evolution refuses deployment-only serialization assertions before mutation and requires a real database lock or row fence.",
  },
  {
    file: "store/recorded-capture/clock.ts",
    line: "const plan = resolveWriteFencePlan(target);",
    site: "J1",
    reason:
      "lockRecordedGraphWrite resolves the plan for the per-graph recorded-write advisory lock.",
  },
  {
    file: "store/recorded-capture/clock.ts",
    line: "const plan = resolveWriteFencePlan(target);",
    site: "J2",
    reason:
      "lockRecordedClock resolves the plan for TypeGraph-owned recorded-clock allocation.",
  },
  {
    file: "store/recorded-capture/clock.ts",
    line: "const { kind } = resolveWriteFencePlan(target);",
    site: "J31",
    reason:
      "graphLockReportsIsolation asks whether the graph lock a capture scope takes first is a statement that reports the isolation; it takes no lock.",
  },
  {
    file: "store/recorded-capture/clock.ts",
    line: "const plan = resolveWriteFencePlan(root);",
    site: "J32",
    reason:
      "recordedWriteProgramsFor spells the graph and clock advisory locks a create that commits its own history takes in its one statement.",
  },
  {
    file: "identity/service-read.ts",
    line: "const plan = resolveWriteFencePlan(target);",
    site: "J3",
    reason:
      "lockIdentityGraph resolves the plan for the per-graph identity advisory lock.",
  },
  {
    file: "identity/service-read.ts",
    line: "const plan = resolveWriteFencePlan(target);",
    site: "J4",
    reason:
      "lockIdentityEnablementNodes resolves the plan for the enablement drain's relation lock.",
  },
  {
    file: "identity/schema-transition.ts",
    line: "const plan = resolveWriteFencePlan(target);",
    site: "J5",
    reason:
      "lockIdentityDdl resolves the plan for the database-scoped identity DDL advisory lock.",
  },
  {
    file: "graph-merge/provenance-store.ts",
    line: "const plan = resolveWriteFencePlan(tx);",
    site: "J6",
    reason:
      "drainUnfencedRowWriters resolves the plan for the sidecar-claim relation lock.",
  },
  {
    file: "backend/drizzle/contribution-materializations.ts",
    line: "const plan = resolveWriteFencePlan(deps.fenceTarget);",
    site: "J7",
    reason:
      "requireContributionDdlFence resolves, for lockContributionDdl, the plan for the database-scoped contribution DDL advisory lock.",
  },
  {
    file: "backend/drizzle/contribution-materializations.ts",
    line: "const plan = resolveWriteFencePlan(deps.fenceTarget);",
    site: "J8",
    reason:
      "lockSharedFulltextTable resolves the plan for the shared fulltext table's relation lock.",
  },
  {
    file: "store/store.ts",
    line: "const identityFencePlan = resolveWriteFencePlan(backend);",
    site: "J9b",
    reason:
      "The Operational Identity construction gate refuses an unfenced backend before any statement runs.",
  },
  {
    file: "store/store.ts",
    line: "const clockFencePlan = resolveWriteFencePlan(backend);",
    site: "J9a",
    reason:
      "The recorded-clock-allocation construction gate refuses an unfenced backend before any statement runs.",
  },
  {
    file: "store/operations/write-transaction.ts",
    line: "const plan = resolveWriteFencePlan(backend);",
    site: "J23",
    reason:
      "A store-owned transaction replays on a stale-snapshot refusal only when its graph-write fence is a keyed acquisition, whose deciding form advances the fence row; a serialized engine takes none and never replays.",
  },
  {
    file: "store/operations/write-transaction.ts",
    line: 'resolveWriteFencePlan(target).kind !== "engine-serialized"',
    site: "J9c",
    reason:
      "An adopted engine-serialized transaction proves its writer slot before any constrained-write read.",
  },
  {
    file: "backend/drizzle/postgres.ts",
    line: "resolveWriteFencePlan(fenceTarget),",
    site: "J14",
    reason:
      "acquireSchemaWriteFence resolves the plan for the per-graph schema-commit advisory lock and its FOR UPDATE. Refuses an unfenced backend: commitSchemaVersion reads the active version and writes the flip in separate statements, and says so in its own comment.",
  },
  {
    file: "backend/drizzle/postgres.ts",
    line: "resolveWriteFencePlan(fenceTarget),",
    site: "J15",
    reason:
      "lockActiveSchemaVersion resolves the plan for the managed writer's FOR SHARE on the active schema row — J14's other half, so the two must resolve one decision. Refuses an unfenced backend: the transaction HOLDS this lock across the writes it fences.",
  },
  {
    file: "backend/drizzle/postgres.ts",
    line: "const schemaFenceFusionPlan = resolveWriteFencePlan(fenceTarget);",
    site: "J16",
    reason:
      "schemaFenceInsertLockClause resolves the plan for the FOR SHARE the fused managed-insert programs carry INSIDE their own statement, and offers no such program where the plan is a fence row, which no clause can take. An empty clause is correct only for serialized writers.",
  },
  {
    file: "backend/drizzle/engine/create-sql-backend.ts",
    line: "const fencePlan = resolveWriteFencePlan(declarationFenceTarget);",
    site: "J17",
    reason:
      "createSqlBackend resolves the plan once, from the profile's DECLARED capabilities (before its capability tail runs, since the tail needs this plan's conflict fact to derive optimistic-retry), and gates markSchemaFencedInsertEligible on the result — every dialect profile this factory assembles shares this one resolution.",
  },
  {
    file: "backend/drizzle/trusted-import.ts",
    line: "const plan = resolveWriteFencePlan(backend);",
    site: "J18",
    reason:
      "lockPostgresTrustedImportTables resolves the plan for the trusted-import table lock. The one site that takes a table lock with no advisory lock preceding it — the import owns the whole node and edge relations for its duration and runs inside its own transaction.",
  },
  {
    file: "backend/drizzle/sqlite.ts",
    line: "resolveWriteFencePlan(fenceTarget),",
    site: "J19",
    reason:
      "lockSchemaVersionForWrite resolves the plan for SQLite's schema-commit/writer fence — the SQLite counterpart to J14/J15's PostgreSQL FOR UPDATE/FOR SHARE pair. Under mechanism: \"row\" the fence row is taken as a preceding statement in the same transaction before the plain schema-version read, giving a concurrent schema commit and this write the row to contend on.",
  },
  {
    file: "graph-merge/adopted-transaction.ts",
    line: 'if (resolveWriteFencePlan(txBackend).kind !== "engine-serialized") return;',
    site: "J20",
    reason:
      "Adopted merge application acquires the engine writer slot before plan decision reads, using the same writer-slot helper as constrained writes.",
  },
  {
    file: "store/operations/write-fence-prelude.ts",
    line: "const plan = resolveWriteFencePlan(txBackend);",
    site: "J21",
    reason:
      "The store write-fence prelude's one freshness decision (composed merge application, durable store operations, the read-set fence, and provenance's support reads) admits a plan that serializes writers per its caller's rule (engine-serialized always; caller-serialized for provenance only) and otherwise requires observed read-committed isolation; missing coordination evidence is refused.",
  },
  {
    file: "backend/drizzle/sqlite.ts",
    line: "const fencePlan = resolveWriteFencePlan(fenceTarget);",
    site: "J24",
    reason:
      "The SQLite operation layer resolves the plan into its node-row lock plan (`resolveNodeRowLockPlan`) and into whether it offers fused managed writes; under engine-serialized (every bundled SQLite driver) it takes no node-row locks, so the closed node-delete program omits its leading lock slots, which would lock nothing. PostgreSQL resolves the same decision off J16's plan.",
  },
  {
    file: "store/operations/node-operations.ts",
    line: "if (!serializesWriters(resolveWriteFencePlan(target))) {",
    site: "J25",
    reason:
      "A hard delete takes the node's delete lock before its cascade reads connected edges only where writers contend; a writer-serializing plan (engine- or caller-serialized) has no concurrent edge write to wait for, so it pays no lock statement.",
  },
  {
    file: "interchange/import.ts",
    line: "endpointLocksContend: !serializesWriters(resolveWriteFencePlan(target)),",
    site: "J26",
    reason:
      "An import attempt resolves the plan once to learn whether other writers can contend for endpoint rows; under a writer-serializing plan a live node the import skipped needs no locked re-read, as before endpoint locks existed.",
  },
  {
    file: "store/operations/node-operations.ts",
    line: "if (serializesWriters(resolveWriteFencePlan(target))) {",
    site: "J27",
    reason:
      "A composition cascade reads its members' liveness through each member's delete lock, before it reads the members' connected edges, only where writers contend, the same rule as J25's hard delete; a writer-serializing plan has no concurrent write to wait for and reads the members unlocked.",
  },
  {
    file: "store/operations/node-row-locks.ts",
    line: "return resolveNodeRowLockPlan(resolveWriteFencePlan(target));",
    site: "J28",
    reason:
      "A node update's planning read takes the update lock, held to the update's write, only where writers contend, the same rule as J25 and J27; under a writer-serializing plan the write transaction already holds the writer slot when the read runs, so the read stays the plain getNode / getNodes read. The same plan distinguishes physical row-lock retries from keyed fences which already own missing names.",
  },
  {
    file: "store/read-set-fence.ts",
    line: 'resolveWriteFencePlan(txBackend).kind === "engine-serialized" &&',
    site: "J29",
    reason:
      "A SQLite read-set check inside an adopted transaction needs a writer-slot witness from the same native generation before it reads.",
  },
  {
    file: "backend/drizzle/postgres.ts",
    line: "const resolvedPlan = resolveWriteFencePlan(fenceTarget);",
    site: "J30",
    reason:
      "resolveClearFencePlan resolves the PostgreSQL clear fence plan (exclusive schema-clear fence with read_committed check, advisory lock / FOR UPDATE or nonblocking upgrade, portable fence row, and unversioned clear table drain).",
  },
  {
    file: "store/materialize-removals.ts",
    line: "const plan = resolveWriteFencePlan(target);",
    site: "J33",
    reason:
      "drainVectorSlotStorage resolves the plan for the relation lock a removal takes before it drops vector tables. It degrades rather than refuses: without a table-lock drain the DROP TABLE takes its own lock, as before.",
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
    line: 'const revisionType = dialect === "postgres" ? "BIGINT" : "INTEGER";',
    site: "J12",
    reason: "Column-type selection in a migration — not a lock.",
  },
  {
    file: "backend/migrate-recorded-time.ts",
    line: 'const recordedAtType = dialect === "postgres" ? "TIMESTAMPTZ" : "TEXT";',
    site: "J12",
    reason: "Column-type selection in a migration — not a lock.",
  },
  {
    file: "backend/migrate-recorded-time.ts",
    line: 'return dialect === "postgres" ?',
    site: "J12",
    reason: "Column-type selection in a migration — not a lock.",
  },
  {
    file: "store/algorithms/iterative-graph-operation.ts",
    line: 'if (rounds.started || ctx.backend.dialect !== "postgres") throw error;',
    site: "J11",
    reason: "A PostgreSQL error-code classification — not a lock.",
  },
  {
    file: "store/algorithms/iterative-graph-operation.ts",
    line: 'ctx.backend.dialect === "postgres" ?',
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

/** Every bare `resolveWriteFencePlan(...)` call in `source`. */
function scanForResolveCalls(
  file: string,
  source: string,
): readonly FoundSite[] {
  const parsed = parseFile(file, source);
  const lines = source.split("\n");
  const sites: FoundSite[] = [];

  function visit(node: ts.Node): void {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "resolveWriteFencePlan"
    ) {
      // Key on the ENCLOSING STATEMENT's line, not the call expression's own
      // line: J9a/J9b call it inside an `if (...)` condition, where the call
      // expression's own start IS the statement's start, so this is
      // equivalent there and uniform everywhere else too.
      const start = node.getStart(parsed);
      const { line } = parsed.getLineAndCharacterOfPosition(start);
      sites.push({
        file,
        lineNumber: line + 1,
        line: (lines[line] ?? "").trim(),
      });
    }
    ts.forEachChild(node, (child) => {
      visit(child);
    });
  }

  visit(parsed);
  return sites;
}

function siteKey(site: Readonly<{ file: string; line: string }>): string {
  return `${site.file} ${site.line}`;
}

/** Both-directions diff, as MULTISETS of {@link siteKey} (see the recursion ratchet this mirrors). */
function diffAgainstInventory(
  found: readonly FoundSite[],
  declared: readonly InventoryEntry[],
): Readonly<{
  undeclared: readonly FoundSite[];
  stale: readonly InventoryEntry[];
}> {
  const remainingDeclaredKeys = declared
    .map((entry) => siteKey(entry))
    .toSorted();
  const undeclared = found.filter((site) => {
    const index = remainingDeclaredKeys.indexOf(siteKey(site));
    if (index === -1) return true;
    remainingDeclaredKeys.splice(index, 1);
    return false;
  });

  const remainingFoundKeys = found.map((site) => siteKey(site)).toSorted();
  const stale = declared.filter((entry) => {
    const index = remainingFoundKeys.indexOf(siteKey(entry));
    if (index === -1) return true;
    remainingFoundKeys.splice(index, 1);
    return false;
  });

  return { undeclared, stale };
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

describe("T17 — resolveWriteFencePlan has exactly 34 call sites", () => {
  const found = scanSourceTree(scanForResolveCalls);
  const diff = diffAgainstInventory(found, CALL_SITES);

  it("has exactly the 34 declared call sites, both directions", () => {
    expect(found).toHaveLength(34);
    expect(CALL_SITES).toHaveLength(34);
    const undeclaredReport = diff.undeclared.map(
      (site) => `${site.file}:${String(site.lineNumber)}  ${site.line}`,
    );
    if (undeclaredReport.length > 0) {
      throw new Error(
        `A resolveWriteFencePlan call exists at a site CALL_SITES does not declare:\n\n${undeclaredReport.join("\n")}`,
      );
    }
    const staleReport = diff.stale.map(
      (entry) => `${entry.file}  ${entry.line}`,
    );
    if (staleReport.length > 0) {
      throw new Error(
        `These CALL_SITES entries match no resolveWriteFencePlan call in src — the code moved or the site was removed:\n\n${staleReport.join("\n")}`,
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
      (site) => `${site.file}:${String(site.lineNumber)}  ${site.line}`,
    );
    if (undeclaredReport.length > 0) {
      throw new Error(
        `A dialect-literal comparison exists that NON_LOCK_EXEMPTIONS does not name:\n\n${undeclaredReport.join("\n")}`,
      );
    }
    const staleReport = nonLockDiff.stale.map(
      (entry) => `${entry.file}  ${entry.line}`,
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
    line: "sql`SELECT pg_advisory_xact_lock(hashtext(${graphId}), hashtext(${aliasKey}))`,",
    site: "N1",
    reason:
      "Serializes allocation of one namespace alias during fork; it is not a write-fence decision or reusable fence SQL.",
  },
  {
    file: "graph-merge/namespace-fork.ts",
    line: "sql`SELECT pg_try_advisory_xact_lock(hashtext(${graphId}), hashtext(${aliasKey})) AS acquired`,",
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
function scanForFenceTokens(
  file: string,
  source: string,
): readonly FoundSite[] {
  const parsed = parseFile(file, source);
  const lines = source.split("\n");
  const sites: FoundSite[] = [];
  const recordedLineNumbers = new Set<number>();

  function recordAt(position: number): void {
    const { line } = parsed.getLineAndCharacterOfPosition(position);
    const lineNumber = line + 1;
    if (recordedLineNumbers.has(lineNumber)) return;
    recordedLineNumbers.add(lineNumber);
    sites.push({ file, lineNumber, line: (lines[line] ?? "").trim() });
  }

  function visit(node: ts.Node): void {
    if (isStringOrTemplatePart(node)) {
      // Search the RAW source slice, not the decoded `.text`: a multi-line
      // template head's `.text` and the source slice agree here (none of
      // these files escape a backtick or `${` inside a fence statement), and
      // slicing lets `start + index` map straight back to a source position
      // without re-deriving an offset from decoded text.
      const start = node.getStart(parsed);
      const raw = source.slice(start, node.end);
      for (const token of FENCE_TOKENS) {
        let searchFrom = 0;
        for (;;) {
          const index = raw.indexOf(token, searchFrom);
          if (index === -1) break;
          recordAt(start + index);
          searchFrom = index + token.length;
        }
      }
    }
    ts.forEachChild(node, (child) => {
      visit(child);
    });
  }

  visit(parsed);
  return sites;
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
      proseDiff.stale.map((entry) => `${entry.file}  ${entry.line}`),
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
