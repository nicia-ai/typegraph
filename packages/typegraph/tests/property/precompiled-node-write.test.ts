/* eslint-disable unicorn/no-null -- null is an explicit expectedValidFrom and resurrection contract state. */
import { PgDialect } from "drizzle-orm/pg-core";
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core";
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import {
  buildGetNode,
  buildUpdateNode,
} from "../../src/backend/drizzle/operations/nodes";
import { createPrecompiledNodeWriteStatements } from "../../src/backend/drizzle/operations/precompiled-node-write";
import { buildGetActiveSchema } from "../../src/backend/drizzle/operations/schema";
import type { Tables } from "../../src/backend/drizzle/operations/shared";
import { createPostgresTables } from "../../src/backend/drizzle/schema/postgres";
import { createSqliteTables } from "../../src/backend/drizzle/schema/sqlite";
import type { SqlDialect, UpdateNodeParams } from "../../src/backend/types";
import { type RenderedSql, renderSql } from "../../src/query/sql-fragment";

const timestamp = "2026-12-16T12:34:56.789Z";
const sourceValues = fc.record({
  graphId: fc.constantFrom("gráph'\"?", "graph_β"),
  id: fc.constantFrom("id'\"?🦊", "id_β"),
  kind: fc.constantFrom("Kind'\"?", "Node_β"),
  props: fc.constantFrom(
    { "quo'te\"🦊": "a'\"?雪" },
    { nested: { "β'": ["🦊", "?"] } },
  ),
  expectedProps: fc.constantFrom('{"q\'":"🦊?"}', '{"β":1}'),
});

type SourceValues = Readonly<{
  graphId: string;
  id: string;
  kind: string;
  props: Readonly<Record<string, unknown>>;
  expectedProps: string;
}>;
type Shape = Readonly<{
  clearDeleted: boolean;
  incrementVersion: boolean;
  window:
    | "keep"
    | "clear"
    | "set"
    | "resurrectOpen"
    | "resurrectOpenNoUpper"
    | "resurrectInferredOpen"
    | "resurrectClear"
    | "resurrectStamp"
    | "resurrectStatedNoUpper"
    | "resurrectStated";
  expectedValidFrom: "absent" | "null" | "bound";
  expectedVersion: boolean;
  expectedProps: boolean;
}>;

const shapes: readonly Shape[] = [false, true].flatMap((incrementVersion) =>
  [
    "keep",
    "clear",
    "set",
    "resurrectOpen",
    "resurrectOpenNoUpper",
    "resurrectInferredOpen",
    "resurrectClear",
    "resurrectStamp",
    "resurrectStatedNoUpper",
    "resurrectStated",
  ].flatMap((window) =>
    ["absent", "null", "bound"].flatMap((expectedValidFrom) =>
      [false, true].flatMap((expectedVersion) =>
        [false, true].map((expectedProps) => ({
          clearDeleted: window.startsWith("resurrect"),
          incrementVersion,
          window: window as Shape["window"],
          expectedValidFrom: expectedValidFrom as Shape["expectedValidFrom"],
          expectedVersion,
          expectedProps,
        })),
      ),
    ),
  ),
);

function paramsFor(shape: Shape, source: SourceValues): UpdateNodeParams {
  const common = {
    graphId: source.graphId,
    kind: source.kind,
    id: source.id,
    props: source.props,
    incrementVersion: shape.incrementVersion,
    clearDeleted: shape.clearDeleted,
    ...((
      shape.window === "resurrectOpen" ||
      shape.window === "resurrectOpenNoUpper"
    ) ?
      { validFrom: null }
    : {}),
    ...((
      shape.window === "resurrectStated" ||
      shape.window === "resurrectStatedNoUpper"
    ) ?
      { validFrom: "2026-12-17T00:00:00.000Z" }
    : {}),
    ...(shape.expectedValidFrom === "null" ? { expectedValidFrom: null }
    : shape.expectedValidFrom === "bound" ? { expectedValidFrom: timestamp }
    : {}),
    ...(shape.expectedVersion ? { expectedVersion: 7 } : {}),
    ...(shape.expectedProps ? { expectedProps: source.expectedProps } : {}),
  };
  if (shape.window === "clear") return { ...common, clearValidTo: true };
  if (shape.window === "resurrectClear")
    return { ...common, clearValidTo: true };
  if (
    shape.window === "set" ||
    shape.window === "resurrectOpen" ||
    shape.window === "resurrectInferredOpen"
  )
    return { ...common, validTo: "2026-12-15T00:00:00.000Z" };
  if (shape.window === "resurrectStated")
    return { ...common, validTo: "2026-12-18T00:00:00.000Z" };
  return common;
}

function compileOracle(
  query: ReturnType<typeof buildUpdateNode>,
  dialect: SqlDialect,
): RenderedSql {
  return dialect === "sqlite" ?
      new SQLiteSyncDialect().sqlToQuery(query)
    : new PgDialect().sqlToQuery(query);
}

function createCache(tables: Tables, dialect: SqlDialect) {
  return createPrecompiledNodeWriteStatements(
    tables,
    (query) => compileOracle(query, dialect),
    (graphId) => buildGetActiveSchema(tables, graphId, dialect),
  );
}

type Mutant = (
  actual: RenderedSql,
  wrongTables: Tables,
  source: SourceValues,
  dialect: SqlDialect,
) => RenderedSql;

function matchesFreshBuilder(
  cache: ReturnType<typeof createCache>,
  tables: Tables,
  dialect: SqlDialect,
  shape: Shape,
  source: SourceValues,
  mutant?: Mutant,
): boolean {
  const params = paramsFor(shape, source);
  const alternateTables =
    dialect === "sqlite" ?
      createSqliteTables({
        nodes: "wrong_nodes",
        schemaVersions: "wrong_schema",
      })
    : createPostgresTables({
        nodes: "wrong_nodes",
        schemaVersions: "wrong_schema",
      });
  const actual = renderSql(cache.updateNode(params, timestamp), dialect);
  const compared = mutant?.(actual, alternateTables, source, dialect) ?? actual;
  const expected = compileOracle(
    buildUpdateNode(tables, params, timestamp),
    dialect,
  );
  const nodeRead = renderSql(
    cache.getNode(source.graphId, source.kind, source.id),
    dialect,
  );
  const expectedNodeRead = compileOracle(
    buildGetNode(tables, source.graphId, source.kind, source.id),
    dialect,
  );
  const schemaRead = renderSql(cache.getActiveSchema(source.graphId), dialect);
  const expectedSchemaRead = compileOracle(
    buildGetActiveSchema(tables, source.graphId, dialect),
    dialect,
  );
  return (
    compared.sql === expected.sql &&
    JSON.stringify(compared.params) === JSON.stringify(expected.params) &&
    nodeRead.sql === expectedNodeRead.sql &&
    JSON.stringify(nodeRead.params) ===
      JSON.stringify(expectedNodeRead.params) &&
    schemaRead.sql === expectedSchemaRead.sql &&
    JSON.stringify(schemaRead.params) ===
      JSON.stringify(expectedSchemaRead.params)
  );
}

describe("precompiled node-write SQL", () => {
  it("matches fresh Drizzle builds for every shape on both dialects and custom tables", () => {
    for (const dialect of ["sqlite", "postgres"] as const) {
      for (const tableName of ['nodes_"?β', "second_$1_nodes"] as const) {
        const tables =
          dialect === "sqlite" ?
            createSqliteTables({
              nodes: tableName,
              schemaVersions: `schema_${tableName}`,
            })
          : createPostgresTables({
              nodes: tableName,
              schemaVersions: `schema_${tableName}`,
            });
        const cache = createCache(tables, dialect);
        for (const shape of shapes) {
          fc.assert(
            fc.property(sourceValues, (source) =>
              matchesFreshBuilder(cache, tables, dialect, shape, source),
            ),
            { numRuns: 2 },
          );
        }
      }
    }
    expect(shapes).toHaveLength(240);
  });

  it("detects missing guards, table leakage, and swapped parameters", () => {
    const shape: Shape = {
      clearDeleted: false,
      incrementVersion: true,
      window: "set",
      expectedValidFrom: "bound",
      expectedVersion: true,
      expectedProps: true,
    };
    const mutants: Readonly<Record<string, Mutant>> = {
      versionGuard: (actual) => ({
        ...actual,
        sql: actual.sql.replace(
          / AND "(?:[^"]|"")*"\."version" = (\?|\$\d+)/,
          "",
        ),
      }),
      propsGuard: (actual) => ({
        ...actual,
        sql: actual.sql.replace(
          / AND "(?:[^"]|"")*"\."props" = CAST\((\?|\$\d+) AS [^)]+\)/,
          "",
        ),
      }),
      wrongTable: (_actual, wrongTables, source, dialect) =>
        renderSql(
          createCache(wrongTables, dialect).updateNode(
            paramsFor(shape, source),
            timestamp,
          ),
          dialect,
        ),
      parameterOrder: (actual) => ({
        ...actual,
        params: [actual.params[1], actual.params[0], ...actual.params.slice(2)],
      }),
    };
    for (const dialect of ["sqlite", "postgres"] as const) {
      for (const [name, mutant] of Object.entries(mutants)) {
        const tables =
          dialect === "sqlite" ?
            createSqliteTables({ nodes: 'nodes_"?β' })
          : createPostgresTables({ nodes: 'nodes_"?β' });
        const cache = createCache(tables, dialect);
        const result = fc.check(
          fc.property(sourceValues, (source) =>
            matchesFreshBuilder(cache, tables, dialect, shape, source, mutant),
          ),
          { numRuns: 10 },
        );
        if (!result.failed)
          throw new Error(`${dialect} ${name} escaped the parity property`);
      }
    }
  });
});
