/**
 * In-process unit and refusal tests for `acyclic: true`.
 *
 * Cross-backend query-and-constraint semantics live in
 * `tests/backends/integration/edge-acyclicity.ts`, run on every backend.
 * This file covers the pieces that need no live database at all: the
 * compiled-SQL shape, the fence-reason predicate, and refusals that are
 * decided before any statement runs.
 */
import { PGlite } from "@electric-sql/pglite";
import { drizzle as drizzlePglite } from "drizzle-orm/pglite";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import {
  ConfigurationError,
  createStore,
  defineEdge,
  defineGraph,
  defineNode,
} from "../src";
import { resolveRecursiveTraversal } from "../src/backend/capabilities/recursive-traversal";
import { deriveBackend } from "../src/backend/derive-backend";
import { generateVectorlessPostgresMigrationSQL } from "../src/backend/drizzle/ddl";
import { createPostgresBackend } from "../src/backend/postgres";
import type { Operation } from "../src/backend/statements";
import { type GraphBackend } from "../src/backend/types";
import {
  EdgeAcyclicityError,
  EdgeAcyclicityIndeterminateError,
} from "../src/errors-entry";
import {
  createSqlSchema,
  DEFAULT_SQL_SCHEMA,
} from "../src/query/compiler/schema";
import { getDialect, sqliteDialect } from "../src/query/dialect";
import { countSqlParameters, renderSqlite } from "../src/query/sql-fragment";
import { buildKindRegistry } from "../src/registry";
import * as acyclicityModule from "../src/store/acyclicity";
import {
  type AcyclicEdgeRelation,
  acyclicEdgeRelations,
  acyclicRelationForEdgeKind,
  assertEdgeRelationsAcyclic,
  type ProposedRelationEdge,
  readEdgeAcyclicityViolations,
} from "../src/store/acyclicity";
import { edgeWriteNeedsConstraintFence } from "../src/store/constraints";
import { uncapturedGraphWriteLock } from "../src/store/recorded-capture/clock";
import {
  type AcyclicityProbeSeed,
  buildEdgeAcyclicityProbe,
} from "../src/store/recursive-cte";
import { withBackendRead } from "../src/store/statements";
import { requireDefined } from "../src/utils/presence";
import { advisoryOnlyBackend } from "./advisory-only-backend";
import { createTestBackend, matchingObject } from "./test-utils";

const Task = defineNode("Task", { schema: z.object({ name: z.string() }) });
// A second node kind exists solely so the mixed-orientation relation test
// below can put a real Task/Milestone split on `blockedBy`'s endpoints —
// with a single node kind, the reversed member's from_kind
// and to_kind columns are both the literal "Task", so a CASE-arm swap on the
// projected kind columns is invisible.
const Milestone = defineNode("Milestone", {
  schema: z.object({ name: z.string() }),
});
const dependsOn = defineEdge("dependsOn", { schema: z.object({}) });
const blockedBy = defineEdge("blockedBy", { schema: z.object({}) });
const plainMany = defineEdge("plainMany", { schema: z.object({}) });

const graph = defineGraph({
  id: "unit_acyclicity",
  nodes: { Task: { type: Task }, Milestone: { type: Milestone } },
  edges: {
    dependsOn: {
      type: dependsOn,
      from: [Task],
      to: [Task],
      cardinality: "many",
      acyclic: true,
    },
    blockedBy: {
      type: blockedBy,
      from: [Task],
      to: [Task, Milestone],
      acyclic: true,
    },
    plainMany: { type: plainMany, from: [Task], to: [Task] },
  },
});
const registry = buildKindRegistry(graph);

/** `ownedBy` takes the per-graph fence (a cardinality claim) without being acyclic. */
const ownedBy = defineEdge("ownedBy", { schema: z.object({}) });
const fencedSiblingGraph = defineGraph({
  id: "unit_acyclicity_fenced_sibling",
  nodes: { Task: { type: Task } },
  edges: {
    dependsOn: {
      type: dependsOn,
      from: [Task],
      to: [Task],
      cardinality: "many",
      acyclic: true,
    },
    ownedBy: { type: ownedBy, from: [Task], to: [Task], cardinality: "one" },
  },
});

describe("acyclicEdgeRelations / acyclicRelationForEdgeKind", () => {
  it("collects every acyclic edge kind as its own singleton, forward relation", () => {
    expect(acyclicEdgeRelations(graph, registry)).toEqual([
      {
        name: "blockedBy",
        members: [
          { edgeKind: "blockedBy", reversed: false, membership: "allRows" },
        ],
      },
      {
        name: "dependsOn",
        members: [
          { edgeKind: "dependsOn", reversed: false, membership: "allRows" },
        ],
      },
    ]);
  });

  it("answers undefined for a non-acyclic edge kind", () => {
    expect(
      acyclicRelationForEdgeKind(graph, registry, "plainMany"),
    ).toBeUndefined();
  });
});

// The single-create acyclicity gate must route through
// `edgeKindIsInAcyclicRelation` (the one owner, per `edgeAcyclic` in
// edge-operations.ts), not re-read `registration.acyclic === true` directly.
// Composed relations make a member kind participate in an
// acyclic relation while its OWN registration carries no `acyclic` key,
// a shape a plain `acyclic` fixture cannot produce, so this test simulates
// it by making the shared predicate answer `true` for a plain edge
// kind, the same thing a composed relation will do for real. It spies on
// `assertEdgeRelationsAcyclic` itself (rather than letting it run for real)
// because that function's own relation lookup is an intra-module call that
// a spy on the module's exports cannot intercept — the point here is
// narrower and precise: does the single-create path even REACH the probe.
describe("single-create acyclicity gate: routes through the one-owner predicate", () => {
  it("calls assertEdgeRelationsAcyclic for a kind whose own registration has no acyclic flag, once the shared predicate says it is in a relation", async () => {
    const backend = createTestBackend();
    const store = createStore(graph, backend);
    const a = await store.nodes.Task.create({ name: "a" });
    const b = await store.nodes.Task.create({ name: "b" });

    // `plainMany` declares no `acyclic` key at all (see the graph fixture
    // above) — exactly the composed-member shape.
    expect(
      acyclicRelationForEdgeKind(graph, registry, "plainMany"),
    ).toBeUndefined();

    const isInAcyclicRelationSpy = vi
      .spyOn(acyclicityModule, "edgeKindIsInAcyclicRelation")
      .mockImplementation(
        (_graph, _registry, edgeKind) => edgeKind === "plainMany",
      );
    const assertAcyclicSpy = vi
      .spyOn(acyclicityModule, "assertEdgeRelationsAcyclic")
      .mockResolvedValue(undefined);

    try {
      await store.edges.plainMany.create(a, b);
      expect(assertAcyclicSpy).toHaveBeenCalledTimes(1);
      const proposed = assertAcyclicSpy.mock.calls[0]?.[1];
      expect(proposed).toEqual([
        expect.objectContaining({ edgeKind: "plainMany" }),
      ]);
    } finally {
      isInAcyclicRelationSpy.mockRestore();
      assertAcyclicSpy.mockRestore();
    }
  });
});

describe("edgeWriteNeedsConstraintFence: fence-reason precedence", () => {
  it("reports edgeCardinality first when both apply", () => {
    expect(
      edgeWriteNeedsConstraintFence({ cardinality: "one", acyclic: true }),
    ).toBe("edgeCardinality");
  });

  it("reports edgeAcyclicity for the common case: many cardinality, acyclic", () => {
    expect(
      edgeWriteNeedsConstraintFence({ cardinality: "many", acyclic: true }),
    ).toBe("edgeAcyclicity");
  });

  it("reports undefined for an unconstrained edge", () => {
    expect(
      edgeWriteNeedsConstraintFence({ cardinality: "many" }),
    ).toBeUndefined();
    expect(edgeWriteNeedsConstraintFence({})).toBeUndefined();
  });
});

describe("buildEdgeAcyclicityProbe: compiled-SQL pin", () => {
  const relation = {
    name: "dependsOn",
    members: [
      {
        edgeKind: "dependsOn",
        reversed: false,
        membership: "allRows" as const,
      },
    ],
  };
  const recursiveTraversal = resolveRecursiveTraversal(
    createTestBackend().capabilities,
  );

  it("uses UNION (never UNION ALL) between the anchor and the recursive term", () => {
    const fragment = buildEdgeAcyclicityProbe({
      graphId: "g",
      members: relation.members,
      seed: {
        kind: "proposed",
        edges: [
          {
            edgeId: "e1",
            edgeKind: "dependsOn",
            fromKind: "Task",
            fromId: "a",
            toKind: "Task",
            toId: "b",
            validTo: undefined,
          },
        ],
      },
      dialect: sqliteDialect,
      schema: DEFAULT_SQL_SCHEMA,
      recursiveTraversal,
      operation: "test",
    });
    const rendered = renderSqlite(fragment).sql;

    // The `ancestry` accumulator itself is UNION, never UNION ALL — that is
    // what makes an unbounded recursion terminate with no depth bound. This
    // pin's seed is `"proposed"`, so `ancestry` joins `typegraph_edges`
    // directly (see `buildAcyclicityAncestryStepDirect`) — there is no
    // compound `candidates` CTE in any seed form, so `UNION ALL` never
    // appears anywhere in this rendered SQL.
    expect(rendered).not.toContain("candidates(");
    const ancestryTerm = rendered.slice(
      rendered.indexOf("ancestry(origin_key"),
    );
    expect(ancestryTerm).not.toContain("UNION ALL");
    expect(ancestryTerm).toMatch(/\bUNION\b/);
    // No depth column and no depth predicate: MAX_EXPLICIT_RECURSIVE_DEPTH
    // does not apply to this probe.
    expect(rendered).not.toMatch(/\bdepth\b/i);
    // The recursive term joins on both from_kind and from_id.
    expect(rendered).toContain("from_kind");
    expect(rendered).toContain("from_id");
  });

  it("compiles a VALUES row list for the proposed seed, not one SELECT per row", () => {
    const manyOrigins = Array.from({ length: 5 }, (_unused, index) => ({
      edgeId: `e${String(index)}`,
      edgeKind: "dependsOn",
      fromKind: "Task",
      fromId: `a${String(index)}`,
      toKind: "Task",
      toId: `b${String(index)}`,
      validTo: undefined,
    }));
    const fragment = buildEdgeAcyclicityProbe({
      graphId: "g",
      members: relation.members,
      seed: { kind: "proposed", edges: manyOrigins },
      dialect: sqliteDialect,
      schema: DEFAULT_SQL_SCHEMA,
      recursiveTraversal,
      operation: "test",
    });
    const rendered = renderSqlite(fragment).sql;
    expect(rendered).toContain("VALUES");
    expect(rendered).not.toContain("SELECT CAST");
  });
});

describe("recursiveTraversal: { supported: false } refuses both the write and the audit", () => {
  let backend: GraphBackend;

  beforeEach(() => {
    const base = createTestBackend();
    backend = deriveBackend(base, {
      capabilities: {
        ...base.capabilities,
        recursiveTraversal: {
          supported: false,
          reason: "test: recursive traversal disabled",
        },
      },
    });
  });

  it("refuses the write-path probe with RECURSIVE_TRAVERSAL_UNSUPPORTED", async () => {
    await expect(
      withBackendRead(backend, (operation) =>
        assertEdgeRelationsAcyclic(
          {
            graphId: graph.id,
            graph,
            registry,
            schema: createSqlSchema(backend.tableNames),
            dialect: getDialect(backend.dialect),
            target: operation,
            lock: uncapturedGraphWriteLock(),
            operation: "test",
          },
          [
            {
              edgeId: "e1",
              edgeKind: "dependsOn",
              fromKind: "Task",
              fromId: "a",
              toKind: "Task",
              toId: "b",
              validTo: undefined,
            },
          ],
        ),
      ),
    ).rejects.toThrow(
      expect.objectContaining({
        details: matchingObject({ code: "RECURSIVE_TRAVERSAL_UNSUPPORTED" }),
      }),
    );
  });

  it("refuses the audit reader too, rather than reporting an empty (falsely clean) result", async () => {
    await expect(
      withBackendRead(backend, (operation) =>
        readEdgeAcyclicityViolations(
          {
            graphId: graph.id,
            registry,
            schema: createSqlSchema(backend.tableNames),
            dialect: getDialect(backend.dialect),
            target: operation,
            operation: "test",
          },
          acyclicEdgeRelations(graph, registry),
        ),
      ),
    ).rejects.toThrow(
      expect.objectContaining({
        details: matchingObject({ code: "RECURSIVE_TRAVERSAL_UNSUPPORTED" }),
      }),
    );
  });
});

// ============================================================
// Typed terminals: the engine-cut-short indeterminate error and
// the fresh-snapshot isolation refusal. Both existed with zero coverage.
// ============================================================

/** A backend whose `execute` always throws an error carrying `code`. */
function backendWhoseExecuteThrows(code: unknown): GraphBackend {
  const base = createTestBackend();
  return deriveBackend(base, {
    execute: () => {
      throw Object.assign(
        new Error(`simulated statement failure: ${String(code)}`),
        { code },
      );
    },
  });
}

/**
 * A backend whose `execute` throws the shape a real Drizzle-wrapped driver
 * failure has: the top-level error's `.message` is the query text
 * and carries no `code`, and the real driver error — carrying `code` — sits
 * one `.cause` link down, exactly how `DrizzleQueryError` wraps node-postgres
 * / postgres-js (see `src/utils/sql-errors.ts`'s `errorChain` doc comment).
 * `backendWhoseExecuteThrows` puts `code` on the top-level error instead,
 * which never exercises the chain walk `isStatementCutShortError` exists
 * for.
 */
function backendWhoseExecuteThrowsNestedCause(code: unknown): GraphBackend {
  const base = createTestBackend();
  return deriveBackend(base, {
    execute: () => {
      const driverError = Object.assign(
        new Error(`driver error: ${String(code)}`),
        {
          code,
        },
      );
      throw new Error("Failed query: simulated statement failure", {
        cause: driverError,
      });
    },
  });
}

function acyclicityContext(backend: GraphBackend, operation: Operation) {
  return {
    graphId: graph.id,
    graph,
    registry,
    schema: createSqlSchema(backend.tableNames),
    dialect: getDialect(backend.dialect),
    target: operation,
    lock: uncapturedGraphWriteLock(),
    operation: "test",
  };
}

describe("cycle witness diagnostics", () => {
  it("reports a cut-short diagnostic as the proven cycle refusal cause", async () => {
    const backend = createTestBackend();
    vi.spyOn(backend, "execute")
      .mockResolvedValueOnce([{ origin_key: "closing" }])
      .mockRejectedValueOnce(
        Object.assign(new Error("diagnostic interrupted"), {
          code: "SQLITE_INTERRUPT",
        }),
      );
    await expect(
      withBackendRead(backend, (operation) =>
        assertEdgeRelationsAcyclic(acyclicityContext(backend, operation), [
          {
            edgeId: "closing",
            edgeKind: "dependsOn",
            fromKind: "Task",
            fromId: "a",
            toKind: "Task",
            toId: "b",
            validTo: undefined,
          },
        ]),
      ),
    ).rejects.toMatchObject({
      name: "EdgeAcyclicityError",
      cause: {
        name: "EdgeAcyclicityIndeterminateError",
        cause: { code: "SQLITE_INTERRUPT" },
      },
    });
  });

  it("retains a failed diagnostic for the merge planner's cause chain", async () => {
    const backend = createTestBackend();
    vi.spyOn(backend, "execute")
      .mockResolvedValueOnce([
        { origin_key: "closing", reached_key: "closing" },
      ])
      .mockRejectedValueOnce(
        Object.assign(new Error("diagnostic cancelled"), { code: "57014" }),
      );
    const violations = await withBackendRead(backend, (operation) =>
      acyclicityModule.readProposedEdgeAcyclicityViolations(
        acyclicityContext(backend, operation),
        graph,
        [
          {
            edgeId: "closing",
            edgeKind: "dependsOn",
            fromKind: "Task",
            fromId: "a",
            toKind: "Task",
            toId: "b",
            validTo: undefined,
          },
        ],
      ),
    );
    expect(violations).toMatchObject([
      {
        edgeIds: ["closing"],
        witnessFailure: {
          name: "EdgeAcyclicityIndeterminateError",
          cause: { code: "57014" },
        },
      },
    ]);
  });

  it("adds no diagnostic read to an accepted edge", async () => {
    const backend = createTestBackend();
    const execute = vi.spyOn(backend, "execute");
    await withBackendRead(backend, (operation) =>
      assertEdgeRelationsAcyclic(acyclicityContext(backend, operation), [
        {
          edgeId: "accepted",
          edgeKind: "dependsOn",
          fromKind: "Task",
          fromId: "a",
          toKind: "Task",
          toId: "b",
          validTo: undefined,
        },
      ]),
    );
    expect(execute).toHaveBeenCalledTimes(1);
  });
});

describe("engine cut-short mid-probe: EdgeAcyclicityIndeterminateError vs a propagated error", () => {
  const PROPOSED_EDGE = {
    edgeId: "e1",
    edgeKind: "dependsOn",
    fromKind: "Task",
    fromId: "a",
    toKind: "Task",
    toId: "b",
    validTo: undefined,
  };

  // PostgreSQL query_canceled / program_limit_exceeded, and SQLite's
  // SQLITE_INTERRUPT / SQLITE_TOOBIG — the exact code set
  // `isStatementCutShortError` recognizes (`src/utils/sql-errors.ts`).
  const CUT_SHORT_CODES = [
    "57014",
    "54000",
    "SQLITE_INTERRUPT",
    "SQLITE_TOOBIG",
  ] as const;

  for (const code of CUT_SHORT_CODES) {
    it(`reports EdgeAcyclicityIndeterminateError when the probe is cut short with ${code}`, async () => {
      const backend = backendWhoseExecuteThrows(code);
      await expect(
        withBackendRead(backend, (operation) =>
          assertEdgeRelationsAcyclic(acyclicityContext(backend, operation), [
            PROPOSED_EDGE,
          ]),
        ),
      ).rejects.toThrow(EdgeAcyclicityIndeterminateError);
    });
  }

  it("reports EdgeAcyclicityIndeterminateError when the cut-short code sits one `.cause` link down (Drizzle-wrapped shape)", async () => {
    const backend = backendWhoseExecuteThrowsNestedCause("57014");
    await expect(
      withBackendRead(backend, (operation) =>
        assertEdgeRelationsAcyclic(acyclicityContext(backend, operation), [
          PROPOSED_EDGE,
        ]),
      ),
    ).rejects.toThrow(EdgeAcyclicityIndeterminateError);
  });

  it("propagates an unrecognized error code unchanged rather than reporting 'no cycle'", async () => {
    const backend = backendWhoseExecuteThrows("42P01");
    let caught: unknown;
    try {
      await withBackendRead(backend, (operation) =>
        assertEdgeRelationsAcyclic(acyclicityContext(backend, operation), [
          PROPOSED_EDGE,
        ]),
      );
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeDefined();
    expect(caught).not.toBeInstanceOf(EdgeAcyclicityIndeterminateError);
    expect((caught as Error).message).toContain("42P01");
  });
});

const SNAPSHOT_ISOLATION_LEVELS = [
  { setting: "repeatable read", isolation: "repeatable_read" },
  { setting: "serializable", isolation: "serializable" },
] as const;

/**
 * A store over a port whose graph-write fence is an advisory lock alone (see
 * `advisoryOnlyBackend`): it advances no fence row, so nothing at the fence
 * detects a stale snapshot.
 */
async function withAdvisoryOnlyStore(
  run: (
    store: ReturnType<typeof createStore<typeof fencedSiblingGraph>>,
    setIsolation: (level: string) => Promise<void>,
  ) => Promise<void>,
): Promise<void> {
  const client = await PGlite.create();
  try {
    await client.exec(generateVectorlessPostgresMigrationSQL());
    const backend = advisoryOnlyBackend(
      createPostgresBackend(drizzlePglite(client), { vector: false }),
    );
    await run(createStore(fencedSiblingGraph, backend), async (level) => {
      await client.exec(`SET default_transaction_isolation = '${level}'`);
    });
  } finally {
    await client.close();
  }
}

describe("EDGE_ACYCLICITY_REQUIRES_FRESH_SNAPSHOT: the isolation guard's refusal branch", () => {
  // MUTATION CHECK: answering `true` for a snapshot isolation whose
  // acquisition advanced no fence row (`observesPostFenceCommits`) lets every
  // refusal in this block resolve — verified and reverted.
  it.each(SNAPSHOT_ISOLATION_LEVELS)(
    "refuses an acyclic edge create at $isolation on a port whose fence advances no fence row",
    async ({ setting, isolation }) => {
      await withAdvisoryOnlyStore(async (store, setIsolation) => {
        const a = await store.nodes.Task.create({ name: "a" });
        const b = await store.nodes.Task.create({ name: "b" });
        await setIsolation(setting);

        const attempt = store.edges.dependsOn.create(a, b);
        await expect(attempt).rejects.toBeInstanceOf(ConfigurationError);
        await expect(attempt).rejects.toMatchObject({
          details: {
            code: "EDGE_ACYCLICITY_REQUIRES_FRESH_SNAPSHOT",
            isolation,
            fenceRow: "none",
          },
        });

        await setIsolation("read committed");
        await expect(store.edges.dependsOn.create(a, b)).resolves.toBeDefined();
      });
    },
  );

  it.each(SNAPSHOT_ISOLATION_LEVELS)(
    "enforces acyclicity at $isolation on the bundled backend, whose fence advances the fence row",
    async ({ setting }) => {
      const client = await PGlite.create();
      try {
        await client.exec(generateVectorlessPostgresMigrationSQL());
        await client.exec(`SET default_transaction_isolation = '${setting}'`);
        const store = createStore(
          graph,
          createPostgresBackend(drizzlePglite(client), { vector: false }),
        );
        const a = await store.nodes.Task.create({ name: "a" });
        const b = await store.nodes.Task.create({ name: "b" });

        await expect(store.edges.dependsOn.create(a, b)).resolves.toBeDefined();
        await expect(store.edges.dependsOn.create(b, a)).rejects.toBeInstanceOf(
          EdgeAcyclicityError,
        );
      } finally {
        await client.close();
      }
    },
  );

  // The guard reads the isolation off the lock token, and a frame that does
  // not acquire the per-graph lock itself — a nested managed write, or a
  // sibling started while a peer's acquisition is in flight — must carry the
  // acquiring frame's token rather than an evidence-free one.
  //
  // MUTATION CHECK (both cases): handing a non-acquiring frame
  // `uncapturedGraphWriteLock()` again in `runInWriteTransactionAttempt` lets
  // each write resolve — verified and reverted.
  it("refuses a bulkGetOrCreateByEndpoints batch that only resurrects", async () => {
    await withAdvisoryOnlyStore(async (store, setIsolation) => {
      const a = await store.nodes.Task.create({ name: "a" });
      const b = await store.nodes.Task.create({ name: "b" });
      const retired = await store.edges.dependsOn.create(b, a);
      await store.edges.dependsOn.delete(retired.id);
      await setIsolation("repeatable read");

      await expect(
        store.edges.dependsOn.bulkGetOrCreateByEndpoints([
          { from: b, to: a, props: {} },
        ]),
      ).rejects.toMatchObject({
        details: {
          code: "EDGE_ACYCLICITY_REQUIRES_FRESH_SNAPSHOT",
          isolation: "repeatable_read",
        },
      });
    });
  });

  it("refuses an acyclic create racing a sibling write that takes the fence first", async () => {
    await withAdvisoryOnlyStore(async (store, setIsolation) => {
      const a = await store.nodes.Task.create({ name: "a" });
      const b = await store.nodes.Task.create({ name: "b" });
      await setIsolation("repeatable read");

      await expect(
        store.transaction((tx) =>
          Promise.all([
            tx.edges.ownedBy.create(a, b),
            tx.edges.dependsOn.create(a, b),
          ]),
        ),
      ).rejects.toMatchObject({
        details: {
          code: "EDGE_ACYCLICITY_REQUIRES_FRESH_SNAPSHOT",
          isolation: "repeatable_read",
        },
      });
    });
  });
});

// ============================================================
// The oriented (`reversed: true`) member. Acyclicity itself never
// constructs one — every real graph declares standalone, forward-only
// relations — but the composition contract does, and the ~45 lines of
// generated SQL that walk a reversed member had zero execution before this.
// ============================================================

describe("buildEdgeAcyclicityProbe / readEdgeAcyclicityViolations: a mixed-orientation relation", () => {
  const relation: AcyclicEdgeRelation = {
    name: "mixed-orientation",
    members: [
      { edgeKind: "dependsOn", reversed: false, membership: "allRows" },
      { edgeKind: "blockedBy", reversed: true, membership: "allRows" },
    ],
  };
  const recursiveTraversal = resolveRecursiveTraversal(
    createTestBackend().capabilities,
  );

  function seedFragment(seed: AcyclicityProbeSeed) {
    return buildEdgeAcyclicityProbe({
      graphId: "g",
      members: relation.members,
      seed,
      dialect: sqliteDialect,
      schema: DEFAULT_SQL_SCHEMA,
      recursiveTraversal,
      operation: "test",
    });
  }

  it("compiles the reversed branch of a proposed seed row without throwing (pin)", () => {
    const rendered = renderSqlite(
      seedFragment({
        kind: "proposed",
        edges: [
          {
            edgeId: "e1",
            edgeKind: "blockedBy",
            fromKind: "Task",
            fromId: "x",
            toKind: "Task",
            toId: "y",
            validTo: undefined,
          },
        ],
      }),
    ).sql;
    expect(rendered).toContain("VALUES");
  });

  it("compiles the CASE-oriented direct join for the relation-wide (audit) seed, no candidates CTE (pin)", () => {
    const rendered = renderSqlite(seedFragment({ kind: "relation" })).sql;
    expect(rendered).toMatch(/CASE WHEN/i);
    // The `"relation"` (audit) seed form joins `typegraph_edges` directly —
    // no `candidates` CTE — so a mixed-orientation relation's `ancestry`
    // recursive step is ONE join with an OR of two index-seekable arms (see
    // buildAcyclicityAncestryStepDirect's docblock), never a compound.
    expect(rendered).not.toContain("candidates(");
    const ancestryTerm = rendered.slice(
      rendered.indexOf("ancestry(origin_key"),
    );
    expect(ancestryTerm).toMatch(/\bOR\b/);
    expect(ancestryTerm).toContain("from_kind");
    expect(ancestryTerm).toContain("to_kind");
  });

  it("walks the reversed member in its TRUE relation direction, not its stored (from, to) direction", async () => {
    const backend = createTestBackend();
    const store = createStore(graph, backend);
    const a = await store.nodes.Task.create({ name: "a" });
    const b = await store.nodes.Task.create({ name: "b" });
    // `c` is deliberately the OTHER node kind: with every node the same kind,
    // a from_kind/to_kind CASE-arm swap on the reversed member is invisible
    // (both columns read "Task" either way).
    const c = await store.nodes.Milestone.create({ name: "c" });

    // Given `blockedBy` is the RELATION's reversed member, these two stored
    // rows compose the relation-direction graph  c -> a -> b  (not a cycle):
    //   dependsOn(a -> b)  [forward]           => relation edge a -> b
    //   blockedBy(a -> c)  [reversed: swapped]  => relation edge c -> a
    await backend.insertEdge({
      graphId: graph.id,
      id: "e-forward",
      kind: "dependsOn",
      fromKind: "Task",
      fromId: a.id,
      toKind: "Task",
      toId: b.id,
      props: {},
    });
    await backend.insertEdge({
      graphId: graph.id,
      id: "e-reversed",
      kind: "blockedBy",
      fromKind: "Task",
      fromId: a.id,
      toKind: "Milestone",
      toId: c.id,
      props: {},
    });

    const ctx = {
      graphId: graph.id,
      registry,
      schema: createSqlSchema(backend.tableNames),
      dialect: getDialect(backend.dialect),
      operation: "test",
    };
    expect(
      await withBackendRead(backend, (operation) =>
        readEdgeAcyclicityViolations({ ...ctx, target: operation }, [relation]),
      ),
    ).toEqual([]);

    // Closing edge, in RELATION-direction terms: b -> c completes the cycle
    // c -> a -> b -> c. If the reversed member were walked in its STORED
    // direction instead (the defect this test is built to catch — flip
    // either `proposedSeedRow`'s or `buildAcyclicitySeed`'s CASE polarity to
    // reproduce it), the composed graph would instead be a->b, a->c, b->c —
    // no cycle — and this would silently report no violation.
    await backend.insertEdge({
      graphId: graph.id,
      id: "e-closing",
      kind: "dependsOn",
      fromKind: "Task",
      fromId: b.id,
      toKind: "Milestone",
      toId: c.id,
      props: {},
    });

    const violations = await withBackendRead(backend, (operation) =>
      readEdgeAcyclicityViolations({ ...ctx, target: operation }, [relation]),
    );
    expect(violations).toHaveLength(1);
    expect(violations[0]?.relation).toBe("mixed-orientation");
    // All three edges close the cycle c -> a -> b -> c; asserting only
    // `toContain("e-reversed")` leaves the reversed arm's next-node CASE
    // projection unguarded — e-forward and e-closing are only reachable
    // through a correctly-oriented reversed hop.
    expect([...(violations[0]?.edgeIds ?? [])].toSorted()).toEqual([
      "e-closing",
      "e-forward",
      "e-reversed",
    ]);
  });
});

// ============================================================
// Plan-time cycle detection. A cycle formed ENTIRELY from rows with nothing
// live yet has no stored edge to walk. `assertEdgeRelationsAcyclic` (the
// write-path predicate) passes `"proposed"`, which asserts its rows are
// ALREADY inserted whenever it proposes more than one (see
// `AcyclicityProbeSeed`'s docblock, `src/store/recursive-cte.ts`), so the two
// tests below insert the edges directly through the backend first.
// `readProposedEdgeAcyclicityViolations` probes genuinely unwritten rows for
// the graph-merge plan-time preview (`src/graph-merge/merge.ts`): it reads
// the reaches among them with the `"unwritten"` form and finds the cycle in
// memory, exactly as a batch create does through
// `assertUnwrittenEdgeRelationsAcyclic`, covered by the describe block after
// this one.
//
// Mutation check: making `readProposedEdgeAcyclicityViolations` (in
// `src/store/acyclicity.ts`) read `"proposed"` violations instead of
// composing the unwritten reaches makes the
// "readProposedEdgeAcyclicityViolations reports the same cycle" test below
// fail — a genuinely unwritten three-edge cycle then resolves with `[]`,
// because no single unwritten row's `to` reaches its own `from` over stored
// edges.
// ============================================================

async function seedThreeNodes(
  backend: GraphBackend,
): Promise<Readonly<{ a: string; b: string; c: string }>> {
  const store = createStore(graph, backend);
  const a = await store.nodes.Task.create({ name: "a" });
  const b = await store.nodes.Task.create({ name: "b" });
  const c = await store.nodes.Task.create({ name: "c" });
  return { a: a.id, b: b.id, c: c.id };
}

function threeEdgeCycle(nodes: Readonly<{ a: string; b: string; c: string }>) {
  return [
    {
      edgeId: "ab",
      edgeKind: "dependsOn",
      fromKind: "Task",
      fromId: nodes.a,
      toKind: "Task",
      toId: nodes.b,
      validTo: undefined,
    },
    {
      edgeId: "bc",
      edgeKind: "dependsOn",
      fromKind: "Task",
      fromId: nodes.b,
      toKind: "Task",
      toId: nodes.c,
      validTo: undefined,
    },
    {
      edgeId: "ca",
      edgeKind: "dependsOn",
      fromKind: "Task",
      fromId: nodes.c,
      toKind: "Task",
      toId: nodes.a,
      validTo: undefined,
    },
  ];
}

/**
 * Inserts every edge in `edges` directly through the backend, bypassing the
 * acyclicity fence — the same pattern the mixed-orientation and
 * `verifyConstraintFences` tests above use to put rows in the table without
 * routing through the (fenced) store API — the state
 * `assertEdgeRelationsAcyclic` requires of a caller naming more than one
 * `"proposed"` row.
 */
async function insertEdgesDirectly(
  backend: GraphBackend,
  edges: readonly ProposedRelationEdge[],
): Promise<void> {
  for (const edge of edges) {
    await backend.insertEdge({
      graphId: graph.id,
      id: edge.edgeId,
      kind: edge.edgeKind,
      fromKind: edge.fromKind,
      fromId: edge.fromId,
      toKind: edge.toKind,
      toId: edge.toId,
      props: {},
    });
  }
}

describe('the `"proposed"` form\'s direct join sees a cycle among ALREADY-INSERTED rows', () => {
  it("assertEdgeRelationsAcyclic refuses a three-edge cycle already inserted in this transaction", async () => {
    const backend = createTestBackend();
    const nodes = await seedThreeNodes(backend);
    const edges = threeEdgeCycle(nodes);
    // `"proposed"` asserts its rows are already inserted whenever it names
    // more than one.
    await insertEdgesDirectly(backend, edges);

    await expect(
      withBackendRead(backend, (operation) =>
        assertEdgeRelationsAcyclic(
          {
            graphId: graph.id,
            graph,
            registry,
            schema: createSqlSchema(backend.tableNames),
            dialect: getDialect(backend.dialect),
            target: operation,
            lock: uncapturedGraphWriteLock(),
            operation: "test",
          },
          edges,
        ),
      ),
    ).rejects.toThrow(expect.objectContaining({ name: "EdgeAcyclicityError" }));
  });

  it("does NOT refuse two already-inserted edges that do not close a cycle", async () => {
    const backend = createTestBackend();
    const nodes = await seedThreeNodes(backend);
    const chain = threeEdgeCycle(nodes).slice(0, 2); // a->b, b->c only
    await insertEdgesDirectly(backend, chain);

    await expect(
      withBackendRead(backend, (operation) =>
        assertEdgeRelationsAcyclic(
          {
            graphId: graph.id,
            graph,
            registry,
            schema: createSqlSchema(backend.tableNames),
            dialect: getDialect(backend.dialect),
            target: operation,
            lock: uncapturedGraphWriteLock(),
            operation: "test",
          },
          chain,
        ),
      ),
    ).resolves.toBeUndefined();
  });

  it("readProposedEdgeAcyclicityViolations reports the same cycle with no lock (the graph-merge plan-time preview)", async () => {
    const backend = createTestBackend();
    const nodes = await seedThreeNodes(backend);

    const violations = await withBackendRead(backend, (operation) =>
      acyclicityModule.readProposedEdgeAcyclicityViolations(
        {
          graphId: graph.id,
          registry,
          schema: createSqlSchema(backend.tableNames),
          dialect: getDialect(backend.dialect),
          target: operation,
          operation: "test",
        },
        graph,
        threeEdgeCycle(nodes),
      ),
    );

    expect(violations).toEqual([
      {
        family: "edgeAcyclicity",
        relation: "dependsOn",
        edgeIds: ["ab", "bc", "ca"],
        witness: {
          edgeId: "ab",
          nodes: [
            { kind: "Task", id: nodes.b },
            { kind: "Task", id: nodes.c },
            { kind: "Task", id: nodes.a },
          ],
          edges: [
            { edgeKind: "dependsOn", edgeId: "bc", source: "proposed" },
            { edgeKind: "dependsOn", edgeId: "ca", source: "proposed" },
          ],
          truncated: false,
        },
      },
    ]);
  });

  it("readProposedEdgeAcyclicityViolations reports a proposed self-loop directly, with no probe", async () => {
    const backend = createTestBackend();
    const nodes = await seedThreeNodes(backend);

    const violations = await withBackendRead(backend, (operation) =>
      acyclicityModule.readProposedEdgeAcyclicityViolations(
        {
          graphId: graph.id,
          registry,
          schema: createSqlSchema(backend.tableNames),
          dialect: getDialect(backend.dialect),
          target: operation,
          operation: "test",
        },
        graph,
        [
          {
            edgeId: "self",
            edgeKind: "dependsOn",
            fromKind: "Task",
            fromId: nodes.a,
            toKind: "Task",
            toId: nodes.a,
            validTo: undefined,
          },
        ],
      ),
    );

    expect(violations).toEqual([
      {
        family: "edgeAcyclicity",
        relation: "dependsOn",
        edgeIds: ["self"],
        witness: {
          edgeId: "self",
          nodes: [{ kind: "Task", id: nodes.a }],
          edges: [],
          truncated: false,
        },
      },
    ]);
  });
});

function probeContext(backend: GraphBackend, operation: Operation) {
  return {
    graphId: graph.id,
    graph,
    registry,
    schema: createSqlSchema(backend.tableNames),
    dialect: getDialect(backend.dialect),
    target: operation,
    lock: uncapturedGraphWriteLock(),
    operation: "test",
  };
}

describe("assertUnwrittenEdgeRelationsAcyclic: a batch probed before its insert", () => {
  it("refuses a three-edge cycle none of whose rows is written", async () => {
    const backend = createTestBackend();
    const nodes = await seedThreeNodes(backend);

    await expect(
      withBackendRead(backend, (operation) =>
        acyclicityModule.assertUnwrittenEdgeRelationsAcyclic(
          probeContext(backend, operation),
          threeEdgeCycle(nodes),
        ),
      ),
    ).rejects.toThrow(
      expect.objectContaining({
        name: "EdgeAcyclicityError",
        details: matchingObject({ edgeId: "ab", selfLoop: false }),
      }),
    );
  });

  it("refuses a cycle that alternates stored and unwritten edges", async () => {
    const backend = createTestBackend();
    const nodes = await seedThreeNodes(backend);
    const [ab, bc, ca] = threeEdgeCycle(nodes);
    if (ab === undefined || bc === undefined || ca === undefined) {
      throw new Error("expected three edges");
    }
    await insertEdgesDirectly(backend, [bc]);

    await expect(
      withBackendRead(backend, (operation) =>
        acyclicityModule.assertUnwrittenEdgeRelationsAcyclic(
          probeContext(backend, operation),
          [ab, ca],
        ),
      ),
    ).rejects.toThrow(expect.objectContaining({ name: "EdgeAcyclicityError" }));
  });

  it("names the edge on the cycle, not an unwritten edge that merely leads into it", async () => {
    const backend = createTestBackend();
    const nodes = await seedThreeNodes(backend);
    const store = createStore(graph, backend);
    const outside = await store.nodes.Task.create({ name: "outside" });
    const [ab, bc, ca] = threeEdgeCycle(nodes);
    if (ab === undefined || bc === undefined || ca === undefined) {
      throw new Error("expected three edges");
    }
    const leadIn = {
      edgeId: "lead-in",
      edgeKind: "dependsOn",
      fromKind: "Task",
      fromId: outside.id,
      toKind: "Task",
      toId: nodes.a,
      validTo: undefined,
    };

    await expect(
      withBackendRead(backend, (operation) =>
        acyclicityModule.assertUnwrittenEdgeRelationsAcyclic(
          probeContext(backend, operation),
          [leadIn, ab, bc, ca],
        ),
      ),
    ).rejects.toThrow(
      expect.objectContaining({
        details: matchingObject({ edgeId: "ab" }),
      }),
    );
  });

  it("accepts an unwritten chain and a diamond that close no cycle", async () => {
    const backend = createTestBackend();
    const nodes = await seedThreeNodes(backend);
    const [ab, bc] = threeEdgeCycle(nodes);
    if (ab === undefined || bc === undefined) {
      throw new Error("expected two edges");
    }
    const ac = { ...ab, edgeId: "ac", toId: nodes.c };

    await expect(
      withBackendRead(backend, (operation) =>
        acyclicityModule.assertUnwrittenEdgeRelationsAcyclic(
          probeContext(backend, operation),
          [ab, bc, ac],
        ),
      ),
    ).resolves.toBeUndefined();
  });
});

// ============================================================
// A batch larger than one statement's bind budget. Every other batch
// statement is sliced against `capabilities.maxBindParameters`; the probe
// must be too, and still see a cycle whose rows land in different slices.
// ============================================================

function ringEdges(nodeIds: readonly string[]): ProposedRelationEdge[] {
  return nodeIds.map((fromId, index) => ({
    edgeId: `ring-${String(index)}`,
    edgeKind: "dependsOn",
    fromKind: "Task",
    fromId,
    toKind: "Task",
    toId: requireDefined(nodeIds[(index + 1) % nodeIds.length]),
    validTo: undefined,
  }));
}

describe("the batch acyclicity probe fits the engine's bind budget", () => {
  const BIND_BUDGET = 100;
  const RING_SIZE = 25;

  async function budgetedBackend(): Promise<
    Readonly<{
      backend: GraphBackend;
      nodeIds: readonly string[];
      statementBinds: number[];
    }>
  > {
    const raw = createTestBackend();
    const store = createStore(graph, raw);
    const tasks = await store.nodes.Task.bulkCreate(
      Array.from({ length: RING_SIZE }, (_unused, index) => ({
        props: { name: `t${String(index)}` },
      })),
    );
    const statementBinds: number[] = [];
    const backend = deriveBackend(raw, {
      capabilities: { ...raw.capabilities, maxBindParameters: BIND_BUDGET },
      execute: (statement) => {
        statementBinds.push(countSqlParameters(statement));
        return raw.execute(statement);
      },
    });
    return { backend, nodeIds: tasks.map((task) => task.id), statementBinds };
  }

  // MUTATION CHECK (both cases): sending every row in one statement again
  // (`readUnwrittenEdgeReaches` never slicing) binds 202 parameters for these
  // 25 rows and fails the budget assertion — verified and reverted.
  it("accepts a 25-row chain without exceeding a 100-parameter budget", async () => {
    const { backend, nodeIds, statementBinds } = await budgetedBackend();
    const chain = ringEdges(nodeIds).slice(0, -1);

    await expect(
      withBackendRead(backend, (operation) =>
        acyclicityModule.assertUnwrittenEdgeRelationsAcyclic(
          probeContext(backend, operation),
          chain,
        ),
      ),
    ).resolves.toBeUndefined();

    expect(statementBinds.length).toBeGreaterThan(1);
    expect(Math.max(...statementBinds)).toBeLessThanOrEqual(BIND_BUDGET);
  });

  it("still refuses a cycle whose rows fall in different statements", async () => {
    const { backend, nodeIds, statementBinds } = await budgetedBackend();

    await expect(
      withBackendRead(backend, (operation) =>
        acyclicityModule.assertUnwrittenEdgeRelationsAcyclic(
          probeContext(backend, operation),
          ringEdges(nodeIds),
        ),
      ),
    ).rejects.toThrow(
      expect.objectContaining({
        name: "EdgeAcyclicityError",
        details: matchingObject({ edgeId: "ring-0" }),
      }),
    );
    expect(Math.max(...statementBinds)).toBeLessThanOrEqual(BIND_BUDGET);
  });

  // MUTATION CHECK: sending every `"proposed"` row in one statement again
  // (`readProposedViolatingOriginKeys` never slicing) binds 125 parameters for
  // these 25 rows and fails the budget assertion — verified and reverted.
  it("probes already-inserted rows in statements that fit, and still names the cycle", async () => {
    const raw = createTestBackend();
    const store = createStore(graph, raw);
    const tasks = await store.nodes.Task.bulkCreate(
      Array.from({ length: RING_SIZE }, (_unused, index) => ({
        props: { name: `t${String(index)}` },
      })),
    );
    const ring = ringEdges(tasks.map((task) => task.id));
    await insertEdgesDirectly(raw, ring);
    const statementBinds: number[] = [];
    const backend = deriveBackend(raw, {
      capabilities: { ...raw.capabilities, maxBindParameters: BIND_BUDGET },
      execute: (statement) => {
        statementBinds.push(countSqlParameters(statement));
        return raw.execute(statement);
      },
    });

    await expect(
      withBackendRead(backend, (operation) =>
        assertEdgeRelationsAcyclic(probeContext(backend, operation), ring),
      ),
    ).rejects.toThrow(
      expect.objectContaining({
        name: "EdgeAcyclicityError",
        details: matchingObject({ edgeId: "ring-0" }),
      }),
    );
    expect(Math.max(...statementBinds)).toBeLessThanOrEqual(BIND_BUDGET);
  });

  it("stores a batch too large for one statement on the default budget", async () => {
    const store = createStore(graph, createTestBackend());
    const leafCount = 7000;
    const hub = await store.nodes.Task.create({ name: "hub" });
    const leaves = await store.nodes.Task.bulkCreate(
      Array.from({ length: leafCount }, (_unused, index) => ({
        props: { name: `leaf${String(index)}` },
      })),
    );

    // MUTATION CHECK: unsliced, these rows bind more parameters than SQLite
    // accepts and the call fails with "too many SQL variables" — verified
    // and reverted.
    await store.edges.dependsOn.bulkCreate(
      leaves.map((leaf) => ({ from: leaf, to: hub })),
    );

    expect(await store.edges.dependsOn.count()).toBe(leafCount);
  });
});
