/**
 * `redactStoreOperation()` beside an attempt with the same key on server
 * PostgreSQL. Both decide under the graph's write lock, so there is no
 * interleaving of their statements to model: the one that waits must read what
 * the other one committed. Each case holds one session open on a gate.
 *
 * Skipped automatically when `POSTGRES_URL` is unset.
 */
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";

import {
  createStore,
  createStoreWithSchema,
  defineGraph,
  defineNode,
  type GraphBackend,
  type Store,
} from "../../../src";
import { deriveBackend } from "../../../src/backend/derive-backend";
import { generatePostgresMigrationSQL } from "../../../src/backend/drizzle/ddl";
import { createPostgresBackend } from "../../../src/backend/postgres";
import {
  captureStoreOperationTarget,
  operateStore,
  redactStoreOperation,
  type StoreOperationApply,
  type StoreOperationRequest,
  unwrap,
} from "../../../src/graph-merge";
import { requireDefined } from "../../../src/utils/presence";
import { createGate } from "../../concurrency-utils";
import { provisionPostgresTestDatabase } from "../../postgres-test-database";
import { runServerSuiteSetup } from "./server-suite-setup";

const TEST_DATABASE_URL = await provisionPostgresTestDatabase(import.meta.url);
const WAIT_DEADLINE_MS = 5000;

const Person = defineNode("Person", { schema: z.object({ name: z.string() }) });
const graph = defineGraph({
  id: "concurrent_redaction",
  nodes: { Person: { type: Person } },
  edges: {},
});

describe.runIf(process.env["POSTGRES_URL"] !== undefined)(
  "redactStoreOperation() beside another PostgreSQL session",
  () => {
    let pool: Pool;
    let backend: GraphBackend;
    let store: Store<typeof graph>;
    let request: StoreOperationRequest;
    let calls: number;

    beforeAll(async () => {
      const opened = new Pool({ connectionString: TEST_DATABASE_URL, max: 6 });
      await runServerSuiteSetup(
        "concurrent-store-operation-redaction",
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
      request = {
        target: await captureStoreOperationTarget(store),
        idempotencyKey: "key",
        metadata: {},
        mutation: { name: "Ann" },
      };
      calls = 0;
    });

    const apply: StoreOperationApply<typeof graph> = async (tx) => {
      calls += 1;
      await tx.nodes.Person.create({ name: "Ann" });
      return {};
    };
    const redact = (from: Store<typeof graph>) =>
      redactStoreOperation(from, {
        target: request.target,
        idempotencyKey: request.idempotencyKey,
      });

    /**
     * Runs `first` up to its commit, starts `second`, and lets `first` commit
     * once `second` waits on a lock.
     */
    async function overlap<A, B>(
      first: (from: Store<typeof graph>) => Promise<A>,
      second: (from: Store<typeof graph>) => Promise<B>,
    ): Promise<readonly [A, B]> {
      const reached = createGate();
      const commit = createGate();
      const stopping = createStore(
        graph,
        deriveBackend(backend, {
          transaction: (run, options) =>
            backend.transaction(async (transaction) => {
              const result = await run(transaction);
              reached.open();
              await commit.opened;
              return result;
            }, options),
        }),
        { history: true },
      );
      const held = first(stopping);
      await reached.opened;
      const waiting = second(store);
      try {
        await Promise.race([untilWaiting(), waiting]);
      } finally {
        commit.open();
      }
      return Promise.all([held, waiting]);
    }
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

    async function evidence(): Promise<readonly unknown[]> {
      const { rows } = await pool.query<{ evidence: string }>(
        "SELECT evidence FROM typegraph_store_operations WHERE graph_id = $1",
        [graph.id],
      );
      return rows.map((row) => JSON.parse(row.evidence) as unknown);
    }
    const REDACTED = { formatVersion: 3, redacted: true };

    it("redacts what an attempt in flight commits", async () => {
      const [applied, redacted] = await overlap(
        (from) => operateStore(from, request, apply),
        redact,
      );

      expect(unwrap(applied).outcome).toBe("applied");
      expect(unwrap(redacted)).toEqual({ outcome: "redacted" });
      expect(await evidence()).toEqual([REDACTED]);
      expect(await operateStore(store, request, apply)).toMatchObject({
        error: { name: "DurableOperationRedactedError" },
      });
      expect(calls).toBe(1);
      expect(await store.nodes.Person.count()).toBe(1);
    });

    it("refuses a retry that started while the redaction was in flight", async () => {
      unwrap(await operateStore(store, request, apply));

      const [redacted, retried] = await overlap(redact, (from) =>
        operateStore(from, request, apply),
      );

      expect(unwrap(redacted)).toEqual({ outcome: "redacted" });
      expect(retried).toMatchObject({
        success: false,
        error: { name: "DurableOperationRedactedError" },
      });
      expect(await evidence()).toEqual([REDACTED]);
      expect(calls).toBe(1);
    });
  },
);
