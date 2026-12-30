/**
 * Per-call custom-plan opt-out on the postgres-js driver.
 *
 * Statements marked `markForceCustomPlan` (the recorded-anchor lookup,
 * whose result columns can change under a prepared statement) must be
 * parsed on every call. On node-postgres they execute unnamed; postgres-js
 * prepares internally by default, so its adapter must pass
 * `{ prepare: false }` per call — verified here through a spy on
 * `sql.unsafe`. An unmarked statement (the subgraph walk: scalar
 * parameters, stable plan) must keep the prepared default.
 *
 * Skipped automatically when `POSTGRES_URL` is unset.
 */
import { randomUUID } from "node:crypto";

import { drizzle } from "drizzle-orm/postgres-js";
import postgres, { type Sql } from "postgres";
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
import { provisionPostgresTestDatabase } from "../../postgres-test-database";

const TEST_DATABASE_URL = await provisionPostgresTestDatabase(import.meta.url);

let bootstrap: Sql | undefined;
let isPostgresAvailable = false;

beforeAll(async () => {
  if (!process.env["POSTGRES_URL"]) return;
  const candidate = postgres(TEST_DATABASE_URL, {
    max: 1,
    connect_timeout: 5,
    onnotice: () => {
      // Silence IF NOT EXISTS notices.
    },
  });
  try {
    await candidate.unsafe("SELECT 1");
    await candidate.unsafe(generatePostgresMigrationSQL());
    bootstrap = candidate;
    isPostgresAvailable = true;
  } catch {
    await candidate.end().catch(() => {
      // Unreachable Postgres degrades to "skip".
    });
  }
});

afterAll(async () => {
  if (bootstrap !== undefined) await bootstrap.end();
});

const Document = defineNode("Doc", {
  schema: z.object({ title: z.string() }),
});
const references = defineEdge("references", { schema: z.object({}) });

describe("postgres-js custom-plan opt-out", () => {
  it("passes prepare:false for a marked statement only", async (ctx) => {
    if (!isPostgresAvailable) {
      ctx.skip();
      return;
    }
    const sql = postgres(TEST_DATABASE_URL, {
      max: 2,
      onnotice: () => {
        // Silence IF NOT EXISTS notices.
      },
    });
    try {
      const calls: {
        text: string;
        prepare: boolean | undefined;
      }[] = [];
      const originalUnsafe = sql.unsafe.bind(sql);
      (sql as { unsafe: unknown }).unsafe = (
        text: string,
        params?: readonly unknown[],
        options?: Readonly<{ prepare?: boolean }>,
      ) => {
        calls.push({ text, prepare: options?.prepare });
        return (
          originalUnsafe as (
            t: string,
            p?: readonly unknown[],
            o?: Readonly<{ prepare?: boolean }>,
          ) => unknown
        )(text, params, options);
      };

      const backend = createPostgresBackend(drizzle(sql));
      const graph = defineGraph({
        id: `pjs_plan_${randomUUID().slice(0, 8)}`,
        nodes: { Doc: { type: Document } },
        edges: {
          references: { type: references, from: [Document], to: [Document] },
        },
      });
      const [store] = await createStoreWithSchema(graph, backend, {
        history: true,
      });
      const root = await store.nodes.Doc.create({ title: "root" });
      const child = await store.nodes.Doc.create({ title: "child" });
      await store.edges.references.create(root, child, {});

      calls.length = 0;
      const result = await store.subgraph(root, {
        edges: ["references"],
        maxDepth: 2,
      });
      expect(result.nodes.length).toBe(2);

      expect(calls).toHaveLength(1);
      expect(calls[0]?.text).toContain("WITH RECURSIVE");
      expect(calls[0]?.prepare).toBeUndefined();

      calls.length = 0;
      const anchor = await store.resolveRecordedInstant(
        new Date().toISOString(),
      );
      expect(anchor).toBeDefined();
      expect(calls).toHaveLength(1);
      expect(calls[0]?.text).toContain("anchor_revision");
      expect(calls[0]?.prepare).toBe(false);
    } finally {
      await sql.end();
    }
  });
});
