/**
 * `store.withRecordedTransaction(externalTx, fn)` — the adopted-transaction
 * entry point for recorded-time capture. Unlike `withTransaction` (which throws
 * under `history: true` because a returned long-lived context has no flush
 * point), this callback form lets TypeGraph close/open recorded rows before the
 * caller commits.
 */
import Database from "better-sqlite3";
import {
  type BetterSQLite3Database,
  drizzle,
} from "drizzle-orm/better-sqlite3";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  expectTypeOf,
  it,
} from "vitest";
import { z } from "zod";

import {
  createAdapterStore,
  defineGraph,
  defineNode,
  type TransactionContext,
} from "../src";
import { generateSqliteDDL } from "../src/backend/drizzle/ddl";
import { createSqliteBackend } from "../src/backend/drizzle/sqlite";
import { tables as defaultTables } from "../src/backend/sqlite";
import type { RecordedInstant } from "../src/core";
import type {
  AdapterHistoryStore,
  AdapterStore,
  MeasurableAdapterHistoryTransactionContext,
  MeasurableAdapterTransactionContext,
  MeasurableTransactionContext,
  ScopedMeasure,
  TransactionOutcome,
} from "../src/store-entry";

const Person = defineNode("Person", {
  schema: z.object({ name: z.string() }),
});

const graph = defineGraph({
  id: "recorded_with_transaction",
  nodes: { Person: { type: Person } },
  edges: {},
});

// Composition graph for the #255 + #257 scenario: a projected `Item` and an
// in-graph `Cursor` written in the same adopted transaction. The projector's
// writes are measured; the cursor's bookkeeping write is not.
const Item = defineNode("Item", {
  schema: z.object({ label: z.string() }),
});

const Cursor = defineNode("Cursor", {
  schema: z.object({ offset: z.string() }),
});

const composedGraph = defineGraph({
  id: "recorded_with_transaction_composed",
  nodes: { Item: { type: Item }, Cursor: { type: Cursor } },
  edges: {},
});

function createHistoryStore(db: BetterSQLite3Database) {
  const backend = createSqliteBackend(db, {
    executionProfile: { isSync: true },
    tables: defaultTables,
  });
  return createAdapterStore(graph, backend, { history: true });
}

function requireRecordedInstant(
  instant: RecordedInstant | undefined,
  message: string,
): RecordedInstant {
  expect(instant).toBeDefined();
  if (instant === undefined) throw new Error(message);
  return instant;
}

function createSqlite(): {
  sqlite: Database.Database;
  db: BetterSQLite3Database;
} {
  const sqlite = new Database(":memory:");
  // All base + recorded tables; the fulltext virtual table is irrelevant here
  // (no searchable fields) and filtered out to keep setup minimal.
  const ddl = generateSqliteDDL(defaultTables).filter(
    (statement) => !statement.includes(defaultTables.fulltextTableName),
  );
  for (const statement of ddl) sqlite.exec(statement);
  return { sqlite, db: drizzle(sqlite) };
}

describe("withRecordedTransaction (adopted-tx recorded capture)", () => {
  let sqlite: Database.Database;
  let db: BetterSQLite3Database;

  beforeEach(() => {
    ({ sqlite, db } = createSqlite());
  });

  // Close in teardown (not at the end of each test body) so an assertion
  // failure mid-test still releases the in-memory connection.
  afterEach(() => {
    sqlite.close();
  });

  it("keeps simultaneous SQLite capture sessions on one Store separate", async () => {
    const second = createSqlite();
    try {
      const store = createHistoryStore(db);
      let ready = 0;
      let releasePeer: (() => void) | undefined;
      const bothReady = new Promise<void>((resolve) => {
        releasePeer = resolve;
      });
      async function waitForPeer(): Promise<void> {
        ready += 1;
        if (ready === 2) releasePeer?.();
        await bothReady;
      }
      sqlite.exec("BEGIN");
      second.sqlite.exec("BEGIN");
      const [firstReceipt, secondReceipt] = await Promise.all([
        store.withRecordedTransaction(db, async (tx) => {
          await waitForPeer();
          return tx.nodes.Person.create({ name: "first" });
        }),
        store.withRecordedTransaction(second.db, async (tx) => {
          await waitForPeer();
          return tx.nodes.Person.create({ name: "second" });
        }),
      ]);
      sqlite.exec("COMMIT");
      second.sqlite.exec("COMMIT");
      expect(firstReceipt.receipt.writes.total).toBe(1);
      expect(secondReceipt.receipt.writes.total).toBe(1);
      const recordedIds = (connection: Database.Database) =>
        connection
          .prepare("SELECT id FROM typegraph_recorded_nodes ORDER BY id")
          .all();
      expect(recordedIds(sqlite)).toEqual([{ id: firstReceipt.result.id }]);
      expect(recordedIds(second.sqlite)).toEqual([
        { id: secondReceipt.result.id },
      ]);
    } finally {
      second.sqlite.close();
    }
  });

  it("returns a requested revision before application SQL in the native transaction", async () => {
    const store = createHistoryStore(db);
    sqlite.exec("CREATE TABLE app_checkpoints (recorded TEXT NOT NULL)");

    sqlite.exec("BEGIN");
    const { receipt } = await store.withRecordedTransaction(db, (tx) => {
      tx.requestRecordedRevision();
      return Promise.resolve();
    });
    const recorded = requireRecordedInstant(
      receipt.recorded,
      "expected requested revision",
    );
    sqlite
      .prepare("INSERT INTO app_checkpoints (recorded) VALUES (?)")
      .run(recorded);
    sqlite.exec("COMMIT");

    expect(
      sqlite.prepare("SELECT recorded FROM app_checkpoints").get(),
    ).toEqual({ recorded });
  });

  it("rolls back an allocated revision and later application SQL with the native transaction", async () => {
    const store = createHistoryStore(db);
    sqlite.exec("CREATE TABLE app_checkpoints (recorded TEXT NOT NULL)");

    sqlite.exec("BEGIN");
    const { receipt } = await store.withRecordedTransaction(db, (tx) => {
      tx.requestRecordedRevision();
      return Promise.resolve();
    });
    const recorded = requireRecordedInstant(
      receipt.recorded,
      "expected requested revision",
    );
    sqlite
      .prepare("INSERT INTO app_checkpoints (recorded) VALUES (?)")
      .run(recorded);
    sqlite.exec("ROLLBACK");

    expect(await store.recordedNow()).toBeUndefined();
    expect(
      sqlite.prepare("SELECT recorded FROM app_checkpoints").all(),
    ).toEqual([]);
  });

  it("captures recorded history through an adopted transaction", async () => {
    const backend = createSqliteBackend(db, {
      executionProfile: { isSync: true },
      tables: defaultTables,
    });
    const store = createAdapterStore(graph, backend, { history: true });

    // The caller owns BEGIN / COMMIT; TypeGraph flushes capture before COMMIT.
    sqlite.exec("BEGIN");
    const {
      result: [alice, bob],
    } = await store.withRecordedTransaction(db, async (tx) => {
      const a = await tx.nodes.Person.create({ name: "Alice" });
      const b = await tx.nodes.Person.create({ name: "Bob" });
      return [a, b] as const;
    });
    sqlite.exec("COMMIT");

    const recordedNow = requireRecordedInstant(
      await store.recordedNow(),
      "expected adopted transaction to write a recorded instant",
    );

    const recorded = store.asOfRecorded(recordedNow);
    const recordedAlice = await recorded.nodes.Person.getById(alice.id);
    const recordedBob = await recorded.nodes.Person.getById(bob.id);
    expect(recordedAlice?.name).toBe("Alice");
    expect(recordedBob?.name).toBe("Bob");
  });

  it("seals the session: a write through the context after the callback returns throws", async () => {
    const backend = createSqliteBackend(db, {
      executionProfile: { isSync: true },
      tables: defaultTables,
    });
    const store = createAdapterStore(graph, backend, { history: true });

    sqlite.exec("BEGIN");
    // Smuggle the transaction context out of the callback. Capture flushed and
    // sealed when the callback resolved, so a further write through this context
    // — which would otherwise commit uncaptured and diverge history from live
    // state — must fail loud rather than silently escape capture.
    const { result: escaped } = await store.withRecordedTransaction(db, (tx) =>
      Promise.resolve(tx),
    );
    await expect(
      escaped.nodes.Person.create({ name: "Escaped" }),
    ).rejects.toThrow(/capture session is sealed/i);
    sqlite.exec("ROLLBACK");

    expect(await store.nodes.Person.find()).toEqual([]);
    expect(await store.recordedNow()).toBeUndefined();
  });

  it("rolls back capture with the caller's transaction", async () => {
    const backend = createSqliteBackend(db, {
      executionProfile: { isSync: true },
      tables: defaultTables,
    });
    const store = createAdapterStore(graph, backend, { history: true });

    sqlite.exec("BEGIN");
    let caught: unknown;
    try {
      await store.withRecordedTransaction(db, async (tx) => {
        await tx.nodes.Person.create({ name: "Doomed" });
        throw new Error("business failure before flush");
      });
    } catch (error) {
      caught = error;
    }
    sqlite.exec("ROLLBACK");

    expect((caught as Error).message).toBe("business failure before flush");
    // Neither the live node nor any recorded clock advance survived.
    expect(await store.nodes.Person.find()).toEqual([]);
    expect(await store.recordedNow()).toBeUndefined();
  });

  it("#930 refuses further TypeGraph calls when a caller-owned recorded callback rejects", async () => {
    const backend = createSqliteBackend(db, {
      executionProfile: { isSync: true },
      tables: defaultTables,
    });
    const store = createAdapterStore(graph, backend, { history: true });
    const plain = createAdapterStore(graph, backend);
    const failure = new Error("caller catches the callback rejection");

    sqlite.exec("BEGIN");
    try {
      // Bind before the rejection to prove already-returned contexts see doom.
      const later = plain.withTransaction(db);
      await expect(
        store.withRecordedTransaction(db, async (tx) => {
          await tx.nodes.Person.create({ name: "Unrecorded" });
          throw failure;
        }),
      ).rejects.toBe(failure);
      expect(sqlite.inTransaction).toBe(true);
      await expect(later.nodes.Person.count()).rejects.toMatchObject({
        code: "TRANSACTION_DOOMED",
        cause: failure,
      });
    } finally {
      sqlite.exec("ROLLBACK");
    }

    expect(await store.nodes.Person.find()).toEqual([]);
    expect(await store.recordedNow()).toBeUndefined();
  });

  it.each(["recorded write", "no-op"] as const)(
    "#930 raw generation: refuses a fresh SQLite adoption after a rejected %s callback until the connection witnesses a new transaction",
    async (variant) => {
      const backend = createSqliteBackend(db, {
        executionProfile: { isSync: true },
        tables: defaultTables,
      });
      const secondWrapper = drizzle(sqlite);
      expect(secondWrapper).not.toBe(db);
      const history = createAdapterStore(graph, backend, { history: true });
      const plain = createAdapterStore(graph, backend);
      const failure = new Error("rejected adoption");
      const expectFreshRefusals = async (): Promise<void> => {
        for (const handle of [db, secondWrapper]) {
          expect(() => plain.withTransaction(handle)).toThrow(
            expect.objectContaining({
              code: "TRANSACTION_DOOMED",
              cause: failure,
              suggestion: expect.stringContaining(
                'accessMode: "read_only"',
              ) as unknown,
            }),
          );
          await expect(
            history.withRecordedTransaction(handle, () => Promise.resolve()),
          ).rejects.toMatchObject({
            code: "TRANSACTION_DOOMED",
            cause: failure,
            suggestion: expect.stringContaining(
              'accessMode: "read_only"',
            ) as unknown,
          });
        }
      };

      sqlite.exec("BEGIN IMMEDIATE");
      try {
        const previous = plain.withTransaction(secondWrapper);
        const previousBackend = backend.adoptTransaction(secondWrapper);
        expect(
          await previousBackend.countNodesByKind({
            graphId: graph.id,
            kind: "Person",
          }),
        ).toBe(0);
        await expect(
          history.withRecordedTransaction(db, async (tx) => {
            if (variant === "recorded write") {
              await tx.nodes.Person.create({ name: "unrecorded" });
            }
            throw failure;
          }),
        ).rejects.toBe(failure);
        await expectFreshRefusals();
        const freshBackend = backend.adoptTransaction(db);
        for (const adopted of [previousBackend, freshBackend]) {
          await expect(
            adopted.countNodesByKind({ graphId: graph.id, kind: "Person" }),
          ).rejects.toMatchObject({
            code: "TRANSACTION_DOOMED",
            cause: failure,
          });
        }

        let ownedCallbackRan = false;
        await expect(
          plain.transaction(() => {
            ownedCallbackRan = true;
            return Promise.resolve();
          }),
        ).rejects.toThrow();
        expect(ownedCallbackRan).toBe(false);
        await expectFreshRefusals();

        // Its raw owner rolled the transaction back, but TypeGraph missed the
        // idle interval. A different Drizzle wrapper cannot establish it.
        sqlite.exec("ROLLBACK");
        sqlite.exec("BEGIN IMMEDIATE");
        await expectFreshRefusals();
        sqlite.exec("ROLLBACK");

        expect(
          await plain.transaction(
            () => Promise.resolve(sqlite.inTransaction),
            variant === "no-op" ? { accessMode: "read_only" } : undefined,
          ),
        ).toBe(true);
        expect(sqlite.inTransaction).toBe(false);

        sqlite.exec("BEGIN IMMEDIATE");
        const { receipt } = await history.withRecordedTransaction(
          secondWrapper,
          (tx) => tx.nodes.Person.create({ name: "next generation" }),
        );
        sqlite.exec("COMMIT");
        expect(receipt.recorded).toBeDefined();
        expect(await plain.nodes.Person.count()).toBe(1);
        await expect(previous.nodes.Person.count()).rejects.toMatchObject({
          code: "TRANSACTION_DOOMED",
          cause: failure,
          suggestion: expect.not.stringContaining(
            'accessMode: "read_only"',
          ) as unknown,
        });
      } finally {
        if (sqlite.inTransaction) sqlite.exec("ROLLBACK");
      }
    },
  );

  it("keeps the poisoned raw SQLite generation when its idle probe fails", async () => {
    const probeFailure = new Error("inTransaction is temporarily unavailable");
    const originalCause = new Error("the raw adoption failed");
    let probeReadsBeforeFailure: number | undefined;
    let failedReads = 0;
    const client = new Proxy(sqlite, {
      get(target, key) {
        if (key === "inTransaction" && probeReadsBeforeFailure !== undefined) {
          if (probeReadsBeforeFailure === 0) {
            failedReads += 1;
            throw probeFailure;
          }
          probeReadsBeforeFailure -= 1;
        }
        const member: unknown = Reflect.get(target, key, target);
        return typeof member === "function" ?
            (...args: readonly unknown[]) =>
              Reflect.apply(member, target, args) as unknown
          : member;
      },
    });
    const first = drizzle(client);
    const second = drizzle(client);
    const backend = createSqliteBackend(first);
    const recorded = createAdapterStore(graph, backend, { history: true });
    const plain = createAdapterStore(graph, backend);
    const expectedDoom = { code: "TRANSACTION_DOOMED", cause: originalCause };

    sqlite.exec("BEGIN IMMEDIATE");
    try {
      await expect(
        recorded.withRecordedTransaction(first, () =>
          Promise.reject(originalCause),
        ),
      ).rejects.toBe(originalCause);
      probeReadsBeforeFailure = 1;
      const refusedWhileUnknown = await recorded
        .withRecordedTransaction(second, () => Promise.resolve("callback ran"))
        .catch((error: unknown) => error);
      expect(failedReads).toBeGreaterThan(0);
      probeReadsBeforeFailure = undefined;

      // A failed probe supplied no evidence that this active transaction ended.
      expect(() => plain.withTransaction(second)).toThrow(
        expect.objectContaining(expectedDoom),
      );
      expect(refusedWhileUnknown).toMatchObject({
        ...expectedDoom,
        suggestion: expect.stringContaining(
          'accessMode: "read_only"',
        ) as unknown,
      });
    } finally {
      sqlite.exec("ROLLBACK");
    }
  });

  it("returns a receipt with the recorded anchor on the history adopted path (#255)", async () => {
    const store = createHistoryStore(db);

    sqlite.exec("BEGIN");
    const { result, receipt } = await store.withRecordedTransaction(
      db,
      async (tx) => {
        const a = await tx.nodes.Person.create({ name: "Alice" });
        await tx.nodes.Person.create({ name: "Bob" });
        return a.id;
      },
    );
    sqlite.exec("COMMIT");

    expect(receipt.writes.nodes).toEqual({ Person: 2 });
    expect(receipt.writes.total).toBe(2);
    const recorded = requireRecordedInstant(
      receipt.recorded,
      "expected the adopted path to surface a recorded anchor",
    );
    // The receipt's anchor reconstructs the belief this transaction produced —
    // the value #255 needs for per-offset replay.
    const reconstructed = store.asOfRecorded(recorded);
    const alice = await reconstructed.nodes.Person.getById(result);
    expect(alice?.name).toBe("Alice");
  });

  it("returns recorded undefined for a read-only callback on the adopted path", async () => {
    const store = createHistoryStore(db);

    sqlite.exec("BEGIN");
    const { result, receipt } = await store.withRecordedTransaction(
      db,
      async (tx) => tx.nodes.Person.count(),
    );
    sqlite.exec("COMMIT");

    expect(result).toBe(0);
    expect(receipt.writes.total).toBe(0);
    expect(receipt.recorded).toBeUndefined();
  });

  it("counts write intents but leaves recorded undefined on a non-history store", async () => {
    const backend = createSqliteBackend(db, {
      executionProfile: { isSync: true },
      tables: defaultTables,
    });
    const store = createAdapterStore(graph, backend);

    sqlite.exec("BEGIN");
    const { result, receipt } = await store.withRecordedTransaction(
      db,
      async (tx) => {
        const alice = await tx.nodes.Person.create({ name: "Alice" });
        return alice.id;
      },
    );
    sqlite.exec("COMMIT");

    expect(receipt.writes.nodes).toEqual({ Person: 1 });
    expect(receipt.writes.total).toBe(1);
    // No history capture: the write intent is still counted, but there is no
    // recorded time to anchor.
    expect(receipt.recorded).toBeUndefined();
    const alice = await store.nodes.Person.getById(result);
    expect(alice?.name).toBe("Alice");
  });

  it("composes an exactly-once in-graph cursor with an attributable projector receipt (#255 + #257)", async () => {
    const backend = createSqliteBackend(db, {
      executionProfile: { isSync: true },
      tables: defaultTables,
    });
    const store = createAdapterStore(composedGraph, backend, { history: true });

    sqlite.exec("BEGIN");
    const { result: projected, receipt } = await store.withRecordedTransaction(
      db,
      async (tx) => {
        // The projector writes through its scoped context; the cursor
        // bookkeeping goes through the outer `tx`, so `projected` attributes
        // only what the projector wrote.
        const scoped = await tx.measure(async (projector) => {
          await projector.nodes.Item.upsertById("item-1", { label: "v1" });
        });
        await tx.nodes.Cursor.upsertById("stream-1", { offset: "001" });
        return scoped;
      },
    );
    sqlite.exec("COMMIT");

    // Scoped receipt: the projector wrote exactly one Item, and a measured scope
    // never carries the recorded instant.
    expect(projected.receipt.writes.nodes).toEqual({ Item: 1 });
    expect(projected.receipt.writes.total).toBe(1);
    expect(projected.receipt.recorded).toBeUndefined();

    // Outer receipt: the whole transaction wrote the Item and the Cursor, and
    // carries the per-transaction replay anchor.
    expect(receipt.writes.nodes).toEqual({ Item: 1, Cursor: 1 });
    expect(receipt.writes.total).toBe(2);
    expect(receipt.recorded).toBeDefined();
  });

  it("detects a dropped change while the cursor still advances (#257)", async () => {
    const backend = createSqliteBackend(db, {
      executionProfile: { isSync: true },
      tables: defaultTables,
    });
    const store = createAdapterStore(composedGraph, backend, { history: true });

    sqlite.exec("BEGIN");
    const { result: projected, receipt } = await store.withRecordedTransaction(
      db,
      async (tx) => {
        // A projector that drops the change: it writes nothing.
        const scoped = await tx.measure(() => Promise.resolve());
        // The consumer's own bookkeeping still advances the cursor.
        await tx.nodes.Cursor.upsertById("stream-1", { offset: "002" });
        return scoped;
      },
    );
    sqlite.exec("COMMIT");

    // The dropped change is detectable: the projector's scoped total is 0 even
    // though the cursor bookkeeping made the outer total non-zero.
    expect(projected.receipt.writes.total).toBe(0);
    expect(receipt.writes.nodes).toEqual({ Cursor: 1 });
    expect(receipt.writes.total).toBe(1);
  });

  it("does not cross-count two concurrent sibling measures (#257)", async () => {
    const backend = createSqliteBackend(db, {
      executionProfile: { isSync: true },
      tables: defaultTables,
    });
    const store = createAdapterStore(composedGraph, backend, { history: true });

    sqlite.exec("BEGIN");
    const { result, receipt } = await store.withRecordedTransaction(
      db,
      async (tx) => {
        // Two sibling scopes whose lifetimes overlap under Promise.all, each
        // writing through its OWN scoped context. A resolution-time model
        // cross-counted — one scope's write leaked into the other's total.
        const [a, b] = await Promise.all([
          tx.measure(async (projector) => {
            await projector.nodes.Item.upsertById("a", { label: "a" });
          }),
          tx.measure(async (projector) => {
            await projector.nodes.Item.upsertById("b", { label: "b" });
          }),
        ]);
        return { a, b };
      },
    );
    sqlite.exec("COMMIT");

    // Each scope counts exactly its own write, and the outer receipt counts
    // both exactly once.
    expect(result.a.receipt.writes.total).toBe(1);
    expect(result.b.receipt.writes.total).toBe(1);
    expect(receipt.writes.nodes).toEqual({ Item: 2 });
    expect(receipt.writes.total).toBe(2);
  });

  it("does not persist an escaped write's live row even if the caller commits (history)", async () => {
    const store = createHistoryStore(db);

    sqlite.exec("BEGIN");
    // Smuggle the context out; capture sealed when the callback resolved.
    const { result: escaped } = await store.withRecordedTransaction(db, (tx) =>
      Promise.resolve(tx),
    );
    // The seal guard must reject BEFORE the live insert runs, so a caller who
    // swallows the error and commits cannot leave an uncaptured row behind.
    await expect(
      escaped.nodes.Person.create({ name: "Escaped" }),
    ).rejects.toThrow(/capture session is sealed/i);
    sqlite.exec("COMMIT");

    // The live write never happened — neither the row nor a recorded instant.
    expect(await store.nodes.Person.find()).toEqual([]);
    expect(await store.recordedNow()).toBeUndefined();
  });

  it("refuses a recorded revision request through a retained sealed context", async () => {
    const store = createHistoryStore(db);

    sqlite.exec("BEGIN");
    const { result: escaped } = await store.withRecordedTransaction(db, (tx) =>
      Promise.resolve(tx),
    );
    expect(() => {
      escaped.requestRecordedRevision();
    }).toThrow(/sealed/i);
    sqlite.exec("COMMIT");

    expect(await store.recordedNow()).toBeUndefined();
  });

  it("seals the receipt-tracked context on the non-history adopted path too", async () => {
    const backend = createSqliteBackend(db, {
      executionProfile: { isSync: true },
      tables: defaultTables,
    });
    const store = createAdapterStore(graph, backend);

    sqlite.exec("BEGIN");
    const { result: escaped, receipt } = await store.withRecordedTransaction(
      db,
      (tx) => Promise.resolve(tx),
    );
    // The receipt is already snapshotted; a write through the retained context
    // must fail loud (before the live insert) rather than persist a row the
    // receipt can never count.
    await expect(
      escaped.nodes.Person.create({ name: "Escaped" }),
    ).rejects.toThrow(/sealed/i);
    sqlite.exec("COMMIT");

    expect(receipt.writes.total).toBe(0);
    expect(await store.nodes.Person.find()).toEqual([]);
  });

  it("does not expose measure on a plain transaction() context", async () => {
    const backend = createSqliteBackend(db, {
      executionProfile: { isSync: true },
      tables: defaultTables,
    });
    const store = createAdapterStore(graph, backend);

    await store.transaction((tx) => {
      // Plain transactions run no recorder, so there is nothing to scope.
      expect("measure" in tx).toBe(false);
      return Promise.resolve();
    });
  });
});

// --- #255 / #257 type-level assertions (fail `pnpm typecheck` on regression) ---
//
// Never invoked: the assertions are checked by `tsc`, and the bodies reference
// `declare`d values that are erased at runtime.
function measureTypeAssertions(
  history: AdapterHistoryStore<typeof graph, unknown>,
  plain: AdapterStore<typeof graph, unknown>,
  externalTx: unknown,
): void {
  // Receipt-enabled contexts expose `measure`; a plain context does not.
  expectTypeOf<MeasurableTransactionContext<typeof graph>>().toHaveProperty(
    "measure",
  );
  expectTypeOf<
    MeasurableAdapterHistoryTransactionContext<typeof graph, unknown>
  >().toHaveProperty("measure");
  expectTypeOf<TransactionContext<typeof graph>>().not.toHaveProperty(
    "measure",
  );

  // Assignability chain: history-measurable ⊑ measurable ⊑ TransactionContext,
  // so a projector helper typed against any of the three accepts the context
  // `withRecordedTransaction` hands it.
  expectTypeOf<
    MeasurableAdapterHistoryTransactionContext<typeof graph, unknown>
  >().toExtend<MeasurableTransactionContext<typeof graph>>();
  expectTypeOf<MeasurableTransactionContext<typeof graph>>().toExtend<
    TransactionContext<typeof graph>
  >();

  // Both adopted overloads now return a TransactionOutcome, and hand a
  // measurable context whose `measure` scopes to a same-kind child context.
  expectTypeOf(
    history.withRecordedTransaction(externalTx, async (tx) => {
      expectTypeOf(tx.measure).toEqualTypeOf<
        ScopedMeasure<
          MeasurableAdapterHistoryTransactionContext<typeof graph, unknown>
        >
      >();
      return tx.nodes.Person.count();
    }),
  ).toEqualTypeOf<Promise<TransactionOutcome<number>>>();

  expectTypeOf(
    plain.withRecordedTransaction(externalTx, async (tx) => {
      expectTypeOf(tx.measure).toEqualTypeOf<
        ScopedMeasure<
          MeasurableAdapterTransactionContext<typeof graph, unknown>
        >
      >();
      return tx.nodes.Person.count();
    }),
  ).toEqualTypeOf<Promise<TransactionOutcome<number>>>();
}
void measureTypeAssertions;
