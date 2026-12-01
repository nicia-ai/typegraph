import { sql as drizzleSql } from "drizzle-orm";
import { expect, it, vi } from "vitest";
import { z } from "zod";

import {
  createStoreWithSchema,
  defineGraph,
  defineNode,
  searchable,
  ValidationError,
} from "../src";
import { deriveBackend } from "../src/backend/derive-backend";
import { createLocalSqliteBackend } from "../src/backend/sqlite/local";
import * as idUtilities from "../src/utils/id";
import { requireDefined } from "../src/utils/presence";

const Document = defineNode("Document", {
  schema: z.object({ title: searchable({ language: "english" }) }),
});
const graph = defineGraph({
  id: "native_insert_statement_refusal",
  nodes: { Document: { type: Document } },
  edges: {},
});

it.each([
  { label: "one submitted row", budget: 12, count: 1, earlier: false },
  {
    label: "two rows in one native statement",
    budget: 32,
    count: 2,
    earlier: false,
  },
  {
    label: "a refused later chunk after an incomplete row",
    budget: 12,
    count: 2,
    earlier: true,
  },
])(
  "judges $label from actual native statement evidence",
  async ({ budget, count, earlier }) => {
    const { backend, db } = createLocalSqliteBackend({
      capabilities: { maxBindParameters: budget },
    });
    try {
      const [store] = await createStoreWithSchema(graph, backend);
      await store.nodes.Document.create(
        { title: "Incumbent" },
        { id: "occupied" },
      );
      const ids = vi.spyOn(idUtilities, "generateId");
      try {
        if (count === 2) ids.mockReturnValueOnce("prefix");
        ids.mockReturnValueOnce("occupied");
        let peekedEarlierRow = false;
        let continuation: unknown;
        const outcome = await store
          .transaction(async (tx) => {
            await expect(
              tx.nodes.Document.bulkCreate(
                Array.from({ length: count }, () => ({
                  props: { title: "Candidate" },
                })),
              ),
            ).rejects.toBeInstanceOf(ValidationError);
            const seen: unknown = await db.get(drizzleSql`
              SELECT id FROM typegraph_nodes
              WHERE graph_id = ${graph.id} AND id = 'prefix'
            `);
            peekedEarlierRow = seen !== undefined;
            const next =
              earlier ?
                tx.nodes.Document.count()
              : tx.nodes.Document.create(
                  { title: "Healthy" },
                  { id: "continued" },
                );
            continuation = await next.then(
              () => "ran",
              (error: unknown) => error,
            );
          })
          .then(
            () => "committed",
            (error: unknown) => error,
          );
        const rows = await store.nodes.Document.find();
        const expectedResult =
          earlier ? { code: "TRANSACTION_DOOMED" } : undefined;
        expect({
          peekedEarlierRow,
          continuation,
          outcome,
          ids: rows.map(({ id }) => id).toSorted(),
        }).toMatchObject({
          peekedEarlierRow: earlier,
          continuation: expectedResult ?? "ran",
          outcome: expectedResult ?? "committed",
          ids: earlier ? ["occupied"] : ["continued", "occupied"],
        });
      } finally {
        ids.mockRestore();
      }
    } finally {
      await backend.close();
    }
  },
);

it("refuses an incomplete projected row when a decorator replays the exact native arguments", async () => {
  const { backend } = createLocalSqliteBackend();
  let nativeInsertCompleted = false;
  const retrying = deriveBackend(backend, {
    transaction(callback, options) {
      return backend.transaction((raw) => {
        const insert = requireDefined(raw.insertNodesBatchReturning);
        return callback(
          deriveBackend(raw, {
            async insertNodesBatchReturning(params) {
              await insert(params);
              nativeInsertCompleted = true;
              return insert(params);
            },
          }),
        );
      }, options);
    },
  });
  try {
    const [store] = await createStoreWithSchema(graph, retrying);
    let continuation: unknown;
    const settlement = await store
      .transaction(async (tx) => {
        await expect(
          tx.nodes.Document.bulkCreate([
            { id: "projected", props: { title: "Unindexed" } },
          ]),
        ).rejects.toBeInstanceOf(ValidationError);
        continuation = await tx.nodes.Document.count().then(
          (count) => count,
          (error: unknown) => error,
        );
      })
      .then(
        () => "committed",
        (error: unknown) => error,
      );
    expect({
      nativeInsertCompleted,
      continuation,
      settlement,
      rows: await store.nodes.Document.count(),
      indexed: await store.search.fulltext("Document", {
        query: "unindexed",
        limit: 2,
      }),
    }).toMatchObject({
      nativeInsertCompleted: true,
      continuation: { code: "TRANSACTION_DOOMED" },
      settlement: { code: "TRANSACTION_DOOMED" },
      rows: 0,
      indexed: [],
    });
  } finally {
    await backend.close();
  }
});
