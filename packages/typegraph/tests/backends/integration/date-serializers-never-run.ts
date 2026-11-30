/**
 * The store never runs a caller's `Date` serializer.
 *
 * `JSON.stringify` calls a value's own `toJSON()` before a replacer sees it,
 * so a `Date` carrying its own `toJSON` (an own property or a subclass) had
 * it run once per serialisation of the props: one that advanced the `Date` a
 * year per call made a create store a date four years on and key its
 * uniqueness claim from yet another instant, so a duplicate of the stored
 * date was accepted; one that threw escaped from `create()`. Every write now
 * replaces each `Date` in its validated props by the ISO text of its instant,
 * read once from the `Date` itself, before anything is serialised.
 *
 * Each case asserts what survived: the stored row, the live claim, history,
 * and that the caller's serializers ran zero times.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  asNodeId,
  defineEdge,
  defineGraph,
  defineNode,
  type GraphBackend,
} from "../../../src";
import {
  exportGraph,
  importGraph,
  trustedImportGraph,
} from "../../../src/interchange";
import { createSqlSchema } from "../../../src/query/compiler/schema";
import { sql } from "../../../src/query/sql-fragment";
import { asCompiledRowsSql } from "../../../src/query/sql-intent";
import { compareStrings } from "../../../src/utils/compare";
import { requireDefined } from "../../../src/utils/presence";
import { expectObservation } from "../../helpers/known-defect";
import { type IntegrationTestContext } from "./test-context";

const PUBLISHED = new Date("2024-01-02T03:04:05.678Z");
const REVIEWED = new Date("2024-02-03T04:05:06.789Z");
const LATER = new Date("2025-06-01T00:00:00.000Z");
const STORED = PUBLISHED.toISOString();
const CONSTRAINT = "serialized_date_doc_at";
const DAY_MS = 86_400_000;

const SerializedDateDocument = defineNode("SerializedDateDoc", {
  schema: z.object({
    title: z.string(),
    at: z.date(),
    seenAt: z.date().optional(),
    review: z.object({ at: z.date(), by: z.string() }).optional(),
    revisions: z.array(z.date()).optional(),
    extra: z.any().optional(),
  }),
});

/** A date the schema also accepts as a string: its stored text reads back as one. */
const SerializedUnionDocument = defineNode("SerializedUnionDoc", {
  schema: z.object({ at: z.union([z.date(), z.string()]) }),
});
const UNION_CONSTRAINT = "serialized_union_doc_at";

const serializedDateCites = defineEdge("serializedDateCites", {
  schema: z.object({ at: z.date(), seenAt: z.date().optional() }),
});

function buildGraph(id: string) {
  return defineGraph({
    id,
    nodes: {
      SerializedDateDoc: {
        type: SerializedDateDocument,
        unique: [
          {
            name: CONSTRAINT,
            fields: ["at"],
            scope: "kind",
            collation: "binary",
          },
        ],
      },
      SerializedUnionDoc: {
        type: SerializedUnionDocument,
        unique: [
          {
            name: UNION_CONSTRAINT,
            fields: ["at"],
            scope: "kind",
            collation: "binary",
          },
        ],
      },
    },
    edges: {
      serializedDateCites: {
        type: serializedDateCites,
        from: [SerializedDateDocument],
        to: [SerializedDateDocument],
      },
    },
  });
}

/**
 * How many times a disguised `Date`'s own methods ran: `count` for the
 * serializers TypeGraph never calls, `validationReads` for its own `getTime`,
 * which the schema's validation calls (`z.date()` checks
 * `input.getTime()`), not TypeGraph.
 */
interface SerializerCalls {
  count: number;
  validationReads: number;
}

function noCalls(): SerializerCalls {
  return { count: 0, validationReads: 0 };
}

/**
 * The methods a caller's `Date` can carry. TypeGraph calls none of them: it
 * reads the instant once through `Date.prototype.getTime`, never the
 * instance's own, and never calls `toJSON`. `getTime` is the one the schema's
 * own validation calls (`z.date()`), so a disguise counts it separately and
 * answers the instant the `Date` holds; a `getTime` that advances it is its
 * own case below.
 */
const SERIALIZERS = ["toJSON", "toISOString", "valueOf", "getTime"] as const;

/** The `getTime` a disguise carries: counted, answering the held instant. */
function countedGetTime(date: Date, calls: SerializerCalls): () => number {
  return () => {
    calls.validationReads += 1;
    return Date.prototype.getTime.call(date);
  };
}

/**
 * A `Date` holding `instant` whose own `toJSON`, `toISOString` and `valueOf`
 * each advance it by a year and count the call.
 */
function advancingDate(instant: Date, calls: SerializerCalls): Date {
  const date = new Date(instant);
  for (const name of SERIALIZERS) {
    Object.defineProperty(date, name, {
      value:
        name === "getTime" ?
          countedGetTime(date, calls)
        : () => {
            calls.count += 1;
            const year = Date.prototype.getUTCFullYear.call(date);
            Date.prototype.setUTCFullYear.call(date, year + 1);
            return Date.prototype.toISOString.call(date);
          },
    });
  }
  return date;
}

/** A `Date` subclass whose serializers advance it by a year and count. */
function advancingSubclassDate(instant: Date, calls: SerializerCalls): Date {
  class AdvancingDate extends Date {
    private advance(): string {
      calls.count += 1;
      super.setUTCFullYear(super.getUTCFullYear() + 1);
      return super.toISOString();
    }
    override toJSON(): string {
      return this.advance();
    }
    override toISOString(): string {
      return this.advance();
    }
    override valueOf(): number {
      this.advance();
      return super.getTime();
    }
    override getTime(): number {
      calls.validationReads += 1;
      return super.getTime();
    }
  }
  return new AdvancingDate(instant.getTime());
}

/**
 * A `Date` holding `instant` whose own serializers count and throw. Its
 * `getTime` does not throw: validation calls it, so one that threw would
 * escape from the schema's parse before TypeGraph reads anything.
 */
function throwingDate(instant: Date, calls: SerializerCalls): Date {
  const date = new Date(instant);
  for (const name of SERIALIZERS) {
    Object.defineProperty(date, name, {
      value:
        name === "getTime" ?
          countedGetTime(date, calls)
        : () => {
            calls.count += 1;
            throw new Error(`caller ${name} ran`);
          },
    });
  }
  return date;
}

type LiveClaim = Readonly<{ key: string; node_id: string }>;

/** Every live claim of the date constraint, read from the claim relation. */
async function liveClaims(
  backend: Pick<GraphBackend, "execute" | "tableNames">,
  graphId: string,
  constraintName: string = CONSTRAINT,
): Promise<readonly LiveClaim[]> {
  const schema = createSqlSchema(backend.tableNames);
  const rows = await backend.execute<LiveClaim>(
    asCompiledRowsSql(sql`
      SELECT key, node_id
      FROM ${sql.identifier(schema.tables.uniques)}
      WHERE graph_id = ${graphId}
        AND constraint_name = ${constraintName}
        AND deleted_at IS NULL
    `),
  );
  return rows
    .map((row) => ({ key: row.key, node_id: row.node_id }))
    .toSorted((left, right) => compareStrings(left.node_id, right.node_id));
}

/** Whether a write was refused, by error name, or completed. */
async function outcome(write: () => Promise<unknown>): Promise<string> {
  try {
    await write();
    return "written";
  } catch (error) {
    return error instanceof Error ? error.name : String(error);
  }
}

/** The claim key a top-level date takes: its stored text, JSON-quoted. */
function dateKey(date: Date): string {
  return JSON.stringify(date.toISOString());
}

export function registerDateSerializerIntegrationTests(
  context: IntegrationTestContext,
): void {
  describe.each([
    ["an own toJSON that advances it", advancingDate],
    ["a subclass whose toJSON advances it", advancingSubclassDate],
    ["an own toJSON that throws", throwingDate],
  ] as const)("a Date with %s", (label, disguise) => {
    const graphId = (suffix: string) =>
      `date_serializer_${label.replaceAll(/\W+/g, "_")}_${suffix}`;

    it("create stores and claims the instant it held at validation, running none of its serializers", async () => {
      const store = await context.createStore(buildGraph(graphId("create")));
      const calls = noCalls();
      const at = disguise(PUBLISHED, calls);
      const created = await store.nodes.SerializedDateDoc.create(
        {
          title: "created",
          at,
          review: { at: disguise(PUBLISHED, calls), by: "editor" },
          revisions: [disguise(PUBLISHED, calls), REVIEWED],
        },
        { id: "created" },
      );
      const read = await store.nodes.SerializedDateDoc.getById(
        asNodeId("created"),
      );
      const duplicate = await outcome(() =>
        store.nodes.SerializedDateDoc.create({
          title: "duplicate",
          at: new Date(PUBLISHED),
        }),
      );
      const found = await store.nodes.SerializedDateDoc.findByConstraint(
        CONSTRAINT,
        { title: "probe", at: new Date(PUBLISHED) },
      );
      const matched = await store
        .query()
        .from("SerializedDateDoc", "d")
        .whereNode("d", (d) => d.at.eq(new Date(PUBLISHED)))
        .select((ctx) => ctx.d.id)
        .execute();
      // The reads of the `Date`s' own `getTime` that the kind's schema makes
      // when it parses the same props, with TypeGraph not involved.
      const parseCalls = noCalls();
      SerializedDateDocument.schema.parse({
        title: "created",
        at: disguise(PUBLISHED, parseCalls),
        review: { at: disguise(PUBLISHED, parseCalls), by: "editor" },
        revisions: [disguise(PUBLISHED, parseCalls), REVIEWED],
      });
      expect({
        calls: calls.count,
        validationReads: calls.validationReads,
        instantAfterWrite: Date.prototype.getTime.call(at),
        created: [created.at, created.review, created.revisions],
        stored: [read?.at, read?.review, read?.revisions],
        claims: await liveClaims(store.backend, store.graphId),
        duplicate,
        found: found?.id,
        matched,
      }).toEqual({
        calls: 0,
        validationReads: parseCalls.validationReads,
        instantAfterWrite: PUBLISHED.getTime(),
        created: [
          STORED,
          { at: STORED, by: "editor" },
          [STORED, REVIEWED.toISOString()],
        ],
        stored: [
          STORED,
          { at: STORED, by: "editor" },
          [STORED, REVIEWED.toISOString()],
        ],
        claims: [{ key: dateKey(PUBLISHED), node_id: "created" }],
        duplicate: "UniquenessError",
        found: "created",
        matched: ["created"],
      });
    });

    it("every other node and edge write stores the instant, running none of its serializers", async () => {
      const store = await context.createStore(buildGraph(graphId("writes")));
      const calls = noCalls();
      const date = () => disguise(PUBLISHED, calls);
      const target = await store.nodes.SerializedDateDoc.create(
        { title: "target", at: LATER },
        { id: "target" },
      );
      await store.nodes.SerializedDateDoc.update(target.id, {
        seenAt: date(),
      });
      await store.nodes.SerializedDateDoc.upsertById("upserted", {
        title: "upserted",
        at: REVIEWED,
        seenAt: date(),
      });
      await store.nodes.SerializedDateDoc.bulkCreate([
        {
          props: {
            title: "bulk",
            at: new Date("2023-01-01T00:00:00.000Z"),
            seenAt: date(),
          },
          id: "bulk",
        },
      ]);
      await store.nodes.SerializedDateDoc.bulkUpsertById([
        {
          id: "bulk-upserted",
          props: {
            title: "bulk-upserted",
            at: new Date("2023-02-01T00:00:00.000Z"),
            seenAt: date(),
          },
        },
      ]);
      const gotten =
        await store.nodes.SerializedDateDoc.getOrCreateByConstraint(
          CONSTRAINT,
          { title: "got", at: date() },
        );
      await store.nodes.SerializedDateDoc.updateWhere({
        where: (node) => node.id.eq("bulk"),
        patch: { review: { at: date(), by: "set" } },
      });
      await store.nodes.SerializedDateDoc.compareAndSet(asNodeId("target"), {
        expected: { title: "target" },
        patch: { revisions: [date()] },
      });
      const edge = await store.edges.serializedDateCites.create(
        target,
        gotten.node,
        { at: date() },
      );
      await store.edges.serializedDateCites.update(edge.id, {
        seenAt: date(),
      });
      const read = async (id: string) =>
        requireDefined(
          await store.nodes.SerializedDateDoc.getById(asNodeId(id)),
        );
      const readEdge = requireDefined(
        await store.edges.serializedDateCites.getById(edge.id),
      );
      const [updated, upserted, bulk, bulkUpserted] = await Promise.all([
        read("target"),
        read("upserted"),
        read("bulk"),
        read("bulk-upserted"),
      ]);
      const claims = await liveClaims(store.backend, store.graphId);
      expect({
        calls: calls.count,
        updated: updated.seenAt,
        upserted: upserted.seenAt,
        bulk: bulk.seenAt,
        bulkUpserted: bulkUpserted.seenAt,
        gotten: [gotten.action, gotten.node.at],
        setUpdated: bulk.review,
        compareAndSet: updated.revisions,
        edge: [readEdge.at, readEdge.seenAt],
        claim: claims.find((claim) => claim.node_id === gotten.node.id)?.key,
      }).toEqual({
        calls: 0,
        updated: STORED,
        upserted: STORED,
        bulk: STORED,
        bulkUpserted: STORED,
        gotten: ["created", STORED],
        setUpdated: { at: STORED, by: "set" },
        compareAndSet: [STORED],
        edge: [STORED, STORED],
        claim: dateKey(PUBLISHED),
      });
    });

    it("importGraph of an in-memory document stores and claims the instant, under every unknown-property strategy", async () => {
      for (const onUnknownProperty of ["error", "strip", "allow"] as const) {
        const target = await context.createStore(
          buildGraph(graphId(`import_${onUnknownProperty}`)),
        );
        const header = await exportGraph(target);
        const calls = noCalls();
        const result = await importGraph(
          target,
          {
            ...header,
            nodes: [
              {
                kind: "SerializedDateDoc",
                id: "imported",
                properties: {
                  title: "imported",
                  at: disguise(PUBLISHED, calls),
                  revisions: [disguise(PUBLISHED, calls)],
                  // `strip` and `allow` take their own branch only for a document
                  // carrying an undeclared property, which `error` refuses.
                  ...(onUnknownProperty === "error" ?
                    {}
                  : { legacyNote: "kept" }),
                },
              },
            ],
            edges: [],
          },
          { onConflict: "error", onUnknownProperty },
        );
        const read = await target.nodes.SerializedDateDoc.getById(
          asNodeId("imported"),
        );
        expect({
          errors: result.errors,
          calls: calls.count,
          stored: [read?.at, read?.revisions],
          claims: await liveClaims(target.backend, target.graphId),
          duplicate: await outcome(() =>
            target.nodes.SerializedDateDoc.create({
              title: "duplicate",
              at: new Date(PUBLISHED),
            }),
          ),
        }).toEqual({
          errors: [],
          calls: 0,
          stored: [STORED, [STORED]],
          claims: [{ key: dateKey(PUBLISHED), node_id: "imported" }],
          duplicate: "UniquenessError",
        });
      }
    });

    it("history records the instant, running none of its serializers", async () => {
      const store = await context.createHistoryStore(
        buildGraph(graphId("history")),
      );
      const calls = noCalls();
      await store.nodes.SerializedDateDoc.create(
        { title: "recorded", at: disguise(PUBLISHED, calls) },
        { id: "recorded" },
      );
      await store.nodes.SerializedDateDoc.update(asNodeId("recorded"), {
        seenAt: disguise(PUBLISHED, calls),
      });
      const recorded = await store
        .asOfRecorded(requireDefined(await store.recordedNow()))
        .nodes.SerializedDateDoc.getById(asNodeId("recorded"));
      expect({
        calls: calls.count,
        recorded: [recorded?.at, recorded?.seenAt],
      }).toEqual({ calls: 0, recorded: [STORED, STORED] });
    });

    it("findByEndpoints matches the instant it holds, running none of its serializers", async () => {
      // The match props are the caller's, which no validation renders, so the
      // lookup renders them itself before comparing them with the stored row.
      const store = await context.createStore(buildGraph(graphId("match")));
      const from = await store.nodes.SerializedDateDoc.create(
        { title: "from", at: LATER },
        { id: "from" },
      );
      const to = await store.nodes.SerializedDateDoc.create(
        { title: "to", at: REVIEWED },
        { id: "to" },
      );
      const edge = await store.edges.serializedDateCites.create(from, to, {
        at: PUBLISHED,
      });
      const calls = noCalls();
      const found = await store.edges.serializedDateCites.findByEndpoints(
        from,
        to,
        { matchOn: ["at"], props: { at: disguise(PUBLISHED, calls) } },
      );
      expect({ calls: calls.count, found: found?.id }).toEqual({
        calls: 0,
        found: edge.id,
      });
    });
  });

  it("a Date whose own getTime advances it is read by validation, never by TypeGraph: the stored value and the claim agree", async () => {
    // `z.date()` calls the input's own `getTime()` once to check it is
    // valid; TypeGraph then reads the instant once through
    // `Date.prototype.getTime`. So the instant stored is the one the
    // validation's call left, and the claim is keyed from that same instant.
    const store = await context.createStore(
      buildGraph("date_serializer_advancing_get_time"),
    );
    let reads = 0;
    const at = new Date(PUBLISHED);
    Object.defineProperty(at, "getTime", {
      value: () => {
        reads += 1;
        const year = Date.prototype.getUTCFullYear.call(at);
        Date.prototype.setUTCFullYear.call(at, year + 1);
        return Date.prototype.getTime.call(at);
      },
    });
    const created = await store.nodes.SerializedDateDoc.create(
      { title: "advanced", at },
      { id: "advanced" },
    );
    const advanced = new Date(PUBLISHED);
    advanced.setUTCFullYear(advanced.getUTCFullYear() + reads);
    const duplicate = await outcome(() =>
      store.nodes.SerializedDateDoc.create({
        title: "duplicate",
        at: new Date(advanced),
      }),
    );
    expect({
      reads,
      stored: created.at,
      claims: await liveClaims(store.backend, store.graphId),
      duplicate,
    }).toEqual({
      reads: 1,
      stored: advanced.toISOString(),
      claims: [{ key: dateKey(advanced), node_id: "advanced" }],
      duplicate: "UniquenessError",
    });
  });

  describe("values the stored rendering does not replace", () => {
    it("control: an invalid Date is refused with a ValidationError before anything is written", async () => {
      const store = await context.createStore(
        buildGraph("date_serializer_nan"),
      );
      const refused = await outcome(() =>
        store.nodes.SerializedDateDoc.create({
          title: "nan",
          at: PUBLISHED,
          extra: { when: new Date(Number.NaN) },
        }),
      );
      const rows = await store.nodes.SerializedDateDoc.find();
      expect({
        refused,
        rows: rows.length,
        claims: await liveClaims(store.backend, store.graphId),
      }).toEqual({ refused: "ValidationError", rows: 0, claims: [] });
    });

    it("a Date behind a getter is read once: the instant validated is the instant stored", async () => {
      // `z.any()` passes the caller's object through, so its getter is the
      // caller's code. Each read answers a later year; the first read is the
      // only one, so the stored instant is the storable one that was decided
      // on, not the year-10000 one a second read would return.
      const store = await context.createStore(
        buildGraph("date_serializer_getter"),
      );
      const reads = { count: 0 };
      const extra = {
        get when(): Date {
          reads.count += 1;
          return reads.count === 1 ?
              new Date(PUBLISHED)
            : new Date("+010000-01-01T00:00:00.000Z");
        },
      };
      const created = await store.nodes.SerializedDateDoc.create({
        title: "getter",
        at: LATER,
        extra,
      });
      const read = await store.nodes.SerializedDateDoc.getById(created.id);
      const stored: unknown = read?.extra;
      expect({ reads: reads.count, stored }).toEqual({
        reads: 1,
        stored: { when: STORED },
      });
    });

    it("a Date the schema reads back as a string keeps the key every earlier release claimed for it", async () => {
      // Under `z.union([z.date(), z.string()])` a create of a `Date` claims
      // its JSON-quoted ISO text, the key every earlier release claimed for
      // it, so an existing claim keeps refusing its duplicate. The stored
      // text reads back as a string, and a create of that text claims it
      // unquoted, so the two creates store the same bytes under two keys:
      // the disagreement main already has, which the claim repair work
      // resolves.
      const store = await context.createStore(
        buildGraph("date_serializer_union_key"),
      );
      await store.nodes.SerializedUnionDoc.create(
        { at: new Date(PUBLISHED) },
        { id: "dated" },
      );
      const claims = await liveClaims(
        store.backend,
        store.graphId,
        UNION_CONSTRAINT,
      );
      const duplicate = await outcome(() =>
        store.nodes.SerializedUnionDoc.create({ at: new Date(PUBLISHED) }),
      );
      expect({ claims, duplicate }).toEqual({
        claims: [{ key: dateKey(PUBLISHED), node_id: "dated" }],
        duplicate: "UniquenessError",
      });
      expectObservation({
        lane: { dialect: store.backend.dialect },
        observed: await outcome(() =>
          store.nodes.SerializedUnionDoc.create({ at: STORED }),
        ),
        correct: "UniquenessError",
        defects: [
          {
            label: "union date and its text keyed apart",
            on: {},
            today: "written",
          },
        ],
      });
    });

    it("a set update re-keys a union Date's claim from its stored text", async () => {
      // A set update rebuilds every claim of the rows it touched from the
      // rows as stored, not only the patched fields' claims (here the patch
      // restates the stored text). Under
      // `z.union([z.date(), z.string()])` the stored text keys unquoted, so
      // the quoted claim the create took is replaced and a create of the
      // same `Date` is admitted: the disagreement main already has.
      const store = await context.createStore(
        buildGraph("date_serializer_union_set_update"),
      );
      await store.nodes.SerializedUnionDoc.create(
        { at: new Date(PUBLISHED) },
        { id: "dated" },
      );
      await store.nodes.SerializedUnionDoc.updateWhere({
        where: (node) => node.id.eq("dated"),
        patch: { at: STORED },
      });
      expectObservation({
        lane: { dialect: store.backend.dialect },
        observed: await outcome(() =>
          store.nodes.SerializedUnionDoc.create({ at: new Date(PUBLISHED) }),
        ),
        correct: "UniquenessError",
        defects: [
          {
            label: "union date and its text keyed apart",
            on: {},
            today: "written",
          },
        ],
      });
    });

    it("getOrCreateByEndpoints under a rewriting .overwrite() matches one instant and stores another", async () => {
      // The create leg matches on the props it parsed and hands that parse's
      // output to the edge create, which parses it again: a schema whose
      // `.overwrite()` moves the date on every parse stores a date the match
      // never compared, so the same request repeated creates another edge.
      // Main behaves the same way: the re-parse of values a write already
      // parsed is the deferred update-validation design's to remove.
      const shiftedCites = defineEdge("shiftedCites", {
        schema: z.object({
          at: z.date().overwrite((date) => new Date(date.getTime() + DAY_MS)),
        }),
      });
      const store = await context.createStore(
        defineGraph({
          id: "date_serializer_shifted_endpoints",
          nodes: { SerializedDateDoc: { type: SerializedDateDocument } },
          edges: {
            shiftedCites: {
              type: shiftedCites,
              from: [SerializedDateDocument],
              to: [SerializedDateDocument],
            },
          },
        }),
      );
      const from = await store.nodes.SerializedDateDoc.create(
        { title: "from", at: LATER },
        { id: "from" },
      );
      const to = await store.nodes.SerializedDateDoc.create(
        { title: "to", at: REVIEWED },
        { id: "to" },
      );
      const request = () =>
        store.edges.shiftedCites.getOrCreateByEndpoints(
          from,
          to,
          { at: new Date(PUBLISHED) },
          { matchOn: ["at"] },
        );
      const first = await request();
      const second = await request();
      const edges = await store.edges.shiftedCites.find();
      expect(first.action).toBe("created");
      expectObservation({
        lane: { dialect: store.backend.dialect },
        observed: { second: second.action, edges: edges.length },
        correct: { second: "found", edges: 1 },
        defects: [
          {
            label: "endpoint match re-parses a rewriting overwrite",
            on: {},
            today: { second: "created", edges: 2 },
          },
        ],
      });
    });

    it("a boxed primitive is stored as the primitive, and an array with its own toJSON or map as JSON writes it", async () => {
      const store = await context.createStore(
        buildGraph("date_serializer_json_values"),
      );
      const calls = noCalls();
      const serialized = Object.assign([1, 2], {
        toJSON: () => ["by the caller"],
      });
      const ownMap = Object.assign([advancingDate(PUBLISHED, calls)], {
        map: "not a function",
      });
      const created = await store.nodes.SerializedDateDoc.create({
        title: "values",
        at: PUBLISHED,
        extra: {
          // eslint-disable-next-line unicorn/new-for-builtins -- a boxed primitive is the value under test
          number: new Number(7),
          // eslint-disable-next-line unicorn/new-for-builtins -- a boxed primitive is the value under test
          string: new String("abc"),
          // eslint-disable-next-line unicorn/new-for-builtins -- a boxed primitive is the value under test
          boolean: new Boolean(false),
          serialized,
          ownMap,
        },
      });
      const read = await store.nodes.SerializedDateDoc.getById(created.id);
      const stored: unknown = read?.extra;
      expect({ calls: calls.count, stored }).toEqual({
        calls: 0,
        stored: {
          number: 7,
          string: "abc",
          boolean: false,
          serialized: ["by the caller"],
          ownMap: [STORED],
        },
      });
    });

    it("a boxed BigInt is refused as JSON refuses it, writing nothing", async () => {
      // `JSON.stringify` serialises a boxed `BigInt` through the primitive it
      // holds and throws a `TypeError` for it, so main refused the write. The
      // rendering returns the box as given, so the write still fails, rather
      // than storing the box as an empty object.
      const store = await context.createStore(
        buildGraph("date_serializer_boxed_bigint"),
      );
      const written = await outcome(() =>
        store.nodes.SerializedDateDoc.create(
          { title: "boxed", at: PUBLISHED, extra: new Object(7n) },
          { id: "boxed" },
        ),
      );
      expect({
        written,
        row: await store.nodes.SerializedDateDoc.getById(asNodeId("boxed")),
      }).toEqual({ written: "TypeError", row: undefined });
    });

    it("a boxed primitive in a set-update patch is refused as a non-JSON value, as on main", async () => {
      // A set update hands the backend a JSON patch and refuses any value that
      // is not JSON, a boxed primitive included, as main did. Rendered as the
      // primitive it boxed, a boxed `Number` was accepted and stored as the
      // primitive rather than through its own `valueOf`.
      const store = await context.createStore(
        buildGraph("date_serializer_set_update_boxed"),
      );
      const created = await store.nodes.SerializedDateDoc.create({
        title: "target",
        at: PUBLISHED,
        extra: 1,
      });
      // eslint-disable-next-line unicorn/new-for-builtins -- a boxed primitive is the value under test
      const boxed = Object.defineProperty(new Number(12.345), "valueOf", {
        value: () => 12.35,
      });
      const updated = await outcome(() =>
        store.nodes.SerializedDateDoc.updateWhere({
          where: (node) => node.id.eq(created.id),
          patch: { extra: boxed },
        }),
      );
      const read = await store.nodes.SerializedDateDoc.getById(created.id);
      const extra: unknown = read?.extra;
      expect({ updated, extra }).toEqual({
        updated: "ConfigurationError",
        extra: 1,
      });
    });

    it("a set update reads a Date behind a getter once, and refuses it where it would not read back", async () => {
      // Each read of the getter answers a later value: a storable Date, an
      // invalid one, then `null`. Validated, encoded and checked from one
      // read, the patch is refused as holding a Date `z.any()` reads back as
      // a string; read three times, it wrote `null`.
      const store = await context.createStore(
        buildGraph("date_serializer_set_update_getter"),
      );
      const created = await store.nodes.SerializedDateDoc.create({
        title: "target",
        at: PUBLISHED,
      });
      const reads = { count: 0 };
      const extra = {
        get when(): Date | null {
          reads.count += 1;
          if (reads.count === 1) return new Date(PUBLISHED);
          // eslint-disable-next-line unicorn/no-null -- the third read answers JSON null
          return reads.count === 2 ? new Date(Number.NaN) : null;
        },
      };
      const refused = await outcome(() =>
        store.nodes.SerializedDateDoc.updateWhere({
          where: (node) => node.id.eq(created.id),
          patch: { extra },
        }),
      );
      const read = await store.nodes.SerializedDateDoc.getById(created.id);
      const stored: unknown = read?.extra;
      expect({ reads: reads.count, refused, stored }).toEqual({
        reads: 1,
        refused: "ValidationError",
        stored: undefined,
      });
    });

    it("trustedImportGraph refuses an invalid Date under z.any(), writing nothing", async () => {
      const trusted = await context.createStore(
        defineGraph({
          id: "date_serializer_trusted_nan",
          nodes: { SerializedDateDoc: { type: SerializedDateDocument } },
          edges: {},
        }),
      );
      if (trusted.backend.trustedImport === undefined) return;
      const header = await exportGraph(trusted);
      const refused = await trustedImportGraph(trusted, {
        ...header,
        nodes: [
          {
            kind: "SerializedDateDoc",
            id: "nan",
            properties: {
              title: "nan",
              at: STORED,
              extra: { when: new Date(Number.NaN) },
            },
          },
        ],
        edges: [],
      }).then(
        () => "imported",
        (error: unknown) =>
          error instanceof Error ? error.name : String(error),
      );
      const rows = await trusted.nodes.SerializedDateDoc.find();
      expect({ refused, rows: rows.length }).toEqual({
        refused: "TrustedImportError",
        rows: 0,
      });
    });

    it("trustedImportGraph checks a date property's text from the one read it writes", async () => {
      // A getter is the caller's code. Its first read answers text no backend
      // compares as a date, and every later one the canonical text: the value
      // the import writes is the first read, so that is the one refused.
      const trusted = await context.createStore(
        defineGraph({
          id: "date_serializer_trusted_getter",
          nodes: { SerializedDateDoc: { type: SerializedDateDocument } },
          edges: {},
        }),
      );
      if (trusted.backend.trustedImport === undefined) return;
      const header = await exportGraph(trusted);
      let reads = 0;
      const properties = { title: "getter" };
      Object.defineProperty(properties, "at", {
        enumerable: true,
        get: () => {
          reads += 1;
          return reads === 1 ? "2024-01-02" : STORED;
        },
      });
      const refused = await trustedImportGraph(trusted, {
        ...header,
        nodes: [{ kind: "SerializedDateDoc", id: "getter", properties }],
        edges: [],
      }).then(
        () => "imported",
        (error: unknown) =>
          error instanceof Error ? error.name : String(error),
      );
      const rows = await trusted.nodes.SerializedDateDoc.find();
      expect({ refused, reads, rows: rows.length }).toEqual({
        refused: "TrustedImportError",
        reads: 1,
        rows: 0,
      });
    });

    it("control: an object with its own toJSON that is not a Date is stored as its toJSON returns", async () => {
      // Not a `Date`: the object's serialisation is the caller's, applied as
      // `JSON.stringify` applies it.
      const store = await context.createStore(
        buildGraph("date_serializer_own_tojson"),
      );
      const created = await store.nodes.SerializedDateDoc.create({
        title: "own",
        at: PUBLISHED,
        extra: {
          internal: "dropped",
          toJSON: () => ({ serialized: "by the caller" }),
        },
      });
      const read = await store.nodes.SerializedDateDoc.getById(created.id);
      expect(read?.extra).toEqual({ serialized: "by the caller" });
    });

    it("an unstorable Date inside an object with its own toJSON is refused, as on main", async () => {
      // Main's storability check walked every object's own properties, so a
      // year-0000 `Date` an object's `toJSON` serialises was refused before
      // any statement. Stored, its text fails PostgreSQL's timestamp cast.
      const store = await context.createStore(
        buildGraph("date_serializer_tojson_unstorable"),
      );
      const extra = {
        at: new Date("0000-01-01T00:00:00.000Z"),
        toJSON(): unknown {
          return { at: this.at };
        },
      };
      const written = await outcome(() =>
        store.nodes.SerializedDateDoc.create(
          { title: "year zero", at: PUBLISHED, extra },
          { id: "year-zero" },
        ),
      );
      expect({
        written,
        row: await store.nodes.SerializedDateDoc.getById(asNodeId("year-zero")),
      }).toEqual({ written: "ValidationError", row: undefined });
    });
  });
}
