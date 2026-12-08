/**
 * The write gateway over a PostgreSQL transaction session, the one engine
 * whose sessions declare exact-session atomic batches: both gateway layers
 * keep the session's capabilities and re-register its atomic evidence, so a
 * Store call through a gateway keeps the fused atomic path it had before.
 * Its statement classes hold on the engine whose reads can lock and whose
 * iterative algorithms write real temporary tables.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";

import { resolveAtomicMutationPrograms } from "../src/backend/capabilities/atomic-mutation-program";
import { resolveRegisteredAtomicSqlBatchExecutor } from "../src/backend/capabilities/atomic-sql-program";
import {
  createLocalPgliteBackend,
  type LocalPgliteBackendResult,
} from "../src/backend/postgres/pglite";
import type { StatementClass } from "../src/backend/statement-class";
import { observeGatewayDispatches } from "../src/backend/transaction-gateway";
import { defineEdge, defineGraph, defineNode } from "../src/core";
import { sql } from "../src/query/sql-fragment";
import {
  asCompiledRowsSql,
  asCompiledSelectSql,
} from "../src/query/sql-intent";
import {
  enterOperation,
  observeOperationEffectMarks,
  openTransactionSession,
  operationEffectMarks,
  type OperationEntry,
  type StoreTransactionBackend,
} from "../src/store/operation-scope";
import { createInitializedStore } from "./test-utils";

const Person = defineNode("Person", {
  schema: z.object({ name: z.string() }),
});
const knows = defineEdge("knows", {
  schema: z.object({ since: z.string() }),
});
const graph = defineGraph({
  id: "transaction_gateway_pglite",
  nodes: { Person: { type: Person } },
  edges: { knows: { type: knows, from: [Person], to: [Person] } },
});

/** Every root call the gateway charged while `run` ran, with its final marks. */
async function chargedRoots(
  run: () => Promise<unknown>,
): Promise<readonly number[]> {
  const roots = new Set<OperationEntry>();
  const restore = observeOperationEffectMarks((root) => {
    roots.add(root);
  });
  try {
    await run();
  } finally {
    restore();
  }
  return [...roots].map((root) => operationEffectMarks(root));
}

/** The class of every dispatch the gateway classified while `run` ran. */
async function dispatchedClasses(
  run: () => Promise<unknown>,
): Promise<readonly StatementClass[]> {
  const classes: StatementClass[] = [];
  const restore = observeGatewayDispatches((dispatch) => {
    classes.push(dispatch.statementClass);
  });
  try {
    await run();
  } finally {
    restore();
  }
  return classes;
}

describe("the write gateway over a PostgreSQL transaction session", () => {
  let local: LocalPgliteBackendResult;

  beforeAll(async () => {
    local = await createLocalPgliteBackend({ vector: false });
  });

  afterAll(async () => {
    await local.backend.close();
  });

  it("keeps the session's capabilities and its atomic registration on both layers", async () => {
    await local.backend.transaction((transaction) => {
      expect(transaction.capabilities.execution.atomicBatch).toBe("session");
      expect(
        Object.keys(resolveAtomicMutationPrograms(transaction) ?? {}),
      ).not.toEqual([]);
      const session = openTransactionSession(
        transaction as unknown as StoreTransactionBackend,
        "adopted",
      );
      const operation = enterOperation(session);
      const layers = {
        call: operation.backend,
        control: operation.control,
      };

      for (const [layer, backend] of Object.entries(layers)) {
        expect(backend.capabilities, `${layer} capabilities`).toEqual(
          transaction.capabilities,
        );
        expect(
          resolveRegisteredAtomicSqlBatchExecutor(backend),
          `${layer} atomic batch`,
        ).toBeTypeOf("function");
        expect(
          Object.keys(resolveAtomicMutationPrograms(backend) ?? {}).toSorted(),
          `${layer} atomic mutation programs`,
        ).toEqual(
          Object.keys(
            resolveAtomicMutationPrograms(transaction) ?? {},
          ).toSorted(),
        );
      }
      return Promise.resolve();
    });
  });

  it("does not advance a root's counter for a query terminal, raw read templates included", async () => {
    const store = await createInitializedStore(graph, local.backend);
    await store.nodes.Person.create({ name: "Alice" });

    const roots = await store.transaction(async (tx) => {
      const query = tx
        .query()
        .from("Person", "p")
        .select((ctx) => ({ name: ctx.p.name }));
      return chargedRoots(async () => {
        expect(await query.execute()).toEqual([{ name: "Alice" }]);
        expect(await query.execute()).toEqual([{ name: "Alice" }]);
      });
    });

    expect(roots).toEqual([]);
  });

  it("does not advance a root's counter for an iterative algorithm's temporary working table", async () => {
    const store = await createInitializedStore(graph, local.backend);
    const alice = await store.nodes.Person.create({ name: "Alice" });
    const bob = await store.nodes.Person.create({ name: "Bob" });
    await store.edges.knows.create(alice, bob, { since: "2024" });

    let roots: readonly number[] = [];
    const classes = await dispatchedClasses(async () => {
      roots = await chargedRoots(() =>
        store.algorithms.weaklyConnectedComponents({ edges: ["knows"] }),
      );
    });

    expect(roots).toEqual([]);
    expect(classes).toContain("scratch");
    expect(classes).not.toContain("effect");
  });

  it("advances a root's counter for a locking read and an unbranded INSERT returning rows", async () => {
    const store = await createInitializedStore(graph, local.backend);
    await store.nodes.Person.create({ name: "Alice" });

    const marks = new Map<string, unknown>();
    await expect(
      local.backend.transaction(async (transaction) => {
        const session = openTransactionSession(
          transaction as unknown as StoreTransactionBackend,
          "adopted",
        );
        const root = enterOperation(session);

        await root.backend.execute(
          asCompiledSelectSql(
            sql`SELECT id FROM typegraph_nodes WHERE graph_id = ${graph.id}`,
          ),
        );
        marks.set("read", operationEffectMarks(root));

        await root.backend.execute(
          asCompiledRowsSql(
            sql`SELECT id FROM typegraph_nodes WHERE graph_id = ${graph.id} FOR UPDATE`,
          ),
        );
        marks.set("locking read", operationEffectMarks(root));

        // PGlite runs no raw text (`executeRaw`); a DML statement returning
        // rows without the write brand, the shape of the bulk node insert,
        // goes through `execute`.
        marks.set("executeRaw", root.backend.executeRaw);
        await root.backend.execute(
          asCompiledRowsSql(
            sql`INSERT INTO typegraph_nodes (graph_id, kind, id, props, version, valid_from, created_at, updated_at) SELECT graph_id, kind, copied.id, props, version, valid_from, created_at, updated_at FROM typegraph_nodes CROSS JOIN UNNEST(${["copied"]}::text[]) AS copied(id) WHERE graph_id = ${graph.id} LIMIT 1 RETURNING id`,
          ),
        );
        marks.set("unbranded insert", operationEffectMarks(root));
        throw new RollbackProbe();
      }),
    ).rejects.toThrow(RollbackProbe);

    expect(Object.fromEntries(marks)).toEqual({
      read: 0,
      "locking read": 1,
      executeRaw: undefined,
      "unbranded insert": 2,
    });
  });
});

/** Rolls the probing transaction back so its rows never land. */
class RollbackProbe extends Error {}
