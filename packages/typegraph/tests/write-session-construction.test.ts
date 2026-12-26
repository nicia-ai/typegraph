import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { defineEdge, defineGraph, defineNode } from "../src";
import {
  createClaimsVerdictThunk,
  uniqueSidecarBatchVerdict,
} from "../src/backend/capabilities/resolve";
import { deriveBackend } from "../src/backend/derive-backend";
import { type EdgeRow, type InsertEdgeParams } from "../src/backend/types";
import { buildKindRegistry } from "../src/registry";
import {
  createWriteSession,
  type EdgeInsertWork,
} from "../src/store/operations/write-session";
import { uncapturedGraphWriteLock } from "../src/store/recorded-capture/clock";
import { requireDefined } from "../src/utils/presence";
import { createTestBackend } from "./test-utils";

const Node = defineNode("Entity", { schema: z.object({}) });
const connects = defineEdge("connects");
const graph = defineGraph({
  id: "session_construction",
  nodes: { Entity: { type: Node } },
  edges: { connects: { type: connects, from: [Node], to: [Node] } },
});
const registry = buildKindRegistry(graph);

function buildSession(marker: string) {
  const insertEdge = vi.fn((params: InsertEdgeParams): Promise<EdgeRow> =>
    Promise.resolve({
      graph_id: params.graphId,
      id: params.id,
      kind: params.kind,
      from_kind: params.fromKind,
      from_id: params.fromId,
      to_kind: params.toKind,
      to_id: params.toId,
      props: { marker },
      valid_from: undefined,
      valid_to: undefined,
      created_at: "2026-01-01T00:00:00.000Z",
      updated_at: "2026-01-01T00:00:00.000Z",
      deleted_at: undefined,
    }),
  );
  const insertEdgesDurableBatchReturning = vi.fn(
    (params: readonly InsertEdgeParams[]) =>
      Promise.all(params.map((edge) => insertEdge(edge))),
  );
  const backend = deriveBackend(createTestBackend(), {
    insertEdge,
    insertEdgesDurableBatchReturning,
  });
  const { session } = createWriteSession(
    {
      graph,
      graphId: graph.id,
      registry,
      claimsVerdict: createClaimsVerdictThunk(backend),
      uniqueSidecarBatch: uniqueSidecarBatchVerdict(backend),
    },
    backend,
    uncapturedGraphWriteLock(),
    backend,
    "none",
    undefined,
  );
  return { session, insertEdge, insertEdgesDurableBatchReturning };
}

function edgeWork(id: string): EdgeInsertWork {
  return {
    params: {
      graphId: graph.id,
      kind: "connects",
      id,
      fromKind: "Entity",
      fromId: "from",
      toKind: "Entity",
      toId: "to",
      props: {},
    },
    claims: [],
  };
}

describe("write session construction", () => {
  it("shares row methods across frames and keeps frame state private", () => {
    const { session: first } = buildSession("first");
    const { session: second } = buildSession("second");

    expect(first.createNode).toBe(second.createNode);
    expect(first.createEdge).toBe(second.createEdge);
    expect(first.reviseNodeSet).toBe(second.reviseNodeSet);
    expect(Reflect.ownKeys(first)).toEqual([]);
  });

  it("keeps dispatch on the frame that supplied the target", async () => {
    const first = buildSession("first");
    const second = buildSession("second");

    const firstWork = edgeWork("first-edge");
    const secondWork = edgeWork("second-edge");
    await expect(first.session.createEdge(firstWork)).resolves.toMatchObject({
      props: { marker: "first" },
    });
    await expect(second.session.createEdge(secondWork)).resolves.toMatchObject({
      props: { marker: "second" },
    });
    expect(first.insertEdge).toHaveBeenCalledExactlyOnceWith(firstWork.params);
    expect(second.insertEdge).toHaveBeenCalledExactlyOnceWith(
      secondWork.params,
    );
  });

  it("keeps the extracted durable batch member bound to its own frame", async () => {
    const first = buildSession("first");
    const second = buildSession("second");
    const createFirst = requireDefined(first.session.createEdgesDurable);
    const createSecond = requireDefined(second.session.createEdgesDurable);

    const firstWork = edgeWork("first-durable-edge");
    const secondWork = edgeWork("second-durable-edge");
    expect(first.session.createEdgesDurable).toBe(createFirst);
    await expect(createSecond([secondWork])).resolves.toMatchObject([
      { props: { marker: "second" } },
    ]);
    await expect(createFirst([firstWork])).resolves.toMatchObject([
      { props: { marker: "first" } },
    ]);
    expect(
      first.insertEdgesDurableBatchReturning,
    ).toHaveBeenCalledExactlyOnceWith([firstWork.params]);
    expect(
      second.insertEdgesDurableBatchReturning,
    ).toHaveBeenCalledExactlyOnceWith([secondWork.params]);
  });
});
