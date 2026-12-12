import { expect, it, vi } from "vitest";
import { z } from "zod";

import { createStoreWithSchema, defineGraph, defineNode } from "../src";
import { createTestBackend } from "./test-utils";

const Person = defineNode("Person", { schema: z.object({ name: z.string() }) });
const graph = defineGraph({
  id: "command_port_weak_operations",
  nodes: { Person: { type: Person } },
  edges: {},
});

type Counts = Readonly<{ adds: number; sets: number }>;

async function countWeakOperations(
  action: () => Promise<unknown>,
): Promise<Counts> {
  const add = Reflect.get(WeakSet.prototype, "add");
  const set = Reflect.get(WeakMap.prototype, "set");
  let adds = 0;
  let sets = 0;
  vi.spyOn(WeakSet.prototype, "add").mockImplementation(function (
    this: WeakSet<object>,
    value,
  ) {
    adds += 1;
    return Reflect.apply(add, this, [value]);
  });
  vi.spyOn(WeakMap.prototype, "set").mockImplementation(function (
    this: WeakMap<object, unknown>,
    key,
    value,
  ) {
    sets += 1;
    return Reflect.apply(set, this, [key, value]);
  });
  try {
    await action();
    return { adds, sets };
  } finally {
    vi.restoreAllMocks();
  }
}

it("counts all weak adds and sets for transaction and autocommit command paths", async () => {
  const root = createTestBackend();
  const [store] = await createStoreWithSchema(graph, root);
  const one = await countWeakOperations(() =>
    store.transaction(async (tx) => {
      await tx.nodes.Person.create({ name: "one" });
    }),
  );
  const five = await countWeakOperations(() =>
    store.transaction(async (tx) => {
      for (let index = 0; index < 5; index += 1)
        await tx.nodes.Person.create({ name: `five-${index}` });
    }),
  );
  const siblings = await countWeakOperations(() =>
    store.transaction(async (tx) => {
      await Promise.all(
        Array.from({ length: 4 }, (_, index) =>
          tx.nodes.Person.create({ name: `sibling-${index}` }),
        ),
      );
    }),
  );
  const autocommit = await countWeakOperations(async () => {
    await store.nodes.Person.create({ name: "autocommit" });
  });
  expect(one.adds).toBe(5);
  expect(five.adds).toBe(5);
  expect(siblings.adds).toBe(17);
  expect(autocommit.adds).toBe(0);
  expect(autocommit.sets).toBe(0);
});
