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
import { setImmediate as nextEventLoopTurn } from "node:timers/promises";
import { inspect, isDeepStrictEqual } from "node:util";

import type { Database as BetterSqlite3 } from "better-sqlite3";
import { sql as drizzleSql } from "drizzle-orm";
import { drizzle as drizzleBetterSqlite3 } from "drizzle-orm/better-sqlite3";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import {
  asNodeId,
  createAdapterStoreWithSchema,
  createStore,
  createStoreWithSchema,
  defineEdge,
  defineGraph,
  defineNode,
  partOf,
  searchable,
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
  TransactionBackend,
} from "../../../src/backend/types";
import {
  TransactionCallRefusedError,
  TransactionDoomedError,
  TypeGraphError,
  UnsupportedBackendCapabilityError,
  ValidationError,
} from "../../../src/errors";
import { defineGraphExtension } from "../../../src/graph-extension";
import { branch } from "../../../src/graph-merge/branch";
import {
  applyMergePlanInTransaction,
  planMerge,
} from "../../../src/graph-merge/merge";
import { asBranchId } from "../../../src/graph-merge/types";
import { createSqlSchema } from "../../../src/query/compiler/schema";
import { sql } from "../../../src/query/sql-fragment";
import {
  asCompiledRowsSql,
  asCompiledStatementSql,
} from "../../../src/query/sql-intent";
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
import { readRecordedClock } from "../../../src/store/recorded-capture/clock";
import { transactionReviveNode } from "../../../src/store/runtime-port";
import type { StoreHooks } from "../../../src/store/types";
import { requireDefined } from "../../../src/utils/presence";
import { unwrap } from "../../../src/utils/result";
import { createGate, type Gate } from "../../concurrency-utils";
import {
  expectObservation,
  type KnownDefect,
} from "../../helpers/known-defect";
import {
  savepointUnitChild,
  savepointUnitEntry,
  unitMayOpen,
} from "../../helpers/savepoint-unit";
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
  table: "nodes" | "recordedNodes" | "recordedAnchors",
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
 * Observes a transaction-scoped backend call with its arguments and position in the trace.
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
  before?: Readonly<Partial<Record<string, AfterMember>>>;
  after?: Readonly<Partial<Record<string, AfterMember>>>;
}>;

/** One transaction-scoped backend member call, rendered with its arguments. */
export type TracedCall = Readonly<{ member: string; rendered: string }>;

/**
 * `backend`, whose transactions hand out a decorated transaction backend:
 * every member call is appended to `calls`, and to `trace` with its
 * arguments rendered. Optional hooks run before and after forwarding the call.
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
        const before = options.before?.[key];
        if (before !== undefined) await before(args, index);
        const result: unknown = await (
          member as (...memberArguments: unknown[]) => Promise<unknown>
        ).apply(target, args);
        await options.after?.[key]?.(args, index);
        return result;
      };
    }
    // Each traced method delegates its original arguments, including held reads and row predicates.
    return deriveBackend(target, {
      ...overrides,
      capabilities: target.capabilities,
    });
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
export function callerTransactionBackendOn(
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
    it("row 5: a caught fulltext sidecar reply failure restores the searchable node", async () => {
      const HzSearch = defineNode("HzSearch", {
        schema: z.object({ title: searchable({ language: "english" }) }),
      });
      const graph = defineGraph({
        id: buildGraph().id,
        nodes: { HzSearch: { type: HzSearch } },
        edges: {},
      });
      const failure = new Error("injected fulltext delete reply failure");
      let armed = false;
      let sidecarDeleted = false;
      const gated = gatedBackend(context.getBackend(), {
        after: {
          deleteFulltext: () => {
            if (!armed) return;
            sidecarDeleted = true;
            throw failure;
          },
        },
      });
      const [store] = await createStoreWithSchema(graph, gated.backend);
      const item = await store.nodes.HzSearch.create({
        title: "Climate report",
      });
      const matches = () =>
        store
          .query()
          .from("HzSearch", "item")
          .whereNode("item", (node) => node.$fulltext.matches("climate", 10))
          .select((row) => row.item)
          .execute();
      expect(await matches()).toHaveLength(1);
      await expect(
        store.transaction(async (tx) => {
          armed = true;
          try {
            await expect(tx.nodes.HzSearch.delete(item.id)).rejects.toBe(
              failure,
            );
          } finally {
            armed = false;
          }
          await expect(tx.nodes.HzSearch.count()).rejects.toMatchObject({
            code: "TRANSACTION_DOOMED",
            cause: failure,
          });
        }),
      ).rejects.toMatchObject({ code: "TRANSACTION_DOOMED", cause: failure });
      expect(sidecarDeleted).toBe(true);
      expect(await store.nodes.HzSearch.getById(item.id)).toMatchObject({
        title: "Climate report",
      });
      expect(await matches()).toHaveLength(1);
    });

    it("row 5: a caught identity detach reply failure restores the assertion and node", async () => {
      const graph = defineGraph({
        id: buildGraph().id,
        nodes: { HzNote: { type: HzNote } },
        edges: {},
        identity: { sameIdAcrossKinds: "ignore" },
      });
      const failure = new Error("injected identity detach reply failure");
      let armed = false;
      let assertionEndWritten = false;
      const gated = gatedBackend(context.getBackend(), {
        after: {
          executeStatement: (_args, index) => {
            const statement = gated.trace[index]?.rendered;
            if (
              !armed ||
              statement === undefined ||
              !statement.includes("ended_by_kind") ||
              !statement.includes("UPDATE")
            )
              return;
            assertionEndWritten = true;
            throw failure;
          },
        },
      });
      const [store] = await createStoreWithSchema(graph, gated.backend);
      const first = await store.nodes.HzNote.create({ body: "first" });
      const second = await store.nodes.HzNote.create({ body: "second" });
      const left = { kind: "HzNote", id: first.id } as const;
      const right = { kind: "HzNote", id: second.id } as const;
      await store.identity.assertSame(left, right);
      const originalAssertions = await store.identity.assertionsOf(left);
      expect(originalAssertions).toHaveLength(1);
      await expect(
        store.transaction(async (tx) => {
          armed = true;
          try {
            await expect(tx.nodes.HzNote.delete(first.id)).rejects.toBe(
              failure,
            );
          } finally {
            armed = false;
          }
          await expect(tx.nodes.HzNote.count()).rejects.toMatchObject({
            code: "TRANSACTION_DOOMED",
            cause: failure,
          });
        }),
      ).rejects.toMatchObject({ code: "TRANSACTION_DOOMED", cause: failure });
      expect(assertionEndWritten).toBe(true);
      expect(await store.nodes.HzNote.getById(first.id)).toMatchObject({
        body: "first",
      });
      expect(await store.identity.assertionsOf(left)).toEqual(
        originalAssertions,
      );
    });

    it.each(["first reply", "claim release"] as const)(
      "row 5: a caught soft delete failure at %s leaves no partial write",
      async (leg) => {
        const graph = buildGraph();
        const failure = new Error("injected row 5 refusal");
        let armed = false;
        const fail = () => {
          if (!armed) return;
          throw failure;
        };
        const gated = gatedBackend(context.getBackend(), {
          ...(leg === "first reply" ?
            { after: { deleteNode: fail } }
          : { before: { releaseUniquesByOwner: fail } }),
        });
        const [store] = await createStoreWithSchema(graph, gated.backend);
        const row = await store.nodes.HzItem.create({ label: "held" });
        let caught: unknown;
        let subsequent: unknown;
        const outer = await store
          .transaction(async (tx) => {
            armed = true;
            try {
              caught = await tx.nodes.HzItem.delete(row.id).catch(
                (error: unknown) => error,
              );
            } finally {
              armed = false;
            }
            subsequent = await tx.nodes.HzItem.count().catch(
              (error: unknown) => error,
            );
            return "callback returned";
          })
          .catch((error: unknown) => error);
        expect(caught).toBe(failure);
        const live = await store.nodes.HzItem.getById(row.id);
        const claims = await liveClaims(context.getBackend(), graph.id, [
          row.id,
        ]);
        expect({
          label: live?.label,
          claims: claims[row.id],
          outer:
            typeof outer === "string" ? outer
            : outer instanceof TransactionDoomedError ? outer.code
            : outer,
          subsequent:
            typeof subsequent === "number" ? subsequent
            : subsequent instanceof TransactionDoomedError ? subsequent.code
            : subsequent,
        }).toEqual(
          outer === "callback returned" ?
            { label: "held", claims: 1, outer, subsequent: 1 }
          : {
              label: "held",
              claims: 1,
              outer: "TRANSACTION_DOOMED",
              subsequent: "TRANSACTION_DOOMED",
            },
        );
      },
    );

    it("row 5: an owned savepoint rolls back a caught mutation failure before reuse", async () => {
      const backend = context.getBackend();
      const graph = buildGraph();
      const failure = new Error("injected failure after tombstone");
      let armed = false;
      const gated = gatedBackend(backend, {
        after: {
          deleteNode: () => {
            if (armed) throw failure;
          },
        },
      });
      const [store] = await createStoreWithSchema(graph, gated.backend);
      const row = await store.nodes.HzItem.create({ label: "held" });
      await store.transaction(async (tx) => {
        const [operation, target] = savepointUnitEntry(tx);
        await expect(
          runRecordedTransactionSavepoint(
            operation,
            target,
            savepointStatements(backend),
            "hazard_row_5",
            async () => {
              armed = true;
              try {
                const child = savepointUnitChild(tx, operation);
                await expect(child.nodes.HzItem.delete(row.id)).rejects.toBe(
                  failure,
                );
              } finally {
                armed = false;
              }
              const child = savepointUnitChild(tx, operation);
              const mark = gated.trace.length;
              await expect(child.nodes.HzItem.count()).rejects.toMatchObject({
                code: "TRANSACTION_DOOMED",
                cause: failure,
              });
              await expect(
                tx.nodes.HzNote.create({ body: "unrelated" }),
              ).rejects.toMatchObject({
                code: "TRANSACTION_CALL_REFUSED",
              });
              expect(gated.trace.slice(mark)).toEqual([]);
              return { action: "release", value: undefined };
            },
          ),
        ).rejects.toBe(failure);
        await tx.nodes.HzNote.create(
          { body: "after recovery" },
          { id: "after" },
        );
      });
      const live = await store.nodes.HzItem.getById(row.id);
      const claims = await liveClaims(backend, graph.id, [row.id]);
      expect(live?.label).toBe("held");
      expect(claims[row.id]).toBe(1);
      expect(await ids(() => store.nodes.HzNote.find())).toEqual(["after"]);
    });

    it("row 5: a validation refusal has no effect and ordinary sibling writes can commit", async () => {
      const [store] = await createStoreWithSchema(
        buildGraph(),
        context.getBackend(),
      );
      const outcome = await store.transaction(async (tx) => {
        const invalid = tx.nodes.HzItem.create({ label: 0 as never }).catch(
          (error: unknown) => error,
        );
        const coworkers = Promise.all([
          tx.nodes.HzNote.create({ body: "first" }, { id: "first" }),
          tx.nodes.HzNote.create({ body: "second" }, { id: "second" }),
        ]);
        await coworkers;
        return invalid;
      });
      expect(outcome).toBeInstanceOf(ValidationError);
      expect(await ids(() => store.nodes.HzNote.find())).toEqual([
        "first",
        "second",
      ]);
    });

    it("row 5: caught reopen failure restores the tombstone and released claim", async () => {
      const backend = context.getBackend();
      const graph = buildGraph();
      const failure = new Error("injected reopen reply failure");
      let armed = false;
      const gated = gatedBackend(backend, {
        after: {
          updateNode: () => {
            if (armed) throw failure;
          },
        },
      });
      const [store] = await createStoreWithSchema(graph, gated.backend);
      const row = await store.nodes.HzItem.create({ label: "reopen" });
      await store.nodes.HzItem.delete(row.id);

      const transaction = store.transaction(async (tx) => {
        armed = true;
        const refused = await transactionReviveNode(tx, {
          kind: "HzItem",
          id: row.id,
        }).catch((error: unknown) => error);
        armed = false;
        expect(refused).toBe(failure);
        await expect(tx.nodes.HzItem.count()).rejects.toMatchObject({
          code: "TRANSACTION_DOOMED",
          cause: failure,
        });
      });
      await expect(transaction).rejects.toMatchObject({
        code: "TRANSACTION_DOOMED",
        cause: failure,
      });
      expect(await store.nodes.HzItem.getById(row.id)).toBeUndefined();
      const claimsAfterRollback = await liveClaims(backend, graph.id, [row.id]);
      expect(claimsAfterRollback[row.id]).toBe(0);

      await store.transaction((tx) =>
        transactionReviveNode(tx, { kind: "HzItem", id: row.id }),
      );
      expect(await store.nodes.HzItem.getById(row.id)).toMatchObject({
        label: "reopen",
      });
      const claimsAfterRevival = await liveClaims(backend, graph.id, [row.id]);
      expect(claimsAfterRevival[row.id]).toBe(1);
    });

    it("row 5: a transactionless portable delete refuses a multi-step mutation before its tombstone", async () => {
      const root = context.getBackend();
      const graph = buildGraph();
      const [seed] = await createStoreWithSchema(graph, root);
      const constrained = await seed.nodes.HzItem.create({ label: "held" });
      const simple = await seed.nodes.HzNote.create({ body: "ordinary" });
      const calls: string[] = [];
      const withoutTransactions = deriveBackend(root, {
        capabilities: {
          ...root.capabilities,
          execution: {
            ...root.capabilities.execution,
            interactiveTransactions: false,
          },
        },
        async deleteNode(params) {
          calls.push(params.id);
          await root.deleteNode(params);
        },
      });
      const store = createStore(graph, withoutTransactions);
      await expect(
        store.nodes.HzItem.delete(constrained.id),
      ).rejects.toBeInstanceOf(UnsupportedBackendCapabilityError);
      expect(calls).toEqual([]);
      expect(await seed.nodes.HzItem.getById(constrained.id)).toMatchObject({
        label: "held",
      });
      const claims = await liveClaims(root, graph.id, [constrained.id]);
      expect(claims[constrained.id]).toBe(1);
      await store.nodes.HzNote.delete(simple.id);
      expect(calls).toEqual([simple.id]);
      expect(await seed.nodes.HzNote.getById(simple.id)).toBeUndefined();
    });

    it.for(["delete", "hardDelete"] as const)(
      "row 5: caught %s cascade failure restores the earlier part and attachment",
      async (verb) => {
        const root = context.getBackend();
        const attachment = defineEdge("hzAttachment", { schema: z.object({}) });
        const graph = defineGraph({
          id: "row5_composition_cascade",
          nodes: { HzItem: { type: HzItem }, HzNote: { type: HzNote } },
          edges: {
            hzAttachment: {
              type: attachment,
              from: [HzItem],
              to: [HzNote],
              cardinality: "one",
            },
          },
          ontology: [
            partOf(HzItem, HzNote, { via: attachment, existence: "optional" }),
          ],
        });
        const failure = new Error("injected before deleting the whole");
        let armed = false;
        let completedPart = false;
        const member = verb === "delete" ? "deleteNode" : "hardDeleteNode";
        const gated = gatedBackend(root, {
          before: {
            [member]: ([params]) => {
              if (
                armed &&
                Reflect.get(
                  requireDefined(params as object | undefined),
                  "id",
                ) === "row5-whole"
              )
                throw failure;
            },
          },
          after: {
            [member]: ([params]) => {
              if (
                armed &&
                Reflect.get(
                  requireDefined(params as object | undefined),
                  "id",
                ) === "row5-part"
              )
                completedPart = true;
            },
          },
        });
        const [store] = await createStoreWithSchema(graph, gated.backend);
        const part = await store.nodes.HzItem.create(
          { label: "part" },
          { id: "row5-part" },
        );
        const whole = await store.nodes.HzNote.create(
          { body: "whole" },
          { id: "row5-whole" },
        );
        const edge = await store.edges.hzAttachment.create(part, whole, {});
        await expect(
          store.transaction(async (tx) => {
            armed = true;
            await expect(tx.nodes.HzNote[verb](whole.id)).rejects.toBe(failure);
            armed = false;
          }),
        ).rejects.toMatchObject({ code: "TRANSACTION_DOOMED", cause: failure });
        expect(completedPart).toBe(true);
        expect(await store.nodes.HzItem.getById(part.id)).toMatchObject({
          label: "part",
        });
        expect(await store.nodes.HzNote.getById(whole.id)).toMatchObject({
          body: "whole",
        });
        expect(await store.edges.hzAttachment.getById(edge.id)).toMatchObject({
          id: edge.id,
        });
        await store.nodes.HzNote[verb](whole.id);
        await expect(
          store.nodes.HzItem.getById(part.id),
        ).resolves.toBeUndefined();
      },
    );

    it("row 5: caught constrained edge hardDelete cleanup failure restores the edge", async () => {
      const attachment = defineEdge("hzAttachment", { schema: z.object({}) });
      const graph = defineGraph({
        id: "row5_hard_delete_edge",
        nodes: { HzItem: { type: HzItem }, HzNote: { type: HzNote } },
        edges: {
          hzAttachment: {
            type: attachment,
            from: [HzItem],
            to: [HzNote],
            cardinality: "one",
          },
        },
      });
      const failure = new Error("injected after deleting the constrained edge");
      let armed = false;
      let removed = false;
      const gated = gatedBackend(context.getBackend(), {
        after: {
          hardDeleteEdge: () => {
            if (armed) removed = true;
          },
        },
        before: {
          purgeEdgeClaims: () => {
            if (armed) throw failure;
          },
        },
      });
      const [store] = await createStoreWithSchema(graph, gated.backend);
      const part = await store.nodes.HzItem.create({ label: "part" });
      const whole = await store.nodes.HzNote.create({ body: "whole" });
      const edge = await store.edges.hzAttachment.create(part, whole, {});
      let caught: unknown;
      let subsequent: unknown;
      const outcome = await store
        .transaction(async (tx) => {
          armed = true;
          try {
            caught = await tx.edges.hzAttachment
              .hardDelete(edge.id)
              .catch((error: unknown) => error);
          } finally {
            armed = false;
          }
          subsequent = await tx.nodes.HzNote.count().catch(
            (error: unknown) => error,
          );
        })
        .catch((error: unknown) => error);
      expect(removed).toBe(true);
      expect(caught).toBe(failure);
      expect(subsequent).toMatchObject({
        code: "TRANSACTION_DOOMED",
        cause: failure,
      });
      expect(outcome).toMatchObject({
        code: "TRANSACTION_DOOMED",
        cause: failure,
      });
      await expect(
        store.edges.hzAttachment.getById(edge.id),
      ).resolves.toMatchObject({ id: edge.id });
      await store.edges.hzAttachment.hardDelete(edge.id);
      await expect(
        store.edges.hzAttachment.getById(edge.id),
      ).resolves.toBeUndefined();
    });

    it("row 5: bulk hardDelete refuses incapable profiles before dispatch", async () => {
      const root = context.getBackend();
      const links = defineEdge("hzLinks", { schema: z.object({}) });
      const graph = defineGraph({
        id: "row5_bulk_hard_delete",
        nodes: { HzItem: { type: HzItem }, HzNote: { type: HzNote } },
        edges: {
          hzLinks: {
            type: links,
            from: [HzItem],
            to: [HzNote],
            cardinality: "many",
          },
        },
      });
      const [seed] = await createStoreWithSchema(graph, root);
      const part = await seed.nodes.HzItem.create({ label: "part" });
      const first = await seed.nodes.HzNote.create({ body: "first" });
      const second = await seed.nodes.HzNote.create({ body: "second" });
      const linked = await seed.nodes.HzNote.create({ body: "linked" });
      const left = await seed.edges.hzLinks.create(part, linked, {});
      const otherLinked = await seed.nodes.HzNote.create({
        body: "other linked",
      });
      const right = await seed.edges.hzLinks.create(part, otherLinked, {});
      const calls: string[] = [];
      const transactionless = deriveBackend(root, {
        capabilities: {
          ...root.capabilities,
          execution: {
            ...root.capabilities.execution,
            interactiveTransactions: false,
          },
        },
        async hardDeleteNode(params) {
          calls.push("hardDeleteNode");
          await root.hardDeleteNode(params);
        },
        async hardDeleteEdge(params) {
          calls.push("hardDeleteEdge");
          return root.hardDeleteEdge(params);
        },
        async hardDeleteNodesBatch(params) {
          calls.push("hardDeleteNodesBatch");
          return requireDefined(root.hardDeleteNodesBatch)(params);
        },
        async hardDeleteEdgesBatch(params) {
          calls.push("hardDeleteEdgesBatch");
          return requireDefined(root.hardDeleteEdgesBatch)(params);
        },
      });
      const direct = createStore(graph, transactionless);
      await expect(
        direct.nodes.HzNote.hardDelete(first.id),
      ).rejects.toBeInstanceOf(UnsupportedBackendCapabilityError);
      await expect(
        direct.nodes.HzNote.bulkHardDelete([first.id, second.id]),
      ).rejects.toBeInstanceOf(UnsupportedBackendCapabilityError);
      await expect(
        direct.edges.hzLinks.bulkHardDelete([left.id, right.id]),
      ).rejects.toBeInstanceOf(UnsupportedBackendCapabilityError);
      expect(calls).toEqual([]);
      await direct.edges.hzLinks.bulkHardDelete([left.id]);
      expect(calls).toEqual(["hardDeleteEdge"]);

      const gated = gatedBackend(root, { withoutTransactionStatements: true });
      const narrowed = createStore(graph, gated.backend);
      // `gatedBackend` decorates `getNodes`/`getEdges`, which are effect-bearing
      // under CONTRACT.md Terms + G2; refusing after calling a decorated member
      // therefore dooms the transaction at settlement.
      await expect(
        narrowed.transaction(async (tx) => {
          const mark = gated.calls.length;
          expect(
            await refusalOf(
              tx.nodes.HzNote.bulkHardDelete([first.id, second.id]),
            ),
          ).toEqual(STATEMENT_EXECUTION_REFUSAL);
          expect(
            gated.calls
              .slice(mark)
              .filter((call) => call.startsWith("hardDelete")),
          ).toEqual([]);
        }),
      ).rejects.toBeInstanceOf(TransactionDoomedError);
      await expect(
        narrowed.transaction(async (tx) => {
          const mark = gated.calls.length;
          expect(
            await refusalOf(tx.edges.hzLinks.bulkHardDelete([right.id])),
          ).toEqual(STATEMENT_EXECUTION_REFUSAL);
          expect(
            gated.calls
              .slice(mark)
              .filter((call) => call.startsWith("hardDelete")),
          ).toEqual([]);
        }),
      ).rejects.toBeInstanceOf(TransactionDoomedError);
      // On an undecorated target lacking only `executeStatement`, the bundled
      // pre-reads remain side-effect-free, so both refusals keep the
      // transaction usable (CONTRACT.md G1).
      const undecoratedNarrowed = createStore(
        graph,
        deriveBackend(root, {
          transaction: (callback, options) =>
            root.transaction(
              (raw) =>
                callback(
                  projectBackendWithout(raw, [
                    "executeStatement",
                  ]) as unknown as TransactionBackend,
                ),
              options,
            ),
        }),
      );
      await undecoratedNarrowed.transaction(async (tx) => {
        expect(
          await refusalOf(
            tx.nodes.HzNote.bulkHardDelete([first.id, second.id]),
          ),
        ).toEqual(STATEMENT_EXECUTION_REFUSAL);
        expect(
          await refusalOf(tx.edges.hzLinks.bulkHardDelete([right.id])),
        ).toEqual(STATEMENT_EXECUTION_REFUSAL);
        await expect(tx.nodes.HzNote.count()).resolves.toBe(4);
      });
      await expect(
        seed.edges.hzLinks.getById(left.id),
      ).resolves.toBeUndefined();
      await expect(seed.edges.hzLinks.getById(right.id)).resolves.toMatchObject(
        { id: right.id },
      );
    });

    it.for(["node", "edge"] as const)(
      "row 5: adopted %s bulkHardDelete rolls back when the revision reply fails",
      async (entity) => {
        const root = context.getBackend();
        const links = defineEdge("hzLinks", { schema: z.object({}) });
        const graph = defineGraph({
          id: "row5_hard_delete_revision",
          nodes: {
            HzItem: { type: HzItem },
            HzNote: { type: HzNote, onDelete: "cascade" },
          },
          edges: {
            hzLinks: {
              type: links,
              from: [HzItem],
              to: [HzNote],
              cardinality: "one",
            },
          },
        });
        const failure = new Error("injected after revision statement");
        let armed = false;
        let applied = false;
        const adapter = deriveBackend(root, {
          adoptTransaction: (native: unknown) => {
            const target = root.adoptTransaction(native);
            const execute = requireDefined(target.executeStatement);
            return deriveBackend(target, {
              executeStatement: async (statement) => {
                await execute(statement);
                if (
                  armed &&
                  JSON.stringify(statement).includes(
                    "revision = excluded.revision",
                  )
                ) {
                  applied = true;
                  throw failure;
                }
              },
            });
          },
        });
        const [store] = await createAdapterStoreWithSchema(graph, adapter, {
          revisionTracking: true,
        });
        const part = await store.nodes.HzItem.create({ label: "part" });
        const whole = await store.nodes.HzNote.create({ body: "whole" });
        const edge = await store.edges.hzLinks.create(part, whole, {});
        const revision = await store.revisionNow();

        await root.transactionWithNative(async (_target, native) => {
          const tx = store.withTransaction(native);
          armed = true;
          try {
            const deletion =
              entity === "node" ?
                tx.nodes.HzNote.bulkHardDelete([whole.id])
              : tx.edges.hzLinks.bulkHardDelete([edge.id]);
            await expect(deletion).rejects.toBe(failure);
          } finally {
            armed = false;
          }
          await expect(
            tx.nodes.HzNote.getById(whole.id),
          ).resolves.toMatchObject({ id: whole.id });
          await expect(
            tx.edges.hzLinks.getById(edge.id),
          ).resolves.toMatchObject({ id: edge.id });
        });
        expect(applied).toBe(true);
        await expect(store.revisionNow()).resolves.toEqual(revision);
        await expect(
          store.edges.hzLinks.getById(edge.id),
        ).resolves.toMatchObject({ id: edge.id });
      },
    );

    it("row 5: caught revision failure after an adopted tombstone dooms the native generation", async () => {
      const root = context.getBackend();
      const graph = buildGraph();
      const failure = new Error("injected revision reply failure");
      let armed = false;
      let tombstoned = false;
      const gated = gatedBackend(root, {
        adoptions: true,
        after: {
          deleteNode() {
            if (armed) tombstoned = true;
          },
          executeStatement(_args, index) {
            if (
              armed &&
              tombstoned &&
              requireDefined(gated.trace[index]).rendered.includes(
                "recorded_clock",
              )
            )
              throw failure;
          },
        },
      });
      const [store] = await createAdapterStoreWithSchema(
        graph,
        gated.backend as AdapterBackend<unknown>,
        { revisionTracking: true },
      );
      const note = await store.nodes.HzNote.create({ body: "same revision" });
      const schema = createSqlSchema(root.tableNames);
      const before = await readRecordedClock(root, schema, graph.id);
      await expect(
        root.transactionWithNative(async (_target, native) => {
          const tx = store.withTransaction(native);
          armed = true;
          await expect(tx.nodes.HzNote.delete(note.id)).rejects.toBe(failure);
          armed = false;
          await expect(tx.nodes.HzNote.count()).rejects.toMatchObject({
            code: "TRANSACTION_DOOMED",
            cause: failure,
          });
        }),
      ).rejects.toMatchObject({ code: "TRANSACTION_DOOMED", cause: failure });
      expect(tombstoned).toBe(true);
      expect(await readRecordedClock(root, schema, graph.id)).toEqual(before);
      expect(await store.nodes.HzNote.getById(note.id)).toMatchObject({
        body: "same revision",
      });
    });

    describe("a re-adopted binding of a read-only transaction", () => {
      it.each(["direct", "callback"] as const)(
        "refuses a write through a %s alias before SQL",
        async (mode) => {
          const graph = buildGraph();
          const gated = gatedBackend(context.getBackend(), { adoptions: true });
          const [store] = await createAdapterStoreWithSchema(
            graph,
            gated.backend as AdapterBackend<unknown>,
          );
          const expectedRefusal = {
            error: "UnsupportedBackendCapabilityError",
            code: "UNSUPPORTED_BACKEND_CAPABILITY",
            details: { capability: "write transaction access" },
          };

          await store.transaction(
            async (tx) => {
              const native = requireDefined(
                (tx as Readonly<{ sql?: unknown }>).sql,
              );
              const exercise = async (alias: Pick<typeof tx, "nodes">) => {
                const previousCalls = gated.calls.length;
                const create = alias.nodes.HzNote.create(
                  { body: "through the alias" },
                  { id: "alias" },
                );
                expect(await refusalOf(create)).toEqual(expectedRefusal);
                expect(gated.calls.slice(previousCalls)).toEqual([]);
                expect(await alias.nodes.HzNote.count()).toBe(0);
              };
              if (mode === "direct") {
                await exercise(store.withTransaction(native));
              } else {
                await store.withRecordedTransaction(native, exercise);
              }
              expect(await tx.nodes.HzNote.count()).toBe(0);
            },
            { accessMode: "read_only" },
          );

          await store.transaction(async (tx) => {
            await tx.nodes.HzNote.create(
              { body: "next generation" },
              { id: "fresh" },
            );
          });
          expect(await ids(() => store.nodes.HzNote.find())).toEqual(["fresh"]);
        },
      );

      it.each(["success", "error"] as const)(
        "keeps native write aliases read-only while the %s callback drains an admitted read",
        (outcome) =>
          withTracedRoot(context, async (connection, adapter) => {
            const graph = buildGraph();
            const started = createGate();
            const returned = createGate();
            const release = createGate();
            const problem = new Error("read-only callback failed");
            let armed = false;
            let captured: TransactionBackend | undefined;
            const observed = deriveBackend(adapter, {
              transactionWithNative: (callback, options) =>
                adapter.transactionWithNative((backend, native) => {
                  captured = backend;
                  return callback(
                    deriveBackend(backend, {
                      async getNode(graphId, kind, id) {
                        const row = await backend.getNode(graphId, kind, id);
                        if (armed && id === "held") {
                          armed = false;
                          started.open();
                          await release.opened;
                        }
                        return row;
                      },
                    }),
                    native,
                  );
                }, options),
            });
            const [store] = await createAdapterStoreWithSchema(graph, observed);
            await store.nodes.HzNote.create({ body: "seed" }, { id: "held" });
            armed = true;
            let adopted: TransactionBackend | undefined;
            let admitted: Promise<unknown> | undefined;
            let fresh: (() => Promise<unknown>) | undefined;
            let settled = false;
            const attempt = store.transactionWithReceipt(
              openingOnReturn(returned, async (tx) => {
                const native = requireDefined(
                  (tx as Readonly<{ sql?: unknown }>).sql,
                );
                adopted = adapter.adoptTransaction(native);
                admitted = tx.nodes.HzNote.getById(asNodeId("held"));
                fresh = () => tx.nodes.HzNote.getById(asNodeId("fresh-read"));
                await started.opened;
                if (outcome === "error") throw problem;
                return "completed";
              }),
              { accessMode: "read_only" },
            );
            const settlement = attempt.then(
              (value) => {
                settled = true;
                return {
                  result: value.result,
                  writes: value.receipt.writes.total,
                };
              },
              (error: unknown) => {
                settled = true;
                return { originalError: error === problem };
              },
            );
            const callbackStarted = await Promise.race([
              returned.opened.then(() => true),
              settlement.then(() => false),
            ]);
            expect(callbackStarted).toBe(true);
            await nextEventLoopTurn();
            try {
              expect(settled).toBe(false);
              for (const [kind, backend] of [
                ["captured", requireDefined(captured)],
                ["adopted", requireDefined(adopted)],
              ] as const) {
                const id = `forbidden-${kind}`;
                const insert = requireDefined(
                  backend.insertNodesBatchReturning,
                );
                await expect(
                  insert([
                    {
                      graphId: graph.id,
                      kind: "HzNote",
                      id,
                      props: { body: "never written" },
                    },
                  ]),
                ).rejects.toMatchObject({
                  name: "UnsupportedBackendCapabilityError",
                  code: "UNSUPPORTED_BACKEND_CAPABILITY",
                  details: {
                    capability: "write transaction access",
                    accessMode: "read_only",
                  },
                });
                expect(
                  tracedStatementsMentioning(connection.statements(), id),
                ).toEqual([]);
              }
              await expect(requireDefined(fresh)()).rejects.toMatchObject({
                name: "TransactionClosedError",
                code: "TRANSACTION_CLOSED",
              });
              expect(
                tracedStatementsMentioning(
                  connection.statements(),
                  "fresh-read",
                ),
              ).toEqual([]);
            } finally {
              release.open();
              await settlement;
            }
            await expect(requireDefined(admitted)).resolves.toMatchObject({
              id: "held",
            });
            expect(await settlement).toEqual(
              outcome === "error" ?
                { originalError: true }
              : { result: "completed", writes: 0 },
            );

            await store.transaction((tx) =>
              tx.nodes.HzNote.create(
                { body: "new generation" },
                { id: "later" },
              ),
            );
            expect(await ids(() => store.nodes.HzNote.find())).toEqual([
              "held",
              "later",
            ]);
          }),
      );

      it("refuses history adoption before capturing its write fences", async () => {
        const graph = buildGraph();
        const gated = gatedBackend(context.getBackend(), { adoptions: true });
        const [plain] = await createAdapterStoreWithSchema(
          graph,
          gated.backend as AdapterBackend<unknown>,
        );
        const [history] = await createAdapterStoreWithSchema(
          graph,
          gated.backend as AdapterBackend<unknown>,
          {
            history: true,
          },
        );
        const callback = vi.fn(() => Promise.resolve());

        await plain.transaction(
          async (tx) => {
            const native = requireDefined(
              (tx as Readonly<{ sql?: unknown }>).sql,
            );
            const previousCalls = gated.calls.length;
            expect(
              await refusalOf(
                history.withRecordedTransaction(native, callback),
              ),
            ).toEqual({
              error: "UnsupportedBackendCapabilityError",
              code: "UNSUPPORTED_BACKEND_CAPABILITY",
              details: { capability: "write transaction access" },
            });
            expect(gated.calls.slice(previousCalls)).toEqual([]);
            expect(callback).not.toHaveBeenCalled();
            expect(await tx.nodes.HzNote.count()).toBe(0);
          },
          { accessMode: "read_only" },
        );
      });

      it.each(["adopted", "built", "captured"] as const)(
        "refuses a write through a %s backend while allowing reads",
        async (mode) => {
          const graph = buildGraph();
          const adapter = context.getBackend();
          let captured: TransactionBackend | undefined;
          const observed = deriveBackend(adapter, {
            transactionWithNative: (callback, options) =>
              adapter.transactionWithNative((backend, native) => {
                captured = backend;
                return callback(backend, native);
              }, options),
          });
          const [store] = await createAdapterStoreWithSchema(graph, observed);

          await store.transaction(
            async (tx) => {
              const native = requireDefined(
                (tx as Readonly<{ sql?: unknown }>).sql,
              );
              const backend =
                mode === "adopted" ? adapter.adoptTransaction(native)
                : mode === "captured" ? requireDefined(captured)
                : adapter.dialect === "sqlite" ?
                  createSqliteBackend(native as never)
                : createPostgresBackend(native as never);
              const insert = requireDefined(backend.insertNodesBatchReturning);
              const refusal = await refusalOf(
                insert([
                  {
                    graphId: graph.id,
                    kind: "HzNote",
                    id: "backend-alias",
                    props: { body: "through a backend" },
                  },
                ]),
              );
              expect(refusal).toEqual({
                error: "UnsupportedBackendCapabilityError",
                code: "UNSUPPORTED_BACKEND_CAPABILITY",
                details: { capability: "write transaction access" },
              });
              expect(
                await backend.getNode(graph.id, "HzNote", "backend-alias"),
              ).toBeUndefined();
              expect(await tx.nodes.HzNote.count()).toBe(0);
            },
            { accessMode: "read_only" },
          );

          expect(await store.nodes.HzNote.count()).toBe(0);
        },
      );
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
              await nextEventLoopTurn();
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

      it("drains a create orphaned by a rejected callback, then rolls it back with that error", async () => {
        const graph = buildGraph();
        const nodesWritten = createGate();
        const callbackReturned = createGate();
        const gated = gatedBackend(context.getBackend(), {
          after: {
            insertNodesBatchReturning: async () => {
              nodesWritten.open();
              await callbackReturned.opened;
              await nextEventLoopTurn();
            },
          },
        });
        const [store] = await createStoreWithSchema(graph, gated.backend);
        let late: Promise<Status> = Promise.resolve("rejected");
        const callbackFailure = new Error("a sibling rejects");
        const attempt = store.transaction(
          openingOnReturn(callbackReturned, async (tx) => {
            const work = tx.nodes.HzItem.bulkCreate([
              { props: { label: "n1" }, id: "n1" },
              { props: { label: "n2" }, id: "n2" },
            ]);
            late = statusOf(work);
            await Promise.all([
              work,
              nodesWritten.opened.then(() => {
                throw callbackFailure;
              }),
            ]);
          }),
        );

        await expect(attempt).rejects.toBe(callbackFailure);
        await expect(late).resolves.toBe("fulfilled");
        expect(await ids(() => store.nodes.HzItem.find())).toEqual([]);
        expect(await labelIsFree(store, "n1")).toBe(true);
      });

      it("drains an admitted read and refuses a fresh read after the callback settles", async () => {
        const graph = buildGraph();
        const reading = createGate();
        const returned = createGate();
        const resume = createGate();
        let armed = false;
        const gated = gatedBackend(context.getBackend(), {
          after: {
            getNode: async (args) => {
              if (!armed || args[2] !== "held-read") return;
              armed = false;
              reading.open();
              await resume.opened;
            },
          },
        });
        const [store] = await createStoreWithSchema(graph, gated.backend);
        await store.nodes.HzItem.create({ label: "row" }, { id: "held-read" });
        armed = true;
        let read: Promise<unknown> | undefined;
        let fresh: (() => Promise<unknown>) | undefined;
        let settled = false;
        const transaction = store
          .transaction(
            openingOnReturn(returned, async (tx) => {
              read = tx.nodes.HzItem.getById(asNodeId("held-read"));
              fresh = () => tx.nodes.HzItem.getById(asNodeId("fresh-read"));
              await reading.opened;
            }),
          )
          .finally(() => {
            settled = true;
          });

        await returned.opened;
        await nextEventLoopTurn();
        try {
          expect(settled).toBe(false);
          await expect(requireDefined(fresh)()).rejects.toMatchObject({
            name: "TransactionClosedError",
          });
          expect(statementsMentioning(gated.trace, "fresh-read")).toEqual([]);
        } finally {
          resume.open();
          await transaction;
        }
        await expect(requireDefined(fresh)()).rejects.toMatchObject({
          name: "TransactionClosedError",
          code: "TRANSACTION_CLOSED",
        });
        await expect(requireDefined(read)).resolves.toMatchObject({
          id: "held-read",
        });
      });

      it("rolls back and preserves a write failure after the callback returned", async () => {
        const graph = buildGraph();
        const writing = createGate();
        const returned = createGate();
        const lateFailure = new Error("the drained write failed");
        const gated = gatedBackend(context.getBackend(), {
          after: {
            insertNodesBatchReturning: async (args) => {
              if (!JSON.stringify(args).includes("late-failure")) return;
              writing.open();
              await returned.opened;
              await nextEventLoopTurn();
              throw lateFailure;
            },
          },
        });
        const [store] = await createStoreWithSchema(graph, gated.backend);
        let late: Promise<unknown> | undefined;
        const transaction = store.transaction(
          openingOnReturn(returned, async (tx) => {
            await tx.nodes.HzItem.create(
              { label: "earlier" },
              { id: "earlier" },
            );
            late = tx.nodes.HzItem.bulkCreate([
              { props: { label: "late-failure" }, id: "late-failure" },
            ]).catch((error: unknown) => error);
            await writing.opened;
          }),
        );

        await expect(transaction).rejects.toMatchObject({
          name: "TransactionDoomedError",
          cause: lateFailure,
        });
        await expect(requireDefined(late)).resolves.toBe(lateFailure);
        expect(await ids(() => store.nodes.HzItem.find())).toEqual([]);
      });

      it("waits for an unawaited history adoption and its flush before the native owner commits", async () => {
        const graph = buildGraph();
        const backend = context.getBackend();
        const [history] = await createAdapterStoreWithSchema(graph, backend, {
          history: true,
        });
        const written = createGate();
        const returned = createGate();
        let adoption: Promise<Status> | undefined;
        const transaction = backend.transactionWithNative(
          async (_target, native) => {
            adoption = statusOf(
              history.withRecordedTransaction(native, async (tx) => {
                await tx.nodes.HzItem.create({ label: "h1" }, { id: "h1" });
                written.open();
                await returned.opened;
                await nextEventLoopTurn();
              }),
            );
            await written.opened;
            returned.open();
          },
        );
        await transaction;
        await expect(requireDefined(adoption)).resolves.toBe("fulfilled");
        expect(await ids(() => history.nodes.HzItem.find())).toEqual(["h1"]);
        const recorded = requireDefined(await history.recordedNow());
        await expect(
          history.asOfRecorded(recorded).nodes.HzItem.getById(asNodeId("h1")),
        ).resolves.toMatchObject({ id: "h1" });
      });

      it("commits all of a bulkHardDelete cut inside its savepoint, counted, or none of it", async () => {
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
        expect(await ids(() => store.nodes.HzItem.find())).toEqual([
          "s1",
          "s2",
          "s3",
        ]);
        expect(
          await liveClaims(context.getBackend(), graph.id, ["s1", "s2"]),
        ).toEqual({ s1: 1, s2: 1 });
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
        const untouched = {
          items: ["s1", "s2", "s3"],
          claims: { s1: 1, s2: 1 },
          unhandled: [],
        };
        expectOnLane(
          context,
          acceptedOr(
            {
              transaction,
              late: await late,
              items: await ids(() => store.nodes.HzItem.find()),
              claims: await liveClaims(context.getBackend(), graph.id, [
                "s1",
                "s2",
              ]),
              unhandled,
            },
            [
              {
                transaction: { status: "fulfilled", receiptTotal: 2 },
                late: "fulfilled",
                items: ["s3"],
                claims: { s1: 0, s2: 0 },
                unhandled: [],
              },
              {
                transaction: { status: "fulfilled", receiptTotal: 0 },
                late: "rejected",
                ...untouched,
              },
              {
                transaction: { status: "rejected" },
                late: "rejected",
                ...untouched,
              },
            ],
          ),
          ACCEPTED,
        );
      });

      it("waits for a bulkHardDelete still running when the callback returns from a caught fan-out rejection", async () => {
        // The callback runs the delete beside work of its own (no TypeGraph
        // call, so nothing refuses the fan-out), catches the first rejection
        // and returns while the delete holds its savepoint. The delete
        // resumes once the transaction has settled, and its next statement
        // fails: its rollback needs the savepoint the transaction's end
        // released. A transaction that waits for the delete never settles
        // first, so the delete resumes after a bound instead.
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
        const untouched = {
          late: "rejected",
          items: ["s1", "s2", "s3"],
          claims: { s1: 1, s2: 1 },
          unhandled: [],
        } as const;
        expectOnLane(
          context,
          acceptedOr(
            {
              transaction,
              late: await late,
              items: await ids(() => store.nodes.HzItem.find()),
              claims: await liveClaims(context.getBackend(), graph.id, [
                "s1",
                "s2",
              ]),
              unhandled,
            },
            [
              {
                transaction: { status: "fulfilled", receiptTotal: 0 },
                ...untouched,
              },
              { transaction: { status: "rejected" }, ...untouched },
            ],
          ),
          ACCEPTED,
        );
      });

      it.each(["before", "after"] as const)(
        "keeps callback-close admission sealed %s the engine opens the savepoint",
        async (when) => {
          const graph = buildGraph();
          const parked = createGate();
          const resume = createGate();
          const returned = createGate();
          let armed = false;
          let parkedAtBoundary = false;
          const park = async () => {
            if (!armed) return;
            armed = false;
            parkedAtBoundary = true;
            parked.open();
            await settledOrAfter(resume, 2000);
          };
          const gated = gatedBackend(context.getBackend(), {
            after:
              when === "before" ?
                { getNodes: park, getNode: park }
              : { hardDeleteNodesBatch: park },
          });
          const [store] = await createStoreWithSchema(graph, gated.backend);
          await store.nodes.HzItem.bulkCreate([
            { props: { label: "s1" }, id: "s1" },
            { props: { label: "s2" }, id: "s2" },
            { props: { label: "s3" }, id: "s3" },
          ]);
          let admitted: Promise<Status> | undefined;
          let startLate: (() => Promise<Refusal>) | undefined;
          armed = true;
          const transaction = settlementOf(
            store.transactionWithReceipt(
              openingOnReturn(returned, async (tx) => {
                admitted = statusOf(
                  tx.nodes.HzItem.bulkHardDelete([
                    asNodeId("s1"),
                    asNodeId("s2"),
                  ]),
                );
                startLate = () =>
                  refusalOf(tx.nodes.HzItem.bulkHardDelete([asNodeId("s3")]));
                await settledOrAfter(parked, 2000);
              }),
            ),
          );
          await returned.opened;
          // Let the callback finish unwinding while the driver hook still
          // holds the pre-savepoint read or the protected delete's reply.
          await nextEventLoopTurn();
          const late = await startLate?.();
          resume.open();
          expect(parkedAtBoundary).toBe(true);
          expect(late).toMatchObject({
            error: "TransactionClosedError",
            code: "TRANSACTION_CLOSED",
          });
          const observation = {
            admitted: await admitted,
            transaction: await transaction,
            items: await ids(() => store.nodes.HzItem.find()),
            claims: await liveClaims(context.getBackend(), graph.id, [
              "s1",
              "s2",
              "s3",
            ]),
          };
          expect(
            acceptedOr(observation, [
              {
                admitted: "fulfilled",
                transaction: { status: "fulfilled", receiptTotal: 2 },
                items: ["s3"],
                claims: { s1: 0, s2: 0, s3: 1 },
              },
              {
                admitted: "rejected",
                transaction: { status: "fulfilled", receiptTotal: 0 },
                items: ["s1", "s2", "s3"],
                claims: { s1: 1, s2: 1, s3: 1 },
              },
            ]),
          ).toBe(ACCEPTED);
        },
      );

      it("never lands in the next transaction on the connection", async () => {
        await withTracedRoot(context, async (_connection, backend) => {
          const graph = buildGraph();
          const writeParked = createGate();
          const firstReturned = createGate();
          const secondSubmitted = createGate();
          const gated = gatedBackend(backend, {
            before: {
              insertNodesBatchReturning: async () => {
                writeParked.open();
                await secondSubmitted.opened;
              },
            },
          });
          const [store] = await createStoreWithSchema(graph, gated.backend);
          let late: Promise<Status> = Promise.resolve("rejected");
          const first = settlementOf(
            store.transactionWithReceipt(
              openingOnReturn(firstReturned, async (tx) => {
                late = statusOf(
                  tx.nodes.HzItem.bulkCreate([
                    { props: { label: "n1" }, id: "n1" },
                    { props: { label: "n2" }, id: "n2" },
                  ]),
                );
                await Promise.race([writeParked.opened, late]);
              }),
            ),
          );
          await Promise.race([firstReturned.opened, first]);
          // Both requests use one physical connection. The second can be
          // submitted now, but its callback can read only after the first ends.
          const abort = new Error("the second transaction rolls back");
          let seenInSecond: readonly string[] | undefined;
          const second = store.transaction(async (tx) => {
            seenInSecond = await ids(() => tx.nodes.HzItem.find());
            throw abort;
          });
          secondSubmitted.open();
          await expect(second).rejects.toBe(abort);
          expect({
            first: await first,
            late: await late,
            reachedInsert: gated.calls.includes("insertNodesBatchReturning"),
            seenInSecond,
            items: await ids(() => store.nodes.HzItem.find()),
          }).toEqual({
            first: { status: "fulfilled", receiptTotal: 2 },
            late: "fulfilled",
            reachedInsert: true,
            seenInSecond: ["n1", "n2"],
            items: ["n1", "n2"],
          });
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
        // `gatedBackend` decorates pre-savepoint reads (`getNodes`/`findEdges`),
        // which are effect-bearing under CONTRACT.md Terms + G2; failing inside
        // the savepoint therefore dooms the transaction at settlement.
        let unit: Status | undefined;
        await expect(
          target.transaction(async (tx) => {
            captured = tx;
            unit = await statusOf(
              tx.nodes.HzItem.bulkHardDelete([asNodeId("s1")]),
            );
            // The apply settles inside the callback that started it.
            await apply;
          }),
        ).rejects.toBeInstanceOf(TransactionDoomedError);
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
        let result: Readonly<{ unit: Status; sibling: Refusal }> | undefined;
        await expect(
          store.transaction(async (tx) => {
            const unit = statusOf(
              tx.nodes.HzItem.bulkHardDelete([asNodeId("s1")]),
            );
            // Started while the unit's savepoint is open.
            await insideUnit.opened;
            sibling = refusalOf(
              tx.nodes.HzNote.create({ body: "sibling" }, { id: "sibling" }),
            );
            siblingStarted.open();
            result = { unit: await unit, sibling: await sibling };
          }),
        ).rejects.toBeInstanceOf(TransactionDoomedError);
        expect({
          ...requireDefined(result),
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
        let result: Readonly<{ unit: Status; sibling: Refusal }> | undefined;
        await expect(
          store.transaction(async (tx) => {
            const unit = statusOf(
              tx.nodes.HzItem.bulkHardDelete([asNodeId("s1")]),
            );
            await insideUnit.opened;
            sibling = refusalOf(
              tx.nodes.HzItem.upsertById("upserted", { label: "upserted" }),
            );
            siblingStarted.open();
            result = { unit: await unit, sibling: await sibling };
          }),
        ).rejects.toBeInstanceOf(TransactionDoomedError);
        expect({
          ...requireDefined(result),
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
        let unit: Status | undefined;
        await expect(
          store.transaction(async (tx) => {
            captured = tx;
            unit = await statusOf(
              tx.nodes.HzItem.bulkHardDelete([asNodeId("s1")]),
            );
          }),
        ).rejects.toBeInstanceOf(TransactionDoomedError);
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

      it.each([
        { phase: "callback", callerBegun: false },
        { phase: "flush", callerBegun: false },
        ...(context.driver === "better-sqlite3" ?
          [{ phase: "callback", callerBegun: true }]
        : []),
      ])(
        "refuses a second same-graph recorded capture during $phase (raw caller $callerBegun)",
        async ({ phase, callerBegun }) => {
          await withTracedRoot(context, async (connection, backend) => {
            const graph = buildGraph();
            const otherGraph = buildGraph();
            const paused = createGate();
            const resume = createGate();
            let writingRecordedRows = false;
            const gated = gatedBackend(backend, {
              adoptions: true,
              before: {
                execute: (args) => {
                  if (
                    !writingRecordedRows ||
                    !inspect(args, { depth: 8 }).includes(
                      HAZARD_TABLES.recordedNodes,
                    )
                  )
                    return;
                  paused.open();
                  return resume.opened;
                },
              },
            });
            const [firstStore] = await createAdapterStoreWithSchema(
              graph,
              gated.backend as AdapterBackend<unknown>,
              { history: true },
            );
            const [secondStore] = await createAdapterStoreWithSchema(
              graph,
              deriveBackend(backend, {}),
              { history: true },
            );
            const [otherStore] = await createAdapterStoreWithSchema(
              otherGraph,
              backend,
              { history: true },
            );

            await inCallerTransaction(
              context,
              backend,
              callerBegun,
              async (native) => {
                const first = firstStore.withRecordedTransaction(
                  native,
                  async (tx) => {
                    await tx.nodes.HzNote.create(
                      { body: "first" },
                      { id: "first" },
                    );
                    if (phase === "callback") {
                      paused.open();
                      await resume.opened;
                    } else {
                      writingRecordedRows = true;
                    }
                  },
                );
                const settledFirst = statusOf(first);
                try {
                  await Promise.race([
                    paused.opened,
                    settledFirst.then(() => {
                      throw new Error(
                        "Recording settled before the test boundary",
                      );
                    }),
                  ]);
                  const alias =
                    callerBegun ?
                      drizzleBetterSqlite3(
                        (native as Readonly<{ $client: BetterSqlite3 }>)
                          .$client,
                      )
                    : native;
                  const mark = connection.statements().length;
                  const refused = await refusalOf(
                    secondStore.withRecordedTransaction(alias, async (tx) =>
                      tx.nodes.HzNote.create(
                        { body: "refused" },
                        { id: "refused" },
                      ),
                    ),
                  );
                  expect(refused).toEqual({
                    error: "TransactionCallRefusedError",
                    code: "TRANSACTION_CALL_REFUSED",
                    details: { reason: "recorded-capture-active" },
                  });
                  expect(
                    connection
                      .statements()
                      .slice(mark)
                      .map((statement) => statement.text),
                  ).toEqual(ADAPTER_BIND_PROBES[context.driver]);

                  // A different graph on this generation can record its own
                  // write while the first graph's callback is paused.
                  const other =
                    phase === "callback" ?
                      await otherStore.withRecordedTransaction(native, (tx) =>
                        tx.nodes.HzNote.create(
                          { body: "other graph" },
                          { id: "other" },
                        ),
                      )
                    : undefined;
                  expect(other?.receipt.recorded !== undefined).toBe(
                    phase === "callback",
                  );
                } finally {
                  resume.open();
                  await settledFirst;
                }
                const firstOutcome = await first;
                expect(firstOutcome.receipt.recorded).toBeDefined();
                const later = await secondStore.withRecordedTransaction(
                  native,
                  async (tx) =>
                    tx.nodes.HzNote.create(
                      { body: "after settlement" },
                      { id: "later" },
                    ),
                );
                expect(later.receipt.recorded).toBeDefined();
              },
            );

            expect(await ids(() => secondStore.nodes.HzNote.find())).toEqual([
              "first",
              "later",
            ]);
            expect(await countRows(backend, "recordedNodes", graph.id)).toBe(2);
            expect(await countRows(backend, "recordedAnchors", graph.id)).toBe(
              2,
            );
          });
        },
      );

      it("refuses an adopted capture while the owner records the same graph", async () => {
        await withTracedRoot(context, async (connection, backend) => {
          const graph = buildGraph();
          let liveNative: unknown;
          const capturing = deriveBackend(backend, {
            transaction: (callback, options) =>
              backend.transactionWithNative((target, native) => {
                liveNative = native;
                return callback(target);
              }, options),
          });
          const [initial] = await createAdapterStoreWithSchema(graph, backend, {
            history: true,
          });
          const installed = defineGraphExtension({
            nodes: {
              HzExisting: { properties: { label: { type: "string" } } },
            },
          });
          const adopter = await initial.evolve(installed);
          const [owner] = await createAdapterStoreWithSchema(graph, capturing, {
            history: true,
          });
          const noop = await adopter.planEvolution(installed);
          expect(noop.status).toBe("noop");
          const change = await adopter.planEvolution(
            defineGraphExtension({
              nodes: { HzTag: { properties: { label: { type: "string" } } } },
            }),
          );
          expect(change.status).toBe("change");
          const version = await activeSchemaVersion(backend, graph.id);
          await owner.transaction(async (tx) => {
            await tx.nodes.HzNote.create({ body: "owner" }, { id: "owner" });
            await expect(
              adopter.withRecordedTransaction(
                requireDefined(liveNative),
                async (alias) =>
                  alias.nodes.HzNote.create(
                    { body: "refused" },
                    { id: "refused" },
                  ),
              ),
            ).rejects.toMatchObject({
              code: "TRANSACTION_CALL_REFUSED",
              details: { reason: "recorded-capture-active" },
            });
            // On libSQL, the genuine changed plan has its older capability
            // refusal. Other lanes reach the independent capture guard.
            const plans = context.driver === "libsql" ? [noop] : [noop, change];
            for (const plan of plans) {
              const before = connection.statements().length;
              await expect(
                adopter.withEvolvedTransaction(
                  requireDefined(liveNative),
                  plan,
                  () => Promise.resolve("evolved"),
                ),
              ).rejects.toMatchObject({
                code: "TRANSACTION_CALL_REFUSED",
                details: { reason: "recorded-capture-active" },
              });
              expect(
                connection
                  .statements()
                  .slice(before)
                  .map((statement) => statement.text),
              ).toEqual(ADAPTER_BIND_PROBES[context.driver]);
            }
          });
          expect(await activeSchemaVersion(backend, graph.id)).toBe(version);
          expect(await ids(() => owner.nodes.HzNote.find())).toEqual(["owner"]);
          expect(await countRows(backend, "recordedAnchors", graph.id)).toBe(1);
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
      for (const [owner, cleanup] of [
        ["store.transaction()", "release"],
        ["store.transaction()", "rollback"],
        ["a caller", "release"],
        ["a caller", "rollback"],
      ] as const) {
        it(`dooms the transaction when a history adoption's flush is refused over a captured write, and ${owner} that catches the refusal keeps no live row without history after ${cleanup}`, async () => {
          const graph = buildGraph();
          const backend = context.getBackend();
          const adoptionSettled = createGate();
          let flushError: unknown;
          let siblingDuringCleanup: unknown;
          let copiedCleanup: unknown;
          let siblingRead: (() => Promise<number>) | undefined;
          let issueCopiedCleanup: (() => Promise<void>) | undefined;
          const cleanupStatement =
            cleanup === "release" ?
              "RELEASE SAVEPOINT hazard_flush_doom"
            : "ROLLBACK TO SAVEPOINT hazard_flush_doom";
          const gated = gatedBackend(backend, {
            adoptions: true,
            before: {
              async executeStatement(_args, index) {
                if (
                  !requireDefined(gated.trace[index]).rendered.includes(
                    cleanupStatement,
                  )
                )
                  return;
                siblingDuringCleanup = await requireDefined(
                  siblingRead,
                )().catch((error: unknown) => error);
                copiedCleanup = await requireDefined(
                  issueCopiedCleanup,
                )().catch((error: unknown) => error);
              },
            },
          });
          const [plain] = await createAdapterStoreWithSchema(
            graph,
            gated.backend as AdapterBackend<unknown>,
          );
          const [history] = await createAdapterStoreWithSchema(graph, backend, {
            history: true,
          });
          const statements = savepointStatements(backend);
          const originalFailure = new Error("the admitted unit failed");
          const unitOpened = createGate();
          let unit: Promise<unknown> = Promise.resolve("never started");
          let adopted: unknown = "never settled";
          let laterCall: unknown = "never started";
          const run = async (native: unknown): Promise<void> => {
            const plainTx = plain.withTransaction(native);
            siblingRead = () => plainTx.nodes.HzItem.count();
            const siblingBinding = backend.adoptTransaction(native);
            issueCopiedCleanup = () =>
              requireDefined(siblingBinding.executeStatement)(
                asCompiledStatementSql(sql.raw(cleanupStatement)),
              );
            adopted = await history
              .withRecordedTransaction(native, async (tx) => {
                await tx.nodes.HzItem.create(
                  { label: "hz-captured" },
                  { id: "hz-captured" },
                );
                // A sibling unit opens beside nothing running and closes,
                // releasing its savepoint, once the adoption has settled.
                unit = runRecordedTransactionSavepoint(
                  ...savepointUnitEntry(plainTx),
                  statements,
                  "hazard_flush_doom",
                  async () => {
                    unitOpened.open();
                    await adoptionSettled.opened;
                    if (cleanup === "rollback") throw originalFailure;
                    return { action: "release", value: 0 };
                  },
                ).then(
                  () => "fulfilled",
                  (error: unknown) => error,
                );
                await Promise.race([
                  unitOpened.opened,
                  unit.then(() => {
                    throw new Error("The sibling unit settled before opening.");
                  }),
                ]);
              })
              .then(
                () => "fulfilled",
                (error: unknown) => {
                  flushError = error;
                  return typedErrorOf(error);
                },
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
          const unitOutcome = await unit;
          expect({
            adopted,
            unit:
              unitOutcome === originalFailure ? "original failure" : (
                unitOutcome
              ),
            copiedCleanupRefused:
              copiedCleanup instanceof TransactionDoomedError &&
              copiedCleanup.cause === flushError,
            siblingRefused:
              siblingDuringCleanup instanceof TransactionDoomedError &&
              siblingDuringCleanup.cause === flushError,
            siblingGotRawRecoveryHint:
              siblingDuringCleanup instanceof TransactionDoomedError &&
              (siblingDuringCleanup.suggestion?.includes(
                "same physical connection",
              ) ??
                false),
            laterCall: (laterCall as Readonly<{ error?: string }>).error,
            outcome,
            live: await countRows(backend, "nodes", graph.id),
            recorded: await countRows(backend, "recordedNodes", graph.id),
          }).toEqual({
            adopted: SAVEPOINT_OPEN_REFUSAL,
            unit: cleanup === "release" ? "fulfilled" : "original failure",
            copiedCleanupRefused: true,
            siblingRefused: true,
            siblingGotRawRecoveryHint: false,
            laterCall: "TransactionDoomedError",
            outcome:
              owner === "store.transaction()" ?
                "rolled back: TransactionDoomedError"
              : "rolled back by the caller",
            live: 0,
            recorded: 0,
          });
          await history.transaction((tx) =>
            tx.nodes.HzItem.create({ label: "next" }, { id: "next" }),
          );
          expect(await ids(() => plain.nodes.HzItem.find())).toEqual(["next"]);
          expect(await countRows(backend, "recordedNodes", graph.id)).toBe(1);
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
            let observed:
              | Readonly<{
                  first: Status | undefined;
                  second: unknown;
                  callbackRan: boolean;
                  secondStatements: number;
                }>
              | undefined;
            const outerOutcome = await inCallerTransaction(
              context,
              root,
              callerBegun,
              async (native) => {
                let firstStatus: Status | undefined;
                const first = store.withRecordedTransaction(
                  native,
                  async (tx) => {
                    firstStatus = await statusOf(
                      tx.nodes.HzItem.bulkHardDelete([asNodeId("s1")]),
                    );
                  },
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
                await expect(first).rejects.toBeInstanceOf(
                  TransactionDoomedError,
                );
                observed = {
                  first: firstStatus,
                  second,
                  callbackRan,
                  secondStatements: secondStatements.length,
                };
              },
            ).then(
              () => "committed" as const,
              (error: unknown) => error,
            );
            expect(
              outerOutcome instanceof TransactionDoomedError ? "doomed" : (
                outerOutcome
              ),
            ).toBe(callerBegun ? "committed" : "doomed");
            expectOnLane(
              context,
              acceptedOr(
                {
                  ...requireDefined(observed),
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

              // A managed BEGIN witnesses the boundary before a later caller
              // transaction uses the second wrapper on the same connection.
              let later: NativeTransactionState | undefined;
              let laterAtStart: NativeStateBalance | undefined;
              await root.transaction(() => Promise.resolve());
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
                laterSharesState: false,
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
          // Observe the boundary before the next raw BEGIN.
          await runCallerStatement(connectionDb, "ROLLBACK");
          await root.transaction(() => Promise.resolve());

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
        // `gatedBackend` decorates `getNodes`, which is effect-bearing under
        // CONTRACT.md Terms + G2; refusing after calling it therefore dooms
        // the transaction at settlement.
        let attempt: Refusal | undefined;
        await expect(
          store.transaction(async (tx) => {
            attempt = await refusalOf(
              tx.nodes.HzItem.bulkHardDelete([asNodeId("s1")]),
            );
          }),
        ).rejects.toBeInstanceOf(TransactionDoomedError);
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

      it("bulkHardDelete refuses before dispatch when the root lacks statement execution", async () => {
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
        // `gatedBackend` decorates `getNodes`, which is effect-bearing under
        // CONTRACT.md Terms + G2; refusing after calling it therefore dooms
        // the transaction at settlement.
        let attempt: Status | undefined;
        await expect(
          store.transaction(async (tx) => {
            attempt = await statusOf(
              tx.nodes.HzItem.bulkHardDelete([asNodeId("s1"), asNodeId("s2")]),
            );
          }),
        ).rejects.toBeInstanceOf(TransactionDoomedError);
        expect({
          attempt,
          items: await ids(() => setup.nodes.HzItem.find()),
          claims: await liveClaims(backend, graph.id, ["s1", "s2"]),
          rowWrites: gated.calls.filter((member) =>
            member.startsWith("hardDelete"),
          ),
        }).toEqual({
          attempt: "rejected",
          items: ["s1", "s2"],
          claims: { s1: 1, s2: 1 },
          rowWrites: [],
        });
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
        let unit: Status | undefined;
        await expect(
          store.transaction(async (tx) => {
            iterator = tx
              .query()
              .from("HzItem", "item")
              .select((select) => select.item.id)
              .orderBy("item", "id")
              .stream({ batchSize: 1 })
              [Symbol.asyncIterator]();
            const first = await iterator.next();
            yielded.push(first.value);
            unit = await statusOf(
              tx.nodes.HzItem.bulkHardDelete([asNodeId("s2")]),
            );
          }),
        ).rejects.toBeInstanceOf(TransactionDoomedError);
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
        const abort = new Error("the later transaction rolls back");
        const closedView = {
          name: "TransactionClosedError",
          code: "TRANSACTION_CLOSED",
        };
        await expect(
          store.transaction(async (tx) => {
            await tx.nodes.HzItem.create({ label: "x1" }, { id: "x1" });
            await expect(prepared.execute()).rejects.toMatchObject(closedView);
            await expect(stream.next()).rejects.toMatchObject(closedView);
            throw abort;
          }),
        ).rejects.toBe(abort);
        expect(await ids(() => store.nodes.HzItem.find())).toEqual([
          "s1",
          "s2",
        ]);
      });
    });
  });
}

export function registerEffectBearingReadFailureTests(
  context: IntegrationTestContext,
): void {
  describe("effect-bearing read failure settlement", () => {
    it("settles a query terminal's decorated execution on its own read call", async () => {
      const graph = buildGraph();
      const root = context.getBackend();
      await createStoreWithSchema(graph, root);
      const failure = new Error("decorated query failed after writing");
      let armed = false;
      let sideWrites = 0;
      const decorated = deriveBackend(
        projectBackendWithout(root, []) as GraphBackend,
        {
          transaction: (run, options) =>
            root.transaction((raw) => {
              async function observed<T>(
                next: () => Promise<readonly T[]>,
              ): Promise<readonly T[]> {
                if (armed) {
                  armed = false;
                  await raw.insertNode({
                    graphId: graph.id,
                    kind: "HzNote",
                    id: "query-read-side-row",
                    props: { body: "side effect" },
                  });
                  sideWrites += 1;
                  throw failure;
                }
                return next();
              }
              return run(
                deriveBackend(raw, {
                  execute: <T>(query: Parameters<typeof raw.execute>[0]) =>
                    observed(() => raw.execute<T>(query)),
                  ...(raw.executeRaw === undefined ?
                    {}
                  : {
                      executeRaw: <T>(
                        sqlText: string,
                        params: readonly unknown[],
                      ) =>
                        observed(() =>
                          requireDefined(raw.executeRaw)<T>(sqlText, params),
                        ),
                    }),
                }),
              );
            }, options),
        },
      );
      const store = createStore(graph, decorated);
      const outcome = await store
        .transaction(async (tx) => {
          armed = true;
          await expect(
            tx
              .query()
              .from("HzNote", "note")
              .select((query) => ({ body: query.note.body }))
              .execute(),
          ).rejects.toBe(failure);
          return "callback returned";
        })
        .then(
          () => "committed" as const,
          (error: unknown) => error,
        );
      expect(sideWrites).toBe(1);
      expect(outcome).toBeInstanceOf(TransactionDoomedError);
      expect((outcome as TransactionDoomedError).cause).toBe(failure);
      expect(
        await root.getNode(graph.id, "HzNote", "query-read-side-row"),
      ).toBeUndefined();
    });

    it("does not commit a side row from a caught direct backend read overlapping another call", async () => {
      const graph = buildGraph();
      const root = context.getBackend();
      const [seed] = await createStoreWithSchema(graph, root);
      await seed.nodes.HzNote.create({ body: "held" }, { id: "held-read" });
      const entered = createGate();
      const resume = createGate();
      const failure = new Error("decorated direct read failed after writing");
      let sideWrites = 0;
      const decorated = deriveBackend(
        projectBackendWithout(root, []) as GraphBackend,
        {
          transaction: (run, options) =>
            root.transaction(
              (raw) =>
                run(
                  deriveBackend(raw, {
                    getNode: async (graphId, kind, id) => {
                      if (id === "held-read") {
                        entered.open();
                        await resume.opened;
                        return raw.getNode(graphId, kind, id);
                      }
                      if (id === "failing-read") {
                        await raw.insertNode({
                          graphId,
                          kind: "HzNote",
                          id: "direct-read-side-row",
                          props: { body: "side effect" },
                        });
                        sideWrites += 1;
                        throw failure;
                      }
                      return raw.getNode(graphId, kind, id);
                    },
                  }),
                ),
              options,
            ),
        },
      );
      const store = createStore(graph, decorated);
      const outcome = await store
        .transaction(async (tx) => {
          const held = tx.nodes.HzNote.getById(asNodeId("held-read"));
          await entered.opened;
          try {
            await expect(
              tx.backend.getNode(graph.id, "HzNote", "failing-read"),
            ).rejects.toBe(failure);
          } finally {
            resume.open();
          }
          await held;
          return "callback returned";
        })
        .then(
          () => "committed" as const,
          (error: unknown) => error,
        );
      expect(sideWrites).toBe(1);
      expect(outcome).toBeInstanceOf(TransactionDoomedError);
      expect((outcome as TransactionDoomedError).cause).toBe(failure);
      expect({
        sideRow: await root.getNode(graph.id, "HzNote", "direct-read-side-row"),
      }).toMatchObject({ sideRow: undefined });
    });

    it("attributes a collection read failure to the read after a sibling write completes", async () => {
      const graph = buildGraph();
      const root = context.getBackend();
      const [seed] = await createStoreWithSchema(graph, root);
      await seed.nodes.HzNote.create(
        { body: "held" },
        { id: "collection-read-target" },
      );
      const writeEntered = createGate();
      const resumeWrite = createGate();
      const readEntered = createGate();
      const resumeRead = createGate();
      const failure = new Error(
        "decorated collection read failed after writing",
      );
      let sideWrites = 0;
      const decorated = deriveBackend(
        projectBackendWithout(root, []) as GraphBackend,
        {
          transaction: (run, options) =>
            root.transaction(
              (raw) =>
                run(
                  deriveBackend(raw, {
                    insertNodesBatchReturning: async (params) => {
                      const rows = await requireDefined(
                        raw.insertNodesBatchReturning,
                      )(params);
                      if (
                        params.some((entry) => entry.id === "sibling-write")
                      ) {
                        writeEntered.open();
                        await resumeWrite.opened;
                      }
                      return rows;
                    },
                    getNode: async (graphId, kind, id) => {
                      if (id === "collection-read-target") {
                        readEntered.open();
                        await resumeRead.opened;
                        await raw.insertNode({
                          graphId,
                          kind: "HzNote",
                          id: "collection-read-side-row",
                          props: { body: "side effect" },
                        });
                        sideWrites += 1;
                        throw failure;
                      }
                      return raw.getNode(graphId, kind, id);
                    },
                  }),
                ),
              options,
            ),
        },
      );
      const store = createStore(graph, decorated);
      const outcome = await store
        .transaction(async (tx) => {
          const write = tx.nodes.HzNote.bulkCreate([
            { props: { body: "sibling" }, id: "sibling-write" },
          ]);
          await writeEntered.opened;
          const read = tx.nodes.HzNote.getById(
            asNodeId("collection-read-target"),
          );
          resumeWrite.open();
          await write;
          await readEntered.opened;
          resumeRead.open();
          await expect(read).rejects.toBe(failure);
          return "callback returned";
        })
        .then(
          () => "committed" as const,
          (error: unknown) => error,
        );
      expect(sideWrites).toBe(1);
      expect(outcome).toBeInstanceOf(TransactionDoomedError);
      expect((outcome as TransactionDoomedError).cause).toBe(failure);
      expect({
        sideRow: await root.getNode(
          graph.id,
          "HzNote",
          "collection-read-side-row",
        ),
      }).toMatchObject({ sideRow: undefined });
    });
  });
}
