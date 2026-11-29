/**
 * Consequences of a node update's held planning read (`lockNodeRow` with
 * `"update"`, PostgreSQL `FOR NO KEY UPDATE`), each run on every lane.
 *
 * A LOCKED READ THAT MISSES IS READ AGAIN. Under READ COMMITTED a locking read
 * that waits on a row another transaction deletes returns no row when that
 * transaction commits, even if the same transaction created the id again: the
 * new row is outside the waiting statement's snapshot. Before the lock the
 * plain read saw one of the two rows. The lock owner (`lockNodeRows`) reads a
 * missed id once more on a fresh statement before reporting it absent.
 *
 * - SAME SESSION, every lane: the first held read of the row, once armed,
 *   drops it from what it returns, the schedule above leaves the caller. A
 *   lane whose writers serialize takes no held read (the read is the plain
 *   `getNode`), so nothing is dropped there and the case is a control.
 * - TWO CONNECTIONS, server lanes: another session hard deletes and recreates
 *   the row inside a transaction it holds open; the update starts inside a
 *   transaction (the portable path, which holds its planning read), parks on
 *   the deleted row's lock, and the holder commits only once that wait is
 *   observed. Run as an autocommit update of this unconstrained kind it took
 *   the atomic program, held no read, and passed with the re-read reverted.
 *
 * A CALLER-ID ATOMIC CREATE LOCKS THE ROW BEFORE ITS CLAIM. A resurrecting
 * `upsertById` holds the tombstone row (its planning read) and then takes its
 * unique claim; an atomic `bulkCreate` of the same id and key took the claim
 * first and then waited on the tombstone in its `ON CONFLICT DO UPDATE`, and
 * PostgreSQL aborted one of the two. The atomic create now locks every
 * caller-supplied id's row in its first claim statement, before the claim, in
 * the order every other writer takes them (row, then claim).
 *
 * REVERT CHECK: with `lockNodeRows` returning its first read as is, every
 * same-session case on the PGlite lane fails, with `NodeNotFoundError`
 * (`update`, both `upsertById` cases, `bulkUpsertById`) or the
 * tombstone-disappeared `DatabaseOperationError` (`create`), and the row
 * keeps what it held. The twice-missed case is a control. The PGlite
 * statement order of the atomic create is pinned in
 * `tests/atomic-create-row-lock-order-pglite.test.ts`.
 */
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import {
  createStoreWithSchema,
  defineGraph,
  defineNode,
  type GraphBackend,
} from "../../../src";
import {
  resolveWriteFencePlan,
  serializesWriters,
} from "../../../src/backend/capabilities/write-fence";
import { deriveBackend } from "../../../src/backend/derive-backend";
import {
  rowPropsToObject,
  type TransactionBackend,
} from "../../../src/backend/types";
import { sql } from "../../../src/query/sql-fragment";
import { asCompiledRowsSql } from "../../../src/query/sql-intent";
import { requireDefined } from "../../../src/utils/presence";
import { createGate } from "../../concurrency-utils";
import { type IntegrationTestContext } from "./test-context";

const HrBadge = defineNode("HrBadge", {
  schema: z.object({ name: z.string(), code: z.string() }),
});

const HrNote = defineNode("HrNote", {
  schema: z.object({ name: z.string() }),
});

function buildGraph(id: string) {
  return defineGraph({
    id,
    nodes: {
      HrBadge: {
        type: HrBadge,
        unique: [
          {
            name: "HrBadge_code",
            fields: ["code"],
            scope: "kind",
            collation: "binary",
          },
        ],
      },
      HrNote: { type: HrNote },
    },
    edges: {},
  });
}

let graphIdCounter = 0;
function nextGraphId(): string {
  graphIdCounter += 1;
  return `held_read_consequences_${graphIdCounter}`;
}

const ROW_ID = "row";

/** `"written"`, or the error's name. */
async function outcome(write: () => Promise<unknown>): Promise<string> {
  try {
    await write();
    return "written";
  } catch (error) {
    return error instanceof Error ? error.name : String(error);
  }
}

/** Whether an update's planning read on `backend` is a held (locking) read. */
function holdsPlanningRead(backend: GraphBackend): boolean {
  return !serializesWriters(resolveWriteFencePlan(backend));
}

/**
 * A backend whose next held read (`lockNodes` with `"update"`) inside a write
 * transaction that names the row, once armed, returns without it: what a
 * READ COMMITTED locking read returns when it waited on a row the holder
 * deleted and recreated.
 */
function droppingFirstHeldRead(backend: GraphBackend) {
  const state = { armed: false, dropped: 0 };
  function overlaid<B extends GraphBackend | TransactionBackend>(target: B) {
    return deriveBackend(target, {
      // Forwards every read it does not drop unchanged, so it restates what
      // the target declares (`nodeUpdatePrecondition`).
      capabilities: target.capabilities,
      lockNodes: async (
        ...args: Parameters<GraphBackend["lockNodes"]>
      ): ReturnType<GraphBackend["lockNodes"]> => {
        const rows = await target.lockNodes(...args);
        const ids = args[2];
        const lock = args[3];
        if (!state.armed || lock !== "update" || !ids.includes(ROW_ID)) {
          return rows;
        }
        state.armed = false;
        state.dropped += 1;
        return rows.filter((row) => row.id !== ROW_ID);
      },
    } as never);
  }
  return {
    backend: deriveBackend(backend, {
      transaction: (fn, options) =>
        backend.transaction((tx) => fn(overlaid(tx)), options),
    }),
    arm: () => {
      state.armed = true;
    },
    dropped: () => state.dropped,
  };
}

/**
 * A backend whose next held read of the row inside a write transaction, once
 * armed, returns and then waits for `resume` before the caller acts on it:
 * the writer holds the row and has taken nothing after it.
 */
function pausingAfterHeldRead(backend: GraphBackend) {
  const state = { armed: false };
  const paused = createGate();
  const resume = createGate();
  function overlaid<B extends GraphBackend | TransactionBackend>(target: B) {
    return deriveBackend(target, {
      capabilities: target.capabilities,
      lockNodes: async (
        ...args: Parameters<GraphBackend["lockNodes"]>
      ): ReturnType<GraphBackend["lockNodes"]> => {
        const rows = await target.lockNodes(...args);
        const ids = args[2];
        const lock = args[3];
        if (state.armed && lock === "update" && ids.includes(ROW_ID)) {
          state.armed = false;
          paused.open();
          await resume.opened;
        }
        return rows;
      },
    } as never);
  }
  return {
    backend: deriveBackend(backend, {
      transaction: (fn, options) =>
        backend.transaction((tx) => fn(overlaid(tx)), options),
    }),
    arm: () => {
      state.armed = true;
    },
    paused,
    resume,
  };
}

type CountRow = Readonly<{ count: string | number }>;

/** Waits until exactly one session of this database waits on a lock. */
async function oneSessionWaitsOnALock(
  context: IntegrationTestContext,
): Promise<void> {
  await vi.waitFor(
    async () => {
      const rows = await context.getBackend().execute<CountRow>(
        asCompiledRowsSql(sql`
          SELECT count(*) AS count FROM pg_stat_activity
          WHERE datname = current_database()
            AND wait_event_type = 'Lock'
        `),
      );
      expect(Number(requireDefined(rows[0]).count)).toBe(1);
    },
    { timeout: 5000 },
  );
}

/** The stored row's props and whether it is live, or `undefined`. */
async function storedRow(
  backend: GraphBackend,
  graphId: string,
  kind: string,
): Promise<Readonly<{ props: unknown; live: boolean }> | undefined> {
  const row = await backend.getNode(graphId, kind, ROW_ID);
  if (row === undefined) return undefined;
  return {
    props: rowPropsToObject(row.props),
    live: row.deleted_at === undefined,
  };
}

type HrGraph = ReturnType<typeof buildGraph>;
type HrStore = Awaited<ReturnType<typeof createStoreWithSchema<HrGraph>>>[0];

type SameSessionCase = Readonly<{
  name: string;
  kind: "HrBadge" | "HrNote";
  /** The row the case finds: live, or tombstoned. */
  seed: "live" | "tombstone";
  run: (store: HrStore) => Promise<unknown>;
  /** The props the row holds after the case, live. */
  props: Readonly<Record<string, string>>;
}>;

const SAME_SESSION_CASES: readonly SameSessionCase[] = [
  {
    name: "update",
    kind: "HrNote",
    seed: "live",
    run: (store) =>
      store.nodes.HrNote.update(ROW_ID as never, { name: "patched" }),
    props: { name: "patched" },
  },
  {
    name: "upsertById of a live row",
    kind: "HrNote",
    seed: "live",
    run: (store) => store.nodes.HrNote.upsertById(ROW_ID, { name: "patched" }),
    props: { name: "patched" },
  },
  {
    name: "bulkUpsertById of a live row",
    kind: "HrNote",
    seed: "live",
    run: (store) =>
      store.nodes.HrNote.bulkUpsertById([
        { id: ROW_ID, props: { name: "patched" } },
      ]),
    props: { name: "patched" },
  },
  {
    name: "upsertById resurrecting a tombstone of a kind with a unique constraint",
    kind: "HrBadge",
    seed: "tombstone",
    run: (store) =>
      store.nodes.HrBadge.upsertById(ROW_ID, {
        name: "patched",
        code: "code-1",
      }),
    props: { name: "patched", code: "code-1" },
  },
  {
    name: "create landing on a tombstone of a kind with a unique constraint",
    kind: "HrBadge",
    seed: "tombstone",
    run: (store) =>
      store.nodes.HrBadge.create(
        { name: "patched", code: "code-1" },
        { id: ROW_ID },
      ),
    props: { name: "patched", code: "code-1" },
  },
];

async function seedRow(
  store: HrStore,
  kind: SameSessionCase["kind"],
  seed: SameSessionCase["seed"],
): Promise<void> {
  if (kind === "HrNote") {
    await store.nodes.HrNote.create({ name: "row" }, { id: ROW_ID });
    if (seed === "tombstone") await store.nodes.HrNote.delete(ROW_ID as never);
    return;
  }
  await store.nodes.HrBadge.create(
    { name: "row", code: "code-1" },
    { id: ROW_ID },
  );
  if (seed === "tombstone") await store.nodes.HrBadge.delete(ROW_ID as never);
}

export function registerHeldReadConsequencesIntegrationTests(
  context: IntegrationTestContext,
): void {
  describe("a held planning read that misses is read again", () => {
    for (const entry of SAME_SESSION_CASES) {
      it(`${entry.name} whose first held read misses the row finds it on the second (same session, injected)`, async () => {
        const graphId = nextGraphId();
        const dropping = droppingFirstHeldRead(context.getBackend());
        const [store] = await createStoreWithSchema(
          buildGraph(graphId),
          dropping.backend,
        );
        await seedRow(store, entry.kind, entry.seed);

        dropping.arm();
        const result = await outcome(() => entry.run(store));

        expect({
          dropped: dropping.dropped(),
          outcome: result,
          row: await storedRow(context.getBackend(), graphId, entry.kind),
        }).toEqual({
          // Where writers serialize the planning read is the plain read: no
          // held read is taken, so none is dropped (a control).
          dropped: holdsPlanningRead(context.getBackend()) ? 1 : 0,
          outcome: "written",
          row: { props: entry.props, live: true },
        });
        expect(await store.verifyConstraintFences()).toEqual([]);
      });
    }

    it("an update whose held read misses twice reports the row missing (control)", async () => {
      const graphId = nextGraphId();
      const dropping = droppingFirstHeldRead(context.getBackend());
      const [store] = await createStoreWithSchema(
        buildGraph(graphId),
        dropping.backend,
      );
      await store.nodes.HrNote.create({ name: "row" }, { id: ROW_ID });
      await store.nodes.HrNote.hardDelete(ROW_ID as never);

      expect(
        await outcome(() =>
          store.nodes.HrNote.update(ROW_ID as never, { name: "patched" }),
        ),
      ).toBe("NodeNotFoundError");
    });

    it.runIf(context.serverLaneConcurrency)(
      "an update waiting on a row another session hard deletes and recreates patches the recreated row (two connections)",
      async () => {
        const graphId = nextGraphId();
        const [store] = await createStoreWithSchema(
          buildGraph(graphId),
          context.getBackend(),
        );
        await store.nodes.HrNote.create({ name: "row" }, { id: ROW_ID });

        const reached = createGate();
        const release = createGate();
        const holding = outcome(() =>
          store.transaction(async (tx) => {
            await tx.nodes.HrNote.hardDelete(ROW_ID as never);
            await tx.nodes.HrNote.create({ name: "recreated" }, { id: ROW_ID });
            reached.open();
            await release.opened;
          }),
        );
        await reached.opened;
        // Inside a transaction, so the update takes the portable path and
        // its held planning read: an autocommit update of a kind with no
        // claim, identity or capture takes the atomic program, which reads
        // nothing it holds.
        const contending = outcome(() =>
          store.transaction((tx) =>
            tx.nodes.HrNote.update(ROW_ID as never, { name: "patched" }),
          ),
        );
        try {
          await oneSessionWaitsOnALock(context);
        } finally {
          release.open();
        }

        expect({
          holder: await holding,
          contender: await contending,
          row: await storedRow(context.getBackend(), graphId, "HrNote"),
        }).toEqual({
          holder: "written",
          contender: "written",
          row: { props: { name: "patched" }, live: true },
        });
      },
    );
  });

  describe("an atomic create of a caller-supplied id locks its row before its claim", () => {
    it.runIf(context.serverLaneConcurrency)(
      "bulkCreate of a tombstoned id and key against a resurrecting upsertById holding the tombstone does not deadlock (two connections)",
      async () => {
        const graphId = nextGraphId();
        const [store] = await createStoreWithSchema(
          buildGraph(graphId),
          context.getBackend(),
        );
        await seedRow(store, "HrBadge", "tombstone");

        const pausing = pausingAfterHeldRead(context.getBackend());
        const [peerStore] = await createStoreWithSchema(
          buildGraph(graphId),
          pausing.backend,
        );
        pausing.arm();
        const holding = outcome(() =>
          peerStore.nodes.HrBadge.upsertById(ROW_ID, {
            name: "resurrected",
            code: "code-1",
          }),
        );
        await pausing.paused.opened;
        const contending = outcome(() =>
          store.nodes.HrBadge.bulkCreate([
            { id: ROW_ID, props: { name: "created", code: "code-1" } },
          ]),
        );
        try {
          await oneSessionWaitsOnALock(context);
        } finally {
          pausing.resume.open();
        }

        expect({
          holder: await holding,
          contender: await contending,
          row: await storedRow(context.getBackend(), graphId, "HrBadge"),
        }).toEqual({
          holder: "written",
          // The create waited on the row before its claim, so it finds the
          // id live and is refused as a create of an existing node.
          contender: "ValidationError",
          row: {
            props: { name: "resurrected", code: "code-1" },
            live: true,
          },
        });
        expect(await store.verifyConstraintFences()).toEqual([]);
      },
    );
  });
}
