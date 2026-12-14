/**
 * The root execution and the bootstrap statements that run on it are pinned
 * (design §C). The design's separate
 * `TransactionBootstrap` capability is not a type of its own: the opener's
 * own statements and the PostgreSQL commit-outcome evidence name
 * `ROOT_EXECUTION` explicitly. That stays sound only while transaction-scoped
 * code cannot obtain the root execution, so a statement it sends is always a
 * dispatch admitted on the transaction's execution. Pinned here:
 *
 * 1. **Who names `ROOT_EXECUTION`.** Only the files below, each for the stated
 *    bootstrap reason, and no barrel re-exports the execution module. A new
 *    transaction-scoped reference fails here.
 * 2. **Who builds a driver adapter.** An adapter starts on the root
 *    execution, so every construction site is pinned too: each either
 *    assigns a transaction execution before its first statement, is the root
 *    backend's own, or is one of the two bootstrap sessions named below.
 * 3. **The commit-outcome evidence session runs only its two statements.**
 *    Its adapter is local to `createTransactionEvidence`; it executes only
 *    the marker plant (a validated marker value inlined into a fixed
 *    `SET LOCAL`) and the fixed marker read, and the session it returns
 *    exposes no member that takes SQL.
 *
 * Every check is syntactic (one parse per file), so it is fast and needs no
 * type program.
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import ts from "typescript";
import { expect, it } from "vitest";

const SOURCE_ROOT = path.resolve(import.meta.dirname, "../src");

function sourceFiles(directory: string): readonly string[] {
  return readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter(
      (entry) =>
        entry.isFile() &&
        entry.name.endsWith(".ts") &&
        !entry.name.endsWith(".d.ts"),
    )
    .map((entry) => path.join(entry.parentPath, entry.name));
}

function parse(filename: string): ts.SourceFile {
  return ts.createSourceFile(
    filename,
    readFileSync(filename, "utf8"),
    ts.ScriptTarget.Latest,
    true,
  );
}

function relative(filename: string): string {
  return path.relative(SOURCE_ROOT, filename).split(path.sep).join("/");
}

function forEachNode(root: ts.Node, visit: (node: ts.Node) => void): void {
  const walk = (node: ts.Node): void => {
    visit(node);
    ts.forEachChild(node, walk);
  };
  walk(root);
}

function isInImport(node: ts.Node): boolean {
  return (
    ts.findAncestor(
      node,
      (ancestor) =>
        ts.isImportDeclaration(ancestor) || ts.isExportDeclaration(ancestor),
    ) !== undefined
  );
}

/**
 * The local names `source` binds to the export `name` by import, under an
 * alias (`import { ROOT_EXECUTION as root }`) or not.
 */
function importedNames(source: ts.SourceFile, name: string): Set<string> {
  const names = new Set([name]);
  for (const statement of source.statements) {
    const bindings =
      ts.isImportDeclaration(statement) ?
        statement.importClause?.namedBindings
      : undefined;
    if (bindings === undefined || !ts.isNamedImports(bindings)) continue;
    for (const element of bindings.elements) {
      if ((element.propertyName ?? element.name).text === name) {
        names.add(element.name.text);
      }
    }
  }
  return names;
}

/** Every non-import reference to `name` in `source`, through any alias. */
function referenceCount(source: ts.SourceFile, name: string): number {
  const names = importedNames(source, name);
  let count = 0;
  forEachNode(source, (node) => {
    if (
      ts.isIdentifier(node) &&
      names.has(node.text) &&
      !isInImport(node) &&
      !(ts.isVariableDeclaration(node.parent) && node.parent.name === node) &&
      !(ts.isFunctionDeclaration(node.parent) && node.parent.name === node)
    ) {
      count += 1;
    }
  });
  return count;
}

/** Every non-import reference to `name`, through any alias, counted per file. */
function referenceCounts(name: string): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const filename of sourceFiles(SOURCE_ROOT)) {
    const count = referenceCount(parse(filename), name);
    if (count > 0) counts[relative(filename)] = count;
  }
  return counts;
}

/**
 * The files that name `ROOT_EXECUTION`, and why each is a bootstrap use. A
 * change here changes what may run on the root execution.
 */
const ROOT_EXECUTION_USES: Readonly<Record<string, number>> = {
  // An adapter's construction default: a root backend's adapter keeps it; a
  // transaction's adapter is assigned its minted execution before any
  // statement (pinned by ADAPTER_CONSTRUCTIONS below).
  "backend/drizzle/execution/postgres-execution.ts": 2,
  "backend/drizzle/execution/sqlite-execution.ts": 2,
  // The opener's BEGIN (`openDrizzleTransaction` on a database, never a
  // transaction handle) and `dropInvalidIndex`, which refuses a transaction
  // handle before it runs.
  "backend/drizzle/postgres.ts": 2,
  // Fresh-client provisioning before any backend or transaction exists.
  "backend/sqlite/libsql.ts": 4,
  "backend/postgres/pglite.ts": 1,
};

/**
 * Every construction of an execution adapter, and how its execution is
 * established. A change here changes what may run on the root
 * execution.
 */
const ADAPTER_CONSTRUCTIONS: Readonly<Record<string, number>> = {
  // The commit-outcome evidence session (bootstrap; pinned below).
  "backend/drizzle/execution/postgres-commit-outcome.ts": 1,
  // The inner adapter of one native atomic batch, admitted once as a whole
  // (D1′) before its driver transaction opens.
  "backend/drizzle/execution/postgres-execution.ts": 1,
  // The driver savepoint scope's adapters; their execution is assigned the
  // outer session's before any statement (`postgres-transaction-session.ts`).
  "backend/drizzle/execution/postgres-transaction-session.ts": 2,
  // The root backend's adapter (adopted over a caller's transaction handle),
  // the transaction handle adapter (`transactionHandleExecution`), and the
  // trusted import's adapter (`requireTransactionExecution`).
  "backend/drizzle/postgres.ts": 3,
  // The root backend's adapter (adopted over a caller's transaction handle)
  // and a transaction backend's own adapter (`mintTransactionExecution`).
  "backend/drizzle/sqlite.ts": 2,
};

function callCounts(names: ReadonlySet<string>): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const filename of sourceFiles(SOURCE_ROOT)) {
    const source = parse(filename);
    forEachNode(source, (node) => {
      if (
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        names.has(node.expression.text)
      ) {
        const key = relative(filename);
        counts[key] = (counts[key] ?? 0) + 1;
      }
    });
  }
  return counts;
}

it("names ROOT_EXECUTION only at the pinned bootstrap sites", () => {
  expect(referenceCounts("ROOT_EXECUTION")).toEqual(ROOT_EXECUTION_USES);
});

it("counts a reference to ROOT_EXECUTION through an import alias and a wrapper call", () => {
  // The bypass shape: transaction-scoped code takes the root execution
  // under another name and hands it to an already-exported wrapper.
  const mutation = ts.createSourceFile(
    path.join(SOURCE_ROOT, "store/mutation-root-alias.ts"),
    `
import { runOnSqliteHandle } from "../backend/drizzle/execution/drizzle-dispatch";
import { ROOT_EXECUTION as root } from "../backend/drizzle/execution/transaction-execution";
export function runAsRoot(handle: never, query: never): unknown {
  return runOnSqliteHandle(root, handle, query);
}
`,
    ts.ScriptTarget.Latest,
    true,
  );
  expect(referenceCount(mutation, "ROOT_EXECUTION")).toBe(1);
});

it("re-exports the transaction execution module from no barrel", () => {
  const reExports: string[] = [];
  for (const filename of sourceFiles(SOURCE_ROOT)) {
    const source = parse(filename);
    for (const statement of source.statements) {
      if (
        ts.isExportDeclaration(statement) &&
        statement.moduleSpecifier !== undefined &&
        ts.isStringLiteral(statement.moduleSpecifier) &&
        statement.moduleSpecifier.text.endsWith("/transaction-execution")
      ) {
        reExports.push(relative(filename));
      }
    }
  }
  expect(reExports).toEqual([]);
});

it("constructs execution adapters only at the pinned sites", () => {
  expect(
    callCounts(
      new Set([
        "createPostgresExecutionAdapter",
        "createSqliteExecutionAdapter",
      ]),
    ),
  ).toEqual(ADAPTER_CONSTRUCTIONS);
});

it("runs only the marker plant and the marker read on the commit-outcome evidence session", () => {
  const filename = path.join(
    SOURCE_ROOT,
    "backend/drizzle/execution/postgres-commit-outcome.ts",
  );
  const source = parse(filename);
  const sessionUses: string[] = [];
  let evidenceReturn: string[] | undefined;
  let plants: string[] = [];
  forEachNode(source, (node) => {
    if (
      ts.isFunctionDeclaration(node) &&
      node.name?.text === "createTransactionEvidence"
    ) {
      forEachNode(node, (inner) => {
        if (ts.isIdentifier(inner) && inner.text === "session") {
          const parent = inner.parent;
          if (ts.isVariableDeclaration(parent)) {
            sessionUses.push("declaration");
            return;
          }
          if (
            ts.isPropertyAccessExpression(parent) &&
            parent.expression === inner &&
            ts.isCallExpression(parent.parent) &&
            parent.parent.expression === parent
          ) {
            const call = parent.parent;
            sessionUses.push(
              `${parent.name.text}(${call.arguments
                .map((argument) => argument.getText(source))
                .join(", ")})`,
            );
            return;
          }
          sessionUses.push(`other: ${parent.getText(source)}`);
        }
        if (
          ts.isReturnStatement(inner) &&
          inner.parent.parent === node &&
          inner.expression !== undefined &&
          ts.isObjectLiteralExpression(inner.expression)
        ) {
          evidenceReturn = inner.expression.properties
            .map((property) => property.name?.getText(source) ?? "?")
            .toSorted();
        }
      });
    }
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "plantStatement"
    ) {
      plants = [
        ...plants,
        node.arguments.map((argument) => argument.getText(source)).join(","),
      ];
    }
  });

  expect(sessionUses).toEqual([
    "declaration",
    "execute(sql.raw(plantStatement(markerValue)))",
    "execute(READ_MARKER_STATEMENT)",
    // Waits for the statements queued on the connection; sends none.
    "runExclusive(() => Promise.resolve())",
    "runExclusive(() => Promise.resolve())",
  ]);
  // The session it hands out takes no SQL.
  expect(evidenceReturn).toEqual([
    "assertCommittable",
    "close",
    "releasePort",
    "settle",
  ]);
  // Every plant inlines a marker value generated and shape-checked here.
  expect(plants).toEqual(["markerValue", "value"]);
  const text = source.getFullText();
  expect(text).toMatch(
    /function plantStatement\(value: string\): string \{\n\s+if \(!MARKER_VALUE_SHAPE\.test\(value\)\) \{/,
  );
});
