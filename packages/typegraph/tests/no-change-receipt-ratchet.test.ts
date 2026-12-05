/**
 * The set of no-change receipt mint sites equals the set of proved branches.
 *
 * `NO_CHANGE_BRANCHES` is a closed union and every `mintNoChangeReceipt` call
 * names a member of it (the compiler refuses anything else). This ratchet closes
 * the other direction: a branch listed in the union must be minted somewhere in
 * the library source, and the library may mint receipts only from the bundled
 * adapter's operation core. The proof for each branch is the exhaustive
 * `PROOFS` table in `tests/backends/integration/no-change-receipts.ts`, which
 * is typed over the same union, so an unproved branch does not compile.
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { NO_CHANGE_BRANCHES } from "../src/backend/no-change-receipt";

const SOURCE_ROOT = path.join(import.meta.dirname, "..", "src");
const RECEIPT_MODULE = "backend/no-change-receipt.ts";
const MINTING_MODULE = "backend/drizzle/operation-backend-core.ts";

function sourceFiles(directory: string): readonly string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) return sourceFiles(entryPath);
    return entryPath.endsWith(".ts") ? [entryPath] : [];
  });
}

const FILES = sourceFiles(SOURCE_ROOT).map((filePath) => ({
  name: path.relative(SOURCE_ROOT, filePath),
  text: readFileSync(filePath, "utf8"),
}));

describe("no-change receipt mint sites", () => {
  it("mints every branch of the union, and only from the operation core", () => {
    const minting = FILES.filter(
      (file) =>
        file.name !== RECEIPT_MODULE &&
        file.text.includes("mintNoChangeReceipt("),
    );
    expect(minting.map((file) => file.name)).toEqual([MINTING_MODULE]);

    const mintingText = minting.map((file) => file.text).join("\n");
    const unminted = NO_CHANGE_BRANCHES.filter(
      (branch) => !mintingText.includes(`"${branch}"`),
    );
    expect(unminted).toEqual([]);
  });

  it("lists each branch once", () => {
    expect(new Set(NO_CHANGE_BRANCHES).size).toBe(NO_CHANGE_BRANCHES.length);
  });

  it("documents each branch beside the union", () => {
    const moduleText = FILES.find((file) => file.name === RECEIPT_MODULE)?.text;
    for (const branch of NO_CHANGE_BRANCHES) {
      expect(moduleText).toContain(` * - \`${branch}\``);
    }
  });
});
