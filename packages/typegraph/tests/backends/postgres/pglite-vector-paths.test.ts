/**
 * pgvector paths against in-process PGlite (Postgres-in-WASM).
 *
 * Part of the PGlite correctness lane (runs in plain `pnpm test`, zero Docker).
 * This file is intentionally a **representative** slice of the pgvector surface,
 * not a re-run of the Docker pgvector suite: enough to prove pgvector works
 * end-to-end under PGlite's bundled extension (pgvector 0.8.1), while deeper
 * behavior (full metric matrices, statistical recall, idempotency edge cases)
 * stays in the Docker files.
 *
 * Two layers:
 *  - strategy-level SQL driven directly through PGlite's `client.query` (the
 *    same shape `pgvector-strategy.test.ts` drives through `pool.query`);
 *  - store/backend-level paths: `SET LOCAL hnsw.ef_search` and removed-field
 *    storage reclamation. (Legacy shared-table migration is deliberately out of
 *    scope: PGlite is new this release and never had the legacy embeddings
 *    table, which is being dropped in the same release.)
 *
 * One shared engine per file; `beforeEach` drops vector tables (dimension- and
 * reclaim-sensitive) and truncates base tables.
 */
import { sql as drizzleSql } from "drizzle-orm";
import { PgTransaction } from "drizzle-orm/pg-core";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";

import { defineGraph, defineNode, embedding } from "../../../src";
import { createPostgresBackend } from "../../../src/backend/drizzle/postgres";
import { type VectorSearchParams } from "../../../src/backend/types";
import { defineGraphExtension } from "../../../src/graph-extension";
import { pgvectorStrategy } from "../../../src/query/dialect/vector/pgvector-strategy";
import { type VectorSlot } from "../../../src/query/dialect/vector-strategy";
import {
  renderPostgres,
  sql,
  type SqlFragment,
} from "../../../src/query/sql-fragment";
import { asCompiledRowsSql } from "../../../src/query/sql-intent";
import { createStoreWithSchema } from "../../../src/store";
import { requireDefined } from "../../../src/utils/presence";
import {
  asForeignTransaction,
  ForeignPgTransaction,
} from "../../helpers/foreign-drizzle-handles";
import {
  expectFilteredHnswPlansUseIndex,
  hnswCandidateRead,
} from "./hnsw-filtered-plan";
import { expectIvfflatPlansResort } from "./ivfflat-resort-plan";
import {
  setupSharedPgliteEngine,
  type SharedPgliteEngine,
} from "./pglite-correctness-harness";

// ============================================================
// Strategy-level SQL helpers (driven through PGlite's client.query, which
// matches pg's `query(sql, params) -> { rows }` shape).
// ============================================================

const GRAPH = "g1";
const TS = "2026-06-01T00:00:00.000Z";

let engine: SharedPgliteEngine;

async function run(
  query: SqlFragment,
): Promise<readonly Record<string, unknown>[]> {
  const compiled = renderPostgres(query);
  const result = await engine.client.query<Record<string, unknown>>(
    compiled.sql,
    [...compiled.params],
  );
  return result.rows;
}

async function execAll(queries: readonly SqlFragment[]): Promise<void> {
  for (const query of queries) {
    const compiled = renderPostgres(query);
    await engine.client.query(compiled.sql, [...compiled.params]);
  }
}

function slot(
  indexType: VectorSlot["indexType"],
  metric: VectorSlot["metric"] = "cosine",
): VectorSlot {
  return {
    graphId: GRAPH,
    nodeKind: "Document",
    fieldPath: "embedding",
    dimensions: 3,
    metric,
    indexType,
  };
}

function searchParams(
  queryEmbedding: readonly number[],
  overrides: Partial<VectorSearchParams> = {},
): VectorSearchParams {
  return {
    graphId: GRAPH,
    nodeKind: "Document",
    fieldPath: "embedding",
    queryEmbedding,
    metric: "cosine",
    dimensions: 3,
    indexType: "none",
    limit: 10,
    ...overrides,
  };
}

async function createStorage(s: VectorSlot): Promise<void> {
  for (const contribution of pgvectorStrategy.ownedTables(s)) {
    for (const ddl of contribution.createDdl) {
      await engine.client.exec(ddl);
    }
  }
}

async function upsert(
  s: VectorSlot,
  nodeId: string,
  vec: readonly number[],
  graphId = GRAPH,
): Promise<void> {
  await execAll(
    pgvectorStrategy.buildUpsert(
      s,
      {
        graphId,
        nodeKind: s.nodeKind,
        nodeId,
        fieldPath: s.fieldPath,
        embedding: vec,
        dimensions: s.dimensions,
        metric: s.metric,
        indexType: s.indexType,
      },
      TS,
    ),
  );
}

beforeAll(async () => {
  engine = await setupSharedPgliteEngine();
});

afterAll(async () => {
  await engine.dispose();
});

beforeEach(async () => {
  // Drop (not truncate) per-field vector tables: these tests intentionally vary
  // dimensions and reclaim storage, so a leftover `vector(3)` table must not
  // outlive the test that created it.
  await engine.dropVectorTables();
  await engine.resetData();
});

// ============================================================
// Strategy-level pgvector SQL
// ============================================================

describe("pgvectorStrategy under PGlite (executed against bundled pgvector)", () => {
  it("ranks by cosine similarity (closest first)", async () => {
    const s = slot("none");
    await createStorage(s);
    await upsert(s, "d1", [1, 0, 0]);
    await upsert(s, "d2", [0, 1, 0]);
    await upsert(s, "d3", [0.9, 0.1, 0]);

    const rows = await run(
      pgvectorStrategy.buildSearch(s, searchParams([1, 0, 0])),
    );
    expect(rows.map((row) => row["node_id"])).toEqual(["d1", "d3", "d2"]);
    expect(Number(rows[0]?.["score"])).toBeCloseTo(1, 5);
  });

  it("ranks by l2 (euclidean) distance", async () => {
    const s = slot("none", "l2");
    await createStorage(s);
    await upsert(s, "d1", [1, 0, 0]);
    await upsert(s, "d2", [0, 5, 0]);
    await upsert(s, "d3", [0.9, 0.1, 0]);

    const rows = await run(
      pgvectorStrategy.buildSearch(
        s,
        searchParams([1, 0, 0], { metric: "l2" }),
      ),
    );
    expect(rows.map((row) => row["node_id"])).toEqual(["d1", "d3", "d2"]);
  });

  it("ranks by inner_product (pgvector-only metric)", async () => {
    const s = slot("none", "inner_product");
    await createStorage(s);
    await upsert(s, "d1", [1, 0, 0]);
    await upsert(s, "d2", [2, 0, 0]);
    await upsert(s, "d3", [0, 1, 0]);

    const rows = await run(
      pgvectorStrategy.buildSearch(
        s,
        searchParams([1, 0, 0], { metric: "inner_product" }),
      ),
    );
    expect(rows.map((row) => row["node_id"])).toEqual(["d2", "d1", "d3"]);
  });

  it("filters dissimilar rows with minScore and replaces on re-upsert", async () => {
    const s = slot("none");
    await createStorage(s);
    await upsert(s, "d1", [0, 1, 0]); // will be replaced
    await upsert(s, "d1", [1, 0, 0]);
    await upsert(s, "d2", [0, 1, 0]); // orthogonal → cosine 0

    const rows = await run(
      pgvectorStrategy.buildSearch(
        s,
        searchParams([1, 0, 0], { minScore: 0.5 }),
      ),
    );
    expect(rows.map((row) => row["node_id"])).toEqual(["d1"]);
  });

  it("deletes a node's embedding", async () => {
    const s = slot("none");
    await createStorage(s);
    await upsert(s, "d1", [1, 0, 0]);
    await execAll(
      pgvectorStrategy.buildDelete(s, {
        graphId: GRAPH,
        nodeKind: s.nodeKind,
        nodeId: "d1",
        fieldPath: s.fieldPath,
        dimensions: s.dimensions,
        metric: s.metric,
        indexType: s.indexType,
      }),
    );
    const rows = await run(
      pgvectorStrategy.buildSearch(s, searchParams([1, 0, 0])),
    );
    expect(rows).toHaveLength(0);
  });

  it("partitions by graph: another graph's identical vector does not leak", async () => {
    const s = slot("none");
    await createStorage(s);
    await upsert(s, "d1", [1, 0, 0], GRAPH);
    await upsert(s, "other", [1, 0, 0], "g2");

    const rows = await run(
      pgvectorStrategy.buildSearch(s, searchParams([1, 0, 0])),
    );
    expect(rows.map((row) => row["node_id"])).toEqual(["d1"]);
  });

  it("builds an HNSW index that executes and still ranks", async () => {
    const s = slot("hnsw");
    await createStorage(s);
    const indexDdl = pgvectorStrategy.buildCreateIndex?.(s);
    expect(indexDdl).toBeDefined();
    await execAll([requireDefined(indexDdl)]);
    await upsert(s, "d1", [1, 0, 0]);
    await upsert(s, "d2", [0, 1, 0]);

    const rows = await run(
      pgvectorStrategy.buildSearch(s, searchParams([1, 0, 0], { limit: 1 })),
    );
    expect(rows.map((row) => row["node_id"])).toEqual(["d1"]);
  });

  it("keeps the HNSW index scan and cuts tied neighbors by node id", async () => {
    const s = slot("hnsw");
    await createStorage(s);
    await execAll([requireDefined(pgvectorStrategy.buildCreateIndex?.(s))]);
    // 30 neighbors tied at distance 0, inserted out of id order, among 120
    // others.
    for (let index = 29; index >= 0; index -= 1) {
      await upsert(s, `t${String(index).padStart(2, "0")}`, [1, 0, 0]);
    }
    for (let index = 0; index < 120; index += 1) {
      const angle = 0.2 + index / 100;
      await upsert(s, `o${index}`, [Math.cos(angle), Math.sin(angle), 0.1]);
    }
    const search = pgvectorStrategy.buildSearch(
      s,
      searchParams([1, 0, 0], { limit: 5, indexType: "hnsw" }),
      sql`SELECT node_id FROM ${sql.identifier(pgvectorStrategy.tableName(GRAPH, "Document", "embedding"))}`,
    );
    const table = pgvectorStrategy.tableName(GRAPH, "Document", "embedding");
    // Statistics, as a loaded table has them: without them the planner reads
    // the primary key instead of the vector index.
    await engine.client.exec(`ANALYZE "${table}"`);
    await engine.client.exec("SET enable_seqscan = off");
    try {
      const compiled = renderPostgres(search);
      const plan = await engine.client.query<Record<string, string>>(
        `EXPLAIN ${compiled.sql}`,
        [...compiled.params],
      );
      // The candidates are read from the ordered scan of the HNSW index,
      // inside the materialized candidate wrapper, and the tie is broken
      // over every tied row it returns.
      expect(hnswCandidateRead(plan.rows, s)).toEqual({
        wrapper: true,
        indexScan: true,
      });
      const runs = new Set<string>();
      for (let run_ = 0; run_ < 10; run_ += 1) {
        const rows = await run(search);
        runs.add(rows.map((row) => String(row["node_id"])).join(","));
      }
      expect([...runs]).toEqual(["t00,t01,t02,t03,t04"]);
    } finally {
      await engine.client.exec("RESET enable_seqscan");
    }
  });

  it("reads a filtered HNSW search's candidates from the HNSW index, whatever a tiebreak would cost", async () => {
    const s = slot("hnsw");
    await createStorage(s);
    await expectFilteredHnswPlansUseIndex(
      {
        query: (text, params) =>
          engine.client.query(
            text,
            params === undefined ? undefined : [...params],
          ),
      },
      s,
      (overrides) => searchParams([1, 0, 0], overrides),
    );
  }, 120_000);

  it("re-sorts an IVFFlat relaxed-order scan above the materialized scan, for every candidate form", async () => {
    const s = slot("ivfflat");
    await createStorage(s);
    for (let index = 0; index < 300; index += 1) {
      const angle = index / 100;
      await upsert(s, `o${String(index).padStart(3, "0")}`, [
        Math.cos(angle),
        Math.sin(angle),
        0.1 * (index % 7),
      ]);
    }
    await execAll([requireDefined(pgvectorStrategy.buildCreateIndex?.(s))]);
    await expectIvfflatPlansResort(
      {
        query: (text, params) =>
          engine.client.query(
            text,
            params === undefined ? undefined : [...params],
          ),
      },
      s,
      (overrides) => searchParams([1, 0, 0], overrides),
    );
  });

  it("builds an IVFFlat index that executes", async () => {
    const s = slot("ivfflat");
    await createStorage(s);
    const indexDdl = pgvectorStrategy.buildCreateIndex?.(s);
    expect(indexDdl).toBeDefined();
    await execAll([requireDefined(indexDdl)]);
    await upsert(s, "d1", [1, 0, 0]);

    const rows = await run(
      pgvectorStrategy.buildSearch(s, searchParams([1, 0, 0], { limit: 1 })),
    );
    expect(rows.map((row) => row["node_id"])).toEqual(["d1"]);
  });
});

// ============================================================
// Store / backend-level vector paths
// ============================================================

const Document = defineNode("Doc", {
  schema: z.object({ title: z.string(), embedding: embedding(4) }),
});

function documentGraph(id: string) {
  return defineGraph({ id, nodes: { Doc: { type: Document } }, edges: {} });
}

describe("Store-level vector paths under PGlite", () => {
  it("applies hnsw.ef_search transaction-locally without leaking it", async () => {
    const backend = engine.makeBackend();
    const [store] = await createStoreWithSchema(
      documentGraph("ef_pglite"),
      backend,
    );
    await store.nodes.Doc.create({ title: "alpha", embedding: [1, 0, 0, 0] });
    await store.nodes.Doc.create({ title: "beta", embedding: [0, 1, 0, 0] });

    const readEfSearch = async () => {
      // missing_ok=true: returns NULL rather than erroring if the GUC is unset.
      const rows = await backend.execute<{ ef: string }>(
        asCompiledRowsSql(
          sql`SELECT current_setting('hnsw.ef_search', true) AS ef`,
        ),
      );
      return rows[0]?.ef;
    };

    const baseline = await readEfSearch();
    const hits = await store.search.vector("Doc", {
      fieldPath: "embedding",
      queryEmbedding: [1, 0, 0, 0],
      limit: 2,
      efSearch: 256,
    });

    // Correct nearest neighbor returned via the efSearch path...
    expect(requireDefined(hits[0]).node.title).toBe("alpha");
    // ...and the SET LOCAL rolled off — single-connection PGlite makes any leak
    // immediately visible on the next read.
    expect(await readEfSearch()).toBe(baseline);
    expect(await readEfSearch()).not.toBe("256");
  });

  it("keeps hnsw.ef_search scoped to one search on a backend over a caller's transaction from another loaded copy of Drizzle", async () => {
    const backend = engine.makeBackend();
    const graph = documentGraph("ef_pglite_foreign");
    await createStoreWithSchema(graph, backend);
    const efSearchInCallerTransaction = await backend.transactionWithNative(
      async (_target, native) => {
        const foreign = asForeignTransaction(native, ForeignPgTransaction);
        expect(foreign instanceof PgTransaction).toBe(false);
        const [store] = await createStoreWithSchema(
          graph,
          createPostgresBackend(foreign),
        );
        await store.nodes.Doc.create({
          title: "alpha",
          embedding: [1, 0, 0, 0],
        });
        const hits = await store.search.vector("Doc", {
          fieldPath: "embedding",
          queryEmbedding: [1, 0, 0, 0],
          limit: 1,
          efSearch: 256,
        });
        expect(requireDefined(hits[0]).node.title).toBe("alpha");
        // Read on the caller's transaction after the search: a SET LOCAL a
        // savepoint released would still be in force here.
        const result = await native.execute(
          drizzleSql`SELECT current_setting('hnsw.ef_search', true) AS ef`,
        );
        return (result as Readonly<{ rows: readonly { ef: string | null }[] }>)
          .rows[0]?.ef;
      },
    );
    expect(efSearchInCallerTransaction).not.toBe("256");
  });

  it("reclaims the orphaned vector table when an embedding field is removed", async () => {
    const backend = engine.makeBackend();
    const table = requireDefined(backend.vectorStrategy).tableName(
      "reclaim_pglite",
      "Document",
      "embedding",
    );

    const [store] = await createStoreWithSchema(
      defineGraph({ id: "reclaim_pglite", nodes: {}, edges: {} }),
      backend,
    );
    const withField = await store.evolve(addDocumentWithEmbedding);
    await withField
      .getNodeCollectionOrThrow("Document")
      .create({ title: "a", embedding: [1, 0, 0] });
    expect(await vectorTableExists(table)).toBe(true);

    const dropped = await withField.evolve(dropEmbeddingModifier);
    const result = await dropped.materializeRemovals();

    expect(result.reclaimedVectorFields).toEqual([
      { kind: "Document", fieldPath: "embedding", status: "reclaimed" },
    ]);
    expect(await vectorTableExists(table)).toBe(false);
  });
});

// ============================================================
// Store-level helpers
// ============================================================

async function vectorTableExists(name: string): Promise<boolean> {
  const result = await engine.client.query(
    "SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tablename = $1",
    [name],
  );
  return result.rows.length > 0;
}

const addDocumentWithEmbedding = defineGraphExtension({
  nodes: {
    Document: {
      properties: {
        title: { type: "string" },
        embedding: {
          type: "array",
          items: { type: "number" },
          embedding: { dimensions: 3 },
        },
      },
    },
  },
});

const dropEmbeddingModifier = defineGraphExtension({
  nodes: {
    Document: {
      properties: {
        title: { type: "string" },
        embedding: { type: "array", items: { type: "number" } },
      },
    },
  },
});
