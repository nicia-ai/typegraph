/**
 * `capabilities.nodeUpdatePrecondition` is a promise about the backend's node
 * row writes, so a derived backend whose overlay replaces one of them does not
 * inherit it: the overlay restates it, by overriding `capabilities` too, or
 * loses it, and the store then refuses its node updates before any statement.
 *
 * REVERT CHECK: with `capabilitiesUnderOverrides`
 * (`src/backend/capability-attenuation.ts`) returning its input unchanged, the
 * "loses it" cases fail: the replacement inherits the declaration and the
 * update is written. The bundled factory declares `"held-read"` on a backend
 * with interactive transactions and `"version-and-props"` on one without.
 */
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";

import {
  createStoreWithSchema,
  defineEdge,
  defineGraph,
  defineNode,
  type GraphBackend,
  partOf,
} from "../src";
import { decorateBackend, deriveBackend } from "../src/backend/derive-backend";
import { createLocalSqliteBackend } from "../src/backend/sqlite/local";
import { operationFacts } from "../src/backend/statements";
import {
  type ResolvedNodeUpdateBatchParams,
  type UpdateNodeParams,
} from "../src/backend/types";
import { createEdgeBatchValidationBackend } from "../src/store/operations/edge-batch-validation";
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
    expect(bundled().capabilities.nodeUpdatePrecondition).toBe("held-read");
  });

  it("is inherited by an overlay that replaces no node row write", async () => {
    const base = bundled();
    const derived = deriveBackend(base, {
      getNode: (graphId: string, kind: string, id: string) =>
        base.getNode(graphId, kind, id),
    });
    expect(derived.capabilities.nodeUpdatePrecondition).toBe("held-read");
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
    expect(backend.capabilities.nodeUpdatePrecondition).toBe("held-read");
    expect(await updateOutcome(backend)).toEqual({
      outcome: "written",
      name: "after",
    });
  });

  // The `"held-read"` level is a promise about `lockNodes` too: an overlay
  // that replaces it keeps only the predicate's level, which the store still
  // accepts. REVERT CHECK: without the `lockNodes` arm of
  // `capabilitiesUnderOverrides` the derived backend still
  // declares `"held-read"`.
  it('is lowered to "version-and-props" by an overlay that replaces lockNodes without restating capabilities', async () => {
    const base = bundled();
    const backend = derivedThroughTransactions(base, (target) =>
      deriveBackend(target, {
        lockNodes: (
          ...args: Parameters<GraphBackend["lockNodes"]>
        ): ReturnType<GraphBackend["lockNodes"]> =>
          (target as GraphBackend).lockNodes(...args),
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

  it('is lowered to "version-and-props" on the edge batch validation overlay', () => {
    const base = bundled();
    expect(operationFacts(base).capabilities.nodeUpdatePrecondition).toBe(
      "held-read",
    );
    const { backend: validationBackend } =
      createEdgeBatchValidationBackend(base);
    expect(
      operationFacts(validationBackend).capabilities.nodeUpdatePrecondition,
    ).toBe("version-and-props");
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

const Shelf = defineNode("Shelf", { schema: z.object({}) });
const Book = defineNode("Book", { schema: z.object({ slug: z.string() }) });
const bookOn = defineEdge("bookOn", { schema: z.object({}) });

const shelfGraph = defineGraph({
  id: "node_update_precondition_get_or_create",
  nodes: {
    Shelf: { type: Shelf },
    Book: {
      type: Book,
      unique: [
        {
          name: "book_slug",
          fields: ["slug"],
          scope: "kind",
          collation: "binary",
        },
      ],
    },
  },
  edges: {
    bookOn: { type: bookOn, from: [Book], to: [Shelf], cardinality: "one" },
  },
  ontology: [partOf(Book, Shelf, { via: bookOn })],
});

/**
 * `bulkGetOrCreateByConstraint` with the default `ifExists: "return"` writes
 * a found row's stated attachment, and resurrects a tombstoned match: a node
 * update planned from a read row. Through a backend that cannot bind that
 * update to its row, the batch is refused once its legs are partitioned,
 * before the attachment lands, so a caller that catches the refusal inside
 * `store.transaction()` commits no edge.
 *
 * REVERT CHECK: without the partition-time refusal in
 * `executeNodeBulkGetOrCreateByConstraint` (`node-operations.ts`) the found
 * row's attachment is committed.
 */
describe("bulkGetOrCreateByConstraint through a backend that does not declare the precondition", () => {
  it("refuses a batch with a resurrecting match before a found match's attachment lands, and a caught refusal commits nothing", async () => {
    const base = bundled();
    const [seedStore] = await createStoreWithSchema(shelfGraph, base);
    const shelf = await seedStore.nodes.Shelf.create({});
    const found = await seedStore.nodes.Book.create({ slug: "found" });
    const gone = await seedStore.nodes.Book.create({ slug: "gone" });
    await seedStore.nodes.Book.delete(gone.id);
    const backend = derivedThroughTransactions(base, (target) =>
      deriveBackend(target, {
        updateNode: (params: UpdateNodeParams) =>
          (target as GraphBackend).updateNode(params),
      } as never),
    );
    const [store] = await createStoreWithSchema(shelfGraph, backend);

    const caught: { code?: unknown } = {};
    await store.transaction(async (tx) => {
      try {
        await tx.nodes.Book.bulkGetOrCreateByConstraint("book_slug", [
          { props: { slug: "found" }, partOf: { whole: shelf } },
          { props: { slug: "gone" } },
        ]);
      } catch (error) {
        caught.code = (error as { details?: { code?: unknown } }).details?.code;
      }
    });

    const attachments = await seedStore.edges.bookOn.findFrom(found);
    expect({
      caught: caught.code,
      attachments: attachments.length,
      gone: await seedStore.nodes.Book.getById(gone.id),
    }).toEqual({
      caught: "NODE_UPDATE_PRECONDITION_UNSUPPORTED",
      attachments: 0,
      gone: undefined,
    });
  });
});
