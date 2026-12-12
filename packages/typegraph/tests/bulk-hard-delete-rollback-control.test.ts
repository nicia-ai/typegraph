import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  ConfigurationError,
  createStoreWithSchema,
  defineEdge,
  defineGraph,
  defineNode,
} from "../src";
import {
  deriveBackend,
  projectBackendWithout,
} from "../src/backend/derive-backend";
import type { TransactionBackend } from "../src/backend/types";
import { createTestBackend } from "./test-utils";

const Note = defineNode("Note", { schema: z.object({ text: z.string() }) });
const link = defineEdge("link", { schema: z.object({}) });
const graph = defineGraph({
  id: "bulk_hard_delete_rollback_control",
  nodes: { Note: { type: Note } },
  edges: { link: { type: link, from: [Note], to: [Note] } },
});

describe("bulkHardDelete in a transaction whose target lacks executeStatement", () => {
  it("succeeds as a no-op when all requested ids are absent", async () => {
    const root = createTestBackend();
    const backend = deriveBackend(root, {
      transaction(callback, options) {
        return root.transaction(
          (raw) =>
            callback(
              projectBackendWithout(raw, [
                "executeStatement",
              ]) as unknown as TransactionBackend,
            ),
          options,
        );
      },
    });
    const [store] = await createStoreWithSchema(graph, backend);

    const outcome = await store.transaction(async (tx) => {
      const nodeResult = await tx.nodes.Note.bulkHardDelete([
        "absent-1" as never,
        "absent-2" as never,
      ]).then(
        () => "ok",
        (error: unknown) =>
          `${(error as Error).name}:${(error as Error).message}`,
      );
      const edgeResult = await tx.edges.link
        .bulkHardDelete(["absent-edge-1" as never])
        .then(
          () => "ok",
          (error: unknown) =>
            `${(error as Error).name}:${(error as Error).message}`,
        );
      await tx.nodes.Note.create({ text: "after" }, { id: "after" });
      return { nodeResult, edgeResult };
    });

    expect(outcome).toEqual({ nodeResult: "ok", edgeResult: "ok" });
    const notes = await store.nodes.Note.find();
    expect(notes.map((row) => row.id)).toEqual(["after"]);
  });

  it("refuses before writing when a requested id exists while keeping the transaction usable", async () => {
    const root = createTestBackend();
    const backend = deriveBackend(root, {
      transaction(callback, options) {
        return root.transaction(
          (raw) =>
            callback(
              projectBackendWithout(raw, [
                "executeStatement",
              ]) as unknown as TransactionBackend,
            ),
          options,
        );
      },
    });
    const [store] = await createStoreWithSchema(graph, backend);
    const a = await store.nodes.Note.create({ text: "a" }, { id: "a" });
    const b = await store.nodes.Note.create({ text: "b" }, { id: "b" });
    const standalone = await store.nodes.Note.create(
      { text: "standalone" },
      { id: "standalone" },
    );
    const edge = await store.edges.link.create(a, b, {}, { id: "e1" });

    const observed = await store.transaction(async (tx) => {
      const nodeRefusal = await tx.nodes.Note.bulkHardDelete([
        standalone.id,
      ]).then(
        () => "ok",
        (error: unknown) => error,
      );
      const edgeRefusal = await tx.edges.link.bulkHardDelete([edge.id]).then(
        () => "ok",
        (error: unknown) => error,
      );
      await tx.nodes.Note.create({ text: "after" }, { id: "after" });
      return { nodeRefusal, edgeRefusal };
    });

    expect(observed.nodeRefusal).toBeInstanceOf(ConfigurationError);
    expect(observed.nodeRefusal).toMatchObject({
      details: {
        bundle: "statementExecution",
        code: "BUNDLE_PORT_SURFACE_MISMATCH",
        member: "executeStatement",
      },
    });
    expect(observed.edgeRefusal).toBeInstanceOf(ConfigurationError);
    expect(observed.edgeRefusal).toMatchObject({
      details: {
        bundle: "statementExecution",
        code: "BUNDLE_PORT_SURFACE_MISMATCH",
        member: "executeStatement",
      },
    });
    const notes = await store.nodes.Note.find();
    expect(notes.map((row) => row.id).toSorted()).toEqual([
      "a",
      "after",
      "b",
      "standalone",
    ]);
    const edges = await store.edges.link.find();
    expect(edges.map((row) => row.id)).toEqual(["e1"]);
  });
});
