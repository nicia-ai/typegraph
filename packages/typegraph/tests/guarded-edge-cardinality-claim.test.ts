import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  CardinalityError,
  ConfigurationError,
  defineEdge,
  defineGraph,
  defineNode,
} from "../src";
import { claimsVerdict } from "../src/backend/capabilities/resolve";
import { graphCommandExecutionContext } from "../src/backend/command-contract";
import { deriveBackend } from "../src/backend/derive-backend";
import { createLocalSqliteBackend } from "../src/backend/sqlite/local";
import {
  type GraphBackend,
  type GraphCommand,
  type InsertEdgeParams,
  type TransactionBackend,
} from "../src/backend/types";
import {
  CompilerInvariantError,
  TransactionDoomedError,
} from "../src/errors-entry";
import { createSqlSchema } from "../src/query/compiler/schema";
import { sql } from "../src/query/sql-fragment";
import { asCompiledRowsSql } from "../src/query/sql-intent";
import { createStore, createStoreWithSchema } from "../src/store";
import {
  claimEdgeCardinalities,
  edgeCardinalityAxisReferences,
  edgeCardinalityClaims,
} from "../src/store/claims/edge-claims";
import { requireDefined } from "../src/utils/presence";
import { errorChain } from "../src/utils/sql-errors";
import {
  type EdgeClaimRow,
  expectOnlyClaimsOf,
  readEdgeClaimRows,
} from "./edge-claim-rows";
import { createRecordedPostgresStore } from "./statement-recorder";
import { createInitializedStore } from "./test-utils";

const Person = defineNode("Person", { schema: z.object({ name: z.string() }) });
const one = defineEdge("one", { schema: z.object({}) });
const unique = defineEdge("unique", { schema: z.object({}) });
const oneActive = defineEdge("oneActive", { schema: z.object({}) });
const both = defineEdge("both", { schema: z.object({}) });

const graph = defineGraph({
  id: "guarded_edge_cardinality_claim",
  nodes: { Person: { type: Person } },
  edges: {
    one: { type: one, from: [Person], to: [Person], cardinality: "one" },
    unique: {
      type: unique,
      from: [Person],
      to: [Person],
      cardinality: "unique",
    },
    oneActive: {
      type: oneActive,
      from: [Person],
      to: [Person],
      cardinality: "oneActive",
    },
  },
});

function edgeEntityStatements(queries: readonly string[]): readonly string[] {
  return queries.filter(
    (query) =>
      /insert into "typegraph_edge_claims"/iu.test(query) ||
      /insert into "typegraph_edges"/iu.test(query) ||
      /select count\(\*\).*from "typegraph_edges"/isu.test(query) ||
      /select .*from "typegraph_nodes"/isu.test(query),
  );
}

function ordinaryEdgeCreatePlan(
  params: InsertEdgeParams,
  claim: Parameters<NonNullable<GraphBackend["claimEdgeCardinality"]>>[0],
): GraphCommand {
  return {
    kind: "edge.create",
    plan: {
      entity: "edge",
      params,
      cardinalityClaims: [claim],
    },
  };
}

function readClaimRows(
  backend: GraphBackend,
  graphId: string = graph.id,
): Promise<readonly EdgeClaimRow[]> {
  return readEdgeClaimRows(backend, graphId);
}

const bothAxesGraph = defineGraph({
  id: "guarded_edge_cardinality_claim_both_axes",
  nodes: { Person: { type: Person } },
  edges: {
    both: {
      type: both,
      from: [Person],
      to: [Person],
      cardinality: "one",
      targetCardinality: "one",
    },
  },
});

/** Simulates a database bootstrapped before `typegraph_edge_claims` existed. */
function claimRelationMissing(): never {
  throw new Error("no such table: typegraph_edge_claims");
}

describe("guarded edge cardinality claim", () => {
  it.each(["one", "unique", "oneActive"] as const)(
    "folds the %s cardinality claim and endpoint insert into one statement",
    async (kind) => {
      const fixture = await createRecordedPostgresStore(graph);
      const from = await fixture.store.nodes.Person.create({ name: "from" });
      const to = await fixture.store.nodes.Person.create({ name: "to" });

      fixture.reset();
      await fixture.store.edges[kind].create(from, to, {});

      const statements = edgeEntityStatements(
        fixture.statements.map((statement) => statement.query),
      );
      expect(statements).toHaveLength(1);
      expect(statements[0]).toMatch(/insert into "typegraph_edge_claims"/iu);
      expect(statements[0]).toMatch(/exists[\s\S]*from "typegraph_edges"/iu);
      expect(statements[0]).toMatch(
        /insert into "typegraph_edges"[\s\S]*select/iu,
      );
      expect(statements[0]).toMatch(/typegraph_nodes/iu);
    },
  );

  it("runs the combined schema/graph fence before the fused edge write", async () => {
    const fixture = await createRecordedPostgresStore(graph);
    const [store] = await createStoreWithSchema(graph, fixture.backend);
    const from = await store.nodes.Person.create({ name: "from" });
    const to = await store.nodes.Person.create({ name: "to" });

    fixture.reset();
    await store.edges.one.create(from, to, {});

    const statements = fixture.statements.map((statement) => statement.query);
    const fenceIndex = statements.findIndex(
      (statement) =>
        /for share/iu.test(statement) &&
        /pg_advisory_xact_lock/iu.test(statement),
    );
    const fusedIndex = statements.findIndex(
      (statement) =>
        /insert into "typegraph_edge_claims"/iu.test(statement) &&
        /insert into "typegraph_edges"/iu.test(statement),
    );
    expect(fenceIndex).toBeGreaterThanOrEqual(0);
    expect(fusedIndex).toBe(fenceIndex + 1);
  });

  it("refuses a plan whose schema fence and claim cannot be fused", async () => {
    const fixture = await createRecordedPostgresStore(graph);
    const [store] = await createStoreWithSchema(graph, fixture.backend);
    const from = await store.nodes.Person.create({ name: "planned-from" });
    const to = await store.nodes.Person.create({ name: "planned-to" });

    fixture.reset();
    const params = {
      graphId: graph.id,
      id: "schema-and-claim-plan",
      kind: "one",
      fromKind: "Person",
      fromId: from.id,
      toKind: "Person",
      toId: to.id,
      props: {},
    } as const;
    const claim = {
      graphId: graph.id,
      direction: "source" as const,
      cardinality: "one" as const,
      edgeKind: "one",
      edgeId: params.id,
      fromKind: params.fromKind,
      fromId: params.fromId,
      toKind: params.toKind,
      toId: params.toId,
    } as const;

    const result = await fixture.backend.transaction(async (transaction) =>
      transaction.commands.execute(
        {
          kind: "edge.create",
          plan: {
            entity: "edge",
            params,
            schemaFence: { graphId: graph.id, expectedVersion: 1 },
            cardinalityClaims: [claim],
          },
        },
        graphCommandExecutionContext("transaction"),
      ),
    );
    expect(result).toEqual({
      outcome: "unsupported",
      entity: "edge",
      dimensions: ["schemaFence", "cardinalityClaim"],
    });
    expect(await fixture.store.edges.one.find()).toEqual([]);
  });

  it("refuses an edge schema fence for a different graph before SQL", async () => {
    const fixture = await createRecordedPostgresStore(graph);

    fixture.reset();
    await expect(
      fixture.backend.transaction((transaction) =>
        transaction.commands.execute(
          {
            kind: "edge.create",
            plan: {
              entity: "edge",
              params: {
                graphId: graph.id,
                id: "cross-graph-fence",
                kind: "one",
                fromKind: "Person",
                fromId: "from",
                toKind: "Person",
                toId: "to",
                props: {},
              },
              schemaFence: { graphId: "different-graph", expectedVersion: 1 },
            },
          },
          graphCommandExecutionContext("transaction"),
        ),
      ),
    ).rejects.toThrow("schema fence must match its edge graph");
    expect(fixture.statements).toEqual([]);
  });

  it("validates the result returned by the cardinality fallback retry", async () => {
    const fixture = await createRecordedPostgresStore(graph);
    const from = await fixture.store.nodes.Person.create({ name: "from" });
    const to = await fixture.store.nodes.Person.create({ name: "to" });
    const backend = deriveBackend(fixture.backend, {
      async transaction<T>(
        fn: (transaction: TransactionBackend) => Promise<T>,
        options?: Parameters<NonNullable<GraphBackend["transaction"]>>[1],
      ): Promise<T> {
        return fixture.backend.transaction(
          (transaction) =>
            fn(
              deriveBackend(transaction, {
                commands: {
                  session: transaction.commands.session,
                  execute(plan) {
                    if (
                      plan.kind === "edge.create" &&
                      (plan.plan.cardinalityClaims ?? []).length > 0
                    ) {
                      return Promise.resolve({
                        outcome: "unsupported" as const,
                        entity: "edge" as const,
                        dimensions: ["cardinalityClaim"] as const,
                      });
                    }
                    return Promise.resolve({
                      outcome: "created" as const,
                      entity: "edge" as const,
                      row: {
                        graph_id: plan.plan.params.graphId,
                        id: "foreign-edge",
                        kind: plan.plan.params.kind,
                        from_kind: "Person",
                        from_id: from.id,
                        to_kind: "Person",
                        to_id: to.id,
                        props: {},
                        valid_from: undefined,
                        valid_to: undefined,
                        created_at: "2026-08-22T00:00:00.000Z",
                        updated_at: "2026-08-22T00:00:00.000Z",
                        deleted_at: undefined,
                      },
                    });
                  },
                },
              }),
            ),
          options,
        );
      },
    });
    const store = createStore(graph, backend);

    await expect(
      store.edges.one.create(from, to, {}, { id: "expected-edge" }),
    ).rejects.toBeInstanceOf(CompilerInvariantError);
    expect(await readClaimRows(fixture.backend)).toEqual([]);
    expect(await fixture.backend.getEdge(graph.id, "expected-edge")).toBe(
      undefined,
    );
  });

  it("falls back to separate claim and edge statements when fusion is unsupported", async () => {
    const fixture = await createRecordedPostgresStore(graph);
    const from = await fixture.store.nodes.Person.create({ name: "from" });
    const to = await fixture.store.nodes.Person.create({ name: "to" });
    const backend = deriveBackend(fixture.backend, {
      async transaction<T>(
        fn: (transaction: TransactionBackend) => Promise<T>,
        options?: Parameters<NonNullable<GraphBackend["transaction"]>>[1],
      ): Promise<T> {
        return fixture.backend.transaction(
          (transaction) =>
            fn(
              deriveBackend(transaction, {
                commands: {
                  session: transaction.commands.session,
                  execute(command, context) {
                    if (
                      command.kind === "edge.create" &&
                      (command.plan.cardinalityClaims ?? []).length > 0
                    ) {
                      return Promise.resolve({
                        outcome: "unsupported" as const,
                        entity: "edge" as const,
                        dimensions: ["cardinalityClaim"] as const,
                      });
                    }
                    return transaction.commands.execute(command, context);
                  },
                },
              }),
            ),
          options,
        );
      },
    });
    const store = createStore(graph, backend);

    fixture.reset();
    await store.edges.one.create(from, to, {});

    const statements = edgeEntityStatements(
      fixture.statements.map((statement) => statement.query),
    );
    // Fallback verifies both endpoints are live before writing the claim row
    // so a dead endpoint cannot leave an orphan claim row behind (G1).
    expect(statements).toHaveLength(4);
    expect(statements[0]).toMatch(/select \* from "typegraph_nodes"/iu);
    expect(statements[1]).toMatch(/select \* from "typegraph_nodes"/iu);
    expect(statements[2]).toMatch(/insert into "typegraph_edge_claims"/iu);
    expect(statements[3]).toMatch(/insert into "typegraph_edges"/iu);
  });

  it("returns created and rejected outcomes from the planned edge executor", async () => {
    const fixture = await createRecordedPostgresStore(graph);
    const from = await fixture.store.nodes.Person.create({ name: "from" });
    const to = await fixture.store.nodes.Person.create({ name: "to" });
    const claim = {
      graphId: graph.id,
      direction: "source" as const,
      cardinality: "one" as const,
      edgeKind: "one",
      edgeId: "planned-outcome",
      fromKind: "Person",
      fromId: from.id,
      toKind: "Person",
      toId: to.id,
    } as const;

    const createdParams = {
      graphId: graph.id,
      id: "planned-outcome",
      kind: "one",
      fromKind: "Person",
      fromId: from.id,
      toKind: "Person",
      toId: to.id,
      props: {},
    } as const;
    const created = await fixture.backend.transaction(async (transaction) =>
      requireDefined(transaction.commands.execute)(
        ordinaryEdgeCreatePlan(createdParams, claim),
        graphCommandExecutionContext("transaction"),
      ),
    );
    expect(created).toMatchObject({
      outcome: "created",
      entity: "edge",
      row: { id: "planned-outcome" },
    });

    const rejectedParams = {
      ...createdParams,
      id: "planned-rejected",
      fromId: "missing-from",
    } as const;
    const rejected = await fixture.backend.transaction(async (transaction) =>
      requireDefined(transaction.commands.execute)(
        ordinaryEdgeCreatePlan(rejectedParams, {
          ...claim,
          edgeId: rejectedParams.id,
          fromId: rejectedParams.fromId,
        }),
        graphCommandExecutionContext("transaction"),
      ),
    );
    expect(rejected).toEqual({
      outcome: "rejected",
      entity: "edge",
      reason: "unknown",
    });
    expect(
      await fixture.store.edges.one.getById("planned-rejected" as never),
    ).toBeUndefined();
  });

  it("does not leave a claim when a fused endpoint check returns no row", async () => {
    const fixture = await createRecordedPostgresStore(graph);
    const to = await fixture.store.nodes.Person.create({ name: "to" });

    await fixture.store.transaction(async (transaction) => {
      await expect(
        transaction.edges.one.create(
          { kind: "Person", id: "missing-from" },
          to,
          {},
        ),
      ).rejects.toMatchObject({ details: { endpoint: "from" } });
      // Catching the refusal lets this caller-owned transaction commit. The
      // endpoint CTE must therefore prevent the claim write itself; relying on
      // an operation-owned rollback would not protect this path.
    });
    expect(await readClaimRows(fixture.backend)).toEqual([]);

    const from = await fixture.store.nodes.Person.create({ name: "from" });
    await fixture.store.nodes.Person.delete(to.id);
    await fixture.store.transaction(async (transaction) => {
      await expect(
        transaction.edges.one.create(from, to, {}),
      ).rejects.toMatchObject({ details: { endpoint: "to" } });
    });
    expect(await readClaimRows(fixture.backend)).toEqual([]);
  });

  it("refuses a cardinality conflict without inserting the losing edge", async () => {
    const fixture = await createRecordedPostgresStore(graph);
    const from = await fixture.store.nodes.Person.create({ name: "from" });
    const firstTo = await fixture.store.nodes.Person.create({ name: "first" });
    const secondTo = await fixture.store.nodes.Person.create({
      name: "second",
    });

    const incumbent = await fixture.store.edges.one.create(from, firstTo, {});
    await expect(
      fixture.store.edges.one.create(from, secondTo, {}),
    ).rejects.toMatchObject({ details: { cardinality: "one" } });

    expect(await fixture.store.edges.one.findFrom(from)).toHaveLength(1);
    expect(await readClaimRows(fixture.backend)).toEqual([
      expect.objectContaining({ edge_id: incumbent.id }),
    ]);
  });

  it("does not claim a claimless incumbent's axis when the caller commits", async () => {
    const fixture = await createRecordedPostgresStore(graph);
    const from = await fixture.store.nodes.Person.create({ name: "from" });
    const firstTo = await fixture.store.nodes.Person.create({ name: "first" });
    const secondTo = await fixture.store.nodes.Person.create({
      name: "second",
    });
    await fixture.backend.insertEdge({
      graphId: graph.id,
      id: "claimless-incumbent",
      kind: "one",
      fromKind: "Person",
      fromId: from.id,
      toKind: "Person",
      toId: firstTo.id,
      props: {},
    });

    await fixture.store.transaction(async (transaction) => {
      await expect(
        transaction.edges.one.create(from, secondTo, {}),
      ).rejects.toMatchObject({ details: { cardinality: "one" } });
    });

    expect(await readClaimRows(fixture.backend)).toEqual([]);
    expect(await fixture.store.edges.one.findFrom(from)).toHaveLength(1);
  });

  it("takes over a stale foreign claim through the fresh fallback", async () => {
    const fixture = await createRecordedPostgresStore(graph);
    const from = await fixture.store.nodes.Person.create({ name: "from" });
    const to = await fixture.store.nodes.Person.create({ name: "to" });
    const claim = fixture.backend.claimEdgeCardinality;
    if (claim === undefined) throw new Error("expected edge claim support");

    await claim({
      graphId: graph.id,
      direction: "source",
      cardinality: "one",
      edgeKind: "one",
      edgeId: "stale-holder",
      fromKind: "Person",
      fromId: from.id,
      toKind: "Person",
      toId: to.id,
    });

    fixture.reset();
    const created = await fixture.store.edges.one.create(from, to, {});
    expect(created.id).not.toBe("stale-holder");
    expect(await readClaimRows(fixture.backend)).toEqual([
      expect.objectContaining({ edge_id: created.id }),
    ]);
    expect(
      fixture.statements.some((statement) =>
        /update "typegraph_edge_claims"/iu.test(statement.query),
      ),
    ).toBe(true);
  });

  it("rolls back the fused claim statement when its edge id is duplicate", async () => {
    const fixture = await createRecordedPostgresStore(graph);
    const firstFrom = await fixture.store.nodes.Person.create({
      name: "from-1",
    });
    const secondFrom = await fixture.store.nodes.Person.create({
      name: "from-2",
    });
    const to = await fixture.store.nodes.Person.create({ name: "to" });

    const incumbent = await fixture.store.edges.one.create(
      firstFrom,
      to,
      {},
      {
        id: "duplicate-edge-id",
      },
    );
    const transaction = fixture.backend.transaction(async (transaction) => {
      const fused = transaction.commands.execute;
      await expect(
        fused(
          ordinaryEdgeCreatePlan(
            {
              graphId: graph.id,
              id: "duplicate-edge-id",
              kind: "one",
              fromKind: "Person",
              fromId: secondFrom.id,
              toKind: "Person",
              toId: to.id,
              props: {},
            },
            {
              graphId: graph.id,
              direction: "source",
              cardinality: "one",
              edgeKind: "one",
              edgeId: "duplicate-edge-id",
              fromKind: "Person",
              fromId: secondFrom.id,
              toKind: "Person",
              toId: to.id,
            },
          ),
          graphCommandExecutionContext("transaction"),
        ),
      ).rejects.toBeDefined();
      // The callback catches the statement failure. The owning transaction
      // must preserve the original duplicate and roll back its new claim.
    });
    const outcome = await transaction.catch((error: unknown) => error);
    expect(outcome).toBeInstanceOf(TransactionDoomedError);
    expect([...errorChain(outcome)]).toContainEqual(
      expect.objectContaining({ code: "23505" }),
    );

    expect(await fixture.store.edges.one.find()).toHaveLength(1);
    expect(await readClaimRows(fixture.backend)).toEqual([
      expect.objectContaining({ edge_id: incumbent.id }),
    ]);
  });

  it("refuses a fused claim that does not describe the inserted edge", async () => {
    const fixture = await createRecordedPostgresStore(graph);
    const from = await fixture.store.nodes.Person.create({ name: "from" });
    const to = await fixture.store.nodes.Person.create({ name: "to" });

    await fixture.backend.transaction(async (transaction) => {
      const fused = transaction.commands.execute;
      await expect(
        fused(
          ordinaryEdgeCreatePlan(
            {
              graphId: graph.id,
              id: "edge-id",
              kind: "one",
              fromKind: "Person",
              fromId: from.id,
              toKind: "Person",
              toId: to.id,
              props: {},
            },
            {
              graphId: graph.id,
              direction: "source",
              cardinality: "one",
              edgeKind: "one",
              edgeId: "different-edge-id",
              fromKind: "Person",
              fromId: from.id,
              toKind: "Person",
              toId: to.id,
            },
          ),
          graphCommandExecutionContext("transaction"),
        ),
      ).rejects.toMatchObject({ code: "COMPILER_INVARIANT_ERROR" });
    });

    expect(await fixture.store.edges.one.find()).toEqual([]);
    expect(await readClaimRows(fixture.backend)).toEqual([]);
  });

  it("captures a fused edge row and its claim atomically under history", async () => {
    const fixture = await createRecordedPostgresStore(graph);
    const historyStore = createStore(graph, fixture.backend, { history: true });
    const from = await historyStore.nodes.Person.create({ name: "from" });
    const to = await historyStore.nodes.Person.create({ name: "to" });

    fixture.reset();
    const created = await historyStore.edges.one.create(from, to, {});
    const schema = createSqlSchema(fixture.backend.tableNames);
    const recordedRows = await fixture.backend.execute<{ total: number }>(
      asCompiledRowsSql(sql`
        SELECT COUNT(*) AS total
        FROM ${schema.recordedEdgesTable}
        WHERE graph_id = ${graph.id} AND id = ${created.id}
      `),
    );
    expect(recordedRows[0]?.total).toBe(1);
    expect(
      fixture.statements.some((statement) =>
        /insert into "typegraph_recorded_edges"/iu.test(statement.query),
      ),
    ).toBe(true);
    const fused = fixture.statements.filter(
      (statement) =>
        /insert into "typegraph_edge_claims"/iu.test(statement.query) &&
        /insert into "typegraph_edges"/iu.test(statement.query),
    );
    expect(fused).toHaveLength(1);
  });

  it("refuses claimless live incumbents for one, unique, and oneActive", async () => {
    const fixture = await createRecordedPostgresStore(graph);
    const from = await fixture.store.nodes.Person.create({ name: "from" });
    const firstTo = await fixture.store.nodes.Person.create({ name: "first" });
    const secondTo = await fixture.store.nodes.Person.create({
      name: "second",
    });

    for (const kind of ["one", "oneActive"] as const) {
      await fixture.backend.insertEdge({
        graphId: graph.id,
        id: `claimless-${kind}`,
        kind,
        fromKind: "Person",
        fromId: from.id,
        toKind: "Person",
        toId: firstTo.id,
        props: {},
      });
      await expect(
        fixture.store.edges[kind].create(from, secondTo, {}),
      ).rejects.toMatchObject({ details: { cardinality: kind } });
    }

    await fixture.backend.insertEdge({
      graphId: graph.id,
      id: "claimless-unique",
      kind: "unique",
      fromKind: "Person",
      fromId: from.id,
      toKind: "Person",
      toId: firstTo.id,
      props: {},
    });
    await expect(
      fixture.store.edges.unique.create(from, firstTo, {}),
    ).rejects.toMatchObject({ details: { cardinality: "unique" } });
  });

  it("ignores tombstones and ended oneActive rows without weakening one", async () => {
    const fixture = await createRecordedPostgresStore(graph);
    const from = await fixture.store.nodes.Person.create({ name: "from" });
    const firstTo = await fixture.store.nodes.Person.create({ name: "first" });
    const secondTo = await fixture.store.nodes.Person.create({
      name: "second",
    });

    await fixture.backend.insertEdge({
      graphId: graph.id,
      id: "tombstone-one",
      kind: "one",
      fromKind: "Person",
      fromId: from.id,
      toKind: "Person",
      toId: firstTo.id,
      props: {},
    });
    await fixture.backend.deleteEdge({
      graphId: graph.id,
      id: "tombstone-one",
      kind: "one",
    });
    await expect(
      fixture.store.edges.one.create(from, secondTo, {}),
    ).resolves.toBeDefined();

    await fixture.backend.insertEdge({
      graphId: graph.id,
      id: "ended-active",
      kind: "oneActive",
      fromKind: "Person",
      fromId: secondTo.id,
      toKind: "Person",
      toId: firstTo.id,
      props: {},
      validTo: "2020-01-01T00:00:00.000Z",
    });
    await expect(
      fixture.store.edges.oneActive.create(secondTo, from, {}),
    ).resolves.toBeDefined();

    await fixture.backend.insertEdge({
      graphId: graph.id,
      id: "ended-one",
      kind: "one",
      fromKind: "Person",
      fromId: firstTo.id,
      toKind: "Person",
      toId: secondTo.id,
      props: {},
      validTo: "2020-01-01T00:00:00.000Z",
    });
    await expect(
      fixture.store.edges.one.create(firstTo, from, {}),
    ).rejects.toMatchObject({ details: { cardinality: "one" } });
  });

  it("refuses a stale claim plus a different claimless live edge on SQLite", async () => {
    const { backend } = createLocalSqliteBackend();
    try {
      const store = await createInitializedStore(graph, backend);
      const from = await store.nodes.Person.create({ name: "from" });
      const firstTo = await store.nodes.Person.create({ name: "first" });
      const secondTo = await store.nodes.Person.create({ name: "second" });

      await backend.claimEdgeCardinality?.({
        graphId: graph.id,
        direction: "source",
        cardinality: "one",
        edgeKind: "one",
        edgeId: "missing-stale-holder",
        fromKind: "Person",
        fromId: from.id,
        toKind: "Person",
        toId: firstTo.id,
      });
      await backend.insertEdge({
        graphId: graph.id,
        id: "claimless-live-incumbent",
        kind: "one",
        fromKind: "Person",
        fromId: from.id,
        toKind: "Person",
        toId: firstTo.id,
        props: {},
      });

      await expect(
        store.edges.one.create(from, secondTo, {}),
      ).rejects.toMatchObject({ details: { cardinality: "one" } });
    } finally {
      await backend.close();
    }
  });

  describe("a two-axis declaration (source AND target both constrained)", () => {
    it("takes the portable path for a two-axis plan, issuing both claims", async () => {
      const fixture = await createRecordedPostgresStore(bothAxesGraph);
      const from = await fixture.store.nodes.Person.create({ name: "from" });
      const to = await fixture.store.nodes.Person.create({ name: "to" });

      fixture.reset();
      const created = await fixture.store.edges.both.create(from, to, {});

      const statements = fixture.statements.map((statement) => statement.query);
      // Never fused: no single statement carries both a claim insert and an
      // edge insert for this write.
      expect(
        statements.some(
          (query) =>
            /insert into "typegraph_edge_claims"/iu.test(query) &&
            /insert into "typegraph_edges"/iu.test(query),
        ),
      ).toBe(false);
      expect(
        statements.some((query) =>
          /insert into "typegraph_edge_claims"/iu.test(query),
        ),
      ).toBe(true);
      expect(
        statements.some((query) =>
          /insert into "typegraph_edges"/iu.test(query),
        ),
      ).toBe(true);

      const rows = await readClaimRows(fixture.backend, bothAxesGraph.id);
      expect(rows.filter((row) => row.edge_id === created.id)).toHaveLength(2);
    });

    // The store never hands the port a two-axis plan — `usesGuardedCardinalityClaim`
    // requires exactly one constrained axis, so the test above always takes the
    // portable path. The port's own `claims.length > 1` refusal
    // (`operation-backend-core.ts`, before the fused CTE builder runs) is
    // therefore reachable only by calling `transaction.commands.execute`
    // directly, bypassing the store gate — which is what this test does. Per
    // AGENTS.md ("Every new command dimension ships with a custom-port
    // refusal test that reaches the fallback and proves no partial row or
    // sidecar write occurred"), this pins the port's OWN refusal rather than
    // relying on the store never asking for it.
    it("refuses a hand-built two-axis plan at the port before any SQL runs", async () => {
      const fixture = await createRecordedPostgresStore(bothAxesGraph);
      const from = await fixture.store.nodes.Person.create({
        name: "port-from",
      });
      const to = await fixture.store.nodes.Person.create({ name: "port-to" });

      fixture.reset();
      const params = {
        graphId: bothAxesGraph.id,
        id: "two-axis-port-probe",
        kind: "both",
        fromKind: "Person",
        fromId: from.id,
        toKind: "Person",
        toId: to.id,
        props: {},
      } as const;
      const claims = edgeCardinalityClaims(
        edgeCardinalityAxisReferences({
          cardinality: "one",
          targetCardinality: "one",
        }),
        {
          graphId: params.graphId,
          id: params.id,
          kind: params.kind,
          fromKind: params.fromKind,
          fromId: params.fromId,
          toKind: params.toKind,
          toId: params.toId,
        },
      );
      expect(claims).toHaveLength(2);

      const result = await fixture.backend.transaction(async (transaction) =>
        transaction.commands.execute(
          {
            kind: "edge.create",
            plan: { entity: "edge", params, cardinalityClaims: claims },
          },
          graphCommandExecutionContext("transaction"),
        ),
      );
      expect(result).toEqual({
        outcome: "unsupported",
        entity: "edge",
        dimensions: ["cardinalityClaim"],
      });
      expect(fixture.statements).toEqual([]);
      expect(await fixture.store.edges.both.find()).toEqual([]);
      expect(await readClaimRows(fixture.backend, bothAxesGraph.id)).toEqual(
        [],
      );
    });
    // MUTATION CHECK (verified): drop `targetCardinality` from `declarations`
    // in `validateAndPrepareEdgeCreate`
    // (`src/store/operations/edge-operations.ts`) — the same construction
    // site `atomic-edge-target-cardinality.test.ts` mutates. `rows.filter(...)
    // .toHaveLength(2)` drops to 1 (only the source claim lands) and this
    // test fails.

    it("refuses on a contended target axis, leaving no edge row and no residue on the source axis", async () => {
      const fixture = await createRecordedPostgresStore(bothAxesGraph);
      const alice = await fixture.store.nodes.Person.create({ name: "alice" });
      const bob = await fixture.store.nodes.Person.create({ name: "bob" });
      const carol = await fixture.store.nodes.Person.create({ name: "carol" });
      const dana = await fixture.store.nodes.Person.create({ name: "dana" });

      await fixture.store.edges.both.create(alice, bob, {});
      // carol's source axis (empty) claims fine; bob's target axis is
      // already held by alice's edge, so the whole write refuses.
      await expect(
        fixture.store.edges.both.create(carol, bob, {}),
      ).rejects.toBeInstanceOf(CardinalityError);
      expect(await fixture.store.edges.both.findTo(bob)).toHaveLength(1);

      // The refused attempt left nothing behind: the claim relation holds
      // exactly alice's edge's two axis rows, none for carol's source.
      const [incumbent] = await fixture.store.edges.both.findTo(bob);
      expectOnlyClaimsOf(
        await readClaimRows(fixture.backend, bothAxesGraph.id),
        bothAxesGraph.id,
        { cardinality: "one", targetCardinality: "one" },
        [requireDefined(incumbent)],
      );

      // And a fresh, otherwise-valid write for carol still succeeds.
      await expect(
        fixture.store.edges.both.create(carol, dana, {}),
      ).resolves.toBeDefined();
    });
    // MUTATION CHECK (verified): planting a claim for a never-inserted edge
    // on carol's source axis (via `backend.claimEdgeCardinality`) before the
    // `expectOnlyClaimsOf` call fails it with a third claim row, while the
    // later `create(carol, dana)` still passes because a stale claim is taken
    // over by design.

    it("refuses before writing (typed ConfigurationError) when the claim relation is missing, for a two-axis kind", async () => {
      const { backend } = createLocalSqliteBackend();
      const claims = edgeCardinalityClaims(
        edgeCardinalityAxisReferences({
          cardinality: "one",
          targetCardinality: "one",
        }),
        {
          graphId: bothAxesGraph.id,
          id: "e1",
          kind: "both",
          fromKind: "Person",
          fromId: "alice",
          toKind: "Person",
          toId: "bob",
        },
      );
      expect(claims).toHaveLength(2);
      const failingBackend = deriveBackend(backend, {
        claimEdgeCardinality: claimRelationMissing,
        claimEdgeCardinalityGuarded: claimRelationMissing,
        claimEdgeCardinalityBatch: claimRelationMissing,
      });
      await expect(
        claimEdgeCardinalities(
          failingBackend,
          claimsVerdict(failingBackend),
          claims,
        ),
      ).rejects.toBeInstanceOf(ConfigurationError);
      await backend.close();
    });
  });
});
