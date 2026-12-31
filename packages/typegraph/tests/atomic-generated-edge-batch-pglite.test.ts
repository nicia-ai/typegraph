import type { PGlite, QueryOptions, Transaction } from "@electric-sql/pglite";
import { type SQL, sql as drizzleSql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  buildAcquireAtomicEdgeClaims,
  buildAssertAtomicEdgeClaimsOwned,
  buildDeleteStaleAtomicEdgeClaims,
} from "../src/backend/drizzle/operations/edge-claims";
import {
  buildInsertEdgesBatchReturningWithSchemaFence,
  buildInsertEdgesBatchWithSchemaFence,
} from "../src/backend/drizzle/operations/edges";
import { buildInsertNodesBatchWithSchemaFence } from "../src/backend/drizzle/operations/nodes";
import { NODE_ROW_LOCK_CLAUSES } from "../src/backend/drizzle/operations/strategy";
import { createPostgresBackend } from "../src/backend/drizzle/postgres";
import { tables } from "../src/backend/drizzle/schema/postgres";
import { createLocalPgliteBackend } from "../src/backend/postgres/pglite";
import { asNodeId, defineEdge, defineGraph, defineNode } from "../src/core";
import { EndpointNotFoundError } from "../src/errors";
import { createStoreWithSchema, createVerifiedStore } from "../src/store";
import {
  edgeCardinalityAxisReferences,
  edgeCardinalityClaims,
} from "../src/store/claims/edge-claims";
import { requireDefined } from "../src/utils/presence";

const Person = defineNode("Person", {
  schema: z.object({ name: z.string() }),
});
const Company = defineNode("Company", {
  schema: z.object({ name: z.string() }),
});
const worksAt = defineEdge("worksAt", {
  schema: z.object({ role: z.string() }),
});
const graph = defineGraph({
  id: "atomic-generated-edge-batch-pglite",
  nodes: { Person: { type: Person }, Company: { type: Company } },
  edges: { worksAt: { type: worksAt, from: [Person], to: [Company] } },
});
const cardinalityGraph = defineGraph({
  id: "atomic-cardinality-edge-batch-pglite",
  nodes: { Person: { type: Person }, Company: { type: Company } },
  edges: {
    worksAt: {
      type: worksAt,
      from: [Person],
      to: [Company],
      cardinality: "one",
    },
  },
});

function compile(query: SQL) {
  return new PgDialect().sqlToQuery(query);
}

describe("schema-fenced edge batches on a real PostgreSQL engine", () => {
  it("executes and rolls back cardinality sidecars on real PostgreSQL", async () => {
    const { backend, client } = await createLocalPgliteBackend({
      vector: false,
    });
    try {
      const [store] = await createStoreWithSchema(cardinalityGraph, backend);
      const from = await store.nodes.Person.create({ name: "Alice" });
      const acme = await store.nodes.Company.create({ name: "Acme" });
      const beta = await store.nodes.Company.create({ name: "Beta" });
      const schemaFence = {
        graphId: cardinalityGraph.id,
        expectedVersion: 1,
      } as const;
      const timestamp = "2026-08-25T00:00:00.000Z";

      async function executeProgram(id: string, toId: string): Promise<void> {
        const params = {
          graphId: cardinalityGraph.id,
          id,
          kind: "worksAt",
          fromKind: from.kind,
          fromId: from.id,
          toKind: "Company",
          toId,
          props: { role: id },
        } as const;
        const claim = requireDefined(
          edgeCardinalityClaims(
            edgeCardinalityAxisReferences({ cardinality: "one" }),
            params,
          )[0],
        );
        const statements = [
          ...buildDeleteStaleAtomicEdgeClaims(
            tables,
            [claim],
            schemaFence,
            drizzleSql`FOR SHARE`,
          ),
          ...buildAcquireAtomicEdgeClaims(
            tables,
            [claim],
            timestamp,
            schemaFence,
            drizzleSql`FOR SHARE`,
          ),
          ...buildAssertAtomicEdgeClaimsOwned(
            tables,
            [claim],
            timestamp,
            schemaFence,
            drizzleSql`FOR SHARE`,
          ),
          buildInsertEdgesBatchWithSchemaFence(
            tables,
            "postgres",
            [params],
            timestamp,
            schemaFence,
            drizzleSql`FOR SHARE`,
            NODE_ROW_LOCK_CLAUSES.postgres.edgeEndpoint,
          ),
        ].map((statement) => compile(statement));

        await client.exec("BEGIN");
        try {
          for (const statement of statements) {
            await client.query(statement.sql, statement.params);
          }
          await client.exec("COMMIT");
        } catch (error) {
          await client.exec("ROLLBACK");
          throw error;
        }
      }

      await executeProgram("first-edge", acme.id);
      await expect(executeProgram("conflicting-edge", beta.id)).rejects.toThrow(
        /null value|not-null/i,
      );
      await expect(store.edges.worksAt.count()).resolves.toBe(1);
    } finally {
      await backend.close();
    }
  });

  it("executes the Store fallback path against real PostgreSQL", async () => {
    const { backend } = await createLocalPgliteBackend({ vector: false });
    try {
      const [store] = await createStoreWithSchema(graph, backend);
      const from = await store.nodes.Person.create({ name: "Alice" });
      const to = await store.nodes.Company.create({ name: "Acme" });

      const created = await store.edges.worksAt.bulkCreate([
        { id: "edge-2", from, to, props: { role: "Designer" } },
        { id: "edge-1", from, to, props: { role: "Engineer" } },
      ]);
      expect(created.map((edge) => edge.id)).toEqual(["edge-2", "edge-1"]);

      await expect(
        store.edges.worksAt.bulkInsert([
          {
            from,
            to: { kind: "Company", id: "missing-company" },
            props: { role: "Unknown" },
          },
        ]),
      ).rejects.toMatchObject({
        details: { endpoint: "to", nodeId: "missing-company" },
      });
      // This id exists, but only as a node of another kind.
      const personId = asNodeId<typeof Company>(from.id);
      await expect(
        store.edges.worksAt.bulkInsert([
          {
            from,
            to: { kind: "Company", id: personId },
            props: { role: "Unknown" },
          },
        ]),
      ).rejects.toMatchObject({
        details: { endpoint: "to", nodeId: from.id },
      });
      await expect(store.edges.worksAt.count()).resolves.toBe(2);
    } finally {
      await backend.close();
    }
  });

  it("executes returning, stale-fence, and missing-endpoint statements", async () => {
    const { backend, client } = await createLocalPgliteBackend({
      vector: false,
    });
    try {
      const [store] = await createStoreWithSchema(graph, backend);
      const from = await store.nodes.Person.create({ name: "Alice" });
      const to = await store.nodes.Company.create({ name: "Acme" });
      const params = [
        {
          graphId: graph.id,
          id: "edge-2",
          kind: "worksAt",
          fromKind: "Person",
          fromId: from.id,
          toKind: "Company",
          toId: to.id,
          props: { role: "Designer" },
        },
        {
          graphId: graph.id,
          id: "edge-1",
          kind: "worksAt",
          fromKind: "Person",
          fromId: from.id,
          toKind: "Company",
          toId: to.id,
          props: { role: "Engineer" },
        },
      ] as const;
      const timestamp = "2026-08-25T00:00:00.000Z";
      const schemaFence = { graphId: graph.id, expectedVersion: 1 } as const;

      const nodeBatch = compile(
        buildInsertNodesBatchWithSchemaFence(
          tables,
          "postgres",
          [
            {
              graphId: graph.id,
              kind: "Person",
              id: "batch-person",
              props: { name: "Batch Person" },
            },
          ],
          timestamp,
          schemaFence,
          drizzleSql`FOR SHARE`,
        ),
      );
      const insertedNodes = await client.query(nodeBatch.sql, nodeBatch.params);
      expect(insertedNodes.rows).toHaveLength(1);

      const returning = compile(
        buildInsertEdgesBatchReturningWithSchemaFence(
          tables,
          "postgres",
          params,
          timestamp,
          schemaFence,
          drizzleSql`FOR SHARE`,
          NODE_ROW_LOCK_CLAUSES.postgres.edgeEndpoint,
        ),
      );
      const inserted = await client.query<Record<string, unknown>>(
        returning.sql,
        returning.params,
      );
      expect(inserted.rows.map((row) => row["id"]).toSorted()).toEqual([
        "edge-1",
        "edge-2",
      ]);

      const stale = compile(
        buildInsertEdgesBatchWithSchemaFence(
          tables,
          "postgres",
          [{ ...params[0], id: "stale-edge" }],
          timestamp,
          { graphId: graph.id, expectedVersion: 99 },
          drizzleSql`FOR SHARE`,
          NODE_ROW_LOCK_CLAUSES.postgres.edgeEndpoint,
        ),
      );
      const staleResult = await client.query(stale.sql, stale.params);
      expect(staleResult.rows).toEqual([]);

      const missing = compile(
        buildInsertEdgesBatchWithSchemaFence(
          tables,
          "postgres",
          [
            {
              ...params[0],
              id: "missing-edge",
              toId: "missing-company",
            },
          ],
          timestamp,
          schemaFence,
          drizzleSql`FOR SHARE`,
          NODE_ROW_LOCK_CLAUSES.postgres.edgeEndpoint,
        ),
      );
      await expect(client.query(missing.sql, missing.params)).rejects.toThrow(
        /not-null constraint|null value/i,
      );
      await expect(store.edges.worksAt.count()).resolves.toBe(2);
    } finally {
      await backend.close();
    }
  });
});

function recordPinnedEdgeStatements(client: PGlite) {
  const statements: { sql: string; params: readonly unknown[] }[] = [];
  const runTransaction = client.transaction.bind(client);
  client.transaction = function transaction<Result>(
    run: (transaction: Transaction) => Promise<Result>,
  ): Promise<Result> {
    return runTransaction((transaction) => {
      const execute = transaction.query.bind(transaction);
      transaction.query = function query<Row>(
        sql: string,
        params?: unknown[],
        options?: QueryOptions,
      ) {
        if (sql.includes('"locked_endpoints" AS MATERIALIZED')) {
          statements.push({ sql, params: params ?? [] });
        }
        return execute<Row>(sql, params, options);
      };
      return run(transaction);
    });
  };
  return statements;
}

async function seedOrderedBatchEndpoints(
  local: Awaited<ReturnType<typeof createLocalPgliteBackend>>,
  maxBindParameters?: number,
) {
  const backend = createPostgresBackend(local.db, {
    vector: false,
    ...(maxBindParameters === undefined ?
      {}
    : { capabilities: { maxBindParameters } }),
  });
  expect(backend.capabilities.execution.atomicBatch).toBe("root");
  const [seed] = await createStoreWithSchema(graph, local.backend);
  const highSource = await seed.nodes.Person.create(
    { name: "source" },
    { id: "z-source" },
  );
  const highTarget = await seed.nodes.Company.create(
    { name: "target" },
    { id: "z-target" },
  );
  const lowSource = await seed.nodes.Person.create(
    { name: "source" },
    { id: "a-source" },
  );
  const lowTarget = await seed.nodes.Company.create(
    { name: "target" },
    { id: "a-target" },
  );
  const [store] = await createVerifiedStore(graph, backend);
  return { store, highSource, highTarget, lowSource, lowTarget };
}

describe("PostgreSQL operation-wide edge endpoint order", () => {
  it.each(["count", "returning"] as const)(
    "locks both chunks of a %s batch at the default PGlite bind limit",
    { timeout: 20_000 },
    async (resultMode) => {
      const local = await createLocalPgliteBackend({ vector: false });
      try {
        const { store, highSource, highTarget, lowSource, lowTarget } =
          await seedOrderedBatchEndpoints(local);
        // A read-only prelock must never fire a statement INSERT trigger.
        await local.client.exec(`
          CREATE TABLE observed_inserts (rows_written integer);
          CREATE FUNCTION observe_inserts() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN
            INSERT INTO observed_inserts SELECT count(*) FROM inserted;
            RETURN NULL;
          END $$;
          CREATE TRIGGER observe_inserts AFTER INSERT ON typegraph_edges
            REFERENCING NEW TABLE AS inserted FOR EACH STATEMENT
            EXECUTE FUNCTION observe_inserts();
        `);
        // The default PGlite budget is 32,767 binds. The planner allows
        // floor((32,767 - 2) / 14) rows in the first INSERT.
        const rowsPerChunk = 2340;
        const inputs = [
          ...Array.from({ length: rowsPerChunk }, (_, index) => ({
            id: `edge-${rowsPerChunk - index}`,
            from: highSource,
            to: highTarget,
            props: { role: "high" },
          })),
          {
            id: "first-endpoints-last-input",
            from: lowSource,
            to: lowTarget,
            props: { role: "low" },
          },
        ];
        const statements = recordPinnedEdgeStatements(local.client);
        let returnedIds: readonly string[] | undefined;
        if (resultMode === "count") {
          await store.edges.worksAt.bulkInsert(inputs);
        } else {
          const rows = await store.edges.worksAt.bulkCreate(inputs);
          returnedIds = rows.map((row) => row.id);
        }
        expect(returnedIds).toEqual(
          resultMode === "count" ? undefined : inputs.map((input) => input.id),
        );
        const triggers = await local.client.query(
          "SELECT rows_written FROM observed_inserts ORDER BY rows_written",
        );
        expect(triggers.rows).toEqual([
          { rows_written: 1 },
          { rows_written: rowsPerChunk },
        ]);
        expect(statements.map((statement) => statement.params[4])).toEqual([
          '{"a-target","z-target","a-source","z-source"}',
          '{"z-target","z-source"}',
          '{"a-target","a-source"}',
        ]);
        expect(statements[0]?.sql).not.toMatch(/\bINSERT\b/iu);
        expect(statements.map((statement) => statement.params.length)).toEqual([
          5, 6, 6,
        ]);
        await expect(store.edges.worksAt.count()).resolves.toBe(inputs.length);
      } finally {
        await local.backend.close();
      }
    },
  );

  it.each([39, 40])(
    "preserves mixed edge result order with bind cap %i",
    async (maxBindParameters) => {
      const local = await createLocalPgliteBackend({ vector: false });
      try {
        const { store, highSource, highTarget, lowSource, lowTarget } =
          await seedOrderedBatchEndpoints(local, maxBindParameters);
        const existing = await store.edges.worksAt.create(
          highSource,
          highTarget,
          { role: "before" },
          { id: "existing" },
        );
        const statements = recordPinnedEdgeStatements(local.client);
        const rows = await store.edges.worksAt.bulkUpsertById([
          {
            id: "high",
            from: highSource,
            to: highTarget,
            props: { role: "high" },
          },
          {
            id: existing.id,
            from: highSource,
            to: highTarget,
            props: { role: "updated" },
          },
          { id: "low", from: lowSource, to: lowTarget, props: { role: "low" } },
        ]);
        expect(rows.map((row) => [row.id, row.role])).toEqual([
          ["high", "high"],
          ["existing", "updated"],
          ["low", "low"],
        ]);
        const allEndpoints = '{"a-target","z-target","a-source","z-source"}';
        expect(statements.map((statement) => statement.params[4])).toEqual(
          maxBindParameters === 39 ?
            [allEndpoints, '{"z-target","z-source"}', '{"a-target","a-source"}']
          : [allEndpoints],
        );
      } finally {
        await local.backend.close();
      }
    },
  );

  it("classifies a missing endpoint for a split mixed edge set and leaves all rows unchanged", async () => {
    const local = await createLocalPgliteBackend({ vector: false });
    try {
      const { store, highSource, highTarget, lowSource } =
        await seedOrderedBatchEndpoints(local, 39);
      const existing = await store.edges.worksAt.create(
        highSource,
        highTarget,
        { role: "before" },
        { id: "existing" },
      );
      const statements = recordPinnedEdgeStatements(local.client);
      const operation = store.edges.worksAt.bulkUpsertById([
        {
          id: "high",
          from: highSource,
          to: highTarget,
          props: { role: "high" },
        },
        {
          id: existing.id,
          from: highSource,
          to: highTarget,
          props: { role: "updated" },
        },
        {
          id: "low",
          from: lowSource,
          to: { kind: "Company", id: asNodeId<typeof Company>("missing") },
          props: { role: "low" },
        },
      ]);
      await expect(operation).rejects.toBeInstanceOf(EndpointNotFoundError);
      await expect(operation).rejects.toMatchObject({
        details: { endpoint: "to", nodeId: "missing" },
      });
      expect(statements).toHaveLength(1);
      expect(statements[0]?.sql).not.toMatch(/\bINSERT\b/iu);
      await expect(store.edges.worksAt.count()).resolves.toBe(1);
      await expect(
        store.edges.worksAt.getById(existing.id),
      ).resolves.toMatchObject({ role: "before" });
    } finally {
      await local.backend.close();
    }
  });
});
