/**
 * A transaction body receives the Drizzle transaction handle its opener
 * opened, not the transaction execution (design §C deviation (c)): the
 * PostgreSQL opener builds its transaction backend over that `tx`, whose
 * adapters admit through the transaction's execution. Every statement the
 * body issues on the handle therefore goes through an admitted adapter
 * (R1-SPEC D1/D2′).
 *
 * PGlite. An untrusted (decorated) member runs a statement of its own that
 * the engine fails (division by zero aborts the PostgreSQL transaction),
 * swallows the failure and resolves. The admitted dispatch records the
 * engine-reported abort in the driver's own turn (D3), so every later
 * statement of the body over its handle (a Store write, the transaction
 * backend's own write, read and raw SQL) must be refused with
 * `TransactionDoomedError` before any statement reaches the driver, and
 * nothing of the transaction is durable.
 *
 * Residual (outside #1047, tracked as tg-z4j4): caller-issued transaction
 * control on a PostgreSQL handle. An untrusted member that ends the
 * transaction through PGlite's own transaction client (`rollback()`) is not
 * observed before the next dispatch of an opened transaction; the second case
 * pins only the externally observable outcome (refused, nothing durable), not
 * where the refusal happens.
 */
import { PGlite, type Transaction } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";

import { createStore, defineGraph, defineNode } from "../src";
import {
  deriveBackend,
  projectGraphBackend,
} from "../src/backend/derive-backend";
import { createPostgresBackend } from "../src/backend/postgres";
import type { TransactionBackend } from "../src/backend/types";
import { TransactionDoomedError } from "../src/errors";
import { sql as portableSql } from "../src/query/sql-fragment";
import {
  asCompiledReadRowsSql,
  asCompiledWriteStatementSql,
} from "../src/query/sql-intent";
import { requireDefined } from "../src/utils/presence";

const BodyItem = defineNode("BodyItem", {
  schema: z.object({ name: z.string() }),
});
const graph = defineGraph({
  id: "tx_body_handle_pglite",
  nodes: { BodyItem: { type: BodyItem } },
  edges: {},
});

let client: PGlite;
const opened: Transaction[] = [];

beforeAll(async () => {
  client = await PGlite.create();
  const root = createPostgresBackend(drizzle(client));
  await requireDefined(root.bootstrapTables)();
  await createStore(graph, root).nodes.BodyItem.create(
    { name: "seed" },
    { id: "seed" },
  );
  const openTransaction = client.transaction.bind(client);
  client.transaction = <T>(
    callback: (transaction: Transaction) => Promise<T>,
  ) =>
    openTransaction((transaction) => {
      opened.push(transaction);
      return callback(transaction);
    });
});

afterAll(async () => {
  await client.close();
});

/** Counts every statement handed to a PGlite transaction from `arm()` on. */
function countTransactionStatements(transaction: Transaction) {
  let statements = 0;
  const query = transaction.query.bind(transaction);
  const exec = transaction.exec.bind(transaction);
  const tagged = transaction.sql.bind(transaction);
  Object.assign(transaction, {
    query: (...args: Parameters<Transaction["query"]>) => {
      statements += 1;
      return query(...args);
    },
    exec: (...args: Parameters<Transaction["exec"]>) => {
      statements += 1;
      return exec(...args);
    },
    sql: (...args: Parameters<Transaction["sql"]>) => {
      statements += 1;
      return tagged(...args);
    },
  });
  return () => statements;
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

type Ending = "engine abort" | "caller rollback (residual)";

async function runBodyAfter(ending: Ending) {
  const root = createPostgresBackend(drizzle(client));
  let memberEnded = false;
  let memberFailure: unknown;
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
              if (ending === "engine abort") {
                memberFailure = await raw
                  .execute(asCompiledReadRowsSql(portableSql`SELECT 1 / 0`))
                  .then(
                    () => "ran" as const,
                    (error: unknown) => error,
                  );
              } else {
                await requireDefined(opened.at(-1)).rollback();
              }
              memberEnded = true;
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
      const statements = countTransactionStatements(
        requireDefined(opened.at(-1)),
      );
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
      statementsAfterEnd = statements();
    })
    .then(
      () => "committed" as const,
      (error: unknown) => error,
    );
  const durable = await client.query<{ id: string }>(
    "SELECT id FROM typegraph_nodes WHERE graph_id = 'tx_body_handle_pglite' ORDER BY id",
  );
  return {
    memberEnded,
    memberFailure,
    refusals,
    statementsAfterEnd,
    result,
    durable: durable.rows.map((row) => row.id),
  };
}

describe("a PostgreSQL transaction body over its handle after an untrusted member", () => {
  it("refuses every statement before the driver after an engine-reported abort, and nothing is durable", async () => {
    const run = await runBodyAfter("engine abort");
    expect(run.memberEnded).toBe(true);
    expect(run.memberFailure).toBeInstanceOf(Error);
    expect(run.refusals).toHaveLength(4);
    for (const refusal of run.refusals) {
      expect(refusal).toBeInstanceOf(TransactionDoomedError);
    }
    expect(run.statementsAfterEnd).toBe(0);
    expect(run.result).not.toBe("committed");
    expect(run.durable).toEqual(["seed"]);
  });

  it("residual: refuses every statement after a caller rollback through the driver's transaction client, and nothing is durable", async () => {
    const run = await runBodyAfter("caller rollback (residual)");
    expect(run.memberEnded).toBe(true);
    expect(run.refusals).toHaveLength(4);
    for (const refusal of run.refusals) {
      expect(refusal).toBeInstanceOf(Error);
    }
    expect(run.result).not.toBe("committed");
    expect(run.durable).toEqual(["seed"]);
  });
});
