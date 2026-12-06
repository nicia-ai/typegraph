/** Root edge entries use the Store backend's operation for their statements. */
import { readFile } from "node:fs/promises";

import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  createStoreWithSchema,
  defineEdge,
  defineGraph,
  defineNode,
  type GraphBackend,
} from "../src";
import { deriveBackend } from "../src/backend/derive-backend";
import { createLocalPgliteBackend } from "../src/backend/postgres/pglite";
import { createLocalSqliteBackend } from "../src/backend/sqlite/local";
import { rowPropsToObject } from "../src/backend/types";

const Item = defineNode("Item", { schema: z.object({ name: z.string() }) });
const linked = defineEdge("linked", {
  schema: z.object({ label: z.string() }),
});
const graph = defineGraph({
  id: "edge_operation_root_arms",
  nodes: { Item: { type: Item } },
  edges: { linked: { type: linked, from: [Item], to: [Item] } },
});

const EDGE_ROOT_ARMS = [
  "executeEdgeCreateInternal",
  "executeEdgeUpsertUpdateWithOutcome",
  "executeEdgeHardDelete",
] as const;

const RESOURCE_ROOTS = [
  ["withImportStreamLease", "acquireSerializedStreamLease("],
  ["importGraphData", "createClaimsVerdictThunk(backend)"],
  ["importGraphStream", "acquireSerializedStreamLease("],
  ["streamedImportRefusal", "snapshotExportContention("],
] as const;

function functionText(source: string, name: string): string {
  const match = new RegExp(`(?:async )?function ${name}<`).exec(source);
  expect(match, `${name} exists`).not.toBeNull();
  const start = match?.index ?? -1;
  const next = source.indexOf(`function ${name}OnOperation<`, start + 1);
  return source.slice(start, next === -1 ? undefined : next);
}

describe("edge root arms", () => {
  it.each(EDGE_ROOT_ARMS)("brackets %s with the Store root", async (name) => {
    const source = await readFile(
      new URL("../src/store/operations/edge-operations.ts", import.meta.url),
      "utf8",
    );
    const body = functionText(source, name);
    expect(body).toContain("withBackendWrite(entry, (operation) =>");
    expect(body).toContain(`${name}OnOperation(`);
  });

  it.each(RESOURCE_ROOTS)(
    "keeps %s on its backend identity consumer",
    async (name, consumer) => {
      const source = await readFile(
        new URL("../src/interchange/import.ts", import.meta.url),
        "utf8",
      );
      const start = source.indexOf(`function ${name}<`);
      expect(start).toBeGreaterThanOrEqual(0);
      const next = source.indexOf("\nfunction ", start + 1);
      const body = source.slice(start, next === -1 ? undefined : next);
      expect(body).toContain(consumer);
    },
  );
});

type Family = "create" | "update" | "hardDelete";

type RecordedEdgeUpdates = Readonly<{
  root: string[];
  transaction: string[];
}>;

function recordEdgeUpdates(
  raw: GraphBackend,
  updates: RecordedEdgeUpdates,
): GraphBackend {
  return deriveBackend(raw, {
    updateEdge: (params) => {
      updates.root.push(params.id);
      return raw.updateEdge(params);
    },
    transaction: (fn, options) =>
      raw.transaction(
        (transaction) =>
          fn(
            deriveBackend(transaction, {
              updateEdge: (params) => {
                updates.transaction.push(params.id);
                return transaction.updateEdge(params);
              },
            }),
          ),
        options,
      ),
  });
}

async function exerciseRootArm(
  backend: GraphBackend,
  family: Family,
): Promise<void> {
  const updates: RecordedEdgeUpdates = { root: [], transaction: [] };
  const [store] = await createStoreWithSchema(
    graph,
    recordEdgeUpdates(backend, updates),
  );
  const first = await store.nodes.Item.create({ name: "first" });
  const second = await store.nodes.Item.create({ name: "second" });
  if (family === "create") {
    const edge = await store.edges.linked.create(first, second, {
      label: "initial",
    });
    expect(await backend.getEdge(graph.id, edge.id)).toBeDefined();
    return;
  }
  const edge = await store.edges.linked.create(first, second, {
    label: "initial",
  });
  if (family === "update") {
    updates.root.length = 0;
    updates.transaction.length = 0;
    const updated = await store.edges.linked.getOrCreateByEndpoints(
      first,
      second,
      { label: "updated" },
      { ifExists: "update" },
    );
    expect(updated.action).toBe("updated");
    expect(updated.edge.id).toBe(edge.id);
    const stored = await backend.getEdge(graph.id, edge.id);
    expect(stored).toBeDefined();
    expect(stored && rowPropsToObject(stored.props)).toEqual({
      label: "updated",
    });
    expect(updates.root).toEqual([]);
    expect(updates.transaction).toEqual([edge.id]);
    expect(updated.edge.label).toBe("updated");
    return;
  }
  await store.edges.linked.hardDelete(edge.id);
  expect(await backend.getEdge(graph.id, edge.id)).toBeUndefined();
}

describe("root edge statements reach the Store backend", () => {
  it.each(["create", "update", "hardDelete"] as const)(
    "SQLite %s",
    async (family) => {
      const { backend } = createLocalSqliteBackend();
      await exerciseRootArm(backend, family);
    },
  );

  it.each(["create", "update", "hardDelete"] as const)(
    "PGlite %s",
    async (family) => {
      const local = await createLocalPgliteBackend({ vector: false });
      try {
        await exerciseRootArm(local.backend, family);
      } finally {
        await local.client.close();
      }
    },
  );
});
