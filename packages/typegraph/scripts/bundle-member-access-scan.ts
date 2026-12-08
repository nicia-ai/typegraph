/**
 * THE TYPE-AWARE ACCESS SCANNER for {@link OptionalGraphBackendMember}s (I6,
 * T21) — the live counterpart to `tests/capability-operation-cover.test.ts`
 * (T11b), which reads the COMMITTED baseline fixture instead.
 *
 * For every optional `GraphBackend` member — derived at runtime from the
 * checker, never hand-copied (see {@link deriveOptionalGraphBackendMembers})
 * — this walks `src/**` (minus the exclusions below) for every syntactic
 * shape that reads it off a receiver, classifies each live access, and
 * reports the seven-bucket partition `tests/bundle-member-access.test.ts`
 * pins: `pilot`, `annotated-residue`, `statically-required`, `reasoned`,
 * `deferred`, `excluded` ({@link EXCLUDED_ACCESS_SITES} — the WS1-era
 * `backend/drizzle/trusted-import.ts` carve-out plus the `create-sql-backend.ts`
 * self-reference, each made visible and individually pinned rather than
 * hidden behind a file-pattern exclusion), and (implicitly, by omission)
 * not-an-access.
 *
 * ## The receiver test, in two arms
 *
 * A candidate node's member name matching one of the 102 optional members is
 * necessary but not sufficient — `currentState.ctx.vectorStrategy`
 * (`query/compiler/standard-pass-pipeline.ts`) also spells `.vectorStrategy`
 * off SOME receiver, and that receiver is a compiler-pass context, not a
 * `GraphBackend` slice. A candidate is a genuine access only when its
 * (non-nullable) receiver type resolves the member to a declaration that:
 *
 * - (a) **`"declared"`**: lives in `src/backend/types.ts` — this is
 *   `GraphBackend`, `TransactionBackend`, and every `Pick<>`/`Omit<>`/role
 *   alias built from them, because `Pick<GraphBackend, K>` over a concrete
 *   object type keeps the ORIGINAL property symbol rather than synthesizing
 *   a new one; or
 * - (b) **`"derived"`**: is itself a `PropertySignature` outside
 *   `types.ts` whose OWN type node textually mentions `GraphBackend`,
 *   `TransactionBackend` or `HistoryStoreBackend` — the shape a bespoke
 *   role type takes when it re-exposes a member via
 *   `NonNullable<GraphBackend["executeStatement"]>` rather than a `Pick`.
 *
 * Neither arm matching means the name match is coincidental — the candidate
 * is dropped, not reported. `NOT_AN_ACCESS_SITES` below is a hand-curated
 * catalog of exactly this: near-misses a naive (grep-shaped) scanner would
 * count that this one correctly excludes, kept so a regression that widens
 * the receiver test has something concrete to fail against.
 *
 * ## The brand skip (I21)
 *
 * A member bound by `bind.ts` (`bindCore`/`bindExtra`/…) comes back branded
 * `{ [BUNDLE_BINDING]: true }` — a unique symbol TypeScript spells
 * `__@BUNDLE_BINDING@<id>` in `checker.getPropertiesOfType`'s output. A
 * candidate whose (non-nullable) receiver type carries a property whose name
 * CONTAINS that substring is a read of an already-bound value, not a raw
 * port read, and is dropped rather than reported. This is the mechanism that
 * makes `pilot === 0` reachable at all — delete the brand (Mutation D) and
 * every rewired call site's binding destructure reappears as a raw access.
 *
 * ## Classification
 *
 * A member that is a `CAPABILITY_BUNDLES` core/extra member classifies (in
 * order) as `statically-required` (the `(file, member)` pair is named in
 * {@link STATICALLY_REQUIRED_SITES}), `annotated-residue` (SOME registry
 * operation `sites[]` entry with the same `(file, member)` — lines are never
 * read — carries a `rewiring` annotation), `guarded-facade` (a statement
 * facade access at a {@link GUARDED_FACADE_SITES} pair whose enclosing
 * function calls the declared guard) or `pilot` (none of these). A listed
 * pair's class holds for every access arm, the facade included. A member
 * that is instead in `UNBUNDLED_OPTIONAL_MEMBERS` classifies by its own
 * `kind` (`reasoned`/`deferred`). A member in neither partition is a hard
 * error naming it — the registry's totality proof is compile-time; this is
 * its runtime twin over the members the scanner can actually observe being
 * read.
 *
 * ## Honest statement of its limits
 *
 * - **It sees VALUE accesses only.** A member named inside a string or
 *   template literal — `"...backend.executeStatement..."`,
 *   `` `${prefix}.executeStatement` `` — is invisible by construction: the
 *   candidate node types are `PropertyAccessExpression`,
 *   `ElementAccessExpression` (string-literal key) and `BindingElement`,
 *   never a bare string token. `NOT_AN_ACCESS_SITES` documents the one
 *   pilot-relevant instance so a reader does not mistake the omission for an
 *   oversight.
 * - **`(file, line, member)` collapses onto ACCESS NODES, not physical
 *   lines.** Two accesses on one source line — `backend.tableNames ?
 *   createSqlSchema(backend.tableNames) : undefined` — are two rows sharing
 *   a `line`, which is why `store/store.ts`'s single `tableNames` line
 *   contributes 2 to that member's count.
 * - **Renaming a bound import defeats the brand skip only in the direction
 *   that matters least.** An IMPORT rename of a bound accessor
 *   (`bindCore as customName`) still calls the real function and returns the
 *   really-branded value, so the skip still applies — there is no bypass
 *   here, unlike the recursion-inventory scanner's documented one for
 *   `assumeRecursiveTraversalSupported`.
 * - **Dynamic `port[name]` indexing survives only inside
 *   `src/backend/capabilities/bind.ts`**, which is excluded from the scanned
 *   scope by design (it is the accessor's OWN internal plumbing, not a
 *   consumer read) — Contract R1–R2 residue is therefore nil inside the
 *   scanned scope, not merely unmeasured.
 */
import path from "node:path";

import * as ts from "typescript";

import {
  CAPABILITY_BUNDLES,
  type CapabilityBundleDefinition,
  type CapabilityBundleOperationSite,
  type OptionalGraphBackendMember,
  UNBUNDLED_OPTIONAL_MEMBERS,
  type UnbundledOptionalMember,
} from "../src/backend/capabilities/bundle-registry";
import {
  assignSymbolOrdinals,
  enclosingSymbolPath,
  normalizeAstNodeText,
} from "../tests/guards/ast-symbol-key";

/** How one live access classifies, per §Classification above. */
export type BundleMemberAccessClass =
  | "pilot"
  | "guarded-facade"
  | "annotated-residue"
  | "reasoned"
  | "deferred"
  | "statically-required"
  | "excluded";

/** One member access node the scanner accepted (passed the receiver test, not brand-skipped). */
export type BundleMemberAccessRow = Readonly<{
  /** Package-relative, POSIX-separated, relative to `src/`. */
  file: string;
  /** Enclosing AST symbol path (outermost to innermost, `/`-joined). */
  symbol: string;
  /** 1-based ordinal within `(file, symbol, member)` in source order. */
  ordinal: number;
  /** Normalized source text fingerprint of the access node. */
  fingerprint: string;
  /** 1-based line of the access node. */
  line: number;
  member: OptionalGraphBackendMember;
  class: BundleMemberAccessClass;
  /** `checker.typeToString` of the receiver expression's own type. */
  receiverType: string;
  /**
   * Which arm of the receiver test accepted this candidate; `"facade"` is a
   * statement-facade call (`dispatch` / `hasStatement` / `statementMember`), whose key names the
   * member.
   */
  arm: "declared" | "derived" | "facade";
}>;

export type BundleMemberAccessScan = Readonly<{
  rows: readonly BundleMemberAccessRow[];
  byClass: Readonly<Record<BundleMemberAccessClass, number>>;
  /** Live count per member name, over every one of the 102 optional members (0 included). */
  perMember: Readonly<Record<string, number>>;
}>;

/**
 * The two `(file, member)` pairs whose executeStatement is a STATIC compile
 * time requirement (`Required<Pick<...>>` / `NonNullable<...>`-typed, never
 * absent by construction) rather than a runtime-verdict-gated read. Asserted
 * POSITIVELY by the test — each must appear in the scan output — so a
 * regression in the receiver test's arm (b) that stops resolving these
 * fails loudly instead of silently shrinking the bucket.
 */
export const STATICALLY_REQUIRED_SITES: readonly Readonly<{
  file: string;
  member: string;
  declaringType: string;
  reason: string;
}>[] = [
  {
    file: "store/materialize-removals.ts",
    member: "executeStatement",
    declaringType: "SchemaWriteTransactionBackend",
    reason:
      'SchemaWriteTransactionBackend (src/backend/types.ts) declares executeStatement as NonNullable<TransactionBackend["executeStatement"]> — the schema-write transaction always carries it.',
  },
  {
    file: "graph-merge/provenance-store.ts",
    member: "executeStatement",
    declaringType: "SidecarClaimPort",
    reason:
      "SidecarClaimPort's own executeStatement field is typed NonNullable<GraphBackend[\"executeStatement\"]> (arm b) — the claim's fenced transaction is required to run the drain statement.",
  },
];

/** Facade accesses admitted by a guard in the same enclosing function. */
export const GUARDED_FACADE_SITES: readonly Readonly<{
  file: string;
  member: string;
  guard: string;
  reason: string;
}>[] = [
  {
    file: "graph-merge/store-operation.ts",
    member: "executeStatement",
    guard: "requireOperationStatementMembers",
    reason:
      "The durable-operation transaction requires its statement bundle before dispatching the evidence insert.",
  },
  {
    file: "store/operation-scope.ts",
    member: "executeStatement",
    guard: "hasStatement",
    reason:
      "G4 generation-owned unit statements require a savepoint-capable session gateway before dispatch; owner K1-5 (openTransactionSession).",
  },
];

function isEnclosingFunction(
  node: ts.Node,
): node is ts.FunctionLikeDeclaration {
  return (
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isConstructorDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node)
  );
}

/** Only a call in the nearest enclosing function earns a declared facade guard. */
export function isGuardedFacadeSite(
  file: string,
  member: string,
  node: ts.Node,
): boolean {
  const site = GUARDED_FACADE_SITES.find(
    (entry) => entry.file === file && entry.member === member,
  );
  if (site === undefined) return false;

  const enclosingFunction = ts.findAncestor(node.parent, isEnclosingFunction);
  if (enclosingFunction?.body === undefined) {
    return false;
  }
  const guard = site.guard;

  function callsGuard(current: ts.Node): boolean {
    if (isEnclosingFunction(current) && current !== enclosingFunction) {
      return false;
    }
    if (
      ts.isCallExpression(current) &&
      ts.isIdentifier(current.expression) &&
      current.expression.text === guard
    ) {
      return true;
    }
    return ts.forEachChild(current, callsGuard) === true;
  }

  return callsGuard(enclosingFunction.body);
}

/**
 * Candidates a naive (grep- or name-shaped) scanner would count that the
 * type-aware receiver test correctly drops — kept as a catalog so a reader
 * can tell "correctly excluded" from "not looked at", and so a future
 * regression that widens the receiver test has a concrete fixture to fail.
 * Asserted twice by the test: the `(file, member)` key never appears in the
 * live scan, and `snippet` still occurs verbatim in the file (so the
 * assertion cannot pass vacuously after an unrelated edit moves the line).
 */
export const NOT_AN_ACCESS_SITES: readonly Readonly<{
  file: string;
  member: string;
  snippet: string;
  reason: string;
}>[] = [
  {
    file: "store/recorded-capture/guards.ts",
    member: "executeStatement",
    snippet: "Recorded-time capture requires backend.executeStatement",
    reason:
      "the member is named inside an error-message string literal, not read off a receiver — string and template literals are never candidate nodes",
  },
  {
    file: "query/builder/read-instant-template.ts",
    member: "compileSql",
    snippet: "backend?.compileSql === undefined",
    reason:
      'the receiver is SqlCompilerBackend (Readonly<{ compileSql?: CompileSqlFunction }>, declared in this file) — a bespoke compile port whose compileSql field type ("CompileSqlFunction") names none of GraphBackend/TransactionBackend/HistoryStoreBackend, so neither receiver-test arm accepts it',
  },
  {
    file: "query/builder/read-instant-template.ts",
    member: "compileSql",
    snippet: "backend.compileSql(compiled)",
    reason:
      "the same bespoke SqlCompilerBackend receiver as the guard immediately above it",
  },
  {
    file: "query/compiler/standard-pass-pipeline.ts",
    member: "vectorStrategy",
    snippet: "currentState.ctx.vectorStrategy",
    reason:
      "M-4's compiler-context collision: PredicateCompilerContext (src/query/compiler/predicates.ts) declares its OWN \"vectorStrategy?: VectorStrategy\" field, unrelated to GraphBackend's member of the same name — neither receiver-test arm accepts it",
  },
];

/**
 * `src/backend/drizzle/**` used to be excluded wholesale (`/^backend\/drizzle\//`).
 * That directory-wide glob is broader than what Contract I2 actually ratified:
 * "backend implementations — outside the scanner's scope by construction (they
 * *are* the members)" names specific files whose accesses are a backend
 * calling a member on an object it just built itself
 * (`contribution-members.ts:447` — `contributionMaterializer.rebuildContribution`,
 * called from inside the same `createContributionMembers` that constructs
 * `contributionMaterializer`; `contribution-materializations.ts:1494,1694` —
 * `executeStatement` on the always-present `SchemaWriteTransactionBackend`).
 * Those are named below, individually.
 *
 * `create-sql-backend.ts` is NOT given a file-pattern exclusion, even though
 * its one current access (`operations.lockSchemaVersionForWrite`, read off
 * the operation-backend layer this same factory just built, to republish as
 * the assembled backend's own member) is the same Contract-I2 self-reference
 * shape as the two files above: this factory assembles the ENTIRE adapter
 * literal, so its access surface is expected to keep growing, and a glob
 * here would make every future read invisible to the scanner rather than
 * one. Its single site is named individually in
 * {@link EXCLUDED_ACCESS_SITES} instead, so a second read in this factory
 * is a new row the scan reports rather than silent debt.
 *
 * `backend/drizzle/trusted-import.ts` is NOT excluded by file pattern (B10)
 * either: its four accesses are classified `excluded` the same way, via
 * {@link EXCLUDED_ACCESS_SITES} — a pinned inventory rather than a glob
 * hole, per the B9-checkpoint ruling ("Trusted-import gap: INVENTORIED
 * EXCLUSION, ruled"). Any OTHER file added under `backend/drizzle/**` is
 * in-scope by default — only these are named here.
 */
const EXCLUDED_FILE_PATTERNS: readonly RegExp[] = [
  /^backend\/drizzle\/postgres\.ts$/,
  /^backend\/drizzle\/sqlite\.ts$/,
  /^backend\/drizzle\/contribution-materializations\.ts$/,
  /^backend\/drizzle\/engine\/members\/contribution-members\.ts$/,
  /^backend\/types\.ts$/,
  /^backend\/graph-backend-keys\.ts$/,
  /^backend\/member-classes\.ts$/,
  /^store\/history-store-backend\.ts$/,
  /^backend\/capabilities\//,
];

/**
 * The exactly-four `backend/drizzle/trusted-import.ts` accesses this batch
 * (B10) makes VISIBLE rather than hiding them behind the old blanket file
 * exclusion: `requireRawExecution`'s `executeRaw` presence-check-and-return
 * (`:40`, `:46`) and `requireStatementExecution`'s equivalent for
 * `executeStatement` (`:52`, `:58`). Both receivers are a bare
 * `TransactionBackend` parameter — the same shape as the tracked
 * `identity/sql-target.ts` / `store/recorded-capture/guards.ts`
 * STATEMENT_EXECUTION sites, not a backend reading its own guaranteed member —
 * so these are genuine accesses, not self-reference (Contract I2 does not
 * apply). They are a permanent, WS1-era carve-out instead: `trusted-import.ts`
 * is a second, backend-owned write path by design (a bulk, all-or-nothing
 * ingestion session that takes the managed-write fence itself, per its own
 * `WRITE_PIPELINE_EXEMPTIONS` entry in `eslint/write-pipeline-inventory.mjs`),
 * never routed through the bundle model's verdict/binding split.
 *
 * The fifth entry is the opposite shape: `create-sql-backend.ts`'s
 * `operations.lockSchemaVersionForWrite` IS a Contract-I2 self-reference (the
 * factory reading a member off the operation backend it just built, to
 * republish under the same name on the assembled adapter literal) — the same
 * shape the file-pattern exclusions above cover for `contribution-members.ts`
 * and `contribution-materializations.ts`. It is pinned here instead of
 * folded into a file-pattern exclusion because `create-sql-backend.ts`
 * assembles the entire adapter literal and its access surface is expected to
 * keep growing; a glob would make every future read invisible to the scanner
 * rather than only this one.
 *
 * Classified `excluded` FIRST, before statically-required/annotated-residue/
 * pilot/reasoned/deferred, and never absorbed into the reasoned floor or the
 * deferred ceiling — this is a SEVENTH bucket with its own exactly-five pin,
 * asserted both directions by `tests/bundle-member-access.test.ts`: every
 * `snippet` occurs verbatim in the file (a vacuity guard), and every one of
 * these five appears in the scan with class `excluded`.
 */
export const EXCLUDED_ACCESS_SITES: readonly Readonly<{
  file: string;
  member: string;
  count: number;
  snippet: string;
  reason: string;
}>[] = [
  {
    file: "backend/drizzle/trusted-import.ts",
    member: "executeRaw",
    count: 1,
    snippet: "if (backend.executeRaw === undefined) {",
    reason:
      "requireRawExecution's presence guard (:40) — a second, backend-owned write path by design, never routed through the bundle model.",
  },
  {
    file: "backend/drizzle/trusted-import.ts",
    member: "executeRaw",
    count: 1,
    snippet: "return backend.executeRaw;",
    reason:
      "requireRawExecution's return (:46) — a second, backend-owned write path by design, never routed through the bundle model.",
  },
  {
    file: "backend/drizzle/trusted-import.ts",
    member: "executeStatement",
    count: 1,
    snippet: "if (backend.executeStatement === undefined) {",
    reason:
      "requireStatementExecution's presence guard (:52) — a second, backend-owned write path by design, never routed through the bundle model.",
  },
  {
    file: "backend/drizzle/trusted-import.ts",
    member: "executeStatement",
    count: 1,
    snippet: "return backend.executeStatement;",
    reason:
      "requireStatementExecution's return (:58) — a second, backend-owned write path by design, never routed through the bundle model.",
  },
  {
    file: "backend/drizzle/engine/create-sql-backend.ts",
    member: "lockSchemaVersionForWrite",
    count: 1,
    snippet: "operations.lockSchemaVersionForWrite,",
    reason:
      "a Contract-I2 self-reference — the factory reads this member off the operation backend it just built, to republish it under the same name on the assembled adapter literal, not a consumer reading a foreign backend's member.",
  },
];

/** Textual reference the "derived" receiver-test arm accepts (§ receiver test). */
const BACKEND_TYPE_REFERENCE_PATTERN =
  /\b(GraphBackend|TransactionBackend|HistoryStoreBackend)\b/;

const packageRoot = path.resolve(import.meta.dirname, "..");
const sourceRoot = path.join(packageRoot, "src");

/** The statement facade, and its functions that name a member by key. */
const STATEMENT_FACADE_FILE = path.join(sourceRoot, "backend/statements.ts");
const STATEMENT_FACADE_FUNCTIONS: ReadonlySet<string> = new Set([
  "dispatch",
  "hasStatement",
  "statementMember",
  "resolveNodeSetUpdateMember",
]);

function toSourceRelativePosixPath(fileName: string): string {
  return path.relative(sourceRoot, fileName).split(path.sep).join("/");
}

function isInScope(sourceRelativeFile: string): boolean {
  if (sourceRelativeFile.endsWith(".d.ts")) return false;
  return !EXCLUDED_FILE_PATTERNS.some((pattern) =>
    pattern.test(sourceRelativeFile),
  );
}

/**
 * Mirrors `tests/backend-derivation-scan.ts`'s `createPackageProgram` shape,
 * with root names filtered to `src/**` — this scanner never needs the
 * `tests/**`/`examples/**`/`scripts/**` trees the shared tsconfig also
 * includes.
 */
function createSourceProgram(): ts.Program {
  const configPath = path.join(packageRoot, "tsconfig.json");
  const read = ts.readConfigFile(configPath, (file) => ts.sys.readFile(file));
  if (read.error !== undefined) {
    throw new Error(
      `Could not read ${configPath}: ${ts.flattenDiagnosticMessageText(read.error.messageText, " ")}`,
    );
  }
  const parsed = ts.parseJsonConfigFileContent(
    read.config,
    ts.sys,
    packageRoot,
  );
  const sourceRootWithSeparator = `${sourceRoot}${path.sep}`;
  const rootNames = parsed.fileNames.filter((fileName) =>
    fileName.startsWith(sourceRootWithSeparator),
  );
  return ts.createProgram({ rootNames, options: parsed.options });
}

function requireSourceFile(
  program: ts.Program,
  relativePath: string,
): ts.SourceFile {
  const sourceFile = program.getSourceFile(
    path.join(packageRoot, relativePath),
  );
  if (sourceFile === undefined) {
    throw new Error(
      `Could not load ${relativePath} from the scanner's program.`,
    );
  }
  return sourceFile;
}

/**
 * The 102 optional `GraphBackend` members, read off the CHECKER rather than
 * hand-copied — a member added or removed from `GraphBackend` changes this
 * set automatically. The size assertion is the scan's own
 * precondition: it throws, rather than silently scanning a stale set, the
 * moment `GraphBackend`'s optional surface moves without this scanner
 * (re-)running.
 */
function deriveOptionalGraphBackendMembers(
  checker: ts.TypeChecker,
  typesSourceFile: ts.SourceFile,
): ReadonlySet<string> {
  const alias = typesSourceFile.statements.find(
    (statement): statement is ts.TypeAliasDeclaration =>
      ts.isTypeAliasDeclaration(statement) &&
      statement.name.text === "GraphBackend",
  );
  if (alias === undefined) {
    throw new Error(
      `Could not find an exported "GraphBackend" type alias in ${typesSourceFile.fileName}.`,
    );
  }
  const symbol = checker.getSymbolAtLocation(alias.name);
  if (symbol === undefined) {
    throw new Error(
      'Could not resolve the symbol for the "GraphBackend" type alias.',
    );
  }
  const graphBackendType = checker.getDeclaredTypeOfSymbol(symbol);
  const optionalNames = checker
    .getPropertiesOfType(graphBackendType)
    .filter((property) => (property.flags & ts.SymbolFlags.Optional) !== 0)
    .map((property) => property.name);
  // 108 -> 110: node bulkHardDelete's `hardDeleteNodesBatch` and
  // `findEdgesConnectedToNodes` (#460).
  if (optionalNames.length !== 110) {
    throw new Error(
      `Expected exactly 110 optional GraphBackend members (the scan's own precondition); found ${optionalNames.length}. GraphBackend's optional surface has changed — re-derive every partition constant before trusting this scan.`,
    );
  }
  return new Set(optionalNames);
}

function bundleMemberNames(
  bundle: CapabilityBundleDefinition,
): readonly string[] {
  const core = bundle.kind === "gated" ? bundle.core : [];
  const extraMembers = (bundle.extras ?? []).flatMap((extra) => extra.members);
  return [...core, ...extraMembers];
}

function collectBundledMembers(): ReadonlySet<string> {
  const members = new Set<string>();
  for (const bundle of CAPABILITY_BUNDLES) {
    for (const member of bundleMemberNames(bundle)) members.add(member);
  }
  return members;
}

export function rewiringKey(file: string, member: string): string {
  return `${file}\u0000${member}`;
}

/**
 * Every `(file, member)` pair carrying a `rewiring` annotation on ANY of its
 * registry operation `sites[]` entries. Deliberately (file, member)-keyed,
 * never (file, line, member)-keyed (ruling 4): `sites[].lines` stays
 * commit-pinned for T11b and has drifted from the live source, so the
 * scanner must not read it.
 */
function collectRewiredMemberKeys(): ReadonlySet<string> {
  const keys = new Set<string>();
  for (const bundle of CAPABILITY_BUNDLES) {
    for (const operation of bundle.operations) {
      for (const site of operation.sites as readonly CapabilityBundleOperationSite[]) {
        if (site.rewiring !== undefined) {
          keys.add(rewiringKey(site.file, site.member));
        }
      }
    }
  }
  return keys;
}

function excludedAccessKey(file: string, member: string): string {
  return `${file} ${member}`;
}

const EXCLUDED_ACCESS_KEYS: ReadonlySet<string> = new Set(
  EXCLUDED_ACCESS_SITES.map((site) =>
    excludedAccessKey(site.file, site.member),
  ),
);

export function classifyAccess(
  file: string,
  member: string,
  arm: BundleMemberAccessRow["arm"],
  node: ts.Node,
  bundledMembers: ReadonlySet<string>,
  rewiredMemberKeys: ReadonlySet<string>,
): BundleMemberAccessClass {
  // Classified FIRST, before the bundled/unbundled partition: the exclusion
  // is about WHERE the access lives (a permanent, out-of-model write path),
  // not about what kind of member it is, and it must never be absorbed into
  // the reasoned floor or the deferred ceiling (both of which read `perMember`
  // over non-excluded rows only — see `scanBundleMemberAccesses`).
  if (EXCLUDED_ACCESS_KEYS.has(excludedAccessKey(file, member))) {
    return "excluded";
  }
  if (bundledMembers.has(member)) {
    // A listed (file, member) pair keeps its class whatever the access arm:
    // converting a listed site to the statement facade does not make it a
    // new bundle bypass. Only an unlisted facade access can be excused, and
    // only by its declared guard.
    if (
      STATICALLY_REQUIRED_SITES.some(
        (site) => site.file === file && site.member === member,
      )
    ) {
      return "statically-required";
    }
    if (rewiredMemberKeys.has(rewiringKey(file, member))) {
      return "annotated-residue";
    }
    if (arm === "facade" && isGuardedFacadeSite(file, member, node)) {
      return "guarded-facade";
    }
    return "pilot";
  }
  const unbundled = (
    UNBUNDLED_OPTIONAL_MEMBERS as Readonly<
      Record<string, UnbundledOptionalMember>
    >
  )[member];
  if (unbundled !== undefined) return unbundled.kind;
  throw new Error(
    `"${member}" (accessed at ${file}) is classified in neither CAPABILITY_BUNDLES nor UNBUNDLED_OPTIONAL_MEMBERS — the registry's own totality proof should have caught this at compile time.`,
  );
}

/** The BUNDLE_BINDING brand skip (I21) — see the docblock's §The brand skip. */
export function isBundleBindingReceiver(
  checker: ts.TypeChecker,
  receiverType: ts.Type,
): boolean {
  return checker
    .getPropertiesOfType(receiverType)
    .some((property) => property.name.includes("BUNDLE_BINDING"));
}

/**
 * The receiver test, both arms (§ receiver test in the docblock above).
 * Returns `undefined` when neither arm accepts the candidate — a name match
 * on a non-port receiver, which is not an access at all.
 */
function receiverArm(
  checker: ts.TypeChecker,
  receiverType: ts.Type,
  member: string,
  typesSourceFile: ts.SourceFile,
): "declared" | "derived" | undefined {
  const property = checker.getPropertyOfType(receiverType, member);
  if (property === undefined) return undefined;
  const declarations = property.getDeclarations() ?? [];
  const declaredInTypes = declarations.some(
    (declaration) =>
      declaration.getSourceFile().fileName === typesSourceFile.fileName,
  );
  if (declaredInTypes) return "declared";
  const derived = declarations.some((declaration) => {
    if (
      !ts.isPropertySignature(declaration) ||
      declaration.type === undefined
    ) {
      return false;
    }
    return BACKEND_TYPE_REFERENCE_PATTERN.test(declaration.type.getText());
  });
  return derived ? "derived" : undefined;
}

type Candidate = Readonly<{
  member: string;
  receiverType: ts.Type;
  line: number;
  /** A statement-facade call: its key names the member, no receiver test. */
  facade?: true;
}>;

/**
 * `node` calls the statement facade's `dispatch` or `hasStatement` (resolved
 * through the checker, so a local function of the same name is not one).
 */
function isStatementFacadeCall(
  checker: ts.TypeChecker,
  node: ts.CallExpression,
): boolean {
  if (!ts.isIdentifier(node.expression)) return false;
  if (!STATEMENT_FACADE_FUNCTIONS.has(node.expression.text)) return false;
  const symbol = checker.getSymbolAtLocation(node.expression);
  if (symbol === undefined) return false;
  const resolved =
    (symbol.flags & ts.SymbolFlags.Alias) === 0 ?
      symbol
    : checker.getAliasedSymbol(symbol);
  return (resolved.declarations ?? []).some(
    (declaration) =>
      declaration.getSourceFile().fileName === STATEMENT_FACADE_FILE,
  );
}

/** Four non-call root capability probes still read optional statement members. */
function isRootCapabilityFactCall(
  sourceFile: ts.SourceFile,
  node: ts.CallExpression,
): boolean {
  if (
    sourceFile.fileName !== STATEMENT_FACADE_FILE ||
    !ts.isIdentifier(node.expression) ||
    node.expression.text !== "hasStatementMember"
  ) {
    return false;
  }
  let enclosing: ts.Node = node.parent;
  while (!ts.isSourceFile(enclosing)) {
    if (ts.isFunctionDeclaration(enclosing)) {
      return enclosing.name?.text === "rootBackendCapabilityFacts";
    }
    enclosing = enclosing.parent;
  }
  return false;
}

function lineOf(sourceFile: ts.SourceFile, node: ts.Node): number {
  return sourceFile.getLineAndCharacterOfPosition(node.getStart()).line + 1;
}

/**
 * The receiver type a destructured `BindingElement` reads off: the
 * initializer's type for a variable destructure, the declaration's own type
 * for a parameter destructure. `undefined` for every other binding shape
 * (nested destructures, catch clauses, `for`/`for..of` bindings) — none of
 * the pilot's live sites take those shapes, so a future one is reported as
 * dropped rather than silently misattributed to the wrong receiver.
 */
function bindingElementReceiverType(
  checker: ts.TypeChecker,
  bindingElement: ts.BindingElement,
): ts.Type | undefined {
  const pattern = bindingElement.parent;
  if (!ts.isObjectBindingPattern(pattern)) return undefined;
  const patternOwner = pattern.parent;
  if (ts.isVariableDeclaration(patternOwner)) {
    if (patternOwner.initializer === undefined) return undefined;
    return checker.getTypeAtLocation(patternOwner.initializer);
  }
  if (ts.isParameter(patternOwner)) {
    return checker.getTypeAtLocation(patternOwner);
  }
  return undefined;
}

function candidateFromNode(
  checker: ts.TypeChecker,
  sourceFile: ts.SourceFile,
  node: ts.Node,
  optionalMemberNames: ReadonlySet<string>,
): Candidate | undefined {
  if (ts.isPropertyAccessExpression(node)) {
    const member = node.name.text;
    if (!optionalMemberNames.has(member)) return undefined;
    return {
      member,
      receiverType: checker.getTypeAtLocation(node.expression),
      line: lineOf(sourceFile, node),
    };
  }
  if (
    ts.isElementAccessExpression(node) &&
    ts.isStringLiteralLike(node.argumentExpression)
  ) {
    const member = node.argumentExpression.text;
    if (!optionalMemberNames.has(member)) return undefined;
    return {
      member,
      receiverType: checker.getTypeAtLocation(node.expression),
      line: lineOf(sourceFile, node),
    };
  }
  // `dispatch(source, "insertNodesBatch", ...)` reads the member as
  // `source.insertNodesBatch(...)` does, `hasStatement(source, "...")` as
  // a presence probe does, and `statementMember(source, "...")` as a member
  // resolution does. The key is a string literal (enforced for dispatch and
  // hasStatement by STATEMENT_KEY_RESTRICTIONS in eslint.config.mjs); a bag key
  // ("catalog.listIndexes") reads its bag.
  if (
    ts.isCallExpression(node) &&
    (isStatementFacadeCall(checker, node) ||
      isRootCapabilityFactCall(sourceFile, node))
  ) {
    const [receiver, key] = node.arguments;
    if (receiver === undefined || key === undefined) return undefined;
    if (!ts.isStringLiteralLike(key)) return undefined;
    const member = key.text.split(".")[0] ?? key.text;
    if (!optionalMemberNames.has(member)) return undefined;
    return {
      member,
      receiverType: checker.getTypeAtLocation(receiver),
      line: lineOf(sourceFile, node),
      facade: true,
    };
  }
  if (ts.isBindingElement(node)) {
    const propertyNameNode = node.propertyName ?? node.name;
    const member =
      (
        ts.isIdentifier(propertyNameNode) ||
        ts.isStringLiteral(propertyNameNode)
      ) ?
        propertyNameNode.text
      : undefined;
    if (member === undefined || !optionalMemberNames.has(member)) {
      return undefined;
    }
    const receiverType = bindingElementReceiverType(checker, node);
    if (receiverType === undefined) return undefined;
    return { member, receiverType, line: lineOf(sourceFile, node) };
  }
  return undefined;
}

const EMPTY_BY_CLASS: Readonly<Record<BundleMemberAccessClass, number>> = {
  pilot: 0,
  "guarded-facade": 0,
  "annotated-residue": 0,
  reasoned: 0,
  deferred: 0,
  "statically-required": 0,
  excluded: 0,
};

let cachedScan: BundleMemberAccessScan | undefined;

/**
 * Every live `OptionalGraphBackendMember` access under `src/**` (minus the
 * scope exclusions above), classified per §Classification. Memoized:
 * building the program costs a couple of seconds and every test reads the
 * same answer.
 */
export function scanBundleMemberAccesses(): BundleMemberAccessScan {
  if (cachedScan !== undefined) return cachedScan;

  const program = createSourceProgram();
  const checker = program.getTypeChecker();
  const typesSourceFile = requireSourceFile(program, "src/backend/types.ts");
  const optionalMemberNames = deriveOptionalGraphBackendMembers(
    checker,
    typesSourceFile,
  );
  const bundledMembers = collectBundledMembers();
  const rewiredMemberKeys = collectRewiredMemberKeys();

  const rawRows: (Omit<BundleMemberAccessRow, "ordinal"> &
    Readonly<{ kind: string }>)[] = [];
  const sourceRootWithSeparator = `${sourceRoot}${path.sep}`;

  for (const sourceFile of program.getSourceFiles()) {
    if (sourceFile.isDeclarationFile) continue;
    if (!sourceFile.fileName.startsWith(sourceRootWithSeparator)) continue;
    const file = toSourceRelativePosixPath(sourceFile.fileName);
    if (!isInScope(file)) continue;

    const visit = (node: ts.Node): void => {
      const candidate = candidateFromNode(
        checker,
        sourceFile,
        node,
        optionalMemberNames,
      );
      if (candidate !== undefined) {
        const nonNullableReceiver = checker.getNonNullableType(
          candidate.receiverType,
        );
        if (
          candidate.facade === true ||
          !isBundleBindingReceiver(checker, nonNullableReceiver)
        ) {
          const arm =
            candidate.facade === true ?
              "facade"
            : receiverArm(
                checker,
                nonNullableReceiver,
                candidate.member,
                typesSourceFile,
              );
          if (arm !== undefined) {
            const fingerprintNode =
              (
                (ts.isPropertyAccessExpression(node) ||
                  ts.isElementAccessExpression(node)) &&
                (ts.isBinaryExpression(node.parent) ||
                  ts.isReturnStatement(node.parent))
              ) ?
                node.parent
              : node;
            rawRows.push({
              file,
              symbol: enclosingSymbolPath(node, sourceFile),
              kind: candidate.member,
              fingerprint: normalizeAstNodeText(fingerprintNode, sourceFile),
              line: candidate.line,
              member: candidate.member as OptionalGraphBackendMember,
              class: classifyAccess(
                file,
                candidate.member,
                arm,
                node,
                bundledMembers,
                rewiredMemberKeys,
              ),
              receiverType: checker.typeToString(candidate.receiverType),
              arm,
            });
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    ts.forEachChild(sourceFile, visit);
  }

  const rows: readonly BundleMemberAccessRow[] = assignSymbolOrdinals(
    rawRows,
  ).map(({ kind: _kind, ...row }) => row);

  const byClass: Record<BundleMemberAccessClass, number> = {
    ...EMPTY_BY_CLASS,
  };
  const perMember: Record<string, number> = Object.fromEntries(
    [...optionalMemberNames].map((member) => [member, 0]),
  );
  for (const row of rows) {
    byClass[row.class] += 1;
    // The reasoned floor and the deferred ceiling both read `perMember`, and
    // the ruling forbids those buckets absorbing the trusted-import
    // carve-out: excluded rows are counted in `byClass` and `rows`, never in
    // `perMember`.
    if (row.class === "excluded") continue;
    perMember[row.member] = (perMember[row.member] ?? 0) + 1;
  }

  cachedScan = { rows, byClass, perMember };
  return cachedScan;
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

if (import.meta.main) {
  const scan = scanBundleMemberAccesses();
  if (process.argv.includes("--json")) {
    console.log(JSON.stringify(scan.rows, undefined, 2));
  } else {
    console.log("Bundle member access scan");
    console.log("==========================");
    for (const [accessClass, count] of Object.entries(scan.byClass)) {
      console.log(`${accessClass}: ${count}`);
    }
    console.log(`total: ${scan.rows.length}`);
  }
}
