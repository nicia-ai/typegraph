/* eslint-disable unicorn/no-null -- JSON null expectations are what these cases count. */
/**
 * `nodeSetUpdateBindParameterCount` is the Store's count of the parameters
 * TypeGraph's set-update statement binds, made before the statement is
 * built. It is held here to the parameters of the statement the builder
 * actually compiles, on both dialects, so the fixed count and the shared
 * fragments cannot drift from the builder.
 */
import { PgDialect } from "drizzle-orm/pg-core";
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core";
import { describe, expect, it } from "vitest";

import { buildUpdateNodeSet } from "../src/backend/drizzle/operations/nodes";
import { tables as postgresTables } from "../src/backend/drizzle/schema/postgres";
import { tables as sqliteTables } from "../src/backend/drizzle/schema/sqlite";
import {
  type NodeSetUpdateBindingParams,
  nodeSetUpdateBindParameterCount,
} from "../src/backend/node-set-update-bindings";
import type {
  CompareAndSetNodeParams,
  NodePropertyExpectation,
  UpdateNodeSetParams,
} from "../src/backend/types";
import { sql as portableSql } from "../src/query/sql-fragment";
import { asCompiledRowsSql } from "../src/query/sql-intent";

const candidateIds = asCompiledRowsSql(
  portableSql`SELECT id AS n_id FROM nodes WHERE graph_id = ${"g"} AND kind = ${"K"} AND id IN (${"a"}, ${"b"})`,
);

const CASES: readonly Readonly<{
  name: string;
  params: NodeSetUpdateBindingParams;
}>[] = [
  { name: "one property", params: { candidateIds, patch: { plan: "team" } } },
  {
    name: "several properties, a document and an unset",
    params: {
      candidateIds,
      patch: { plan: "team", score: 3, nested: { deep: [1, "x"] } },
      unsetProperties: ["bio"],
    },
  },
  {
    name: "a value, a null and an absent expectation",
    params: {
      candidateIds,
      patch: { plan: "team" },
      expected: {
        email: { kind: "value", value: "a@example.com" },
        retired: { kind: "value", value: null },
        nickname: { kind: "absent" },
      } satisfies Record<string, NodePropertyExpectation>,
    },
  },
  {
    name: "only null expectations",
    params: {
      candidateIds,
      patch: { plan: "team" },
      expected: {
        retired: { kind: "value", value: null },
        archived: { kind: "value", value: null },
      },
    },
  },
];

function statementParams(
  dialect: "sqlite" | "postgres",
  params: NodeSetUpdateBindingParams,
): number {
  const common = {
    graphId: "g",
    kind: "K",
    patch: params.patch,
    ...(params.unsetProperties === undefined ?
      {}
    : { unsetProperties: params.unsetProperties }),
    candidateIds: params.candidateIds,
    candidateIdColumn: "n_id",
  };
  const full: CompareAndSetNodeParams | UpdateNodeSetParams =
    params.expected === undefined ?
      { ...common, operation: "updateWhere" }
    : { ...common, operation: "compareAndSet", expected: params.expected };
  const timestamp = "2026-01-01T00:00:00.000Z";
  return dialect === "sqlite" ?
      new SQLiteSyncDialect().sqlToQuery(
        buildUpdateNodeSet(sqliteTables, "sqlite", full, timestamp),
      ).params.length
    : new PgDialect().sqlToQuery(
        buildUpdateNodeSet(postgresTables, "postgres", full, timestamp),
      ).params.length;
}

describe("nodeSetUpdateBindParameterCount", () => {
  for (const dialect of ["sqlite", "postgres"] as const) {
    it.for(CASES)(
      `equals the compiled statement's parameters on ${dialect}: $name`,
      ({ params }) => {
        expect(nodeSetUpdateBindParameterCount(dialect, params)).toBe(
          statementParams(dialect, params),
        );
      },
    );
  }

  // SQLite compares a null or an absent property without a bound value, so
  // such an expectation costs no parameter there (PostgreSQL binds the null).
  it("counts no parameter for a null or an absent expectation on sqlite", () => {
    const base = { candidateIds, patch: { plan: "team" } };
    expect(
      nodeSetUpdateBindParameterCount("sqlite", {
        ...base,
        expected: {
          retired: { kind: "value", value: null },
          nickname: { kind: "absent" },
        },
      }) - nodeSetUpdateBindParameterCount("sqlite", base),
    ).toBe(0);
  });
});
