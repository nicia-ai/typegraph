import type { Logger } from "drizzle-orm/logger";
import { drizzle as drizzleNodePostgres } from "drizzle-orm/node-postgres";
import { drizzle as drizzlePostgresJs } from "drizzle-orm/postgres-js";
import { Client, Pool } from "pg";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import {
  createAdapterStoreWithSchema,
  createStore,
  defineGraph,
  defineNode,
} from "../../../src";
import { generatePostgresMigrationSQL } from "../../../src/backend/drizzle/ddl";
import type {
  AnyPgDatabase,
  AnyPgTransaction,
} from "../../../src/backend/drizzle/execution";
import {
  createPostgresBackend,
  createPostgresTransactionBackend,
} from "../../../src/backend/postgres";
import { requireDefined } from "../../../src/utils/presence";
import { provisionPostgresTestDatabase } from "../../postgres-test-database";

const databaseUrl = await provisionPostgresTestDatabase(import.meta.url);
const pool = new Pool({ connectionString: databaseUrl, max: 1 });
const client = new Client({ connectionString: databaseUrl });
const postgresJs = postgres(databaseUrl, { max: 1 });
const Marker = defineNode("Marker", {
  schema: z.object({ value: z.string() }),
});

const unwitnessed = {
  code: "CONFIGURATION_ERROR",
  details: { code: "UNWITNESSED_POSTGRES_TRANSACTION" },
};
const closed = { code: "TRANSACTION_CLOSED" };

describe.skipIf(!process.env["POSTGRES_URL"])(
  "PostgreSQL native transaction lifetime",
  () => {
    beforeAll(async () => {
      await client.connect();
      await client.query(generatePostgresMigrationSQL());
    });
    afterAll(async () => {
      await Promise.all([pool.end(), client.end(), postgresJs.end()]);
    });

    for (const [name, connect] of [
      ["pool", (logger: Logger) => drizzleNodePostgres(pool, { logger })],
      ["client", (logger: Logger) => drizzleNodePostgres(client, { logger })],
      [
        "postgres_js",
        (logger: Logger) => drizzlePostgresJs(postgresJs, { logger }),
      ],
    ] as const) {
      it(`requires the opener's exact live handle on ${name}`, async () => {
        const logQuery = vi.fn();
        const db: AnyPgDatabase = connect({ logQuery });
        const backend = createPostgresBackend(db);
        const graph = defineGraph({
          id: `native_lifetime_${name}`,
          nodes: { Marker: { type: Marker } },
          edges: {},
        });
        const [store] = await createAdapterStoreWithSchema(graph, backend);
        const plan = await store.planEvolution({});
        const callback = vi.fn(() => Promise.resolve());
        const adoptSchema = requireDefined(backend.adoptSchemaWriteTransaction);

        async function expectUnwitnessed(
          native: AnyPgTransaction,
        ): Promise<void> {
          const before = logQuery.mock.calls.length;
          expect(() => backend.adoptTransaction(native)).toThrow(
            expect.objectContaining(unwitnessed),
          );
          expect(() => createPostgresBackend(native)).toThrow(
            expect.objectContaining(unwitnessed),
          );
          expect(() => createPostgresTransactionBackend(native)).toThrow(
            expect.objectContaining(unwitnessed),
          );
          expect(() => store.withTransaction(native)).toThrow(
            expect.objectContaining(unwitnessed),
          );
          await expect(
            adoptSchema(native, graph.id, { waitBudgetMs: 1000 }),
          ).rejects.toMatchObject(unwitnessed);
          await expect(
            store.withRecordedTransaction(native, callback),
          ).rejects.toMatchObject(unwitnessed);
          await expect(
            store.withEvolvedTransaction(native, plan, callback),
          ).rejects.toMatchObject(unwitnessed);
          expect(logQuery.mock.calls.length).toBe(before);
        }

        const neverSeen = await db.transaction((native) =>
          Promise.resolve(native),
        );
        await db.transaction(async (native) => {
          await expectUnwitnessed(neverSeen);
          await expectUnwitnessed(native);
        });
        await expectUnwitnessed(neverSeen);
        expect(callback).not.toHaveBeenCalled();

        const escaped = await backend.transactionWithNative(
          async (_target, native) => {
            const binding = store.withTransaction(native);
            const engine = createPostgresBackend(native);
            // A nested savepoint cannot restart the outer snapshot. Refuse
            // replay before opening it or invoking an application callback.
            const nested = createStore(graph, engine);
            const nestedCallback = vi.fn(() => Promise.resolve("ok"));
            const sends = logQuery.mock.calls.length;
            await expect(
              nested.transaction(nestedCallback, {
                retry: { attempts: 2 },
              }),
            ).rejects.toMatchObject({
              details: { code: "TRANSACTION_RETRY_REQUIRES_ROOT" },
            });
            expect(nestedCallback).not.toHaveBeenCalled();
            expect(logQuery.mock.calls.length).toBe(sends);
            expect(
              await nested.transaction(nestedCallback, {
                retry: { attempts: 1 },
              }),
            ).toBe("ok");
            const adopted = backend.adoptTransaction(native);
            const count = binding.nodes.Marker.count;
            await binding.nodes.Marker.create({ value: "sentinel" });
            expect(await count()).toBe(1);
            const savepoint = await engine.transactionWithNative(
              async (_inner, child) => {
                expect(
                  await store.withTransaction(child).nodes.Marker.count(),
                ).toBe(1);
                return child;
              },
            );
            expect(() => backend.adoptTransaction(savepoint)).toThrow(
              expect.objectContaining(closed),
            );
            await native.transaction(expectUnwitnessed);
            expect(await count()).toBe(1);
            return {
              native,
              binding,
              count,
              engineCount: engine.countNodesByKind,
              adoptedCount: adopted.countNodesByKind,
            };
          },
        );

        async function assertClosed(): Promise<void> {
          const before = logQuery.mock.calls.length;
          expect(() => createPostgresBackend(escaped.native)).toThrow(
            expect.objectContaining(closed),
          );
          await expect(escaped.count()).rejects.toMatchObject(closed);
          await expect(
            escaped.binding.nodes.Marker.create({ value: "leaked" }),
          ).rejects.toMatchObject(closed);
          const params = { graphId: graph.id, kind: Marker.kind };
          await expect(escaped.engineCount(params)).rejects.toMatchObject(
            closed,
          );
          await expect(escaped.adoptedCount(params)).rejects.toMatchObject(
            closed,
          );
          expect(logQuery.mock.calls.length).toBe(before);
        }

        await store.transaction(async (current) => {
          await assertClosed();
          expect(await current.nodes.Marker.count()).toBe(1);
        });
        await assertClosed();
        const failure = new Error("discard this transaction");
        let rolledBack: AnyPgTransaction | undefined;
        await expect(
          backend.transactionWithNative(async (_target, native) => {
            rolledBack = native;
            await store
              .withTransaction(native)
              .nodes.Marker.create({ value: "rolled back" });
            throw failure;
          }),
        ).rejects.toBe(failure);
        expect(() =>
          backend.adoptTransaction(requireDefined(rolledBack)),
        ).toThrow(expect.objectContaining(closed));
        expect(await store.nodes.Marker.count()).toBe(1);
      });
    }
  },
);
