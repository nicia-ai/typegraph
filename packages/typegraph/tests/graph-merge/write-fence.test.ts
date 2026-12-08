import { describe, expect, it } from "vitest";

import { postgresFenceSql } from "../../src/backend/drizzle/postgres-fence-sql";
import {
  type GraphCommandPort,
  type TransactionBackend,
} from "../../src/backend/types";
import { StaleVersionError } from "../../src/errors";
import { BaseVersionMismatchError } from "../../src/graph-merge/errors";
import {
  enterOperation,
  openTransactionSession,
} from "../../src/store/operation-scope";
import { lockStoreWriteFence } from "../../src/store/operations/write-fence-prelude";

/**
 * The transaction's command port. A graph-write fence mints its coordination
 * against the port, so a transaction without one is refused before its fence
 * statement; no command runs in these cases.
 */
const UNUSED_COMMAND_PORT: GraphCommandPort = {
  session: "transaction",
  execute: () =>
    Promise.reject(new Error("graph-merge write fence cases run no command")),
};

function makeBackend(
  events: string[],
  staleSchema = false,
): TransactionBackend {
  return {
    dialect: "postgres",
    capabilities: {
      execution: {
        interactiveTransactions: true,
        atomicBatch: "none",
        unitOfWork: "interactive",
      },
      writeFence: { mechanism: "advisory", drain: "table-lock" },
    },
    fenceSql: postgresFenceSql,
    commands: UNUSED_COMMAND_PORT,
    lockSchemaVersionForWrite: async () => {
      events.push("schema");
      if (staleSchema) {
        throw new StaleVersionError({
          graphId: "merge-fence",
          expected: 3,
          actual: 4,
        });
      }
    },
    execute: async () => {
      events.push("graph");
      return [{ transaction_isolation: "read committed" }];
    },
  } as unknown as TransactionBackend;
}

describe("graph-merge write fences", () => {
  it("acquires the schema fence before the graph lock", async () => {
    const events: string[] = [];
    await lockStoreWriteFence(
      enterOperation(openTransactionSession(makeBackend(events), "adopted")),
      {
        graphId: "merge-fence",
        schemaVersion: 3,
        graphLock: "required",
        staleSchemaError: (cause) =>
          new BaseVersionMismatchError("schema moved", { cause }),
      },
    );
    expect(events).toEqual(["schema", "graph"]);
  });

  it("translates a stale schema without acquiring the graph lock", async () => {
    const events: string[] = [];
    const backend = makeBackend(events, true);

    await expect(
      lockStoreWriteFence(
        enterOperation(openTransactionSession(backend, "adopted")),
        {
          graphId: "merge-fence",
          schemaVersion: 3,
          graphLock: "required",
          staleSchemaError: (cause) =>
            new BaseVersionMismatchError("schema moved", { cause }),
        },
      ),
    ).rejects.toBeInstanceOf(BaseVersionMismatchError);
    expect(events).toEqual(["schema"]);
  });

  it("can fence schema-managed writes without taking the revision graph lock", async () => {
    const events: string[] = [];
    await lockStoreWriteFence(
      enterOperation(openTransactionSession(makeBackend(events), "adopted")),
      {
        graphId: "merge-fence",
        schemaVersion: 3,
        graphLock: "not-required",
        staleSchemaError: (cause) =>
          new BaseVersionMismatchError("schema moved", { cause }),
      },
    );
    expect(events).toEqual(["schema"]);
  });
});
