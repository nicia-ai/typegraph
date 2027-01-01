/**
 * Pins specs/RecordedAutocommit.tla: a create that commits itself and its
 * history in one statement never reuses an anchor, never leaves a row without
 * its history, and never moves recorded time backward, whatever a transaction,
 * a clear and a kind removal commit while it waits.
 *
 * The conformance runs drive real sessions on server PostgreSQL (when
 * `POSTGRES_URL` names one). A holder is a transaction kept open; a create that
 * must wait is seen parked in `pg_stat_activity`. The rows, their revisions and
 * their origins are read from another connection. Whether a create's statement
 * declined is read from its client, which then opens a transaction. The failing
 * control removes the graph lock from the statement on its way to the server.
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
  asEdgeId,
  asNodeId,
  createStoreWithSchema,
  defineEdge,
  defineGraph,
  defineNode,
  EndpointNotFoundError,
  type Store,
  UniquenessError,
  ValidationError,
} from "../../src";
import { generatePostgresMigrationSQL } from "../../src/backend/drizzle/ddl";
import { createPostgresBackend } from "../../src/backend/postgres";
import type { GraphBackend } from "../../src/backend/types";
import { RECORDED_MAX_REVISION } from "../../src/core/temporal";
import { CompilerInvariantError } from "../../src/errors";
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

const root = "RecordedAutocommit";
const specs = path.resolve(import.meta.dirname, "../../specs");
const modules = {
  [root]: readFileSync(path.join(specs, `${root}.tla`), "utf8"),
};
const config = readFileSync(path.join(specs, `${root}.cfg`), "utf8");

const INVARIANTS = [
  "AnchorsAreUnique",
  "TimeKeepsOrder",
  "RowsAreRecorded",
  "NoCreateIsLost",
  "BatchIsWhole",
  "IdsAreUnique",
  "KeysAreUnique",
  "EdgesHaveEndpoints",
  "IntervalsAreUnique",
  "RevisionsHaveRows",
] as const;

/** Each mutant with the invariant that must catch it on its own. */
const MUTANTS = [
  ["no-graph-lock", "RowsAreRecorded"],
  ["no-clock-lock", "AnchorsAreUnique"],
  ["inserts-the-clock", "AnchorsAreUnique"],
  ["inserts-the-clock", "RowsAreRecorded"],
  ["stamps-its-own-time", "TimeKeepsOrder"],
  ["keeps-a-row-without-a-clock", "RowsAreRecorded"],
  ["ignores-a-decline", "NoCreateIsLost"],
  ["inserts-a-taken-id", "IdsAreUnique"],
  ["ignores-a-refused-claim", "KeysAreUnique"],
  ["claims-from-its-snapshot", "KeysAreUnique"],
  ["keeps-a-row-without-its-key", "RowsAreRecorded"],
  ["trusts-the-endpoint-it-saw", "EdgesHaveEndpoints"],
  ["skips-the-interval-check", "IntervalsAreUnique"],
  ["advances-without-its-row", "RevisionsHaveRows"],
  ["commits-part-of-a-batch", "BatchIsWhole"],
  ["keeps-part-of-a-batch", "RowsAreRecorded"],
  ["erase-skips-the-clock-lock", "AnchorsAreUnique"],
  ["erase-drops-the-clock", "RowsAreRecorded"],
] as const;

describe("RecordedAutocommit", () => {
  it("holds in every reachable state", () => {
    expect(check({ root, modules, config }).result).toMatchObject({
      status: "ok",
      queue: 0,
    });
  }, 240_000);

  it.each(MUTANTS)("%s violates %s", (mutant, invariant) => {
    const others = INVARIANTS.filter((name) => name !== invariant);
    let changed = config.replace('"none"', JSON.stringify(mutant));
    for (const other of others)
      changed = changed.replace(`INVARIANT ${other}`, "");
    expect(check({ root, modules, config: changed }).result).toMatchObject({
      status: "invariant",
      name: invariant,
    });
  });
});

const TEST_DATABASE_URL = await provisionPostgresTestDatabase(import.meta.url);

const Item = defineNode("Item", {
  schema: z.object({ label: z.string(), code: z.string().optional() }),
});
/** Owes no uniqueness claim, so a batch of it commits itself. */
const Plain = defineNode("Plain", { schema: z.object({ label: z.string() }) });
const link = defineEdge("link", { schema: z.object({ label: z.string() }) });
const graph = defineGraph({
  id: "recorded_autocommit_spec",
  nodes: {
    Plain: { type: Plain },
    Item: {
      type: Item,
      unique: [
        {
          name: "item_code",
          fields: ["code"],
          where: (props) => live(props["code"]).isNotNull(),
          scope: "kind",
          collation: "binary",
        },
      ],
    },
  },
  edges: { link: { type: link, from: [Item], to: [Item] } },
});

type OneStatement = "a" | "b";
type Creator = OneStatement | "t";
const CREATORS: readonly Creator[] = ["a", "b", "t"];
/** The rows creates insert, by their labels: one each, and a batch's second. */
type RowName = Creator | "p";
const ROWS: readonly RowName[] = [...CREATORS, "p"];

/** One move of a schedule. A move that must wait is finished when it can be. */
type Move =
  | "createA"
  | "createB"
  | "transaction"
  | "transactionCommit"
  | "clear"
  | "clearCommit"
  | "removal"
  | "removalCommit"
  | "deletion"
  | "deletionCommit";
const MOVES: readonly Move[] = [
  "createA",
  "createB",
  "transaction",
  "transactionCommit",
  "clear",
  "clearCommit",
  "removal",
  "removalCommit",
  "deletion",
  "deletionCommit",
];

type Schedule = Readonly<{
  /** The creators that name the id "x" beside creator a. */
  sharing?: readonly Creator[];
  /** The creators that want creator a's uniqueness key, unless they share its id. */
  sharingKey?: readonly Creator[];
  /** Whether the creates owe no uniqueness claim, which is another statement. */
  claimless?: boolean;
  /**
   * Whether creator a creates an edge, from and to a node that `deletion`
   * deletes. The creators then share no id and no key.
   */
  edge?: boolean;
  /**
   * Whether creator a creates a batch of two rows, the second under creator b's
   * own id or, when `sharesPartner` is false, one nobody else names. The kind it
   * creates, as every creator then does, owes no uniqueness claim.
   */
  batch?: boolean;
  sharesPartner?: boolean;
  /** Whether an unrecorded delete left an interval of "x" open. */
  stray?: boolean;
  /** Whether the graph has recorded a commit before the schedule starts. */
  recorded: boolean;
  moves: readonly Move[];
}>;

/** What one one-statement creator's client sent since the schedule started. */
interface SentStatements {
  began: boolean;
}

const LOCK_WAIT_DEADLINE_MS = 5000;
/** A shorter wait is for the server's own work, not for a holder. */
const HELD_LOCK_WAIT_MS = 25;

let pools: readonly Pool[] = [];
let probe: Pool | undefined;
let removalBackend: GraphBackend | undefined;
const stores = new Map<Creator, Store<typeof graph>>();
let clearPool: Pool | undefined;
const sent: Record<OneStatement, SentStatements> = {
  a: { began: false },
  b: { began: false },
};
/** The session of the clear's transaction, and what restores its version. */
let clearClient: PoolClient | undefined;
let schemaVersions = "[]";
const RESTORE_SCHEMA_VERSION = `
  INSERT INTO typegraph_schema_versions
  SELECT * FROM json_populate_recordset(NULL::typegraph_schema_versions, $1)`;
/** What a failing control changes in a create's statement. */
let tamper: ((text: string) => string) | undefined;

function openPool(max: number, options?: string): Pool {
  return new Pool({ connectionString: TEST_DATABASE_URL, max, options });
}

async function openStore(pool: Pool): Promise<Store<typeof graph>> {
  const [store] = await createStoreWithSchema(
    graph,
    createPostgresBackend(drizzle(pool)),
    { history: true },
  );
  return store;
}

function live<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("PostgreSQL setup did not run.");
  return value;
}

function isOneStatementCreate(text: string): boolean {
  return text.includes('"written_node"') || text.includes('"written_edge"');
}

/** Notes when a creator's client falls back to a transaction. */
function tapCreates(creator: OneStatement, client: PoolClient): void {
  const query = client.query.bind(client) as (...args: unknown[]) => unknown;
  Object.defineProperty(client, "query", {
    configurable: true,
    value: (statement: unknown, ...rest: unknown[]): unknown => {
      const text = String(
        typeof statement === "string" ? statement : (
          Reflect.get(statement as object, "text")
        ),
      );
      if (/^\s*begin/i.test(text)) sent[creator].began = true;
      return query(
        tamper !== undefined && isOneStatementCreate(text) ?
          // Unnamed: the session may already hold the unchanged text under its name.
          { ...(statement as object), name: undefined, text: tamper(text) }
        : statement,
        ...rest,
      );
    },
  });
}

function withoutGraphLock(text: string): string {
  const lock =
    /pg_advisory_xact_lock\(hashtext\((\$\d+)\), hashtext\((\$\d+)\)\)/;
  expect(text).toMatch(lock);
  return text.replace(lock, "hashtext($1) + hashtext($2)");
}

function withoutIntervalCheck(text: string): string {
  const check = /IS DISTINCT FROM 9007199254740991/;
  expect(text).toMatch(check);
  return text.replace(check, "IS DISTINCT FROM -1");
}

function withoutEndpointLock(text: string): string {
  const lock = /FOR KEY SHARE OF .*/;
  expect(text).toMatch(lock);
  return text.replace(lock, "");
}

function withoutWholeBatchCheck(text: string): string {
  const check =
    /HAVING count\(\*\) = \(SELECT count\(\*\) FROM "nodes_image"\)/;
  expect(text).toMatch(check);
  return text.replace(check, "");
}

function withoutClaimCheck(text: string): string {
  const check = /JOIN "recorded_claim_holder" ON [^)]*/;
  expect(text).toMatch(check);
  const probe =
    /AND NOT EXISTS \(\s*SELECT\s+"recorded_claim_wanted"[\s\S]*?(?=FOR SHARE)/;
  expect(text).toMatch(probe);
  return text.replace(check, "").replace(probe, "");
}

async function waitingSessions(): Promise<number> {
  const { rows } = await live(probe).query<{ waiters: number }>(
    `SELECT count(*)::int AS waiters FROM pg_stat_activity
     WHERE datname = current_database() AND wait_event_type = 'Lock'`,
  );
  return rows[0]?.waiters ?? 0;
}

/** Whether `settled` resolves before one more session stays waiting for a lock. */
async function settlesOrWaits(
  settled: Promise<unknown>,
  alreadyWaiting: number,
): Promise<boolean> {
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
    if ((await waitingSessions()) <= alreadyWaiting) waitingSince = undefined;
    else if (waitingSince === undefined) waitingSince = Date.now();
    else if (Date.now() - waitingSince >= HELD_LOCK_WAIT_MS) return false;
  }
  throw new Error("A session neither settled nor waited on a lock.");
}

/** A transaction kept open after its work, with the locks that work took. */
type Holder = Readonly<{ commit: Gate; settled: Promise<unknown> }>;

type HolderName = "transaction" | "clear" | "removal" | "deletion";
/** The step that a holder's commit is, for those that are one. */
const HOLDER_COMMITS = {
  clear: "ClearCommits",
  removal: "RemovalCommits",
  deletion: "EndpointIsDeleted",
} as const;

async function hold(
  run: (worked: Gate, commit: Gate) => Promise<unknown>,
): Promise<Holder> {
  const worked = createGate();
  const commit = createGate();
  const settled = run(worked, commit);
  await Promise.race([worked.opened, settled]);
  return { commit, settled };
}

const ENDPOINT = {
  kind: "Item",
  id: asNodeId<typeof Item>("endpoint"),
} as const;
const SHARED_ID = "x";
/** Names the shared id. Any other id is generated. */
function idOptions(id: string) {
  return id === SHARED_ID ? { id: asNodeId<typeof Item>(id) } : {};
}

/** The model's name for the id of a creator that shares none. */
const OWN_ID: Readonly<Record<Creator, string>> = { a: "x", b: "y", t: "z" };

function modelIds(schedule: Schedule): Readonly<Record<RowName, string>> {
  const idOf = (creator: Creator) =>
    schedule.edge !== true && schedule.sharing?.includes(creator) === true ?
      SHARED_ID
    : OWN_ID[creator];
  const partner =
    schedule.batch === true && schedule.sharesPartner === true ? OWN_ID.b : "w";
  return { a: idOf("a"), b: idOf("b"), t: idOf("t"), p: partner };
}

const SHARED_KEY = "k";
const OWN_KEY: Readonly<Record<Creator, string>> = { a: "k", b: "l", t: "m" };

function modelKeys(schedule: Schedule): Readonly<Record<Creator, string>> {
  const ids = modelIds(schedule);
  const keyOf = (creator: Creator) =>
    (
      schedule.claimless !== true &&
      schedule.edge !== true &&
      schedule.batch !== true &&
      ids[creator] !== SHARED_ID &&
      schedule.sharingKey?.includes(creator) === true
    ) ?
      SHARED_KEY
    : OWN_KEY[creator];
  return { a: keyOf("a"), b: keyOf("b"), t: keyOf("t") };
}

/** Whether `create` was refused for its id, its key or its endpoint. */
async function isRefused(create: Promise<unknown>): Promise<boolean> {
  try {
    await create;
    return false;
  } catch (error) {
    if (
      error instanceof UniquenessError ||
      error instanceof EndpointNotFoundError ||
      (error instanceof ValidationError &&
        error.message.includes("already exists"))
    )
      return true;
    throw error;
  }
}

async function exercise(schedule: Schedule): Promise<readonly Observation[]> {
  await live(probe).query(
    `DELETE FROM typegraph_edges; DELETE FROM typegraph_recorded_edges;
     DELETE FROM typegraph_nodes; DELETE FROM typegraph_node_uniques;
     DELETE FROM typegraph_recorded_nodes; DELETE FROM typegraph_recorded_clock; DELETE FROM typegraph_recorded_anchors;
     DELETE FROM typegraph_revision_origins`,
  );
  sent.a = { began: false };
  sent.b = { began: false };
  // Its row belongs to no creator, so the model leaves it out.
  if (schedule.recorded) {
    await live(stores.get("t")).nodes.Item.create(
      { label: "earlier" },
      schedule.stray === true ? idOptions(SHARED_ID)
      : schedule.edge === true ? { id: ENDPOINT.id }
      : {},
    );
    if (schedule.stray === true)
      await live(probe).query("DELETE FROM typegraph_nodes");
  }
  const ids = modelIds(schedule);
  const keys = modelKeys(schedule);
  const propsOf = (creator: Creator) => ({
    label: creator,
    ...(schedule.claimless === true ? {} : { code: keys[creator] }),
  });
  const refused = new Set<Creator>();

  const trace: Observation[] = [];
  const origins: string[] = [];
  const used = new Set<string>();

  /** The committed clock, origin and rows, in the model's terms. */
  async function committed(): Promise<Record<string, unknown>> {
    const { rows } = await live(probe).query<{
      origin: string | null;
      revision: string | null;
      label: RowName | null;
      row_origin: string | null;
      row_revision: string | null;
      stray: boolean;
      endpoint: boolean;
    }>(
      `WITH stored AS (
         SELECT id, props, deleted_at FROM typegraph_nodes
         UNION ALL SELECT id, props, deleted_at FROM typegraph_edges
       ), history AS (
         SELECT id, recorded_from, recorded_to FROM typegraph_recorded_nodes
         UNION ALL
         SELECT id, recorded_from, recorded_to FROM typegraph_recorded_edges
       )
       SELECT owner.origin, clock.revision, node.props->>'label' AS label,
         anchor.origin AS row_origin, history.recorded_from AS row_revision,
         (SELECT count(*) FROM history
            WHERE recorded_to = ${RECORDED_MAX_REVISION})
           > (SELECT count(*) FROM stored) AS stray,
         EXISTS (
           SELECT 1 FROM stored
           WHERE id = '${ENDPOINT.id}' AND deleted_at IS NULL
         ) AS endpoint
       FROM (SELECT 1) AS one
       LEFT JOIN typegraph_revision_origins AS owner ON TRUE
       LEFT JOIN typegraph_recorded_clock AS clock ON TRUE
       LEFT JOIN stored AS node ON TRUE
       LEFT JOIN history
         ON history.id = node.id AND history.recorded_from = (
           SELECT max(recorded_from) FROM history
           WHERE id = node.id
         )
       LEFT JOIN typegraph_recorded_anchors AS anchor
         ON anchor.revision = history.recorded_from`,
    );
    const first = live(rows[0]);
    if (first.origin !== null && !origins.includes(first.origin))
      origins.push(first.origin);
    const row = Object.fromEntries(
      ROWS.map((name) => {
        const found = rows.filter((entry) => entry.label === name);
        expect(found.length).toBeLessThanOrEqual(1);
        const anchor = found[0];
        if (anchor === undefined) return [name, [0, 0]];
        return [
          name,
          [
            origins.indexOf(anchor.row_origin ?? "") + 1,
            Number(anchor.row_revision),
          ],
        ];
      }),
    );
    return {
      origin: first.origin === null ? 0 : origins.indexOf(first.origin) + 1,
      row,
      id: ids,
      key: keys,
      stray: first.stray,
      batch: schedule.batch === true,
      edge: schedule.edge === true,
      ...(schedule.edge === true ? { endpoint: first.endpoint } : {}),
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
    const last = live(trace.at(-1));
    last.state = await committed();
  }

  /** Creates `creator`'s node, or for a batch both of its nodes. */
  function createNodes(
    creator: Creator,
    target: Pick<Store<typeof graph>, "nodes">,
  ): Promise<unknown> {
    if (schedule.batch !== true)
      return target.nodes.Item.create(
        propsOf(creator),
        idOptions(ids[creator]),
      );
    // Every id is named: which of them are shared varies by row.
    const input = (name: RowName) => ({
      props: { label: name },
      id: asNodeId<typeof Plain>(ids[name]),
    });
    const { Plain: plains } = target.nodes;
    if (creator === "a")
      return plains
        .bulkCreate([input("a"), input("p")])
        .catch((error: unknown) => {
          // The store notices a row a failing control lost. The trace is to show it.
          if (
            tamper === undefined ||
            !(error instanceof CompilerInvariantError)
          )
            throw error;
        });
    const { props, id } = input(creator);
    return plains.create(props, { id });
  }

  /** Creates that wait for a holder. */
  const parked = new Map<Creator, Promise<unknown>>();
  const holders = new Map<HolderName, Holder>();

  /** The steps of settled creates, in the order of the revisions they took. */
  async function recordSettled(names: readonly Creator[]): Promise<void> {
    if (names.length === 0) return;
    const { row } = (await committed()) as {
      row: Record<Creator, readonly [number, number]>;
    };
    // The transaction held the graph's lock before any other of these could
    // take it. An id or a key stays taken while they settle, so a refusal can
    // come last.
    const place = (name: Creator) => {
      if (name === "t") return 0;
      return refused.has(name) ? Number.POSITIVE_INFINITY : row[name][1];
    };
    const ordered = names.toSorted((left, right) =>
      place(left) === place(right) ? 0 : place(left) - place(right),
    );
    for (const name of ordered) {
      if (name !== "t") {
        record("OneLocksGraph", [name]);
        record("OneFinishes", [name]);
        // A declined statement leaves nothing to order it by. A clock that
        // declines it declines it for good, so it is placed as late as it can.
        if (!sent[name].began) continue;
        record("TransactionLocksGraph", [name]);
      }
      record("TransactionCommits", [name]);
    }
    await observeState();
  }

  async function settleParked(): Promise<void> {
    const done: Creator[] = [];
    const deadline = Date.now() + LOCK_WAIT_DEADLINE_MS;
    for (;;) {
      if (Date.now() > deadline)
        throw new Error("A create neither settled nor waited on a lock.");
      // Every create settles, or what is left waits for a lock still held.
      let waiting = 0;
      for (const [name, settled] of parked) {
        const settledNow = await Promise.race([
          settled.then(() => true),
          new Promise<false>((resolve) =>
            setTimeout(() => {
              resolve(false);
            }, 5),
          ),
        ]);
        if (settledNow) {
          parked.delete(name);
          done.push(name);
        } else {
          waiting += 1;
        }
      }
      if (waiting === 0) break;
      if (holders.size > 0 && (await waitingSessions()) >= waiting) break;
    }
    await recordSettled(done);
  }

  async function startCreate(creator: Creator, settled: Promise<unknown>) {
    // With nobody holding a lock it settles, however long that takes.
    if (holders.size === 0) await settled;
    if (await settlesOrWaits(settled, parked.size))
      await recordSettled([creator]);
    else parked.set(creator, settled);
  }

  async function release(name: HolderName): Promise<void> {
    const holder = holders.get(name);
    if (holder === undefined) return;
    holders.delete(name);
    if (name === "transaction") {
      // Creates that waited for it can finish before its result is read, so
      // it settles together with them.
      parked.set("t", holder.settled);
      holder.commit.open();
      await settleParked();
      return;
    }
    holder.commit.open();
    await holder.settled;
    record(HOLDER_COMMITS[name]);
    if (parked.size === 0) await observeState();
    await settleParked();
  }

  /** The model lets a holder start only when no other one excludes it. */
  function graphIsHeld(): boolean {
    return (
      holders.has("transaction") ||
      holders.has("clear") ||
      holders.has("deletion") ||
      parked.size > 0
    );
  }

  async function run(move: Move): Promise<void> {
    if (used.has(move)) return;
    switch (move) {
      case "createA":
      case "createB": {
        used.add(move);
        const creator = move === "createA" ? "a" : "b";
        record("OneStart", [creator]);
        await startCreate(
          creator,
          isRefused(
            creator === "a" && schedule.edge === true ?
              live(stores.get(creator)).edges.link.create(
                ENDPOINT,
                ENDPOINT,
                { label: creator },
                { id: asEdgeId<typeof link>(ids[creator]) },
              )
            : createNodes(creator, live(stores.get(creator))),
          ).then((taken) => {
            if (taken) refused.add(creator);
          }),
        );
        return;
      }
      case "transaction": {
        if (graphIsHeld()) return;
        used.add(move);
        holders.set(
          "transaction",
          await hold((worked, commit) =>
            live(stores.get("t")).transaction(async (tx) => {
              if (await isRefused(createNodes("t", tx))) refused.add("t");
              worked.open();
              await commit.opened;
            }),
          ),
        );
        record("TransactionLocksGraph", ["t"]);
        return;
      }
      case "clear": {
        if (graphIsHeld() || holders.has("removal")) return;
        used.add(move);
        // Clearing makes a store forget its schema version, so each is new.
        const store = await openStore(live(clearPool));
        holders.set(
          "clear",
          await hold((worked, commit) =>
            store.transaction(async (tx) => {
              await tx.clear();
              // A create on a graph with no schema version is refused. Put
              // back at once, the version cannot be what stops the create.
              await live(clearClient).query(RESTORE_SCHEMA_VERSION, [
                schemaVersions,
              ]);
              worked.open();
              await commit.opened;
            }),
          ),
        );
        record("ClearLocks");
        record("ClearDeletesRows");
        return;
      }
      case "removal": {
        if (holders.has("clear") || holders.has("deletion") || parked.size > 0)
          return;
        used.add(move);
        const backend = live(removalBackend);
        holders.set(
          "removal",
          await hold((worked, commit) =>
            backend.transaction(async (transaction) => {
              await closeRecordedHardDeletedKind(
                enterOperation(openTransactionSession(transaction)).backend,
                createSqlSchema(backend.tableNames),
                graph.id,
                { entity: "node", kind: "Removed" },
                false,
              );
              worked.open();
              await commit.opened;
            }),
          ),
        );
        record("RemovalReads");
        return;
      }
      case "deletion": {
        // It is one step of the model, which its commit records. It waits for
        // the clock's lock, so it starts when nobody holds that either. An edge
        // that exists already would restrict it.
        const attached = used.has("createA") && !refused.has("a");
        if (
          schedule.edge !== true ||
          attached ||
          graphIsHeld() ||
          holders.has("removal") ||
          used.has("clear")
        )
          return;
        used.add(move);
        holders.set(
          "deletion",
          await hold((worked, commit) =>
            live(stores.get("t")).transaction(async (tx) => {
              await tx.nodes.Item.delete(ENDPOINT.id);
              worked.open();
              await commit.opened;
            }),
          ),
        );
        return;
      }
      case "deletionCommit": {
        await release("deletion");
        return;
      }
      case "transactionCommit": {
        await release("transaction");
        return;
      }
      case "clearCommit": {
        await release("clear");
        return;
      }
      case "removalCommit": {
        await release("removal");
        return;
      }
    }
  }

  // Origins are numbered as they are first seen, so the first is seen now.
  await committed();
  try {
    for (const move of schedule.moves) await run(move);
    // A transaction that waits for the removal's clock commits after it.
    await release("removal");
    await release("clear");
    await release("deletion");
    await release("transaction");
  } finally {
    // A failed schedule must not leave its locks to the next one.
    for (const holder of holders.values()) holder.commit.open();
    await Promise.allSettled([
      ...[...holders.values()].map((holder) => holder.settled),
      ...parked.values(),
    ]);
  }
  expect(parked.size).toBe(0);
  await observeState();
  const stageOf = (creator: Creator, unused: string) => {
    if (refused.has(creator)) return "refused";
    const move = { a: "createA", b: "createB", t: "transaction" }[creator];
    return used.has(move) ? "done" : unused;
  };
  live(trace.at(-1)).state = {
    ...live(trace.at(-1)).state,
    stage: {
      a: stageOf("a", "new"),
      b: stageOf("b", "new"),
      t: stageOf("t", "transaction"),
    },
  };
  return trace;
}

function verdictOf(trace: readonly Observation[]): ReturnType<typeof conform> {
  return conform({ root, modules, config, trace: [...trace] });
}

async function expectConforms(schedule: Schedule): Promise<string> {
  const trace = await exercise(schedule);
  const verdict = verdictOf(trace);
  if (verdict.status !== "conforms")
    throw new Error(JSON.stringify({ schedule, trace, verdict }));
  return JSON.stringify(live(trace.at(-1)).state?.["row"]);
}

const NAMED: readonly Readonly<{
  name: string;
  schedule: Schedule;
  /** Each row as `[origin, revision]`; `[0, 0]`, or no `p`, is no row. */
  rows: Readonly<Record<Creator, readonly [number, number]>> &
    Readonly<{ p?: readonly [number, number] }>;
  /** Creates whose statement declined. */
  declined: readonly OneStatement[];
}>[] = [
  {
    name: "commits in one statement on a graph with a clock",
    schedule: { recorded: true, moves: ["createA", "createB"] },
    rows: { a: [1, 2], b: [1, 3], t: [0, 0] },
    declined: [],
  },
  {
    name: "declines on a graph with no clock and starts it in a transaction",
    schedule: { recorded: false, moves: ["createA", "createB"] },
    rows: { a: [1, 1], b: [1, 2], t: [0, 0] },
    declined: ["a"],
  },
  {
    name: "waits for a transaction and takes the revision after it",
    schedule: { recorded: true, moves: ["transaction", "createA"] },
    rows: { a: [1, 3], b: [0, 0], t: [1, 2] },
    declined: [],
  },
  {
    name: "waits for a removal that holds the clock alone",
    schedule: { recorded: true, moves: ["removal", "createA"] },
    rows: { a: [1, 3], b: [0, 0], t: [0, 0] },
    declined: [],
  },
  {
    name: "declines after waiting for a clear and never uses the old origin",
    schedule: { recorded: true, moves: ["clear", "createA"] },
    rows: { a: [2, 1], b: [0, 0], t: [0, 0] },
    declined: ["a"],
  },
  {
    name: "refuses the second create of an id and takes no revision for it",
    schedule: {
      recorded: true,
      sharing: ["b", "t"],
      moves: ["createA", "createB", "transaction"],
    },
    rows: { a: [1, 2], b: [0, 0], t: [0, 0] },
    declined: ["b"],
  },
  {
    name: "refuses an id that a transaction it waited for has taken",
    schedule: {
      recorded: true,
      sharing: ["t"],
      moves: ["transaction", "createA", "createB"],
    },
    rows: { a: [0, 0], b: [1, 3], t: [1, 2] },
    declined: ["a"],
  },
  {
    name: "refuses the second create of a key and takes no revision for it",
    schedule: {
      recorded: true,
      sharingKey: ["b", "t"],
      moves: ["createA", "createB", "transaction"],
    },
    rows: { a: [1, 2], b: [0, 0], t: [0, 0] },
    declined: ["b"],
  },
  {
    name: "refuses a key that a transaction it waited for has taken",
    schedule: {
      recorded: true,
      sharingKey: ["t"],
      moves: ["transaction", "createA", "createB"],
    },
    rows: { a: [0, 0], b: [1, 3], t: [1, 2] },
    declined: ["a"],
  },
  {
    name: "takes a key whose holder a clear it waited for removed",
    schedule: {
      recorded: true,
      sharingKey: ["b"],
      moves: ["createA", "clear", "createB"],
    },
    rows: { a: [0, 0], b: [2, 1], t: [0, 0] },
    declined: ["b"],
  },
  {
    name: "commits in one statement without a claim",
    schedule: {
      recorded: true,
      claimless: true,
      moves: ["createA", "createB"],
    },
    rows: { a: [1, 2], b: [1, 3], t: [0, 0] },
    declined: [],
  },
  {
    name: "commits an edge in one statement",
    schedule: { recorded: true, edge: true, moves: ["createA", "createB"] },
    rows: { a: [1, 2], b: [1, 3], t: [0, 0] },
    declined: [],
  },
  {
    name: "refuses an edge whose endpoint was deleted while it waited",
    schedule: { recorded: true, edge: true, moves: ["deletion", "createA"] },
    rows: { a: [0, 0], b: [0, 0], t: [0, 0] },
    declined: ["a"],
  },
  {
    name: "refuses an edge whose endpoint a clear it waited for removed",
    schedule: { recorded: true, edge: true, moves: ["clear", "createA"] },
    rows: { a: [0, 0], b: [0, 0], t: [0, 0] },
    declined: ["a"],
  },
  {
    name: "declines an id with an open interval, which a transaction closes",
    schedule: { recorded: true, stray: true, moves: ["createA"] },
    rows: { a: [1, 2], b: [0, 0], t: [0, 0] },
    declined: ["a"],
  },
  {
    name: "commits a batch in one statement under one revision",
    schedule: { recorded: true, batch: true, moves: ["createA", "createB"] },
    rows: { a: [1, 2], b: [1, 3], t: [0, 0], p: [1, 2] },
    declined: [],
  },
  {
    name: "declines a batch with an id that is taken and refuses all of it",
    schedule: {
      recorded: true,
      batch: true,
      sharesPartner: true,
      moves: ["createB", "createA"],
    },
    rows: { a: [0, 0], b: [1, 2], t: [0, 0] },
    declined: ["a"],
  },
  {
    name: "takes back a batch when an id was taken while it waited",
    schedule: {
      recorded: true,
      batch: true,
      sharing: ["t"],
      moves: ["transaction", "createA", "createB"],
    },
    rows: { a: [0, 0], b: [1, 3], t: [1, 2] },
    declined: ["a"],
  },
  {
    name: "takes back a batch whose clock a clear it waited for removed",
    schedule: { recorded: true, batch: true, moves: ["clear", "createA"] },
    rows: { a: [2, 1], b: [0, 0], t: [0, 0], p: [2, 1] },
    declined: ["a"],
  },
];

/**
 * A schedule the code is known to get wrong, with the defect. Remove an entry
 * together with its fix.
 */
const KNOWN_NONCONFORMANCE: Readonly<Record<string, Schedule>> = {};

describe.runIf(process.env["POSTGRES_URL"] !== undefined)(
  "RecordedAutocommit conformance on server PostgreSQL",
  () => {
    beforeAll(async () => {
      // Its joins over unanalyzed tables look costly enough to compile.
      const openedProbe = openPool(2, "-c jit=off");
      const opened = CREATORS.map((name) => [name, openPool(2)] as const);
      const clears = openPool(1);
      clears.on("connect", (client) => {
        clearClient = client;
      });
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
            tapCreates(name, client);
          });
      }
      await runServerSuiteSetup("recorded-autocommit", all, async () => {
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
          stores.set(name, await openStore(pool));
        clearPool = clears;
        const { rows } = await openedProbe.query<{ versions: string }>(
          `SELECT json_agg(stored)::text AS versions
           FROM typegraph_schema_versions AS stored`,
        );
        schemaVersions = live(rows[0]).versions;
        removalBackend = createPostgresBackend(drizzle(removals));
        probe = openedProbe;
        // A failed setup has closed them itself.
        pools = all;
      });
    });

    afterAll(async () => {
      for (const pool of pools) await pool.end();
    });

    it.each(NAMED)("$name", async ({ schedule, rows, declined }) => {
      expect(await expectConforms(schedule)).toBe(
        JSON.stringify({ ...rows, p: rows.p ?? [0, 0] }),
      );
      expect(
        (["a", "b"] as const).filter((creator) => sent[creator].began),
      ).toEqual(declined);
    });

    it.each([
      [
        "whose graph lock was removed",
        withoutGraphLock,
        { recorded: true, moves: ["transaction", "createA"] },
      ],
      [
        "that skips the interval check",
        withoutIntervalCheck,
        { recorded: true, stray: true, moves: ["createA"] },
      ],
      [
        "that does not lock its endpoint",
        withoutEndpointLock,
        { recorded: true, edge: true, moves: ["deletion", "createA"] },
      ],
      [
        "that ignores who holds its key",
        withoutClaimCheck,
        {
          recorded: true,
          sharingKey: ["b"],
          moves: ["createA", "createB"],
        },
      ],
      [
        "that commits part of a batch",
        withoutWholeBatchCheck,
        {
          recorded: true,
          batch: true,
          sharing: ["t"],
          moves: ["transaction", "createA"],
        },
      ],
    ] as const)(
      "rejects the recording of a create %s",
      async (_change, change, schedule) => {
        tamper = change;
        try {
          expect(verdictOf(await exercise(schedule)).status).toBe("mismatch");
        } finally {
          tamper = undefined;
        }
      },
    );

    it("conforms for generated schedules", async () => {
      const finals = new Set<string>();
      await fc.assert(
        fc.asyncProperty(
          fc
            .record<Schedule>({
              edge: fc.boolean(),
              batch: fc.boolean(),
              sharesPartner: fc.boolean(),
              recorded: fc.boolean(),
              stray: fc.boolean(),
              sharing: fc.subarray<Creator>(["b", "t"]),
              sharingKey: fc.subarray<Creator>(["b", "t"]),
              claimless: fc.boolean(),
              // Commits alone do nothing, nor does a deletion without an edge,
              // which is no trace to check.
              moves: fc
                .shuffledSubarray<Move>([...MOVES], { minLength: 3 })
                .filter((moves) =>
                  moves.some(
                    (move) => !move.endsWith("Commit") && move !== "deletion",
                  ),
                ),
            })
            // The edge's endpoint is a recorded node.
            .map((schedule) =>
              schedule.edge === true ?
                { ...schedule, batch: false, recorded: true, stray: false }
              : schedule.batch === true ? { ...schedule, stray: false }
              : schedule,
            ),
          async (schedule) => {
            finals.add(await expectConforms(schedule));
          },
        ),
        { numRuns: propertyRuns({ ci: 300, local: 150 }) },
      );
      expect(finals.size).toBeGreaterThan(5);
    }, 120_000);

    it.each(Object.entries(KNOWN_NONCONFORMANCE))(
      "still fails: %s",
      async (_defect, schedule) => {
        expect(verdictOf(await exercise(schedule)).status).not.toBe("conforms");
      },
    );
  },
);
