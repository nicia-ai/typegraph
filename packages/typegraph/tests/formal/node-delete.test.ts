/**
 * Pins specs/NodeDelete.tla: a restricting node delete never leaves a live edge
 * on the node it deleted, whatever a concurrent create and edge write commit
 * between its statements.
 *
 * The conformance runs drive three real sessions on server PostgreSQL (when
 * `POSTGRES_URL` names one). The delete's statements are held apart where they
 * are handed to the `pg` client; the node, the edge and the delete's outcome
 * are read from public calls and from another connection. The failing control
 * removes the row lock from the text on its way to the server and must be
 * rejected by the spec.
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
  asNodeId,
  createStoreWithSchema,
  defineEdge,
  defineGraph,
  defineNode,
  EndpointNotFoundError,
  RestrictedDeleteError,
  type Store,
} from "../../src";
import { generatePostgresMigrationSQL } from "../../src/backend/drizzle/ddl";
import { createPostgresBackend } from "../../src/backend/postgres";
import { runServerSuiteSetup } from "../backends/postgres/server-suite-setup";
import { createGate, type Gate } from "../concurrency-utils";
import { provisionPostgresTestDatabase } from "../postgres-test-database";
import { propertyRuns } from "../property/run-budget";

const root = "NodeDelete";
const specs = path.resolve(import.meta.dirname, "../../specs");
const modules = {
  NodeDelete: readFileSync(path.join(specs, "NodeDelete.tla"), "utf8"),
};
const config = readFileSync(path.join(specs, "NodeDelete.cfg"), "utf8");

const INVARIANTS = [
  "NoDanglingEdge",
  "AbsentIsNoOp",
  "ClosedIsNoOp",
  "HistoryIsCurrent",
  "DeletionIsRecordedOnce",
] as const;

/** Each mutant with the invariant that must catch it on its own. */
const MUTANTS = [
  ["requested-ids", "NoDanglingEdge"],
  ["requested-ids", "AbsentIsNoOp"],
  ["one-snapshot", "NoDanglingEdge"],
  ["no-row-lock", "NoDanglingEdge"],
  ["edge-does-not-wait", "NoDanglingEdge"],
  ["trusts-the-time", "ClosedIsNoOp"],
  ["records-nothing", "HistoryIsCurrent"],
  ["records-a-refusal", "HistoryIsCurrent"],
  ["records-by-the-time", "DeletionIsRecordedOnce"],
] as const;

describe("NodeDelete", () => {
  it("holds in every reachable state", () => {
    expect(check({ root, modules, config }).result).toMatchObject({
      status: "ok",
      queue: 0,
    });
  });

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

const Tag = defineNode("Tag", { schema: z.object({ label: z.string() }) });
const Post = defineNode("Post", { schema: z.object({ title: z.string() }) });
const tagged = defineEdge("tagged", { schema: z.object({}) });
function specGraph(id: string) {
  return defineGraph({
    id,
    nodes: { Tag: { type: Tag }, Post: { type: Post } },
    edges: { tagged: { type: tagged, from: [Post], to: [Tag] } },
  });
}
type SpecStore = Store<ReturnType<typeof specGraph>>;

const TAG_ID = asNodeId<typeof Tag>("tag");
const TAG = { kind: "Tag", id: TAG_ID } as const;
const POST = { kind: "Post", id: "post" } as const;

/** One move of a schedule. A move that must wait is finished when it can be. */
type Move =
  "create" | "edgeInsert" | "edgeCommit" | "deleteStart" | "deleteFinish";

type Schedule = Readonly<{ exists: boolean; moves: readonly Move[] }>;

/** A statement held before it is sent, after its predecessor was answered. */
interface HeldDelete {
  rowStatements: number;
  readonly finish: Gate;
  readonly tombstoned: Gate;
}

const LOCK_WAIT_DEADLINE_MS = 5000;

/** Which of the two stores record history. */
type Mode = Readonly<{ writes: boolean; deletes: boolean }>;

let pools: Readonly<{ deletes: Pool; writes: Pool; probe: Pool }> | undefined;
let writes: SpecStore | undefined;
let deletes: SpecStore | undefined;
let mode: Mode = { writes: false, deletes: false };
let held: HeldDelete | undefined;
let lastProgram: HeldDelete | undefined;
let dropsRowLock = false;
/** Lets the recorded delete forget to record. */
let dropsRecording = false;

function openPool(max: number): Pool {
  return new Pool({ connectionString: TEST_DATABASE_URL, max });
}

function live<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("PostgreSQL setup did not run.");
  return value;
}

/** Holds the delete between its statements over the node table. */
function tapDelete(client: PoolClient): void {
  const query = client.query.bind(client) as (...args: unknown[]) => unknown;
  Object.defineProperty(client, "query", {
    configurable: true,
    value: (statement: unknown, ...rest: unknown[]): unknown => {
      const text: unknown =
        typeof statement === "string" ? statement : (
          Reflect.get(statement as object, "text")
        );
      const current = held;
      if (current === undefined || !String(text).includes('"typegraph_nodes"'))
        return query(statement, ...rest);
      current.rowStatements += 1;
      if (current.rowStatements === 1) {
        const sent = dropsRowLock ? unlocked(statement) : statement;
        const answer = query(sent, ...rest) as Promise<unknown>;
        return answer.finally(() => {
          current.tombstoned.open();
        });
      }
      return current.finish.opened.then(() =>
        query(dropsRecording ? unrecorded(statement) : statement, ...rest),
      );
    },
  });
}

function rewritten(statement: unknown, from: string, to: string): unknown {
  const text = String(Reflect.get(statement as object, "text"));
  expect(text).toContain(from);
  // Unnamed: the session may already hold the unchanged text under its name.
  return {
    ...(statement as object),
    name: undefined,
    text: text.replace(from, to),
  };
}

function unlocked(statement: unknown): unknown {
  return rewritten(statement, "FOR UPDATE", "");
}

function unrecorded(statement: unknown): unknown {
  return rewritten(
    statement,
    "WHERE NOT EXISTS (",
    "WHERE FALSE AND NOT EXISTS (",
  );
}

/** The clock stays, without which no program records anything. */
const CLEAR =
  "TRUNCATE typegraph_edge_claims, typegraph_node_uniques, typegraph_edges, typegraph_nodes, typegraph_recorded_edges, typegraph_recorded_nodes";

async function waitsForLock(): Promise<boolean> {
  const { rows } = await live(pools).probe.query<{ waiters: number }>(
    `SELECT count(*)::int AS waiters FROM pg_stat_activity
     WHERE datname = current_database() AND wait_event_type = 'Lock'`,
  );
  return (rows[0]?.waiters ?? 0) > 0;
}

/** Whether `settled` resolves, or its session parks on a row lock first. */
async function settlesOrWaits(settled: Promise<unknown>): Promise<boolean> {
  const outcome = { done: false };
  void settled.then(() => {
    outcome.done = true;
  });
  const deadline = Date.now() + LOCK_WAIT_DEADLINE_MS;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 2));
    if (outcome.done) return true;
    if (await waitsForLock()) return false;
  }
  throw new Error("A session neither settled nor waited on a lock.");
}

async function exercise(schedule: Schedule): Promise<readonly Observation[]> {
  const { probe } = live(pools);
  held = undefined;
  await probe.query(CLEAR);
  await live(writes).nodes.Post.create({ title: "post" }, { id: POST.id });
  const createTag = () =>
    live(writes).nodes.Tag.create({ label: "tag" }, { id: TAG_ID });
  if (schedule.exists) await createTag();

  const trace: Observation[] = [];
  const program: HeldDelete = {
    rowStatements: 0,
    finish: createGate(),
    tombstoned: createGate(),
  };
  held = program;
  lastProgram = program;
  let created = schedule.exists;
  let deletion: Promise<"done" | "refused"> | undefined;
  let edgeState = "none";
  /** `edgeState` as of the edge write's last recorded step. */
  let recordedEdge = "none";
  let edgeCommitted: Promise<unknown> | undefined;
  const edgeInserted = createGate();
  const edgeCommit = createGate();
  /** Work parked on a row lock, with what to record once it is granted. */
  const parked: Readonly<{ settled: Promise<unknown>; record: () => void }>[] =
    [];

  /**
   * The rows as committed: the state every move leaves is observed outside.
   * The edge write's own state changes only at its own steps. The commit that
   * finishes the delete also releases an edge write waiting for it, and either
   * session's reply can reach this process first.
   */
  async function observe(action: string, more: object = {}): Promise<void> {
    const { rows } = await probe.query<{ node: string; interval: string }>(
      `SELECT CASE WHEN deleted_at IS NULL THEN 'live' ELSE 'dead' END AS node,
         (SELECT CASE WHEN deleted_at IS NULL THEN 'live' ELSE 'dead' END
          FROM typegraph_recorded_nodes AS history
          WHERE history.kind = 'Tag' AND recorded_to = 9007199254740991) AS interval
       FROM typegraph_nodes WHERE kind = 'Tag'`,
    );
    if (action === "EdgeInsert" || action === "EdgeCommit")
      recordedEdge = edgeState;
    trace.push({
      action,
      state: {
        node: rows[0]?.node ?? "absent",
        edge: recordedEdge,
        ...(mode.writes ? { interval: rows[0]?.interval ?? "none" } : {}),
        ...more,
      },
    });
  }
  async function finishParked(): Promise<void> {
    for (const { settled, record } of parked.splice(0)) {
      if (await settlesOrWaits(settled)) record();
      else parked.push({ settled, record });
      await flushRecords();
    }
  }
  const records: (() => Promise<void>)[] = [];
  async function flushRecords(): Promise<void> {
    for (const record of records.splice(0)) await record();
  }
  async function step(
    settled: Promise<unknown>,
    record: () => Promise<void>,
  ): Promise<void> {
    if (await settlesOrWaits(settled)) await record();
    else
      parked.push({
        settled,
        record: () => {
          records.push(record);
        },
      });
  }

  function deleteFinished(): boolean {
    return trace.some(({ action }) => action === "DeleteFinish");
  }

  async function run(move: Move): Promise<void> {
    switch (move) {
      case "create": {
        if (created) return;
        // A store with history waits for a delete that holds the graph's lock.
        if (mode.writes && deletion !== undefined && !deleteFinished()) return;
        created = true;
        await createTag();
        await observe("Create");
        break;
      }
      case "edgeInsert": {
        if (edgeState !== "none" || edgeCommitted !== undefined) return;
        edgeCommitted = live(writes)
          .transaction(async (tx) => {
            await tx.edges.tagged.create(POST, TAG, {});
            edgeState = "pending";
            edgeInserted.open();
            await edgeCommit.opened;
          })
          .then(
            () => {
              edgeState = "live";
            },
            (error: unknown) => {
              if (!(error instanceof EndpointNotFoundError)) throw error;
              edgeState = "refused";
              edgeInserted.open();
            },
          );
        await step(edgeInserted.opened, () => observe("EdgeInsert"));
        break;
      }
      case "edgeCommit": {
        if (edgeState !== "pending") return;
        edgeCommit.open();
        await edgeCommitted;
        await observe("EdgeCommit");
        break;
      }
      case "deleteStart": {
        if (deletion !== undefined) return;
        deletion = live(deletes)
          .nodes.Tag.bulkDelete([TAG_ID])
          .then(
            () => "done" as const,
            (error: unknown) => {
              if (!(error instanceof RestrictedDeleteError)) throw error;
              return "refused" as const;
            },
          );
        const settled = settlesOrWaits(program.tombstoned.opened);
        const granted = await settled;
        await observe("DeleteStart", { delete: "waiting" });
        const record = () =>
          observe("DeleteTombstone", { delete: "tombstoned" });
        if (granted) await record();
        else await step(program.tombstoned.opened, record);
        break;
      }
      case "deleteFinish": {
        if (
          deletion === undefined ||
          trace.every(({ action }) => action !== "DeleteTombstone") ||
          deleteFinished()
        )
          return;
        program.finish.open();
        await observe("DeleteFinish", { delete: await deletion });
        break;
      }
    }
    await finishParked();
  }

  // Each round lets a move that had nothing to act on earlier run now, so
  // every schedule ends with all three sessions settled. One round may not do:
  // PostgreSQL can still report a session as waiting just after its lock was
  // granted, and a finish of that delete then has nothing to act on yet.
  const closing: readonly Move[] = [
    "deleteStart",
    "edgeInsert",
    "edgeCommit",
    "deleteFinish",
    "edgeCommit",
  ];
  const settled = () =>
    deleteFinished() && (edgeState === "live" || edgeState === "refused");
  for (const move of schedule.moves) await run(move);
  while (!settled()) {
    await finishParked();
    for (const move of closing) await run(move);
  }
  await finishParked();
  await Promise.all([deletion, edgeCommitted]);
  return trace;
}

/**
 * The delete of a node that a provenance-style close tombstoned, edge kept, at
 * the very time the delete writes. Each pair of row statements is one run.
 */
async function deleteClosedNode(
  options: Readonly<{ connectedLive?: boolean }> = {},
): Promise<
  Readonly<{ trace: readonly Observation[]; outcome: "done" | "refused" }>
> {
  const { probe } = live(pools);
  held = undefined;
  await probe.query(CLEAR);
  await live(writes).nodes.Post.create({ title: "post" }, { id: POST.id });
  await live(writes).nodes.Tag.create({ label: "tag" }, { id: TAG_ID });
  await live(writes).edges.tagged.create(POST, TAG, {});
  const other = asNodeId<typeof Tag>("other");
  if (options.connectedLive === true) {
    await live(writes).nodes.Tag.create({ label: "other" }, { id: other });
    await live(writes).edges.tagged.create(
      POST,
      { kind: "Tag", id: other },
      {},
    );
  }
  const closedAt = new Date();
  await probe.query(
    "UPDATE typegraph_nodes SET deleted_at = $1 WHERE kind = 'Tag' AND id = $2",
    [closedAt.toISOString(), TAG_ID],
  );
  const program: HeldDelete = {
    rowStatements: 0,
    finish: createGate(),
    tombstoned: createGate(),
  };
  program.finish.open();
  held = program;
  vi.useFakeTimers({ toFake: ["Date"], now: closedAt });
  let outcome: "done" | "refused";
  try {
    outcome = await live(deletes)
      .nodes.Tag.bulkDelete(
        options.connectedLive === true ? [TAG_ID, other] : [TAG_ID],
      )
      .then(
        () => "done" as const,
        (error: unknown) => {
          if (!(error instanceof RestrictedDeleteError)) throw error;
          return "refused" as const;
        },
      );
  } finally {
    vi.useRealTimers();
    held = undefined;
  }
  const { rows } = await probe.query<{ node: string; edge: string }>(
    `SELECT CASE WHEN node.deleted_at = $1 THEN 'closed' ELSE 'other' END AS node,
            CASE WHEN edge.deleted_at IS NULL THEN 'live' ELSE 'dead' END AS edge
     FROM typegraph_nodes AS node, typegraph_edges AS edge
     WHERE node.id = $2 AND edge.to_id = $2`,
    [closedAt.toISOString(), TAG_ID],
  );
  const row = live(rows[0]);
  const run = (result: string): readonly Observation[] => [
    { action: "DeleteStart", state: { ...row, delete: "waiting" } },
    { action: "DeleteTombstone", state: { ...row, delete: "tombstoned" } },
    { action: "DeleteFinish", state: { ...row, delete: result } },
  ];
  // Whatever runs again, the program or a transaction, reads the node first.
  const reran = program.rowStatements > 2;
  return { trace: [...(reran ? run("new") : []), ...run(outcome)], outcome };
}

function verdictOf(trace: readonly Observation[]): ReturnType<typeof conform> {
  return conform({ root, modules, config, trace: [...trace] });
}

async function expectConforms(schedule: Schedule): Promise<string> {
  const trace = await exercise(schedule);
  const verdict = verdictOf(trace);
  if (verdict.status !== "conforms")
    throw new Error(JSON.stringify({ schedule, trace, verdict }));
  const { state } = live(trace.at(-1));
  return JSON.stringify([state?.["node"], state?.["edge"]]);
}

/** The edge is written and unsettled when the delete's first statement runs. */
const PENDING_EDGE: Schedule = {
  exists: true,
  moves: ["edgeInsert", "deleteStart"],
};

const NAMED: readonly Readonly<{
  name: string;
  schedule: Schedule;
  final: readonly [node: string, edge: string];
}>[] = [
  {
    name: "leaves a node created between its statements alone",
    schedule: {
      exists: false,
      moves: ["deleteStart", "create", "edgeInsert", "deleteFinish"],
    },
    final: ["live", "live"],
  },
  {
    name: "leaves that node alone when its edge committed in between",
    schedule: {
      exists: false,
      moves: ["deleteStart", "create", "edgeInsert", "edgeCommit"],
    },
    final: ["live", "live"],
  },
  {
    name: "waits for an unsettled edge and is refused",
    schedule: PENDING_EDGE,
    final: ["live", "live"],
  },
  {
    name: "makes an edge wait and refuses it",
    schedule: { exists: true, moves: ["deleteStart", "edgeInsert"] },
    final: ["dead", "refused"],
  },
];

/**
 * A schedule the code is known to get wrong, with the defect. Remove an entry
 * together with its fix.
 */
const KNOWN_NONCONFORMANCE: Readonly<Record<string, Schedule>> = {};

const MODES: readonly (readonly [name: string, mode: Mode])[] = [
  ["without history", { writes: false, deletes: false }],
  ["with history", { writes: true, deletes: true }],
  // The graph's lock keeps nobody out here, only the row's does.
  ["with history beside writers without it", { writes: false, deletes: true }],
];

const SERVER_MODES = process.env["POSTGRES_URL"] === undefined ? [] : MODES;

describe.runIf(process.env["POSTGRES_URL"] !== undefined).each(SERVER_MODES)(
  "NodeDelete conformance on server PostgreSQL %s",
  (_name, stores) => {
    beforeAll(async () => {
      mode = stores;
      const opened = {
        deletes: openPool(2),
        writes: openPool(4),
        probe: openPool(2),
      };
      opened.deletes.on("connect", (client) => {
        tapDelete(client);
      });
      await runServerSuiteSetup(
        "node-delete",
        Object.values(opened),
        async () => {
          await opened.probe.query(generatePostgresMigrationSQL());
          const graph = specGraph(
            `node_delete_spec_${stores.writes}_${stores.deletes}`,
          );
          [writes] = await createStoreWithSchema(
            graph,
            createPostgresBackend(drizzle(opened.writes)),
            { history: stores.writes },
          );
          [deletes] = await createStoreWithSchema(
            graph,
            createPostgresBackend(drizzle(opened.deletes)),
            { history: stores.deletes },
          );
          // The first recorded write starts the graph's clock.
          if (stores.deletes)
            await deletes.nodes.Post.create({ title: "first" });
          pools = opened;
        },
      );
    });

    afterAll(async () => {
      for (const pool of Object.values(pools ?? {})) await pool.end();
    });

    // The graph's lock of a store with history lets nobody in between.
    const named = NAMED.filter(
      ({ schedule }) => schedule.exists || !stores.writes,
    );
    it.each(named)("$name", async ({ schedule, final }) => {
      expect(await expectConforms(schedule)).toBe(JSON.stringify(final));
    });

    it.runIf(stores.writes)(
      "rejects the recording of a delete that was not recorded",
      async () => {
        dropsRecording = true;
        try {
          const trace = await exercise({
            exists: true,
            moves: ["deleteStart", "deleteFinish"],
          });
          expect(verdictOf(trace).status).toBe("mismatch");
        } finally {
          dropsRecording = false;
        }
      },
    );

    it.runIf(stores.deletes)("commits in its two statements", async () => {
      await exercise({ exists: true, moves: ["deleteStart", "deleteFinish"] });
      expect(live(lastProgram).rowStatements).toBe(2);
    });

    // A store with history excludes the edge write by the graph's lock as well.
    it.runIf(!stores.writes)(
      "rejects the recording of a delete whose row lock was removed",
      async () => {
        dropsRowLock = true;
        try {
          const trace = await exercise(PENDING_EDGE);
          expect(verdictOf(trace).status).toBe("mismatch");
        } finally {
          dropsRowLock = false;
        }
      },
    );

    it("does nothing to a node closed at the delete's own time with its edges kept", async () => {
      const { trace, outcome } = await deleteClosedNode();
      expect(outcome).toBe("done");
      expect(verdictOf(trace)).toMatchObject({ status: "conforms" });
    });

    it("still refuses for a live connected node named beside a closed one", async () => {
      const { outcome } = await deleteClosedNode({ connectedLive: true });
      expect(outcome).toBe("refused");
    });

    it("conforms for generated schedules", async () => {
      const finals = new Set<string>();
      await fc.assert(
        fc.asyncProperty(
          fc.record<Schedule>({
            exists: fc.boolean(),
            moves: fc.shuffledSubarray<Move>(
              [
                "create",
                "edgeInsert",
                "edgeCommit",
                "deleteStart",
                "deleteFinish",
              ],
              { minLength: 3 },
            ),
          }),
          async (schedule) => {
            finals.add(await expectConforms(schedule));
          },
        ),
        { numRuns: propertyRuns({ ci: 60, local: 40 }) },
      );
      // The delete wins, loses to the edge, and finds nothing to delete.
      expect(finals).toContain('["dead","refused"]');
      expect(finals).toContain('["live","live"]');
    }, 120_000);

    it("records every known gap as one", async () => {
      for (const schedule of Object.values(KNOWN_NONCONFORMANCE)) {
        expect(verdictOf(await exercise(schedule)).status).toBe("mismatch");
      }
    });
  },
);
