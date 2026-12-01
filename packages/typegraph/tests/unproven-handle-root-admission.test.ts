/**
 * Backends built over ONE caller's transaction handle whose driver proves no
 * native transaction share the handle's savepoint units.
 *
 * A `sqlite-proxy` transaction object identifies no native transaction: it
 * names no connection the engine can detect and pins no per-transaction
 * handle (`src/backend/native-transaction-handle.ts`). Two such handles are
 * never joined. The exact same handle object is: every statement a backend
 * built over it issues runs on it, inside whatever savepoint is open there.
 * So a unit one backend holds open on the handle refuses a call of any
 * backend built over that same object, the unit's own backend included, and
 * a backend built over the unit's own savepoint handle runs inside the unit
 * and is not refused (`src/store/root-savepoint-units.ts`).
 */
import { drizzle as drizzleSqliteProxy } from "drizzle-orm/sqlite-proxy";
import { describe, expect, it } from "vitest";

import { createSqliteBackend } from "../src/backend/sqlite";
import type { AdapterBackend } from "../src/backend/types";
import {
  type Refusal,
  refusalOf,
  SAVEPOINT_OPEN_REFUSAL,
} from "./backends/integration/transaction-session-hazards";

/** A proxy database whose far side answers every statement with no rows. */
function proxyDatabase(statements: string[]) {
  return drizzleSqliteProxy((text) => {
    statements.push(text);
    return Promise.resolve({ rows: [] });
  });
}

function overHandle(handle: unknown): AdapterBackend<unknown> {
  return createSqliteBackend(handle as never, {
    executionProfile: { transactionMode: "drizzle" },
  }) as AdapterBackend<unknown>;
}

/** A point read: one statement, admitted as a read. */
function readThrough(backend: AdapterBackend<unknown>): Promise<Refusal> {
  return refusalOf(backend.getNode("g", "Person", "p1"));
}

describe("a caller's transaction handle that proves no native transaction", () => {
  it("refuses a call of any backend over the same handle object inside a unit, before any statement", async () => {
    const statements: string[] = [];
    const db = proxyDatabase(statements);
    let observed: Record<string, unknown> = {};
    await db.transaction(async (tx) => {
      const first = overHandle(tx);
      const second = overHandle(tx);
      await first.transactionWithNative(async (_target, savepoint) => {
        const mark = statements.length;
        const sameBackend = await readThrough(first);
        const sameHandle = await readThrough(second);
        const refusedStatements = statements.length - mark;
        const insideUnit = await readThrough(overHandle(savepoint));
        observed = {
          sameBackend,
          sameHandle,
          refusedStatements,
          insideUnit,
        };
      });
    });
    expect(observed).toEqual({
      sameBackend: SAVEPOINT_OPEN_REFUSAL,
      sameHandle: SAVEPOINT_OPEN_REFUSAL,
      refusedStatements: 0,
      insideUnit: { fulfilled: true },
    });
  });

  it("joins no other handle object: a backend over another transaction is not refused", async () => {
    const outer = proxyDatabase([]);
    const other = proxyDatabase([]);
    let observed: Refusal = "never called";
    await outer.transaction(async (tx) => {
      await other.transaction(async (otherTx) => {
        await overHandle(tx).transactionWithNative(async () => {
          observed = await readThrough(overHandle(otherTx));
        });
      });
    });
    expect(observed).toEqual({ fulfilled: true });
  });
});
