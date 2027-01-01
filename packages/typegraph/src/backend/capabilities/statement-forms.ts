/**
 * The statement forms an engine may lack although it speaks a bundled dialect,
 * declared as `capabilities.writesInWith` and `capabilities.rowsFromJson`.
 *
 * Each is an optimization with a portable form beside it. A dialect has a form
 * or does not; a PostgreSQL-dialect backend can decline one its engine lacks,
 * and every site then takes the portable form. Row locks are not here: which
 * ones a backend takes follows from its write fence
 * (`./node-row-lock-plan.ts`).
 */
import { ConfigurationError } from "../../errors";
import { type SqlDialect } from "../../query/dialect/types";
import { type BackendCapabilities } from "../types";
import { resolveRecordedCommitExecution } from "./recorded-commit";

export type StatementForms = Readonly<{
  dialect: SqlDialect;
  /**
   * The engine runs an `INSERT`, `UPDATE` or `DELETE` as a member of a `WITH`
   * clause, to completion and exactly once, whatever reads it. Without it a
   * write that carries a second write, or a check of itself, is sent as
   * statements of one transaction.
   */
  writesInWith: boolean;
  /**
   * The engine reads rows of a table's type from one JSON parameter
   * (`json_populate_recordset`). Without it every value is bound on its own.
   */
  rowsFromJson: boolean;
}>;

/** What each dialect has. SQLite's grammar has no write inside a `WITH`. */
export const DIALECT_STATEMENT_FORMS = {
  postgres: { dialect: "postgres", writesInWith: true, rowsFromJson: true },
  sqlite: { dialect: "sqlite", writesInWith: false, rowsFromJson: false },
} as const satisfies Readonly<Record<SqlDialect, StatementForms>>;

/** What a statement is built for. A dialect alone stands for all its forms. */
export type StatementTarget = SqlDialect | StatementForms;

export function statementFormsOf(target: StatementTarget): StatementForms {
  return typeof target === "string" ? DIALECT_STATEMENT_FORMS[target] : target;
}

type StatementFormsSource = Readonly<{
  dialect: SqlDialect;
  capabilities: BackendCapabilities;
}>;

/** THE reading of the two declarations: absent is what the dialect has. */
export function resolveStatementForms({
  dialect,
  capabilities,
}: StatementFormsSource): StatementForms {
  const forms = DIALECT_STATEMENT_FORMS[dialect];
  return {
    dialect,
    writesInWith: capabilities.writesInWith ?? forms.writesInWith,
    rowsFromJson: capabilities.rowsFromJson ?? forms.rowsFromJson,
  };
}

/** One declaration that cannot hold beside the forms, and what would. */
type Contradiction = Readonly<{ member: string; suggestion: string }>;

/**
 * Refuses a form the dialect has no statement for, and a capability whose
 * statements are written in a form the same backend declines. The bundled
 * PostgreSQL capabilities declare both of those, so a backend that declines a
 * form states them too: nothing it inherited is changed silently.
 *
 * @throws {ConfigurationError} naming every contradicting member.
 */
export function assertStatementFormDeclarations(
  source: StatementFormsSource,
): void {
  const { dialect, capabilities } = source;
  const supported = DIALECT_STATEMENT_FORMS[dialect];
  const forms = resolveStatementForms(source);
  const contradictions: Contradiction[] = [];
  for (const member of ["writesInWith", "rowsFromJson"] as const) {
    if (forms[member] && !supported[member])
      contradictions.push({
        member,
        suggestion: `Omit ${member}: the ${dialect} dialect has no such statement.`,
      });
  }
  if (
    resolveRecordedCommitExecution(source) === "single-statement" &&
    !(forms.writesInWith && forms.rowsFromJson)
  ) {
    contradictions.push({
      member: "recordedCommit",
      suggestion:
        'Declare recordedCommit: "atomic-clock" or "per-step"; "single-statement" needs both writesInWith and rowsFromJson.',
    });
  }
  if (capabilities.atomicNodeInsertClaims === true && !forms.writesInWith) {
    contradictions.push({
      member: "atomicNodeInsertClaims",
      suggestion:
        "Declare atomicNodeInsertClaims: false; a node and its claims are written in one WITH.",
    });
  }
  if (contradictions.length === 0) return;
  const members = contradictions.map(({ member }) => member);
  throw new ConfigurationError(
    `Backend capability declaration is contradictory: ${members.join(", ")} cannot hold with writesInWith: ${String(forms.writesInWith)} and rowsFromJson: ${String(forms.rowsFromJson)} on the ${dialect} dialect.`,
    {
      code: "CAPABILITY_DECLARATION_CONTRADICTION",
      members,
      writesInWith: forms.writesInWith,
      rowsFromJson: forms.rowsFromJson,
    },
    {
      suggestion: contradictions.map(({ suggestion }) => suggestion).join(" "),
    },
  );
}
