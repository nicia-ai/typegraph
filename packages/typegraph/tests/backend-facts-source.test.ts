import { readFileSync } from "node:fs";

import ts from "typescript";
import { describe, expect, it } from "vitest";

const STATEMENTS_FILE = new URL(
  "../src/backend/statements.ts",
  import.meta.url,
);

describe("BackendFactsSource", () => {
  it("admits exactly StatementSource and GraphBackend", () => {
    const source = ts.createSourceFile(
      STATEMENTS_FILE.pathname,
      readFileSync(STATEMENTS_FILE, "utf8"),
      ts.ScriptTarget.Latest,
      true,
    );
    const declaration = source.statements.find(
      (statement): statement is ts.TypeAliasDeclaration =>
        ts.isTypeAliasDeclaration(statement) &&
        statement.name.text === "BackendFactsSource",
    );
    expect(declaration).toBeDefined();
    const members =
      declaration !== undefined && ts.isUnionTypeNode(declaration.type) ?
        declaration.type.types.map((member) => member.getText(source))
      : [];
    expect(members).toEqual(["StatementSource", "GraphBackend"]);
  });
});
