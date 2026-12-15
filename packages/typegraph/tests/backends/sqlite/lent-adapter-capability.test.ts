/**
 * A SQL-mode SQLite backend lends its connection-shared execution adapter to
 * each transaction it opens (`lendSqliteAdapter`: a transaction execution
 * is minted and set on the adapter, and the adapter returns to the execution
 * it rests on when the loan is released; reproduced here with a bound
 * execution, the transaction backend being a bare object). While the adapter
 * is on loan, nothing reachable from it may run caller SQL as the root
 * execution, and the loan's own surface never outlives its transaction:
 *
 * - its general `handle` dispatches on the transaction's execution, so after
 *   an untrusted path silently ended the transaction (D2′) a statement sent
 *   through it is refused before the driver and nothing is durable;
 * - its frame entry sends only the named frame statements (BEGIN, BEGIN
 *   IMMEDIATE, COMMIT, ROLLBACK): caller SQL is a compile error and, past
 *   the type checker, a refusal that sends nothing;
 * - the loan's own surface (what the transaction backend runs on) is fixed
 *   on the transaction's execution: once the loan is released it sends
 *   nothing, neither on the root execution nor while the adapter dispatches
 *   on a later transaction, and it has no frame entry at all.
 */
import { eq, sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";

import {
  createSqliteExecutionAdapter,
  lendSqliteAdapter,
  type SqliteDispatchAdapter,
} from "../../../src/backend/drizzle/execution/sqlite-execution";
import { TransactionDoomedError } from "../../../src/errors";
import { resolveNativeTransactionState } from "../../../src/store/native-transaction-state";
import {
  type CountedDatabase,
  countedDatabase,
  insertText,
  lend,
  LENT_ROWS,
  lentAfterSilentEnd,
} from "./lent-adapter-fixture";

async function refusalOf(send: () => Promise<unknown>): Promise<unknown> {
  try {
    await send();
    return undefined;
  } catch (error) {
    return error;
  }
}

describe("a SQLite execution adapter on loan to a transaction", () => {
  const HANDLE_ROUTES: readonly Readonly<{
    name: string;
    send: (adapter: SqliteDispatchAdapter) => Promise<unknown>;
  }>[] = [
    {
      name: "handle.run",
      send: (adapter) =>
        adapter.handle.run(sql`INSERT INTO lent_rows (id) VALUES ('run')`),
    },
    {
      name: "handle.all",
      send: (adapter) =>
        adapter.handle.all(
          sql`INSERT INTO lent_rows (id) VALUES ('all') RETURNING id`,
        ),
    },
    {
      name: "handle.insert",
      send: (adapter) =>
        adapter.handle.insert({ into: LENT_ROWS, values: { id: "insert" } }),
    },
  ];

  for (const route of HANDLE_ROUTES) {
    it(`refuses ${route.name} after a silent end, sending nothing`, async () => {
      const { adapter, close, sent, durableIds } = lentAfterSilentEnd();

      const refusal = await refusalOf(() => route.send(adapter));

      expect(refusal).toBeInstanceOf(TransactionDoomedError);
      expect(sent).toEqual([]);
      expect(durableIds()).toEqual([]);
      close();
    });
  }

  it("sends caller SQL through the frame entry never: a refusal before the driver", async () => {
    const { adapter, close, sent, durableIds } = lentAfterSilentEnd();

    const refusal = await refusalOf(() =>
      adapter.runFrame(
        // @ts-expect-error -- the frame entry takes a named frame statement only.
        sql`INSERT INTO lent_rows (id) VALUES ('frame')`,
      ),
    );

    expect(refusal).toBeInstanceOf(Error);
    expect(sent).toEqual([]);
    expect(durableIds()).toEqual([]);
    close();
  });

  it("still frames the transaction with the named statements, on the resting execution", async () => {
    const { db, sqlite, durableIds } = countedDatabase();
    const adapter = createSqliteExecutionAdapter(db);
    await adapter.runFrame("BEGIN IMMEDIATE");
    const close = lend(adapter, resolveNativeTransactionState({}), () =>
      Reflect.get(sqlite, "inTransaction"),
    );
    await adapter.handle.run(sql`INSERT INTO lent_rows (id) VALUES ('kept')`);
    close();
    await adapter.runFrame("COMMIT");

    expect(durableIds()).toEqual(["kept"]);
  });
});

/**
 * Every route on which a transaction's own surface sends a statement: its
 * handle, its statements and its prepared statements.
 */
const SURFACE_ROUTES: readonly Readonly<{
  name: string;
  send: (adapter: SqliteDispatchAdapter, id: string) => Promise<unknown>;
}>[] = [
  {
    name: "handle.run",
    send: (adapter, id) => adapter.handle.run(sql.raw(insertText(id))),
  },
  {
    name: "handle.all",
    send: (adapter, id) =>
      adapter.handle.all(sql.raw(`${insertText(id)} RETURNING id`)),
  },
  {
    name: "handle.insert",
    send: (adapter, id) =>
      adapter.handle.insert({ into: LENT_ROWS, values: { id } }),
  },
  {
    name: "handle.select",
    send: (adapter, id) =>
      adapter.handle.select({ from: LENT_ROWS, where: eq(LENT_ROWS.id, id) }),
  },
  {
    name: "handle.deleteFrom",
    send: (adapter, id) =>
      adapter.handle.deleteFrom({
        from: LENT_ROWS,
        where: eq(LENT_ROWS.id, id),
      }),
  },
  {
    name: "execute",
    send: (adapter, id) =>
      adapter.execute(sql.raw(`${insertText(id)} RETURNING id`)),
  },
  {
    name: "runDrizzle",
    send: (adapter, id) => adapter.runDrizzle(sql.raw(insertText(id))),
  },
  {
    name: "executeCompiledRun",
    send: (adapter, id) =>
      Promise.resolve().then(() =>
        adapter.executeCompiledRun?.(adapter.compile(sql.raw(insertText(id)))),
      ),
  },
  {
    name: "prepare().execute",
    send: (adapter, id) =>
      Promise.resolve().then(() =>
        adapter.prepare?.(`${insertText(id)} RETURNING id`).execute([]),
      ),
  },
];

describe("a transaction's loan of a connection-shared SQLite adapter", () => {
  it("admits a handle captured before the loan through the loan's transaction", async () => {
    const { db, sqlite, sent, durableIds } = countedDatabase();
    const adapter = createSqliteExecutionAdapter(db);
    // Captured while the adapter rests on the root execution.
    const general = adapter.handle;
    sqlite.exec("BEGIN IMMEDIATE");
    const native = resolveNativeTransactionState({});
    const close = lend(adapter, native, () =>
      Reflect.get(sqlite, "inTransaction"),
    );
    // An untrusted path ran on the transaction and ended it on its own.
    native.untrustedRan = true;
    sqlite.exec("ROLLBACK");
    sent.length = 0;

    const refusal = await refusalOf(() =>
      general.run(sql.raw(insertText("captured-before"))),
    );
    close();

    const sentBeforeRead = [...sent];
    expect(refusal).toBeInstanceOf(TransactionDoomedError);
    expect({ sent: sentBeforeRead, durable: durableIds() }).toEqual({
      sent: [],
      durable: [],
    });
  });

  it("refuses a released loan's surface, on root and on a later transaction alike", async () => {
    const { db, sqlite, sent, durableIds } = countedDatabase();
    const adapter = createSqliteExecutionAdapter(db);
    sent.length = 0;
    // Transaction A's loan; its surface and handle are retained past it.
    const loanA = lendSqliteAdapter(adapter);
    const retained = loanA.adapter;
    const retainedHandle = retained.handle;
    loanA.release();

    // After A, with the shared adapter back on the root execution.
    const afterA = await Promise.all(
      SURFACE_ROUTES.map(async (route) => [
        route.name,
        await refusalOf(() => route.send(retained, `after-a-${route.name}`)),
      ]),
    );

    // Transaction B on the same connection: the shared adapter now
    // dispatches on B's execution, which admits.
    sqlite.exec("BEGIN IMMEDIATE");
    const closeB = lend(adapter, resolveNativeTransactionState({}), () =>
      Reflect.get(sqlite, "inTransaction"),
    );
    const duringB = await Promise.all(
      SURFACE_ROUTES.map(async (route) => [
        route.name,
        await refusalOf(() => route.send(retained, `during-b-${route.name}`)),
      ]),
    );
    const retainedHandleDuringB = await refusalOf(() =>
      retainedHandle.run(sql.raw(insertText("retained-handle"))),
    );
    // Positive control: the shared adapter's own handle is B's.
    await adapter.handle.run(sql.raw(insertText("through-b")));
    closeB();
    sqlite.exec("COMMIT");

    // Every route of the retained surface was refused, after A and in B.
    expect(
      [...afterA, ...duringB]
        .filter(([, refusal]) => !(refusal instanceof Error))
        .map(([name]) => name),
    ).toEqual([]);
    expect(retainedHandleDuringB).toBeInstanceOf(Error);
    expect(sent).toEqual([insertText("through-b")]);
    expect(durableIds()).toEqual(["through-b"]);
  });

  it("refuses to lend a shared adapter still on loan, and starts each loan from the resting execution", async () => {
    const { db, sqlite, durableIds } = countedDatabase();
    const adapter = createSqliteExecutionAdapter(db);
    const first = lendSqliteAdapter(adapter);
    expect(() => lendSqliteAdapter(adapter)).toThrow(
      "still on loan to another",
    );
    first.release();
    // Released twice: the second release changes nothing.
    first.release();
    const second = lendSqliteAdapter(adapter);
    second.release();

    // Back on the root execution: the adapter's own statements run.
    await adapter.handle.run(sql.raw(insertText("root-after-loans")));
    expect(Reflect.get(sqlite, "inTransaction")).toBe(false);
    expect(durableIds()).toEqual(["root-after-loans"]);
  });
});

/**
 * Calls every function member of `handle` with a callback that, when it is
 * handed anything able to build a Drizzle insert, executes one itself at
 * once (`.run()`), outside any admission, and hands back a builder for the
 * dispatcher to await. Returns the names of the members whose callback was
 * handed such a value. A member that hands out an executable handle lets the
 * callback write without the execution's authority; no member may.
 */
async function smuggleThrough(
  handle: object,
  id: string,
): Promise<readonly string[]> {
  const handedExecutable: string[] = [];
  const names = new Set<string>();
  for (
    let level: object | null = handle;
    level !== null && level !== Object.prototype;
    level = Reflect.getPrototypeOf(level)
  ) {
    for (const name of Object.getOwnPropertyNames(level)) names.add(name);
  }
  for (const name of [...names].toSorted()) {
    const member: unknown = Reflect.get(handle, name);
    if (typeof member !== "function" || name === "constructor") continue;
    const smuggler = (handed: unknown): unknown => {
      if (
        typeof handed !== "object" ||
        handed === null ||
        typeof Reflect.get(handed, "insert") !== "function"
      ) {
        return undefined;
      }
      handedExecutable.push(name);
      const executable = handed as CountedDatabase["db"];
      executable
        .insert(LENT_ROWS)
        .values({ id: `${id}-${name}` })
        .run();
      return executable.select().from(LENT_ROWS);
    };
    await refusalOf(() =>
      Promise.resolve().then(
        () => Reflect.apply(member, handle, [smuggler]) as unknown,
      ),
    );
  }
  return handedExecutable;
}

describe("a handle surface hands no callback an executable handle", () => {
  it("writes nothing through any handle member after a silent end under D2′", async () => {
    const { adapter, close, durableIds } = lentAfterSilentEnd();

    const handed = await smuggleThrough(adapter.handle, "after-silent-end");
    close();

    expect({ handed, durable: durableIds() }).toEqual({
      handed: [],
      durable: [],
    });
  });

  it("writes nothing through a handle retained after its loan is released", async () => {
    const { db, durableIds } = countedDatabase();
    const adapter = createSqliteExecutionAdapter(db);
    const loanA = lendSqliteAdapter(adapter);
    const retainedHandle = loanA.adapter.handle;
    loanA.release();

    const handed = await smuggleThrough(retainedHandle, "after-close");

    expect({ handed, durable: durableIds() }).toEqual({
      handed: [],
      durable: [],
    });
  });

  it("writes nothing into a later loan B through loan A's retained handle", async () => {
    const { db, sqlite, durableIds } = countedDatabase();
    const adapter = createSqliteExecutionAdapter(db);
    const loanA = lendSqliteAdapter(adapter);
    const retainedHandle = loanA.adapter.handle;
    loanA.release();

    sqlite.exec("BEGIN IMMEDIATE");
    const closeB = lend(adapter, resolveNativeTransactionState({}), () =>
      Reflect.get(sqlite, "inTransaction"),
    );
    const handed = await smuggleThrough(retainedHandle, "a-in-b");
    // Positive control: B's own statement through the shared handle.
    await adapter.handle.run(sql.raw(insertText("b-own")));
    closeB();
    sqlite.exec("COMMIT");

    expect({ handed, durable: durableIds() }).toEqual({
      handed: [],
      durable: ["b-own"],
    });
  });
});
