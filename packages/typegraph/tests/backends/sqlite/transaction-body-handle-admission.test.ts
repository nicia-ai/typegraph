/**
 * A transaction body receives the Drizzle transaction handle its opener
 * opened, not the transaction execution (design §C deviation (c)): the
 * SQLite Drizzle-mode opener builds its transaction backend over that `tx`
 * (`createTransactionBackend`), whose adapter is minted the transaction's
 * execution. Every statement the body issues on the handle therefore goes
 * through that adapter and is admitted (R1-SPEC D1/D2′).
 *
 * libSQL, Drizzle transaction mode. An untrusted (decorated) member silently
 * ends the engine transaction with a `ROLLBACK` on the driver's own
 * transaction and resolves. Every later statement of the body over its
 * handle (a Store write, the transaction backend's own write, read and raw
 * SQL) must be refused with `TransactionDoomedError` before any statement
 * reaches the driver, and nothing of the transaction is durable.
 */
import {
  createClient,
  type Transaction,
  type TransactionMode,
} from "@libsql/client";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";

import { createStore, defineGraph, defineNode } from "../../../src";
import {
  deriveBackend,
  projectGraphBackend,
} from "../../../src/backend/derive-backend";
import { createLibsqlBackend } from "../../../src/backend/sqlite/libsql";
import type { TransactionBackend } from "../../../src/backend/types";
import { TransactionDoomedError } from "../../../src/errors";
import { sql as portableSql } from "../../../src/query/sql-fragment";
import { asCompiledWriteStatementSql } from "../../../src/query/sql-intent";
import { requireDefined } from "../../../src/utils/presence";
import {
  cleanupTemporaryFiles,
  createTemporaryDbPath,
} from "./libsql-temporary-database";

const BodyItem = defineNode("BodyItem", {
  schema: z.object({ name: z.string() }),
});
const graph = defineGraph({
  id: "tx_body_handle_libsql",
  nodes: { BodyItem: { type: BodyItem } },
  edges: {},
});

afterEach(() => {
  cleanupTemporaryFiles();
});

/** Counts every statement handed to a libSQL transaction from `arm()` on. */
function countTransactionStatements(transaction: Transaction) {
  let armed = false;
  let statements = 0;
  const execute = transaction.execute.bind(transaction);
  const batch = transaction.batch.bind(transaction);
  const executeMultiple = transaction.executeMultiple.bind(transaction);
  Object.assign(transaction, {
    execute: (...args: Parameters<Transaction["execute"]>) => {
      if (armed) statements += 1;
      return execute(...args);
    },
    batch: (...args: Parameters<Transaction["batch"]>) => {
      if (armed) statements += 1;
      return batch(...args);
    },
    executeMultiple: (...args: Parameters<Transaction["executeMultiple"]>) => {
      if (armed) statements += 1;
      return executeMultiple(...args);
    },
  });
  return {
    arm: () => {
      armed = true;
      statements = 0;
    },
    count: () => statements,
  };
}

/** What `start` settles to: `"ran"` or its error, never a throw. */
async function outcome(
  start: () => Promise<unknown> | undefined,
): Promise<unknown> {
  try {
    await requireDefined(start());
    return "ran";
  } catch (error) {
    return error;
  }
}

describe("a SQLite Drizzle-mode transaction body over its handle after a silent end", () => {
  it("refuses every statement before the driver, and nothing is durable", async () => {
    const file = createTemporaryDbPath();
    const client = createClient({ url: `file:${file}` });
    const { backend: root } = await createLibsqlBackend(client);
    await createStore(graph, root).nodes.BodyItem.create(
      { name: "seed" },
      { id: "seed" },
    );

    const opened: Transaction[] = [];
    const openTransaction = (
      Reflect.get(client, "transaction") as (
        mode: TransactionMode,
      ) => Promise<Transaction>
    ).bind(client);
    Object.assign(client, {
      transaction: async (mode: TransactionMode) => {
        const transaction = await openTransaction(mode);
        opened.push(transaction);
        return transaction;
      },
    });

    let silentRollback = false;
    let body: TransactionBackend | undefined;
    const decorated = deriveBackend(projectGraphBackend(root), {
      transaction: (run, options) =>
        root.transaction((raw) => {
          body = raw;
          return run(
            deriveBackend(raw, {
              getNodes: async (graphId, kind, ids) => {
                const rows = await requireDefined(raw.getNodes)(
                  graphId,
                  kind,
                  ids,
                );
                await requireDefined(opened.at(-1)).execute("ROLLBACK");
                silentRollback = true;
                return rows;
              },
            }),
          );
        }, options),
    });

    const refusals: unknown[] = [];
    let statementsAfterEnd = -1;
    const result = await createStore(graph, decorated)
      .transaction(async (tx) => {
        await tx.nodes.BodyItem.create({ name: "inside" }, { id: "inside" });
        await tx.backend.getNodes?.(graph.id, "BodyItem", ["missing"]);
        const handle = requireDefined(body);
        const driver = countTransactionStatements(
          requireDefined(opened.at(-1)),
        );
        driver.arm();
        refusals.push(
          await outcome(() =>
            tx.nodes.BodyItem.create({ name: "later" }, { id: "later" }),
          ),
          await outcome(() =>
            handle.insertNode({
              graphId: graph.id,
              kind: "BodyItem",
              id: "raw-later",
              props: { name: "raw-later" },
            }),
          ),
          await outcome(() =>
            handle.getNodes?.(graph.id, "BodyItem", ["inside"]),
          ),
          await outcome(() =>
            handle.executeStatement?.(
              asCompiledWriteStatementSql(
                portableSql`DELETE FROM typegraph_nodes WHERE graph_id = ${graph.id}`,
              ),
            ),
          ),
        );
        statementsAfterEnd = driver.count();
      })
      .then(
        () => "committed" as const,
        (error: unknown) => error,
      );

    expect(silentRollback).toBe(true);
    expect(refusals).toHaveLength(4);
    for (const refusal of refusals) {
      expect(refusal).toBeInstanceOf(TransactionDoomedError);
    }
    expect(statementsAfterEnd).toBe(0);
    expect(result).not.toBe("committed");
    const durable = await client.execute(
      "SELECT id FROM typegraph_nodes WHERE graph_id = 'tx_body_handle_libsql' ORDER BY id",
    );
    expect(durable.rows.map((row) => row["id"])).toEqual(["seed"]);
    client.close();
  });
});
