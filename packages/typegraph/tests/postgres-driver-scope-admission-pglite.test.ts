/**
 * A postgres-js transaction session opens a driver savepoint scope (Drizzle's
 * nested `transaction()`, the driver's own `savepoint()`) inside an atomic
 * program's SQL savepoint. That opener is a physical dispatch of the native
 * transaction like any other: it is admitted on the transaction's execution
 * (D1), and a driver rejection of it is recorded in the driver's turn (D3).
 *
 * postgres-js needs a server, so this suite drives Drizzle's postgres-js
 * driver over a postgres-js-shaped client backed by in-process PGlite: the
 * driver statements (`savepoint sN`, `rollback to sN`) are the ones
 * postgres-js itself issues, executed on one PGlite connection.
 *
 * Scenario: the program's own `SAVEPOINT` is held at the driver while a
 * sibling dispatch of the same transaction reports an engine abort. Once the
 * opening statement resolves, no ordinary statement and no driver scope may
 * reach the driver; only the program unit's own granted cleanup may run. The
 * caller sees the sibling's original cause, and nothing is durable.
 */
import { PGlite, type Transaction } from "@electric-sql/pglite";
import { drizzle as drizzlePglite } from "drizzle-orm/pglite";
import { drizzle } from "drizzle-orm/postgres-js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { resolveRegisteredAtomicSqlBatchExecutor } from "../src/backend/capabilities/atomic-sql-program";
import { createPostgresBackend } from "../src/backend/drizzle/postgres";
import { admitDispatch } from "../src/backend/transaction-gate";
import { TransactionDoomedError } from "../src/errors";
import { resolveNativeTransactionState } from "../src/store/native-transaction-state";
import { requireDefined } from "../src/utils/presence";

type Queryable = PGlite | Transaction;

type Hold = Readonly<{
  matches: (sqlText: string) => boolean;
  reached: () => void;
  release: Promise<void>;
}>;

interface ShimState {
  log: string[];
  hold: Hold | undefined;
}

type ShimQuery = Promise<readonly unknown[]> &
  Readonly<{ values: () => Promise<readonly unknown[][]> }>;

type Identifier = Readonly<{ identifier: string }>;

function isIdentifier(value: unknown): value is Identifier {
  return typeof value === "object" && value !== null && "identifier" in value;
}

/**
 * A postgres-js `Sql` (or `TransactionSql`) over one PGlite connection: the
 * callable tagged template, `unsafe`, and `begin` (root) or `savepoint`
 * (transaction), with postgres-js's own savepoint statements.
 */
function postgresJsOver(
  queryable: Queryable,
  state: ShimState,
  inTransaction: boolean,
): unknown {
  let savepoints = 0;

  async function run(
    sqlText: string,
    params: readonly unknown[],
  ): Promise<Readonly<{ rows: readonly unknown[][]; names: string[] }>> {
    state.log.push(sqlText);
    const hold = state.hold;
    if (hold?.matches(sqlText) === true) {
      state.hold = undefined;
      hold.reached();
      await hold.release;
    }
    const result = await queryable.query<unknown[]>(sqlText, [...params], {
      rowMode: "array",
    });
    return {
      rows: result.rows,
      names: result.fields.map((field) => field.name),
    };
  }

  /**
   * One statement, started now: awaited it yields row objects, `values()`
   * yields row arrays, as postgres-js's query does.
   */
  function query(sqlText: string, params: readonly unknown[]): ShimQuery {
    const started = run(sqlText, params);
    const objects = started.then(({ rows, names }) =>
      rows.map((row) =>
        Object.fromEntries(names.map((name, index) => [name, row[index]])),
      ),
    );
    // A caller reading `values()` never awaits the object form.
    objects.catch((error: unknown) => error);
    return Object.assign(objects, {
      values: () => started.then(({ rows }) => rows),
    });
  }

  function sql(
    first: TemplateStringsArray | string,
    ...values: readonly unknown[]
  ): ShimQuery | Identifier {
    if (typeof first === "string") return { identifier: first };
    let text = first[0] ?? "";
    for (const [index, value] of values.entries()) {
      if (!isIdentifier(value)) {
        throw new Error("The shim only interpolates identifiers.");
      }
      text += `"${value.identifier}"${first[index + 1] ?? ""}`;
    }
    return query(text, []);
  }

  async function savepoint<T>(fn: (scope: unknown) => Promise<T>): Promise<T> {
    savepoints += 1;
    const name = `s${savepoints}`;
    await query(`savepoint ${name}`, []);
    try {
      return await fn(client);
    } catch (error) {
      await query(`rollback to ${name}`, []);
      throw error;
    }
  }

  const client = Object.assign(sql, {
    unsafe: (sqlText: string, params: readonly unknown[] = []) =>
      query(sqlText, params),
    options: { parsers: {}, serializers: {}, max: 1 },
    ...(inTransaction ?
      { savepoint }
    : {
        begin: <T>(fn: (scope: unknown) => Promise<T>): Promise<T> =>
          (queryable as PGlite).transaction((transaction) => {
            state.log.push("begin");
            return fn(postgresJsOver(transaction, state, true));
          }),
      }),
  });
  return client;
}

let pglite: PGlite;

beforeAll(async () => {
  pglite = await PGlite.create();
  await requireDefined(
    createPostgresBackend(drizzlePglite(pglite), { vector: false })
      .bootstrapTables,
  )();
  await pglite.exec("CREATE TABLE scope_probe (id int PRIMARY KEY)");
});

afterAll(async () => {
  await pglite.close();
});

describe("postgres-js driver savepoint scope admission", () => {
  it("refuses the driver scope opener after a sibling aborts the transaction while the program's SAVEPOINT is pending", async () => {
    const state: ShimState = { log: [], hold: undefined };
    const db = drizzle(postgresJsOver(pglite, state, false) as never);
    const backend = createPostgresBackend(db, { vector: false });
    const abort = Object.assign(new Error("sibling engine abort"), {
      code: "40P01",
    });
    let reached: (() => void) | undefined;
    let release: (() => void) | undefined;
    const reachedHold = new Promise<void>((resolve) => {
      reached = resolve;
    });
    const releaseHold = new Promise<void>((resolve) => {
      release = resolve;
    });
    let abortedAt = -1;

    const outcome = await backend
      .transaction(async (raw) => {
        const batch = requireDefined(
          resolveRegisteredAtomicSqlBatchExecutor(raw),
        );
        await batch([
          { sql: "INSERT INTO scope_probe (id) VALUES (1)", params: [] },
        ]);
        // The first program ran inside a driver scope of its own.
        expect(state.log).toContain("savepoint s1");
        state.hold = {
          matches: (sqlText) => sqlText.startsWith("SAVEPOINT"),
          reached: requireDefined(reached),
          release: releaseHold,
        };
        const program = batch([
          { sql: "INSERT INTO scope_probe (id) VALUES (2)", params: [] },
        ]);
        await reachedHold;
        abortedAt = state.log.length;
        admitDispatch(
          resolveNativeTransactionState(raw),
          "read",
          false,
          undefined,
          undefined,
          { status: "rejected", error: abort },
        );
        requireDefined(release)();
        await program;
      })
      .then(
        () => "committed" as const,
        (error: unknown) => error,
      );

    expect(outcome).toBeInstanceOf(TransactionDoomedError);
    expect((outcome as TransactionDoomedError).cause).toBe(abort);
    expect(abortedAt).toBeGreaterThan(0);
    // After the abort, only the program unit's own granted cleanup of its
    // SQL savepoint reaches the driver: no driver scope opener, no program
    // statement, no driver-issued rollback of a scope that never opened.
    const afterAbort = state.log.slice(abortedAt);
    expect(afterAbort).toEqual([
      "ROLLBACK TO SAVEPOINT typegraph_atomic_program",
      "RELEASE SAVEPOINT typegraph_atomic_program",
    ]);
    const durable = await pglite.query("SELECT id FROM scope_probe");
    expect(durable.rows).toEqual([]);
  });
});
