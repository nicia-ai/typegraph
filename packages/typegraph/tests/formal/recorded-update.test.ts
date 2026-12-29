/**
 * Pins specs/RecordedUpdate.tla: a node update that commits itself and its
 * history in one statement, after a read outside any transaction, never writes
 * over a change it did not read, and leaves one open interval that describes
 * the row, whatever commits between its read and its statement or while the
 * statement waits.
 *
 * The conformance runs drive real sessions on server PostgreSQL (when
 * `POSTGRES_URL` names one). A one-statement update's client is stopped before
 * it sends its statement, and a writer can be kept open after its work, so that
 * a statement which must wait for it is seen parked in `pg_stat_activity`. The
 * row, its open interval and the clock are read from another connection. Each
 * update sets one property of its own, so the row's props name the updates in
 * it. The failing controls change the statement on its way to the server.
 */
import { readFileSync } from "node:fs";
import path from "node:path";

import { drizzle } from "drizzle-orm/node-postgres";
import { check, conform, type Observation } from "everystate";
import fc from "fast-check";
import { Pool, type PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";

import {
  asNodeId,
  createStoreWithSchema,
  defineGraph,
  defineNode,
  NodeNotFoundError,
  type Store,
} from "../../src";
import { generatePostgresMigrationSQL } from "../../src/backend/drizzle/ddl";
import { createPostgresBackend } from "../../src/backend/postgres";
import type { GraphBackend } from "../../src/backend/types";
import { RECORDED_MAX_REVISION } from "../../src/core/temporal";
import { createSqlSchema } from "../../src/query/compiler/schema";
import {
  enterOperation,
  openTransactionSession,
} from "../../src/store/operation-scope";
import { closeRecordedHardDeletedKind } from "../../src/store/recorded-capture/flush";
import { runServerSuiteSetup } from "../backends/postgres/server-suite-setup";
import { createGate, type Gate } from "../concurrency-utils";
import { provisionPostgresTestDatabase } from "../postgres-test-database";
import { propertyRuns } from "../property/run-budget";

const root = "RecordedUpdate";
const specs = path.resolve(import.meta.dirname, "../../specs");
const modules = {
  [root]: readFileSync(path.join(specs, `${root}.tla`), "utf8"),
};
const config = readFileSync(path.join(specs, `${root}.cfg`), "utf8");

const INVARIANTS = [
  "AnchorsAreUnique",
  "HistoryFollowsTheRow",
  "OneOpenInterval",
  "NoUpdateIsLost",
  "RevisionsHaveRows",
] as const;

/** Each mutant with the invariant that must catch it on its own. */
const MUTANTS = [
  ["no-clock-lock", "AnchorsAreUnique"],
  ["keeps-a-row-without-a-clock", "HistoryFollowsTheRow"],
  ["opens-without-closing", "OneOpenInterval"],
  ["takes-any-row-of-the-id", "OneOpenInterval"],
  ["trusts-the-row-it-read", "NoUpdateIsLost"],
  ["advances-without-its-row", "RevisionsHaveRows"],
] as const;

describe("RecordedUpdate", () => {
  it("holds in every reachable state", () => {
    expect(check({ root, modules, config }).result).toMatchObject({
      status: "ok",
      queue: 0,
    });
  }, 120_000);

  it.each(MUTANTS)(
    "%s violates %s",
    (mutant, invariant) => {
      const others = INVARIANTS.filter((name) => name !== invariant);
      let changed = config.replace('"none"', JSON.stringify(mutant));
      for (const other of others)
        changed = changed.replace(`INVARIANT ${other}`, "");
      expect(check({ root, modules, config: changed }).result).toMatchObject({
        status: "invariant",
        name: invariant,
      });
    },
    60_000,
  );
});

const TEST_DATABASE_URL = await provisionPostgresTestDatabase(import.meta.url);

type OneStatement = "a" | "b";
const ONES = ["a", "b"] as const;
type Writer = OneStatement | "t" | "foreign";
const WRITERS: readonly Writer[] = ["a", "b", "t", "foreign"];

const Item = defineNode("Item", {
  schema: z.object({
    a: z.boolean().optional(),
    b: z.boolean().optional(),
    t: z.boolean().optional(),
    foreign: z.boolean().optional(),
  }),
});
const graph = defineGraph({
  id: "recorded_update_spec",
  nodes: { Item: { type: Item } },
  edges: {},
});
const ID = asNodeId<typeof Item>("x");

/** The writers that can be kept open, and the step that each one's commit is. */
const HOLDER_COMMITS = {
  transaction: ["TransactionCommits", ["t"]],
  recreate: ["Recreate", undefined],
  foreign: ["Foreign", undefined],
  replace: ["Replace", undefined],
  removal: ["RemovalCommits", undefined],
} as const;
type HolderName = keyof typeof HOLDER_COMMITS;

/**
 * One move of a schedule. "readA" stops update a before its statement, which
 * "writeA" lets go. "commit" ends the writer that is kept open.
 */
type Move =
  "readA" | "readB" | "writeA" | "writeB" | "clear" | "commit" | HolderName;
type Schedule = Readonly<{
  /**
   * Who created the row: a store with history; one without, in a graph that has
   * recorded something else; or one without, in a graph that has no clock.
   */
  start: "recorded" | "unrecorded" | "no-clock";
  /** The writers kept open until the next "commit", or the next writer. */
  kept: readonly HolderName[];
  moves: readonly Move[];
}>;

const LOCK_WAIT_DEADLINE_MS = 5000;
/** A shorter wait is for the server's own work, not for a holder. */
const HELD_LOCK_WAIT_MS = 25;

let pools: readonly Pool[] = [];
let probe: Pool | undefined;
let removalBackend: GraphBackend | undefined;
let clearPool: Pool | undefined;
/** The history stores of the updates, and one that captures nothing. */
const stores = new Map<Writer, Store<typeof graph>>();
/** What a failing control changes in an update's statement. */
let tamper: ((text: string) => string) | undefined;

/** One one-statement update, from its read on. */
type Running = Readonly<{
  /** Opens when the client is about to send the statement. */
  stopped: Gate;
  /** Lets the client send it. */
  go: Gate;
  settled: Promise<unknown>;
}>;
interface Client {
  running: Pick<Running, "stopped" | "go"> | undefined;
  /** Whether it has opened a transaction since its update began. */
  began: boolean;
}
const clients: Record<OneStatement, Client> = {
  a: { running: undefined, began: false },
  b: { running: undefined, began: false },
};

function openPool(max: number, options?: string): Pool {
  return new Pool({ connectionString: TEST_DATABASE_URL, max, options });
}

async function openStore(
  pool: Pool,
  history: boolean,
): Promise<Store<typeof graph>> {
  const backend = createPostgresBackend(drizzle(pool));
  const [store] = await createStoreWithSchema(
    graph,
    backend,
    history ? { history } : {},
  );
  return store;
}

function live<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("PostgreSQL setup did not run.");
  return value;
}

function isOneStatementUpdate(text: string): boolean {
  return text.includes('"written_node"');
}

/** Stops a client before its statement and notes when it opens a transaction. */
function tapUpdates(name: OneStatement, client: PoolClient): void {
  const query = client.query.bind(client) as (...args: unknown[]) => unknown;
  Object.defineProperty(client, "query", {
    configurable: true,
    value: (statement: unknown, ...rest: unknown[]): unknown => {
      const text = String(
        typeof statement === "string" ? statement : (
          Reflect.get(statement as object, "text")
        ),
      );
      if (/^\s*begin/i.test(text)) clients[name].began = true;
      if (!isOneStatementUpdate(text)) return query(statement, ...rest);
      const sent =
        tamper === undefined ? statement
          // Unnamed: the session may already hold the unchanged text under its name.
        : { ...(statement as object), name: undefined, text: tamper(text) };
      const { stopped, go } = live(clients[name].running);
      stopped.open();
      return go.opened.then(() => query(sent, ...rest));
    },
  });
}

function replaced(text: string, from: string, to: string): string {
  expect(text).toContain(from);
  return text.replace(from, to);
}

function withoutRowCheck(text: string): string {
  return replaced(
    replaced(
      text,
      '"typegraph_nodes"."version" = ',
      '"typegraph_nodes"."version" >= ',
    ),
    '"typegraph_nodes"."props" = ',
    "'{}'::jsonb <@ ",
  );
}

function withoutClosing(text: string): string {
  return replaced(text, "WHERE stored.", "WHERE FALSE AND stored.");
}

async function waitingSessions(): Promise<number> {
  const { rows } = await live(probe).query<{ waiters: number }>(
    `SELECT count(*)::int AS waiters FROM pg_stat_activity
     WHERE datname = current_database() AND wait_event_type = 'Lock'`,
  );
  return rows[0]?.waiters ?? 0;
}

/** Whether `settled` resolves before a session stays waiting for a lock. */
async function settlesOrWaits(settled: Promise<unknown>): Promise<boolean> {
  const outcome = { done: false };
  const finish = (): void => {
    outcome.done = true;
  };
  // A rejection is the caller's to see: it awaits what has settled.
  settled.then(finish, finish);
  const deadline = Date.now() + LOCK_WAIT_DEADLINE_MS;
  let waitingSince: number | undefined;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 2));
    if (outcome.done) {
      await settled;
      return true;
    }
    if ((await waitingSessions()) === 0) waitingSince = undefined;
    else if (waitingSince === undefined) waitingSince = Date.now();
    else if (Date.now() - waitingSince >= HELD_LOCK_WAIT_MS) return false;
  }
  throw new Error("An update neither settled nor waited on a lock.");
}

/** Whether `update` found no row. */
async function isMissing(update: Promise<unknown>): Promise<boolean> {
  try {
    await update;
    return false;
  } catch (error) {
    if (error instanceof NodeNotFoundError) return true;
    throw error;
  }
}

type RowImage = Readonly<{ version: number; has: readonly Writer[] }>;
type Committed = Readonly<{
  row: RowImage & Readonly<{ id: number }>;
  open: RowImage & Readonly<{ from: number }>;
  clock: Readonly<{ incarnation: number; revision: number }>;
  twice: boolean;
}>;

function imageOf(
  stored: Readonly<{ version: number; props: Record<string, unknown> }>,
): RowImage {
  const { version, props } = stored;
  return {
    version,
    has: WRITERS.filter((writer) => props[writer] === true).toSorted(),
  };
}

const NO_IMAGE: RowImage = { version: 0, has: [] };

function sameImage(left: RowImage, right: RowImage): boolean {
  return (
    JSON.stringify(left.has) === JSON.stringify(right.has) &&
    left.version === right.version
  );
}

const CLEAR_DATABASE = [
  "nodes",
  "recorded_nodes",
  "recorded_clock",
  "recorded_anchors",
  "revision_origins",
]
  .map((name) => `DELETE FROM typegraph_${name};`)
  .join("\n");

async function exercise(
  schedule: Schedule,
): Promise<
  Readonly<{ trace: readonly Observation[]; began: readonly OneStatement[] }>
> {
  await live(probe).query(CLEAR_DATABASE);
  const history = live(stores.get("t"));
  const plain = live(stores.get("foreign"));
  if (schedule.start === "unrecorded")
    await history.nodes.Item.create({}, { id: asNodeId<typeof Item>("other") });
  await (schedule.start === "recorded" ? history : plain).nodes.Item.create(
    {},
    { id: ID },
  );
  for (const name of ONES) clients[name] = { running: undefined, began: false };

  const trace: Observation[] = [];
  const origins: string[] = [];
  const incarnations: string[] = [];
  const used = new Set<Move>();
  const missing = new Set<Writer>();

  /** What is committed now, in the model's terms, where a list is a set. */
  async function committed(): Promise<Committed> {
    const { rows } = await live(probe).query<{
      origin: string | null;
      revision: number | null;
      node: Readonly<{
        version: number;
        props: Record<string, unknown>;
        created: string;
      }> | null;
      intervals:
        | readonly Readonly<{
            version: number;
            props: Record<string, unknown>;
            from: number;
          }>[]
        | null;
    }>(
      `SELECT
         (SELECT origin FROM typegraph_revision_origins) AS origin,
         (SELECT revision::int FROM typegraph_recorded_clock) AS revision,
         (SELECT json_build_object('version', version, 'props', props,
            'created', created_at)
          FROM typegraph_nodes WHERE id = $1) AS node,
         (SELECT json_agg(json_build_object('version', version, 'props', props,
            'from', recorded_from) ORDER BY recorded_from DESC)
          FROM typegraph_recorded_nodes
          WHERE id = $1 AND recorded_to = ${RECORDED_MAX_REVISION}) AS intervals`,
      [ID],
    );
    const { origin, revision, node, intervals } = live(rows[0]);
    if (origin !== null && !origins.includes(origin)) origins.push(origin);
    if (node !== null && !incarnations.includes(node.created))
      incarnations.push(node.created);
    const interval = intervals?.[0];
    return {
      row:
        node === null ?
          { id: 0, ...NO_IMAGE }
        : { id: incarnations.indexOf(node.created) + 1, ...imageOf(node) },
      open:
        interval === undefined ?
          { from: 0, ...NO_IMAGE }
        : { from: interval.from, ...imageOf(interval) },
      clock: { incarnation: origins.length, revision: revision ?? 0 },
      twice: (intervals?.length ?? 0) > 1,
    };
  }

  function record(action: string, params?: readonly unknown[]): void {
    trace.push({
      action,
      ...(params === undefined ? {} : { params: [...params] }),
    });
  }
  /** Constrains the last recorded step by what is committed now. */
  async function observeState(): Promise<void> {
    const { row, open, clock, twice } = await committed();
    live(trace.at(-1)).state = {
      row,
      open,
      clock,
      twice,
    };
  }

  const running = new Map<OneStatement, Running>();
  /** The image each stopped update read. */
  const read = new Map<OneStatement, RowImage>();
  let holder:
    | Readonly<{ name: HolderName; commit: Gate; settled: Promise<unknown> }>
    | undefined;
  /** The update that waits for the holder, and whether its snapshot had its row. */
  let parked: Readonly<{ name: OneStatement; attempts: boolean }> | undefined;

  /** The steps of a sent statement up to where `name` makes it wait. */
  function stepsBefore(name: HolderName, attempts: boolean): readonly string[] {
    if (name === "transaction" || name === "recreate") return [];
    if (!attempts) return ["OneLocksGraph", "TransactionLocksGraph"];
    return name === "removal" ?
        ["OneLocksGraph", "OneLocksRow"]
      : ["OneLocksGraph"];
  }

  /** All steps of a settled update after the start of its statement. */
  function stepsOf(name: OneStatement, attempts: boolean): readonly string[] {
    const transaction = ["TransactionLocksGraph", "TransactionCommits"];
    if (!attempts) return ["OneLocksGraph", ...transaction];
    return [
      "OneLocksGraph",
      "OneLocksRow",
      ...(clients[name].began ? transaction : ["OneFinishes"]),
    ];
  }

  async function release(): Promise<void> {
    if (holder === undefined) return;
    const { name, commit, settled } = holder;
    const before =
      parked === undefined ? [] : stepsBefore(name, parked.attempts);
    for (const step of before) record(step, [live(parked).name]);
    commit.open();
    await settled;
    holder = undefined;
    const [action, params] = HOLDER_COMMITS[name];
    record(action, params);
    if (parked !== undefined) {
      const waiter = parked;
      parked = undefined;
      await live(running.get(waiter.name)).settled;
      for (const step of stepsOf(waiter.name, waiter.attempts).slice(
        before.length,
      ))
        record(step, [waiter.name]);
    }
    await observeState();
  }

  async function startUpdate(name: OneStatement): Promise<void> {
    const stopped = createGate();
    const go = createGate();
    clients[name] = { running: { stopped, go }, began: false };
    const before = await committed();
    const settled = isMissing(
      live(stores.get(name)).nodes.Item.update(ID, { [name]: true }),
    ).then((gone) => {
      if (gone) missing.add(name);
    });
    running.set(name, { stopped, go, settled });
    await Promise.race([stopped.opened, settled]);
    record("OneReads", [name]);
    if (before.row.id > 0) {
      read.set(name, before.row);
      return;
    }
    await settled;
    record("TransactionLocksGraph", [name]);
    record("TransactionCommits", [name]);
  }

  async function sendStatement(name: OneStatement): Promise<void> {
    const image = read.get(name);
    if (image === undefined) return;
    // One update waits at a time, so that what follows a commit has one order.
    if (parked !== undefined) await release();
    read.delete(name);
    const { row, clock } = await committed();
    const attempts = sameImage(row, image) && clock.revision > 0;
    record("OneStart", [name]);
    const { go, settled } = live(running.get(name));
    go.open();
    // With nobody holding a lock it settles, however long that takes.
    if (holder === undefined) await settled;
    if (await settlesOrWaits(settled)) {
      for (const step of stepsOf(name, attempts)) record(step, [name]);
      if (holder === undefined) await observeState();
    } else {
      parked = { name, attempts };
    }
  }

  /** What each writer does before it commits. */
  function writeAs(
    name: HolderName,
    worked: Gate,
    commit: Gate,
  ): Promise<unknown> {
    const finish = async (): Promise<void> => {
      worked.open();
      await commit.opened;
    };
    switch (name) {
      case "transaction": {
        return isMissing(
          history.transaction(async (tx) => {
            await tx.nodes.Item.update(ID, { t: true });
            await finish();
          }),
        ).then((gone) => {
          if (gone) missing.add("t");
        });
      }
      case "foreign": {
        return plain.transaction(async (tx) => {
          await tx.nodes.Item.update(ID, { foreign: true });
          await finish();
        });
      }
      case "recreate":
      case "replace": {
        return (name === "recreate" ? history : plain).transaction(
          async (tx) => {
            await tx.nodes.Item.hardDelete(ID);
            await tx.nodes.Item.create({}, { id: ID });
            await finish();
          },
        );
      }
      case "removal": {
        const backend = live(removalBackend);
        return backend.transaction(async (transaction) => {
          await closeRecordedHardDeletedKind(
            enterOperation(openTransactionSession(transaction)).backend,
            createSqlSchema(backend.tableNames),
            graph.id,
            { entity: "node", kind: "Removed" },
            false,
          );
          await finish();
        });
      }
    }
  }

  async function startWriter(name: HolderName): Promise<void> {
    await release();
    const { row, clock } = await committed();
    // The model's other writers find a row, and a removal a clock.
    if (row.id === 0 && name !== "transaction" && name !== "removal") return;
    if (clock.revision === 0 && name === "removal") return;
    const worked = createGate();
    const commit = createGate();
    const settled = writeAs(name, worked, commit);
    holder = { name, commit, settled };
    await Promise.race([worked.opened, settled]);
    if (name === "transaction") record("TransactionLocksGraph", ["t"]);
    if (name === "removal") {
      record("RemovalStarts");
      record("RemovalReads");
    }
    // A transaction that found no row has ended by itself.
    const ended = name === "transaction" && missing.has("t");
    if (ended || !schedule.kept.includes(name)) await release();
  }

  async function run(move: Move): Promise<void> {
    if (move === "commit") return release();
    if (used.has(move)) return;
    used.add(move);
    switch (move) {
      case "readA":
      case "readB": {
        return startUpdate(move === "readA" ? "a" : "b");
      }
      case "writeA":
      case "writeB": {
        return sendStatement(move === "writeA" ? "a" : "b");
      }
      case "clear": {
        await release();
        const versions = await live(probe).query<{ stored: string }>(
          "SELECT json_agg(v)::text AS stored FROM typegraph_schema_versions v",
        );
        // Clearing makes a store forget its schema version, so each is new.
        const store = await openStore(live(clearPool), true);
        await store.clear();
        // Put back, the version cannot be what declines an update.
        await live(probe).query(
          `INSERT INTO typegraph_schema_versions
           SELECT * FROM json_populate_recordset(
             NULL::typegraph_schema_versions, $1)
           ON CONFLICT DO NOTHING`,
          [live(versions.rows[0]).stored],
        );
        record("Clear");
        await observeState();
        return;
      }
      case "transaction":
      case "recreate":
      case "foreign":
      case "replace":
      case "removal": {
        return startWriter(move);
      }
    }
  }

  // Origins and rows are numbered as they are first seen.
  await committed();
  try {
    for (const move of schedule.moves) await run(move);
    for (const name of ONES) await sendStatement(name);
    await release();
  } finally {
    // A failed schedule must not leave its locks to the next one.
    holder?.commit.open();
    for (const { go } of running.values()) go.open();
    await Promise.allSettled([
      holder?.settled,
      ...[...running.values()].map((update) => update.settled),
    ]);
  }
  await observeState();
  const stageOf = (name: "a" | "b" | "t", unused: string) => {
    if (missing.has(name)) return "missing";
    const move = { a: "readA", b: "readB", t: "transaction" } as const;
    return used.has(move[name]) ? "done" : unused;
  };
  live(trace.at(-1)).state = {
    ...live(trace.at(-1)).state,
    stage: {
      a: stageOf("a", "new"),
      b: stageOf("b", "new"),
      t: stageOf("t", "transaction"),
    },
  };
  return { trace, began: ONES.filter((name) => clients[name].began) };
}

function verdictOf(trace: readonly Observation[]): ReturnType<typeof conform> {
  return conform({ root, modules, config, trace: [...trace] });
}

/** Which updates fell back to a transaction, in a run that conforms. */
async function expectConforms(
  schedule: Schedule,
): Promise<Readonly<{ began: readonly OneStatement[]; final: string }>> {
  const { trace, began } = await exercise(schedule);
  const verdict = verdictOf(trace);
  if (verdict.status !== "conforms")
    throw new Error(JSON.stringify({ schedule, trace, verdict }));
  return { began, final: JSON.stringify(trace.at(-1)?.state) };
}

function schedule(
  moves: readonly Move[],
  { start = "recorded", kept = [] }: Partial<Schedule> = {},
): Schedule {
  return { start, kept, moves };
}

const NAMED: readonly Readonly<{
  name: string;
  schedule: Schedule;
  /** The updates whose statement declined, or that read no row. */
  declined: readonly OneStatement[];
}>[] = [
  {
    name: "commits in one statement, one update after another",
    schedule: schedule(["readA", "writeA", "readB", "writeB"]),
    declined: [],
  },
  {
    name: "opens the first interval of a row that has none",
    schedule: schedule(["readA", "writeA", "readB"], { start: "unrecorded" }),
    declined: [],
  },
  {
    name: "declines on a graph with no clock and starts it in a transaction",
    schedule: schedule(["readA", "writeA", "readB"], { start: "no-clock" }),
    declined: ["a"],
  },
  {
    name: "declines when another update came between its read and its statement",
    schedule: schedule(["readA", "readB", "writeB", "writeA"]),
    declined: ["a"],
  },
  {
    name: "declines after waiting for a transaction that updated the row",
    schedule: schedule(["readA", "transaction", "writeA"], {
      kept: ["transaction"],
    }),
    declined: ["a"],
  },
  {
    name: "declines after waiting for an unrecorded update of the row",
    schedule: schedule(["readA", "foreign", "writeA"], { kept: ["foreign"] }),
    declined: ["a"],
  },
  {
    name: "declines after waiting for a transaction that put an equal row there",
    schedule: schedule(["readA", "recreate", "writeA"], { kept: ["recreate"] }),
    declined: ["a"],
  },
  {
    name: "declines after waiting for an unrecorded writer that put an equal row there",
    schedule: schedule(["readA", "replace", "writeA"], { kept: ["replace"] }),
    declined: ["a"],
  },
  {
    name: "takes an equal row that was there before its statement",
    schedule: schedule(["readA", "recreate", "writeA"]),
    declined: [],
  },
  {
    name: "waits for a removal that holds the clock alone",
    schedule: schedule(["readA", "removal", "writeA"], { kept: ["removal"] }),
    declined: [],
  },
  {
    name: "reports the row missing after a clear",
    schedule: schedule(["readA", "clear", "writeA", "readB"]),
    declined: ["a", "b"],
  },
];

/**
 * A schedule the code is known to get wrong, with the defect. Remove an entry
 * together with its fix.
 */
const KNOWN_NONCONFORMANCE: Readonly<Record<string, Schedule>> = {};

const WRITER_MOVES: readonly Move[] = [
  "recreate",
  "foreign",
  "replace",
  "clear",
  "removal",
];

describe.runIf(process.env["POSTGRES_URL"] !== undefined)(
  "RecordedUpdate conformance on server PostgreSQL",
  () => {
    beforeAll(async () => {
      const openedProbe = openPool(2, "-c jit=off");
      const opened = WRITERS.map((name) => [name, openPool(2)] as const);
      const clears = openPool(1);
      const removals = openPool(1);
      const all = [
        openedProbe,
        removals,
        clears,
        ...opened.map(([, pool]) => pool),
      ];
      for (const [name, pool] of opened) {
        if (name === "a" || name === "b")
          pool.on("connect", (client) => {
            tapUpdates(name, client);
          });
      }
      await runServerSuiteSetup("recorded-update", all, async () => {
        await openedProbe.query(generatePostgresMigrationSQL());
        // Autovacuum locks a table now and then, which a clear refuses to wait
        // for and which no schedule accounts for.
        await openedProbe.query(`
          DO $$ DECLARE name regclass; BEGIN
            FOR name IN SELECT oid FROM pg_class
              WHERE relkind = 'r' AND starts_with(relname, 'typegraph_')
            LOOP
              EXECUTE format('ALTER TABLE %s SET (autovacuum_enabled = off)', name);
            END LOOP;
          END $$`);
        for (const [name, pool] of opened)
          stores.set(name, await openStore(pool, name !== "foreign"));
        clearPool = clears;
        removalBackend = createPostgresBackend(drizzle(removals));
        probe = openedProbe;
        // A failed setup has closed them itself.
        pools = all;
      });
    });

    afterAll(async () => {
      for (const pool of pools) await pool.end();
    });

    it.each(NAMED)("$name", async ({ schedule: named, declined }) => {
      const { began } = await expectConforms(named);
      expect(began).toEqual(declined);
    });

    it.each([
      [
        "that does not hold the row to what it read",
        withoutRowCheck,
        schedule(["readA", "foreign", "writeA"]),
      ],
      [
        "that leaves the last interval open",
        withoutClosing,
        schedule(["readA", "writeA"]),
      ],
    ] as const)(
      "rejects the recording of an update %s",
      async (_change, change, controlled) => {
        tamper = change;
        try {
          const { trace } = await exercise(controlled);
          expect(verdictOf(trace).status).toBe("mismatch");
        } finally {
          tamper = undefined;
        }
      },
    );

    it("conforms for generated schedules", async () => {
      const finals = new Set<string>();
      await fc.assert(
        fc.asyncProperty(
          fc.record({
            start: fc.constantFrom<Schedule["start"]>(
              "recorded",
              "recorded",
              "unrecorded",
              "no-clock",
            ),
            kept: fc.subarray(
              Object.keys(
                HOLDER_COMMITS,
              ) as readonly HolderName[] as HolderName[],
            ),
            // The model runs with any two of the other writers.
            moves: fc
              .shuffledSubarray<Move>([...WRITER_MOVES], { maxLength: 2 })
              .chain((others) =>
                fc.shuffledSubarray<Move>(
                  [
                    "readA",
                    "writeA",
                    "readB",
                    "writeB",
                    "transaction",
                    "commit",
                    ...others,
                  ],
                  { minLength: 4 },
                ),
              ),
          }),
          async (generated) => {
            const { final } = await expectConforms(generated);
            finals.add(final);
          },
        ),
        { numRuns: propertyRuns({ ci: 300, local: 150 }) },
      );
      expect(finals.size).toBeGreaterThan(5);
    }, 120_000);

    it.each(Object.entries(KNOWN_NONCONFORMANCE))(
      "still fails: %s",
      async (_defect, known) => {
        const { trace } = await exercise(known);
        expect(verdictOf(trace).status).not.toBe("conforms");
      },
    );
  },
);
