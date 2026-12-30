/**
 * A recorded commit's statements are built once per schema and shape. Each
 * generated sequence renders every statement through one schema, whose cache
 * fills as it goes, and through a new schema per statement, which has none.
 * Text and parameters must agree, as rendered and as spelled chunk by chunk.
 *
 * The mutation check drops the row counts from the cache keys and requires the
 * same comparison to report it.
 */
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";

import { type NodeRow } from "../../src/backend/types";
import {
  createSqlSchema,
  type SqlSchema,
} from "../../src/query/compiler/schema";
import { type SqlDialect } from "../../src/query/dialect/types";
import { renderSql, sql, type SqlFragment } from "../../src/query/sql-fragment";
import {
  clockAdvanceStatement,
  closeIntervalsStatement,
  openIntervalsStatement,
  recordedCommitStatement,
  retainAnchorStatement,
} from "../../src/store/recorded-capture/commit-statements";
import {
  RECORDED_NODES,
  recordedImage,
} from "../../src/store/recorded-capture/relations";
import { JSON_ROWS_TEXT_MAX } from "../../src/utils/json-rows";
import type * as LruModule from "../../src/utils/lru";
import { requireDefined } from "../../src/utils/presence";

const mutation = vi.hoisted(() => ({ dropsRowCounts: false }));

vi.mock("../../src/utils/lru", async (importOriginal) => {
  const actual = await importOriginal<typeof LruModule>();
  return {
    ...actual,
    getOrCreateLru: ((cache, key, max, create) =>
      actual.getOrCreateLru(
        cache,
        mutation.dropsRowCounts && typeof key === "string" ?
          (key.replaceAll(/\d+/g, "") as typeof key)
        : key,
        max,
        create,
      )) as typeof actual.getOrCreateLru,
  };
});

afterEach(() => {
  mutation.dropsRowCounts = false;
});

const TIME = "2026-01-02T03:04:05.678Z";
const text = fc.string({ unit: "grapheme", maxLength: 8 });
const optionalTime = fc.constantFrom(undefined, TIME);
const nodeRow: fc.Arbitrary<NodeRow> = fc.record({
  graph_id: text,
  kind: text,
  id: text,
  props: text.map((value) => JSON.stringify({ value })),
  version: fc.nat(),
  valid_from: optionalTime,
  valid_to: optionalTime,
  created_at: fc.constant(TIME),
  updated_at: fc.constant(TIME),
  deleted_at: optionalTime,
});

type Build = (schema: SqlSchema, dialect: SqlDialect) => SqlFragment;

/** One to three rows, so a short sequence repeats a shape with other values. */
const rows = fc.array(nodeRow, { minLength: 1, maxLength: 3 });
const statement: fc.Arbitrary<Build> = fc.oneof(
  text.map<Build>(
    (graphId) => (schema, dialect) =>
      clockAdvanceStatement(schema, dialect, { graphId, wallTime: TIME }),
  ),
  fc
    .record({ graphId: text, origin: text, revision: fc.nat() })
    .map<Build>(
      (anchor) => (schema) =>
        retainAnchorStatement(schema, { ...anchor, recordedAt: TIME }),
    ),
  fc
    .record({
      graphId: text,
      kind: fc.option(text, { nil: undefined }),
      ids: fc.array(text, { minLength: 1, maxLength: 3 }),
      revision: fc.nat(),
    })
    .map<Build>(
      (close) => (schema) =>
        closeIntervalsStatement(schema, RECORDED_NODES, close),
    ),
  fc.tuple(rows, fc.nat()).map<Build>(([opened, revision]) => {
    const inserts = opened.map((row) => ({
      ...recordedImage(row),
      operation: "create" as const,
    }));
    return (schema) =>
      openIntervalsStatement(schema, RECORDED_NODES, inserts, revision);
  }),
  fc
    .record({
      graphId: text,
      rows,
      retainAnchor: fc.boolean(),
      locks: fc.boolean(),
      removedEdges: fc.array(fc.record({ kind: text, id: text }), {
        maxLength: 2,
      }),
      edgeKindsCertain: fc.boolean(),
    })
    .map<Build>((commit) => {
      const { graphId, rows: touched, retainAnchor, locks } = commit;
      const { edgeKindsCertain } = commit;
      const edges = commit.removedEdges.map((key) => ({
        image: undefined,
        key,
      }));
      const nodes = touched.map((row) =>
        row.deleted_at === undefined ?
          { image: recordedImage(row) }
        : { image: undefined, key: { kind: row.kind, id: row.id } },
      );
      return (schema, dialect) =>
        requireDefined(
          recordedCommitStatement(schema, dialect, {
            graphId,
            wallTime: TIME,
            retainAnchor,
            entries: { nodes, edges, edgeKindsCertain, identity: [] },
            lock:
              locks ?
                { namespace: "clock", expression: lockExpression }
              : undefined,
          }),
        );
    }),
);

function lockExpression(namespace: string, key: string): SqlFragment {
  return sql`take_lock(${namespace}, ${key})`;
}

function checkCachedEqualsFresh(): void {
  fc.assert(
    fc.property(
      fc.array(statement, { minLength: 2, maxLength: 12 }),
      fc.constantFrom<SqlDialect>("sqlite", "postgres"),
      (builds, dialect) => {
        const warm = createSqlSchema();
        for (const build of builds) {
          const cached = build(warm, dialect);
          const fresh = renderSql(build(createSqlSchema(), dialect), dialect);
          expect(renderSql(cached, dialect)).toEqual(fresh);
          // Composed into another fragment it is spelled from its chunks.
          expect(renderSql(sql`${cached}`, dialect)).toEqual(fresh);
        }
      },
    ),
    { numRuns: 200, seed: 77 },
  );
}

function image(row: Partial<NodeRow>) {
  return {
    image: recordedImage<NodeRow>({
      graph_id: "g",
      kind: "Item",
      id: "a",
      props: "{}",
      version: 1,
      valid_from: undefined,
      valid_to: undefined,
      created_at: TIME,
      updated_at: TIME,
      deleted_at: undefined,
      ...row,
    }),
  };
}

function commitOf(nodes: readonly ReturnType<typeof image>[]) {
  return recordedCommitStatement(createSqlSchema(), "postgres", {
    graphId: "g",
    wallTime: TIME,
    retainAnchor: true,
    entries: { nodes, edges: [], edgeKindsCertain: true, identity: [] },
    lock: undefined,
  });
}

function renderCommit(nodes: readonly ReturnType<typeof image>[]) {
  return renderSql(requireDefined(commitOf(nodes)), "postgres");
}

describe("recorded commit statement", () => {
  it("has one text and one set of parameters for any number of rows", () => {
    const one = renderCommit([image({})]);
    const many = renderCommit(
      Array.from({ length: 5000 }, (_, id) => image({ id: `${id}` })),
    );
    expect(many.sql).toBe(one.sql);
    expect(many.params).toHaveLength(one.params.length);
  });

  it("carries the digits of a number JavaScript cannot hold", () => {
    const props = '{"big":12345678901234567890.123}';
    const { params } = renderCommit([image({ props })]);
    expect(params.at(-1)).toContain(`"props":${props}`);
  });

  it("declines rows of more text than it may carry", () => {
    const half = `"${"x".repeat(JSON_ROWS_TEXT_MAX / 2)}"`;
    expect(commitOf([image({ props: half })])).toBeDefined();
    expect(commitOf([image({ props: half }), image({ props: half })])).toBe(
      undefined,
    );
  });
});

describe("recorded commit statement cache", () => {
  it("renders what an uncached build renders", () => {
    checkCachedEqualsFresh();
  });

  it("reports a cache key that omits the row count", () => {
    mutation.dropsRowCounts = true;
    expect(() => {
      checkCachedEqualsFresh();
    }).toThrow();
  });
});
