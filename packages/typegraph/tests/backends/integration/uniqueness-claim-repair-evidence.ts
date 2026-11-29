/**
 * What `store.repairUniquenessClaims()` may change: a claim only when the
 * repair can prove which holder, and which stored value, the claim represents.
 * Every case here is a state a repair once got wrong:
 *
 *  - a key the key owner renders differently from a create's value and from
 *    the stored row (a nested union, objects under PostgreSQL's `jsonb`, an
 *    object default carrying undeclared keys, two Stores declaring one
 *    object's fields in two orders) must stay unaudited, so its fence stays;
 *  - a Store whose declaration is not the persisted active schema's must not
 *    write claims at all;
 *  - a released claim counts as evidence of a holder's value only when it
 *    encodes that same value, and only the get-or-create lookup's own test
 *    decides whether a released claim already answers for the value;
 *  - a dry run and an applying run agree, so a claim the dry run reports
 *    blocked is never attempted.
 *
 * Each case asserts what a later create or get-or-create of the value does,
 * which is what a claim exists for.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  ConfigurationError,
  defineGraph,
  defineNode,
  type GraphBackend,
  type NodeId,
  subClassOf,
} from "../../../src";
import { claimKeyIsRepresentationStable } from "../../../src/constraints/claim-key";
import { createSqlSchema } from "../../../src/query/compiler/schema";
import { sql } from "../../../src/query/sql-fragment";
import { asCompiledRowsSql } from "../../../src/query/sql-intent";
import { createAdapterStore } from "../../../src/store/store";
import { compareStrings } from "../../../src/utils/compare";
import { requireDefined } from "../../../src/utils/presence";
import { GENERATED_FIELD_VALUE } from "../../claim-key-schema-arbitrary";
import { propertyRuns } from "../../property/run-budget";
import { type IntegrationTestContext } from "./test-context";

const UceDate = defineNode("UceDate", {
  schema: z.object({ name: z.string(), at: z.date() }),
});
const UceCode = defineNode("UceCode", {
  schema: z.object({ code: z.string() }),
});
/** A date under a union whose inner union holds it and whose string branch reads ISO text. */
const UceNested = defineNode("UceNested", {
  schema: z.object({
    at: z.union([z.union([z.date(), z.number()]), z.string()]),
  }),
});
/**
 * Arrays of one object under two declared key orders. A create parses with
 * the first branch, whose order is not `jsonb`'s (shorter keys first).
 */
const UceArrays = defineNode("UceArrays", {
  schema: z.object({
    v: z.union([
      z.array(z.object({ bb: z.string(), a: z.string() })),
      z.array(z.object({ a: z.string(), bb: z.string() })),
    ]),
  }),
});
/**
 * An object default carrying undeclared keys out of `jsonb`'s order. The
 * default is returned unparsed, so a create keys it with its undeclared keys
 * in the literal's order.
 */
const EXTRA_KEYS_DEFAULT = { zz: "1", a: "x", b: "2" } as unknown as {
  a: string;
};
const UceDefault = defineNode("UceDefault", {
  schema: z.object({
    name: z.string(),
    v: z.object({ a: z.string() }).default(EXTRA_KEYS_DEFAULT),
  }),
});

const DATE_CONSTRAINT = "UceDate_at";
const CODE_CONSTRAINT = "UceCode_code";

function uniqueOn(name: string, field: string) {
  return [
    { name, fields: [field], scope: "kind", collation: "binary" },
  ] as const;
}

function buildGraph(id: string) {
  return defineGraph({
    id,
    nodes: {
      UceDate: { type: UceDate, unique: uniqueOn(DATE_CONSTRAINT, "at") },
      UceCode: { type: UceCode, unique: uniqueOn(CODE_CONSTRAINT, "code") },
      UceNested: { type: UceNested, unique: uniqueOn("UceNested_at", "at") },
      UceArrays: { type: UceArrays, unique: uniqueOn("UceArrays_v", "v") },
      UceDefault: { type: UceDefault, unique: uniqueOn("UceDefault_v", "v") },
    },
    edges: {},
  });
}

const UceBase = defineNode("UceBase", {
  schema: z.object({ at: z.date() }),
});
const UceSub = defineNode("UceSub", {
  schema: z.object({ at: z.date() }),
});
const SCOPED_CONSTRAINT = "Uce_at";

/**
 * One constraint name at two scopes over a hierarchy: `UceBase` probes itself
 * and `UceSub`, while `UceSub` probes only itself.
 */
function buildScopedGraph(id: string) {
  return defineGraph({
    id,
    nodes: {
      UceBase: {
        type: UceBase,
        unique: [
          {
            name: SCOPED_CONSTRAINT,
            fields: ["at"],
            scope: "kindWithSubClasses",
            collation: "binary",
          },
        ],
      },
      UceSub: { type: UceSub, unique: uniqueOn(SCOPED_CONSTRAINT, "at") },
    },
    edges: {},
    ontology: [subClassOf(UceSub, UceBase)],
  });
}

const UceName = defineNode("UceName", {
  schema: z.object({ name: z.string() }),
});

function buildNameGraph(id: string, collation: "binary" | "caseInsensitive") {
  return defineGraph({
    id,
    nodes: {
      UceName: {
        type: UceName,
        unique: [
          { name: "UceName_name", fields: ["name"], scope: "kind", collation },
        ],
      },
    },
    edges: {},
  });
}

/**
 * One object key declared in two field orders. With optional fields the two
 * declarations persist the same schema hash: the hash sorts object keys, and
 * no `required` list records the order.
 */
const UcePairAb = defineNode("UcePair", {
  schema: z.object({
    v: z.object({ a: z.string().optional(), b: z.string().optional() }),
  }),
});
const UcePairBa = defineNode("UcePair", {
  schema: z.object({
    v: z.object({ b: z.string().optional(), a: z.string().optional() }),
  }),
});

function buildPairGraph(id: string, type: typeof UcePairAb) {
  return defineGraph({
    id,
    nodes: { UcePair: { type, unique: uniqueOn("UcePair_v", "v") } },
    edges: {},
  });
}

let graphIdCounter = 0;
function nextGraphId(): string {
  graphIdCounter += 1;
  return `uniqueness_claim_evidence_${graphIdCounter}`;
}

const AT = "2024-03-04T05:06:07.000Z";
/** The key a create of the date claims: its JSON-quoted ISO text. */
const DATE_KEY = `"${AT}"`;
/** The key an earlier release claimed it under: the unquoted ISO text. */
const RAW_DATE_KEY = AT;

type ClaimRow = Readonly<{
  axis: string;
  key: string;
  node_id: string;
  released: boolean;
}>;

/** Every claim row of one constraint, live and released. */
async function claimRows(
  backend: Pick<GraphBackend, "execute" | "tableNames">,
  graphId: string,
  constraintName: string,
): Promise<readonly ClaimRow[]> {
  const schema = createSqlSchema(backend.tableNames);
  const rows = await backend.execute<
    Readonly<{
      node_kind: string;
      key: string;
      node_id: string;
      released: number | string;
    }>
  >(
    asCompiledRowsSql(sql`
      SELECT node_kind, key, node_id,
        CASE WHEN deleted_at IS NULL THEN 0 ELSE 1 END AS released
      FROM ${sql.identifier(schema.tables.uniques)}
      WHERE graph_id = ${graphId}
        AND constraint_name = ${constraintName}
    `),
  );
  return rows
    .map((row) => ({
      axis: row.node_kind,
      key: row.key,
      node_id: row.node_id,
      released: Number(row.released) === 1,
    }))
    .toSorted(
      (left, right) =>
        compareStrings(left.node_id, right.node_id) ||
        compareStrings(left.key, right.key),
    );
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

/** The error code a call was refused with, or `"fulfilled"`. */
async function refusalCode(call: () => Promise<unknown>): Promise<string> {
  try {
    await call();
    return "fulfilled";
  } catch (error) {
    if (error instanceof ConfigurationError) {
      return String(error.details["code"]);
    }
    return error instanceof Error ? error.name : String(error);
  }
}

type ClaimFormBackend = Pick<
  GraphBackend,
  "insertUnique" | "deleteUnique" | "hardDeleteUniquesByNodeIds"
>;

/**
 * Rewrites a node's claim into the form an earlier release left it in: the
 * claim this release wrote is removed outright, as if never taken, and the
 * old-form claim is taken in its place, released too when `released`.
 */
async function writeOldFormClaim(
  backend: ClaimFormBackend,
  claim: Readonly<{
    graphId: string;
    kind: string;
    nodeId: string;
    constraintName: string;
    key: string;
    released: boolean;
  }>,
): Promise<void> {
  await requireDefined(backend.hardDeleteUniquesByNodeIds)({
    graphId: claim.graphId,
    concreteKind: claim.kind,
    nodeIds: [claim.nodeId],
  });
  const row = {
    graphId: claim.graphId,
    nodeKind: claim.kind,
    constraintName: claim.constraintName,
    key: claim.key,
    nodeId: claim.nodeId,
    concreteKind: claim.kind,
  };
  await backend.insertUnique(row);
  if (claim.released) await backend.deleteUnique(row);
}

/**
 * A generated unique field the stability predicate judges, with one input a
 * create of it accepts, and the collation its constraint declares.
 */
const JUDGED_FIELD_VALUE = fc
  .tuple(GENERATED_FIELD_VALUE, fc.constantFrom("binary", "caseInsensitive"))
  .filter(
    ([{ field, input }]) =>
      claimKeyIsRepresentationStable(field.schema) &&
      z.object({ f: field.schema }).safeParse({ f: input }).success,
  );

let propertyGraphCounter = 0;

/** Cross-backend cases of the repair's evidence rule. */
export function registerUniquenessClaimRepairEvidenceIntegrationTests(
  context: IntegrationTestContext,
): void {
  describe("uniqueness claim repair evidence", () => {
    it("leaves the healthy claim of every judged field alone through this lane's storage, and a duplicate create is still refused", async () => {
      await fc.assert(
        fc.asyncProperty(
          JUDGED_FIELD_VALUE,
          async ([{ field, input }, collation]) => {
            propertyGraphCounter += 1;
            const kind = defineNode("UceJudged", {
              schema: z.object({ f: field.schema }),
            });
            const store = await context.createStore(
              defineGraph({
                id: `uniqueness_claim_evidence_property_${propertyGraphCounter}`,
                nodes: {
                  UceJudged: {
                    type: kind,
                    unique: [
                      {
                        name: "UceJudged_f",
                        fields: ["f"],
                        scope: "kind",
                        collation,
                      },
                    ],
                  },
                },
                edges: {},
              }),
            );
            await store.nodes.UceJudged.create({ f: input }, { id: "first" });
            const before = await claimRows(
              store.backend,
              store.graphId,
              "UceJudged_f",
            );
            const dryRun = await store.repairUniquenessClaims();
            const applied = await store.repairUniquenessClaims({
              dryRun: false,
            });
            const fenced = before.some((row) => !row.released);
            expect({
              schema: field.label,
              report: await store.verifyConstraintFences(),
              dryRun: [dryRun.repaired, dryRun.blocked, dryRun.unaudited],
              applied: [applied.repaired, applied.blocked],
              claims: await claimRows(
                store.backend,
                store.graphId,
                "UceJudged_f",
              ),
              duplicate:
                fenced ?
                  await outcome(() =>
                    store.nodes.UceJudged.create({ f: input }),
                  )
                : "unfenced",
            }).toEqual({
              schema: field.label,
              report: [],
              dryRun: [[], [], []],
              applied: [[], []],
              claims: before,
              duplicate: fenced ? "UniquenessError" : "unfenced",
            });
          },
        ),
        { numRuns: propertyRuns({ ci: 30, local: 20 }) },
      );
    });

    it("keeps the fence of a date under a nested union whose string branch reads ISO text", async () => {
      const store = await context.createStore(buildGraph(nextGraphId()));
      await store.nodes.UceNested.create({ at: new Date(AT) }, { id: "a" });
      const before = await claimRows(
        store.backend,
        store.graphId,
        "UceNested_at",
      );

      const repair = await store.repairUniquenessClaims({ dryRun: false });
      expect({
        unaudited: repair.unaudited.filter(
          (entry) => entry.kind === "UceNested",
        ),
        claims: await claimRows(store.backend, store.graphId, "UceNested_at"),
        create: await outcome(() =>
          store.nodes.UceNested.create({ at: new Date(AT) }),
        ),
      }).toEqual({
        unaudited: [{ kind: "UceNested", constraintName: "UceNested_at" }],
        claims: before,
        create: "UniquenessError",
      });
    });

    it("keeps the fence of an array under a union of objects that declare their keys in two orders", async () => {
      const store = await context.createStore(buildGraph(nextGraphId()));
      const value = [{ bb: "1", a: "2" }];
      await store.nodes.UceArrays.create({ v: value }, { id: "a" });
      const before = await claimRows(
        store.backend,
        store.graphId,
        "UceArrays_v",
      );

      const repair = await store.repairUniquenessClaims({ dryRun: false });
      expect({
        unaudited: repair.unaudited.filter(
          (entry) => entry.kind === "UceArrays",
        ),
        claims: await claimRows(store.backend, store.graphId, "UceArrays_v"),
        create: await outcome(() => store.nodes.UceArrays.create({ v: value })),
      }).toEqual({
        unaudited: [{ kind: "UceArrays", constraintName: "UceArrays_v" }],
        claims: before,
        create: "UniquenessError",
      });
    });

    it("keeps the fence of an object default that carries undeclared keys", async () => {
      const store = await context.createStore(buildGraph(nextGraphId()));
      await store.nodes.UceDefault.create({ name: "first" }, { id: "a" });
      const before = await claimRows(
        store.backend,
        store.graphId,
        "UceDefault_v",
      );

      const repair = await store.repairUniquenessClaims({ dryRun: false });
      expect({
        unaudited: repair.unaudited.filter(
          (entry) => entry.kind === "UceDefault",
        ),
        claims: await claimRows(store.backend, store.graphId, "UceDefault_v"),
        create: await outcome(() =>
          store.nodes.UceDefault.create({ name: "second" }),
        ),
      }).toEqual({
        unaudited: [{ kind: "UceDefault", constraintName: "UceDefault_v" }],
        claims: before,
        create: "UniquenessError",
      });
    });

    it("leaves another Store's claims alone when two Stores declare an object key's fields in two orders", async () => {
      const graphId = nextGraphId();
      const first = await context.createStore(
        buildPairGraph(graphId, UcePairAb),
      );
      // The reversed declaration persists the same schema hash.
      const second = await context.createStore(
        buildPairGraph(graphId, UcePairBa),
      );
      await first.nodes.UcePair.create({ v: { a: "1", b: "2" } }, { id: "a" });
      const before = await claimRows(first.backend, graphId, "UcePair_v");

      const repair = await second.repairUniquenessClaims({ dryRun: false });
      expect({
        unaudited: repair.unaudited.filter((entry) => entry.kind === "UcePair"),
        claims: await claimRows(first.backend, graphId, "UcePair_v"),
        create: await outcome(() =>
          first.nodes.UcePair.create({ v: { a: "1", b: "2" } }),
        ),
      }).toEqual({
        unaudited: [{ kind: "UcePair", constraintName: "UcePair_v" }],
        claims: before,
        create: "UniquenessError",
      });
      // Both Stores are bound to the one persisted schema.
      expect(repair.declaration).toEqual({
        status: "active",
        schemaVersion: 1,
      });
    });

    it("refuses to write through a Store whose declaration is not the persisted schema's", async () => {
      const graphId = nextGraphId();
      const managed = await context.createStore(
        buildNameGraph(graphId, "caseInsensitive"),
      );
      await managed.nodes.UceName.create({ name: "Alice" }, { id: "alice" });
      const before = await claimRows(managed.backend, graphId, "UceName_name");
      // A raw Store over the same graph id, declaring a binary collation.
      const raw = createAdapterStore(
        buildNameGraph(graphId, "binary"),
        context.getBackend(),
      );

      expect({
        apply: await refusalCode(() =>
          raw.repairUniquenessClaims({ dryRun: false }),
        ),
        claims: await claimRows(managed.backend, graphId, "UceName_name"),
        create: await outcome(() =>
          managed.nodes.UceName.create({ name: "alice" }),
        ),
      }).toEqual({
        apply: "UNIQUENESS_CLAIM_REPAIR_DECLARATION_MISMATCH",
        claims: before,
        create: "UniquenessError",
      });
      // The dry run reports the mismatch instead of a plan.
      const dryRun = await raw.repairUniquenessClaims();
      expect({
        declaration: dryRun.declaration,
        repaired: dryRun.repaired,
        blocked: dryRun.blocked,
      }).toEqual({
        declaration: { status: "mismatch", schemaVersion: 1 },
        repaired: [],
        blocked: [],
      });
    });

    it("gives a tombstone its released claim when the claim at its key is an obsolete one of a node that moved away", async () => {
      const store = await context.createStore(buildGraph(nextGraphId()));
      const graphId = store.graphId;
      // The tombstone: its released claim holds the date unquoted.
      await store.nodes.UceDate.create(
        { name: "tombstone", at: new Date(AT) },
        { id: "a-tombstone" },
      );
      await store.nodes.UceDate.delete("a-tombstone" as NodeId<typeof UceDate>);
      await writeOldFormClaim(store.backend, {
        graphId,
        kind: "UceDate",
        nodeId: "a-tombstone",
        constraintName: DATE_CONSTRAINT,
        key: RAW_DATE_KEY,
        released: true,
      });
      // Another node held the date and moved off it: its released claim of
      // the date is inert, because it no longer stores that date.
      const mover = await store.nodes.UceDate.create(
        { name: "mover", at: new Date(AT) },
        { id: "b-mover" },
      );
      await store.nodes.UceDate.update(mover.id, {
        at: new Date("2025-01-01T00:00:00.000Z"),
      });

      const missing = {
        family: "nodeUniquenessClaimMissing",
        target: {
          relation: "uniques",
          graphId,
          axis: "UceDate",
          constraintName: DATE_CONSTRAINT,
          key: DATE_KEY,
        },
        owner: { concreteKind: "UceDate", nodeId: "a-tombstone" },
        released: true,
      };
      expect(await store.verifyConstraintFences()).toEqual([missing]);
      const repair = await store.repairUniquenessClaims({ dryRun: false });
      expect(repair.repaired).toEqual([missing]);

      const result = await store.nodes.UceDate.getOrCreateByConstraint(
        DATE_CONSTRAINT,
        { name: "again", at: new Date(AT) },
      );
      expect({ action: result.action, id: result.node.id }).toEqual({
        action: "resurrected",
        id: "a-tombstone",
      });
    });

    it("does not count a historical claim of another value as evidence of whom get-or-create resurrects", async () => {
      const store = await context.createStore(buildGraph(nextGraphId()));
      // `first` claims `old`, moves to `x`, and is soft-deleted: it keeps a
      // released claim of `old`, and released `x` too.
      const first = await store.nodes.UceCode.create(
        { code: "old" },
        { id: "first" },
      );
      await store.nodes.UceCode.update(first.id, { code: "x" });
      await store.nodes.UceCode.delete(first.id);
      // `second` takes `x` over and is hard-deleted, taking the claim with it.
      const second = await store.nodes.UceCode.create(
        { code: "x" },
        { id: "second" },
      );
      await store.nodes.UceCode.hardDelete(second.id);
      const before = await claimRows(
        store.backend,
        store.graphId,
        CODE_CONSTRAINT,
      );

      const report = await store.verifyConstraintFences();
      const repair = await store.repairUniquenessClaims({ dryRun: false });
      const claimsAfterRepair = await claimRows(
        store.backend,
        store.graphId,
        CODE_CONSTRAINT,
      );
      const result = await store.nodes.UceCode.getOrCreateByConstraint(
        CODE_CONSTRAINT,
        { code: "x" },
      );
      expect({
        report,
        repaired: repair.repaired,
        claimsAfterRepair,
        action: result.action,
        resurrectedFirst: result.node.id === first.id,
      }).toEqual({
        report: [],
        repaired: [],
        claimsAfterRepair: before,
        action: "created",
        resurrectedFirst: false,
      });
    });

    it("does not count an older-form claim of another date as evidence of whom get-or-create resurrects", async () => {
      const store = await context.createStore(buildGraph(nextGraphId()));
      const graphId = store.graphId;
      const OLD = "2020-01-01T00:00:00.000Z";
      // The tombstone stores AT; its only claim holds another date, OLD, in
      // the older (unquoted) form. The two renderings of AT differ, so the
      // evidence check is what decides.
      await store.nodes.UceDate.create(
        { name: "tombstone", at: new Date(AT) },
        { id: "tombstone" },
      );
      await store.nodes.UceDate.delete("tombstone" as NodeId<typeof UceDate>);
      await writeOldFormClaim(store.backend, {
        graphId,
        kind: "UceDate",
        nodeId: "tombstone",
        constraintName: DATE_CONSTRAINT,
        key: OLD,
        released: true,
      });
      const before = await claimRows(store.backend, graphId, DATE_CONSTRAINT);

      const report = await store.verifyConstraintFences();
      const repair = await store.repairUniquenessClaims({ dryRun: false });
      const claimsAfterRepair = await claimRows(
        store.backend,
        graphId,
        DATE_CONSTRAINT,
      );
      const result = await store.nodes.UceDate.getOrCreateByConstraint(
        DATE_CONSTRAINT,
        { name: "again", at: new Date(AT) },
      );
      expect({
        report,
        repaired: repair.repaired,
        claimsAfterRepair,
        action: result.action,
      }).toEqual({
        report: [],
        repaired: [],
        claimsAfterRepair: before,
        action: "created",
      });
    });

    it("does not give a tombstone a claim that another kind's wider lookup would read instead of the claim answering it", async () => {
      const store = await context.createStore(buildScopedGraph(nextGraphId()));
      const graphId = store.graphId;
      // A base tombstone the base lookup resurrects today, by its own claim.
      await store.nodes.UceBase.create({ at: new Date(AT) }, { id: "b-base" });
      await store.nodes.UceBase.delete("b-base" as NodeId<typeof UceBase>);
      // A subclass tombstone of the same date whose released claim holds it
      // only in the older form.
      await store.nodes.UceSub.create({ at: new Date(AT) }, { id: "a-sub" });
      await store.nodes.UceSub.delete("a-sub" as NodeId<typeof UceSub>);
      await writeOldFormClaim(store.backend, {
        graphId,
        kind: "UceSub",
        nodeId: "a-sub",
        constraintName: SCOPED_CONSTRAINT,
        key: RAW_DATE_KEY,
        released: true,
      });
      const before = await claimRows(store.backend, graphId, SCOPED_CONSTRAINT);

      const repair = await store.repairUniquenessClaims({ dryRun: false });
      const claimsAfterRepair = await claimRows(
        store.backend,
        graphId,
        SCOPED_CONSTRAINT,
      );
      const result = await store.nodes.UceBase.getOrCreateByConstraint(
        SCOPED_CONSTRAINT,
        { at: new Date(AT) },
      );
      expect({
        repaired: repair.repaired,
        blocked: repair.blocked.map((entry) => [
          entry.owner.nodeId,
          entry.reason,
        ]),
        claimsAfterRepair,
        resurrected: [result.action, result.node.id],
      }).toEqual({
        repaired: [],
        blocked: [["a-sub", "unproven"]],
        claimsAfterRepair: before,
        resurrected: ["resurrected", "b-base"],
      });
    });

    it("reports a claim whose key an orphaned live claim occupies as blocked, and the applying run does what the dry run said", async () => {
      const store = await context.createStore(buildGraph(nextGraphId()));
      const graphId = store.graphId;
      await store.nodes.UceDate.create(
        { name: "holder", at: new Date(AT) },
        { id: "holder" },
      );
      await writeOldFormClaim(store.backend, {
        graphId,
        kind: "UceDate",
        nodeId: "holder",
        constraintName: DATE_CONSTRAINT,
        key: RAW_DATE_KEY,
        released: false,
      });
      // A live claim of the holder's key whose owner row is gone.
      await store.backend.insertUnique({
        graphId,
        nodeKind: "UceDate",
        constraintName: DATE_CONSTRAINT,
        key: DATE_KEY,
        nodeId: "ghost",
        concreteKind: "UceDate",
      });
      const before = await claimRows(store.backend, graphId, DATE_CONSTRAINT);

      const dryRun = await store.repairUniquenessClaims();
      let applied: unknown;
      const apply = await refusalCode(async () => {
        applied = await store.repairUniquenessClaims({ dryRun: false });
      });
      expect({
        dryRunRepaired: dryRun.repaired,
        dryRunBlocked: dryRun.blocked.map((entry) => [
          entry.family,
          entry.owner.nodeId,
          entry.reason,
        ]),
        apply,
        applied,
        claims: await claimRows(store.backend, graphId, DATE_CONSTRAINT),
      }).toEqual({
        dryRunRepaired: [],
        dryRunBlocked: [["nodeUniquenessClaimMissing", "holder", "occupied"]],
        apply: "fulfilled",
        applied: { ...dryRun, dryRun: false },
        claims: before,
      });
    });
  });
}
