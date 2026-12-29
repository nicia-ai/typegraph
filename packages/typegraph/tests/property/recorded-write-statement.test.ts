/**
 * A one-statement history write is rendered once per program and validity
 * shape and bound per call. What its builder returns for the call's own values
 * is its oracle, which is also what composing it into another query compiles.
 */
import { type SQL, sql as drizzleSql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import type {
  RecordedEdgeCreateInput,
  RecordedNodeCreateInput,
  RecordedNodeUpdateInput,
} from "../../src/backend/capabilities/recorded-write";
import { createRecordedWriteStatements } from "../../src/backend/drizzle/operations/recorded-write";
import { NODE_ROW_LOCK_CLAUSES } from "../../src/backend/drizzle/operations/strategy";
import { createPostgresTables } from "../../src/backend/drizzle/schema/postgres";
import type { NodeInsertProjection } from "../../src/backend/types";
import { CompilerInvariantError } from "../../src/errors";
import { createSqlSchema } from "../../src/query/compiler/schema";
import { tsvectorStrategy } from "../../src/query/dialect/fulltext-strategy";
import { pgvectorStrategy } from "../../src/query/dialect/vector/pgvector-strategy";
import { sql, type SqlFragment } from "../../src/query/sql-fragment";
import {
  createRecordedWriteProgram,
  type RecordedWriteShape,
} from "../../src/store/recorded-capture/commit-statements";
import { requireDefined } from "../../src/utils/presence";

const dialect = new PgDialect();
const tables = createPostgresTables();

const PLAIN_NODE: RecordedWriteShape = {
  action: "create",
  entity: "node",
  claims: false,
  projections: 0,
};

function createProgram(
  graphId: string,
  retainAnchor: boolean,
  admitted: SqlFragment,
  writes: RecordedWriteShape = PLAIN_NODE,
) {
  return createRecordedWriteProgram(createSqlSchema(), "postgres", {
    graphId,
    retainAnchor,
    writes,
    locks: {
      graph: sql`graph_lock(${graphId})`,
      clock: sql`clock_lock(${graphId})`,
      admitted,
    },
  });
}

const admitting = createProgram("first", true, sql`TRUE`);
const refusing = createProgram("first", true, sql`FALSE`);
const PROGRAMS = [
  admitting,
  refusing,
  createProgram("first", false, sql`TRUE`),
  createProgram("second", true, sql`TRUE`),
];
const claiming = createProgram("first", true, sql`TRUE`, {
  ...PLAIN_NODE,
  claims: true,
});
const MAX_PROJECTIONS = 3;
/** By the number of projections, then without and with a claim. */
const PROJECTING = Array.from({ length: MAX_PROJECTIONS + 1 }, (_, count) =>
  [false, true].map((claims) =>
    createProgram("first", true, sql`TRUE`, {
      action: "create",
      entity: "node",
      claims,
      projections: count,
    }),
  ),
);
/** By the number of projections. */
const UPDATING = Array.from({ length: MAX_PROJECTIONS + 1 }, (_, count) =>
  createProgram("first", true, sql`TRUE`, {
    action: "update",
    entity: "node",
    projections: count,
  }),
);
const edgeProgram = createProgram("first", true, sql`TRUE`, {
  action: "create",
  entity: "edge",
});

const text = fc.string({ unit: "grapheme", maxLength: 12 });
const claim = fc.record({ axis: text, constraintName: text, key: text });
const projection: fc.Arbitrary<NodeInsertProjection> = fc.oneof(
  fc.record({
    kind: fc.constant("fulltext" as const),
    action: fc.constant("upsert" as const),
    content: text,
    language: text,
  }),
  fc.constant({ kind: "fulltext", action: "delete" } as const),
  fc.record({
    kind: fc.constant("embedding" as const),
    fieldPath: fc.constantFrom("title", "body"),
    embedding: fc.array(fc.double({ noNaN: true, noDefaultInfinity: true })),
    dimensions: fc.constantFrom(2, 3),
    metric: fc.constantFrom("cosine" as const, "l2" as const),
    indexType: fc.constantFrom("hnsw" as const, "none" as const),
  }),
);
/** A program with the claim and the projections it carries. */
const program = fc.oneof(
  fc.record({
    program: fc.constantFrom(...PROGRAMS),
    claim: fc.constant(undefined),
    projections: fc.constant([]),
  }),
  fc
    .tuple(
      fc.option(claim, { nil: undefined }),
      fc.array(projection, { maxLength: MAX_PROJECTIONS }),
    )
    .map(([owed, projections]) => ({
      claim: owed,
      projections,
      program: requireDefined(
        PROJECTING[projections.length]?.[owed === undefined ? 0 : 1],
      ),
    })),
);
const values = fc.record({
  historyId: text,
  schemaFence: fc.record({ graphId: text, expectedVersion: fc.nat() }),
  params: fc.record(
    {
      graphId: text,
      kind: text,
      id: text,
      props: fc.dictionary(text, fc.jsonValue(), { maxKeys: 3 }),
      validFrom: text,
      validTo: text,
    },
    { requiredKeys: ["graphId", "kind", "id", "props"] },
  ),
});
const input: fc.Arbitrary<RecordedNodeCreateInput> = fc
  .tuple(program, values)
  .map(([carried, bound]) => ({ ...carried, ...bound }));
const endpoint = fc.constantFrom("a", "b", "c");
const edgeInput: fc.Arbitrary<RecordedEdgeCreateInput> = fc
  .tuple(
    values,
    fc.record({
      fromKind: endpoint,
      fromId: endpoint,
      toKind: endpoint,
      toId: endpoint,
    }),
  )
  .map(([bound, ends]) => ({
    ...bound,
    program: edgeProgram,
    params: { ...bound.params, ...ends },
  }));

const updateInput: fc.Arbitrary<RecordedNodeUpdateInput> = fc
  .tuple(
    fc.array(projection, { maxLength: MAX_PROJECTIONS }),
    values,
    fc.record({ expectedVersion: fc.nat(), expectedProps: text }),
  )
  .map(([projections, bound, expected]) => {
    const { graphId, kind, id, props } = bound.params;
    return {
      ...bound,
      projections,
      program: requireDefined(UPDATING[projections.length]),
      params: { graphId, kind, id, props, ...expected },
    };
  });

function createStatements() {
  return createRecordedWriteStatements(
    tables,
    (query) => dialect.sqlToQuery(query),
    NODE_ROW_LOCK_CLAUSES.postgres.edgeEndpoint,
    {
      fulltextTableName: "node_fulltext",
      fulltextStrategy: tsvectorStrategy,
      vectorStrategy: pgvectorStrategy,
    },
  );
}

function compiled(query: SQL) {
  const { sql: text, params } = dialect.sqlToQuery(query);
  return { text, params };
}

describe("a one-statement history write", () => {
  it("binds a cached statement as a fresh build of it", () => {
    const statements = createStatements();
    fc.assert(
      fc.property(input, text, (value, timestamp) => {
        const cached = statements.node(value, timestamp);
        expect(compiled(cached)).toEqual(compiled(drizzleSql`${cached}`));
      }),
    );
  });

  it("binds a cached edge statement as a fresh build of it", () => {
    const statements = createStatements();
    fc.assert(
      fc.property(edgeInput, text, (value, timestamp) => {
        const cached = statements.edge(value, timestamp);
        expect(compiled(cached)).toEqual(compiled(drizzleSql`${cached}`));
      }),
    );
  });

  it("binds a cached update as a fresh build of it", () => {
    const statements = createStatements();
    fc.assert(
      fc.property(updateInput, text, (value, timestamp) => {
        const cached = statements.nodeUpdate(value, timestamp);
        expect(compiled(cached)).toEqual(compiled(drizzleSql`${cached}`));
      }),
    );
  });

  it("the comparison reports a program under another program's key", () => {
    const statements = createStatements();
    const call = {
      claim: undefined,
      projections: [],
      historyId: "history",
      schemaFence: { graphId: "first", expectedVersion: 1 },
      params: { graphId: "first", kind: "Note", id: "id", props: {} },
    };
    statements.node({ ...call, program: admitting }, "now");
    const cached = statements.node(
      { ...call, program: { ...refusing, key: admitting.key } },
      "now",
    );
    expect(compiled(cached)).not.toEqual(compiled(drizzleSql`${cached}`));
  });

  it("refuses what its program does not carry, and a program that is owed more", () => {
    const statements = createStatements();
    const call = {
      historyId: "history",
      schemaFence: { graphId: "first", expectedVersion: 1 },
      params: { graphId: "first", kind: "Note", id: "id", props: {} },
    };
    const owed = { axis: "Note", constraintName: "title", key: "k" };
    const text = { kind: "fulltext", action: "delete" } as const;
    const projecting = requireDefined(PROJECTING[1]?.[0]);
    for (const mismatched of [
      { claim: owed, projections: [], program: admitting },
      { claim: undefined, projections: [], program: claiming },
      { claim: undefined, projections: [text], program: admitting },
      { claim: undefined, projections: [], program: projecting },
      { claim: undefined, projections: [text, text], program: projecting },
    ])
      expect(() => statements.node({ ...call, ...mismatched }, "now")).toThrow(
        CompilerInvariantError,
      );
  });
});
