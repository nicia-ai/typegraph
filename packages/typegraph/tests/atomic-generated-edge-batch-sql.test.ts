import { sql as drizzleSql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core";
import { describe, expect, it } from "vitest";

import {
  buildAtomicConvergeEdges,
  buildInsertEdgesBatchWithSchemaFence,
} from "../src/backend/drizzle/operations/edges";
import { NODE_ROW_LOCK_CLAUSES } from "../src/backend/drizzle/operations/strategy";
import { tables as postgresTables } from "../src/backend/drizzle/schema/postgres";
import { tables as sqliteTables } from "../src/backend/drizzle/schema/sqlite";

const params = [
  {
    graphId: "graph-1",
    id: "edge-1",
    kind: "worksAt",
    fromKind: "Person",
    fromId: "person-1",
    toKind: "Company",
    toId: "company-1",
    props: { role: "Engineer" },
  },
  {
    graphId: "graph-1",
    id: "edge-2",
    kind: "worksAt",
    fromKind: "Person",
    fromId: "person-2",
    toKind: "Company",
    toId: "company-1",
    props: { role: "Designer" },
  },
] as const;

const schemaFence = { graphId: "graph-1", expectedVersion: 7 } as const;

describe("schema-fenced generated edge batch SQL", () => {
  it("renders one endpoint-guarded multi-row INSERT with globally sorted endpoint locks for PostgreSQL", () => {
    const query = buildInsertEdgesBatchWithSchemaFence(
      postgresTables,
      "postgres",
      params,
      "2026-08-24T00:00:00.000Z",
      schemaFence,
      drizzleSql`FOR SHARE`,
      NODE_ROW_LOCK_CLAUSES.postgres.edgeEndpoint,
    );
    const rendered = new PgDialect().sqlToQuery(query);
    const statement = rendered.sql.toLowerCase();

    expect(statement).toContain('with "schema_fence" as materialized');
    expect(statement).toContain('"input_rows"');
    expect(statement).toContain('"locked_endpoints" as materialized');
    expect(statement).toContain(
      'order by "k"."kind" collate "c", "k"."id" collate "c"',
    );
    expect(statement).toContain("left join lateral");
    expect(statement).toContain('for key share of "endpoint"');
    expect(statement).toContain('insert into "typegraph_edges"');
    expect(statement).toContain('cross join "schema_fence"');
    expect(statement).toContain("deleted_at");
    expect(statement).toContain('returning 1 as "inserted"');
    expect(statement).not.toContain("returning *");
    expect(statement).toContain("for share");
    expect(rendered.params).toContain("graph-1");
    expect(rendered.params).toContain("person-1");
    expect(rendered.params).toContain("company-1");
    expect(rendered.params).toContain('{"role":"Engineer"}');
  });

  it("keeps SQLite edge batch SQL byte-identical without ordered-endpoint lock CTEs", () => {
    const query = buildInsertEdgesBatchWithSchemaFence(
      sqliteTables,
      "sqlite",
      params,
      "2026-08-24T00:00:00.000Z",
      schemaFence,
      drizzleSql.empty(),
      NODE_ROW_LOCK_CLAUSES.sqlite.edgeEndpoint,
    );
    const rendered = new SQLiteSyncDialect().sqlToQuery(query);
    const statement = rendered.sql.toLowerCase();

    expect(statement).toContain('with "schema_fence" as (');
    expect(statement).toContain('"input_rows"');
    expect(statement).not.toContain('"locked_endpoints"');
    expect(statement).not.toContain('"endpoint_keys"');
    expect(statement).toContain('from "typegraph_nodes" as "from_node"');
    expect(statement).toContain('from "typegraph_nodes" as "to_node"');
    expect(statement).toContain('cross join "schema_fence"');
    expect(statement).toContain('returning 1 as "inserted"');
    expect(statement).not.toContain("returning *");
    expect(statement).not.toContain("for share");
    expect(statement).not.toContain("for key share");
    expect(statement).not.toContain('collate "c"');
    expect(rendered.params).toContain(7);
  });

  it("locks atomic converge endpoints globally in (kind, id) COLLATE C order on PostgreSQL", () => {
    const query = buildAtomicConvergeEdges(
      postgresTables,
      "postgres",
      {
        entries: params.map((edgeParams) => ({
          params: {
            ...edgeParams,
            matchIdentity: {
              name: "role",
              key: JSON.stringify([edgeParams.props.role]),
            },
          },
          match: {
            kind: "durable",
            identity: {
              name: "role",
              key: JSON.stringify([edgeParams.props.role]),
            },
          },
        })),
        timestamp: "2026-08-24T00:00:00.000Z",
        schemaFence,
        schemaLockClause: drizzleSql`FOR SHARE`,
      },
      NODE_ROW_LOCK_CLAUSES.postgres.edgeEndpoint,
    );
    const rendered = new PgDialect().sqlToQuery(query);
    const statement = rendered.sql.toLowerCase();

    expect(statement).toContain("union");
    expect(statement).toContain('"locked_endpoints" as materialized');
    expect(statement).toContain(
      'order by "k"."kind" collate "c", "k"."id" collate "c"',
    );
    expect(statement).toContain("left join lateral");
    expect(statement).toContain('for key share of "endpoint"');
    expect(statement).not.toContain('for key share of "from_node", "to_node"');
  });

  it("keeps SQLite atomic converge SQL unchanged without ordered-endpoint lock CTEs", () => {
    const query = buildAtomicConvergeEdges(
      sqliteTables,
      "sqlite",
      {
        entries: params.map((edgeParams) => ({
          params: {
            ...edgeParams,
            matchIdentity: {
              name: "role",
              key: JSON.stringify([edgeParams.props.role]),
            },
          },
          match: {
            kind: "durable",
            identity: {
              name: "role",
              key: JSON.stringify([edgeParams.props.role]),
            },
          },
        })),
        timestamp: "2026-08-24T00:00:00.000Z",
        schemaFence,
        schemaLockClause: drizzleSql.empty(),
      },
      NODE_ROW_LOCK_CLAUSES.sqlite.edgeEndpoint,
    );
    const rendered = new SQLiteSyncDialect().sqlToQuery(query);
    const statement = rendered.sql.toLowerCase();

    expect(statement).toContain('with "schema_fence" as (');
    expect(statement).not.toContain('"locked_endpoints"');
    expect(statement).not.toContain('"endpoint_keys"');
    expect(statement).toContain('cross join "typegraph_nodes" as "to_node"');
    expect(statement).not.toContain("for key share");
    expect(statement).not.toContain('collate "c"');
  });
});
