/**
 * A SQL-mode SQLite backend lends its connection-shared execution adapter to
 * each transaction it opens (`bindTransactionAdapter`: a transaction
 * execution is minted and set on the adapter, and the adapter returns to the
 * execution it rests on when the transaction closes; reproduced here with a
 * bound execution, the transaction backend being a bare object). While the
 * adapter is on loan, nothing reachable from it may run caller SQL as the
 * root execution:
 *
 * - its general `handle` dispatches on the transaction's execution, so after
 *   an untrusted path silently ended the transaction (D2′) a statement sent
 *   through it is refused before the driver and nothing is durable;
 * - its frame entry sends only the named frame statements (BEGIN, BEGIN
 *   IMMEDIATE, COMMIT, ROLLBACK): caller SQL is a compile error and, past
 *   the type checker, a refusal that sends nothing.
 */
import { sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";

import {
  createSqliteExecutionAdapter,
  type SqliteExecutionAdapter,
} from "../../../src/backend/drizzle/execution/sqlite-execution";
import { TransactionDoomedError } from "../../../src/errors";
import { resolveNativeTransactionState } from "../../../src/store/native-transaction-state";
import {
  countedDatabase,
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
    send: (adapter: SqliteExecutionAdapter) => Promise<unknown>;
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
      name: "handle.build",
      send: (adapter) =>
        adapter.handle.build((handle) =>
          handle.insert(LENT_ROWS).values({ id: "build" }),
        ),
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
