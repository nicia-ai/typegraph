/**
 * The write boundary's allowlists name exactly the sites that use what they
 * guard.
 *
 * `doomNativeTransaction` and a root call's effect counter are the boundary
 * rule's verb and evidence (`failAtBoundary`, `src/store/operation-scope.ts`).
 * The lint rules refuse a use outside the files `DOOM_CALL_ALLOWLIST` and
 * `EFFECT_COUNTER_ALLOWLIST` name; this test closes the other directions: the
 * rule fires on a use, a listed file still uses what it is listed for (a stale
 * entry would lift the ban for nothing), and every entry carries its reason.
 */
import fs from "node:fs";
import path from "node:path";

import { Linter } from "eslint";
import ts from "typescript";
import { describe, expect, it } from "vitest";

import {
  declaredRefusalCatchPlugin,
  DOOM_CALL_ALLOWLIST,
  EFFECT_COUNTER_ACCESSORS,
  EFFECT_COUNTER_ALLOWLIST,
} from "../eslint/declared-refusal-catch.mjs";

const PACKAGE_ROOT = path.resolve(import.meta.dirname, "..");
const SOURCE_ROOT = path.join(PACKAGE_ROOT, "src");
const DOOM_NAME = "doomNativeTransaction";
const DOOM_DEFINITION_FILE = "src/store/native-transaction-state.ts";
const COUNTER_DEFINITION_FILE = "src/store/operation-scope.ts";
const MIN_REASON_LENGTH = 20;

function sourceFiles(directory: string): readonly string[] {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) return sourceFiles(entryPath);
    return entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts") ?
        [entryPath]
      : [];
  });
}

function callsAny(text: string, names: ReadonlySet<string>): boolean {
  const source = ts.createSourceFile(
    "scanned.ts",
    text,
    ts.ScriptTarget.Latest,
    true,
  );
  let found = false;
  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      names.has(node.expression.text)
    ) {
      found = true;
    }
    if (!found) ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

function filesCalling(names: ReadonlySet<string>): readonly string[] {
  return sourceFiles(SOURCE_ROOT)
    .filter((file) => callsAny(fs.readFileSync(file, "utf8"), names))
    .map((file) => path.relative(PACKAGE_ROOT, file).split(path.sep).join("/"))
    .toSorted((left, right) => left.localeCompare(right));
}

function lintMessages(rule: string, code: string): readonly string[] {
  return new Linter()
    .verify(code, {
      plugins: { "typegraph-boundary": declaredRefusalCatchPlugin },
      rules: { [`typegraph-boundary/${rule}`]: "error" },
    })
    .map((message) => message.message);
}

const GUARDS = [
  {
    label: "doomNativeTransaction",
    rule: "no-unlisted-doom",
    names: new Set([DOOM_NAME]),
    allowlist: DOOM_CALL_ALLOWLIST,
    definitionFile: DOOM_DEFINITION_FILE,
    usage: `${DOOM_NAME}(native, error);`,
  },
  {
    label: "the effect counter",
    rule: "no-unlisted-effect-counter",
    names: new Set(EFFECT_COUNTER_ACCESSORS),
    allowlist: EFFECT_COUNTER_ALLOWLIST,
    definitionFile: COUNTER_DEFINITION_FILE,
    usage: "operationEffectMarks(entry);",
  },
] as const;

describe.each(GUARDS)("the allowlist for $label", (guard) => {
  it("lists every file that uses it, and only those and its definition", () => {
    const listed = Object.keys(guard.allowlist).toSorted((left, right) =>
      left.localeCompare(right),
    );
    const using = filesCalling(guard.names);
    const expected = [...new Set([...using, guard.definitionFile])].toSorted(
      (left, right) => left.localeCompare(right),
    );
    expect(listed).toEqual(expected);
  });

  it("states a reason for every entry", () => {
    const unexplained = Object.entries(guard.allowlist)
      .filter(([, reason]) => reason.length <= MIN_REASON_LENGTH)
      .map(([file]) => file);
    expect(unexplained).toEqual([]);
  });

  it("is enforced by a lint rule that fires on a use", () => {
    expect(lintMessages(guard.rule, guard.usage)).toHaveLength(1);
    expect(lintMessages(guard.rule, "somethingElse(native);")).toEqual([]);
  });
});

describe("the effect counter's accessors", () => {
  it("are the functions operation-scope.ts exports to read or restore it", () => {
    const text = fs.readFileSync(
      path.join(PACKAGE_ROOT, COUNTER_DEFINITION_FILE),
      "utf8",
    );
    for (const accessor of EFFECT_COUNTER_ACCESSORS) {
      expect(text).toContain(`export function ${accessor}(`);
    }
  });
});
