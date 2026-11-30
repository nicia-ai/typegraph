/**
 * A `Date` written through each write path reads back as a `Date` of the same
 * instant, through each read path, and handing a read's props back to a write
 * takes the uniqueness claim an earlier release took for that round trip.
 *
 * The write side stores a `Date` as the canonical ISO text of its instant (the
 * stored rendering, `utils/stored-rendering`). The read side decodes that text
 * back to a `Date` only at a position whose schema OUTPUT is a `Date`
 * (`storedReadPlan` in `store/stored-date-revival`); every other position
 * reads the stored text exactly as before.
 *
 * The claim cases use the uniqueness-key derivation of the earlier release
 * (`tests/helpers/main-claim-key-oracle.ts`) for the create. A position the
 * read does not decode (a transform, `z.union([z.date(), z.string()])`,
 * `z.any()`) hands the write the stored text exactly as the earlier release's
 * read did, and that release's write kept the create's claim; a `z.date()`
 * position hands it the `Date` (the earlier release's text was refused by the
 * schema), and the write keeps the create's claim too.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  defineEdge,
  defineGraph,
  defineNode,
  type GraphBackend,
} from "../../../src";
import { defineNodeIndex } from "../../../src/indexes";
import { exportGraph, importGraph } from "../../../src/interchange";
import { createSqlSchema } from "../../../src/query/compiler/schema";
import { sql } from "../../../src/query/sql-fragment";
import { asCompiledRowsSql } from "../../../src/query/sql-intent";
import { requireDefined } from "../../../src/utils/presence";
import { mainUniqueFieldsKey } from "../../helpers/main-claim-key-oracle";
import { type IntegrationTestContext } from "./test-context";

const CREATED = new Date("2024-01-02T03:04:05.678Z");
const PATCHED = new Date("2024-06-07T08:09:10.111Z");
const NESTED = new Date("2024-02-03T04:05:06.789Z");

const RoundTripDocument = defineNode("RoundTripDoc", {
  schema: z.object({
    title: z.string(),
    group: z.string(),
    at: z.date(),
    nested: z.object({ on: z.date() }),
  }),
});

const roundTripLink = defineEdge("roundTripLink", {
  schema: z.object({ at: z.date() }),
});

function buildRoundTripGraph(id: string) {
  return defineGraph({
    id,
    nodes: {
      RoundTripDoc: {
        type: RoundTripDocument,
        unique: [
          {
            name: "round_trip_title",
            fields: ["title"],
            scope: "kind",
            collation: "binary",
          },
        ],
      },
    },
    edges: {
      roundTripLink: {
        type: roundTripLink,
        from: [RoundTripDocument],
        to: [RoundTripDocument],
      },
    },
    indexes: [
      defineNodeIndex(RoundTripDocument, {
        name: "round_trip_group",
        fields: ["group"],
      }),
    ],
  });
}

function documentInput(title: string, at: Date) {
  return {
    title,
    group: "g",
    at: new Date(at),
    nested: { on: new Date(NESTED) },
  };
}

/**
 * The dates a read returned, each as `[isPlainDate, epochMilliseconds]`: a
 * plain `Date` (its prototype `Date.prototype`, no own property) of the
 * instant written, or what was returned instead.
 */
function readDate(value: unknown): unknown {
  if (!(value instanceof Date)) return value;
  const plain =
    Object.getPrototypeOf(value) === Date.prototype &&
    Reflect.ownKeys(value).length === 0;
  return [plain, value.getTime()];
}

function documentDates(node: unknown): unknown {
  const document = requireDefined(node) as Readonly<{
    at: unknown;
    nested: Readonly<{ on: unknown }>;
  }>;
  return { at: readDate(document.at), on: readDate(document.nested.on) };
}

function expectedDates(at: Date) {
  return {
    at: [true, at.getTime()],
    on: [true, NESTED.getTime()],
  };
}

/** One date-bearing unique field, and its `at` input for an instant. */
type ClaimShape = Readonly<{
  label: string;
  schema: z.ZodType;
  input: (instant: Date) => unknown;
  /** Whether a read returns this position as a `Date`. */
  readsAsDate: boolean;
}>;

const CLAIM_SHAPES: readonly ClaimShape[] = [
  {
    label: "z.date()",
    schema: z.date(),
    input: (instant) => new Date(instant),
    readsAsDate: true,
  },
  {
    label: "z.string().transform(text => new Date(text))",
    schema: z.string().transform((text) => new Date(text)),
    input: (instant) => instant.toISOString(),
    readsAsDate: false,
  },
  {
    label: "z.union([z.date(), z.string()])",
    schema: z.union([z.date(), z.string()]),
    input: (instant) => new Date(instant),
    readsAsDate: false,
  },
  {
    label: "z.any()",
    schema: z.any(),
    input: (instant) => new Date(instant),
    readsAsDate: false,
  },
];

const CLAIM_KIND = "RoundTripSlot";
const CLAIM_CONSTRAINT = "round_trip_slot_at";

function claimSchema(shape: ClaimShape) {
  return z.object({ title: z.string(), at: shape.schema });
}

function buildClaimGraph(id: string, shape: ClaimShape) {
  const Slot = defineNode(CLAIM_KIND, { schema: claimSchema(shape) });
  return defineGraph({
    id,
    nodes: {
      [CLAIM_KIND]: {
        type: Slot,
        unique: [
          {
            name: CLAIM_CONSTRAINT,
            fields: ["at"],
            scope: "kind",
            collation: "binary",
          },
        ],
      },
    },
    edges: {},
  });
}

/** The live key the claim relation holds for `nodeId`. */
async function liveClaimKey(
  backend: Pick<GraphBackend, "execute" | "tableNames">,
  graphId: string,
  nodeId: string,
): Promise<string | undefined> {
  const schema = createSqlSchema(backend.tableNames);
  const rows = await backend.execute<Readonly<{ key: string }>>(
    asCompiledRowsSql(sql`
      SELECT key
      FROM ${sql.identifier(schema.tables.uniques)}
      WHERE graph_id = ${graphId}
        AND constraint_name = ${CLAIM_CONSTRAINT}
        AND node_id = ${nodeId}
        AND deleted_at IS NULL
    `),
  );
  return rows[0]?.key;
}

function readProps(node: unknown): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(requireDefined(node) as Record<string, unknown>).filter(
      ([key]) => key !== "id" && key !== "kind" && key !== "meta",
    ),
  );
}

export function registerDateReadWriteRoundTripIntegrationTests(
  context: IntegrationTestContext,
): void {
  describe("a Date written through each write path reads back as the same instant", () => {
    it("create, update, upsertById, updateWhere and the bulk writes", async () => {
      const store = await context.createStore(
        buildRoundTripGraph("date_round_trip_writes"),
      );
      const documents = store.nodes.RoundTripDoc;
      const created = await documents.create(
        documentInput("created", CREATED),
        {
          id: "created",
        },
      );
      const updated = await documents.create(
        documentInput("updated", CREATED),
        {
          id: "updated",
        },
      );
      await documents.update(updated.id, {
        at: new Date(PATCHED),
        nested: { on: new Date(NESTED) },
      });
      await documents.upsertById(
        "upserted",
        documentInput("upserted", CREATED),
      );
      await documents.upsertById(
        "upserted",
        documentInput("upserted", PATCHED),
      );
      await documents.create(documentInput("patched", CREATED), {
        id: "patched",
      });
      const patched = await documents.updateWhere({
        where: (node) => node.id.eq("patched"),
        patch: { at: new Date(PATCHED) },
      });
      expect(patched.affectedCount).toBe(1);
      await documents.bulkCreate([
        { props: documentInput("bulk", CREATED), id: "bulk" },
      ]);
      await documents.bulkUpsertById([
        { id: "bulk-upserted", props: documentInput("bulk-upserted", PATCHED) },
      ]);

      const expected: Readonly<Record<string, Date>> = {
        created: CREATED,
        updated: PATCHED,
        upserted: PATCHED,
        patched: PATCHED,
        bulk: CREATED,
        "bulk-upserted": PATCHED,
      };
      for (const [id, at] of Object.entries(expected)) {
        expect([
          id,
          documentDates(await documents.getById(id as never)),
        ]).toEqual([id, expectedDates(at)]);
      }
      expect(documentDates(created)).toEqual(expectedDates(CREATED));
      const found = await documents.find();
      expect(
        Object.fromEntries(found.map((node) => [node.id, documentDates(node)])),
      ).toEqual(
        Object.fromEntries(
          Object.entries(expected).map(([id, at]) => [id, expectedDates(at)]),
        ),
      );
    });

    it("edge create and update", async () => {
      const store = await context.createStore(
        buildRoundTripGraph("date_round_trip_edges"),
      );
      const from = await store.nodes.RoundTripDoc.create(
        documentInput("from", CREATED),
      );
      const to = await store.nodes.RoundTripDoc.create(
        documentInput("to", CREATED),
      );
      const link = await store.edges.roundTripLink.create(from, to, {
        at: new Date(CREATED),
      });
      expect(readDate(link.at)).toEqual([true, CREATED.getTime()]);
      await store.edges.roundTripLink.update(link.id, {
        at: new Date(PATCHED),
      });
      const read = await store.edges.roundTripLink.getById(link.id);
      expect(readDate(read?.at)).toEqual([true, PATCHED.getTime()]);
      const [outgoing] = await store.edges.roundTripLink.findFrom(from);
      expect(readDate(outgoing?.at)).toEqual([true, PATCHED.getTime()]);
    });

    it("importGraph of an exported document", async () => {
      const source = await context.createStore(
        buildRoundTripGraph("date_round_trip_export"),
      );
      const from = await source.nodes.RoundTripDoc.create(
        documentInput("from", CREATED),
        { id: "from" },
      );
      const to = await source.nodes.RoundTripDoc.create(
        documentInput("to", PATCHED),
        { id: "to" },
      );
      await source.edges.roundTripLink.create(
        from,
        to,
        { at: new Date(PATCHED) },
        { id: "link" },
      );
      const exported = await exportGraph(source);
      const target = await context.createStore(
        buildRoundTripGraph("date_round_trip_import"),
      );
      const result = await importGraph(target, exported, {
        onConflict: "error",
        onUnknownProperty: "error",
      });
      expect(result.errors).toEqual([]);
      expect(
        documentDates(await target.nodes.RoundTripDoc.getById(from.id)),
      ).toEqual(expectedDates(CREATED));
      expect(
        documentDates(await target.nodes.RoundTripDoc.getById(to.id)),
      ).toEqual(expectedDates(PATCHED));
      const link = await target.edges.roundTripLink.getById("link" as never);
      expect(readDate(link?.at)).toEqual([true, PATCHED.getTime()]);
      // The export of what was imported keeps the stored bytes.
      const reexported = await exportGraph(target);
      expect(reexported.nodes).toEqual(exported.nodes);
    });
  });

  describe("bulk and constraint reads return the Date", () => {
    it("getByIds, findByConstraint, bulkFindByConstraint and bulkFindByIndex", async () => {
      const store = await context.createStore(
        buildRoundTripGraph("date_round_trip_bulk_reads"),
      );
      const documents = store.nodes.RoundTripDoc;
      const first = await documents.create(documentInput("first", CREATED));
      const second = await documents.create(documentInput("second", PATCHED));
      const byIds = await documents.getByIds([first.id, second.id]);
      expect(byIds.map((node) => documentDates(node))).toEqual([
        expectedDates(CREATED),
        expectedDates(PATCHED),
      ]);
      expect(
        documentDates(
          await documents.findByConstraint("round_trip_title", {
            ...documentInput("second", PATCHED),
          }),
        ),
      ).toEqual(expectedDates(PATCHED));
      const [constrained] = await documents.bulkFindByConstraint(
        "round_trip_title",
        [{ props: documentInput("first", CREATED) }],
      );
      expect(documentDates(constrained)).toEqual(expectedDates(CREATED));
      const found = await documents.getOrCreateByConstraint(
        "round_trip_title",
        documentInput("first", CREATED),
      );
      expect([found.action, documentDates(found.node)]).toEqual([
        "found",
        expectedDates(CREATED),
      ]);
      const [grouped] = await documents.bulkFindByIndex("round_trip_group", [
        { props: { group: "g" } },
      ]);
      expect(
        requireDefined(grouped)
          .map((node) => [node.title, documentDates(node)])
          .toSorted(([left], [right]) =>
            String(left).localeCompare(String(right)),
          ),
      ).toEqual([
        ["first", expectedDates(CREATED)],
        ["second", expectedDates(PATCHED)],
      ]);
    });

    it("each read returns its own plain Date", async () => {
      const store = await context.createStore(
        buildRoundTripGraph("date_round_trip_fresh_dates"),
      );
      const created = await store.nodes.RoundTripDoc.create(
        documentInput("fresh", CREATED),
      );
      const firstRead = requireDefined(
        await store.nodes.RoundTripDoc.getById(created.id),
      );
      // A caller changing the Date one read returned changes no other read.
      firstRead.at.setUTCFullYear(2030);
      const secondRead = requireDefined(
        await store.nodes.RoundTripDoc.getById(created.id),
      );
      expect(secondRead.at).not.toBe(firstRead.at);
      expect(documentDates(secondRead)).toEqual(expectedDates(CREATED));
    });
  });

  describe("a read's props handed back to a write keep the earlier release's claim key", () => {
    describe.each(CLAIM_SHAPES.map((shape) => [shape.label, shape] as const))(
      "%s",
      (_label, shape) => {
        it("update() and upsertById() of a read's props", async () => {
          const store = await context.createStore(
            buildClaimGraph(
              `date_round_trip_claim_${shape.label.replaceAll(/\W+/g, "_")}`,
              shape,
            ),
          );
          const collection = store.nodes[CLAIM_KIND];
          const createProps = { title: "row", at: shape.input(CREATED) };
          await collection.create(createProps, { id: "row" });
          const createKey = mainUniqueFieldsKey(
            claimSchema(shape),
            claimSchema(shape).parse(createProps),
            ["at"],
            "binary",
          );
          const read = readProps(await collection.getById("row" as never)) as {
            title: string;
            at: unknown;
          };
          // What the earlier release's read returned: the stored text.
          const storedText = CREATED.toISOString();
          const readAt = read.at;
          expect(readAt instanceof Date ? readAt.getTime() : readAt).toEqual(
            shape.readsAsDate ? CREATED.getTime() : storedText,
          );
          // The earlier release's read returned the stored text at every
          // position here, and its write kept the create's claim for that
          // text (a `z.date()` write refused the text with a ValidationError).
          // Handing back what a read returns now keeps that same claim, also
          // when another property changes and the claim is re-derived.
          const keys: Record<string, string | undefined> = {
            created: await liveClaimKey(store.backend, store.graphId, "row"),
          };
          await collection.update("row" as never, read);
          keys["update"] = await liveClaimKey(
            store.backend,
            store.graphId,
            "row",
          );
          await collection.upsertById("row", read);
          keys["upsertById"] = await liveClaimKey(
            store.backend,
            store.graphId,
            "row",
          );
          await collection.update("row" as never, {
            ...read,
            title: "renamed",
          });
          keys["renamed"] = await liveClaimKey(
            store.backend,
            store.graphId,
            "row",
          );
          expect(keys).toEqual({
            created: createKey,
            update: createKey,
            upsertById: createKey,
            renamed: createKey,
          });
        });
      },
    );
  });

  // Open regressions the self-review reproduced. Each case states the
  // behaviour main has and fails on this branch, so it is declared with
  // `it.fails`; it turns red the day the behaviour is restored.
  describe("open: reproduced, not fixed on this branch", () => {
    it.fails(
      "a read's props of a z.string().pipe(z.coerce.date()) property handed back to update() and upsertById() are accepted, as on main",
      async () => {
        const PipedDocument = defineNode("RoundTripPipedDoc", {
          schema: z.object({
            title: z.string(),
            at: z.string().pipe(z.coerce.date()),
          }),
        });
        const store = await context.createStore(
          defineGraph({
            id: "date_round_trip_piped",
            nodes: { RoundTripPipedDoc: { type: PipedDocument } },
            edges: {},
          }),
        );
        const pipedDocuments = store.nodes.RoundTripPipedDoc;
        await pipedDocuments.create(
          { title: "piped", at: CREATED.toISOString() },
          { id: "piped" },
        );
        const read = readProps(await pipedDocuments.getById("piped" as never));
        // Main read the stored text here, which the string input accepts; this
        // branch reads a `Date`, which `z.string()` refuses.
        await pipedDocuments.update("piped" as never, read);
        await pipedDocuments.upsertById("piped", read as never);
      },
    );

    it.fails(
      "first() of a selected field over kinds that disagree on its date-ness returns what execute() returns",
      async () => {
        const DatedEvent = defineNode("RoundTripDatedEvent", {
          schema: z.object({ label: z.string(), at: z.date() }),
        });
        const TransformedEvent = defineNode("RoundTripTransformedEvent", {
          schema: z.object({
            label: z.string(),
            at: z.string().transform((text) => new Date(text)),
          }),
        });
        const store = await context.createStore(
          defineGraph({
            id: "date_round_trip_alias_terminals",
            nodes: {
              RoundTripDatedEvent: { type: DatedEvent },
              RoundTripTransformedEvent: { type: TransformedEvent },
            },
            edges: {},
          }),
        );
        await store.nodes.RoundTripDatedEvent.create({
          label: "a",
          at: new Date(CREATED),
        });
        await store.nodes.RoundTripTransformedEvent.create({
          label: "b",
          at: CREATED.toISOString(),
        });
        const query = () =>
          store
            .query()
            .from(["RoundTripDatedEvent", "RoundTripTransformedEvent"], "e")
            .orderBy("e", "label", "asc")
            .select((ctx) => ({ at: ctx.e.at }));
        const [executed] = await query().execute();
        const first = await query().first();
        expect(readDate(first?.at)).toEqual(readDate(executed?.at));
      },
    );
  });
}
