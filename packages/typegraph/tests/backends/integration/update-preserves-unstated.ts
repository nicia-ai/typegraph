/**
 * A write over an existing row keeps the value of every property it does not
 * state, or is refused naming the property (#851).
 *
 * A row holds its schema's output, and the write parses the whole merged row
 * through the schema again. On main a transform therefore ran again on values
 * the caller never touched: `update(id, {})` turned a stored `"x!"` into
 * `"x!!"`. Each case drives one write path over a row whose untouched
 * property the schema would rewrite, and asserts the typed refusal and that
 * the row and its uniqueness claim are as they were.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  asEdgeId,
  asNodeId,
  defineEdge,
  defineGraph,
  defineNode,
  ValidationError,
} from "../../../src";
import { STORED_PROPERTY_NOT_PRESERVED_CODE } from "../../../src/errors-entry";
import { asBranchId, branch, merge } from "../../../src/graph-merge";
import { isErr, unwrap } from "../../../src/graph-merge/result";
import { exportGraph, importGraph } from "../../../src/interchange";
import { partOf } from "../../../src/ontology";
import { requireDefined } from "../../../src/utils/presence";
import { type IntegrationTestContext } from "./test-context";

const ORIGIN = { a: 0, b: 0 } as const;
const LATER = "2099-01-01T00:00:00.000Z";

function exclaimed() {
  return z.string().transform((value) => `${value}!`);
}

const Document = defineNode("KeptDoc", {
  schema: z.object({
    code: z.string(),
    name: exclaimed(),
    title: z.string().optional(),
    status: z.string().default("draft"),
  }),
});

/** A stored value the property's own schema refuses. */
const SizedDocument = defineNode("KeptSizedDoc", {
  schema: z.object({
    title: z.string(),
    size: z
      .string()
      .transform((value) => value.length)
      .optional(),
  }),
});

/** A property an object-level step derives from another one. */
const SluggedDocument = defineNode("KeptSluggedDoc", {
  schema: z
    .object({
      title: z.string(),
      note: z.string().optional(),
      slug: z.string(),
    })
    .overwrite((value) => ({
      ...value,
      slug: value.title.toLowerCase().replaceAll(" ", "-"),
    })),
});

/** Every step here keeps its own output, though it may build a new object. */
const StableDocument = defineNode("KeptStableDoc", {
  schema: z
    .object({
      title: z.string().trim().toLowerCase(),
      count: z.coerce.number(),
      at: z.date(),
      seenAt: z.coerce.date().optional(),
      tags: z.array(z.string()).transform((tags) => tags.toSorted()),
      extent: z.object({ b: z.number(), a: z.number() }),
      status: z.string().default("draft"),
      from: z.number().default(0),
      to: z.number().default(10),
    })
    .refine((value) => value.from <= value.to, {
      path: ["to"],
      error: "to must not precede from",
    }),
});

const keptLink = defineEdge("keptLink", {
  schema: z.object({
    label: exclaimed(),
    note: z.string().optional(),
  }),
});

const keptPart = defineEdge("keptPart", {
  schema: z.object({ label: exclaimed() }),
});

const keptGraph = defineGraph({
  id: "update_preserves_unstated",
  nodes: {
    KeptDoc: {
      type: Document,
      unique: [
        {
          name: "kept_doc_code",
          fields: ["code"],
          scope: "kind",
          collation: "binary",
        },
        {
          name: "kept_doc_name",
          fields: ["name"],
          scope: "kind",
          collation: "binary",
        },
      ],
    },
    KeptSizedDoc: { type: SizedDocument },
    KeptSluggedDoc: { type: SluggedDocument },
    KeptStableDoc: { type: StableDocument },
  },
  edges: {
    keptLink: {
      type: keptLink,
      from: [Document, StableDocument],
      to: [Document, StableDocument],
    },
    keptPart: {
      type: keptPart,
      from: [SizedDocument],
      to: [Document],
      cardinality: "oneActive",
    },
  },
  ontology: [partOf(SizedDocument, Document, { via: keptPart })],
});

/** The properties a refusal names, or what the write did instead. */
async function refusedProperties(write: Promise<unknown>): Promise<unknown> {
  const outcome = await write.then(
    () => "written",
    (error: unknown) => error,
  );
  if (!(outcome instanceof ValidationError)) return outcome;
  expect(outcome.suggestion).toBeDefined();
  return outcome.details.issues
    .filter((issue) => issue.code === STORED_PROPERTY_NOT_PRESERVED_CODE)
    .map((issue) => issue.path);
}

export function registerUpdatePreservesUnstatedIntegrationTests(
  context: IntegrationTestContext,
): void {
  describe.each([
    { name: "live", history: false },
    { name: "recorded", history: true },
  ])("a write keeps the properties it does not state ($name)", (lane) => {
    async function seed() {
      const store =
        lane.history ?
          await context.createHistoryStore(keptGraph)
        : await context.createStore(keptGraph);
      const document = await store.nodes.KeptDoc.create({
        code: "a",
        name: "x",
      });
      const other = await store.nodes.KeptDoc.create({ code: "b", name: "y" });
      const link = await store.edges.keptLink.create(document, other, {
        label: "x",
      });
      return { store, doc: document, other, link };
    }

    it("refuses every node write that would rewrite one", async () => {
      const { store, doc, link } = await seed();
      const documents = store.nodes.KeptDoc;
      const claimed = { ifExists: "update" as const };
      const writes: Readonly<Record<string, () => Promise<unknown>>> = {
        "update with no patch": () => documents.update(doc.id, {}),
        "update of another property": () =>
          documents.update(doc.id, { title: "t" }),
        "update of the window": () =>
          documents.update(doc.id, {}, { validTo: LATER }),
        updateWhere: () =>
          documents.updateWhere({
            where: (node) => node.id.eq(doc.id),
            patch: { title: "t" },
          }),
        compareAndSet: () =>
          documents.compareAndSet(doc.id, {
            expected: { code: "a" },
            patch: { title: "t" },
          }),
        "update in a transaction": () =>
          store.transaction((tx) =>
            tx.nodes.KeptDoc.update(doc.id, { title: "t" }),
          ),
      };
      const refused: Record<string, unknown> = {};
      for (const [name, write] of Object.entries(writes))
        refused[name] = await refusedProperties(write());
      expect(refused).toEqual(
        Object.fromEntries(Object.keys(writes).map((name) => [name, ["name"]])),
      );
      const kept = await documents.getById(doc.id);
      expect([kept?.name, kept?.title]).toEqual(["x!", undefined]);

      // A write that states the property applies the transform once, on every
      // path, and the claim holds what the row stores.
      await documents.update(doc.id, { name: "x", title: "1" });
      await documents.upsertById(doc.id, { code: "a", name: "x", title: "2" });
      await documents.bulkUpsertById([
        { id: doc.id, props: { code: "a", name: "x", title: "3" } },
      ]);
      const named = { code: "a", name: "x", title: "4" };
      const single = await documents.getOrCreateByConstraint(
        "kept_doc_name",
        named,
        claimed,
      );
      const [bulk] = await documents.bulkGetOrCreateByConstraint(
        "kept_doc_name",
        [{ props: { ...named, title: "5" } }],
        claimed,
      );
      expect(
        [single, requireDefined(bulk)].map((result) => result.action),
      ).toEqual(["updated", "updated"]);
      const restated = await documents.getById(doc.id);
      expect([restated?.name, restated?.title, restated?.id]).toEqual([
        "x!",
        "5",
        doc.id,
      ]);
      const found = await documents.findByConstraint("kept_doc_name", named);
      expect(found?.id).toBe(doc.id);

      // A resurrection merges over the tombstone by the same rule.
      await store.edges.keptLink.delete(link.id);
      await documents.delete(doc.id);
      const restored = await documents.getOrCreateByConstraint(
        "kept_doc_name",
        {
          code: "a",
          name: "x",
        },
      );
      expect([restored.action, restored.node.name]).toEqual([
        "resurrected",
        "x!",
      ]);
    });

    it("refuses every edge write that would rewrite one", async () => {
      const { store, doc, other, link } = await seed();
      const links = store.edges.keptLink;
      const refused = [
        await refusedProperties(links.update(link.id, {})),
        await refusedProperties(links.update(link.id, { note: "n" })),
        await refusedProperties(links.update(link.id, {}, { validTo: LATER })),
        await refusedProperties(
          links.bulkUpsertById([
            {
              id: link.id,
              from: doc,
              to: other,
              // A JavaScript caller's partial upsert.
              props: { note: "n" } as unknown as { label: string },
            },
          ]),
        ),
      ];
      expect(refused).toEqual([["label"], ["label"], ["label"], ["label"]]);
      const keptEdge = await links.getById(link.id);
      expect([keptEdge?.label, keptEdge?.note, keptEdge?.meta.validTo]).toEqual(
        ["x!", undefined, undefined],
      );

      const matched = await links.getOrCreateByEndpoints(
        doc,
        other,
        { label: "x", note: "1" },
        { matchOn: ["label"], ifExists: "update" },
      );
      const [bulk] = await links.bulkGetOrCreateByEndpoints(
        [{ from: doc, to: other, props: { label: "x", note: "2" } }],
        { matchOn: ["label"], ifExists: "update" },
      );
      expect([matched.action, bulk?.action]).toEqual(["updated", "updated"]);
      const ended = await links.update(
        link.id,
        { label: "x" },
        { validTo: LATER },
      );
      expect([ended.label, ended.note, ended.meta.validTo]).toEqual([
        "x!",
        "2",
        LATER,
      ]);
      // A match that creates stores one application of the transform too.
      const created = await links.getOrCreateByEndpoints(other, doc, {
        label: "z",
      });
      expect([created.action, created.edge.label]).toEqual(["created", "z!"]);
    });

    it("refuses a reparent that ends an attachment the schema would rewrite", async () => {
      const { store, doc, other } = await seed();
      const part = await store.nodes.KeptSizedDoc.create(
        { title: "part" },
        { partOf: { whole: doc, props: { label: "x" } } },
      );
      const moved = store.nodes.KeptSizedDoc.reparent(part.id, {
        whole: other,
        props: { label: "y" },
      });
      expect(await refusedProperties(moved)).toEqual(["label"]);
      const attachments = await store.edges.keptPart.find();
      expect(
        attachments.map((edge) => [edge.toId, edge.label, edge.meta.validTo]),
      ).toEqual([[doc.id, "x!", undefined]]);
    });

    it("names a stored value the schema refuses, and the remedy works", async () => {
      const { store } = await seed();
      const sized = store.nodes.KeptSizedDoc;
      const node = await sized.create({ title: "a", size: "abc" });
      expect(
        await refusedProperties(sized.update(node.id, { title: "b" })),
      ).toEqual(["size"]);
      expect(
        await refusedProperties(
          sized.updateWhere({
            where: (row) => row.id.eq(node.id),
            patch: { title: "b" },
          }),
        ),
      ).toEqual(["size"]);
      const updated = await sized.update(node.id, { title: "b", size: "abcd" });
      expect([updated.title, updated.size]).toEqual(["b", 4]);
      const unset = await sized.update(node.id, { size: undefined });
      expect(unset.size).toBeUndefined();
    });

    it("moves a derived property only when the write states it", async () => {
      const { store } = await seed();
      const slugged = store.nodes.KeptSluggedDoc;
      const node = await slugged.create({ title: "One Two", slug: "" });
      const annotated = await slugged.update(node.id, { note: "n" });
      expect([annotated.slug, annotated.note]).toEqual(["one-two", "n"]);
      expect(
        await refusedProperties(slugged.update(node.id, { title: "Three" })),
      ).toEqual(["slug"]);
      const renamed = await slugged.update(node.id, {
        title: "Three Four",
        slug: "",
      });
      expect([renamed.title, renamed.slug]).toEqual([
        "Three Four",
        "three-four",
      ]);
    });

    it("accepts a schema that keeps its own output, and fills what the row lacks", async () => {
      const { store } = await seed();
      const stable = store.nodes.KeptStableDoc;
      const node = await stable.create({
        title: " Mixed Case ",
        count: "3",
        at: new Date("2024-01-02T03:04:05.678Z"),
        seenAt: "2024-01-02",
        tags: ["b", "a"],
        extent: { b: 1, a: 2 },
      });
      const updated = await stable.update(node.id, { from: 5 });
      expect({ ...updated, meta: undefined, from: 0 }).toEqual({
        ...node,
        meta: undefined,
      });
      // A cross-field refusal is the schema's own, though it is reported at a
      // property the patch does not state: that value is valid by itself.
      const crossed = await stable.update(node.id, { from: 11 }).then(
        () => [],
        (error: unknown) =>
          (error as ValidationError).details.issues.map((issue) => [
            issue.path,
            issue.code,
          ]),
      );
      expect(crossed).toEqual([["to", "custom"]]);
      // Unsetting a defaulted property fills it again.
      const defaulted = await stable.update(node.id, {
        status: undefined,
        from: 1,
      });
      expect(defaulted.status).toBe("draft");
    });

    it("refuses an import update that would rewrite a value the row already holds", async () => {
      const { store, doc, link } = await seed();
      const exported = await exportGraph(store);
      const result = await importGraph(
        store,
        {
          ...exported,
          nodes: exported.nodes.map((node) => ({
            ...node,
            properties: { ...node.properties, title: "imported" },
          })),
        },
        { onConflict: "update", onUnknownProperty: "error" },
      );
      expect(result.errors.map((error) => error.error).toSorted()).toEqual([
        expect.stringContaining("edge keptLink/") as string,
        expect.stringContaining('stored value of "name"') as string,
        expect.stringContaining('stored value of "name"') as string,
      ]);
      const keptNode = await store.nodes.KeptDoc.getById(doc.id);
      const keptEdge = await store.edges.keptLink.getById(link.id);
      expect([keptNode?.name, keptNode?.title, keptEdge?.label]).toEqual([
        "x!",
        undefined,
        "x!",
      ]);
    });
  });

  describe("a graph merge writes what the branch stored", () => {
    it.each(["node", "edge"] as const)(
      "refuses a plan whose %s values the target's schema would rewrite",
      async (entity) => {
        const base = await context.createStore(keptGraph, {
          revisionTracking: true,
        });
        const at = new Date("2024-01-02T03:04:05.678Z");
        const stable = { title: "s", count: 1, at, tags: [], extent: ORIGIN };
        const from = await base.nodes.KeptStableDoc.create(stable);
        const to = await base.nodes.KeptStableDoc.create(stable);
        // Only the written entity may hold a value its schema rewrites: the
        // branch's clone re-parses every row, so it would differ there.
        await (entity === "node" ?
          base.nodes.KeptDoc.create({ code: "a", name: "x" }, { id: "row" })
        : base.edges.keptLink.create(from, to, { label: "x" }, { id: "row" }));
        const fork = unwrap(
          await branch(base, () => context.createIsolatedBackend(), {
            id: asBranchId(`kept-${entity}`),
          }),
        );
        await (entity === "node" ?
          fork.store.nodes.KeptDoc.update(asNodeId("row"), {
            name: "x",
            title: "renamed",
          })
        : fork.store.edges.keptLink.update(asEdgeId("row"), {
            label: "x",
            note: "noted",
          }));
        const merged = await merge(base, [fork]);
        expect(isErr(merged) ? merged.error.message : "merged").toContain(
          `stored value of "${entity === "node" ? "name" : "label"}"`,
        );
        const node = await base.nodes.KeptDoc.getById(asNodeId("row"));
        const edge = await base.edges.keptLink.getById(asEdgeId("row"));
        expect([node?.name ?? edge?.label, node?.title ?? edge?.note]).toEqual([
          "x!",
          undefined,
        ]);
      },
    );
  });
}
