/**
 * The state of a transaction object the engine recorded no native
 * transaction for is the state of that object's binding, shared by identity
 * (`native-transaction-state.ts`): a hand-written backend whose
 * `transaction()` hands the same object to every transaction it runs gives
 * all of them one state. The rule pinned here: that state's call count and
 * open unit are balanced to zero when each transaction ends, however it
 * ends, so nothing a transaction counted outlives it and refuses a later
 * transaction's calls or units, and the savepoint checkpoints a transaction
 * registered (its receipt's, its mutation witness's) are released with it,
 * so a later transaction's unit restores none of them.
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
import { backendKeys, deriveBackend } from "../src/backend/derive-backend";
import { generateSqliteDDL } from "../src/backend/drizzle/ddl";
import { createSqliteBackend } from "../src/backend/drizzle/sqlite";
import { resolveNativeTransactionHandle } from "../src/backend/native-transaction-handle";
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
 * transaction hands its caller the same custom object over a live backing target.
 */
function reusingBackend(): Readonly<{
  backend: GraphBackend;
  reused: TransactionBackend;
}> {
  const connection = new Database(":memory:");
  closers.push(() => {
    connection.close();
  });
  for (const statement of generateSqliteDDL(tables)) connection.exec(statement);
  const base = createSqliteBackend(drizzle(connection), {
    executionProfile: { isSync: true },
    tables,
  });
  // The custom port publishes one stable object, with no engine binding
  // of its own. Its statement members come only from the currently open
  // transaction, so it can never execute through a previous callback view.
  let liveTarget: TransactionBackend | undefined;
  const reused: TransactionBackend = new Proxy(base, {
    get: (_target, key) =>
      Reflect.get(requireDefined(liveTarget), key) as unknown,
    has: (_target, key) => Reflect.has(requireDefined(liveTarget), key),
    ownKeys: () => [...backendKeys(requireDefined(liveTarget))],
    getOwnPropertyDescriptor: (_target, key) =>
      Reflect.getOwnPropertyDescriptor(requireDefined(liveTarget), key),
  });
  const run = <T>(
    fn: (transaction: TransactionBackend) => Promise<T>,
  ): Promise<T> =>
    base.transaction(async (target) => {
      liveTarget = target;
      try {
        expect(resolveNativeTransactionHandle(target)).toBeDefined();
        expect(resolveNativeTransactionHandle(reused)).toBeUndefined();
        return await fn(reused);
      } finally {
        liveTarget = undefined;
      }
    });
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
  return { backend, reused };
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
    const { backend, reused } = reusingBackend();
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
    const afterFailure = balance(reused);

    // A later transaction on the same object: its unit opens and commits.
    await store.transaction(async (tx) => {
      await tx.nodes.Note.create({ label: "c" }, { id: "c" });
      await tx.nodes.Note.bulkHardDelete([asNodeId("c")]);
      await tx.nodes.Note.create({ label: "d" }, { id: "d" });
    });
    const afterSuccess = balance(reused);

    const notes = await store.nodes.Note.find();
    expect({
      failed,
      afterFailure,
      afterSuccess,
      sameState: resolveNativeTransactionState(reused) === state,
      live: notes.map((note) => note.id),
    }).toEqual({
      failed: "Error: the first transaction fails",
      afterFailure: BALANCED,
      afterSuccess: BALANCED,
      sameState: true,
      live: ["d"],
    });
  });
}

it("balances a reused unproven transaction object's state when a history write outside a transaction fails inside its captured autocommit", async () => {
  const { backend, reused } = reusingBackend();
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

it("balances successive history adoptions and retires a doomed SQLite generation only across a witnessed boundary", async () => {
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
  const refusal = new Error("the callback fails");

  async function adopt(label: "first" | "failed" | "second") {
    try {
      await store.withRecordedTransaction(connectionDb, async (transaction) => {
        states.push(
          operationSession(enterTransactionOperation(transaction)).native,
        );
        await transaction.nodes.Note.create({ label }, { id: label });
        if (label === "failed") throw refusal;
      });
    } finally {
      balances.push(balanceOf(requireDefined(states.at(-1))));
    }
  }

  connection.exec("BEGIN");
  try {
    await adopt("first");
    await expect(adopt("failed")).rejects.toBe(refusal);
  } finally {
    connection.exec("ROLLBACK");
  }

  // A successful owned BEGIN witnesses that the raw interval ended.
  await store.transaction(() => Promise.resolve());
  connection.exec("BEGIN");
  try {
    await adopt("second");
    connection.exec("COMMIT");
  } finally {
    if (connection.inTransaction) connection.exec("ROLLBACK");
  }

  expect(states[0]).toBe(states[1]);
  expect(states[1]).not.toBe(states[2]);
  expect(balances).toEqual([BALANCED, BALANCED, BALANCED]);
  const notes = await store.nodes.Note.find();
  expect(notes.map((node) => node.id)).toEqual(["second"]);
});
