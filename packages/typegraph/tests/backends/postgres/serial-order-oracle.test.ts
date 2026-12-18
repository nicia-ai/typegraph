/** Serial-order and rollback oracle over two pinned server PostgreSQL sessions. */
import { setImmediate } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";

import {
  createStoreWithSchema,
  defineEdge,
  defineGraph,
  defineNode,
} from "@nicia-ai/typegraph";
import { createPostgresBackend } from "@nicia-ai/typegraph/adapters/drizzle/postgres";
import { drizzle } from "drizzle-orm/node-postgres";
import fc from "fast-check";
import { type DatabaseError, Pool, type PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";

import { generatePostgresMigrationSQL } from "../../../src/backend/drizzle/ddl";
import {
  type RecordedInstant,
  recordedInstantRevision,
} from "../../../src/core/temporal";
import { createGate } from "../../concurrency-utils";
import {
  type AtomicStep,
  materializeCommands,
  normalizePublicValue,
  type Observation,
  publicState,
  runAtomic,
  runReferenceModel,
  type Step,
  type Workload,
} from "../../oracles/workload";
import {
  atomic,
  SEED_STEPS,
  workloadTail,
} from "../../oracles/workload/commands";
import { provisionPostgresTestDatabase } from "../../postgres-test-database";
import { propertyRuns, propertyTestTimeout } from "../../property/run-budget";

const databaseUrl = await provisionPostgresTestDatabase(import.meta.url);
const props = z.object({ key: z.string(), label: z.string() });
const User = defineNode("User", { schema: props });
const Article = defineNode("Article", { schema: props });
const authored = defineEdge("authored", {
  schema: z.object({ label: z.string() }),
});
const related = defineEdge("related", {
  schema: z.object({ label: z.string() }),
});
const unique = [
  { name: "oracle_key", fields: ["key"], scope: "kind", collation: "binary" },
] as const;
const seed: AtomicStep = {
  kind: "createNode",
  node: "User",
  id: "user-0",
  key: "seed",
  label: "alpha",
};
function guarded(label: string): AtomicStep {
  return {
    kind: "updateNode",
    node: "User",
    id: "user-0",
    label,
    expectedLabel: "alpha",
  };
}
let graphNumber = 0;
let pools: readonly Pool[] = [];

function graphForRun() {
  graphNumber += 1;
  return defineGraph({
    id: `serial_order_oracle_${graphNumber}`,
    nodes: { User: { type: User, unique }, Article: { type: Article, unique } },
    edges: {
      authored: { type: authored, from: [User], to: [Article] },
      related: { type: related, from: [Article], to: [Article] },
    },
  });
}

function atomicSteps(steps: readonly Step[]): readonly AtomicStep[] {
  return steps.flatMap((step) =>
    step.kind === "transaction" ?
      step.steps.flatMap((member) =>
        member.kind === "outer" || member.kind === "outerTransaction" ?
          [member.step]
        : [member],
      )
    : [step],
  );
}

function permutations<T>(values: readonly T[]): readonly (readonly T[])[] {
  if (values.length === 0) return [[]];
  return values.flatMap((value, index) =>
    permutations(values.filter((_, other) => other !== index)).map((tail) => [
      value,
      ...tail,
    ]),
  );
}

type Committed = Readonly<{
  index: number;
  steps: readonly AtomicStep[];
  values: readonly unknown[];
}>;

/** A failed transaction is absent from every candidate serial history. */
function serialExplanation(
  committed: readonly Committed[],
  actual: Observation["state"],
  setup: readonly AtomicStep[] = [seed],
): ReturnType<typeof runReferenceModel> {
  for (const order of permutations(committed)) {
    const workload: Workload = {
      dialect: "pglite",
      history: false,
      steps: [
        ...setup,
        ...order.map((transaction) => ({
          kind: "transaction" as const,
          outcome: "commit" as const,
          steps: transaction.steps,
        })),
      ],
    };
    const model = runReferenceModel(workload);
    if (
      !isDeepStrictEqual(
        publicState(actual),
        publicState(model.observation.state),
      )
    )
      continue;
    if (
      order.every((transaction, index) => {
        const verdict = model.observation.results[index + setup.length];
        return (
          verdict !== undefined &&
          "value" in verdict &&
          isDeepStrictEqual(transaction.values, verdict.value)
        );
      })
    )
      return model;
  }
  throw new Error(
    `no serial order explains outcome: ${JSON.stringify({ committed, actual })}`,
  );
}

function projectedRows(values: readonly unknown[]): readonly unknown[] {
  return values
    .map((value) => {
      if (typeof value !== "object" || value === null)
        throw new Error("expected row");
      const { meta, ...fields } = value as Record<string, unknown>;
      if (typeof meta !== "object" || meta === null)
        throw new Error("expected metadata");
      const version = (meta as Record<string, unknown>)["version"];
      return version === undefined ? fields : { ...fields, version };
    })
    .toSorted((left, right) =>
      JSON.stringify([left["kind"], left["id"]]).localeCompare(
        JSON.stringify([right["kind"], right["id"]]),
      ),
    );
}

function projected(state: Observation["state"]): Observation["state"] {
  return {
    nodes: projectedRows(state.nodes),
    edges: projectedRows(state.edges),
  };
}

type Isolation = "serializable" | "read_committed" | "repeatable_read";
type Commit = Committed &
  Readonly<{
    anchor?: RecordedInstant | undefined;
    snapshot?: Observation["state"];
  }>;

// With two writers under READ COMMITTED, the first to commit sees only its own
// writes while the other can observe that commit between any two calls. Retain
// only actual writes across that boundary: a missed guard or no-op delete must
// not be re-evaluated against the newer snapshot.
function checkCalls(
  setup: readonly AtomicStep[],
  commits: readonly Commit[],
  actual: Observation["state"],
  history: boolean,
) {
  function replay(steps: readonly AtomicStep[]) {
    return runReferenceModel({
      dialect: "pglite",
      history,
      steps: [...setup, ...steps],
    });
  }
  const initial = replay([]);
  if (commits.length === 0) {
    expect(publicState(actual)).toEqual(publicState(initial.observation.state));
    return initial;
  }
  for (const [first, second] of permutations(commits)) {
    if (!first) continue;
    const firstState = replay(first.steps);
    if (!matchesCalls(firstState.observation, first, 0, first.steps.length))
      continue;
    if (
      history &&
      (first.anchor === undefined || !matchesSnapshot(first, firstState))
    )
      continue;
    if (
      history &&
      second &&
      (second.anchor === undefined ||
        first.anchor === undefined ||
        recordedInstantRevision(second.anchor) <=
          recordedInstantRevision(first.anchor))
    )
      continue;
    const steps = second?.steps ?? [];
    const earlyWrites: Readonly<{ step: AtomicStep; index: number }>[] = [];
    let before = initial;
    for (let cut = 0; cut <= steps.length; cut += 1) {
      const candidate = replay([
        ...first.steps,
        ...earlyWrites.map((entry) => entry.step),
        ...steps.slice(cut),
      ]);
      const earlyOffset = setup.length + first.steps.length;
      const earlyMatch =
        !second ||
        earlyWrites.every((entry, position) => {
          const result = candidate.observation.results[earlyOffset + position];
          return (
            result !== undefined &&
            "value" in result &&
            isDeepStrictEqual(result.value, second.values[entry.index])
          );
        });
      if (
        earlyMatch &&
        (!second ||
          (matchesCalls(candidate.observation, second, cut, steps.length) &&
            (!history || matchesSnapshot(second, candidate)))) &&
        isDeepStrictEqual(
          publicState(actual),
          publicState(candidate.observation.state),
        )
      )
        return candidate;
      const step = steps[cut];
      if (!second || !step) break;
      const after = replay(steps.slice(0, cut + 1));
      if (!matchesCalls(after.observation, second, cut, cut + 1)) break;
      if (!isDeepStrictEqual(before.observation.state, after.observation.state))
        earlyWrites.push({ step, index: cut });
      before = after;
    }
  }
  throw new Error(
    `no per-call visibility explains outcome: ${JSON.stringify({ commits, actual })}`,
  );
}

function matchesCalls(
  observation: Observation,
  commit: Committed,
  start: number,
  end: number,
) {
  const offset = observation.results.length - (end - start);
  return (
    commit.steps.length === commit.values.length &&
    commit.values.slice(start, end).every((value, index) => {
      const result = observation.results[offset + index];
      return (
        result !== undefined &&
        "value" in result &&
        isDeepStrictEqual(result.value, value)
      );
    })
  );
}

function matchesSnapshot(
  commit: Commit,
  model: ReturnType<typeof runReferenceModel>,
) {
  const expected = model.visibleAfterStep.at(-1);
  return (
    expected !== undefined &&
    isDeepStrictEqual(commit.snapshot, projected(expected))
  );
}

const FINDING_1_STATEMENT_PREFIX = 'WITH "node_post_claim_values"';
const FINDING_1_LABEL = "unmodeled: finding 1 (node id vs unique claim)";
const CALLER_ORDER_LABEL = "caller-order (expected, retried)";
const DEADLOCK_DETAIL_LINE =
  /^Process (\d+) waits for ShareLock on transaction (\d+); blocked by process (\d+)\.$/u;

type Race =
  | "snapshot"
  | "generated"
  | "guard"
  | "unique"
  | "retry"
  | "cycle"
  | "callerOrder";
type Failure = Readonly<{ transaction: number; name: string; code?: string }>;
type ServerError = Readonly<{
  transaction: number;
  attempt: number;
  stepIndex?: number | undefined;
  statement: string;
  code: string;
  detail?: string | undefined;
  message: string;
}>;
type AcquiredRowLock = Readonly<{
  transaction: 1 | 2;
  attempt: number;
  transactionid: string;
  row: string;
  kind: string;
  id: string;
  stepIndex: number;
}>;
type Report = Readonly<{
  race: Race;
  isolationLevel: Isolation;
  history: boolean;
  committed: number;
  failures: readonly Failure[];
  attempts: readonly number[];
  overlapping: readonly number[];
  completed: readonly number[];
  waits: number;
  serializationFailures: number;
  finding1Deadlocks: number;
  callerOrderDeadlocks: number;
  lockClassifications: readonly string[];
  deliberateRollback: boolean;
  serverErrors: readonly ServerError[];
}>;
const reports: Report[] = [];

function failure(transaction: number, error: unknown): Failure {
  if (!(error instanceof Error)) return { transaction, name: typeof error };
  return {
    transaction,
    name: error.name,
    ...("code" in error && typeof error.code === "string" ?
      { code: error.code }
    : {}),
  };
}

async function backendPid(client: PoolClient) {
  const result = await client.query<{ pid: number }>(
    "SELECT pg_backend_pid() AS pid",
  );
  return result.rows[0]?.pid;
}

type Wait = Readonly<{
  pid: number;
  blocker: number;
  query: string;
  blocking_query: string;
  locktype: string;
  mode: string;
  transactionid: string;
  row?: string | undefined;
  waiterAttempt?: number | undefined;
  waiterStep?: number | undefined;
  blockerAttempt?: number | undefined;
}>;

function parseDeadlockCycle(
  detail: string | undefined,
  pids: readonly [number, number],
): Readonly<{ tx1Xid: string; tx2Xid: string }> | undefined {
  const lines = (detail ?? "")
    .trim()
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length !== 2) return undefined;
  const edges = lines.map((line) => {
    const match = DEADLOCK_DETAIL_LINE.exec(line);
    return match === null ? undefined : (
        ({
          waiter: Number(match[1]),
          xid: match[2] ?? "",
          blocker: Number(match[3]),
        } as const)
      );
  });
  const [firstEdge, secondEdge] = edges;
  if (firstEdge === undefined || secondEdge === undefined) return undefined;
  if (
    firstEdge.waiter === secondEdge.waiter ||
    firstEdge.waiter !== secondEdge.blocker ||
    secondEdge.waiter !== firstEdge.blocker ||
    firstEdge.xid.length === 0 ||
    secondEdge.xid.length === 0 ||
    firstEdge.xid === secondEdge.xid
  )
    return undefined;
  const [firstPid, secondPid] = pids;
  if (firstEdge.waiter === firstPid && secondEdge.waiter === secondPid)
    return { tx1Xid: secondEdge.xid, tx2Xid: firstEdge.xid };
  if (firstEdge.waiter === secondPid && secondEdge.waiter === firstPid)
    return { tx1Xid: firstEdge.xid, tx2Xid: secondEdge.xid };
  return undefined;
}

function isFinding1Deadlock(
  error: ServerError,
  pids: readonly [number, number],
  waits: readonly Wait[],
): boolean {
  if (error.code !== "40P01") return false;
  if (!error.statement.trimStart().startsWith(FINDING_1_STATEMENT_PREFIX))
    return false;
  if (parseDeadlockCycle(error.detail, pids) === undefined) return false;
  const [firstPid, secondPid] = pids;
  const hasWait = (waiter: number, blocker: number) =>
    waits.some(
      (wait) =>
        wait.pid === waiter &&
        wait.blocker === blocker &&
        wait.locktype === "transactionid" &&
        wait.mode === "ShareLock" &&
        wait.query.trimStart().startsWith(FINDING_1_STATEMENT_PREFIX),
    );
  return hasWait(firstPid, secondPid) && hasWait(secondPid, firstPid);
}

// Narrow caller-order proof: a 40P01 is caller-order ONLY when recorded
// per-call evidence proves BOTH transactions held a distinct row lock acquired
// in an earlier public call (smaller stepIndex) and blocked on the peer's held
// row in a later public call (larger stepIndex), i.e. opposite row order across
// public calls. Same-call cycles or incomplete evidence stay unexpected.
function isCallerOrderDeadlock(
  error: ServerError,
  pids: readonly [number, number],
  waits: readonly Wait[],
  acquiredLocks: readonly AcquiredRowLock[],
): boolean {
  if (error.code !== "40P01") return false;
  if (error.stepIndex === undefined) return false;
  const cycle = parseDeadlockCycle(error.detail, pids);
  if (cycle === undefined) return false;
  const [firstPid, secondPid] = pids;
  const tx1Waits = waits.filter(
    (wait) =>
      wait.pid === firstPid &&
      wait.blocker === secondPid &&
      wait.locktype === "transactionid" &&
      wait.mode === "ShareLock" &&
      wait.transactionid === cycle.tx2Xid &&
      wait.row !== undefined &&
      wait.waiterStep !== undefined &&
      wait.waiterAttempt !== undefined &&
      wait.blockerAttempt !== undefined,
  );
  const tx2Waits = waits.filter(
    (wait) =>
      wait.pid === secondPid &&
      wait.blocker === firstPid &&
      wait.locktype === "transactionid" &&
      wait.mode === "ShareLock" &&
      wait.transactionid === cycle.tx1Xid &&
      wait.row !== undefined &&
      wait.waiterStep !== undefined &&
      wait.waiterAttempt !== undefined &&
      wait.blockerAttempt !== undefined,
  );
  for (const tx1Wait of tx1Waits) {
    for (const tx2Wait of tx2Waits) {
      if (tx1Wait.row === undefined || tx2Wait.row === undefined) continue;
      if (tx1Wait.waiterStep === undefined || tx2Wait.waiterStep === undefined)
        continue;
      if (tx1Wait.row === tx2Wait.row) continue;
      const victimWait = error.transaction === 1 ? tx1Wait : tx2Wait;
      if (
        victimWait.waiterAttempt !== error.attempt ||
        victimWait.waiterStep !== error.stepIndex
      )
        continue;
      const tx1Held = acquiredLocks.find(
        (lock) =>
          lock.transaction === 1 &&
          lock.attempt === tx2Wait.blockerAttempt &&
          lock.transactionid === cycle.tx1Xid &&
          lock.row === tx2Wait.row,
      );
      const tx2Held = acquiredLocks.find(
        (lock) =>
          lock.transaction === 2 &&
          lock.attempt === tx1Wait.blockerAttempt &&
          lock.transactionid === cycle.tx2Xid &&
          lock.row === tx1Wait.row,
      );
      if (tx1Held === undefined || tx2Held === undefined) continue;
      if (
        tx1Held.stepIndex < tx1Wait.waiterStep &&
        tx2Held.stepIndex < tx2Wait.waiterStep
      )
        return true;
    }
  }
  return false;
}

type LockClassification = typeof FINDING_1_LABEL | typeof CALLER_ORDER_LABEL;

function classifyLockConflict(
  error: ServerError,
  pids: readonly [number, number],
  waits: readonly Wait[],
  acquiredLocks: readonly AcquiredRowLock[] = [],
): LockClassification | undefined {
  if (error.code === "55P03") return undefined;
  if (isFinding1Deadlock(error, pids, waits)) return FINDING_1_LABEL;
  if (isCallerOrderDeadlock(error, pids, waits, acquiredLocks))
    return CALLER_ORDER_LABEL;
  return undefined;
}

async function sampleHeldRowLocks(
  observer: Pool,
  graphId: string,
  pid: number,
  transaction: 1 | 2,
  attempt: number,
  stepIndex: number,
  acquiredLocks: AcquiredRowLock[],
) {
  const result = await observer.query<{
    xid: string;
    relation: string;
    ctid: string;
    kind: string;
    id: string;
  }>(
    `
    WITH session_xid AS (
      SELECT transactionid::text AS xid
      FROM pg_locks
      WHERE pid = $1 AND locktype = 'transactionid' AND granted
      LIMIT 1
    )
    SELECT s.xid, 'typegraph_nodes'::regclass::text AS relation, n.ctid::text AS ctid, n.kind, n.id
    FROM session_xid s
    JOIN typegraph_nodes n ON n.graph_id = $2 AND n.xmax::text = s.xid
    UNION ALL
    SELECT s.xid, 'typegraph_edges'::regclass::text AS relation, e.ctid::text AS ctid, e.kind, e.id
    FROM session_xid s
    JOIN typegraph_edges e ON e.graph_id = $2 AND e.xmax::text = s.xid`,
    [pid, graphId],
  );
  for (const entry of result.rows) {
    const row = `${entry.relation}:${entry.ctid}`;
    const alreadyRecorded = acquiredLocks.some(
      (existing) =>
        existing.transaction === transaction &&
        existing.attempt === attempt &&
        existing.transactionid === entry.xid &&
        existing.row === row,
    );
    if (!alreadyRecorded) {
      acquiredLocks.push({
        transaction,
        attempt,
        transactionid: entry.xid,
        row,
        kind: entry.kind,
        id: entry.id,
        stepIndex,
      });
    }
  }
}

type RawWait = Readonly<{
  pid: number;
  blocker: number;
  query: string;
  blocking_query: string;
  locktype: string;
  mode: string;
  transactionid: string;
  relation: string | null;
  page: number | null;
  tuple: number | null;
}>;
async function observe(
  observer: Pool,
  pids: readonly [number, number],
  done: () => boolean,
  release: () => void,
  waits: Wait[],
  attempts: readonly [number, number],
  activeStep: readonly [number | undefined, number | undefined],
) {
  const deadline = Date.now() + 10_000;
  while (!done() && Date.now() < deadline) {
    const result = await observer.query<RawWait>(
      `
   SELECT a.pid, b.pid AS blocker, a.query, b.query AS blocking_query,
          l.locktype, l.mode, l.transactionid::text AS transactionid,
          COALESCE(l.relation, t.relation)::regclass::text AS relation,
          COALESCE(l.page, t.page) AS page,
          COALESCE(l.tuple, t.tuple) AS tuple
   FROM pg_stat_activity a JOIN pg_locks l ON l.pid=a.pid AND NOT l.granted
   JOIN pg_stat_activity b ON b.pid=ANY(pg_blocking_pids(a.pid))
   LEFT JOIN pg_locks t
     ON t.pid=a.pid AND t.locktype='tuple' AND t.granted AND t.mode<>'SIReadLock'
   WHERE a.pid=ANY($1) AND b.pid=ANY($1) AND a.wait_event_type='Lock'`,
      [pids],
    );
    for (const raw of result.rows) {
      const waiterIndex =
        raw.pid === pids[0] ? 0
        : raw.pid === pids[1] ? 1
        : undefined;
      const blockerIndex =
        raw.blocker === pids[0] ? 0
        : raw.blocker === pids[1] ? 1
        : undefined;
      const row: Wait = {
        pid: raw.pid,
        blocker: raw.blocker,
        query: raw.query,
        blocking_query: raw.blocking_query,
        locktype: raw.locktype,
        mode: raw.mode,
        transactionid: raw.transactionid,
        ...(raw.relation !== null && raw.page !== null && raw.tuple !== null ?
          { row: `${raw.relation}:(${raw.page},${raw.tuple})` }
        : {}),
        ...(waiterIndex === undefined ?
          {}
        : {
            waiterAttempt: attempts[waiterIndex],
            waiterStep: activeStep[waiterIndex],
          }),
        ...(blockerIndex === undefined ?
          {}
        : { blockerAttempt: attempts[blockerIndex] }),
      };
      if (!waits.some((wait) => isDeepStrictEqual(wait, row))) waits.push(row);
      if (raw.pid === pids[1]) release();
    }
    await setImmediate();
  }
}

beforeAll(async () => {
  if (!process.env["POSTGRES_URL"]) return;
  const first = new Pool({
    connectionString: databaseUrl,
    max: 1,
    application_name: "serial_oracle_first",
  });
  const second = new Pool({
    connectionString: databaseUrl,
    max: 1,
    application_name: "serial_oracle_second",
  });
  const observer = new Pool({ connectionString: databaseUrl, max: 3 });
  pools = [first, second, observer];
  await observer.query(generatePostgresMigrationSQL());
});

function summarizeReports(subset: readonly Report[]) {
  const histogram = [0, 1, 2].map(
    (count) => subset.filter((report) => report.committed === count).length,
  );
  const codes = subset.flatMap((report) =>
    report.serverErrors.map((error) => error.code),
  );
  return {
    runs: subset.length,
    histogram,
    vacuous: subset.length === 0 ? 0 : (histogram[0] ?? 0) / subset.length,
    bothCompletedOverlap: subset.filter(
      (report) =>
        (report.completed[0] ?? 0) > 0 && (report.completed[1] ?? 0) > 0,
    ).length,
    t1CompletedOverlap: subset.filter(
      (report) => (report.completed[0] ?? 0) > 0,
    ).length,
    t2CompletedOverlap: subset.filter(
      (report) => (report.completed[1] ?? 0) > 0,
    ).length,
    waitRuns: subset.filter((report) => report.waits > 0).length,
    deadlocks: codes.filter((code) => code === "40P01").length,
    [FINDING_1_LABEL]: subset.reduce(
      (sum, report) => sum + report.finding1Deadlocks,
      0,
    ),
    [CALLER_ORDER_LABEL]: subset.reduce(
      (sum, report) => sum + report.callerOrderDeadlocks,
      0,
    ),
    unavailable: codes.filter((code) => code === "55P03").length,
    serialization: codes.filter((code) => code === "40001").length,
    conflicts: subset
      .flatMap((report) => report.failures)
      .filter((error) => error.name === "TransactionConflictError").length,
    deliberateRollbacks: subset.filter((report) => report.deliberateRollback)
      .length,
  };
}

afterAll(async () => {
  await Promise.all(pools.map((pool) => pool.end()));
  if (reports.length === 0) return;
  const generatedModes = [
    { isolationLevel: "serializable", history: false },
    { isolationLevel: "read_committed", history: false },
    { isolationLevel: "read_committed", history: true },
  ] as const;
  const byGeneratedMode = Object.fromEntries(
    generatedModes.map(({ isolationLevel, history }) => [
      `${isolationLevel}:history=${String(history)}`,
      summarizeReports(
        reports.filter(
          (report) =>
            report.race === "generated" &&
            report.isolationLevel === isolationLevel &&
            report.history === history,
        ),
      ),
    ]),
  );
  process.stdout.write(
    `serial summary ${JSON.stringify({
      ...summarizeReports(reports),
      byGeneratedMode,
    })}\n`,
  );
});

function queryText(request: unknown): string {
  if (typeof request === "string") return request;
  if (
    typeof request === "object" &&
    request !== null &&
    "text" in request &&
    typeof request.text === "string"
  )
    return request.text;
  return "";
}

async function checkRun(
  history: boolean,
  extras: readonly AtomicStep[],
  race: Race,
  setup: readonly AtomicStep[] = [seed],
  isolationLevel: Isolation = "read_committed",
) {
  const [firstPool, secondPool, observer] = pools;
  if (
    firstPool === undefined ||
    secondPool === undefined ||
    observer === undefined
  )
    throw new Error("PostgreSQL pools are unavailable");
  const graph = graphForRun();
  const firstClient = await firstPool.connect();
  const secondClient = await secondPool.connect().catch((error: unknown) => {
    firstClient.release();
    throw error;
  });
  const releaseHolder = createGate();
  const secondSettled = createGate();
  const firstWritten = createGate();
  const firstLocked = createGate();
  const secondLocked = createGate();
  const start = createGate();
  const open = new Set<number>();
  const attempts: [number, number] = [0, 0];
  const activeStep: [number | undefined, number | undefined] = [
    undefined,
    undefined,
  ];
  const overlapping: [number, number] = [0, 0];
  const completed: [number, number] = [0, 0];
  const failures: Failure[] = [];
  const serverErrors: ServerError[] = [];
  const waits: Wait[] = [];
  const acquiredLocks: AcquiredRowLock[] = [];
  const generated = race === "generated";
  const bodies =
    race === "cycle" || race === "callerOrder" ?
      ([
        extras.filter((_, index) => index % 2 === 0),
        extras.filter((_, index) => index % 2 === 1),
      ] as const)
    : ([
        [...extras.filter((_, index) => index % 2 === 0), guarded("beta")],
        [...extras.filter((_, index) => index % 2 === 1), guarded("gamma")],
      ] as const);
  // Observe the wire before the store translates or retries a server error.
  function trace(client: PoolClient, index: 0 | 1) {
    let statement = "";
    const originalDescriptor = Object.getOwnPropertyDescriptor(client, "query");
    const boundQuery = client.query.bind(client) as (
      ...args: unknown[]
    ) => unknown;
    client.query = ((...args: unknown[]) => {
      statement = queryText(args[0]);
      return boundQuery(...args);
    }) as typeof client.query;
    function record({ code, detail, message }: DatabaseError) {
      if (code)
        serverErrors.push({
          transaction: index + 1,
          attempt: attempts[index],
          stepIndex: activeStep[index],
          statement,
          code,
          detail,
          message,
        });
    }
    client.connection.on("errorMessage", record);
    return () => {
      client.connection.off("errorMessage", record);
      if (originalDescriptor === undefined)
        Reflect.deleteProperty(client, "query");
      else Object.defineProperty(client, "query", originalDescriptor);
    };
  }
  const detachFirst = trace(firstClient, 0);
  const detachSecond = trace(secondClient, 1);
  try {
    const firstBackend = createPostgresBackend(drizzle(firstClient));
    const secondBackend = createPostgresBackend(drizzle(secondClient));
    const [firstStore] = await createStoreWithSchema(graph, firstBackend, {
      history,
    });
    const [secondStore] = await createStoreWithSchema(graph, secondBackend, {
      history,
    });
    for (const step of setup) await runAtomic(firstStore, step);
    const seedAnchor = history ? await firstStore.recordedNow() : undefined;
    const pids = await Promise.all([
      backendPid(firstClient),
      backendPid(secondClient),
    ]);
    const [firstPid, secondPid] = pids;
    if (
      firstPid === undefined ||
      secondPid === undefined ||
      firstPid === secondPid
    )
      throw new Error("expected two pinned sessions");
    const sessionPids = [firstPid, secondPid] as const;
    const stores = [firstStore, secondStore] as const;
    const execute = async (index: 0 | 1): Promise<Commit | undefined> => {
      try {
        const steps = bodies[index];
        const { result, receipt } = await stores[index].transactionWithReceipt(
          async (transaction) => {
            attempts[index] += 1;
            const initial = attempts[index] === 1;
            open.add(index);
            // Only the first attempts rendezvous. Replay the immutable body
            // into fresh output and retain only what the store commits.
            try {
              if (initial) {
                if (open.size === 2) start.open();
                await start.opened;
                if (!generated && race !== "callerOrder" && index === 1)
                  await firstWritten.opened;
              }
              const output: unknown[] = [];
              for (const [position, step] of steps.entries()) {
                const measured =
                  generated &&
                  initial &&
                  position < steps.length - 1 &&
                  open.size === 2;
                if (measured) overlapping[index] += 1;
                activeStep[index] = position;
                try {
                  output.push(
                    normalizePublicValue(await runAtomic(transaction, step)),
                  );
                } finally {
                  activeStep[index] = undefined;
                }
                if (measured && open.has(1 - index)) completed[index] += 1;
                await sampleHeldRowLocks(
                  observer,
                  graph.id,
                  sessionPids[index],
                  index === 0 ? 1 : 2,
                  attempts[index],
                  position,
                  acquiredLocks,
                );
                if (race === "callerOrder" && initial && position === 0) {
                  if (index === 0) firstLocked.open();
                  else secondLocked.open();
                  await firstLocked.opened;
                  await secondLocked.opened;
                } else if (
                  !generated &&
                  race !== "callerOrder" &&
                  initial &&
                  index === 0 &&
                  position === 0
                ) {
                  firstWritten.open();
                  if (race === "snapshot") await secondSettled.opened;
                  else await releaseHolder.opened;
                }
              }
              return output;
            } finally {
              activeStep[index] = undefined;
              open.delete(index);
              if (index === 0) firstWritten.open();
            }
          },
          {
            retry: { attempts: 3 },
            isolationLevel,
          },
        );
        return { index, steps, values: result, anchor: receipt.recorded };
      } catch (error) {
        failures.push(failure(index + 1, error));
        return undefined;
      } finally {
        if (index === 1) secondSettled.open();
        start.open();
        firstWritten.open();
        firstLocked.open();
        secondLocked.open();
        releaseHolder.open();
      }
    };
    let done = false;
    const operations = Promise.all([execute(0), execute(1)]).finally(() => {
      done = true;
    });
    try {
      await observe(
        observer,
        sessionPids,
        () => done,
        releaseHolder.open,
        waits,
        attempts,
        activeStep,
      );
    } finally {
      releaseHolder.open();
      await operations;
    }
    const settled = await operations;
    const committed = settled.filter((entry) => entry !== undefined);
    // A deliberate rollback also proves that a successful write before failure is absent.
    const rollbackId = `rolled-back-${graphNumber}`;
    let deliberateRollback = false;
    try {
      await firstStore.transaction(async (transaction) => {
        await transaction.nodes.User.create(
          { key: rollbackId, label: "alpha" },
          { id: rollbackId },
        );
        throw new Error("deliberate rollback");
      });
    } catch (error) {
      if (!(error instanceof Error) || error.message !== "deliberate rollback")
        throw error;
      deliberateRollback =
        (await firstStore.nodes.User.getById(rollbackId as never)) ===
        undefined;
    }
    // This workload creates edges (via createEdges / executeAtomicEdgeBatch),
    // but it has no identity enablement, no hard node deletes (store.delete is
    // soft), and no provenance claims, so none of the ledgered KNOWN_DEADLOCKS
    // entries can occur. Classify every 40P01/55P03 against finding 1's exact
    // signature or the narrow cross-call caller-order evidence rules, and fail
    // immediately on any other deadlock or lock-unavailable.
    const lockConflicts = serverErrors.filter(
      (error) => error.code === "40P01" || error.code === "55P03",
    );
    const lockClassifications: LockClassification[] = [];
    const unexpectedLockConflicts: ServerError[] = [];
    const unretriedCallerOrder: ServerError[] = [];
    let finding1Deadlocks = 0;
    let callerOrderDeadlocks = 0;
    for (const conflict of lockConflicts) {
      const classification = classifyLockConflict(
        conflict,
        sessionPids,
        waits,
        acquiredLocks,
      );
      if (classification === undefined) unexpectedLockConflicts.push(conflict);
      else {
        lockClassifications.push(classification);
        if (classification === FINDING_1_LABEL) finding1Deadlocks += 1;
        else {
          callerOrderDeadlocks += 1;
          const totalAttempts = attempts[conflict.transaction - 1] ?? 0;
          if (conflict.attempt < 3 && totalAttempts <= conflict.attempt)
            unretriedCallerOrder.push(conflict);
        }
      }
    }
    const report: Report = {
      race,
      isolationLevel,
      history,
      committed: committed.length,
      failures,
      attempts,
      overlapping,
      completed,
      waits: waits.length,
      serializationFailures: serverErrors.filter(
        (error) => error.code === "40001",
      ).length,
      finding1Deadlocks,
      callerOrderDeadlocks,
      lockClassifications,
      deliberateRollback,
      serverErrors,
    };
    reports.push(report);
    process.stdout.write(`serial run ${JSON.stringify(report)}\n`);
    if (finding1Deadlocks > 0) {
      process.stdout.write(
        `${FINDING_1_LABEL} ${JSON.stringify({ setup, bodies, pids, waits, serverErrors })}\n`,
      );
    }
    if (callerOrderDeadlocks > 0) {
      process.stdout.write(
        `${CALLER_ORDER_LABEL} ${JSON.stringify({ setup, bodies, pids, waits, acquiredLocks, serverErrors })}\n`,
      );
    }
    if (unexpectedLockConflicts.length > 0) {
      throw new Error(
        `unexpected lock conflict: ${JSON.stringify({
          unexpectedLockConflicts,
          pids,
          waits,
          acquiredLocks,
          setup,
          bodies,
          serverErrors,
        })}`,
      );
    }
    expect(unretriedCallerOrder).toEqual([]);
    expect(deliberateRollback).toBe(true);
    const actual: Observation["state"] = normalizePublicValue({
      nodes: [
        ...(await firstStore.nodes.User.find(undefined, {
          temporalMode: "includeTombstones",
        })),
        ...(await firstStore.nodes.Article.find(undefined, {
          temporalMode: "includeTombstones",
        })),
      ],
      edges: [
        ...(await firstStore.edges.authored.find(undefined, {
          temporalMode: "includeTombstones",
        })),
        ...(await firstStore.edges.related.find(undefined, {
          temporalMode: "includeTombstones",
        })),
      ],
    }) as Observation["state"];
    async function readAt(anchor: RecordedInstant) {
      const view = firstStore.asOfRecorded(anchor);
      const userPage = await view.nodes.User.scan();
      const articlePage = await view.nodes.Article.scan();
      const authoredPage = await view.edges.authored.scan();
      const relatedPage = await view.edges.related.scan();
      return projected({
        nodes: [...userPage.data, ...articlePage.data],
        edges: [...authoredPage.data, ...relatedPage.data],
      });
    }
    const observed: Commit[] = [];
    for (const entry of committed) {
      observed.push(
        entry.anchor === undefined ?
          entry
        : { ...entry, snapshot: await readAt(entry.anchor) },
      );
    }
    if (race === "snapshot")
      expect(committed.map((entry) => entry.values)).toEqual([
        [false, false],
        [true],
      ]);
    // Finding 2 ("snapshot") intentionally tests serialExplanation against the
    // READ COMMITTED default so unskipping it reproduces the serial-order gap.
    const model =
      isolationLevel === "serializable" || race === "snapshot" ?
        serialExplanation(observed, actual, setup)
      : checkCalls(setup, observed, actual, history);
    if (history) {
      const finalAnchor = await firstStore.recordedNow();
      if (seedAnchor === undefined || finalAnchor === undefined)
        throw new Error("missing history anchor");
      for (const [anchor, expected] of [
        [seedAnchor, model.visibleAfterStep[setup.length - 1]],
        [finalAnchor, model.visibleAfterStep.at(-1)],
      ] as const) {
        if (!expected) throw new Error("missing model state");
        expect(await readAt(anchor)).toEqual(projected(expected));
      }
    }
    if (!generated && race !== "snapshot")
      expect(waits.some((wait) => wait.pid === secondPid)).toBe(true);
    return report;
  } finally {
    detachFirst();
    detachSecond();
    firstClient.release();
    secondClient.release();
  }
}

// Give both writers a generated first operation even when the random
// command tail shrinks away. Race distinct ids for one key, or update
// two live rows so either writer can reach the final guard first.
const create = atomic.filter((step) => step.kind === "createNode");
const update = atomic.filter(
  (step) => step.kind === "updateNode" && step.expectedLabel === undefined,
);
const openers = fc.oneof(
  fc.tuple(create, create).map(([left, right]) => [
    { ...left, id: "user-2", node: "User" as const },
    { ...right, id: "user-3", node: "User" as const, key: left.key },
  ]),
  fc.tuple(update, update).map(([left, right]) => [
    { ...left, node: "User" as const, id: "user-1" },
    { ...right, node: "Article" as const, id: "article-1" },
  ]),
);

function createUser(id: string, key: string): AtomicStep {
  return { kind: "createNode", node: "User", id, key, label: "alpha" };
}

describe.runIf(process.env["POSTGRES_URL"])(
  "serial-order oracle on server PostgreSQL",
  () => {
    // apps/docs/src/content/docs/schemas-stores.md:3413-3414 documents the
    // READ COMMITTED default. Only SERIALIZABLE requires a serial order.
    it.skip("reproduces split visibility at the READ COMMITTED default (schemas-stores.md:3413-3414), with serial order checked under SERIALIZABLE", async () => {
      await checkRun(
        false,
        [
          {
            kind: "updateNode",
            node: "User",
            id: "user-0",
            label: "beta",
            expectedLabel: "gamma",
          },
        ],
        "snapshot",
      );
    });

    // A node insert can hold the id while waiting for the other writer’s unique key.
    it.skip("avoids a deadlock between a node id and a unique claim", async () => {
      const report = await checkRun(
        false,
        [
          createUser("user-3", "beta"),
          createUser("user-2", "beta"),
          createUser("user-2", "gamma"),
        ],
        "cycle",
        [],
      );
      expect(report.serverErrors.map((error) => error.code)).not.toContain(
        "40P01",
      );
    });
    it("rechecks a waiting guard at read committed", async () => {
      const report = await checkRun(false, [], "guard");
      expect(report.committed).toBe(2);
    });

    it("rolls back a transaction refused on a shared unique key", async () => {
      const report = await checkRun(
        false,
        [
          {
            kind: "createNode",
            node: "User",
            id: "user-1",
            key: "contested",
            label: "alpha",
          },
          {
            kind: "createNode",
            node: "User",
            id: "user-2",
            key: "contested",
            label: "beta",
          },
        ],
        "unique",
      );
      expect(report.committed).toBe(1);
      expect(report.failures).toMatchObject([{ name: "UniquenessError" }]);
    });
    it.each(["repeatable_read", "serializable"] as const)(
      "replays the waiting writer after a serialization failure at %s",
      async (isolation) => {
        const report = await checkRun(false, [], "retry", [seed], isolation);
        expect(report.serializationFailures).toBeGreaterThanOrEqual(1);
        const serializationFailure = report.serverErrors.find(
          (error) => error.transaction === 2 && error.code === "40001",
        );
        expect(serializationFailure).toBeDefined();
        expect(serializationFailure?.statement.trim().length).toBeGreaterThan(
          0,
        );
        expect(report.attempts).toEqual([1, 2]);
        expect(report.committed).toBe(2);
      },
    );

    it("classifies and retries a deterministic cross-call caller-order deadlock with a serial outcome", async () => {
      const report = await checkRun(
        false,
        [
          { kind: "updateNode", node: "User", id: "user-1", label: "beta" },
          {
            kind: "updateNode",
            node: "Article",
            id: "article-1",
            label: "gamma",
          },
          {
            kind: "updateNode",
            node: "Article",
            id: "article-1",
            label: "beta",
          },
          { kind: "updateNode", node: "User", id: "user-1", label: "gamma" },
        ],
        "callerOrder",
        [
          {
            kind: "createNode",
            node: "User",
            id: "user-1",
            key: "u1",
            label: "alpha",
          },
          {
            kind: "createNode",
            node: "Article",
            id: "article-1",
            key: "a1",
            label: "alpha",
          },
        ],
        "serializable",
      );
      expect(report.serverErrors.map((error) => error.code)).toContain("40P01");
      expect(report.callerOrderDeadlocks).toBe(1);
      expect(report.finding1Deadlocks).toBe(0);
      expect(report.lockClassifications).toEqual([CALLER_ORDER_LABEL]);
      expect(report.attempts.some((count) => count >= 2)).toBe(true);
      expect(report.committed).toBe(2);
    });

    // PostgreSQL recorded capture requires READ COMMITTED (limitations.md:1113).
    const generatedModeSummaries = new Map<
      string,
      ReturnType<typeof summarizeReports>
    >();
    const generatedModeRuns: Report[] = [];

    it.for([
      { isolation: "serializable", history: false },
      { isolation: "read_committed", history: false },
      { isolation: "read_committed", history: true },
    ] as const)(
      "checks generated transactions at $isolation with history=$history",
      { timeout: propertyTestTimeout(240_000) },
      async ({ isolation, history }, { annotate, task }) => {
        const runs: Report[] = [];
        const runCount = propertyRuns({ ci: 60, local: 60 });
        // The pglite command vocabulary excludes reentrant root calls.
        // All transactions here execute against the server.
        await fc.assert(
          fc.asyncProperty(
            workloadTail(4, "pglite"),
            openers,
            async (commands, pair) => {
              const setup = SEED_STEPS.filter(
                (step): step is AtomicStep =>
                  (step.kind === "createNode" && step.id !== "user-2") ||
                  step.kind === "createEdge",
              );
              const steps = await materializeCommands([commands, []]);
              runs.push(
                await checkRun(
                  history,
                  [...pair, ...atomicSteps(steps)],
                  "generated",
                  setup,
                  isolation,
                ),
              );
            },
          ),
          { numRuns: runCount },
        );
        const summary = summarizeReports(runs);
        const modeKey = `${isolation}:history=${String(history)}`;
        generatedModeSummaries.set(modeKey, summary);
        generatedModeRuns.push(...runs);
        (task.meta as Record<string, unknown>)["serialOracle"] = summary;
        await annotate(
          `serial summary (${isolation}, history=${String(history)}): ${JSON.stringify(summary)}`,
        );
        // Recorded capture serializes writers on the per-graph recorded-clock
        // fence, so both cannot complete writes in one run; require both
        // transactions to win the fence across the budget while the peer is open.
        // Without recorded capture, require a run where both transactions
        // completed a generated step while the peer was open.
        const overlapSatisfied =
          history ?
            runs.some(
              (run) =>
                run.overlapping.every((count) => count > 0) &&
                (run.completed[0] ?? 0) > 0,
            ) &&
            runs.some(
              (run) =>
                run.overlapping.every((count) => count > 0) &&
                (run.completed[1] ?? 0) > 0,
            )
          : runs.some(
              (run) =>
                run.overlapping.every((count) => count > 0) &&
                run.completed.every((count) => count > 0),
            );
        const doubleCommits = summary.histogram[2] ?? 0;
        const modeCounts = `${isolation} (history=${String(history)}): doubleCommits=${doubleCommits}/${summary.runs}, histogram=${summary.histogram.join("/")}, twoWayOverlap=${summary.bothCompletedOverlap}, completions=[T1:${summary.t1CompletedOverlap},T2:${summary.t2CompletedOverlap}], 40001=${summary.serialization}, 40P01=${summary.deadlocks} (finding1=${summary[FINDING_1_LABEL]}, callerOrder=${summary[CALLER_ORDER_LABEL]})`;
        expect(overlapSatisfied, `overlap guard failed for ${modeCounts}`).toBe(
          true,
        );
        const minDoubleCommits = 1;
        expect(
          doubleCommits,
          `double-commit floor (<${minDoubleCommits}) failed for ${modeCounts}`,
        ).toBeGreaterThanOrEqual(minDoubleCommits);
      },
    );

    it("checks generated transactions pooled double-commit floor across all modes", async ({
      annotate,
      task,
    }) => {
      const pooledSummary = summarizeReports(generatedModeRuns);
      const pooledDoubleCommits = pooledSummary.histogram[2] ?? 0;
      const modeKeys = [
        "serializable:history=false",
        "read_committed:history=false",
        "read_committed:history=true",
      ] as const;
      const perModeCounts = modeKeys.map((key) => {
        const modeSummary = generatedModeSummaries.get(key);
        const doubleCommits = modeSummary?.histogram[2] ?? 0;
        const runs = modeSummary?.runs ?? 0;
        return `${key}=${doubleCommits}/${runs}`;
      });
      const minPooledDoubleCommits = pooledSummary.runs >= 180 ? 10 : 1;
      const pooledDiagnostics = `pooled=${pooledDoubleCommits}/${pooledSummary.runs}, histogram=${pooledSummary.histogram.join("/")}, perMode=[${perModeCounts.join(", ")}], 40001=${pooledSummary.serialization}, 40P01=${pooledSummary.deadlocks} (finding1=${pooledSummary[FINDING_1_LABEL]}, callerOrder=${pooledSummary[CALLER_ORDER_LABEL]})`;
      (task.meta as Record<string, unknown>)["serialOracle"] = {
        ...pooledSummary,
        perMode: Object.fromEntries(
          modeKeys.map((key) => [
            key,
            generatedModeSummaries.get(key)?.histogram[2] ?? 0,
          ]),
        ),
      };
      await annotate(`pooled serial summary: ${pooledDiagnostics}`);
      expect(
        pooledDoubleCommits,
        `pooled double-commit floor (<${minPooledDoubleCommits}) failed: ${pooledDiagnostics}`,
      ).toBeGreaterThanOrEqual(minPooledDoubleCommits);
    });
  },
);

it("rejects a synthetic lost guarded update", () => {
  const baseline = runReferenceModel({
    dialect: "pglite",
    history: false,
    steps: [seed],
  });
  const corrupted: Observation["state"] = {
    ...baseline.observation.state,
    nodes: baseline.observation.state.nodes.map((node) => {
      if (typeof node !== "object" || node === null)
        throw new Error("expected node");
      return { ...node, label: "lost" };
    }),
  };
  expect(() =>
    serialExplanation(
      [
        { index: 0, steps: [guarded("beta")], values: [true] },
        { index: 1, steps: [guarded("gamma")], values: [true] },
      ],
      corrupted,
    ),
  ).toThrow(/no serial order explains outcome/u);
});

it("rejects impossible returns even when gamma at version two is serializable", () => {
  const state = runReferenceModel({
    dialect: "pglite",
    history: false,
    steps: [seed, guarded("gamma")],
  }).observation.state;
  const first = { index: 0, steps: [guarded("beta")], values: [false] };
  const second = { index: 1, steps: [guarded("gamma")], values: [true] };
  expect(() => serialExplanation([first, second], state)).not.toThrow();
  expect(() =>
    serialExplanation([{ ...first, values: [true] }, second], state),
  ).toThrow(/no serial order explains outcome/u);
});

it("accepts split visibility under per-call checks while rejecting a lost guarded update", () => {
  const state = runReferenceModel({
    dialect: "pglite",
    history: false,
    steps: [seed, guarded("gamma")],
  }).observation.state;
  const splitFirst: Commit = {
    index: 0,
    steps: [
      {
        kind: "updateNode",
        node: "User",
        id: "user-0",
        label: "beta",
        expectedLabel: "gamma",
      },
      guarded("beta"),
    ],
    values: [false, false],
  };
  const splitSecond: Commit = {
    index: 1,
    steps: [guarded("gamma")],
    values: [true],
  };
  expect(() =>
    checkCalls([seed], [splitFirst, splitSecond], state, false),
  ).not.toThrow();
  expect(() => serialExplanation([splitFirst, splitSecond], state)).toThrow(
    /no serial order explains outcome/u,
  );
  expect(() =>
    checkCalls(
      [seed],
      [
        { index: 0, steps: [guarded("beta")], values: [true] },
        { index: 1, steps: [guarded("gamma")], values: [true] },
      ],
      state,
      false,
    ),
  ).toThrow(/no per-call visibility explains outcome/u);
});

it("classifies finding 1 deadlocks and rejects any other 40P01 or 55P03", () => {
  const pids = [100, 101] as const;
  const statement = `${FINDING_1_STATEMENT_PREFIX} ("ordinal") AS (VALUES ($1))`;
  const detail =
    "Process 100 waits for ShareLock on transaction 10; blocked by process 101.\nProcess 101 waits for ShareLock on transaction 11; blocked by process 100.";
  const waits: readonly Wait[] = [
    {
      pid: 100,
      blocker: 101,
      query: statement,
      blocking_query: statement,
      locktype: "transactionid",
      mode: "ShareLock",
      transactionid: "10",
    },
    {
      pid: 101,
      blocker: 100,
      query: statement,
      blocking_query: statement,
      locktype: "transactionid",
      mode: "ShareLock",
      transactionid: "11",
    },
  ];
  const finding1: ServerError = {
    transaction: 2,
    attempt: 1,
    statement,
    code: "40P01",
    detail,
    message: "deadlock detected",
  };
  expect(classifyLockConflict(finding1, pids, waits)).toBe(FINDING_1_LABEL);
  expect(
    classifyLockConflict(
      { ...finding1, statement: 'INSERT INTO "typegraph_edges" VALUES ($1)' },
      pids,
      waits,
    ),
  ).toBeUndefined();
  expect(
    classifyLockConflict(
      finding1,
      pids,
      waits.map((wait, index) =>
        index === 1 ?
          { ...wait, query: 'INSERT INTO "typegraph_edges" VALUES ($1)' }
        : wait,
      ),
    ),
  ).toBeUndefined();
  expect(
    classifyLockConflict(
      {
        ...finding1,
        detail:
          "Process 100 waits for ExclusiveLock on tuple (0,1); blocked by process 101.\nProcess 101 waits for ShareLock on transaction 11; blocked by process 100.",
      },
      pids,
      waits,
    ),
  ).toBeUndefined();
  expect(
    classifyLockConflict(finding1, pids, waits.slice(0, 1)),
  ).toBeUndefined();
  expect(
    classifyLockConflict(
      { ...finding1, code: "55P03", message: "could not obtain lock" },
      pids,
      waits,
    ),
  ).toBeUndefined();
});

it("classifies cross-call caller-order deadlocks and rejects same-call or incomplete evidence", () => {
  const pids = [200, 201] as const;
  const statement =
    'SELECT * FROM "typegraph_nodes" WHERE graph_id = $1 AND kind = $2 AND id = $3 FOR UPDATE';
  const detail =
    "Process 201 waits for ShareLock on transaction 501; blocked by process 200.\nProcess 200 waits for ShareLock on transaction 502; blocked by process 201.";
  const waits: readonly Wait[] = [
    {
      pid: 200,
      blocker: 201,
      query: statement,
      blocking_query: statement,
      locktype: "transactionid",
      mode: "ShareLock",
      transactionid: "502",
      row: "typegraph_nodes:(0,4)",
      waiterAttempt: 1,
      waiterStep: 1,
      blockerAttempt: 1,
    },
    {
      pid: 201,
      blocker: 200,
      query: statement,
      blocking_query: statement,
      locktype: "transactionid",
      mode: "ShareLock",
      transactionid: "501",
      row: "typegraph_nodes:(0,2)",
      waiterAttempt: 1,
      waiterStep: 2,
      blockerAttempt: 1,
    },
  ];
  const acquiredLocks: readonly AcquiredRowLock[] = [
    {
      transaction: 1,
      attempt: 1,
      transactionid: "501",
      row: "typegraph_nodes:(0,2)",
      kind: "User",
      id: "user-1",
      stepIndex: 0,
    },
    {
      transaction: 2,
      attempt: 1,
      transactionid: "502",
      row: "typegraph_nodes:(0,4)",
      kind: "Article",
      id: "article-1",
      stepIndex: 0,
    },
  ];
  const callerOrderError: ServerError = {
    transaction: 2,
    attempt: 1,
    stepIndex: 2,
    statement,
    code: "40P01",
    detail,
    message: "deadlock detected",
  };
  expect(
    classifyLockConflict(callerOrderError, pids, waits, acquiredLocks),
  ).toBe(CALLER_ORDER_LABEL);
  // Same-call cycle: T1's held lock came from the same step that waits.
  expect(
    classifyLockConflict(
      callerOrderError,
      pids,
      waits,
      acquiredLocks.map((lock) =>
        lock.transaction === 1 ? { ...lock, stepIndex: 1 } : lock,
      ),
    ),
  ).toBeUndefined();
  // Same-call cycle: T2's held lock came from the same step that waits.
  expect(
    classifyLockConflict(
      callerOrderError,
      pids,
      waits,
      acquiredLocks.map((lock) =>
        lock.transaction === 2 ? { ...lock, stepIndex: 2 } : lock,
      ),
    ),
  ).toBeUndefined();
  // Same-call cycle inside step 0 for both transactions.
  expect(
    classifyLockConflict(
      { ...callerOrderError, stepIndex: 0 },
      pids,
      waits.map((wait) => ({ ...wait, waiterStep: 0 })),
      acquiredLocks,
    ),
  ).toBeUndefined();
  // Incomplete evidence: missing acquisition record for one or both sides.
  expect(
    classifyLockConflict(callerOrderError, pids, waits, []),
  ).toBeUndefined();
  expect(
    classifyLockConflict(
      callerOrderError,
      pids,
      waits,
      acquiredLocks.slice(0, 1),
    ),
  ).toBeUndefined();
  // Incomplete evidence: missing waited row identity from pg_locks.
  expect(
    classifyLockConflict(
      callerOrderError,
      pids,
      waits.map((wait, index) =>
        index === 0 ? { ...wait, row: undefined } : wait,
      ),
      acquiredLocks,
    ),
  ).toBeUndefined();
  // Same row on both waits (not opposite row order).
  expect(
    classifyLockConflict(
      callerOrderError,
      pids,
      waits.map((wait) => ({ ...wait, row: "typegraph_nodes:(0,2)" })),
      acquiredLocks,
    ),
  ).toBeUndefined();
  // Any 55P03 still fails even when caller-order acquisitions exist.
  expect(
    classifyLockConflict(
      { ...callerOrderError, code: "55P03", message: "could not obtain lock" },
      pids,
      waits,
      acquiredLocks,
    ),
  ).toBeUndefined();
});
