/**
 * The SQL-execution primitives every identity relation writer shares: the
 * target type identity statements run against, the bind-budget chunk math, and
 * the statement runner.
 *
 * Extracted so the derived-relation writers (`separation.ts`) and the identity
 * service can both use them without importing each other.
 */
import {
  dispatch,
  hasStatement,
  type KeyedSource,
  operationFacts,
  type StatementSource,
} from "../backend/statements";
import { ConfigurationError } from "../errors";
import { type SqlFragment } from "../query/sql-fragment";
import { asCompiledWriteStatementSql } from "../query/sql-intent";
import { recordedBindParamBudget } from "../store/recorded-capture/relations";
import { isSqliteStaleSnapshotError } from "../utils/sql-errors";

/**
 * @internal
 *
 * What an identity statement runs against: a statement source, resolved by
 * the facade to the handle its statements go through. Raw statements are
 * refused by {@link executeIdentityStatement} when that handle has no
 * `executeStatement`, as before.
 */
export type IdentityTarget = StatementSource;

/** A node reference stripped to the two columns identity relations store. */
export type PlainNodeRef = Readonly<{ kind: string; id: string }>;

/**
 * Upper bound on how many node references one identity statement names. Kept
 * well below every backend's bind budget so the chunk math below, not the
 * driver, decides statement size on generous engines.
 */
export const MAX_REFERENCE_CHUNK_SIZE = 200;

/**
 * How many items fit in one statement given the target's bind-parameter
 * budget, capped at `maxItems`.
 *
 * @throws {ConfigurationError} when even a single item cannot fit.
 */
export function identityChunkSize(
  target: KeyedSource<never>,
  input: Readonly<{
    fixedParameters: number;
    maxItems: number;
    parametersPerItem: number;
  }>,
): number {
  const parameterLimit = recordedBindParamBudget(operationFacts(target));
  const chunkSize = Math.floor(
    (parameterLimit - input.fixedParameters) / input.parametersPerItem,
  );
  if (chunkSize < 1) {
    throw new ConfigurationError(
      "Operational Identity cannot fit this statement within the backend bind-parameter limit.",
      {
        code: "IDENTITY_BIND_BUDGET_TOO_SMALL",
        parameterLimit,
        fixedParameters: input.fixedParameters,
        parametersPerItem: input.parametersPerItem,
      },
    );
  }
  return Math.min(input.maxItems, chunkSize);
}

function requireStatementTarget(target: IdentityStatementSource): void {
  if (!hasStatement(target, "executeStatement")) {
    throw new ConfigurationError(
      "Operational Identity requires statement execution support.",
      { code: "IDENTITY_REQUIRES_STATEMENT_EXECUTION" },
      {
        suggestion:
          "Use a built-in transactional SQLite or PostgreSQL backend.",
      },
    );
  }
}

/**
 * The refusal an identity write raises when SQLite would not let the enclosing
 * transaction become a writer (#447).
 *
 * The per-graph identity locks (`lockIdentityGraph`, `lockIdentityDdl`) are
 * no-ops on SQLite, on the premise that TypeGraph's own transactions open
 * `BEGIN IMMEDIATE` and therefore hold the database's single writer slot for
 * the whole read→write identity fold. `adoptTransaction` breaks exactly that
 * premise: it adopts a transaction the CALLER began, which may be DEFERRED, and
 * the adoption seam cannot observe how — SQLite exposes no frame-kind query
 * through any bundled driver. A deferred frame is a reader until its first
 * write, so the fold's write can find the snapshot stale and lose the upgrade.
 *
 * SQLite renders that as `SQLITE_BUSY_SNAPSHOT` / "database is locked", which
 * says nothing about the cause and names no remedy. It is not retryable in
 * place either — SQLite's own contract is that the transaction must be rolled
 * back — and the transaction boundary belongs to the caller, so identity cannot
 * restart it. What identity CAN guarantee is that the failure never surfaces as
 * a raw driver error: it names the adopted deferred frame and the fix.
 */
function identityWriterSlotError(cause: unknown): ConfigurationError {
  return new ConfigurationError(
    "Operational Identity could not take the SQLite writer slot: this transaction was begun DEFERRED and another connection committed before the identity write, so its read snapshot is stale.",
    {
      code: "IDENTITY_TRANSACTION_NOT_WRITE_FENCED",
      sqliteCode: "SQLITE_BUSY_SNAPSHOT",
    },
    {
      cause,
      suggestion:
        "Roll back and re-run the transaction (SQLite cannot upgrade a stale snapshot in place). Identity mutations serialize on the writer slot, so an adopted transaction must be opened with BEGIN IMMEDIATE — or run the writes through store.transaction(), which already does.",
    },
  );
}

/** Runs one write statement against an identity target. */
export async function executeIdentityStatement(
  target: IdentityStatementSource,
  statement: SqlFragment,
): Promise<void> {
  requireStatementTarget(target);
  try {
    await dispatch(
      target,
      "executeStatement",
      asCompiledWriteStatementSql(statement),
    );
  } catch (error) {
    // Every identity relation writer runs through here, so translating at this
    // one seam covers the whole surface — the fold, the derived-relation
    // writers, maintenance and the schema transition alike.
    if (!isSqliteStaleSnapshotError(error)) throw error;
    throw identityWriterSlotError(error);
  }
}

/** The 23 statement members sent by identity code. */
export type IdentityStatementKey =
  | "countEdgesAtEndpoint"
  | "countEdgesByKind"
  | "countNodesByKind"
  | "edgeExistsBetween"
  | "execute"
  | "executeRaw"
  | "executeStatement"
  | "findActiveEdgesBySourceV1"
  | "findEdgesAcrossKinds"
  | "findEdgesByEndpointSet"
  | "findEdgesByHeterogeneousEndpointSet"
  | "findEdgesByKind"
  | "findEdgesByMatchIdentity"
  | "findEdgesConnectedTo"
  | "findEdgesConnectedToNodes"
  | "findNodesAcrossKinds"
  | "findNodesByKind"
  | "getActiveSchema"
  | "getEdge"
  | "getEdges"
  | "getNode"
  | "getNodes"
  | "getSchemaVersion";

/** A source identity code may send only {@link IdentityStatementKey} through. */
export type IdentityStatementSource = KeyedSource<IdentityStatementKey>;
