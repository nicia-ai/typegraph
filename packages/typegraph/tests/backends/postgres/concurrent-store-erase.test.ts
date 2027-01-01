/**
 * `store.erase()` beside other sessions on server PostgreSQL: whoever holds the
 * graph's write lock first decides what the other one sees, and a reader of
 * history that the erasure falls into does not answer from what is left.
 *
 * Each case holds one session open on a gate. Skipped automatically when
 * `POSTGRES_URL` is unset.
 */
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";

import {
  asNodeId,
  createStore,
  createStoreWithSchema,
  defineEdge,
  defineGraph,
  defineNode,
  EndpointNotFoundError,
  type GraphBackend,
  NodeNotFoundError,
  type Store,
} from "../../../src";
import { deriveBackend } from "../../../src/backend/derive-backend";
import { generatePostgresMigrationSQL } from "../../../src/backend/drizzle/ddl";
import { createPostgresBackend } from "../../../src/backend/postgres";
import { lockIdentityGraph } from "../../../src/identity/service-read";
import type { CompiledRowsSql } from "../../../src/query/sql-intent";
import { requireDefined } from "../../../src/utils/presence";
import { createGate, type Gate } from "../../concurrency-utils";
import { provisionPostgresTestDatabase } from "../../postgres-test-database";
import { runServerSuiteSetup } from "./server-suite-setup";

const TEST_DATABASE_URL = await provisionPostgresTestDatabase(import.meta.url);
const WAIT_DEADLINE_MS = 5000;

const Person = defineNode("Person", { schema: z.object({ name: z.string() }) });
const knows = defineEdge("knows", { schema: z.object({ note: z.string() }) });
const graph = defineGraph({
  id: "concurrent_store_erase",
  nodes: { Person: { type: Person, onDelete: "cascade" } },
  edges: { knows: { type: knows, from: [Person], to: [Person] } },
});
type EraseStore = Store<typeof graph>;
const identityGraph = defineGraph({
  id: "concurrent_store_erase_identity",
  nodes: { Person: { type: Person } },
  edges: {},
  identity: { sameIdAcrossKinds: "ignore" },
});

const person = (id: string) =>
  ({ kind: "Person", id: asNodeId<typeof Person>(id) }) as const;
const SUBJECT = person("subject");
const OTHER = person("other");

describe.runIf(process.env["POSTGRES_URL"] !== undefined)(
  "store.erase() beside other PostgreSQL sessions",
  () => {
    let pool: Pool;
    let backend: GraphBackend;
    let store: EraseStore;

    beforeAll(async () => {
      const opened = new Pool({ connectionString: TEST_DATABASE_URL, max: 6 });
      await runServerSuiteSetup(
        "concurrent-store-erase",
        [opened],
        async () => {
          await opened.query(generatePostgresMigrationSQL());
          backend = createPostgresBackend(drizzle(opened));
          pool = opened;
        },
      );
    });
    afterAll(() => pool.end());

    beforeEach(async () => {
      [store] = await createStoreWithSchema(graph, backend, { history: true });
      await store.clear();
      [store] = await createStoreWithSchema(graph, backend, { history: true });
      await store.nodes.Person.create({ name: "first" }, { id: SUBJECT.id });
      await store.nodes.Person.create({ name: "other" }, { id: OTHER.id });
    });

    async function untilWaiting(): Promise<void> {
      const deadline = performance.now() + WAIT_DEADLINE_MS;
      while (performance.now() < deadline) {
        const { rows } = await pool.query<{ waiting: number }>(
          `SELECT count(*)::int AS waiting FROM pg_stat_activity
           WHERE datname = current_database() AND wait_event_type = 'Lock'`,
        );
        if (requireDefined(rows[0]).waiting > 0) return;
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      throw new Error("No session waited on a lock.");
    }

    /** A backend whose transactions stop before they commit. */
    function stoppingBackend(reached: Gate, commit: Gate): GraphBackend {
      return deriveBackend(backend, {
        transaction: (run, options) =>
          backend.transaction(async (transaction) => {
            const result = await run(transaction);
            reached.open();
            await commit.opened;
            return result;
          }, options),
      });
    }
    function stoppingBeforeCommit(reached: Gate, commit: Gate): EraseStore {
      return createStore(graph, stoppingBackend(reached, commit), {
        history: true,
      });
    }

    function createIdentityStore() {
      return createStoreWithSchema(identityGraph, backend, { history: true });
    }
    async function openIdentityStore() {
      const [earlier] = await createIdentityStore();
      await earlier.clear();
      const [opened] = await createIdentityStore();
      for (const { id } of [SUBJECT, OTHER])
        await opened.nodes.Person.create({ name: "first" }, { id });
      return opened;
    }
    async function identityRowsOfSubject(): Promise<number> {
      const { rows } = await pool.query<{ held: number }>(
        `SELECT (SELECT count(*) FROM typegraph_identity_assertions WHERE $1 IN (a_id, b_id))::int
              + (SELECT count(*) FROM typegraph_recorded_identity_assertions WHERE $1 IN (a_id, b_id))::int
              + (SELECT count(*) FROM typegraph_identity_closure WHERE $1 IN (member_id, class_id))::int
              + (SELECT count(*) FROM typegraph_identity_transitions WHERE $1 IN (class_id, prior_class_id))::int AS held`,
        [SUBJECT.id],
      );
      return requireDefined(rows[0]).held;
    }

    async function recordedRowsOfSubject(): Promise<number> {
      const { rows } = await pool.query<{ held: number }>(
        `SELECT (SELECT count(*) FROM typegraph_recorded_nodes WHERE id = $1)::int
              + (SELECT count(*) FROM typegraph_recorded_edges WHERE from_id = $1 OR to_id = $1)::int
              + (SELECT count(*) FROM typegraph_edges WHERE from_id = $1 OR to_id = $1)::int AS held`,
        [SUBJECT.id],
      );
      return requireDefined(rows[0]).held;
    }

    it("a write that waited for the erasure finds no subject, and others go on", async () => {
      const reached = createGate();
      const commit = createGate();
      const erasing = stoppingBeforeCommit(reached, commit).erase([SUBJECT]);
      await reached.opened;

      const waiting = Promise.allSettled([
        store.nodes.Person.update(SUBJECT.id, { name: "late" }),
        store.edges.knows.create(OTHER, SUBJECT, { note: "late" }),
        store.nodes.Person.update(OTHER.id, { name: "after" }),
      ]);
      await untilWaiting();
      commit.open();
      await erasing;

      const [update, link, unrelated] = await waiting;
      expect(update).toMatchObject({
        status: "rejected",
        reason: expect.any(NodeNotFoundError) as unknown,
      });
      expect(link).toMatchObject({
        status: "rejected",
        reason: expect.any(EndpointNotFoundError) as unknown,
      });
      expect(unrelated.status).toBe("fulfilled");
      expect(await recordedRowsOfSubject()).toBe(0);
    });

    it.each(["history", "no history"] as const)(
      "an erasure that waited for a writer with %s removes what it wrote",
      async (kind) => {
        const worked = createGate();
        const commit = createGate();
        const writer = kind === "history" ? store : createStore(graph, backend);
        const writing = writer.transaction(async (tx) => {
          await tx.nodes.Person.update(SUBJECT.id, { name: "second" });
          await tx.edges.knows.create(SUBJECT, OTHER, { note: "new" });
          worked.open();
          await commit.opened;
        });
        await worked.opened;

        const erasing = store.erase([SUBJECT]);
        await untilWaiting();
        commit.open();
        await writing;

        const report = await erasing;
        expect(report.removed).toMatchObject({ nodes: 1, edges: 1 });
        expect(await recordedRowsOfSubject()).toBe(0);
      },
    );

    it("an erasure that waited for the writer that created its subject finds it", async () => {
      const late = person("late");
      const worked = createGate();
      const commit = createGate();
      const writing = store.transaction(async (tx) => {
        await tx.nodes.Person.create({ name: "late" }, { id: late.id });
        worked.open();
        await commit.opened;
      });
      await worked.opened;

      const erasing = store.erase([late]);
      await untilWaiting();
      commit.open();
      await writing;

      const report = await erasing;
      expect(report.subjects.found).toBe(1);
      expect(await store.nodes.Person.getById(late.id)).toBeUndefined();
    });

    it("a lineage read that an erasure falls into is unbounded", async () => {
      const anchor = requireDefined(await store.lineageRevisionNow());
      await store.nodes.Person.update(SUBJECT.id, { name: "second" });
      await store.nodes.Person.update(OTHER.id, { name: "after" });
      expect(await store.changesSince(anchor)).toMatchObject({ kind: "keys" });

      let statement = 0;
      const reader = createStore(
        graph,
        deriveBackend(backend, {
          execute: async <T>(query: CompiledRowsSql) => {
            const rows = await backend.execute<T>(query);
            statement += 1;
            // After the clock and the floor were read, before the keys are.
            if (statement === 1) await store.erase([SUBJECT]);
            return rows;
          },
        }),
        { history: true },
      );
      expect(await reader.changesSince(anchor)).toEqual({ kind: "unbounded" });
      expect(statement).toBeGreaterThan(1);
    });

    describe("and an identity writer", () => {
      it.each(["history", "no history"] as const)(
        "an erasure that waited for an assertion of a writer with %s removes it",
        async (kind) => {
          const recording = await openIdentityStore();
          const writer =
            kind === "history" ? recording : (
              createStore(identityGraph, backend)
            );
          const worked = createGate();
          const commit = createGate();
          const writing = writer.transaction(async (tx) => {
            await tx.identity.assertSame(SUBJECT, OTHER);
            worked.open();
            await commit.opened;
          });
          await worked.opened;

          const erasing = recording.erase([SUBJECT]);
          await untilWaiting();
          commit.open();
          await writing;

          const { removed } = await erasing;
          expect(removed.identityAssertions).toBe(1);
          expect(await identityRowsOfSubject()).toBe(0);
          expect(await recording.identity.membersOf(OTHER)).toHaveLength(1);
        },
      );

      it("an erasure of history only waits for the identity lock before it reads", async () => {
        const recording = await openIdentityStore();
        await recording.nodes.Person.hardDelete(SUBJECT.id);
        const locked = createGate();
        const release = createGate();
        const holding = backend.transaction(async (transaction) => {
          await lockIdentityGraph(transaction, identityGraph.id);
          locked.open();
          await release.opened;
        });
        await locked.opened;

        const erasing = recording.erase([SUBJECT]);
        try {
          await untilWaiting();
        } finally {
          release.open();
          await holding;
          await erasing;
        }
      });

      it.each(["history", "no history"] as const)(
        "an assertion of a writer with %s that waited for the erasure finds no subject",
        async (kind) => {
          const recording = await openIdentityStore();
          const writer =
            kind === "history" ? recording : (
              createStore(identityGraph, backend)
            );
          const reached = createGate();
          const commit = createGate();
          const erasing = createStore(
            identityGraph,
            stoppingBackend(reached, commit),
            { history: true },
          ).erase([SUBJECT]);
          await reached.opened;

          const asserting = Promise.allSettled([
            writer.identity.assertSame(SUBJECT, OTHER),
          ]);
          await untilWaiting();
          commit.open();
          await erasing;

          const [assertion] = await asserting;
          expect(assertion.status).toBe("rejected");
          expect(await identityRowsOfSubject()).toBe(0);
        },
      );
    });
  },
);
