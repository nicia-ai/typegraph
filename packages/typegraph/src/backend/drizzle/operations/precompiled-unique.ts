import { type SQL } from "drizzle-orm";

import type {
  CheckUniqueParams,
  InsertUniqueParams,
  SqlDialect,
} from "../../types";
import { type StatementCompiler } from "./bound-statement";
import type { Tables } from "./shared";
import { createStatementTemplates } from "./statement-templates";
import { buildCheckUnique, buildInsertUnique } from "./uniques";

/** One claim, and one probe with and one without released claims. */
const MAX_UNIQUE_TEMPLATES = 3;

type PrecompiledUniqueBuilders = Readonly<{
  buildInsertUnique: (params: InsertUniqueParams) => SQL;
  buildCheckUnique: (params: CheckUniqueParams) => SQL;
}>;

/**
 * The bundled single-key uniqueness claim and probe, each rendered once per
 * statement shape instead of once per call (see
 * {@link createStatementTemplates}).
 */
export function createPrecompiledUniques(
  tables: Tables,
  dialect: SqlDialect,
  compile: StatementCompiler,
): PrecompiledUniqueBuilders {
  const { bindFields } = createStatementTemplates(
    compile,
    MAX_UNIQUE_TEMPLATES,
  );

  return {
    buildInsertUnique(params) {
      const { graphId, nodeKind, constraintName, key, nodeId, concreteKind } =
        params;
      return bindFields(
        "insert",
        { graphId, nodeKind, constraintName, key, nodeId, concreteKind },
        (bound) => buildInsertUnique(tables, dialect, bound),
      );
    },
    buildCheckUnique(params) {
      const { graphId, nodeKind, constraintName, key } = params;
      const includeDeleted = params.includeDeleted === true;
      return bindFields(
        includeDeleted ? "checkAll" : "checkLive",
        { graphId, nodeKind, constraintName, key },
        (bound) => buildCheckUnique(tables, { ...bound, includeDeleted }),
      );
    },
  };
}
