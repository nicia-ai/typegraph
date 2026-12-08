import { drizzle as drizzleNodePostgres } from "drizzle-orm/node-postgres";
import { drizzle as drizzlePostgresJs } from "drizzle-orm/postgres-js";
import { Pool } from "pg";
import postgres from "postgres";
import { afterAll, describe, expect, it } from "vitest";

import type { AnyPgTransaction } from "../../../src/backend/drizzle/execution";
import { createPostgresBackend } from "../../../src/backend/drizzle/postgres";
import { TransactionClosedError } from "../../../src/errors";
import type { NativeTransactionState } from "../../../src/store/native-transaction-state";
import { openTransactionSession } from "../../../src/store/operation-scope";
import { provisionPostgresTestDatabase } from "../../postgres-test-database";

const databaseUrl = await provisionPostgresTestDatabase(import.meta.url);

const pool = new Pool({ connectionString: databaseUrl, max: 4 });
const postgresJs = postgres(databaseUrl, { max: 4 });

afterAll(async () => {
  await pool.end();
  await postgresJs.end();
});

const DRIVERS = [
  { name: "node-postgres", database: () => drizzleNodePostgres(pool) },
  { name: "postgres-js", database: () => drizzlePostgresJs(postgresJs) },
] as const;

describe.skipIf(!process.env["POSTGRES_URL"]).each(DRIVERS)(
  "native transaction identity on $name",
  ({ database }) => {
    const backend = createPostgresBackend(database(), {
      vector: false,
      fulltext: false,
    });
    const stateOf = (handle: AnyPgTransaction): NativeTransactionState =>
      openTransactionSession(backend.adoptTransaction(handle), "adopted")
        .native;

    it("shares state for a witnessed handle and refuses a raw driver savepoint", async () => {
      await backend.transactionWithNative(async (_target, transaction) => {
        const enclosing = stateOf(transaction);
        expect(stateOf(transaction)).toBe(enclosing);
        await expect(
          transaction.transaction((savepoint) =>
            Promise.resolve(stateOf(savepoint)),
          ),
        ).rejects.toMatchObject({
          code: "CONFIGURATION_ERROR",
          details: { code: "UNWITNESSED_POSTGRES_TRANSACTION" },
        });
      });
    });

    it("resolves a state of its own for each of two caller transactions open at once", async () => {
      const opens: (() => void)[] = [];
      const bothOpen = new Promise<void>((resolve) => {
        opens.push(resolve);
      });
      let opened = 0;
      const observe = (): Promise<NativeTransactionState> =>
        backend.transactionWithNative(async (_target, transaction) => {
          const state = stateOf(transaction);
          opened += 1;
          if (opened === 2) for (const open of opens) open();
          await bothOpen;
          expect(stateOf(transaction)).toBe(state);
          return state;
        });
      const [first, second] = await Promise.all([observe(), observe()]);
      expect(second).not.toBe(first);
    });

    it("refuses a closed witnessed handle during the next transaction", async () => {
      const first = await backend.transactionWithNative(
        (_target, transaction) =>
          Promise.resolve({ transaction, state: stateOf(transaction) }),
      );
      await backend.transactionWithNative((_target, transaction) => {
        expect(stateOf(transaction)).not.toBe(first.state);
        expect(() => stateOf(first.transaction)).toThrow(
          TransactionClosedError,
        );
        return Promise.resolve();
      });
    });
  },
);
