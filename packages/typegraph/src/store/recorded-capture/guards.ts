import {
  batchRefusalDetails,
  batchRefusalSuffix,
  resolveBatchWriteVerdict,
} from "../../backend/capabilities/batch-write-verdict";
import { resolveRecordedTimeOwnership } from "../../backend/capabilities/recorded-time-ownership";
import {
  recordedRevisionOriginsVerdict,
  statementExecutionVerdict,
} from "../../backend/capabilities/resolve";
import {
  refuseFenceSqlSessionFactUnavailable,
  resolveFenceStatements,
} from "../../backend/capabilities/write-fence";
import { normalizeGraphCommandIsolation } from "../../backend/command-contract";
import type { CaptureOverrideTable } from "../../backend/kernel/api";
import {
  dispatch,
  hasStatement,
  type KeyedSource,
  operationFacts,
} from "../../backend/statements";
import {
  type GraphBackend,
  type TransactionOptions,
} from "../../backend/types";
import {
  ConfigurationError,
  type RecordedCaptureGuardCode,
  UnsupportedBackendCapabilityError,
} from "../../errors";
import { createSqlSchema, type SqlSchema } from "../../query/compiler/schema";
import type { SqlDialect } from "../../query/dialect/types";
import { type SqlFragment } from "../../query/sql-fragment";
import {
  asCompiledSelectSql,
  asCompiledWriteStatementSql,
} from "../../query/sql-intent";
export { withRecordedRelationsPrecondition } from "../../utils/sql-errors";

type IsolationRow = Readonly<{ transaction_isolation: unknown }>;

const RECORDED_ISOLATION_REQUIRES_POSTGRES_CHECK = {
  postgres: true,
  sqlite: false,
} as const satisfies Record<SqlDialect, boolean>;

/**
 * Resolves the recorded-relation schema for a capture target, failing loud when
 * the backend does not expose `tableNames`. Without this guard a custom backend
 * that omits `tableNames` would silently fall back to {@link createSqlSchema}'s
 * defaults and write/close recorded rows against the wrong tables.
 */
export function requireRecordedSchema(
  target: Pick<GraphBackend, "tableNames" | "dialect">,
): SqlSchema {
  if (target.tableNames === undefined) {
    throw new ConfigurationError(
      "Recorded-time capture requires the backend to expose tableNames.",
      { dialect: target.dialect },
      {
        suggestion:
          "Use a built-in SQLite/PostgreSQL backend, or set tableNames on the custom backend so recorded-time capture targets the configured relations.",
      },
    );
  }
  return createSqlSchema(target.tableNames);
}

/**
 * Asserts the transaction target can run capture's non-row-returning
 * statements. Checked once when a capture scope opens so the failure surfaces
 * before any write, not mid-flush after the live row is already written —
 * `assertCapturableBackend` only validates the outer backend, and a custom
 * backend's transaction target can differ from it.
 */
/** A source recorded capture sends only `executeStatement` through. */
type CaptureStatementSource = KeyedSource<"executeStatement">;

export function requireCaptureStatements(source: CaptureStatementSource): void {
  if (!hasStatement(source, "executeStatement")) {
    throw new ConfigurationError(
      "Recorded-time capture requires backend.executeStatement support on the transaction backend.",
      { dialect: operationFacts(source).dialect },
      {
        suggestion:
          "Use the built-in SQLite/PostgreSQL backends or provide executeStatement on the custom backend's transaction target.",
      },
    );
  }
}

/**
 * Runs one recorded-capture write (a recorded row, the clock, an origin, an
 * anchor) on `target`, marked as a write for the read-only write gate.
 */
export async function executeStatement(
  source: CaptureStatementSource,
  query: SqlFragment,
): Promise<void> {
  requireCaptureStatements(source);
  await dispatch(
    source,
    "executeStatement",
    asCompiledWriteStatementSql(query),
  );
}

function unsupportedPostgresIsolationError(
  isolationLevel: string | undefined,
): ConfigurationError {
  return new ConfigurationError(
    "Recorded-time capture on PostgreSQL requires read_committed isolation.",
    { isolationLevel: isolationLevel ?? "unknown" },
    {
      suggestion:
        "Omit the transaction isolation option or use read_committed. PostgreSQL repeatable_read/serializable snapshots cannot safely allocate the per-graph recorded clock inside the captured transaction.",
    },
  );
}

function isSupportedRecordedIsolationLevel(
  isolationLevel: string | undefined,
): boolean {
  return (
    isolationLevel === undefined ||
    isolationLevel === "read_committed" ||
    isolationLevel === "read_uncommitted"
  );
}

export function assertRequestedRecordedIsolation(
  backend: Pick<GraphBackend, "dialect">,
  options: TransactionOptions | undefined,
): void {
  if (!RECORDED_ISOLATION_REQUIRES_POSTGRES_CHECK[backend.dialect]) return;
  if (options?.accessMode === "read_only") return;
  const isolationLevel = options?.isolationLevel;
  if (isSupportedRecordedIsolationLevel(isolationLevel)) return;

  throw unsupportedPostgresIsolationError(isolationLevel);
}

async function assertPostgresRecordedCaptureTransactionIsolation(
  source: KeyedSource<"execute">,
  dialect: SqlDialect,
  fenceSql: ReturnType<typeof operationFacts>["fenceSql"],
): Promise<void> {
  // This check is gated purely on `dialect`, not on a resolved write-fence
  // plan (it runs whether or not history capture takes a lock at all), so it
  // cannot resolve a `WriteFencePlan` to read the isolation fact through —
  // it derives the standalone `isolationFact` statement from the target's
  // OWN `fenceSql` directly instead, via `resolveFenceStatements`. A
  // PostgreSQL target that declares no `fenceSql` gets a typed refusal
  // naming the session-fact read it cannot spell, rather than having the
  // bundled spelling substituted under it or being told to fix a lock
  // declaration this path never consults.
  if (fenceSql === undefined) {
    refuseFenceSqlSessionFactUnavailable(dialect);
  }
  // A read by the `isolationFactExpression` contract, so it is never charged
  // as an effect: a refusal after it is judged as one that wrote nothing.
  const rows = await dispatch<IsolationRow>(
    source,
    "execute",
    asCompiledSelectSql(resolveFenceStatements(fenceSql).isolationFact()),
  );
  const isolationLevel = normalizeGraphCommandIsolation(
    rows[0]?.transaction_isolation,
  );
  if (isolationLevel === "read_committed") return;

  throw unsupportedPostgresIsolationError(isolationLevel);
}

export function assertRecordedCaptureTransactionIsolation(
  source: KeyedSource<"execute">,
  options?: TransactionOptions,
): Promise<void> | undefined {
  const facts = operationFacts(source);
  if (!RECORDED_ISOLATION_REQUIRES_POSTGRES_CHECK[facts.dialect]) {
    return undefined;
  }
  if (options?.accessMode === "read_only") return undefined;
  return assertPostgresRecordedCaptureTransactionIsolation(
    source,
    facts.dialect,
    facts.fenceSql,
  );
}

/**
 * The single error raised when a caller tries to adopt a context-returning
 * external transaction while history capture is on — there is no flush point
 * before the caller commits. The branchable `details.code` is set here so no
 * call site can omit it; any extra `details` merge underneath it.
 */
export function recordedCaptureRequiresCallbackTransactionError(
  details: Record<string, unknown> = {},
): ConfigurationError {
  return new ConfigurationError(
    "withTransaction() has no recorded-time capture flush point when history is enabled.",
    {
      ...details,
      code: "RECORDED_CAPTURE_REQUIRES_CALLBACK_TRANSACTION" satisfies RecordedCaptureGuardCode,
    },
    {
      suggestion:
        "Use store.withRecordedTransaction(externalTx, async (tx) => ...) so TypeGraph can flush capture before the caller commits.",
    },
  );
}

/**
 * Raw SQL surfaces (`tx.sql`, `backend.executeStatement`) write relational rows
 * without advancing recorded-time capture, so they are disabled on a
 * history-enabled store. `surface` names the escape the caller reached for.
 */
function historyUnsafeRawWriteError(surface: string): ConfigurationError {
  return new ConfigurationError(
    `${surface} is not available when history capture is enabled because raw SQL writes bypass recorded-time capture.`,
    {
      code: "RECORDED_CAPTURE_RAW_SQL_DISABLED" satisfies RecordedCaptureGuardCode,
    },
    {
      suggestion:
        "Run graph writes through store.nodes/store.edges (or tx.nodes/tx.edges inside a transaction), or perform raw relational writes outside a history-enabled TypeGraph store.",
    },
  );
}

function revisionTrackingUnsafeRawWriteError(
  surface: string,
): ConfigurationError {
  return new ConfigurationError(
    `${surface} is not available when revision tracking is enabled because raw SQL writes bypass the revision anchor.`,
    {
      code: "REVISION_TRACKING_RAW_SQL_DISABLED" satisfies RecordedCaptureGuardCode,
    },
    {
      suggestion:
        "Run graph writes through store.nodes/store.edges (or tx.nodes/tx.edges inside a transaction), so TypeGraph can advance the revision anchor.",
    },
  );
}

export function throwHistoryUnsafeSqlAccess(): never {
  throw historyUnsafeRawWriteError("tx.sql");
}

export function throwRevisionTrackingUnsafeSqlAccess(): never {
  throw revisionTrackingUnsafeRawWriteError("tx.sql");
}

/**
 * Disables the raw, non-row-returning write escapes on a history-enabled
 * backend: `executeStatement` and `executeDdl` both return `Promise<void>` and
 * exist solely to run relational writes/DDL that would bypass recorded-time
 * capture. The row-returning raw read path (`executeRaw`, the prepared-query
 * fast path) and `execute` are left intact — they are read contracts, treated
 * identically, and must not be used to route writes (e.g. `DELETE ...
 * RETURNING`); that invariant is documented, not policed by inspecting SQL text.
 */
export function rawWriteGuardOverrides(
  prefix: string,
): Required<Pick<CaptureOverrideTable, "executeStatement" | "executeDdl">> {
  return {
    executeStatement(): Promise<void> {
      return Promise.reject(
        historyUnsafeRawWriteError(`${prefix}.executeStatement`),
      );
    },
    executeDdl(): Promise<void> {
      return Promise.reject(historyUnsafeRawWriteError(`${prefix}.executeDdl`));
    },
  };
}

/**
 * Defense-in-depth on the non-interactive branch: `Store`'s constructor
 * already routes `history: true` through `#revisionTrackingEnabled` and
 * calls {@link assertRevisionTrackableBackend} — which refuses a batch-tier
 * backend first — before it ever reaches {@link createRecordedBackend} (and
 * so this gate). It stays here, re-checked with the same verdict, for any
 * caller of `createRecordedBackend` that does not go through that
 * constructor path.
 */
export function assertCapturableBackend(backend: GraphBackend): void {
  if (!backend.capabilities.execution.interactiveTransactions) {
    const verdict = resolveBatchWriteVerdict(backend, { needs: "history" });
    throw new ConfigurationError(
      "history: true requires a backend with transaction support." +
        batchRefusalSuffix(verdict),
      {
        dialect: backend.dialect,
        ...batchRefusalDetails(verdict),
      },
      {
        suggestion:
          "Use a transactional SQLite/PostgreSQL backend or disable recorded-time capture for this store.",
      },
    );
  }
  if (!statementExecutionVerdict(backend).supported) {
    throw new ConfigurationError(
      "history: true requires a backend that supports executeStatement.",
      { dialect: backend.dialect },
      {
        suggestion:
          "Use a built-in SQLite/PostgreSQL backend, or implement executeStatement on the custom backend so recorded-time capture can write history rows.",
      },
    );
  }
  if (backend.capabilities.returning === false) {
    throw new ConfigurationError(
      "history: true requires a backend that supports UPDATE … RETURNING.",
      { dialect: backend.dialect },
      {
        suggestion:
          "Use a built-in SQLite/PostgreSQL backend, or run recorded-time capture on a backend whose engine supports UPDATE … RETURNING — capture closes recorded intervals with a RETURNING statement on its hot path.",
      },
    );
  }
  if (backend.tableNames === undefined) {
    throw new ConfigurationError(
      "history: true requires a backend that exposes tableNames.",
      { dialect: backend.dialect },
      {
        suggestion:
          "Use a built-in SQLite/PostgreSQL backend, or set tableNames on the custom backend so recorded-time capture can resolve the recorded relations instead of silently falling back to defaults.",
      },
    );
  }
}

/**
 * Verifies the narrower backend contract for live-store revision tracking.
 * Unlike recorded-time history, a revision anchor does not capture after-images
 * and therefore does not require `UPDATE … RETURNING`.
 */
export function assertRevisionTrackableBackend(backend: GraphBackend): void {
  if (!backend.capabilities.execution.interactiveTransactions) {
    const verdict = resolveBatchWriteVerdict(backend, { needs: "history" });
    throw new ConfigurationError(
      "revisionTracking: true requires a backend with transaction support." +
        batchRefusalSuffix(verdict),
      {
        dialect: backend.dialect,
        ...batchRefusalDetails(verdict),
      },
      {
        suggestion:
          "Use a transactional SQLite/PostgreSQL backend or leave revision tracking disabled.",
      },
    );
  }
  if (!statementExecutionVerdict(backend).supported) {
    throw new ConfigurationError(
      "revisionTracking: true requires a backend that supports executeStatement.",
      { dialect: backend.dialect },
      {
        suggestion:
          "Use a built-in SQLite/PostgreSQL backend, or implement executeStatement so TypeGraph can advance the revision clock.",
      },
    );
  }
  if (backend.tableNames === undefined) {
    throw new ConfigurationError(
      "revisionTracking: true requires a backend that exposes tableNames.",
      { dialect: backend.dialect },
      {
        suggestion:
          "Use a built-in SQLite/PostgreSQL backend, or set tableNames so TypeGraph can address the revision clock relation.",
      },
    );
  }
  if (!recordedRevisionOriginsVerdict(backend).supported) {
    throw new ConfigurationError(
      "revisionTracking: true requires a backend that can bootstrap revision origins.",
      { dialect: backend.dialect },
      {
        suggestion:
          "Use a built-in SQLite/PostgreSQL backend, or implement ensureRevisionOriginsTable so TypeGraph can durably namespace revision anchors.",
      },
    );
  }
}

/** One capture, ownership, and backend gate for allocation-log entrypoints. */
export function requireRecordedAnchorLog(
  context: Readonly<{
    backend: GraphBackend;
    graphId: string;
    captureEnabled: boolean;
  }>,
  surface: string,
): void {
  if (
    !context.captureEnabled ||
    resolveRecordedTimeOwnership(context.backend) !== "typegraph-relations" ||
    context.backend.capabilities.recordedAnchorLookup !== true
  )
    throw new UnsupportedBackendCapabilityError(
      surface,
      "recordedAnchorLookup",
      {
        graphId: context.graphId,
        dialect: context.backend.dialect,
        captureEnabled: context.captureEnabled,
      },
    );
  assertCapturableBackend(context.backend);
}
