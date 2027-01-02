/**
 * Pins specs/MarkedCommit.tla: TypeGraph's `COMMIT` never commits a
 * transaction the caller opened in place of the one TypeGraph opened, and an
 * outcome is reported only when it is known.
 *
 * The conformance runs drive real transactions on server PostgreSQL (when
 * `POSTGRES_URL` names one). The trace is recorded where statements are handed
 * to the `pg` client, below TypeGraph and Drizzle; which transaction became
 * durable is read afterwards on another connection.
 *
 * Every generated schedule runs twice, on a client whose `COMMIT` carries the
 * marker's check and on one that hides its protocol connection, which takes
 * the separate read: the outcome and the durable rows must be equal. The
 * failing control removes the check from the text on its way to the server and
 * must be rejected by the spec.
 */
import { readFileSync } from "node:fs";
import path from "node:path";

import { DrizzleQueryError, sql as nativeSql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { check, conform, type Observation } from "everystate";
import fc from "fast-check";
import { Client, Pool } from "pg";
import { beforeAll, describe, expect, it } from "vitest";

import {
  TransactionOutcomeUnknownError,
  TransactionRolledBackError,
} from "../../src";
import { createPostgresBackend } from "../../src/backend/drizzle/postgres";
import { sql } from "../../src/query/sql-fragment";
import { asCompiledRowsSql } from "../../src/query/sql-intent";
import { requireDefined } from "../../src/utils/presence";
import { provisionPostgresTestDatabase } from "../postgres-test-database";
import { propertyRuns } from "../property/run-budget";

const root = "MarkedCommit";
const specs = path.resolve(import.meta.dirname, "../../specs");
const modules = {
  MarkedCommit: readFileSync(path.join(specs, "MarkedCommit.tla"), "utf8"),
};
const CONFIGS = {
  begin: readFileSync(path.join(specs, "MarkedCommit.cfg"), "utf8"),
  release: readFileSync(path.join(specs, "MarkedCommitOnRelease.cfg"), "utf8"),
} as const;

const DESIGNS = ["begin", "release"] as const;
const MUTANTS = [
  "no-guard",
  "check-after-commit",
  "session-marker",
  "late-plant",
  "apart",
] as const;

describe.each(DESIGNS)("MarkedCommit, planted at %s", (design) => {
  const config = CONFIGS[design];

  it("holds in every reachable state", () => {
    expect(check({ root, modules, config }).result).toMatchObject({
      status: "ok",
      queue: 0,
    });
  });

  it.each(MUTANTS)("commits the caller's transaction under %s", (mutant) => {
    // KnownOutcome also catches these; alone, NoForeignCommit must.
    const changed = config
      .replace('"none"', JSON.stringify(mutant))
      .replace("INVARIANT KnownOutcome", "");
    expect(check({ root, modules, config: changed }).result).toMatchObject({
      status: "invariant",
      name: "NoForeignCommit",
    });
  });

  it("reports a commit that did not happen without the guard", () => {
    const changed = config
      .replace('"none"', '"no-guard"')
      .replace("INVARIANT NoForeignCommit", "");
    expect(check({ root, modules, config: changed }).result).toMatchObject({
      status: "invariant",
      name: "KnownOutcome",
    });
  });
});

describe.each(DESIGNS)("conflict advice, planted at %s", (design) => {
  it.each([
    { mutant: "stale-conflict", invariant: "AdviceNamesTheAbort" },
    { mutant: "keep-unread", invariant: "AdviceIsSafe" },
    { mutant: "keep-unread", invariant: "AdviceNamesTheAbort" },
    { mutant: "cleanup-clears", invariant: "AdviceIsComplete" },
    { mutant: "first-failure-kept", invariant: "AdviceNamesTheAbort" },
    { mutant: "first-failure-kept", invariant: "AdviceIsComplete" },
    { mutant: "lost-reply-rolled-back", invariant: "KnownOutcome" },
    { mutant: "cleanup-failure-rolled-back", invariant: "KnownOutcome" },
    { mutant: "cleanup-failure-rolled-back", invariant: "LostIsUnknown" },
    { mutant: "cleanup-advises", invariant: "AdviceIsSafe" },
    { mutant: "foreign-report-passes", invariant: "ReplayIsSafe" },
  ])("$invariant rejects $mutant", ({ mutant, invariant }) => {
    const changed = CONFIGS[design]
      .replace('"none"', JSON.stringify(mutant))
      .replaceAll(/^INVARIANT (?!TypeOK).*\n/gm, "")
      .concat(`INVARIANT ${invariant}\n`);
    expect(check({ root, modules, config: changed }).result).toMatchObject({
      status: "invariant",
      name: invariant,
    });
  });
});

const TEST_DATABASE_URL = await provisionPostgresTestDatabase(import.meta.url);

const PLANT = "set local typegraph.transaction_marker";
const MARKER_READ = "select current_setting('typegraph.transaction_marker'";
const GUARDED_COMMIT = /^select case .*; commit$/i;
const CALLER = "/* caller */";
const TABLE = "marked_commit_rows";

const RECOVERY = "attempt_recovery";

type Move =
  | "commit"
  | "rollback"
  | "replace"
  | "fail"
  | "conflict"
  /** The same failures inside a savepoint the caller rolls back to. */
  | "recovered-fail"
  | "recovered-conflict"
  /** That rollback, and a plain statement, whose reply the client loses. */
  | "recovered-unread"
  | "unread"
  /** That rollback and a second failure in one submission, which gets one reply. */
  | "conflict-then-fail"
  | "fail-then-conflict"
  /** A statement an aborted transaction refuses for its own text. */
  | "misspelled";

const FAILURES = {
  fail: "select 1/0",
  conflict: "do $$ begin raise sqlstate '40001'; end $$",
} as const;

const ROLL_BACK_TO_RECOVERY = `rollback to savepoint ${RECOVERY}`;
const MISSPELLED = "rollback to savepoint attempt_missing";

type Schedule = Readonly<{
  /** Who hands the raw handle out; `none` never does. */
  route: "native" | "none";
  moves: readonly Move[];
  /** Whether the callback awaits its last moves or leaves them running. */
  floating: boolean;
  /**
   * Turns after the callback resolved in which the caller ends the transaction
   * and opens another, aimed at the window before the `COMMIT`.
   */
  lateTurns: number | undefined;
  /**
   * How the callback ends: with an error of its own, or with the refusal of one
   * more statement when the transaction is aborted, or with the report of another
   * transaction, on a connection of its own, that a conflict rolled back.
   */
  rejects: false | "own" | "refusal" | "foreign";
}>;

type Clients =
  /** `pg` as it is. */
  | "fusing"
  /** A client that gives no evidence of its protocol. */
  | "opaque"
  /** `pg`, with the marker's check cut from the text on the wire. */
  | "guard-cut"
  /**
   * `pg`, losing the reply to the `COMMIT`, under a Drizzle that rejects with
   * the client's own error, as the releases before its `DrizzleQueryError` do.
   */
  | "reply-lost"
  /**
   * The same, and the server refuses the `ROLLBACK` Drizzle then sends, whose
   * failure Drizzle passes on in place of the lost reply. `wrapped` is the
   * installed Drizzle, which wraps that failure in an error of its own.
   */
  | "cleanup-canceled"
  | "cleanup-conflict"
  | "cleanup-conflict-wrapped";

/** What the server answers the driver's `ROLLBACK` after the lost reply with. */
const CLEANUP_FAILURES: Readonly<Partial<Record<Clients, string>>> = {
  "cleanup-canceled": "do $$ begin raise sqlstate '57014'; end $$",
  "cleanup-conflict": FAILURES.conflict,
  "cleanup-conflict-wrapped": FAILURES.conflict,
};

function losesReply(clients: Clients): boolean {
  return clients === "reply-lost" || CLEANUP_FAILURES[clients] !== undefined;
}

type Run = Readonly<{
  design: (typeof DESIGNS)[number];
  trace: readonly Observation[];
  outcome: string;
  /** Whether the report says that a conflict ended the transaction. */
  advice: boolean;
  durable: readonly string[];
  guarded: boolean;
  /** What the transaction rejected with. */
  failure: unknown;
}>;

/** Marks a statement whose reply the client reports as timed out. */
const UNREAD = "/* unread */";
const PROBE = "select 'probe'";

const LOST_REPLY = new Error("Connection terminated unexpectedly");
const CALLER_REJECTION = new Error("the callback's own rejection");

function ignored(): void {
  // The trace and the final outcome carry what these settlements say.
}

function textOf(statement: unknown): string {
  const text: unknown =
    typeof statement === "string" ? statement : (
      Reflect.get(statement as object, "text")
    );
  return (text as string).trim();
}

function outcomeOf(failure: unknown, foreignReport: unknown): string {
  if (failure === undefined) return "success";
  // Passed on as it is, to a retry loop that acts on what it says.
  if (failure === foreignReport) return "replayable";
  // Before the raw handle is out, the driver's own error says what happened.
  if (
    failure instanceof TransactionOutcomeUnknownError ||
    failure === LOST_REPLY
  ) {
    return "unknown";
  }
  if (failure instanceof TransactionRolledBackError) return "rolled-back";
  if (failure === CALLER_REJECTION) return "rejected";
  throw failure;
}

function adviceOf(failure: unknown): boolean {
  return (
    (failure instanceof TransactionOutcomeUnknownError ||
      failure instanceof TransactionRolledBackError) &&
    failure.details.conflict === true
  );
}

/** Drizzle on `pool`, rejecting a transaction with the client's own error. */
function openRethrowingDatabase(pool: Pool): ReturnType<typeof drizzle> {
  const database = drizzle(pool);
  const transaction = database.transaction.bind(database);
  Object.defineProperty(database, "transaction", {
    value: async (...args: Parameters<typeof transaction>) => {
      try {
        return await transaction(...args);
      } catch (error) {
        throw error instanceof DrizzleQueryError ? error.cause : error;
      }
    },
  });
  return database;
}

/** A pool of one connection whose statements `observe` sees in wire order. */
function openPool(
  clients: Clients,
  observe: (text: string, afterLostReply: boolean) => void,
): Pool {
  let replyLost = false;
  const pool = new Pool({ connectionString: TEST_DATABASE_URL, max: 1 });
  pool.on("error", ignored);
  const connect = pool.connect.bind(pool) as () => Promise<Client>;
  Object.defineProperty(pool, "connect", {
    value: async (): Promise<unknown> => {
      const client = await connect();
      const query = client.query.bind(client) as (
        ...args: unknown[]
      ) => unknown;
      Object.defineProperty(client, "query", {
        configurable: true,
        writable: true,
        value: (statement: unknown, ...rest: unknown[]): unknown => {
          const text = textOf(statement);
          observe(text, replyLost);
          if (clients === "guard-cut" && GUARDED_COMMIT.test(text))
            return query("commit");
          const cleanupFailure = CLEANUP_FAILURES[clients];
          if (replyLost && cleanupFailure !== undefined)
            return query(cleanupFailure);
          const result = query(statement, ...rest);
          if (text.includes(UNREAD)) {
            const timedOut = (): never => {
              throw new Error("Query read timeout");
            };
            return (result as Promise<unknown>).then(timedOut, timedOut);
          }
          return losesReply(clients) && /(^|; )commit$/i.test(text) ?
              (result as Promise<unknown>).then(() => {
                replyLost = true;
                throw LOST_REPLY;
              })
            : result;
        },
      });
      if (clients !== "opaque") return client;
      return new Proxy(client, {
        get(target, property) {
          if (property === "connection") return;
          const value: unknown = Reflect.get(target, property, target);
          return typeof value === "function" ?
              (value.bind(target) as unknown)
            : value;
        },
      });
    },
  });
  return pool;
}

/** What a transaction of its own connection reports after a caught conflict. */
async function reportOfAnotherTransaction(): Promise<unknown> {
  const pool = new Pool({ connectionString: TEST_DATABASE_URL, max: 1 });
  try {
    const report: unknown = await createPostgresBackend(drizzle(pool))
      .transaction(async (target) => {
        await target
          .execute(asCompiledRowsSql(sql.raw(FAILURES.conflict)))
          .catch(ignored);
      })
      .catch((error: unknown) => error);
    expect(report).toBeInstanceOf(TransactionRolledBackError);
    return report;
  } finally {
    await pool.end();
  }
}

async function exercise(schedule: Schedule, clients: Clients): Promise<Run> {
  const admin = new Client({ connectionString: TEST_DATABASE_URL });
  await admin.connect();
  await admin.query(`TRUNCATE ${TABLE}`);

  const trace: Observation[] = [];
  function settle(
    action:
      "Settle" | "LoseReply" | "Reject" | "RejectRefused" | "RejectForeign",
  ): void {
    settled = true;
    trace.push({ action });
  }
  let session = "idle";
  let aborted: "conflict" | "other" | undefined;
  let recoverable = false;
  let refused = false;
  let foreignReport: unknown;
  let settled = false;
  let opened = 0;
  let openRow: string | undefined;
  let design: (typeof DESIGNS)[number] = "release";
  let guarded = false;
  let markerRead = false;

  function loseAnswer(): void {
    if (session === "idle") return;
    trace.push({ action: "LoseAnswer", state: { abort: aborted ?? "none" } });
  }

  /** One statement, in the order the connection is handed them. */
  function observe(text: string, afterLostReply: boolean): void {
    const lower = text.toLowerCase();
    if (afterLostReply) {
      expect(lower).toBe("rollback");
      trace.push({ action: "Cleanup" });
      return;
    }
    if (settled) return;
    if (lower.startsWith(CALLER)) {
      const unread = lower.includes(UNREAD);
      const move = lower.slice(CALLER.length).replace(UNREAD, "").trim();
      if (move === PROBE) {
        if (unread) loseAnswer();
        return;
      }
      if (/^(commit|rollback)$/.test(move)) {
        if (session === "idle") return;
        session = "idle";
        aborted = undefined;
        recoverable = false;
        openRow = undefined;
        trace.push({ action: "End" });
      } else if (move === "begin") {
        if (session !== "idle") return;
        session = "replacement";
        trace.push({ action: "Replace" });
      } else if (move.startsWith("insert")) {
        // A BEGIN inside an open transaction is only a warning, so its insert
        // belongs to the transaction already labeled.
        openRow ??= /'(.+)'/.exec(move)?.[1];
      } else if (move === `savepoint ${RECOVERY}`) {
        if (session !== "idle" && aborted === undefined) recoverable = true;
      } else if (move.startsWith(ROLL_BACK_TO_RECOVERY)) {
        const wasAborted = aborted !== undefined;
        const failing = move.slice(ROLL_BACK_TO_RECOVERY.length);
        if (recoverable) aborted = undefined;
        if (unread) loseAnswer();
        else if (!wasAborted) return;
        else if (!recoverable) trace.push({ action: "Misspell" });
        else if (failing === "") trace.push({ action: "Recover" });
        else {
          aborted = failing === `; ${FAILURES.conflict}` ? "conflict" : "other";
          trace.push({ action: "RecoverAndFail", state: { abort: aborted } });
        }
      } else if (move === MISSPELLED && aborted !== undefined) {
        trace.push({ action: "Misspell" });
      } else if (session !== "idle" && aborted === undefined) {
        aborted = move === FAILURES.conflict ? "conflict" : "other";
        trace.push({ action: "Fail", state: { abort: aborted } });
      }
      return;
    }
    if (lower.startsWith("begin")) {
      session = "original";
      if (lower.includes(PLANT)) design = "begin";
      trace.push({ action: "Begin", state: { marked: design === "begin" } });
    } else if (/(^|; )commit$/.test(lower)) {
      guarded = lower !== "commit";
      settle(losesReply(clients) ? "LoseReply" : "Settle");
    } else if (lower.startsWith(MARKER_READ)) {
      markerRead = true;
    } else if (lower === "rollback") {
      // After the separate read, the rollback is that read's refusal.
      settle(
        markerRead ? "Settle"
        : refused ? "RejectRefused"
        : foreignReport === undefined ? "Reject"
        : "RejectForeign",
      );
    }
  }

  const pool = openPool(clients, observe);
  const backend = createPostgresBackend(
    losesReply(clients) && clients !== "cleanup-conflict-wrapped" ?
      openRethrowingDatabase(pool)
    : drizzle(pool),
  );

  function send(handle: Readonly<{ execute: (query: never) => unknown }>) {
    return (text: string): Promise<unknown> =>
      Promise.resolve(
        handle.execute(nativeSql.raw(`${CALLER} ${text}`) as never),
      );
  }
  /** Ends the callback the way the schedule says, through its own port. */
  async function reject(
    attempt: (text: string) => Promise<unknown>,
  ): Promise<void> {
    if (schedule.rejects === "own") throw CALLER_REJECTION;
    if (schedule.rejects === "foreign") {
      foreignReport = await reportOfAnotherTransaction();
      throw foreignReport as Error;
    }
    if (schedule.rejects !== "refusal") return;
    try {
      await attempt(PROBE);
    } catch (error) {
      refused = true;
      throw error;
    }
  }
  function statementsOf(move: Move): readonly string[] {
    if (move === "replace") {
      opened += 1;
      return ["begin", `insert into ${TABLE} values ('replacement ${opened}')`];
    }
    if (move === "unread") return [`${UNREAD} ${PROBE}`];
    if (
      move === "recovered-fail" ||
      move === "recovered-conflict" ||
      move === "recovered-unread"
    ) {
      return [
        `savepoint ${RECOVERY}`,
        FAILURES[move === "recovered-fail" ? "fail" : "conflict"],
        move === "recovered-unread" ?
          `${UNREAD} ${ROLL_BACK_TO_RECOVERY}`
        : ROLL_BACK_TO_RECOVERY,
      ];
    }
    if (move === "conflict-then-fail" || move === "fail-then-conflict") {
      const [first, second] =
        move === "conflict-then-fail" ?
          ([FAILURES.conflict, FAILURES.fail] as const)
        : ([FAILURES.fail, FAILURES.conflict] as const);
      return [
        `savepoint ${RECOVERY}`,
        first,
        `${ROLL_BACK_TO_RECOVERY}; ${second}`,
      ];
    }
    if (move === "misspelled") return [MISSPELLED];
    return [move === "fail" || move === "conflict" ? FAILURES[move] : move];
  }

  let failure: unknown;
  const late: Promise<unknown>[] = [];
  try {
    if (schedule.route === "none") {
      await backend.transaction(async (target) => {
        const attempt = (text: string): Promise<unknown> =>
          target.execute(asCompiledRowsSql(sql.raw(`${CALLER} ${text}`)));
        const run = (text: string): Promise<unknown> =>
          attempt(text).catch(ignored);
        await run(`insert into ${TABLE} values ('original')`);
        for (const move of schedule.moves) {
          // This route sends no transaction control of the caller's, and
          // TypeGraph refuses every statement after the first failure.
          if (move === "commit" || move === "rollback" || move === "replace")
            continue;
          for (const statement of statementsOf(move)) await run(statement);
        }
        await reject(attempt);
      });
    } else {
      await backend.transactionWithNative(async (_target, native) => {
        trace.push({ action: "Release" });
        const attempt = send(native);
        const run = (text: string): Promise<unknown> =>
          attempt(text).catch(ignored);
        await run(`insert into ${TABLE} values ('original')`);
        for (const move of schedule.moves) {
          for (const statement of statementsOf(move)) {
            const pending = run(statement);
            if (schedule.floating) late.push(pending);
            else await pending;
          }
        }
        const { lateTurns } = schedule;
        if (lateTurns !== undefined) {
          late.push(
            (async () => {
              for (let turn = 0; turn < lateTurns; turn++)
                await Promise.resolve();
              await Promise.all(
                ["rollback", ...statementsOf("replace")].map((statement) =>
                  run(statement),
                ),
              );
            })(),
          );
        }
        await reject(attempt);
      });
    }
  } catch (error) {
    failure = error;
  }
  const settledRow = openRow;
  // The connection is ended first, so an open transaction is rolled back and
  // nothing the caller left behind can become durable later.
  await Promise.all(late);
  await pool.end();
  const { rows } = await admin.query<{ row: string }>(
    `SELECT row FROM ${TABLE} ORDER BY row`,
  );
  await admin.end();
  const durable = rows.map(({ row }) => row);
  const outcome = outcomeOf(failure, foreignReport);
  const kind = settledRow?.startsWith("original") ? "original" : "replacement";
  const committed =
    settledRow !== undefined && durable.includes(settledRow) ? kind : "none";
  const advice = adviceOf(failure);
  const settlement = requireDefined(trace.pop());
  trace.push({ ...settlement, state: { outcome, committed, advice } });
  return { design, trace, outcome, advice, durable, guarded, failure };
}

function verdictOf(run: Run): ReturnType<typeof conform> {
  return conform({
    root,
    modules,
    config: CONFIGS[run.design],
    trace: [...run.trace],
  });
}

function expectConforms(schedule: Schedule, clients: Clients, run: Run): void {
  const verdict = verdictOf(run);
  if (verdict.status !== "conforms") {
    throw new Error(JSON.stringify({ schedule, clients, run, verdict }));
  }
}

const COMPLIANT: Schedule = {
  route: "native",
  moves: [],
  floating: false,
  lateTurns: undefined,
  rejects: false,
};

const REPLACED: Schedule = { ...COMPLIANT, moves: ["rollback", "replace"] };

const NAMED: readonly Readonly<{
  name: string;
  schedule: Schedule;
  outcome: string;
  advice?: boolean;
  durable: readonly string[];
}>[] = [
  {
    name: "commits a transaction the caller left open",
    schedule: COMPLIANT,
    outcome: "success",
    durable: ["original"],
  },
  {
    name: "commits when no raw handle was handed out",
    schedule: { ...COMPLIANT, route: "none" },
    outcome: "success",
    durable: ["original"],
  },
  {
    name: "reports the rollback of an aborted transaction with no raw handle",
    schedule: { ...COMPLIANT, route: "none", moves: ["fail"] },
    outcome: "rolled-back",
    durable: [],
  },
  {
    name: "does not commit an aborted transaction",
    schedule: { ...COMPLIANT, moves: ["fail"] },
    outcome: "unknown",
    durable: [],
  },
  {
    name: "reports a transaction the caller ended",
    schedule: { ...COMPLIANT, moves: ["commit"] },
    outcome: "unknown",
    durable: ["original"],
  },
  {
    name: "never commits a replacement transaction",
    schedule: REPLACED,
    outcome: "unknown",
    durable: [],
  },
  {
    name: "says that a conflict ended the transaction",
    schedule: { ...COMPLIANT, moves: ["conflict"] },
    outcome: "unknown",
    advice: true,
    durable: [],
  },
  {
    name: "says so for a conflict that follows a recovered failure",
    schedule: { ...COMPLIANT, moves: ["recovered-fail", "conflict"] },
    outcome: "unknown",
    advice: true,
    durable: [],
  },
  {
    name: "does not blame a recovered conflict for a later failure",
    schedule: { ...COMPLIANT, moves: ["recovered-conflict", "fail"] },
    outcome: "unknown",
    durable: [],
  },
  {
    name: "does not either when the reply to that recovery was lost",
    schedule: { ...COMPLIANT, moves: ["recovered-unread", "fail"] },
    outcome: "unknown",
    durable: [],
  },
  {
    name: "does not when one submission recovered from the conflict and then failed",
    schedule: { ...COMPLIANT, moves: ["conflict-then-fail"] },
    outcome: "unknown",
    durable: [],
  },
  {
    name: "says so when one submission recovered from a failure and then met a conflict",
    schedule: { ...COMPLIANT, moves: ["fail-then-conflict"] },
    outcome: "unknown",
    advice: true,
    durable: [],
  },
  {
    name: "does not when a statement after the conflict was refused for its own text",
    schedule: { ...COMPLIANT, moves: ["conflict", "misspelled"] },
    outcome: "unknown",
    durable: [],
  },
  {
    name: "says that a conflict ended it when the callback rejects with a later refusal",
    schedule: { ...COMPLIANT, moves: ["conflict"], rejects: "refusal" },
    outcome: "unknown",
    advice: true,
    durable: [],
  },
  {
    name: "passes on another transaction's report while no raw handle was handed out",
    schedule: { ...COMPLIANT, route: "none", rejects: "foreign" },
    outcome: "replayable",
    advice: true,
    durable: [],
  },
  {
    name: "keeps another transaction's report from the retry loop once it was",
    schedule: { ...COMPLIANT, rejects: "foreign" },
    outcome: "unknown",
    advice: true,
    durable: [],
  },
  {
    name: "says so when no raw handle was handed out",
    schedule: {
      ...COMPLIANT,
      route: "none",
      moves: ["conflict"],
      rejects: "refusal",
    },
    outcome: "rolled-back",
    advice: true,
    durable: [],
  },
];

/**
 * A schedule the code is known to get wrong, with the defect. Remove an entry
 * together with its fix.
 */
const KNOWN_NONCONFORMANCE: Readonly<
  Record<string, Readonly<{ schedule: Schedule; clients: Clients }>>
> = {
  // The separate check returns to the process before the COMMIT is sent. A
  // statement the caller sends on that turn runs between the two, so the
  // COMMIT can commit its replacement. Closed where the COMMIT carries the
  // check; postgres-js and PGlite send their COMMIT out of reach.
  "separate-check-late-replacement": {
    schedule: { ...COMPLIANT, lateTurns: 60 },
    clients: "opaque",
  },
};

describe.runIf(process.env["POSTGRES_URL"] !== undefined)(
  "MarkedCommit conformance on server PostgreSQL",
  () => {
    beforeAll(async () => {
      const admin = new Client({ connectionString: TEST_DATABASE_URL });
      await admin.connect();
      await admin.query(`CREATE TABLE IF NOT EXISTS ${TABLE} (row text)`);
      await admin.end();
    });

    it.each(NAMED)("$name", async ({ schedule, outcome, advice, durable }) => {
      for (const clients of ["fusing", "opaque"] as const) {
        const run = await exercise(schedule, clients);
        expect(run).toMatchObject({
          outcome,
          advice: advice ?? false,
          durable,
        });
        expect(run.design).toBe(
          clients === "fusing" && schedule.route === "native" ?
            "begin"
          : "release",
        );
        expect(run.guarded).toBe(
          clients === "fusing" &&
            schedule.route === "native" &&
            schedule.rejects === false,
        );
        expectConforms(schedule, clients, run);
      }
    });

    it.each([
      // Running one of the first three again would insert the row twice.
      {
        route: "native",
        moves: ["recovered-conflict"],
        advice: false,
        durable: ["original"],
      },
      {
        route: "native",
        moves: ["recovered-unread"],
        advice: false,
        durable: ["original"],
      },
      { route: "none", moves: [], advice: false, durable: ["original"] },
      { route: "native", moves: ["conflict"], advice: true, durable: [] },
    ] as const)(
      "advises $advice when the reply to the COMMIT after $moves is lost (raw handle: $route)",
      async ({ route, moves, advice, durable }) => {
        const schedule: Schedule = { ...COMPLIANT, route, moves };
        const run = await exercise(schedule, "reply-lost");
        expect(run).toMatchObject({ outcome: "unknown", advice, durable });
        expectConforms(schedule, "reply-lost", run);
      },
    );

    // Drizzle passes on the failure of its ROLLBACK, not the lost reply.
    it.each([
      { clients: "cleanup-canceled", route: "none" },
      { clients: "cleanup-canceled", route: "native" },
      { clients: "cleanup-conflict", route: "none" },
      { clients: "cleanup-conflict", route: "native" },
      { clients: "cleanup-conflict-wrapped", route: "none" },
      { clients: "cleanup-conflict-wrapped", route: "native" },
    ] as const)(
      "keeps the outcome unknown when the cleanup after the lost reply fails too ($clients, raw handle: $route)",
      async ({ clients, route }) => {
        const schedule: Schedule = { ...COMPLIANT, route };
        const run = await exercise(schedule, clients);
        expect(run.trace.at(-1)).toMatchObject({ action: "Cleanup" });
        expect(run).toMatchObject({
          outcome: "unknown",
          advice: false,
          durable: ["original"],
        });
        expect(run.failure).toBeInstanceOf(TransactionOutcomeUnknownError);
        expect(run.failure).toMatchObject({
          cause: LOST_REPLY,
          details: { reason: "commit-reply-unread", conflict: false },
        });
        expectConforms(schedule, clients, run);
      },
    );

    it("rejects the recording of a client whose guard was cut", async () => {
      const run = await exercise(REPLACED, "guard-cut");
      expect(run.durable).toEqual(["replacement 1"]);
      expect(verdictOf(run).status).toBe("mismatch");
    });

    it("conforms, and equals the separate check, for generated callers", async () => {
      await fc.assert(
        fc.asyncProperty(
          fc.record<Schedule>({
            route: fc.constantFrom("native", "native", "native", "none"),
            moves: fc.array(
              fc.constantFrom<Move>(
                "commit",
                "rollback",
                "replace",
                "fail",
                "conflict",
                "recovered-fail",
                "recovered-conflict",
                "recovered-unread",
                "unread",
                "conflict-then-fail",
                "fail-then-conflict",
                "misspelled",
              ),
              { maxLength: 4 },
            ),
            floating: fc.boolean(),
            lateTurns: fc.constant(undefined),
            rejects: fc.constantFrom<Schedule["rejects"]>(
              false,
              false,
              "own",
              "refusal",
              "foreign",
            ),
          }),
          async (schedule) => {
            const fused = await exercise(schedule, "fusing");
            const separate = await exercise(schedule, "opaque");
            expectConforms(schedule, "fusing", fused);
            expectConforms(schedule, "opaque", separate);
            expect({
              outcome: fused.outcome,
              advice: fused.advice,
              durable: fused.durable,
            }).toEqual({
              outcome: separate.outcome,
              advice: separate.advice,
              durable: separate.durable,
            });
          },
        ),
        { numRuns: propertyRuns({ ci: 40, local: 25 }) },
      );
    }, 120_000);

    // The separate read leaves this window open: its reply returns to the
    // process before the COMMIT is sent, and the caller can act on that turn.
    it("leaves a late caller no turn between the check and the commit", async () => {
      for (let lateTurns = 0; lateTurns < 60; lateTurns += 1) {
        const schedule = { ...COMPLIANT, lateTurns };
        const run = await exercise(schedule, "fusing");
        expect(run.durable).not.toContain("replacement 1");
        expectConforms(schedule, "fusing", run);
      }
    }, 120_000);

    it("rejects when the connection closed before the commit, and says so once the commit was sent", async () => {
      const admin = new Client({ connectionString: TEST_DATABASE_URL });
      await admin.connect();
      const failures: unknown[] = [];
      try {
        await admin.query(`TRUNCATE ${TABLE}`);
        for (const clients of ["fusing", "opaque"] as const) {
          const pool = openPool(clients, ignored);
          pool.on("connect", (client) => client.on("error", ignored));
          const backend = createPostgresBackend(drizzle(pool));
          await backend
            .transactionWithNative(async (_target, native) => {
              const { rows } = (await native.execute(
                nativeSql.raw(
                  `INSERT INTO ${TABLE} VALUES ('original') RETURNING pg_backend_pid() AS pid`,
                ),
              )) as { rows: { pid: number }[] };
              await admin.query("SELECT pg_terminate_backend($1, 5000)", [
                requireDefined(rows[0]).pid,
              ]);
            })
            .then(
              () => failures.push("committed"),
              (error: unknown) => failures.push(error),
            );
          await pool.end();
        }
        // Where the check goes ahead of the COMMIT, it fails and none is sent.
        expect(failures).toMatchObject([
          { details: { reason: "commit-reply-unread", conflict: false } },
          { message: expect.stringContaining("rollback") as unknown },
        ]);
        const { rowCount } = await admin.query(`SELECT 1 FROM ${TABLE}`);
        expect(rowCount).toBe(0);
      } finally {
        await admin.end();
      }
    });

    it("makes one report of an attempt whose failure nobody saw", async () => {
      // The separate check is refused, and that refusal is all there is to name.
      const pool = openPool("opaque", ignored);
      try {
        const report: unknown = await createPostgresBackend(drizzle(pool))
          .transactionWithNative(async (_target, native) => {
            await native
              .execute(nativeSql.raw(`${UNREAD} ${FAILURES.fail}`))
              .catch(ignored);
          })
          .catch((error: unknown) => error);

        expect(report).toBeInstanceOf(TransactionOutcomeUnknownError);
        expect((report as Error).cause).not.toBeInstanceOf(
          TransactionOutcomeUnknownError,
        );
        expect(report).toMatchObject({
          details: { reason: "native-handle-released", conflict: false },
          cause: { cause: { code: "25P02" } },
        });
      } finally {
        await pool.end();
      }
    });

    it("records every known gap as one", async () => {
      for (const { schedule, clients } of Object.values(KNOWN_NONCONFORMANCE)) {
        const run = await exercise(schedule, clients);
        expect(verdictOf(run).status).toBe("mismatch");
      }
    });
  },
);
