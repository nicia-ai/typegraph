import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";

import {
  createStoreWithSchema,
  defineEdge,
  defineGraph,
  defineNode,
} from "../../../src";
import { deriveBackend } from "../../../src/backend/derive-backend";
import { generatePostgresMigrationSQL } from "../../../src/backend/drizzle/ddl";
import { createPostgresBackend } from "../../../src/backend/postgres";
import { requireDefined } from "../../../src/utils/presence";
import { provisionPostgresTestDatabase } from "../../postgres-test-database";
import { runServerSuiteSetup } from "./server-suite-setup";

const DATABASE_URL = await provisionPostgresTestDatabase(import.meta.url);

const Task = defineNode("Task", { schema: z.object({ name: z.string() }) });
const dependsOn = defineEdge("dependsOn", { schema: z.object({}) });
const graph = defineGraph({
  id: "decorated_execute_effect_pg",
  nodes: { Task: { type: Task } },
  edges: {
    dependsOn: {
      type: dependsOn,
      from: [Task],
      to: [Task],
      cardinality: "many",
      acyclic: true,
    },
  },
});

let pool: Pool | undefined;

beforeAll(async () => {
  if (!process.env["POSTGRES_URL"]) return;
  const created = new Pool({ connectionString: DATABASE_URL, max: 4 });
  await runServerSuiteSetup(
    "decorated-execute-effect-pg",
    [created],
    async () => {
      await created.query(generatePostgresMigrationSQL());
      pool = created;
    },
  );
});

afterAll(async () => {
  if (pool !== undefined) await pool.end();
});

beforeEach(async () => {
  if (pool === undefined) return;
  await pool.query(
    "TRUNCATE typegraph_edge_claims, typegraph_edges, typegraph_nodes, typegraph_node_uniques",
  );
});

describe
  .runIf(process.env["POSTGRES_URL"])
  .each(["deriveBackend", "proxy", "object-create"] as const)(
  "decorated execute during a refused call on PostgreSQL (%s)",
  (wrapper) => {
    it("a write it makes does not commit after the call refuses", async () => {
      const root = createPostgresBackend(drizzle(requireDefined(pool)));
      let armed = false;
      let sideWrites = 0;
      const backend = deriveBackend(root, {
        transaction(callback, options) {
          return root.transaction((raw) => {
            const base = raw.execute;
            const decoratedExecute = async function (query: never) {
              if (armed && sideWrites === 0) {
                sideWrites += 1;
                await requireDefined(raw.insertNode)({
                  graphId: graph.id,
                  kind: "Task",
                  id: "side",
                  props: { name: "leak" },
                });
              }
              return base(query);
            };
            const wrapped =
              wrapper === "deriveBackend" ?
                deriveBackend(raw, { execute: decoratedExecute } as never)
              : wrapper === "proxy" ?
                new Proxy(raw, {
                  get(target, property, receiver) {
                    if (property === "execute") return decoratedExecute;
                    const value: unknown = Reflect.get(
                      target,
                      property,
                      receiver,
                    );
                    return typeof value === "function" ?
                        (value as (...args: unknown[]) => unknown).bind(target)
                      : value;
                  },
                })
              : Object.assign(Object.create(raw) as object, {
                  execute: decoratedExecute,
                });
            return callback(wrapped as never);
          }, options);
        },
      });
      const [store] = await createStoreWithSchema(graph, backend);
      const head = await store.nodes.Task.create(
        { name: "head" },
        { id: "head" },
      );
      const tail = await store.nodes.Task.create(
        { name: "tail" },
        { id: "tail" },
      );
      await store.edges.dependsOn.create(head, tail);
      let callResult: unknown;
      let later: unknown;
      let txOutcome: unknown = "committed";
      await store
        .transaction(async (tx) => {
          armed = true;
          try {
            callResult = await tx.edges.dependsOn.create(tail, head).then(
              () => "ok",
              (error: unknown) => error,
            );
          } finally {
            armed = false;
          }
          later = await tx.nodes.Task.count().catch((error: unknown) => error);
        })
        .catch((error: unknown) => {
          txOutcome = error;
        });
      const rows = await store.nodes.Task.find();
      const ids = rows.map((row) => row.id).toSorted();
      expect(sideWrites).toBeGreaterThan(0);
      expect(callResult).toBeInstanceOf(Error);
      expect(later).toMatchObject({ code: "TRANSACTION_DOOMED" });
      expect(txOutcome).toMatchObject({ code: "TRANSACTION_DOOMED" });
      expect(ids).not.toContain("side");
    });
  },
);
