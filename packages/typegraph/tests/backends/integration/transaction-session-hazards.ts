/**
 * Hazards of one transaction session shared by several TypeGraph calls,
 * reproduced on main.
 *
 * A static design review listed ways a call on a transaction session can
 * outlive, overlap or escape the boundary that is supposed to govern it. Each
 * case here drives one of them on every lane. Its setup and its interception
 * run as ordinary assertions; its end state is ONE observation, checked with
 * `expectObservation` (`tests/helpers/known-defect.ts`) against the CORRECT
 * value: a call reports success only for writes that commit, a receipt or
 * recorded capture agrees with the rows, and nothing lands outside the
 * transaction that issued it. Where more than one end state is correct (a late
 * call may be refused, or may finish and be counted), the observation is
 * `ACCEPTED` for exactly those and the raw end state otherwise.
 *
 * Where main violates a case on a driver, the case names the hazard as a known
 * defect on exactly those drivers, with the exact end state main produces
 * there today. A repair flips the observation to the correct value and fails
 * the case with "defect fixed, flip this marker"; any other change fails it
 * as a changed defect. A hazard that reproduces nowhere is an ordinary case
 * pinning the safe behaviour.
 *
 * Interleavings are forced, never timed: `gatedBackend` runs a test step right
 * after a chosen transaction-scoped backend member resolves, so a late call is
 * always cut between the same two statements. A late call is held until the
 * callback that started it has returned, never until its transaction settles,
 * so a repair that waits for in-flight calls before committing can still
 * finish. Cases that need a savepoint which fails on demand, around a call no
 * public unit can contain, open it through `runRecordedTransactionSavepoint`,
 * the one helper every TypeGraph unit (hard-delete batches, import rounds,
 * merge apply) runs through.
 */
import { inspect, isDeepStrictEqual } from "node:util";

import type { Database as BetterSqlite3 } from "better-sqlite3";
import { type SQL, sql as drizzleSql } from "drizzle-orm";
import { drizzle as drizzleBetterSqlite3 } from "drizzle-orm/better-sqlite3";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import {
  asNodeId,
  createAdapterStoreWithSchema,
  createStoreWithSchema,
  defineGraph,
  defineNode,
} from "../../../src";
import { statementExecutionVerdict } from "../../../src/backend/capabilities/resolve";
import {
  deriveBackend,
  projectBackendWithout,
} from "../../../src/backend/derive-backend";
import { GRAPH_BACKEND_PROJECTION_KEYS } from "../../../src/backend/graph-backend-keys";
import { createPostgresBackend } from "../../../src/backend/postgres";
import { SavepointRecoveryFailure } from "../../../src/backend/session-savepoint";
import { createSqliteBackend } from "../../../src/backend/sqlite";
import type {
  AdapterBackend,
  GraphBackend,
  InsertEdgeParams,
  InsertNodeParams,
  TransactionBackend,
  TrustedImportSession,
} from "../../../src/backend/types";
import {
  TransactionCallRefusedError,
  TransactionDoomedError,
  TypeGraphError,
} from "../../../src/errors";
import { defineGraphExtension } from "../../../src/graph-extension";
import { branch } from "../../../src/graph-merge/branch";
import {
  applyMergePlanInTransaction,
  planMerge,
} from "../../../src/graph-merge/merge";
import { asBranchId } from "../../../src/graph-merge/types";
import { sql } from "../../../src/query/sql-fragment";
import { asCompiledRowsSql } from "../../../src/query/sql-intent";
import type { NativeTransactionState } from "../../../src/store/native-transaction-state";
import * as operationScope from "../../../src/store/operation-scope";
import {
  closeOperationUnit,
  enterTransactionOperation,
  openOperationUnit,
  type Operation,
  operationSession,
} from "../../../src/store/operation-scope";
import { runRecordedTransactionSavepoint } from "../../../src/store/recorded-capture";
import type { StoreHooks } from "../../../src/store/types";
import { requireDefined } from "../../../src/utils/presence";
import { unwrap } from "../../../src/utils/result";
import { createGate, type Gate } from "../../concurrency-utils";
import {
  type DefectScope,
  expectObservation,
  type KnownDefect,
} from "../../helpers/known-defect";
import { savepointUnitEntry, unitMayOpen } from "../../helpers/savepoint-unit";
import {
  prefixedTableNames,
  type TracedConnection,
  type TracedStatement,
} from "../../helpers/traced-connection";
import type {
  IntegrationLaneDriver,
  IntegrationTestContext,
} from "./test-context";

const HzItem = defineNode("HzItem", {
  schema: z.object({ label: z.string() }),
});
const HzNote = defineNode("HzNote", {
  schema: z.object({ body: z.string() }),
});

/** The tables of the traced connections the cross-binding cases open. */
const HAZARD_TABLES = prefixedTableNames("hz_traced");

let graphCounter = 0;

/** A fresh graph id per case; `HzItem.label` is unique, so a row has a claim. */
function buildGraph() {
  graphCounter += 1;
  return defineGraph({
    id: `transaction_session_hazards_${graphCounter}`,
    nodes: {
      HzItem: {
        type: HzItem,
        unique: [
          {
            name: "hz_item_label",
            fields: ["label"],
            scope: "kind",
            collation: "binary",
          },
        ],
      },
      HzNote: { type: HzNote },
    },
    edges: {},
  });
}

const ALL_DRIVERS: readonly IntegrationLaneDriver[] = [
  "better-sqlite3",
  "libsql",
  "pglite",
  "node-postgres",
  "postgres-js",
];
const POSTGRES_DRIVERS: ReadonlySet<IntegrationLaneDriver> = new Set([
  "pglite",
  "node-postgres",
  "postgres-js",
]);

/**
 * The drivers whose transaction handle a backend can be built over and open
 * savepoints on: every PostgreSQL driver, and libSQL (Drizzle-framed).
 */
const CALLER_TRANSACTION_DRIVERS: readonly IntegrationLaneDriver[] = [
  ...POSTGRES_DRIVERS,
  "libsql",
];

/** The scope of a known defect every driver shows today. */
/** The lanes whose backend offers `trustedImport`: a synchronous SQLite driver, or PostgreSQL. */
const TRUSTED_IMPORT_DRIVERS: ReadonlySet<IntegrationLaneDriver> = new Set([
  "better-sqlite3",
  "pglite",
  "node-postgres",
  "postgres-js",
]);
/** The lanes whose serialized backend carries a vector strategy. */
const VECTOR_DRIVERS: ReadonlySet<IntegrationLaneDriver> = new Set(ALL_DRIVERS);
const ON_EVERY_DRIVER: DefectScope = { driver: ALL_DRIVERS };

/**
 * Asserts a case's one observation on this lane: the correct value, or the
 * exact value a known defect produces on the drivers it names.
 */
function expectOnLane<TValue>(
  context: IntegrationTestContext,
  observed: TValue,
  correct: NoInfer<TValue>,
  defects: readonly KnownDefect<NoInfer<TValue>>[] = [],
): void {
  expectObservation({
    lane: { driver: context.driver },
    observed,
    correct,
    defects,
  });
}

/** The observation of an end state that is one of a case's correct ones. */
const ACCEPTED = "an accepted end state";

/** `ACCEPTED` when `observed` is one of `accepted`, else `observed` itself. */
function acceptedOr<TValue>(
  observed: TValue,
  accepted: readonly NoInfer<TValue>[],
): TValue | typeof ACCEPTED {
  return accepted.some((state) => isDeepStrictEqual(state, observed)) ? ACCEPTED
    : observed;
}

type Status = "fulfilled" | "rejected";

function statusOf(pending: Promise<unknown>): Promise<Status> {
  return pending.then(
    () => "fulfilled" as const,
    () => "rejected" as const,
  );
}

/**
 * How a receipt-tracked transaction settled: its callback's result and its
 * receipt's write total, or its typed rejection.
 */
function statusOrValue<T>(
  pending: Promise<
    Readonly<{
      result: T;
      receipt: Readonly<{ writes: Readonly<{ total: number }> }>;
    }>
  >,
): Promise<
  | Readonly<{ fulfilled: Readonly<{ result: T; transactionTotal: number }> }>
  | Readonly<{ rejected: TypedError | string }>
> {
  return pending.then(
    ({ result, receipt }) => ({
      fulfilled: { result, transactionTotal: receipt.writes.total },
    }),
    (error: unknown) => ({ rejected: typedErrorOf(error) }),
  );
}
/** A typed error as its name, code, identifying details and typed cause. */
export type TypedError = Readonly<{
  error: string;
  code: string;
  details: Readonly<Record<string, unknown>>;
  cause?: TypedError | string;
}>;

/** A refusal as a {@link TypedError}, or what else `pending` did. */
export type Refusal = TypedError | Readonly<{ fulfilled: true }> | string;

/** The details that name what a capability refusal is about. */
const IDENTIFYING_DETAILS = new Set([
  "bundle",
  "member",
  "code",
  "capability",
  "reason",
]);

export function typedErrorOf(error: unknown): TypedError | string {
  if (!(error instanceof TypeGraphError)) return String(error);
  const details = Object.fromEntries(
    Object.entries(error.details).filter(([key]) =>
      IDENTIFYING_DETAILS.has(key),
    ),
  );
  return {
    error: error.name,
    code: error.code,
    details,
    ...(error.cause === undefined ? {} : { cause: typedErrorOf(error.cause) }),
  };
}

/** What a synchronous call did, as {@link refusalOf} reports a promise. */
function typedErrorOrFulfilled(call: () => void): Refusal {
  try {
    call();
    return { fulfilled: true };
  } catch (error) {
    return typedErrorOf(error);
  }
}

export function refusalOf(pending: Promise<unknown>): Promise<Refusal> {
  return pending.then(
    (): Refusal => ({ fulfilled: true }),
    (error: unknown): Refusal => typedErrorOf(error),
  );
}

/** The refusal of a statement issued after its transaction's view closed. */
const TRANSACTION_CLOSED: TypedError = {
  error: "TransactionClosedError",
  code: "TRANSACTION_CLOSED",
  details: {},
};

/**
 * The refusal of a Store call started on a transaction whose callback has
 * settled: refused at call admission, before any statement.
 */
const CALL_CLOSED: TypedError = {
  error: "TransactionCallRefusedError",
  code: "TRANSACTION_CALL_REFUSED",
  details: { reason: "closed" },
};

/**
 * The refusal of contribution administration (here `createVectorIndex`)
 * through a transaction-scoped backend.
 */
const VECTOR_INDEX_ADMINISTRATION_REFUSAL: TypedError = {
  error: "ConfigurationError",
  code: "CONFIGURATION_ERROR",
  details: {
    capability: "contributionAdministration",
    member: "createVectorIndex",
  },
};

/**
 * The refusal of a unit whose transaction target lacks `executeStatement`:
 * the statement-execution bundle the root resolved cannot bind to it.
 */
const STATEMENT_EXECUTION_REFUSAL: TypedError = {
  error: "ConfigurationError",
  code: "CONFIGURATION_ERROR",
  details: {
    bundle: "statementExecution",
    member: "executeStatement",
    code: "BUNDLE_PORT_SURFACE_MISMATCH",
  },
};

/**
 * The refusal of a call started while another call's savepoint unit is open
 * on the same transaction session.
 */
export const SAVEPOINT_OPEN_REFUSAL: TypedError = {
  error: "TransactionCallRefusedError",
  code: "TRANSACTION_CALL_REFUSED",
  details: { reason: "savepoint-open" },
};

/**
 * The refusal of a call that would open a savepoint unit while calls it did
 * not start are still running on the same transaction session.
 */
export const SIBLINGS_IN_FLIGHT_REFUSAL: TypedError = {
  error: "TransactionCallRefusedError",
  code: "TRANSACTION_CALL_REFUSED",
  details: { reason: "siblings-in-flight" },
};

/**
 * The refusal of an adoption of a native transaction while another call's
 * savepoint unit is open on it, through any binding.
 */
export const ADOPTED_UNDER_SAVEPOINT_REFUSAL: TypedError = {
  error: "TransactionCallRefusedError",
  code: "TRANSACTION_CALL_REFUSED",
  details: { reason: "adopted-under-savepoint" },
};

/**
 * What an adapter's `adoptTransaction` sends while it binds a transaction
 * backend over a caller's native transaction, before any Store session over
 * that backend exists to refuse anything: better-sqlite3 reads the
 * connection's compile options to size its statement batches.
 */
const ADAPTER_BIND_PROBES: Readonly<
  Record<IntegrationLaneDriver, readonly string[]>
> = {
  "better-sqlite3": ["PRAGMA compile_options"],
  libsql: [],
  pglite: [],
  "node-postgres": [],
  "postgres-js": [],
};

/** How a transaction settled, with its receipt's write total when it committed. */
type TransactionSettlement =
  | Readonly<{ status: "fulfilled"; receiptTotal: number }>
  | Readonly<{ status: "rejected" }>;

function settlementOf(
  pending: Promise<
    Readonly<{ receipt: Readonly<{ writes: Readonly<{ total: number }> }> }>
  >,
): Promise<TransactionSettlement> {
  return pending.then(
    (outcome): TransactionSettlement => ({
      status: "fulfilled",
      receiptTotal: outcome.receipt.writes.total,
    }),
    (): TransactionSettlement => ({ status: "rejected" }),
  );
}

/** `callback`, opening `returned` the moment its promise settles. */
/** Resolves once `gate` opens, or after `milliseconds`, whichever is first. */
async function settledOrAfter(gate: Gate, milliseconds: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      gate.opened,
      new Promise((resolve) => {
        timer = setTimeout(resolve, milliseconds);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function openingOnReturn<TArgument, TResult>(
  returned: Gate,
  callback: (argument: TArgument) => Promise<TResult>,
): (argument: TArgument) => Promise<TResult> {
  return (argument) =>
    callback(argument).finally(() => {
      returned.open();
    });
}

async function countOf(
  find: () => Promise<readonly unknown[]>,
): Promise<number> {
  const rows = await find();
  return rows.length;
}

async function ids(
  find: () => Promise<readonly Readonly<{ id: string }>[]>,
): Promise<readonly string[]> {
  const rows = await find();
  return rows.map((row) => row.id).toSorted();
}

type ItemCreator = Readonly<{
  nodes: Readonly<{
    HzItem: Readonly<{
      create: (props: { label: string }) => Promise<unknown>;
    }>;
  }>;
}>;

/** Whether a new `HzItem` may take `label`: false while a claim holds it. */
async function labelIsFree(
  store: ItemCreator,
  label: string,
): Promise<boolean> {
  return (await statusOf(store.nodes.HzItem.create({ label }))) === "fulfilled";
}

/**
 * The live uniqueness claims each of `nodeIds` owns: 1 for a live `HzItem`,
 * 0 for a deleted one. A surviving node that lost its claim, or a deleted
 * node whose claim stayed behind, shows here when its row does not.
 */
async function liveClaims(
  backend: GraphBackend,
  graphId: string,
  nodeIds: readonly string[],
): Promise<Readonly<Record<string, number>>> {
  const tables = requireDefined(backend.tableNames);
  const claims: Record<string, number> = {};
  for (const nodeId of nodeIds) {
    const rows = await backend.execute<{ count: number | string }>(
      asCompiledRowsSql(sql`
        SELECT COUNT(*) AS count
        FROM ${sql.identifier(requireDefined(tables.uniques))}
        WHERE graph_id = ${graphId} AND node_id = ${nodeId}
          AND deleted_at IS NULL
      `),
    );
    claims[nodeId] = Number(requireDefined(rows[0]).count);
  }
  return claims;
}

async function countRows(
  backend: GraphBackend,
  table: "nodes" | "edges" | "recordedNodes",
  graphId: string,
): Promise<number> {
  const tables = requireDefined(backend.tableNames);
  const rows = await backend.execute<{ count: number | string }>(
    asCompiledRowsSql(sql`
      SELECT COUNT(*) AS count
      FROM ${sql.identifier(requireDefined(tables[table]))}
      WHERE graph_id = ${graphId}
    `),
  );
  return Number(requireDefined(rows[0]).count);
}

/** One node row as trusted import writes it. */
function importedNode(graphId: string, id: string): InsertNodeParams {
  return { graphId, kind: "HzItem", id, props: { label: id } };
}

/** One edge row as trusted import writes it. */
function importedEdge(graphId: string, id: string): InsertEdgeParams {
  return {
    graphId,
    id,
    kind: "hzLink",
    fromKind: "HzItem",
    fromId: "a",
    toKind: "HzItem",
    toId: "b",
    props: {},
  };
}

/**
 * The lanes where a second session can hold a statement of the import open on
 * the wire: the server PostgreSQL drivers. better-sqlite3 runs every
 * statement synchronously, so none is ever in flight at the boundary, and
 * PGlite is one session, so no other session can hold the lock. The SQLite
 * manual frame's drain is pinned against an async driver in
 * `tests/transaction-view.test.ts`.
 */
const HELD_STATEMENT_DRIVERS: ReadonlySet<IntegrationLaneDriver> = new Set([
  "node-postgres",
  "postgres-js",
]);

/** The advisory lock the held-insert trigger waits for. */
const HELD_INSERT_LOCK_KEY = 954_998;

/** The node id whose insert waits for {@link HELD_INSERT_LOCK_KEY}. */
const HELD_INSERT_ID = "held";

/**
 * Installs a PostgreSQL trigger under which inserting node `HELD_INSERT_ID`
 * into `graphId` waits until no other session holds
 * {@link HELD_INSERT_LOCK_KEY}. Returns the teardown.
 */
async function installHeldInsertTrigger(
  backend: Pick<GraphBackend, "executeDdl" | "tableNames">,
  graphId: string,
): Promise<() => Promise<void>> {
  const executeDdl = requireDefined(backend.executeDdl);
  const nodesTable = `"${requireDefined(backend.tableNames).nodes}"`;
  const trigger = `tg_held_insert_${graphCounter}`;
  await executeDdl(
    `CREATE FUNCTION ${trigger}() RETURNS trigger LANGUAGE plpgsql AS $$
     BEGIN PERFORM pg_advisory_xact_lock_shared(${HELD_INSERT_LOCK_KEY}); RETURN NEW; END $$`,
  );
  await executeDdl(
    `CREATE TRIGGER ${trigger} BEFORE INSERT ON ${nodesTable}
     FOR EACH ROW WHEN (NEW.graph_id = '${graphId.replaceAll("'", "''")}' AND NEW.id = '${HELD_INSERT_ID}')
     EXECUTE FUNCTION ${trigger}()`,
  );
  return async () => {
    await executeDdl(`DROP TRIGGER ${trigger} ON ${nodesTable}`);
    await executeDdl(`DROP FUNCTION ${trigger}()`);
  };
}

/**
 * The import batches into `graphId` (as `insert <node id>`) and the
 * transaction-control statements among `statements`, in the order they
 * reached the client.
 */
function importStatementsOf(
  statements: readonly TracedStatement[],
  graphId: string,
): readonly string[] {
  return statements.flatMap((statement) => {
    const text = statement.text.trim();
    if (/^(?:COMMIT|ROLLBACK)\b/i.test(text)) return [text.toUpperCase()];
    // A batch binds its columns as arrays (`UNNEST`), which a driver may
    // record as array literals: match the serialized parameters.
    const params = statement.params
      .map((parameter) =>
        typeof parameter === "string" ? parameter : JSON.stringify(parameter),
      )
      .join(" ");
    if (!/^INSERT\b/i.test(text) || !params.includes(graphId)) return [];
    return [HELD_INSERT_ID, "queued"]
      .filter((id) => params.includes(`"${id}"`))
      .map((id) => `insert ${id}`);
  });
}

/** Resolves once `condition` holds, checking every few milliseconds. */
async function waitUntil(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("condition never held");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** Whether `pending` has settled once every queued microtask has run. */
async function hasSettled(pending: Promise<unknown>): Promise<boolean> {
  return Promise.race([
    pending.then(
      () => true,
      () => true,
    ),
    new Promise<boolean>((resolve) => {
      setTimeout(() => {
        resolve(false);
      }, 0);
    }),
  ]);
}

/** The node id whose insert the engine-rollback trigger answers. */
const ENGINE_ROLLBACK_ID = "engine-rollback";

/**
 * Installs a trigger under which inserting node `ENGINE_ROLLBACK_ID` into
 * `graphId` fails in the engine, ending (SQLite's `RAISE(ROLLBACK)`) or
 * aborting (PostgreSQL) the transaction it runs in. Returns the teardown.
 */
async function installEngineRollbackTrigger(
  backend: Pick<GraphBackend, "dialect" | "executeDdl" | "tableNames">,
  graphId: string,
): Promise<() => Promise<void>> {
  const executeDdl = requireDefined(backend.executeDdl);
  const nodesTable = `"${requireDefined(backend.tableNames).nodes}"`;
  const trigger = `tg_engine_rollback_${graphCounter}`;
  const when = `graph_id = '${graphId.replaceAll("'", "''")}' AND NEW.id = '${ENGINE_ROLLBACK_ID}'`;
  if (backend.dialect === "postgres") {
    await executeDdl(
      `CREATE FUNCTION ${trigger}() RETURNS trigger LANGUAGE plpgsql AS $$
       BEGIN RAISE EXCEPTION 'engine ended the transaction'; END $$`,
    );
    await executeDdl(
      `CREATE TRIGGER ${trigger} BEFORE INSERT ON ${nodesTable}
       FOR EACH ROW WHEN (NEW.${when}) EXECUTE FUNCTION ${trigger}()`,
    );
    return async () => {
      await executeDdl(`DROP TRIGGER ${trigger} ON ${nodesTable}`);
      await executeDdl(`DROP FUNCTION ${trigger}()`);
    };
  }
  await executeDdl(
    `CREATE TRIGGER ${trigger} BEFORE INSERT ON ${nodesTable}
     WHEN NEW.${when}
     BEGIN SELECT RAISE(ROLLBACK, 'engine ended the transaction'); END`,
  );
  return async () => {
    await executeDdl(`DROP TRIGGER ${trigger}`);
  };
}

/**
 * How a write the callback issues after the engine ended (SQLite) or aborted
 * (PostgreSQL) its transaction should be refused. On SQLite nothing observes
 * an end the engine made on its own yet: the cases below pin today's value
 * under {@link ENGINE_ENDED_ON_SQLITE}.
 */
const ENGINE_ROLLBACK_LATER_REFUSAL: Readonly<
  Record<IntegrationLaneDriver, string>
> = {
  "better-sqlite3": "TransactionRolledBackError",
  libsql: "TransactionRolledBackError",
  // The server refuses every statement of an aborted transaction itself
  // (`25P02`); the refusal reaches the caller as the driver raised it.
  pglite: "untyped driver error",
  "node-postgres": "untyped driver error",
  "postgres-js": "untyped driver error",
};

/**
 * The label of the engine-ended known defect: SQLite ended the transaction
 * itself (a trigger's `RAISE(ROLLBACK)` on a TypeGraph statement), and a
 * later statement of the callback still reaches the connection. On
 * better-sqlite3 it runs in autocommit and persists; libSQL refuses it with
 * the driver's own error.
 */
const ENGINE_ENDED_ON_SQLITE =
  "engine-ended (trigger on a TypeGraph statement)";

/**
 * The label of the engine-ended known defect where the caller committed
 * through the native handle and the callback then failed with an error the
 * Store retries.
 */
const RETRY_AFTER_NATIVE_COMMIT =
  "engine-ended (callback error after a native commit, with retry)";

/** Whether `refusal` records a call that succeeded. */
function isFulfilled(refusal: Refusal): boolean {
  return typeof refusal === "object" && "fulfilled" in refusal;
}

/** A refusal as its error class, `"fulfilled"`, or `"untyped driver error"`. */
function typedOutcome(refusal: Refusal | undefined): string {
  if (refusal === undefined) return "never issued";
  if (typeof refusal === "string") return "untyped driver error";
  return "fulfilled" in refusal ? "fulfilled" : refusal.error;
}

/** Whether a relation named `name` exists in the backend's catalog. */
async function relationExists(
  backend: GraphBackend,
  name: string,
): Promise<boolean> {
  const rows = await backend.execute<{ count: number | string }>(
    asCompiledRowsSql(
      backend.dialect === "sqlite" ?
        sql`SELECT COUNT(*) AS count FROM sqlite_master WHERE name = ${name}`
      : sql`SELECT COUNT(*) AS count FROM pg_catalog.pg_class WHERE relname = ${name}`,
    ),
  );
  return Number(requireDefined(rows[0]).count) > 0;
}

async function activeSchemaVersion(
  backend: GraphBackend,
  graphId: string,
): Promise<number> {
  const tables = requireDefined(backend.tableNames);
  const rows = await backend.execute<{ version: number | string }>(
    asCompiledRowsSql(sql`
      SELECT version
      FROM ${sql.identifier(requireDefined(tables.schemaVersions))}
      WHERE graph_id = ${graphId} AND is_active = TRUE
    `),
  );
  return Number(requireDefined(rows[0]).version);
}

/**
 * Runs after a transaction-scoped backend member resolves, before its caller
 * resumes, with the member's arguments and the call's position in `trace`.
 */
type AfterMember = (
  args: readonly unknown[],
  index: number,
) => void | Promise<void>;

type GatedBackendOptions = Readonly<{
  /** Project `executeStatement` away from every transaction-scoped backend. */
  withoutTransactionStatements?: boolean;
  /**
   * Decorate the transaction backend an adoption of a native transaction
   * binds (`adoptTransaction`) as well, so a Store built over the result
   * with `createAdapterStoreWithSchema` is gated inside `withTransaction`
   * and `withRecordedTransaction` too.
   */
  adoptions?: boolean;
  after?: Readonly<Partial<Record<string, AfterMember>>>;
}>;

/** One transaction-scoped backend member call, rendered with its arguments. */
export type TracedCall = Readonly<{ member: string; rendered: string }>;

/**
 * `backend`, whose transactions hand out a decorated transaction backend:
 * every member call is appended to `calls`, and to `trace` with its
 * arguments rendered, and `after[member]` runs once that member resolves —
 * before the TypeGraph code that called it resumes.
 */
export function gatedBackend(
  backend: GraphBackend,
  options: GatedBackendOptions,
): Readonly<{ backend: GraphBackend; calls: string[]; trace: TracedCall[] }> {
  const calls: string[] = [];
  const trace: TracedCall[] = [];
  function decorate(raw: TransactionBackend): TransactionBackend {
    const target =
      options.withoutTransactionStatements === true ?
        (projectBackendWithout(raw, [
          "executeStatement",
        ]) as unknown as TransactionBackend)
      : raw;
    const overrides: Record<string, unknown> = {};
    for (const key of GRAPH_BACKEND_PROJECTION_KEYS) {
      // The compiler is synchronous and issues no statement: wrapping it in
      // an async tracer would hand a query a promise for its template.
      if (key === "compileSql") continue;
      const member: unknown = (target as unknown as Record<string, unknown>)[
        key
      ];
      if (typeof member !== "function") continue;
      overrides[key] = async (...args: unknown[]) => {
        calls.push(key);
        const index = trace.length;
        trace.push({
          member: key,
          rendered: inspect(args, { depth: 8, maxStringLength: Infinity }),
        });
        const result: unknown = await (
          member as (...memberArguments: unknown[]) => Promise<unknown>
        ).apply(target, args);
        await options.after?.[key]?.(args, index);
        return result;
      };
    }
    return deriveBackend(target, overrides as never);
  }
  const transaction: GraphBackend["transaction"] = (
    callback,
    transactionOptions,
  ) =>
    backend.transaction((raw) => callback(decorate(raw)), transactionOptions);
  return {
    calls,
    trace,
    backend:
      options.adoptions === true ?
        gatedAdoptions(backend, transaction, decorate)
      : deriveBackend(backend, { transaction }),
  };
}

/**
 * `backend`, an adapter backend, with `transaction` and an
 * `adoptTransaction` that decorates the transaction backend it binds.
 */
function gatedAdoptions(
  backend: GraphBackend,
  transaction: GraphBackend["transaction"],
  decorate: (raw: TransactionBackend) => TransactionBackend,
): AdapterBackend<unknown> {
  const adapter = backend as AdapterBackend<unknown>;
  const adopt = adapter.adoptTransaction;
  return deriveBackend(adapter, {
    transaction,
    adoptTransaction: (native: unknown) => decorate(adopt(native)),
  });
}

/**
 * The backend member calls in `trace` whose arguments mention `token`: the
 * statements a call identified by `token` (a label, a body, an id) issued.
 */
function statementsMentioning(
  trace: readonly TracedCall[],
  token: string,
): readonly string[] {
  return trace
    .filter((call) => call.rendered.includes(token))
    .map((call) => call.member);
}

/** Rejections no handler claimed while `run` was in flight. */
async function unhandledRejectionsDuring(
  run: () => Promise<void>,
): Promise<readonly string[]> {
  const unhandled: string[] = [];
  const listener = (reason: unknown) => {
    unhandled.push(String(reason));
  };
  process.on("unhandledRejection", listener);
  try {
    await run();
    // One macrotask lets Node report a rejection orphaned by the last await.
    await new Promise((resolve) => setTimeout(resolve, 0));
  } finally {
    process.off("unhandledRejection", listener);
  }
  return unhandled;
}

/**
 * The statements in `statements` whose text or parameters mention `token`:
 * what a call identified by `token` (an id, a savepoint name) sent to the
 * driver.
 */
function tracedStatementsMentioning(
  statements: readonly TracedStatement[],
  token: string,
): readonly string[] {
  return statements
    .filter(
      (statement) =>
        statement.text.includes(token) ||
        statement.params.some(
          (parameter) =>
            typeof parameter === "string" && parameter.includes(token),
        ),
    )
    .map((statement) => statement.text);
}

/**
 * Runs `run` on a new connection of this lane's driver that records every
 * statement it runs, below every backend (`openTracedConnection`), with the
 * root backend over it.
 */
async function withTracedRoot(
  context: IntegrationTestContext,
  run: (
    connection: TracedConnection,
    backend: AdapterBackend<unknown>,
  ) => Promise<void>,
): Promise<void> {
  const connection = await context.openTracedConnection([HAZARD_TABLES]);
  try {
    await run(connection, requireDefined(connection.backends[0]));
  } finally {
    await connection.close();
  }
}

/** A native handle's own statement runner, as Drizzle exposes it. */
type NativeStatementRunner = Readonly<{
  run?: (query: unknown) => unknown;
  execute?: (query: unknown) => unknown;
}>;

/** Runs one statement on a native handle, as the caller's own SQL would. */
async function runCallerStatement(
  native: unknown,
  statement: string,
): Promise<void> {
  const runner = native as NativeStatementRunner;
  const query = drizzleSql.raw(statement);
  if (runner.run !== undefined) await runner.run(query);
  else if (runner.execute === undefined) {
    throw new Error("The native handle runs no statement.");
  } else {
    await runner.execute(query);
  }
}

/** Whether the better-sqlite3 connection under `native` reports a transaction open. */
/**
 * A backend built over the caller's transaction handle `native` on a lane of
 * `driver`: `createPostgresBackend(tx)` on PostgreSQL, and on libSQL
 * `createSqliteBackend(tx)` with the Drizzle transaction mode, which issues
 * savepoints on the handle instead of framing it with `BEGIN`.
 */
function callerTransactionBackendOn(
  driver: IntegrationLaneDriver,
  native: unknown,
): AdapterBackend<unknown> {
  return driver === "libsql" ?
      (createSqliteBackend(native as never, {
        executionProfile: { transactionMode: "drizzle" },
      }) as AdapterBackend<unknown>)
    : (createPostgresBackend(native as never) as AdapterBackend<unknown>);
}

function callerInTransaction(native: unknown): boolean {
  return (native as Readonly<{ $client: BetterSqlite3 }>).$client.inTransaction;
}

/** What a native transaction's state holds: its counted calls, unit and checkpoints. */
type NativeStateBalance = Readonly<{
  inFlight: number;
  unitDepth: number;
  unitRoot: boolean;
  openScope: boolean;
  checkpoints: number;
}>;

function nativeStateBalance(state: NativeTransactionState): NativeStateBalance {
  return {
    inFlight: state.calls.inFlight,
    unitDepth: state.calls.unitDepth,
    unitRoot: state.calls.unitRoot !== undefined,
    openScope: state.savepoints.scope !== undefined,
    checkpoints: state.savepoints.checkpoints.size,
  };
}

/** A state no call, unit or checkpoint of any transaction holds anything in. */
const BALANCED_NATIVE_STATE: NativeStateBalance = {
  inFlight: 0,
  unitDepth: 0,
  unitRoot: false,
  openScope: false,
  checkpoints: 0,
};

/**
 * Runs `body` on a transaction of `backend`: one the engine opens
 * (`transactionWithNative`), or, with `callerBegun` on better-sqlite3, one
 * the caller begins with `BEGIN` on the connection, whose Drizzle handle
 * identifies the connection and not the transaction.
 */
async function inCallerTransaction<T>(
  context: IntegrationTestContext,
  backend: AdapterBackend<unknown>,
  callerBegun: boolean,
  body: (native: unknown) => Promise<T>,
): Promise<T> {
  if (!callerBegun) {
    return backend.transactionWithNative((_target, native) => body(native));
  }
  if (context.driver !== "better-sqlite3") {
    throw new Error("Only better-sqlite3 begins a caller transaction here.");
  }
  // The Drizzle handle over the connection, kept past the transaction that
  // handed it out: a statement on it runs on whatever the connection has.
  const connection = await backend.transactionWithNative((_target, native) =>
    Promise.resolve(native),
  );
  await runCallerStatement(connection, "BEGIN");
  try {
    const result = await body(connection);
    await runCallerStatement(connection, "COMMIT");
    return result;
  } catch (error) {
    await runCallerStatement(connection, "ROLLBACK");
    throw error;
  }
}

/** `sample` after every member of a gated transaction backend resolves. */
function afterEveryMember(
  sample: AfterMember,
): Readonly<Partial<Record<string, AfterMember>>> {
  return Object.fromEntries(
    GRAPH_BACKEND_PROJECTION_KEYS.map((key) => [key, sample]),
  );
}

/** Where an adoption is, as its callback marks it. */
type AdoptionPhase = "before-callback" | "callback" | "after-callback";

/**
 * Whether a unit of another binding's root call may open on the native
 * transaction, sampled once each gated member an adoption sends resolves, by
 * the adoption's phase.
 */
type UnitSamples = Record<AdoptionPhase, boolean[]>;

function emptyUnitSamples(): UnitSamples {
  return { "before-callback": [], callback: [], "after-callback": [] };
}

/**
 * Takes a savepoint unit of `operation`'s root call (another binding's) the
 * first moment another context could, while armed: on the microtask after
 * the call count of `operation`'s native transaction drops to zero, and on
 * the microtask after {@link UnitSeizer.arm}. The unit is bookkeeping only (no
 * savepoint statement), which is all an adoption's admission and a call's
 * refusal read, and stays open until {@link UnitSeizer.release}.
 */
type UnitSeizer = Readonly<{
  arm: () => void;
  disarm: () => void;
  /** How many times the unit opened. */
  opened: () => number;
  release: () => void;
}>;

function unitSeizer(operation: Operation): UnitSeizer {
  const calls = operationSession(operation).native.calls;
  let inFlight = calls.inFlight;
  let armed = false;
  let held = false;
  let opened = 0;
  const attempt = () => {
    queueMicrotask(() => {
      if (!armed || held || !unitMayOpen(operation)) return;
      openOperationUnit(operation);
      held = true;
      opened += 1;
    });
  };
  Object.defineProperty(calls, "inFlight", {
    configurable: true,
    enumerable: true,
    get: () => inFlight,
    set: (value: number) => {
      inFlight = value;
      if (value === 0) attempt();
    },
  });
  return {
    arm: () => {
      armed = true;
      attempt();
    },
    disarm: () => {
      armed = false;
    },
    opened: () => opened,
    release: () => {
      armed = false;
      if (held) closeOperationUnit(operation);
      held = false;
      Object.defineProperty(calls, "inFlight", {
        configurable: true,
        enumerable: true,
        writable: true,
        value: inFlight,
      });
    },
  };
}

export function savepointStatements(backend: GraphBackend) {
  const statements = statementExecutionVerdict(backend);
  if (!statements.supported) {
    throw new Error("Every integration lane provides statement execution.");
  }
  return statements;
}

/**
 * A merge plan creating `m1` and `m2` into a revision-tracked target. Once
 * `arm` is called, the target's next transaction fails right after the
 * apply has written both rows, so the adopted apply's savepoint rolls them
 * back.
 */
async function failingMerge(
  context: IntegrationTestContext,
  hooks: StoreHooks,
) {
  const graph = buildGraph();
  // Every driver writes the plan's claims in one batch after both rows.
  let armed = false;
  const gated = gatedBackend(context.getBackend(), {
    after: {
      insertUniqueBatch: () => {
        if (!armed) return;
        armed = false;
        throw new Error("injected failure after the merged rows landed");
      },
    },
  });
  const [target] = await createStoreWithSchema(graph, gated.backend, {
    revisionTracking: true,
    hooks,
  });
  const source = unwrap(
    await branch(target, () => context.createIsolatedBackend(), {
      id: asBranchId(`hazards-${graph.id}`),
    }),
  );
  await source.store.nodes.HzItem.create({ label: "m1" }, { id: "m1" });
  await source.store.nodes.HzItem.create({ label: "m2" }, { id: "m2" });
  const artifact = unwrap(await planMerge(target, [source]));
  return {
    target,
    artifact,
    trace: gated.trace,
    arm: () => {
      armed = true;
    },
  };
}

/** A transaction context a hook captured, as the hook calls it. */
type CapturedTransaction = Readonly<{
  nodes: Readonly<{
    HzNote: Readonly<{
      create: (props: { body: string }) => Promise<unknown>;
    }>;
    HzItem: Readonly<{
      bulkHardDelete: (ids: readonly string[]) => Promise<unknown>;
    }>;
  }>;
}>;

/**
 * Whether a unit of `operation`'s root call may open now
 * ({@link unitMayOpen}), or `"doomed"` when its transaction is doomed.
 */
function unitAdmissionOf(operation: Operation): boolean | "doomed" {
  try {
    return unitMayOpen(operation);
  } catch (error) {
    if (error instanceof TransactionDoomedError) return "doomed";
    throw error;
  }
}

export function registerTransactionSessionHazardTests(
  context: IntegrationTestContext,
): void {
  describe("transaction session hazards", () => {
    describe("a re-adopted binding of a read-only transaction", () => {
      it("cannot write through store.withTransaction(tx.sql)", async () => {
        const graph = buildGraph();
        const [store] = await createAdapterStoreWithSchema(
          graph,
          context.getBackend(),
        );
        let aliasWrite: Status | undefined;
        // PostgreSQL refuses the alias's statement itself, and postgres-js
        // then rejects the transaction too: its outcome is not the question.
        await statusOf(
          store.transaction(
            async (tx) => {
              const alias = store.withTransaction(
                requireDefined((tx as Readonly<{ sql?: unknown }>).sql),
              );
              aliasWrite = await statusOf(
                alias.nodes.HzNote.create(
                  { body: "through the alias" },
                  { id: "alias" },
                ),
              );
            },
            { accessMode: "read_only" },
          ),
        );
        expectOnLane(
          context,
          { aliasWrite, notes: await ids(() => store.nodes.HzNote.find()) },
          { aliasWrite: "rejected", notes: [] },
          [
            {
              label: "hazard 1",
              on: { driver: ["better-sqlite3", "libsql"] },
              today: { aliasWrite: "fulfilled", notes: ["alias"] },
            },
          ],
        );
      });
    });

    describe("a call that outlives its callback", () => {
      it("commits all of a create still running when its callback returns, counted", async () => {
        const graph = buildGraph();
        const nodesWritten = createGate();
        const callbackReturned = createGate();
        const gated = gatedBackend(context.getBackend(), {
          after: {
            insertNodesBatchReturning: async () => {
              nodesWritten.open();
              await callbackReturned.opened;
            },
          },
        });
        const [store] = await createStoreWithSchema(graph, gated.backend);
        let late: Promise<Status> = Promise.resolve("rejected");
        let transaction: TransactionSettlement | undefined;
        const unhandled = await unhandledRejectionsDuring(async () => {
          transaction = await settlementOf(
            store.transactionWithReceipt(
              openingOnReturn(callbackReturned, async (tx) => {
                late = statusOf(
                  tx.nodes.HzItem.bulkCreate([
                    { props: { label: "n1" }, id: "n1" },
                    { props: { label: "n2" }, id: "n2" },
                  ]),
                );
                await nodesWritten.opened;
              }),
            ),
          );
          await late;
        });
        // The transaction waits for the create before it commits
        // (`settleTransactionCallback`): all of it lands, counted.
        expect({
          transaction,
          late: await late,
          items: await ids(() => store.nodes.HzItem.find()),
          n1Free: await labelIsFree(store, "n1"),
          unhandled,
        }).toEqual({
          transaction: { status: "fulfilled", receiptTotal: 2 },
          late: "fulfilled",
          items: ["n1", "n2"],
          n1Free: false,
          unhandled: [],
        });
      });

      it("rolls back a create orphaned by a Promise.all whose sibling rejected, after it completed", async () => {
        const graph = buildGraph();
        const nodesWritten = createGate();
        const callbackReturned = createGate();
        const gated = gatedBackend(context.getBackend(), {
          after: {
            insertNodesBatchReturning: async () => {
              nodesWritten.open();
              await callbackReturned.opened;
              // A macrotask later: a ROLLBACK that did not wait for the
              // create has been issued by then.
              await new Promise((resolve) => setTimeout(resolve, 0));
            },
          },
        });
        const [store] = await createStoreWithSchema(graph, gated.backend);
        let late: Promise<Status> = Promise.resolve("rejected");
        let transaction: Status | undefined;
        const unhandled = await unhandledRejectionsDuring(async () => {
          transaction = await statusOf(
            store.transaction(
              openingOnReturn(callbackReturned, async (tx) => {
                const work = tx.nodes.HzItem.bulkCreate([
                  { props: { label: "n1" }, id: "n1" },
                  { props: { label: "n2" }, id: "n2" },
                ]);
                late = statusOf(work);
                await Promise.all([
                  work,
                  nodesWritten.opened.then(() => {
                    throw new Error("a sibling rejects");
                  }),
                ]);
              }),
            ),
          );
          await late;
        });
        // The orphaned create is waited for before the ROLLBACK the
        // rejection causes: it completes inside the transaction, so its own
        // promise fulfils, and its rows roll back with the transaction.
        expect({
          transaction,
          late: await late,
          items: await ids(() => store.nodes.HzItem.find()),
          n1Free: await labelIsFree(store, "n1"),
          unhandled,
        }).toEqual({
          transaction: "rejected",
          late: "fulfilled",
          items: [],
          n1Free: true,
          unhandled: [],
        });
      });

      it("commits all of a bulkHardDelete still inside its savepoint when its callback returns, counted", async () => {
        const graph = buildGraph();
        const rowsDeleted = createGate();
        const callbackReturned = createGate();
        const gated = gatedBackend(context.getBackend(), {
          after: {
            hardDeleteNodesBatch: async () => {
              rowsDeleted.open();
              await callbackReturned.opened;
            },
          },
        });
        const [store] = await createStoreWithSchema(graph, gated.backend);
        await store.nodes.HzItem.bulkCreate([
          { props: { label: "s1" }, id: "s1" },
          { props: { label: "s2" }, id: "s2" },
          { props: { label: "s3" }, id: "s3" },
        ]);
        let late: Promise<Status> = Promise.resolve("rejected");
        let transaction: TransactionSettlement | undefined;
        const unhandled = await unhandledRejectionsDuring(async () => {
          transaction = await settlementOf(
            store.transactionWithReceipt(
              openingOnReturn(callbackReturned, async (tx) => {
                late = statusOf(
                  tx.nodes.HzItem.bulkHardDelete([
                    asNodeId("s1"),
                    asNodeId("s2"),
                  ]),
                );
                await rowsDeleted.opened;
              }),
            ),
          );
          await late;
        });
        // The transaction waits for the delete, its savepoint release
        // included, before it commits: all of it lands, counted.
        expect({
          transaction,
          late: await late,
          items: await ids(() => store.nodes.HzItem.find()),
          claims: await liveClaims(context.getBackend(), graph.id, [
            "s1",
            "s2",
          ]),
          unhandled,
        }).toEqual({
          transaction: { status: "fulfilled", receiptTotal: 2 },
          late: "fulfilled",
          items: ["s3"],
          claims: { s1: 0, s2: 0 },
          unhandled: [],
        });
      });

      it("waits for a bulkHardDelete still running when the callback returns from a caught fan-out rejection", async () => {
        // The callback runs the delete beside work of its own (no TypeGraph
        // call, so nothing refuses the fan-out), catches the first rejection
        // and returns while the delete holds its savepoint. The transaction
        // waits for the delete, which never settles first, so the delete
        // resumes after a bound, and its next statement fails: its unit rolls
        // back, and the transaction, whose callback reported success, rolls
        // back and rejects with that failure as the cause.
        const graph = buildGraph();
        const rowsDeleted = createGate();
        const transactionSettled = createGate();
        const resumedFailure = new Error(
          "the resumed delete's statement fails",
        );
        const gated = gatedBackend(context.getBackend(), {
          after: {
            hardDeleteNodesBatch: async () => {
              rowsDeleted.open();
              await settledOrAfter(transactionSettled, 2000);
              throw resumedFailure;
            },
          },
        });
        const [store] = await createStoreWithSchema(graph, gated.backend);
        await store.nodes.HzItem.bulkCreate([
          { props: { label: "s1" }, id: "s1" },
          { props: { label: "s2" }, id: "s2" },
          { props: { label: "s3" }, id: "s3" },
        ]);
        let late: Promise<Status> = Promise.resolve("fulfilled");
        let transaction: TransactionSettlement | undefined;
        const unhandled = await unhandledRejectionsDuring(async () => {
          transaction = await settlementOf(
            store.transactionWithReceipt(async (tx) => {
              const deleting = tx.nodes.HzItem.bulkHardDelete([
                asNodeId("s1"),
                asNodeId("s2"),
              ]);
              late = statusOf(deleting);
              try {
                await Promise.all([
                  deleting,
                  rowsDeleted.opened.then(() => {
                    throw new Error("a sibling rejects");
                  }),
                ]);
              } catch {
                // Caught: the callback returns normally.
              }
            }),
          ).finally(() => {
            transactionSettled.open();
          });
          await late;
        });
        expect({
          transaction,
          late: await late,
          items: await ids(() => store.nodes.HzItem.find()),
          claims: await liveClaims(context.getBackend(), graph.id, [
            "s1",
            "s2",
          ]),
          unhandled,
        }).toEqual({
          transaction: { status: "rejected" },
          late: "rejected",
          items: ["s1", "s2", "s3"],
          claims: { s1: 1, s2: 1 },
          unhandled: [],
        });
      });

      it("never lands in the next transaction on the connection", async () => {
        const graph = buildGraph();
        const firstReturned = createGate();
        const secondSubmitted = createGate();
        let armed = true;
        const gated = gatedBackend(context.getBackend(), {
          after: {
            lockSchemaVersionForWrite: async () => {
              if (!armed) return;
              armed = false;
              await secondSubmitted.opened;
            },
          },
        });
        const [store] = await createStoreWithSchema(graph, gated.backend);
        let late: Promise<Status> = Promise.resolve("rejected");
        const first = statusOf(
          store.transaction(
            openingOnReturn(firstReturned, (tx) => {
              late = statusOf(
                tx.nodes.HzItem.bulkCreate([
                  { props: { label: "n1" }, id: "n1" },
                  { props: { label: "n2" }, id: "n2" },
                ]),
              );
              return Promise.resolve();
            }),
          ),
        );
        // The second transaction is asked for as soon as the first callback
        // returns, whether or not the first transaction has settled; the late
        // call resumes only once it has been asked for.
        await firstReturned.opened;
        const abort = new Error("the second transaction rolls back");
        let seenInSecond: readonly string[] | undefined;
        const second = store.transaction(async (tx) => {
          await late;
          seenInSecond = await ids(() => tx.nodes.HzItem.find());
          throw abort;
        });
        secondSubmitted.open();
        await expect(second).rejects.toBe(abort);
        // Where the late call's rows landed: seen by the second transaction
        // and gone after its rollback means they were written inside it.
        expectOnLane(
          context,
          acceptedOr(
            {
              first: await first,
              late: await late,
              seenInSecond,
              items: await ids(() => store.nodes.HzItem.find()),
            },
            [
              {
                first: "fulfilled",
                late: "rejected",
                seenInSecond: [],
                items: [],
              },
              {
                first: "fulfilled",
                late: "fulfilled",
                seenInSecond: ["n1", "n2"],
                items: ["n1", "n2"],
              },
              {
                first: "rejected",
                late: "rejected",
                seenInSecond: [],
                items: [],
              },
            ],
          ),
          ACCEPTED,
        );
      });
    });

    // The one rule of a transaction's end (`settleTransactionCallback`):
    // once its callback settles, the transaction admits no new call, waits
    // for every call already admitted, then commits or rolls back.
    describe("a transaction waits for its admitted calls before it ends", () => {
      it("commits a call still running when its callback returns, with its history, and counts it", async () => {
        const graph = buildGraph();
        const nodesWritten = createGate();
        const callbackReturned = createGate();
        const gated = gatedBackend(context.getBackend(), {
          after: {
            insertNodesBatchReturning: async () => {
              nodesWritten.open();
              await callbackReturned.opened;
            },
          },
        });
        const [store] = await createStoreWithSchema(graph, gated.backend, {
          history: true,
        });
        let late: Promise<Status> = Promise.resolve("rejected");
        let recorded = false;
        const transaction = await store
          .transactionWithReceipt(
            openingOnReturn(callbackReturned, async (tx) => {
              late = statusOf(
                tx.nodes.HzItem.bulkCreate([
                  { props: { label: "n1" }, id: "n1" },
                  { props: { label: "n2" }, id: "n2" },
                ]),
              );
              await nodesWritten.opened;
            }),
          )
          .then(({ receipt }) => {
            recorded = receipt.recorded !== undefined;
            return receipt.writes.total;
          });
        expect({
          transaction,
          recorded,
          late: await late,
          items: await ids(() => store.nodes.HzItem.find()),
          history: await ids(() =>
            store.asOf(new Date().toISOString()).nodes.HzItem.find(),
          ),
        }).toEqual({
          transaction: 2,
          recorded: true,
          late: "fulfilled",
          items: ["n1", "n2"],
          history: ["n1", "n2"],
        });
      });

      it("rolls back a bulkHardDelete held past a caught overlap refusal of its sibling, and rejects", async () => {
        // The first rejection the callback catches is TypeGraph's own:
        // the create starts while the delete's unit is open.
        const graph = buildGraph();
        const rowsDeleted = createGate();
        const transactionSettled = createGate();
        const resumedFailure = new Error(
          "the resumed delete's statement fails",
        );
        const gated = gatedBackend(context.getBackend(), {
          after: {
            hardDeleteNodesBatch: async () => {
              rowsDeleted.open();
              await settledOrAfter(transactionSettled, 2000);
              throw resumedFailure;
            },
          },
        });
        const [store] = await createStoreWithSchema(graph, gated.backend);
        await store.nodes.HzItem.bulkCreate([
          { props: { label: "s1" }, id: "s1" },
          { props: { label: "s2" }, id: "s2" },
          { props: { label: "s3" }, id: "s3" },
        ]);
        let late: Promise<Status> = Promise.resolve("fulfilled");
        let sibling: Refusal = "never started";
        const transaction = await refusalOf(
          store
            .transactionWithReceipt(async (tx) => {
              const deleting = tx.nodes.HzItem.bulkHardDelete([
                asNodeId("s1"),
                asNodeId("s2"),
              ]);
              late = statusOf(deleting);
              try {
                await Promise.all([
                  deleting,
                  rowsDeleted.opened.then(async () => {
                    const creating = tx.nodes.HzItem.create(
                      { label: "c1" },
                      { id: "c1" },
                    );
                    sibling = await refusalOf(creating);
                    return creating;
                  }),
                ]);
              } catch {
                // Caught: the callback returns normally.
              }
            })
            .finally(() => {
              transactionSettled.open();
            }),
        );
        expect({
          transaction:
            typeof transaction === "object" && "error" in transaction ?
              transaction.error
            : transaction,
          sibling,
          late: await late,
          items: await ids(() => store.nodes.HzItem.find()),
          claims: await liveClaims(context.getBackend(), graph.id, [
            "s1",
            "s2",
          ]),
        }).toEqual({
          transaction: "TransactionDoomedError",
          sibling: SAVEPOINT_OPEN_REFUSAL,
          late: "rejected",
          items: ["s1", "s2", "s3"],
          claims: { s1: 1, s2: 1 },
        });
      });

      it("refuses a call started after the callback settled, while the drain waits, before any statement", async () => {
        const graph = buildGraph();
        const callbackReturned = createGate();
        let kept:
          | Readonly<{
              nodes: Readonly<{
                HzItem: Readonly<{
                  create: (
                    props: { label: string },
                    options: { id: string },
                  ) => Promise<unknown>;
                }>;
              }>;
            }>
          | undefined;
        let duringDrain: Promise<Refusal> = Promise.resolve("never started");
        const gated = gatedBackend(context.getBackend(), {
          after: {
            insertNodesBatchReturning: async () => {
              await callbackReturned.opened;
              // A macrotask after the callback returned: its end has closed
              // call admission and is waiting for this very call.
              await new Promise((resolve) => setTimeout(resolve, 0));
              duringDrain = refusalOf(
                requireDefined(kept).nodes.HzItem.create(
                  { label: "during-drain" },
                  { id: "during-drain" },
                ),
              );
              await duringDrain;
            },
          },
        });
        const [store] = await createStoreWithSchema(graph, gated.backend);
        let late: Promise<Status> = Promise.resolve("rejected");
        const transaction = await statusOf(
          store.transaction(
            openingOnReturn(callbackReturned, (tx) => {
              kept = tx;
              late = statusOf(
                tx.nodes.HzItem.bulkCreate([
                  { props: { label: "n1" }, id: "n1" },
                ]),
              );
              return Promise.resolve();
            }),
          ),
        );
        expect({
          transaction,
          late: await late,
          duringDrain: await duringDrain,
          statements: statementsMentioning(gated.trace, "during-drain"),
          items: await ids(() => store.nodes.HzItem.find()),
        }).toEqual({
          transaction: "fulfilled",
          late: "fulfilled",
          duringDrain: CALL_CLOSED,
          statements: [],
          items: ["n1"],
        });
      });

      it("rolls back and rejects with the failure of a call that fails after its callback returned", async () => {
        const graph = buildGraph();
        const callbackReturned = createGate();
        const lateFailure = new Error("the drained call fails");
        const gated = gatedBackend(context.getBackend(), {
          after: {
            insertNodesBatchReturning: async (args) => {
              if (!JSON.stringify(args).includes("drained-n1")) return;
              await callbackReturned.opened;
              throw lateFailure;
            },
          },
        });
        const [store] = await createStoreWithSchema(graph, gated.backend);
        await store.nodes.HzItem.create({ label: "s1" }, { id: "s1" });
        let late: Promise<Status> = Promise.resolve("fulfilled");
        let failure: unknown;
        await store
          .transaction(
            openingOnReturn(callbackReturned, async (tx) => {
              await tx.nodes.HzItem.create({ label: "c1" }, { id: "c1" });
              late = statusOf(
                tx.nodes.HzItem.bulkCreate([
                  { props: { label: "drained-n1" }, id: "drained-n1" },
                ]),
              );
            }),
          )
          .catch((error: unknown) => {
            failure = error;
          });
        expect({
          failure: typedErrorOf(failure),
          cause: (failure as Readonly<{ cause?: unknown }> | undefined)?.cause,
          late: await late,
          items: await ids(() => store.nodes.HzItem.find()),
        }).toEqual({
          failure: {
            error: "TransactionDoomedError",
            code: "TRANSACTION_DOOMED",
            details: {},
            cause: String(lateFailure),
          },
          cause: lateFailure,
          late: "rejected",
          items: ["s1"],
        });
      });

      it("waits for a history adoption its callback did not await, flush included, before it commits", async () => {
        const graph = buildGraph();
        const backend = context.getBackend();
        const [history] = await createAdapterStoreWithSchema(graph, backend, {
          history: true,
        });
        const written = createGate();
        const resume = createGate();
        let adoption: Promise<Status> = Promise.resolve("rejected");
        const transaction = await statusOf(
          backend.transactionWithNative(async (_target, native) => {
            adoption = statusOf(
              history.withRecordedTransaction(native, async (tx) => {
                await tx.nodes.HzItem.create({ label: "h1" }, { id: "h1" });
                written.open();
                await resume.opened;
              }),
            );
            // Admitted, and its write done; it resumes a macrotask after the
            // callback returned: the transaction's end must still be
            // waiting for it.
            await written.opened;
            setTimeout(() => {
              resume.open();
            }, 0);
          }),
        );
        expect({
          transaction,
          adoption: await adoption,
          items: await ids(() => history.nodes.HzItem.find()),
          history: await ids(() =>
            history.asOf(new Date().toISOString()).nodes.HzItem.find(),
          ),
        }).toEqual({
          transaction: "fulfilled",
          adoption: "fulfilled",
          items: ["h1"],
          history: ["h1"],
        });
      });

      it("starts the next transaction on the connection with admission open, after the previous one drained its late call", async () => {
        const graph = buildGraph();
        const firstReturned = createGate();
        const gated = gatedBackend(context.getBackend(), {
          after: {
            insertNodesBatchReturning: async (args) => {
              if (!JSON.stringify(args).includes("late-n1")) return;
              await firstReturned.opened;
            },
          },
        });
        const [store] = await createStoreWithSchema(graph, gated.backend);
        let late: Promise<Status> = Promise.resolve("rejected");
        await store.transaction(
          openingOnReturn(firstReturned, (tx) => {
            late = statusOf(
              tx.nodes.HzItem.bulkCreate([
                { props: { label: "late-n1" }, id: "late-n1" },
              ]),
            );
            return Promise.resolve();
          }),
        );
        // Asked for the moment the first transaction settled.
        let seenInSecond: readonly string[] = [];
        const second = await refusalOf(
          store.transaction(async (tx) => {
            seenInSecond = await ids(() => tx.nodes.HzItem.find());
            await tx.nodes.HzItem.create({ label: "n2" }, { id: "n2" });
          }),
        );
        expect({
          late: await late,
          second,
          seenInSecond,
          items: await ids(() => store.nodes.HzItem.find()),
        }).toEqual({
          late: "fulfilled",
          second: { fulfilled: true },
          seenInSecond: ["late-n1"],
          items: ["late-n1", "n2"],
        });
      });
    });

    describe("a call re-entered from a hook", () => {
      it("refuses a hook's write that starts inside merge apply's unit, before any statement", async () => {
        let captured: CapturedTransaction | undefined;
        let child: Promise<Refusal> = Promise.resolve("never started");
        const { target, artifact, arm, trace } = await failingMerge(context, {
          onOperationStart: (operation) => {
            if (operation.id !== "m1" || captured === undefined) return;
            child = refusalOf(
              captured.nodes.HzNote.create({ body: "from a hook" }),
            );
          },
        });
        let apply: Status | undefined;
        arm();
        await target.transaction(async (tx) => {
          captured = tx as unknown as CapturedTransaction;
          apply = await statusOf(
            applyMergePlanInTransaction(target, tx, artifact),
          );
          captured = undefined;
          await child;
        });
        expect({
          apply,
          child: await child,
          childStatements: statementsMentioning(trace, "from a hook"),
          notes: await countOf(() => target.nodes.HzNote.find()),
          items: await ids(() => target.nodes.HzItem.find()),
        }).toEqual({
          apply: "rejected",
          child: SAVEPOINT_OPEN_REFUSAL,
          childStatements: [],
          notes: 0,
          items: [],
        });
      });

      it("refuses an adopted merge apply started inside a bulkHardDelete's unit, as itself, though the unit closes while the apply validates", async () => {
        const graph = buildGraph();
        let apply: Promise<unknown> | undefined;
        let captured: Parameters<Parameters<typeof target.transaction>[0]>[0] =
          undefined as never;
        let artifact: Awaited<ReturnType<typeof planMerge>> =
          undefined as never;
        const gated = gatedBackend(context.getBackend(), {
          after: {
            hardDeleteNodesBatch: () => {
              // Started inside the unit, not awaited: the unit rolls back
              // and closes while the apply is still validating its artifact.
              apply = applyMergePlanInTransaction(
                target,
                captured,
                unwrap(artifact),
              ).then(
                () => "fulfilled",
                (error_: unknown) => error_,
              );
              throw new Error("injected failure after the delete");
            },
          },
        });
        const [target] = await createStoreWithSchema(graph, gated.backend, {
          revisionTracking: true,
        });
        await target.nodes.HzItem.create({ label: "s1" }, { id: "s1" });
        const source = unwrap(
          await branch(target, () => context.createIsolatedBackend(), {
            id: asBranchId(`hazards-${graph.id}`),
          }),
        );
        await source.store.nodes.HzItem.create({ label: "m1" }, { id: "m1" });
        artifact = await planMerge(target, [source]);
        const mark = gated.trace.length;
        const unit = await target.transaction(async (tx) => {
          captured = tx;
          const status = await statusOf(
            tx.nodes.HzItem.bulkHardDelete([asNodeId("s1")]),
          );
          // The apply settles inside the callback that started it.
          await apply;
          return status;
        });
        const error = await requireDefined(apply);
        expect({
          unit,
          refusal: typedErrorOf(error),
          isRefusal: error instanceof TransactionCallRefusedError,
          applyStatements: statementsMentioning(
            gated.trace.slice(mark),
            "'m1'",
          ),
          items: await ids(() => target.nodes.HzItem.find()),
        }).toEqual({
          unit: "rejected",
          refusal: SAVEPOINT_OPEN_REFUSAL,
          isRefusal: true,
          applyStatements: [],
          items: ["s1"],
        });
      });

      it("refuses a write an error hook starts inside merge apply's unit, before any statement", async () => {
        let captured: CapturedTransaction | undefined;
        let child: Promise<Refusal> = Promise.resolve("never started");
        const { target, artifact, arm, trace } = await failingMerge(context, {
          onError: () => {
            if (captured === undefined) return;
            const tx = captured;
            captured = undefined;
            child = refusalOf(tx.nodes.HzNote.create({ body: "from onError" }));
          },
        });
        arm();
        const { result, receipt } = await target.transactionWithReceipt(
          async (tx) => {
            captured = tx as unknown as CapturedTransaction;
            const apply = await statusOf(
              applyMergePlanInTransaction(target, tx, artifact),
            );
            return { apply, child: await child };
          },
        );
        expect({
          ...result,
          childStatements: statementsMentioning(trace, "from onError"),
          receiptTotal: receipt.writes.total,
          notes: await countOf(() => target.nodes.HzNote.find()),
        }).toEqual({
          apply: "rejected",
          child: SAVEPOINT_OPEN_REFUSAL,
          childStatements: [],
          receiptTotal: 0,
          notes: 0,
        });
      });

      it("refuses both of two bulkHardDelete units one hook starts beside the running create, before any statement", async () => {
        const graph = buildGraph();
        let captured: CapturedTransaction | undefined;
        const children: Promise<Refusal>[] = [];
        const gated = gatedBackend(context.getBackend(), {});
        const [store] = await createStoreWithSchema(graph, gated.backend, {
          hooks: {
            onOperationStart: (operation: Readonly<{ kind: string }>) => {
              if (operation.kind !== "HzNote" || captured === undefined) return;
              const tx = captured;
              captured = undefined;
              children.push(
                refusalOf(tx.nodes.HzItem.bulkHardDelete([asNodeId("s1")])),
                refusalOf(tx.nodes.HzItem.bulkHardDelete([asNodeId("s2")])),
              );
            },
          },
        });
        await store.nodes.HzItem.bulkCreate([
          { props: { label: "s1" }, id: "s1" },
          { props: { label: "s2" }, id: "s2" },
        ]);
        let mark = 0;
        const { result, receipt } = await store.transactionWithReceipt(
          async (tx) => {
            mark = gated.trace.length;
            captured = tx as unknown as CapturedTransaction;
            const note = await statusOf(
              tx.nodes.HzNote.create({ body: "starts the children" }),
            );
            return { note, children: await Promise.all(children) };
          },
        );
        const inTransaction = gated.trace.slice(mark);
        expect({
          ...result,
          childStatements: [
            ...statementsMentioning(inTransaction, "'s1'"),
            ...statementsMentioning(inTransaction, "'s2'"),
          ],
          receiptTotal: receipt.writes.total,
          items: await ids(() => store.nodes.HzItem.find()),
          claims: await liveClaims(context.getBackend(), graph.id, [
            "s1",
            "s2",
          ]),
          notes: await countOf(() => store.nodes.HzNote.find()),
        }).toEqual({
          note: "fulfilled",
          children: [SIBLINGS_IN_FLIGHT_REFUSAL, SIBLINGS_IN_FLIGHT_REFUSAL],
          childStatements: [],
          receiptTotal: 1,
          items: ["s1", "s2"],
          claims: { s1: 1, s2: 1 },
          notes: 1,
        });
      });

      it("refuses a sibling write that starts inside a failing bulkHardDelete's unit, before any statement", async () => {
        const graph = buildGraph();
        const insideUnit = createGate();
        const siblingStarted = createGate();
        let sibling: Promise<Refusal> = Promise.resolve("never started");
        const gated = gatedBackend(context.getBackend(), {
          after: {
            hardDeleteNodesBatch: async () => {
              insideUnit.open();
              await siblingStarted.opened;
              await sibling;
              throw new Error("injected failure after the delete");
            },
          },
        });
        const [store] = await createStoreWithSchema(graph, gated.backend);
        await store.nodes.HzItem.bulkCreate([
          { props: { label: "s1" }, id: "s1" },
        ]);
        const result = await store.transaction(async (tx) => {
          const unit = statusOf(
            tx.nodes.HzItem.bulkHardDelete([asNodeId("s1")]),
          );
          // Started while the unit's savepoint is open.
          await insideUnit.opened;
          sibling = refusalOf(
            tx.nodes.HzNote.create({ body: "sibling" }, { id: "sibling" }),
          );
          siblingStarted.open();
          return { unit: await unit, sibling: await sibling };
        });
        expect({
          ...result,
          siblingStatements: statementsMentioning(gated.trace, "'sibling'"),
          notes: await ids(() => store.nodes.HzNote.find()),
          items: await ids(() => store.nodes.HzItem.find()),
        }).toEqual({
          unit: "rejected",
          sibling: SAVEPOINT_OPEN_REFUSAL,
          siblingStatements: [],
          notes: [],
          items: ["s1"],
        });
      });

      it("refuses an upsert that starts inside a failing bulkHardDelete's unit before its pre-read", async () => {
        const graph = buildGraph();
        const insideUnit = createGate();
        const siblingStarted = createGate();
        let sibling: Promise<Refusal> = Promise.resolve("never started");
        const gated = gatedBackend(context.getBackend(), {
          after: {
            hardDeleteNodesBatch: async () => {
              insideUnit.open();
              await siblingStarted.opened;
              await sibling;
              throw new Error("injected failure after the delete");
            },
          },
        });
        const [store] = await createStoreWithSchema(graph, gated.backend);
        await store.nodes.HzItem.bulkCreate([
          { props: { label: "s1" }, id: "s1" },
        ]);
        const result = await store.transaction(async (tx) => {
          const unit = statusOf(
            tx.nodes.HzItem.bulkHardDelete([asNodeId("s1")]),
          );
          await insideUnit.opened;
          sibling = refusalOf(
            tx.nodes.HzItem.upsertById("upserted", { label: "upserted" }),
          );
          siblingStarted.open();
          return { unit: await unit, sibling: await sibling };
        });
        expect({
          ...result,
          siblingStatements: statementsMentioning(gated.trace, "'upserted'"),
          items: await ids(() => store.nodes.HzItem.find()),
        }).toEqual({
          unit: "rejected",
          sibling: SAVEPOINT_OPEN_REFUSAL,
          siblingStatements: [],
          items: ["s1"],
        });
      });

      it("refuses a recorded-revision request made inside a bulkHardDelete's unit", async () => {
        const graph = buildGraph();
        let requestInsideUnit: Refusal = "never requested";
        let captured:
          Readonly<{ requestRecordedRevision: () => void }> | undefined;
        const gated = gatedBackend(context.getBackend(), {
          after: {
            hardDeleteNodesBatch: () => {
              requestInsideUnit = typedErrorOrFulfilled(() => {
                requireDefined(captured).requestRecordedRevision();
              });
              throw new Error("injected failure after the delete");
            },
          },
        });
        const [store] = await createStoreWithSchema(graph, gated.backend, {
          history: true,
        });
        await store.nodes.HzItem.bulkCreate([
          { props: { label: "s1" }, id: "s1" },
        ]);
        const unit = await store.transaction(async (tx) => {
          captured = tx;
          return statusOf(tx.nodes.HzItem.bulkHardDelete([asNodeId("s1")]));
        });
        expect({ unit, requestInsideUnit }).toEqual({
          unit: "rejected",
          requestInsideUnit: SAVEPOINT_OPEN_REFUSAL,
        });
      });

      it("refuses a bulkHardDelete beside a running create before any statement, and commits the create with its receipt and recorded version", async () => {
        const graph = buildGraph();
        const backend = context.getBackend();
        const createRunning = createGate();
        const release = createGate();
        let held = false;
        const hold: AfterMember = async (args) => {
          if (held || !inspect(args, { depth: 8 }).includes("'c1'")) return;
          held = true;
          createRunning.open();
          await release.opened;
        };
        const gated = gatedBackend(backend, {
          after: Object.fromEntries(
            GRAPH_BACKEND_PROJECTION_KEYS.map((key) => [key, hold]),
          ),
        });
        const [store] = await createStoreWithSchema(graph, gated.backend, {
          history: true,
        });
        await store.nodes.HzItem.create({ label: "s1" }, { id: "s1" });
        let mark = 0;
        const { result, receipt } = await store.transactionWithReceipt(
          async (tx) => {
            const create = statusOf(
              tx.nodes.HzItem.create({ label: "c1" }, { id: "c1" }),
            );
            await createRunning.opened;
            mark = gated.trace.length;
            const unit = await refusalOf(
              tx.nodes.HzItem.bulkHardDelete([asNodeId("s1")]),
            );
            const unitStatements = statementsMentioning(
              gated.trace.slice(mark),
              "'s1'",
            );
            release.open();
            return { create: await create, unit, unitStatements };
          },
        );
        expect({
          ...result,
          receiptTotal: receipt.writes.total,
          receiptRecorded: receipt.recorded !== undefined,
          items: await ids(() => store.nodes.HzItem.find()),
          recorded: await countRows(backend, "recordedNodes", graph.id),
        }).toEqual({
          create: "fulfilled",
          unit: SIBLINGS_IN_FLIGHT_REFUSAL,
          unitStatements: [],
          receiptTotal: 1,
          receiptRecorded: true,
          items: ["c1", "s1"],
          recorded: 2,
        });
      });
    });

    describe("a sibling unit beside a finishing write", () => {
      // A write is one call from its entry until its promise settles, its
      // receipt counts included: a unit that opens the moment the session
      // admits one, and rolls back, keeps every receipt's count of a row
      // written before it. Nested `measure` scopes record their counts across
      // several promise continuations, so a write that released its call
      // before recording left a unit room to checkpoint between the row and
      // its counts, and the rollback then erased counts of a surviving row.
      it("keeps every receipt's count of a nested-measure create when a unit opens as soon as it may and rolls back", async () => {
        const graph = buildGraph();
        const backend = context.getBackend();
        const statements = savepointStatements(backend);
        const [store] = await createStoreWithSchema(graph, backend);
        // The moment a call is released is the earliest a unit beside it can
        // open: the sibling unit is opened there, synchronously, once the
        // create's call releases the session, before anything else runs.
        const exitCall = operationScope.exitCall;
        let onRelease: (() => void) | undefined;
        const released = vi
          .spyOn(operationScope, "exitCall")
          .mockImplementation((entry) => {
            exitCall(entry);
            onRelease?.();
          });
        try {
          const { result, receipt } = await store.transactionWithReceipt(
            async (tx) => {
              const [operation] = savepointUnitEntry(tx);
              let unit: Promise<string> | undefined;
              let bodyRan = false;
              let createSettled = false;
              let openedBeforeTheCreateSettled = false;
              onRelease = () => {
                if (unit !== undefined || !unitMayOpen(operation)) return;
                openedBeforeTheCreateSettled = !createSettled;
                unit = runRecordedTransactionSavepoint(
                  operation,
                  operation.backend,
                  statements,
                  "hazard_receipt_gap",
                  () => {
                    bodyRan = true;
                    throw new Error("the sibling unit fails");
                  },
                ).then(
                  () => "committed",
                  (error: unknown) =>
                    error instanceof Error ? error.message : String(error),
                );
              };
              const middle = await tx
                .measure((outer) =>
                  outer.measure((inner) =>
                    inner.nodes.HzItem.create({ label: "c1" }, { id: "c1" }),
                  ),
                )
                .finally(() => {
                  createSettled = true;
                });
              onRelease = undefined;
              return {
                openedBeforeTheCreateSettled,
                unit: await (unit ?? Promise.resolve("never opened")),
                bodyRan,
                innerTotal: middle.result.receipt.writes.total,
                outerTotal: middle.receipt.writes.total,
              };
            },
          );
          expect({
            ...result,
            transactionTotal: receipt.writes.total,
            items: await ids(() => store.nodes.HzItem.find()),
          }).toEqual({
            // The unit opened inside the create's own settling, ran its body,
            // and rolled back.
            openedBeforeTheCreateSettled: true,
            unit: "the sibling unit fails",
            bodyRan: true,
            innerTotal: 1,
            outerTotal: 1,
            transactionTotal: 1,
            items: ["c1"],
          });
        } finally {
          released.mockRestore();
        }
      });
    });

    describe("a heterogeneous upsert batch in a measure scope", () => {
      // A write a measure scope offers counts into that scope's receipt and
      // every receipt enclosing it, `tx.writeNodeUpsertBatch` as much as a
      // collection write.
      it("counts its rows in every nested scope's receipt and the transaction's", async () => {
        const graph = buildGraph();
        const [store] = await createStoreWithSchema(
          graph,
          context.getBackend(),
          {
            history: true,
          },
        );
        const outcome = await statusOrValue(
          store.transactionWithReceipt(async (tx) => {
            const middle = await tx.measure((outer) =>
              outer.measure((inner) =>
                inner.writeNodeUpsertBatch([
                  {
                    kind: "HzNote",
                    id: asNodeId<typeof HzNote>("n1"),
                    props: { body: "n1" },
                  },
                  {
                    kind: "HzNote",
                    id: asNodeId<typeof HzNote>("n2"),
                    props: { body: "n2" },
                  },
                ]),
              ),
            );
            return {
              written: middle.result.result.length,
              innerTotal: middle.result.receipt.writes.total,
              outerTotal: middle.receipt.writes.total,
            };
          }),
        );
        expect(outcome).toEqual(
          POSTGRES_DRIVERS.has(context.driver) ?
            {
              fulfilled: {
                result: { written: 2, innerTotal: 2, outerTotal: 2 },
                transactionTotal: 2,
              },
            }
            // The batch is one PostgreSQL statement program; SQLite refuses it.
          : {
              rejected: {
                error: "UnsupportedBackendCapabilityError",
                code: "UNSUPPORTED_BACKEND_CAPABILITY",
                details: {
                  capability: "exact-session heterogeneous node upsert program",
                },
              },
            },
        );
      });
    });

    describe("two bindings of one native transaction", () => {
      it("refuses a history binding's write inside a plain binding's unit before any statement, and records nothing for it", async () => {
        await withTracedRoot(context, async (connection, backend) => {
          const graph = buildGraph();
          const [plain] = await createAdapterStoreWithSchema(graph, backend);
          const [history] = await createAdapterStoreWithSchema(graph, backend, {
            history: true,
          });
          const statements = savepointStatements(backend);
          let write: Refusal = "never started";
          const outcome = await backend.transactionWithNative(
            (_target, native) =>
              history.withRecordedTransaction(native, async (tx) =>
                statusOf(
                  runRecordedTransactionSavepoint(
                    ...savepointUnitEntry(plain.withTransaction(native)),
                    statements,
                    "hazard_plain_unit",
                    async () => {
                      write = await refusalOf(
                        tx.nodes.HzItem.create(
                          { label: "hz-history-write" },
                          { id: "hz-history-write" },
                        ),
                      );
                      throw new Error("the plain binding's unit fails");
                    },
                  ),
                ),
              ),
          );
          expect({
            unit: outcome.result,
            write,
            writeStatements: tracedStatementsMentioning(
              connection.statements(),
              "hz-history-write",
            ),
            receiptTotal: outcome.receipt.writes.total,
            receiptRecorded: outcome.receipt.recorded !== undefined,
            live: await countRows(backend, "nodes", graph.id),
            recorded: await countRows(backend, "recordedNodes", graph.id),
          }).toEqual({
            unit: "rejected",
            write: SAVEPOINT_OPEN_REFUSAL,
            writeStatements: [],
            receiptTotal: 0,
            receiptRecorded: false,
            live: 0,
            recorded: 0,
          });
        });
      });

      it("refuses a plain binding's write inside a history binding's unit before any statement", async () => {
        await withTracedRoot(context, async (connection, backend) => {
          const graph = buildGraph();
          const [plain] = await createAdapterStoreWithSchema(graph, backend);
          const [history] = await createAdapterStoreWithSchema(graph, backend, {
            history: true,
          });
          const statements = savepointStatements(backend);
          let write: Refusal = "never started";
          await backend.transactionWithNative((_target, native) => {
            const plainTx = plain.withTransaction(native);
            return history.withRecordedTransaction(native, (tx) =>
              statusOf(
                runRecordedTransactionSavepoint(
                  ...savepointUnitEntry(tx),
                  statements,
                  "hazard_history_unit",
                  async () => {
                    write = await refusalOf(
                      plainTx.nodes.HzItem.create(
                        { label: "hz-plain-write" },
                        { id: "hz-plain-write" },
                      ),
                    );
                    throw new Error("the history binding's unit fails");
                  },
                ),
              ),
            );
          });
          expect({
            write,
            writeStatements: tracedStatementsMentioning(
              connection.statements(),
              "hz-plain-write",
            ),
            items: await ids(() => plain.nodes.HzItem.find()),
          }).toEqual({
            write: SAVEPOINT_OPEN_REFUSAL,
            writeStatements: [],
            items: [],
          });
        });
      });

      it("control: commits a plain binding's write made once a history binding's unit has closed", async () => {
        await withTracedRoot(context, async (_connection, backend) => {
          const graph = buildGraph();
          const [plain] = await createAdapterStoreWithSchema(graph, backend);
          const [history] = await createAdapterStoreWithSchema(graph, backend, {
            history: true,
          });
          const statements = savepointStatements(backend);
          let unit: Status | undefined;
          let write: Status | undefined;
          await backend.transactionWithNative((_target, native) => {
            const plainTx = plain.withTransaction(native);
            return history.withRecordedTransaction(native, async (tx) => {
              unit = await statusOf(
                runRecordedTransactionSavepoint(
                  ...savepointUnitEntry(tx),
                  statements,
                  "hazard_history_unit",
                  () => Promise.reject(new Error("the unit fails")),
                ),
              );
              write = await statusOf(
                plainTx.nodes.HzItem.create(
                  { label: "after" },
                  { id: "after" },
                ),
              );
            });
          });
          expect({
            unit,
            write,
            items: await ids(() => plain.nodes.HzItem.find()),
          }).toEqual({
            unit: "rejected",
            write: "fulfilled",
            items: ["after"],
          });
        });
      });

      it("refuses a unit on a history binding while a plain binding's write is running, before its savepoint", async () => {
        await withTracedRoot(context, async (connection, backend) => {
          const graph = buildGraph();
          let startUnit: (() => void) | undefined;
          const [plain] = await createAdapterStoreWithSchema(graph, backend, {
            hooks: {
              // Runs synchronously inside the plain binding's create, after
              // its call was admitted and before its first write.
              onOperationStart: () => {
                const start = startUnit;
                startUnit = undefined;
                start?.();
              },
            },
          });
          const [history] = await createAdapterStoreWithSchema(graph, backend, {
            history: true,
          });
          const statements = savepointStatements(backend);
          let unit: Promise<Refusal> = Promise.resolve("never started");
          let write: Status | undefined;
          await backend.transactionWithNative((_target, native) => {
            const plainTx = plain.withTransaction(native);
            return history.withRecordedTransaction(native, async (tx) => {
              startUnit = () => {
                unit = refusalOf(
                  runRecordedTransactionSavepoint(
                    ...savepointUnitEntry(tx),
                    statements,
                    "hazard_sibling_unit",
                    () => Promise.resolve({ action: "release", value: 0 }),
                  ),
                );
              };
              write = await statusOf(
                plainTx.nodes.HzItem.create(
                  { label: "running" },
                  { id: "running" },
                ),
              );
              await unit;
            });
          });
          expect({
            unit: await unit,
            unitStatements: tracedStatementsMentioning(
              connection.statements(),
              "hazard_sibling_unit",
            ),
            write,
            items: await ids(() => plain.nodes.HzItem.find()),
          }).toEqual({
            unit: SIBLINGS_IN_FLIGHT_REFUSAL,
            unitStatements: [],
            write: "fulfilled",
            items: ["running"],
          });
        });
      });

      it("refuses a plain binding's read inside a history binding's unit before any statement", async () => {
        await withTracedRoot(context, async (connection, backend) => {
          const graph = buildGraph();
          const [plain] = await createAdapterStoreWithSchema(graph, backend);
          const [history] = await createAdapterStoreWithSchema(graph, backend, {
            history: true,
          });
          await plain.nodes.HzItem.create({ label: "seed" }, { id: "seed" });
          const statements = savepointStatements(backend);
          let reads: readonly Refusal[] = [];
          let readStatements: readonly string[] = ["never observed"];
          await backend.transactionWithNative((_target, native) => {
            const plainTx = plain.withTransaction(native);
            return history.withRecordedTransaction(native, (tx) =>
              statusOf(
                runRecordedTransactionSavepoint(
                  ...savepointUnitEntry(tx),
                  statements,
                  "hazard_history_unit",
                  async () => {
                    const mark = connection.statements().length;
                    reads = [
                      await refusalOf(plainTx.nodes.HzItem.find()),
                      await refusalOf(
                        plainTx.nodes.HzItem.getById(asNodeId("seed")),
                      ),
                      await refusalOf(
                        plainTx
                          .query()
                          .from("HzItem", "item")
                          .select((select) => select.item.id)
                          .execute(),
                      ),
                    ];
                    readStatements = connection
                      .statements()
                      .slice(mark)
                      .map((statement) => statement.text);
                    throw new Error("the history binding's unit fails");
                  },
                ),
              ),
            );
          });
          expect({ reads, readStatements }).toEqual({
            reads: [
              SAVEPOINT_OPEN_REFUSAL,
              SAVEPOINT_OPEN_REFUSAL,
              SAVEPOINT_OPEN_REFUSAL,
            ],
            readStatements: [],
          });
        });
      });

      it("refuses a unit on a history binding while a plain binding's read is running, and the read still answers", async () => {
        await withTracedRoot(context, async (connection, root) => {
          const graph = buildGraph();
          let startUnit: (() => void) | undefined;
          // The plain binding's query, held in flight at its statement: a
          // compiled query (`execute`), or a prepared one (`executeRaw`,
          // better-sqlite3).
          const atReadStatement = () => {
            const start = startUnit;
            startUnit = undefined;
            start?.();
          };
          const gated = gatedBackend(root, {
            adoptions: true,
            after: { execute: atReadStatement, executeRaw: atReadStatement },
          });
          const [plain] = await createAdapterStoreWithSchema(
            graph,
            gated.backend as AdapterBackend<unknown>,
          );
          const [history] = await createAdapterStoreWithSchema(graph, root, {
            history: true,
          });
          await plain.nodes.HzItem.create({ label: "seed" }, { id: "seed" });
          const statements = savepointStatements(root);
          let unit: Promise<Refusal> = Promise.resolve("never started");
          let read: readonly string[] | Refusal = "never started";
          await root.transactionWithNative((_target, native) => {
            const plainTx = plain.withTransaction(native);
            return history.withRecordedTransaction(native, async (tx) => {
              startUnit = () => {
                unit = refusalOf(
                  runRecordedTransactionSavepoint(
                    ...savepointUnitEntry(tx),
                    statements,
                    "hazard_beside_read",
                    () => Promise.resolve({ action: "release", value: 0 }),
                  ),
                );
              };
              read = await plainTx
                .query()
                .from("HzItem", "item")
                .select((select) => select.item.id)
                .execute()
                .then(
                  (rows) => rows.map(String),
                  (error: unknown) => typedErrorOf(error),
                );
              await unit;
            });
          });
          expect({
            unit: await unit,
            unitStatements: tracedStatementsMentioning(
              connection.statements(),
              "hazard_beside_read",
            ),
            read,
          }).toEqual({
            unit: SIBLINGS_IN_FLIGHT_REFUSAL,
            unitStatements: [],
            read: ["seed"],
          });
        });
      });

      /**
       * A backend built over the caller's own transaction handle: every
       * transaction it opens for a call is a savepoint on that handle. On
       * SQLite only Drizzle-framed transactions take one (libSQL's
       * transaction handle); a raw-BEGIN profile cannot open a transaction
       * over a caller's at all.
       */
      function backendOverCallerTransaction(
        native: unknown,
      ): AdapterBackend<unknown> {
        return callerTransactionBackendOn(context.driver, native);
      }

      /** Runs one statement of the caller's own on its transaction handle. */
      async function callerStatement(
        native: unknown,
        text: string,
      ): Promise<void> {
        const handle = native as Readonly<{
          execute?: (query: unknown) => Promise<unknown>;
          run?: (query: unknown) => Promise<unknown>;
        }>;
        const query = drizzleSql.raw(text);
        await (handle.execute === undefined ?
          requireDefined(handle.run).call(handle, query)
        : handle.execute(query));
      }

      /**
       * `backend`, with every member call of it and of the transactions it
       * opens appended to `trace` once the call has RESOLVED: the work a call
       * completed, so a refused call leaves no entry.
       */
      function completedCallsOf(backend: AdapterBackend<unknown>): Readonly<{
        backend: AdapterBackend<unknown>;
        trace: TracedCall[];
      }> {
        const trace: TracedCall[] = [];
        function traced<TBackend extends object>(
          target: TBackend,
          extra: Readonly<Record<string, unknown>> = {},
        ): TBackend {
          const overrides: Record<string, unknown> = { ...extra };
          for (const key of GRAPH_BACKEND_PROJECTION_KEYS) {
            const member: unknown = (target as Record<string, unknown>)[key];
            if (typeof member !== "function" || key in overrides) continue;
            overrides[key] = async (...args: unknown[]) => {
              const result: unknown = await (
                member as (...memberArguments: unknown[]) => Promise<unknown>
              ).apply(target, args);
              trace.push({
                member: key,
                rendered: inspect(args, {
                  depth: 8,
                  maxStringLength: Infinity,
                }),
              });
              return result;
            };
          }
          return deriveBackend(target as never, overrides as never);
        }
        return {
          trace,
          backend: traced(backend, {
            transaction: (
              callback: (tx: TransactionBackend) => Promise<unknown>,
              options?: Parameters<GraphBackend["transaction"]>[1],
            ) => backend.transaction((raw) => callback(traced(raw)), options),
          }),
        };
      }

      type CallerTransactionStore = Readonly<{
        nodes: Readonly<{
          HzItem: Readonly<{
            create: (
              props: { label: string },
              options?: { id: string },
            ) => Promise<unknown>;
            find: () => Promise<readonly unknown[]>;
          }>;
        }>;
        transaction: (
          fn: (tx: CallerTransactionStore) => Promise<unknown>,
        ) => Promise<unknown>;
      }>;

      /**
       * Runs `run` with a Store over a backend built on a caller's open
       * transaction, and returns the ids committed with it and the calls the
       * Store completed.
       */
      async function withCallerTransactionStore(
        run: (store: CallerTransactionStore, native: unknown) => Promise<void>,
      ): Promise<
        Readonly<{ items: readonly string[]; trace: readonly TracedCall[] }>
      > {
        const graph = buildGraph();
        const backend = context.getBackend();
        const [setup] = await createAdapterStoreWithSchema(graph, backend);
        await setup.nodes.HzItem.create({ label: "taken" }, { id: "taken" });
        let trace: readonly TracedCall[] = [];
        await backend.transactionWithNative(async (_target, native) => {
          const completed = completedCallsOf(
            backendOverCallerTransaction(native),
          );
          const [store] = await createAdapterStoreWithSchema(
            graph,
            completed.backend,
          );
          // Traced only from here: the schema load above is setup.
          completed.trace.length = 0;
          await run(store as unknown as CallerTransactionStore, native);
          trace = completed.trace;
        });
        return { items: await ids(() => setup.nodes.HzItem.find()), trace };
      }

      // Each call that writes opens a savepoint on the caller's transaction,
      // in a transaction session of its own: a call started while another
      // call's savepoint is open would run inside it and be rolled back with
      // it, so it is refused before any statement (`savepoint-open`).
      describe.runIf(CALLER_TRANSACTION_DRIVERS.includes(context.driver))(
        "a Store over a backend built on a caller's transaction",
        () => {
          // A backend built over the caller's transaction handle exposes a
          // `transaction` member, so `executeOn` takes it for a pooled root and
          // no Store session counts its read. The read is still a member of
          // that backend, admitted by the start predicate every binding of the
          // native transaction shares (`nativeTransactionStartRefusal`), so it
          // is refused inside another binding's unit before any statement.
          it.runIf(POSTGRES_DRIVERS.has(context.driver))(
            "refuses executeOn(createPostgresBackend(tx)) inside another binding's unit",
            async () => {
              const graph = buildGraph();
              const backend = context.getBackend();
              const [plain] = await createAdapterStoreWithSchema(
                graph,
                backend,
              );
              await plain.nodes.HzItem.create(
                { label: "seed" },
                { id: "seed" },
              );
              const statements = savepointStatements(backend);
              const readDone = createGate();
              let read: unknown = "never ran";
              await statusOf(
                backend.transactionWithNative(async (_target, native) => {
                  const plainTx = plain.withTransaction(native);
                  await statusOf(
                    runRecordedTransactionSavepoint(
                      ...savepointUnitEntry(plainTx),
                      statements,
                      "hazard_executeon_handle_backend",
                      async () => {
                        read = await plain
                          .query()
                          .from("HzItem", "item")
                          .select((select) => select.item.id)
                          .executeOn(createPostgresBackend(native as never))
                          .then(
                            (rows) => rows.map(String),
                            (error: unknown) => typedErrorOf(error),
                          );
                        readDone.open();
                        return { action: "release", value: 0 };
                      },
                    ),
                  );
                  await readDone.opened;
                  throw new Error("the caller rolls back");
                }),
              );
              expect({ read }).toEqual({ read: SAVEPOINT_OPEN_REFUSAL });
            },
          );

          it("refuses the later of two overlapping creates before any statement, and commits the earlier", async () => {
            let creates: readonly Refusal[] = [];
            const { items, trace } = await withCallerTransactionStore(
              async (store) => {
                creates = await Promise.all([
                  refusalOf(
                    store.nodes.HzItem.create({ label: "a" }, { id: "a" }),
                  ),
                  refusalOf(
                    store.nodes.HzItem.create({ label: "b" }, { id: "b" }),
                  ),
                ]);
              },
            );
            expect({
              creates,
              items,
              laterStatements: statementsMentioning(trace, "'b'"),
            }).toEqual({
              creates: [{ fulfilled: true }, SAVEPOINT_OPEN_REFUSAL],
              items: ["a", "taken"],
              laterStatements: [],
            });
          });

          it("refuses a create beside an overlapping create that fails, before any statement, and keeps neither", async () => {
            let creates: readonly Refusal[] = [];
            const { items, trace } = await withCallerTransactionStore(
              async (store) => {
                creates = await Promise.all([
                  refusalOf(
                    store.nodes.HzItem.create({ label: "taken" }, { id: "d" }),
                  ),
                  refusalOf(
                    store.nodes.HzItem.create({ label: "c" }, { id: "c" }),
                  ),
                ]);
              },
            );
            expect({
              failed: (creates[0] as TypedError | undefined)?.code,
              refused: creates[1],
              items,
              refusedStatements: statementsMentioning(trace, "'c'"),
            }).toEqual({
              failed: "UNIQUENESS_VIOLATION",
              refused: SAVEPOINT_OPEN_REFUSAL,
              items: ["taken"],
              refusedStatements: [],
            });
          });

          it("commits a create that succeeded and refuses an overlapping create beside it", async () => {
            let creates: readonly Refusal[] = [];
            const { items, trace } = await withCallerTransactionStore(
              async (store) => {
                creates = await Promise.all([
                  refusalOf(
                    store.nodes.HzItem.create({ label: "c" }, { id: "c" }),
                  ),
                  refusalOf(
                    store.nodes.HzItem.create({ label: "taken" }, { id: "d" }),
                  ),
                ]);
              },
            );
            expect({
              creates,
              items,
              refusedStatements: statementsMentioning(trace, "'d'"),
            }).toEqual({
              creates: [{ fulfilled: true }, SAVEPOINT_OPEN_REFUSAL],
              items: ["c", "taken"],
              refusedStatements: [],
            });
          });

          it("refuses a create that starts while a nested store.transaction() is open, before any statement", async () => {
            let outcomes: readonly Refusal[] = [];
            const { items, trace } = await withCallerTransactionStore(
              async (store) => {
                const innerWritten = createGate();
                const siblingStarted = createGate();
                let sibling: Promise<Refusal> =
                  Promise.resolve("never started");
                const nested = refusalOf(
                  store.transaction(async (tx) => {
                    await tx.nodes.HzItem.create({ label: "e" }, { id: "e" });
                    innerWritten.open();
                    await siblingStarted.opened;
                    await sibling;
                    throw new Error("the nested transaction fails");
                  }),
                );
                await innerWritten.opened;
                sibling = refusalOf(
                  store.nodes.HzItem.create({ label: "f" }, { id: "f" }),
                );
                siblingStarted.open();
                outcomes = await Promise.all([nested, sibling]);
              },
            );
            expect({
              outcomes,
              items,
              siblingStatements: statementsMentioning(trace, "'f'"),
            }).toEqual({
              outcomes: [
                "Error: the nested transaction fails",
                SAVEPOINT_OPEN_REFUSAL,
              ],
              items: ["taken"],
              siblingStatements: [],
            });
          });

          it("refuses a read that starts while a nested store.transaction() is open, before any statement", async () => {
            let read: Refusal = "never read";
            const { items, trace } = await withCallerTransactionStore(
              async (store) => {
                await store.transaction(async (tx) => {
                  await tx.nodes.HzItem.create({ label: "r" }, { id: "r" });
                  read = await refusalOf(store.nodes.HzItem.find());
                });
              },
            );
            expect({
              read,
              items,
              reads: trace
                .map((call) => call.member)
                .filter((member) => member.startsWith("find")),
            }).toEqual({
              read: SAVEPOINT_OPEN_REFUSAL,
              items: ["r", "taken"],
              reads: [],
            });
          });

          it("runs calls awaited in sequence, each in a savepoint of its own", async () => {
            let found = 0;
            const { items } = await withCallerTransactionStore(
              async (store) => {
                await store.nodes.HzItem.create({ label: "g" }, { id: "g" });
                await store.transaction(async (tx) => {
                  await tx.nodes.HzItem.create({ label: "h" }, { id: "h" });
                });
                const rows = await store.nodes.HzItem.find();
                found = rows.length;
                await store.nodes.HzItem.create({ label: "i" }, { id: "i" });
              },
            );
            expect({ found, items }).toEqual({
              found: 3,
              items: ["g", "h", "i", "taken"],
            });
          });

          // The caller's own statements on its transaction are not TypeGraph
          // calls and are never refused. One issued while a call's savepoint
          // is open runs inside that savepoint, and the call's rollback takes
          // it with it.
          it("keeps a statement the caller runs on its transaction while a call's savepoint is open", async () => {
            let callerRows = -1;
            await withCallerTransactionStore(async (store, native) => {
              await callerStatement(
                native,
                "CREATE TEMP TABLE hz_caller_rows (id TEXT)",
              );
              const failed = await statusOf(
                store.transaction(async (tx) => {
                  await tx.nodes.HzItem.create({ label: "u" }, { id: "u" });
                  await callerStatement(
                    native,
                    "INSERT INTO hz_caller_rows (id) VALUES ('caller')",
                  );
                  throw new Error("the nested transaction fails");
                }),
              );
              expect(failed).toBe("rejected");
              const backend = backendOverCallerTransaction(native);
              const rows = await backend.execute<{ count: number | string }>(
                asCompiledRowsSql(
                  sql`SELECT COUNT(*) AS count FROM ${sql.identifier("hz_caller_rows")}`,
                ),
              );
              callerRows = Number(requireDefined(rows[0]).count);
              await callerStatement(native, "DROP TABLE hz_caller_rows");
            });
            expectOnLane(context, { callerRows }, { callerRows: 1 }, [
              {
                label: "hazard 4d",
                on: { driver: CALLER_TRANSACTION_DRIVERS },
                today: { callerRows: 0 },
              },
            ]);
          });
        },
      );
    });

    describe("an adopted callback inside another binding's savepoint", () => {
      it("refuses withRecordedTransaction before its callback and before any statement but the adapter's bind probe, leaving no row, recorded version or receipt", async () => {
        await withTracedRoot(context, async (connection, backend) => {
          const graph = buildGraph();
          const [plain] = await createAdapterStoreWithSchema(graph, backend);
          const [history] = await createAdapterStoreWithSchema(graph, backend, {
            history: true,
          });
          const statements = savepointStatements(backend);
          let adopted: Refusal = "never started";
          let callbackRan = false;
          let adoptionStatements: readonly string[] = ["never observed"];
          await backend.transactionWithNative((_target, native) =>
            statusOf(
              runRecordedTransactionSavepoint(
                ...savepointUnitEntry(plain.withTransaction(native)),
                statements,
                "hazard_plain_unit",
                async () => {
                  const mark = connection.statements().length;
                  adopted = await refusalOf(
                    history.withRecordedTransaction(native, async (tx) => {
                      callbackRan = true;
                      await tx.nodes.HzItem.create(
                        { label: "r1" },
                        { id: "r1" },
                      );
                    }),
                  );
                  adoptionStatements = connection
                    .statements()
                    .slice(mark)
                    .map((statement) => statement.text);
                  throw new Error("the plain binding's unit fails");
                },
              ),
            ),
          );
          expect({
            adopted,
            callbackRan,
            adoptionStatements,
            live: await countRows(backend, "nodes", graph.id),
            recorded: await countRows(backend, "recordedNodes", graph.id),
          }).toEqual({
            adopted: ADOPTED_UNDER_SAVEPOINT_REFUSAL,
            callbackRan: false,
            adoptionStatements: ADAPTER_BIND_PROBES[context.driver],
            live: 0,
            recorded: 0,
          });
        });
      });

      it("refuses withTransaction while another binding's unit is open", async () => {
        const graph = buildGraph();
        const backend = context.getBackend();
        const [plain] = await createAdapterStoreWithSchema(graph, backend);
        const [other] = await createAdapterStoreWithSchema(graph, backend);
        const statements = savepointStatements(backend);
        let adopted: Refusal = "never started";
        await backend.transactionWithNative((_target, native) =>
          statusOf(
            runRecordedTransactionSavepoint(
              ...savepointUnitEntry(plain.withTransaction(native)),
              statements,
              "hazard_plain_unit",
              () => {
                adopted = typedErrorOrFulfilled(() => {
                  other.withTransaction(native);
                });
                return Promise.reject(
                  new Error("the plain binding's unit fails"),
                );
              },
            ),
          ),
        );
        expect(adopted).toEqual(ADOPTED_UNDER_SAVEPOINT_REFUSAL);
      });

      // Outside a unit the evolved receipt is provisional until the caller
      // commits (graph-extensions.md, `EvolvedTransactionOutcome`). Inside
      // another binding's unit the adoption is refused before it takes the
      // schema fence: nothing of the new version is written, and
      // `refreshSchema` still refuses it. libSQL has no adopted schema write
      // transaction and refuses the call for that first.
      it("refuses withEvolvedTransaction before any statement but the adapter's bind probe, leaving the schema version unchanged", async () => {
        await withTracedRoot(context, async (connection, backend) => {
          const graph = buildGraph();
          const [plain] = await createAdapterStoreWithSchema(graph, backend);
          const [adopter] = await createAdapterStoreWithSchema(graph, backend);
          const plan = await adopter.planEvolution(
            defineGraphExtension({
              nodes: { HzTag: { properties: { label: { type: "string" } } } },
            }),
          );
          if (plan.status !== "change") throw new Error("Expected a change.");
          const statements = savepointStatements(backend);
          let evolved: Refusal = "never started";
          let callbackRan = false;
          let adoptionStatements: readonly string[] = ["never observed"];
          await backend.transactionWithNative((_target, native) =>
            statusOf(
              runRecordedTransactionSavepoint(
                ...savepointUnitEntry(plain.withTransaction(native)),
                statements,
                "hazard_plain_unit",
                async () => {
                  const mark = connection.statements().length;
                  evolved = await refusalOf(
                    adopter.withEvolvedTransaction(native, plan, () => {
                      callbackRan = true;
                      return Promise.resolve("evolved");
                    }),
                  );
                  adoptionStatements = connection
                    .statements()
                    .slice(mark)
                    .map((statement) => statement.text);
                  throw new Error("the plain binding's unit fails");
                },
              ),
            ),
          );
          expect({
            evolved,
            callbackRan,
            adoptionStatements,
            version: await activeSchemaVersion(backend, graph.id),
            refresh: await refusalOf(
              plain.refreshSchema({ minVersion: plan.result.version }),
            ),
          }).toEqual({
            evolved:
              context.driver === "libsql" ?
                {
                  error: "UnsupportedBackendCapabilityError",
                  code: "UNSUPPORTED_BACKEND_CAPABILITY",
                  details: { capability: "adoptSchemaWriteTransaction" },
                }
              : ADOPTED_UNDER_SAVEPOINT_REFUSAL,
            callbackRan: false,
            adoptionStatements:
              context.driver === "libsql" ?
                []
              : ADAPTER_BIND_PROBES[context.driver],
            version: plan.result.version - 1,
            refresh: {
              error: "ConfigurationError",
              code: "CONFIGURATION_ERROR",
              details: { code: "SCHEMA_REFRESH_VERSION_UNAVAILABLE" },
            },
          });
        });
      });

      // The flush's admission is refused while a unit is open; a flush
      // admitted beside no unit is counted until it settles, so a unit that
      // tries to open at any of its statements is refused.
      it("refuses a history adoption's flush while another binding's unit is open, so no receipt reports history the unit rolls back, and counts an admitted flush as a call on another transaction", async () => {
        await withTracedRoot(context, async (connection, backend) => {
          const graph = buildGraph();
          let sampleFlush: (() => void) | undefined;
          const gated = gatedBackend(backend, {
            adoptions: true,
            after: afterEveryMember(() => {
              sampleFlush?.();
            }),
          });
          const [plain] = await createAdapterStoreWithSchema(graph, backend);
          const [history] = await createAdapterStoreWithSchema(
            graph,
            gated.backend as AdapterBackend<unknown>,
            { history: true },
          );
          const statements = savepointStatements(backend);
          const adoptionSettled = createGate();
          let unit: Promise<Status> = Promise.resolve("rejected");
          let adopted:
            | Readonly<{ receiptTotal: number; receiptRecorded: boolean }>
            | TypedError
            | string = "never settled";
          let recordedStatements: readonly string[] = ["never observed"];
          let admittedFlush: Refusal = "never started";
          const flushSamples: boolean[] = [];
          await statusOf(
            backend.transactionWithNative(async (_target, native) => {
              const plainTx = plain.withTransaction(native);
              const mark = { at: 0 };
              adopted = await history
                .withRecordedTransaction(native, async (tx) => {
                  await tx.nodes.HzItem.create(
                    { label: "hz-flushed" },
                    { id: "hz-flushed" },
                  );
                  mark.at = connection.statements().length;
                  // Opens now, beside nothing running; it closes only once
                  // the adoption, its flush included, has settled.
                  unit = statusOf(
                    runRecordedTransactionSavepoint(
                      ...savepointUnitEntry(plainTx),
                      statements,
                      "hazard_flush_unit",
                      async () => {
                        await adoptionSettled.opened;
                        throw new Error("the plain binding's unit fails");
                      },
                    ),
                  );
                })
                .then(
                  ({ receipt }) => ({
                    receiptTotal: receipt.writes.total,
                    receiptRecorded: receipt.recorded !== undefined,
                  }),
                  (error: unknown) => typedErrorOf(error),
                )
                .finally(() => {
                  adoptionSettled.open();
                });
              recordedStatements = tracedStatementsMentioning(
                connection.statements().slice(mark.at),
                HAZARD_TABLES.recordedNodes,
              );
              await unit;
              // The refused flush left the callback's captured row without
              // its history, which doomed the transaction: its owner rolls
              // it back.
              throw new Error("the caller rolls back");
            }),
          );
          // On a transaction no unit is open on, a history adoption's flush
          // is admitted, and no unit may open at any statement it sends.
          await statusOf(
            backend.transactionWithNative(async (_target, native) => {
              const [plainOperation] = savepointUnitEntry(
                plain.withTransaction(native),
              );
              admittedFlush = await refusalOf(
                history.withRecordedTransaction(native, async (tx) => {
                  await tx.nodes.HzItem.create(
                    { label: "hz-admitted" },
                    { id: "hz-admitted" },
                  );
                  sampleFlush = () => {
                    flushSamples.push(unitMayOpen(plainOperation));
                  };
                }),
              );
              sampleFlush = undefined;
              throw new Error("the caller rolls back");
            }),
          );
          expect({
            adopted,
            recordedStatements,
            unit: await unit,
            admittedFlush,
            flushSampled: flushSamples.length > 0,
            flushMayOpen: flushSamples.includes(true),
            live: await countRows(backend, "nodes", graph.id),
            recorded: await countRows(backend, "recordedNodes", graph.id),
          }).toEqual({
            adopted: SAVEPOINT_OPEN_REFUSAL,
            recordedStatements: [],
            unit: "rejected",
            admittedFlush: { fulfilled: true },
            flushSampled: true,
            flushMayOpen: false,
            live: 0,
            recorded: 0,
          });
        });
      });

      // A refused (or failed) capture flush that leaves captured writes
      // without their history dooms the native transaction, as a failed
      // savepoint recovery does: the live rows are already written, and
      // nothing records them. A transaction TypeGraph owns then rolls back
      // even when its callback catches the refusal and returns; a
      // caller-owned one refuses every later TypeGraph call, and its owner
      // must roll it back.
      for (const owner of ["store.transaction()", "a caller"] as const) {
        it(`dooms the transaction when a history adoption's flush is refused over a captured write, and ${owner} that catches the refusal keeps no live row without history`, async () => {
          const graph = buildGraph();
          const backend = context.getBackend();
          const [plain] = await createAdapterStoreWithSchema(graph, backend);
          const [history] = await createAdapterStoreWithSchema(graph, backend, {
            history: true,
          });
          const statements = savepointStatements(backend);
          const adoptionSettled = createGate();
          let unit: Promise<Status> = Promise.resolve("rejected");
          let adopted: unknown = "never settled";
          let laterCall: unknown = "never started";
          const run = async (native: unknown): Promise<void> => {
            const plainTx = plain.withTransaction(native);
            adopted = await history
              .withRecordedTransaction(native, async (tx) => {
                await tx.nodes.HzItem.create(
                  { label: "hz-captured" },
                  { id: "hz-captured" },
                );
                // A sibling unit opens beside nothing running and closes,
                // releasing its savepoint, once the adoption has settled.
                unit = statusOf(
                  runRecordedTransactionSavepoint(
                    ...savepointUnitEntry(plainTx),
                    statements,
                    "hazard_flush_doom",
                    async () => {
                      await adoptionSettled.opened;
                      return { action: "release", value: 0 };
                    },
                  ),
                );
              })
              .then(
                () => "fulfilled",
                (error: unknown) => typedErrorOf(error),
              )
              .finally(() => {
                adoptionSettled.open();
              });
            // The owner catches the refused flush and waits for the unit.
            await unit;
            laterCall = await plainTx.nodes.HzItem.count().then(
              () => "ran",
              (error: unknown) => typedErrorOf(error),
            );
          };
          const outcome =
            owner === "store.transaction()" ?
              await plain
                .transaction((tx) =>
                  run(requireDefined((tx as Readonly<{ sql?: unknown }>).sql)),
                )
                .then(
                  () => "committed",
                  (error: unknown) =>
                    error instanceof TransactionDoomedError ?
                      "rolled back: TransactionDoomedError"
                    : typedErrorOf(error),
                )
            : await backend
                .transactionWithNative(async (_target, native) => {
                  await run(native);
                  // The owner rolls the doomed transaction back, as the
                  // docs instruct.
                  if (
                    typeof laterCall === "object" &&
                    laterCall !== null &&
                    Reflect.get(laterCall, "error") === "TransactionDoomedError"
                  ) {
                    throw new Error("the caller rolls back");
                  }
                })
                .then(
                  () => "committed",
                  () => "rolled back by the caller",
                );
          expect({
            adopted,
            unit: await unit,
            laterCall: (laterCall as Readonly<{ error?: string }>).error,
            outcome,
            live: await countRows(backend, "nodes", graph.id),
            recorded: await countRows(backend, "recordedNodes", graph.id),
          }).toEqual({
            adopted: SAVEPOINT_OPEN_REFUSAL,
            unit: "fulfilled",
            laterCall: "TransactionDoomedError",
            outcome:
              owner === "store.transaction()" ?
                "rolled back: TransactionDoomedError"
              : "rolled back by the caller",
            live: 0,
            recorded: 0,
          });
        });
      }

      // A revision request alone is not a write: a refused flush leaves no
      // live row unrecorded, so it rejects the adoption and dooms nothing.
      it("does not doom the transaction when a refused flush held only a revision request", async () => {
        const graph = buildGraph();
        const backend = context.getBackend();
        const [plain] = await createAdapterStoreWithSchema(graph, backend);
        const [history] = await createAdapterStoreWithSchema(graph, backend, {
          history: true,
        });
        const statements = savepointStatements(backend);
        const adoptionSettled = createGate();
        let unit: Promise<Status> = Promise.resolve("rejected");
        let adopted: unknown = "never settled";
        let laterWrite: Status | undefined;
        await statusOf(
          backend.transactionWithNative(async (_target, native) => {
            const plainTx = plain.withTransaction(native);
            adopted = await history
              .withRecordedTransaction(native, async (tx) => {
                tx.requestRecordedRevision();
                unit = statusOf(
                  runRecordedTransactionSavepoint(
                    ...savepointUnitEntry(plainTx),
                    statements,
                    "hazard_revision_only",
                    async () => {
                      await adoptionSettled.opened;
                      return { action: "release", value: 0 };
                    },
                  ),
                );
                await Promise.resolve();
              })
              .then(
                () => "fulfilled",
                (error: unknown) => typedErrorOf(error),
              )
              .finally(() => {
                adoptionSettled.open();
              });
            await unit;
            laterWrite = await statusOf(
              plainTx.nodes.HzItem.create({ label: "after" }, { id: "after" }),
            );
          }),
        );
        expect({
          adopted,
          unit: await unit,
          laterWrite,
          live: await countRows(backend, "nodes", graph.id),
        }).toEqual({
          adopted: SAVEPOINT_OPEN_REFUSAL,
          unit: "fulfilled",
          laterWrite: "fulfilled",
          live: 1,
        });
      });

      // Forced at the isolation probe, the first statement of the preflight,
      // which PostgreSQL sends through the ordinary adoption this gate
      // decorates. libSQL refuses withEvolvedTransaction before any
      // statement; better-sqlite3 sends its probe through no gated member.
      it.runIf(POSTGRES_DRIVERS.has(context.driver))(
        "refuses another binding's unit while withEvolvedTransaction's preflight is running, and the evolution commits",
        async () => {
          await withTracedRoot(context, async (_connection, root) => {
            const graph = buildGraph();
            let startUnit: (() => void) | undefined;
            const atPreflightStatement = () => {
              const start = startUnit;
              startUnit = undefined;
              start?.();
            };
            const gated = gatedBackend(root, {
              adoptions: true,
              after: {
                execute: atPreflightStatement,
                executeRaw: atPreflightStatement,
              },
            });
            const [plain] = await createAdapterStoreWithSchema(graph, root);
            const [adopter] = await createAdapterStoreWithSchema(
              graph,
              gated.backend as AdapterBackend<unknown>,
            );
            const plan = await adopter.planEvolution(
              defineGraphExtension({
                nodes: {
                  HzTag: { properties: { label: { type: "string" } } },
                },
              }),
            );
            if (plan.status !== "change") throw new Error("Expected a change.");
            const statements = savepointStatements(root);
            let unit: Promise<Refusal> = Promise.resolve("never started");
            const evolved = await root.transactionWithNative(
              async (_target, native) => {
                const plainTx = plain.withTransaction(native);
                startUnit = () => {
                  unit = refusalOf(
                    runRecordedTransactionSavepoint(
                      ...savepointUnitEntry(plainTx),
                      statements,
                      "hazard_beside_evolution",
                      () => Promise.resolve({ action: "release", value: 0 }),
                    ),
                  );
                };
                const outcome = await adopter.withEvolvedTransaction(
                  native,
                  plan,
                  () => Promise.resolve("evolved"),
                );
                return {
                  receiptVersion: outcome.receipt.schema.version,
                  result: outcome.result,
                };
              },
            );
            expect({
              unit: await unit,
              evolved,
              version: await activeSchemaVersion(root, graph.id),
            }).toEqual({
              unit: SIBLINGS_IN_FLIGHT_REFUSAL,
              evolved: {
                receiptVersion: plan.result.version,
                result: "evolved",
              },
              version: plan.result.version,
            });
          });
        },
      );

      it("control: commits withRecordedTransaction adopted once another binding's unit has closed, with its row, recorded version and receipt", async () => {
        const graph = buildGraph();
        const backend = context.getBackend();
        const [plain] = await createAdapterStoreWithSchema(graph, backend);
        const [history] = await createAdapterStoreWithSchema(graph, backend, {
          history: true,
        });
        const statements = savepointStatements(backend);
        const outcome = await backend.transactionWithNative(
          async (_target, native) => {
            await statusOf(
              runRecordedTransactionSavepoint(
                ...savepointUnitEntry(plain.withTransaction(native)),
                statements,
                "hazard_plain_unit",
                () =>
                  Promise.reject(new Error("the plain binding's unit fails")),
              ),
            );
            return history.withRecordedTransaction(native, async (tx) => {
              await tx.nodes.HzItem.create({ label: "r2" }, { id: "r2" });
            });
          },
        );
        expect({
          receiptTotal: outcome.receipt.writes.total,
          receiptRecorded: outcome.receipt.recorded !== undefined,
          live: await countRows(backend, "nodes", graph.id),
          recorded: await countRows(backend, "recordedNodes", graph.id),
        }).toEqual({
          receiptTotal: 1,
          receiptRecorded: true,
          live: 1,
          recorded: 1,
        });
      });
    });

    // What an adoption sends outside its callback (the recorded binder's
    // isolation check and locks, its flush, an evolution's preflight, schema
    // commit and baseline check) is a call of the native transaction: a unit
    // another binding tries to open beside it is refused, and the count is
    // back to zero once the adoption settles, however it settles.
    describe("an adoption's own statements, a call of the native transaction", () => {
      for (const flushFails of [false, true]) {
        it(`withRecordedTransaction: no other binding's unit may open beside its binder or its flush${flushFails ? ", which fails," : ""} and no call is left counted once it settles`, async () => {
          const graph = buildGraph();
          const root = context.getBackend();
          let phase: AdoptionPhase = "before-callback";
          let sample: (() => void) | undefined;
          let failFlush = false;
          const gated = gatedBackend(root, {
            adoptions: true,
            after: afterEveryMember(() => {
              sample?.();
              if (failFlush && phase === "after-callback") {
                failFlush = false;
                throw new Error("injected flush failure");
              }
            }),
          });
          const [plain] = await createAdapterStoreWithSchema(graph, root);
          const [history] = await createAdapterStoreWithSchema(
            graph,
            gated.backend as AdapterBackend<unknown>,
            { history: true },
          );
          let observed: Record<string, unknown> = {};
          // A flush that fails over the callback's captured write dooms the
          // transaction, which this backend opened: it rolls back and rejects
          // even though its callback returns normally.
          const outcome = await root
            .transactionWithNative(async (_target, native) => {
              const [plainOperation] = savepointUnitEntry(
                plain.withTransaction(native),
              );
              const samples = emptyUnitSamples();
              sample = () => {
                samples[phase].push(unitMayOpen(plainOperation));
              };
              failFlush = flushFails;
              const adopted = await refusalOf(
                history.withRecordedTransaction(native, async (tx) => {
                  phase = "callback";
                  await tx.nodes.HzItem.create(
                    { label: "hz-counted" },
                    { id: "hz-counted" },
                  );
                  phase = "after-callback";
                }),
              );
              sample = undefined;
              observed = {
                adopted,
                binderSampled: samples["before-callback"].length > 0,
                binderMayOpen: samples["before-callback"].includes(true),
                flushSampled: samples["after-callback"].length > 0,
                flushMayOpen: samples["after-callback"].includes(true),
                // A flush that failed over the callback's captured write doomed
                // the transaction, so no unit may open on it at all.
                mayOpenOnceSettled: unitAdmissionOf(plainOperation),
                inFlightOnceSettled:
                  operationSession(plainOperation).native.calls.inFlight,
              };
              return "returned normally";
            })
            .then(
              () => "committed",
              (error: unknown) =>
                error instanceof TransactionDoomedError ?
                  "TransactionDoomedError"
                : `rejected: ${String(error)}`,
            );
          expect({ ...observed, outcome }).toEqual({
            outcome: flushFails ? "TransactionDoomedError" : "committed",
            adopted:
              flushFails ?
                "Error: injected flush failure"
              : { fulfilled: true },
            binderSampled: true,
            binderMayOpen: false,
            flushSampled: true,
            flushMayOpen: false,
            mayOpenOnceSettled: flushFails ? "doomed" : true,
            inFlightOnceSettled: 0,
          });
        });
      }

      it("withEvolvedTransaction on a no-op plan: no other binding's unit may open beside its baseline check, and no call is left counted once it settles", async () => {
        const graph = buildGraph();
        const root = context.getBackend();
        const extension = defineGraphExtension({
          nodes: { HzTag: { properties: { label: { type: "string" } } } },
        });
        let phase: AdoptionPhase = "before-callback";
        let sample: (() => void) | undefined;
        const gated = gatedBackend(root, {
          adoptions: true,
          after: afterEveryMember(() => {
            sample?.();
          }),
        });
        const [plain] = await createAdapterStoreWithSchema(graph, root);
        const [created] = await createAdapterStoreWithSchema(
          graph,
          gated.backend as AdapterBackend<unknown>,
        );
        const adopter = await created.evolve(extension);
        const plan = await adopter.planEvolution(extension);
        if (plan.status !== "noop") throw new Error("Expected a no-op plan.");
        const observed = await root.transactionWithNative(
          async (_target, native) => {
            const [plainOperation] = savepointUnitEntry(
              plain.withTransaction(native),
            );
            const samples = emptyUnitSamples();
            sample = () => {
              samples[phase].push(unitMayOpen(plainOperation));
            };
            const evolved = await refusalOf(
              adopter.withEvolvedTransaction(native, plan, () => {
                phase = "callback";
                return Promise.resolve("evolved");
              }),
            );
            sample = undefined;
            return {
              evolved,
              baselineSampled: samples["before-callback"].length > 0,
              baselineMayOpen: samples["before-callback"].includes(true),
              mayOpenOnceSettled: unitMayOpen(plainOperation),
              inFlightOnceSettled:
                operationSession(plainOperation).native.calls.inFlight,
            };
          },
        );
        expect(observed).toEqual({
          evolved: { fulfilled: true },
          baselineSampled: true,
          baselineMayOpen: false,
          mayOpenOnceSettled: true,
          inFlightOnceSettled: 0,
        });
      });

      it("refuses withEvolvedTransaction on a no-op plan inside another binding's unit as an adoption, before any statement but the adapter's bind probe", async () => {
        await withTracedRoot(context, async (connection, backend) => {
          const graph = buildGraph();
          const extension = defineGraphExtension({
            nodes: { HzTag: { properties: { label: { type: "string" } } } },
          });
          const [plain] = await createAdapterStoreWithSchema(graph, backend);
          const [created] = await createAdapterStoreWithSchema(graph, backend);
          const adopter = await created.evolve(extension);
          const plan = await adopter.planEvolution(extension);
          if (plan.status !== "noop") throw new Error("Expected a no-op plan.");
          const statements = savepointStatements(backend);
          let evolved: Refusal = "never started";
          let callbackRan = false;
          let adoptionStatements: readonly string[] = ["never observed"];
          await backend.transactionWithNative((_target, native) =>
            statusOf(
              runRecordedTransactionSavepoint(
                ...savepointUnitEntry(plain.withTransaction(native)),
                statements,
                "hazard_plain_unit",
                async () => {
                  const mark = connection.statements().length;
                  evolved = await refusalOf(
                    adopter.withEvolvedTransaction(native, plan, () => {
                      callbackRan = true;
                      return Promise.resolve("evolved");
                    }),
                  );
                  adoptionStatements = connection
                    .statements()
                    .slice(mark)
                    .map((statement) => statement.text);
                  throw new Error("the plain binding's unit fails");
                },
              ),
            ),
          );
          expect({ evolved, callbackRan, adoptionStatements }).toEqual({
            evolved: ADOPTED_UNDER_SAVEPOINT_REFUSAL,
            callbackRan: false,
            adoptionStatements: ADAPTER_BIND_PROBES[context.driver],
          });
        });
      });

      // withEvolvedTransaction marks its preflight call as the schema-write
      // adoption's own before it calls the adapter; an adapter that throws
      // synchronously must not leave that mark behind, or a later adoption
      // on the transaction would discount an unrelated running call.
      it.runIf(context.driver !== "libsql")(
        "releases withEvolvedTransaction's own-adoption mark when the adapter's schema-write adoption throws synchronously",
        async () => {
          const graph = buildGraph();
          const root = context.getBackend();
          const throwing = deriveBackend(root, {
            adoptSchemaWriteTransaction: () => {
              throw new Error("the adapter throws synchronously");
            },
          } as never);
          const extension = defineGraphExtension({
            nodes: { HzTag: { properties: { label: { type: "string" } } } },
          });
          const [plain] = await createAdapterStoreWithSchema(graph, root);
          const [adopter] = await createAdapterStoreWithSchema(graph, throwing);
          const plan = await adopter.planEvolution(extension);
          if (plan.status !== "change")
            throw new Error("Expected change plan.");
          class CallerRollback extends Error {}
          let observed: Record<string, unknown> = {};
          await root
            .transactionWithNative(async (_target, native) => {
              const evolved = await refusalOf(
                adopter.withEvolvedTransaction(native, plan, () =>
                  Promise.resolve("evolved"),
                ),
              );
              observed = {
                evolved,
                marks: operationSession(
                  enterTransactionOperation(plain.withTransaction(native)),
                ).native.schemaWriteAdoptingCalls.length,
              };
              throw new CallerRollback();
            })
            .catch((error: unknown) => {
              if (!(error instanceof CallerRollback)) throw error;
            });
          expect(observed).toEqual({
            evolved: "Error: the adapter throws synchronously",
            marks: 0,
          });
        },
      );

      // The reviewer's shape: another binding takes a unit the first moment
      // no call is counted on the native transaction, while the evolution
      // runs up to its callback. Its admission is one call held from before
      // its first statement until the recorded session counts its own, so
      // there is no such moment: the unit never opens, and the evolution is
      // never refused after it has sent its schema commit. libSQL has no
      // adopted schema write transaction, so it runs the no-op plan only.
      for (const planKind of ["change", "noop"] as const) {
        it.runIf(planKind === "noop" || context.driver !== "libsql")(
          `withEvolvedTransaction on a ${planKind} plan: no other binding's unit opens between its first statement and its callback, and the evolution commits`,
          async () => {
            const graph = buildGraph();
            const backend = context.getBackend();
            const extension = defineGraphExtension({
              nodes: { HzTag: { properties: { label: { type: "string" } } } },
            });
            const [plain] = await createAdapterStoreWithSchema(graph, backend);
            const [created] = await createAdapterStoreWithSchema(
              graph,
              backend,
            );
            const adopter =
              planKind === "noop" ? await created.evolve(extension) : created;
            const plan = await adopter.planEvolution(extension);
            if (plan.status !== planKind) {
              throw new Error(`Expected a ${planKind} plan.`);
            }
            let callbackRan = false;
            let opened = -1;
            const evolved = await backend.transactionWithNative(
              async (_target, native) => {
                const [plainOperation] = savepointUnitEntry(
                  plain.withTransaction(native),
                );
                const seizer = unitSeizer(plainOperation);
                try {
                  const pending = adopter.withEvolvedTransaction(
                    native,
                    plan,
                    () => {
                      seizer.disarm();
                      callbackRan = true;
                      return Promise.resolve("evolved");
                    },
                  );
                  seizer.arm();
                  // The caller catches a refusal and commits: whatever the
                  // adoption sent before it was refused stays.
                  return await refusalOf(
                    pending.then((outcome) => outcome.result),
                  );
                } finally {
                  opened = seizer.opened();
                  seizer.release();
                }
              },
            );
            expect({
              evolved,
              callbackRan,
              opened,
              version: await activeSchemaVersion(backend, graph.id),
            }).toEqual({
              evolved: { fulfilled: true },
              callbackRan: true,
              opened: 0,
              version: plan.result.version,
            });
          },
        );
      }
    });

    // A Store over the caller's transaction handle runs `store.transaction()`
    // in an engine savepoint, which the engine records as a savepoint of the
    // caller's native transaction: its sessions share the state an adoption
    // of the same handle resolves. The statements the transaction sends itself
    // once its callback has returned (the capture flush and the recorded
    // instants) are members of the engine built over the handle, each admitted
    // and held as a call of that transaction until it settles
    // (`root-savepoint-units.ts`): a unit another binding tries to open at one
    // of them is refused, so its rollback can never take the flushed history
    // with it after `transaction()` returned its receipt.
    describe.runIf(CALLER_TRANSACTION_DRIVERS.includes(context.driver))(
      "store.transaction() on a Store over the caller's transaction handle",
      () => {
        it("counts the statements it sends after its callback as a call, so no other binding's unit opens beside them", async () => {
          const graph = buildGraph();
          const root = context.getBackend();
          const [plain] = await createAdapterStoreWithSchema(graph, root);
          let afterCallback = false;
          let sample: (() => void) | undefined;
          const observed = await root.transactionWithNative(
            async (_target, native) => {
              const [plainOperation] = savepointUnitEntry(
                plain.withTransaction(native),
              );
              const samples: boolean[] = [];
              const gated = gatedBackend(
                callerTransactionBackendOn(context.driver, native),
                {
                  after: afterEveryMember(() => {
                    sample?.();
                  }),
                },
              );
              const [inner] = await createAdapterStoreWithSchema(
                graph,
                gated.backend as AdapterBackend<unknown>,
                { history: true },
              );
              sample = () => {
                if (afterCallback) samples.push(unitMayOpen(plainOperation));
              };
              const { receipt } = await inner.transactionWithReceipt(
                async (tx) => {
                  await tx.nodes.HzItem.create(
                    { label: "hz-inner" },
                    { id: "hz-inner" },
                  );
                  afterCallback = true;
                },
              );
              sample = undefined;
              return {
                receiptTotal: receipt.writes.total,
                sampled: samples.length > 0,
                mayOpenBesideItsStatements: samples.includes(true),
              };
            },
          );
          expect(observed).toEqual({
            receiptTotal: 1,
            sampled: true,
            mayOpenBesideItsStatements: false,
          });
        });
      },
    );

    // Two adoptions of one caller transaction, the shape a provenance verb
    // run through a second adoption of a caller-begun handle takes: the first
    // adoption's bulk hard delete holds its savepoint unit open, parked after
    // its delete; the second adoption creates a row; the first then fails, so
    // its unit rolls back everything since it opened. Where the adoptions are
    // proven one transaction (every driver through `transactionWithNative`),
    // the second is refused before its callback and any statement but the
    // adapter's bind probe. A caller-begun better-sqlite3 transaction is
    // identified by its detected connection, so it is refused the same way
    // (through two Drizzle wrappers of that connection too: below).
    describe("a second adoption of one caller transaction while the first holds a unit open", () => {
      for (const callerBegun of [false, true]) {
        const begun = callerBegun ? "a caller-begun" : "an engine-opened";
        it.runIf(!callerBegun || context.driver === "better-sqlite3")(
          `on ${begun} transaction: the second adoption is refused before any statement but the adapter's bind probe, or keeps its row, recorded version and receipt`,
          async () => {
            const graph = buildGraph();
            const root = context.getBackend();
            let release: (() => void) | undefined;
            const reached = createGate();
            let parked = false;
            const gated = gatedBackend(root, {
              adoptions: true,
              after: {
                hardDeleteNodesBatch: async () => {
                  if (parked) return;
                  parked = true;
                  reached.open();
                  await new Promise<void>((resolve) => {
                    release = resolve;
                  });
                  throw new Error("injected failure after the delete");
                },
              },
            });
            const [store] = await createAdapterStoreWithSchema(
              graph,
              gated.backend as AdapterBackend<unknown>,
              { history: true },
            );
            await store.nodes.HzItem.create({ label: "s1" }, { id: "s1" });
            const observed = await inCallerTransaction(
              context,
              root,
              callerBegun,
              async (native) => {
                const first = store.withRecordedTransaction(native, (tx) =>
                  statusOf(tx.nodes.HzItem.bulkHardDelete([asNodeId("s1")])),
                );
                await reached.opened;
                const mark = gated.trace.length;
                let callbackRan = false;
                const second = await store
                  .withRecordedTransaction(native, async (tx) => {
                    callbackRan = true;
                    await tx.nodes.HzItem.create(
                      { label: "hz-second" },
                      { id: "hz-second" },
                    );
                  })
                  .then(
                    ({ receipt }) => ({
                      receiptTotal: receipt.writes.total,
                      receiptRecorded: receipt.recorded !== undefined,
                    }),
                    (error: unknown) => typedErrorOf(error),
                  );
                const secondStatements = statementsMentioning(
                  gated.trace.slice(mark),
                  "hz-second",
                );
                requireDefined(release)();
                const firstOutcome = await first;
                return {
                  first: firstOutcome.result,
                  second,
                  callbackRan,
                  secondStatements: secondStatements.length,
                };
              },
            );
            expectOnLane(
              context,
              acceptedOr(
                {
                  ...observed,
                  live: await ids(() => store.nodes.HzItem.find()),
                  recorded: await countRows(root, "recordedNodes", graph.id),
                },
                [
                  {
                    first: "rejected",
                    second: ADOPTED_UNDER_SAVEPOINT_REFUSAL,
                    callbackRan: false,
                    secondStatements: 0,
                    live: ["s1"],
                    recorded: 1,
                  },
                ],
              ),
              ACCEPTED,
            );
          },
        );
      }
    });

    // The same shape on a transaction the caller began on a better-sqlite3
    // connection, the second adoption handed either the very Drizzle object
    // the first was handed or another Drizzle wrapper over the same
    // connection. A SQLite connection runs one transaction at a time, so both
    // wrappers run on the caller's one transaction: the record identifies the
    // detected connection, not the wrapper, and the second adoption is
    // refused before any statement but the adapter's bind probe. That
    // identity outlives the caller's transaction, so once it ends, committed
    // or rolled back, after a refused overlap and a call that threw inside
    // its unit, a later transaction on the connection finds nothing counted,
    // no unit open and no checkpoint of the earlier one, and runs normally.
    describe.runIf(context.driver === "better-sqlite3")(
      "a caller-begun better-sqlite3 transaction adopted through one or two Drizzle wrappers of its connection",
      () => {
        for (const wrapper of ["the same", "another"] as const) {
          for (const ending of ["COMMIT", "ROLLBACK"] as const) {
            it(`second adoption through ${wrapper} Drizzle wrapper is refused before any statement but the bind probe; after ${ending} a later transaction runs normally`, async () => {
              const graph = buildGraph();
              const root = context.getBackend();
              let release: (() => void) | undefined;
              const reached = createGate();
              let parked = false;
              const gated = gatedBackend(root, {
                adoptions: true,
                after: {
                  hardDeleteNodesBatch: async () => {
                    if (parked) return;
                    parked = true;
                    reached.open();
                    await new Promise<void>((resolve) => {
                      release = resolve;
                    });
                    throw new Error("injected failure after the delete");
                  },
                },
              });
              const [store] = await createAdapterStoreWithSchema(
                graph,
                gated.backend as AdapterBackend<unknown>,
                { history: true },
              );
              await store.nodes.HzItem.create({ label: "s1" }, { id: "s1" });
              const connectionDb = await root.transactionWithNative(
                (_target, native) => Promise.resolve(native),
              );
              const secondDb =
                wrapper === "the same" ? connectionDb : (
                  drizzleBetterSqlite3(
                    (connectionDb as Readonly<{ $client: BetterSqlite3 }>)
                      .$client,
                  )
                );
              expect(secondDb === connectionDb).toBe(wrapper === "the same");

              let earlier: NativeTransactionState | undefined;
              await runCallerStatement(connectionDb, "BEGIN");
              const first = statusOf(
                store.withRecordedTransaction(connectionDb, (tx) => {
                  earlier = operationSession(
                    enterTransactionOperation(tx),
                  ).native;
                  return tx.nodes.HzItem.bulkHardDelete([asNodeId("s1")]);
                }),
              );
              await reached.opened;
              const mark = gated.trace.length;
              let callbackRan = false;
              const second = await store
                .withRecordedTransaction(secondDb, async (tx) => {
                  callbackRan = true;
                  await tx.nodes.HzItem.create(
                    { label: "hz-second" },
                    { id: "hz-second" },
                  );
                })
                .then(
                  () => "fulfilled",
                  (error: unknown) => typedErrorOf(error),
                );
              const secondStatements = statementsMentioning(
                gated.trace.slice(mark),
                "hz-second",
              ).length;
              requireDefined(release)();
              const firstOutcome = await first;
              await runCallerStatement(connectionDb, ending);
              const afterEnd = {
                inTransaction: callerInTransaction(connectionDb),
                earlier: nativeStateBalance(requireDefined(earlier)),
                live: await ids(() => store.nodes.HzItem.find()),
              };

              // A later caller transaction on the connection, adopted
              // through the second wrapper: its unit opens and commits.
              let later: NativeTransactionState | undefined;
              let laterAtStart: NativeStateBalance | undefined;
              await runCallerStatement(connectionDb, "BEGIN");
              const laterOutcome = await store
                .withRecordedTransaction(secondDb, async (tx) => {
                  later = operationSession(
                    enterTransactionOperation(tx),
                  ).native;
                  laterAtStart = nativeStateBalance(later);
                  await tx.nodes.HzItem.create(
                    { label: "later" },
                    { id: "later" },
                  );
                  await tx.nodes.HzItem.bulkHardDelete([asNodeId("s1")]);
                })
                .then(
                  ({ receipt }) => ({ receiptTotal: receipt.writes.total }),
                  (error: unknown) => typedErrorOf(error),
                );
              await runCallerStatement(connectionDb, "COMMIT");

              expect({
                first: firstOutcome,
                second,
                callbackRan,
                secondStatements,
                afterEnd,
                laterAtStart,
                laterOutcome,
                laterSharesState: later === earlier,
                laterAfter: nativeStateBalance(requireDefined(later)),
                liveAfterLater: await ids(() => store.nodes.HzItem.find()),
              }).toEqual({
                first: "rejected",
                second: ADOPTED_UNDER_SAVEPOINT_REFUSAL,
                callbackRan: false,
                secondStatements: 0,
                afterEnd: {
                  inTransaction: false,
                  earlier: BALANCED_NATIVE_STATE,
                  live: ["s1"],
                },
                // Its callback runs uncounted, and the two checkpoints are
                // the later adoption's own (its receipt's and its capture's).
                laterAtStart: { ...BALANCED_NATIVE_STATE, checkpoints: 2 },
                laterOutcome: { receiptTotal: 2 },
                laterSharesState: true,
                laterAfter: BALANCED_NATIVE_STATE,
                liveAfterLater: ["later"],
              });
            });
          }
        }
        // A doom belongs to the transaction it was raised in, not to the
        // connection that identifies it: once the caller rolls the doomed
        // transaction back, a later transaction on the connection adopts,
        // writes and commits normally.
        // The fresh state a new session gets after a doom is for the next
        // transaction on the connection: while a unit or a call is still
        // running on the doomed state, the doomed transaction is still the
        // one on the connection, and a new adoption joins it, refused.
        it("refuses an adoption made while the doomed transaction still has a unit open on its connection", async () => {
          const graph = buildGraph();
          const root = context.getBackend();
          const [plain] = await createAdapterStoreWithSchema(graph, root);
          const [history] = await createAdapterStoreWithSchema(graph, root, {
            history: true,
          });
          const connectionDb = await root.transactionWithNative(
            (_target, native) => Promise.resolve(native),
          );
          const statements = savepointStatements(root);
          const adoptionSettled = createGate();
          const freshChecked = createGate();
          let unit: Promise<Status> = Promise.resolve("rejected");
          let fresh: unknown;
          await runCallerStatement(connectionDb, "BEGIN");
          const plainTx = plain.withTransaction(connectionDb);
          const adopted = await history
            .withRecordedTransaction(connectionDb, async (tx) => {
              await tx.nodes.HzItem.create(
                { label: "hz-doomed" },
                { id: "hz-doomed" },
              );
              unit = statusOf(
                runRecordedTransactionSavepoint(
                  ...savepointUnitEntry(plainTx),
                  statements,
                  "hazard_fresh_under_unit",
                  async () => {
                    await adoptionSettled.opened;
                    await freshChecked.opened;
                    return { action: "release", value: 0 };
                  },
                ),
              );
            })
            .then(
              () => "fulfilled",
              (error: unknown) => typedErrorOf(error),
            )
            .finally(() => {
              adoptionSettled.open();
            });
          // The refused flush doomed the transaction; the unit is still open.
          try {
            plain.withTransaction(connectionDb);
            fresh = "adopted";
          } catch (error) {
            fresh =
              error instanceof TransactionDoomedError ?
                "TransactionDoomedError"
              : typedErrorOf(error);
          }
          freshChecked.open();
          await unit;
          await runCallerStatement(connectionDb, "ROLLBACK");
          expect({ adopted, fresh, unit: await unit }).toEqual({
            adopted: SAVEPOINT_OPEN_REFUSAL,
            fresh: "TransactionDoomedError",
            unit: "fulfilled",
          });
        });

        it("after a doomed transaction is rolled back, a later transaction on the connection adopts, writes and commits normally", async () => {
          const graph = buildGraph();
          const root = context.getBackend();
          let armed = false;
          const gated = gatedBackend(root, {
            adoptions: true,
            after: {
              // The adapter reports the unit's savepoint rollback as failed.
              executeStatement: (_args, index) => {
                const call = requireDefined(gated.trace[index]);
                if (
                  !armed ||
                  !call.rendered.includes("ROLLBACK TO SAVEPOINT")
                ) {
                  return;
                }
                armed = false;
                throw new Error("the adapter failed the savepoint rollback");
              },
            },
          });
          const [store] = await createAdapterStoreWithSchema(
            graph,
            gated.backend as AdapterBackend<unknown>,
            { history: true },
          );
          await store.nodes.HzItem.create({ label: "s1" }, { id: "s1" });
          const connectionDb = await root.transactionWithNative(
            (_target, native) => Promise.resolve(native),
          );
          const statements = savepointStatements(root);

          await runCallerStatement(connectionDb, "BEGIN");
          let failure: unknown;
          let laterCall: unknown = "never started";
          // How a call on the doomed transaction ended.
          const doomOf = (error: unknown): unknown =>
            error instanceof TransactionDoomedError && error.cause === failure ?
              "TransactionDoomedError(the unit's recovery failure)"
            : typedErrorOf(error);
          const doomed = await store
            .withRecordedTransaction(connectionDb, async (tx) => {
              armed = true;
              failure = await runRecordedTransactionSavepoint(
                ...savepointUnitEntry(tx),
                statements,
                "hazard_doomed_connection",
                () => {
                  throw new Error("the unit fails");
                },
              ).then(
                () => "recovered",
                (error: unknown) => error,
              );
              laterCall = await tx.nodes.HzItem.create(
                { label: "after" },
                { id: "after" },
              ).then(
                () => "ran",
                (error: unknown) => doomOf(error),
              );
            })
            .then(
              () => "fulfilled",
              (error: unknown) => doomOf(error),
            );
          // The owner rolls the doomed transaction back.
          await runCallerStatement(connectionDb, "ROLLBACK");

          await runCallerStatement(connectionDb, "BEGIN");
          const laterOutcome = await store
            .withRecordedTransaction(connectionDb, async (tx) => {
              await tx.nodes.HzItem.create({ label: "later" }, { id: "later" });
              await tx.nodes.HzItem.bulkHardDelete([asNodeId("s1")]);
            })
            .then(
              ({ receipt }) => ({ receiptTotal: receipt.writes.total }),
              (error: unknown) => typedErrorOf(error),
            );
          await runCallerStatement(connectionDb, "COMMIT");

          expect({
            failure: failure instanceof SavepointRecoveryFailure,
            laterCall,
            doomed,
            laterOutcome,
            live: await ids(() => store.nodes.HzItem.find()),
            recorded: await countRows(root, "recordedNodes", graph.id),
          }).toEqual({
            failure: true,
            laterCall: "TransactionDoomedError(the unit's recovery failure)",
            doomed: "TransactionDoomedError(the unit's recovery failure)",
            laterOutcome: { receiptTotal: 2 },
            live: ["later"],
            // One more history row than before the later transaction: the
            // doomed one committed none.
            recorded: 2,
          });
        });
      },
    );

    describe("a unit on a target without statement execution", () => {
      it("bulkHardDelete refuses before its first row write when only the transaction target lacks it", async () => {
        const graph = buildGraph();
        const gated = gatedBackend(context.getBackend(), {
          withoutTransactionStatements: true,
        });
        const [store] = await createStoreWithSchema(graph, gated.backend);
        await store.nodes.HzItem.bulkCreate([
          { props: { label: "s1" }, id: "s1" },
        ]);
        gated.calls.length = 0;
        const attempt = await store.transaction((tx) =>
          refusalOf(tx.nodes.HzItem.bulkHardDelete([asNodeId("s1")])),
        );
        expect({
          attempt,
          rowWrites: gated.calls.filter((member) =>
            member.startsWith("hardDelete"),
          ),
          items: await ids(() => store.nodes.HzItem.find()),
        }).toEqual({
          attempt: STATEMENT_EXECUTION_REFUSAL,
          rowWrites: [],
          items: ["s1"],
        });
      });

      it("bulkHardDelete keeps nothing of a failure after its first write when the root lacks it", async () => {
        const graph = buildGraph();
        const backend = context.getBackend();
        const [setup] = await createStoreWithSchema(graph, backend);
        await setup.nodes.HzItem.bulkCreate([
          { props: { label: "s1" }, id: "s1" },
          { props: { label: "s2" }, id: "s2" },
        ]);
        const gated = gatedBackend(
          projectBackendWithout(backend, ["executeStatement"]),
          {
            withoutTransactionStatements: true,
            after: {
              hardDeleteNodesBatch: () => {
                throw new Error("injected failure after the delete");
              },
            },
          },
        );
        const [store] = await createStoreWithSchema(graph, gated.backend);
        const attempt = await store.transaction((tx) =>
          statusOf(
            tx.nodes.HzItem.bulkHardDelete([asNodeId("s1"), asNodeId("s2")]),
          ),
        );
        expectOnLane(
          context,
          {
            attempt,
            items: await ids(() => setup.nodes.HzItem.find()),
            claims: await liveClaims(backend, graph.id, ["s1", "s2"]),
          },
          {
            attempt: "rejected",
            items: ["s1", "s2"],
            claims: { s1: 1, s2: 1 },
          },
          [
            {
              label: "hazard 6b",
              on: ON_EVERY_DRIVER,
              today: {
                attempt: "rejected",
                items: [],
                claims: { s1: 0, s2: 0 },
              },
            },
          ],
        );
      });

      it("merge apply refuses before any statement when the transaction target lacks it", async () => {
        const graph = buildGraph();
        const gated = gatedBackend(context.getBackend(), {
          withoutTransactionStatements: true,
        });
        const [target] = await createStoreWithSchema(graph, gated.backend, {
          revisionTracking: true,
        });
        const source = unwrap(
          await branch(target, () => context.createIsolatedBackend(), {
            id: asBranchId(`hazards-${graph.id}`),
          }),
        );
        await source.store.nodes.HzItem.create({ label: "m1" }, { id: "m1" });
        const artifact = unwrap(await planMerge(target, [source]));
        gated.calls.length = 0;
        const apply = await target.transaction((tx) =>
          refusalOf(applyMergePlanInTransaction(target, tx, artifact)),
        );
        expect({
          apply,
          calls: gated.calls,
          items: await ids(() => target.nodes.HzItem.find()),
        }).toEqual({
          apply: {
            error: "MergeError",
            code: "GRAPH_MERGE_ERROR",
            details: {},
            cause: STATEMENT_EXECUTION_REFUSAL,
          },
          calls: [],
          items: [],
        });
      });
    });

    // A doomed transaction refuses an adopted merge apply at its admission.
    // The refusal crosses the apply's boundary as itself, as a call refusal
    // does, so an owner branching on `instanceof TransactionDoomedError` sees
    // the signal to roll back rather than a `MergeError` wrapping it.
    describe("an adopted merge apply on a doomed transaction", () => {
      it("rejects with the TransactionDoomedError itself on a caller-owned transaction, before any statement", async () => {
        const graph = buildGraph();
        let armed = false;
        const gated = gatedBackend(context.getBackend(), {
          adoptions: true,
          after: {
            // The adapter reports the unit's savepoint rollback as failed.
            executeStatement: (_args, index) => {
              const call = requireDefined(gated.trace[index]);
              if (!armed || !call.rendered.includes("ROLLBACK TO SAVEPOINT")) {
                return;
              }
              armed = false;
              throw new Error("the adapter failed the savepoint rollback");
            },
          },
        });
        const [target] = await createAdapterStoreWithSchema(
          graph,
          gated.backend as AdapterBackend<unknown>,
          { revisionTracking: true },
        );
        const source = unwrap(
          await branch(target, () => context.createIsolatedBackend(), {
            id: asBranchId(`hazards-doomed-${graph.id}`),
          }),
        );
        await source.store.nodes.HzItem.create({ label: "m1" }, { id: "m1" });
        const artifact = unwrap(await planMerge(target, [source]));
        const statements = savepointStatements(context.getBackend());
        let failure: unknown;
        let apply: unknown;
        let applyStatements: readonly TracedCall[] = [];
        let outcome: unknown;
        await statusOf(
          (gated.backend as AdapterBackend<unknown>).transactionWithNative(
            async (_target, native) => {
              // A second adoption of the caller's transaction: its unit's
              // recovery failure dooms the transaction for every session
              // of it.
              const other = target.withTransaction(native);
              outcome = await target
                .withRecordedTransaction(native, async (tx) => {
                  armed = true;
                  failure = await runRecordedTransactionSavepoint(
                    ...savepointUnitEntry(other),
                    statements,
                    "hazard_doomed_merge",
                    () => {
                      throw new Error("the unit fails");
                    },
                  ).then(
                    () => "recovered",
                    (error: unknown) => error,
                  );
                  const mark = gated.trace.length;
                  // The callback catches the apply's rejection and returns.
                  apply = await applyMergePlanInTransaction(
                    target,
                    tx,
                    artifact,
                  ).then(
                    () => "applied",
                    (error: unknown) => error,
                  );
                  applyStatements = gated.trace.slice(mark);
                })
                .then(
                  () => "fulfilled",
                  (error: unknown) => error,
                );
              // The owner rolls the doomed transaction back.
              throw new Error("the caller rolls back");
            },
          ),
        );
        expect({
          failureIsRecovery: failure instanceof SavepointRecoveryFailure,
          applyIsDoomed: apply instanceof TransactionDoomedError,
          applyCauseIsFailure:
            apply instanceof TransactionDoomedError && apply.cause === failure,
          applyStatements,
          outcomeIsDoomed: outcome instanceof TransactionDoomedError,
          items: await ids(() => target.nodes.HzItem.find()),
        }).toEqual({
          failureIsRecovery: true,
          applyIsDoomed: true,
          applyCauseIsFailure: true,
          applyStatements: [],
          outcomeIsDoomed: true,
          items: [],
        });
      });
    });

    describe("deferred execution", () => {
      // Each stream page is a fresh query on the transaction (cursor
      // pagination, queries/execute.md "Batch Size"), and so a call of its
      // session: a page read while another call's savepoint unit is open is
      // refused, rather than delivering rows that unit's rollback changes.
      it("refuses a stream page read inside a bulkHardDelete's unit", async () => {
        const graph = buildGraph();
        const yielded: unknown[] = [];
        let iterator: AsyncIterator<unknown> | undefined;
        let pageInsideUnit: Refusal = "never read";
        const gated = gatedBackend(context.getBackend(), {
          after: {
            hardDeleteNodesBatch: async () => {
              pageInsideUnit = await refusalOf(requireDefined(iterator).next());
              throw new Error("injected failure after the delete");
            },
          },
        });
        const [store] = await createStoreWithSchema(graph, gated.backend);
        await store.nodes.HzItem.bulkCreate([
          { props: { label: "s1" }, id: "s1" },
          { props: { label: "s2" }, id: "s2" },
          { props: { label: "s3" }, id: "s3" },
        ]);
        const unit = await store.transaction(async (tx) => {
          iterator = tx
            .query()
            .from("HzItem", "item")
            .select((select) => select.item.id)
            .orderBy("item", "id")
            .stream({ batchSize: 1 })
            [Symbol.asyncIterator]();
          const first = await iterator.next();
          yielded.push(first.value);
          return statusOf(tx.nodes.HzItem.bulkHardDelete([asNodeId("s2")]));
        });
        expect({
          unit,
          yielded,
          pageInsideUnit,
          items: await ids(() => store.nodes.HzItem.find()),
          claims: await liveClaims(context.getBackend(), graph.id, ["s2"]),
        }).toEqual({
          unit: "rejected",
          yielded: ["s1"],
          pageInsideUnit: SAVEPOINT_OPEN_REFUSAL,
          items: ["s1", "s2", "s3"],
          claims: { s2: 1 },
        });
      });

      it("a prepared query and a stream kept past their callback never read a later transaction's writes", async () => {
        const graph = buildGraph();
        const [store] = await createStoreWithSchema(
          graph,
          context.getBackend(),
        );
        await store.nodes.HzItem.bulkCreate([
          { props: { label: "s1" }, id: "s1" },
          { props: { label: "s2" }, id: "s2" },
        ]);
        const { prepared, stream } = await store.transaction(async (tx) => {
          const query = () =>
            tx
              .query()
              .from("HzItem", "item")
              .select((select) => select.item.id)
              .orderBy("item", "id");
          const iterator = query()
            .stream({ batchSize: 1 })
            [Symbol.asyncIterator]();
          await iterator.next();
          return { prepared: query().prepare(), stream: iterator };
        });
        const seen: unknown[] = [];
        const abort = new Error("the later transaction rolls back");
        await expect(
          store.transaction(async (tx) => {
            await tx.nodes.HzItem.create({ label: "x1" }, { id: "x1" });
            await prepared.execute().then(
              (rows) => seen.push(...rows),
              () => 0,
            );
            for (;;) {
              // A refused advance ends the stream, as exhaustion does.
              const next = await stream.next().then(
                (result) => result,
                (): IteratorResult<unknown> => ({
                  done: true,
                  value: undefined,
                }),
              );
              if (next.done === true) break;
              seen.push(next.value);
            }
            throw abort;
          }),
        ).rejects.toBe(abort);
        expectOnLane(
          context,
          { sawUncommittedRow: seen.includes("x1") },
          { sawUncommittedRow: false },
        );
      });
    });

    describe("a transaction's view once the transaction ends", () => {
      // The Store seals its own collections when the callback returns, so a
      // kept collection is refused before it reaches the backend; a kept
      // transaction backend, prepared query or stream reaches the view.
      it("refuses a kept transaction backend's statement with TransactionClosedError, and a kept prepared query and stream at call admission", async () => {
        const graph = buildGraph();
        const backend = context.getBackend();
        const [store] = await createStoreWithSchema(graph, backend);
        await store.nodes.HzItem.bulkCreate([
          { props: { label: "s1" }, id: "s1" },
          { props: { label: "s2" }, id: "s2" },
        ]);
        const kept = await store.transaction(async (tx) => {
          const query = () =>
            tx
              .query()
              .from("HzItem", "item")
              .select((select) => select.item.id)
              .orderBy("item", "id");
          const stream = query()
            .stream({ batchSize: 1 })
            [Symbol.asyncIterator]();
          await stream.next();
          return { prepared: query().prepare(), stream };
        });
        let escaped: TransactionBackend | undefined;
        await backend.transaction((tx) => {
          escaped = tx;
          return Promise.resolve();
        });
        expect({
          backend: await refusalOf(
            requireDefined(escaped).getNode(graph.id, "HzItem", "s1"),
          ),
          prepared: await refusalOf(kept.prepared.execute()),
          stream: await refusalOf(kept.stream.next()),
        }).toEqual({
          // A statement issued on the ended transaction's backend directly
          // passes no call admission: the closed view refuses it.
          backend: TRANSACTION_CLOSED,
          // A prepared query or a stream's next page is a new call on the
          // transaction, refused once its callback settled.
          prepared: CALL_CLOSED,
          stream: CALL_CLOSED,
        });
      });

      it("refuses a kept trusted-import session's batches once its import committed or rolled back", async () => {
        const backend = context.getBackend();
        const trustedImport = backend.trustedImport;
        expect({
          driver: context.driver,
          trustedImport: trustedImport !== undefined,
        }).toEqual({
          driver: context.driver,
          trustedImport: TRUSTED_IMPORT_DRIVERS.has(context.driver),
        });
        if (trustedImport === undefined) return;
        const graphId = buildGraph().id;

        const committed = await trustedImport((session) =>
          Promise.resolve(session),
        );
        const abort = new Error("abort the import");
        let rolledBack: TrustedImportSession | undefined;
        await expect(
          trustedImport((session) => {
            rolledBack = session;
            return Promise.reject(abort);
          }),
        ).rejects.toBe(abort);
        const kept = requireDefined(rolledBack);

        const afterCommit = await refusalOf(
          committed.insertNodes([importedNode(graphId, "after-commit")]),
        );
        const edgeAfterCommit = await refusalOf(
          committed.insertEdges([importedEdge(graphId, "after-commit")]),
        );
        const afterRollback = await refusalOf(
          kept.insertNodes([importedNode(graphId, "after-rollback")]),
        );
        // An empty batch issues no statement, and is refused all the same.
        const emptyAfterCommit = await refusalOf(committed.insertNodes([]));
        const emptyEdgesAfterRollback = await refusalOf(kept.insertEdges([]));
        // Issued while the next transaction on the connection is open, a late
        // batch must not join that transaction either.
        let insideNext: Refusal | undefined;
        await backend.transaction(async () => {
          insideNext = await refusalOf(
            kept.insertEdges([importedEdge(graphId, "inside-next")]),
          );
        });
        expect({
          afterCommit,
          edgeAfterCommit,
          afterRollback,
          emptyAfterCommit,
          emptyEdgesAfterRollback,
          insideNext,
          nodes: await countRows(backend, "nodes", graphId),
          edges: await countRows(backend, "edges", graphId),
        }).toEqual({
          afterCommit: TRANSACTION_CLOSED,
          edgeAfterCommit: TRANSACTION_CLOSED,
          afterRollback: TRANSACTION_CLOSED,
          emptyAfterCommit: TRANSACTION_CLOSED,
          emptyEdgesAfterRollback: TRANSACTION_CLOSED,
          insideNext: TRANSACTION_CLOSED,
          nodes: 0,
          edges: 0,
        });
      });

      // A callback that keeps its backend and then fails, whichever way it
      // fails: a synchronous throw from the call itself, or a rejection. The
      // runner rolls back either way, and the kept backend's next write must
      // be refused rather than reach the connection after that ROLLBACK, in
      // autocommit.
      it.each([
        ["throws synchronously", "sync"],
        ["rejects", "async"],
      ] as const)(
        "refuses a kept backend's write once a callback that %s rolled its transaction back, on every runner",
        async (_failure, mode) => {
          const backend = context.getBackend();
          const graphId = buildGraph().id;
          const abort = new Error("the callback fails");
          /** Keeps its argument, then fails the way this case says. */
          function failingCallback<TKept>(
            keep: (kept: TKept) => void,
          ): (kept: TKept) => Promise<never> {
            return (kept) => {
              keep(kept);
              if (mode === "sync") throw abort;
              return Promise.reject(abort);
            };
          }
          const outcomes: Record<string, Refusal> = {};
          const lateWrites: Record<string, Refusal> = {};

          // First: trusted import refuses a database that already holds a row.
          const trustedImport = backend.trustedImport;
          if (trustedImport !== undefined) {
            let session: TrustedImportSession | undefined;
            outcomes["trustedImport"] = await refusalOf(
              trustedImport(
                failingCallback<TrustedImportSession>((kept) => {
                  session = kept;
                }),
              ),
            );
            lateWrites["trustedImport"] = await refusalOf(
              requireDefined(session).insertNodes([
                importedNode(graphId, "after-import"),
              ]),
            );
          }

          let transactionBackend: TransactionBackend | undefined;
          outcomes["transaction"] = await refusalOf(
            backend.transaction(
              failingCallback<TransactionBackend>((kept) => {
                transactionBackend = kept;
              }),
            ),
          );
          lateWrites["transaction"] = await refusalOf(
            requireDefined(transactionBackend).insertNode(
              importedNode(graphId, "after-transaction"),
            ),
          );

          const schemaWriteTransaction = backend.schemaWriteTransaction;
          if (schemaWriteTransaction !== undefined) {
            let schemaWriteBackend: TransactionBackend | undefined;
            outcomes["schemaWriteTransaction"] = await refusalOf(
              schemaWriteTransaction(
                graphId,
                failingCallback<TransactionBackend>((kept) => {
                  schemaWriteBackend = kept;
                }),
              ),
            );
            lateWrites["schemaWriteTransaction"] = await refusalOf(
              requireDefined(schemaWriteBackend).insertNode(
                importedNode(graphId, "after-schema-write"),
              ),
            );
          }

          const runners = Object.keys(outcomes);
          expect({
            outcomes,
            lateWrites,
            nodes: await countRows(backend, "nodes", graphId),
          }).toEqual({
            outcomes: Object.fromEntries(
              runners.map((runner) => [runner, String(abort)]),
            ),
            lateWrites: Object.fromEntries(
              runners.map((runner) => [runner, TRANSACTION_CLOSED]),
            ),
            nodes: 0,
          });
        },
      );

      // The import runs on a traced connection of its own, so the order in
      // which its statements reach the pinned client is observable. On
      // node-postgres the trace records each statement as it is handed to the
      // client, so a batch that skipped the transaction's queue would show
      // before the release; postgres-js records a statement as it is written
      // to the wire, and holds each until the previous one completed, so
      // there only the order is observable.
      it.each([
        ["ROLLBACK, so none lands", "ROLLBACK"],
        ["COMMIT, so both land", "COMMIT"],
      ] as const)(
        "settles every trusted-import batch the callback left running before its %s",
        async (_outcome, frameEnd) => {
          const backend = context.getBackend();
          if (!HELD_STATEMENT_DRIVERS.has(context.driver)) return;
          const graphId = buildGraph().id;
          const traced = await context.openTracedConnection([
            prefixedTableNames(`hz_held_import_${graphCounter}`),
          ]);
          const importBackend = requireDefined(traced.backends[0]);
          const trustedImport = requireDefined(importBackend.trustedImport);
          const removeTrigger = await installHeldInsertTrigger(
            importBackend,
            graphId,
          );
          const holding = createGate();
          const release = createGate();
          // Another session holds the lock the trigger waits for, so the first
          // batch stays on the wire until the test releases it.
          const holder = backend.transaction(async (tx) => {
            await tx.execute(
              asCompiledRowsSql(
                sql`SELECT pg_advisory_xact_lock(${HELD_INSERT_LOCK_KEY})`,
              ),
            );
            holding.open();
            await release.opened;
          });
          try {
            await holding.opened;
            traced.reset();
            const abort = new Error("abort the import");
            let held: Promise<Status> = Promise.resolve("rejected");
            let queued: Promise<Status> = Promise.resolve("rejected");
            let callbackReturned = false;
            const imported = statusOf(
              trustedImport((session) => {
                held = statusOf(
                  session.insertNodes([importedNode(graphId, HELD_INSERT_ID)]),
                );
                // Queued behind the held batch on the transaction's statement
                // queue: without the queue it would reach the client while the
                // held batch is on the wire, and without the drain after the
                // ROLLBACK, in autocommit.
                queued = statusOf(
                  session.insertNodes([importedNode(graphId, "queued")]),
                );
                callbackReturned = true;
                return frameEnd === "ROLLBACK" ?
                    Promise.reject(abort)
                  : Promise.resolve();
              }),
            );
            // Wait until the callback has rejected and the held batch has
            // reached the client: the import cannot settle while it is held.
            await waitUntil(
              () =>
                callbackReturned &&
                importStatementsOf(traced.statements(), graphId).length > 0,
            );
            const settledWhileHeld = await hasSettled(imported);
            const reachedBeforeRelease = importStatementsOf(
              traced.statements(),
              graphId,
            );
            release.open();
            await holder;
            const importOutcome = await imported;
            expect({
              settledWhileHeld,
              reachedBeforeRelease,
              reached: importStatementsOf(traced.statements(), graphId),
              imported: importOutcome,
              held: await held,
              queued: await queued,
              nodes: await countRows(importBackend, "nodes", graphId),
            }).toEqual({
              settledWhileHeld: false,
              reachedBeforeRelease: [`insert ${HELD_INSERT_ID}`],
              reached: [`insert ${HELD_INSERT_ID}`, "insert queued", frameEnd],
              imported: frameEnd === "ROLLBACK" ? "rejected" : "fulfilled",
              held: "fulfilled",
              queued: "fulfilled",
              nodes: frameEnd === "ROLLBACK" ? 0 : 2,
            });
          } finally {
            release.open();
            await holder;
            await removeTrigger();
            await traced.close();
          }
        },
      );

      // Known defect on SQLite (see ENGINE_ENDED_ON_SQLITE): kept as the
      // reproduction for the design that follows.
      it("refuses a write the callback issues after the engine ended its transaction, and saves nothing", async () => {
        const graph = buildGraph();
        const backend = context.getBackend();
        const [store] = await createStoreWithSchema(graph, backend);
        const removeTrigger = await installEngineRollbackTrigger(
          backend,
          graph.id,
        );
        try {
          let failed: Refusal | undefined;
          let later: Refusal | undefined;
          const transaction = await refusalOf(
            store.transaction(async (tx) => {
              await tx.nodes.HzItem.create({ label: "first" }, { id: "first" });
              // The callback catches the statement's failure and carries on.
              failed = await refusalOf(
                tx.nodes.HzItem.create(
                  { label: ENGINE_ROLLBACK_ID },
                  { id: ENGINE_ROLLBACK_ID },
                ),
              );
              later = await refusalOf(
                tx.nodes.HzItem.create({ label: "later" }, { id: "later" }),
              );
            }),
          );
          expectOnLane(
            context,
            {
              failed: failed !== undefined && !isFulfilled(failed),
              later: typedOutcome(later),
              transaction: typedOutcome(transaction),
              nodes: await countRows(backend, "nodes", graph.id),
            },
            {
              failed: true,
              later: ENGINE_ROLLBACK_LATER_REFUSAL[context.driver],
              transaction: "TransactionRolledBackError",
              nodes: 0,
            },
            [
              {
                label: ENGINE_ENDED_ON_SQLITE,
                on: { driver: ["better-sqlite3"] },
                // The later write autocommits; COMMIT then finds no
                // transaction.
                today: {
                  failed: true,
                  later: "fulfilled",
                  transaction: "untyped driver error",
                  nodes: 1,
                },
              },
              {
                label: ENGINE_ENDED_ON_SQLITE,
                on: { driver: ["libsql"] },
                today: {
                  failed: true,
                  later: "untyped driver error",
                  transaction: "untyped driver error",
                  nodes: 0,
                },
              },
            ],
          );
        } finally {
          await removeTrigger();
        }
      });

      it("refuses a sibling write submitted in the same turn as the failure that ended its transaction, and saves nothing", async () => {
        const graphId = buildGraph().id;
        const backend = context.getBackend();
        const removeTrigger = await installEngineRollbackTrigger(
          backend,
          graphId,
        );
        try {
          const statements: Record<string, Promise<Refusal>> = {};
          const transaction = await refusalOf(
            backend.transaction(async (tx) => {
              await tx.insertNode(importedNode(graphId, "first"));
              // Both submitted before either settles.
              statements["failing"] = refusalOf(
                tx.insertNode(importedNode(graphId, ENGINE_ROLLBACK_ID)),
              );
              statements["sibling"] = refusalOf(
                tx.insertNode(importedNode(graphId, "sibling")),
              );
              await Promise.all(Object.values(statements));
            }),
          );
          const sibling = await requireDefined(statements["sibling"]);
          expectOnLane(
            context,
            {
              failed: !isFulfilled(await requireDefined(statements["failing"])),
              sibling: typedOutcome(sibling),
              transaction: isFulfilled(transaction) ? "fulfilled" : "rejected",
              nodes: await countRows(backend, "nodes", graphId),
            },
            {
              failed: true,
              sibling: ENGINE_ROLLBACK_LATER_REFUSAL[context.driver],
              transaction: "rejected",
              nodes: 0,
            },
            [
              {
                label: ENGINE_ENDED_ON_SQLITE,
                on: { driver: ["better-sqlite3"] },
                // The sibling runs after the trigger ended the transaction,
                // in autocommit.
                today: {
                  failed: true,
                  sibling: "fulfilled",
                  transaction: "rejected",
                  nodes: 1,
                },
              },
              {
                label: ENGINE_ENDED_ON_SQLITE,
                on: { driver: ["libsql"] },
                today: {
                  failed: true,
                  sibling: "untyped driver error",
                  transaction: "rejected",
                  nodes: 0,
                },
              },
            ],
          );
        } finally {
          await removeTrigger();
        }
      });

      // Known defect on SQLite: the caller's own COMMIT through the native
      // handle ended the transaction, and the callback then failed with an
      // error the Store retries. Nothing observes that the attempt's writes
      // already committed.
      it("does not replay a callback whose retryable error followed a commit through the native handle", async () => {
        const backend = context.getBackend();
        if (backend.dialect !== "sqlite") return;
        const graph = buildGraph();
        const [store] = await createAdapterStoreWithSchema(graph, backend);
        let attempts = 0;
        const transaction = await refusalOf(
          store.transaction(
            async (tx) => {
              attempts += 1;
              const id = `attempt-${attempts}`;
              await tx.nodes.HzItem.create({ label: id }, { id });
              const native = requireDefined(
                (tx as Readonly<{ sql?: unknown }>).sql,
              ) as Readonly<{ run: (query: SQL) => unknown }>;
              await native.run(drizzleSql.raw("COMMIT"));
              // An error the Store classifies as a transaction conflict.
              throw Object.assign(new Error("could not serialize access"), {
                code: "40001",
              });
            },
            { retry: { attempts: 2 } },
          ),
        );
        expectOnLane(
          context,
          {
            attempts,
            transaction: typedOutcome(transaction),
            nodes: await countRows(backend, "nodes", graph.id),
          },
          {
            attempts: 1,
            transaction: "TransactionOutcomeUnknownError",
            nodes: 1,
          },
          [
            {
              label: RETRY_AFTER_NATIVE_COMMIT,
              on: { driver: ["better-sqlite3"] },
              // The callback is replayed, and both attempts' rows stay
              // committed.
              today: {
                attempts: 2,
                transaction: "TransactionConflictError",
                nodes: 2,
              },
            },
            {
              label: RETRY_AFTER_NATIVE_COMMIT,
              on: { driver: ["libsql"] },
              // TypeGraph's COMMIT on the closed driver transaction fails, so
              // the attempt is not replayed; the row it wrote stays
              // committed and the outcome is the driver error.
              today: {
                attempts: 1,
                transaction: "untyped driver error",
                nodes: 1,
              },
            },
          ],
        );
      });

      it("refuses vector index creation through a transaction backend, open or ended, and creates no storage", async () => {
        const handle = await context.createSerializedBackend();
        try {
          const backend = handle.backend;
          const strategy = backend.vectorStrategy;
          expect({
            driver: context.driver,
            vector: strategy !== undefined,
          }).toEqual({
            driver: context.driver,
            vector: VECTOR_DRIVERS.has(context.driver),
          });
          if (strategy === undefined) return;
          const graph = buildGraph();
          await createStoreWithSchema(graph, backend);
          // A slot no schema declares, so nothing has materialized it.
          const params = {
            graphId: graph.id,
            nodeKind: "HzUndeclared",
            fieldPath: "embedding",
            dimensions: 3,
            metric: "cosine",
            indexType:
              requireDefined(backend.capabilities.vector).indexTypes[0] ??
              "none",
          } as const;
          let escaped: TransactionBackend | undefined;
          const whileOpen = await backend.transaction((tx) => {
            escaped = tx;
            return refusalOf(requireDefined(tx.createVectorIndex)(params));
          });
          const afterEnd = await refusalOf(
            requireDefined(requireDefined(escaped).createVectorIndex)(params),
          );
          expect({
            whileOpen,
            afterEnd,
            storage: await relationExists(
              backend,
              strategy.tableName(graph.id, params.nodeKind, params.fieldPath),
            ),
          }).toEqual({
            whileOpen: VECTOR_INDEX_ADMINISTRATION_REFUSAL,
            afterEnd: VECTOR_INDEX_ADMINISTRATION_REFUSAL,
            storage: false,
          });
        } finally {
          await handle.close();
        }
      });
    });
  });
}
