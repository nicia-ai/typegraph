import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  createStoreWithSchema,
  defineEdge,
  defineGraph,
  defineNode,
  type EdgeId,
  KindNotFoundError,
  type NodeId,
  ValidationError,
} from "../../../src";
import {
  type RecordedInstant,
  recordedInstantRevision,
} from "../../../src/core";
import { RECORDED_MAX_REVISION } from "../../../src/core/temporal";
import {
  EndpointPairError,
  TransactionClosedError,
} from "../../../src/errors-entry";
import { createSqlSchema } from "../../../src/query/compiler/schema";
import { sql, type SqlFragment } from "../../../src/query/sql-fragment";
import { asCompiledRowsSql } from "../../../src/query/sql-intent";
import { STORE_RUNTIME } from "../../../src/store/runtime-port";
import type { TransactionReceipt } from "../../../src/store-entry";
import { requireDefined } from "../../../src/utils/presence";
import { recordedRevisionFromDriver } from "../../test-utils";
import {
  type HistoryIntegrationStore,
  type IntegrationStore,
  integrationTestGraph,
} from "./fixtures";
import { type IntegrationTestContext } from "./test-context";

type RecordedFromRow = Readonly<{ recorded_from: unknown }>;

type RecordedSqlStore = HistoryIntegrationStore | IntegrationStore;

function missingPersonId(
  id: string,
): NodeId<typeof integrationTestGraph.nodes.Person.type> {
  return id as NodeId<typeof integrationTestGraph.nodes.Person.type>;
}

/**
 * Local graph for the full write-surface count test: a uniqueness constraint
 * (for the `getOrCreateByConstraint` variants) and `onDelete: "cascade"` (to
 * pin that cascade-removed edges do not appear in the receipt).
 */
const ReceiptEntity = defineNode("ReceiptEntity", {
  schema: z.object({ name: z.string(), slot: z.string() }),
});

const receiptLinks = defineEdge("receiptLinks", {
  schema: z.object({ label: z.string() }),
});

const receiptSurfaceGraph = defineGraph({
  id: "receipt_surface",
  nodes: {
    ReceiptEntity: {
      type: ReceiptEntity,
      onDelete: "cascade",
      unique: [
        {
          name: "entity_slot",
          fields: ["slot"],
          scope: "kind",
          collation: "binary",
        },
      ],
    },
  },
  edges: {
    receiptLinks: {
      type: receiptLinks,
      from: [ReceiptEntity],
      to: [ReceiptEntity],
      cardinality: "many",
    },
  },
});

const OtherEntity = defineNode("OtherEntity", {
  schema: z.object({ name: z.string() }),
});
const dynamicPairGraph = defineGraph({
  id: "dynamic_pairs",
  nodes: {
    ReceiptEntity: { type: ReceiptEntity },
    OtherEntity: { type: OtherEntity },
  },
  edges: {
    receiptLinks: {
      type: receiptLinks,
      from: [ReceiptEntity, OtherEntity],
      to: { ReceiptEntity: [ReceiptEntity], OtherEntity: [OtherEntity] },
    },
  },
});

function entityId(id: string): NodeId<typeof ReceiptEntity> {
  return id as NodeId<typeof ReceiptEntity>;
}

function linkId(id: string): EdgeId<typeof receiptLinks> {
  return id as EdgeId<typeof receiptLinks>;
}

function requireRecordedInstant(
  instant: RecordedInstant | undefined,
  message: string,
): RecordedInstant {
  expect(instant).toBeDefined();
  if (instant === undefined) throw new Error(message);
  return instant;
}

/** A promise plus its resolver, for holding a `measure` scope open. */
function createDeferred(): Readonly<{
  promise: Promise<void>;
  resolve: () => void;
}> {
  let resolve!: () => void;
  const promise = new Promise<void>((resolveFunction) => {
    resolve = resolveFunction;
  });
  return { promise, resolve };
}

async function createHistoryStore(
  context: IntegrationTestContext,
): Promise<HistoryIntegrationStore> {
  return context.createHistoryStore(integrationTestGraph);
}

async function readOpenRecordedFrom(
  store: RecordedSqlStore,
  table: SqlFragment,
  kind: string,
  id: string,
): Promise<number> {
  const backend = store[STORE_RUNTIME].backend;
  const rows = await backend.execute<RecordedFromRow>(
    asCompiledRowsSql(sql`
      SELECT recorded_from
      FROM ${table}
      WHERE graph_id = ${store.graphId}
        AND kind = ${kind}
        AND id = ${id}
        AND recorded_to = ${RECORDED_MAX_REVISION}
    `),
  );
  const row = rows[0];
  if (row === undefined) {
    throw new Error(`No open recorded row for ${kind}:${id}`);
  }
  return recordedRevisionFromDriver(row.recorded_from);
}

async function readOpenRecordedNodeFrom(
  store: RecordedSqlStore,
  kind: string,
  id: string,
): Promise<number> {
  return readOpenRecordedFrom(
    store,
    createSqlSchema(store[STORE_RUNTIME].backend.tableNames).recordedNodesTable,
    kind,
    id,
  );
}

async function readOpenRecordedEdgeFrom(
  store: RecordedSqlStore,
  kind: string,
  id: string,
): Promise<number> {
  return readOpenRecordedFrom(
    store,
    createSqlSchema(store[STORE_RUNTIME].backend.tableNames).recordedEdgesTable,
    kind,
    id,
  );
}

/**
 * `[first]`, whose first item appends `extra` to the array the first time
 * its `key` is read: an input a bulk write reads while it maps or checks its
 * items grows by one during the call.
 */
function growingItems<T extends object>(
  first: T,
  key: keyof T & string,
  extra: T,
): T[] {
  const items: T[] = [];
  let grown = false;
  const value = first[key];
  const item = { ...first };
  Object.defineProperty(item, key, {
    enumerable: true,
    get() {
      if (!grown) {
        grown = true;
        items.push(extra);
      }
      return value;
    },
  });
  items.push(item);
  return items;
}

/**
 * `[first]`, whose element at index 0 is an accessor that appends `extra`
 * the first time it is read: an id list that grows by one during the call.
 */
function growingIds<T>(first: T, extra: T): T[] {
  const ids: T[] = [];
  let grown = false;
  Object.defineProperty(ids, 0, {
    enumerable: true,
    configurable: true,
    get() {
      if (!grown) {
        grown = true;
        ids.push(extra);
      }
      return first;
    },
  });
  return ids;
}

export function registerTransactionReceiptIntegrationTests(
  context: IntegrationTestContext,
): void {
  describe("transaction receipts", () => {
    it("counts completed write intents by kind", async () => {
      const store = context.getStore();

      const outcome = await store.transactionWithReceipt(async (tx) => {
        const alice = await tx.nodes.Person.create({ name: "Alice" });
        const bob = await tx.nodes.Person.create({ name: "Bob" });
        await tx.nodes.Company.create({ name: "Acme" });
        await tx.nodes.Person.update(alice.id, { age: 31 });
        await tx.nodes.Person.delete(missingPersonId("absent-person"));
        await tx.nodes.Person.bulkCreate([
          { props: { name: "Carol" } },
          { props: { name: "Dana" } },
        ]);
        await tx.nodes.Person.bulkCreate([]);

        await tx.edges.knows.create(alice, bob, { since: "2020" });
        await tx.edges.knows.bulkCreate([
          { from: alice, to: bob, props: { since: "2021" } },
          { from: bob, to: alice, props: { since: "2022" } },
        ]);
        await tx.edges.knows.bulkCreate([]);

        return "done";
      });

      expect(outcome.result).toBe("done");
      expect(outcome.receipt.writes.nodes).toEqual({
        Person: 6,
        Company: 1,
      });
      expect(outcome.receipt.writes.edges).toEqual({ knows: 3 });
      expect(outcome.receipt.writes.total).toBe(10);
      expect(outcome.receipt.recorded).toBeUndefined();
    });

    it("counts getOrCreateByEndpoints on an existing edge as one intent", async () => {
      const store = context.getStore();
      const { alice, bob } = await store.transaction(async (tx) => {
        const alice = await tx.nodes.Person.create({ name: "Alice" });
        const bob = await tx.nodes.Person.create({ name: "Bob" });
        await tx.edges.knows.getOrCreateByEndpoints(alice, bob, {
          since: "2020",
        });
        return { alice, bob };
      });

      const outcome = await store.transactionWithReceipt(async (tx) =>
        tx.edges.knows.getOrCreateByEndpoints(alice, bob, { since: "2020" }),
      );

      expect(outcome.result.action).toBe("found");
      expect(outcome.receipt.writes.nodes).toEqual({});
      expect(outcome.receipt.writes.edges).toEqual({ knows: 1 });
      expect(outcome.receipt.writes.total).toBe(1);
    });

    it("counts every write method on the collection surface", async () => {
      const [store] = await createStoreWithSchema(
        receiptSurfaceGraph,
        context.getStore().backend,
      );

      const outcome = await store.transactionWithReceipt(async (tx) => {
        const nodes = tx.nodes.ReceiptEntity;
        const nodeA = await nodes.create({ name: "a", slot: "a" });
        const nodeB = await nodes.createFromRecord({ name: "b", slot: "b" });
        await nodes.update(nodeA.id, { name: "a2" });
        await nodes.upsertById("u1", { name: "u1", slot: "u1" });
        const nodeU2 = await nodes.upsertByIdFromRecord("u2", {
          name: "u2",
          slot: "u2",
        });
        const [nodeC, nodeD] = await nodes.bulkCreate([
          { props: { name: "c", slot: "c" } },
          { props: { name: "d", slot: "d" } },
        ]);
        if (nodeC === undefined || nodeD === undefined) {
          throw new Error("bulkCreate did not return the created nodes");
        }
        await nodes.bulkUpsertById([
          { id: "u1", props: { name: "u1b", slot: "u1" } },
          { id: "u3", props: { name: "u3", slot: "u3" } },
        ]);
        await nodes.bulkInsert([
          { props: { name: "n5", slot: "n5" }, id: "n5" },
          { props: { name: "n6", slot: "n6" }, id: "n6" },
        ]);
        await nodes.getOrCreateByConstraint("entity_slot", {
          name: "g",
          slot: "g",
        });
        // The one method whose bulk input is the SECOND argument.
        await nodes.bulkGetOrCreateByConstraint("entity_slot", [
          { props: { name: "h", slot: "h" } },
          { props: { name: "a-again", slot: "a" } },
        ]);
        await nodes.delete(nodeU2.id);
        await nodes.hardDelete(entityId("u3"));
        await nodes.bulkDelete([entityId("n5"), entityId("n6")]);

        const edges = tx.edges.receiptLinks;
        const edge1 = await edges.create(nodeA, nodeB, { label: "e1" });
        await edges.update(edge1.id, { label: "e1b" });
        await edges.getOrCreateByEndpoints(nodeA, nodeC, { label: "e2" });
        const [edge3, edge4] = await edges.bulkCreate([
          { from: nodeA, to: nodeD, props: { label: "e3" } },
          { from: nodeB, to: nodeC, props: { label: "e4" } },
        ]);
        if (edge3 === undefined || edge4 === undefined) {
          throw new Error("bulkCreate did not return the created edges");
        }
        await edges.bulkUpsertById([
          {
            id: linkId("be1"),
            from: nodeA,
            to: nodeB,
            props: { label: "be1" },
          },
          {
            id: linkId("be2"),
            from: nodeC,
            to: nodeD,
            props: { label: "be2" },
          },
        ]);
        await edges.bulkInsert([
          { from: nodeD, to: nodeA, props: { label: "e5" } },
          { from: nodeD, to: nodeB, props: { label: "e6" } },
        ]);
        await edges.bulkGetOrCreateByEndpoints([
          { from: nodeB, to: nodeD, props: { label: "e7" } },
          { from: nodeC, to: nodeA, props: { label: "e8" } },
        ]);
        await edges.delete(edge1.id);
        await edges.hardDelete(edge3.id);
        await edges.bulkDelete([edge4.id, linkId("be1")]);
        await edges.bulkHardDelete([edge4.id, linkId("be2")]);
      });

      // Node intents: create 1 + createFromRecord 1 + update 1 + upsertById 1
      // + upsertByIdFromRecord 1 + bulkCreate 2 + bulkUpsertById 2
      // + bulkInsert 2 + getOrCreateByConstraint 1
      // + bulkGetOrCreateByConstraint 2 + delete 1 + hardDelete 1
      // + bulkDelete 2 = 18.
      expect(outcome.receipt.writes.nodes).toEqual({ ReceiptEntity: 18 });
      // Edge intents: create 1 + update 1 + getOrCreateByEndpoints 1
      // + bulkCreate 2 + bulkUpsertById 2 + bulkInsert 2
      // + bulkGetOrCreateByEndpoints 2 + delete 1 + hardDelete 1
      // + bulkDelete 2 + bulkHardDelete 2 = 17.
      expect(outcome.receipt.writes.edges).toEqual({ receiptLinks: 17 });
      expect(outcome.receipt.writes.total).toBe(35);
    });

    it("counts a bulk write by the items it wrote when reading an item grows its input", async () => {
      const [store] = await createStoreWithSchema(
        receiptSurfaceGraph,
        context.getStore().backend,
      );
      const seeded = await store.nodes.ReceiptEntity.bulkCreate([
        { props: { name: "s1", slot: "s1" }, id: "s1" },
        { props: { name: "s2", slot: "s2" }, id: "s2" },
        { props: { name: "s3", slot: "s3" }, id: "s3" },
        { props: { name: "s4", slot: "s4" }, id: "s4" },
      ]);
      const s1 = requireDefined(seeded[0]);
      const s2 = requireDefined(seeded[1]);
      const s3 = requireDefined(seeded[2]);
      const s4 = requireDefined(seeded[3]);
      await store.edges.receiptLinks.bulkCreate([
        { id: "k1", from: s1, to: s2, props: { label: "k1" } },
        { id: "k2", from: s2, to: s3, props: { label: "k2" } },
        { id: "k3", from: s3, to: s4, props: { label: "k3" } },
        { id: "k4", from: s4, to: s1, props: { label: "k4" } },
      ]);
      type Tx = Parameters<
        Parameters<typeof store.transactionWithReceipt>[0]
      >[0];
      const nodeCount = (tx: Tx) => tx.nodes.ReceiptEntity.count();
      const edgeCount = (tx: Tx) => tx.edges.receiptLinks.count();
      // Each write and how many rows it wrote: the change in a live count,
      // or the rows a write that changes no count returns.
      const writes: Readonly<
        Record<
          string,
          Readonly<{
            write: (tx: Tx) => Promise<unknown>;
            rows?: (tx: Tx) => Promise<number>;
          }>
        >
      > = {
        "nodes.bulkCreate": {
          write: (tx) =>
            tx.nodes.ReceiptEntity.bulkCreate(
              growingItems({ props: { name: "c1", slot: "c1" } }, "props", {
                props: { name: "c2", slot: "c2" },
              }),
            ),
          rows: nodeCount,
        },
        "nodes.bulkInsert": {
          write: (tx) =>
            tx.nodes.ReceiptEntity.bulkInsert(
              growingItems({ props: { name: "i1", slot: "i1" } }, "props", {
                props: { name: "i2", slot: "i2" },
              }),
            ),
          rows: nodeCount,
        },
        "nodes.bulkUpsertById": {
          write: (tx) =>
            tx.nodes.ReceiptEntity.bulkUpsertById(
              growingItems(
                { id: "u1", props: { name: "u1", slot: "u1" } },
                "props",
                { id: "u2", props: { name: "u2", slot: "u2" } },
              ),
            ),
          rows: nodeCount,
        },
        "nodes.bulkGetOrCreateByConstraint": {
          write: (tx) =>
            tx.nodes.ReceiptEntity.bulkGetOrCreateByConstraint(
              "entity_slot",
              growingItems({ props: { name: "g1", slot: "g1" } }, "props", {
                props: { name: "g2", slot: "g2" },
              }),
            ),
          rows: nodeCount,
        },
        "nodes.bulkReplaceById": {
          write: async (tx) => {
            const replaced = await tx.nodes.ReceiptEntity.bulkReplaceById(
              growingItems(
                { id: "s1", props: { name: "r1", slot: "s1" } },
                "props",
                { id: "s2", props: { name: "r2", slot: "s2" } },
              ),
            );
            return replaced.length;
          },
        },
        "edges.bulkCreate": {
          write: (tx) =>
            tx.edges.receiptLinks.bulkCreate(
              growingItems(
                { from: s1, to: s3, props: { label: "e1" } },
                "props",
                { from: s2, to: s4, props: { label: "e2" } },
              ),
            ),
          rows: edgeCount,
        },
        "edges.bulkInsert": {
          write: (tx) =>
            tx.edges.receiptLinks.bulkInsert(
              growingItems(
                { from: s1, to: s3, props: { label: "e3" } },
                "props",
                { from: s2, to: s4, props: { label: "e4" } },
              ),
            ),
          rows: edgeCount,
        },
        "edges.bulkUpsertById": {
          write: (tx) =>
            tx.edges.receiptLinks.bulkUpsertById(
              growingItems(
                { id: linkId("v1"), from: s1, to: s3, props: { label: "v1" } },
                "props",
                { id: linkId("v2"), from: s2, to: s4, props: { label: "v2" } },
              ),
            ),
          rows: edgeCount,
        },
        "edges.bulkGetOrCreateByEndpoints": {
          write: (tx) =>
            tx.edges.receiptLinks.bulkGetOrCreateByEndpoints(
              growingItems(
                { from: s1, to: s4, props: { label: "o1" } },
                "props",
                { from: s3, to: s1, props: { label: "o2" } },
              ),
            ),
          rows: edgeCount,
        },
        "edges.bulkDelete": {
          write: (tx) =>
            tx.edges.receiptLinks.bulkDelete(
              growingIds(linkId("k1"), linkId("k2")),
            ),
          rows: edgeCount,
        },
        "edges.bulkHardDelete": {
          write: (tx) =>
            tx.edges.receiptLinks.bulkHardDelete(
              growingIds(linkId("k3"), linkId("k4")),
            ),
          rows: edgeCount,
        },
        "nodes.bulkDelete": {
          write: (tx) =>
            tx.nodes.ReceiptEntity.bulkDelete(
              growingIds(entityId("s1"), entityId("s2")),
            ),
          rows: nodeCount,
        },
        "nodes.bulkHardDelete": {
          write: (tx) =>
            tx.nodes.ReceiptEntity.bulkHardDelete(
              growingIds(entityId("s3"), entityId("s4")),
            ),
          rows: nodeCount,
        },
      };
      const observed: Record<string, unknown> = {};
      for (const [name, { write, rows }] of Object.entries(writes)) {
        const { receipt } = await store.transactionWithReceipt(async (tx) => {
          const before = rows === undefined ? 0 : await rows(tx);
          const returned = await write(tx);
          const after = rows === undefined ? 0 : await rows(tx);
          observed[name] = {
            written: rows === undefined ? returned : Math.abs(after - before),
          };
        });
        observed[name] = {
          ...(observed[name] as object),
          counted: receipt.writes.total,
        };
      }
      // The call's input is the list as it was when the call started: an
      // item appended while the write reads the list or an item's fields
      // is not part of it. One row written, one counted.
      const one = { written: 1, counted: 1 };
      expect(observed).toEqual({
        "nodes.bulkCreate": one,
        "nodes.bulkInsert": one,
        "nodes.bulkUpsertById": one,
        "nodes.bulkGetOrCreateByConstraint": one,
        "nodes.bulkReplaceById": one,
        "edges.bulkCreate": one,
        "edges.bulkInsert": one,
        "edges.bulkUpsertById": one,
        "edges.bulkGetOrCreateByEndpoints": one,
        "edges.bulkDelete": one,
        "edges.bulkHardDelete": one,
        "nodes.bulkDelete": one,
        "nodes.bulkHardDelete": one,
      });
    });

    it("does not count cascade-removed edges", async () => {
      const [store] = await createStoreWithSchema(
        receiptSurfaceGraph,
        context.getStore().backend,
      );
      const source = await store.transaction(async (tx) => {
        const source = await tx.nodes.ReceiptEntity.create({
          name: "src",
          slot: "cascade-src",
        });
        const target = await tx.nodes.ReceiptEntity.create({
          name: "dst",
          slot: "cascade-dst",
        });
        await tx.edges.receiptLinks.create(source, target, {
          label: "doomed",
        });
        return source;
      });

      const outcome = await store.transactionWithReceipt(async (tx) =>
        tx.nodes.ReceiptEntity.delete(source.id),
      );

      // The cascade removes the connected edge through the backend, not the
      // edge-collection surface — the receipt reports the node intent only.
      expect(outcome.receipt.writes.nodes).toEqual({ ReceiptEntity: 1 });
      expect(outcome.receipt.writes.edges).toEqual({});
      expect(outcome.receipt.writes.total).toBe(1);
      await expect(store.edges.receiptLinks.findFrom(source)).resolves.toEqual(
        [],
      );
    });

    for (const history of [false, true]) {
      it(`binds dynamic edge lookups to transaction and scope receipts (history=${String(history)})`, async () => {
        const store =
          history ?
            await context.createHistoryStore(dynamicPairGraph)
          : await context.createStore(dynamicPairGraph);
        const outcome = await store.transactionWithReceipt(async (tx) => {
          const source = await tx.nodes.ReceiptEntity.create({
            name: "source",
            slot: "s",
          });
          const target = await tx.nodes.ReceiptEntity.create({
            name: "target",
            slot: "t",
          });
          const other = await tx.nodes.OtherEntity.create({ name: "other" });
          expect(tx.getEdgeCollection("receiptLinks")).toBe(
            tx.edges.receiptLinks,
          );
          expect(tx.getEdgeCollection("toString")).toBeUndefined();
          expect(() => tx.getEdgeCollectionOrThrow("missing")).toThrow(
            KindNotFoundError,
          );
          const measured = await tx.measure(async (scoped) => {
            expect(scoped.getEdgeCollection("receiptLinks")).toBe(
              scoped.edges.receiptLinks,
            );
            await scoped
              .getEdgeCollectionOrThrow("receiptLinks")
              .getOrCreateByEndpoints(source, target, { label: "measured" });
            await expect(
              scoped.getEdgeCollectionOrThrow("receiptLinks").bulkCreate([
                {
                  from: target,
                  to: source,
                  props: { label: "must roll back" },
                },
                { from: source, to: other, props: { label: "invalid pair" } },
              ]),
            ).rejects.toBeInstanceOf(EndpointPairError);
            expect(await scoped.edges.receiptLinks.count()).toBe(1);
          });
          expect(measured.receipt.writes.edges).toEqual({ receiptLinks: 1 });
          return { source, target };
        });
        expect(outcome.receipt.writes.edges).toEqual({ receiptLinks: 1 });
        expect(await store.edges.receiptLinks.count()).toBe(1);
        const pinned = store.asOf("2000-01-01T00:00:00.000Z");
        expect(
          await pinned
            .getEdgeCollection("receiptLinks")
            ?.findByEndpoints(outcome.result.source, outcome.result.target),
        ).toBeUndefined();
        expect(pinned.getEdgeCollection("missing")).toBeUndefined();
        expect(pinned.getEdgeCollection("receiptLinks")).toBe(
          pinned.edges.receiptLinks,
        );
      });
    }

    it("rolls back dynamic edge writes with their transaction", async () => {
      const store = await context.createStore(dynamicPairGraph);
      const source = await store.nodes.ReceiptEntity.create({
        name: "source",
        slot: "s",
      });
      const target = await store.nodes.ReceiptEntity.create({
        name: "target",
        slot: "t",
      });
      await expect(
        store.transaction(async (tx) => {
          await tx
            .getEdgeCollectionOrThrow("receiptLinks")
            .create(source, target, { label: "abort" });
          throw new Error("abort transaction");
        }),
      ).rejects.toThrow("abort transaction");
      expect(await store.edges.receiptLinks.count()).toBe(0);
    });

    it("counts writes made through tx.getNodeCollection", async () => {
      const store = context.getStore();

      const outcome = await store.transactionWithReceipt(async (tx) => {
        const people = tx.getNodeCollection("Person");
        if (people === undefined) {
          throw new Error("Person collection missing from transaction");
        }
        await people.createFromRecord({ name: "Dynamic" });
      });

      expect(outcome.receipt.writes.nodes).toEqual({ Person: 1 });
      expect(outcome.receipt.writes.total).toBe(1);
    });

    it("does not count a caught rejected write method", async () => {
      const store = context.getStore();

      const outcome = await store.transactionWithReceipt(async (tx) => {
        try {
          await tx.nodes.Person.update(missingPersonId("missing"), {
            name: "Missing",
          });
        } catch {
          // The rejected write intent contributes 0; the transaction continues.
        }
        await tx.nodes.Person.create({ name: "Committed" });
      });

      expect(outcome.receipt.writes.nodes).toEqual({ Person: 1 });
      expect(outcome.receipt.writes.edges).toEqual({});
      expect(outcome.receipt.writes.total).toBe(1);
    });

    it("rejects without an observable receipt when a write escapes uncaught", async () => {
      const store = context.getStore();

      await expect(
        store.transactionWithReceipt(async (tx) =>
          tx.nodes.Person.update(missingPersonId("missing"), {
            name: "Missing",
          }),
        ),
      ).rejects.toThrow();
    });

    it("does not expose a receipt for rolled-back transactions", async () => {
      const store = context.getStore();

      await expect(
        store.transactionWithReceipt(async (tx) => {
          await tx.nodes.Person.create(
            { name: "Rollback" },
            { id: "rollback-person" },
          );
          throw new Error("rollback");
        }),
      ).rejects.toThrow("rollback");

      await expect(
        store.nodes.Person.getById(missingPersonId("rollback-person")),
      ).resolves.toBeUndefined();
    });

    it("rethrows the callback's exact error instance and rolls back every write", async () => {
      const store = context.getStore();
      const before = await store.nodes.Person.count();
      const sentinel = new Error("explicit rollback sentinel");

      const rejection = await store
        .transactionWithReceipt(async (tx) => {
          await tx.nodes.Person.create(
            { name: "Doomed" },
            { id: "rollback-explicit" },
          );
          throw sentinel;
        })
        .then(
          () => {
            throw new Error("expected the throwing callback to reject");
          },
          (error: unknown) => error,
        );

      // The receipt path rethrows the ORIGINAL instance: it neither wraps the
      // error nor resolves with a (partial) receipt for a rolled-back
      // transaction. `.then(resolve → throw, reject → return)` also asserts the
      // call rejected rather than returning an outcome.
      expect(rejection).toBe(sentinel);

      // The in-flight write rolled back — nothing persisted, count unchanged.
      await expect(
        store.nodes.Person.getById(missingPersonId("rollback-explicit")),
      ).resolves.toBeUndefined();
      expect(await store.nodes.Person.count()).toBe(before);
    });

    it("rolls back on a data-integrity failure and rethrows it unchanged", async () => {
      const store = context.getStore();
      const before = await store.nodes.Person.count();

      let captured: unknown;
      const rejection = await store
        .transactionWithReceipt(async (tx) => {
          await tx.nodes.Person.create(
            { name: "First" },
            { id: "rollback-dup" },
          );
          // A second explicit-id collision is a data-integrity failure raised
          // INSIDE the write, not a synthetic `throw` in the callback body.
          try {
            await tx.nodes.Person.create(
              { name: "Second" },
              { id: "rollback-dup" },
            );
          } catch (error) {
            captured = error;
            throw error;
          }
        })
        .then(
          () => {
            throw new Error(
              "expected the duplicate id to reject the transaction",
            );
          },
          (error: unknown) => error,
        );

      expect(captured).toBeInstanceOf(ValidationError);
      // The data-integrity rejection surfaces unchanged (same instance) — the
      // receipt path does not re-wrap a backend/store write failure either.
      expect(rejection).toBe(captured);

      // Both the first (committed-in-tx) and the failing second write rolled
      // back, so the shared id never materializes and the count is unchanged.
      await expect(
        store.nodes.Person.getById(missingPersonId("rollback-dup")),
      ).resolves.toBeUndefined();
      expect(await store.nodes.Person.count()).toBe(before);
    });

    it("returns the recorded anchor for a mixed node and edge transaction", async () => {
      const store = await createHistoryStore(context);

      const outcome = await store.transactionWithReceipt(async (tx) => {
        const alice = await tx.nodes.Person.create({ name: "Alice" });
        const bob = await tx.nodes.Person.create({ name: "Bob" });
        const edge = await tx.edges.knows.create(alice, bob, {
          since: "2020",
        });
        return { alice, edge };
      });

      const recorded = requireRecordedInstant(
        outcome.receipt.recorded,
        "expected a recorded receipt anchor",
      );
      await expect(
        readOpenRecordedNodeFrom(store, "Person", outcome.result.alice.id),
      ).resolves.toBe(recordedInstantRevision(recorded));
      await expect(
        readOpenRecordedEdgeFrom(store, "knows", outcome.result.edge.id),
      ).resolves.toBe(recordedInstantRevision(recorded));
    });

    it("returns the recorded anchor for an edge-only transaction", async () => {
      const store = await createHistoryStore(context);
      const { alice, bob } = await store.transaction(async (tx) => {
        const alice = await tx.nodes.Person.create({ name: "Alice" });
        const bob = await tx.nodes.Person.create({ name: "Bob" });
        return { alice, bob };
      });

      const outcome = await store.transactionWithReceipt(async (tx) =>
        tx.edges.knows.create(alice, bob, { since: "2020" }),
      );

      const recorded = requireRecordedInstant(
        outcome.receipt.recorded,
        "expected edge-only recorded receipt anchor",
      );
      expect(outcome.receipt.writes.nodes).toEqual({});
      expect(outcome.receipt.writes.edges).toEqual({ knows: 1 });
      await expect(
        readOpenRecordedEdgeFrom(store, "knows", outcome.result.id),
      ).resolves.toBe(recordedInstantRevision(recorded));
    });

    it("leaves recorded undefined without history and for read-only transactions", async () => {
      const historyStore = await createHistoryStore(context);
      const readOnlyOutcome = await historyStore.transactionWithReceipt(
        async (tx) => tx.nodes.Person.count(),
      );
      expect(readOnlyOutcome.result).toBe(0);
      expect(readOnlyOutcome.receipt.writes.total).toBe(0);
      expect(readOnlyOutcome.receipt.recorded).toBeUndefined();

      const liveOutcome = await context
        .getStore()
        .transactionWithReceipt(async (tx) =>
          tx.nodes.Person.create({ name: "Live" }),
        );
      expect(liveOutcome.receipt.recorded).toBeUndefined();
    });

    it("returns strictly increasing recorded anchors for sequential write transactions", async () => {
      const store = await createHistoryStore(context);

      const first = await store.transactionWithReceipt(async (tx) =>
        tx.nodes.Person.create({ name: "First" }),
      );
      const second = await store.transactionWithReceipt(async (tx) =>
        tx.nodes.Person.create({ name: "Second" }),
      );

      const firstRecorded = requireRecordedInstant(
        first.receipt.recorded,
        "expected first recorded receipt anchor",
      );
      const secondRecorded = requireRecordedInstant(
        second.receipt.recorded,
        "expected second recorded receipt anchor",
      );
      expect(secondRecorded > firstRecorded).toBe(true);
    });

    describe("scoped measurement (tx.measure)", () => {
      it("attributes writes by scoped context, counting them in the scope and the outer receipt", async () => {
        const store = context.getStore();

        const outcome = await store.transactionWithReceipt(async (tx) => {
          const projected = await tx.measure(async (scoped) => {
            await scoped.nodes.Person.create({ name: "Projected" });
          });
          // The surrounding bookkeeping write goes through the OUTER tx, so it
          // is not attributed to the scope.
          await tx.nodes.Company.create({ name: "Bookkeeping" });

          expect(projected.receipt.writes.nodes).toEqual({ Person: 1 });
          expect(projected.receipt.writes.total).toBe(1);
          // A measured sub-receipt never carries the recorded instant.
          expect(projected.receipt.recorded).toBeUndefined();
          return projected;
        });

        // The scoped write still counts in the outer receipt — it happened in
        // the transaction — alongside the bookkeeping write.
        expect(outcome.receipt.writes.nodes).toEqual({
          Person: 1,
          Company: 1,
        });
        expect(outcome.receipt.writes.total).toBe(2);
        expect(outcome.result.receipt.writes.total).toBe(1);
      });

      it("counts a write through the outer tx during a scope in the outer receipt only", async () => {
        const store = context.getStore();

        const outcome = await store.transactionWithReceipt(async (tx) => {
          const measured = await tx.measure(async (scoped) => {
            await scoped.nodes.Person.create({ name: "Scoped" });
            // Written through the OUTER tx while the scope is open: attribution
            // is by context, not by timing, so this must not enter the scope.
            await tx.nodes.Person.create({ name: "OuterDuringScope" });
          });
          expect(measured.receipt.writes.total).toBe(1);
          return measured;
        });

        expect(outcome.receipt.writes.total).toBe(2);
      });

      it("does not leak a concurrent write into an overlapping empty scope", async () => {
        const store = context.getStore();

        // An empty scope held open (awaiting a barrier) while a *sibling* scope
        // writes. A resolution-time model would leak the sibling's write into
        // this open scope; context attribution keeps it at zero. Only one scope
        // writes, so there is no concurrent write on the shared connection.
        const released = createDeferred();
        const outcome = await store.transactionWithReceipt(async (tx) => {
          const emptyScope = tx.measure(async () => {
            await released.promise;
          });
          const writer = await tx.measure(async (scoped) => {
            await scoped.nodes.Person.create({ name: "Writer" });
          });
          released.resolve();
          const empty = await emptyScope;

          expect(writer.receipt.writes.total).toBe(1);
          expect(empty.receipt.writes.total).toBe(0);
          return { writer, empty };
        });

        expect(outcome.receipt.writes.total).toBe(1);
      });

      it("chains a nested scope through its ancestor and the outer receipt", async () => {
        const store = context.getStore();

        let inner: TransactionReceipt | undefined;
        const outcome = await store.transactionWithReceipt(async (tx) => {
          return tx.measure(async (outerScope) => {
            await outerScope.nodes.Person.create({ name: "Outer-A" });
            const innerMeasured = await outerScope.measure(
              async (innerScope) => {
                await innerScope.nodes.Person.create({ name: "Inner-B" });
              },
            );
            inner = innerMeasured.receipt;
            await outerScope.nodes.Person.create({ name: "Outer-C" });
          });
        });

        // Inner scope counts only its own write; the enclosing scope counts all
        // three (the nested write chains up through its ancestor).
        expect(inner?.writes.total).toBe(1);
        expect(outcome.result.receipt.writes.total).toBe(3);
        expect(outcome.receipt.writes.total).toBe(3);
      });

      it("propagates a rejected measured callback while the outer receipt still counts its writes", async () => {
        const store = context.getStore();

        const outcome = await store.transactionWithReceipt(async (tx) => {
          await tx.nodes.Person.create({ name: "Before" });
          await expect(
            tx.measure(async (scoped) => {
              // Resolves through the scoped context (so it counts in the outer
              // receipt), then the scope throws.
              await scoped.nodes.Person.create({ name: "Measured" });
              throw new Error("projector failed");
            }),
          ).rejects.toThrow("projector failed");
          await tx.nodes.Person.create({ name: "After" });
        });

        // All three writes committed in the transaction, so all three count in
        // the outer receipt even though the measured scope rejected.
        expect(outcome.receipt.writes.nodes).toEqual({ Person: 3 });
        expect(outcome.receipt.writes.total).toBe(3);
      });

      it("attributes writes made through the scoped getNodeCollection", async () => {
        const store = context.getStore();

        const outcome = await store.transactionWithReceipt(async (tx) => {
          const measured = await tx.measure(async (scoped) => {
            // Dynamic-kind access must resolve against the scope-wrapped map, so
            // the write is attributed like `scoped.nodes.Person`.
            const people = scoped.getNodeCollection("Person");
            if (people === undefined) {
              throw new Error("Person collection missing from scoped context");
            }
            await people.createFromRecord({ name: "Dynamic" });
          });
          expect(measured.receipt.writes.nodes).toEqual({ Person: 1 });
          expect(measured.receipt.writes.total).toBe(1);
          return measured;
        });

        expect(outcome.receipt.writes.total).toBe(1);
      });

      it("counts bulk methods inside a scope by input length", async () => {
        const store = context.getStore();

        const outcome = await store.transactionWithReceipt(async (tx) =>
          tx.measure(async (scoped) => {
            await scoped.nodes.Person.bulkCreate([
              { props: { name: "a" } },
              { props: { name: "b" } },
              { props: { name: "c" } },
            ]);
            await scoped.nodes.Person.bulkCreate([]);
          }),
        );

        expect(outcome.result.receipt.writes.nodes).toEqual({ Person: 3 });
        expect(outcome.result.receipt.writes.total).toBe(3);
      });

      it("leaves a measured sub-receipt's recorded undefined on a history store", async () => {
        const store = await createHistoryStore(context);

        const outcome = await store.transactionWithReceipt(async (tx) => {
          const projected = await tx.measure(async (scoped) =>
            scoped.nodes.Person.create({ name: "Measured" }),
          );
          expect(projected.receipt.recorded).toBeUndefined();
          return projected;
        });

        // The outer transaction still allocates and surfaces the anchor.
        expect(outcome.receipt.recorded).toBeDefined();
      });
    });

    describe("retained transaction handle", () => {
      type RetainedHandle = Parameters<
        Parameters<IntegrationStore["transaction"]>[0]
      >[0];

      async function expectRefusedAfterSettle(
        context: IntegrationTestContext,
        settle: (
          store: IntegrationStore,
          capture: (tx: RetainedHandle) => void,
        ) => Promise<unknown>,
      ): Promise<void> {
        const store = context.getStore();
        let retained: RetainedHandle | undefined;
        const seed = await store.nodes.Person.create({ name: "Seed" });
        const other = await store.nodes.Person.create({ name: "Other" });

        await settle(store, (tx) => {
          retained = tx;
        });
        const handle = requireDefined(retained);

        await expect(
          handle.nodes.Person.create({ name: "Late" }),
        ).rejects.toBeInstanceOf(TransactionClosedError);
        await expect(
          handle.nodes.Person.update(seed.id, { name: "Changed" }),
        ).rejects.toBeInstanceOf(TransactionClosedError);
        await expect(
          handle.nodes.Person.delete(seed.id),
        ).rejects.toBeInstanceOf(TransactionClosedError);
        await expect(
          handle.edges.knows.create(seed, other, { since: "2020" }),
        ).rejects.toBeInstanceOf(TransactionClosedError);

        const people = await store.nodes.Person.find();
        expect(people.map((person) => person.name).toSorted()).toEqual([
          "Other",
          "Seed",
        ]);
        expect(await store.edges.knows.find()).toHaveLength(0);
      }

      it("refuses every write after store.transaction commits", async () => {
        await expectRefusedAfterSettle(context, (store, capture) =>
          store.transaction((tx) => {
            capture(tx);
            return Promise.resolve();
          }),
        );
      });

      it("refuses every write after store.transaction rolls back", async () => {
        await expectRefusedAfterSettle(context, (store, capture) =>
          store
            .transaction((tx) => {
              capture(tx);
              return Promise.reject(new Error("rollback"));
            })
            .catch(() => 0),
        );
      });

      it("refuses every write after transactionWithReceipt commits", async () => {
        await expectRefusedAfterSettle(context, (store, capture) =>
          store.transactionWithReceipt((tx) => {
            capture(tx);
            return Promise.resolve();
          }),
        );
      });

      it("refuses every write after transactionWithReceipt rolls back", async () => {
        await expectRefusedAfterSettle(context, (store, capture) =>
          store
            .transactionWithReceipt((tx) => {
              capture(tx);
              return Promise.reject(new Error("rollback"));
            })
            .catch(() => 0),
        );
      });

      it("keeps the returned receipt unchanged by a refused retained write", async () => {
        const store = context.getStore();
        let retained: RetainedHandle | undefined;
        const outcome = await store.transactionWithReceipt(async (tx) => {
          retained = tx;
          await tx.nodes.Person.create({ name: "In" });
        });

        await expect(
          requireDefined(retained).nodes.Person.create({ name: "Late" }),
        ).rejects.toBeInstanceOf(TransactionClosedError);

        expect(outcome.receipt.writes.total).toBe(1);
        expect(outcome.receipt.writes.nodes).toEqual({ Person: 1 });
      });

      it("refuses a write through a measure scope retained past the callback", async () => {
        const store = context.getStore();
        let scopedHandle: RetainedHandle | undefined;
        await store.transactionWithReceipt(async (tx) => {
          await tx.measure((scoped) => {
            scopedHandle = scoped;
            return Promise.resolve();
          });
        });

        await expect(
          requireDefined(scopedHandle).nodes.Person.create({ name: "Late" }),
        ).rejects.toBeInstanceOf(TransactionClosedError);
        expect(await store.nodes.Person.find()).toHaveLength(0);
      });
    });
  });
}
