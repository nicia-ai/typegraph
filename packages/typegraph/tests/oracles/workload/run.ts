/** Executes a serialized program through collections and store.transaction.
 * The runtime is injected so another package build can run in its own process.
 */
import type { PGlite } from "@electric-sql/pglite";
import type BetterSqlite3 from "better-sqlite3";

import type * as Core from "../../../src";
import type { createLocalPgliteBackend } from "../../../src/backend/postgres/pglite";
import type { createLocalSqliteBackend } from "../../../src/backend/sqlite/local";
import { pgliteTap, sqliteTap } from "../../formal/session-taps";
import type { AtomicStep, Observation, Step, Workload } from "./commands";

export type Runtime = Readonly<{
  core: Pick<
    typeof Core,
    "defineNode" | "defineEdge" | "defineGraph" | "createStoreWithSchema"
  >;
  sqlite: typeof createLocalSqliteBackend;
  pglite: typeof createLocalPgliteBackend;
}>;

const MASKED_TIMESTAMP_FIELDS = new Set([
  "createdAt",
  "updatedAt",
  "deletedAt",
  "validFrom",
  "validTo",
]);

/** Only the store supplies meta.createdAt, updatedAt, deletedAt and the
 * default validity bounds. Keep their presence (especially tombstones), type
 * and missing values. User fields and explicit ids are never masked.
 */
function normalize(value: unknown, metadata = false): unknown {
  if (value === undefined) return { $undefined: true };
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map((element) => normalize(element));
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.entries(value)
        .toSorted(([left], [right]) => left.localeCompare(right))
        .map(([key, member]) => [
          key,
          (
            metadata &&
            MASKED_TIMESTAMP_FIELDS.has(key) &&
            typeof member === "string" &&
            Number.isFinite(Date.parse(member))
          ) ?
            "<clock>"
          : normalize(member, key === "meta"),
        ]),
    );
  }
  return value;
}

function failure(
  error: unknown,
): Readonly<{ error: Readonly<{ name: string; code?: string }> }> {
  if (error instanceof Error) {
    const code =
      "code" in error && typeof error.code === "string" ?
        error.code
      : undefined;
    return {
      error: { name: error.name, ...(code === undefined ? {} : { code }) },
    };
  }
  return { error: { name: typeof error } };
}

function sorted(values: readonly unknown[]): readonly unknown[] {
  return values
    .map((value) => normalize(value))
    .toSorted((left, right) =>
      JSON.stringify(left).localeCompare(JSON.stringify(right)),
    );
}

// The session tap observes transaction handles only. Fused writes also run
// directly on the client, so count both routes on this workload's own client.
function countPglite(client: PGlite, increment: () => void): () => void {
  const query = client.query.bind(client);
  const exec = client.exec.bind(client);
  client.query = ((...args: Parameters<typeof query>) => {
    increment();
    return query(...args);
  }) as typeof client.query;
  client.exec = (...args: Parameters<typeof exec>) => {
    increment();
    return exec(...args);
  };
  const detach = pgliteTap(client).attach((_sql, execute) => {
    increment();
    return execute();
  });
  return () => {
    detach();
    client.query = query;
    client.exec = exec;
  };
}

export async function runWorkload(
  runtime: Runtime,
  workload: Workload,
): Promise<Observation> {
  const { z } = await import("zod");
  const { defineNode, defineEdge, defineGraph, createStoreWithSchema } =
    runtime.core;
  const props = z.object({ key: z.string(), label: z.string() });
  const User = defineNode("User", { schema: props });
  const Article = defineNode("Article", { schema: props });
  const authored = defineEdge("authored", {
    schema: z.object({ label: z.string() }),
  });
  const related = defineEdge("related", {
    schema: z.object({ label: z.string() }),
  });
  const unique = [
    { name: "oracle_key", fields: ["key"], scope: "kind", collation: "binary" },
  ] as const;
  const graph = defineGraph({
    id: "public_api_oracle",
    nodes: { User: { type: User, unique }, Article: { type: Article, unique } },
    edges: {
      authored: { type: authored, from: [User], to: [Article] },
      related: { type: related, from: [Article], to: [Article] },
    },
  });
  const opened =
    workload.dialect === "sqlite" ?
      runtime.sqlite()
    : await runtime.pglite({ vector: false });
  try {
    const [store] = await createStoreWithSchema(graph, opened.backend, {
      history: workload.history,
    });
    const counts: number[] = [];
    let count = 0;
    const detach =
      "client" in opened ?
        countPglite(opened.client, () => {
          count += 1;
        })
      : sqliteTap(
          (opened.db as unknown as { $client: BetterSqlite3.Database }).$client,
        ).attach((_sql, execute) => {
          count += 1;
          return execute();
        });
    try {
      type Surface = Pick<typeof store, "nodes" | "edges">;
      async function runAtomic(
        surface: Surface,
        step: AtomicStep,
      ): Promise<unknown> {
        switch (step.kind) {
          case "createNode": {
            return surface.nodes[step.node].create(
              { key: step.key, label: step.label },
              { id: step.id },
            );
          }
          case "updateNode": {
            return surface.nodes[step.node].update(step.id as never, {
              label: step.label,
            });
          }
          case "deleteNode": {
            return surface.nodes[step.node].delete(step.id as never);
          }
          case "createEdge": {
            const fromKind = step.edge === "authored" ? "User" : "Article";
            return surface.edges[step.edge].create(
              { kind: fromKind, id: step.from as never },
              { kind: "Article", id: step.to as never },
              { label: step.label },
              { id: step.id },
            );
          }
          case "updateEdge": {
            return surface.edges[step.edge].update(step.id as never, {
              label: step.label,
            });
          }
          case "deleteEdge": {
            return surface.edges[step.edge].delete(step.id as never);
          }
        }
      }
      async function runStep(
        step: Step,
        nestedResults: Observation["results"][number][],
      ): Promise<unknown> {
        if (step.kind !== "transaction") return runAtomic(store, step);
        return store.transaction(async (transaction) => {
          const values: unknown[] = [];
          for (const nested of step.steps) {
            try {
              const value = await runAtomic(transaction, nested);
              nestedResults.push({ value: normalize(value) });
              values.push(value);
            } catch (error) {
              nestedResults.push(failure(error));
              throw error;
            }
          }
          if (step.outcome === "rollback") throw new Error("oracle rollback");
          return values;
        });
      }
      const results: Observation["results"][number][] = [];
      for (const step of workload.steps) {
        const nested: Observation["results"][number][] = [];
        count = 0;
        try {
          const value = await runStep(step, nested);
          results.push({ value: normalize(value), nested });
        } catch (error) {
          results.push({ ...failure(error), nested });
        }
        counts.push(count);
      }
      const nodes = sorted([
        ...(await store.nodes.User.find(undefined, {
          temporalMode: "includeTombstones",
        })),
        ...(await store.nodes.Article.find(undefined, {
          temporalMode: "includeTombstones",
        })),
      ]);
      const edges = sorted([
        ...(await store.edges.authored.find(undefined, {
          temporalMode: "includeTombstones",
        })),
        ...(await store.edges.related.find(undefined, {
          temporalMode: "includeTombstones",
        })),
      ]);
      return { results, state: { nodes, edges }, statements: counts };
    } finally {
      detach();
    }
  } finally {
    await opened.backend.close();
  }
}
