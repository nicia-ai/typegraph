/**
 * Every PostgreSQL execution entry point admits each physical statement on the
 * transaction binding it carries: a closed or engine-ended transaction is
 * refused before the driver runs, and a driver failure that ended the engine
 * is recorded on that binding before the caller resumes.
 */
import { PGlite } from "@electric-sql/pglite";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  type AnyPgDatabase,
  createPostgresExecutionAdapter,
  type PostgresDispatchAdapter,
} from "../src/backend/drizzle/execution/postgres-execution";
import { createSerialExecutionAdapter } from "../src/backend/drizzle/execution/statement-queue";
import {
  closeTransactionExecution,
  mintBoundTransactionExecution,
  setAdapterExecution,
} from "../src/backend/drizzle/execution/transaction-execution";
import { TransactionClosedError, TransactionDoomedError } from "../src/errors";
import {
  markNativeTransactionEngineEnded,
  type NativeTransactionState,
  resolveNativeTransactionState,
} from "../src/store/native-transaction-state";
import { requireDefined } from "../src/utils/presence";

type EntryPoint = Readonly<{
  name: string;
  dispatch: (adapter: PostgresDispatchAdapter, id: string) => Promise<unknown>;
}>;

function requireMember<T>(member: T | undefined, name: string): T {
  if (member === undefined) throw new Error(`Adapter has no ${name}`);
  return member;
}

function insert(id: string) {
  return sql`INSERT INTO admission_rows (id) VALUES (${id}) RETURNING id`;
}

const ENTRY_POINTS: readonly EntryPoint[] = [
  {
    name: "execute",
    dispatch: (adapter, id) => adapter.execute(insert(id)),
  },
  {
    name: "executeCompiled",
    dispatch: (adapter, id) =>
      requireMember(
        adapter.executeCompiled?.bind(adapter),
        "executeCompiled",
      )(adapter.compile(insert(id))),
  },
  {
    name: "prepared statement",
    dispatch: (adapter, id) =>
      requireMember(
        adapter.prepare?.bind(adapter),
        "prepare",
      )("INSERT INTO admission_rows (id) VALUES ($1) RETURNING id").execute([
        id,
      ]),
  },
];

let client: PGlite;
let db: AnyPgDatabase;

beforeAll(async () => {
  client = await PGlite.create();
  db = drizzle(client);
  await client.exec("CREATE TABLE admission_rows (id TEXT PRIMARY KEY)");
});

afterAll(async () => {
  await client.close();
});

async function storedIds(): Promise<readonly string[]> {
  const result = await client.query<{ id: string }>(
    "SELECT id FROM admission_rows ORDER BY id",
  );
  return result.rows.map((row) => row.id);
}

async function createAdapter(): Promise<PostgresDispatchAdapter> {
  await client.exec("DELETE FROM admission_rows");
  const adapter = createPostgresExecutionAdapter(db);
  expect(typeof adapter.executeCompiled).toBe("function");
  return adapter;
}

function bind(
  adapter: PostgresDispatchAdapter,
  native: NativeTransactionState | undefined,
  options: Readonly<{ closed?: boolean; engineEndsInDispatch?: boolean }> = {},
): void {
  // An engine that ends in the dispatch still reads open when the statement is
  // admitted, so only the driver failure's own settlement can record the end.
  let engineReads = 0;
  const execution = mintBoundTransactionExecution(
    native ?? resolveNativeTransactionState({}),
    () =>
      options.engineEndsInDispatch !== true ||
      // D2′: only a transaction an untrusted path ran on reads the engine
      // at admission; a trusted one reads it first in the failure's turn.
      (native?.untrustedRan === true && engineReads++ === 0),
  );
  if (options.closed === true) closeTransactionExecution(execution);
  setAdapterExecution(adapter, execution);
}

function deferred(): Readonly<{ promise: Promise<void>; resolve: () => void }> {
  let resolve: (() => void) | undefined;
  const promise = new Promise<void>((settle) => {
    resolve = settle;
  });
  return { promise, resolve: requireDefined(resolve) };
}

async function outcomeOf(dispatch: () => Promise<unknown>): Promise<unknown> {
  try {
    await dispatch();
    return undefined;
  } catch (error) {
    return error;
  }
}

describe("PostgreSQL execution adapter dispatch admission", () => {
  for (const entry of ENTRY_POINTS) {
    describe(`${entry.name} entry point`, () => {
      it("refuses a closed transaction before the driver runs", async () => {
        const adapter = await createAdapter();
        bind(adapter, undefined, { closed: true });

        const outcome = await outcomeOf(() => entry.dispatch(adapter, "a"));

        expect(outcome).toBeInstanceOf(TransactionClosedError);
        expect(await storedIds()).toEqual([]);
      });

      it("refuses a transaction whose engine ended before the driver runs", async () => {
        const adapter = await createAdapter();
        const native = resolveNativeTransactionState({});
        markNativeTransactionEngineEnded(native, new Error("engine ended"));
        bind(adapter, native);

        const outcome = await outcomeOf(() => entry.dispatch(adapter, "a"));

        expect(outcome).toBeInstanceOf(TransactionDoomedError);
        expect(await storedIds()).toEqual([]);
      });

      it("records an engine end before the failed dispatch's caller resumes", async () => {
        const adapter = await createAdapter();
        const native = resolveNativeTransactionState({});
        bind(adapter, native);
        await entry.dispatch(adapter, "a");
        bind(adapter, native, { engineEndsInDispatch: true });

        const outcome = await outcomeOf(() => entry.dispatch(adapter, "a"));

        expect(outcome).toBeInstanceOf(Error);
        expect(native.engine.status).toBe("ended");
        expect(await storedIds()).toEqual(["a"]);
      });
    });
  }

  it("refuses a statement queued before the transaction closed", async () => {
    const adapter = await createAdapter();
    const native = resolveNativeTransactionState({});
    bind(adapter, native);
    const serial = createSerialExecutionAdapter(
      adapter,
      undefined,
      undefined,
      adapter,
    );
    const gate = deferred();
    const held = serial.runExclusive(() => gate.promise);
    const queued = outcomeOf(() => serial.execute(insert("queued")));
    const closing = serial.drainAndClose();
    gate.resolve();
    await held;
    await closing;

    expect(await queued).toBeInstanceOf(TransactionClosedError);
    expect(await storedIds()).toEqual([]);
  });
});
