import { expect, it } from "vitest";
import { z } from "zod";

import { createStoreWithSchema, defineGraph, defineNode } from "../src";
import {
  deriveBackend,
  projectBackendWithout,
} from "../src/backend/derive-backend";
import { TransactionDoomedError } from "../src/errors";
import type { CompiledRowsSql } from "../src/query/sql-intent";
import { requireDefined } from "../src/utils/presence";
import { createGate } from "./concurrency-utils";
import { createTestBackend } from "./test-utils";

const Item = defineNode("Item", { schema: z.object({ text: z.string() }) });
const graph = defineGraph({
  id: "query_owner_reentry",
  nodes: { Item: { type: Item } },
  edges: {},
});
const FIRST_TARGET = "first target";
const SIBLING_TARGET = "sibling target";

it.each([
  { name: "rolls back when the first query's end hook throws", failHook: true },
  { name: "commits when both queries succeed", failHook: false },
])(
  "$name with overlapping reads in a history transaction",
  async ({ failHook }) => {
    const root = createTestBackend();
    const firstDispatched = createGate();
    const siblingParked = createGate();
    const firstSettled = createGate();
    const events: string[] = [];
    const hookFailure = new Error("first query's end hook failed");
    let armed = false;
    let startSibling: (() => void) | undefined;
    let sideVisibleInside = false;

    const decoratedRoot = deriveBackend(root, {
      transaction(callback, options) {
        return root.transaction((raw) => {
          // Force the queries through the custom execute member.
          const compiledOnly = projectBackendWithout(raw, ["executeRaw"]);
          return callback(
            deriveBackend(compiledOnly, {
              async execute<T>(
                statement: CompiledRowsSql,
              ): Promise<readonly T[]> {
                if (!armed) return raw.execute<T>(statement);
                const compiled = requireDefined(raw.compileSql)(statement);
                if (compiled.params.includes(FIRST_TARGET)) {
                  await siblingParked.opened;
                  await raw.insertNode({
                    graphId: graph.id,
                    kind: Item.kind,
                    id: "side",
                    props: { text: "side" },
                  });
                  sideVisibleInside =
                    (await raw.getNode(graph.id, Item.kind, "side")) !==
                    undefined;
                  const rows = await raw.execute<T>(statement);
                  events.push("first SQL completed");
                  return rows;
                }
                try {
                  const rows = await raw.execute<T>(statement);
                  events.push("sibling SQL completed");
                  siblingParked.open();
                  await firstSettled.opened;
                  return rows;
                } finally {
                  siblingParked.open();
                }
              },
            }),
          );
        }, options);
      },
    });
    const [store] = await createStoreWithSchema(graph, decoratedRoot, {
      history: true,
      hooks: {
        onQueryStart(context) {
          if (!armed) return;
          if (context.params.includes(FIRST_TARGET)) {
            events.push("first start hook");
            // The first call is admitted, but its execute member has yet to
            // dispatch. Admit its sibling before the hook returns.
            startSibling?.();
            firstDispatched.open();
          } else {
            events.push("sibling start hook");
          }
        },
        onQueryEnd(context) {
          if (!armed) return;
          if (context.params.includes(FIRST_TARGET)) {
            events.push("first end hook");
            if (failHook) throw hookFailure;
          } else {
            events.push("sibling end hook");
          }
        },
      },
    });
    await store.nodes.Item.create({ text: FIRST_TARGET });
    await store.nodes.Item.create({ text: SIBLING_TARGET });

    const calls: PromiseSettledResult<unknown>[] = [];
    const outcome = await store
      .transaction(async (tx) => {
        armed = true;
        try {
          function read(text: string): Promise<readonly string[]> {
            return tx
              .query()
              .from("Item", "item")
              .whereNode("item", (item) => item.text.eq(text))
              .select((ctx) => ctx.item.text)
              .execute();
          }
          let sibling: Promise<readonly string[]> | undefined;
          startSibling = () => {
            sibling = read(SIBLING_TARGET).finally(() => {
              siblingParked.open();
            });
          };
          const first = Promise.allSettled([
            read(FIRST_TARGET).finally(() => {
              firstDispatched.open();
              firstSettled.open();
            }),
          ]);
          await firstDispatched.opened;
          const [firstCalls, siblingCalls] = await Promise.all([
            first,
            Promise.allSettled([requireDefined(sibling)]),
          ]);
          calls.push(...firstCalls, ...siblingCalls);
          return "committed";
        } finally {
          armed = false;
        }
      })
      .catch((error: unknown) => error);

    expect(events).toEqual([
      "first start hook",
      "sibling start hook",
      "sibling SQL completed",
      "first SQL completed",
      "first end hook",
      "sibling end hook",
    ]);
    expect(sideVisibleInside).toBe(true);
    expect(calls).toEqual([
      failHook ?
        { status: "rejected", reason: hookFailure }
      : { status: "fulfilled", value: [FIRST_TARGET] },
      { status: "fulfilled", value: [SIBLING_TARGET] },
    ]);

    const sideCommitted =
      (await root.getNode(graph.id, Item.kind, "side")) !== undefined;
    const doomed = outcome instanceof TransactionDoomedError;
    expect({ doomed, sideCommitted }).toEqual({
      doomed: failHook,
      sideCommitted: !failHook,
    });
    expect(doomed ? outcome.cause : outcome).toBe(
      failHook ? hookFailure : "committed",
    );
  },
);

it("binds the custom history write surface once for a transaction's reads", async () => {
  const root = createTestBackend();
  let active = false;
  let unrelatedReads = 0;
  function observeWriteMember(): void {
    if (active) unrelatedReads++;
  }
  const decorated = deriveBackend(root, {
    transaction(callback, options) {
      return root.transaction(
        (raw) =>
          callback(
            deriveBackend(raw, {
              get executeStatement() {
                observeWriteMember();
                return requireDefined(raw.executeStatement);
              },
              get insertNodeNoReturn() {
                observeWriteMember();
                return requireDefined(raw.insertNodeNoReturn);
              },
            }),
          ),
        options,
      );
    },
  });
  const [store] = await createStoreWithSchema(graph, decorated, {
    history: true,
  });
  const item = await store.nodes.Item.create({ text: "prior" });
  await store.transaction(async (transaction) => {
    active = true;
    try {
      const read = await transaction.nodes.Item.getById(item.id);
      expect(read?.id).toBe(item.id);
      expect(unrelatedReads).toBe(0);
    } finally {
      active = false;
    }
  });
  await root.close();
});
