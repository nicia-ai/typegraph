/**
 * Cross-backend contract for `store.clear()` and the durable
 * contribution-materialization bookkeeping.
 *
 * `clear()` hard-deletes all data for one graph. Its status-table deletes
 * (index materializations, kind removals, reconciliation markers) have their
 * own per-dialect coverage; this suite pins the durable contribution markers,
 * which have an extra scope a plain `DELETE ... WHERE graph_id` must respect:
 * a deployment-scoped contribution keeps its physical marker under the
 * reserved deployment graph id — the shared storage it attests survives the
 * clear — while the graph-local rows (full markers for graph-scoped
 * contributions, activation markers for deployment-scoped ones) must go.
 *
 * These tests belong in the shared suite because the scoping is query-layer
 * semantics, not per-dialect wiring: only the same case run on both backends
 * proves that the marker delete is complete on SQLite and PostgreSQL alike
 * and never reaches another graph sharing the database.
 *
 * Clearing the fixture graph deletes its markers on purpose, so the suite
 * cleans the neighbor store up in `afterEach`: one backend in the lane
 * (PGlite) shares a single engine across tests.
 */
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";

import {
  createAdapterStore,
  createAdapterStoreWithSchema,
  createStore,
  defineGraph,
  defineNode,
  searchable,
} from "../../../src";
import { DEPLOYMENT_CONTRIBUTION_GRAPH_ID } from "../../../src/backend";
import {
  deriveBackend,
  projectBackendWithout,
} from "../../../src/backend/derive-backend";
import type { StrategyTableContribution } from "../../../src/backend/table-contribution";
import type {
  ContributionMaterializationIdentity,
  GraphBackend,
} from "../../../src/backend/types";
import { resolveGraphVectorSlots } from "../../../src/core";
import {
  ConfigurationError,
  ReadSetUnverifiableError,
  TransactionClosedError,
  UnsupportedBackendCapabilityError,
} from "../../../src/errors-entry";
import { inspectGraphStorage } from "../../../src/maintenance";
import { sql } from "../../../src/query/sql-fragment";
import {
  asCompiledRowsSql,
  asCompiledStatementSql,
} from "../../../src/query/sql-intent";
import type { TransactionContext } from "../../../src/store/types";
import { requireDefined } from "../../../src/utils/presence";
import { type IntegrationStore, integrationTestGraph } from "./fixtures";
import { type IntegrationTestContext } from "./test-context";

const ARTICLE_KIND = "Article";
const CONTRIBUTION_MARKER_TABLE = "typegraph_contribution_materializations";

/**
 * A second graph living in the SAME database as the suite's graph. The
 * fulltext table is one physical table whose rows are keyed by `graph_id`,
 * and the marker table is keyed by `graph_id` too, so this is the neighbor
 * whose bookkeeping a per-graph clear must never be able to destroy.
 */
const NEIGHBOR_GRAPH_ID = "clear-neighbor-graph";
const NeighborNote = defineNode("Note", {
  schema: z.object({ body: searchable({ language: "english" }) }),
});
const neighborGraph = defineGraph({
  id: NEIGHBOR_GRAPH_ID,
  nodes: { Note: { type: NeighborNote } },
  edges: {},
});
/** Term only the neighbor graph's content matches. */
const NEIGHBOR_QUERY = "unmistakable";

/** The runtime fulltext contribution — the one every backend in the lane owns. */
function fulltextContribution(
  backend: GraphBackend,
): StrategyTableContribution {
  const fulltextTable = requireDefined(
    backend.tableNames?.fulltext,
    "backend must resolve a fulltext table name",
  );
  const contribution = requireDefined(
    backend.fulltextStrategy
      ?.ownedTables(fulltextTable)
      .find((candidate) => candidate.runtimeEnsure),
    "fulltext strategy must declare a runtime contribution",
  );
  return contribution;
}

/** Vector-slot contributions, empty on a backend without vector support. */
function vectorContributions(
  backend: GraphBackend,
): readonly StrategyTableContribution[] {
  if (
    backend.capabilities.vector?.supported !== true ||
    backend.vectorStrategy === undefined
  ) {
    return [];
  }
  return resolveGraphVectorSlots(integrationTestGraph).flatMap(
    (slot) => backend.vectorStrategy?.ownedTables(slot) ?? [],
  );
}

/** Graph-local marker identity for one contribution on one graph. */
function graphMarkerIdentity(
  graphId: string,
  contribution: StrategyTableContribution,
): ContributionMaterializationIdentity {
  return {
    graphId,
    logicalName: contribution.logicalName,
    owner: contribution.owner,
    tableName: contribution.tableName,
  };
}

/** The deployment-scoped physical marker identity for one contribution. */
function deploymentMarkerIdentity(
  contribution: StrategyTableContribution,
): ContributionMaterializationIdentity {
  return graphMarkerIdentity(DEPLOYMENT_CONTRIBUTION_GRAPH_ID, contribution);
}

const PRESERVING_CLEAR_MEMBER =
  "clearGraphPreservingContributionMaterializations";

/**
 * The shape of a custom backend that implements `clearGraph` only: neither the
 * backend nor the transactions it opens carry the preserving clear.
 */
function withoutPreservingClear(backend: GraphBackend): GraphBackend {
  return deriveBackend(
    projectBackendWithout(backend, [PRESERVING_CLEAR_MEMBER]),
    {
      transaction: (fn, options) =>
        backend.transaction(
          (tx) => fn(projectBackendWithout(tx, [PRESERVING_CLEAR_MEMBER])),
          options,
        ),
    },
  );
}

function seedArticle(store: IntegrationStore) {
  return store.nodes.Article.create({
    title: "Kept or cleared",
    body: "A row the clear either removes or never reaches.",
    category: "health",
    published: true,
  });
}

// Postgres returns COUNT(*) as a string/bigint, SQLite as a number, so the
// value is genuinely not statically a number.
type CountRow = Readonly<{ cnt: unknown }>;

/** Content rows in the shared fulltext table for one graph. */
async function countFulltextRows(
  store: IntegrationStore,
  graphId: string,
): Promise<number> {
  const backend = store.backend;
  const table = requireDefined(
    backend.tableNames?.fulltext,
    "backend must resolve a fulltext table name",
  );
  const rows = await backend.execute<CountRow>(
    asCompiledRowsSql(sql`
      SELECT COUNT(*) AS cnt
      FROM ${sql.identifier(table)}
      WHERE graph_id = ${graphId}
    `),
  );
  return Number(rows[0]?.cnt ?? 0);
}

export function registerClearIntegrationTests(
  context: IntegrationTestContext,
): void {
  describe("store.clear() and contribution bookkeeping", () => {
    let neighbor:
      | Awaited<ReturnType<typeof context.createStore<typeof neighborGraph>>>
      | undefined;

    afterEach(async () => {
      const neighborStore = neighbor;
      neighbor = undefined;
      if (neighborStore === undefined) return;
      // The neighbor's rows and markers survive the suite graph's clear on
      // purpose, so only the neighbor's own clear can remove them — the
      // fulltext table is database-global, and one backend in the lane
      // (PGlite) shares a single engine across tests.
      await neighborStore.clear();
    });

    it("backend.clearGraph removes graph-scoped markers and keeps the deployment physical marker", async () => {
      const store = context.getStore();
      const backend = store.backend;
      const read = requireDefined(
        backend.getContributionMaterialization,
        "backend must read contribution markers",
      );
      const fulltext = fulltextContribution(backend);

      // Boot recorded the graph-local activation marker and the deployment
      // physical marker; vector slots carry graph-scoped markers of their own
      // where the backend materializes them.
      const graphScopedIdentities = [
        fulltext,
        ...vectorContributions(backend),
      ].map((contribution) => graphMarkerIdentity(store.graphId, contribution));
      for (const identity of graphScopedIdentities) {
        await expect(read(identity)).resolves.toBeDefined();
      }
      const deploymentMarker = await read(deploymentMarkerIdentity(fulltext));
      expect(deploymentMarker).toBeDefined();

      await backend.clearGraph(store.graphId);

      for (const identity of graphScopedIdentities) {
        await expect(read(identity)).resolves.toBeUndefined();
      }
      // The physical marker attests shared storage the per-graph delete
      // never touches; a later privileged boot can re-record graph-local rows.
      await expect(read(deploymentMarkerIdentity(fulltext))).resolves.toEqual(
        deploymentMarker,
      );
    });

    it("succeeds when contribution bookkeeping was never provisioned", async () => {
      const store = context.getStore();
      const backend = store.backend;
      const ensureMarkerTable = requireDefined(
        backend.ensureContributionMaterializationsTable,
        "backend must provision contribution markers",
      );
      const executeStatement = requireDefined(
        backend.executeStatement,
        "backend must execute statements",
      );

      await executeStatement(
        asCompiledStatementSql(
          sql`DROP TABLE ${sql.identifier(CONTRIBUTION_MARKER_TABLE)}`,
        ),
      );
      try {
        await expect(store.clear()).resolves.toBeUndefined();
      } finally {
        // The marker table is database-wide. Restore it and re-run privileged
        // store boot so later cases in a shared-engine lane see the normal
        // deployment and graph-local marker set.
        await ensureMarkerTable();
        await context.createStore(integrationTestGraph);
      }
    });

    it("rolls marker and content deletion back with a later transaction failure", async () => {
      const store = context.getStore();
      const backend = store.backend;
      if (!backend.capabilities.execution.interactiveTransactions) return;

      const read = requireDefined(
        backend.getContributionMaterialization,
        "backend must read contribution markers",
      );
      const markerIdentity = graphMarkerIdentity(
        store.graphId,
        fulltextContribution(backend),
      );
      const markerBefore = await read(markerIdentity);
      expect(markerBefore).toBeDefined();
      const article = await store.nodes.Article.create({
        title: "Survives rolled-back clear",
        body: "This content must remain after the transaction aborts.",
        category: "health",
        published: true,
      });

      await expect(
        backend.transaction(async (tx) => {
          await tx.clearGraph(store.graphId);
          throw new Error("injected failure after clearGraph");
        }),
      ).rejects.toThrow("injected failure after clearGraph");

      await expect(read(markerIdentity)).resolves.toEqual(markerBefore);
      await expect(
        store.nodes.Article.getById(article.id),
      ).resolves.toMatchObject({ id: article.id });
      expect(await countFulltextRows(store, store.graphId)).toBeGreaterThan(0);
    });

    it("does not touch another graph's markers or fulltext content", async () => {
      const store = context.getStore();
      const backend = store.backend;
      const read = requireDefined(
        backend.getContributionMaterialization,
        "backend must read contribution markers",
      );
      const fulltext = fulltextContribution(backend);

      const neighborStore = await context.createStore(neighborGraph);
      neighbor = neighborStore;
      const note = await neighborStore.nodes.Note.create({
        body: `Neighbor content that is ${NEIGHBOR_QUERY} by another graph.`,
      });
      const neighborMarker = await read(
        graphMarkerIdentity(NEIGHBOR_GRAPH_ID, fulltext),
      );
      expect(neighborMarker).toBeDefined();
      expect(await countFulltextRows(store, NEIGHBOR_GRAPH_ID)).toBe(1);

      await store.clear();

      await expect(
        read(graphMarkerIdentity(NEIGHBOR_GRAPH_ID, fulltext)),
      ).resolves.toEqual(neighborMarker);
      expect(await countFulltextRows(store, NEIGHBOR_GRAPH_ID)).toBe(1);
      await expect(
        neighborStore.nodes.Note.getById(note.id),
      ).resolves.toMatchObject({ id: note.id });
    });

    it("leaves the cleared store immediately usable for projected writes", async () => {
      const store = context.getStore();
      const backend = store.backend;
      const read = requireDefined(
        backend.getContributionMaterialization,
        "backend must read contribution markers",
      );
      const fulltext = fulltextContribution(backend);
      const markerIdentity = graphMarkerIdentity(store.graphId, fulltext);
      const markerBefore = await read(markerIdentity);
      expect(markerBefore).toBeDefined();

      await store.clear();

      await expect(read(markerIdentity)).resolves.toEqual(markerBefore);

      // A searchable write is the sharpest post-clear probe: it runs the
      // contribution gate and the fulltext projection in one statement.
      const article = await store.nodes.Article.create({
        title: "Fresh after clear",
        body: "Written after the graph was cleared.",
        category: "health",
        published: true,
      });
      const hits = await store.search.fulltext(ARTICLE_KIND, {
        query: "cleared",
        limit: 10,
      });
      expect(hits.map((hit) => hit.node.id)).toContain(article.id);
    });

    describe("on a backend without the preserving clear", () => {
      it("refuses a stated preserve and deletes nothing", async () => {
        const store = context.getStore();
        const read = requireDefined(
          store.backend.getContributionMaterialization,
          "backend must read contribution markers",
        );
        const markerIdentity = graphMarkerIdentity(
          store.graphId,
          fulltextContribution(store.backend),
        );
        const markerBefore = await read(markerIdentity);
        expect(markerBefore).toBeDefined();
        const article = await seedArticle(store);
        const limited = createStore(
          integrationTestGraph,
          withoutPreservingClear(store.backend),
        );

        const refusal = await limited
          .clear({ preserveContributionMaterializations: true })
          .catch((error: unknown) => error);

        console.log("stated-preserve refusal", refusal);
        expect(refusal).toBeInstanceOf(UnsupportedBackendCapabilityError);
        expect(
          (refusal as UnsupportedBackendCapabilityError).details,
        ).toMatchObject({ capability: PRESERVING_CLEAR_MEMBER });
        await expect(read(markerIdentity)).resolves.toEqual(markerBefore);
        await expect(
          store.nodes.Article.getById(article.id),
        ).resolves.toMatchObject({ id: article.id });
        expect(await countFulltextRows(store, store.graphId)).toBe(1);
      });

      it.each([
        ["an omitted option", undefined],
        ["a stated false", { preserveContributionMaterializations: false }],
      ] as const)(
        "clears through clearGraph for %s",
        async (_label, options) => {
          const store = context.getStore();
          const read = requireDefined(
            store.backend.getContributionMaterialization,
            "backend must read contribution markers",
          );
          const markerIdentity = graphMarkerIdentity(
            store.graphId,
            fulltextContribution(store.backend),
          );
          expect(await read(markerIdentity)).toBeDefined();
          const article = await seedArticle(store);
          const limited = createStore(
            integrationTestGraph,
            withoutPreservingClear(store.backend),
          );

          await limited.clear(options);

          await expect(
            store.nodes.Article.getById(article.id),
          ).resolves.toBeUndefined();
          expect(await countFulltextRows(store, store.graphId)).toBe(0);
          // The bundled clearGraph removes graph-local markers, and this
          // backend has no member that would keep them.
          await expect(read(markerIdentity)).resolves.toBeUndefined();
        },
      );
    });

    it("removes graph-local contribution markers when explicitly requested", async () => {
      const store = context.getStore();
      const backend = store.backend;
      const read = requireDefined(
        backend.getContributionMaterialization,
        "backend must read contribution markers",
      );
      const markerIdentity = graphMarkerIdentity(
        store.graphId,
        fulltextContribution(backend),
      );
      expect(await read(markerIdentity)).toBeDefined();

      await store.clear({ preserveContributionMaterializations: false });

      await expect(read(markerIdentity)).resolves.toBeUndefined();
    });
  });

  describe("tx.clear()", () => {
    const cleanupStores: {
      clear: (
        options?: Readonly<{ preserveContributionMaterializations?: boolean }>,
      ) => Promise<void>;
    }[] = [];

    afterEach(async () => {
      while (cleanupStores.length > 0) {
        const extra = cleanupStores.pop();
        if (extra !== undefined) {
          await extra.clear({ preserveContributionMaterializations: false });
        }
      }
    });

    it("atomically clears and repopulates a schema-managed store in one transaction", async () => {
      const store = context.getStore();
      const backend = store.backend;
      if (!backend.capabilities.execution.interactiveTransactions) return;

      const vectorSupported = backend.capabilities.vector?.supported === true;
      const oldPerson = await store.nodes.Person.create({ name: "Old Alice" });
      const oldCompany = await store.nodes.Company.create({ name: "Old Corp" });
      await store.edges.worksAt.create(oldPerson, oldCompany, {
        role: "Legacy",
      });
      await store.nodes.Article.create({
        title: "Stale article",
        body: "Obsolete stalebody content.",
        category: "archive",
        published: true,
        ...(vectorSupported ? { embedding: [1, 0, 0, 0] } : {}),
      });

      const read = requireDefined(
        backend.getContributionMaterialization,
        "backend must read contribution markers",
      );
      const fulltextMarkerIdentity = graphMarkerIdentity(
        store.graphId,
        fulltextContribution(backend),
      );
      const markerBefore = await read(fulltextMarkerIdentity);
      expect(markerBefore).toBeDefined();
      expect(store.introspect().schemaVersion).toBeDefined();

      const freshArticleId = await store.transaction(async (tx) => {
        await tx.clear();
        await tx.nodes.Person.bulkInsert([
          { props: { name: "New Bob" } },
          { props: { name: "New Carol" } },
        ]);
        const freshCompany = await tx.nodes.Company.create({
          name: "Fresh Inc",
        });
        const [bob] = await tx.nodes.Person.find({
          where: (p) => p.name.eq("New Bob"),
        });
        if (bob === undefined) {
          throw new Error("expected bulk-inserted Bob inside transaction");
        }
        await tx.edges.worksAt.create(bob, freshCompany, {
          role: "Architect",
        });
        const freshArticle = await tx.nodes.Article.create({
          title: "Fresh article",
          body: "Brand new freshbody content.",
          category: "current",
          published: true,
          ...(vectorSupported ? { embedding: [0, 1, 0, 0] } : {}),
        });
        return freshArticle.id;
      });

      // Only repopulated data survives; no stale nodes, edges, fulltext, or vectors.
      const people = await store.nodes.Person.find();
      expect(people.map((person) => person.name).toSorted()).toEqual([
        "New Bob",
        "New Carol",
      ]);
      const companies = await store.nodes.Company.find();
      expect(companies.map((company) => company.name)).toEqual(["Fresh Inc"]);
      const edges = await store.edges.worksAt.find();
      expect(edges).toHaveLength(1);
      expect(edges[0]?.role).toBe("Architect");

      const staleHits = await store.search.fulltext(ARTICLE_KIND, {
        query: "stalebody",
        limit: 10,
      });
      expect(staleHits).toEqual([]);
      const freshHits = await store.search.fulltext(ARTICLE_KIND, {
        query: "freshbody",
        limit: 10,
      });
      expect(freshHits.map((hit) => hit.node.id)).toEqual([freshArticleId]);

      const rawVectorHits =
        vectorSupported ?
          await requireDefined(backend.vectorSearch)({
            graphId: store.graphId,
            nodeKind: ARTICLE_KIND,
            fieldPath: "embedding",
            queryEmbedding: [1, 0, 0, 0],
            metric: "cosine",
            dimensions: 4,
            indexType: "hnsw",
            limit: 10,
          })
        : undefined;
      expect(rawVectorHits?.map((hit) => hit.nodeId)).toEqual(
        vectorSupported ? [freshArticleId] : undefined,
      );

      // Contribution markers were preserved by default, and schema metadata reset
      // on commit so post-transaction writes succeed without a stale-version error.
      await expect(read(fulltextMarkerIdentity)).resolves.toEqual(markerBefore);
      expect(store.introspect().schemaVersion).toBeUndefined();
      await expect(
        store.nodes.Person.create({ name: "Post Commit Person" }),
      ).resolves.toMatchObject({ name: "Post Commit Person" });
    });

    it("rolls back tx.clear() and repopulated writes when the transaction throws", async () => {
      const store = context.getStore();
      const backend = store.backend;
      if (!backend.capabilities.execution.interactiveTransactions) return;

      const vectorSupported = backend.capabilities.vector?.supported === true;
      const alice = await store.nodes.Person.create({ name: "Keep Alice" });
      const acme = await store.nodes.Company.create({ name: "Keep Acme" });
      const edge = await store.edges.worksAt.create(alice, acme, {
        role: "Founder",
      });
      const article = await store.nodes.Article.create({
        title: "Keep Article",
        body: "Original rollbackbody text.",
        category: "news",
        published: true,
        ...(vectorSupported ? { embedding: [1, 0, 0, 0] } : {}),
      });
      const schemaVersionBefore = store.introspect().schemaVersion;
      expect(schemaVersionBefore).toBeDefined();

      await expect(
        store.transaction(async (tx) => {
          await tx.clear();
          await tx.nodes.Person.create({ name: "Rolled Back Person" });
          throw new Error("abort after tx.clear");
        }),
      ).rejects.toThrow("abort after tx.clear");

      // Original data, fulltext, vectors, and schema metadata all survive rollback.
      expect(store.introspect().schemaVersion).toBe(schemaVersionBefore);
      await expect(store.nodes.Person.getById(alice.id)).resolves.toMatchObject(
        { id: alice.id, name: "Keep Alice" },
      );
      expect(await store.nodes.Person.count()).toBe(1);
      await expect(store.edges.worksAt.getById(edge.id)).resolves.toMatchObject(
        { id: edge.id, role: "Founder" },
      );
      const hits = await store.search.fulltext(ARTICLE_KIND, {
        query: "rollbackbody",
        limit: 10,
      });
      expect(hits.map((hit) => hit.node.id)).toEqual([article.id]);
      const vectorHits =
        vectorSupported ?
          await requireDefined(backend.vectorSearch)({
            graphId: store.graphId,
            nodeKind: ARTICLE_KIND,
            fieldPath: "embedding",
            queryEmbedding: [1, 0, 0, 0],
            metric: "cosine",
            dimensions: 4,
            indexType: "hnsw",
            limit: 10,
          })
        : undefined;
      expect(vectorHits?.map((hit) => hit.nodeId)).toEqual(
        vectorSupported ? [article.id] : undefined,
      );
      // Subsequent write still works under the preserved schema fence.
      await expect(
        store.nodes.Person.create({ name: "After Rollback" }),
      ).resolves.toMatchObject({ name: "After Rollback" });
    });

    it("wipes earlier writes from the same transaction before repopulating", async () => {
      const store = context.getStore();
      if (!store.backend.capabilities.execution.interactiveTransactions) return;

      await store.nodes.Person.create({ name: "Before Tx" });

      await store.transaction(async (tx) => {
        await tx.nodes.Person.create({ name: "Same Tx Before Clear" });
        await tx.clear();
        await tx.nodes.Person.create({ name: "Same Tx After Clear" });
      });

      const people = await store.nodes.Person.find();
      expect(people.map((person) => person.name)).toEqual([
        "Same Tx After Clear",
      ]);
    });

    it("counts each tx.clear() as a write intent on the receipt and on every enclosing tx.measure scope", async () => {
      const store = context.getStore();
      if (!store.backend.capabilities.execution.interactiveTransactions) return;
      await store.nodes.Person.create({ name: "Before Clear" });

      const clearOnly = await store.transactionWithReceipt(async (tx) => {
        await tx.clear();
      });
      expect(clearOnly.receipt.writes).toMatchObject({ clears: 1, total: 1 });

      const measured = await store.transactionWithReceipt(async (tx) => {
        await tx.nodes.Person.create({ name: "Outer Write" });
        const scope = await tx.measure(async (scoped) => {
          await scoped.clear();
        });
        await tx.nodes.Person.create({ name: "After Clear" });
        return scope.receipt.writes;
      });
      expect(measured.result).toMatchObject({ clears: 1, total: 1 });
      expect(measured.receipt.writes).toMatchObject({
        nodes: { Person: 2 },
        clears: 1,
        total: 3,
      });
      const people = await store.nodes.Person.find();
      expect(people.map((person) => person.name)).toEqual(["After Clear"]);
    });

    it("honors preserveContributionMaterializations: false and refuses stated preserve on backends without it", async () => {
      const store = context.getStore();
      const backend = store.backend;
      if (!backend.capabilities.execution.interactiveTransactions) return;

      const read = requireDefined(
        backend.getContributionMaterialization,
        "backend must read contribution markers",
      );
      const markerIdentity = graphMarkerIdentity(
        store.graphId,
        fulltextContribution(backend),
      );
      const markerBefore = await read(markerIdentity);
      expect(markerBefore).toBeDefined();
      const article = await seedArticle(store);

      // Refusal on a custom backend without preserving clear touches nothing.
      const limited = createStore(
        integrationTestGraph,
        withoutPreservingClear(backend),
      );
      const refusal = await limited
        .transaction(async (tx) => {
          await tx.clear({ preserveContributionMaterializations: true });
        })
        .catch((error: unknown) => error);

      expect(refusal).toBeInstanceOf(UnsupportedBackendCapabilityError);
      expect(
        (refusal as UnsupportedBackendCapabilityError).details,
      ).toMatchObject({
        capability: PRESERVING_CLEAR_MEMBER,
      });
      await expect(read(markerIdentity)).resolves.toEqual(markerBefore);
      await expect(
        store.nodes.Article.getById(article.id),
      ).resolves.toMatchObject({ id: article.id });
      expect(await countFulltextRows(store, store.graphId)).toBe(1);

      // Explicit false removes graph-local markers inside the transaction.
      await store.transaction(async (tx) => {
        await tx.clear({ preserveContributionMaterializations: false });
      });
      await expect(read(markerIdentity)).resolves.toBeUndefined();
      expect(await countFulltextRows(store, store.graphId)).toBe(0);
    });

    it("refuses tx.clear() in read-only transactions and on sealed contexts without deleting data", async () => {
      const store = context.getStore();
      if (!store.backend.capabilities.execution.interactiveTransactions) return;

      const alice = await store.nodes.Person.create({ name: "Protected" });

      const readOnlyError = await store
        .transaction(
          async (tx) => {
            await tx.clear();
          },
          { accessMode: "read_only" },
        )
        .catch((error: unknown) => error);
      expect(readOnlyError).toBeInstanceOf(UnsupportedBackendCapabilityError);
      await expect(store.nodes.Person.getById(alice.id)).resolves.toMatchObject(
        { id: alice.id },
      );

      let retainedTx:
        TransactionContext<typeof integrationTestGraph> | undefined;
      await store.transaction((tx) => {
        retainedTx = tx;
        return Promise.resolve();
      });
      const sealedError = await requireDefined(retainedTx)
        .clear()
        .catch((error: unknown) => error);
      expect(sealedError).toBeInstanceOf(TransactionClosedError);
      await expect(store.nodes.Person.getById(alice.id)).resolves.toMatchObject(
        { id: alice.id },
      );
    });

    it("integrates with history capture, transactionWithReceipt, identity, and read-set fences", async () => {
      const historyGraph = defineGraph({
        id: "tx_clear_history_integration",
        nodes: integrationTestGraph.nodes,
        edges: integrationTestGraph.edges,
        identity: integrationTestGraph.identity,
      });
      const historyStore = await context.createHistoryStore(historyGraph);
      cleanupStores.push(historyStore);

      const seededA = await historyStore.nodes.Person.create({
        name: "History Alice",
      });
      const seededB = await historyStore.nodes.Person.create({
        name: "History Bob",
      });
      await historyStore.identity.assertSame(seededA, seededB);

      const ownerBefore = await historyStore.allocationOwner();
      const originBefore = ownerBefore.origin;
      const recordedBefore = await historyStore.recordedNow();
      const anchorBefore = requireDefined(
        await historyStore.lineageRevisionNow(),
        "history store must mint a lineage anchor",
      );
      expect(recordedBefore).toBeDefined();

      // Rollback preserves history, origin, and identity class.
      await expect(
        historyStore.transaction(async (tx) => {
          await tx.clear();
          throw new Error("rollback history clear");
        }),
      ).rejects.toThrow("rollback history clear");

      const ownerAfterRollback = await historyStore.allocationOwner();
      expect(ownerAfterRollback.origin).toBe(originBefore);
      expect(await historyStore.recordedNow()).toBe(recordedBefore);
      expect(await historyStore.identity.areSame(seededA, seededB)).toBe(true);

      // tx.clear() after same-tx writes with NO post-clear writes must drop the
      // buffered pre-clear touches so flush allocates no revision and leaks no
      // recorded rows.
      const clearOnlyOutcome = await historyStore.transactionWithReceipt(
        async (tx) => {
          const doomed = await tx.nodes.Person.create({ name: "Doomed" });
          await tx.identity.assertSame(doomed, seededA);
          tx.requestRecordedRevision();
          await tx.clear();
        },
      );
      expect(clearOnlyOutcome.receipt.recorded).toBeUndefined();
      expect(clearOnlyOutcome.receipt.writes.clears).toBe(1);
      expect(await historyStore.recordedNow()).toBeUndefined();
      expect(await historyStore.nodes.Person.count()).toBe(0);
      const inspectionAfterEmptyClear = await inspectGraphStorage(historyStore);
      const recordedNodesRows = inspectionAfterEmptyClear.relations.find(
        (relation) => relation.relation === "recordedNodes",
      )?.rows;
      const identityTransitionsRows = inspectionAfterEmptyClear.relations.find(
        (relation) => relation.relation === "identityTransitions",
      )?.rows;
      expect(recordedNodesRows).toBe(0);
      expect(identityTransitionsRows).toBe(0);

      // tx.clear() + repopulate rotates origin, captures only post-clear rows
      // and identity transitions, and invalidates pre-clear read-set anchors.
      const repopulateOutcome = await historyStore.transactionWithReceipt(
        async (tx) => {
          const wipedOne = await tx.nodes.Person.create({ name: "Wiped" });
          const wipedTwo = await tx.nodes.Person.create({ name: "Wiped Two" });
          await tx.identity.assertSame(wipedOne, wipedTwo);
          await tx.clear();
          const freshOne = await tx.nodes.Person.create({ name: "Fresh One" });
          const freshTwo = await tx.nodes.Person.create({ name: "Fresh Two" });
          await tx.identity.assertSame(freshOne, freshTwo);
          return { wipedOne, freshOne, freshTwo };
        },
      );

      const recordedAfter = requireDefined(
        repopulateOutcome.receipt.recorded,
        "repopulated history transaction must allocate a recorded instant",
      );
      expect(recordedAfter).not.toBe(recordedBefore);
      const ownerAfterRepopulate = await historyStore.allocationOwner();
      expect(ownerAfterRepopulate.origin).not.toBe(originBefore);

      const atRepopulate = historyStore.asOfRecorded(recordedAfter);
      const recordedPeople = await atRepopulate
        .query()
        .from("Person", "p")
        .select((ctx) => ctx.p)
        .execute();
      expect(recordedPeople.map((person) => person.name).toSorted()).toEqual([
        "Fresh One",
        "Fresh Two",
      ]);
      expect(
        await historyStore.identity.areSame(
          repopulateOutcome.result.freshOne,
          repopulateOutcome.result.freshTwo,
        ),
      ).toBe(true);
      const transitionsForWiped = await historyStore.identity.transitionsOf(
        repopulateOutcome.result.wipedOne,
      );
      expect(transitionsForWiped.transitions).toEqual([]);

      await expect(
        historyStore.transaction((tx) =>
          tx.assertUnchangedSince(anchorBefore, [{ graph: true }]),
        ),
      ).rejects.toThrow(ReadSetUnverifiableError);
    });

    it("rotates origin and advances the revision clock under live revisionTracking", async () => {
      const trackedGraph = defineGraph({
        id: "tx_clear_revisions_integration",
        nodes: integrationTestGraph.nodes,
        edges: integrationTestGraph.edges,
        identity: integrationTestGraph.identity,
      });
      const trackedStore = await context.createStore(trackedGraph, {
        revisionTracking: true,
      });
      cleanupStores.push(trackedStore);

      const seeded = await trackedStore.nodes.Person.create({
        name: "Tracked Seed",
      });
      const trackedOwnerBefore = await trackedStore.allocationOwner();
      const originBefore = trackedOwnerBefore.origin;
      const revBefore = requireDefined(await trackedStore.revisionNow());
      const anchorBefore = requireDefined(
        await trackedStore.lineageRevisionNow(),
      );

      // Rollback leaves revision, origin, and seeded row untouched.
      await expect(
        trackedStore.transaction(async (tx) => {
          await tx.clear();
          throw new Error("rollback tracked clear");
        }),
      ).rejects.toThrow("rollback tracked clear");
      const trackedOwnerAfterRollback = await trackedStore.allocationOwner();
      expect(trackedOwnerAfterRollback.origin).toBe(originBefore);
      expect(await trackedStore.revisionNow()).toBe(revBefore);
      await expect(
        trackedStore.nodes.Person.getById(seeded.id),
      ).resolves.toMatchObject({ id: seeded.id });

      // Clear + repopulate rotates origin, advances revision, and invalidates
      // the pre-clear read-set anchor.
      await trackedStore.transaction(async (tx) => {
        await tx.nodes.Person.create({ name: "Pre Clear Tracked" });
        await tx.clear();
        await tx.nodes.Person.create({ name: "Post Clear Tracked" });
      });

      const trackedOwnerAfter = await trackedStore.allocationOwner();
      const originAfter = trackedOwnerAfter.origin;
      const revAfter = requireDefined(await trackedStore.revisionNow());
      expect(originAfter).not.toBe(originBefore);
      expect(revAfter).not.toBe(revBefore);
      const remainingTracked = await trackedStore.nodes.Person.find();
      expect(remainingTracked.map((person) => person.name)).toEqual([
        "Post Clear Tracked",
      ]);

      await expect(
        trackedStore.transaction((tx) =>
          tx.assertUnchangedSince(anchorBefore, [{ graph: true }]),
        ),
      ).rejects.toThrow(ReadSetUnverifiableError);
    });
  });

  describe("tx.clear() on an adopted transaction", () => {
    const cleanupStores: { clear: () => Promise<void> }[] = [];

    afterEach(async () => {
      while (cleanupStores.length > 0) await cleanupStores.pop()?.clear();
    });

    it("refuses on a schema-managed Store and leaves the adopted transaction usable, so later Store writes keep working", async () => {
      const backend = context.getBackend();
      if (!backend.capabilities.execution.interactiveTransactions) return;
      const [store] = await createAdapterStoreWithSchema(
        adoptedClearGraph("adopted_clear_schema_managed"),
        backend,
      );
      const [history] = await createAdapterStoreWithSchema(
        adoptedClearGraph("adopted_clear_schema_managed_history"),
        backend,
        { history: true },
      );
      cleanupStores.push(store, history);
      await store.nodes.AdoptedClearPerson.create({ name: "Seed" });
      await history.nodes.AdoptedClearPerson.create({ name: "History Seed" });
      const versionBefore = requireDefined(store.introspect().schemaVersion);

      const refusals = await backend.transactionWithNative(
        async (_target, native) => {
          const adopted = store.withTransaction(native);
          const adoptedRefusal = await adopted
            .clear()
            .catch((error: unknown) => error);
          await adopted.nodes.AdoptedClearPerson.create({ name: "Adopted" });
          let recordedRefusal: unknown;
          await history.withRecordedTransaction(native, async (tx) => {
            recordedRefusal = await tx.clear().catch((error: unknown) => error);
            await tx.nodes.AdoptedClearPerson.create({ name: "Recorded" });
          });
          return [adoptedRefusal, recordedRefusal];
        },
      );

      for (const refusal of refusals) {
        expect(refusal).toBeInstanceOf(ConfigurationError);
        expect((refusal as ConfigurationError).details).toMatchObject({
          code: "ADOPTED_TRANSACTION_CLEAR_UNSUPPORTED",
        });
      }
      expect(await backend.getActiveSchema(store.graphId)).toMatchObject({
        version: versionBefore,
      });

      // The caller's commit kept every write, and the Store still writes
      // through its own collections and through a Store-owned transaction.
      await store.nodes.AdoptedClearPerson.create({ name: "Root" });
      await store.transaction(async (tx) => {
        await tx.nodes.AdoptedClearPerson.create({ name: "Owned" });
      });
      await history.nodes.AdoptedClearPerson.create({ name: "History Root" });
      const people = await store.nodes.AdoptedClearPerson.find();
      expect(people.map((person) => person.name).toSorted()).toEqual([
        "Adopted",
        "Owned",
        "Root",
        "Seed",
      ]);
      const historyPeople = await history.nodes.AdoptedClearPerson.find();
      expect(historyPeople.map((person) => person.name).toSorted()).toEqual([
        "History Root",
        "History Seed",
        "Recorded",
      ]);
    });

    it("clears an unversioned Store on commit, keeps it on rollback, and later Store writes keep working", async () => {
      const backend = context.getBackend();
      if (!backend.capabilities.execution.interactiveTransactions) return;
      const store = createAdapterStore(
        adoptedClearGraph("adopted_clear_unversioned"),
        backend,
      );
      cleanupStores.push(store);
      await store.nodes.AdoptedClearPerson.create({ name: "Seed" });

      const rollback = new Error("caller rolls back");
      await expect(
        backend.transactionWithNative(async (_target, native) => {
          const adopted = store.withTransaction(native);
          await adopted.clear();
          await adopted.nodes.AdoptedClearPerson.create({ name: "Discarded" });
          throw rollback;
        }),
      ).rejects.toBe(rollback);
      const afterRollback = await store.nodes.AdoptedClearPerson.find();
      expect(afterRollback.map((person) => person.name)).toEqual(["Seed"]);

      await backend.transactionWithNative(async (_target, native) => {
        await store.withTransaction(native).clear();
        // A second adoption of the same open transaction writes after it.
        await store
          .withTransaction(native)
          .nodes.AdoptedClearPerson.create({ name: "Fresh" });
      });

      await store.nodes.AdoptedClearPerson.create({ name: "Root" });
      await store.transaction(async (tx) => {
        await tx.nodes.AdoptedClearPerson.create({ name: "Owned" });
      });
      const people = await store.nodes.AdoptedClearPerson.find();
      expect(people.map((person) => person.name).toSorted()).toEqual([
        "Fresh",
        "Owned",
        "Root",
      ]);
    });
  });
}

const AdoptedClearPerson = defineNode("AdoptedClearPerson", {
  schema: z.object({ name: z.string() }),
});

function adoptedClearGraph(id: string) {
  return defineGraph({
    id,
    nodes: { AdoptedClearPerson: { type: AdoptedClearPerson } },
    edges: {},
  });
}
