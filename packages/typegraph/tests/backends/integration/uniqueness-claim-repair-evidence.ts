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
import {
  claimKeysAreRepresentationStable,
  createClaimKeyStabilityJudge,
} from "../../../src/constraints/claim-key";
import { createSqlSchema } from "../../../src/query/compiler/schema";
import { sql } from "../../../src/query/sql-fragment";
import { asCompiledRowsSql } from "../../../src/query/sql-intent";
import { getGraphDefinitionHash } from "../../../src/schema/serializer";
import { type UniquenessClaimFinding } from "../../../src/store";
import { createAdapterStore } from "../../../src/store/store";
import { compareStrings } from "../../../src/utils/compare";
import { requireDefined } from "../../../src/utils/presence";
import {
  GENERATED_FIELD_VALUE,
  GENERATED_KIND,
} from "../../claim-key-schema-arbitrary";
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

/**
 * A nullable number whose default is not finite: a default create keys
 * `"Infinity"`, while JSON stores `null`.
 */
const UceInfinite = defineNode("UceInfinite", {
  schema: z.object({
    f: z.number().nullable().default(Number.POSITIVE_INFINITY),
  }),
});

function buildInfiniteGraph(id: string) {
  return defineGraph({
    id,
    nodes: {
      UceInfinite: {
        type: UceInfinite,
        unique: uniqueOn("UceInfinite_f", "f"),
      },
    },
    edges: {},
  });
}

/**
 * One field declared as a date by one Store and as a string by another. The
 * `z.date()` beside it makes both kinds unconvertible to JSON Schema, so both
 * persist the same placeholder and the same schema hash.
 */
const UceWhenDate = defineNode("UceWhen", {
  schema: z.object({ v: z.date(), seen: z.date().optional() }),
});
const UceWhenText = defineNode("UceWhen", {
  schema: z.object({ v: z.string(), seen: z.date().optional() }),
});

function buildWhenGraph(
  id: string,
  type: typeof UceWhenDate | typeof UceWhenText,
) {
  return defineGraph({
    id,
    nodes: { UceWhen: { type, unique: uniqueOn("UceWhen_v", "v") } },
    edges: {},
  });
}

/**
 * A partial constraint whose `where` field has a non-finite default: a
 * default create reads the gate as set and owes no claim, while storage holds
 * `null`, which the `where` clause admits.
 */
const UceGated = defineNode("UceGated", {
  schema: z.object({
    code: z.string(),
    gate: z.number().nullable().default(Number.POSITIVE_INFINITY),
  }),
});

function buildGatedGraph(id: string) {
  return defineGraph({
    id,
    nodes: {
      UceGated: {
        type: UceGated,
        unique: [
          {
            name: "UceGated_code",
            fields: ["code"],
            scope: "kind",
            collation: "binary",
            where: (props) => requireDefined(props["gate"]).isNull(),
          },
        ],
      },
    },
    edges: {},
  });
}

/**
 * What the `where` field's default factory returns: a test sets it to
 * `Infinity` for a create and to `0` before the repair, as a factory reading
 * a clock or a counter can.
 */
const gateFactoryResult = { value: Number.POSITIVE_INFINITY };

/**
 * A partial constraint whose `where` field's default is a factory: whatever
 * one call returns says nothing about what the call a create made returned.
 * The `z.date()` beside it makes the kind unconvertible to JSON Schema, so
 * its persisted placeholder, and its schema hash, do not record the default:
 * one declaration, whatever the factory returns.
 */
const UceGateFactory = defineNode("UceGateFactory", {
  schema: z.object({
    code: z.string(),
    gate: z
      .number()
      .nullable()
      .default(() => gateFactoryResult.value),
    seen: z.date().optional(),
  }),
});

/**
 * A partial constraint over plain fields whose kind schema rewrites them: an
 * `.overwrite()` on the enclosing object turns a zero gate into `Infinity`,
 * which a create reads as set and JSON stores as `null`.
 */
const UceGateRewritten = defineNode("UceGateRewritten", {
  schema: z
    .object({ code: z.string(), gate: z.number().nullable() })
    .overwrite((props) =>
      props.gate === 0 ? { ...props, gate: Number.POSITIVE_INFINITY } : props,
    ),
});

function buildGateFactoryGraph(id: string) {
  return defineGraph({
    id,
    nodes: {
      UceGateFactory: {
        type: UceGateFactory,
        unique: [
          {
            name: "UceGateFactory_code",
            fields: ["code"],
            scope: "kind",
            collation: "binary",
            where: (props) => requireDefined(props["gate"]).isNull(),
          },
        ],
      },
    },
    edges: {},
  });
}

function buildGateRewrittenGraph(id: string) {
  return defineGraph({
    id,
    nodes: {
      UceGateRewritten: {
        type: UceGateRewritten,
        unique: [
          {
            name: "UceGateRewritten_code",
            fields: ["code"],
            scope: "kind",
            collation: "binary",
            where: (props) => requireDefined(props["gate"]).isNull(),
          },
        ],
      },
    },
    edges: {},
  });
}

/**
 * The field-level custom checks that rewrite a partial constraint's numeric
 * gate: each turns a zero gate into `Infinity`, which a create reads as set
 * and JSON stores as `null`, through `.check()` on the number inside the
 * nullable, and `.superRefine()` assigning its context's value on the
 * nullable itself.
 */
const FIELD_CHECKED_GATES = {
  check: z
    .number()
    .check((ctx) => {
      if (ctx.value === 0) ctx.value = Number.POSITIVE_INFINITY;
    })
    .nullable(),
  superRefine: z
    .number()
    .nullable()
    .superRefine((value, ctx) => {
      if (value === 0) ctx.value = Number.POSITIVE_INFINITY;
    }),
} as const;

function buildFieldCheckedGateGraph(
  id: string,
  gate: (typeof FIELD_CHECKED_GATES)[keyof typeof FIELD_CHECKED_GATES],
) {
  const UceGateChecked = defineNode("UceGateChecked", {
    schema: z.object({ code: z.string(), gate }),
  });
  return defineGraph({
    id,
    nodes: {
      UceGateChecked: {
        type: UceGateChecked,
        unique: [
          {
            name: "UceGateChecked_code",
            fields: ["code"],
            scope: "kind",
            collation: "binary",
            where: (props) => requireDefined(props["gate"]).isNull(),
          },
        ],
      },
    },
    edges: {},
  });
}

const UcfRoot = defineNode("UcfRoot", { schema: z.object({ at: z.date() }) });
const UcfLeft = defineNode("UcfLeft", { schema: z.object({ at: z.date() }) });
const UcfRight = defineNode("UcfRight", { schema: z.object({ at: z.date() }) });
const SIBLING_CONSTRAINT = "Ucf_at";

/**
 * Two sibling kinds declaring one constraint name at `kind` scope, so neither
 * probes the other, under a root declaring it over the hierarchy, whose
 * lookup probes both.
 */
function buildSiblingGraph(id: string) {
  const own = [
    {
      name: SIBLING_CONSTRAINT,
      fields: ["at"],
      scope: "kind",
      collation: "binary",
    },
  ] as const;
  return defineGraph({
    id,
    nodes: {
      UcfRoot: {
        type: UcfRoot,
        unique: [
          {
            name: SIBLING_CONSTRAINT,
            fields: ["at"],
            scope: "kindWithSubClasses",
            collation: "binary",
          },
        ],
      },
      UcfLeft: { type: UcfLeft, unique: own },
      UcfRight: { type: UcfRight, unique: own },
    },
    edges: {},
    ontology: [subClassOf(UcfLeft, UcfRoot), subClassOf(UcfRight, UcfRoot)],
  });
}

/** A string the claim column holds only lossily: a lone surrogate. */
const LONE_SURROGATE_CODE = "a\uD800b";

/**
 * The operator's statements that this Store's declarations wrote each
 * judged constraint whose kind's persisted schema is the placeholder a
 * `z.date()` field leaves: nothing persisted ties that data to one
 * declaration, so a repair writes for it only on such a statement.
 */
const ATTEST_DATE = {
  attestDeclarationWrote: [{ kind: "UceDate", constraintName: "UceDate_at" }],
} as const;
const ATTEST_SCOPED = {
  attestDeclarationWrote: [
    { kind: "UceBase", constraintName: "Uce_at" },
    { kind: "UceSub", constraintName: "Uce_at" },
  ],
} as const;
const ATTEST_SIBLINGS = {
  attestDeclarationWrote: [
    { kind: "UcfLeft", constraintName: "Ucf_at" },
    { kind: "UcfRight", constraintName: "Ucf_at" },
    { kind: "UcfRoot", constraintName: "Ucf_at" },
  ],
} as const;
const ATTEST_WHEN = {
  attestDeclarationWrote: [{ kind: "UceWhen", constraintName: "UceWhen_v" }],
} as const;
/** A graph with no persisted schema records no declaration at all. */
const ATTEST_NAME = {
  attestDeclarationWrote: [{ kind: "UceName", constraintName: "UceName_name" }],
} as const;

/** The gate-checked constraint, as a statement-requiring result lists it. */
const GATE_CHECKED_ATTESTATION = {
  kind: "UceGateChecked",
  constraintName: "UceGateChecked_code",
  reason: "claimDerivedFromDeclaration",
} as const;

/** Each finding's holder and the key it names. */
function keysOf(
  findings: readonly UniquenessClaimFinding[],
): readonly (readonly [string, string])[] {
  return findings.map((entry) => [entry.owner.nodeId, entry.target.key]);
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
 * A generated unique field the stability predicate judges, in a generated
 * kind object it judges, with one input a create of it accepts, and the
 * collation its constraint declares.
 */
const JUDGED_FIELD_VALUE = fc
  .tuple(
    GENERATED_FIELD_VALUE,
    GENERATED_KIND,
    fc.constantFrom("binary", "caseInsensitive"),
  )
  .map(([fieldValue, kind, collation]) => ({
    ...fieldValue,
    schema: kind.enclose(z.object({ f: fieldValue.field.schema })),
    label: `${kind.label}{f:${fieldValue.field.label}}`,
    collation,
  }))
  .filter(
    ({ schema, input }) =>
      claimKeysAreRepresentationStable(createClaimKeyStabilityJudge(), schema, [
        "f",
      ]) && schema.safeParse({ f: input }).success,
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
          async ({ schema, label, input, collation }) => {
            propertyGraphCounter += 1;
            const kind = defineNode("UceJudged", { schema });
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
            // Every write a repair plans waits on the operator's statement.
            // Run without it and with it, so the property holds the repair
            // itself to zero writes, not only the refusal.
            const statement = {
              attestDeclarationWrote: [
                { kind: "UceJudged", constraintName: "UceJudged_f" },
              ],
            };
            const runs = [];
            for (const options of [{}, statement]) {
              const dryRun = await store.repairUniquenessClaims(options);
              const applied = await store.repairUniquenessClaims({
                dryRun: false,
                ...options,
              });
              runs.push({
                dryRun: [
                  dryRun.repaired,
                  dryRun.blocked,
                  dryRun.unaudited,
                  dryRun.attestationRequired,
                  dryRun.attestedByOperator,
                ],
                applied: [
                  applied.repaired,
                  applied.blocked,
                  applied.attestationRequired,
                  applied.attestedByOperator,
                ],
              });
            }
            const fenced = before.some((row) => !row.released);
            expect({
              schema: label,
              report: await store.verifyConstraintFences(),
              runs,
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
              schema: label,
              report: [],
              runs: [0, 1].map(() => ({
                dryRun: [[], [], [], [], []],
                applied: [[], [], [], []],
              })),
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

      const repair = await store.repairUniquenessClaims({
        dryRun: false,
        ...ATTEST_DATE,
      });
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

      const repair = await store.repairUniquenessClaims({
        dryRun: false,
        ...ATTEST_DATE,
      });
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

      const repair = await store.repairUniquenessClaims({
        dryRun: false,
        ...ATTEST_DATE,
      });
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

    it("reports a tombstone whose key an obsolete released claim of another node holds, and takes that claim over for neither", async () => {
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
      // the date answers no lookup, but which of the two created the value
      // first is not in the rows, so whose resurrection the key should carry
      // is not provable.
      const mover = await store.nodes.UceDate.create(
        { name: "mover", at: new Date(AT) },
        { id: "b-mover" },
      );
      await store.nodes.UceDate.update(mover.id, {
        at: new Date("2025-01-01T00:00:00.000Z"),
      });
      const before = await claimRows(store.backend, graphId, DATE_CONSTRAINT);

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
      const repair = await store.repairUniquenessClaims({
        dryRun: false,
        ...ATTEST_DATE,
      });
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
        repaired: repair.repaired,
        blocked: repair.blocked,
        claimsAfterRepair,
        action: result.action,
      }).toEqual({
        repaired: [],
        blocked: [{ ...missing, reason: "unproven" }],
        claimsAfterRepair: before,
        action: "created",
      });
    });

    it("names the tombstone whose released claim a live holder's repaired claim takes over", async () => {
      const store = await context.createStore(buildGraph(nextGraphId()));
      const graphId = store.graphId;
      // The tombstone's released claim is keyed as a create keys it, so
      // get-or-create resurrects it today.
      await store.nodes.UceDate.create(
        { name: "tombstone", at: new Date(AT) },
        { id: "a-tombstone" },
      );
      await store.nodes.UceDate.delete("a-tombstone" as NodeId<typeof UceDate>);
      // A live holder of the date whose only claim holds it unquoted.
      await store.backend.insertNode({
        graphId,
        kind: "UceDate",
        id: "b-live",
        props: { name: "live", at: AT },
      });
      await store.backend.insertUnique({
        graphId,
        nodeKind: "UceDate",
        constraintName: DATE_CONSTRAINT,
        key: RAW_DATE_KEY,
        nodeId: "b-live",
        concreteKind: "UceDate",
      });

      const dryRun = await store.repairUniquenessClaims(ATTEST_DATE);
      const repair = await store.repairUniquenessClaims({
        dryRun: false,
        ...ATTEST_DATE,
      });
      const takenOver = {
        target: {
          relation: "uniques",
          graphId,
          axis: "UceDate",
          constraintName: DATE_CONSTRAINT,
          key: DATE_KEY,
        },
        owner: { concreteKind: "UceDate", nodeId: "a-tombstone" },
        by: { concreteKind: "UceDate", nodeId: "b-live" },
      };
      expect({
        dryRun: dryRun.releasedClaimsTakenOver,
        applied: repair.releasedClaimsTakenOver,
        repaired: repair.repaired.map((finding) => finding.owner.nodeId),
        claims: await claimRows(store.backend, graphId, DATE_CONSTRAINT),
      }).toEqual({
        dryRun: [takenOver],
        applied: [takenOver],
        repaired: ["b-live"],
        claims: [
          {
            axis: "UceDate",
            key: DATE_KEY,
            node_id: "b-live",
            released: false,
          },
          {
            axis: "UceDate",
            key: RAW_DATE_KEY,
            node_id: "b-live",
            released: false,
          },
        ],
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
      const repair = await store.repairUniquenessClaims({
        dryRun: false,
        ...ATTEST_DATE,
      });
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
      const repair = await store.repairUniquenessClaims({
        dryRun: false,
        ...ATTEST_DATE,
      });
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

      const repair = await store.repairUniquenessClaims({
        dryRun: false,
        ...ATTEST_SCOPED,
      });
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

      const dryRun = await store.repairUniquenessClaims(ATTEST_DATE);
      let applied: unknown;
      const apply = await refusalCode(async () => {
        applied = await store.repairUniquenessClaims({
          dryRun: false,
          ...ATTEST_DATE,
        });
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

    it("writes no claim for a live holder whose live claim neither of its keys explains (a non-finite default)", async () => {
      const store = await context.createStore(
        buildInfiniteGraph(nextGraphId()),
      );
      // A default create claims the number's text; storage holds `null`.
      await store.nodes.UceInfinite.create({}, { id: "a" });
      const before = await claimRows(
        store.backend,
        store.graphId,
        "UceInfinite_f",
      );

      const repair = await store.repairUniquenessClaims({ dryRun: false });
      expect({
        repaired: repair.repaired,
        unaudited: repair.unaudited,
        claims: await claimRows(store.backend, store.graphId, "UceInfinite_f"),
        // Admitted on the same database without a repair.
        createNull: await outcome(() =>
          // eslint-disable-next-line unicorn/no-null -- the stored value
          store.nodes.UceInfinite.create({ f: null }),
        ),
      }).toEqual({
        repaired: [],
        unaudited: [{ kind: "UceInfinite", constraintName: "UceInfinite_f" }],
        claims: before,
        createNull: "written",
      });
    });

    it("writes no claim through a Store whose collation another Store's claim contradicts, on a graph with no persisted schema", async () => {
      const graphId = nextGraphId();
      const binary = createAdapterStore(
        buildNameGraph(graphId, "binary"),
        context.getBackend(),
      );
      const insensitive = createAdapterStore(
        buildNameGraph(graphId, "caseInsensitive"),
        context.getBackend(),
      );
      await binary.nodes.UceName.create({ name: "Alice" }, { id: "alice" });
      const before = await claimRows(binary.backend, graphId, "UceName_name");

      const dryRun = await insensitive.repairUniquenessClaims(ATTEST_NAME);
      const repair = await insensitive.repairUniquenessClaims({
        dryRun: false,
        ...ATTEST_NAME,
      });
      expect({
        declaration: repair.declaration,
        repaired: repair.repaired,
        blocked: repair.blocked.map((entry) => [
          entry.family,
          entry.target.key,
          entry.reason,
        ]),
        agrees: { ...dryRun, dryRun: false },
        claims: await claimRows(binary.backend, graphId, "UceName_name"),
        create: await outcome(() =>
          binary.nodes.UceName.create({ name: "alice" }),
        ),
      }).toEqual({
        declaration: { status: "unpersisted" },
        repaired: [],
        blocked: [
          ["nodeUniquenessClaimStale", "Alice", "unproven"],
          ["nodeUniquenessClaimMissing", "alice", "unproven"],
        ],
        agrees: repair,
        claims: before,
        create: "written",
      });
    });

    it("writes no claim through a Store that declares as a string a field another Store with the same schema hash created as a date", async () => {
      const graphId = nextGraphId();
      const dated = await context.createStore(
        buildWhenGraph(graphId, UceWhenDate),
      );
      const text = await context.createStore(
        buildWhenGraph(graphId, UceWhenText),
      );
      await dated.nodes.UceWhen.create({ v: new Date(AT) }, { id: "a" });
      const before = await claimRows(dated.backend, graphId, "UceWhen_v");

      const repair = await text.repairUniquenessClaims({
        dryRun: false,
        ...ATTEST_WHEN,
      });
      expect({
        declaration: repair.declaration,
        repaired: repair.repaired,
        blocked: repair.blocked.map((entry) => [
          entry.family,
          entry.target.key,
          entry.reason,
        ]),
        claims: await claimRows(dated.backend, graphId, "UceWhen_v"),
        create: await outcome(() =>
          dated.nodes.UceWhen.create({ v: new Date(AT) }),
        ),
      }).toEqual({
        declaration: { status: "active", schemaVersion: 1 },
        repaired: [],
        blocked: [
          ["nodeUniquenessClaimStale", DATE_KEY, "unproven"],
          ["nodeUniquenessClaimMissing", RAW_DATE_KEY, "unproven"],
        ],
        claims: before,
        create: "UniquenessError",
      });
    });

    it("takes the derived key for a live holder whose older-form claim represents its date beside a leftover claim of another date", async () => {
      const store = await context.createStore(buildGraph(nextGraphId()));
      const graphId = store.graphId;
      const OLD = "2020-01-01T00:00:00.000Z";
      // The holder stores AT and holds it unquoted, the older form, beside a
      // live quoted claim of OLD, a value it no longer stores.
      await store.nodes.UceDate.create(
        { name: "holder", at: new Date(AT) },
        { id: "a" },
      );
      await writeOldFormClaim(store.backend, {
        graphId,
        kind: "UceDate",
        nodeId: "a",
        constraintName: DATE_CONSTRAINT,
        key: RAW_DATE_KEY,
        released: false,
      });
      await store.backend.insertUnique({
        graphId,
        nodeKind: "UceDate",
        constraintName: DATE_CONSTRAINT,
        key: `"${OLD}"`,
        nodeId: "a",
        concreteKind: "UceDate",
      });

      const dryRun = await store.repairUniquenessClaims(ATTEST_DATE);
      const repair = await store.repairUniquenessClaims({
        dryRun: false,
        ...ATTEST_DATE,
      });
      expect({
        repaired: repair.repaired.map((entry) => [
          entry.family,
          entry.target.key,
        ]),
        blocked: repair.blocked.map((entry) => [
          entry.family,
          entry.target.key,
          entry.reason,
        ]),
        agrees: { ...dryRun, dryRun: false },
        claims: await claimRows(store.backend, graphId, DATE_CONSTRAINT),
        create: await outcome(() =>
          store.nodes.UceDate.create({ name: "again", at: new Date(AT) }),
        ),
      }).toEqual({
        repaired: [["nodeUniquenessClaimMissing", DATE_KEY]],
        blocked: [["nodeUniquenessClaimStale", `"${OLD}"`, "unproven"]],
        agrees: repair,
        claims: [
          { axis: "UceDate", key: `"${OLD}"`, node_id: "a", released: false },
          { axis: "UceDate", key: DATE_KEY, node_id: "a", released: false },
          { axis: "UceDate", key: RAW_DATE_KEY, node_id: "a", released: false },
        ],
        create: "UniquenessError",
      });
    });

    it("asks for the statement for a string-keyed constraint, and writes its claim only once the operator names it", async () => {
      const store = await context.createStore(
        buildWhenGraph(nextGraphId(), UceWhenText),
      );
      await store.nodes.UceWhen.create({ v: "abc" }, { id: "a" });
      // The holder's claim is lost, so its repair is owed.
      await requireDefined(store.backend.hardDeleteUniquesByNodeIds)({
        graphId: store.graphId,
        concreteKind: "UceWhen",
        nodeIds: ["a"],
      });
      // `v` is a string: the claim is still derived from this Store's
      // declaration, which nothing persisted proves the writer's.
      const required = [
        {
          kind: "UceWhen",
          constraintName: "UceWhen_v",
          reason: "claimDerivedFromDeclaration",
        },
      ];

      const unattested = await store.repairUniquenessClaims();
      const attested = await store.repairUniquenessClaims({
        dryRun: false,
        ...ATTEST_WHEN,
      });
      expect({
        unattested: {
          attestationRequired: unattested.attestationRequired,
          blocked: unattested.blocked.map((entry) => [
            entry.owner.nodeId,
            entry.target.key,
            entry.reason,
          ]),
          repaired: unattested.repaired,
        },
        attested: {
          attestedByOperator: attested.attestedByOperator,
          repaired: keysOf(attested.repaired),
        },
        claims: await claimRows(store.backend, store.graphId, "UceWhen_v"),
      }).toEqual({
        unattested: {
          attestationRequired: required,
          blocked: [["a", "abc", "declarationUnattested"]],
          repaired: [],
        },
        attested: { attestedByOperator: required, repaired: [["a", "abc"]] },
        claims: [
          { axis: "UceWhen", key: "abc", node_id: "a", released: false },
        ],
      });
    });

    it("writes no claim for a date Store over a string Store's ISO text unless the operator states the date declaration wrote it, and labels the claims it then writes as the operator's", async () => {
      const graphId = nextGraphId();
      const text = await context.createStore(
        buildWhenGraph(graphId, UceWhenText),
      );
      const dated = await context.createStore(
        buildWhenGraph(graphId, UceWhenDate),
      );
      // The same history on a graph no repair runs over.
      const control = await context.createStore(
        buildWhenGraph(nextGraphId(), UceWhenText),
      );
      for (const textStore of [text, control]) {
        await textStore.nodes.UceWhen.create({ v: AT }, { id: "a-live" });
        await textStore.nodes.UceWhen.create(
          { v: "2021-02-03T04:05:06.000Z" },
          { id: "b-tombstone" },
        );
        await textStore.nodes.UceWhen.delete(
          "b-tombstone" as NodeId<typeof UceWhenText>,
        );
      }
      const before = await claimRows(text.backend, graphId, "UceWhen_v");
      // The kind's `z.date()` leaves its persisted schema the placeholder,
      // so the string and the date declaration share one schema hash; the
      // statement is needed whatever the hash records.
      const required = [
        {
          kind: "UceWhen",
          constraintName: "UceWhen_v",
          reason: "claimDerivedFromDeclaration",
        },
      ];
      const owed = [
        ["b-tombstone", `"2021-02-03T04:05:06.000Z"`],
        ["a-live", DATE_KEY],
      ];

      const dryRun = await dated.repairUniquenessClaims();
      const unattested = await dated.repairUniquenessClaims({ dryRun: false });
      expect({
        dryRun: {
          repaired: dryRun.repaired,
          blocked: dryRun.blocked.map((entry) => [
            entry.owner.nodeId,
            entry.target.key,
            entry.reason,
          ]),
          attestationRequired: dryRun.attestationRequired,
          attestedByOperator: dryRun.attestedByOperator,
        },
        applied: { ...unattested, dryRun: true },
        claims: await claimRows(text.backend, graphId, "UceWhen_v"),
        quotedText: await outcome(() =>
          text.nodes.UceWhen.create({ v: DATE_KEY }, { id: "quoted" }),
        ),
        controlQuotedText: await outcome(() =>
          control.nodes.UceWhen.create({ v: DATE_KEY }, { id: "quoted" }),
        ),
      }).toEqual({
        dryRun: {
          repaired: [],
          blocked: owed.map(([nodeId, key]) => [
            nodeId,
            key,
            "declarationUnattested",
          ]),
          attestationRequired: required,
          attestedByOperator: [],
        },
        applied: dryRun,
        claims: before,
        quotedText: "written",
        controlQuotedText: "written",
      });
      await text.nodes.UceWhen.hardDelete(
        "quoted" as NodeId<typeof UceWhenText>,
      );

      // On the operator's statement, the repair writes the date's quoted
      // claims over the string's text. The statement is false here, which is
      // the operator's responsibility: a string writer is then refused text
      // the control graph admits.
      const attested = await dated.repairUniquenessClaims({
        dryRun: false,
        ...ATTEST_WHEN,
      });
      expect({
        repaired: keysOf(attested.repaired),
        blocked: attested.blocked,
        attestationRequired: attested.attestationRequired,
        attestedByOperator: attested.attestedByOperator,
        claims: await claimRows(text.backend, graphId, "UceWhen_v"),
        quotedText: await outcome(() =>
          text.nodes.UceWhen.create({ v: DATE_KEY }),
        ),
      }).toEqual({
        repaired: [
          ["b-tombstone", `"2021-02-03T04:05:06.000Z"`],
          ["a-live", DATE_KEY],
        ],
        blocked: [],
        attestationRequired: [],
        attestedByOperator: required,
        claims: [
          {
            axis: "UceWhen",
            key: DATE_KEY,
            node_id: "a-live",
            released: false,
          },
          { axis: "UceWhen", key: AT, node_id: "a-live", released: false },
          {
            axis: "UceWhen",
            key: `"2021-02-03T04:05:06.000Z"`,
            node_id: "b-tombstone",
            released: true,
          },
          {
            axis: "UceWhen",
            key: "2021-02-03T04:05:06.000Z",
            node_id: "b-tombstone",
            released: true,
          },
        ],
        quotedText: "UniquenessError",
      });
    });

    it("refuses a statement naming a constraint the graph does not declare, or one the audit does not judge, accepts one for any judged constraint, and writes nothing unless the statement names the owed constraint", async () => {
      const store = await context.createStore(buildGraph(nextGraphId()));
      await store.nodes.UceDate.create(
        { name: "a", at: new Date(AT) },
        { id: "a" },
      );
      await writeOldFormClaim(store.backend, {
        graphId: store.graphId,
        kind: "UceDate",
        nodeId: "a",
        constraintName: DATE_CONSTRAINT,
        key: RAW_DATE_KEY,
        released: false,
      });
      const before = await claimRows(
        store.backend,
        store.graphId,
        DATE_CONSTRAINT,
      );
      // The refusal code of a dry and of an applying run given `option`.
      const refusalOf = async (
        option: unknown,
      ): Promise<readonly unknown[]> => {
        const codes: unknown[] = [];
        for (const dryRun of [true, false]) {
          try {
            await store.repairUniquenessClaims({
              dryRun,
              attestDeclarationWrote: option as readonly [],
            });
            codes.push("accepted");
          } catch (error) {
            codes.push(
              error instanceof ConfigurationError ?
                error.details["code"]
              : String(error),
            );
          }
        }
        return codes;
      };
      const refusal = (
        attestDeclarationWrote: readonly Readonly<{
          kind: string;
          constraintName: string;
        }>[],
      ): Promise<readonly unknown[]> =>
        refusalOf([
          ...ATTEST_DATE.attestDeclarationWrote,
          ...attestDeclarationWrote,
        ]);
      const unknown = "UNIQUENESS_CLAIM_REPAIR_ATTESTATION_UNKNOWN";
      const unneeded = "UNIQUENESS_CLAIM_REPAIR_ATTESTATION_UNNEEDED";
      const malformed = "UNIQUENESS_CLAIM_REPAIR_ATTESTATION_MALFORMED";
      expect({
        // No such constraint, and no such kind.
        missingConstraint: await refusal([
          { kind: "UceDate", constraintName: "UceDate_name" },
        ]),
        missingKind: await refusal([
          { kind: "UceGone", constraintName: DATE_CONSTRAINT },
        ]),
        // A judged string constraint is written for only on the statement
        // too, so naming it is accepted; with nothing owed, nothing is
        // written (the date constraint is not named here).
        judgedString: await refusalOf([
          { kind: "UceCode", constraintName: CODE_CONSTRAINT },
        ]),
        // The audit does not judge it.
        unaudited: await refusal([
          { kind: "UceNested", constraintName: "UceNested_at" },
        ]),
        // Not an array, and an array whose entry is not a pair of strings.
        malformed: [
          ...(await refusalOf("UceDate_at")),
          ...(await refusalOf([
            ...ATTEST_DATE.attestDeclarationWrote,
            { kind: "UceDate" },
          ])),
          // A sparse array: `every()` skips its hole.
          // eslint-disable-next-line unicorn/no-new-array -- the hole is the case
          ...(await refusalOf(new Array(1))),
        ],
        claims: await claimRows(store.backend, store.graphId, DATE_CONSTRAINT),
      }).toEqual({
        missingConstraint: [unknown, unknown],
        missingKind: [unknown, unknown],
        judgedString: ["accepted", "accepted"],
        unaudited: [unneeded, unneeded],
        malformed: [
          malformed,
          malformed,
          malformed,
          malformed,
          malformed,
          malformed,
        ],
        claims: before,
      });
      // Repeating an applied statement once nothing is owed is accepted.
      const first = await store.repairUniquenessClaims({
        dryRun: false,
        ...ATTEST_DATE,
      });
      const second = await store.repairUniquenessClaims({
        dryRun: false,
        ...ATTEST_DATE,
      });
      expect({
        first: [first.repaired.length, first.attestedByOperator.length],
        second: [second.repaired.length, second.attestedByOperator.length],
      }).toEqual({ first: [1, 1], second: [0, 0] });
    });

    it("reports a key the claim column cannot hold as blocked, so a second run reports no repair either", async () => {
      const store = await context.createStore(buildGraph(nextGraphId()));
      const created = await outcome(() =>
        store.nodes.UceCode.create({ code: LONE_SURROGATE_CODE }, { id: "a" }),
      );
      // PostgreSQL's `jsonb` refuses a lone surrogate's escape, so there the
      // create is refused and leaves no holder to judge. SQLite stores the
      // row, and its claim with U+FFFD in place of the surrogate.
      expect(created).toBe(
        store.backend.dialect === "sqlite" ? "written" : "Error",
      );
      const blockedEveryRun =
        created === "written" ?
          [
            ["nodeUniquenessClaimMissing", "unstorable"],
            ["nodeUniquenessClaimStale", "unproven"],
          ]
        : [];
      const before = await claimRows(
        store.backend,
        store.graphId,
        CODE_CONSTRAINT,
      );
      const first = await store.repairUniquenessClaims({
        dryRun: false,
        ...ATTEST_DATE,
      });
      const second = await store.repairUniquenessClaims({
        dryRun: false,
        ...ATTEST_DATE,
      });
      expect({
        first: [
          first.repaired,
          first.blocked.map((entry) => [entry.family, entry.reason]),
        ],
        second: [
          second.repaired,
          second.blocked.map((entry) => [entry.family, entry.reason]),
        ],
        claims: await claimRows(store.backend, store.graphId, CODE_CONSTRAINT),
      }).toEqual({
        first: [[], blockedEveryRun],
        second: [[], blockedEveryRun],
        claims: before,
      });
    });

    it("says on the audit's result when it judged no claim, and which constraints it left unjudged", async () => {
      const graphId = nextGraphId();
      const managed = await context.createStore(buildGraph(graphId));
      const raw = createAdapterStore(buildGraph(graphId), context.getBackend());
      const audit = await managed.auditConstraintFences();
      const mismatched = await raw.auditConstraintFences();
      expect({
        declaration: audit.declaration,
        unaudited: audit.unaudited,
        violations: audit.violations,
        mismatched: [mismatched.declaration, mismatched.unaudited],
      }).toEqual({
        declaration: { status: "active", schemaVersion: 1 },
        unaudited: [
          { kind: "UceArrays", constraintName: "UceArrays_v" },
          { kind: "UceDefault", constraintName: "UceDefault_v" },
          { kind: "UceNested", constraintName: "UceNested_at" },
        ],
        violations: await managed.verifyConstraintFences(),
        mismatched: [{ status: "mismatch", schemaVersion: 1 }, []],
      });
    });

    it("does not judge a partial constraint whose where field reads differently at a create and from storage", async () => {
      const store = await context.createStore(buildGatedGraph(nextGraphId()));
      // The default gate is not null at the create, so no claim is owed.
      await store.nodes.UceGated.create({ code: "x" }, { id: "a" });
      const before = await claimRows(
        store.backend,
        store.graphId,
        "UceGated_code",
      );

      const repair = await store.repairUniquenessClaims({ dryRun: false });
      expect({
        repaired: repair.repaired,
        unaudited: repair.unaudited,
        claims: await claimRows(store.backend, store.graphId, "UceGated_code"),
        // Admitted on the same database without a repair.
        create: await outcome(() =>
          // eslint-disable-next-line unicorn/no-null -- the gate the where clause admits
          store.nodes.UceGated.create({ code: "x", gate: null }),
        ),
      }).toEqual({
        repaired: [],
        unaudited: [{ kind: "UceGated", constraintName: "UceGated_code" }],
        claims: before,
        create: "written",
      });
    });

    it("does not judge a partial constraint whose where field's default is a factory", async () => {
      const store = await context.createStore(
        buildGateFactoryGraph(nextGraphId()),
      );
      // The factory's gate is not null at the create, so no claim is owed.
      gateFactoryResult.value = Number.POSITIVE_INFINITY;
      await store.nodes.UceGateFactory.create({ code: "x" }, { id: "a" });
      // A later call of the factory returns a finite number.
      gateFactoryResult.value = 0;
      const before = await claimRows(
        store.backend,
        store.graphId,
        "UceGateFactory_code",
      );

      const repair = await store.repairUniquenessClaims({ dryRun: false });
      expect({
        repaired: repair.repaired,
        unaudited: repair.unaudited,
        claims: await claimRows(
          store.backend,
          store.graphId,
          "UceGateFactory_code",
        ),
        // Admitted on the same database without a repair.
        create: await outcome(() =>
          // eslint-disable-next-line unicorn/no-null -- the gate the where clause admits
          store.nodes.UceGateFactory.create({ code: "x", gate: null }),
        ),
      }).toEqual({
        repaired: [],
        unaudited: [
          { kind: "UceGateFactory", constraintName: "UceGateFactory_code" },
        ],
        claims: before,
        create: "written",
      });
    });

    it("does not judge a constraint of a kind whose object schema rewrites its values", async () => {
      const store = await context.createStore(
        buildGateRewrittenGraph(nextGraphId()),
      );
      // The overwrite turns the gate into `Infinity`: set at the create, so
      // no claim is owed, and `null` in storage.
      await store.nodes.UceGateRewritten.create(
        { code: "x", gate: 0 },
        { id: "a" },
      );
      const before = await claimRows(
        store.backend,
        store.graphId,
        "UceGateRewritten_code",
      );

      const repair = await store.repairUniquenessClaims({ dryRun: false });
      expect({
        repaired: repair.repaired,
        unaudited: repair.unaudited,
        claims: await claimRows(
          store.backend,
          store.graphId,
          "UceGateRewritten_code",
        ),
        // Admitted on the same database without a repair.
        create: await outcome(() =>
          // eslint-disable-next-line unicorn/no-null -- the gate the where clause admits
          store.nodes.UceGateRewritten.create({ code: "x", gate: null }),
        ),
      }).toEqual({
        repaired: [],
        unaudited: [
          {
            kind: "UceGateRewritten",
            constraintName: "UceGateRewritten_code",
          },
        ],
        claims: before,
        create: "written",
      });
    });

    it.each(
      Object.keys(FIELD_CHECKED_GATES) as (keyof typeof FIELD_CHECKED_GATES)[],
    )(
      "does not judge a partial constraint whose where field carries a field-level %s that rewrites it, and a create a control graph admits is still admitted",
      async (variant) => {
        const gate = FIELD_CHECKED_GATES[variant];
        const repaired = await context.createStore(
          buildFieldCheckedGateGraph(nextGraphId(), gate),
        );
        const control = await context.createStore(
          buildFieldCheckedGateGraph(nextGraphId(), gate),
        );
        // The check turns the gate into `Infinity`: set at the create, so no
        // claim is owed, and `null` in storage.
        for (const store of [repaired, control]) {
          await store.nodes.UceGateChecked.create(
            { code: "x", gate: 0 },
            { id: "a" },
          );
        }
        const before = await claimRows(
          repaired.backend,
          repaired.graphId,
          "UceGateChecked_code",
        );

        const repair = await repaired.repairUniquenessClaims({ dryRun: false });
        expect({
          repaired: repair.repaired,
          unaudited: repair.unaudited,
          claims: await claimRows(
            repaired.backend,
            repaired.graphId,
            "UceGateChecked_code",
          ),
          // The same create on the repaired graph and on the control graph.
          create: await outcome(() =>
            // eslint-disable-next-line unicorn/no-null -- the gate the where clause admits
            repaired.nodes.UceGateChecked.create({ code: "x", gate: null }),
          ),
          control: await outcome(() =>
            // eslint-disable-next-line unicorn/no-null -- the gate the where clause admits
            control.nodes.UceGateChecked.create({ code: "x", gate: null }),
          ),
        }).toEqual({
          repaired: [],
          unaudited: [
            { kind: "UceGateChecked", constraintName: "UceGateChecked_code" },
          ],
          claims: before,
          create: "written",
          control: "written",
        });
      },
    );

    // The persisted schema hash records a field's type and not its checks,
    // so a declaration without the writer's rewriting check binds `active`.
    // Nothing persisted establishes what the writer's declaration did to the
    // values, so the repair writes nothing until the operator states that
    // the loaded declaration is the writer's.
    it("writes nothing through a later Store whose declaration dropped the writer's rewriting check until the operator names the constraint, so a create the control admits is still admitted", async () => {
      const graphId = nextGraphId();
      const checkedGraph = buildFieldCheckedGateGraph(
        graphId,
        FIELD_CHECKED_GATES.check,
      );
      const uncheckedGraph = buildFieldCheckedGateGraph(
        graphId,
        z.number().nullable(),
      );
      // The first process: the writer, with the check.
      const writer = await context.createStore(checkedGraph);
      const control = await context.createStore(
        buildFieldCheckedGateGraph(nextGraphId(), FIELD_CHECKED_GATES.check),
      );
      // The check turns the gate into `Infinity`: set at the create, so no
      // claim is owed, and `null` in storage.
      for (const store of [writer, control]) {
        await store.nodes.UceGateChecked.create(
          { code: "x", gate: 0 },
          { id: "a" },
        );
      }
      const schemaOf = async () => {
        const row = requireDefined(
          await writer.backend.getActiveSchema(graphId),
        );
        return { version: row.version, hash: row.schema_hash };
      };
      const written = await schemaOf();
      const before = await claimRows(
        writer.backend,
        graphId,
        "UceGateChecked_code",
      );

      // The later process, its writers stopped: the check removed.
      const later = await context.createStore(uncheckedGraph);
      const dryRun = await later.repairUniquenessClaims();
      const attestedDryRun = await later.repairUniquenessClaims({
        attestDeclarationWrote: [
          { kind: "UceGateChecked", constraintName: "UceGateChecked_code" },
        ],
      });
      const applied = await later.repairUniquenessClaims({ dryRun: false });
      expect({
        sameHash:
          (await getGraphDefinitionHash(checkedGraph)) ===
          (await getGraphDefinitionHash(uncheckedGraph)),
        schema: await schemaOf(),
        declaration: dryRun.declaration.status,
        dryRun: {
          repaired: dryRun.repaired,
          blocked: dryRun.blocked.map((entry) => [
            entry.owner.nodeId,
            entry.target.key,
            entry.reason,
          ]),
          attestationRequired: dryRun.attestationRequired,
        },
        attestedDryRun: {
          repaired: keysOf(attestedDryRun.repaired),
          attestedByOperator: attestedDryRun.attestedByOperator,
        },
        applied: { ...applied, dryRun: true },
        claims: await claimRows(writer.backend, graphId, "UceGateChecked_code"),
        // The later process's create of a value the control graph admits.
        create: await outcome(() =>
          // eslint-disable-next-line unicorn/no-null -- the gate the where clause admits
          later.nodes.UceGateChecked.create({ code: "x", gate: null }),
        ),
        control: await outcome(() =>
          // eslint-disable-next-line unicorn/no-null -- the gate the where clause admits
          control.nodes.UceGateChecked.create({ code: "x", gate: null }),
        ),
      }).toEqual({
        sameHash: true,
        schema: written,
        declaration: "active",
        dryRun: {
          repaired: [],
          blocked: [["a", "x", "declarationUnattested"]],
          attestationRequired: [GATE_CHECKED_ATTESTATION],
        },
        attestedDryRun: {
          repaired: [["a", "x"]],
          attestedByOperator: [GATE_CHECKED_ATTESTATION],
        },
        applied: dryRun,
        claims: before,
        create: "written",
        control: "written",
      });
    });

    it("on the operator's statement, writes the claim a declaration without the writer's rewriting check derives, and records it as resting on that statement", async () => {
      const graphId = nextGraphId();
      const writer = await context.createStore(
        buildFieldCheckedGateGraph(graphId, FIELD_CHECKED_GATES.check),
      );
      const unchecked = await context.createStore(
        buildFieldCheckedGateGraph(graphId, z.number().nullable()),
      );
      const control = await context.createStore(
        buildFieldCheckedGateGraph(nextGraphId(), FIELD_CHECKED_GATES.check),
      );
      for (const store of [writer, control]) {
        await store.nodes.UceGateChecked.create(
          { code: "x", gate: 0 },
          { id: "a" },
        );
      }

      // The statement is false here, which is the operator's responsibility.
      const repair = await unchecked.repairUniquenessClaims({
        dryRun: false,
        attestDeclarationWrote: [
          { kind: "UceGateChecked", constraintName: "UceGateChecked_code" },
        ],
      });
      expect({
        declaration: repair.declaration.status,
        attestationRequired: repair.attestationRequired,
        attestedByOperator: repair.attestedByOperator,
        unaudited: repair.unaudited,
        repaired: keysOf(repair.repaired),
        claims: await claimRows(writer.backend, graphId, "UceGateChecked_code"),
        // The writer's create of a value the control graph admits.
        create: await outcome(() =>
          // eslint-disable-next-line unicorn/no-null -- the gate the where clause admits
          writer.nodes.UceGateChecked.create({ code: "x", gate: null }),
        ),
        control: await outcome(() =>
          // eslint-disable-next-line unicorn/no-null -- the gate the where clause admits
          control.nodes.UceGateChecked.create({ code: "x", gate: null }),
        ),
      }).toEqual({
        declaration: "active",
        attestationRequired: [],
        attestedByOperator: [GATE_CHECKED_ATTESTATION],
        unaudited: [],
        repaired: [["a", "x"]],
        claims: [
          { axis: "UceGateChecked", key: "x", node_id: "a", released: false },
        ],
        create: "UniquenessError",
        control: "written",
      });
    });

    it("gives neither of two tombstones a claim when a wider lookup would read both", async () => {
      const store = await context.createStore(buildSiblingGraph(nextGraphId()));
      const graphId = store.graphId;
      for (const kind of ["UcfLeft", "UcfRight"] as const) {
        const id = `${kind}-tombstone`;
        await store.nodes[kind].create({ at: new Date(AT) }, { id });
        await (kind === "UcfLeft" ?
          store.nodes.UcfLeft.delete(id as NodeId<typeof UcfLeft>)
        : store.nodes.UcfRight.delete(id as NodeId<typeof UcfRight>));
        await writeOldFormClaim(store.backend, {
          graphId,
          kind,
          nodeId: id,
          constraintName: SIBLING_CONSTRAINT,
          key: RAW_DATE_KEY,
          released: true,
        });
      }
      const before = await claimRows(
        store.backend,
        graphId,
        SIBLING_CONSTRAINT,
      );

      const repair = await store.repairUniquenessClaims({
        dryRun: false,
        ...ATTEST_SIBLINGS,
      });
      expect({
        repaired: repair.repaired,
        blocked: repair.blocked.map((entry) => [
          entry.owner.nodeId,
          entry.reason,
        ]),
        claims: await claimRows(store.backend, graphId, SIBLING_CONSTRAINT),
      }).toEqual({
        repaired: [],
        blocked: [
          ["UcfLeft-tombstone", "unproven"],
          ["UcfRight-tombstone", "unproven"],
        ],
        claims: before,
      });
    });
  });
}
