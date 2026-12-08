/**
 * Shared ratchet and transitional-ledger helper for guard suites.
 *
 * Every count ratchet reads its committed floor and baseline from data files
 * (`tests/guards/ratchet-baselines.json` and `tests/statement-site-ledger.json`)
 * and checks row accounting against `tests/guards/transitional-ledger.yaml`:
 *
 *   baseline === floor + sum(row.count for rows targeting this family)
 *
 * Semantics, identical for every count ratchet:
 * - measured > baseline: always fails, naming the family and instructing the
 *   caller to revert or add a ledger row. Update mode NEVER raises anything.
 * - measured < baseline: fails in normal mode with the exact update command
 *   (`pnpm --filter @nicia-ai/typegraph guards:update`). Under update mode
 *   (`TYPEGRAPH_RATCHET_UPDATE=1`), shrinks the sole row or explicitly
 *   attributed rows, deleting rows whose count hits 0.
 *     2. Apply any remaining decrease to the family's floor.
 *     3. Recompute baseline = floor + sum(remaining row counts) === measured.
 *
 * Note on `family-at-or-below-floor` removal checks:
 * Because `baseline === floor + sum(row.count)` is enforced and every counted
 * row (`family !== "none"`) must have `count > 0`, a `family-at-or-below-floor`
 * row cannot go stale while it is still counted in `transitional-ledger.yaml`
 * (`ledgerTotal > 0` implies `baseline > floor`). Removal of such rows happens
 * through the decrease path above (`guards:update` shrinks and deletes rows
 * once the measured count falls back toward the floor).
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { parse as parseYaml, stringify as stringifyYaml } from "yaml";

import { serializePrettierJson } from "./prettier-json";

const GUARDS_DIR = import.meta.dirname;
const PACKAGE_ROOT = path.resolve(GUARDS_DIR, "..", "..");
const REPO_ROOT = path.resolve(PACKAGE_ROOT, "..", "..");

const DEFAULT_LEDGER_PATH = path.join(GUARDS_DIR, "transitional-ledger.yaml");
const DEFAULT_BASELINES_PATH = path.join(GUARDS_DIR, "ratchet-baselines.json");
const DEFAULT_STATEMENT_SITE_LEDGER_PATH = path.join(
  PACKAGE_ROOT,
  "tests",
  "statement-site-ledger.json",
);

const UPDATE_ENV_VAR = "TYPEGRAPH_RATCHET_UPDATE";
const ATTRIBUTE_ENV_VAR = "TYPEGRAPH_RATCHET_ATTRIBUTE";
const LEDGER_STAGE_ENV_VAR = "TYPEGRAPH_LEDGER_STAGE";
export const UPDATE_COMMAND = "pnpm --filter @nicia-ai/typegraph guards:update";

const STATEMENT_SITE_CATEGORIES = ["s", "p", "d", "o", "v", "b"] as const;
export type StatementSiteCategory = (typeof STATEMENT_SITE_CATEGORIES)[number];
export type StatementSiteCounts = Readonly<
  Record<StatementSiteCategory, number>
>;

export type LedgerStage = "L" | "C7";

type RemovalCheckRoot = "package" | "repo";

type RemovalCheck =
  | Readonly<{
      kind: "pattern-absent";
      pattern: string;
      paths: readonly string[];
      root?: RemovalCheckRoot;
    }>
  | Readonly<{
      kind: "pattern-present";
      pattern: string;
      paths: readonly string[];
      root?: RemovalCheckRoot;
    }>
  | Readonly<{
      kind: "family-at-or-below-floor";
      family: string;
    }>
  | Readonly<{
      kind: "typecheck";
      tsconfig?: string;
    }>
  | Readonly<{
      kind: "all";
      checks: readonly RemovalCheck[];
    }>;

type TransitionalLedgerRow = Readonly<{
  id: string;
  family: string;
  count: number;
  owner: string;
  stage: LedgerStage;
  reason: string;
  removal: RemovalCheck;
}>;

export type TransitionalLedger = Readonly<{
  version: 1;
  later_than_L: readonly string[];
  rows: readonly TransitionalLedgerRow[];
}>;

type RatchetEntry = Readonly<{
  floor: number;
  baseline: number;
}>;

export type RatchetBaselinesFile = Readonly<{
  families: Readonly<Record<string, RatchetEntry>>;
}>;

type StatementSiteFileEntry = Readonly<{
  floor: StatementSiteCounts;
  baseline: StatementSiteCounts;
  projectionMembers?: readonly string[];
}>;

export type StatementSiteLedgerFile = Readonly<{
  files: Readonly<Record<string, StatementSiteFileEntry>>;
}>;

export type RatchetPaths = Readonly<{
  ledgerPath?: string;
  baselinesPath?: string;
  statementSiteLedgerPath?: string;
}>;

type RemovalCheckContext = Readonly<{
  packageRoot: string;
  repoRoot: string;
  families: ReadonlyMap<string, RatchetEntry>;
  ledger: TransitionalLedger;
  stage?: LedgerStage;
  typecheckCache: Map<string, readonly string[]>;
}>;

type LedgerRowFailure = Readonly<{
  id: string;
  owner: string;
  stage: LedgerStage;
  failures: readonly string[];
}>;

export type LedgerEvaluation = Readonly<{
  accountingErrors: readonly string[];
  staleRows: readonly string[];
  deferredRows: readonly string[];
  stageFailures: readonly LedgerRowFailure[];
  floorFailures: readonly string[];
}>;

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertNonEmptyString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`${label} must be a non-empty string`);
  }
  return value;
}

function assertNonNegativeInteger(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new Error(`${label} must be a non-negative integer`);
  }
  return value;
}

function parseRemovalCheck(raw: unknown, label: string): RemovalCheck {
  if (!isRecord(raw)) {
    throw new Error(`${label} must be an object`);
  }
  const kind = raw["kind"];
  switch (kind) {
    case "pattern-absent":
    case "pattern-present": {
      const pattern = assertNonEmptyString(raw["pattern"], `${label}.pattern`);
      try {
        // Validate regex syntax eagerly so a malformed pattern fails loudly.
        void new RegExp(pattern);
      } catch (error) {
        throw new Error(`${label}.pattern is not a valid RegExp: ${pattern}`, {
          cause: error,
        });
      }
      const rawPaths = raw["paths"];
      if (!Array.isArray(rawPaths) || rawPaths.length === 0) {
        throw new Error(`${label}.paths must be a non-empty string array`);
      }
      const paths = rawPaths.map((entry, index) =>
        assertNonEmptyString(entry, `${label}.paths[${index}]`),
      );
      const rawRoot = raw["root"];
      if (
        rawRoot !== undefined &&
        rawRoot !== "package" &&
        rawRoot !== "repo"
      ) {
        throw new Error(`${label}.root must be "package" or "repo"`);
      }
      return rawRoot === undefined ?
          { kind, pattern, paths }
        : { kind, pattern, paths, root: rawRoot };
    }
    case "family-at-or-below-floor": {
      const family = assertNonEmptyString(raw["family"], `${label}.family`);
      return { kind, family };
    }
    case "typecheck": {
      const rawTsconfig = raw["tsconfig"];
      if (rawTsconfig === undefined) return { kind };
      const tsconfig = assertNonEmptyString(rawTsconfig, `${label}.tsconfig`);
      return { kind, tsconfig };
    }
    case "all": {
      const rawChecks = raw["checks"];
      if (!Array.isArray(rawChecks) || rawChecks.length === 0) {
        throw new Error(`${label}.checks must be a non-empty array`);
      }
      const checks = rawChecks.map((child, index) =>
        parseRemovalCheck(child, `${label}.checks[${index}]`),
      );
      return { kind, checks };
    }
    default: {
      throw new Error(
        `${label}.kind must be one of "pattern-absent", "pattern-present", "family-at-or-below-floor", "typecheck", "all"`,
      );
    }
  }
}

export function parseTransitionalLedger(yamlText: string): TransitionalLedger {
  const parsed: unknown = parseYaml(yamlText);
  if (!isRecord(parsed)) {
    throw new Error("transitional-ledger.yaml must parse to a YAML mapping");
  }
  if (parsed["version"] !== 1) {
    throw new Error("transitional-ledger.yaml version must be 1");
  }
  const rawLater = parsed["later_than_L"];
  if (!Array.isArray(rawLater)) {
    throw new TypeError(
      "transitional-ledger.yaml later_than_L must be an array",
    );
  }
  const laterThanL = rawLater.map((entry, index) =>
    assertNonEmptyString(entry, `later_than_L[${index}]`),
  );

  const rawRows = parsed["rows"];
  if (!Array.isArray(rawRows)) {
    throw new TypeError("transitional-ledger.yaml rows must be an array");
  }

  const seenIds = new Set<string>();
  const rows = rawRows.map((entry, index): TransitionalLedgerRow => {
    const label = `rows[${index}]`;
    if (!isRecord(entry)) {
      throw new Error(`${label} must be an object`);
    }
    const id = assertNonEmptyString(entry["id"], `${label}.id`);
    if (seenIds.has(id)) {
      throw new Error(`Duplicate ledger row id "${id}"`);
    }
    seenIds.add(id);

    const family = assertNonEmptyString(entry["family"], `${label}.family`);
    const count = assertNonNegativeInteger(entry["count"], `${label}.count`);
    if (family === "none" && count !== 0) {
      throw new Error(
        `Ledger row "${id}" has family "none" so count must be 0 (got ${count})`,
      );
    }
    if (family !== "none" && count === 0) {
      throw new Error(
        `Ledger row "${id}" targets family "${family}" so count must be > 0`,
      );
    }
    const owner = assertNonEmptyString(entry["owner"], `${label}.owner`);
    const rawStage = entry["stage"];
    if (rawStage !== "L" && rawStage !== "C7") {
      throw new Error(`Ledger row "${id}" stage must be "L" or "C7"`);
    }
    const reason = assertNonEmptyString(entry["reason"], `${label}.reason`);
    if (reason.includes("\n")) {
      throw new Error(`Ledger row "${id}" reason must be a single line`);
    }
    const removal = parseRemovalCheck(entry["removal"], `${label}.removal`);
    return {
      id,
      family,
      count,
      owner,
      stage: rawStage,
      reason,
      removal,
    };
  });

  return {
    version: 1,
    later_than_L: laterThanL,
    rows,
  };
}

export function loadTransitionalLedger(
  ledgerPath: string = DEFAULT_LEDGER_PATH,
): TransitionalLedger {
  return parseTransitionalLedger(fs.readFileSync(ledgerPath, "utf8"));
}

export function serializeTransitionalLedger(
  ledger: TransitionalLedger,
): string {
  return stringifyYaml(ledger, { lineWidth: 0 });
}

export function writeTransitionalLedger(
  ledger: TransitionalLedger,
  ledgerPath: string = DEFAULT_LEDGER_PATH,
): void {
  if (!fs.existsSync(ledgerPath)) {
    fs.writeFileSync(ledgerPath, serializeTransitionalLedger(ledger), "utf8");
    return;
  }
  const original = fs.readFileSync(ledgerPath, "utf8");
  const previous = parseTransitionalLedger(original);
  const rowStarts = [...original.matchAll(/^ {2}- id: /gmu)].map(
    (match) => match.index,
  );
  if (rowStarts.length !== previous.rows.length)
    throw new Error("Ledger row layout is unsupported");
  const header =
    rowStarts.length === 0 ? original : original.slice(0, rowStarts[0]);
  const nextById = new Map(ledger.rows.map((row) => [row.id, row]));
  const rowTexts = new Map<string, string>();
  for (let index = 0; index < previous.rows.length; index += 1) {
    const oldRow = previous.rows[index];
    if (oldRow === undefined) continue;
    const nextRow = nextById.get(oldRow.id);
    if (nextRow === undefined) continue;
    const start = rowStarts[index];
    if (start === undefined) throw new Error("Missing ledger row offset");
    const oldText = original.slice(
      start,
      rowStarts[index + 1] ?? original.length,
    );
    const { count: oldCount, ...oldOther } = oldRow;
    const { count: nextCount, ...nextOther } = nextRow;
    const sameOther = JSON.stringify(oldOther) === JSON.stringify(nextOther);
    const nextText =
      sameOther ?
        oldText.replace(/^( {4}count: )\d+/mu, `$1${nextCount}`)
      : stringifyYaml({ rows: [nextRow] }, { lineWidth: 0 }).replace(
          /^rows:\n/u,
          "",
        );
    if (sameOther && oldCount !== nextCount && nextText === oldText)
      throw new Error(`Missing count for row ${oldRow.id}`);
    rowTexts.set(oldRow.id, nextText);
    nextById.delete(oldRow.id);
  }
  for (const row of nextById.values()) {
    rowTexts.set(
      row.id,
      stringifyYaml({ rows: [row] }, { lineWidth: 0 }).replace(/^rows:\n/u, ""),
    );
  }
  const rowBody = ledger.rows.map((row) => rowTexts.get(row.id) ?? "").join("");
  const headerChanged =
    JSON.stringify(previous.later_than_L) !==
    JSON.stringify(ledger.later_than_L);
  const sourceHeader =
    headerChanged ?
      serializeTransitionalLedger({ ...ledger, rows: [] })
    : header;
  const nextHeader =
    ledger.rows.length === 0 ?
      sourceHeader.replace(/rows:\s*$/u, "rows: []\n")
    : sourceHeader.replace(/rows: \[\]\n$/u, "rows:\n");
  const output = nextHeader + rowBody;
  if (
    JSON.stringify(parseTransitionalLedger(output)) !== JSON.stringify(ledger)
  )
    throw new Error("Ledger write failed round-trip validation");
  if (output !== original) fs.writeFileSync(ledgerPath, output, "utf8");
}

function parseRatchetBaselines(jsonText: string): RatchetBaselinesFile {
  const parsed: unknown = JSON.parse(jsonText);
  if (!isRecord(parsed) || !isRecord(parsed["families"])) {
    throw new Error("ratchet-baselines.json must contain a families object");
  }
  const families: Record<string, RatchetEntry> = {};
  for (const [family, rawEntry] of Object.entries(parsed["families"])) {
    if (!isRecord(rawEntry)) {
      throw new Error(
        `ratchet-baselines.json family "${family}" must be an object`,
      );
    }
    const floor = assertNonNegativeInteger(
      rawEntry["floor"],
      `families.${family}.floor`,
    );
    const baseline = assertNonNegativeInteger(
      rawEntry["baseline"],
      `families.${family}.baseline`,
    );
    families[family] = { floor, baseline };
  }
  return { families };
}

export function loadRatchetBaselines(
  baselinesPath: string = DEFAULT_BASELINES_PATH,
): RatchetBaselinesFile {
  return parseRatchetBaselines(fs.readFileSync(baselinesPath, "utf8"));
}

export function writeRatchetBaselines(
  data: RatchetBaselinesFile,
  baselinesPath: string = DEFAULT_BASELINES_PATH,
): void {
  const sortedFamilies = Object.fromEntries(
    Object.entries(data.families).toSorted(([left], [right]) =>
      left.localeCompare(right),
    ),
  );
  fs.writeFileSync(
    baselinesPath,
    serializePrettierJson({ families: sortedFamilies }),
    "utf8",
  );
}

function parseStatementSiteCounts(
  raw: unknown,
  label: string,
): StatementSiteCounts {
  if (!isRecord(raw)) {
    throw new Error(`${label} must be an object`);
  }
  return {
    s: assertNonNegativeInteger(raw["s"], `${label}.s`),
    p: assertNonNegativeInteger(raw["p"], `${label}.p`),
    d: assertNonNegativeInteger(raw["d"], `${label}.d`),
    o: assertNonNegativeInteger(raw["o"], `${label}.o`),
    v: assertNonNegativeInteger(raw["v"], `${label}.v`),
    b: assertNonNegativeInteger(raw["b"], `${label}.b`),
  };
}

function parseStatementSiteLedger(jsonText: string): StatementSiteLedgerFile {
  const parsed: unknown = JSON.parse(jsonText);
  if (!isRecord(parsed) || !isRecord(parsed["files"])) {
    throw new Error("statement-site-ledger.json must contain a files object");
  }
  const files: Record<string, StatementSiteFileEntry> = {};
  for (const [file, rawEntry] of Object.entries(parsed["files"])) {
    if (!isRecord(rawEntry)) {
      throw new Error(
        `statement-site-ledger.json entry "${file}" must be an object`,
      );
    }
    const rawProjectionMembers = rawEntry["projectionMembers"];
    let projectionMembers: readonly string[] | undefined;
    if (rawProjectionMembers !== undefined) {
      if (!Array.isArray(rawProjectionMembers)) {
        throw new TypeError(
          `statement-site-ledger.json "${file}".projectionMembers must be an array`,
        );
      }
      projectionMembers = rawProjectionMembers.map((member, index) =>
        assertNonEmptyString(
          member,
          `files["${file}"].projectionMembers[${index}]`,
        ),
      );
    }

    if ("floor" in rawEntry || "baseline" in rawEntry) {
      const floor = parseStatementSiteCounts(
        rawEntry["floor"],
        `files["${file}"].floor`,
      );
      const baseline = parseStatementSiteCounts(
        rawEntry["baseline"],
        `files["${file}"].baseline`,
      );
      files[file] =
        projectionMembers === undefined ?
          { floor, baseline }
        : { floor, baseline, projectionMembers };
    } else {
      const counts = parseStatementSiteCounts(rawEntry, `files["${file}"]`);
      files[file] =
        projectionMembers === undefined ?
          { floor: counts, baseline: counts }
        : { floor: counts, baseline: counts, projectionMembers };
    }
  }
  return { files };
}

export function loadStatementSiteLedger(
  statementSiteLedgerPath: string = DEFAULT_STATEMENT_SITE_LEDGER_PATH,
): StatementSiteLedgerFile {
  return parseStatementSiteLedger(
    fs.readFileSync(statementSiteLedgerPath, "utf8"),
  );
}

export function writeStatementSiteLedger(
  data: StatementSiteLedgerFile,
  statementSiteLedgerPath: string = DEFAULT_STATEMENT_SITE_LEDGER_PATH,
): void {
  const sortedFiles = Object.fromEntries(
    Object.entries(data.files).toSorted(([left], [right]) =>
      left.localeCompare(right),
    ),
  );
  fs.writeFileSync(
    statementSiteLedgerPath,
    serializePrettierJson({ files: sortedFiles }),
    "utf8",
  );
}

function statementSiteFamilyKey(
  file: string,
  category: StatementSiteCategory,
): string {
  return `statement-site:${file}#${category}`;
}

function loadAllRatchetFamilies(
  paths: RatchetPaths = {},
): ReadonlyMap<string, RatchetEntry> {
  const baselines = loadRatchetBaselines(paths.baselinesPath);
  const statementSites = loadStatementSiteLedger(paths.statementSiteLedgerPath);
  const families = new Map<string, RatchetEntry>();

  for (const [family, entry] of Object.entries(baselines.families)) {
    families.set(family, entry);
  }
  for (const [file, fileEntry] of Object.entries(statementSites.files)) {
    for (const category of STATEMENT_SITE_CATEGORIES) {
      const key = statementSiteFamilyKey(file, category);
      if (families.has(key)) {
        throw new Error(`Duplicate ratchet family key "${key}"`);
      }
      families.set(key, {
        floor: fileEntry.floor[category],
        baseline: fileEntry.baseline[category],
      });
    }
  }
  return families;
}

function ledgerCountForFamily(
  ledger: TransitionalLedger,
  family: string,
): number {
  let total = 0;
  for (const row of ledger.rows) {
    if (row.family === family) total += row.count;
  }
  return total;
}

function collectCheckedFamilies(check: RemovalCheck): readonly string[] {
  switch (check.kind) {
    case "family-at-or-below-floor": {
      return [check.family];
    }
    case "all": {
      return check.checks.flatMap((child) => collectCheckedFamilies(child));
    }
    case "pattern-absent":
    case "pattern-present":
    case "typecheck": {
      return [];
    }
  }
}

function validateLedgerAccounting(
  ledger: TransitionalLedger,
  families: ReadonlyMap<string, RatchetEntry>,
): readonly string[] {
  const errors: string[] = [];

  for (const row of ledger.rows) {
    if (row.family !== "none" && !families.has(row.family)) {
      errors.push(
        `Ledger row "${row.id}" references unknown family "${row.family}"`,
      );
    }
    for (const checkedFamily of collectCheckedFamilies(row.removal)) {
      if (!families.has(checkedFamily)) {
        errors.push(
          `Ledger row "${row.id}" removal check references unknown family "${checkedFamily}"`,
        );
      }
    }
  }

  for (const [family, entry] of families) {
    const ledgerTotal = ledgerCountForFamily(ledger, family);
    const expectedBaseline = entry.floor + ledgerTotal;
    if (entry.baseline !== expectedBaseline) {
      errors.push(
        `Family "${family}": baseline (${entry.baseline}) !== floor (${entry.floor}) + ledger rows (${ledgerTotal}); expected ${expectedBaseline}`,
      );
    }
  }

  return errors;
}

function collectFilesForCheck(
  targetPath: string,
  skipGuardsDir: boolean,
  guardsDirResolved: string,
): readonly string[] {
  if (!fs.existsSync(targetPath)) return [];
  const stat = fs.statSync(targetPath);
  if (stat.isFile()) return [targetPath];
  if (!stat.isDirectory()) return [];

  const resolvedTarget = path.resolve(targetPath);
  const files: string[] = [];
  for (const entry of fs.readdirSync(resolvedTarget, { withFileTypes: true })) {
    const full = path.join(resolvedTarget, entry.name);
    if (entry.isDirectory()) {
      if (skipGuardsDir && path.resolve(full) === guardsDirResolved) continue;
      if (entry.name === "node_modules" || entry.name === "dist") continue;
      files.push(
        ...collectFilesForCheck(full, skipGuardsDir, guardsDirResolved),
      );
    } else if (entry.isFile()) {
      files.push(full);
    }
  }
  return files;
}

function findPatternHits(
  pattern: string,
  relativePaths: readonly string[],
  baseRoot: string,
  packageRoot: string,
): readonly string[] {
  const regex = new RegExp(pattern);
  const guardsDirResolved = path.resolve(packageRoot, "tests", "guards");
  const hits: string[] = [];

  for (const relativePath of relativePaths) {
    const resolved = path.resolve(baseRoot, relativePath);
    const skipGuardsDir =
      !resolved.startsWith(guardsDirResolved + path.sep) &&
      resolved !== guardsDirResolved;
    for (const filePath of collectFilesForCheck(
      resolved,
      skipGuardsDir,
      guardsDirResolved,
    )) {
      const content = fs.readFileSync(filePath, "utf8");
      const lines = content.split("\n");
      for (const [index, line] of lines.entries()) {
        if (regex.test(line)) {
          const displayPath = path
            .relative(baseRoot, filePath)
            .split(path.sep)
            .join("/");
          hits.push(`${displayPath}:${index + 1}:${line.trim()}`);
        }
      }
    }
  }
  return hits;
}

function resolveTscBinary(): string {
  const candidates = [
    path.join(PACKAGE_ROOT, "node_modules", ".bin", "tsc"),
    path.join(REPO_ROOT, "node_modules", ".bin", "tsc"),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return "tsc";
}

function runPackageTypecheck(
  packageRoot: string,
  tsconfig: string,
): readonly string[] {
  const tscBinary = resolveTscBinary();
  const existingNodeOptions = process.env["NODE_OPTIONS"] ?? "";
  const nodeOptions =
    existingNodeOptions.includes("--max-old-space-size") ? existingNodeOptions
    : existingNodeOptions.length > 0 ?
      `${existingNodeOptions} --max-old-space-size=12288`
    : "--max-old-space-size=12288";
  try {
    execFileSync(tscBinary, ["-p", tsconfig, "--noEmit"], {
      cwd: packageRoot,
      encoding: "utf8",
      env: { ...process.env, NODE_OPTIONS: nodeOptions },
      maxBuffer: 16 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return [];
  } catch (error: unknown) {
    const stdout =
      isRecord(error) && typeof error["stdout"] === "string" ?
        error["stdout"]
      : "";
    const stderr =
      isRecord(error) && typeof error["stderr"] === "string" ?
        error["stderr"]
      : "";
    const combined = `${stdout}\n${stderr}`;
    const tsErrors = combined
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.includes("error TS"));
    if (tsErrors.length > 0) {
      return [
        `tsc -p ${tsconfig} --noEmit: ${tsErrors.length} error(s) (first: ${tsErrors[0]})`,
      ];
    }
    const message = error instanceof Error ? error.message : String(error);
    return [`tsc -p ${tsconfig} --noEmit failed: ${message}`];
  }
}

export function validateFloorsWithinBase(
  baselines: RatchetBaselinesFile,
  frozenBase: Readonly<Record<string, number>>,
  options: Readonly<{ requirePrefixMatch?: string }> = {},
): readonly string[] {
  const errors: string[] = [];
  const baseFamilies = Object.keys(frozenBase).toSorted();

  if (options.requirePrefixMatch !== undefined) {
    const prefix = options.requirePrefixMatch;
    const prefixFamilies = Object.keys(baselines.families)
      .filter((family) => family.startsWith(prefix))
      .toSorted();
    for (const family of prefixFamilies) {
      if (!(family in frozenBase)) {
        errors.push(
          `Family "${family}" in ratchet-baselines.json is absent from the frozen Phase 0 BASE`,
        );
      }
    }
  }

  for (const family of baseFamilies) {
    const entry = baselines.families[family];
    const ceiling = frozenBase[family];
    if (entry === undefined || ceiling === undefined) {
      errors.push(
        `Frozen Phase 0 BASE family "${family}" is missing from ratchet-baselines.json`,
      );
      continue;
    }
    if (entry.floor > ceiling) {
      errors.push(
        `Family "${family}": floor (${entry.floor}) > frozen Phase 0 BASE (${ceiling}); changing BASE is a design decision, not a ratchet update`,
      );
    }
  }
  return errors;
}

export function validateRawFloorsWithinBase(
  baselines: RatchetBaselinesFile,
  frozenBase: Readonly<Record<string, number>>,
): readonly string[] {
  return validateFloorsWithinBase(baselines, frozenBase, {
    requirePrefixMatch: "raw:",
  });
}

function evaluateRemovalCheck(
  check: RemovalCheck,
  context: RemovalCheckContext,
): readonly string[] {
  switch (check.kind) {
    case "pattern-absent": {
      const baseRoot =
        check.root === "repo" ? context.repoRoot : context.packageRoot;
      const hits = findPatternHits(
        check.pattern,
        check.paths,
        baseRoot,
        context.packageRoot,
      );
      return hits.map((hit) => `\`${check.pattern}\` still present: ${hit}`);
    }
    case "pattern-present": {
      const baseRoot =
        check.root === "repo" ? context.repoRoot : context.packageRoot;
      const hits = findPatternHits(
        check.pattern,
        check.paths,
        baseRoot,
        context.packageRoot,
      );
      return hits.length > 0 ?
          []
        : [`\`${check.pattern}\` not found in ${check.paths.join(", ")}`];
    }
    case "family-at-or-below-floor": {
      // Because `baseline === floor + sum(row.count)` is enforced and every
      // counted row has `count > 0`, a `family-at-or-below-floor` row cannot
      // go stale in default mode while it is still counted in the ledger;
      // removal happens through the decrease path (`guards:update`).
      const entry = context.families.get(check.family);
      if (entry === undefined) {
        return [`Unknown family "${check.family}"`];
      }
      const ledgerTotal = ledgerCountForFamily(context.ledger, check.family);
      if (entry.baseline > entry.floor || ledgerTotal > 0) {
        return [
          `Family "${check.family}": baseline ${entry.baseline} > floor ${entry.floor} (ledger rows: ${ledgerTotal})`,
        ];
      }
      return [];
    }
    case "typecheck": {
      // Runs only at stage L/C7; default mode skips spawning `tsc` so routine
      // guard runs stay fast and stale detection is decided by the row's
      // pattern checks.
      if (context.stage === undefined) return [];
      const tsconfig = check.tsconfig ?? "tsconfig.json";
      const cacheKey = `${context.packageRoot}\u0000${tsconfig}`;
      const cached = context.typecheckCache.get(cacheKey);
      if (cached !== undefined) return cached;
      const result = runPackageTypecheck(context.packageRoot, tsconfig);
      context.typecheckCache.set(cacheKey, result);
      return result;
    }
    case "all": {
      return check.checks.flatMap((child) =>
        evaluateRemovalCheck(child, context),
      );
    }
  }
}

function isRowDeferredAtStage(
  row: TransitionalLedgerRow,
  ledger: TransitionalLedger,
  stage: LedgerStage,
): boolean {
  if (stage === "C7") return false;
  const ownerTokens = row.owner
    .split(/\/|,|\bthen\b/giu)
    .map((owner) => owner.trim())
    .filter((owner) => owner.length > 0);
  return (
    ownerTokens.length > 0 &&
    ownerTokens.every((owner) => ledger.later_than_L.includes(owner))
  );
}

export function evaluateTransitionalLedger(
  options: Readonly<{
    stage?: LedgerStage;
    paths?: RatchetPaths;
    packageRoot?: string;
    repoRoot?: string;
  }> = {},
): LedgerEvaluation {
  const paths = options.paths ?? {};
  const packageRoot = options.packageRoot ?? PACKAGE_ROOT;
  const repoRoot = options.repoRoot ?? REPO_ROOT;
  const ledger = loadTransitionalLedger(paths.ledgerPath);
  const families = loadAllRatchetFamilies(paths);
  const accountingErrors = validateLedgerAccounting(ledger, families);
  const context: RemovalCheckContext = {
    packageRoot,
    repoRoot,
    families,
    ledger,
    ...(options.stage === undefined ? {} : { stage: options.stage }),
    typecheckCache: new Map<string, readonly string[]>(),
  };

  const staleRows: string[] = [];
  const deferredRows: string[] = [];
  const stageFailures: LedgerRowFailure[] = [];
  const floorFailures: string[] = [];

  if (options.stage === undefined) {
    for (const row of ledger.rows) {
      if (row.removal.kind === "typecheck") continue;
      const failures = evaluateRemovalCheck(row.removal, context);
      if (failures.length === 0) {
        staleRows.push(
          `Stale ledger row "${row.id}" (owner ${row.owner}): its removal check already passes — remove the row from transitional-ledger.yaml`,
        );
      }
    }
    return {
      accountingErrors,
      staleRows,
      deferredRows,
      stageFailures,
      floorFailures,
    };
  }

  const stage = options.stage;
  const deferredFamilies = new Set<string>();
  for (const row of ledger.rows) {
    if (isRowDeferredAtStage(row, ledger, stage)) {
      deferredRows.push(`DEFERRED to ${row.owner}: ${row.id} (${row.reason})`);
      if (row.family !== "none") deferredFamilies.add(row.family);
      continue;
    }
    const removalFailures = evaluateRemovalCheck(row.removal, context);
    const failures =
      stage === "C7" && removalFailures.length === 0 ?
        ["Row still present in transitional-ledger.yaml (must be empty at C7)"]
      : removalFailures;
    if (failures.length > 0) {
      stageFailures.push({
        id: row.id,
        owner: row.owner,
        stage: row.stage,
        failures,
      });
    } else if (stage === "L") {
      // At stage L, a non-deferred row whose removal check passes is still an
      // unremoved row in the ledger.
      stageFailures.push({
        id: row.id,
        owner: row.owner,
        stage: row.stage,
        failures: [
          "Removal check passes but row is still present in transitional-ledger.yaml",
        ],
      });
    }
  }

  for (const [family, entry] of families) {
    if (stage === "L" && deferredFamilies.has(family)) continue;
    if (entry.baseline > entry.floor) {
      floorFailures.push(
        `Family "${family}": baseline ${entry.baseline} > floor ${entry.floor}`,
      );
    }
  }

  return {
    accountingErrors,
    staleRows,
    deferredRows,
    stageFailures,
    floorFailures,
  };
}

function isRatchetUpdateMode(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  return env[UPDATE_ENV_VAR] === "1";
}

export function resolveLedgerStageFromEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
): LedgerStage | undefined {
  const raw = env[LEDGER_STAGE_ENV_VAR];
  if (raw === undefined || raw === "") return undefined;
  if (raw === "L" || raw === "C7") return raw;
  throw new Error(
    `${LEDGER_STAGE_ENV_VAR} must be "L" or "C7" (got ${JSON.stringify(raw)})`,
  );
}

/**
 * Pure update step for shrinking a single family's committed numbers down to
 * `measured`. Never raises anything.
 *
 * Shrink the sole row, or only rows explicitly named by unique row id.
 *   2. Any remaining decrease lowers the family's floor.
 *   3. Baseline is recomputed as `floor + sum(remaining row counts)` === `measured`.
 */
function shrinkFamilyLedgerAndFloor(
  family: string,
  entry: RatchetEntry,
  measured: number,
  ledger: TransitionalLedger,
  attribution: ReadonlyMap<string, readonly string[]>,
): Readonly<{
  entry: RatchetEntry;
  ledger: TransitionalLedger;
  ledgerChanged: boolean;
}> {
  if (measured >= entry.baseline) {
    throw new Error(
      `shrinkFamilyLedgerAndFloor only lowers counts: family "${family}" measured ${measured} >= baseline ${entry.baseline}`,
    );
  }
  if (measured < 0 || !Number.isInteger(measured)) {
    throw new Error(
      `Measured count for "${family}" must be a non-negative integer (got ${measured})`,
    );
  }

  let remaining = entry.baseline - measured;
  let ledgerChanged = false;
  const updatedRows: TransitionalLedgerRow[] = [...ledger.rows];
  const familyRows = ledger.rows.filter((row) => row.family === family);
  const namedIds = attribution.get(family);
  if (familyRows.length >= 2 && namedIds === undefined) {
    const listing = familyRows
      .map(
        (row) =>
          `${row.id} (owner ${row.owner}, count ${row.count}, removal ${JSON.stringify(row.removal)})`,
      )
      .join("; ");
    throw new Error(
      `Ratchet "${family}": measured decrease ${remaining} has multiple rows: ${listing}. Set ${ATTRIBUTE_ENV_VAR}=${family}=<row-id>[,${family}=<row-id>…] or edit the ledger by hand.`,
    );
  }
  const selectedIds = namedIds ?? familyRows.map((row) => row.id);
  for (const id of selectedIds) {
    const index = updatedRows.findIndex(
      (row) => row.id === id && row.family === family,
    );
    if (index === -1)
      throw new Error(
        `Attribution row "${id}" does not belong to family "${family}"`,
      );
    const row = updatedRows[index];
    if (row === undefined || remaining === 0) break;
    const reduction = Math.min(row.count, remaining);
    remaining -= reduction;
    ledgerChanged = true;
    const nextCount = row.count - reduction;
    if (nextCount === 0) {
      updatedRows.splice(index, 1);
    } else {
      updatedRows[index] = { ...row, count: nextCount };
    }
  }

  const nextFloor = entry.floor - remaining;
  if (nextFloor < 0) {
    throw new Error(
      `Accounting error while shrinking "${family}": floor would become ${nextFloor}`,
    );
  }

  const nextLedger: TransitionalLedger = {
    ...ledger,
    rows: updatedRows,
  };
  const nextBaseline = nextFloor + ledgerCountForFamily(nextLedger, family);

  return {
    entry: { floor: nextFloor, baseline: nextBaseline },
    ledger: nextLedger,
    ledgerChanged,
  };
}

function parseAttribution(
  raw: string | undefined,
): ReadonlyMap<string, readonly string[]> {
  const result = new Map<string, string[]>();
  if (raw === undefined || raw === "") return result;
  for (const pair of raw.split(",")) {
    const separator = pair.lastIndexOf("=");
    if (separator <= 0 || separator === pair.length - 1) {
      throw new Error(
        `${ATTRIBUTE_ENV_VAR} must contain <family>=<row-id> entries`,
      );
    }
    const family = pair.slice(0, separator);
    const id = pair.slice(separator + 1);
    const ids = result.get(family) ?? [];
    if (ids.includes(id))
      throw new Error(`Duplicate attribution for row "${id}"`);
    ids.push(id);
    result.set(family, ids);
  }
  return result;
}

function familyPrefixOf(family: string): string {
  const lastColon = family.lastIndexOf(":");
  return lastColon === -1 ? "" : family.slice(0, lastColon + 1);
}

export type RatchetCountAssertOptions = Readonly<{
  paths?: RatchetPaths;
  updateMode?: boolean;
  details?: readonly string[];
}>;

export type RatchetAssertOptions = Readonly<{
  paths?: RatchetPaths;
  updateMode?: boolean;
  detailsByFamily?: Readonly<Record<string, readonly string[]>>;
  /**
   * Optional explicit family prefixes (e.g. `["raw:"]`) whose complete set of
   * committed baseline families must be present in `measuredByFamily`. Even
   * when omitted, every prefix appearing in `measuredByFamily` is checked for
   * exact family-set equality against `ratchet-baselines.json`.
   */
  prefixes?: readonly string[];
}>;

function assertRatchetEntriesInternal(
  measuredByFamily: Readonly<Record<string, number>>,
  options: Readonly<{
    paths?: RatchetPaths;
    updateMode?: boolean;
    detailsByFamily?: Readonly<Record<string, readonly string[]>>;
    enforcePrefixCompleteness: boolean;
    prefixes?: readonly string[];
  }>,
): void {
  const paths = options.paths ?? {};
  const updateMode = options.updateMode ?? isRatchetUpdateMode();
  const attribution = parseAttribution(process.env[ATTRIBUTE_ENV_VAR]);
  const detailsByFamily = options.detailsByFamily ?? {};

  const baselines = loadRatchetBaselines(paths.baselinesPath);
  let ledger = loadTransitionalLedger(paths.ledgerPath);
  const nextFamilies: Record<string, RatchetEntry> = { ...baselines.families };

  const failures: string[] = [];
  let baselinesDirty = false;
  let ledgerDirty = false;

  if (options.enforcePrefixCompleteness) {
    const prefixes = new Set<string>(options.prefixes);
    for (const family of Object.keys(measuredByFamily)) {
      const prefix = familyPrefixOf(family);
      if (prefix !== "") prefixes.add(prefix);
    }
    for (const prefix of [...prefixes].toSorted()) {
      const missing = Object.keys(baselines.families)
        .filter(
          (family) =>
            familyPrefixOf(family) === prefix && !(family in measuredByFamily),
        )
        .toSorted();
      if (missing.length > 0) {
        failures.push(
          `Ratchet prefix "${prefix}": measured families omitted committed baseline families: ${missing.join(", ")}. Every family under "${prefix}" must be measured.`,
        );
      }
    }
  }

  for (const [family, measured] of Object.entries(measuredByFamily)) {
    const entry = nextFamilies[family];
    if (entry === undefined) {
      failures.push(
        `Unknown ratchet family "${family}" (measured ${measured}): register it in tests/guards/ratchet-baselines.json.`,
      );
      continue;
    }

    const ledgerTotal = ledgerCountForFamily(ledger, family);
    const expectedBaseline = entry.floor + ledgerTotal;
    if (entry.baseline !== expectedBaseline) {
      failures.push(
        `Ratchet "${family}": baseline (${entry.baseline}) !== floor (${entry.floor}) + ledger rows (${ledgerTotal}). Fix ratchet-baselines.json or transitional-ledger.yaml so baseline == floor + Σ row.count.`,
      );
      continue;
    }

    if (measured > entry.baseline) {
      const details = detailsByFamily[family];
      const detailBlock =
        details !== undefined && details.length > 0 ?
          `\n  Sites:\n${details.map((line) => `    ${line}`).join("\n")}`
        : "";
      failures.push(
        `Ratchet "${family}": measured ${measured} > baseline ${entry.baseline} (floor ${entry.floor} + ${ledgerTotal} ledger rows). Revert the increase or add a ledger row in tests/guards/transitional-ledger.yaml.${detailBlock}`,
      );
      continue;
    }

    if (measured < entry.baseline) {
      if (!updateMode) {
        failures.push(
          `Ratchet "${family}": measured ${measured} < baseline ${entry.baseline} (floor ${entry.floor}). Tighten the baseline by running: ${UPDATE_COMMAND}`,
        );
        continue;
      }
      let shrunk: ReturnType<typeof shrinkFamilyLedgerAndFloor>;
      try {
        shrunk = shrinkFamilyLedgerAndFloor(
          family,
          entry,
          measured,
          ledger,
          attribution,
        );
      } catch (error) {
        failures.push(error instanceof Error ? error.message : String(error));
        continue;
      }
      nextFamilies[family] = shrunk.entry;
      ledger = shrunk.ledger;
      baselinesDirty = true;
      if (shrunk.ledgerChanged) ledgerDirty = true;
    }
  }

  if (baselinesDirty) {
    writeRatchetBaselines({ families: nextFamilies }, paths.baselinesPath);
  }
  if (ledgerDirty) {
    writeTransitionalLedger(ledger, paths.ledgerPath);
  }
  if (failures.length > 0) throw new Error(failures.join("\n\n"));
}

/**
 * Asserts a single scalar ratchet family (for tests that measure one named
 * count per `it()` rather than a prefix family map).
 */
export function assertRatchetCount(
  family: string,
  measured: number,
  options: RatchetCountAssertOptions = {},
): void {
  assertRatchetEntriesInternal(
    { [family]: measured },
    {
      ...(options.paths === undefined ? {} : { paths: options.paths }),
      ...(options.updateMode === undefined ?
        {}
      : { updateMode: options.updateMode }),
      ...(options.details === undefined ?
        {}
      : { detailsByFamily: { [family]: options.details } }),
      enforcePrefixCompleteness: false,
    },
  );
}

/**
 * Asserts a map of ratchet families and enforces exact family-set equality for
 * every prefix present in `measuredByFamily` (plus any explicit `prefixes`):
 * dropping a family from a scanner's family table fails immediately.
 */
export function assertRatchetCounts(
  measuredByFamily: Readonly<Record<string, number>>,
  options: RatchetAssertOptions = {},
): void {
  assertRatchetEntriesInternal(measuredByFamily, {
    ...(options.paths === undefined ? {} : { paths: options.paths }),
    ...(options.updateMode === undefined ?
      {}
    : { updateMode: options.updateMode }),
    ...(options.detailsByFamily === undefined ?
      {}
    : { detailsByFamily: options.detailsByFamily }),
    ...(options.prefixes === undefined ? {} : { prefixes: options.prefixes }),
    enforcePrefixCompleteness: true,
  });
}

export type StatementSiteAssertOptions = Readonly<{
  paths?: RatchetPaths;
  updateMode?: boolean;
  declaredFunctionsByFile?: ReadonlyMap<string, ReadonlySet<string>>;
  sitesByFileAndCategory?: ReadonlyMap<string, readonly string[]>;
}>;

export function assertStatementSiteRatchet(
  measuredByFile: ReadonlyMap<string, StatementSiteCounts>,
  options: StatementSiteAssertOptions = {},
): void {
  const paths = options.paths ?? {};
  const updateMode = options.updateMode ?? isRatchetUpdateMode();
  const attribution = parseAttribution(process.env[ATTRIBUTE_ENV_VAR]);
  const statementLedger = loadStatementSiteLedger(
    paths.statementSiteLedgerPath,
  );
  let transitionalLedger = loadTransitionalLedger(paths.ledgerPath);

  const nextFiles: Record<string, StatementSiteFileEntry> = {
    ...statementLedger.files,
  };
  const failures: string[] = [];
  let statementLedgerDirty = false;
  let transitionalLedgerDirty = false;

  const allFiles = new Set<string>([
    ...Object.keys(statementLedger.files),
    ...measuredByFile.keys(),
  ]);

  for (const file of [...allFiles].toSorted((left, right) =>
    left.localeCompare(right),
  )) {
    const measured = measuredByFile.get(file) ?? {
      s: 0,
      p: 0,
      d: 0,
      o: 0,
      v: 0,
      b: 0,
    };
    const recorded = nextFiles[file];
    if (recorded === undefined) {
      const nonZero = STATEMENT_SITE_CATEGORIES.filter(
        (category) => measured[category] > 0,
      );
      if (nonZero.length > 0) {
        const siteList = nonZero
          .flatMap((category) => {
            const key = `${file}#${category}`;
            const sites = options.sitesByFileAndCategory?.get(key);
            return sites !== undefined && sites.length > 0 ?
                sites
              : [`${category}:${measured[category]}`];
          })
          .join(", ");
        failures.push(
          `Ratchet "statement-site:${file}": file has statement sites (${siteList}) but no ledger row. Convert them or add a ledger row in tests/guards/transitional-ledger.yaml and tests/statement-site-ledger.json.`,
        );
      }
      continue;
    }

    const nextFloor = { ...recorded.floor };
    const nextBaseline = { ...recorded.baseline };

    for (const category of STATEMENT_SITE_CATEGORIES) {
      const family = statementSiteFamilyKey(file, category);
      const entry: RatchetEntry = {
        floor: recorded.floor[category],
        baseline: recorded.baseline[category],
      };
      const ledgerTotal = ledgerCountForFamily(transitionalLedger, family);
      const expectedBaseline = entry.floor + ledgerTotal;
      if (entry.baseline !== expectedBaseline) {
        failures.push(
          `Ratchet "${family}": baseline (${entry.baseline}) !== floor (${entry.floor}) + ledger rows (${ledgerTotal}). Fix statement-site-ledger.json or transitional-ledger.yaml.`,
        );
        continue;
      }

      const actual = measured[category];
      if (actual > entry.baseline) {
        const sites = options.sitesByFileAndCategory?.get(
          `${file}#${category}`,
        );
        const detail = sites?.length ? ` Sites: ${sites.join(", ")}` : "";
        failures.push(
          `Ratchet "${family}": measured ${actual} > baseline ${entry.baseline} (floor ${entry.floor} + ${ledgerTotal} ledger rows). Revert the increase or add a ledger row in tests/guards/transitional-ledger.yaml.${detail}`,
        );
        continue;
      }

      if (actual < entry.baseline) {
        if (!updateMode) {
          failures.push(
            `Ratchet "${family}": measured ${actual} < baseline ${entry.baseline} (floor ${entry.floor}). Tighten the baseline by running: ${UPDATE_COMMAND}`,
          );
          continue;
        }
        let shrunk: ReturnType<typeof shrinkFamilyLedgerAndFloor>;
        try {
          shrunk = shrinkFamilyLedgerAndFloor(
            family,
            entry,
            actual,
            transitionalLedger,
            attribution,
          );
        } catch (error) {
          failures.push(error instanceof Error ? error.message : String(error));
          continue;
        }
        nextFloor[category] = shrunk.entry.floor;
        nextBaseline[category] = shrunk.entry.baseline;
        transitionalLedger = shrunk.ledger;
        statementLedgerDirty = true;
        if (shrunk.ledgerChanged) transitionalLedgerDirty = true;
      }
    }

    nextFiles[file] =
      recorded.projectionMembers === undefined ?
        { floor: nextFloor, baseline: nextBaseline }
      : {
          floor: nextFloor,
          baseline: nextBaseline,
          projectionMembers: recorded.projectionMembers,
        };

    if (options.declaredFunctionsByFile !== undefined) {
      const declared =
        options.declaredFunctionsByFile.get(file) ?? new Set<string>();
      for (const name of recorded.projectionMembers ?? []) {
        if (!declared.has(name)) {
          failures.push(
            `${file}: projection member ${name} is not a function in the file.`,
          );
        }
      }
    }
  }

  if (statementLedgerDirty) {
    writeStatementSiteLedger(
      { files: nextFiles },
      paths.statementSiteLedgerPath,
    );
  }
  if (transitionalLedgerDirty) {
    writeTransitionalLedger(transitionalLedger, paths.ledgerPath);
  }
  if (failures.length > 0) throw new Error(failures.join("\n"));
}
