import { expect, it } from "vitest";
import { z } from "zod";

import {
  createStoreWithSchema,
  defineGraph,
  defineNode,
  searchable,
} from "../../../src";
import type { IntegrationTestContext } from "./test-context";
import { gatedBackend } from "./transaction-session-hazards";

const Document = defineNode("PortableCreateDocument", {
  schema: z.object({ title: searchable({ language: "english" }) }),
});
const graph = defineGraph({
  id: "portable_create_projection_failure",
  nodes: { PortableCreateDocument: { type: Document } },
  edges: {},
});

export function registerPortableNodeCreateIntegrityTests(
  context: IntegrationTestContext,
): void {
  it("portable node create refuses commit after a returning row precedes a failed projection", async () => {
    const injected = new Error("refused before fulltext write");
    let rowReturned = false;
    let projectionAttempted = false;
    let armed = false;
    const noteInsert = () => {
      if (armed) rowReturned = true;
    };
    const traced = gatedBackend(context.getBackend(), {
      after: {
        insertNode: noteInsert,
        insertNodeIfAbsent: noteInsert,
        insertNodeWithSchemaFence: noteInsert,
        insertNodeIfAbsentWithSchemaFence: noteInsert,
      },
      before: {
        upsertFulltext: () => {
          if (!armed) return;
          projectionAttempted = true;
          throw injected;
        },
      },
    });
    const [store] = await createStoreWithSchema(graph, traced.backend);
    let next: unknown;
    let noSubsequentDispatch = false;
    const outcome = await store
      .transaction(async (tx) => {
        armed = true;
        try {
          await expect(
            tx.nodes.PortableCreateDocument.create(
              { title: "Candidate" },
              { id: "candidate" },
            ),
          ).rejects.toBe(injected);
        } finally {
          armed = false;
        }
        const before = traced.calls.length;
        next = await tx.nodes.PortableCreateDocument.count().catch(
          (error: unknown) => error,
        );
        noSubsequentDispatch = traced.calls.length === before;
      })
      .then(
        () => "committed",
        (error: unknown) => error,
      );

    expect({
      rowReturned,
      projectionAttempted,
      noSubsequentDispatch,
      next,
      outcome,
      persisted: await store.nodes.PortableCreateDocument.count(),
    }).toMatchObject({
      rowReturned: true,
      projectionAttempted: true,
      noSubsequentDispatch: true,
      next: { code: "TRANSACTION_DOOMED", cause: injected },
      outcome: { code: "TRANSACTION_DOOMED", cause: injected },
      persisted: 0,
    });
    await store.nodes.PortableCreateDocument.create(
      { title: "Healthy" },
      { id: "candidate" },
    );
    expect(
      await store.search.fulltext("PortableCreateDocument", {
        query: "healthy",
        limit: 2,
      }),
    ).toHaveLength(1);
  });
}
