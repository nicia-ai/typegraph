import type BetterSqlite3 from "better-sqlite3";
import { describe, expect, it } from "vitest";

import { createLocalSqliteBackend } from "../../../src/backend/sqlite/local";
import type { TransactionBackend } from "../../../src/backend/types";
import { requireDefined } from "../../../src/utils/presence";

describe("SQLite transaction catalog lifetime", () => {
  for (const ending of ["commit", "rollback"] as const) {
    it(`refuses a captured catalog probe after ${ending}, including during a later transaction`, async () => {
      const { backend, db } = createLocalSqliteBackend();
      const sqlite = (db as unknown as { $client: BetterSqlite3.Database })
        .$client;
      const originalPrepare = sqlite.prepare.bind(sqlite);
      let dispatches = 0;
      Object.defineProperty(sqlite, "prepare", {
        configurable: true,
        value: (sqlText: string) => {
          const statement = originalPrepare(sqlText);
          return new Proxy(statement, {
            get(target, property) {
              const value: unknown = Reflect.get(target, property);
              if (
                (property === "all" || property === "run") &&
                typeof value === "function"
              ) {
                return (...params: unknown[]) => {
                  dispatches += 1;
                  return Reflect.apply(value, target, params) as unknown;
                };
              }
              return typeof value === "function" ?
                  (...params: unknown[]) =>
                    Reflect.apply(value, target, params) as unknown
                : value;
            },
          });
        },
      });
      let capturedCatalog: TransactionBackend["catalog"] | undefined;
      try {
        const first = backend.transaction(async (tx) => {
          capturedCatalog = tx.catalog;
          expect(
            await requireDefined(tx.catalog).tableExists("typegraph_nodes"),
          ).toBe(true);
          if (ending === "rollback") throw new Error("rollback requested");
        });
        const firstOutcome = await first.then(
          () => "committed",
          (error: unknown) =>
            error instanceof Error ? error.message : "unknown refusal",
        );
        expect(firstOutcome).toBe(
          ending === "rollback" ? "rollback requested" : "committed",
        );

        const staleCatalog = requireDefined(capturedCatalog);
        async function staleProbe(): Promise<string> {
          return staleCatalog.tableExists("typegraph_nodes").then(
            () => "ran",
            (error: unknown) =>
              (
                error instanceof Error &&
                "code" in error &&
                error.code === "TRANSACTION_CLOSED"
              ) ?
                "transaction closed"
              : "wrong refusal",
          );
        }
        const beforeAfterEnd = dispatches;
        const afterEnd = await staleProbe();
        const afterEndDispatches = dispatches - beforeAfterEnd;
        const insideNext = await backend.transaction(async (second) => {
          expect(
            await requireDefined(second.catalog).tableExists("typegraph_nodes"),
          ).toBe(true);
          const beforeStale = dispatches;
          const outcome = await staleProbe();
          expect(dispatches - beforeStale).toBe(0);
          return outcome;
        });
        expect({ afterEnd, insideNext }).toEqual({
          afterEnd: "transaction closed",
          insideNext: "transaction closed",
        });
        expect(afterEndDispatches).toBe(0);
      } finally {
        await backend.close();
      }
    });
  }
});
