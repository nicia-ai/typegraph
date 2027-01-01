/**
 * Pins specs/RecordedUpdate.tla: an update of a node or an edge that commits itself and its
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
 * it. The clock the writers stamp rows with stands still, so an edge that was
 * rewritten with equal props looks as it did. The failing controls change the statement on its way to the server.
 */
import { readFileSync } from "node:fs";
import path from "node:path";

import { drizzle } from "drizzle-orm/node-postgres";
import { check, conform, type Observation } from "everystate";
import fc from "fast-check";
import { Pool, type PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import {
  asEdgeId,
  asNodeId,
  createStore,
  createStoreWithSchema,
  defineEdge,
  defineGraph,
  defineNode,
  EdgeNotFoundError,
  NodeNotFoundError,
  type Store,
  type TransactionContext,
} from "../../src";
import { deriveBackend } from "../../src/backend/derive-backend";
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
import { compareAndSetAbsent } from "../../src/store-entry";
import { runServerSuiteSetup } from "../backends/postgres/server-suite-setup";
import { createGate, type Gate } from "../concurrency-utils";
import { provisionPostgresTestDatabase } from "../postgres-test-database";
import { propertyRuns } from "../property/run-budget";

const root = "RecordedUpdate";
const specs = path.resolve(import.meta.dirname, "../../specs");
const modules = {
  [root]: readFileSync(path.join(specs, `${root}.tla`), "utf8"),
};
const ENTITIES = ["node", "edge"] as const;
type Entity = (typeof ENTITIES)[number];
const CONFIGS: Readonly<Record<Entity, string>> = {
  node: readFileSync(path.join(specs, `${root}.cfg`), "utf8"),
  edge: readFileSync(path.join(specs, `${root}Edges.cfg`), "utf8"),
};

const INVARIANTS = [
  "AnchorsAreUnique",
  "HistoryFollowsTheRow",
  "OneOpenInterval",
  "NoUpdateIsLost",
  "RevisionsHaveRows",
  "OneClaimWins",
  "RefusalsAreTrue",
] as const;

/** Each mutant with the invariant that must catch it on its own. */
const MUTANTS = [
  ["no-clock-lock", "node", "AnchorsAreUnique"],
  ["keeps-a-row-without-a-clock", "node", "HistoryFollowsTheRow"],
  ["opens-without-closing", "node", "OneOpenInterval"],
  ["opens-the-first-interval", "edge", "OneOpenInterval"],
  ["opens-beside-another", "edge", "OneOpenInterval"],
  ["trusts-the-row-it-read", "node", "NoUpdateIsLost"],
  ["advances-without-its-row", "node", "RevisionsHaveRows"],
  ["transaction-ignores-the-condition", "node", "OneClaimWins"],
  ["takes-a-decline-for-no", "node", "RefusalsAreTrue"],
  ["erase-skips-the-locks", "node", "AnchorsAreUnique"],
  ["erase-leaves-the-open-interval", "edge", "HistoryFollowsTheRow"],
  ["erase-drops-the-clock", "node", "AnchorsAreUnique"],
] as const;

describe("RecordedUpdate", () => {
  it.each(ENTITIES)(
    "holds in every reachable state of a %s",
    (entity) => {
      const config = CONFIGS[entity];
      expect(check({ root, modules, config }).result).toMatchObject({
        status: "ok",
        queue: 0,
      });
    },
    180_000,
  );

  it.each(MUTANTS)(
    "%s of a %s violates %s",
    (mutant, entity, invariant) => {
      const others = INVARIANTS.filter((name) => name !== invariant);
      let changed = CONFIGS[entity].replace('"none"', JSON.stringify(mutant));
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

const schema = z.object({
  a: z.boolean().optional(),
  b: z.boolean().optional(),
  t: z.boolean().optional(),
  foreign: z.boolean().optional(),
});
const Item = defineNode("Item", { schema });
const Anchor = defineNode("Anchor", { schema: z.object({}) });
const link = defineEdge("link", { schema });
const graph = defineGraph({
  id: "recorded_update_spec",
  nodes: {
    Item: { type: Item },
    Anchor: { type: Anchor, onDelete: "cascade" },
  },
  edges: { link: { type: link, from: [Anchor], to: [Anchor] } },
});
const ID = "x";
const ANCHOR = {
  kind: "Anchor",
  id: asNodeId<typeof Anchor>("anchor"),
} as const;

type RowPropsUpdate = Partial<Record<Writer, boolean>>;
type Target = Pick<
  Store<typeof graph> | TransactionContext<typeof graph>,
  "nodes" | "edges"
>;
/** The writes of the row under test, as a node or as an edge. */
type Subject = Readonly<{
  create: (target: Target, id: string) => Promise<unknown>;
  update: (target: Target, props: RowPropsUpdate) => Promise<unknown>;
  hardDelete: (target: Target) => Promise<unknown>;
  delete: (target: Target) => Promise<unknown>;
}>;
const SUBJECTS: Readonly<Record<Entity, Subject>> = {
  node: {
    create: ({ nodes }, id) =>
      nodes.Item.create({}, { id: asNodeId<typeof Item>(id) }),
    update: ({ nodes }, props) =>
      nodes.Item.update(asNodeId<typeof Item>(ID), props),
    hardDelete: ({ nodes }) => nodes.Item.hardDelete(asNodeId<typeof Item>(ID)),
    delete: ({ nodes }) => nodes.Item.delete(asNodeId<typeof Item>(ID)),
  },
  edge: {
    create: ({ edges }, id) =>
      edges.link.create(ANCHOR, ANCHOR, {}, { id: asEdgeId<typeof link>(id) }),
    update: ({ edges }, props) =>
      edges.link.update(asEdgeId<typeof link>(ID), props),
    hardDelete: ({ edges }) => edges.link.hardDelete(asEdgeId<typeof link>(ID)),
    delete: ({ edges }) => edges.link.delete(asEdgeId<typeof link>(ID)),
  },
};

/** The writers that can be kept open, and the step that each one's commit is. */
const HOLDER_COMMITS = {
  transaction: ["TransactionCommits", ["t"]],
  rewrite: ["Rewrite", undefined],
  recreate: ["Recreate", undefined],
  foreign: ["Foreign", undefined],
  replace: ["Replace", undefined],
  removal: ["RemovalCommits", undefined],
  erase: ["Erase", undefined],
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
  /** Update b is a soft delete, of an edge. */
  deletes?: boolean;
  /** Updates a and b are compare-and-sets, of a node neither has changed. */
  claims?: boolean;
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
let erasingBackend: GraphBackend | undefined;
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
  return /"written_(?:node|edge)"/.test(text);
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
  const versioned =
    text.includes('"typegraph_nodes"."version" = ') ?
      replaced(
        text,
        '"typegraph_nodes"."version" = ',
        '"typegraph_nodes"."version" >= ',
      )
    : text;
  const table = versioned === text ? "edges" : "nodes";
  return replaced(
    versioned,
    `"typegraph_${table}"."props" = `,
    "'{}'::jsonb <@ ",
  );
}

/** Opens the next interval whether or not the last one was closed. */
function openingRegardless(text: string): string {
  const changed = text.replace(/ON EXISTS \(\s*SELECT 1 FROM \S+\)/, "ON TRUE");
  expect(changed).not.toBe(text);
  return changed;
}

function withoutClosing(text: string): string {
  return replaced(
    openingRegardless(text),
    "WHERE stored.",
    "WHERE FALSE AND stored.",
  );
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
  // The writers' clock stands still, so this reads another.
  const deadline = performance.now() + LOCK_WAIT_DEADLINE_MS;
  let waitingSince: number | undefined;
  while (performance.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 2));
    if (outcome.done) {
      await settled;
      return true;
    }
    if ((await waitingSessions()) === 0) waitingSince = undefined;
    else if (waitingSince === undefined) waitingSince = performance.now();
    else if (performance.now() - waitingSince >= HELD_LOCK_WAIT_MS)
      return false;
  }
  throw new Error("An update neither settled nor waited on a lock.");
}

const UNCLAIMED = { a: compareAndSetAbsent, b: compareAndSetAbsent } as const;

/** Changes the row if no compare-and-set has. */
function claim(target: Target, name: OneStatement): Promise<boolean> {
  return target.nodes.Item.compareAndSet(asNodeId<typeof Item>(ID), {
    expected: UNCLAIMED,
    patch: { [name]: true },
  });
}

/** Whether `update` found no row, or was a compare-and-set answered no. */
async function isMissing(update: Promise<unknown>): Promise<boolean> {
  try {
    return (await update) === false;
  } catch (error) {
    if (error instanceof NodeNotFoundError) return true;
    if (error instanceof EdgeNotFoundError) return true;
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

/** Whether an update planned from one image takes the other for it. */
function sameImage(entity: Entity, left: RowImage, right: RowImage): boolean {
  return (
    JSON.stringify(left.has) === JSON.stringify(right.has) &&
    (entity === "edge" || left.version === right.version)
  );
}

/** The model puts a delete among the updates that are in the row. */
const DELETED_BY_B = `CASE WHEN deleted_at IS NULL THEN props
  ELSE props || '{"b": true}' END AS props`;

/** The row under test and its intervals, as both entities store them. */
const ROWS: Readonly<
  Record<Entity, Readonly<{ live: string; recorded: string }>>
> = {
  node: {
    live: "SELECT id, version, props FROM typegraph_nodes WHERE kind = 'Item'",
    recorded:
      "SELECT id, version, props, recorded_from, recorded_to FROM typegraph_recorded_nodes WHERE kind = 'Item'",
  },
  edge: {
    live: `SELECT id, 1 AS version, ${DELETED_BY_B} FROM typegraph_edges`,
    recorded: `SELECT id, 1 AS version, ${DELETED_BY_B}, recorded_from, recorded_to FROM typegraph_recorded_edges`,
  },
};

const CLEAR_DATABASE = [
  "edges",
  "nodes",
  "recorded_edges",
  "recorded_nodes",
  "recorded_clock",
  "recorded_anchors",
  "revision_origins",
]
  .map((name) => `DELETE FROM typegraph_${name};`)
  .join("\n");

async function exercise(
  entity: Entity,
  schedule: Schedule,
): Promise<
  Readonly<{ trace: readonly Observation[]; began: readonly OneStatement[] }>
> {
  await live(probe).query(CLEAR_DATABASE);
  const history = live(stores.get("t"));
  const plain = live(stores.get("foreign"));
  const subject = SUBJECTS[entity];
  await plain.nodes.Anchor.create({}, { id: ANCHOR.id });
  if (schedule.start === "unrecorded") await subject.create(history, "other");
  await subject.create(schedule.start === "recorded" ? history : plain, ID);
  for (const name of ONES) clients[name] = { running: undefined, began: false };

  const trace: Observation[] = [];
  const origins: string[] = [];
  /** Counts the rows the id was given, which can be equal in every column. */
  let lastId = 1;
  const used = new Set<Move>();
  const missing = new Set<Writer>();
  const deletes = schedule.deletes === true;
  const claims = schedule.claims === true;
  const isLive = ({ id, has }: Committed["row"]): boolean =>
    id > 0 && !(deletes && has.includes("b"));
  /** Whether update a or b would change `row`, as far as its request goes. */
  const isWanted = (row: Committed["row"]): boolean =>
    isLive(row) &&
    !(claims && (row.has.includes("a") || row.has.includes("b")));

  /** What is committed now, in the model's terms, where a list is a set. */
  async function committed(): Promise<Committed> {
    const { rows } = await live(probe).query<{
      origin: string | null;
      revision: number | null;
      node: Readonly<{
        version: number;
        props: Record<string, unknown>;
      }> | null;
      intervals:
        | readonly Readonly<{
            version: number;
            props: Record<string, unknown>;
            from: number;
          }>[]
        | null;
    }>(
      // An edge has no version, which the model gives the number 1.
      `WITH live AS (${ROWS[entity].live}), recorded AS (${ROWS[entity].recorded})
       SELECT
         (SELECT origin FROM typegraph_revision_origins) AS origin,
         (SELECT revision::int FROM typegraph_recorded_clock) AS revision,
         (SELECT json_build_object('version', version, 'props', props)
          FROM live WHERE id = $1) AS node,
         (SELECT json_agg(json_build_object('version', version, 'props', props,
            'from', recorded_from) ORDER BY recorded_from DESC)
          FROM recorded
          WHERE id = $1 AND recorded_to = ${RECORDED_MAX_REVISION}) AS intervals`,
      [ID],
    );
    const { origin, revision, node, intervals } = live(rows[0]);
    if (origin !== null && !origins.includes(origin)) origins.push(origin);
    const interval = intervals?.[0];
    return {
      row:
        node === null ?
          { id: 0, ...NO_IMAGE }
        : { id: lastId, ...imageOf(node) },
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
    // These take the graph's lock first, which the update waits for.
    if (
      name === "transaction" ||
      name === "rewrite" ||
      name === "recreate" ||
      name === "erase"
    )
      return [];
    if (!attempts) return ["OneLocksGraph", "TransactionLocksGraph"];
    return name === "removal" ?
        ["OneLocksGraph", "OneLocksRow"]
      : ["OneLocksGraph"];
  }

  /**
   * All steps of a settled update after the start of its statement. `rewritten`
   * says that its row was put there again, equal, while it waited.
   */
  function stepsOf(
    name: OneStatement,
    attempts: boolean,
    rewritten = false,
  ): readonly string[] {
    const transaction = ["TransactionLocksGraph", "TransactionCommits"];
    // A compare-and-set whose second read is its answer opens none.
    if (!clients[name].began && missing.has(name)) {
      return attempts ?
          ["OneLocksGraph", "OneLocksRow", "ReadsAgain"]
        : ["OneLocksGraph", "ReadsAgain"];
    }
    if (!attempts) return ["OneLocksGraph", ...transaction];
    return [
      "OneLocksGraph",
      "OneLocksRow",
      ...(rewritten || !clients[name].began ? ["OneFinishes"] : []),
      ...(clients[name].began ? transaction : []),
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
    if (name === "recreate" || name === "replace") lastId += 1;
    record(action, params);
    if (parked !== undefined) {
      const waiter = parked;
      parked = undefined;
      await live(running.get(waiter.name)).settled;
      for (const step of stepsOf(
        waiter.name,
        waiter.attempts,
        name === "rewrite",
      ).slice(before.length))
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
      claims ? claim(live(stores.get(name)), name)
      : deletes && name === "b" ? subject.delete(live(stores.get(name)))
      : subject.update(live(stores.get(name)), { [name]: true }),
    ).then((gone) => {
      if (gone) missing.add(name);
    });
    running.set(name, { stopped, go, settled });
    await Promise.race([stopped.opened, settled]);
    record("OneReads", [name]);
    if (isWanted(before.row)) {
      read.set(name, before.row);
      return;
    }
    await settled;
    if (claims) return;
    // An edge that is not there is reported without a transaction.
    if (entity === "edge") return;
    record("TransactionLocksGraph", [name]);
    record("TransactionCommits", [name]);
  }

  async function sendStatement(name: OneStatement): Promise<void> {
    const image = read.get(name);
    if (image === undefined) return;
    // One update waits at a time, so that what follows a commit has one order.
    if (parked !== undefined) await release();
    read.delete(name);
    const { row, open, clock } = await committed();
    const attempts =
      sameImage(entity, row, image) && clock.revision > 0 && open.from > 0;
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
            await subject.update(tx, { t: true });
            await finish();
          }),
        ).then((gone) => {
          if (gone) missing.add("t");
        });
      }
      case "foreign": {
        return plain.transaction(async (tx) => {
          await subject.update(tx, { foreign: true });
          await finish();
        });
      }
      case "rewrite": {
        return history.transaction(async (tx) => {
          await subject.update(tx, {});
          await finish();
        });
      }
      case "recreate":
      case "replace": {
        return (name === "recreate" ? history : plain).transaction(
          async (tx) => {
            await subject.hardDelete(tx);
            await subject.create(tx, ID);
            await finish();
          },
        );
      }
      case "erase": {
        const backend = live(erasingBackend);
        const erasing = createStore(
          graph,
          deriveBackend(backend, {
            transaction: (run, options) =>
              backend.transaction(async (transaction) => {
                const result = await run(transaction);
                await finish();
                return result;
              }, options),
          }),
          { history: true },
        );
        // An edge goes with its endpoint.
        return erasing.erase([
          entity === "node" ? { kind: "Item", id: ID } : ANCHOR,
        ]);
      }
      case "removal": {
        const backend = live(removalBackend);
        return backend.transaction(async (transaction) => {
          await closeRecordedHardDeletedKind(
            enterOperation(openTransactionSession(transaction)).backend,
            createSqlSchema(backend.tableNames),
            graph.id,
            { entity, kind: "Removed" },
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
    if (!isLive(row) && (name === "rewrite" || name === "foreign")) return;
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
      case "rewrite":
      case "recreate":
      case "foreign":
      case "replace":
      case "removal":
      case "erase": {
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
  // A schedule can name only writers that find nothing to do.
  if (trace.length === 0) return { trace, began: [] };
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
  // Which update is a delete is the model's to choose at the start.
  live(trace.at(-1)).state = {
    ...live(trace.at(-1)).state,
    deletes: deletes ? ["b"] : [],
    claims: claims ? ["a", "b"] : [],
    refused: false,
  };
  return { trace, began: ONES.filter((name) => clients[name].began) };
}

function verdictOf(
  entity: Entity,
  trace: readonly Observation[],
): ReturnType<typeof conform> {
  return conform({
    root,
    modules,
    config: CONFIGS[entity],
    trace: [...trace],
  });
}

/** Which updates fell back to a transaction, in a run that conforms. */
async function expectConforms(
  entity: Entity,
  schedule: Schedule,
): Promise<Readonly<{ began: readonly OneStatement[]; final: string }>> {
  const { trace, began } = await exercise(entity, schedule);
  if (trace.length === 0) return { began, final: "" };
  const verdict = verdictOf(entity, trace);
  if (verdict.status !== "conforms")
    throw new Error(JSON.stringify({ entity, schedule, trace, verdict }));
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
  /** Where an edge differs: it opens no transaction for a row it did not read. */
  declinedOfEdge?: readonly OneStatement[];
}>[] = [
  {
    name: "commits in one statement, one update after another",
    schedule: schedule(["readA", "writeA", "readB", "writeB"]),
    declined: [],
  },
  {
    name: "declines when its row has no interval to close",
    schedule: schedule(["readA", "writeA", "readB"], { start: "unrecorded" }),
    declined: ["a"],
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
    declinedOfEdge: ["a"],
  },
  {
    name: "reports the row missing after an erasure it waited for",
    schedule: schedule(["readA", "erase", "writeA", "readB"], {
      kept: ["erase"],
    }),
    declined: ["a", "b"],
  },
];

/** What only an edge can meet: a rewrite of a node changes its version. */
const REWRITTEN: typeof NAMED = [
  {
    name: "takes the interval of an equal row that was there before its statement",
    schedule: schedule(["readA", "rewrite", "writeA"]),
    declined: [],
  },
  {
    name: "declines after waiting for a transaction that rewrote the row as it was",
    schedule: schedule(["readA", "rewrite", "writeA"], { kept: ["rewrite"] }),
    declined: ["a"],
  },
  {
    name: "declines when the first interval of its row was opened while it waited",
    schedule: schedule(["readA", "rewrite", "writeA"], {
      start: "unrecorded",
      kept: ["rewrite"],
    }),
    declined: ["a"],
  },
];

/** Update b deletes the edge. */
const DELETED: typeof NAMED = [
  {
    name: "deletes in one statement, after which nothing finds the row",
    schedule: {
      ...schedule(["readB", "writeB", "readA", "transaction"]),
      deletes: true,
    },
    declined: [],
  },
  {
    name: "deletes what another update left when that came first",
    schedule: {
      ...schedule(["readB", "readA", "writeA", "writeB"]),
      deletes: true,
    },
    declined: ["b"],
  },
  {
    name: "records nothing when a clear removed the edge before the delete",
    schedule: { ...schedule(["readB", "clear", "writeB"]), deletes: true },
    declined: ["b"],
  },
  {
    name: "deletes the edge that replaced the one it waited for",
    schedule: {
      ...schedule(["readB", "replace", "writeB"], { kept: ["replace"] }),
      deletes: true,
    },
    declined: ["b"],
  },
  {
    name: "does not update an edge that was deleted after it was read",
    schedule: {
      ...schedule(["readA", "readB", "writeB", "writeA"]),
      deletes: true,
    },
    declined: ["a"],
  },
];

/** Updates a and b are compare-and-sets that expect the same. */
const CLAIMED: typeof NAMED = [
  {
    name: "answers no from its read, with no transaction",
    schedule: { ...schedule(["readA", "writeA", "readB"]), claims: true },
    declined: [],
  },
  {
    name: "answers no from a second read when another came first",
    schedule: {
      ...schedule(["readA", "readB", "writeB", "writeA"]),
      claims: true,
    },
    declined: [],
  },
  {
    name: "changes in a transaction a row that changed otherwise",
    schedule: {
      ...schedule(["readA", "foreign", "writeA"], { kept: ["foreign"] }),
      claims: true,
    },
    declined: ["a"],
  },
  {
    name: "changes the equal row that replaced the one it waited for",
    schedule: {
      ...schedule(["readA", "recreate", "writeA"], { kept: ["recreate"] }),
      claims: true,
    },
    declined: ["a"],
  },
  {
    name: "answers no when a clear removed the row",
    schedule: {
      ...schedule(["readA", "clear", "writeA", "readB"]),
      claims: true,
    },
    declined: [],
  },
  {
    name: "changes in a transaction a row with no interval to close",
    schedule: {
      ...schedule(["readA", "writeA", "readB"], { start: "unrecorded" }),
      claims: true,
    },
    declined: ["a"],
  },
];

/**
 * A schedule the code is known to get wrong, with the defect. Remove an entry
 * together with its fix.
 */
const KNOWN_NONCONFORMANCE: Readonly<Record<string, [Entity, Schedule]>> = {};

const OTHER_WRITERS: readonly Move[] = [
  "recreate",
  "foreign",
  "replace",
  "clear",
  "removal",
  "erase",
];
const WRITER_MOVES: Readonly<Record<Entity, readonly Move[]>> = {
  node: OTHER_WRITERS,
  edge: [...OTHER_WRITERS, "rewrite"],
};

describe.runIf(process.env["POSTGRES_URL"] !== undefined)(
  "RecordedUpdate conformance on server PostgreSQL",
  () => {
    beforeAll(async () => {
      vi.useFakeTimers({ toFake: ["Date"], now: new Date() });
      const openedProbe = openPool(2, "-c jit=off");
      const opened = WRITERS.map((name) => [name, openPool(2)] as const);
      const clears = openPool(1);
      const removals = openPool(1);
      const erasures = openPool(1);
      const all = [
        openedProbe,
        removals,
        erasures,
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
        erasingBackend = createPostgresBackend(drizzle(erasures));
        probe = openedProbe;
        // A failed setup has closed them itself.
        pools = all;
      });
    });

    afterAll(async () => {
      vi.useRealTimers();
      for (const pool of pools) await pool.end();
    });

    it.each([
      ...ENTITIES.flatMap((entity) =>
        NAMED.map((scenario) => ({ entity, ...scenario })),
      ),
      ...[...REWRITTEN, ...DELETED].map((scenario) => ({
        entity: "edge" as const,
        ...scenario,
      })),
      ...CLAIMED.map((scenario) => ({ entity: "node" as const, ...scenario })),
    ])(
      "$entity: $name",
      async ({ entity, schedule: named, declined, declinedOfEdge }) => {
        const { began } = await expectConforms(entity, named);
        expect(began).toEqual(
          entity === "edge" ? (declinedOfEdge ?? declined) : declined,
        );
      },
    );

    it("a compare-and-set's transaction answers no when the row it waited for was replaced", async () => {
      const { final } = await expectConforms("node", {
        ...schedule(["readA", "replace", "writeA"], {
          start: "unrecorded",
          kept: ["replace"],
        }),
        claims: true,
      });
      expect(JSON.parse(final)).toMatchObject({
        row: { id: 2, has: [] },
        stage: { a: "missing" },
      });
    });

    it.each([
      [
        "node",
        "that does not hold the row to what it read",
        withoutRowCheck,
        schedule(["readA", "foreign", "writeA"]),
      ],
      [
        "edge",
        "that does not hold the row to what it read",
        withoutRowCheck,
        schedule(["readA", "foreign", "writeA"]),
      ],
      [
        "node",
        "that takes a row another compare-and-set has changed",
        withoutRowCheck,
        { ...schedule(["readA", "readB", "writeB", "writeA"]), claims: true },
      ],
      [
        "node",
        "that leaves the last interval open",
        withoutClosing,
        schedule(["readA", "writeA"]),
      ],
      [
        "edge",
        "that leaves the last interval open",
        withoutClosing,
        schedule(["readA", "writeA"]),
      ],
      [
        "edge",
        "that opens an interval beside a newer one",
        openingRegardless,
        schedule(["readA", "rewrite", "writeA"], { kept: ["rewrite"] }),
      ],
    ] as const)(
      "rejects the recording of a %s update %s",
      async (entity, _change, change, controlled) => {
        tamper = change;
        try {
          const { trace } = await exercise(entity, controlled);
          expect(verdictOf(entity, trace).status).toBe("mismatch");
        } finally {
          tamper = undefined;
        }
      },
    );

    it.each(ENTITIES)(
      "a %s conforms for generated schedules",
      async (entity) => {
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
              deletes: entity === "edge" ? fc.boolean() : fc.constant(false),
              claims: entity === "node" ? fc.boolean() : fc.constant(false),
              kept: fc.subarray(
                Object.keys(
                  HOLDER_COMMITS,
                ) as readonly HolderName[] as HolderName[],
              ),
              // The model runs with any two of the other writers.
              moves: fc
                .shuffledSubarray<Move>([...WRITER_MOVES[entity]], {
                  maxLength: 2,
                })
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
              const { final } = await expectConforms(entity, generated);
              finals.add(final);
            },
          ),
          { numRuns: propertyRuns({ ci: 200, local: 100 }) },
        );
        expect(finals.size).toBeGreaterThan(5);
      },
      120_000,
    );

    it.each(Object.entries(KNOWN_NONCONFORMANCE))(
      "still fails: %s",
      async (_defect, [entity, known]) => {
        const { trace } = await exercise(entity, known);
        expect(verdictOf(entity, trace).status).not.toBe("conforms");
      },
    );
  },
);
