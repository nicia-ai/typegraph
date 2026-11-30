/**
 * The state of a transaction object the engine recorded no native
 * transaction for is the state of that object's binding, shared by identity
 * (`native-transaction-state.ts`): a hand-written backend whose
 * `transaction()` hands the same object to every transaction it runs gives
 * all of them one state while each is open. Once a transaction on it has
 * ended (its callback settled), that state admits no new call and a later
 * transaction joins a state of its own. The rule pinned here: each
 * transaction's state has its call count and open unit balanced to zero
 * when the transaction ends, however it ends, so nothing a transaction
 * counted outlives it, and the savepoint checkpoints a transaction
 * registered (its receipt's, its mutation witness's) are released with it.
 *
 * Revert check: make `exitCall` (`operation-scope.ts`) leave the count
 * unreleased, and the later transaction's bulk hard delete is refused
 * `siblings-in-flight` by the first transaction's leaked calls; remove the
 * checkpoint release at the end of a `store.transaction()` attempt, and each
 * transaction leaves its receipt's checkpoint registered; remove the capture
 * scope's release from `runRecordedTransaction` or `runCapturedAutocommit`
 * (`recorded-capture.ts`), and a history transaction or write that fails
 * leaves its capture checkpoint registered for every later transaction.
 */
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";

import {
  asNodeId,
  createAdapterStoreWithSchema,
  createStoreWithSchema,
  defineGraph,
  defineNode,
} from "../src";
import { deriveBackend } from "../src/backend/derive-backend";
import { generateSqliteDDL } from "../src/backend/drizzle/ddl";
import { createSqliteBackend } from "../src/backend/drizzle/sqlite";
import { tables } from "../src/backend/sqlite";
import type { GraphBackend, TransactionBackend } from "../src/backend/types";
import {
  type NativeTransactionState,
  resolveNativeTransactionState,
} from "../src/store/native-transaction-state";
import {
  enterTransactionOperation,
  operationSession,
} from "../src/store/operation-scope";
import { requireDefined } from "../src/utils/presence";

const Note = defineNode("Note", { schema: z.object({ label: z.string() }) });
const graph = defineGraph({
  id: "unproven_native_transaction_state_lifetime",
  nodes: { Note: { type: Note } },
  edges: {},
});

const closers: (() => void)[] = [];

afterEach(() => {
  for (const close of closers.splice(0)) close();
});

/**
 * A hand-written backend over one better-sqlite3 connection whose every
 * transaction is a caller `BEGIN` handed the same transaction object.
 */
function reusingBackend(): Promise<
  Readonly<{
    backend: GraphBackend;
    reused: TransactionBackend;
  }>
> {
  const connection = new Database(":memory:");
  closers.push(() => {
    connection.close();
  });
  for (const statement of generateSqliteDDL(tables)) connection.exec(statement);
  const base = createSqliteBackend(drizzle(connection), {
    executionProfile: { isSync: true },
    tables,
  });
  // A transaction backend bound once over the connection while no
  // transaction is open on it: it proves no native transaction, its
  // statement view is one no transaction's end closes, and every later
  // transaction runs its statements on whatever the connection has open. (A
  // backend kept past a transaction the engine opened would not do: that
  // transaction's end closed its view.)
  const reused = base.adoptTransaction(drizzle(connection));
  const run = async <T>(
    fn: (transaction: TransactionBackend) => Promise<T>,
  ): Promise<T> => {
    connection.exec("BEGIN");
    try {
      const result = await fn(reused);
      connection.exec("COMMIT");
      return result;
    } catch (error) {
      connection.exec("ROLLBACK");
      throw error;
    }
  };
  const backend = deriveBackend(base, {
    transaction: (fn: (transaction: TransactionBackend) => Promise<unknown>) =>
      run(fn),
    transactionWithNative: (
      fn: (
        transaction: TransactionBackend,
        native: undefined,
      ) => Promise<unknown>,
    ) => run((transaction) => fn(transaction, undefined)),
  } as never);
  return Promise.resolve({ backend, reused });
}

function balance(reused: TransactionBackend) {
  return balanceOf(resolveNativeTransactionState(reused));
}

function balanceOf(state: NativeTransactionState) {
  return {
    inFlight: state.calls.inFlight,
    unitDepth: state.calls.unitDepth,
    unitRoot: state.calls.unitRoot,
    openScope: state.savepoints.scope !== undefined,
    checkpoints: state.savepoints.checkpoints.size,
  };
}

const BALANCED = {
  inFlight: 0,
  unitDepth: 0,
  unitRoot: undefined,
  openScope: false,
  checkpoints: 0,
};

for (const history of [false, true]) {
  it(`balances a reused unproven transaction object's state to zero when each of its transactions ends, so a later one's units still open${history ? " (history Store)" : ""}`, async () => {
    const { backend, reused } = await reusingBackend();
    const [store] = await createStoreWithSchema(graph, backend, { history });
    const state = resolveNativeTransactionState(reused);

    // A transaction that fails while a write and a unit are running.
    const failed = await store
      .transaction(async (tx) => {
        await tx.nodes.Note.create({ label: "a" }, { id: "a" });
        await Promise.allSettled([
          tx.nodes.Note.create({ label: "b" }, { id: "b" }),
          tx.nodes.Note.bulkHardDelete([asNodeId("a")]),
        ]);
        throw new Error("the first transaction fails");
      })
      .then(() => "fulfilled", String);
    const afterFailure = balanceOf(state);

    // A later transaction on the same object: its unit opens and commits.
    // The first transaction's state ended with it, so the later one joins a
    // state of its own (`native-transaction-state.ts`).
    let laterState: NativeTransactionState | undefined;
    await store.transaction(async (tx) => {
      laterState = resolveNativeTransactionState(reused);
      await tx.nodes.Note.create({ label: "c" }, { id: "c" });
      await tx.nodes.Note.bulkHardDelete([asNodeId("c")]);
      await tx.nodes.Note.create({ label: "d" }, { id: "d" });
    });
    const afterSuccess = balanceOf(requireDefined(laterState));

    const notes = await store.nodes.Note.find();
    expect({
      failed,
      afterFailure,
      afterSuccess,
      laterJoinedOwnState: laterState !== state,
      live: notes.map((note) => note.id),
    }).toEqual({
      failed: "Error: the first transaction fails",
      afterFailure: BALANCED,
      afterSuccess: BALANCED,
      laterJoinedOwnState: true,
      live: ["d"],
    });
  });
}

it("balances a reused unproven transaction object's state when a history write outside a transaction fails inside its captured autocommit", async () => {
  const { backend, reused } = await reusingBackend();
  const [store] = await createStoreWithSchema(graph, backend, {
    history: true,
  });
  await store.nodes.Note.create({ label: "a" }, { id: "a" });
  const failed = await store.nodes.Note.create(
    { label: "a" },
    { id: "a" },
  ).then(
    () => "fulfilled",
    () => "rejected",
  );
  expect({ failed, balance: balance(reused) }).toEqual({
    failed: "rejected",
    balance: BALANCED,
  });
});

it("shares one state between successive history adoptions of one caller-begun better-sqlite3 handle and balances it as each ends, a failed one included", async () => {
  const connection = new Database(":memory:");
  closers.push(() => {
    connection.close();
  });
  for (const statement of generateSqliteDDL(tables)) connection.exec(statement);
  const connectionDb = drizzle(connection);
  const [store] = await createAdapterStoreWithSchema(
    graph,
    createSqliteBackend(connectionDb, {
      executionProfile: { isSync: true },
      tables,
    }),
    { history: true },
  );
  const states: NativeTransactionState[] = [];
  const balances: ReturnType<typeof balanceOf>[] = [];
  for (const label of ["first", "failed", "second"]) {
    connection.exec("BEGIN");
    const adopted = store.withRecordedTransaction(connectionDb, async (tx) => {
      states.push(operationSession(enterTransactionOperation(tx)).native);
      await tx.nodes.Note.create({ label }, { id: label });
      if (label === "failed") throw new Error("the callback fails");
    });
    await adopted.then(
      () => {
        connection.exec("COMMIT");
      },
      () => {
        connection.exec("ROLLBACK");
      },
    );
    balances.push(balanceOf(requireDefined(states.at(-1))));
  }
  expect({
    sameState: states[0] === states[1] && states[1] === states[2],
    balances,
  }).toEqual({
    sameState: true,
    balances: [BALANCED, BALANCED, BALANCED],
  });
});
