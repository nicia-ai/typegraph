import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { createStore, defineGraph, defineNode, type Node } from "../../../src";
import { deriveBackend } from "../../../src/backend/derive-backend";
import type { NodeAccessor } from "../../../src/query/builder/types";
import { createSqlSchema } from "../../../src/query/compiler/schema";
import { sql } from "../../../src/query/sql-fragment";
import {
  asCompiledRowsSql,
  asCompiledStatementSql,
} from "../../../src/query/sql-intent";
import { requireDefined } from "../../../src/utils/presence";
import { createGate } from "../../concurrency-utils";
import {
  decorateTransactions,
  observeState,
  refusalCode,
  settle,
  unitGraph,
} from "./set-update-unit";
import type { InspectableStore, IntegrationTestContext } from "./test-context";

const SET_UPDATE_VERBS = ["updateWhere", "compareAndSet"] as const;

const RaceDocument = defineNode("RaceDocument", {
  schema: z.object({ status: z.string(), title: z.string() }),
});

const raceGraph = defineGraph({
  id: "set_update_concurrency",
  nodes: { RaceDocument: { type: RaceDocument } },
  edges: {},
});

type RaceStore = InspectableStore<typeof raceGraph>;

type RacePredicate = (
  document: NodeAccessor<typeof RaceDocument>,
) => ReturnType<NodeAccessor<typeof RaceDocument>["status"]["eq"]>;

type CountRow = Readonly<{ count: string | number }>;

/**
 * The selectors a concurrent writer's committed change falsifies on the one
 * candidate row: a declared property and the stored version.
 */
const RACE_CASES: readonly Readonly<{
  name: string;
  where: RacePredicate;
}>[] = [
  {
    name: "a property predicate",
    where: (document) => document.status.eq("draft"),
  },
  {
    name: "a $meta.version predicate",
    where: (document) => document.$meta.version.eq(1),
  },
];

/**
 * What a waiting set update's text in `pg_stat_activity` contains. The text
 * is cut at `track_activity_query_size` (1 kB by default), and the set update
 * opens with its key CTE, which embeds the whole candidate query, so the
 * `UPDATE` keyword can fall past the cut; the CTE's name cannot.
 */
const SET_UPDATE_TEXT = "%tg_set_keys%";

/**
 * Runs `operation` on one session while another session holds `patch` on the
 * row uncommitted, and releases that writer only once the operation's UPDATE
 * is observed waiting for the row lock. The operation's snapshot therefore
 * predates the writer's commit and its write lands after it.
 */
async function raceAgainstUncommittedUpdate<Result>(
  context: IntegrationTestContext,
  store: RaceStore,
  documentId: Node<typeof RaceDocument>["id"],
  patch: Readonly<{ status?: string; title?: string }>,
  operation: () => Promise<Result>,
): Promise<Result> {
  const reached = createGate();
  const release = createGate();
  const writing = store.transaction(async (tx) => {
    await tx.nodes.RaceDocument.update(documentId, patch);
    reached.open();
    await release.opened;
  });
  await reached.opened;
  const operating = operation();
  try {
    await vi.waitFor(
      async () => {
        const rows = await context.getBackend().execute<CountRow>(
          asCompiledRowsSql(sql`
            SELECT count(*) AS count FROM pg_stat_activity
            WHERE datname = current_database()
              AND wait_event_type = 'Lock'
              AND query LIKE ${SET_UPDATE_TEXT}
          `),
        );
        expect(Number(requireDefined(rows[0]).count)).toBe(1);
      },
      { timeout: 5000 },
    );
  } finally {
    release.open();
  }
  await writing;
  return operating;
}

/**
 * Where the replacing writer makes the set update wait. `"table"`: a SHARE
 * table lock, which an UPDATE needs a conflicting lock against before it
 * takes its snapshot but a plain read does not — so the update waits after
 * any earlier read statement and writes from a snapshot that sees the
 * replacement. `"row"`: the deleted row's own lock, which an UPDATE meets only
 * while writing — so its snapshot predates the replacement.
 */
type ReplacementHold = "table" | "row";

const REPLACEMENT_HOLD_WAIT_EVENTS: Readonly<Record<ReplacementHold, string>> =
  { table: "relation", row: "transactionid" };

/**
 * Runs `operation` while another session holds, uncommitted, a hard delete of
 * `documentId` and a new row created under the same id — at version 1, as the
 * original — and releases that writer only once the operation's UPDATE is
 * observed waiting on `hold`.
 */
async function raceAgainstUncommittedReplacement<Result>(
  context: IntegrationTestContext,
  store: RaceStore,
  documentId: Node<typeof RaceDocument>["id"],
  hold: ReplacementHold,
  operation: () => Promise<Result>,
): Promise<Result> {
  const backend = context.getBackend();
  const nodesTable = createSqlSchema(backend.tableNames).nodesTable;
  const reached = createGate();
  const release = createGate();
  const replacing = backend.transaction(async (tx) => {
    const execute = requireDefined(tx.executeStatement);
    await execute(
      asCompiledStatementSql(sql`
        DELETE FROM ${nodesTable}
        WHERE graph_id = ${store.graphId} AND kind = 'RaceDocument' AND id = ${documentId}
      `),
    );
    const now = new Date().toISOString();
    await execute(
      asCompiledStatementSql(sql`
        INSERT INTO ${nodesTable}
          (graph_id, kind, id, props, version, created_at, updated_at)
        VALUES (
          ${store.graphId}, 'RaceDocument', ${documentId},
          ${JSON.stringify({ status: "published", title: "replacement" })},
          1, ${now}, ${now}
        )
      `),
    );
    if (hold === "table") {
      await execute(
        asCompiledStatementSql(sql`LOCK TABLE ${nodesTable} IN SHARE MODE`),
      );
    }
    reached.open();
    await release.opened;
  });
  await reached.opened;
  const operating = operation();
  try {
    await vi.waitFor(
      async () => {
        const rows = await backend.execute<CountRow>(
          asCompiledRowsSql(sql`
            SELECT count(*) AS count FROM pg_stat_activity
            WHERE datname = current_database()
              AND wait_event_type = 'Lock'
              AND wait_event = ${REPLACEMENT_HOLD_WAIT_EVENTS[hold]}
              AND query LIKE ${SET_UPDATE_TEXT}
          `),
        );
        expect(Number(requireDefined(rows[0]).count)).toBe(1);
      },
      { timeout: 5000 },
    );
  } finally {
    release.open();
  }
  await replacing;
  return operating;
}

export function registerSetUpdateConcurrencyTests(
  context: IntegrationTestContext,
): void {
  describe("set updates against a concurrent writer on another PostgreSQL session", () => {
    it.runIf(context.serverLaneConcurrency).each(RACE_CASES)(
      "updateWhere() does not write a row whose committed change falsified $name after its snapshot",
      async ({ where }) => {
        const store = await context.createStore(raceGraph);
        const document = await store.nodes.RaceDocument.create({
          status: "draft",
          title: "original",
        });
        // The writer moves the row to version 2 / published; the update
        // selected it at version 1 / draft.
        const { affectedCount } = await raceAgainstUncommittedUpdate(
          context,
          store,
          document.id,
          { status: "published" },
          () =>
            store.nodes.RaceDocument.updateWhere({
              patch: { title: "stale patch" },
              where,
            }),
        );
        const stored = requireDefined(
          await store.nodes.RaceDocument.getById(document.id),
        );

        expect({
          affectedCount,
          title: stored.title,
          status: stored.status,
          version: stored.meta.version,
        }).toEqual({
          affectedCount: 0,
          title: "original",
          status: "published",
          version: 2,
        });
      },
    );

    it
      .runIf(context.serverLaneConcurrency)
      .each<ReplacementHold>(["table", "row"])(
      "updateWhere() does not write a row deleted and re-created under its id at the same version (writer holds the %s)",
      async (hold) => {
        const store = await context.createStore(raceGraph);
        const document = await store.nodes.RaceDocument.create({
          status: "draft",
          title: "original",
        });
        // The replacement reuses the id AND the version (1), and fails the
        // selector: only the identity of the row the selector read can tell
        // it apart from the original.
        const { affectedCount } = await raceAgainstUncommittedReplacement(
          context,
          store,
          document.id,
          hold,
          () =>
            store.nodes.RaceDocument.updateWhere({
              patch: { title: "stale patch" },
              where: (candidate) => candidate.status.eq("draft"),
            }),
        );
        const stored = requireDefined(
          await store.nodes.RaceDocument.getById(document.id),
        );

        expect({
          affectedCount,
          title: stored.title,
          status: stored.status,
          version: stored.meta.version,
        }).toEqual({
          affectedCount: 0,
          title: "replacement",
          status: "published",
          version: 1,
        });
      },
    );

    it.runIf(context.serverLaneConcurrency)(
      "compareAndSet() still applies when a concurrent change leaves its expected values true",
      async () => {
        const store = await context.createStore(raceGraph);
        const document = await store.nodes.RaceDocument.create({
          status: "draft",
          title: "original",
        });
        const applied = await raceAgainstUncommittedUpdate(
          context,
          store,
          document.id,
          { title: "retitled" },
          () =>
            store.nodes.RaceDocument.compareAndSet(document.id, {
              expected: { status: "draft" },
              patch: { status: "published" },
            }),
        );
        const stored = requireDefined(
          await store.nodes.RaceDocument.getById(document.id),
        );

        expect({
          applied,
          title: stored.title,
          status: stored.status,
          version: stored.meta.version,
        }).toEqual({
          applied: true,
          title: "retitled",
          status: "published",
          version: 3,
        });
      },
    );
  });

  // The set update's rollback unit against a second, independent session.
  // Server PostgreSQL only: every in-process lane serializes its writers, so
  // the interleavings below cannot happen there (`set-update-unit.ts` injects
  // them on every lane instead).
  describe("a set update's rollback unit against another session", () => {
    it.runIf(context.serverLaneConcurrency).for(SET_UPDATE_VERBS)(
      "%s: a key another session takes between the claim purge and the re-claim rolls the whole update back",
      async (verb) => {
        const store = await context.createStore(unitGraph);
        const moved = await store.nodes.UnitAccount.create(
          { email: "old@unit.example", plan: "free", bio: "giraffe" },
          { id: "moved" },
        );
        const purged = createGate();
        const release = createGate();
        const paused = createStore(
          unitGraph,
          decorateTransactions(store.backend, (target) => {
            const hardDelete = requireDefined(
              target.hardDeleteUniquesByNodeIds,
            );
            return deriveBackend(target, {
              hardDeleteUniquesByNodeIds: async (params) => {
                await hardDelete(params);
                purged.open();
                await release.opened;
              },
            });
          }),
        );

        const updating = paused.transactionWithReceipt(async (tx) =>
          settle(
            verb === "updateWhere" ?
              tx.nodes.UnitAccount.updateWhere({
                patch: { email: "taken@unit.example", plan: "team" },
                where: (candidate) => candidate.id.eq(moved.id),
              })
            : tx.nodes.UnitAccount.compareAndSet(moved.id, {
                expected: { email: "old@unit.example" },
                patch: { email: "taken@unit.example", plan: "team" },
              }),
          ),
        );
        await purged.opened;
        // The other session takes the key and commits while the update sits
        // between its purge and its re-claim.
        let holder: Readonly<{ id: string }>;
        try {
          holder = await store.nodes.UnitAccount.create(
            { email: "taken@unit.example", plan: "free", bio: "otter" },
            { id: "holder" },
          );
        } finally {
          release.open();
        }
        const outcome = await updating;

        expect({
          refusal: refusalCode(outcome.result),
          receiptTotal: outcome.receipt.writes.total,
          state: await observeState(
            store,
            ["old@unit.example", "taken@unit.example"],
            [],
          ),
          duplicate: refusalCode(
            await settle(
              store.nodes.UnitAccount.create({
                email: "taken@unit.example",
                plan: "free",
                bio: "duplicate",
              }),
            ),
          ),
        }).toEqual({
          refusal: "UniquenessError:UNIQUENESS_VIOLATION",
          receiptTotal: 0,
          state: {
            rows: [
              [holder.id, "taken@unit.example", "free", 1],
              [moved.id, "old@unit.example", "free", 1],
            ],
            claims: {
              "old@unit.example": moved.id,
              "taken@unit.example": holder.id,
            },
            hits: {},
          },
          duplicate: "UniquenessError:UNIQUENESS_VIOLATION",
        });
      },
    );

    it.runIf(context.serverLaneConcurrency).for(SET_UPDATE_VERBS)(
      "control: %s: another session's move of the same node leaves the claim describing the stored value",
      async (verb) => {
        const store = await context.createStore(unitGraph);
        const account = await store.nodes.UnitAccount.create(
          { email: "first@unit.example", plan: "free", bio: "giraffe" },
          { id: "account" },
        );
        const reached = createGate();
        const release = createGate();
        // The other session moves the node, holds the move uncommitted, and
        // commits it once the set update's statement is waiting for the row.
        const moving = store.transaction(async (tx) => {
          await tx.nodes.UnitAccount.update(account.id, {
            email: "sibling@unit.example",
          });
          reached.open();
          await release.opened;
        });
        await reached.opened;
        const updating = store.transaction(async (tx) =>
          settle(
            verb === "updateWhere" ?
              tx.nodes.UnitAccount.updateWhere({
                patch: { plan: "team" },
                where: (candidate) => candidate.email.eq("first@unit.example"),
              })
            : tx.nodes.UnitAccount.compareAndSet(account.id, {
                expected: { plan: "free" },
                patch: { plan: "team" },
              }),
          ),
        );
        try {
          await vi.waitFor(
            async () => {
              const rows = await context.getBackend().execute<CountRow>(
                asCompiledRowsSql(sql`
                  SELECT count(*) AS count FROM pg_stat_activity
                  WHERE datname = current_database()
                    AND wait_event_type = 'Lock'
                    AND query LIKE ${SET_UPDATE_TEXT}
                `),
              );
              expect(Number(requireDefined(rows[0]).count)).toBe(1);
            },
            { timeout: 5000 },
          );
        } finally {
          release.open();
        }
        await moving;
        const refusal = refusalCode(await updating);

        expect({
          refusal,
          state: await observeState(
            store,
            ["first@unit.example", "sibling@unit.example"],
            [],
          ),
          duplicate: refusalCode(
            await settle(
              store.nodes.UnitAccount.create({
                email: "sibling@unit.example",
                plan: "free",
                bio: "duplicate",
              }),
            ),
          ),
        }).toEqual({
          refusal: "resolved",
          state: {
            // updateWhere selected the row by the value the move replaced, so
            // its stale write is skipped; compareAndSet's expectation still
            // holds on the moved row, so it applies on top of the move.
            rows: [
              [
                account.id,
                "sibling@unit.example",
                verb === "updateWhere" ? "free" : "team",
                verb === "updateWhere" ? 2 : 3,
              ],
            ],
            claims: {
              "first@unit.example": undefined,
              "sibling@unit.example": account.id,
            },
            hits: {},
          },
          duplicate: "UniquenessError:UNIQUENESS_VIOLATION",
        });
      },
    );
  });
}
