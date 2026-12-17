/* eslint-disable unicorn/no-null -- null is an explicit expectedValidFrom and resurrection contract state. */
import { isDeepStrictEqual } from "node:util";

import { sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core";
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { leadingSqlText } from "../../src/backend/drizzle/execution/types";
import {
  buildGetNode,
  buildUpdateNode,
  nodeUpdateShape,
} from "../../src/backend/drizzle/operations/nodes";
import { createPrecompiledNodeWriteStatements } from "../../src/backend/drizzle/operations/precompiled-node-write";
import { buildGetActiveSchema } from "../../src/backend/drizzle/operations/schema";
import type { Tables } from "../../src/backend/drizzle/operations/shared";
import { createPostgresTables } from "../../src/backend/drizzle/schema/postgres";
import { createSqliteTables } from "../../src/backend/drizzle/schema/sqlite";
import { classifyDispatchSql } from "../../src/backend/transaction-gate";
import type { SqlDialect, UpdateNodeParams } from "../../src/backend/types";
import type { RenderedSql } from "../../src/query/sql-fragment";

const timestamp = "2026-12-16T12:34:56.789Z";
const arbitraryIdentifier = fc.oneof(
  fc.string({ unit: "grapheme", maxLength: 24 }),
  fc
    .string({ unit: "grapheme", maxLength: 20 })
    .map((value) => `${value}'"?$1🦊`),
);
const sourceValues = fc.record({
  writeTimestamp: fc.constantFrom(timestamp, "2026-12-20T12:34:56.789Z"),
  graphId: arbitraryIdentifier,
  id: arbitraryIdentifier,
  kind: arbitraryIdentifier,
  props: fc.oneof(
    fc.constant({}),
    fc.dictionary(arbitraryIdentifier, fc.jsonValue(), { maxKeys: 6 }),
  ),
  expectedProps: fc
    .dictionary(arbitraryIdentifier, fc.jsonValue(), { maxKeys: 6 })
    .map((value) => JSON.stringify(value)),
  expectedVersion: fc.oneof(
    fc.constant(0),
    fc.constant(Number.MAX_SAFE_INTEGER),
    fc.integer({ min: 0, max: Number.MAX_SAFE_INTEGER }),
  ),
});

type SourceValues = Readonly<{
  writeTimestamp: string;
  graphId: string;
  id: string;
  kind: string;
  props: Readonly<Record<string, unknown>>;
  expectedProps: string;
  expectedVersion: number;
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
    ...(shape.expectedVersion ?
      { expectedVersion: source.expectedVersion }
    : {}),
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
    (graphId, placeholder) =>
      buildGetActiveSchema(tables, graphId, dialect, placeholder),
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
  const actual = compileOracle(
    cache.updateNode(params, source.writeTimestamp),
    dialect,
  );
  const compared = mutant?.(actual, alternateTables, source, dialect) ?? actual;
  const expected = compileOracle(
    buildUpdateNode(tables, params, source.writeTimestamp),
    dialect,
  );
  const nodeRead = compileOracle(
    cache.getNode(source.graphId, source.kind, source.id),
    dialect,
  );
  const expectedNodeRead = compileOracle(
    buildGetNode(tables, source.graphId, source.kind, source.id),
    dialect,
  );
  const schemaRead = compileOracle(
    cache.getActiveSchema(source.graphId),
    dialect,
  );
  const expectedSchemaRead = compileOracle(
    buildGetActiveSchema(tables, source.graphId, dialect),
    dialect,
  );
  return (
    compared.sql === expected.sql &&
    isDeepStrictEqual(compared.params, expected.params) &&
    nodeRead.sql === expectedNodeRead.sql &&
    isDeepStrictEqual(nodeRead.params, expectedNodeRead.params) &&
    schemaRead.sql === expectedSchemaRead.sql &&
    isDeepStrictEqual(schemaRead.params, expectedSchemaRead.params)
  );
}

describe("precompiled node-write SQL", () => {
  it("classifies cached reads and guarded updates before compilation", () => {
    for (const dialect of ["sqlite", "postgres"] as const) {
      for (const customNames of [false, true] as const) {
        const names =
          customNames ?
            {
              nodes: 'nodes_"?β',
              schemaVersions: "schema_$1_雪",
            }
          : undefined;
        const tables =
          dialect === "sqlite" ?
            createSqliteTables(names)
          : createPostgresTables(names);
        const cache = createCache(tables, dialect);
        const params: UpdateNodeParams = {
          graphId: "graph",
          kind: "Person",
          id: "one",
          props: { name: "Ada" },
          expectedVersion: 2,
          expectedProps: '{"name":"Before"}',
        };
        expect
          .soft(
            classifyDispatchSql(
              leadingSqlText(
                cache.getNode(params.graphId, params.kind, params.id),
              ),
            ),
            `${dialect} custom=${customNames} getNode`,
          )
          .toBe("read");
        expect
          .soft(
            classifyDispatchSql(
              leadingSqlText(cache.getActiveSchema(params.graphId)),
            ),
            `${dialect} custom=${customNames} getActiveSchema`,
          )
          .toBe("read");
        expect(
          classifyDispatchSql(
            leadingSqlText(cache.updateNode(params, timestamp)),
          ),
          `${dialect} custom=${customNames} updateNode`,
        ).toBe("effect");
      }
    }
  });

  it("keeps each distinct SQL shape in a distinct cache key", () => {
    const tables = createSqliteTables();
    const source: SourceValues = {
      writeTimestamp: timestamp,
      graphId: "graph",
      kind: "Person",
      id: "one",
      props: {},
      expectedProps: "{}",
      expectedVersion: 0,
    };
    const sqlByKey = new Map<string, string>();
    for (const shape of shapes) {
      const params = paramsFor(shape, source);
      const key = nodeUpdateShape(params, timestamp).key;
      const sqlText = compileOracle(
        buildUpdateNode(tables, params, timestamp),
        "sqlite",
      ).sql;
      const previous = sqlByKey.get(key);
      expect(sqlText).toBe(previous ?? sqlText);
      sqlByKey.set(key, sqlText);
    }
  });

  it("keeps the public SQL result composable in Drizzle statements", () => {
    const shape = shapes[239];
    if (shape === undefined) throw new Error("Missing final node-update shape");
    for (const dialect of ["sqlite", "postgres"] as const) {
      const tables =
        dialect === "sqlite" ? createSqliteTables() : createPostgresTables();
      const cache = createCache(tables, dialect);
      const params = paramsFor(shape, {
        writeTimestamp: timestamp,
        graphId: "graph?",
        kind: "Person",
        id: "id$1",
        props: { nested: ["🦊"] },
        expectedProps: "{}",
        expectedVersion: 0,
      });
      expect(
        compileOracle(sql`${cache.updateNode(params, timestamp)}`, dialect),
      ).toEqual(
        compileOracle(
          sql`${buildUpdateNode(tables, params, timestamp)}`,
          dialect,
        ),
      );
      expect(
        compileOracle(
          sql`${cache.getNode(params.graphId, params.kind, params.id)}`,
          dialect,
        ),
      ).toEqual(
        compileOracle(
          sql`${buildGetNode(tables, params.graphId, params.kind, params.id)}`,
          dialect,
        ),
      );
      expect(
        compileOracle(sql`${cache.getActiveSchema(params.graphId)}`, dialect),
      ).toEqual(
        compileOracle(
          sql`${buildGetActiveSchema(tables, params.graphId, dialect)}`,
          dialect,
        ),
      );
      expect(
        compileOracle(
          cache
            .getNode(params.graphId, params.kind, params.id)
            .append(sql` LIMIT ${1}`),
          dialect,
        ),
      ).toEqual(
        compileOracle(
          buildGetNode(tables, params.graphId, params.kind, params.id).append(
            sql` LIMIT ${1}`,
          ),
          dialect,
        ),
      );
      expect(
        compileOracle(
          cache.getNode(params.graphId, params.kind, params.id).inlineParams(),
          dialect,
        ),
      ).toEqual(
        compileOracle(
          buildGetNode(
            tables,
            params.graphId,
            params.kind,
            params.id,
          ).inlineParams(),
          dialect,
        ),
      );
    }
  });

  it("treats an untyped null validTo as absent during resurrection", () => {
    for (const dialect of ["sqlite", "postgres"] as const) {
      const tables =
        dialect === "sqlite" ? createSqliteTables() : createPostgresTables();
      const cache = createCache(tables, dialect);
      const params: UpdateNodeParams = {
        graphId: "graph",
        kind: "Person",
        id: "one",
        props: {},
        clearDeleted: true,
        validTo: null as unknown as string,
      };
      expect(
        compileOracle(cache.updateNode(params, timestamp), dialect),
      ).toEqual(
        compileOracle(buildUpdateNode(tables, params, timestamp), dialect),
      );
    }
  });

  it("matches fresh Drizzle builds for every shape on both dialects and custom tables", () => {
    const sentinel: SourceValues = {
      writeTimestamp: timestamp,
      graphId: "graph?'$1🦊",
      kind: 'Kind"β',
      id: "node?$1雪",
      props: { nested: ["🦊", { empty: {} }] },
      expectedProps: "{}",
      expectedVersion: 0,
    };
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
          expect(
            matchesFreshBuilder(cache, tables, dialect, shape, sentinel),
          ).toBe(true);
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
        compileOracle(
          createCache(wrongTables, dialect).updateNode(
            paramsFor(shape, source),
            source.writeTimestamp,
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
