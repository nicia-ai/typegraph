import path from "node:path";

import ts from "typescript";

/** The private symbol declared by the operation mint, resolved by binding. */
export function rootCallSymbol(
  program: ts.Program,
  checker: ts.TypeChecker,
  operationScopePath: string,
): ts.Symbol {
  const source = program.getSourceFile(path.resolve(operationScopePath));
  if (source === undefined) throw new Error("Operation scope not found");
  const declaration = source.statements
    .filter((statement): statement is ts.VariableStatement =>
      ts.isVariableStatement(statement),
    )
    .flatMap((statement) => statement.declarationList.declarations)
    .find(
      (candidate) =>
        ts.isIdentifier(candidate.name) && candidate.name.text === "ROOT_CALL",
    );
  if (declaration === undefined) throw new Error("ROOT_CALL not found");
  const symbol = checker.getSymbolAtLocation(declaration.name);
  if (symbol === undefined) throw new Error("ROOT_CALL has no symbol");
  return symbol;
}

/** The backend field directly below that exact private slot declaration. */
export function isRootCallBackendDeclaration(
  declaration: ts.Declaration,
  checker: ts.TypeChecker,
  rootSymbol: ts.Symbol,
): boolean {
  if (!ts.isPropertySignature(declaration)) return false;
  const parent = declaration.parent;
  if (!ts.isTypeLiteralNode(parent)) return false;
  const enclosing = parent.parent;
  const slot = ts.isTypeReferenceNode(enclosing) ? enclosing.parent : enclosing;
  return (
    ts.isPropertySignature(slot) &&
    ts.isComputedPropertyName(slot.name) &&
    checker.getSymbolAtLocation(slot.name.expression) === rootSymbol
  );
}

/** The exact slot property; callers may skip its structure, not reads through it. */
export function isRootCallSlotProperty(
  property: ts.Symbol,
  checker: ts.TypeChecker,
  rootSymbol: ts.Symbol,
): boolean {
  return (property.declarations ?? []).some(
    (declaration) =>
      ts.isPropertySignature(declaration) &&
      ts.isComputedPropertyName(declaration.name) &&
      ts.isIdentifier(declaration.name.expression) &&
      checker.getSymbolAtLocation(declaration.name.expression) === rootSymbol,
  );
}
