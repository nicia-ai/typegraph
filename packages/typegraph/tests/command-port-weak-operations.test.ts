import { expect, it, vi } from "vitest";
import { z } from "zod";

import {
  createStoreWithSchema,
  defineGraph,
  defineNode,
  type GraphBackend,
  type NodeId,
} from "../src";
import { createLocalPgliteBackend } from "../src/backend/postgres/pglite";
import { requireDefined } from "../src/utils/presence";
import { createTestBackend } from "./test-utils";

const Person = defineNode("Person", { schema: z.object({ name: z.string() }) });
const graph = defineGraph({
  id: "command_port_weak_operations",
  nodes: { Person: { type: Person } },
  edges: {},
});

type Counts = Readonly<{
  mapGets: number;
  mapHas: number;
  mapSets: number;
  setAdds: number;
  setHas: number;
}>;

// Measured by running this exact test against dff93bcc's unchanged src.
const BASELINE_COUNTS: Readonly<
  Record<string, Readonly<Record<string, Counts>>>
> = {
  sqliteCounts: {
    one: { mapGets: 53, mapHas: 10, mapSets: 16, setAdds: 5, setHas: 15 },
    five: { mapGets: 71, mapHas: 10, mapSets: 15, setAdds: 5, setHas: 27 },
    siblings: { mapGets: 89, mapHas: 13, mapSets: 20, setAdds: 17, setHas: 36 },
    autocommit: { mapGets: 8, mapHas: 0, mapSets: 0, setAdds: 0, setHas: 5 },
    // Not dff93bcc's counts (180 and 156 lookups, measured cold): the first
    // build whose recorded commit reuses its rendered statements, measured warm.
    historyCreate: {
      mapGets: 52,
      mapHas: 7,
      mapSets: 6,
      setAdds: 10,
      setHas: 17,
    },
    // One lookup more than that build: whether this root can commit the update
    // and its history in one statement.
    historyUpdate: {
      mapGets: 40,
      mapHas: 7,
      mapSets: 6,
      setAdds: 10,
      setHas: 15,
    },
  },
  pgliteCounts: {
    one: { mapGets: 1775, mapHas: 2166, mapSets: 461, setAdds: 5, setHas: 189 },
    five: {
      mapGets: 7616,
      mapHas: 9302,
      mapSets: 1795,
      setAdds: 5,
      setHas: 645,
    },
    siblings: {
      mapGets: 6353,
      mapHas: 7692,
      mapSets: 1524,
      setAdds: 17,
      setHas: 564,
    },
    autocommit: {
      mapGets: 1513,
      // PGlite 0.6.4 itself makes two more `has` calls and one more `set`
      // call for each query than 0.6.0 did.
      mapHas: 1851,
      mapSets: 345,
      setAdds: 0,
      setHas: 117,
    },
    historyCreate: {
      mapGets: 6785,
      mapHas: 8551,
      mapSets: 2040,
      setAdds: 15,
      setHas: 1045,
    },
    historyUpdate: {
      mapGets: 7460,
      mapHas: 9305,
      mapSets: 2093,
      setAdds: 13,
      setHas: 994,
    },
  },
};

async function countWeakOperations(
  action: () => Promise<unknown>,
): Promise<Counts> {
  const setAdd = Reflect.get(WeakSet.prototype, "add");
  const setHas = Reflect.get(WeakSet.prototype, "has");
  const mapGet = Reflect.get(WeakMap.prototype, "get") as (
    this: WeakMap<object, unknown>,
    key: object,
  ) => unknown;
  const mapHas = Reflect.get(WeakMap.prototype, "has");
  const mapSet = Reflect.get(WeakMap.prototype, "set") as (
    this: WeakMap<object, unknown>,
    key: object,
    value: unknown,
  ) => WeakMap<object, unknown>;
  let setAdds = 0;
  let setHasCount = 0;
  let mapGets = 0;
  let mapHasCount = 0;
  let mapSets = 0;
  vi.spyOn(WeakSet.prototype, "add").mockImplementation(function (
    this: WeakSet<object>,
    value,
  ) {
    setAdds += 1;
    return Reflect.apply(setAdd, this, [value]);
  });
  vi.spyOn(WeakSet.prototype, "has").mockImplementation(function (
    this: WeakSet<object>,
    value,
  ) {
    setHasCount += 1;
    return Reflect.apply(setHas, this, [value]);
  });
  vi.spyOn(WeakMap.prototype, "get").mockImplementation(function (
    this: WeakMap<object, unknown>,
    key,
  ) {
    mapGets += 1;
    return Reflect.apply(mapGet, this, [key]) as unknown;
  });
  vi.spyOn(WeakMap.prototype, "has").mockImplementation(function (
    this: WeakMap<object, unknown>,
    key,
  ) {
    mapHasCount += 1;
    return Reflect.apply(mapHas, this, [key]);
  });
  vi.spyOn(WeakMap.prototype, "set").mockImplementation(function (
    this: WeakMap<object, unknown>,
    key,
    value,
  ) {
    mapSets += 1;
    return Reflect.apply(mapSet, this, [key, value]) as WeakMap<
      object,
      unknown
    >;
  });
  try {
    await action();
    return {
      mapGets,
      mapHas: mapHasCount,
      mapSets,
      setAdds,
      setHas: setHasCount,
    };
  } finally {
    vi.restoreAllMocks();
  }
}

async function countCells(
  root: GraphBackend,
): Promise<Readonly<Record<string, Counts>>> {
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
  const [historyStore] = await createStoreWithSchema(graph, root, {
    history: true,
  });
  // The first write of a shape renders its statements once for the Store's
  // lifetime; what every later write pays is the cost being bounded.
  const warm = await historyStore.nodes.Person.create({ name: "warm" });
  await historyStore.nodes.Person.update(warm.id, { name: "warmed" });
  let historyId: NodeId<typeof Person> | undefined;
  const historyCreate = await countWeakOperations(async () => {
    const created = await historyStore.nodes.Person.create(
      { name: "history" },
      { id: "history" },
    );
    historyId = created.id;
  });
  const historyUpdate = await countWeakOperations(async () => {
    await historyStore.nodes.Person.update(requireDefined(historyId), {
      name: "updated",
    });
  });
  return { one, five, siblings, autocommit, historyCreate, historyUpdate };
}

it("counts weak lookups and writes on SQLite and PGlite across root and transaction paths", async () => {
  const sqliteCounts = await countCells(createTestBackend());
  const pglite = await createLocalPgliteBackend();
  let pgliteCounts: Readonly<Record<string, Counts>>;
  try {
    pgliteCounts = await countCells(pglite.backend);
  } finally {
    await pglite.backend.close();
  }
  process.stdout.write(
    `WEAK_OP_COUNTS ${JSON.stringify({ sqliteCounts, pgliteCounts })}\n`,
  );
  for (const [dialect, cells] of Object.entries({
    sqliteCounts,
    pgliteCounts,
  })) {
    const baselineCells = BASELINE_COUNTS[dialect];
    expect(baselineCells).toBeDefined();
    for (const [cell, counts] of Object.entries(cells)) {
      const baseline = baselineCells?.[cell];
      expect(baseline).toBeDefined();
      for (const field of [
        "mapGets",
        "mapHas",
        "mapSets",
        "setAdds",
        "setHas",
      ] as const) {
        expect(
          counts[field],
          `${dialect}.${cell}.${field}`,
        ).toBeLessThanOrEqual(baseline?.[field] ?? -1);
      }
    }
  }
});
