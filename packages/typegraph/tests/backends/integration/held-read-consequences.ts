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
import { computeUniqueKey } from "../../../src/constraints";
import { createSqlSchema } from "../../../src/query/compiler/schema";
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

/** A range whose bounds must not cross: a cross-field refinement. */
const HrRange = defineNode("HrRange", {
  schema: z
    .object({
      name: z.string(),
      code: z.string(),
      min: z.number(),
      max: z.number().optional(),
    })
    .refine((range) => range.max === undefined || range.min <= range.max, {
      message: "min must not exceed max",
    }),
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
      HrRange: {
        type: HrRange,
        unique: [
          {
            name: "HrRange_code",
            fields: ["code"],
            scope: "kind",
            collation: "binary",
          },
        ],
      },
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

const FRESH_ID = "fresh";
const FRESH_CODE = "code-fresh";

/**
 * A backend whose next in-transaction read of the row, once armed — the
 * partition read a mixed `bulkUpsertById` decides its creates and updates
 * from — returns and then runs `intervene` before the batch acts on it.
 */
function interveningAfterRead(
  backend: GraphBackend,
  intervene: (target: GraphBackend | TransactionBackend) => Promise<void>,
) {
  const state = { armed: false };
  async function afterRead(
    target: GraphBackend | TransactionBackend,
    ids: readonly string[],
  ): Promise<void> {
    if (!state.armed || !ids.includes(ROW_ID)) return;
    state.armed = false;
    await intervene(target);
  }
  function overlaid<B extends GraphBackend | TransactionBackend>(target: B) {
    const getNodes = target.getNodes;
    return deriveBackend(target, {
      capabilities: target.capabilities,
      getNode: async (graphId: string, kind: string, id: string) => {
        const row = await target.getNode(graphId, kind, id);
        await afterRead(target, [id]);
        return row;
      },
      ...(getNodes === undefined ?
        {}
      : {
          getNodes: async (graphId: string, kind: string, ids: string[]) => {
            const rows = await getNodes(graphId, kind, ids);
            await afterRead(target, ids);
            return rows;
          },
        }),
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
    fired: () => !state.armed,
  };
}

/** Every claim row of `code`, live or released. */
async function claimRowsOf(
  backend: GraphBackend,
  graphId: string,
  code: string,
): Promise<readonly Readonly<{ node_id: string; live: boolean }>[]> {
  const schema = createSqlSchema(backend.tableNames);
  const rows = await backend.execute<{
    node_id: string;
    deleted_at: string | null;
  }>(
    asCompiledRowsSql(sql`
      SELECT node_id, deleted_at FROM ${sql.identifier(schema.tables.uniques)}
      WHERE graph_id = ${graphId}
        AND constraint_name = ${"HrRange_code"}
        AND key = ${computeUniqueKey({ code }, ["code"], "binary")}
    `),
  );
  return rows.map((row) => ({
    node_id: row.node_id,
    live: row.deleted_at === null,
  }));
}

/**
 * A mixed `bulkUpsertById` inside `store.transaction()` that catches its own
 * failure and commits: creates `fresh` and patches the row's `min` to 5.
 */
async function caughtMixedUpsert(
  store: HrStore,
  code: string,
): Promise<Readonly<{ caught: string; committed: string }>> {
  let caught = "written";
  const committed = await outcome(() =>
    store.transaction(async (tx) => {
      caught = await outcome(() =>
        tx.nodes.HrRange.bulkUpsertById([
          { id: FRESH_ID, props: { name: "fresh", code, min: 0 } },
          { id: ROW_ID, props: { name: "row", code: "code-1", min: 5 } },
        ]),
      );
    }),
  );
  return { caught, committed };
}

/** What a mixed batch left: the fresh row, its claim rows, and the row. */
async function mixedUpsertState(
  backend: GraphBackend,
  graphId: string,
  freshCode: string,
) {
  const fresh = await backend.getNode(graphId, "HrRange", FRESH_ID);
  const row = requireDefined(await backend.getNode(graphId, "HrRange", ROW_ID));
  return {
    fresh: fresh === undefined ? undefined : rowPropsToObject(fresh.props),
    freshClaims: await claimRowsOf(backend, graphId, freshCode),
    row: rowPropsToObject(row.props),
  };
}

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

  for (const { attempts, catchesConflict, expectedBatch } of [
    {
      attempts: 1,
      catchesConflict: false,
      expectedBatch: "TransactionConflictError",
    },
    { attempts: 2, catchesConflict: false, expectedBatch: "written" },
    {
      attempts: 1,
      catchesConflict: true,
      expectedBatch: "TransactionDoomedError",
    },
  ]) {
    it.runIf(context.serverLaneConcurrency)(
      `an ordered batch keeps its lock order when a lower id is recreated (three connections, ${attempts} attempt(s)${catchesConflict ? ", caught" : ""})`,
      async () => {
        const graphId = nextGraphId();
        const graph = buildGraph(graphId);
        const [writer, replacement, follower] = await Promise.all([
          context.createSerializedBackend(),
          context.createSerializedBackend(),
          context.createSerializedBackend(),
        ]);
        const lower = "a";
        const higher = "z";
        const replacementHeld = createGate();
        const commitReplacement = createGate();
        const firstReadMiss = createGate();
        const allowRetry = createGate();
        const lowerHeld = createGate();
        const state = {
          armed: false,
          writerAttempts: 0,
          followerCommitted: false,
        };
        type PidRow = Readonly<{ pid: number | string }>;
        type Count = Readonly<{ blocked: boolean }>;
        async function readPid(backend: GraphBackend): Promise<number> {
          const rows = await backend.execute<PidRow>(
            asCompiledRowsSql(sql`
              SELECT pg_backend_pid() AS pid
            `),
          );
          return Number(requireDefined(rows[0]).pid);
        }
        async function blockedBy(
          waiter: number,
          holder: number,
        ): Promise<boolean> {
          const rows = await context.getBackend().execute<Count>(
            asCompiledRowsSql(sql`
              SELECT ${holder} = ANY(pg_blocking_pids(${waiter})) AS blocked
            `),
          );
          return requireDefined(rows[0]).blocked;
        }
        try {
          const [writerPid, replacementPid, followerPid] = await Promise.all([
            readPid(writer.backend),
            readPid(replacement.backend),
            readPid(follower.backend),
          ]);
          expect(new Set([writerPid, replacementPid, followerPid]).size).toBe(
            3,
          );
          const [replacementStore] = await createStoreWithSchema(
            graph,
            replacement.backend,
          );
          const [followerStore] = await createStoreWithSchema(
            graph,
            follower.backend,
          );
          const observed = deriveBackend(writer.backend, {
            transaction: (fn, options) =>
              writer.backend.transaction(
                (tx) =>
                  fn(
                    deriveBackend(tx, {
                      capabilities: tx.capabilities,
                      lockNodes: async (
                        ...args: Parameters<GraphBackend["lockNodes"]>
                      ) => {
                        const rows = await tx.lockNodes(...args);
                        if (
                          state.armed &&
                          args[3] === "update" &&
                          args[2].includes(lower) &&
                          !rows.some((row) => row.id === lower)
                        ) {
                          state.armed = false;
                          firstReadMiss.open();
                          await allowRetry.opened;
                        }
                        return rows;
                      },
                    } as never),
                  ),
                options,
              ),
          });
          const [writerStore] = await createStoreWithSchema(graph, observed);
          await replacementStore.nodes.HrBadge.create(
            { name: "initial lower", code: "initial-lower" },
            { id: lower },
          );
          await replacementStore.nodes.HrBadge.create(
            { name: "initial higher", code: "initial-higher" },
            { id: higher },
          );
          const replacing = outcome(() =>
            replacementStore.transaction(async (tx) => {
              await tx.nodes.HrBadge.hardDelete(lower as never);
              await tx.nodes.HrBadge.create(
                { name: "replacement", code: "replacement" },
                { id: lower },
              );
              replacementHeld.open();
              await commitReplacement.opened;
            }),
          );
          let primaryRefusal: unknown;
          let siblingResult: unknown;
          let writing: Promise<string> | undefined;
          let following: Promise<string> | undefined;
          try {
            await Promise.race([
              replacementHeld.opened,
              replacing.then((status) => {
                throw new Error(`Replacer ended: ${status}`);
              }),
            ]);
            state.armed = true;
            writing = outcome(() =>
              writerStore.transaction(
                async (tx) => {
                  state.writerAttempts += 1;
                  const result = tx.nodes.HrBadge.bulkUpsertById([
                    {
                      id: lower,
                      props: { name: "batch lower", code: "batch-lower" },
                    },
                    {
                      id: higher,
                      props: { name: "batch higher", code: "batch-higher" },
                    },
                  ]);
                  if (!catchesConflict) return result;
                  return result.catch(async (error: unknown) => {
                    primaryRefusal = error;
                    siblingResult = await tx.nodes.HrBadge.getById(
                      higher as never,
                    ).catch((error_: unknown) => error_);
                  });
                },
                { retry: { attempts } },
              ),
            );
            await vi.waitFor(
              async () => {
                expect(await blockedBy(writerPid, replacementPid)).toBe(true);
              },
              { timeout: 5000 },
            );
            commitReplacement.open();
            expect(await replacing).toBe("written");
            await Promise.race([
              firstReadMiss.opened,
              writing.then((status) => {
                throw new Error(
                  `Batch ended before the locked miss: ${status}`,
                );
              }),
            ]);
            following = outcome(() =>
              followerStore.transaction(async (tx) => {
                await tx.nodes.HrBadge.update(lower as never, {
                  name: "follower lower",
                  code: "follower-lower",
                });
                lowerHeld.open();
                await tx.nodes.HrBadge.update(higher as never, {
                  name: "follower higher",
                  code: "follower-higher",
                });
              }),
            ).then((result) => {
              state.followerCommitted = result === "written";
              return result;
            });
            await Promise.race([
              lowerHeld.opened,
              following.then((status) => {
                throw new Error(`Follower ended: ${status}`);
              }),
            ]);
            await vi.waitFor(
              async () => {
                expect(
                  state.followerCommitted ||
                    (await blockedBy(followerPid, writerPid)),
                ).toBe(true);
              },
              { timeout: 5000 },
            );
            allowRetry.open();
            const [batch, other] = await Promise.all([writing, following]);
            const [finalLower, finalHigher] = await Promise.all([
              writer.backend.getNode(graphId, "HrBadge", lower),
              writer.backend.getNode(graphId, "HrBadge", higher),
            ]);
            const finalProps = [finalLower, finalHigher].map((row) =>
              rowPropsToObject(requireDefined(row).props),
            );
            // PostgreSQL always keeps the winner's pair intact, regardless of
            // which blocked writer it aborted under the inverted lock order.
            expect(finalProps).toEqual(
              batch === "written" ?
                [
                  { name: "batch lower", code: "batch-lower" },
                  { name: "batch higher", code: "batch-higher" },
                ]
              : [
                  { name: "follower lower", code: "follower-lower" },
                  { name: "follower higher", code: "follower-higher" },
                ],
            );
            expect(await followerStore.verifyConstraintFences()).toEqual([]);
            expect({ batch, follower: other }).toEqual({
              batch: expectedBatch,
              follower: "written",
            });
            expect(state.writerAttempts).toBe(attempts);
            expect({ primaryRefusal, siblingResult }).toMatchObject(
              catchesConflict ?
                {
                  primaryRefusal: { name: "TransactionConflictError" },
                  siblingResult: {
                    name: "TransactionDoomedError",
                    cause: primaryRefusal,
                  },
                }
              : { primaryRefusal: undefined, siblingResult: undefined },
            );
          } finally {
            commitReplacement.open();
            allowRetry.open();
            await Promise.all([replacing, writing, following]);
          }
        } finally {
          await Promise.all([
            writer.close(),
            replacement.close(),
            follower.close(),
          ]);
        }
      },
    );
  }

  it.runIf(context.serverLaneConcurrency)(
    "portable bulk replacement preserves a lower ID that is genuinely absent for creation",
    async () => {
      const graphId = nextGraphId();
      const base = context.getBackend();
      const [store] = await createStoreWithSchema(buildGraph(graphId), base, {
        revisionTracking: true,
      });
      await store.nodes.HrBadge.create(
        { name: "higher", code: "higher" },
        { id: "z" },
      );

      await expect(
        store.nodes.HrBadge.bulkReplaceById([
          { id: "a", props: { name: "created", code: "created" } },
          { id: "z", props: { name: "replaced", code: "replaced" } },
        ]),
      ).resolves.toMatchObject([
        { id: "a", name: "created", code: "created" },
        { id: "z", name: "replaced", code: "replaced" },
      ]);
      expect(await store.verifyConstraintFences()).toEqual([]);
    },
  );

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

  // A MIXED bulkUpsertById HOLDS ITS UPDATE ROWS BEFORE IT WRITES. The batch
  // decides which ids to create and which to update from a read that holds
  // nothing; another write can then narrow an update target (`max` 10 → 3)
  // before the batch writes. The portable create batch holds the update
  // half's rows after its fences and before its first claim, and validates
  // the update half against them (`holdCreateBatchRows`), so the patch
  // setting `min` to 5 is refused before any write and a caller that catches
  // it inside `store.transaction()` commits neither half. Holding the rows
  // first also takes them before the fresh rows' claims, the order an
  // ordinary update takes them in, so the two no longer deadlock.
  //
  // REVERT CHECK: with the hold removed, the injected and two-connection
  // refusal cases commit the fresh row and its claim, and the lock-order case
  // ends in a PostgreSQL deadlock (40P01) for one of the two writers.
  describe("a mixed bulkUpsertById holds its update rows before it writes either half", () => {
    it("a mixed bulkUpsertById whose update target was narrowed after its partition read is refused before any write, and a caught refusal commits neither half (same session, injected)", async (testContext) => {
      // Where writers serialize, the write transaction holds the writer slot
      // from its partition read on, so no other write reaches the window this
      // case injects into.
      if (!holdsPlanningRead(context.getBackend())) testContext.skip();
      const graphId = nextGraphId();
      const intervening = interveningAfterRead(
        context.getBackend(),
        async (target) => {
          await target.updateNode({
            graphId,
            kind: "HrRange",
            id: ROW_ID,
            props: { name: "row", code: "code-1", min: 1, max: 3 },
            incrementVersion: true,
          });
        },
      );
      const [store] = await createStoreWithSchema(
        buildGraph(graphId),
        intervening.backend,
      );
      await store.nodes.HrRange.create(
        { name: "row", code: "code-1", min: 1, max: 10 },
        { id: ROW_ID },
      );

      intervening.arm();
      const { caught, committed } = await caughtMixedUpsert(store, FRESH_CODE);

      // `interveningAfterRead` decorates read members (and here writes `max: 3`
      // inside that decorated read). Under CONTRACT.md Terms + G2 the refusal
      // after a decorated member dooms the transaction and rolls back both
      // halves and the decorated read's side-write.
      expect(intervening.fired()).toBe(true);
      expect({
        caught,
        committed,
        ...(await mixedUpsertState(context.getBackend(), graphId, FRESH_CODE)),
      }).toEqual({
        caught: "ValidationError",
        committed: "TransactionDoomedError",
        fresh: undefined,
        freshClaims: [],
        row: { name: "row", code: "code-1", min: 1, max: 10 },
      });
      expect(await store.verifyConstraintFences()).toEqual([]);
    });

    // The one refusal of the update half that can still follow the create
    // half's write: a key another writer claims between the preflight and the
    // update's own claim. Here the same session moves another node onto the
    // key the update takes once the fresh row is written. The batch's error
    // reaches the callback, which catches it; the transaction then refuses to
    // commit (`runRefusingCommitOnFailure`) and rolls back, so neither half
    // survives. REVERT CHECK: without the refusal the transaction commits the
    // fresh row and its claim.
    it("a mixed bulkUpsertById whose update half is refused after its create half wrote refuses the caller's commit (same session, injected)", async () => {
      const graphId = nextGraphId();
      const state = { armed: false };
      const base = context.getBackend();
      async function afterRead(
        target: GraphBackend | TransactionBackend,
        ids: readonly string[],
      ): Promise<void> {
        if (!state.armed || !ids.includes(ROW_ID)) return;
        if ((await target.getNode(graphId, "HrRange", FRESH_ID)) === undefined)
          return;
        state.armed = false;
        await target.updateNode({
          graphId,
          kind: "HrRange",
          id: "other",
          props: { name: "other", code: "code-3", min: 0 },
          incrementVersion: true,
        });
        await target.insertUnique({
          graphId,
          nodeKind: "HrRange",
          constraintName: "HrRange_code",
          key: computeUniqueKey({ code: "code-3" }, ["code"], "binary"),
          concreteKind: "HrRange",
          nodeId: "other",
        });
      }
      const intervening = deriveBackend(base, {
        transaction: (fn, options) =>
          base.transaction((tx) => {
            const getNodes = tx.getNodes;
            return fn(
              deriveBackend(tx, {
                capabilities: tx.capabilities,
                getNode: async (graph: string, kind: string, id: string) => {
                  const row = await tx.getNode(graph, kind, id);
                  await afterRead(tx, [id]);
                  return row;
                },
                lockNodes: async (
                  ...args: Parameters<GraphBackend["lockNodes"]>
                ): ReturnType<GraphBackend["lockNodes"]> => {
                  const rows = await tx.lockNodes(...args);
                  await afterRead(tx, args[2]);
                  return rows;
                },
                ...(getNodes === undefined ?
                  {}
                : {
                    getNodes: async (
                      graph: string,
                      kind: string,
                      ids: string[],
                    ) => {
                      const rows = await getNodes(graph, kind, ids);
                      await afterRead(tx, ids);
                      return rows;
                    },
                  }),
              } as never),
            );
          }, options),
      });
      const [store] = await createStoreWithSchema(
        buildGraph(graphId),
        intervening,
      );
      await store.nodes.HrRange.create(
        { name: "row", code: "code-1", min: 1 },
        { id: ROW_ID },
      );
      await store.nodes.HrRange.create(
        { name: "other", code: "code-2", min: 0 },
        { id: "other" },
      );

      state.armed = true;
      let caught = "written";
      let nextCall = "written";
      const committed = await outcome(() =>
        store.transaction(async (tx) => {
          caught = await outcome(() =>
            tx.nodes.HrRange.bulkUpsertById([
              {
                id: FRESH_ID,
                props: { name: "fresh", code: FRESH_CODE, min: 0 },
              },
              { id: ROW_ID, props: { name: "row", code: "code-3", min: 1 } },
            ]),
          );
          nextCall = await outcome(() =>
            tx.nodes.HrRange.getById(ROW_ID as never),
          );
        }),
      );

      expect(state.armed).toBe(false);
      expect({
        caught,
        nextCall,
        committed,
        ...(await mixedUpsertState(base, graphId, FRESH_CODE)),
      }).toEqual({
        caught: "UniquenessError",
        nextCall: "TransactionDoomedError",
        committed: "TransactionDoomedError",
        fresh: undefined,
        freshClaims: [],
        row: { name: "row", code: "code-1", min: 1 },
      });
      expect(await store.verifyConstraintFences()).toEqual([]);
    });

    it.runIf(context.serverLaneConcurrency)(
      "a mixed bulkUpsertById whose update target another session narrowed after its partition read is refused before any write, and a caught refusal commits neither half (two connections)",
      async () => {
        const graphId = nextGraphId();
        const [peerStore] = await createStoreWithSchema(
          buildGraph(graphId),
          context.getBackend(),
        );
        const intervening = interveningAfterRead(
          context.getBackend(),
          async () => {
            // Another connection, autocommit: the batch holds nothing yet.
            await peerStore.nodes.HrRange.update(ROW_ID as never, { max: 3 });
          },
        );
        const [store] = await createStoreWithSchema(
          buildGraph(graphId),
          intervening.backend,
        );
        await store.nodes.HrRange.create(
          { name: "row", code: "code-1", min: 1, max: 10 },
          { id: ROW_ID },
        );

        intervening.arm();
        const { caught, committed } = await caughtMixedUpsert(
          store,
          FRESH_CODE,
        );

        // `interveningAfterRead` decorates read members, which fail closed as
        // effect-bearing under CONTRACT.md Terms + G2; the refusal therefore
        // dooms our transaction while the peer's separate connection commits.
        expect(intervening.fired()).toBe(true);
        expect({
          caught,
          committed,
          ...(await mixedUpsertState(
            context.getBackend(),
            graphId,
            FRESH_CODE,
          )),
        }).toEqual({
          caught: "ValidationError",
          committed: "TransactionDoomedError",
          fresh: undefined,
          freshClaims: [],
          row: { name: "row", code: "code-1", min: 1, max: 3 },
        });
        expect(await store.verifyConstraintFences()).toEqual([]);
      },
    );

    it.runIf(context.serverLaneConcurrency)(
      "a mixed bulkUpsertById against an update holding one of its rows while it takes the fresh row's key does not deadlock (two connections)",
      async () => {
        const graphId = nextGraphId();
        const [store] = await createStoreWithSchema(
          buildGraph(graphId),
          context.getBackend(),
        );
        await store.nodes.HrRange.create(
          { name: "row", code: "code-1", min: 1 },
          { id: ROW_ID },
        );
        const pausing = pausingAfterHeldRead(context.getBackend());
        const [peerStore] = await createStoreWithSchema(
          buildGraph(graphId),
          pausing.backend,
        );

        pausing.arm();
        // Inside a transaction, so the update takes the portable path and
        // holds its planning read while it then claims the new key.
        const holding = outcome(() =>
          peerStore.transaction((tx) =>
            tx.nodes.HrRange.update(ROW_ID as never, { code: FRESH_CODE }),
          ),
        );
        await pausing.paused.opened;
        // The caller owns the transaction so an automatic retry cannot hide a
        // lock cycle before the eventual uniqueness verdict.
        const contending = outcome(() =>
          store.transaction((tx) =>
            tx.nodes.HrRange.bulkUpsertById([
              {
                id: FRESH_ID,
                props: { name: "fresh", code: FRESH_CODE, min: 0 },
              },
              {
                id: ROW_ID,
                props: { name: "renamed", code: "code-1", min: 1 },
              },
            ]),
          ),
        );
        try {
          await vi.waitFor(
            async () => {
              const blocked = await context
                .getBackend()
                .execute<{ query: string }>(
                  asCompiledRowsSql(sql`
                    SELECT query FROM pg_stat_activity
                    WHERE datname = current_database() AND wait_event_type = 'Lock'
                  `),
                );
              expect(blocked).toHaveLength(1);
              expect(requireDefined(blocked[0]).query).toMatch(
                /FOR NO KEY UPDATE/iu,
              );
            },
            { timeout: 5000 },
          );
        } finally {
          pausing.resume.open();
        }

        expect({
          holder: await holding,
          contender: await contending,
          ...(await mixedUpsertState(
            context.getBackend(),
            graphId,
            FRESH_CODE,
          )),
        }).toEqual({
          holder: "written",
          // The batch waited on the row before any claim, so it finds the
          // fresh row's key taken by the row and is refused before writing.
          contender: "UniquenessError",
          fresh: undefined,
          freshClaims: [{ node_id: ROW_ID, live: true }],
          row: { name: "row", code: FRESH_CODE, min: 1 },
        });
        expect(await store.verifyConstraintFences()).toEqual([]);
      },
    );
  });

  // A bulk get-or-create that writes several legs: a failure of a later leg,
  // here injected into its row write after the first leg wrote, refuses the
  // caller's commit (`runRefusingCommitOnFailure`), so a caught failure inside
  // `store.transaction()` commits none of the batch. REVERT CHECK: without
  // the refusal the transaction commits the first leg's write.
  describe("a bulk get-or-create refuses the caller's commit when a leg fails after another wrote", () => {
    it("a caught failure of the second leg commits neither leg (same session, injected)", async () => {
      const graphId = nextGraphId();
      const base = context.getBackend();
      const state = { armed: false, updates: 0 };
      const failing = deriveBackend(base, {
        transaction: (fn, options) =>
          base.transaction(
            (tx) =>
              fn(
                deriveBackend(tx, {
                  capabilities: tx.capabilities,
                  updateNode: async (
                    ...args: Parameters<GraphBackend["updateNode"]>
                  ): ReturnType<GraphBackend["updateNode"]> => {
                    if (state.armed) {
                      state.updates += 1;
                      if (state.updates === 2) {
                        state.armed = false;
                        throw new Error("injected leg failure");
                      }
                    }
                    return tx.updateNode(...args);
                  },
                } as never),
              ),
            options,
          ),
      });
      const [store] = await createStoreWithSchema(buildGraph(graphId), failing);
      await store.nodes.HrBadge.create(
        { name: "first", code: "code-1" },
        { id: "first" },
      );
      await store.nodes.HrBadge.create(
        { name: "second", code: "code-2" },
        { id: "second" },
      );

      state.armed = true;
      let caught = "written";
      const committed = await outcome(() =>
        store.transaction(async (tx) => {
          caught = await outcome(() =>
            tx.nodes.HrBadge.bulkGetOrCreateByConstraint(
              "HrBadge_code",
              [
                { props: { name: "first renamed", code: "code-1" } },
                { props: { name: "second renamed", code: "code-2" } },
              ],
              { ifExists: "update" },
            ),
          );
        }),
      );

      const names = await Promise.all(
        ["first", "second"].map(async (id) => {
          const row = await base.getNode(graphId, "HrBadge", id);
          return row === undefined ? undefined : rowPropsToObject(row.props);
        }),
      );
      expect({ updates: state.updates, caught, committed, names }).toEqual({
        updates: 2,
        caught: "Error",
        committed: "TransactionDoomedError",
        names: [
          { name: "first", code: "code-1" },
          { name: "second", code: "code-2" },
        ],
      });
    });
  });
}
