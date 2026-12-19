/** Executes a serialized program through collections and store.transaction.
 * The runtime is injected so another package build can run in its own process.
 */
import type { PGlite } from "@electric-sql/pglite";
import type BetterSqlite3 from "better-sqlite3";

import type * as Core from "../../../src";
import type { createLocalPgliteBackend } from "../../../src/backend/postgres/pglite";
import type { createLocalSqliteBackend } from "../../../src/backend/sqlite/local";
import type { RecordedInstant } from "../../../src/core/temporal";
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

// Consecutive writes can tie within one millisecond in just one run.
// Compare non-strict order within each record. Keeping missing fields
// distinct also compares the presence of deletedAt and validTo separately.
function normalizeClock(
  meta: Record<string, unknown>,
  key: string,
  value: unknown,
): unknown {
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value)))
    return normalize(value);
  const start = key === "validTo" ? meta["validFrom"] : meta["createdAt"];
  switch (key) {
    case "updatedAt":
    case "deletedAt":
    case "validTo": {
      return (
          typeof start === "string" && Date.parse(value) >= Date.parse(start)
        ) ?
          "<at-or-after-start>"
        : "<before-or-missing-start>";
    }
    case "createdAt":
    case "validFrom": {
      return "<start>";
    }
    default: {
      return value;
    }
  }
}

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
          metadata ?
            normalizeClock(value as Record<string, unknown>, key, member)
          : normalize(member, key === "meta"),
        ]),
    );
  }
  return value;
}

function failure(error: unknown) {
  if (error instanceof Error) {
    const code =
      "code" in error && typeof error.code === "string" ?
        error.code
      : undefined;
    return {
      error: {
        name: error.name,
        message: error.message,
        ...("details" in error ? { details: error.details } : {}),
        ...(code === undefined ? {} : { code }),
      },
    };
  }
  return { error: { name: typeof error } };
}

function sorted(values: readonly unknown[]): readonly unknown[] {
  return values.toSorted((left, right) =>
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

async function openStore(runtime: Runtime, workload: Workload) {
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
    return { store, opened };
  } catch (error) {
    await opened.backend.close();
    throw error;
  }
}

type WorkloadStore = Awaited<ReturnType<typeof openStore>>["store"];

function workloadKinds(store: WorkloadStore) {
  return {
    nodes: Object.keys(store.graph.nodes) as (keyof WorkloadStore["nodes"])[],
    edges: Object.keys(store.graph.edges) as (keyof WorkloadStore["edges"])[],
  };
}

/** Public rows at a live cut. The history oracle keeps clock fields exact: both
 * sides read the same store, so a changed timestamp is a real difference.
 */
export async function readLiveWorkloadState(
  store: WorkloadStore,
  asOf?: string,
): Promise<Observation["state"]> {
  const options =
    asOf === undefined ?
      { temporalMode: "includeTombstones" as const }
    : { temporalMode: "asOf" as const, asOf };
  const kinds = workloadKinds(store);
  const nodes: unknown[] = [];
  const edges: unknown[] = [];
  for (const kind of kinds.nodes)
    nodes.push(...(await store.nodes[kind].find(undefined, options)));
  for (const kind of kinds.edges)
    edges.push(...(await store.edges[kind].find(undefined, options)));
  return { nodes: sorted(nodes), edges: sorted(edges) };
}

/** Reconstruct every declared kind from public recorded collection scans. */
export async function readRecordedWorkloadState(
  store: WorkloadStore,
  instant: RecordedInstant,
  asOf?: string,
): Promise<Observation["state"]> {
  const view =
    asOf === undefined ?
      store.view({ mode: "includeTombstones" }).asOfRecorded(instant)
    : store.asOf(asOf).asOfRecorded(instant);
  const kinds = workloadKinds(store);
  const nodes: unknown[] = [];
  const edges: unknown[] = [];
  for (const kind of kinds.nodes)
    nodes.push(...completePage(await view.nodes[kind].scan()));
  for (const kind of kinds.edges)
    edges.push(...completePage(await view.edges[kind].scan()));
  return { nodes: sorted(nodes), edges: sorted(edges) };
}

function completePage(
  page: Readonly<{ data: readonly unknown[]; nextCursor?: unknown }>,
): readonly unknown[] {
  if (page.nextCursor !== undefined)
    throw new Error("Workload snapshot exceeded one recorded scan page");
  return page.data;
}

/** Observe each completed top-level step, including refusals, before closing. */
export async function runWorkload(
  runtime: Runtime,
  workload: Workload,
  observe?: (store: WorkloadStore, stepIndex: number) => Promise<void>,
): Promise<Observation> {
  const { store, opened } = await openStore(runtime, workload);
  try {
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
            const patch = {
              label: step.label,
              ...(step.key === undefined ? {} : { key: step.key }),
            };
            return step.expectedLabel === undefined ?
                surface.nodes[step.node].update(step.id as never, patch)
              : surface.nodes[step.node].compareAndSet(step.id as never, {
                  expected: { label: step.expectedLabel },
                  patch,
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
              const value =
                nested.kind === "outer" ? await runAtomic(store, nested.step)
                : nested.kind === "outerTransaction" ?
                  await store.transaction((inner) =>
                    runAtomic(inner, nested.step),
                  )
                : await runAtomic(transaction, nested);
              nestedResults.push({ value });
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
          results.push({ value, nested });
        } catch (error) {
          results.push({ ...failure(error), nested });
        }
        counts.push(count);
        await observe?.(store, results.length - 1);
      }
      const nodes = [
        ...(await store.nodes.User.find(undefined, {
          temporalMode: "includeTombstones",
        })),
        ...(await store.nodes.Article.find(undefined, {
          temporalMode: "includeTombstones",
        })),
      ];
      const edges = [
        ...(await store.edges.authored.find(undefined, {
          temporalMode: "includeTombstones",
        })),
        ...(await store.edges.related.find(undefined, {
          temporalMode: "includeTombstones",
        })),
      ];
      const observation = {
        results,
        state: { nodes, edges },
        statements: counts,
      };
      const normalized = normalize(observation) as Observation;
      return {
        ...normalized,
        state: {
          nodes: sorted(normalized.state.nodes),
          edges: sorted(normalized.state.edges),
        },
      };
    } finally {
      detach();
    }
  } finally {
    await opened.backend.close();
  }
}
