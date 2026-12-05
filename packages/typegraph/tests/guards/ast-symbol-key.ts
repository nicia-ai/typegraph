/**
 * Shared AST symbol-identity helper for guard inventories.
 *
 * Keys each scanned site by `(file, enclosing symbol path, site kind, ordinal
 * within symbol, content fingerprint)` rather than line text or line number:
 * - Moving or reformatting code inside a symbol (whitespace, line wrapping,
 *   trailing commas, comments) preserves the key.
 * - Adding, removing, renaming, reordering, or changing the arguments/callee
 *   of a site trips the pin.
 */
import ts from "typescript";

export type SymbolSiteKey = Readonly<{
  file: string;
  symbol: string;
  kind: string;
  ordinal: number;
  fingerprint: string;
}>;

export type SymbolSiteSpec = Readonly<{
  file: string;
  symbol: string;
  kind: string;
  ordinal: number;
  fingerprint: string;
}>;

const TEST_BLOCK_CALLEES = new Set(["describe", "it", "test"]);

function propertyNameText(
  name: ts.PropertyName | ts.BindingName | undefined,
  sourceFile: ts.SourceFile,
): string | undefined {
  if (name === undefined) return undefined;
  if (ts.isIdentifier(name) || ts.isPrivateIdentifier(name)) {
    return name.text;
  }
  if (ts.isStringLiteral(name) || ts.isNumericLiteral(name)) {
    return name.text;
  }
  if (ts.isComputedPropertyName(name)) {
    return `[${name.expression.getText(sourceFile)}]`;
  }
  return undefined;
}

function testBlockLabel(node: ts.CallExpression): string | undefined {
  const callee = node.expression;
  let calleeName: string | undefined;
  if (ts.isIdentifier(callee) && TEST_BLOCK_CALLEES.has(callee.text)) {
    calleeName = callee.text;
  } else if (
    ts.isPropertyAccessExpression(callee) &&
    ts.isIdentifier(callee.expression) &&
    TEST_BLOCK_CALLEES.has(callee.expression.text)
  ) {
    calleeName = `${callee.expression.text}.${callee.name.text}`;
  }
  if (calleeName === undefined) return undefined;
  const firstArgument = node.arguments[0];
  if (
    firstArgument !== undefined &&
    (ts.isStringLiteral(firstArgument) ||
      ts.isNoSubstitutionTemplateLiteral(firstArgument))
  ) {
    return `${calleeName}(${JSON.stringify(firstArgument.text)})`;
  }
  return undefined;
}

function isNamedValueScope(initializer: ts.Expression | undefined): boolean {
  if (initializer === undefined) return false;
  let unwrapped: ts.Expression = initializer;
  while (
    ts.isParenthesizedExpression(unwrapped) ||
    ts.isAsExpression(unwrapped) ||
    ts.isSatisfiesExpression(unwrapped)
  ) {
    unwrapped = unwrapped.expression;
  }
  return (
    ts.isArrowFunction(unwrapped) ||
    ts.isFunctionExpression(unwrapped) ||
    ts.isClassExpression(unwrapped) ||
    ts.isObjectLiteralExpression(unwrapped)
  );
}

function isTopLevelVariable(node: ts.VariableDeclaration): boolean {
  const declarationList = node.parent;
  const statement = declarationList.parent;
  return ts.isVariableStatement(statement) && ts.isSourceFile(statement.parent);
}

function scopeSegment(
  node: ts.Node,
  sourceFile: ts.SourceFile,
): string | undefined {
  if (ts.isFunctionDeclaration(node) && node.name !== undefined) {
    return node.name.text;
  }
  if (
    (ts.isClassDeclaration(node) || ts.isClassExpression(node)) &&
    node.name !== undefined
  ) {
    return node.name.text;
  }
  if (
    ts.isMethodDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node)
  ) {
    return propertyNameText(node.name, sourceFile);
  }
  if (ts.isConstructorDeclaration(node)) {
    return "constructor";
  }
  if (
    ts.isVariableDeclaration(node) &&
    ts.isIdentifier(node.name) &&
    (isNamedValueScope(node.initializer) || isTopLevelVariable(node))
  ) {
    return node.name.text;
  }
  if (ts.isPropertyAssignment(node) && isNamedValueScope(node.initializer)) {
    return propertyNameText(node.name, sourceFile);
  }
  if (
    (ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) &&
    ts.isIdentifier(node.name)
  ) {
    return node.name.text;
  }
  if (ts.isCallExpression(node)) {
    return testBlockLabel(node);
  }
  return undefined;
}

/**
 * Returns the enclosing symbol path for `node` (outermost to innermost, joined
 * by `/`), or `"<module>"` for top-level module statements.
 *
 * Requires `setParentNodes: true` on the `ts.SourceFile` (which TypeScript's
 * `createSourceFile(..., true)` and `ts.Program` provide).
 */
export function enclosingSymbolPath(
  node: ts.Node,
  sourceFile: ts.SourceFile,
): string {
  const segments: string[] = [];
  let current: ts.Node = node;
  while (!ts.isSourceFile(current)) {
    current = current.parent;
    if (ts.isSourceFile(current)) break;
    const segment = scopeSegment(current, sourceFile);
    if (segment !== undefined) {
      segments.push(segment);
    }
  }
  if (segments.length === 0) return "<module>";
  return segments.toReversed().join("/");
}

/**
 * Assigns 1-based ordinals per `(file, symbol, kind)` group in source order.
 */
export function assignSymbolOrdinals<
  T extends Readonly<{ file: string; symbol: string; kind: string }>,
>(sites: readonly T[]): readonly (T & Readonly<{ ordinal: number }>)[] {
  const counters = new Map<string, number>();
  return sites.map((site) => {
    const groupKey = `${site.file}\u0000${site.symbol}\u0000${site.kind}`;
    const nextOrdinal = (counters.get(groupKey) ?? 0) + 1;
    counters.set(groupKey, nextOrdinal);
    return { ...site, ordinal: nextOrdinal };
  });
}

const CLOSING_AFTER_TRAILING_COMMA = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.CloseParenToken,
  ts.SyntaxKind.CloseBracketToken,
  ts.SyntaxKind.CloseBraceToken,
  ts.SyntaxKind.GreaterThanToken,
]);

function collectLeafTokens(
  node: ts.Node,
  sourceFile: ts.SourceFile,
  out: ts.Node[],
): void {
  if (ts.isJSDoc(node)) return;
  const children = node.getChildren(sourceFile);
  if (children.length === 0) {
    if (node.end > node.getStart(sourceFile)) {
      out.push(node);
    }
    return;
  }
  for (const child of children) {
    collectLeafTokens(child, sourceFile, out);
  }
}

/**
 * Normalizes a plain text fragment (for example, a SQL line inside a template
 * literal) by collapsing all whitespace runs to single spaces.
 */
export function normalizeTextFragment(text: string): string {
  return text.replaceAll(/\s+/g, " ").trim();
}

/**
 * Normalizes an AST node's source text into a content fingerprint:
 * - Comments are stripped via AST token boundaries (string and template literal
 *   contents such as SQL `--` comments are never corrupted).
 * - Whitespace runs are collapsed to single spaces and delimiter spacing
 *   (`(`, `)`, `[`, `]`, `<T>`, `,`, `;`, empty `{}`) is canonicalized.
 * - Trailing commas before `)`, `]`, `}`, and generic `>` are stripped so
 *   single-line <-> multi-line Prettier reformatting preserves the fingerprint.
 */
export function normalizeAstNodeText(
  node: ts.Node,
  sourceFile: ts.SourceFile,
): string {
  const leaves: ts.Node[] = [];
  collectLeafTokens(node, sourceFile, leaves);
  const parts: string[] = [];
  let previousEmitted: ts.Node | undefined;

  for (const [index, leaf] of leaves.entries()) {
    const next = leaves[index + 1];
    if (
      leaf.kind === ts.SyntaxKind.CommaToken &&
      next !== undefined &&
      CLOSING_AFTER_TRAILING_COMMA.has(next.kind)
    ) {
      continue;
    }

    const tokenText = normalizeTextFragment(
      sourceFile.text.slice(leaf.getStart(sourceFile), leaf.end),
    );
    if (tokenText.length === 0) continue;

    if (previousEmitted !== undefined) {
      const hadGap = leaf.getStart(sourceFile) > previousEmitted.end;
      const suppressAfterPrevious =
        previousEmitted.kind === ts.SyntaxKind.OpenParenToken ||
        previousEmitted.kind === ts.SyntaxKind.OpenBracketToken ||
        previousEmitted.kind === ts.SyntaxKind.DotToken ||
        previousEmitted.kind === ts.SyntaxKind.QuestionDotToken ||
        previousEmitted.kind === ts.SyntaxKind.DotDotDotToken ||
        previousEmitted.kind === ts.SyntaxKind.TemplateHead ||
        previousEmitted.kind === ts.SyntaxKind.TemplateMiddle ||
        (previousEmitted.kind === ts.SyntaxKind.LessThanToken &&
          !ts.isBinaryExpression(previousEmitted.parent));
      const suppressBeforeCurrent =
        leaf.kind === ts.SyntaxKind.CloseParenToken ||
        leaf.kind === ts.SyntaxKind.CloseBracketToken ||
        leaf.kind === ts.SyntaxKind.CommaToken ||
        leaf.kind === ts.SyntaxKind.SemicolonToken ||
        leaf.kind === ts.SyntaxKind.DotToken ||
        leaf.kind === ts.SyntaxKind.QuestionDotToken ||
        leaf.kind === ts.SyntaxKind.TemplateMiddle ||
        leaf.kind === ts.SyntaxKind.TemplateTail ||
        (leaf.kind === ts.SyntaxKind.GreaterThanToken &&
          !ts.isBinaryExpression(leaf.parent)) ||
        (previousEmitted.kind === ts.SyntaxKind.OpenBraceToken &&
          leaf.kind === ts.SyntaxKind.CloseBraceToken);
      if (hadGap && !suppressAfterPrevious && !suppressBeforeCurrent) {
        parts.push(" ");
      }
    }

    parts.push(tokenText);
    previousEmitted = leaf;
  }

  return parts.join("").trim();
}

function summarizeCallArgument(
  argument: ts.Expression,
  sourceFile: ts.SourceFile,
): string {
  if (ts.isParenthesizedExpression(argument)) {
    return `(${summarizeCallArgument(argument.expression, sourceFile)})`;
  }
  if (ts.isAsExpression(argument)) {
    return `${summarizeCallArgument(argument.expression, sourceFile)} as ${normalizeAstNodeText(argument.type, sourceFile)}`;
  }
  if (ts.isSatisfiesExpression(argument)) {
    return `${summarizeCallArgument(argument.expression, sourceFile)} satisfies ${normalizeAstNodeText(argument.type, sourceFile)}`;
  }
  if (ts.isConditionalExpression(argument)) {
    return `${normalizeAstNodeText(argument.condition, sourceFile)} ? ${summarizeCallArgument(argument.whenTrue, sourceFile)} : ${summarizeCallArgument(argument.whenFalse, sourceFile)}`;
  }
  if (ts.isArrowFunction(argument) || ts.isFunctionExpression(argument)) {
    const isAsync = (argument.modifiers ?? []).some(
      (modifier) => modifier.kind === ts.SyntaxKind.AsyncKeyword,
    );
    const params = argument.parameters
      .map((parameter) => normalizeAstNodeText(parameter, sourceFile))
      .join(", ");
    return `${isAsync ? "async " : ""}(${params}) => { ... }`;
  }
  if (ts.isObjectLiteralExpression(argument)) {
    if (argument.properties.length === 0) return "{}";
    const entries = argument.properties.map((property) => {
      if (ts.isSpreadAssignment(property)) {
        return `...${summarizeCallArgument(property.expression, sourceFile)}`;
      }
      if (ts.isShorthandPropertyAssignment(property)) {
        return property.name.text;
      }
      if (
        ts.isPropertyAssignment(property) ||
        ts.isMethodDeclaration(property) ||
        ts.isGetAccessorDeclaration(property) ||
        ts.isSetAccessorDeclaration(property)
      ) {
        return propertyNameText(property.name, sourceFile) ?? "<computed>";
      }
      return "<property>";
    });
    return `{ ${entries.join(", ")} }`;
  }
  return normalizeAstNodeText(argument, sourceFile);
}

/**
 * Normalizes a call expression's header — callee, type arguments, and
 * arguments — summarizing inline callback bodies and object-literal method
 * bodies to their signatures / property keys so edits inside a wrapper's
 * implementation body do not churn the pin while any callee, type-argument,
 * argument, or member-set change fails.
 */
export function normalizeCallHeaderText(
  call: ts.CallExpression,
  sourceFile: ts.SourceFile,
): string {
  const callee = normalizeAstNodeText(call.expression, sourceFile);
  const typeArguments =
    call.typeArguments !== undefined && call.typeArguments.length > 0 ?
      `<${call.typeArguments.map((argument) => normalizeAstNodeText(argument, sourceFile)).join(", ")}>`
    : "";
  const argumentsText = call.arguments
    .map((argument) => summarizeCallArgument(argument, sourceFile))
    .join(", ");
  return `${callee}${typeArguments}(${argumentsText})`;
}

export function formatSymbolSiteKey(site: SymbolSiteKey): string {
  return `${site.file}#${site.symbol}[${site.kind}#${String(site.ordinal)}]=${site.fingerprint}`;
}

/**
 * Both-directions diff over symbol-keyed inventories.
 */
export function diffSymbolInventory<
  Found extends SymbolSiteKey,
  Declared extends SymbolSiteKey,
>(
  found: readonly Found[],
  declared: readonly Declared[],
): Readonly<{
  undeclared: readonly Found[];
  stale: readonly Declared[];
}> {
  const remainingDeclared = declared
    .map((entry) => formatSymbolSiteKey(entry))
    .toSorted();
  const undeclared = found.filter((site) => {
    const index = remainingDeclared.indexOf(formatSymbolSiteKey(site));
    if (index === -1) return true;
    remainingDeclared.splice(index, 1);
    return false;
  });

  const remainingFound = found
    .map((site) => formatSymbolSiteKey(site))
    .toSorted();
  const stale = declared.filter((entry) => {
    const index = remainingFound.indexOf(formatSymbolSiteKey(entry));
    if (index === -1) return true;
    remainingFound.splice(index, 1);
    return false;
  });

  return { undeclared, stale };
}
