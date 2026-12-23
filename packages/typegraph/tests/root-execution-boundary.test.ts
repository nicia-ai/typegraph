/**
 * The root execution and the bootstrap statements that run on it are pinned
 * (design §C). The design's separate `TransactionBootstrap` capability is not
 * a type of its own: the execution module's bootstrap statements name
 * `ROOT_EXECUTION` explicitly. Outside `backend/drizzle/execution/` no module
 * can name it, or reach a helper that takes an execution
 * (`tests/execution-module-boundary.test.ts`), so this pins only who names it
 * inside:
 *
 * 1. **Who names `ROOT_EXECUTION`.** Only the execution-module files below,
 *    each for the stated bootstrap reason. A new use, under any alias, fails
 *    here.
 * 2. **No adapter runs a transaction handle's statements as the root.** An
 *    adapter factory given a Drizzle transaction handle without the
 *    transaction it dispatches for refuses to build one.
 * 3. **The commit-outcome evidence session runs only its two statements.**
 *    Its adapter is local to `createTransactionEvidence`; it executes only
 *    the marker plant (a validated marker value inlined into a fixed
 *    `SET LOCAL`) and the fixed marker read, and the session it returns
 *    exposes no member that takes SQL.
 *
 * The name checks are syntactic (one parse per file), so they are fast and
 * need no type program.
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import ts from "typescript";
import { expect, it } from "vitest";

import { createSqliteExecutionAdapter } from "../src/backend/drizzle/execution";
import { createTestDatabase } from "./test-utils";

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
  // An adapter over a database (no scope) dispatches on the root execution.
  "backend/drizzle/execution/execution-scope.ts": 1,
  // The commit-outcome evidence session (pinned below).
  "backend/drizzle/execution/postgres-commit-outcome.ts": 1,
  // A fresh libSQL client before any backend exists: the session probe's
  // own BEGIN and ROLLBACK, catalog provisioning (a statement and a script)
  // and the ordered-aggregate probe.
  "backend/drizzle/execution/libsql-client.ts": 5,
  // The database's own BEGIN (`openDatabaseTransaction`, refusing a
  // transaction handle), a statement PostgreSQL refuses inside a transaction
  // (`executeOutsideTransaction`, refusing one too), the inner adapter of one
  // native atomic batch admitted as a whole (D1′), and PGlite provisioning.
  "backend/drizzle/execution/postgres-execution.ts": 4,
  // Adapter construction: the read-only probes (sync, bind limit, ordered
  // aggregates), chosen once, after the adapter's scope is decided and only
  // while its transaction admits dispatches. Trusted import preparation
  // must use the transaction binding because it can enter caller code.
  "backend/drizzle/execution/sqlite-execution.ts": 1,
  // The Durable Object opener's BEGIN, on the storage itself.
  "backend/drizzle/execution/transaction-execution.ts": 1,
};

it("names ROOT_EXECUTION only at the pinned bootstrap sites", () => {
  expect(referenceCounts("ROOT_EXECUTION")).toEqual(ROOT_EXECUTION_USES);
});

it("counts a use of ROOT_EXECUTION through an import alias", () => {
  const mutation = ts.createSourceFile(
    path.join(SOURCE_ROOT, "backend/drizzle/execution/mutation-root-alias.ts"),
    `
import { ROOT_EXECUTION as root } from "./transaction-execution";
export const leaked = root;
`,
    ts.ScriptTarget.Latest,
    true,
  );
  expect(referenceCount(mutation, "ROOT_EXECUTION")).toBe(1);
});

it("refuses an execution adapter over a transaction handle without its transaction", () => {
  const db = createTestDatabase();
  const refusal = /built without the transaction it dispatches for/;
  db.transaction((tx) => {
    expect(() => createSqliteExecutionAdapter(tx)).toThrow(refusal);
  });
  // Over the database itself it dispatches on the root execution.
  expect(() => createSqliteExecutionAdapter(db)).not.toThrow();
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
  // The second `value` is the one the transaction's own BEGIN carries.
  expect(plants).toEqual(["markerValue", "value", "value"]);
  const text = source.getFullText();
  expect(text).toMatch(
    /function plantStatement\(value: string\): string \{\n\s+if \(!MARKER_VALUE_SHAPE\.test\(value\)\) \{/,
  );
});
