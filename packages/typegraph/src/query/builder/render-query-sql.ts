import { operationFacts, type StatementSource } from "../../backend/statements";
import { ConfigurationError } from "../../errors";
import type { CompiledSelectSql } from "../sql-intent";

/** Keeps SQL-rendering capability checks shared by projection and relation execution. */
export function renderQuerySql(
  source: StatementSource,
  compile: () => CompiledSelectSql,
): Readonly<{ sql: string; params: readonly unknown[] }> {
  const { compileSql } = operationFacts(source);
  if (compileSql === undefined)
    throw new ConfigurationError("The backend cannot render SQL text.");
  return compileSql(compile());
}
