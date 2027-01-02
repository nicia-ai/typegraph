/**
 * The spec-lock: which source files each TLA+ spec in `specs/` models, and a
 * hash of each one's code.
 *
 * A spec and the code it models are two texts with nothing between them. The
 * conformance tests bind them for the paths the tests drive; the lock covers
 * the rest of the time, by failing `spec-lock.test.ts` as soon as a modeled
 * file's code changes. The failure is a prompt to read the spec against the
 * change, not a formality: `pnpm spec:lock` records that somebody did.
 *
 * The hash is over the file's non-trivia tokens, so comments, JSDoc and
 * formatting never trip it.
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import ts from "typescript";
import { z } from "zod";

import { compareCodePoints } from "../../src/utils/compare";

/**
 * Spec module name -> the source files whose protocol it models, relative to
 * the package root. Keep each list to the files that OWN the modeled
 * decisions: a file that merely calls them, or a multi-thousand-line file the
 * protocol is a small part of, turns the lock into noise.
 */
export const SPEC_SOURCES = {
  AdoptionLifetime: [
    "src/backend/drizzle/sqlite.ts",
    "src/backend/drizzle/execution/transaction-execution.ts",
    "src/backend/drizzle/execution/postgres-transaction-session.ts",
    "src/backend/native-transaction-handle.ts",
    "src/backend/transaction-gate.ts",
    "src/store/operation-scope.ts",
    "src/store/store.ts",
  ],
  ConnectionOwnership: [
    "src/backend/transaction-resource.ts",
    "src/backend/derive-backend.ts",
    "src/backend/sqlite/local.ts",
    "src/backend/postgres/pglite.ts",
    "src/backend/native-transaction-handle.ts",
    "src/backend/serialized-execution-queue.ts",
    "src/backend/drizzle/execution/handle-dispatch.ts",
    "src/backend/drizzle/execution/postgres-execution.ts",
    "src/backend/drizzle/execution/transaction-execution.ts",
    "src/backend/drizzle/execution/postgres-transaction-session.ts",
    "src/backend/drizzle/execution/sqlite-execution.ts",
    "src/backend/drizzle/execution/statement-queue.ts",
  ],
  // The erasure, the floor's one decision and the lineage reads that judge it.
  // The merge's own checks are a few lines of `merge.ts`, which the conformance
  // runs drive.
  HistoryErasure: [
    "src/identity/erasure.ts",
    "src/identity/replay.ts",
    "src/identity/transition-log.ts",
    "src/store/erase.ts",
    "src/store/erase-statements.ts",
    "src/store/recorded-capture/erasure-floor.ts",
    "src/store/recorded-capture/lineage.ts",
  ],
  MarkedCommit: [
    "src/backend/drizzle/execution/postgres-commit-outcome.ts",
    "src/backend/drizzle/execution/postgres-control-fusion.ts",
  ],
  // The lock order is spread over files that mostly do other things
  // (`write-transaction.ts`, `postgres.ts`).
  // These files own the modeled lock decisions directly: the shared `(kind, id)`
  // node-row lock order, the batched and single-edge endpoint locking SQL, the
  // table-lock modes and NOWAIT, the schema row taken before the graph-write
  // lock, the provenance claim's table-drain site, the lock a fulltext rebuild
  // and a removal's vector drop take on a search table, and when the schema row
  // rides inside a write's first INSERT, where a recorded commit takes the
  // clock lock among its history rows, and where an erasure removes them. The node-claim scenario also models
  // when a create acquires its absent node ID and uniqueness claim.
  LockOrder: [
    "src/backend/schema-clear-fence.ts",
    "src/backend/drizzle/contribution-materializations.ts",
    "src/backend/drizzle/operation-backend-core.ts",
    "src/backend/capabilities/node-row-lock-plan.ts",
    "src/backend/drizzle/operations/atomic-node-claims.ts",
    "src/backend/drizzle/operations/edges.ts",
    "src/backend/drizzle/operations/node-projections.ts",
    "src/backend/drizzle/operations/precompiled-edge-write.ts",
    "src/backend/drizzle/operations/precompiled-read.ts",
    "src/backend/drizzle/operations/recorded-write.ts",
    "src/backend/drizzle/postgres-fence-sql.ts",
    "src/backend/drizzle/postgres-schema-write-fence.ts",
    "src/graph-merge/provenance-store.ts",
    "src/identity/service-read.ts",
    "src/store/claims/axis.ts",
    "src/store/claims/node-claims.ts",
    "src/store/erase.ts",
    "src/store/materialize-removals.ts",
    "src/store/operations/autocommit-single-statement.ts",
    "src/store/operations/node-operations.ts",
    "src/store/recorded-capture/clock.ts",
    "src/store/recorded-capture/commit-statements.ts",
  ],
  RecordedAutocommit: [
    "src/backend/capabilities/recorded-write.ts",
    "src/backend/drizzle/operations/recorded-write.ts",
    "src/backend/drizzle/postgres-recorded-write.ts",
    "src/store/recorded-capture/autocommit.ts",
    "src/store/recorded-capture/clock.ts",
    "src/store/recorded-capture/commit-statements.ts",
  ],
  // The files of RecordedAutocommit, which own the statement, and the two that
  // decide what an update may leave to it and read its row.
  RecordedUpdate: [
    "src/backend/capabilities/recorded-write.ts",
    "src/backend/drizzle/operations/recorded-write.ts",
    "src/backend/drizzle/postgres-recorded-write.ts",
    "src/store/operations/autocommit-single-statement.ts",
    "src/store/operations/node-row-precondition.ts",
    "src/store/recorded-capture/autocommit.ts",
    "src/store/recorded-capture/clock.ts",
    "src/store/recorded-capture/commit-statements.ts",
  ],
  NodeDelete: [
    "src/backend/capabilities/node-row-lock-plan.ts",
    "src/backend/drizzle/operations/node-delete-program.ts",
  ],
  RecordedRead: [
    "src/query/compiler/recorded-origin.ts",
    "src/store/recorded-adjacency.ts",
    "src/store/recorded-read-service.ts",
  ],
  SurfaceLifetime: [
    "src/utils/identity-slot.ts",
    "src/store/operation-scope.ts",
    "src/backend/capabilities/atomic-mutation-program.ts",
    "src/backend/lazy-backend.ts",
    "src/store/execution-lifetime.ts",
    "src/store/recorded-capture.ts",
    "src/backend/native-transaction-handle.ts",
    "src/backend/derive-backend.ts",
    "src/backend/drizzle/engine/root-call-admission.ts",
    "src/backend/bundled-member-trust.ts",
    "src/backend/native-transaction-registry.ts",
    "src/backend/transaction-gate.ts",
    "src/store/recorded-capture/write-touch.ts",
  ],
  TransactionSession: [
    "src/backend/node-insert-refusal.ts",
    "src/store/recorded-read-service.ts",
    "src/store/operation-scope.ts",
    "src/store/call-runner.ts",
    "src/backend/drizzle/execution/handle-dispatch.ts",
    "src/backend/drizzle/execution/sqlite-execution.ts",
    "src/backend/drizzle/execution/transaction-execution.ts",
    "src/backend/transaction-gate.ts",
    "src/backend/native-transaction-handle.ts",
    "src/store/root-savepoint-units.ts",
    "src/backend/transaction-decision.ts",
    "src/store/native-transaction-state.ts",
  ],
} as const satisfies Readonly<Record<string, readonly string[]>>;

type SpecName = keyof typeof SPEC_SOURCES;

const SPEC_NAMES = Object.keys(SPEC_SOURCES) as readonly SpecName[];

export const PACKAGE_ROOT = path.resolve(import.meta.dirname, "../..");
const SPEC_DIR = path.join(PACKAGE_ROOT, "specs");
export const SPEC_LOCK_PATH = path.join(SPEC_DIR, "spec-lock.json");

const SPEC_LOCK_ALGORITHM = "ts-tokens-sha256";
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
const SPEC_MODULE_EXTENSION = ".tla";
const SPEC_CONFIG_EXTENSION = ".cfg";

const specLockSchema = z
  .strictObject({
    algorithm: z.literal(SPEC_LOCK_ALGORITHM),
    specs: z.record(
      z.string(),
      z.strictObject({
        files: z.record(z.string(), z.string().regex(SHA256_HEX_PATTERN)),
      }),
    ),
  })
  .readonly();

export type SpecLock = z.infer<typeof specLockSchema>;

function nonTriviaTokens(
  node: ts.Node,
  sourceFile: ts.SourceFile,
): readonly string[] {
  if (node.kind === ts.SyntaxKind.EndOfFileToken || ts.isJSDoc(node)) return [];
  const children = node.getChildren(sourceFile);
  if (children.length === 0) {
    return node.kind === ts.SyntaxKind.SyntaxList ?
        []
      : [`${node.kind}:${node.getText(sourceFile)}`];
  }
  return children.flatMap((child) => nonTriviaTokens(child, sourceFile));
}

/**
 * A hash of the leaf tokens of `source`'s syntax tree. The file is parsed,
 * not scanned: only a parse tells a regex or a template tail from a comment.
 */
export function hashTypeScriptTokens(source: string): string {
  const sourceFile = ts.createSourceFile(
    "spec-lock-input.ts",
    source,
    ts.ScriptTarget.Latest,
    false,
    ts.ScriptKind.TS,
  );
  const hash = createHash("sha256");
  for (const token of nonTriviaTokens(sourceFile, sourceFile)) {
    hash.update(token);
    hash.update("\n");
  }
  return hash.digest("hex");
}

function hashModeledFiles(
  relativePaths: readonly string[],
): Readonly<Record<string, string>> {
  return Object.fromEntries(
    relativePaths
      .toSorted((left, right) => compareCodePoints(left, right))
      .map((relativePath) => [
        relativePath,
        hashTypeScriptTokens(
          readFileSync(path.join(PACKAGE_ROOT, relativePath), "utf8"),
        ),
      ]),
  );
}

/** The lock the working tree's modeled files hash to. */
export function computeSpecLock(): SpecLock {
  return {
    algorithm: SPEC_LOCK_ALGORITHM,
    specs: Object.fromEntries(
      SPEC_NAMES.toSorted((left, right) => compareCodePoints(left, right)).map(
        (specName) => [
          specName,
          { files: hashModeledFiles(SPEC_SOURCES[specName]) },
        ],
      ),
    ),
  };
}

/** The lock recorded in `specs/spec-lock.json`. */
export function readSpecLock(): SpecLock {
  return specLockSchema.parse(JSON.parse(readFileSync(SPEC_LOCK_PATH, "utf8")));
}

/** `path:` of every modeled file whose code no longer hashes to the lock. */
export function staleModeledFiles(
  recorded: SpecLock,
  current: SpecLock,
): readonly string[] {
  const specNames = new Set([
    ...Object.keys(recorded.specs),
    ...Object.keys(current.specs),
  ]);
  return [...specNames]
    .toSorted((left, right) => compareCodePoints(left, right))
    .flatMap((specName) => {
      const recordedFiles = recorded.specs[specName]?.files ?? {};
      const currentFiles = current.specs[specName]?.files ?? {};
      const filePaths = new Set([
        ...Object.keys(recordedFiles),
        ...Object.keys(currentFiles),
      ]);
      return [...filePaths]
        .toSorted((left, right) => compareCodePoints(left, right))
        .filter(
          (filePath) => recordedFiles[filePath] !== currentFiles[filePath],
        )
        .map((filePath) => `${specName}: ${filePath}`);
    });
}

function specFilesWithExtension(extension: string): readonly string[] {
  return readdirSync(SPEC_DIR)
    .filter((fileName) => fileName.endsWith(extension))
    .map((fileName) => fileName.slice(0, -extension.length))
    .toSorted((left, right) => compareCodePoints(left, right));
}

/** The name of every `specs/*.tla` module. */
export function specModuleNames(): readonly string[] {
  return specFilesWithExtension(SPEC_MODULE_EXTENSION);
}

export type SpecConfig = Readonly<{
  /** The spec the configuration checks, or `undefined` when none claims it. */
  specName: SpecName | undefined;
  configPath: string;
  modulePath: string | undefined;
}>;

/**
 * A configuration belongs to the registered spec its file name starts with
 * (`TransactionSessionPg.cfg` checks `TransactionSession.tla`), the longest
 * such name when several match.
 */
function specOfConfig(configName: string): SpecName | undefined {
  return SPEC_NAMES.filter((specName) => configName.startsWith(specName))
    .toSorted((left, right) => right.length - left.length)
    .at(0);
}

/** Every `specs/*.cfg`, paired with the spec module it checks. */
export function specConfigs(): readonly SpecConfig[] {
  return specFilesWithExtension(SPEC_CONFIG_EXTENSION).map((configName) => {
    const specName = specOfConfig(configName);
    return {
      specName,
      configPath: path.join(SPEC_DIR, `${configName}${SPEC_CONFIG_EXTENSION}`),
      modulePath:
        specName === undefined ? undefined : (
          path.join(SPEC_DIR, `${specName}${SPEC_MODULE_EXTENSION}`)
        ),
    };
  });
}
