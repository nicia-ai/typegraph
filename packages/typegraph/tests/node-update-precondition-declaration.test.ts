/**
 * `capabilities.nodeUpdatePrecondition` is a promise about the backend's node
 * row writes, so a derived backend whose overlay replaces one of them does not
 * inherit it: the overlay restates it, by overriding `capabilities` too, or
 * loses it, and the store then refuses its node updates before any statement.
 *
 * REVERT CHECK: with `withdrawUnrestatedNodeUpdatePrecondition`
 * (`src/backend/derive-backend.ts`) returning its input unchanged, the
 * "loses it" cases fail: the replacement inherits the declaration and the
 * update is written.
 */
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";

import {
  createStoreWithSchema,
  defineGraph,
  defineNode,
  type GraphBackend,
} from "../src";
import { decorateBackend, deriveBackend } from "../src/backend/derive-backend";
import { createLocalSqliteBackend } from "../src/backend/sqlite/local";
import {
  type ResolvedNodeUpdateBatchParams,
  type UpdateNodeParams,
} from "../src/backend/types";
import { requireDefined } from "../src/utils/presence";

const Tag = defineNode("Tag", {
  schema: z.object({ name: z.string() }),
});

const graph = defineGraph({
  id: "node_update_precondition_declaration",
  nodes: { Tag: { type: Tag } },
  edges: {},
});

const closers: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

function bundled(): GraphBackend {
  const { backend } = createLocalSqliteBackend();
  closers.push(() => backend.close());
  return backend;
}

/** Every `transaction` the store opens hands out `wrap(tx)` too. */
function derivedThroughTransactions(
  backend: GraphBackend,
  wrap: <B extends object>(target: B) => B,
): GraphBackend {
  return deriveBackend(wrap(backend), {
    transaction: (fn, options) =>
      backend.transaction((tx) => fn(wrap(tx)), options),
  });
}

async function updateOutcome(backend: GraphBackend): Promise<
  Readonly<{
    outcome: string;
    name: unknown;
  }>
> {
  const [store] = await createStoreWithSchema(graph, backend);
  await store.nodes.Tag.create({ name: "before" }, { id: "tag" });
  const outcome = await store.nodes.Tag.update("tag" as never, {
    name: "after",
  }).then(
    () => "written",
    (error: unknown) =>
      `${error instanceof Error ? error.name : String(error)}: ${String(
        (error as { details?: { code?: unknown } }).details?.code,
      )}`,
  );
  const stored = await store.nodes.Tag.getById("tag" as never);
  return { outcome, name: stored?.name };
}

describe("capabilities.nodeUpdatePrecondition through a derived backend", () => {
  it("is declared by the bundled factory", () => {
    expect(bundled().capabilities.nodeUpdatePrecondition).toBe(
      "version-and-props",
    );
  });

  it("is inherited by an overlay that replaces no node row write", async () => {
    const base = bundled();
    const derived = deriveBackend(base, {
      getNode: (graphId: string, kind: string, id: string) =>
        base.getNode(graphId, kind, id),
    });
    expect(derived.capabilities.nodeUpdatePrecondition).toBe(
      "version-and-props",
    );
    expect(await updateOutcome(derived)).toEqual({
      outcome: "written",
      name: "after",
    });
  });

  for (const derive of [
    { name: "deriveBackend", fn: deriveBackend },
    { name: "decorateBackend", fn: decorateBackend },
  ] as const) {
    it(`is lost by a ${derive.name} overlay that replaces updateNode without restating capabilities, and the store refuses the update`, async () => {
      const base = bundled();
      const backend = derivedThroughTransactions(base, (target) =>
        derive.fn(target, {
          updateNode: (params: UpdateNodeParams) =>
            (target as GraphBackend).updateNode(params),
        } as never),
      );
      expect(backend.capabilities.nodeUpdatePrecondition).toBeUndefined();
      expect(await updateOutcome(backend)).toEqual({
        outcome: "ConfigurationError: NODE_UPDATE_PRECONDITION_UNSUPPORTED",
        name: "before",
      });
    });
  }

  it("is lost by an overlay that replaces updateResolvedNodesBatch without restating capabilities", () => {
    const base = bundled();
    const derived = deriveBackend(base, {
      updateResolvedNodesBatch: (params: ResolvedNodeUpdateBatchParams) =>
        requireDefined(base.updateResolvedNodesBatch)(params),
    });
    expect(derived.capabilities.nodeUpdatePrecondition).toBeUndefined();
  });

  it("is kept by an overlay that replaces updateNode and restates capabilities", async () => {
    const base = bundled();
    const backend = derivedThroughTransactions(base, (target) =>
      deriveBackend(target, {
        capabilities: (target as GraphBackend).capabilities,
        updateNode: (params: UpdateNodeParams) =>
          (target as GraphBackend).updateNode(params),
      } as never),
    );
    expect(backend.capabilities.nodeUpdatePrecondition).toBe(
      "version-and-props",
    );
    expect(await updateOutcome(backend)).toEqual({
      outcome: "written",
      name: "after",
    });
  });
});

/**
 * A mixed batch through a backend that does not declare the precondition is
 * refused before EITHER partition writes, so a caller that catches the
 * refusal inside `store.transaction()` and commits commits no fresh row.
 *
 * REVERT CHECK: without the partition-time refusals (`bulkUpsertById` in
 * `node-collection.ts`, the create batch's resurrection partition in
 * `node-operations.ts`) the fresh row is committed.
 */
describe("a mixed batch through a backend that does not declare the precondition", () => {
  for (const batch of [
    {
      name: "bulkUpsertById updating one row and creating another",
      seed: "live",
      run: (nodes: TagCollection) =>
        nodes.bulkUpsertById([
          { id: "tag", props: { name: "after" } },
          { id: "fresh", props: { name: "fresh" } },
        ]),
    },
    {
      name: "bulkCreate resurrecting one row and creating another",
      seed: "tombstone",
      run: (nodes: TagCollection) =>
        nodes.bulkCreate([
          { id: "tag", props: { name: "after" } },
          { id: "fresh", props: { name: "fresh" } },
        ]),
    },
  ] as const) {
    it(`refuses ${batch.name} before writing, and a caught refusal commits nothing`, async () => {
      const base = bundled();
      const [seedStore] = await createStoreWithSchema(graph, base);
      await seedStore.nodes.Tag.create({ name: "before" }, { id: "tag" });
      if (batch.seed === "tombstone")
        await seedStore.nodes.Tag.delete("tag" as never);
      const backend = derivedThroughTransactions(base, (target) =>
        deriveBackend(target, {
          updateNode: (params: UpdateNodeParams) =>
            (target as GraphBackend).updateNode(params),
        } as never),
      );
      const [store] = await createStoreWithSchema(graph, backend);

      const caught: { code?: unknown } = {};
      await store.transaction(async (tx) => {
        try {
          await batch.run(tx.nodes.Tag);
        } catch (error) {
          caught.code = (error as { details?: { code?: unknown } }).details
            ?.code;
        }
      });

      expect({
        caught: caught.code,
        fresh: await seedStore.nodes.Tag.getById("fresh" as never),
      }).toEqual({
        caught: "NODE_UPDATE_PRECONDITION_UNSUPPORTED",
        fresh: undefined,
      });
    });
  }
});

type TagCollection = Readonly<{
  bulkUpsertById: (
    items: readonly Readonly<{ id: string; props: { name: string } }>[],
  ) => Promise<unknown>;
  bulkCreate: (
    items: readonly Readonly<{ id: string; props: { name: string } }>[],
  ) => Promise<unknown>;
}>;
