import { normalizeGraphCommandIsolation } from "../backend/command-contract";
import {
  sessionIsolationExpression,
  sessionReadsShareOneSnapshot,
} from "../backend/graph-storage";
import { UnsupportedBackendCapabilityError } from "../errors";
import { sql } from "../query/sql-fragment";
import { asCompiledControlRowsSql } from "../query/sql-intent";
import type { StatementBackend } from "./operation-scope";

/** Assert that reads through this transaction-bound target share one snapshot. */
export async function assertSnapshotIsolation(
  target: StatementBackend,
  graphId: string,
  operation: string,
): Promise<void> {
  const execution = { mode: "interactive-transaction" } as const;
  const expression = sessionIsolationExpression(target, execution);
  const isolationRows =
    expression === undefined ?
      []
    : await target.execute<Readonly<{ transaction_isolation: unknown }>>(
        asCompiledControlRowsSql(
          sql`SELECT ${expression} AS "transaction_isolation"`,
        ),
      );
  const isolation = normalizeGraphCommandIsolation(
    isolationRows[0]?.transaction_isolation,
  );
  if (!sessionReadsShareOneSnapshot(target, execution, isolation)) {
    throw new UnsupportedBackendCapabilityError(
      operation,
      "repeatableReadSnapshot",
      { graphId, dialect: target.dialect, isolation },
      "Use a backend that provides a snapshot transaction, and on PostgreSQL exposes its effective isolation through fenceSql.",
    );
  }
}
