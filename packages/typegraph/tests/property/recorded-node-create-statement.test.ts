/**
 * The one-statement history create is rendered once per program and validity
 * shape and bound per call. What its builder returns for the call's own values
 * is its oracle, which is also what composing it into another query compiles.
 */
import { type SQL, sql as drizzleSql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import type { RecordedNodeCreateInput } from "../../src/backend/capabilities/recorded-node-create";
import { createRecordedNodeCreateStatements } from "../../src/backend/drizzle/operations/recorded-node-create";
import { createPostgresTables } from "../../src/backend/drizzle/schema/postgres";
import { createSqlSchema } from "../../src/query/compiler/schema";
import { sql, type SqlFragment } from "../../src/query/sql-fragment";
import { createRecordedNodeCreateProgram } from "../../src/store/recorded-capture/commit-statements";

const dialect = new PgDialect();
const tables = createPostgresTables();

function createProgram(
  graphId: string,
  retainAnchor: boolean,
  admitted: SqlFragment,
) {
  return createRecordedNodeCreateProgram(createSqlSchema(), "postgres", {
    graphId,
    retainAnchor,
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

const text = fc.string({ unit: "grapheme", maxLength: 12 });
const input: fc.Arbitrary<RecordedNodeCreateInput> = fc.record({
  program: fc.constantFrom(...PROGRAMS),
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

function createStatements() {
  return createRecordedNodeCreateStatements(tables, (query) =>
    dialect.sqlToQuery(query),
  );
}

function compiled(query: SQL) {
  const { sql: text, params } = dialect.sqlToQuery(query);
  return { text, params };
}

describe("the one-statement history create", () => {
  it("binds a cached statement as a fresh build of it", () => {
    const statement = createStatements();
    fc.assert(
      fc.property(input, text, (value, timestamp) => {
        const cached = statement(value, timestamp);
        expect(compiled(cached)).toEqual(compiled(drizzleSql`${cached}`));
      }),
    );
  });

  it("the comparison reports a program under another program's key", () => {
    const statement = createStatements();
    const call = {
      historyId: "history",
      schemaFence: { graphId: "first", expectedVersion: 1 },
      params: { graphId: "first", kind: "Note", id: "id", props: {} },
    };
    statement({ ...call, program: admitting }, "now");
    const cached = statement(
      { ...call, program: { ...refusing, key: admitting.key } },
      "now",
    );
    expect(compiled(cached)).not.toEqual(compiled(drizzleSql`${cached}`));
  });
});
