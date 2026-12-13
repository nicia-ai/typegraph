import { describe, expect, it } from "vitest";

import { createLocalSqliteBackend } from "../../../src/backend/sqlite/local";
import type { TransactionBackend } from "../../../src/backend/types";
import { requireDefined } from "../../../src/utils/presence";

describe("SQLite transaction catalog lifetime", () => {
  for (const ending of ["commit", "rollback"] as const) {
    it(`refuses a captured catalog probe after ${ending}, including during a later transaction`, async () => {
      const { backend } = createLocalSqliteBackend();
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
        const afterEnd = await staleProbe();
        const insideNext = await backend.transaction(async (second) => {
          expect(
            await requireDefined(second.catalog).tableExists("typegraph_nodes"),
          ).toBe(true);
          return staleProbe();
        });
        expect({ afterEnd, insideNext }).toEqual({
          afterEnd: "transaction closed",
          insideNext: "transaction closed",
        });
      } finally {
        await backend.close();
      }
    });
  }
});
