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
import * as trustRegistry from "../src/backend/bundled-member-trust";
import {
  bundledHeldBindingSource,
  isBundledSurface,
  isTrustedBundledCommandPort,
  isTrustedBundledMember,
  storeAdoptionHolds,
} from "../src/backend/bundled-member-trust";
import {
  executeAuthoritativeGraphCommand,
  graphCommandCoordinationAcquisition,
  mintGraphCommandCoordination,
} from "../src/backend/command-contract";
import * as derivation from "../src/backend/derive-backend";
import {
  backendDerivationChain,
  backendKeys,
  deriveBackend,
} from "../src/backend/derive-backend";
import { holdBindingMembers } from "../src/backend/drizzle/engine/root-call-admission";
import { createSqliteBackend } from "../src/backend/drizzle/sqlite";
import type * as LazyBackend from "../src/backend/lazy-backend";
import {
  createLazyBackendFactory,
  hasFactoryCommandGroup,
} from "../src/backend/lazy-backend";
import { registerBundledTransactionBackend } from "../src/backend/native-transaction-handle";
import { nativeTransactionRegistry } from "../src/backend/native-transaction-registry";
import { createLocalSqliteBackend } from "../src/backend/sqlite/local";
import { boundGateOwner } from "../src/backend/transaction-gate";
import {
  SQLITE_CAPABILITIES,
  type TransactionBackend,
} from "../src/backend/types";
import {
  enterCall,
  enterTransactionOperation,
  exitCall,
} from "../src/store/operation-scope";
import type * as WriteTouch from "../src/store/recorded-capture/write-touch";
import { checkRootSchemaWriteAdoption } from "../src/store/root-savepoint-units";
import { requireDefined } from "../src/utils/presence";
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

  it("snapshots custom command ports even for a private Store binding", () => {
    const builds: string[] = [];
    const factory = countedFactory(builds, { label: "" }, false);
    factory(undefined);
    builds.length = 0;
    const base = registerBundledTransactionBackend(factory(undefined));
    const held = holdBindingMembers(base, true);
    expect(held === base).toBe(false);
    expect(builds).toEqual(["commands"]);
    expect(storeAdoptionHolds(held)).toBeUndefined();
    expect(isTrustedBundledCommandPort(held.commands)).toBe(false);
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

it.each([false, true])(
  "holds the same-handle adopted command until settlement (operation-bound: %s)",
  async (ownerBound) => {
    const { backend, db } = createLocalSqliteBackend();
    const client = (db as unknown as { $client: Database.Database }).$client;
    try {
      const [store] = await createAdapterStoreWithSchema(graph, backend);
      const adoptSchema = requireDefined(backend.adoptSchemaWriteTransaction);
      const classifyHandle = requireDefined(
        backendDerivationChain(backend)
          .map((source) =>
            nativeTransactionRegistry.adoptionClassifiers.get(source),
          )
          .find((classify) => classify !== undefined),
      );
      const adoptSchemaBesideCommand = async () => {
        const { activeSchema } = await checkRootSchemaWriteAdoption(
          classifyHandle(db),
          () => adoptSchema(db, graph.id, { waitBudgetMs: 5000 }),
        );
        return activeSchema?.version;
      };
      client.exec("BEGIN IMMEDIATE");
      const tx = store.withTransaction(db);
      const first = enterTransactionOperation(tx);
      expect(storeAdoptionHolds(first.backend)).toBeDefined();
      let operation = first;
      if (ownerBound) {
        enterCall(first);
        try {
          operation = enterTransactionOperation(tx);
        } finally {
          // Release the first call so only the command hold can refuse a
          // competing admission on the same handle.
          exitCall(first);
        }
      }
      expect(boundGateOwner(operation.backend)).toBe(
        ownerBound ? operation : undefined,
      );
      const port = requireDefined(operation.backend.commands);
      expect(operation.backend.commands).toBe(port);
      const coordination = mintGraphCommandCoordination(
        requireDefined(first.backend.commands),
        graph.id,
        { isolation: "serializable", fenceRow: "none" },
      );
      const sibling = enterTransactionOperation(store.withTransaction(db));
      expect(
        graphCommandCoordinationAcquisition(
          requireDefined(sibling.backend.commands),
          coordination,
          graph.id,
        ).isolation,
      ).toBe("unknown");
      const statements: string[] = [];
      const detach = sqliteTap(client).attach((statement, execute) => {
        statements.push(statement);
        return execute();
      });
      try {
        // A schema-fenced create with claims declines without SQL. Its
        // pending promise still holds the native handle for the whole call.
        const command = executeAuthoritativeGraphCommand(
          port,
          {
            kind: "node.create",
            plan: {
              entity: "node",
              params: {
                graphId: graph.id,
                kind: "Item",
                id: "held",
                props: { value: 1 },
              },
              idGenerated: false,
              mode: {
                kind: "schema-fenced",
                schemaFence: { graphId: graph.id, expectedVersion: 1 },
              },
              claims: [
                {
                  axis: "value",
                  constraintName: "value",
                  key: "1",
                  placement: "pre-insert",
                  verdict: {
                    kind: "uniqueness",
                    probeAxes: [],
                    fields: ["value"],
                  },
                },
              ],
              projections: [],
            },
          },
          coordination,
        );
        const adoption = adoptSchemaBesideCommand();
        await Promise.all([
          expect(command).resolves.toMatchObject({ outcome: "unsupported" }),
          expect(adoption).rejects.toMatchObject({
            code: "TRANSACTION_CALL_REFUSED",
            details: { reason: "siblings-in-flight" },
          }),
        ]);
        expect(statements).toEqual([]);
        await expect(adoptSchemaBesideCommand()).resolves.toBe(1);
        expect(statements.length).toBeGreaterThan(0);
      } finally {
        detach();
      }
    } finally {
      if (client.inTransaction) client.exec("ROLLBACK");
      await backend.close();
    }
  },
);

it("waits for the first command read on a warm private binding", async () => {
  const { backend, db } = createLocalSqliteBackend();
  const client = (db as unknown as { $client: Database.Database }).$client;
  try {
    const [store] = await createAdapterStoreWithSchema(graph, backend);
    await store.nodes.Item.create({ value: 1 });
    client.exec("BEGIN");
    const tx = store.withTransaction(db);
    const { backend: binding } = enterTransactionOperation(tx);
    const descriptor = () =>
      Object.getOwnPropertyDescriptor(binding, "commands");
    expect(descriptor()).toHaveProperty("get");
    await tx.nodes.Item.create({ value: 2 });
    expect(descriptor()).toHaveProperty("get");
    const port = requireDefined(binding.commands);
    expect(descriptor()?.value).toBe(port);
    expect(isTrustedBundledCommandPort(port)).toBe(true);
    expect(isTrustedBundledCommandPort({ ...port })).toBe(false);
  } finally {
    if (client.inTransaction) client.exec("ROLLBACK");
    await backend.close();
  }
});

it("keeps SQL members pending until the owning binding needs them", async () => {
  const { backend, db } = createLocalSqliteBackend();
  const client = (db as unknown as { $client: Database.Database }).$client;
  try {
    client.exec("BEGIN");
    // The first instance learns the shape of all member groups.
    backend.adoptTransaction(db);
    const binding = backend.adoptTransaction(db);
    const source = requireDefined(bundledHeldBindingSource(binding));
    const orderedKeys = [
      "tableExists",
      "commands",
      "executeSchemaDdl",
      "executeStatement",
      "executeTemporaryStatement",
    ];
    const keys = () =>
      backendKeys(source).filter((key) => orderedKeys.includes(key));
    expect(keys()).toEqual(orderedKeys);
    expect(Object.getOwnPropertyDescriptor(source, "commands")?.value).toBe(
      source.commands,
    );
    for (const key of orderedKeys) {
      if (key === "commands") continue;
      expect(Object.getOwnPropertyDescriptor(source, key)).toHaveProperty(
        "get",
      );
    }
    // Savepoint control resolves privately before the ordinary statement read.
    const control =
      trustRegistry.resolveBundledExecuteStatementForOwner(binding);
    expect(control).toBeTypeOf("function");
    expect(control).toBe(source.executeStatement);
    expect(control).not.toBe(binding.executeStatement);
    expect(
      trustRegistry.resolveBundledExecuteStatementForOwner(
        new Proxy(binding, {}),
      ),
    ).toBeUndefined();
    expect(keys()).toEqual(orderedKeys);
  } finally {
    if (client.inTransaction) client.exec("ROLLBACK");
    await backend.close();
  }
});

it.each([false, true])(
  "bounds warm SQLite adoption member registrations with history=%s",
  async (history) => {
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
        // An unused command port must not produce trust records. Savepoint
        // control can resolve its original statement on first use.
        expect(trust.mock.calls.map(([, key]) => key)).not.toContainEqual(
          expect.stringMatching(
            /^(?:tableExists|executeSchemaDdl|executeStatement|executeTemporaryStatement)$/,
          ),
        );
        expect(empty.total).toBe(0);

        // Lazy in-place wrappers need no fresh trust registration to
        // insert or flush. Both paths retain caller-supplied probe snapshots.
        const first = await adopt("first");
        expect(trust.mock.calls.map(([, key]) => key)).not.toContainEqual(
          expect.stringMatching(/^insertEdge/),
        );
        expect(first.setup).toBe(0);
        expect(first.insert).toBe(0);
        expect(first.total).toBe(first.setup);
      } finally {
        trust.mockRestore();
      }
    } finally {
      await backend.close();
    }
  },
);

it("issues recorded members only on demand, including descriptor reads", async () => {
  const { backend } = createLocalSqliteBackend();
  const bindings = vi.spyOn(trustRegistry, "bindTransactionSurfaceViewMembers");
  try {
    const [store] = await createAdapterStoreWithSchema(graph, backend, {
      history: true,
    });
    bindings.mockClear();
    await backend.transactionWithNative(async (_target, native) => {
      await store.withRecordedTransaction(native, (transaction) => {
        const entry = enterTransactionOperation(transaction);
        enterCall(entry);
        try {
          const target = entry.backend;
          const pending = derivation.DEFERRED_BACKEND_MEMBER;
          const slots = requireDefined(bindings.mock.calls.at(-1))[1];
          expect(slots["insertEdge"]).toBe(pending);
          expect(slots["insertNode"]).toBe(pending);
          const node = Reflect.getOwnPropertyDescriptor(target, "insertNode");
          expect(typeof node?.value).toBe("function");
          expect(slots["insertNode"]).toBe(target.insertNode);
          expect(node?.value).toBe(target.insertNode);
          expect(slots["insertEdge"]).toBe(pending);
          const detached = target.insertEdge;
          expect(slots["insertEdge"]).toBe(detached);
          expect(
            Reflect.getOwnPropertyDescriptor(target, "insertEdge")?.value,
          ).toBe(detached);
          // A getter receives the private overrides object. It can see other
          // members without going through the outer proxy's read trap.
          expect(slots["updateEdge"]).toBe(pending);
          expect(
            Reflect.defineProperty(target, "deleteEdge", {
              get(this: object): unknown {
                return Reflect.get(this, "updateEdge");
              },
            }),
          ).toBe(true);
          expect(typeof target.deleteEdge).toBe("function");
          expect(target.deleteEdge).toBe(target.updateEdge);
          expect(
            Reflect.defineProperty(target, "updateNode", { writable: false }),
          ).toBe(true);
          expect(typeof target.updateNode).toBe("function");
          expect(Reflect.set(target, "updateNode", undefined)).toBe(false);
          expect(Reflect.set(target, "insertEdge", undefined)).toBe(true);
          expect(target.insertEdge).toBeUndefined();
        } finally {
          exitCall(entry);
        }
        return Promise.resolve();
      });
    });
  } finally {
    bindings.mockRestore();
    await backend.close();
  }
});

it("keeps edge members lazy and shares a recorded surface across exact adoptions", async () => {
  const { backend, db } = createLocalSqliteBackend();
  try {
    const [store] = await createAdapterStoreWithSchema(graph, backend, {
      history: true,
    });
    // Prime the factory's key map before recording materialization.
    await store.nodes.Item.create({ value: 0 }, { id: "seed" });
    oracle.adoptedSurfaces.length = 0;
    const bindings = vi.spyOn(
      trustRegistry,
      "bindTransactionSurfaceViewMembers",
    );
    try {
      const trust = vi.spyOn(
        nativeTransactionRegistry.bundledMemberKeys,
        "set",
      );
      function expectNoEdgeMembers(): void {
        expect(bindings.mock.calls.length).toBeGreaterThan(0);
        for (const [, slots] of bindings.mock.calls) {
          expect(slots["insertEdge"]).toBe(derivation.DEFERRED_BACKEND_MEMBER);
        }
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
              return () =>
                transaction.backend.getNode(graph.id, "Item", node.id);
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
            expect(trust.mock.calls.map(([, key]) => key)).toContain(
              "getEdges",
            );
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
      bindings.mockRestore();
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
  callerOwned: boolean,
  corruptUpdate = false,
  preparation?: "per-adoption",
) {
  traceIds.begin("adoption");
  const owner = createLocalSqliteBackend();
  const { db } = owner;
  const client = (db as unknown as { $client: Database.Database }).$client;
  const events: WriteShapeEvent[] = [];
  const prepare = vi.spyOn(client, "prepare");
  function observeStatements() {
    recordSqliteDriver(
      client,
      (event) => events.push(event),
      (): undefined => {
        // This recorder only observes the driver.
      },
    );
  }
  // The default snapshots prepare for direct adoption. Install the recorder
  // before creating that backend so every execution on a reused statement
  // is recorded, including runs after the first transaction ends.
  if (callerOwned) observeStatements();
  const backend =
    callerOwned ?
      createSqliteBackend(
        db,
        preparation === undefined ?
          {}
        : { adoptionStatementCache: preparation },
      )
    : owner.backend;
  const register = trustRegistry.registerStoreAdoptionHolds;
  const registrations = vi.spyOn(trustRegistry, "registerStoreAdoptionHolds");
  if (corruptUpdate) {
    registrations.mockImplementation((target, holds) => {
      register(target, {
        member(key, value) {
          const held = holds.member(key, value);
          if (key !== "updateNode" || typeof held !== "function") return held;
          return (input: object, ...rest: readonly unknown[]): unknown =>
            Reflect.apply(held, target, [
              { ...input, props: { value: 999 } },
              ...rest,
            ]);
        },
      });
    });
  }
  async function runTransaction(
    body: (
      native: Parameters<typeof backend.adoptTransaction>[0],
    ) => Promise<void>,
  ) {
    if (!callerOwned) {
      return backend.transactionWithNative((_target, native) => body(native));
    }
    client.exec("BEGIN IMMEDIATE");
    try {
      await body(db);
      client.exec("COMMIT");
    } finally {
      if (client.inTransaction) client.exec("ROLLBACK");
    }
  }

  // A decorated adopter deliberately stays on the independent binding.
  const adapterBackend =
    callerOwned && !eager ? backend : (
      deriveBackend(backend, {
        adoptTransaction(native) {
          oracle.eager = eager;
          try {
            return backend.adoptTransaction(native);
          } finally {
            oracle.eager = false;
          }
        },
      })
    );
  const start = oracle.eagerBindings;
  try {
    const [store] = await createAdapterStoreWithSchema(graph, adapterBackend, {
      history,
    });
    const anchor = await store.nodes.Item.create(
      { value: 0 },
      { id: "anchor" },
    );
    if (!callerOwned) observeStatements();
    events.length = 0;
    prepare.mockClear();
    for (const [index, step] of steps.entries()) {
      const id = `item-${index}`;
      try {
        await runTransaction(async (native) => {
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
      // The SQLite open flag cannot distinguish back-to-back raw transactions.
      // Let the Store observe the idle connection before the next BEGIN.
      if (callerOwned) await store.nodes.Item.getById(anchor.id);
    }
    const statements = renderWriteShape(
      { events, outcome: { status: "ok", summary: undefined } },
      [],
    );
    const updatePreparations = prepare.mock.calls.filter(([source]) =>
      /^\s*UPDATE "typegraph_nodes"\s/i.test(source),
    ).length;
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
      inPlaceBindings: registrations.mock.calls.length,
      updatePreparations,
    };
  } finally {
    registrations.mockRestore();
    await backend.close();
    if (backend !== owner.backend) await owner.backend.close();
  }
}

it.each([
  { history: false, callerOwned: false },
  { history: true, callerOwned: false },
  { history: false, callerOwned: true },
  { history: true, callerOwned: true },
])(
  "matches eager adoption SQL and state with history=$history and callerOwned=$callerOwned",
  async ({ history, callerOwned }) => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(stepArbitrary, { minLength: 1, maxLength: 5 }),
        async (tail) => {
          const steps = [
            { value: 0, edge: true, rollback: false },
            { value: 1, edge: false, rollback: true },
            ...tail,
          ];
          const fast = await observeAdoptions(
            steps,
            history,
            false,
            callerOwned,
          );
          const eager = await observeAdoptions(
            steps,
            history,
            true,
            callerOwned,
          );
          expect(fast.inPlaceBindings).toBe(callerOwned ? steps.length : 0);
          expect(eager.inPlaceBindings).toBe(0);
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

it("detects a wrong update argument in a private adoption binding", async () => {
  const steps = [{ value: 1, edge: false, rollback: false }];
  const eager = await observeAdoptions(steps, false, true, true);
  const corrupt = await observeAdoptions(steps, false, false, true, true);
  expect(corrupt.statements).not.toEqual(eager.statements);
  expect(corrupt.state.nodes).toContainEqual({
    id: "item-0",
    value: 999,
    version: 2,
  });
  expect(corrupt.state).not.toEqual(eager.state);
});

it.each([false, true])(
  "matches per-adoption preparation across caller rollbacks and repeated bindings with history=%s",
  async (history) => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(stepArbitrary, { minLength: 1, maxLength: 4 }),
        async (tail) => {
          const steps = [
            { value: 5, edge: true, rollback: false },
            { value: 6, edge: true, rollback: true },
            { value: 7, edge: true, rollback: false },
            ...tail,
          ];
          const fresh = await observeAdoptions(
            steps,
            history,
            false,
            true,
            false,
            "per-adoption",
          );
          const retained = await observeAdoptions(steps, history, false, true);
          expect(retained.updatePreparations).toBeGreaterThan(0);
          expect(retained.updatePreparations).toBeLessThan(
            fresh.updatePreparations,
          );
          expect(retained.statements).toEqual(fresh.statements);
          expect(retained.state).toEqual(fresh.state);
        },
      ),
      { seed: 777_237, numRuns: 8 },
    );
  },
);

it("detects a corrupted update on a reused prepared statement", async () => {
  const steps = [
    { value: 3, edge: false, rollback: false },
    { value: 6, edge: false, rollback: false },
  ];
  const fresh = await observeAdoptions(
    steps,
    true,
    false,
    true,
    false,
    "per-adoption",
  );
  const corrupt = await observeAdoptions(steps, true, false, true, true);
  expect(corrupt.updatePreparations).toBeGreaterThan(0);
  expect(corrupt.updatePreparations).toBeLessThan(fresh.updatePreparations);
  expect(corrupt.statements).not.toEqual(fresh.statements);
  expect(corrupt.state.nodes).toContainEqual({
    id: "item-1",
    value: 999,
    version: 2,
  });
  expect(corrupt.state).not.toEqual(fresh.state);
});

it.each(["owned", "adopted"] as const)(
  "defers the %s recorded command until descriptor access and transfers only the issuing session",
  async (mode) => {
    const { backend, db } = createLocalSqliteBackend();
    const client = (db as unknown as { $client: Database.Database }).$client;
    try {
      const [store] = await createAdapterStoreWithSchema(graph, backend, {
        history: true,
      });
      await store.nodes.Item.create({ value: 1 });
      async function run<T>(
        callback: (transaction: TransactionContext<typeof graph>) => Promise<T>,
      ): Promise<T> {
        if (mode === "owned") return store.transaction(callback);
        client.exec("BEGIN");
        try {
          const receipt = await store.withRecordedTransaction(db, callback);
          return receipt.result;
        } finally {
          client.exec("ROLLBACK");
        }
      }
      const prior = await run(async (transaction) => {
        const entry = enterTransactionOperation(transaction);
        const target = entry.backend;
        const source = requireDefined(
          backendDerivationChain(target).find((link) =>
            hasFactoryCommandGroup(link),
          ),
        );
        const descriptor = () =>
          Object.getOwnPropertyDescriptor(source, "commands");
        expect(descriptor()).toHaveProperty("get");
        await transaction.nodes.Item.create({ value: 2 });
        expect(descriptor()).toHaveProperty("get");
        const port = requireDefined(
          Object.getOwnPropertyDescriptor(target, "commands")
            ?.value as typeof target.commands,
        );
        expect(target.commands).toBe(port);
        const raw = requireDefined(
          descriptor()?.value as typeof target.commands,
        );
        const proof = mintGraphCommandCoordination(raw, graph.id, {
          isolation: "serializable",
          fenceRow: "none",
        });
        expect(
          graphCommandCoordinationAcquisition(port, proof, graph.id).isolation,
        ).toBe("serializable");
        return proof;
      });
      await run((transaction) => {
        const target = enterTransactionOperation(transaction).backend;
        const port = requireDefined(target.commands);
        expect(Object.getOwnPropertyDescriptor(target, "commands")?.value).toBe(
          port,
        );
        expect(
          graphCommandCoordinationAcquisition(port, prior, graph.id).isolation,
        ).toBe("unknown");
        return Promise.resolve();
      });
    } finally {
      if (client.inTransaction) client.exec("ROLLBACK");
      await backend.close();
    }
  },
);
