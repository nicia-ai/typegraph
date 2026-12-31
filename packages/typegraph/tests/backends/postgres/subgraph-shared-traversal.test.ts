/**
 * Subgraph statement on Postgres: the walk, the nodes and the edges are one
 * statement.
 *
 * Pinned here:
 * 1. Statement shape — one `subgraph()` sends exactly one statement, so the
 *    walk runs once and its nodes and edges come from one snapshot.
 * 2. Plan mode — that statement binds only scalars whose plan does not depend
 *    on their values, so it stays on the named prepared path.
 * 3. User-supplied ids containing quotes, backslashes, commas, and braces are
 *    read back unchanged.
 *
 * Skipped automatically when `POSTGRES_URL` is unset.
 */
import { randomUUID } from "node:crypto";

import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";

import {
  createStoreWithSchema,
  defineEdge,
  defineGraph,
  defineNode,
} from "../../../src";
import { generatePostgresMigrationSQL } from "../../../src/backend/drizzle/ddl";
import { createPostgresBackend } from "../../../src/backend/postgres";
import { indexSubgraph } from "../../../src/store-entry";
import { provisionPostgresTestDatabase } from "../../postgres-test-database";

const TEST_DATABASE_URL = await provisionPostgresTestDatabase(import.meta.url);

let pool: Pool | undefined;
let isPostgresAvailable = false;

function requirePostgres(ctx: { skip: () => void }): Pool {
  if (!isPostgresAvailable || pool === undefined) {
    ctx.skip();
    throw new Error("unreachable");
  }
  return pool;
}

beforeAll(async () => {
  if (!process.env["POSTGRES_URL"]) return;
  const candidate = new Pool({
    connectionString: TEST_DATABASE_URL,
    connectionTimeoutMillis: 5000,
  });
  try {
    await candidate.query("SELECT 1");
    await candidate.query(generatePostgresMigrationSQL());
    pool = candidate;
    isPostgresAvailable = true;
  } catch {
    await candidate.end().catch(() => {
      // Unreachable Postgres degrades to "skip".
    });
  }
});

afterAll(async () => {
  if (pool !== undefined) await pool.end();
});

const Document = defineNode("Doc", {
  schema: z.object({ title: z.string() }),
});
const references = defineEdge("references", { schema: z.object({}) });

function buildGraph(graphId: string) {
  return defineGraph({
    id: graphId,
    nodes: { Doc: { type: Document } },
    edges: {
      references: { type: references, from: [Document], to: [Document] },
    },
  });
}

describe("subgraph shared traversal (Postgres)", () => {
  it("sends one named statement for the walk, its nodes and its edges", async (ctx) => {
    requirePostgres(ctx);
    const spyPool = new Pool({
      connectionString: TEST_DATABASE_URL,
      connectionTimeoutMillis: 5000,
    });
    try {
      const submitted: { name: string | undefined; text: string }[] = [];
      const originalQuery = spyPool.query.bind(spyPool);
      (spyPool as { query: unknown }).query = (
        config: unknown,
        ...rest: unknown[]
      ) => {
        if (typeof config === "string") {
          submitted.push({ name: undefined, text: config });
        } else if (
          typeof config === "object" &&
          config !== null &&
          "text" in config
        ) {
          const typed = config as { name?: string; text: string };
          submitted.push({ name: typed.name, text: typed.text });
        }
        return (originalQuery as (...args: unknown[]) => unknown)(
          config,
          ...rest,
        );
      };

      const backend = createPostgresBackend(drizzle(spyPool));
      const [store] = await createStoreWithSchema(
        buildGraph(`subgraph_plan_${randomUUID().slice(0, 8)}`),
        backend,
      );
      const root = await store.nodes.Doc.create({ title: "root" });
      const child = await store.nodes.Doc.create({ title: "child" });
      await store.edges.references.create(root, child, {});

      submitted.length = 0;
      const result = await store.subgraph(root, {
        edges: ["references"],
        maxDepth: 2,
      });
      expect(result.nodes).toHaveLength(2);

      expect(submitted).toHaveLength(1);
      expect(submitted[0]?.text).toContain("WITH RECURSIVE");
      expect(submitted[0]?.name).toBeDefined();
    } finally {
      await spyPool.end();
    }
  });

  it("reads back nodes and edges whose ids hold quoting characters", async (ctx) => {
    const activePool = requirePostgres(ctx);
    const backend = createPostgresBackend(drizzle(activePool));
    const [store] = await createStoreWithSchema(
      buildGraph(`subgraph_ids_${randomUUID().slice(0, 8)}`),
      backend,
    );

    const hostileIds = [
      'quote-"-id',
      String.raw`backslash-\-id`,
      "comma-,-id",
      "brace-{}-id",
      String.raw`mixed-\"{,}\\-id`,
    ] as const;

    const root = await store.nodes.Doc.create(
      { title: "root" },
      { id: "hostile-root" },
    );
    for (const id of hostileIds) {
      const node = await store.nodes.Doc.create({ title: id }, { id });
      await store.edges.references.create(root, node, {});
    }

    const result = await store.subgraph(root, {
      edges: ["references"],
      maxDepth: 2,
    });

    const { node, outgoing } = indexSubgraph(result);

    expect(result.nodes.length).toBe(hostileIds.length + 1);
    for (const id of hostileIds) {
      expect(
        (node({ kind: "Doc", id }) as { title?: string } | undefined)?.title,
      ).toBe(id);
    }
    expect(outgoing(root, "references")).toHaveLength(hostileIds.length);
  });
});
