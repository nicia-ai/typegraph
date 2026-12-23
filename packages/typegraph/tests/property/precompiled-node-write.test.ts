/* eslint-disable unicorn/no-null -- null is an explicit expectedValidFrom and resurrection contract state. */
import { isDeepStrictEqual } from "node:util";

import { type SQL, sql } from "drizzle-orm";
import { CasingCache } from "drizzle-orm/casing";
import { PgDialect } from "drizzle-orm/pg-core";
import { extractUsedTable, SQLiteSyncDialect } from "drizzle-orm/sqlite-core";
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import {
  CACHED_DISPATCH_SQL_TEXT,
  leadingSqlText,
} from "../../src/backend/drizzle/execution/types";
import {
  buildDeleteNode,
  buildGetNode,
  buildHardDeleteNode,
  buildInsertNode,
  buildInsertNodeWithSchemaFence,
  buildUpdateNode,
  nodeUpdateShape,
} from "../../src/backend/drizzle/operations/nodes";
import { createPrecompiledNodeWriteStatements } from "../../src/backend/drizzle/operations/precompiled-node-write";
import {
  buildGetActiveSchema,
  buildGetActiveSchemaVersion,
} from "../../src/backend/drizzle/operations/schema";
import type { Tables } from "../../src/backend/drizzle/operations/shared";
import {
  createPostgresOperationStrategy,
  createSqliteOperationStrategy,
  resolveNodeInsertBuilders,
} from "../../src/backend/drizzle/operations/strategy";
import { createPostgresTables } from "../../src/backend/drizzle/schema/postgres";
import { createSqliteTables } from "../../src/backend/drizzle/schema/sqlite";
import { classifyDispatchSql } from "../../src/backend/transaction-gate";
import type {
  InsertNodeParams,
  SqlDialect,
  UpdateNodeParams,
} from "../../src/backend/types";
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

function createCache(
  tables: Tables,
  dialect: SqlDialect,
  compile = (query: SQL) => compileOracle(query, dialect),
) {
  return createPrecompiledNodeWriteStatements(
    tables,
    compile,
    (graphId, placeholder) =>
      buildGetActiveSchema(tables, graphId, dialect, placeholder),
    (graphId, placeholder) =>
      buildGetActiveSchemaVersion(tables, graphId, dialect, placeholder),
  );
}

const insertWindows = [
  {},
  { validFrom: null },
  { validFrom: "2026-12-14T00:00:00.000Z" },
  { validTo: "2026-12-15T00:00:00.000Z" },
  { validTo: "2026-12-25T00:00:00.000Z" },
  { validFrom: null, validTo: "2026-12-25T00:00:00.000Z" },
] as const satisfies readonly Pick<InsertNodeParams, "validFrom" | "validTo">[];

function checkCachedWrite(cached: SQL, fresh: SQL, dialect: SqlDialect) {
  const expected = compileOracle(fresh, dialect);
  expect(CACHED_DISPATCH_SQL_TEXT in cached).toBe(true);
  expect(classifyDispatchSql(leadingSqlText(cached))).toBe("effect");
  expect(compileOracle(cached, dialect)).toEqual(expected);
}

describe.each(["sqlite", "postgres"] as const)(
  "precompiled %s inserts",
  (dialect) => {
    const names = { nodes: 'nodes_"?β', schemaVersions: "schema_$1_雪" };
    const tables =
      dialect === "sqlite" ?
        createSqliteTables(names)
      : createPostgresTables(names);

    it("reuses ordinary insert templates with fresh bindings for every validity shape", () => {
      let compilations = 0;
      const cache = createCache(tables, dialect, (query) => {
        compilations++;
        return compileOracle(query, dialect);
      });
      fc.assert(
        fc.property(sourceValues, (source) => {
          for (const window of insertWindows) {
            const params = {
              graphId: source.graphId,
              kind: source.kind,
              id: source.id,
              props: source.props,
              ...window,
            };
            checkCachedWrite(
              cache.insertNode(params, source.writeTimestamp),
              buildInsertNode(tables, params, source.writeTimestamp),
              dialect,
            );
          }
        }),
        { numRuns: 10 },
      );
      expect(compilations).toBe(4);
    });

    it("reuses schema-fenced insert templates with fresh bindings for every validity and lock shape", () => {
      let compilations = 0;
      const cache = createCache(tables, dialect, (query) => {
        compilations++;
        return compileOracle(query, dialect);
      });
      const lockVariants = dialect === "sqlite" ? [""] : ["", "FOR SHARE"];
      fc.assert(
        fc.property(sourceValues, (source) => {
          for (const lockText of lockVariants) {
            // A fresh clause object per call must still hit the same lock template.
            const clause = sql.raw(lockText);
            for (const window of insertWindows) {
              const params = {
                graphId: source.graphId,
                kind: source.kind,
                id: source.id,
                props: source.props,
                ...window,
              };
              const fence = {
                graphId: `schema:${source.graphId}`,
                expectedVersion: source.expectedVersion,
              };
              checkCachedWrite(
                cache.insertNodeWithSchemaFence(
                  params,
                  source.writeTimestamp,
                  fence,
                  clause,
                ),
                buildInsertNodeWithSchemaFence(
                  tables,
                  params,
                  source.writeTimestamp,
                  fence,
                  clause,
                ),
                dialect,
              );
            }
          }
        }),
        { numRuns: 10 },
      );
      expect(compilations).toBe(4 * lockVariants.length);
    });

    it("reuses delete templates with fresh bindings", () => {
      let compilations = 0;
      const cache = createCache(tables, dialect, (query) => {
        compilations++;
        return compileOracle(query, dialect);
      });
      fc.assert(
        fc.property(sourceValues, ({ graphId, kind, id, writeTimestamp }) => {
          const params = { graphId, kind, id };
          checkCachedWrite(
            cache.deleteNode(params, writeTimestamp),
            buildDeleteNode(tables, params, writeTimestamp),
            dialect,
          );
          checkCachedWrite(
            cache.hardDeleteNode(params),
            buildHardDeleteNode(tables, params),
            dialect,
          );
        }),
        { numRuns: 10 },
      );
      expect(compilations).toBe(2);
    });

    it.each([
      { kind: "literal", limit: sql.raw("LIMIT 0") },
      { kind: "bound", limit: sql`LIMIT ${0}` },
    ])(
      "observes a $kind schema fence mutation after building the insert",
      ({ limit }) => {
        const cache = createCache(tables, dialect);
        const params = {
          graphId: "graph",
          kind: "Person",
          id: "node",
          props: {},
        };
        const fence = { graphId: params.graphId, expectedVersion: 1 };
        const clause = sql.raw("");
        const cached = cache.insertNodeWithSchemaFence(
          params,
          timestamp,
          fence,
          clause,
        );
        const fresh = buildInsertNodeWithSchemaFence(
          tables,
          params,
          timestamp,
          fence,
          clause,
        );
        checkCachedWrite(cached, fresh, dialect);

        clause.append(limit);

        const expected = compileOracle(fresh, dialect);
        expect(expected.sql).toContain("LIMIT ");
        expect.soft(compileOracle(cached, dialect)).toEqual(expected);
        expect.soft(leadingSqlText(cached)).toBe(leadingSqlText(fresh));
        expect(compileOracle(sql`${cached}`, dialect)).toEqual(expected);
      },
    );

    it("keeps public strategy SQL ordinary and specializes only the exact bundled methods", () => {
      const strategy =
        dialect === "sqlite" ?
          createSqliteOperationStrategy(createSqliteTables(names), undefined)
        : createPostgresOperationStrategy(
            createPostgresTables(names),
            undefined,
          );
      const compiler =
        dialect === "sqlite" ? new SQLiteSyncDialect() : new PgDialect();
      const params = {
        graphId: "graph",
        kind: "Person",
        id: "node",
        props: {},
      };
      const fence = { graphId: params.graphId, expectedVersion: 1 };
      const clause = sql.raw("");
      const builders = resolveNodeInsertBuilders(strategy);
      const ordinary = strategy.buildInsertNode(params, timestamp);
      const fenced = strategy.buildInsertNodeWithSchemaFence(
        params,
        timestamp,
        fence,
        clause,
      );
      expect(extractUsedTable(ordinary)).toEqual([names.nodes]);
      expect(extractUsedTable(fenced)).toEqual([
        names.nodes,
        names.schemaVersions,
      ]);
      for (const query of [ordinary, fenced]) {
        const inline = query.toQuery({
          casing: new CasingCache(),
          escapeName: (name) => compiler.escapeName(name),
          escapeParam: (index) => compiler.escapeParam(index),
          escapeString: (value) => compiler.escapeString(value),
          inlineParams: true,
        });
        expect(inline.params).toEqual([]);
        expect(inline.sql).toContain("'graph'");
        expect(CACHED_DISPATCH_SQL_TEXT in query).toBe(false);
      }
      checkCachedWrite(
        builders.buildInsertNode(params, timestamp),
        ordinary,
        dialect,
      );
      checkCachedWrite(
        builders.buildInsertNodeWithSchemaFence(
          params,
          timestamp,
          fence,
          clause,
        ),
        fenced,
        dialect,
      );

      const copy = { ...strategy };
      const copiedBuilders = resolveNodeInsertBuilders(copy);
      expect(
        CACHED_DISPATCH_SQL_TEXT in
          copiedBuilders.buildInsertNode(params, timestamp),
      ).toBe(false);
      expect(
        CACHED_DISPATCH_SQL_TEXT in
          copiedBuilders.buildInsertNodeWithSchemaFence(
            params,
            timestamp,
            fence,
            clause,
          ),
      ).toBe(false);

      const customInsert = sql`SELECT ${"custom insert"}`;
      const customFencedInsert = sql`SELECT ${"custom fenced insert"}`;
      Object.defineProperty(strategy, "buildInsertNode", {
        value() {
          expect(this).toBe(strategy);
          return customInsert;
        },
      });
      Object.defineProperty(strategy, "buildInsertNodeWithSchemaFence", {
        value() {
          expect(this).toBe(strategy);
          return customFencedInsert;
        },
      });
      expect(builders.buildInsertNode(params, timestamp)).toBe(customInsert);
      expect(
        builders.buildInsertNodeWithSchemaFence(
          params,
          timestamp,
          fence,
          clause,
        ),
      ).toBe(customFencedInsert);
    });

    it("preserves composition and uncached SQL for inserts", () => {
      const cache = createCache(tables, dialect);
      const params = {
        graphId: "graph?",
        kind: "Person",
        id: "id$1",
        props: { nested: ["🦊"] },
      };
      const fence = { graphId: "schema graph", expectedVersion: 1 };
      const clause = sql.raw(dialect === "sqlite" ? "" : "FOR SHARE");
      const ordinary = () => cache.insertNode(params, timestamp);
      const freshOrdinary = () => buildInsertNode(tables, params, timestamp);
      const fenced = () =>
        cache.insertNodeWithSchemaFence(params, timestamp, fence, clause);
      const freshFenced = () =>
        buildInsertNodeWithSchemaFence(
          tables,
          params,
          timestamp,
          fence,
          clause,
        );
      for (const [cached, fresh] of [
        [ordinary, freshOrdinary],
        [fenced, freshFenced],
      ] as const) {
        expect(compileOracle(sql`SELECT ${2}; ${cached()}`, dialect)).toEqual(
          compileOracle(sql`SELECT ${2}; ${fresh()}`, dialect),
        );
        expect(
          compileOracle(cached().append(sql` /* suffix */`), dialect),
        ).toEqual(compileOracle(fresh().append(sql` /* suffix */`), dialect));
        expect(compileOracle(cached().inlineParams(), dialect)).toEqual(
          compileOracle(fresh().inlineParams(), dialect),
        );
      }
      const customClause = sql`LIMIT ${2}`;
      const fallback = cache.insertNodeWithSchemaFence(
        params,
        timestamp,
        fence,
        customClause,
      );
      expect(CACHED_DISPATCH_SQL_TEXT in fallback).toBe(false);
      expect(compileOracle(fallback, dialect)).toEqual(
        compileOracle(
          buildInsertNodeWithSchemaFence(
            tables,
            params,
            timestamp,
            fence,
            customClause,
          ),
          dialect,
        ),
      );
      const omittedProps = {
        ...params,
        props: {
          toJSON() {
            // JSON.stringify omits an undefined result.
          },
        },
      };
      expect(
        compileOracle(cache.insertNode(omittedProps, timestamp), dialect),
      ).toEqual(
        compileOracle(
          buildInsertNode(tables, omittedProps, timestamp),
          dialect,
        ),
      );
      expect(
        compileOracle(
          cache.insertNodeWithSchemaFence(
            omittedProps,
            timestamp,
            fence,
            clause,
          ),
          dialect,
        ),
      ).toEqual(
        compileOracle(
          buildInsertNodeWithSchemaFence(
            tables,
            omittedProps,
            timestamp,
            fence,
            clause,
          ),
          dialect,
        ),
      );
    });
  },
);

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
  const versionRead = compileOracle(
    cache.getActiveSchemaVersion(source.graphId),
    dialect,
  );
  const expectedVersionRead = compileOracle(
    buildGetActiveSchemaVersion(tables, source.graphId, dialect),
    dialect,
  );
  return (
    versionRead.sql === expectedVersionRead.sql &&
    isDeepStrictEqual(versionRead.params, expectedVersionRead.params) &&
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
        expect
          .soft(
            classifyDispatchSql(
              leadingSqlText(cache.getActiveSchemaVersion(params.graphId)),
            ),
            `${dialect} custom=${customNames} getActiveSchemaVersion`,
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
