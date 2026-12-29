/**
 * The one-statement history create is rendered once per program and validity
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
} from "../../src/backend/capabilities/recorded-create";
import { createRecordedCreateStatements } from "../../src/backend/drizzle/operations/recorded-create";
import { NODE_ROW_LOCK_CLAUSES } from "../../src/backend/drizzle/operations/strategy";
import { createPostgresTables } from "../../src/backend/drizzle/schema/postgres";
import { CompilerInvariantError } from "../../src/errors";
import { createSqlSchema } from "../../src/query/compiler/schema";
import { sql, type SqlFragment } from "../../src/query/sql-fragment";
import {
  createRecordedCreateProgram,
  type RecordedCreateShape,
} from "../../src/store/recorded-capture/commit-statements";

const dialect = new PgDialect();
const tables = createPostgresTables();

const PLAIN_NODE: RecordedCreateShape = { entity: "node", claims: false };

function createProgram(
  graphId: string,
  retainAnchor: boolean,
  admitted: SqlFragment,
  creates: RecordedCreateShape = PLAIN_NODE,
) {
  return createRecordedCreateProgram(createSqlSchema(), "postgres", {
    graphId,
    retainAnchor,
    creates,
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
  entity: "node",
  claims: true,
});
const edgeProgram = createProgram("first", true, sql`TRUE`, { entity: "edge" });

const text = fc.string({ unit: "grapheme", maxLength: 12 });
/** A program with the claim it carries, if it carries one. */
const program = fc.oneof(
  fc.record({
    program: fc.constantFrom(...PROGRAMS),
    claim: fc.constant(undefined),
  }),
  fc.record({
    program: fc.constant(claiming),
    claim: fc.record({ axis: text, constraintName: text, key: text }),
  }),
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

function createStatements() {
  return createRecordedCreateStatements(
    tables,
    (query) => dialect.sqlToQuery(query),
    NODE_ROW_LOCK_CLAUSES.postgres.edgeEndpoint,
  );
}

function compiled(query: SQL) {
  const { sql: text, params } = dialect.sqlToQuery(query);
  return { text, params };
}

describe("the one-statement history create", () => {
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

  it("the comparison reports a program under another program's key", () => {
    const statements = createStatements();
    const call = {
      claim: undefined,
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

  it("refuses a claim its program does not carry, and a program without its claim", () => {
    const statements = createStatements();
    const call = {
      historyId: "history",
      schemaFence: { graphId: "first", expectedVersion: 1 },
      params: { graphId: "first", kind: "Note", id: "id", props: {} },
    };
    const claim = { axis: "Note", constraintName: "title", key: "k" };
    for (const mismatched of [
      { claim, program: admitting },
      { claim: undefined, program: claiming },
    ])
      expect(() => statements.node({ ...call, ...mismatched }, "now")).toThrow(
        CompilerInvariantError,
      );
  });
});
