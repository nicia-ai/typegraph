/**
 * The edge-batch validation overlay's `lockNodes` reaches its base at most
 * once per invocation, on `lockNodes` alone (`createEdgeBatchValidationBackend`,
 * `src/store/operations/edge-batch-validation.ts`).
 *
 * - An `"edgeEndpoint"` lock of ids no earlier read cached is ONE base call, its
 *   ids deduplicated and in code-point order, and an id that call omits is
 *   cached as absent.
 * - Any other lock passes straight through, so an `"update"` planning read
 *   through the overlay applies its retry and miss forwarding once: in the
 *   caller's `lockNodeRows`, never again inside the overlay.
 *
 * Every base read is counted by a recording `deriveBackend` wrapper beneath
 * the overlay, on SQLite, PGlite, and node-postgres when `POSTGRES_URL` is set.
 *
 * REVERT CHECKS (each fails this file):
 * - the per-id endpoint loop restored (`settleAll` of `lockNodeRow` per id):
 *   the single-call case sees one `lockNodes` per uncached id;
 * - omitted ids left uncached: the absent-endpoint case locks a second time;
 * - the non-endpoint arm re-wrapping `lockNodeRows`: the `"update"` case sees
 *   four `lockNodes` (and two `getNode` on PostgreSQL) instead of two.
 */
import { PGlite } from "@electric-sql/pglite";
import { drizzle as drizzleNodePostgres } from "drizzle-orm/node-postgres";
import { drizzle } from "drizzle-orm/pglite";
import pg from "pg";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";

import {
  asNodeId,
  createStoreWithSchema,
  defineGraph,
  defineNode,
  type GraphBackend,
} from "../src";
import { deriveBackend } from "../src/backend/derive-backend";
import { createPostgresBackend } from "../src/backend/postgres";
import { createLocalSqliteBackend } from "../src/backend/sqlite/local";
import type { NodeRowLock, TransactionBackend } from "../src/backend/types";
import { createEdgeBatchValidationBackend } from "../src/store/operations/edge-batch-validation";
import { lockNodeRows } from "../src/store/operations/node-row-locks";
import { provisionPostgresTestDatabase } from "./postgres-test-database";

const Person = defineNode("Person", {
  schema: z.object({ name: z.string() }),
});

const graph = defineGraph({
  id: "edge_batch_validation_overlay",
  nodes: { Person: { type: Person } },
  edges: {},
});

const STORED_IDS = ["b", "e"] as const;

type BaseRead =
  | Readonly<{ member: "lockNodes"; ids: readonly string[]; lock: NodeRowLock }>
  | Readonly<{ member: "getNode"; id: string }>;

type BackendLeg = Readonly<{
  name: string;
  open: () => Promise<
    Readonly<{ backend: GraphBackend; close: () => Promise<void> }>
  >;
}>;

const TEST_DATABASE_URL = await provisionPostgresTestDatabase(import.meta.url);

const LEGS: readonly BackendLeg[] = [
  {
    name: "SQLite",
    open: () => {
      const { backend } = createLocalSqliteBackend();
      return Promise.resolve({ backend, close: () => backend.close() });
    },
  },
  {
    name: "PGlite",
    open: async () => {
      const client = await PGlite.create();
      return {
        backend: createPostgresBackend(drizzle(client)),
        close: () => client.close(),
      };
    },
  },
  ...(process.env["POSTGRES_URL"] === undefined ?
    []
  : [
      {
        name: "node-postgres",
        open: () => {
          const pool = new pg.Pool({
            connectionString: TEST_DATABASE_URL,
            max: 2,
          });
          return Promise.resolve({
            backend: createPostgresBackend(drizzleNodePostgres(pool)),
            close: () => pool.end(),
          });
        },
      },
    ]),
];

const closers: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

async function seededBackend(leg: BackendLeg): Promise<GraphBackend> {
  const { backend, close } = await leg.open();
  closers.push(close);
  const [store] = await createStoreWithSchema(graph, backend);
  // A server database outlives one case, so the rows are seeded once.
  for (const id of STORED_IDS) {
    const stored = await store.nodes.Person.getById(
      asNodeId<typeof Person>(id),
    );
    if (stored === undefined) {
      await store.nodes.Person.create({ name: id }, { id });
    }
  }
  return backend;
}

/** Runs `fn` in a transaction, over the overlay of a recording base. */
async function throughOverlay<T>(
  backend: GraphBackend,
  fn: (
    overlay: ReturnType<typeof createEdgeBatchValidationBackend>,
    reads: readonly BaseRead[],
  ) => Promise<T>,
): Promise<T> {
  return backend.transaction(async (transaction: TransactionBackend) => {
    const reads: BaseRead[] = [];
    const recording = deriveBackend(transaction, {
      lockNodes: (
        graphId: string,
        kind: string,
        ids: readonly string[],
        lock: NodeRowLock,
      ) => {
        reads.push({ member: "lockNodes", ids: [...ids], lock });
        return transaction.lockNodes(graphId, kind, ids, lock);
      },
      getNode: (graphId: string, kind: string, id: string) => {
        reads.push({ member: "getNode", id });
        return transaction.getNode(graphId, kind, id);
      },
    });
    return fn(createEdgeBatchValidationBackend(recording), reads);
  });
}

function countOf(reads: readonly BaseRead[], member: BaseRead["member"]) {
  return reads.filter((read) => read.member === member).length;
}

describe("the edge-batch validation overlay's lockNodes", () => {
  for (const leg of LEGS) {
    describe(`on ${leg.name}`, () => {
      it("locks every uncached endpoint id of one kind in one base call, in code-point order", async () => {
        const backend = await seededBackend(leg);
        const { rows, reads } = await throughOverlay(
          backend,
          async (validation, reads) => {
            // The batch's set-oriented priming read found "d" absent: no lock
            // is owed for it.
            validation.seedEndpointRow(graph.id, "Person", "d", undefined);
            const locked = await validation.backend.lockNodes(
              graph.id,
              "Person",
              ["e", "b", "d", "e"],
              "edgeEndpoint",
            );
            return { rows: locked, reads: [...reads] };
          },
        );
        console.log(`[${leg.name}] endpoint base reads`, reads);
        expect(reads).toEqual([
          { member: "lockNodes", ids: ["b", "e"], lock: "edgeEndpoint" },
        ]);
        expect(rows.map((row) => row.id)).toEqual(["e", "b", "e"]);
      });

      it("caches an endpoint id the lock omits as absent, and locks it no more", async () => {
        const backend = await seededBackend(leg);
        const { first, second, reads } = await throughOverlay(
          backend,
          async (validation, reads) => {
            const lockMissing = () =>
              validation.backend.lockNodes(
                graph.id,
                "Person",
                ["missing"],
                "edgeEndpoint",
              );
            const firstRows = await lockMissing();
            const secondRows = await lockMissing();
            return { first: firstRows, second: secondRows, reads: [...reads] };
          },
        );
        console.log(`[${leg.name}] absent-endpoint base reads`, reads);
        expect(first).toEqual([]);
        expect(second).toEqual([]);
        expect(reads).toEqual([
          { member: "lockNodes", ids: ["missing"], lock: "edgeEndpoint" },
        ]);
      });

      it("passes an update lock straight through, so the caller's retry runs once", async () => {
        const backend = await seededBackend(leg);
        const { rows, reads } = await throughOverlay(
          backend,
          async (validation, reads) => {
            const locked = await lockNodeRows(
              validation.backend,
              graph.id,
              "Person",
              ["a", "b", "c"],
              "update",
            );
            return { rows: locked, reads: [...reads] };
          },
        );
        console.log(`[${leg.name}] update base reads`, reads);
        expect(rows.map((row) => row.id)).toEqual(["b"]);
        expect(countOf(reads, "lockNodes")).toBe(2);
        expect(countOf(reads, "getNode")).toBeLessThanOrEqual(1);
        expect(reads[0]).toEqual({
          member: "lockNodes",
          ids: ["a", "b", "c"],
          lock: "update",
        });
      });
    });
  }
});
