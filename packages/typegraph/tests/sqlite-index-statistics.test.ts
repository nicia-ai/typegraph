import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { createClient } from "@libsql/client";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import {
  createAdapterStoreWithSchema,
  defineEdge,
  defineGraph,
  defineNode,
} from "../src";
import { createSqliteBackend } from "../src/backend/drizzle/sqlite";
import { createLibsqlBackend } from "../src/backend/sqlite/libsql";
import { createLocalSqliteBackend } from "../src/backend/sqlite/local";

const Person = defineNode("Person", { schema: z.object({ name: z.string() }) });
const knows = defineEdge("knows", { schema: z.object({}) });
const graph = defineGraph({
  id: "index_statistics",
  nodes: { Person: { type: Person } },
  edges: { knows: { type: knows, from: [Person], to: [Person] } },
});

const RELATIONS = [
  "typegraph_edges",
  "typegraph_nodes",
  "typegraph_recorded_edges",
  "typegraph_recorded_nodes",
] as const;

type StatisticsRow = Readonly<{ tbl: string; idx: string; stat: string }>;

function statisticsOf(client: Database.Database): readonly StatisticsRow[] {
  return client
    .prepare(
      `SELECT tbl, idx, stat FROM sqlite_stat1
       WHERE tbl IN (${RELATIONS.map((name) => `'${name}'`).join(", ")})
       ORDER BY tbl, idx`,
    )
    .all() as readonly StatisticsRow[];
}

function rowsOf(
  rows: readonly StatisticsRow[],
  relation: (typeof RELATIONS)[number],
): readonly StatisticsRow[] {
  return rows.filter(({ tbl }) => tbl === relation);
}

/** Forgets every statistic, in the database and in this connection's planner. */
function clearStatistics(client: Database.Database): void {
  client.exec("DELETE FROM sqlite_stat1; ANALYZE sqlite_schema;");
}

function openStore(file: string) {
  const { backend, db } = createLocalSqliteBackend({ path: file });
  return {
    client: (db as unknown as { $client: Database.Database }).$client,
    backend,
    boot: () => createAdapterStoreWithSchema(graph, backend),
  };
}

/** Answers `ANALYZE` as a remote libSQL server does: with a parse error. */
function refuseAnalyze(statement: unknown): void {
  const text =
    typeof statement === "string" ? statement : (
      (statement as Readonly<{ sql: string }>).sql
    );
  if (/^\s*analyze/i.test(text))
    throw new Error(
      "SQL_PARSE_ERROR: SQL string could not be parsed: unsupported statement",
    );
}

describe("SQLite index statistics", () => {
  let directory: string;
  let opened: ReturnType<typeof openStore>[];

  function open(): ReturnType<typeof openStore> {
    const store = openStore(path.join(directory, "graph.db"));
    opened.push(store);
    return store;
  }

  beforeEach(() => {
    directory = mkdtempSync(path.join(tmpdir(), "tg-index-statistics-"));
    opened = [];
  });

  afterEach(async () => {
    for (const store of opened) await store.backend.close();
    rmSync(directory, { recursive: true });
  });

  it("declares statistics for every index of a new database", () => {
    const { client } = open();

    const indexes = RELATIONS.flatMap((table) =>
      (
        client.prepare(`PRAGMA index_list('${table}')`).all() as readonly {
          name: string;
        }[]
      ).map(({ name }) => `${table}.${name}`),
    );

    expect(
      statisticsOf(client)
        .map(({ tbl, idx }) => `${tbl}.${idx}`)
        .toSorted(),
    ).toEqual(indexes.toSorted());
  });

  it("seeks a node's edges by endpoint instead of walking the kind", async () => {
    const { client, boot } = open();
    const [store] = await boot();
    const statements: string[] = [];
    const prototype = Object.getPrototypeOf(client.prepare("SELECT 1")) as {
      all: (...parameters: unknown[]) => unknown;
    };
    const originalAll = prototype.all;
    prototype.all = function (this: { source: string }, ...parameters) {
      statements.push(this.source);
      return originalAll.apply(this, parameters);
    };
    try {
      await store.edges.knows.findFrom({ kind: "Person", id: "a" });
    } finally {
      prototype.all = originalAll;
    }
    const read = statements.find((text) => text.includes(`"from_id" =`));
    if (read === undefined) throw new Error("findFrom sent no endpoint read");
    const planOf = () =>
      (
        client
          .prepare(`EXPLAIN QUERY PLAN ${read}`)
          .all(...Array.from(read.matchAll(/\?/g), () => "x")) as readonly {
          detail: string;
        }[]
      )
        .map(({ detail }) => detail)
        .join("\n");

    expect(planOf()).toContain("from_id=?");
    // What the declaration is for: SQLite's own guess walks the kind.
    clearStatistics(client);
    expect(planOf()).not.toContain("from_id=?");
  });

  it("gives an existing database its missing statistics at boot, once", async () => {
    const first = open();
    await first.boot();
    const declared = statisticsOf(first.client);
    clearStatistics(first.client);

    const second = open();
    expect(statisticsOf(second.client)).toEqual([]);
    await second.boot();
    expect(statisticsOf(second.client)).toEqual(declared);

    // A later boot only looks: it succeeds while another connection writes.
    const third = open();
    third.client.pragma("busy_timeout = 0");
    second.client.exec("BEGIN IMMEDIATE");
    try {
      await third.backend.catalog?.ensureIndexStatistics?.();
    } finally {
      second.client.exec("ROLLBACK");
    }
    expect(statisticsOf(third.client)).toEqual(declared);
  });

  it("materializes system indexes on a database that cannot store statistics", async () => {
    await open().boot();
    const file = path.join(directory, "graph.db");
    const writer = new Database(file);
    writer.exec("DROP TABLE sqlite_stat1");
    writer.close();
    const warn = vi.spyOn(console, "warn").mockReturnValue();
    const client = new Database(file, { readonly: true });
    try {
      const backend = createSqliteBackend(drizzle(client));
      const [store] = await createAdapterStoreWithSchema(graph, backend);
      const { results } = await store.materializeSystemIndexes();
      expect(new Set(results.map(({ status }) => status))).toEqual(
        new Set(["alreadyMaterialized"]),
      );
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
      client.close();
    }
  });

  it("warns and leaves the gap when another connection holds the write lock", async () => {
    const first = open();
    await first.boot();
    const second = open();
    second.client.pragma("busy_timeout = 0");
    clearStatistics(first.client);
    first.client.exec("BEGIN IMMEDIATE");
    const warn = vi.spyOn(console, "warn").mockReturnValue();
    try {
      await second.backend.catalog?.ensureIndexStatistics?.();
      expect(warn).toHaveBeenCalledOnce();
    } finally {
      warn.mockRestore();
      first.client.exec("ROLLBACK");
    }
    await second.backend.catalog?.ensureIndexStatistics?.();
    expect(statisticsOf(second.client)).not.toEqual([]);
  });

  it("creates a libsql backend on a server that parses no ANALYZE", async () => {
    const local = createClient({
      url: `file:${path.join(directory, "remote.db")}`,
    });
    const execute = local.execute.bind(local) as (
      ...args: readonly unknown[]
    ) => Promise<never>;
    vi.spyOn(local, "execute").mockImplementation(
      async (...args: readonly unknown[]) => {
        refuseAnalyze(args[0]);
        return execute(...args);
      },
    );
    try {
      const { backend } = await createLibsqlBackend(local);
      const [store] = await createAdapterStoreWithSchema(graph, backend);
      const alice = await store.nodes.Person.create({ name: "Alice" });
      expect(await store.nodes.Person.getById(alice.id)).toMatchObject({
        name: "Alice",
      });
    } finally {
      local.close();
    }
  });

  it("fills one relation's gap without touching another's measurements", async () => {
    const { client, boot } = open();
    const declared = statisticsOf(client);
    const measured = {
      tbl: "typegraph_edges",
      idx: "typegraph_edges_from_idx",
      stat: "7 7 7 7",
    };
    client.exec(
      `DELETE FROM sqlite_stat1
       WHERE tbl IN ('typegraph_edges', 'typegraph_nodes');
       INSERT INTO sqlite_stat1 (tbl, idx, stat)
       VALUES ('${measured.tbl}', '${measured.idx}', '${measured.stat}');`,
    );

    await boot();

    const filled = statisticsOf(client);
    expect(rowsOf(filled, "typegraph_edges")).toEqual([measured]);
    expect(rowsOf(filled, "typegraph_nodes")).toEqual(
      rowsOf(declared, "typegraph_nodes"),
    );
  });

  it("restores what ANALYZE clears for an empty relation", async () => {
    const { client, boot } = open();
    const [store] = await boot();
    await store.nodes.Person.create({ name: "Ada" });
    const declared = statisticsOf(client);

    await store.refreshStatistics();

    const refreshed = statisticsOf(client);
    expect(rowsOf(refreshed, "typegraph_edges")).toEqual(
      rowsOf(declared, "typegraph_edges"),
    );
    expect(rowsOf(refreshed, "typegraph_nodes")).not.toEqual(
      rowsOf(declared, "typegraph_nodes"),
    );
  });

  it("estimates a key from the columns fixed so far", () => {
    const { client } = open();
    const statOf = (index: string) =>
      statisticsOf(client).find(({ idx }) => idx === index)?.stat;

    expect(statOf("sqlite_autoindex_typegraph_nodes_1")).toBe(
      "1000000 1000000 100000 1",
    );
    expect(statOf("typegraph_edges_cardinality_idx")).toBe(
      "1000000 1000000 100000 100000 20 20",
    );
    // Mostly NULL, so a search for NULL narrows nothing.
    expect(statOf("typegraph_nodes_valid_idx")).toBe(
      "1000000 1000000 1000000 1000000",
    );
  });

  it("describes indexes an earlier release or the graph created", async () => {
    const { client, boot } = open();
    client.exec(
      `CREATE INDEX typegraph_edges_kind_idx ON typegraph_edges (graph_id, kind);
       CREATE INDEX typegraph_edges_deleted_idx
         ON typegraph_edges (graph_id, deleted_at);
       CREATE INDEX edge_weight ON typegraph_edges
         (graph_id, kind, json_extract(props, '$.weight'));`,
    );
    clearStatistics(client);

    await boot();

    const stats = new Map(
      statisticsOf(client).map(({ idx, stat }) => [idx, stat]),
    );
    expect(stats.get("typegraph_edges_kind_idx")).toBe(
      "1000000 1000000 100000",
    );
    expect(stats.get("typegraph_edges_deleted_idx")).toBe(
      "1000000 1000000 1000000",
    );
    expect(stats.get("edge_weight")).toBe("1000000 1000000 100000 100");
  });
});
