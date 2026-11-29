/**
 * Every site that creates a recorded-time capture scope
 * (`createRecordedTransactionScope`) withdraws the scope's savepoint
 * checkpoint when the scope's transaction context ends without flushing.
 *
 * The checkpoint is registered in the state of the native transaction the
 * scope runs on (`native-transaction-state.ts`), and that state can outlive
 * the transaction context: a hand-written backend that hands one transaction
 * object to transaction after transaction, or a caller-begun better-sqlite3
 * transaction identified by its connection. A scope that ends with a failed
 * callback, write or flush and is not released leaves its checkpoint behind,
 * and every later savepoint on that state checkpoints a dead scope. Four of
 * the five creation sites once did exactly that, so a new site is listed here
 * with where it releases, and the review of that entry is the check.
 *
 * Revert check: drop a site from `INVENTORY` (or add a creation site without
 * an entry) and this test fails; the behaviour itself is pinned by
 * `unproven-native-transaction-state-lifetime.test.ts`.
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import ts from "typescript";
import { expect, it } from "vitest";

const SOURCE_ROOT = path.resolve(import.meta.dirname, "../src");

/** Creation site (file, enclosing member) → where the scope is released. */
const INVENTORY: Readonly<Record<string, string>> = {
  "store/recorded-capture.ts#runCapturedAutocommit":
    "`finally` around the write and its flush.",
  "store/recorded-capture.ts#runRecordedTransaction":
    "`finally` around the callback, the flush and the pre-commit hook.",
  "identity/schema-transition.ts#bindSchemaCommitCapture":
    "Returns the scope to its two callers, `identitySchemaCommitPreflight` and `identityKindCascadePreflight`, each of which releases it in a `finally` around its steps and flush.",
  "store/store.ts#removeIdentityKindsInSchemaPreflight":
    "`finally` around the cascade and its flush.",
  "store/store.ts##runAdoptedRecordedTransaction":
    "`releaseCapture` when the binder fails, and the adoption's own `finally` (`scope.release()`) once it is bound.",
};

function sourceFiles(directory: string): readonly string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return entry.name.endsWith(".ts") ? [full] : [];
  });
}

/** The name of the nearest named function or method enclosing `node`. */
function enclosingMember(node: ts.Node): string {
  for (let current = node.parent; ; current = current.parent) {
    if (
      (ts.isFunctionDeclaration(current) || ts.isMethodDeclaration(current)) &&
      current.name !== undefined
    ) {
      return current.name.getText();
    }
    if (ts.isSourceFile(current)) return "<module>";
  }
}

/** Every call of `createRecordedTransactionScope` in `file`, by member. */
function creationSites(file: string): readonly string[] {
  const source = ts.createSourceFile(
    file,
    readFileSync(file, "utf8"),
    ts.ScriptTarget.Latest,
    true,
  );
  const relative = path.relative(SOURCE_ROOT, file).split(path.sep).join("/");
  const sites: string[] = [];
  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "createRecordedTransactionScope"
    ) {
      sites.push(`${relative}#${enclosingMember(node)}`);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return sites;
}

it("lists every recorded capture scope creation site with where it releases the scope", () => {
  const sites = sourceFiles(SOURCE_ROOT).flatMap((file) => creationSites(file));
  expect(sites.toSorted()).toEqual(Object.keys(INVENTORY).toSorted());
});
