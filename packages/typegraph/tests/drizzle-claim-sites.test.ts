/**
 * I9 baseline ratchet — records today's "no Drizzle here" claim sites (13
 * occurrences across 11 files, repo-root-rooted) as a both-directions
 * inventory. A new unqualified claim and a stale recorded row are both
 * defects: the former lets an unaudited claim of Drizzle absence ship, the
 * latter lets the two most consumer-visible ones (the shipped README, the
 * whole heading in `backend-setup.md`) quietly drop off the ledger.
 *
 * NOTE ON THIS FILE'S OWN TEXT: every recorded `text` value below is split
 * across a string concatenation at the boundary between the claim word and
 * its suffix, so this file's own source never spells the claim phrase
 * contiguously — `scripts/drizzle-claim-inventory.ts` also scans `.ts` files
 * repo-wide, and a literal, unbroken occurrence here would inflate its own
 * recorded count.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { scanClaimSites } from "../scripts/drizzle-claim-inventory";

const CLAIM_WORD = "Drizzle";

/** Derived by `node --import tsx scripts/drizzle-claim-inventory.ts`. */
type RecordedClaimSite = Readonly<{
  file: string;
  anchor: "exact-text-in-file";
  ordinal: number;
  text: string;
}>;

const RECORDED_CLAIM_SITES: readonly RecordedClaimSite[] = [
  {
    file: "README.md",
    anchor: "exact-text-in-file",
    ordinal: 1,
    text:
      "strategy authors can use the complete " +
      CLAIM_WORD +
      "-free contract vocabulary from",
  },
  {
    file: "apps/docs/src/content/docs/architecture.md",
    anchor: "exact-text-in-file",
    ordinal: 1,
    text:
      "graph DSL and its schema-derived types from the " + CLAIM_WORD + "-free",
  },
  {
    file: "apps/docs/src/content/docs/architecture.md",
    anchor: "exact-text-in-file",
    ordinal: 1,
    text:
      "import the full " +
      CLAIM_WORD +
      "-free port vocabulary, including `GraphBackend`,",
  },
  {
    file: "apps/docs/src/content/docs/backend-setup.md",
    anchor: "exact-text-in-file",
    ordinal: 1,
    text: "## " + CLAIM_WORD + "-Free Entrypoints",
  },
  {
    file: "apps/docs/src/content/docs/fulltext-search.md",
    anchor: "exact-text-in-file",
    ordinal: 1,
    text: "from the " + CLAIM_WORD + "-free backend-authoring entrypoint.",
  },
  {
    file: "packages/typegraph/README.md",
    anchor: "exact-text-in-file",
    ordinal: 1,
    text:
      CLAIM_WORD +
      "-free `@nicia-ai/typegraph/core` entrypoint. Custom backend, dialect, and",
  },
  {
    file: "packages/typegraph/README.md",
    anchor: "exact-text-in-file",
    ordinal: 1,
    text:
      "search-strategy authors can import the complete " +
      CLAIM_WORD +
      "-free contract vocabulary",
  },
  {
    file: "packages/typegraph/src/backend/index.ts",
    anchor: "exact-text-in-file",
    ordinal: 1,
    text:
      "* " +
      CLAIM_WORD +
      "-free contracts for backend and query-strategy authors.",
  },
  {
    file: "packages/typegraph/src/backend/table-contribution.ts",
    anchor: "exact-text-in-file",
    ordinal: 1,
    text:
      "* " +
      CLAIM_WORD +
      "-free, so declaring contributions does not pull the concrete",
  },
  {
    file: "packages/typegraph/src/query/dialect/fulltext-strategy.ts",
    anchor: "exact-text-in-file",
    ordinal: 1,
    text:
      "* The tables this strategy owns, as " + CLAIM_WORD + "-free, already",
  },
  {
    file: "packages/typegraph/src/query/dialect/vector-strategy.ts",
    anchor: "exact-text-in-file",
    ordinal: 1,
    text:
      "* The per-field storage this strategy owns for `slot`, as " +
      CLAIM_WORD +
      "-free",
  },
  {
    file: "packages/typegraph/tests/table-contribution.test.ts",
    anchor: "exact-text-in-file",
    ordinal: 1,
    text:
      "// through `ownedTables` (" +
      CLAIM_WORD +
      "-free) and it flows into emitted DDL.",
  },
  {
    file: "packages/typegraph/type-smoke/strict-local-consumers.ts",
    anchor: "exact-text-in-file",
    ordinal: 1,
    text:
      "// declaration graph must remain " +
      CLAIM_WORD +
      "-free even though Drizzle itself is",
  },
];

function assignClaimOrdinals(
  sites: readonly Readonly<{ file: string; line: number; text: string }>[],
): readonly Readonly<{
  file: string;
  line: number;
  text: string;
  ordinal: number;
}>[] {
  const counts = new Map<string, number>();
  return sites.map((site) => {
    const key = `${site.file}\u0000${site.text}`;
    const ordinal = (counts.get(key) ?? 0) + 1;
    counts.set(key, ordinal);
    return { ...site, ordinal };
  });
}

function matchesRecordedSite(
  scanned: Readonly<{
    file: string;
    line: number;
    text: string;
    ordinal: number;
  }>,
  recorded: RecordedClaimSite,
): boolean {
  return (
    scanned.file === recorded.file &&
    scanned.text === recorded.text &&
    scanned.ordinal === recorded.ordinal
  );
}

describe("drizzle claim-site inventory", () => {
  it("does not inventory mutation-testing workspaces", () => {
    const root = mkdtempSync(path.join(tmpdir(), "typegraph-claim-inventory-"));
    const mutationDirectory = path.join(root, ".stryker-tmp", "sandbox");
    try {
      mkdirSync(mutationDirectory, { recursive: true });
      writeFileSync(
        path.join(root, "visible.md"),
        "A " + CLAIM_WORD + "-free public contract.\n",
      );
      writeFileSync(
        path.join(mutationDirectory, "copied.md"),
        "A " + CLAIM_WORD + "-free copied contract.\n",
      );

      expect(scanClaimSites(root)).toEqual([
        {
          file: "visible.md",
          line: 1,
          text: "A " + CLAIM_WORD + "-free public contract.",
        },
      ]);
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  it("does not let ignored workspace files change the repository inventory", () => {
    const root = mkdtempSync(path.join(tmpdir(), "typegraph-claim-inventory-"));
    try {
      execFileSync("git", ["init", "--quiet"], { cwd: root });
      writeFileSync(path.join(root, ".gitignore"), "ignored.md\n");
      writeFileSync(
        path.join(root, "tracked.md"),
        "A " + CLAIM_WORD + "-free tracked contract.\n",
      );
      writeFileSync(
        path.join(root, "untracked.md"),
        "A " + CLAIM_WORD + "-free untracked contract.\n",
      );
      writeFileSync(
        path.join(root, "ignored.md"),
        "A " + CLAIM_WORD + "-free ignored note.\n",
      );
      execFileSync("git", ["add", ".gitignore", "tracked.md"], { cwd: root });

      expect(scanClaimSites(root)).toEqual([
        {
          file: "tracked.md",
          line: 1,
          text: "A " + CLAIM_WORD + "-free tracked contract.",
        },
        {
          file: "untracked.md",
          line: 1,
          text: "A " + CLAIM_WORD + "-free untracked contract.",
        },
      ]);
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  it("has the recorded shape: 13 occurrences across 11 files", () => {
    expect(RECORDED_CLAIM_SITES.length).toBe(13);
    expect(new Set(RECORDED_CLAIM_SITES.map((site) => site.file)).size).toBe(
      11,
    );
  });

  it("matches scanClaimSites() both directions", () => {
    const scanned = assignClaimOrdinals(scanClaimSites());

    expect(scanned.length).toBe(13);
    expect(new Set(scanned.map((site) => site.file)).size).toBe(11);

    for (const site of scanned) {
      expect(
        RECORDED_CLAIM_SITES.some((recorded) =>
          matchesRecordedSite(site, recorded),
        ),
        `claim site not in the recorded inventory: ${site.file}:${site.line} (#${String(site.ordinal)})`,
      ).toBe(true);
    }

    for (const recorded of RECORDED_CLAIM_SITES) {
      expect(
        scanned.some((site) => matchesRecordedSite(site, recorded)),
        `recorded claim site no longer exists: ${recorded.file} (#${String(recorded.ordinal)})`,
      ).toBe(true);
    }

    for (const recorded of RECORDED_CLAIM_SITES) {
      const scannedSite = scanned.find((site) =>
        matchesRecordedSite(site, recorded),
      );
      expect(scannedSite?.text).toBe(recorded.text);
    }
  });

  it("counts every recorded file's occurrences", () => {
    const scanned = scanClaimSites();
    const countsByFile = new Map<string, number>();
    for (const site of scanned) {
      countsByFile.set(site.file, (countsByFile.get(site.file) ?? 0) + 1);
    }

    const recordedCountsByFile = new Map<string, number>();
    for (const site of RECORDED_CLAIM_SITES) {
      recordedCountsByFile.set(
        site.file,
        (recordedCountsByFile.get(site.file) ?? 0) + 1,
      );
    }

    expect(Object.fromEntries(countsByFile)).toEqual(
      Object.fromEntries(recordedCountsByFile),
    );
  });
});
