import { sql } from "drizzle-orm";

import type { RecordedNodeCreateExecutor } from "../capabilities/recorded-node-create";
import { nowIso } from "../row-mappers";
import type { NodeRow } from "../types";
import type { SqlExecutionAdapter } from "./execution/types";
import { withDuplicateKeyClassification } from "./operation-backend-core";
import type { StatementCompiler } from "./operations/bound-statement";
import {
  createRecordedNodeCreateStatements,
  hasRevisionJournalTrigger,
} from "./operations/recorded-node-create";
import type { Tables } from "./operations/shared";
import type { CommonOperationStrategy } from "./operations/strategy";

/** The PostgreSQL executor of creates that record history in one statement. */
export function createPostgresRecordedNodeCreate(
  deps: Readonly<{
    tables: Tables;
    compile: StatementCompiler;
    primaryKey: CommonOperationStrategy["primaryKeyConstraints"]["nodes"];
    execution: SqlExecutionAdapter;
    toNodeRow: (row: Record<string, unknown>) => NodeRow;
  }>,
): RecordedNodeCreateExecutor {
  const { tables, compile, primaryKey, execution, toNodeRow } = deps;
  const statement = createRecordedNodeCreateStatements(tables, compile);
  // Learned from a decline alone: a trigger installed later declines the next
  // statement, and one removed later only leaves the portable path in use.
  let journaled = false;

  async function isJournaled(): Promise<boolean> {
    const [row] = await execution.execute<{ journaled: unknown }>(
      sql`SELECT ${hasRevisionJournalTrigger(tables)} AS journaled`,
    );
    return row?.journaled === true;
  }

  return {
    isAvailable: () => !journaled,
    async create(input) {
      const query = statement(input, nowIso());
      const [row] = await withDuplicateKeyClassification(
        () => execution.execute<Record<string, unknown>>(query),
        { entity: "node", relation: primaryKey, attempted: [input.params] },
      );
      if (row !== undefined) return toNodeRow(row);
      journaled = await isJournaled();
      return;
    },
  };
}
