import { normalizeGraphCommandIsolation } from "../backend/command-contract";
import {
  sessionIsolationExpression,
  sessionReadsShareOneSnapshot,
} from "../backend/graph-storage";
import { dispatch, operationFacts } from "../backend/statements";
import { UnsupportedBackendCapabilityError } from "../errors";
import { sql } from "../query/sql-fragment";
import { asCompiledSelectSql } from "../query/sql-intent";
import type { OperationEntry } from "./operation-scope";

/** Assert that reads through this transaction-bound target share one snapshot. */
export async function assertSnapshotIsolation(
  target: OperationEntry,
  graphId: string,
  operation: string,
): Promise<void> {
  const execution = { mode: "interactive-transaction" } as const;
  const expression = sessionIsolationExpression(target, execution);
  const isolationRows =
    expression === undefined ?
      []
    : await dispatch<Readonly<{ transaction_isolation: unknown }>>(
        target,
        "execute",
        asCompiledSelectSql(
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
      { graphId, dialect: operationFacts(target).dialect, isolation },
      "Use a backend that provides a snapshot transaction, and on PostgreSQL exposes its effective isolation through fenceSql.",
    );
  }
}
