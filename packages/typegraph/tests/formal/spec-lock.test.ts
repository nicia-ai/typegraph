/**
 * The spec-lock drift guard: a source file a TLA+ spec models cannot change
 * its code without somebody reading the spec against the change.
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import fc from "fast-check";
import { assert, describe, expect, it } from "vitest";

import { requireDefined } from "../../src/utils/presence";
import {
  computeSpecLock,
  hashTypeScriptTokens,
  PACKAGE_ROOT,
  readSpecLock,
  SPEC_SOURCES,
  specConfigs,
  specModuleNames,
  staleModeledFiles,
} from "./spec-lock";

const PROPERTY_RUNS = 50;
const STALE_LOCK_INSTRUCTIONS = [
  "A source file modeled by a TLA+ spec changed (listed as `Spec: file`).",
  "1. Read specs/<Spec>.tla against the change. If the protocol changed, the spec changes first: extend it, add a mutant for each new rule, and run `pnpm spec`.",
  "2. Run the spec's tests/formal conformance tests; extend the trace recorder if the change added an observable step.",
  "3. Only then run `pnpm spec:lock` and commit specs/spec-lock.json with the change.",
].join("\n");

const LOCKED_SOURCE_PATH = "src/backend/drizzle/execution/statement-queue.ts";
const LOCKED_SOURCE_STATEMENT =
  "if (closed) return Promise.reject(new TransactionClosedError());";
const LOCKED_SOURCE_STATEMENT_WEAKENED =
  "if (!closed) return Promise.reject(new TransactionClosedError());";

describe("spec-lock", () => {
  it("matches specs/spec-lock.json for every modeled source file", () => {
    const stale = staleModeledFiles(readSpecLock(), computeSpecLock());

    assert.deepEqual(stale, [], STALE_LOCK_INSTRUCTIONS);
  });

  it("registers every spec module and resolves every configuration", () => {
    expect(
      specModuleNames(),
      "Every specs/*.tla names the source files it models in SPEC_SOURCES (tests/formal/spec-lock.ts).",
    ).toEqual(Object.keys(SPEC_SOURCES).toSorted());

    const configs = specConfigs();
    expect(configs.length).toBeGreaterThanOrEqual(
      Object.keys(SPEC_SOURCES).length,
    );
    for (const { configPath, modulePath } of configs) {
      expect(
        modulePath !== undefined && existsSync(modulePath),
        `${path.basename(configPath)} must be named after the spec module it checks.`,
      ).toBe(true);
    }
  });

  it("reports the modeled file whose hash moved, and a file added or dropped", () => {
    const recorded = computeSpecLock();
    const [specName, entry] = requireDefined(
      Object.entries(recorded.specs).at(0),
    );
    const filePath = requireDefined(Object.keys(entry.files).at(0));
    const edited = {
      ...recorded,
      specs: {
        ...recorded.specs,
        [specName]: {
          files: { ...entry.files, [filePath]: "0".repeat(64) },
        },
      },
    };
    const dropped = {
      ...recorded,
      specs: { ...recorded.specs, [specName]: { files: {} } },
    };

    expect(staleModeledFiles(recorded, edited)).toEqual([
      `${specName}: ${filePath}`,
    ]);
    expect(staleModeledFiles(recorded, dropped)).toEqual(
      Object.keys(entry.files).map((file) => `${specName}: ${file}`),
    );
    expect(staleModeledFiles(dropped, recorded)).toEqual(
      staleModeledFiles(recorded, dropped),
    );
  });

  it("catches a semantic edit of a locked file", () => {
    const source = readFileSync(
      path.join(PACKAGE_ROOT, LOCKED_SOURCE_PATH),
      "utf8",
    );
    const weakened = source.replace(
      LOCKED_SOURCE_STATEMENT,
      LOCKED_SOURCE_STATEMENT_WEAKENED,
    );

    expect(weakened).not.toBe(source);
    expect(hashTypeScriptTokens(weakened)).not.toBe(
      hashTypeScriptTokens(source),
    );
  });

  it("ignores comments, JSDoc and formatting around context-sensitive syntax", () => {
    const base = [
      "export function check(x: Record<string, ReadonlyArray<string>>): boolean {",
      String.raw`  const pattern = /https?:\/\//;`,
      "  const message = `prefix ${Object.keys(x).length} // not a comment`;",
      "  return pattern.test(message);",
      "}",
    ].join("\n");
    const reformatted = [
      "/** JSDoc comment */",
      "export  function  check(x: Record<string, ReadonlyArray<string> >): boolean {",
      "  // line comment",
      String.raw`  const pattern = /https?:\/\//;`,
      "  /* block comment */",
      "  const message = `prefix ${Object.keys(x).length} // not a comment`;",
      "  return /* inline */ pattern.test(message);",
      "}",
    ].join("\n");
    const templateEdited = base.replace("// not a comment", "// a comment");

    expect(hashTypeScriptTokens(reformatted)).toBe(hashTypeScriptTokens(base));
    expect(hashTypeScriptTokens(templateEdited)).not.toBe(
      hashTypeScriptTokens(base),
    );
  });

  it("ignores any comment or whitespace inserted into a locked file", () => {
    const source = readFileSync(
      path.join(PACKAGE_ROOT, LOCKED_SOURCE_PATH),
      "utf8",
    );
    const baseHash = hashTypeScriptTokens(source);
    const commentText = fc
      .stringMatching(/^[a-zA-Z0-9 _.:-]{0,30}$/)
      .filter((text) => !text.includes("*/"));
    const whitespace = fc.stringMatching(/^[ \t\n]{1,6}$/);

    fc.assert(
      fc.property(
        commentText,
        commentText,
        whitespace,
        (lineComment, blockComment, space) => {
          const decorated = source.replace(
            LOCKED_SOURCE_STATEMENT,
            `/** ${blockComment} */\n// ${lineComment}\n${space}if (closed)${space}return /* ${blockComment} */ Promise.reject(new TransactionClosedError());`,
          );
          expect(decorated).not.toBe(source);
          expect(hashTypeScriptTokens(decorated)).toBe(baseHash);
        },
      ),
      { numRuns: PROPERTY_RUNS },
    );
  });
});
