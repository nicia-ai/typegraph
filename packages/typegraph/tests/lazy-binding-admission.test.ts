import type Database from "better-sqlite3";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import {
  createAdapterStoreWithSchema,
  defineEdge,
  defineGraph,
  defineNode,
  type TransactionContext,
} from "../src";
import {
  bundledHeldBindingSource,
  isBundledSurface,
  isTrustedBundledCommandPort,
  isTrustedBundledMember,
} from "../src/backend/bundled-member-trust";
import * as derivation from "../src/backend/derive-backend";
import { backendKeys, deriveBackend } from "../src/backend/derive-backend";
import { holdBindingMembers } from "../src/backend/drizzle/engine/root-call-admission";
import type * as LazyBackend from "../src/backend/lazy-backend";
import { createLazyBackendFactory } from "../src/backend/lazy-backend";
import { registerBundledTransactionBackend } from "../src/backend/native-transaction-handle";
import { nativeTransactionRegistry } from "../src/backend/native-transaction-registry";
import { createLocalSqliteBackend } from "../src/backend/sqlite/local";
import {
  SQLITE_CAPABILITIES,
  type TransactionBackend,
} from "../src/backend/types";
import type * as WriteTouch from "../src/store/recorded-capture/write-touch";
import { sqliteTap } from "./formal/session-taps";
import {
  recordSqliteDriver,
  renderWriteShape,
  type WriteShapeEvent,
} from "./helpers/write-shape-recorder";
import { traceIds } from "./helpers/write-shape-trace-ids";

vi.mock("nanoid", async () => {
  const { traceIds: ids } = await import("./helpers/write-shape-trace-ids");
  return { nanoid: () => ids.next() };
});

// Force the original eager hold only while the adapter binds. The Store and
// the engine still see the same session evidence through both derivations.
const oracle = vi.hoisted(() => ({
  eager: false,
  eagerBindings: 0,
  adoptedSurfaces: [] as (WriteTouch.RecordedWriteSurface | undefined)[],
}));
vi.mock("../src/backend/lazy-backend", async (importOriginal) => {
  const original = await importOriginal<typeof LazyBackend>();
  return {
    ...original,
    isUnmutatedBundledLazyBackend(backend: object): boolean {
      const bundled = original.isUnmutatedBundledLazyBackend(backend);
      if (bundled && oracle.eager) {
        oracle.eagerBindings += 1;
        return false;
      }
      return bundled;
    },
  };
});

vi.mock("../src/store/recorded-capture/write-touch", async (importOriginal) => {
  const original = await importOriginal<typeof WriteTouch>();
  return {
    ...original,
    resolveRecordedWriteSurface(
      ...args: Parameters<typeof original.resolveRecordedWriteSurface>
    ) {
      const surface = original.resolveRecordedWriteSurface(...args);
      if (args[2] !== undefined) oracle.adoptedSurfaces.push(surface);
      return surface;
    },
  };
});

function countedFactory(
  builds: string[],
  snapshot: { label: string },
  ownedCommands = true,
) {
  return createLazyBackendFactory<undefined, TransactionBackend>([
    {
      name: "capabilities",
      build: () => ({ capabilities: SQLITE_CAPABILITIES }),
    },
    {
      name: "commands",
      ...(ownedCommands ? { factoryOwned: true as const } : {}),
      build() {
        builds.push("commands");
        return {
          commands: {
            session: "transaction",
            execute: () => Promise.resolve({ outcome: "unsupported" }),
          },
        };
      },
    },
    {
      name: "nodes",
      factoryOwned: true,
      build() {
        builds.push("nodes");
        return { getNode: () => Promise.resolve(undefined) };
      },
    },
    {
      name: "edges",
      factoryOwned: true,
      build() {
        builds.push("edges");
        return { getEdge: () => Promise.resolve(undefined) };
      },
    },
    {
      name: "lineage",
      build: () => ({
        lineage: {
          get revision() {
            const { label } = snapshot;
            return () => label;
          },
        },
      }),
    },
  ]);
}

describe("lazy transaction binding admission", () => {
  it("builds and records only requested groups, preserving the binding's keys and exact wrappers", async () => {
    const builds: string[] = [];
    const snapshot = { label: "at adoption" };
    const factory = countedFactory(builds, snapshot);
    factory(undefined);
    builds.length = 0;
    const base = registerBundledTransactionBackend(factory(undefined));
    const keys = backendKeys(base);
    const trust = vi.spyOn(nativeTransactionRegistry.bundledMemberKeys, "set");
    try {
      const binding = holdBindingMembers(base);
      expect(bundledHeldBindingSource(binding)).toBe(base);
      expect(
        bundledHeldBindingSource(deriveBackend(binding, {})),
      ).toBeUndefined();
      expect(bundledHeldBindingSource(new Proxy(binding, {}))).toBeUndefined();
      expect(backendKeys(binding)).toEqual(keys);
      expect(builds).toEqual(["commands"]);
      expect(trust.mock.calls.map(([, key]) => key)).toEqual([
        "commands.execute",
        "commands.execute",
      ]);
      expect(isTrustedBundledCommandPort(binding.commands)).toBe(true);
      expect(isTrustedBundledCommandPort({ ...binding.commands })).toBe(false);
      expect(binding.commands).toBe(binding.commands);
      expect(binding.commands.execute).toBe(binding.commands.execute);

      snapshot.label = "after adoption";
      const revision: unknown = binding.lineage?.revision;
      if (typeof revision !== "function")
        throw new Error("Missing lineage probe");
      expect(isTrustedBundledMember("lineage.revision", revision)).toBe(false);
      const label: unknown = Reflect.apply(revision, undefined, []);
      expect(label).toBe("at adoption");

      const { getNode } = binding;
      expect(getNode).toBe(binding.getNode);
      expect(isTrustedBundledMember("getNode", getNode)).toBe(true);
      expect(getNode).not.toBe(base.getNode);
      expect(await getNode("graph", "Node", "absent")).toBeUndefined();
      expect(builds).toEqual(["commands", "nodes"]);
      expect(trust.mock.calls.map(([, key]) => key)).toEqual([
        "commands.execute",
        "commands.execute",
        "getNode",
        "getNode",
      ]);

      const edge = Reflect.getOwnPropertyDescriptor(binding, "getEdge");
      expect(edge).toMatchObject({
        value: binding.getEdge,
        configurable: true,
        enumerable: true,
        writable: true,
      });
      expect(edge?.value).not.toBe(base.getEdge);
      expect(isTrustedBundledMember("getEdge", edge?.value)).toBe(true);
      expect(builds).toEqual(["commands", "nodes", "edges"]);
      expect(trust.mock.calls.map(([, key]) => key)).toEqual([
        "commands.execute",
        "commands.execute",
        "getNode",
        "getNode",
        "getEdge",
        "getEdge",
      ]);
    } finally {
      trust.mockRestore();
    }
  });

  it("withholds the reusable shape from a mutable command port", () => {
    const factory = countedFactory([], { label: "" }, false);
    const binding = holdBindingMembers(
      registerBundledTransactionBackend(factory(undefined)),
    );
    expect(Object.isFrozen(binding.commands)).toBe(false);
    expect(bundledHeldBindingSource(binding)).toBeUndefined();
  });
});

const Item = defineNode("Item", { schema: z.object({ value: z.number() }) });
const links = defineEdge("links", { schema: z.object({ value: z.number() }) });
const graph = defineGraph({
  id: "lazy_binding_oracle",
  nodes: { Item: { type: Item } },
  edges: { links: { type: links, from: [Item], to: [Item] } },
});

it.each([
  { history: false, setupLimit: 10, insertLimit: 14, flushLimit: 0 },
  { history: true, setupLimit: 15, insertLimit: 7, flushLimit: 2 },
])(
  "bounds warm SQLite adoption member registrations with history=$history",
  async ({ history, setupLimit, insertLimit, flushLimit }) => {
    const { backend, db } = createLocalSqliteBackend();
    const client = (db as unknown as { $client: Database.Database }).$client;
    try {
      const [store] = await createAdapterStoreWithSchema(graph, backend, {
        history,
      });
      const { bundledMemberKeys } = nativeTransactionRegistry;
      const trust = vi.spyOn(bundledMemberKeys, "set");
      async function adopt(id?: string) {
        trust.mockClear();
        async function observe(tx: TransactionContext<typeof graph>) {
          const setup = trust.mock.calls.length;
          if (id !== undefined) {
            await tx.nodes.Item.create({ value: 1 }, { id });
          }
          return { setup, insert: trust.mock.calls.length - setup };
        }
        async function observeAdoption() {
          if (history) {
            const { result } = await store.withRecordedTransaction(db, observe);
            return result;
          }
          if ("withTransaction" in store)
            return observe(store.withTransaction(db));
          throw new Error("Expected a plain Store");
        }
        client.exec("BEGIN IMMEDIATE");
        try {
          const counts = await observeAdoption();
          client.exec("COMMIT");
          return { ...counts, total: trust.mock.calls.length };
        } finally {
          if (client.inTransaction) client.exec("ROLLBACK");
        }
      }
      try {
        // Prime the factory's group keys and the recorded write surface.
        await adopt("warm-up");
        const empty = await adopt();
        expect(empty.total).toBeLessThanOrEqual(setupLimit);

        // The first write materializes the insert group and admission
        // wrappers. Recorded flush binds its execution member separately.
        const first = await adopt("first");
        expect(trust.mock.calls.map(([, key]) => key)).not.toContainEqual(
          expect.stringMatching(/^insertEdge/),
        );
        expect(first.setup).toBeLessThanOrEqual(setupLimit);
        expect(first.insert).toBeLessThanOrEqual(insertLimit);
        expect(first.total - first.setup - first.insert).toBeLessThanOrEqual(
          flushLimit,
        );
      } finally {
        trust.mockRestore();
      }
    } finally {
      await backend.close();
    }
  },
);

it("keeps edge members lazy and shares a recorded surface across exact adoptions", async () => {
  const { backend, db } = createLocalSqliteBackend();
  try {
    const [store] = await createAdapterStoreWithSchema(graph, backend, {
      history: true,
    });
    // Prime the factory's key map before recording materialization.
    await store.nodes.Item.create({ value: 0 }, { id: "seed" });
    oracle.adoptedSurfaces.length = 0;
    const trust = vi.spyOn(nativeTransactionRegistry.bundledMemberKeys, "set");
    function expectNoEdgeMembers(): void {
      const members = trust.mock.calls.map(([, key]) => key);
      expect(members).not.toContain("getEdge");
      expect(members).not.toContain("getEdges");
    }
    const readAfterCallback = await backend
      .transactionWithNative(async (_target, native) => {
        const first = await store.withRecordedTransaction(
          native,
          async (transaction) => {
            const node = await transaction.nodes.Item.create(
              { value: 1 },
              { id: "one" },
            );
            expectNoEdgeMembers();
            return () => transaction.backend.getNode(graph.id, "Item", node.id);
          },
        );
        return first.result;
      })
      .catch((error: unknown) => {
        trust.mockRestore();
        throw error;
      });
    trust.mockClear();
    const enumerations = vi.spyOn(derivation, "backendKeys");
    await backend
      .transactionWithNative(async (_target, native) => {
        await store.withRecordedTransaction(native, async (transaction) => {
          await transaction.nodes.Item.create({ value: 2 }, { id: "two" });
          expectNoEdgeMembers();
          expect(
            enumerations.mock.calls.filter(
              ([target]) => bundledHeldBindingSource(target) !== undefined,
            ),
          ).toHaveLength(0);
          const readSurface = transaction.backend;
          expect(transaction.backend).toBe(readSurface);
          expect(typeof readSurface.getEdges).toBe("function");
          expect(trust.mock.calls.map(([, key]) => key)).toContain("getEdges");
        });
      })
      .finally(() => {
        enumerations.mockRestore();
        trust.mockRestore();
      });
    const [first, second] = oracle.adoptedSurfaces;
    expect(isBundledSurface(first ?? {})).toBe(true);
    expect(second).toBe(first);
    const statements: string[] = [];
    const detach = sqliteTap(
      (db as unknown as { $client: Database.Database }).$client,
    ).attach((statement, execute) => {
      statements.push(statement);
      return execute();
    });
    try {
      await expect(readAfterCallback()).rejects.toBeInstanceOf(Error);
      expect(statements).toEqual([]);
    } finally {
      detach();
    }
  } finally {
    await backend.close();
  }
});

const rollback = new Error("rollback the caller's transaction");
type Step = Readonly<{ value: number; edge: boolean; rollback: boolean }>;
const stepArbitrary: fc.Arbitrary<Step> = fc.record({
  value: fc.integer({ min: 0, max: 9 }),
  edge: fc.boolean(),
  rollback: fc.boolean(),
});

async function observeAdoptions(
  steps: readonly Step[],
  history: boolean,
  eager: boolean,
) {
  traceIds.begin("adoption");
  const { backend, db } = createLocalSqliteBackend();
  const adapterBackend = deriveBackend(backend, {
    adoptTransaction(native) {
      oracle.eager = eager;
      try {
        return backend.adoptTransaction(native);
      } finally {
        oracle.eager = false;
      }
    },
  });
  const events: WriteShapeEvent[] = [];
  const start = oracle.eagerBindings;
  try {
    const [store] = await createAdapterStoreWithSchema(graph, adapterBackend, {
      history,
    });
    const anchor = await store.nodes.Item.create(
      { value: 0 },
      { id: "anchor" },
    );
    recordSqliteDriver(
      (db as unknown as { $client: Database.Database }).$client,
      (event) => events.push(event),
      (): undefined => {
        // This recorder only observes the driver.
      },
    );
    for (const [index, step] of steps.entries()) {
      const id = `item-${index}`;
      try {
        await backend.transactionWithNative(async (_target, native) => {
          await store.withRecordedTransaction(native, async (transaction) => {
            const item = await transaction.nodes.Item.create(
              { value: step.value },
              { id },
            );
            await transaction.nodes.Item.update(item.id, {
              value: step.value + 1,
            });
            if (step.edge) {
              await transaction.edges.links.create(
                { kind: "Item", id: anchor.id },
                { kind: "Item", id: item.id },
                { value: step.value },
                { id: `edge-${index}` },
              );
            }
            if (step.rollback) throw rollback;
          });
        });
      } catch (error: unknown) {
        if (error !== rollback) throw error;
      }
    }
    const statements = renderWriteShape(
      { events, outcome: { status: "ok", summary: undefined } },
      [],
    );
    const nodes = await store.nodes.Item.find();
    const edges = await store.edges.links.find();
    return {
      statements,
      state: {
        nodes: nodes.map(({ id, value, meta }) => ({
          id,
          value,
          version: meta.version,
        })),
        edges: edges.map(({ id, value, fromId, toId }) => ({
          id,
          value,
          fromId,
          toId,
        })),
      },
      eagerBindings: oracle.eagerBindings - start,
    };
  } finally {
    await backend.close();
  }
}

it.each([false, true])(
  "sends the eager binding's SQL and leaves its state with history=%s",
  async (history) => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(stepArbitrary, { minLength: 1, maxLength: 5 }),
        async (tail) => {
          const steps = [
            { value: 0, edge: true, rollback: false },
            { value: 1, edge: false, rollback: true },
            ...tail,
          ];
          const fast = await observeAdoptions(steps, history, false);
          const eager = await observeAdoptions(steps, history, true);
          expect(fast.eagerBindings).toBe(0);
          expect(eager.eagerBindings).toBe(steps.length);
          expect(fast.statements).toEqual(eager.statements);
          expect(fast.state).toEqual(eager.state);
        },
      ),
      { numRuns: 10 },
    );
  },
);
