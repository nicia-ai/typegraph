import type {
  PGlite,
  QueryOptions,
  Results,
  Transaction,
} from "@electric-sql/pglite";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import { runRetriedUnit } from "../src/backend/capabilities/retried-unit";
import { deriveBackend } from "../src/backend/derive-backend";
import {
  createPostgresBackend,
  createPostgresTransactionBackend,
} from "../src/backend/drizzle/postgres";
import { createLocalPgliteBackend } from "../src/backend/postgres/pglite";
import { defineEdge, defineGraph, defineNode } from "../src/core";
import {
  TransactionConflictError,
  TransactionOutcomeUnknownError,
} from "../src/errors";
import { openProvenanceStore } from "../src/graph-merge/provenance-store";
import { createStoreWithSchema } from "../src/store";
import { isSerializationFailure } from "../src/utils/sql-errors";

const Node = defineNode("Item", { schema: z.object({ label: z.string() }) });
const Link = defineEdge("links", { schema: z.object({ weight: z.number() }) });
const graph = defineGraph({
  id: "conflict_audit",
  nodes: { Item: { type: Node } },
  edges: { links: { type: Link, from: [Node], to: [Node] } },
});

type Code = "40001" | "40P01" | "55P03";
type Trigger = "edge" | "node" | "drain" | "schema-fence";
type Fault = Readonly<{
  trigger: Trigger;
  sqlstate?: Code;
  budget: number;
  afterCommit?: Error;
  schedule?: (sql: string, attempt: number) => Code | undefined;
}>;

function identify(text: string): Trigger | undefined {
  if (
    text.includes('"locked_endpoints" AS MATERIALIZED') ||
    /INSERT INTO\s+"typegraph_edges"/iu.test(text)
  )
    return "edge";
  if (/INSERT INTO\s+"typegraph_nodes"/iu.test(text)) return "node";
  if (/\bLOCK TABLE\b.*\bNOWAIT\b/su.test(text)) return "drain";
  if (/\bpg_advisory_xact_lock\(hashtext\(/u.test(text)) return "schema-fence";
  return undefined;
}

type Query = <Row>(
  text: string,
  params?: unknown[],
  options?: QueryOptions,
) => Promise<Results<Row>>;

/** Faults statements inside a transaction and those sent without one. */
function installFault(client: PGlite, fault: Fault) {
  const driverTransaction = client.transaction.bind(client);
  let triggerCount = 0;
  let injectCount = 0;
  function observe(query: Query): Query {
    return function observed<Row>(
      text: string,
      params?: unknown[],
      options?: QueryOptions,
    ) {
      if (identify(text) !== fault.trigger)
        return query<Row>(text, params, options);
      triggerCount += 1;
      const sqlstate = fault.schedule?.(text, triggerCount) ?? fault.sqlstate;
      if (sqlstate === undefined || injectCount >= fault.budget) {
        return query<Row>(text, params, options);
      }
      injectCount += 1;
      return query<Row>(
        `DO $$ BEGIN RAISE EXCEPTION 'injected conflict' USING ERRCODE = '${sqlstate}'; END $$`,
      );
    };
  }
  async function losingReply<T>(run: () => Promise<T>): Promise<T> {
    const countBefore = triggerCount;
    const result = await run();
    if (
      countBefore < triggerCount &&
      fault.afterCommit !== undefined &&
      injectCount < fault.budget
    ) {
      injectCount += 1;
      throw fault.afterCommit;
    }
    return result;
  }
  const rootQuery = observe(client.query.bind(client));
  client.query = (text, params, options) =>
    losingReply(() => rootQuery(text, params, options));
  client.transaction = function transaction<T>(
    run: (transaction: Transaction) => Promise<T>,
  ): Promise<T> {
    return losingReply(() =>
      driverTransaction((transaction) => {
        transaction.query = observe(transaction.query.bind(transaction));
        return run(transaction);
      }),
    );
  };
  return () => ({ triggerCount, injectCount });
}

function chain(error: unknown) {
  const output: {
    name: string;
    code: string | undefined;
    attempts: number | undefined;
    operation: string | undefined;
    reason: string | undefined;
  }[] = [];
  for (let link = error; link instanceof Error; link = link.cause) {
    const typed = link as Error & {
      code?: string;
      details?: { attempts?: number; operation?: string; reason?: string };
    };
    output.push({
      name: link.constructor.name,
      code: typed.code,
      attempts: typed.details?.attempts,
      operation: typed.details?.operation,
      reason: typed.details?.reason,
    });
  }
  return output;
}

async function settle<T>(promise: Promise<T>) {
  try {
    return { status: "fulfilled" as const, value: await promise };
  } catch (error) {
    return { status: "rejected" as const, error, chain: chain(error) };
  }
}

async function fixture() {
  const local = await createLocalPgliteBackend({ vector: false });
  const root = createPostgresBackend(local.db, { vector: false });
  const [store] = await createStoreWithSchema(graph, root);
  const from = await store.nodes.Item.create({ label: "from" }, { id: "from" });
  const to = await store.nodes.Item.create({ label: "to" }, { id: "to" });
  return {
    local,
    root,
    store,
    input: { id: "edge", from, to, props: { weight: 1 } },
  };
}

describe("conflicts at owned PostgreSQL boundaries", () => {
  it.each(["bulkCreate", "bulkInsert"] as const)(
    "classifies a deadlock during node.%s without duplicating a row",
    async (operation) => {
      const { local, store } = await fixture();
      try {
        const fault = installFault(local.client, {
          trigger: "node",
          sqlstate: "40P01",
          budget: 2,
        });
        const outcome = await settle<unknown>(
          store.nodes.Item[operation]([
            { id: "third", props: { label: "third" } },
          ]),
        );
        expect(fault().injectCount).toBe(1);
        expect(outcome).toMatchObject({
          status: "rejected",
          chain: [
            {
              code: "TRANSACTION_CONFLICT",
              attempts: 1,
              operation: `node.${operation}`,
            },
            { code: "40P01" },
          ],
        });
        expect(await store.nodes.Item.count()).toBe(2);
      } finally {
        await local.backend.close();
      }
    },
  );

  it.each(["40001", "40P01", "55P03"] as const)(
    "classifies %s at a root atomic edge batch",
    async (sqlstate) => {
      const { local, store, root, input } = await fixture();
      try {
        expect(root.capabilities.execution.atomicBatch).toBe("root");
        const getFault = installFault(local.client, {
          trigger: "edge",
          sqlstate,
          budget: 3,
        });
        const outcome = await settle(store.edges.links.bulkCreate([input]));
        expect(outcome).toMatchObject({
          status: "rejected",
          chain:
            sqlstate === "55P03" ?
              [{ code: "55P03" }]
            : [
                {
                  code: "TRANSACTION_CONFLICT",
                  attempts: 1,
                  operation: "edge.bulkCreate",
                },
                { code: sqlstate },
              ],
        });
        expect(getFault().triggerCount).toBe(1);
        expect(await store.edges.links.count()).toBe(0);
      } finally {
        await local.backend.close();
      }
    },
  );

  it("reports a root count failure and preserves the callback failure for an explicit Store owner", async () => {
    const { local, store, input } = await fixture();
    try {
      const getFault = installFault(local.client, {
        trigger: "edge",
        sqlstate: "40P01",
        budget: 3,
      });
      const root = await settle(store.edges.links.bulkInsert([input]));
      const nested: unknown[] = [];
      const owned = await settle(
        store.transaction(async (tx) => {
          try {
            await tx.edges.links.bulkCreate([input]);
          } catch (error) {
            nested.push(error);
            throw error;
          }
        }),
      );
      expect(root).toMatchObject({
        status: "rejected",
        chain: [
          {
            code: "TRANSACTION_CONFLICT",
            attempts: 1,
            operation: "edge.bulkInsert",
          },
          { code: "40P01" },
        ],
      });
      expect(owned).toMatchObject({ status: "rejected" });
      if (owned.status !== "rejected") return;
      expect(owned.error).toBeInstanceOf(TransactionConflictError);
      expect(owned.chain[0]).toMatchObject({
        code: "TRANSACTION_CONFLICT",
        operation: "store.transaction()",
        attempts: 1,
      });
      expect((owned.error as Error).cause).toBe(nested[0]);
      expect(nested[0]).not.toBeInstanceOf(TransactionConflictError);
      expect(getFault().triggerCount).toBe(2);
    } finally {
      await local.backend.close();
    }
  });

  it("replays a fresh explicit Store attempt and commits once", async () => {
    const { local, store, input } = await fixture();
    try {
      const getFault = installFault(local.client, {
        trigger: "edge",
        sqlstate: "40001",
        budget: 1,
      });
      let callbacks = 0;
      const result = await store.transaction(
        (tx) => {
          callbacks += 1;
          return tx.edges.links.bulkCreate([input]);
        },
        { retry: { attempts: 3 } },
      );
      expect(result.map((edge) => edge.id)).toEqual(["edge"]);
      expect(callbacks).toBe(2);
      expect(getFault().triggerCount).toBe(2);
      expect(await store.edges.links.count()).toBe(1);
    } finally {
      await local.backend.close();
    }
  });

  it("lets an enclosing retry owner consume the original root program failure", async () => {
    const { local, store, input } = await fixture();
    try {
      const getFault = installFault(local.client, {
        trigger: "edge",
        sqlstate: "40001",
        budget: 1,
      });
      const received: unknown[] = [];
      await runRetriedUnit(
        { operation: "enclosing unit", attempts: 2 },
        async () => {
          try {
            await store.edges.links.bulkCreate([input]);
          } catch (error) {
            received.push(error);
            throw error;
          }
        },
      );
      expect(received).toHaveLength(1);
      expect(chain(received[0])).toMatchObject([{ code: "40001" }]);
      expect(getFault().triggerCount).toBe(2);
      expect(await store.edges.links.count()).toBe(1);
    } finally {
      await local.backend.close();
    }
  });

  it.each(["root atomic batch", "explicit Store owner"] as const)(
    "preserves an unknown commit outcome with a 40001 cause for a %s",
    async (owner) => {
      const { local, store, input } = await fixture();
      try {
        const cause = Object.assign(new Error("ambiguous conflict cause"), {
          code: "40001",
        });
        const unknown = new TransactionOutcomeUnknownError(
          { reason: "commit-reply-unread", conflict: false },
          { cause },
        );
        const getFault = installFault(local.client, {
          trigger: "edge",
          budget: 1,
          afterCommit: unknown,
        });
        let callbacks = 0;
        const outcome = await settle(
          owner === "root atomic batch" ?
            store.edges.links.bulkCreate([input])
          : store.transaction(
              (tx) => {
                callbacks += 1;
                return tx.edges.links.bulkCreate([input]);
              },
              { retry: { attempts: 3 } },
            ),
        );
        expect(outcome).toMatchObject({ status: "rejected", error: unknown });
        expect(callbacks).toBe(owner === "root atomic batch" ? 0 : 1);
        expect(getFault().triggerCount).toBe(1);
        expect(await store.edges.links.count()).toBe(1);
      } finally {
        await local.backend.close();
      }
    },
  );

  it.each(["40001", "40P01", "55P03"] as const)(
    "reports root provenance schema-fence %s without replay",
    async (sqlstate) => {
      const { local, root } = await fixture();
      try {
        const getFault = installFault(local.client, {
          trigger: "schema-fence",
          sqlstate,
          budget: 1,
        });
        const outcome = await settle(openProvenanceStore(root, graph.id));
        expect(outcome).toMatchObject({
          status: "rejected",
          chain:
            sqlstate === "55P03" ?
              [{}, { code: sqlstate }]
            : [
                {
                  code: "TRANSACTION_CONFLICT",
                  attempts: 1,
                  operation: "openProvenanceStore()",
                },
                {},
                { code: sqlstate },
              ],
        });
        expect(getFault()).toEqual({ triggerCount: 1, injectCount: 1 });
        expect(
          await local.client.query(
            "SELECT id FROM typegraph_nodes WHERE kind = 'ProvenanceOwner'",
          ),
        ).toMatchObject({ rows: [] });
      } finally {
        await local.backend.close();
      }
    },
  );

  it("preserves caller provenance schema-fence deadlock", async () => {
    const { local } = await fixture();
    try {
      const getFault = installFault(local.client, {
        trigger: "schema-fence",
        sqlstate: "40P01",
        budget: 1,
      });
      await local.db.transaction(async (native) => {
        const adopted = createPostgresTransactionBackend(native, {
          vector: false,
        });
        const outcome = await settle(openProvenanceStore(adopted, graph.id));
        expect(outcome).toMatchObject({
          status: "rejected",
          chain: [{}, { code: "40P01" }],
        });
        expect(getFault()).toEqual({ triggerCount: 1, injectCount: 1 });
      });
    } finally {
      await local.backend.close();
    }
  });

  it("preserves errors from a replaced provenance schema opener", async () => {
    const { local, root } = await fixture();
    try {
      const error = Object.assign(new Error("custom opener"), {
        code: "40P01",
      });
      const backend = deriveBackend(root, {
        schemaWriteTransaction: () => Promise.reject(error),
      });
      const outcome = await settle(openProvenanceStore(backend, graph.id));
      expect("error" in outcome && outcome.error).toBe(error);
    } finally {
      await local.backend.close();
    }
  });

  it("leaves a nested provenance schema-fence conflict to its outer owner", async () => {
    const { local, root } = await fixture();
    try {
      const getFault = installFault(local.client, {
        trigger: "schema-fence",
        sqlstate: "40001",
        budget: 1,
      });
      const failures: unknown[] = [];
      const outcome = await settle(
        runRetriedUnit(
          { operation: "outer-owner", attempts: 1, target: root },
          async () => {
            try {
              return await openProvenanceStore(root, graph.id);
            } catch (error) {
              failures.push(error);
              throw error;
            }
          },
        ),
      );
      expect(failures).toHaveLength(1);
      expect(failures[0]).not.toBeInstanceOf(TransactionConflictError);
      expect(outcome).toMatchObject({
        status: "rejected",
        chain: [
          {
            code: "TRANSACTION_CONFLICT",
            operation: "outer-owner",
            attempts: 1,
          },
          {},
          { code: "40001" },
        ],
      });
      expect(getFault()).toEqual({ triggerCount: 1, injectCount: 1 });
    } finally {
      await local.backend.close();
    }
  });

  it("preserves an unknown outcome after a root provenance schema fence", async () => {
    const { local, root } = await fixture();
    try {
      const unknown = new TransactionOutcomeUnknownError(
        { reason: "commit-reply-unread", conflict: false },
        {
          cause: Object.assign(new Error("ambiguous conflict cause"), {
            code: "40001",
          }),
        },
      );
      const getFault = installFault(local.client, {
        trigger: "schema-fence",
        budget: 1,
        afterCommit: unknown,
      });
      const outcome = await settle(openProvenanceStore(root, graph.id));
      expect("error" in outcome && outcome.error).toBe(unknown);
      expect(getFault()).toEqual({ triggerCount: 1, injectCount: 1 });
      expect(
        await local.client.query(
          "SELECT id FROM typegraph_nodes WHERE kind = 'ProvenanceOwner'",
        ),
      ).toMatchObject({ rows: [expect.any(Object)] });
    } finally {
      await local.backend.close();
    }
  });

  it("reports caller-owned provenance NOWAIT contention after one attempt", async () => {
    const { local } = await fixture();
    try {
      const getFault = installFault(local.client, {
        trigger: "drain",
        sqlstate: "55P03",
        budget: 1,
      });
      await local.db.transaction(async (native) => {
        const adopted = createPostgresTransactionBackend(native, {
          vector: false,
        });
        const outcome = await settle(openProvenanceStore(adopted, graph.id));
        expect(outcome.status).toBe("rejected");
        if (outcome.status !== "rejected") return;
        expect(outcome.error).toBeInstanceOf(TransactionConflictError);
        expect(isSerializationFailure(outcome.error)).toBe(true);
        expect(outcome.chain[0]).toMatchObject({
          code: "TRANSACTION_CONFLICT",
          attempts: 1,
        });
        expect(outcome.chain.at(-1)?.code).toBe("55P03");
        expect(getFault().triggerCount).toBe(1);
      });
    } finally {
      await local.backend.close();
    }
  });

  it("reports 40P01 from the zero-lock provenance waiter after a marked conflict", async () => {
    const { local, root } = await fixture();
    try {
      const getFault = installFault(local.client, {
        trigger: "drain",
        budget: 2,
        schedule: (_text, attempt) => (attempt === 1 ? "55P03" : "40P01"),
      });
      const outcome = await settle(openProvenanceStore(root, graph.id));
      expect(outcome.status).toBe("rejected");
      if (outcome.status !== "rejected") return;
      expect(outcome.chain).toMatchObject([
        {
          code: "TRANSACTION_CONFLICT",
          attempts: 1,
          operation: "openProvenanceStore()",
        },
        {},
        { code: "40P01" },
      ]);
      expect(getFault().triggerCount).toBe(2);
    } finally {
      await local.backend.close();
    }
  });

  it("keeps the provenance drain retry budget and the last NOWAIT cause on exhaustion", async () => {
    const { local, root } = await fixture();
    try {
      const getFault = installFault(local.client, {
        trigger: "drain",
        budget: 16,
        schedule: (text) =>
          text.includes('", "typegraph_edges"') ? "55P03" : undefined,
      });
      const outcome = await settle(openProvenanceStore(root, graph.id));
      expect(outcome.status).toBe("rejected");
      if (outcome.status !== "rejected") return;
      expect(isSerializationFailure(outcome.error)).toBe(true);
      expect(outcome.chain).toMatchObject([
        {
          code: "TRANSACTION_CONFLICT",
          attempts: 16,
          operation: "openProvenanceStore()",
        },
        {},
        { code: "55P03" },
      ]);
      expect(getFault().injectCount).toBe(16);
      expect(
        await local.client.query(
          "SELECT id FROM typegraph_nodes WHERE kind = 'ProvenanceOwner'",
        ),
      ).toMatchObject({ rows: [] });
    } finally {
      await local.backend.close();
    }
  });

  it.each(["40001", "40P01", "55P03"] as const)(
    "observes %s classification at the provenance claim drain",
    async (sqlstate) => {
      const { local, root } = await fixture();
      try {
        const getFault = installFault(local.client, {
          trigger: "drain",
          sqlstate,
          budget: 1,
        });
        const result = await settle(openProvenanceStore(root, graph.id));
        expect(result).toMatchObject(
          sqlstate === "55P03" ?
            { status: "fulfilled" }
          : {
              status: "rejected",
              chain: [
                {
                  code: "TRANSACTION_CONFLICT",
                  attempts: 1,
                  operation: "openProvenanceStore()",
                },
                {},
                { code: sqlstate },
              ],
            },
        );
        expect(getFault().triggerCount).toBe(sqlstate === "55P03" ? 4 : 1);
      } finally {
        await local.backend.close();
      }
    },
  );
});
