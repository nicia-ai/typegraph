/**
 * Overlapping driver savepoint scopes on a real postgres-js transaction: once
 * the outer scope exits first, the driver has rolled back both savepoints, so
 * nothing issued afterwards may run in the enclosing transaction.
 */
import { sql as drizzleSql } from "drizzle-orm";
import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import type { Sql } from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createPostgresTransactionSession } from "../../../src/backend/drizzle/execution/postgres-transaction-session";
import type { NativeHandle } from "../../../src/backend/native-transaction-handle";
import { CompilerInvariantError } from "../../../src/errors";
import { requireDefined } from "../../../src/utils/presence";
import { provisionPostgresTestDatabase } from "../../postgres-test-database";
import { POSTGRES_JS_VERSIONS } from "./postgres-js-versions";

const TEST_DATABASE_URL = await provisionPostgresTestDatabase(import.meta.url);
const OVERLAP_CODE = "OVERLAPPING_SAVEPOINT_SCOPES";
const TABLE = "overlap_session_rows";

let client: Sql;
let db: PostgresJsDatabase;

/**
 * A session over `transaction` that adopts it as the caller's transaction,
 * as a backend built on a caller's transaction does: a session neither
 * adopting nor bound to a transaction backend refuses every dispatch.
 */
function adoptingSession(transaction: PostgresJsDatabase) {
  const callerTransaction: NativeHandle = {
    kind: "transaction",
    handle: transaction,
  };
  return createPostgresTransactionSession(
    transaction,
    undefined,
    callerTransaction,
  );
}

async function settle(scope: Promise<void>): Promise<unknown> {
  const [outcome] = await Promise.allSettled([scope]);
  return outcome.status === "rejected" ? outcome.reason : outcome.value;
}

function errorCodeOf(error: unknown): unknown {
  return error instanceof Error ? Reflect.get(error, "code") : error;
}

async function labels(): Promise<readonly string[]> {
  const rows = await client.unsafe<{ label: string }[]>(
    `SELECT label FROM ${TABLE} ORDER BY label`,
  );
  return rows.map((row) => row.label);
}

type OverlapOutcome = Readonly<{
  outerFailure: unknown;
  writeFailure: unknown;
  innerFailure: unknown;
  exitFailure: unknown;
}>;

/**
 * Runs the interleaving that makes the outer scope exit before the inner one,
 * then issues one statement through the session and reports what happened.
 */
async function overlapThenWrite(label: string) {
  let outcome: OverlapOutcome | undefined;
  const transactionFailure = await db
    .transaction(async (transaction) => {
      const session = adoptingSession(transaction);
      const enterDriverScope = requireDefined(session.enterDriverScope);
      const executeCompiled = requireDefined(
        session.compiled.executeCompiled?.bind(session.compiled),
      );
      const write = async (text: string) =>
        executeCompiled({
          sql: `INSERT INTO ${TABLE} (label) VALUES ('${text}')`,
          params: [],
        });

      // The server can roll back even when postgres-js 3 resolves the outer
      // promise. A write before both savepoints distinguishes that outcome
      // from a successful commit after refusing the two late writes.
      await write("before-overlap");

      let releaseSecond!: () => void;
      const secondGate = new Promise<void>((resolve) => {
        releaseSecond = resolve;
      });
      let secondEntered!: () => void;
      const secondStarted = new Promise<void>((resolve) => {
        secondEntered = resolve;
      });

      // The first scope exits while the second, opened inside it, is still open.
      const first = settle(enterDriverScope(() => secondStarted));
      const second = settle(
        enterDriverScope(async () => {
          secondEntered();
          await secondGate;
        }),
      );
      const outerFailure = await first;
      const writeFailure = await write(label).catch((error: unknown) => error);
      releaseSecond();
      const innerFailure = await second;
      const exitFailure = await write(`${label}-after-exit`).catch(
        (error: unknown) => error,
      );
      outcome = { outerFailure, writeFailure, innerFailure, exitFailure };
    })
    .catch((error: unknown) => error);
  return { ...requireDefined(outcome), transactionFailure };
}

describe.runIf(process.env["POSTGRES_URL"]).each(POSTGRES_JS_VERSIONS)(
  "$name overlapping driver savepoint scopes",
  ({ connect, reportsServerRollback }) => {
    beforeAll(async () => {
      client = connect(TEST_DATABASE_URL, { max: 2 });
      db = drizzle(client);
      await db.execute(
        drizzleSql.raw(`CREATE TABLE IF NOT EXISTS ${TABLE} (label text)`),
      );
      await db.execute(drizzleSql.raw(`TRUNCATE ${TABLE}`));
    });

    afterAll(async () => {
      await client.end();
    });

    it("refuses statements after the out-of-order exit and commits nothing they would write", async () => {
      const result = await overlapThenWrite("caught-attempt");

      for (const failure of [
        result.outerFailure,
        result.writeFailure,
        result.exitFailure,
      ]) {
        expect(failure).toBeInstanceOf(CompilerInvariantError);
        expect(failure).toMatchObject({ details: { code: OVERLAP_CODE } });
      }
      // Rolling back to the destroyed inner savepoint aborts the transaction.
      // postgres-js 3 resolves after COMMIT even when the server replies
      // ROLLBACK; version 4 rejects. The missing pre-savepoint row proves the
      // actual outcome.
      expect(result.innerFailure).toMatchObject({ code: "3B001" });
      expect(errorCodeOf(result.transactionFailure)).toBe(
        reportsServerRollback ? "TRANSACTION_ROLLED_BACK" : undefined,
      );
      expect(await labels()).toEqual([]);
    });

    it("leaves nothing behind when the caller lets the transaction roll back", async () => {
      await expect(
        db.transaction(async (transaction) => {
          const session = adoptingSession(transaction);
          const enterDriverScope = requireDefined(session.enterDriverScope);
          const executeCompiled = requireDefined(
            session.compiled.executeCompiled?.bind(session.compiled),
          );
          let releaseSecond!: () => void;
          const secondGate = new Promise<void>((resolve) => {
            releaseSecond = resolve;
          });
          let secondEntered!: () => void;
          const secondStarted = new Promise<void>((resolve) => {
            secondEntered = resolve;
          });
          const first = enterDriverScope(() => secondStarted);
          const second = settle(
            enterDriverScope(async () => {
              secondEntered();
              await secondGate;
            }),
          );
          await settle(first);
          try {
            await executeCompiled({
              sql: `INSERT INTO ${TABLE} (label) VALUES ('rolled-back')`,
              params: [],
            });
          } finally {
            releaseSecond();
            await second;
          }
        }),
      ).rejects.toMatchObject({ details: { code: OVERLAP_CODE } });
      expect(await labels()).toEqual([]);
    });
  },
);
