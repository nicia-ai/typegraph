/**
 * Completeness meta-guard for the `guards` and `guards-pglite` vitest projects.
 *
 * Ensures that:
 * 1. Every test file under `tests/` that reads a committed baseline, ledger,
 *    inventory, guard scanner, allowlist config, shared guard helper, or
 *    statically scans `src/` belongs to `GUARDS_TEST_FILES` or
 *    `GUARDS_PGLITE_TEST_FILES` (`vitest.guards-project.ts`).
 * 2. Every `tests/guards/*.test.ts` file belongs to the guard projects.
 * 3. `GUARDS_TEST_FILES` and `GUARDS_PGLITE_TEST_FILES` have no missing files,
 *    no duplicates, are sorted, do not overlap each other, and do not overlap
 *    non-guard projects (`GUARDS_PGLITE_TEST_FILES` must be a subset of
 *    `PGLITE_TEST_FILES` and excluded from `pglite` in `vitest.config.ts`).
 */
import fs from "node:fs";
import path from "node:path";

import ts from "typescript";
import { describe, expect, it } from "vitest";

import {
  GUARDS_PGLITE_TEST_FILES,
  GUARDS_TEST_FILES,
} from "../../vitest.guards-project";
import { PGLITE_TEST_FILES } from "../../vitest.pglite-project";

const PACKAGE_ROOT = path.resolve(import.meta.dirname, "../..");
const TESTS_ROOT = path.join(PACKAGE_ROOT, "tests");
const EXEMPTIONS_PATH = path.join(
  import.meta.dirname,
  "meta-guard-exemptions.json",
);

type MetaGuardExemption = Readonly<{
  file: string;
  signals: readonly string[];
  reason: string;
}>;

function loadMetaGuardExemptions(): readonly MetaGuardExemption[] {
  const parsed: unknown = JSON.parse(fs.readFileSync(EXEMPTIONS_PATH, "utf8"));
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    !("exemptions" in parsed) ||
    !Array.isArray(parsed.exemptions)
  ) {
    throw new TypeError(
      "meta-guard-exemptions.json must contain an exemptions array",
    );
  }
  return parsed.exemptions.map((entry: unknown, index: number) => {
    if (
      typeof entry !== "object" ||
      entry === null ||
      !("file" in entry) ||
      typeof entry.file !== "string" ||
      !("signals" in entry) ||
      !Array.isArray(entry.signals) ||
      !entry.signals.every(
        (signal): signal is string => typeof signal === "string",
      ) ||
      !("reason" in entry) ||
      typeof entry.reason !== "string"
    ) {
      throw new TypeError(
        `meta-guard-exemptions.json exemptions[${index}] must have string file, string[] signals, and string reason`,
      );
    }
    return {
      file: entry.file,
      signals: entry.signals,
      reason: entry.reason,
    };
  });
}

type GuardSignal = Readonly<{
  name: string;
  pattern: RegExp;
}>;

const GUARD_SIGNALS: readonly GuardSignal[] = [
  {
    name: "shared guard helper import",
    pattern:
      /from\s+["'](?:\.\.?\/)*(?:guards\/)?(?:ratchet-helper|ast-symbol-key)["']/u,
  },
  {
    name: "guard scanner module import",
    pattern:
      /from\s+["'][^"']*\/(?:dialect-literal-scan|backend-derivation-scan|adapter-suite-skip-axis-scan|bundle-member-access-scan|drizzle-claim-inventory|operation-scope-scan)["']/u,
  },
  {
    name: "committed baseline/ledger/inventory data file read",
    pattern:
      /\b(?:transitional-ledger\.yaml|ratchet-baselines\.json|statement-site-ledger\.json|read-only-guarantee-ledger\.json|bundle-member-access-baseline\.json|write-fault-injection\.ledger\.json|EXCEPTIONS_LEDGER_RELATIVE_PATH|root-export-moves\.json)\b/u,
  },
  {
    name: "ESLint/Vitest allowlist or inventory import",
    pattern:
      /\b(?:DIALECT_LITERAL_EXEMPTIONS|DRIZZLE_ZONE|WRITE_PIPELINE_EXEMPTIONS|DOOM_CALL_ALLOWLIST|EFFECT_COUNTER_ALLOWLIST|PGLITE_TEST_FILES|GUARDS_TEST_FILES|GUARDS_PGLITE_TEST_FILES)\b/u,
  },
  {
    name: "TypeScript compiler static scan",
    pattern:
      /from\s+["']typescript["']|\bts\.(?:createProgram|createSourceFile|readConfigFile)\b/u,
  },
  {
    name: "src/ directory static walker",
    pattern: /\bSOURCE_ROOT\b/u,
  },
  {
    name: "pinned key/export/surface/lane/spec inventory",
    pattern:
      /\b(?:DERIVABLE_KEY_REASONS|NON_DERIVABLE_KEY_REASONS|MISSING_PEER_LEDGER|BASE_SCHEMA_RELEASES|GRAPH_RELATIONS|NOT_GRAPH_SCOPED|ROOT_VALUE_EXPORTS|PENDING_BACKEND_CONTRACT_LEAKS|PUBLISHED_HANDLES|PRE_SR_DEBT_CEILINGS|ALLOWED_MODEL_IMPORTS|MODULE_ALLOWLIST|EXPECTED_LANES|RECORDED_CLASSIFICATIONS|LANE_SCRIPT_RELATIVE_PATH|ALIAS_PREFIX|ENGINE_PINS)\b/u,
  },
];

const SRC_SEGMENT_PATTERN = /(?:^|[/\\])src(?:[/\\]|$)/u;
const PARENT_SEGMENT_PATTERN = /(?:^|[/\\])\.\.(?:[/\\]|$)/u;
const READ_FILE_PREFILTER = /\breadFile(?:Sync)?\b/u;
const SUBPROCESS_PREFILTER =
  /\b(?:execFileSync|spawnSync|execSync|execFile|spawn|exec)\b/u;
const SUBPROCESS_SCAN_COMMAND_PATTERN =
  /(?:^|[\s;|&`"(])(?:(?:\/[\w./-]+\/)?(?:git\s+(?:-[^\s]+\s+)*grep|rg|grep))(?=$|[\s;|&`")])/u;

function collectReadFileLocalNames(parsed: ts.SourceFile): ReadonlySet<string> {
  const names = new Set<string>(["readFileSync", "readFile"]);
  for (const statement of parsed.statements) {
    if (!ts.isImportDeclaration(statement)) continue;
    if (!ts.isStringLiteral(statement.moduleSpecifier)) continue;
    const spec = statement.moduleSpecifier.text;
    if (
      spec !== "node:fs" &&
      spec !== "fs" &&
      spec !== "node:fs/promises" &&
      spec !== "fs/promises"
    ) {
      continue;
    }
    const bindings = statement.importClause?.namedBindings;
    if (bindings === undefined || !ts.isNamedImports(bindings)) continue;
    for (const element of bindings.elements) {
      const imported = element.propertyName?.text ?? element.name.text;
      if (imported === "readFileSync" || imported === "readFile") {
        names.add(element.name.text);
      }
    }
  }
  return names;
}

function collectChildProcessAliases(
  parsed: ts.SourceFile,
): ReadonlyMap<string, string> {
  const aliases = new Map<string, string>();
  const tracked = new Set([
    "execFileSync",
    "spawnSync",
    "execSync",
    "execFile",
    "spawn",
    "exec",
  ]);
  for (const statement of parsed.statements) {
    if (!ts.isImportDeclaration(statement)) continue;
    if (
      !ts.isStringLiteral(statement.moduleSpecifier) ||
      (statement.moduleSpecifier.text !== "node:child_process" &&
        statement.moduleSpecifier.text !== "child_process")
    ) {
      continue;
    }
    const bindings = statement.importClause?.namedBindings;
    if (bindings === undefined || !ts.isNamedImports(bindings)) continue;
    for (const element of bindings.elements) {
      const imported = element.propertyName?.text ?? element.name.text;
      if (tracked.has(imported)) {
        aliases.set(element.name.text, imported);
      }
    }
  }
  return aliases;
}

function stringPartsOf(node: ts.Node): readonly string[] {
  if (
    ts.isStringLiteral(node) ||
    ts.isNoSubstitutionTemplateLiteral(node) ||
    ts.isTemplateHead(node) ||
    ts.isTemplateMiddleOrTemplateTail(node)
  ) {
    return [node.text];
  }
  const parts: string[] = [];
  ts.forEachChild(node, (child) => {
    parts.push(...stringPartsOf(child));
  });
  return parts;
}

function isModuleLocationAnchor(node: ts.Node): boolean {
  if (
    ts.isIdentifier(node) &&
    (node.text === "__dirname" || node.text === "__filename")
  ) {
    return true;
  }
  if (
    ts.isPropertyAccessExpression(node) &&
    ts.isMetaProperty(node.expression) &&
    node.expression.keywordToken === ts.SyntaxKind.ImportKeyword &&
    (node.name.text === "dirname" ||
      node.name.text === "url" ||
      node.name.text === "filename")
  ) {
    return true;
  }
  if (
    ts.isCallExpression(node) &&
    ts.isPropertyAccessExpression(node.expression) &&
    ts.isIdentifier(node.expression.expression) &&
    node.expression.expression.text === "process" &&
    node.expression.name.text === "cwd"
  ) {
    return true;
  }
  return false;
}

function expressionContainsAnchor(node: ts.Node): boolean {
  if (isModuleLocationAnchor(node)) return true;
  let found = false;
  ts.forEachChild(node, (child) => {
    if (!found && expressionContainsAnchor(child)) found = true;
  });
  return found;
}

function expressionContainsPattern(node: ts.Node, pattern: RegExp): boolean {
  return stringPartsOf(node).some((part) => pattern.test(part));
}

function expressionUsesAnyIdentifier(
  node: ts.Node,
  identifiers: ReadonlySet<string>,
): boolean {
  if (ts.isIdentifier(node)) {
    if (
      ts.isPropertyAccessExpression(node.parent) &&
      node.parent.name === node
    ) {
      return false;
    }
    return identifiers.has(node.text);
  }
  let matched = false;
  ts.forEachChild(node, (child) => {
    if (!matched && expressionUsesAnyIdentifier(child, identifiers)) {
      matched = true;
    }
  });
  return matched;
}

function expressionIsPackageOrSourceRooted(
  node: ts.Node,
  rootedIdentifiers: ReadonlySet<string>,
): boolean {
  if (expressionUsesAnyIdentifier(node, rootedIdentifiers)) return true;
  if (expressionContainsPattern(node, SRC_SEGMENT_PATTERN)) return true;
  if (
    expressionContainsAnchor(node) &&
    expressionContainsPattern(node, PARENT_SEGMENT_PATTERN)
  ) {
    return true;
  }
  return false;
}

function collectBindingIdentifiers(
  name: ts.BindingName,
  out: Set<string>,
): void {
  if (ts.isIdentifier(name)) {
    out.add(name.text);
    return;
  }
  for (const element of name.elements) {
    if (ts.isBindingElement(element)) {
      collectBindingIdentifiers(element.name, out);
    }
  }
}

function enclosingFunctionName(
  fn: ts.FunctionLikeDeclaration,
): string | undefined {
  if (
    (ts.isFunctionDeclaration(fn) || ts.isFunctionExpression(fn)) &&
    fn.name !== undefined
  ) {
    return fn.name.text;
  }
  if (ts.isMethodDeclaration(fn) && ts.isIdentifier(fn.name)) {
    return fn.name.text;
  }
  if (
    ts.isVariableDeclaration(fn.parent) &&
    fn.parent.initializer === fn &&
    ts.isIdentifier(fn.parent.name)
  ) {
    return fn.parent.name.text;
  }
  return undefined;
}

function isCallToNamedFunction(node: ts.CallExpression, name: string): boolean {
  if (ts.isIdentifier(node.expression)) return node.expression.text === name;
  if (ts.isPropertyAccessExpression(node.expression)) {
    return node.expression.name.text === name;
  }
  return false;
}

function expressionMentionsSourcePath(
  node: ts.Node,
  sourcePathIdentifiers: ReadonlySet<string>,
): boolean {
  if (
    ts.isStringLiteral(node) ||
    ts.isNoSubstitutionTemplateLiteral(node) ||
    ts.isTemplateHead(node) ||
    ts.isTemplateMiddleOrTemplateTail(node)
  ) {
    return SRC_SEGMENT_PATTERN.test(node.text);
  }
  if (ts.isIdentifier(node)) {
    return sourcePathIdentifiers.has(node.text);
  }
  let matched = false;
  ts.forEachChild(node, (child) => {
    if (
      !matched &&
      expressionMentionsSourcePath(child, sourcePathIdentifiers)
    ) {
      matched = true;
    }
  });
  return matched;
}

function isReadFileCall(
  node: ts.CallExpression,
  readFileLocalNames: ReadonlySet<string>,
): boolean {
  const callee = node.expression;
  if (ts.isIdentifier(callee) && readFileLocalNames.has(callee.text)) {
    return true;
  }
  if (
    ts.isPropertyAccessExpression(callee) &&
    (callee.name.text === "readFileSync" || callee.name.text === "readFile")
  ) {
    return true;
  }
  return false;
}

const ITERATION_METHODS = new Set([
  "every",
  "filter",
  "find",
  "flatMap",
  "forEach",
  "map",
  "some",
]);

/**
 * Detects `readFileSync` / `readFile` calls reading a path built with a `"src"`
 * segment (directly or via local path constants/helpers/iterators), without
 * tripping on ordinary `import ... from "../src/..."` statements or temp-dir
 * fixtures.
 */
function readsSourcePathByPlainPath(parsed: ts.SourceFile): boolean {
  const readFileLocalNames = collectReadFileLocalNames(parsed);
  const sourcePathIdentifiers = new Set<string>();
  const variableDeclarations: ts.VariableDeclaration[] = [];
  const readCalls: ts.CallExpression[] = [];

  function collect(node: ts.Node): void {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer !== undefined
    ) {
      variableDeclarations.push(node);
    } else if (
      ts.isCallExpression(node) &&
      isReadFileCall(node, readFileLocalNames)
    ) {
      readCalls.push(node);
    }
    ts.forEachChild(node, collect);
  }
  collect(parsed);

  // Propagate path variables holding a "src" segment to fixed point.
  let changed = true;
  while (changed) {
    changed = false;
    for (const declaration of variableDeclarations) {
      if (
        !ts.isIdentifier(declaration.name) ||
        declaration.initializer === undefined
      ) {
        continue;
      }
      if (sourcePathIdentifiers.has(declaration.name.text)) continue;
      if (
        expressionMentionsSourcePath(
          declaration.initializer,
          sourcePathIdentifiers,
        )
      ) {
        sourcePathIdentifiers.add(declaration.name.text);
        changed = true;
      }
    }
  }

  /**
   * Collects loop/callback element parameter names that are in scope at
   * `call` from enclosing `for..of` loops or array-iteration callbacks whose
   * iterable mentions a `"src"` path. Keeping these bindings scoped to their
   * enclosing loop/callback prevents a common parameter name like `file` in a
   * `tmpdir()` write fixture from tainting unrelated `readFile` calls.
   */
  function scopedSourceIdentifiersAt(call: ts.CallExpression): Set<string> {
    const scoped = new Set(sourcePathIdentifiers);
    const ancestors: ts.Node[] = [];
    for (
      let cursor: ts.Node = call.parent;
      !ts.isSourceFile(cursor);
      cursor = cursor.parent
    ) {
      ancestors.push(cursor);
    }
    for (const ancestor of ancestors.toReversed()) {
      if (
        ts.isForOfStatement(ancestor) &&
        expressionMentionsSourcePath(ancestor.expression, scoped) &&
        ts.isVariableDeclarationList(ancestor.initializer)
      ) {
        for (const declaration of ancestor.initializer.declarations) {
          if (ts.isIdentifier(declaration.name)) {
            scoped.add(declaration.name.text);
          }
        }
      } else if (
        (ts.isArrowFunction(ancestor) || ts.isFunctionExpression(ancestor)) &&
        ts.isCallExpression(ancestor.parent) &&
        ancestor.parent.arguments[0] === ancestor &&
        ts.isPropertyAccessExpression(ancestor.parent.expression) &&
        ITERATION_METHODS.has(ancestor.parent.expression.name.text) &&
        expressionMentionsSourcePath(
          ancestor.parent.expression.expression,
          scoped,
        )
      ) {
        const firstParameter = ancestor.parameters[0];
        if (
          firstParameter !== undefined &&
          ts.isIdentifier(firstParameter.name)
        ) {
          scoped.add(firstParameter.name.text);
        }
      }
    }
    return scoped;
  }

  return readCalls.some((call) => {
    const firstArgument = call.arguments[0];
    if (firstArgument === undefined) return false;
    const scoped = scopedSourceIdentifiersAt(call);
    return expressionMentionsSourcePath(firstArgument, scoped);
  });
}

/**
 * Detects a helper function (or callback) that reads files through a parameter
 * from a path rooted at the package or `src` (either joining a parameter onto a
 * package/`src`-rooted base path inside the helper, or forwarding a parameter
 * into `readFile`/`readFileSync` when called with a package/`src`-rooted path).
 */
function readsPackageOrSourceViaHelperParameter(
  parsed: ts.SourceFile,
): boolean {
  const readFileLocalNames = collectReadFileLocalNames(parsed);
  const variableDeclarations: ts.VariableDeclaration[] = [];
  const functions: ts.FunctionLikeDeclaration[] = [];
  const calls: ts.CallExpression[] = [];

  function collect(node: ts.Node): void {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer !== undefined
    ) {
      variableDeclarations.push(node);
    }
    if (
      ts.isFunctionDeclaration(node) ||
      ts.isFunctionExpression(node) ||
      ts.isArrowFunction(node) ||
      ts.isMethodDeclaration(node)
    ) {
      functions.push(node);
    }
    if (ts.isCallExpression(node)) {
      calls.push(node);
    }
    ts.forEachChild(node, collect);
  }
  collect(parsed);

  // 1. Propagate identifiers holding package- or `src`-rooted paths.
  const rootedIdentifiers = new Set<string>();
  let changed = true;
  while (changed) {
    changed = false;
    for (const declaration of variableDeclarations) {
      if (
        !ts.isIdentifier(declaration.name) ||
        declaration.initializer === undefined
      ) {
        continue;
      }
      if (rootedIdentifiers.has(declaration.name.text)) continue;
      if (
        expressionIsPackageOrSourceRooted(
          declaration.initializer,
          rootedIdentifiers,
        )
      ) {
        rootedIdentifiers.add(declaration.name.text);
        changed = true;
      }
    }
    for (const fn of functions) {
      const name = enclosingFunctionName(fn);
      if (
        name === undefined ||
        rootedIdentifiers.has(name) ||
        fn.body === undefined
      ) {
        continue;
      }
      if (expressionIsPackageOrSourceRooted(fn.body, rootedIdentifiers)) {
        // Functions that return a package/src-rooted path taint callers.
        let returnsRooted = false;
        if (ts.isBlock(fn.body)) {
          const checkReturn = (child: ts.Node): void => {
            if (returnsRooted) return;
            if (ts.isFunctionLike(child) && child !== fn) {
              return;
            }
            if (
              ts.isReturnStatement(child) &&
              child.expression !== undefined &&
              expressionIsPackageOrSourceRooted(
                child.expression,
                rootedIdentifiers,
              )
            ) {
              returnsRooted = true;
              return;
            }
            ts.forEachChild(child, checkReturn);
          };
          checkReturn(fn.body);
        } else {
          returnsRooted = true;
        }
        if (returnsRooted) {
          rootedIdentifiers.add(name);
          changed = true;
        }
      }
    }
  }

  // 2. Identify helpers whose parameter reaches readFile/readFileSync (directly
  //    or through another param-reader helper), and check whether any read path
  //    is package/src-rooted inside the helper OR at a call site.
  const parameterReaderFunctions = new Map<string, Set<number>>();

  function analyzeHelperCalls(fn: ts.FunctionLikeDeclaration): Readonly<{
    directRootedParamRead: boolean;
    paramIndexesFlowingToRead: ReadonlySet<number>;
  }> {
    if (fn.body === undefined || fn.parameters.length === 0) {
      return {
        directRootedParamRead: false,
        paramIndexesFlowingToRead: new Set(),
      };
    }

    const parameterIndexByName = new Map<string, Set<number>>();
    for (const [index, parameter] of fn.parameters.entries()) {
      const names = new Set<string>();
      collectBindingIdentifiers(parameter.name, names);
      for (const name of names) {
        const set = parameterIndexByName.get(name) ?? new Set<number>();
        set.add(index);
        parameterIndexByName.set(name, set);
      }
    }

    // Collect local declarations and calls directly inside `fn` (not nested functions).
    const localDeclarations: ts.VariableDeclaration[] = [];
    const localCalls: ts.CallExpression[] = [];
    const walkBody = (node: ts.Node): void => {
      if (ts.isFunctionLike(node) && node !== fn) return;
      if (
        ts.isVariableDeclaration(node) &&
        ts.isIdentifier(node.name) &&
        node.initializer !== undefined
      ) {
        localDeclarations.push(node);
      }
      if (ts.isCallExpression(node)) {
        localCalls.push(node);
      }
      ts.forEachChild(node, walkBody);
    };
    walkBody(fn.body);

    const localRooted = new Set<string>(rootedIdentifiers);
    let localChanged = true;
    while (localChanged) {
      localChanged = false;
      for (const declaration of localDeclarations) {
        if (
          !ts.isIdentifier(declaration.name) ||
          declaration.initializer === undefined
        ) {
          continue;
        }
        const variableName = declaration.name.text;
        if (
          !localRooted.has(variableName) &&
          expressionIsPackageOrSourceRooted(
            declaration.initializer,
            localRooted,
          )
        ) {
          localRooted.add(variableName);
          localChanged = true;
        }
        for (const [knownName, indexes] of parameterIndexByName.entries()) {
          if (
            expressionUsesAnyIdentifier(
              declaration.initializer,
              new Set([knownName]),
            )
          ) {
            const target =
              parameterIndexByName.get(variableName) ?? new Set<number>();
            const before = target.size;
            for (const index of indexes) target.add(index);
            if (target.size > before) {
              parameterIndexByName.set(variableName, target);
              localChanged = true;
            }
          }
        }
      }
    }

    const allParamDerivedNames = new Set(parameterIndexByName.keys());
    const parameterIndexesFlowingToRead = new Set<number>();
    let directRootedParamRead = false;

    function recordPathArgument(argument: ts.Expression): void {
      if (!expressionUsesAnyIdentifier(argument, allParamDerivedNames)) return;
      for (const [name, indexes] of parameterIndexByName.entries()) {
        if (expressionUsesAnyIdentifier(argument, new Set([name]))) {
          for (const index of indexes) parameterIndexesFlowingToRead.add(index);
        }
      }
      if (expressionIsPackageOrSourceRooted(argument, localRooted)) {
        directRootedParamRead = true;
      }
    }

    for (const call of localCalls) {
      if (isReadFileCall(call, readFileLocalNames)) {
        const firstArgument = call.arguments[0];
        if (firstArgument !== undefined) recordPathArgument(firstArgument);
      } else {
        for (const [
          helperName,
          helperParamIndexes,
        ] of parameterReaderFunctions) {
          if (!isCallToNamedFunction(call, helperName)) continue;
          for (const index of helperParamIndexes) {
            const argument = call.arguments[index];
            if (argument !== undefined) recordPathArgument(argument);
          }
        }
      }
    }

    return {
      directRootedParamRead,
      paramIndexesFlowingToRead: parameterIndexesFlowingToRead,
    };
  }

  let helperChanged = true;
  while (helperChanged) {
    helperChanged = false;
    for (const fn of functions) {
      const analysis = analyzeHelperCalls(fn);
      if (analysis.directRootedParamRead) return true;
      const name = enclosingFunctionName(fn);
      if (name === undefined || analysis.paramIndexesFlowingToRead.size === 0) {
        continue;
      }
      const existing = parameterReaderFunctions.get(name) ?? new Set<number>();
      const before = existing.size;
      for (const index of analysis.paramIndexesFlowingToRead)
        existing.add(index);
      if (existing.size > before) {
        parameterReaderFunctions.set(name, existing);
        helperChanged = true;
      }
    }
  }

  // 3. Check call sites of pass-through param-reader helpers for rooted args.
  for (const call of calls) {
    for (const [helperName, parameterIndexes] of parameterReaderFunctions) {
      if (!isCallToNamedFunction(call, helperName)) continue;
      for (const index of parameterIndexes) {
        const argument = call.arguments[index];
        if (
          argument !== undefined &&
          expressionIsPackageOrSourceRooted(argument, rootedIdentifiers)
        ) {
          return true;
        }
      }
    }
  }

  return false;
}

function resolveStaticString(
  node: ts.Expression,
  stringVariables: ReadonlyMap<string, string>,
): string | undefined {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return node.text;
  }
  if (ts.isTemplateExpression(node)) {
    const pieces = [node.head.text];
    for (const span of node.templateSpans) {
      pieces.push(
        resolveStaticString(span.expression, stringVariables) ?? " ",
        span.literal.text,
      );
    }
    return pieces.join("");
  }
  if (
    ts.isBinaryExpression(node) &&
    node.operatorToken.kind === ts.SyntaxKind.PlusToken
  ) {
    const left = resolveStaticString(node.left, stringVariables);
    const right = resolveStaticString(node.right, stringVariables);
    if (left !== undefined && right !== undefined) return left + right;
    return left ?? right;
  }
  if (ts.isIdentifier(node)) {
    return stringVariables.get(node.text);
  }
  return undefined;
}

function resolveStaticStringArray(
  node: ts.Expression,
  stringVariables: ReadonlyMap<string, string>,
  arrayVariables: ReadonlyMap<string, readonly string[]>,
): readonly string[] | undefined {
  if (ts.isIdentifier(node)) {
    return arrayVariables.get(node.text);
  }
  if (ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) {
    return resolveStaticStringArray(
      node.expression,
      stringVariables,
      arrayVariables,
    );
  }
  if (ts.isArrayLiteralExpression(node)) {
    const values: string[] = [];
    for (const element of node.elements) {
      if (ts.isSpreadElement(element)) {
        const spread = resolveStaticStringArray(
          element.expression,
          stringVariables,
          arrayVariables,
        );
        if (spread !== undefined) values.push(...spread);
      } else {
        const text = resolveStaticString(element, stringVariables);
        if (text !== undefined) values.push(text);
      }
    }
    return values;
  }
  return undefined;
}

function isScanBinaryName(command: string): boolean {
  const base = command.split("/").at(-1) ?? command;
  return base === "rg" || base === "grep";
}

function isGitBinaryName(command: string): boolean {
  const base = command.split("/").at(-1) ?? command;
  return base === "git";
}

function isGitGrepArguments(args: readonly string[]): boolean {
  return args.includes("grep");
}

function importsChildProcessExec(parsed: ts.SourceFile): boolean {
  for (const statement of parsed.statements) {
    if (!ts.isImportDeclaration(statement)) continue;
    if (
      !ts.isStringLiteral(statement.moduleSpecifier) ||
      (statement.moduleSpecifier.text !== "node:child_process" &&
        statement.moduleSpecifier.text !== "child_process")
    ) {
      continue;
    }
    const bindings = statement.importClause?.namedBindings;
    if (
      bindings !== undefined &&
      ts.isNamedImports(bindings) &&
      bindings.elements.some(
        (element) =>
          (element.propertyName?.text ?? element.name.text) === "exec",
      )
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Detects subprocess source scans (`execFileSync` / `spawnSync` / `execSync`,
 * plus async `execFile` / `spawn` / child_process `exec` and thin wrappers)
 * invoking `git grep`, `rg`, or `grep`.
 */
function runsSubprocessSourceScan(parsed: ts.SourceFile): boolean {
  const stringVariables = new Map<string, string>();
  const arrayVariables = new Map<string, readonly string[]>();
  const calls: ts.CallExpression[] = [];
  const functions: ts.FunctionLikeDeclaration[] = [];
  const childProcessAliases = collectChildProcessAliases(parsed);
  const hasChildProcessExec = importsChildProcessExec(parsed);

  function collect(node: ts.Node): void {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer !== undefined
    ) {
      const string_ = resolveStaticString(node.initializer, stringVariables);
      if (string_ === undefined) {
        const array = resolveStaticStringArray(
          node.initializer,
          stringVariables,
          arrayVariables,
        );
        if (array !== undefined) arrayVariables.set(node.name.text, array);
      } else {
        stringVariables.set(node.name.text, string_);
      }
    }
    if (ts.isCallExpression(node)) calls.push(node);
    if (
      ts.isFunctionDeclaration(node) ||
      ts.isFunctionExpression(node) ||
      ts.isArrowFunction(node) ||
      ts.isMethodDeclaration(node)
    ) {
      functions.push(node);
    }
    ts.forEachChild(node, collect);
  }
  collect(parsed);

  function subprocessCalleeName(call: ts.CallExpression): string | undefined {
    if (ts.isIdentifier(call.expression)) {
      return (
        childProcessAliases.get(call.expression.text) ?? call.expression.text
      );
    }
    if (ts.isPropertyAccessExpression(call.expression)) {
      return call.expression.name.text;
    }
    return undefined;
  }

  function isSubprocessScanCall(call: ts.CallExpression): boolean {
    const callee = subprocessCalleeName(call);
    if (callee === undefined) return false;
    if (
      callee === "execFileSync" ||
      callee === "spawnSync" ||
      callee === "execFile" ||
      callee === "spawn"
    ) {
      const cmdArgument = call.arguments[0];
      if (cmdArgument === undefined) return false;
      const command = resolveStaticString(cmdArgument, stringVariables);
      if (command === undefined) return false;
      if (isScanBinaryName(command)) return true;
      if (isGitBinaryName(command)) {
        const argsArgument = call.arguments[1];
        if (argsArgument === undefined) return false;
        const args = resolveStaticStringArray(
          argsArgument,
          stringVariables,
          arrayVariables,
        );
        if (args !== undefined && isGitGrepArguments(args)) return true;
      }
      return false;
    }
    if (
      callee === "execSync" ||
      (callee === "exec" &&
        hasChildProcessExec &&
        ts.isIdentifier(call.expression))
    ) {
      const cmdArgument = call.arguments[0];
      if (cmdArgument === undefined) return false;
      const command = resolveStaticString(cmdArgument, stringVariables);
      return (
        command !== undefined && SUBPROCESS_SCAN_COMMAND_PATTERN.test(command)
      );
    }
    return false;
  }

  if (calls.some((call) => isSubprocessScanCall(call))) return true;

  // Check thin helper wrappers around `execFileSync("git", args)` / `execSync(cmd)`.
  const gitArgumentsWrappers = new Map<string, number>();
  const shellCmdWrappers = new Map<string, number>();

  for (const fn of functions) {
    const name = enclosingFunctionName(fn);
    if (name === undefined || fn.body === undefined) continue;
    const parameterIndexByName = new Map<string, number>();
    for (const [index, parameter] of fn.parameters.entries()) {
      if (ts.isIdentifier(parameter.name)) {
        parameterIndexByName.set(parameter.name.text, index);
      }
    }
    if (parameterIndexByName.size === 0) continue;

    const walkBody = (node: ts.Node): void => {
      if (ts.isFunctionLike(node) && node !== fn) return;
      if (ts.isCallExpression(node)) {
        const callee = subprocessCalleeName(node);
        if (
          callee === "execFileSync" ||
          callee === "spawnSync" ||
          callee === "execFile" ||
          callee === "spawn"
        ) {
          const cmdArgument = node.arguments[0];
          const argsArgument = node.arguments[1];
          if (
            cmdArgument !== undefined &&
            argsArgument !== undefined &&
            ts.isIdentifier(argsArgument)
          ) {
            const cmd = resolveStaticString(cmdArgument, stringVariables);
            const parameterIndex = parameterIndexByName.get(argsArgument.text);
            if (
              cmd !== undefined &&
              isGitBinaryName(cmd) &&
              parameterIndex !== undefined
            ) {
              gitArgumentsWrappers.set(name, parameterIndex);
            }
          }
        } else if (
          (callee === "execSync" ||
            (callee === "exec" &&
              hasChildProcessExec &&
              ts.isIdentifier(node.expression))) &&
          node.arguments[0] !== undefined &&
          ts.isIdentifier(node.arguments[0])
        ) {
          const parameterIndex = parameterIndexByName.get(
            node.arguments[0].text,
          );
          if (parameterIndex !== undefined)
            shellCmdWrappers.set(name, parameterIndex);
        }
      }
      ts.forEachChild(node, walkBody);
    };
    walkBody(fn.body);
  }

  for (const call of calls) {
    for (const [wrapperName, parameterIndex] of gitArgumentsWrappers) {
      if (!isCallToNamedFunction(call, wrapperName)) continue;
      const argument = call.arguments[parameterIndex];
      if (argument === undefined) continue;
      const resolved = resolveStaticStringArray(
        argument,
        stringVariables,
        arrayVariables,
      );
      if (resolved !== undefined && isGitGrepArguments(resolved)) return true;
    }
    for (const [wrapperName, parameterIndex] of shellCmdWrappers) {
      if (!isCallToNamedFunction(call, wrapperName)) continue;
      const argument = call.arguments[parameterIndex];
      if (argument === undefined) continue;
      const resolved = resolveStaticString(argument, stringVariables);
      if (
        resolved !== undefined &&
        SUBPROCESS_SCAN_COMMAND_PATTERN.test(resolved)
      ) {
        return true;
      }
    }
  }

  return false;
}

const PLAIN_SRC_READ_SIGNAL =
  'readFile/readFileSync of path with "src" segment';
const HELPER_PARAM_READ_SIGNAL =
  "helper-parameter file reader rooted at package or src";
const SUBPROCESS_SCAN_SIGNAL = "subprocess source scan (git grep / rg / grep)";

const KNOWN_GUARD_SIGNAL_NAMES: ReadonlySet<string> = new Set([
  ...GUARD_SIGNALS.map((signal) => signal.name),
  PLAIN_SRC_READ_SIGNAL,
  HELPER_PARAM_READ_SIGNAL,
  SUBPROCESS_SCAN_SIGNAL,
]);

function detectGuardSignals(source: string): readonly string[] {
  const matched = GUARD_SIGNALS.filter((signal) =>
    signal.pattern.test(source),
  ).map((signal) => signal.name);
  const needsReadAst = READ_FILE_PREFILTER.test(source);
  const needsSubprocessAst = SUBPROCESS_PREFILTER.test(source);
  if (needsReadAst || needsSubprocessAst) {
    const parsed = ts.createSourceFile(
      "candidate.test.ts",
      source,
      ts.ScriptTarget.Latest,
      /* setParentNodes */ true,
      ts.ScriptKind.TS,
    );
    if (needsReadAst && readsSourcePathByPlainPath(parsed)) {
      matched.push(PLAIN_SRC_READ_SIGNAL);
    }
    if (needsReadAst && readsPackageOrSourceViaHelperParameter(parsed)) {
      matched.push(HELPER_PARAM_READ_SIGNAL);
    }
    if (needsSubprocessAst && runsSubprocessSourceScan(parsed)) {
      matched.push(SUBPROCESS_SCAN_SIGNAL);
    }
  }
  return matched;
}

function collectTestsTypeScriptFiles(directory: string): readonly string[] {
  const results: string[] = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectTestsTypeScriptFiles(fullPath));
    } else if (entry.isFile() && entry.name.endsWith(".ts")) {
      const relative = path
        .relative(PACKAGE_ROOT, fullPath)
        .split(path.sep)
        .join("/");
      results.push(relative);
    }
  }
  return results.toSorted((left, right) => left.localeCompare(right));
}

function collectTestFiles(directory: string): readonly string[] {
  return collectTestsTypeScriptFiles(directory).filter((relativePath) =>
    relativePath.endsWith(".test.ts"),
  );
}

function resolveTestsRelativeImport(
  fromRelativePath: string,
  specifier: string,
  knownFiles: ReadonlySet<string>,
): string | undefined {
  if (!specifier.startsWith(".")) return undefined;
  const fromDir = path.posix.dirname(fromRelativePath);
  const raw = path.posix.normalize(path.posix.join(fromDir, specifier));
  const candidates = [
    raw,
    raw.replace(/\.[cm]?js$/u, ".ts"),
    `${raw}.ts`,
    `${raw}/index.ts`,
  ];
  for (const candidate of candidates) {
    if (knownFiles.has(candidate)) return candidate;
  }
  return undefined;
}

type TransitiveSignalIndex = Readonly<{
  signalsFor(relativePath: string): ReadonlyMap<string, readonly string[]>;
}>;

/**
 * Scans every `.ts` module in `sourcesByRelativePath` (both `*.test.ts` files
 * and non-test helper modules under `tests/`) and computes transitive signal
 * inheritance along relative imports within `tests/`.
 */
function buildTestsSignalIndex(
  sourcesByRelativePath: ReadonlyMap<string, string>,
): TransitiveSignalIndex {
  const knownFiles = new Set<string>(sourcesByRelativePath.keys());
  const directSignalsByFile = new Map<string, readonly string[]>();
  const importsByFile = new Map<string, readonly string[]>();

  for (const [relativePath, source] of sourcesByRelativePath.entries()) {
    directSignalsByFile.set(relativePath, detectGuardSignals(source));
    const preprocessed = ts.preProcessFile(
      source,
      /* readImportFiles */ true,
      /* detectJavaScriptImports */ true,
    );
    const targets = new Set<string>();
    for (const imported of preprocessed.importedFiles) {
      const resolved = resolveTestsRelativeImport(
        relativePath,
        imported.fileName,
        knownFiles,
      );
      if (resolved !== undefined) {
        targets.add(resolved);
      }
    }
    importsByFile.set(relativePath, [...targets]);
  }

  return {
    signalsFor(startFile: string): ReadonlyMap<string, readonly string[]> {
      const visited = new Set<string>();
      const queue: string[] = [startFile];
      const signalSources = new Map<string, Set<string>>();

      while (queue.length > 0) {
        const current = queue.pop();
        if (current === undefined || visited.has(current)) continue;
        visited.add(current);
        for (const signal of directSignalsByFile.get(current) ?? []) {
          const sources = signalSources.get(signal) ?? new Set<string>();
          sources.add(current);
          signalSources.set(signal, sources);
        }
        for (const dependency of importsByFile.get(current) ?? []) {
          if (!visited.has(dependency)) queue.push(dependency);
        }
      }

      const sortedEntries = [...signalSources.entries()]
        .toSorted(([left], [right]) => left.localeCompare(right))
        .map(
          ([signal, sources]) =>
            [
              signal,
              [...sources].toSorted((left, right) => left.localeCompare(right)),
            ] as const,
        );
      return new Map(sortedEntries);
    },
  };
}

function loadTestsTreeSources(): ReadonlyMap<string, string> {
  const sources = new Map<string, string>();
  for (const relativePath of collectTestsTypeScriptFiles(TESTS_ROOT)) {
    if (relativePath.startsWith("tests/do-sqlite/")) continue;
    sources.set(
      relativePath,
      fs.readFileSync(path.join(PACKAGE_ROOT, relativePath), "utf8"),
    );
  }
  return sources;
}

function formatSignalWithOrigin(
  relativePath: string,
  signal: string,
  sources: readonly string[],
): string {
  const inheritedFrom = sources.filter((source) => source !== relativePath);
  if (inheritedFrom.length === 0) return signal;
  return `${signal} (via ${inheritedFrom.join(", ")})`;
}

function findMetaGuardViolations(
  testFiles: readonly string[],
  signalIndex: TransitiveSignalIndex,
  guardFiles: ReadonlySet<string>,
  exemptions: readonly MetaGuardExemption[],
): readonly string[] {
  const exemptSignalsByFile = new Map<string, ReadonlySet<string>>(
    exemptions.map((entry) => [entry.file, new Set(entry.signals)]),
  );
  const violations: string[] = [];

  for (const relativePath of testFiles) {
    if (relativePath.startsWith("tests/do-sqlite/")) continue;
    if (guardFiles.has(relativePath)) continue;
    const matchedSignals = signalIndex.signalsFor(relativePath);
    if (matchedSignals.size === 0) continue;
    const exemptSignals = exemptSignalsByFile.get(relativePath);
    const unexempted = [...matchedSignals.entries()]
      .filter(([signal]) => !(exemptSignals?.has(signal) ?? false))
      .map(([signal, sources]) =>
        formatSignalWithOrigin(relativePath, signal, sources),
      );
    if (unexempted.length > 0) {
      violations.push(`${relativePath} matched [${unexempted.join(", ")}]`);
    }
  }

  return violations;
}

describe("guards vitest project completeness", () => {
  it("keeps classification totals aligned with the guard projects", () => {
    const classification = fs.readFileSync(
      path.join(import.meta.dirname, "classification.md"),
      "utf8",
    );
    const total = GUARDS_TEST_FILES.length + GUARDS_PGLITE_TEST_FILES.length;
    expect(total).toBe(67);
    expect(classification).toContain(
      `Total guard suites selected by \`test:guards\`: **${total}** files (**${GUARDS_TEST_FILES.length}** in`,
    );
    expect(classification).toContain(
      `\`guards\`, **${GUARDS_PGLITE_TEST_FILES.length}** PGlite-booting guards in \`guards-pglite\``,
    );
  });
  const guardsSet = new Set<string>(GUARDS_TEST_FILES);
  const guardsPgliteSet = new Set<string>(GUARDS_PGLITE_TEST_FILES);
  const allGuardsSet = new Set<string>([
    ...GUARDS_TEST_FILES,
    ...GUARDS_PGLITE_TEST_FILES,
  ]);
  const pgliteSet = new Set<string>(PGLITE_TEST_FILES);
  const testsSources = loadTestsTreeSources();
  const testsSignalIndex = buildTestsSignalIndex(testsSources);

  it("lists only existing files, sorted and without duplicates", () => {
    const sortedGuards = [...GUARDS_TEST_FILES].toSorted((left, right) =>
      left.localeCompare(right),
    );
    expect([...GUARDS_TEST_FILES]).toEqual(sortedGuards);
    expect(guardsSet.size).toBe(GUARDS_TEST_FILES.length);

    const sortedGuardsPglite = [...GUARDS_PGLITE_TEST_FILES].toSorted(
      (left, right) => left.localeCompare(right),
    );
    expect([...GUARDS_PGLITE_TEST_FILES]).toEqual(sortedGuardsPglite);
    expect(guardsPgliteSet.size).toBe(GUARDS_PGLITE_TEST_FILES.length);

    const missing = [...allGuardsSet].filter(
      (relativePath) => !fs.existsSync(path.join(PACKAGE_ROOT, relativePath)),
    );
    expect(missing).toEqual([]);
  });

  it("keeps guards and guards-pglite disjoint from each other and non-guard projects", () => {
    const crossGuardOverlap = GUARDS_TEST_FILES.filter((relativePath) =>
      guardsPgliteSet.has(relativePath),
    );
    expect(crossGuardOverlap).toEqual([]);

    const guardsOverlaps = GUARDS_TEST_FILES.filter(
      (relativePath) =>
        pgliteSet.has(relativePath) ||
        relativePath.startsWith("tests/property/graph-merge/") ||
        relativePath.startsWith("tests/backends/postgres/pglite-") ||
        relativePath.startsWith("tests/do-sqlite/"),
    );
    expect(guardsOverlaps).toEqual([]);

    const vitestConfig = fs.readFileSync(
      path.join(PACKAGE_ROOT, "vitest.config.ts"),
      "utf8",
    );
    expect(vitestConfig).toContain(
      "exclude: [...SHARED_EXCLUDE, ...GUARDS_GLOBS]",
    );

    const nonPgliteEntries = GUARDS_PGLITE_TEST_FILES.filter(
      (relativePath) => !pgliteSet.has(relativePath),
    );
    expect(nonPgliteEntries).toEqual([]);
  });

  it("serializes guards:update with --no-file-parallelism so shared data writes cannot race", () => {
    const manifest = JSON.parse(
      fs.readFileSync(path.join(PACKAGE_ROOT, "package.json"), "utf8"),
    ) as Readonly<{ scripts?: Readonly<Record<string, string>> }>;
    expect(manifest.scripts?.["guards:update"]).toContain(
      "--no-file-parallelism",
    );
  });

  it("runs the bag budget alone after parallel guards in both test tiers (R8)", () => {
    const manifest = JSON.parse(
      fs.readFileSync(path.join(PACKAGE_ROOT, "package.json"), "utf8"),
    ) as Readonly<{ scripts?: Readonly<Record<string, string>> }>;
    const bagFile = "tests/data-keyed-bag-ratchet.test.ts";

    for (const scriptName of ["test:guards", "test"] as const) {
      const script = manifest.scripts?.[scriptName];
      expect(script).toBeDefined();
      const steps = script?.split(" && ") ?? [];
      expect(steps).toHaveLength(2);
      expect(steps[0]).toBe(
        scriptName === "test:guards" ?
          "TYPEGRAPH_EXCLUDE_BAG=1 vitest run --project guards --project guards-pglite"
        : "TYPEGRAPH_EXCLUDE_BAG=1 vitest run",
      );
      expect(steps[1]).toContain(
        `--project guards --maxWorkers=1 --disableConsoleIntercept ${bagFile}`,
      );
      expect(steps[1]).not.toContain("TYPEGRAPH_EXCLUDE_BAG=1");
    }

    const verifyScript = fs.readFileSync(
      path.resolve(PACKAGE_ROOT, "../..", ".agents/verify.sh"),
      "utf8",
    );
    const vitestConfig = fs.readFileSync(
      path.join(PACKAGE_ROOT, "vitest.config.ts"),
      "utf8",
    );
    expect(vitestConfig).toContain('process.env.TYPEGRAPH_EXCLUDE_BAG === "1"');
    expect(vitestConfig).toContain(
      "exclude: [...SHARED_EXCLUDE, ...BAG_BUDGET_EXCLUDE]",
    );
    expect(
      verifyScript
        .split("\n")
        .filter((line) =>
          line.includes("pnpm --filter @nicia-ai/typegraph test:guards"),
        ),
    ).toEqual(["  pnpm --filter @nicia-ai/typegraph test:guards"]);
    expect(verifyScript).toContain("  pnpm test\n");
    expect(
      verifyScript
        .split("\n")
        .filter((line) => /^\s*pnpm\b/u.test(line))
        .filter((line) => /\|\|\s*(?:true|:)\s*$/u.test(line)),
    ).toEqual([]);

    const repositoryRoot = path.resolve(PACKAGE_ROOT, "../..");
    const workflow = fs.readFileSync(
      path.join(repositoryRoot, ".github/workflows/ci.yml"),
      "utf8",
    );
    const workflowSteps = workflow.split(/^ {6}- name: /mu).slice(1);
    function namedStep(name: string): string {
      const matches = workflowSteps.filter((step) =>
        step.startsWith(`${name}\n`),
      );
      expect(matches, `CI must have exactly one ${name} step`).toHaveLength(1);
      return matches[0] ?? "";
    }

    for (const name of ["Run unit tests", "Run coverage shard"]) {
      expect(namedStep(name)).toMatch(/^ {10}TYPEGRAPH_EXCLUDE_BAG: "1"$/mu);
    }

    const turbo = JSON.parse(
      fs.readFileSync(path.join(repositoryRoot, "turbo.json"), "utf8"),
    ) as Readonly<{
      tasks?: Readonly<
        Record<string, Readonly<{ passThroughEnv?: readonly string[] }>>
      >;
    }>;
    expect(turbo.tasks?.["test:unit"]?.passThroughEnv).toContain(
      "TYPEGRAPH_EXCLUDE_BAG",
    );

    const isolatedStep = namedStep("Run isolated bag budget");
    expect(isolatedStep).toContain(
      `run: pnpm --filter @nicia-ai/typegraph exec vitest run --project guards --maxWorkers=1 --disableConsoleIntercept ${bagFile}`,
    );
    expect(isolatedStep).not.toContain("--coverage");
    const checkJob = workflow
      .split("  lint-and-check:\n")[1]
      ?.split("  test-sqlite-unit:\n")[0];
    expect(checkJob).toContain("      - name: Run isolated bag budget\n");
  });

  it("includes every test file under tests/guards/", () => {
    const guardDirectoryTests = collectTestFiles(
      path.join(TESTS_ROOT, "guards"),
    );
    const missing = guardDirectoryTests.filter(
      (relativePath) => !allGuardsSet.has(relativePath),
    );
    expect(missing).toEqual([]);
  });

  it("detects plain-path src/ reads via readFileSync or readFile without false positives on imports", () => {
    const plainReadSync = [
      'import fs from "node:fs";',
      'import path from "node:path";',
      'const TARGET = path.join(ROOT, "src", "store", "store.ts");',
      'const content = fs.readFileSync(TARGET, "utf8");',
    ].join("\n");
    expect(detectGuardSignals(plainReadSync)).toContain(
      'readFile/readFileSync of path with "src" segment',
    );

    const plainReadAsync = [
      'import { readFile } from "node:fs/promises";',
      'const content = await readFile("../src/backend/types.ts", "utf8");',
    ].join("\n");
    expect(detectGuardSignals(plainReadAsync)).toContain(
      'readFile/readFileSync of path with "src" segment',
    );

    const iteratedReadSync = [
      'import { readFileSync } from "node:fs";',
      'import path from "node:path";',
      'const files = ["src/store/operation-scope.ts"];',
      'const hits = files.filter((file) => /foo/.test(readFileSync(path.join(ROOT, file), "utf8")));',
    ].join("\n");
    expect(detectGuardSignals(iteratedReadSync)).toContain(
      'readFile/readFileSync of path with "src" segment',
    );

    const ordinaryBehavioralTest = [
      'import { readFile } from "node:fs/promises";',
      'import { defineGraph } from "../src";',
      'const out = await readFile(path.join(tempDir, "output.json"), "utf8");',
    ].join("\n");
    expect(detectGuardSignals(ordinaryBehavioralTest)).toEqual([]);
  });

  it("detects helper-parameter readers rooted at the package or src and subprocess scans", () => {
    const packageRootedHelper = [
      'import { readFileSync } from "node:fs";',
      'import path from "node:path";',
      'const PACKAGE_ROOT = path.resolve(import.meta.dirname, "..");',
      "function readModule(relativePath: string) {",
      '  return readFileSync(path.join(PACKAGE_ROOT, relativePath), "utf8");',
      "}",
      'const text = readModule("src/store/store.ts");',
    ].join("\n");
    expect(detectGuardSignals(packageRootedHelper)).toContain(
      "helper-parameter file reader rooted at package or src",
    );

    const sourceRootedHelper = [
      'import { readFileSync } from "node:fs";',
      'import path from "node:path";',
      'const SRC_DIR = path.resolve(import.meta.dirname, "../src");',
      "function readSrc(name: string) {",
      '  return readFileSync(path.join(SRC_DIR, name), "utf8");',
      "}",
    ].join("\n");
    expect(detectGuardSignals(sourceRootedHelper)).toContain(
      "helper-parameter file reader rooted at package or src",
    );

    const passThroughHelper = [
      'import { readFileSync } from "node:fs";',
      'import path from "node:path";',
      'const PACKAGE_ROOT = path.resolve(import.meta.dirname, "..");',
      "function readText(filePath: string) {",
      '  return readFileSync(filePath, "utf8");',
      "}",
      'const content = readText(path.join(PACKAGE_ROOT, "src/index.ts"));',
    ].join("\n");
    expect(detectGuardSignals(passThroughHelper)).toContain(
      "helper-parameter file reader rooted at package or src",
    );

    const gitGrepExecFile = [
      'import { execFileSync } from "node:child_process";',
      'const files = execFileSync("git", ["grep", "-l", "forbiddenToken", "--", "packages/typegraph/src"], { encoding: "utf8" });',
    ].join("\n");
    expect(detectGuardSignals(gitGrepExecFile)).toContain(
      "subprocess source scan (git grep / rg / grep)",
    );

    const rgSpawnSync = [
      'import { spawnSync } from "node:child_process";',
      'const result = spawnSync("rg", ["-l", "pattern", "src"], { encoding: "utf8" });',
    ].join("\n");
    expect(detectGuardSignals(rgSpawnSync)).toContain(
      "subprocess source scan (git grep / rg / grep)",
    );

    const grepExecSync = [
      'import { execSync } from "node:child_process";',
      'const out = execSync("git grep -l foo src", { encoding: "utf8" });',
    ].join("\n");
    expect(detectGuardSignals(grepExecSync)).toContain(
      "subprocess source scan (git grep / rg / grep)",
    );

    const wrappedGitGrep = [
      'import { execFileSync } from "node:child_process";',
      "function git(args: readonly string[]) {",
      '  return execFileSync("git", args, { encoding: "utf8" });',
      "}",
      'git(["grep", "-l", "foo", "src"]);',
    ].join("\n");
    expect(detectGuardSignals(wrappedGitGrep)).toContain(
      "subprocess source scan (git grep / rg / grep)",
    );

    // Non-scan subprocesses and temp-dir helpers must not trigger false positives.
    const benignHelperAndGit = [
      'import { execFileSync } from "node:child_process";',
      'import { readFileSync } from "node:fs";',
      'import path from "node:path";',
      "function readTemp(tempDir: string, name: string) {",
      '  return readFileSync(path.join(tempDir, name), "utf8");',
      "}",
      'const sha = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" });',
    ].join("\n");
    expect(detectGuardSignals(benignHelperAndGit)).toEqual([]);
  });

  it("enforces exact per-signal exemptions and transitive signal inheritance from non-test modules", () => {
    // (a) Per-signal exemption: exempting a file for one signal does not
    //     exempt any other signal added to that file (e.g. a `git grep` pin).
    const kernelWalksWithGitGrep = [
      'import { execFileSync } from "node:child_process";',
      'import { readFileSync } from "node:fs";',
      'import path from "node:path";',
      'const SPEC_DIR = path.resolve(import.meta.dirname, "../../specs");',
      'function readSpec(name: string) { return readFileSync(path.join(SPEC_DIR, name), "utf8"); }',
      'void readSpec("KernelCoverage.tla");',
      'execFileSync("git", ["grep", "-l", "forbidden", "src"]);',
    ].join("\n");
    const perSignalIndex = buildTestsSignalIndex(
      new Map([["tests/kernel/kernel-walks.test.ts", kernelWalksWithGitGrep]]),
    );
    const perSignalViolations = findMetaGuardViolations(
      ["tests/kernel/kernel-walks.test.ts"],
      perSignalIndex,
      new Set(),
      [
        {
          file: "tests/kernel/kernel-walks.test.ts",
          signals: [HELPER_PARAM_READ_SIGNAL],
          reason: "Only helper-parameter spec reading is exempted.",
        },
      ],
    );
    expect(perSignalViolations).toHaveLength(1);
    expect(perSignalViolations[0]).toContain(SUBPROCESS_SCAN_SIGNAL);

    // (b) Transitive non-test module scan: a test file importing a helper
    //     module (directly or transitively within `tests/`) inherits its
    //     signals and fails unless registered or explicitly exempted.
    const sourceReaderModule = [
      'import { readFileSync } from "node:fs";',
      'import path from "node:path";',
      'const SRC_ROOT = path.resolve(import.meta.dirname, "../src");',
      "export function readSourceModule(relativePath: string) {",
      '  return readFileSync(path.join(SRC_ROOT, relativePath), "utf8");',
      "}",
    ].join("\n");
    const directImporter = [
      'import { readSourceModule } from "./zz-src-reader";',
      'void readSourceModule("store/store.ts");',
    ].join("\n");
    const middleBarrel = 'export { readSourceModule } from "./zz-src-reader";';
    const transitiveImporter = [
      'import { readSourceModule } from "./zz-barrel";',
      'void readSourceModule("store/store.ts");',
    ].join("\n");

    const transitiveIndex = buildTestsSignalIndex(
      new Map([
        ["tests/zz-src-reader.ts", sourceReaderModule],
        ["tests/zz-barrel.ts", middleBarrel],
        ["tests/zz-f.test.ts", directImporter],
        ["tests/zz-g.test.ts", transitiveImporter],
      ]),
    );
    const transitiveViolations = findMetaGuardViolations(
      ["tests/zz-f.test.ts", "tests/zz-g.test.ts"],
      transitiveIndex,
      new Set(),
      [],
    );
    expect(transitiveViolations).toHaveLength(2);
    expect(transitiveViolations[0]).toContain("tests/zz-f.test.ts");
    expect(transitiveViolations[0]).toContain(HELPER_PARAM_READ_SIGNAL);
    expect(transitiveViolations[0]).toContain("via tests/zz-src-reader.ts");
    expect(transitiveViolations[1]).toContain("tests/zz-g.test.ts");
    expect(transitiveViolations[1]).toContain(HELPER_PARAM_READ_SIGNAL);
    expect(transitiveViolations[1]).toContain("via tests/zz-src-reader.ts");
  });

  it("keeps meta-guard-exemptions.json valid, sorted, reasoned, disjoint from guards, and free of stale rows", () => {
    const exemptions = loadMetaGuardExemptions();
    const files = exemptions.map((entry) => entry.file);
    expect(files).toEqual(
      [...files].toSorted((left, right) => left.localeCompare(right)),
    );
    expect(new Set(files).size).toBe(files.length);

    for (const entry of exemptions) {
      expect(
        fs.existsSync(path.join(PACKAGE_ROOT, entry.file)),
        `Exemption file does not exist: ${entry.file}`,
      ).toBe(true);
      expect(
        allGuardsSet.has(entry.file),
        `Guard test must not also be listed as a behavioural exemption: ${entry.file}`,
      ).toBe(false);
      expect(
        entry.reason.trim().length,
        `Exemption reason must be a descriptive one-line explanation: ${entry.file}`,
      ).toBeGreaterThanOrEqual(20);
      expect(
        entry.reason.includes("\n"),
        `Exemption reason must be a single line: ${entry.file}`,
      ).toBe(false);

      expect(
        entry.signals.length,
        `Exemption must declare at least one exact signal: ${entry.file}`,
      ).toBeGreaterThan(0);
      const sortedSignals = [...entry.signals].toSorted((left, right) =>
        left.localeCompare(right),
      );
      expect(
        entry.signals,
        `Exemption signals must be sorted: ${entry.file}`,
      ).toEqual(sortedSignals);
      expect(
        new Set(entry.signals).size,
        `Exemption signals must not contain duplicates: ${entry.file}`,
      ).toBe(entry.signals.length);
      for (const signal of entry.signals) {
        expect(
          KNOWN_GUARD_SIGNAL_NAMES.has(signal),
          `Unknown signal "${signal}" in exemption for ${entry.file}`,
        ).toBe(true);
      }

      const actualSignals = [...testsSignalIndex.signalsFor(entry.file).keys()];
      expect(
        actualSignals,
        `Exemption signals for ${entry.file} must match the exact signals raised by the file (including transitive tests/ imports)`,
      ).toEqual(entry.signals);
    }
  });

  it("includes every test file that reads a baseline, ledger, inventory, static scan, or shared guard helper", () => {
    const exemptions = loadMetaGuardExemptions();
    const violations = findMetaGuardViolations(
      collectTestFiles(TESTS_ROOT),
      testsSignalIndex,
      allGuardsSet,
      exemptions,
    );

    if (violations.length > 0) {
      throw new Error(
        `Guard test file(s) found outside vitest.guards-project.ts (GUARDS_TEST_FILES / GUARDS_PGLITE_TEST_FILES) and meta-guard-exemptions.json:\n\n${violations.join("\n")}\n\n` +
          `Add each guard test file to GUARDS_TEST_FILES (or GUARDS_PGLITE_TEST_FILES if it boots PGlite) in packages/typegraph/vitest.guards-project.ts so \`pnpm --filter @nicia-ai/typegraph test:guards\` runs it, or record each exact behavioural signal with a one-line reason in packages/typegraph/tests/guards/meta-guard-exemptions.json.`,
      );
    }
    expect(violations).toEqual([]);
  });
});
