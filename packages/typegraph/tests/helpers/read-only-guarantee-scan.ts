/**
 * How `tests/read-only-guarantee-ledger.test.ts` finds a ledger row's
 * parameter in source: by the name of its nearest named enclosing
 * declaration, and the parameter's or property's own name.
 */
import ts from "typescript";

/** A parameter or property a ledger row may name, with its declared type. */
export type DeclaredParameter = Readonly<{
  declaration: string;
  parameter: string;
  line: number;
  typeText: string;
}>;

function nameText(name: ts.PropertyName | undefined): string | undefined {
  if (name === undefined) return undefined;
  if (
    ts.isIdentifier(name) ||
    ts.isPrivateIdentifier(name) ||
    ts.isStringLiteral(name)
  ) {
    return name.text;
  }
  return undefined;
}

function isFunctionInitializer(node: ts.Node | undefined): boolean {
  return (
    node !== undefined &&
    (ts.isArrowFunction(node) || ts.isFunctionExpression(node))
  );
}

/**
 * The name a ledger row gives `node` as a declaration, or `undefined` when
 * `node` names none: a function, a function-valued variable or property
 * (a function-typed property signature included), a type alias, an
 * interface, a class, or a method (`Class#method` inside a class).
 */
function declarationName(node: ts.Node): string | undefined {
  if (
    ts.isFunctionDeclaration(node) ||
    ts.isTypeAliasDeclaration(node) ||
    ts.isInterfaceDeclaration(node) ||
    ts.isClassDeclaration(node)
  ) {
    return node.name?.text;
  }
  if (
    ts.isMethodDeclaration(node) ||
    ts.isMethodSignature(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isConstructorDeclaration(node)
  ) {
    const method =
      ts.isConstructorDeclaration(node) ? "constructor" : nameText(node.name);
    if (method === undefined) return undefined;
    const owner = node.parent;
    return ts.isClassLike(owner) && owner.name !== undefined ?
        `${owner.name.text}#${method}`
      : method;
  }
  if (
    (ts.isVariableDeclaration(node) || ts.isPropertyAssignment(node)) &&
    ts.isIdentifier(node.name) &&
    isFunctionInitializer(node.initializer)
  ) {
    return node.name.text;
  }
  if (
    ts.isPropertyDeclaration(node) &&
    isFunctionInitializer(node.initializer)
  ) {
    const property = nameText(node.name);
    const owner = node.parent;
    return (
      property === undefined ? undefined
      : ts.isClassLike(owner) && owner.name !== undefined ?
        `${owner.name.text}#${property}`
      : property
    );
  }
  if (
    ts.isPropertySignature(node) &&
    node.type !== undefined &&
    ts.isFunctionTypeNode(node.type)
  ) {
    return nameText(node.name);
  }
  return undefined;
}

/** The nearest named declaration enclosing `node`, as a ledger row names it. */
export function enclosingDeclarationName(node: ts.Node): string | undefined {
  for (
    let current = node.parent;
    !ts.isSourceFile(current);
    current = current.parent
  ) {
    const name = declarationName(current);
    if (name !== undefined) return name;
  }
  return undefined;
}

/** Every typed parameter and property in `source`, with its declaration. */
export function declaredParameters(
  source: ts.SourceFile,
): readonly DeclaredParameter[] {
  const found: DeclaredParameter[] = [];
  const visit = (node: ts.Node): void => {
    if (
      (ts.isParameter(node) ||
        ts.isPropertySignature(node) ||
        ts.isPropertyDeclaration(node)) &&
      node.type !== undefined
    ) {
      const declaration = enclosingDeclarationName(node);
      const parameter =
        ts.isParameter(node) ?
          ts.isIdentifier(node.name) ?
            node.name.text
          : undefined
        : nameText(node.name);
      if (declaration !== undefined && parameter !== undefined) {
        found.push({
          declaration,
          parameter,
          line:
            source.getLineAndCharacterOfPosition(node.getStart(source)).line +
            1,
          typeText: node.type.getText(source).replaceAll(/\s+/g, " "),
        });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}
