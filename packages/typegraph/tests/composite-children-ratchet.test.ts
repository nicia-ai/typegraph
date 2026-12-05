/**
 * THE RATCHET for Store-internal composites that write through transaction
 * surfaces.
 *
 * A Store-internal call that composes writes of its own (merge apply, a
 * provenance transition) must enter them as CHILDREN of its operation
 * (`transactionChildSurface(tx, operation)`), so their statements belong to
 * the composite's root call. A write entered through the transaction's own
 * surface from inside that call's running work is a SIBLING root instead,
 * invisible to anything the root keeps.
 *
 * This is a static scan, not a runtime refusal, because the runtime cannot
 * tell the two apart. A root call starting while another root call of the
 * session is running looks the same whether Store-internal code started it or
 * the user did with `Promise.all` over independent `tx` calls, and that
 * concurrency is supported and must not throw. The only ambient channel that
 * could mark "inside a running call" is `AsyncLocalStorage`, which is optional
 * (a runtime without it degrades) and is inherited by every user callback the
 * Store itself invokes (hooks, merge callbacks), so it would refuse those
 * calls too. Source structure is what distinguishes the cases, so source is
 * what is checked.
 *
 * Parsed with the TypeScript AST, so a mention in a comment is not a use. The
 * detector is applied to virtual sources below, so it is shown to find what
 * it claims to.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import ts from "typescript";
import { describe, expect, it } from "vitest";

const SOURCE_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../src",
);

/** The root-form runtime port calls, for a caller that is itself a root. */
const ROOT_FORM_PORT_CALLS: ReadonlySet<string> = new Set([
  "transactionDeleteNodeWithPolicy",
  "transactionReviveNode",
]);

/** The transaction surface members that enter a root call of their own. */
const TRANSACTION_SURFACE_MEMBERS: ReadonlySet<string> = new Set([
  "nodes",
  "edges",
  "getNodeCollection",
  "getNodeCollectionOrThrow",
  "getEdgeCollection",
  "getEdgeCollectionOrThrow",
]);

/** The names Store code gives a transaction context it received. */
const TRANSACTION_CONTEXT_NAMES: ReadonlySet<string> = new Set([
  "tx",
  "transaction",
  "transactionContext",
]);

/**
 * The uses `src` may contain, each with the reason it is not a write
 * composed inside a running call.
 */
const ALLOWED_USES: readonly Readonly<{
  file: string;
  use: string;
  reason: string;
}>[] = [
  {
    file: "graph-merge/apply-callbacks.ts",
    use: "tx.nodes",
    reason:
      "builds the read-only view a merge callback receives; no write method is picked",
  },
  {
    file: "graph-merge/apply-callbacks.ts",
    use: "tx.edges",
    reason:
      "builds the read-only view a merge callback receives; no write method is picked",
  },
];

type Use = Readonly<{ file: string; use: string }>;

function sourceFiles(directory: string): readonly string[] {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) return sourceFiles(entryPath);
    return entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts") ?
        [entryPath]
      : [];
  });
}

function compositeWriteUses(file: string, text: string): readonly Use[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const uses: Use[] = [];
  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      ROOT_FORM_PORT_CALLS.has(node.expression.text)
    ) {
      uses.push({ file, use: node.expression.text });
    }
    if (
      ts.isPropertyAccessExpression(node) &&
      ts.isIdentifier(node.expression) &&
      TRANSACTION_CONTEXT_NAMES.has(node.expression.text) &&
      TRANSACTION_SURFACE_MEMBERS.has(node.name.text)
    ) {
      uses.push({
        file,
        use: `${node.expression.text}.${node.name.text}`,
      });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return uses;
}

function relativeToSource(file: string): string {
  return path.relative(SOURCE_ROOT, file).split(path.sep).join("/");
}

describe("Store-internal composites write through child surfaces", () => {
  it("finds no root-form transaction write in src beyond the allowed reads", () => {
    const found = sourceFiles(SOURCE_ROOT).flatMap((file) =>
      compositeWriteUses(relativeToSource(file), fs.readFileSync(file, "utf8")),
    );
    const allowed = ALLOWED_USES.map(({ file, use }) => ({ file, use }));
    const unexpected = found.filter(
      (candidate) =>
        !allowed.some(
          (entry) =>
            entry.file === candidate.file && entry.use === candidate.use,
        ),
    );
    expect(unexpected).toEqual([]);
    for (const entry of allowed) {
      expect(found).toContainEqual(entry);
    }
  });

  it("detects the spellings a composite would use", () => {
    const composite = `
      async function flip(tx, child) {
        await tx.nodes.Source.update("s", {});
        await tx.edges.premiseOf.create(a, b, {});
        tx.getNodeCollection("Source");
        await transactionDeleteNodeWithPolicy(tx, work);
        await transactionReviveNode(tx, work);
        await child.nodes.Source.update("s", {});
        await child.deleteNodeWithPolicy(work);
        // tx.nodes.Source.update("commented", {})
      }`;
    expect(
      compositeWriteUses("virtual.ts", composite).map(({ use }) => use),
    ).toEqual([
      "tx.nodes",
      "tx.edges",
      "tx.getNodeCollection",
      "transactionDeleteNodeWithPolicy",
      "transactionReviveNode",
    ]);
  });
});
