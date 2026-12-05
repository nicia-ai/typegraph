/**
 * Search hydration on one node-postgres client, on a real PostgreSQL server.
 *
 * Without a reachable `getNodes`, hydration issues its point reads
 * concurrently (`getNodeRowsByIds`' fallback). A single-client session shares
 * one connection for every statement, and node-postgres deprecates (pg@9
 * removes) calling `client.query()` while another query is in flight. On a
 * bare `pg` client, `createPostgresBackend` wraps execution in
 * `createSerialExecutionAdapter` so concurrent backend calls serialize on the
 * wire. This suite runs the search on a Store over ONE `pg` client (never a
 * pool) with the batch point read projected away, and requires both:
 *
 * 1. `backendInFlight.peak > 1` on `getNode` (hydration overlaps its point
 *    reads at the backend boundary), and
 * 2. `driverInFlight.peak === 1` on `client.query()` (the serial execution
 *    adapter keeps the wire strictly serialized, pg@9-safe),
 *
 * alongside correct hits and no overlapping-query warning.
 *
 * `store.search` always reads through the Store's root backend (the
 * transaction context exposes no `search`), so a single client is the only
 * way to put hydration on one session today.
 *
 * Skipped automatically when `POSTGRES_URL` is unset.
 */
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool, type PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";

import { createStoreWithSchema, defineGraph, defineNode } from "../../../src";
import {
  deriveBackend,
  projectBackendWithout,
} from "../../../src/backend/derive-backend";
import { generatePostgresMigrationSQL } from "../../../src/backend/drizzle/ddl";
import { createPostgresBackend } from "../../../src/backend/postgres";
import { searchable } from "../../../src/core/searchable";
import { provisionPostgresTestDatabase } from "../../postgres-test-database";
import { runServerSuiteSetup } from "./server-suite-setup";

const TEST_DATABASE_URL = await provisionPostgresTestDatabase(import.meta.url);

const OVERLAP_WARNING = "already executing a query";
const SEARCH_TERM = "hydration";
const TITLES = [1, 2, 3, 4, 5].map((index) => `${SEARCH_TERM} ${index}`);

const Document = defineNode("Document", {
  schema: z.object({ title: searchable({ language: "english" }) }),
});

const graph = defineGraph({
  id: "search-hydration-transaction",
  nodes: { Document: { type: Document } },
  edges: {},
});

/** The most `client.query()` calls in flight on the wire at once. */
const driverInFlight = { current: 0, peak: 0 };

function trackDriverOverlap(client: PoolClient): void {
  const original = client.query.bind(client) as (...args: unknown[]) => unknown;
  (client as { query: unknown }).query = (...args: unknown[]) => {
    driverInFlight.current += 1;
    driverInFlight.peak = Math.max(driverInFlight.peak, driverInFlight.current);
    const settled = (): void => {
      driverInFlight.current -= 1;
    };
    const result = original(...args);
    if (result instanceof Promise) void result.then(settled, settled);
    else settled();
    return result;
  };
}

let client: PoolClient | undefined;

function requireClient(): PoolClient {
  if (client === undefined) {
    throw new Error(
      "search-hydration-transaction: the PostgreSQL client is unavailable after setup reported success.",
    );
  }
  return client;
}

let pool: Pool | undefined;

beforeAll(async () => {
  if (!process.env["POSTGRES_URL"]) return;
  const created = new Pool({
    connectionString: TEST_DATABASE_URL,
    connectionTimeoutMillis: 5000,
    max: 1,
  });
  await runServerSuiteSetup(
    "search-hydration-transaction",
    [created],
    async () => {
      await created.query(generatePostgresMigrationSQL());
      const checkedOut = await created.connect();
      trackDriverOverlap(checkedOut);
      client = checkedOut;
      pool = created;
    },
  );
});

afterAll(async () => {
  client?.release();
  await pool?.end();
});

describe.runIf(process.env["POSTGRES_URL"])(
  "search hydration on one node-postgres client",
  () => {
    it("overlaps point reads at the backend boundary while serializing them on the wire", async () => {
      const backend = createPostgresBackend(drizzle(requireClient()));
      const portless = projectBackendWithout(backend, ["getNodes"]);
      expect("getNodes" in portless).toBe(false);

      const backendInFlight = { current: 0, peak: 0 };
      const tracked = deriveBackend(portless, {
        getNode: async (graphId, kind, id) => {
          backendInFlight.current += 1;
          backendInFlight.peak = Math.max(
            backendInFlight.peak,
            backendInFlight.current,
          );
          try {
            return await portless.getNode(graphId, kind, id);
          } finally {
            backendInFlight.current -= 1;
          }
        },
      });

      const [store] = await createStoreWithSchema(graph, tracked);
      for (const title of TITLES) await store.nodes.Document.create({ title });

      backendInFlight.peak = 0;
      driverInFlight.peak = 0;
      const warnings: string[] = [];
      const onWarning = (warning: Error): void => {
        warnings.push(warning.message);
      };
      process.on("warning", onWarning);
      try {
        const hits = await store.search.fulltext("Document", {
          query: SEARCH_TERM,
          limit: 10,
        });
        await new Promise((resolve) => setImmediate(resolve));

        expect(hits.map((hit) => hit.node.title).toSorted()).toEqual(TITLES);
        expect(backendInFlight.peak).toBeGreaterThan(1);
        expect(driverInFlight.peak).toBe(1);
        expect(
          warnings.filter((message) => message.includes(OVERLAP_WARNING)),
        ).toEqual([]);
      } finally {
        process.off("warning", onWarning);
      }
    });
  },
);
