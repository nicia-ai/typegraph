/**
 * importGraph round-trip batching.
 *
 * The import path previously processed every node and edge one row at a
 * time (existence probe, per-constraint uniqueness check, single-row
 * INSERT per node; two endpoint reads and a single-row INSERT per edge)
 * despite slicing by batchSize. It must now batch per slice: existence
 * probes through getNodes/getEdges, uniqueness pre-checks through
 * checkUniqueBatch, node inserts through insertNodesBatch (+ batched side
 * effects), and edge inserts through insertEdgesBatch — while keeping the
 * per-row semantics: conflicts route by onConflict, a uniqueness conflict
 * is a per-row error entry (not an import abort), and reference
 * validation rejects missing or tombstoned endpoints.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  ConfigurationError,
  createStoreWithSchema,
  defineEdge,
  defineGraph,
  defineNode,
  searchable,
} from "../src";
import {
  deriveBackend,
  type ExactBackendOverlay,
} from "../src/backend/derive-backend";
import { createLocalSqliteBackend } from "../src/backend/sqlite/local";
import type { GraphBackend, TransactionBackend } from "../src/backend/types";
import { TransactionDoomedError } from "../src/errors";
import {
  FORMAT_VERSION,
  type GraphData,
  importGraph,
  type ImportOptions,
  ImportOptionsSchema,
} from "../src/interchange";
import { requireDefined } from "../src/utils/presence";

const Person = defineNode("Person", {
  schema: z.object({ name: z.string(), email: z.string() }),
});

const Note = defineNode("Note", {
  schema: z.object({ body: searchable() }),
});

const knows = defineEdge("knows");
const exclusive = defineEdge("exclusive");

function buildGraph() {
  return defineGraph({
    id: "import-batching",
    nodes: {
      Person: {
        type: Person,
        unique: [
          {
            name: "person_email",
            fields: ["email"],
            scope: "kind",
            collation: "binary",
          },
        ],
      },
      Note: { type: Note },
    },
    edges: {
      knows: { type: knows, from: [Person], to: [Person] },
      exclusive: {
        type: exclusive,
        from: [Person],
        to: [Person],
        cardinality: "one",
      },
    },
  });
}

function importOptions(overrides: Partial<ImportOptions> = {}): ImportOptions {
  return {
    onConflict: "skip",
    onUnknownProperty: "error",
    validateReferences: true,
    batchSize: 100,
    refreshStatistics: false,
    ...overrides,
  };
}

function payload(
  nodes: GraphData["nodes"],
  edges: GraphData["edges"] = [],
): GraphData {
  return {
    formatVersion: FORMAT_VERSION,
    exportedAt: new Date().toISOString(),
    source: { type: "external", description: "import-batching test" },
    nodes,
    edges,
  };
}

function personNode(index: number): GraphData["nodes"][number] {
  return {
    kind: "Person",
    id: `p-${index}`,
    properties: { name: `person-${index}`, email: `p${index}@example.com` },
  };
}

function knowsEdge(index: number): GraphData["edges"][number] {
  return {
    kind: "knows",
    id: `k-${index}`,
    from: { kind: "Person", id: `p-${index}` },
    to: { kind: "Person", id: `p-${(index + 1) % 50}` },
    properties: {},
  };
}

type CallCounts = Record<string, number>;

const COUNTED_METHODS = [
  "getNode",
  "getNodes",
  "getEdge",
  "getEdges",
  "checkUnique",
  "checkUniqueBatch",
  "insertNode",
  "insertNodesBatch",
  "insertEdge",
  "insertEdgesBatch",
  "insertUnique",
  "insertUniqueBatch",
  "upsertFulltext",
  "upsertFulltextBatch",
  "countEdgesFrom",
  "edgeExistsBetween",
  "findEdgesByHeterogeneousEndpointSet",
] as const;

function withCallCounts(backend: GraphBackend): {
  backend: GraphBackend;
  counts: CallCounts;
} {
  const counts: CallCounts = {};
  for (const name of COUNTED_METHODS) counts[name] = 0;

  function wrapMethods<T extends GraphBackend | TransactionBackend>(
    target: T,
  ): T {
    // Built from a name list rather than written as a literal, so the overlay
    // carries an assertion: `ExactBackendOverlay<T, Partial<T>>` reduces to
    // `Partial<T>` only once `T` is resolved, and the checker cannot verify
    // that against an unresolved type parameter.
    const overrides: Record<string, unknown> = {};
    for (const name of COUNTED_METHODS) {
      const original = (target as Record<string, unknown>)[name];
      if (typeof original !== "function") continue;
      overrides[name] = (...args: unknown[]) => {
        counts[name] = (counts[name] ?? 0) + 1;
        return (original as (...a: unknown[]) => unknown).apply(target, args);
      };
    }
    return deriveBackend<T, Partial<T>>(
      target,
      overrides as ExactBackendOverlay<T, Partial<T>>,
    );
  }

  const counted: GraphBackend = deriveBackend(wrapMethods(backend), {
    transaction: (fn, options) =>
      backend.transaction((target) => fn(wrapMethods(target)), options),
  });
  return { backend: counted, counts };
}

async function withCountedStore<T>(
  run: (
    store: Awaited<
      ReturnType<typeof createStoreWithSchema<ReturnType<typeof buildGraph>>>
    >[0],
    counts: CallCounts,
  ) => Promise<T>,
): Promise<T> {
  const { backend: raw } = createLocalSqliteBackend();
  try {
    const { backend, counts } = withCallCounts(raw);
    const [store] = await createStoreWithSchema(buildGraph(), backend);
    for (const name of COUNTED_METHODS) counts[name] = 0;
    return await run(store, counts);
  } finally {
    await raw.close();
  }
}

function withHeterogeneousReadRefusal(
  backend: GraphBackend,
  errorCode: string,
): { backend: GraphBackend; calls: () => number } {
  let calls = 0;
  function refusal(): never {
    calls += 1;
    throw new ConfigurationError("synthetic heterogeneous read refusal", {
      code: errorCode,
    });
  }
  function wrapTransaction(target: TransactionBackend): TransactionBackend {
    return deriveBackend(target, {
      findEdgesByHeterogeneousEndpointSet: refusal,
    } satisfies ExactBackendOverlay<
      TransactionBackend,
      Partial<TransactionBackend>
    >);
  }
  return {
    backend: deriveBackend(backend, {
      findEdgesByHeterogeneousEndpointSet: refusal,
      transaction: (run, options) =>
        backend.transaction((target) => run(wrapTransaction(target)), options),
    } satisfies ExactBackendOverlay<GraphBackend, Partial<GraphBackend>>),
    calls: () => calls,
  };
}

const NODE_COUNT = 50;

describe("importGraph batching", () => {
  it("defaults batchSize to 1000 (round-trip cost dominates small batches)", () => {
    expect(ImportOptionsSchema.parse({ onConflict: "error" }).batchSize).toBe(
      1000,
    );
  });

  it("resolves schema defaults for direct calls that omit them", async () => {
    // importGraph parses its options at the boundary; a caller passing
    // only `onConflict` (the docs' minimal example) must get the
    // batchSize default applied — previously options.batchSize was read
    // raw and the import crashed on `undefined`.
    await withCountedStore(async (store, counts) => {
      const result = await importGraph(
        store,
        payload(Array.from({ length: 1500 }, (_, index) => personNode(index))),
        { onConflict: "error" },
      );

      expect(result.success).toBe(true);
      expect(result.nodes.created).toBe(1500);
      // 1500 rows at the 1000-row default = exactly two slices.
      expect(counts["insertNodesBatch"]).toBe(2);
    });
  });

  it("chunks fulltext sync by the driver bind budget on large slices", async () => {
    // The FTS5 batch upsert emits ONE statement over every row in the
    // import slice (6 binds per row). better-sqlite3's budget is 32,766,
    // so a 6,000-row searchable slice (36,000 binds) overflowed the
    // statement before the backend wrappers chunked by bind budget.
    const { backend } = createLocalSqliteBackend();
    try {
      const [store] = await createStoreWithSchema(buildGraph(), backend);
      const noteCount = 6000;
      const result = await importGraph(
        store,
        payload(
          Array.from({ length: noteCount }, (_, index) => ({
            kind: "Note",
            id: `note-${index}`,
            properties: { body: `searchable body ${index}` },
          })),
        ),
        { onConflict: "error", batchSize: noteCount },
      );

      expect(result.success).toBe(true);
      expect(result.nodes.created).toBe(noteCount);
    } finally {
      await backend.close();
    }
  });

  it("imports nodes through batched probes, inserts, and side effects", async () => {
    await withCountedStore(async (store, counts) => {
      const result = await importGraph(
        store,
        payload(
          Array.from({ length: NODE_COUNT }, (_, index) => personNode(index)),
        ),
        importOptions(),
      );

      expect(result.success).toBe(true);
      expect(result.nodes.created).toBe(NODE_COUNT);

      expect(counts["getNode"]).toBe(0);
      expect(counts["getNodes"]).toBeLessThanOrEqual(2);
      expect(counts["checkUnique"]).toBe(0);
      expect(counts["checkUniqueBatch"]).toBe(1);
      expect(counts["insertNode"]).toBe(0);
      expect(counts["insertNodesBatch"]).toBe(1);
      expect(counts["insertUnique"]).toBe(0);
      expect(counts["insertUniqueBatch"]).toBe(1);
    });
  });

  it("imports edges through batched endpoint checks and inserts", async () => {
    await withCountedStore(async (store, counts) => {
      const result = await importGraph(
        store,
        payload(
          Array.from({ length: NODE_COUNT }, (_, index) => personNode(index)),
          Array.from({ length: NODE_COUNT }, (_, index) => knowsEdge(index)),
        ),
        importOptions(),
      );

      expect(result.success).toBe(true);
      expect(result.edges.created).toBe(NODE_COUNT);

      expect(counts["getEdge"]).toBe(0);
      expect(counts["getEdges"]).toBe(1);
      expect(counts["insertEdge"]).toBe(0);
      expect(counts["insertEdgesBatch"]).toBe(1);
    });
  });

  it("prefetches cardinality axes with one set-oriented read", async () => {
    await withCountedStore(async (store, counts) => {
      const result = await importGraph(
        store,
        payload(
          Array.from({ length: NODE_COUNT }, (_, index) => personNode(index)),
          Array.from({ length: NODE_COUNT }, (_, index) => ({
            kind: "exclusive",
            id: `exclusive-${index}`,
            from: { kind: "Person", id: "p-0" },
            to: { kind: "Person", id: `p-${index + 1}` },
            properties: {},
          })),
        ),
        importOptions(),
      );

      expect(result.edges.created).toBe(1);
      expect(result.edges.updated).toBe(0);
      expect(result.errors).toHaveLength(NODE_COUNT - 1);
      // The first row's axis is checked from the prefetched set. Later rows
      // are rejected by the pending overlay, so no per-row count query runs.
      expect(counts["findEdgesByHeterogeneousEndpointSet"]).toBe(1);
      expect(counts["countEdgesFrom"]).toBe(0);
    });
  });

  it("falls back to singleton cardinality probes on bind-budget refusal", async () => {
    // Exercise the real bundled `findEdgesByHeterogeneousEndpointSet` bind-budget
    // refusal (`maxBindParameters: 20` with 16 exclusive edge kinds =>
    // `20 - 4 - 16 = 0` endpoint binds, triggering
    // `EDGE_HETEROGENEOUS_READ_BIND_BUDGET_EXCEEDED` on the undecorated bundled
    // backend so importGraph falls back to singleton cardinality probes).
    const { backend: raw } = createLocalSqliteBackend({
      capabilities: { maxBindParameters: 20 },
    });
    try {
      const exclusiveEdges = Object.fromEntries(
        Array.from({ length: 16 }, (_, index) => {
          const name = `exclusive_${index}`;
          const edgeType = defineEdge(name, { schema: z.object({}) });
          return [
            name,
            {
              type: edgeType,
              from: [Person],
              to: [Person],
              cardinality: "one" as const,
            },
          ];
        }),
      );
      const wideGraph = defineGraph({
        id: "import_batching_bind_budget_fallback",
        nodes: { Person: { type: Person } },
        edges: exclusiveEdges,
      });
      const [store] = await createStoreWithSchema(wideGraph, raw);
      const edges = Array.from({ length: 16 }, (_, index) => ({
        kind: `exclusive_${index}`,
        id: `exclusive-refusal-${index}`,
        from: { kind: "Person", id: "p-0" },
        to: { kind: "Person", id: "p-1" },
        properties: {},
      }));
      const result = await importGraph(
        store,
        payload([personNode(0), personNode(1)], edges),
        importOptions(),
      );

      expect(result.success).toBe(true);
      expect(result.edges.created).toBe(16);
    } finally {
      await raw.close();
    }
  });

  it("dooms the transaction when a decorated heterogeneous read refuses", async () => {
    // Under CONTRACT.md Terms + G2, a decorated
    // `findEdgesByHeterogeneousEndpointSet` is effect-bearing, so its throw
    // dooms the transaction rather than falling back inside the same session.
    const { backend: raw } = createLocalSqliteBackend();
    try {
      const refused = withHeterogeneousReadRefusal(
        raw,
        "EDGE_HETEROGENEOUS_READ_BIND_BUDGET_EXCEEDED",
      );
      const [store] = await createStoreWithSchema(
        buildGraph(),
        refused.backend,
      );
      await expect(
        importGraph(
          store,
          payload(
            [personNode(0), personNode(1)],
            [
              {
                kind: "exclusive",
                id: "exclusive-refusal-0",
                from: { kind: "Person", id: "p-0" },
                to: { kind: "Person", id: "p-1" },
                properties: {},
              },
            ],
          ),
          importOptions(),
        ),
      ).rejects.toBeInstanceOf(TransactionDoomedError);
      expect(refused.calls()).toBe(1);
    } finally {
      await raw.close();
    }
  });

  it("does not hide unrelated heterogeneous read failures", async () => {
    const { backend: raw } = createLocalSqliteBackend();
    try {
      const refused = withHeterogeneousReadRefusal(raw, "UNRELATED_FAILURE");
      const [store] = await createStoreWithSchema(
        buildGraph(),
        refused.backend,
      );

      await expect(
        importGraph(
          store,
          payload(
            [personNode(0), personNode(1)],
            [
              {
                kind: "exclusive",
                id: "exclusive-unrelated-failure",
                from: { kind: "Person", id: "p-0" },
                to: { kind: "Person", id: "p-1" },
                properties: {},
              },
            ],
          ),
          importOptions(),
        ),
      ).rejects.toThrow("synthetic heterogeneous read refusal");
      expect(refused.calls()).toBe(1);
    } finally {
      await raw.close();
    }
  });

  it("syncs searchable imports through the fulltext batch", async () => {
    await withCountedStore(async (store, counts) => {
      const notes = Array.from({ length: 20 }, (_, index) => ({
        kind: "Note",
        id: `n-${index}`,
        properties: { body: `note body ${index}` },
      }));
      const result = await importGraph(store, payload(notes), importOptions());

      expect(result.nodes.created).toBe(20);
      expect(counts["upsertFulltext"]).toBe(0);
      expect(counts["upsertFulltextBatch"]).toBe(1);
    });
  });
});

describe("importGraph batching semantics (must not drift)", () => {
  it("routes existing rows by onConflict: skip", async () => {
    await withCountedStore(async (store) => {
      await store.nodes.Person.create({
        name: "existing",
        email: "p1@example.com",
      });
      const nodes = [
        personNode(0),
        { ...personNode(1), id: requireDefined(await firstPersonId(store)) },
      ];
      const result = await importGraph(store, payload(nodes), importOptions());
      expect(result.nodes.created).toBe(1);
      expect(result.nodes.skipped).toBe(1);
      expect(result.errors).toHaveLength(0);
    });
  });

  it("records a per-row error for a uniqueness conflict and continues", async () => {
    await withCountedStore(async (store) => {
      await store.nodes.Person.create({
        name: "existing",
        email: "taken@example.com",
      });
      const nodes = [
        personNode(0),
        {
          kind: "Person",
          id: "p-conflict",
          properties: { name: "dup", email: "taken@example.com" },
        },
        personNode(1),
      ];
      const result = await importGraph(store, payload(nodes), importOptions());

      expect(result.nodes.created).toBe(2);
      expect(result.success).toBe(false);
      expect(result.errors).toHaveLength(1);
      expect(result.errors[0]?.id).toBe("p-conflict");
      expect(result.errors[0]?.error).toMatch(/person_email/);
    });
  });

  it("records a per-row error for an in-payload duplicate unique key", async () => {
    await withCountedStore(async (store) => {
      const nodes = [
        personNode(0),
        {
          kind: "Person",
          id: "p-dup-key",
          properties: { name: "dup", email: "p0@example.com" },
        },
      ];
      const result = await importGraph(store, payload(nodes), importOptions());

      expect(result.nodes.created).toBe(1);
      expect(result.errors).toHaveLength(1);
      expect(result.errors[0]?.id).toBe("p-dup-key");
    });
  });

  it("handles duplicate ids within one payload by conflict routing", async () => {
    await withCountedStore(async (store) => {
      const nodes = [
        personNode(0),
        {
          kind: "Person",
          id: "p-0",
          properties: { name: "second", email: "other@example.com" },
        },
      ];
      const skip = await importGraph(store, payload(nodes), importOptions());
      expect(skip.nodes.created).toBe(1);
      expect(skip.nodes.skipped).toBe(1);
    });
  });

  it("updates existing live rows under onConflict: update", async () => {
    await withCountedStore(async (store) => {
      await importGraph(store, payload([personNode(0)]), importOptions());
      const result = await importGraph(
        store,
        payload([
          {
            kind: "Person",
            id: "p-0",
            properties: { name: "renamed", email: "p0@example.com" },
          },
        ]),
        importOptions({ onConflict: "update" }),
      );
      expect(result.nodes.updated).toBe(1);

      const updated = await store.nodes.Person.getById("p-0" as never);
      expect(updated?.name).toBe("renamed");
    });
  });

  it("rejects edges whose endpoints are missing or tombstoned", async () => {
    await withCountedStore(async (store) => {
      const alive = await store.nodes.Person.create({
        name: "alive",
        email: "alive@example.com",
      });
      const dead = await store.nodes.Person.create({
        name: "dead",
        email: "dead@example.com",
      });
      await store.nodes.Person.delete(dead.id);

      const edges = [
        {
          kind: "knows",
          id: "k-missing",
          from: { kind: "Person", id: alive.id },
          to: { kind: "Person", id: "nope" },
          properties: {},
        },
        {
          kind: "knows",
          id: "k-dead",
          from: { kind: "Person", id: alive.id },
          to: { kind: "Person", id: dead.id },
          properties: {},
        },
      ];
      const result = await importGraph(
        store,
        payload([], edges),
        importOptions(),
      );

      expect(result.edges.created).toBe(0);
      expect(result.errors).toHaveLength(2);
      expect(result.errors.map((entry) => entry.id).toSorted()).toEqual([
        "k-dead",
        "k-missing",
      ]);
    });
  });

  it("in-slice update that frees a unique key lets a later create claim it", async () => {
    // p-a holds "shared@example.com". A single onConflict:update slice
    // updates p-a to release that value, then creates p-b claiming it. The
    // sequential (one-record-per-slice) path frees the key before the create
    // runs, so p-b is created. The batched slice primes the uniqueness cache
    // once up front and must reflect the in-slice update, or it wrongly
    // rejects p-b against the stale reservation.
    const outcomes = new Map<number, unknown>();
    for (const batchSize of [1, 100]) {
      const outcome = await withCountedStore(async (store) => {
        await importGraph(
          store,
          payload([
            {
              kind: "Person",
              id: "p-a",
              properties: { name: "a", email: "shared@example.com" },
            },
          ]),
          importOptions(),
        );
        const result = await importGraph(
          store,
          payload([
            {
              kind: "Person",
              id: "p-a",
              properties: { name: "a2", email: "moved@example.com" },
            },
            {
              kind: "Person",
              id: "p-b",
              properties: { name: "b", email: "shared@example.com" },
            },
          ]),
          importOptions({ onConflict: "update", batchSize }),
        );
        const personA = await store.nodes.Person.getById("p-a" as never);
        const personB = await store.nodes.Person.getById("p-b" as never);
        return {
          created: result.nodes.created,
          updated: result.nodes.updated,
          errorIds: result.errors.map((entry) => entry.id),
          emailA: personA?.email,
          emailB: personB?.email,
        };
      });
      outcomes.set(batchSize, outcome);
    }

    const sequential = outcomes.get(1);
    const batched = outcomes.get(100);

    expect(sequential).toEqual({
      created: 1,
      updated: 1,
      errorIds: [],
      emailA: "moved@example.com",
      emailB: "shared@example.com",
    });
    expect(batched).toEqual(sequential);
  });

  it("in-slice update that claims a free unique key makes a later create a per-row error, not an import abort", async () => {
    // p-a moves onto a currently-free "target@example.com"; a later create
    // of the same value must become a per-row uniqueness error (as the
    // sequential path reports), NOT slip past the stale prime cache into a
    // flush-time constraint violation that throws and rolls back the whole
    // import.
    const outcomes = new Map<number, unknown>();
    for (const batchSize of [1, 100]) {
      const outcome = await withCountedStore(async (store) => {
        await importGraph(
          store,
          payload([
            {
              kind: "Person",
              id: "p-a",
              properties: { name: "a", email: "a-orig@example.com" },
            },
          ]),
          importOptions(),
        );
        const result = await importGraph(
          store,
          payload([
            {
              kind: "Person",
              id: "p-a",
              properties: { name: "a2", email: "target@example.com" },
            },
            {
              kind: "Person",
              id: "p-c",
              properties: { name: "c", email: "target@example.com" },
            },
          ]),
          importOptions({ onConflict: "update", batchSize }),
        );
        const personA = await store.nodes.Person.getById("p-a" as never);
        const personC = await store.nodes.Person.getById("p-c" as never);
        return {
          created: result.nodes.created,
          updated: result.nodes.updated,
          errors: result.errors.map((entry) => ({
            id: entry.id,
            matchesConstraint: entry.error.includes("person_email"),
          })),
          emailA: personA?.email,
          personCExists: personC !== undefined,
        };
      });
      outcomes.set(batchSize, outcome);
    }

    const sequential = outcomes.get(1);
    const batched = outcomes.get(100);

    expect(sequential).toEqual({
      created: 0,
      updated: 1,
      errors: [{ id: "p-c", matchesConstraint: true }],
      emailA: "target@example.com",
      personCExists: false,
    });
    expect(batched).toEqual(sequential);
  });

  it("in-slice create reserving a unique value makes a later update to it a per-row error, not an import abort", async () => {
    // p-c (new) claims "target@example.com" earlier in the slice than
    // p-a's (existing) update onto that same value. The sequential
    // (one-record-per-slice) path commits p-c's reservation before p-a's
    // update runs, so the update collides with an already-persisted row and
    // reports a per-row uniqueness error. The batched slice must see that
    // same in-slice reservation — an unflushed create has no row yet — or
    // the update's uniqueness check reads the real backend, wrongly
    // succeeds, and then the deferred create flush collides with it at
    // `insertUniqueBatch`, throwing and rolling back the whole import.
    const outcomes = new Map<number, unknown>();
    for (const batchSize of [1, 100]) {
      const outcome = await withCountedStore(async (store) => {
        await importGraph(
          store,
          payload([
            {
              kind: "Person",
              id: "p-a",
              properties: { name: "a", email: "a-orig@example.com" },
            },
          ]),
          importOptions(),
        );
        const result = await importGraph(
          store,
          payload([
            {
              kind: "Person",
              id: "p-c",
              properties: { name: "c", email: "target@example.com" },
            },
            {
              kind: "Person",
              id: "p-a",
              properties: { name: "a2", email: "target@example.com" },
            },
          ]),
          importOptions({ onConflict: "update", batchSize }),
        );
        const personA = await store.nodes.Person.getById("p-a" as never);
        const personC = await store.nodes.Person.getById("p-c" as never);
        return {
          created: result.nodes.created,
          updated: result.nodes.updated,
          errors: result.errors.map((entry) => ({
            id: entry.id,
            matchesConstraint: entry.error.includes("person_email"),
          })),
          emailA: personA?.email,
          emailC: personC?.email,
        };
      });
      outcomes.set(batchSize, outcome);
    }

    const sequential = outcomes.get(1);
    const batched = outcomes.get(100);

    expect(sequential).toEqual({
      created: 1,
      updated: 0,
      errors: [{ id: "p-a", matchesConstraint: true }],
      emailA: "a-orig@example.com",
      emailC: "target@example.com",
    });
    expect(batched).toEqual(sequential);
  });

  it("skips tombstoned rows under onConflict: update without resurrecting", async () => {
    await withCountedStore(async (store) => {
      const node = await store.nodes.Person.create({
        name: "gone",
        email: "gone@example.com",
      });
      await store.nodes.Person.delete(node.id);

      const result = await importGraph(
        store,
        payload([
          {
            kind: "Person",
            id: node.id,
            properties: { name: "back", email: "back@example.com" },
          },
        ]),
        importOptions({ onConflict: "update" }),
      );
      expect(result.nodes.skipped).toBe(1);
      expect(result.nodes.updated).toBe(0);
    });
  });
});

async function firstPersonId(
  store: Awaited<
    ReturnType<typeof createStoreWithSchema<ReturnType<typeof buildGraph>>>
  >[0],
): Promise<string | undefined> {
  const people = await store.nodes.Person.find({ limit: 1 });
  return people[0]?.id;
}
