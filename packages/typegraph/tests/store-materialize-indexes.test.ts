/**
 * Tests for `store.materializeIndexes()`.
 *
 * The verb runs `CREATE INDEX` DDL declared via `defineGraph({ indexes })`
 * (and, transitively, graph-extension-declared indexes once they flow into the
 * channel). Status is recorded per-database in
 * `typegraph_index_materializations`.
 *
 * Backend coverage here is SQLite-only. Postgres-specific behavior
 * (CONCURRENTLY, no AccessExclusiveLock, two-instance race) lives in
 * `tests/backends/postgres/materialize-indexes.test.ts`.
 */
import { eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { KindNotFoundError } from "../src";
import { type BackendCatalogProbes } from "../src/backend/capabilities/catalog";
import {
  deriveBackend,
  projectBackendWithout,
} from "../src/backend/derive-backend";
import { tables as defaultSqliteTables } from "../src/backend/drizzle/schema/sqlite";
import { createLocalSqliteBackend } from "../src/backend/sqlite/local";
import { defineGraph } from "../src/core/define-graph";
import { defineNode } from "../src/core/node";
import { ConfigurationError } from "../src/errors";
import { defineNodeIndex } from "../src/indexes";
import { type IndexDeclaration } from "../src/indexes/types";
import { sortedReplacer } from "../src/schema/canonical";
import { serializeIndexDeclaration } from "../src/schema/serializer";
import {
  computeIndexSignature,
  dropInvalidIndexLeftover,
} from "../src/store/materialize-indexes";
import { createStore, createStoreWithSchema } from "../src/store/store";
import { sha256Hex } from "../src/utils/hash";
import { requireDefined } from "../src/utils/presence";
import { createTestBackend } from "./test-utils";

const Person = defineNode("Person", {
  schema: z.object({
    email: z.email(),
    name: z.string(),
    isActive: z.boolean().optional(),
  }),
});

const Company = defineNode("Company", {
  schema: z.object({ name: z.string() }),
});

function buildGraph() {
  const personEmail = defineNodeIndex(Person, { fields: ["email"] });
  const personName = defineNodeIndex(Person, { fields: ["name"] });
  const companyName = defineNodeIndex(Company, { fields: ["name"] });
  return defineGraph({
    id: "materialize_test",
    nodes: { Person: { type: Person }, Company: { type: Company } },
    edges: {},
    indexes: [personEmail, personName, companyName],
  });
}

describe("Store.materializeIndexes — basic flow", () => {
  it("creates declared indexes and reports per-index status", async () => {
    const backend = createTestBackend();
    const graph = buildGraph();
    const [store] = await createStoreWithSchema(graph, backend);

    const result = await store.materializeIndexes();

    expect(result.results).toHaveLength(3);
    for (const entry of result.results) {
      expect(entry.status).toBe("created");
      expect(entry.error).toBeUndefined();
    }
  });

  it("is idempotent: a second call reports alreadyMaterialized for each index", async () => {
    const backend = createTestBackend();
    const graph = buildGraph();
    const [store] = await createStoreWithSchema(graph, backend);

    await store.materializeIndexes();
    const second = await store.materializeIndexes();

    for (const entry of second.results) {
      expect(entry.status).toBe("alreadyMaterialized");
    }
  });

  it("filters by kind", async () => {
    const backend = createTestBackend();
    const graph = buildGraph();
    const [store] = await createStoreWithSchema(graph, backend);

    const result = await store.materializeIndexes({ kinds: ["Person"] });

    expect(result.results).toHaveLength(2);
    for (const entry of result.results) {
      expect(entry.kind).toBe("Person");
      expect(entry.status).toBe("created");
    }
  });

  it("throws KindNotFoundError for an unknown kind name", async () => {
    const backend = createTestBackend();
    const graph = buildGraph();
    const [store] = await createStoreWithSchema(graph, backend);

    const caught = await store
      .materializeIndexes({ kinds: ["NotARealKind"] })
      .catch((error: unknown) => error);
    expect(caught).toBeInstanceOf(KindNotFoundError);
    expect((caught as KindNotFoundError).kindName).toBe("NotARealKind");
  });

  it("throws MATERIALIZE_BEFORE_INITIALIZE if the store has no schema yet", async () => {
    const backend = createTestBackend();
    const graph = buildGraph();
    const store = createStore(graph, backend);

    const caught = await store
      .materializeIndexes()
      .catch((error: unknown) => error);
    expect(caught).toBeInstanceOf(ConfigurationError);
    expect((caught as ConfigurationError).details).toMatchObject({
      code: "MATERIALIZE_BEFORE_INITIALIZE",
    });
  });
});

describe("Store.materializeIndexes — status table", () => {
  it("records one row per declared index, keyed on index_name", async () => {
    const { db, backend } = createLocalSqliteBackend();
    const graph = buildGraph();
    const [store] = await createStoreWithSchema(graph, backend);

    await store.materializeIndexes();

    const rows = await db
      .select()
      .from(defaultSqliteTables.indexMaterializations);
    expect(rows).toHaveLength(3);
    for (const row of rows) {
      expect(row.graphId).toBe(graph.id);
      expect(row.signature).toMatch(/^[0-9a-f]+$/);
      expect(row.materializedAt).not.toBeNull();
      expect(row.lastError).toBeNull();
    }
    await backend.close();
  });

  it("preserves materializedAt across a later failure on the same index", async () => {
    const { db, backend } = createLocalSqliteBackend();
    const graph = buildGraph();
    const [store] = await createStoreWithSchema(graph, backend);

    await store.materializeIndexes();
    const [firstRow] = await db
      .select()
      .from(defaultSqliteTables.indexMaterializations)
      .where(eq(defaultSqliteTables.indexMaterializations.kind, "Person"));
    const firstMaterializedAt = requireDefined(firstRow).materializedAt;
    expect(firstMaterializedAt).not.toBeNull();

    await requireDefined(backend.recordIndexMaterialization)({
      indexName: requireDefined(firstRow).indexName,
      graphId: graph.id,
      entity: "node",
      kind: "Person",
      signature: requireDefined(firstRow).signature,
      schemaVersion: requireDefined(firstRow).schemaVersion,
      attemptedAt: new Date().toISOString(),
      materializedAt: undefined,
      error: "simulated failure",
    });

    const [after] = await db
      .select()
      .from(defaultSqliteTables.indexMaterializations)
      .where(
        eq(
          defaultSqliteTables.indexMaterializations.indexName,
          requireDefined(firstRow).indexName,
        ),
      );

    expect(requireDefined(after).materializedAt).toBe(firstMaterializedAt);
    expect(requireDefined(after).lastError).toBe("simulated failure");
    await backend.close();
  });
});

/** What every release up to 0.77 recorded for `index`. */
function signatureBeforeRevisions(
  dialect: "sqlite" | "postgres",
  index: IndexDeclaration,
): Promise<string> {
  return sha256Hex(
    JSON.stringify(
      {
        dialect,
        targetTableName: "typegraph_nodes",
        declaration: serializeIndexDeclaration(index),
      },
      sortedReplacer,
    ),
    16,
  );
}

describe("Store.materializeIndexes — signature drift", () => {
  it("detects signature drift and reports failed without re-creating", async () => {
    const backend = createTestBackend();
    const graph = buildGraph();
    const [store] = await createStoreWithSchema(graph, backend);

    // Pre-populate a materialization row with a deliberately wrong
    // signature for one of the declared indexes. The next call should
    // see signature drift and surface a failed result without
    // attempting the DDL.
    const declared = requireDefined(requireDefined(graph.indexes)[0]);
    await requireDefined(backend.recordIndexMaterialization)({
      indexName: declared.name,
      graphId: "some_other_graph",
      entity: declared.entity,
      kind: declared.kind,
      signature: "00000000deadbeef",
      schemaVersion: 1,
      attemptedAt: new Date().toISOString(),
      materializedAt: new Date().toISOString(),
      error: undefined,
    });

    const result = await store.materializeIndexes();
    const drifted = result.results.find(
      (entry) => entry.indexName === declared.name,
    );
    expect(drifted?.status).toBe("failed");
    expect(drifted?.error?.message).toContain("different signature");
    expect(drifted?.error?.message).toContain("some_other_graph");
  });

  it("only a PostgreSQL index over a number or boolean changed its signature with the guarded expressions", async () => {
    const Meter = defineNode("Meter", {
      schema: z.object({
        x: z.number(),
        on: z.boolean(),
        at: z.date(),
        label: z.string(),
      }),
    });
    const indexes = {
      text: defineNodeIndex(Meter, { name: "i", fields: ["label"] }),
      date: defineNodeIndex(Meter, { name: "i", fields: ["at"] }),
      number: defineNodeIndex(Meter, { name: "i", fields: ["x"] }),
      boolean: defineNodeIndex(Meter, {
        name: "i",
        fields: ["label"],
        where: (where) => where.on.eq(true),
      }),
    };
    const unchanged = (dialect: "sqlite" | "postgres") =>
      Promise.all(
        Object.entries(indexes).map(async ([label, index]) => [
          label,
          (await computeIndexSignature(dialect, "typegraph_nodes", index)) ===
            (await signatureBeforeRevisions(dialect, index)),
        ]),
      );

    expect(Object.fromEntries(await unchanged("postgres"))).toEqual({
      text: true,
      date: true,
      number: false,
      boolean: false,
    });
    expect(Object.fromEntries(await unchanged("sqlite"))).toEqual({
      text: true,
      date: true,
      number: true,
      boolean: true,
    });
  });

  it("stopOnError halts on first failure", async () => {
    const backend = createTestBackend();
    const graph = buildGraph();
    const [store] = await createStoreWithSchema(graph, backend);

    // Drift on the first declared index.
    const declared = requireDefined(requireDefined(graph.indexes)[0]);
    await requireDefined(backend.recordIndexMaterialization)({
      indexName: declared.name,
      graphId: "other",
      entity: declared.entity,
      kind: declared.kind,
      signature: "wrongsignature",
      schemaVersion: 1,
      attemptedAt: new Date().toISOString(),
      materializedAt: new Date().toISOString(),
      error: undefined,
    });

    const result = await store.materializeIndexes({ stopOnError: true });
    expect(result.results).toHaveLength(1);
    expect(requireDefined(result.results[0]).status).toBe("failed");
  });

  it("computeIndexSignature is unaffected by a present-but-empty keySystemColumns", async () => {
    // Regression: computeIndexSignature hashed the raw declaration object.
    // `defineGraph` accepts pre-built `IndexDeclaration`s directly (bypassing
    // `defineNodeIndex`'s own canonicalization), so a hand-authored
    // declaration with `keySystemColumns: []` present hashed differently
    // from the same declaration with the field omitted — spuriously forcing
    // re-materialization for no real shape change, and narrowly falsifying
    // the changeset's "materialization signatures are unaffected" claim.
    const omitted = defineNodeIndex(Person, { fields: ["email"] });
    const presentButEmpty = { ...omitted, keySystemColumns: [] };

    const signatureOmitted = await computeIndexSignature(
      "sqlite",
      "typegraph_nodes",
      omitted,
    );
    const signaturePresentButEmpty = await computeIndexSignature(
      "sqlite",
      "typegraph_nodes",
      presentButEmpty,
    );

    expect(signaturePresentButEmpty).toBe(signatureOmitted);
  });

  it("includes ordered key direction in the materialization signature", async () => {
    const ascending = defineNodeIndex(Person, {
      keys: [{ field: "name", direction: "asc" }],
    });
    const descending = defineNodeIndex(Person, {
      keys: [{ field: "name", direction: "desc" }],
      name: ascending.name,
    });

    await expect(
      computeIndexSignature("sqlite", "typegraph_nodes", ascending),
    ).resolves.not.toBe(
      await computeIndexSignature("sqlite", "typegraph_nodes", descending),
    );
  });
});

describe("Store.materializeIndexes — legacy DB bootstrap", () => {
  it("creates the status table on first call against a DB missing it", async () => {
    const { db, backend } = createLocalSqliteBackend();
    const graph = buildGraph();
    const [store] = await createStoreWithSchema(graph, backend);

    // Simulate a legacy DB that has base tables but lacks the new
    // status table.
    db.run(sql`DROP TABLE IF EXISTS "typegraph_index_materializations"`);

    // materializeIndexes must call bootstrapTables before reading;
    // CREATE TABLE IF NOT EXISTS is idempotent so this also covers
    // fresh DBs.
    const result = await store.materializeIndexes();
    expect(result.results.length).toBeGreaterThan(0);
    for (const entry of result.results) {
      expect(entry.status).toBe("created");
    }
    await backend.close();
  });
});

describe("Store.materializeIndexes — empty / no-op cases", () => {
  let backend: ReturnType<typeof createTestBackend>;

  beforeEach(() => {
    backend = createTestBackend();
  });

  it("returns an empty result when the graph declares no indexes", async () => {
    const graph = defineGraph({
      id: "no_indexes",
      nodes: { Person: { type: Person } },
      edges: {},
    });
    const [store] = await createStoreWithSchema(graph, backend);
    const result = await store.materializeIndexes();
    expect(result.results).toEqual([]);
  });
});

describe("graph-extension-declared relational indexes flow through materializeIndexes", () => {
  it("materializes a node index declared in a graph extension", async () => {
    const backend = createTestBackend();
    const baseGraph = defineGraph({
      id: "runtime_index_materialize",
      nodes: { Person: { type: Person } },
      edges: {},
    });
    const [store] = await createStoreWithSchema(baseGraph, backend);

    const { defineGraphExtension } = await import("../src/graph-extension");
    const evolved = await store.evolve(
      defineGraphExtension({
        nodes: { Paper: { properties: { doi: { type: "string" } } } },
        indexes: [
          {
            entity: "node",
            kind: "Paper",
            name: "paper_by_doi",
            fields: ["doi"],
          },
        ],
      }),
    );

    const result = await evolved.materializeIndexes();
    const paperIndex = result.results.find(
      (entry) => entry.indexName === "paper_by_doi",
    );
    expect(paperIndex).toBeDefined();
    expect(paperIndex?.kind).toBe("Paper");
    expect(paperIndex?.entity).toBe("node");
    // Graph-extension-declared relational indexes go through the same DDL
    // path as compile-time ones — `created` confirms the SQL ran.
    expect(paperIndex?.status).toBe("created");
  });
});

function fakeCatalog(): {
  catalog: BackendCatalogProbes;
  drop: ReturnType<typeof vi.fn>;
} {
  const drop = vi.fn(() => Promise.resolve());
  return {
    catalog: { dropInvalidIndex: drop } as unknown as BackendCatalogProbes,
    drop,
  };
}

describe("dropInvalidIndexLeftover", () => {
  it("calls catalog.dropInvalidIndex when the backend has executeDdl", async () => {
    const backend = createTestBackend();
    const { catalog, drop } = fakeCatalog();

    await dropInvalidIndexLeftover(
      backend,
      catalog,
      "zz_fake_invalid_leftover",
    );

    expect(drop).toHaveBeenCalledExactlyOnceWith("zz_fake_invalid_leftover");
  });

  // Drop matrix: a backend narrowed without `executeDdl` — the same
  // narrowing a history-enabled Store's projection applies — must never
  // reach `catalog.dropInvalidIndex`, even though the catalog member has no
  // such check of its own (a "fake invalid leftover": the spy stands in for
  // an index the catalog would otherwise report invalid and drop).
  it("never calls catalog.dropInvalidIndex when the backend is narrowed to omit executeDdl", async () => {
    const backend = projectBackendWithout(createTestBackend(), ["executeDdl"]);
    const { catalog, drop } = fakeCatalog();

    await dropInvalidIndexLeftover(
      backend,
      catalog,
      "zz_fake_invalid_leftover",
    );

    expect(drop).not.toHaveBeenCalled();
  });
});

describe("materializeIndexes / materializeSystemIndexes — catalog refusal ordering", () => {
  it("materializeIndexes refuses CATALOG_UNAVAILABLE before the status-table ensure step and skips both for a kind filter with no candidates; materializeSystemIndexes ensures first", async () => {
    const rawBackend = createTestBackend();
    const ensureIndexMaterializationsTable = vi.fn(
      requireDefined(rawBackend.ensureIndexMaterializationsTable),
    );
    // `deriveBackend` decorates the catalog-less projection with a spy, per
    // the construction ratchet (AGENTS.md) — never a spread of a *Backend
    // identifier.
    const backendWithoutCatalog = deriveBackend(
      projectBackendWithout(rawBackend, ["catalog"]),
      { ensureIndexMaterializationsTable },
    );
    const graph = buildGraph();
    // `systemIndexes: "skip"` keeps boot from touching the catalog-less
    // backend's status table itself, so the spy's call count below starts
    // at zero and reflects only the calls this test makes.
    const [store] = await createStoreWithSchema(graph, backendWithoutCatalog, {
      systemIndexes: "skip",
    });

    // No declared index matches an empty kind filter, so `materializeIndexes`
    // returns via its empty-candidate short circuit before ever reaching the
    // status-table ensure step.
    await expect(store.materializeIndexes({ kinds: [] })).resolves.toEqual({
      results: [],
    });
    expect(ensureIndexMaterializationsTable).not.toHaveBeenCalled();

    let materializeIndexesError: unknown;
    try {
      await store.materializeIndexes();
    } catch (error) {
      materializeIndexesError = error;
    }
    expect(materializeIndexesError).toBeInstanceOf(ConfigurationError);
    expect(
      (materializeIndexesError as ConfigurationError).details["code"],
    ).toBe("CATALOG_UNAVAILABLE");
    // Refused by `preflightIndexMaterialization`, before any I/O, so the
    // status table is never created for a call that cannot build anything.
    expect(ensureIndexMaterializationsTable).not.toHaveBeenCalled();

    let materializeSystemIndexesError: unknown;
    try {
      await store.materializeSystemIndexes();
    } catch (error) {
      materializeSystemIndexesError = error;
    }
    expect(materializeSystemIndexesError).toBeInstanceOf(ConfigurationError);
    expect(
      (materializeSystemIndexesError as ConfigurationError).details["code"],
    ).toBe("CATALOG_UNAVAILABLE");
    // `materializeSystemIndexes` has no preflight and no candidate short
    // circuit: it runs its ensure step and then refuses.
    expect(ensureIndexMaterializationsTable).toHaveBeenCalledTimes(1);
  });
});
