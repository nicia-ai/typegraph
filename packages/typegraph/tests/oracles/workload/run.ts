/** Executes a serialized program through collections and store.transaction.
 * The runtime is injected so another package build can run in its own process.
 */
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
  "recordedAt",
  "recordedFrom",
  "recordedTo",
]);

/** Every omitted field is a clock value minted by the store or database.
 * The workload supplies no timestamps and supplies every id, so ids, explicit
 * properties, versions, and error codes are never masked. Validity ends arise
 * only from generated deletion instants in this vocabulary. Undefined uses a
 * tagged JSON value so a child-process round trip cannot turn it into null.
 */
function normalize(value: unknown): unknown {
  if (value === undefined) return { $undefined: true };
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map((element) => normalize(element));
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([key]) => !MASKED_TIMESTAMP_FIELDS.has(key))
        .toSorted(([left], [right]) => left.localeCompare(right))
        .map(([key, member]) => [key, normalize(member)]),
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
    const tap =
      workload.dialect === "sqlite" ?
        sqliteTap(
          (opened.db as unknown as { $client: BetterSqlite3.Database }).$client,
        )
      : pgliteTap(
          (opened as Awaited<ReturnType<typeof createLocalPgliteBackend>>)
            .client,
        );
    const counts: number[] = [];
    let count = 0;
    const detach = tap.attach((_sql, execute) => {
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
      async function runStep(step: Step): Promise<unknown> {
        if (step.kind !== "transaction") return runAtomic(store, step);
        return store.transaction(async (transaction) => {
          const values: unknown[] = [];
          for (const nested of step.steps)
            values.push(normalize(await runAtomic(transaction, nested)));
          if (step.outcome === "rollback") throw new Error("oracle rollback");
          return values;
        });
      }
      const results: Observation["results"][number][] = [];
      for (const step of workload.steps) {
        count = 0;
        try {
          const value = await runStep(step);
          results.push({ value: normalize(value) });
        } catch (error) {
          results.push(failure(error));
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
