import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  createStore,
  createStoreWithSchema,
  defineEdge,
  defineGraph,
  defineNode,
  embedding,
  searchable,
  subClassOf,
  ValidationError,
} from "../src";
import { exportGraph, importGraph } from "../src/interchange";
import { createSchemaIntrospector } from "../src/query/schema-introspector";
import { serializeSchema } from "../src/schema/serializer";
import { createTestBackend } from "./test-utils";

const ReadonlyBase = defineNode("ReadonlyBase", {
  schema: z
    .object({
      title: searchable(),
      tags: z.array(z.string()).readonly(),
    })
    .readonly(),
});

const ReadonlyDocument = defineNode("ReadonlyDoc", {
  schema: z
    .object({
      slug: z.string(),
      title: searchable(),
      tags: z.array(z.string()).readonly(),
      labels: z.array(z.string()),
      metaData: z
        .object({
          authors: z.array(z.string()),
          coords: z.tuple([z.number(), z.number()]),
        })
        .readonly(),
      publishedAt: z.date().optional(),
      vector: embedding(3).optional(),
    })
    .readonly(),
});

const MutableItem = defineNode("MutableItem", {
  schema: z.object({
    code: z.string(),
    tags: z.array(z.string()),
    nested: z.object({
      values: z.array(z.number()),
      pair: z.tuple([z.string(), z.number()]),
    }),
    note: z.string().optional(),
  }),
});

const readonlyLink = defineEdge("readonlyLink", {
  schema: z
    .object({
      role: z.string(),
      scopes: z.array(z.string()),
    })
    .readonly(),
  from: [ReadonlyDocument, MutableItem],
  to: [ReadonlyDocument, MutableItem],
});

const mutableLink = defineEdge("mutableLink", {
  schema: z.object({
    label: z.string(),
    tags: z.array(z.string()),
  }),
  from: [MutableItem],
  to: [MutableItem],
});

const graph = defineGraph({
  id: "readonly_schemas_and_props",
  nodes: {
    ReadonlyBase: { type: ReadonlyBase },
    ReadonlyDoc: {
      type: ReadonlyDocument,
      unique: [
        {
          name: "slug_unique",
          fields: ["slug"],
          where: (props) => {
            const slug = props["slug"];
            if (slug === undefined) throw new Error("Missing slug field");
            return slug.isNotNull();
          },
          scope: "kind",
          collation: "binary",
        },
      ],
    },
    MutableItem: {
      type: MutableItem,
      unique: [
        {
          name: "code_unique",
          fields: ["code"],
          scope: "kind",
          collation: "binary",
        },
      ],
    },
  },
  edges: {
    readonlyLink: {
      type: readonlyLink,
      from: [ReadonlyDocument, MutableItem],
      to: [ReadonlyDocument, MutableItem],
      matchIdentity: {
        name: "role_identity",
        fields: ["role"],
      },
    },
    mutableLink: {
      type: mutableLink,
      from: [MutableItem],
      to: [MutableItem],
    },
  },
  ontology: [subClassOf(ReadonlyDocument, ReadonlyBase)],
});

describe("root-level readonly Zod schemas", () => {
  it("supports full node & edge CRUD, queries, date revival, unique constraints, matchIdentity, embeddings, searchable, serialization, introspection, and interchange", async () => {
    const backend = createTestBackend();
    const [store] = await createStoreWithSchema(graph, backend);

    const publishedAt = new Date("2025-03-01T12:00:00.000Z");
    const frozenTags: readonly string[] = Object.freeze(["alpha", "beta"]);
    const frozenLabels: readonly string[] = Object.freeze(["l1", "l2"]);
    const frozenAuthors: readonly string[] = Object.freeze(["Alice", "Bob"]);
    const frozenCoords: readonly [number, number] = Object.freeze([10, 20]);

    const document = await store.nodes.ReadonlyDoc.create(
      Object.freeze({
        slug: "doc-1",
        title: "Readonly Zod Guide",
        tags: frozenTags,
        labels: frozenLabels,
        metaData: Object.freeze({
          authors: frozenAuthors,
          coords: frozenCoords,
        }),
        publishedAt,
        vector: Object.freeze([0.1, 0.2, 0.3]) as never,
      }),
    );

    expect(document.slug).toBe("doc-1");
    expect(document.tags).toEqual(["alpha", "beta"]);
    expect(document.labels).toEqual(["l1", "l2"]);
    expect(document.metaData).toEqual({
      authors: ["Alice", "Bob"],
      coords: [10, 20],
    });

    // Update touches only `labels`, leaving `publishedAt` (stored ISO string) to be revived cleanly
    const updated = await store.nodes.ReadonlyDoc.update(document.id, {
      labels: Object.freeze(["l3"]),
    });
    expect(updated.labels).toEqual(["l3"]);

    // Set updates (`updateWhere` and `compareAndSet`) read schema shape through `objectSchemaShape`
    const casOk = await store.nodes.ReadonlyDoc.compareAndSet(document.id, {
      expected: { slug: "doc-1" },
      patch: { labels: Object.freeze(["l4"]) },
    });
    expect(casOk).toBe(true);

    const setResult = await store.nodes.ReadonlyDoc.updateWhere({
      where: (node) => node.slug.eq("doc-1"),
      patch: { labels: Object.freeze(["l5"]) },
    });
    expect(setResult.affectedCount).toBe(1);

    // Unique constraint lookup + getOrCreateByConstraint
    const found = await store.nodes.ReadonlyDoc.findByConstraint(
      "slug_unique",
      {
        slug: "doc-1",
        title: "ignored",
        tags: frozenTags,
        labels: frozenLabels,
        metaData: { authors: frozenAuthors, coords: frozenCoords },
      },
    );
    expect(found?.id).toBe(document.id);

    const getOrCreated = await store.nodes.ReadonlyDoc.getOrCreateByConstraint(
      "slug_unique",
      {
        slug: "doc-2",
        title: "Second Readonly Doc",
        tags: frozenTags,
        labels: frozenLabels,
        metaData: { authors: frozenAuthors, coords: frozenCoords },
      },
    );
    expect(getOrCreated.action).toBe("created");

    // Edge CRUD + getOrCreateByEndpoints with `matchOn` + `matchIdentity`
    const edge = await store.edges.readonlyLink.create(
      document,
      getOrCreated.node,
      Object.freeze({
        role: "references",
        scopes: Object.freeze(["read", "cite"]),
      }),
    );
    expect(edge.role).toBe("references");
    expect(edge.scopes).toEqual(["read", "cite"]);

    const matched = await store.edges.readonlyLink.getOrCreateByEndpoints(
      document,
      getOrCreated.node,
      Object.freeze({
        role: "references",
        scopes: Object.freeze(["read", "cite", "quote"]),
      }),
      { matchOn: ["role"], ifExists: "update" },
    );
    expect(matched.action).toBe("updated");
    expect(matched.edge.scopes).toEqual(["read", "cite", "quote"]);

    // Query builder over readonly node & edge schemas (including polymorphic base)
    const queried = await store
      .query()
      .from("ReadonlyDoc", "d")
      .traverse("readonlyLink", "e")
      .to("ReadonlyDoc", "target")
      .whereNode("d", (node) => node.slug.eq("doc-1"))
      .whereEdge("e", (link) => link.role.eq("references"))
      .select((ctx) => ({
        slug: ctx.d.slug,
        role: ctx.e.role,
        targetSlug: ctx.target.slug,
      }))
      .execute();
    expect(queried).toEqual([
      { slug: "doc-1", role: "references", targetSlug: "doc-2" },
    ]);

    // Schema serialization and introspection
    const serialized = serializeSchema(graph, 1);
    expect(serialized.nodes["ReadonlyDoc"]?.properties).toBeDefined();
    expect(serialized.edges["readonlyLink"]?.properties).toBeDefined();
    const introspected = store.introspect();
    expect(
      introspected.kinds.find((entry) => entry.name === "ReadonlyDoc"),
    ).toBeDefined();
    expect(
      introspected.edges.find((entry) => entry.name === "readonlyLink"),
    ).toBeDefined();

    // Closed vs open object detection through `.readonly()`
    const closedNode = defineNode("Closed", {
      schema: z.object({ a: z.string() }).readonly(),
    });
    const openNode = defineNode("Open", {
      schema: z.looseObject({ a: z.string() }).readonly(),
    });
    const introspector = createSchemaIntrospector(
      new Map([
        ["Closed", { schema: closedNode.schema }],
        ["Open", { schema: openNode.schema }],
      ]),
    );
    expect(introspector.hasClosedPropertySet(["Closed"])).toBe(true);
    expect(introspector.hasClosedPropertySet(["Open"])).toBe(false);

    // Interchange export -> import round-trip with readonly schemas
    const exported = await exportGraph(store);
    const targetBackend = createTestBackend();
    const [targetStore] = await createStoreWithSchema(graph, targetBackend);
    const importResult = await importGraph(targetStore, exported, {
      onConflict: "error",
    });
    expect(importResult.success).toBe(true);
    expect(await targetStore.nodes.ReadonlyDoc.count()).toBe(2);
    expect(await targetStore.edges.readonlyLink.count()).toBe(1);
  });
});

describe("readonly arrays and deeply-readonly objects in write-input props", () => {
  it("accepts frozen ReadonlyArray and Readonly objects across Store and Transaction node & edge writes", async () => {
    const backend = createTestBackend();
    const store = createStore(graph, backend);

    const frozenTags: readonly string[] = Object.freeze(["t1", "t2"]);
    const frozenValues: readonly number[] = Object.freeze([1, 2, 3]);
    const frozenPair: readonly [string, number] = Object.freeze(["k", 42]);
    const frozenProps = Object.freeze({
      code: "item-1",
      tags: frozenTags,
      nested: Object.freeze({
        values: frozenValues,
        pair: frozenPair,
      }),
    });

    const item1 = await store.nodes.MutableItem.create(frozenProps);
    expect(item1.tags).toEqual(["t1", "t2"]);
    expect(item1.nested).toEqual({ values: [1, 2, 3], pair: ["k", 42] });

    const item1Updated = await store.nodes.MutableItem.update(
      item1.id,
      Object.freeze({
        tags: Object.freeze(["t3"]),
      }),
    );
    expect(item1Updated.tags).toEqual(["t3"]);

    const upserted = await store.nodes.MutableItem.upsertById(
      "item-upsert",
      Object.freeze({
        code: "item-upsert",
        tags: frozenTags,
        nested: Object.freeze({ values: frozenValues, pair: frozenPair }),
      }),
    );
    expect(upserted.code).toBe("item-upsert");

    const bulkCreated = await store.nodes.MutableItem.bulkCreate(
      Object.freeze([
        Object.freeze({
          props: Object.freeze({
            code: "item-bulk-1",
            tags: frozenTags,
            nested: Object.freeze({ values: frozenValues, pair: frozenPair }),
          }),
        }),
      ]),
    );
    expect(bulkCreated).toHaveLength(1);

    await store.nodes.MutableItem.bulkInsert(
      Object.freeze([
        Object.freeze({
          props: Object.freeze({
            code: "item-insert-1",
            tags: frozenTags,
            nested: Object.freeze({ values: frozenValues, pair: frozenPair }),
          }),
        }),
      ]),
    );

    const bulkUpserted = await store.nodes.MutableItem.bulkUpsertById(
      Object.freeze([
        Object.freeze({
          id: "item-upsert",
          props: Object.freeze({
            code: "item-upsert",
            tags: Object.freeze(["updated"]),
            nested: Object.freeze({ values: frozenValues, pair: frozenPair }),
          }),
        }),
      ]),
    );
    expect(bulkUpserted[0]?.tags).toEqual(["updated"]);

    const bulkReplaced = await store.nodes.MutableItem.bulkReplaceById(
      Object.freeze([
        Object.freeze({
          id: "item-upsert",
          props: Object.freeze({
            code: "item-upsert",
            tags: Object.freeze(["replaced"]),
            nested: Object.freeze({ values: frozenValues, pair: frozenPair }),
          }),
        }),
      ]),
    );
    expect(bulkReplaced[0]?.tags).toEqual(["replaced"]);

    const goc = await store.nodes.MutableItem.getOrCreateByConstraint(
      "code_unique",
      Object.freeze({
        code: "item-goc",
        tags: frozenTags,
        nested: Object.freeze({ values: frozenValues, pair: frozenPair }),
      }),
    );
    expect(goc.action).toBe("created");

    const bulkGoc = await store.nodes.MutableItem.bulkGetOrCreateByConstraint(
      "code_unique",
      Object.freeze([
        Object.freeze({
          props: Object.freeze({
            code: "item-goc-2",
            tags: frozenTags,
            nested: Object.freeze({ values: frozenValues, pair: frozenPair }),
          }),
        }),
      ]),
    );
    expect(bulkGoc[0]?.action).toBe("created");

    // TransactionContext node & edge writes with frozen readonly inputs
    await store.transaction(async (tx) => {
      const txNode = await tx.nodes.MutableItem.create(
        Object.freeze({
          code: "item-tx",
          tags: frozenTags,
          nested: Object.freeze({ values: frozenValues, pair: frozenPair }),
        }),
      );
      const txEdge = await tx.edges.mutableLink.create(
        item1,
        txNode,
        Object.freeze({
          label: "tx-link",
          tags: Object.freeze(["edge-tag"]),
        }),
      );
      await tx.edges.mutableLink.update(
        txEdge.id,
        Object.freeze({
          tags: Object.freeze(["edge-tag-2"]),
        }),
      );
      await tx.edges.mutableLink.bulkCreate(
        Object.freeze([
          Object.freeze({
            from: txNode,
            to: item1,
            props: Object.freeze({
              label: "bulk-edge",
              tags: frozenTags,
            }),
          }),
        ]),
      );
      await tx.edges.mutableLink.bulkInsert(
        Object.freeze([
          Object.freeze({
            from: txNode,
            to: upserted,
            props: Object.freeze({
              label: "insert-edge",
              tags: frozenTags,
            }),
          }),
        ]),
      );
      await tx.edges.mutableLink.bulkUpsertById(
        Object.freeze([
          Object.freeze({
            id: txEdge.id,
            from: item1,
            to: txNode,
            props: Object.freeze({
              label: "tx-link",
              tags: Object.freeze(["edge-upsert"]),
            }),
          }),
        ]),
      );
      const edgeGoc = await tx.edges.mutableLink.getOrCreateByEndpoints(
        item1,
        upserted,
        Object.freeze({
          label: "goc-edge",
          tags: frozenTags,
        }),
        { matchOn: ["label"] },
      );
      expect(edgeGoc.action).toBe("created");

      const edgeBulkGoc = await tx.edges.mutableLink.bulkGetOrCreateByEndpoints(
        Object.freeze([
          Object.freeze({
            from: upserted,
            to: item1,
            props: Object.freeze({
              label: "bulk-goc-edge",
              tags: frozenTags,
            }),
          }),
        ]),
      );
      expect(edgeBulkGoc[0]?.action).toBe("created");
    });

    // Runtime validation still rejects invalid frozen inputs
    await expect(
      store.nodes.MutableItem.create(
        Object.freeze({
          code: "bad",
          tags: Object.freeze([123] as unknown as readonly string[]),
          nested: Object.freeze({ values: frozenValues, pair: frozenPair }),
        }),
      ),
    ).rejects.toThrow(ValidationError);
  });

  it("refuses label-only updates instead of shifting a stored date under .readonly().overwrite(...)", async () => {
    const DAY_MS = 86_400_000;
    const JAN_1 = new Date("2025-01-01T00:00:00.000Z");
    const JAN_2 = new Date("2025-01-02T00:00:00.000Z");

    const shiftDate = <T extends Readonly<{ label: string; at: Date }>>(
      value: T,
    ): T => ({
      ...value,
      at: new Date(value.at.getTime() + DAY_MS),
    });

    const EventNode = defineNode("EventNode", {
      schema: z
        .object({ label: z.string(), at: z.date() })
        .readonly()
        .overwrite((value) => shiftDate(value)),
    });

    const eventLink = defineEdge("eventLink", {
      schema: z
        .object({ label: z.string(), at: z.date() })
        .readonly()
        .overwrite((value) => shiftDate(value)),
      from: [EventNode],
      to: [EventNode],
    });

    const overwriteGraph = defineGraph({
      id: "readonly_overwrite_date_guard",
      nodes: { EventNode: { type: EventNode } },
      edges: { eventLink },
    });

    const overwriteBackend = createTestBackend();
    const overwriteStore = createStore(overwriteGraph, overwriteBackend);

    const created = await overwriteStore.nodes.EventNode.create({
      label: "initial",
      at: JAN_1,
    });
    expect(String(created.at)).toBe(JAN_2.toISOString());

    await expect(
      overwriteStore.nodes.EventNode.update(created.id, { label: "renamed" }),
    ).rejects.toThrow(ValidationError);

    const afterFailedUpdate = await overwriteStore.nodes.EventNode.getById(
      created.id,
    );
    expect(afterFailedUpdate?.label).toBe("initial");
    expect(String(afterFailedUpdate?.at)).toBe(JAN_2.toISOString());

    const edge = await overwriteStore.edges.eventLink.create(created, created, {
      label: "initial-edge",
      at: JAN_1,
    });
    expect(String(edge.at)).toBe(JAN_2.toISOString());

    await expect(
      overwriteStore.edges.eventLink.update(edge.id, { label: "renamed-edge" }),
    ).rejects.toThrow(ValidationError);

    const afterFailedEdgeUpdate = await overwriteStore.edges.eventLink.getById(
      edge.id,
    );
    expect(afterFailedEdgeUpdate?.label).toBe("initial-edge");
    expect(String(afterFailedEdgeUpdate?.at)).toBe(JAN_2.toISOString());
  });

  it("revives nested z.array(z.date()).readonly().overwrite(...) on label-only updates", async () => {
    const EARLY = new Date("2025-01-01T00:00:00.000Z");
    const LATE = new Date("2025-06-15T12:00:00.000Z");

    const TimelineNode = defineNode("TimelineNode", {
      schema: z.object({
        label: z.string(),
        dates: z
          .array(z.date())
          .readonly()
          .overwrite((dates) =>
            [...dates].toSorted(
              (left, right) => left.getTime() - right.getTime(),
            ),
          ),
      }),
    });

    const timelineGraph = defineGraph({
      id: "nested_readonly_overwrite_dates",
      nodes: { TimelineNode: { type: TimelineNode } },
      edges: {},
    });

    const timelineBackend = createTestBackend();
    const timelineStore = createStore(timelineGraph, timelineBackend);

    const toIsoStrings = (values: readonly unknown[]): readonly string[] =>
      values.map((value) =>
        value instanceof Date ? value.toISOString() : String(value),
      );

    const created = await timelineStore.nodes.TimelineNode.create({
      label: "initial",
      dates: [LATE, EARLY],
    });
    expect(toIsoStrings(created.dates)).toEqual([
      EARLY.toISOString(),
      LATE.toISOString(),
    ]);

    const updated = await timelineStore.nodes.TimelineNode.update(created.id, {
      label: "renamed",
    });
    expect(updated.label).toBe("renamed");
    expect(toIsoStrings(updated.dates)).toEqual([
      EARLY.toISOString(),
      LATE.toISOString(),
    ]);

    const reloaded = await timelineStore.nodes.TimelineNode.getById(created.id);
    expect(reloaded?.label).toBe("renamed");
    expect(toIsoStrings(reloaded?.dates ?? [])).toEqual([
      EARLY.toISOString(),
      LATE.toISOString(),
    ]);
  });
});
