/**
 * A uniqueness claim is keyed from the value the row stores.
 *
 * The one place a row's stored rendering of a value and the rendering a write
 * validated differ is a date: a `Date` is stored as its ISO text. Every other
 * value is stored as the write produced it, so a path that keys a claim from a
 * stored row keys the row's own value — never the value a second pass through
 * the schema would make of it. A schema whose parse does not reproduce its own
 * output (here, a transform that appends `!`) is what tells the two apart:
 * creating `"x"` stores `"x!"` and claims `"x!"`, and re-parsing the stored
 * row would yield `"x!!"`.
 *
 * Each case drives one path that reads a stored row or re-parses whole props
 * and requires the claim relation to hold the key of the value the row now
 * stores.
 *
 * REVERT CHECK: see the report for the revision these cases were classified
 * against. On main's `src` every case below passes; on the revision before
 * this one the update, verbatim-import, resurrection, provenance and scoped
 * get-or-create cases fail.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  defineEdge,
  defineGraph,
  defineNode,
  type NodeId,
  subClassOf,
} from "../../../src";
import { type GraphBackend } from "../../../src/backend/types";
import { computeUniqueKey } from "../../../src/constraints";
import { defineGraphExtension } from "../../../src/graph-extension";
import { mergeGraphExtension } from "../../../src/graph-extension/merge";
import { FORMAT_VERSION, importGraph } from "../../../src/interchange";
import { createRetractionCapability } from "../../../src/provenance";
import { createSqlSchema } from "../../../src/query/compiler/schema";
import { sql } from "../../../src/query/sql-fragment";
import { asCompiledRowsSql } from "../../../src/query/sql-intent";
import { computeSchemaHash, serializeSchema } from "../../../src/schema";
import { compareStrings } from "../../../src/utils/compare";
import { requireDefined } from "../../../src/utils/presence";
import { expectObservation } from "../../helpers/known-defect";
import { type IntegrationTestContext } from "./test-context";

/** A unique field whose parse appends `!`, so re-parsing its output moves it. */
const SvcSuffixed = defineNode("SvcSuffixed", {
  schema: z.object({
    code: z.string().transform((value) => `${value}!`),
    note: z.string().optional(),
  }),
});

/**
 * A unique `code` the schema derives from `label` on every parse. A re-parse
 * of either complete row is idempotent, so an update naming only `label`
 * moves the stored code and must move its claim with it.
 */
const SvcLabelled = defineNode("SvcLabelled", {
  schema: z
    .object({ label: z.string(), code: z.string().optional() })
    .overwrite((value) => ({ ...value, code: value.label.toLowerCase() })),
});

/** A date behind `z.lazy`, which the key owner follows. */
const SvcLazyEvent = defineNode("SvcLazyEvent", {
  schema: z.object({ name: z.string(), at: z.lazy(() => z.date()) }),
});

/** A scope parent that coerces, and a child that does not. */
const SvcAccount = defineNode("SvcAccount", {
  schema: z.object({ code: z.coerce.string(), note: z.string().optional() }),
});
const SvcPartnerAccount = defineNode("SvcPartnerAccount", {
  schema: z.object({ code: z.string(), note: z.string().optional() }),
});

const SvcSource = defineNode("SvcSource", {
  schema: z.object({
    label: z.string(),
    retracted: z.boolean().default(false),
  }),
});
const SvcJustification = defineNode("SvcJustification", {
  schema: z.object({ label: z.string() }),
});
const svcPremiseOf = defineEdge("svcPremiseOf");
const svcDerives = defineEdge("svcDerives");

/**
 * A scope parent and child whose claim axis (the code-point least kind of the
 * hierarchy) is the CHILD, so a claim at the parent's kind is off the axis.
 */
const SvcVault = defineNode("SvcVault", {
  schema: z.object({ code: z.string() }),
});
const SvcAgentVault = defineNode("SvcAgentVault", {
  schema: z.object({ code: z.string() }),
});
const VAULT_CODE_UNIQUE = {
  name: "SvcVault_code",
  fields: ["code"],
  scope: "kindWithSubClasses",
  collation: "binary",
} as const;

const SvcShelf = defineNode("SvcShelf", {
  schema: z.object({ code: z.string() }),
});
const SvcBookShelf = defineNode("SvcBookShelf", {
  schema: z.object({ code: z.string() }),
});
const SHELF_CODE_NAME = "SvcShelf_code";
const SHELF_CODE_UNIQUE = {
  name: SHELF_CODE_NAME,
  fields: ["code"],
  scope: "kind",
  collation: "binary",
} as const;

function buildLegacyShelfBase(id: string) {
  return defineGraph({
    id,
    nodes: {
      SvcShelf: { type: SvcShelf, unique: [SHELF_CODE_UNIQUE] },
      SvcBookShelf: {
        type: SvcBookShelf,
        unique: [{ ...SHELF_CODE_UNIQUE, scope: "kindWithSubClasses" }],
      },
    },
    edges: {},
  });
}

const ACCOUNT_CODE_UNIQUE = {
  name: "SvcAccount_code",
  fields: ["code"],
  scope: "kindWithSubClasses",
  collation: "binary",
} as const;

function buildGraph(id: string) {
  return defineGraph({
    id,
    nodes: {
      SvcSuffixed: {
        type: SvcSuffixed,
        unique: [
          {
            name: "SvcSuffixed_code",
            fields: ["code"],
            scope: "kind",
            collation: "binary",
          },
        ],
      },
      SvcLabelled: {
        type: SvcLabelled,
        unique: [
          {
            name: "SvcLabelled_code",
            fields: ["code"],
            scope: "kind",
            collation: "binary",
          },
        ],
      },
      SvcLazyEvent: {
        type: SvcLazyEvent,
        unique: [
          {
            name: "SvcLazyEvent_at",
            fields: ["at"],
            scope: "kind",
            collation: "binary",
          },
        ],
      },
      SvcAccount: { type: SvcAccount, unique: [ACCOUNT_CODE_UNIQUE] },
      SvcVault: { type: SvcVault, unique: [VAULT_CODE_UNIQUE] },
      SvcAgentVault: { type: SvcAgentVault, unique: [VAULT_CODE_UNIQUE] },
      SvcPartnerAccount: {
        type: SvcPartnerAccount,
        unique: [ACCOUNT_CODE_UNIQUE],
      },
      SvcSource: { type: SvcSource },
      SvcJustification: { type: SvcJustification },
    },
    edges: {
      svcPremiseOf: {
        type: svcPremiseOf,
        from: [SvcSource],
        to: [SvcJustification],
      },
      svcDerives: {
        type: svcDerives,
        from: [SvcJustification],
        to: [SvcSuffixed, SvcLazyEvent],
      },
    },
    ontology: [
      subClassOf(SvcPartnerAccount, SvcAccount),
      subClassOf(SvcAgentVault, SvcVault),
    ],
  });
}

let graphIdCounter = 0;
function nextGraphId(): string {
  graphIdCounter += 1;
  return `stored_value_claims_${graphIdCounter}`;
}

function codeKey(code: string): string {
  return computeUniqueKey({ code }, ["code"], "binary");
}

type LiveClaim = Readonly<{ key: string; node_id: string }>;

/** Every live claim of one constraint, read straight from the claim relation. */
async function liveClaims(
  backend: Pick<GraphBackend, "execute" | "tableNames">,
  graphId: string,
  constraintName: string,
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
    .toSorted(
      (left, right) =>
        compareStrings(left.node_id, right.node_id) ||
        compareStrings(left.key, right.key),
    );
}

/**
 * A child kind holding a claim off its constraint's axis, as a writer from
 * before the axis move left it: under the child's own kind (the axis is the
 * parent), or under the parent's kind (the axis is the child).
 */
const LEGACY_AXIS_SHAPES = [
  {
    name: "under the child's own kind",
    parent: "SvcAccount",
    child: "SvcPartnerAccount",
    legacyAxis: "SvcPartnerAccount",
    constraintName: "SvcAccount_code",
  },
  {
    name: "under the parent's kind",
    parent: "SvcVault",
    child: "SvcAgentVault",
    legacyAxis: "SvcVault",
    constraintName: "SvcVault_code",
  },
] as const;

/** A call's result, or the name of the error it threw. */
async function outcomeOf<T>(call: () => Promise<T>): Promise<T | string> {
  try {
    return await call();
  } catch (error) {
    return error instanceof Error ? error.name : String(error);
  }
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

export function registerStoredValueClaimIntegrationTests(
  context: IntegrationTestContext,
): void {
  describe("a uniqueness claim is keyed from the value the row stores", () => {
    it("a patch to another field moves the claim of a unique field its re-parse rewrites", async () => {
      const graphId = nextGraphId();
      const store = await context.createStore(buildGraph(graphId));
      await store.nodes.SvcSuffixed.create(
        { code: "x", note: "a" },
        { id: "row" },
      );

      const updated = await store.nodes.SvcSuffixed.update(
        "row" as NodeId<typeof SvcSuffixed>,
        { note: "b" },
      );

      expect({
        stored: updated.code,
        claims: await liveClaims(store.backend, graphId, "SvcSuffixed_code"),
        // `"x!"` parses to `"x!!"`, the value the row now stores.
        duplicate: await outcome(() =>
          store.nodes.SvcSuffixed.create({ code: "x!" }),
        ),
      }).toEqual({
        stored: "x!!",
        claims: [{ key: codeKey("x!!"), node_id: "row" }],
        duplicate: "UniquenessError",
      });
    });

    for (const inTransaction of [false, true]) {
      it(`an update naming only the field a unique code derives from moves the claim${inTransaction ? " inside a transaction" : ""}`, async () => {
        const graphId = nextGraphId();
        const store = await context.createStore(buildGraph(graphId));
        type LabelledId = NodeId<typeof SvcLabelled>;
        await store.nodes.SvcLabelled.create({ label: "A" }, { id: "row" });

        const updated =
          inTransaction ?
            await store.transaction((tx) =>
              tx.nodes.SvcLabelled.update("row" as LabelledId, { label: "B" }),
            )
          : await store.nodes.SvcLabelled.update("row" as LabelledId, {
              label: "B",
            });

        expect({
          stored: updated.code,
          claims: await liveClaims(store.backend, graphId, "SvcLabelled_code"),
          // The stored code moved from `a` to `b`: `b` is held, `a` is free.
          duplicateOfNew: await outcome(() =>
            store.nodes.SvcLabelled.create({ label: "b" }),
          ),
          createOfOld: await outcome(() =>
            store.nodes.SvcLabelled.create({ label: "a" }, { id: "taker" }),
          ),
        }).toEqual({
          stored: "b",
          claims: [{ key: codeKey("b"), node_id: "row" }],
          duplicateOfNew: "UniquenessError",
          createOfOld: "written",
        });
      });
    }

    it("an import under onUnknownProperty allow claims the value it writes", async () => {
      const graphId = nextGraphId();
      const store = await context.createStore(buildGraph(graphId));
      // Stores and claims `"x!"`.
      await store.nodes.SvcSuffixed.create({ code: "x" }, { id: "first" });

      const imported = await importGraph(
        store,
        {
          formatVersion: FORMAT_VERSION,
          exportedAt: new Date().toISOString(),
          source: { type: "external", description: "verbatim import" },
          nodes: [
            {
              kind: "SvcSuffixed",
              id: "second",
              // Written verbatim: the row stores `"x!"`, the first row's value.
              properties: { code: "x!", legacyNote: "kept" },
            },
          ],
          edges: [],
        },
        { onConflict: "error", onUnknownProperty: "allow" },
      );

      expect({
        refused: imported.errors.map((error) => error.id),
        claims: await liveClaims(store.backend, graphId, "SvcSuffixed_code"),
      }).toEqual({
        refused: ["second"],
        claims: [{ key: codeKey("x!"), node_id: "first" }],
      });
    });

    it("getOrCreateByConstraint resurrects a tombstone keyed from its stored value", async () => {
      const graphId = nextGraphId();
      const store = await context.createStore(buildGraph(graphId));
      await store.nodes.SvcSuffixed.create({ code: "x" }, { id: "row" });
      await store.nodes.SvcSuffixed.delete("row" as NodeId<typeof SvcSuffixed>);

      // `"x"` keys as `"x!"`, the released claim the tombstone still holds.
      const result = await store.nodes.SvcSuffixed.getOrCreateByConstraint(
        "SvcSuffixed_code",
        { code: "x" },
      );

      expect({ action: result.action, id: result.node.id }).toEqual({
        action: "resurrected",
        id: "row",
      });
      // The resurrection leg hands the row the props the lookup validated,
      // which the update parses again as input: `"x!"` becomes `"x!!"`. The
      // same on main.
      expectObservation({
        lane: { driver: context.driver },
        observed: {
          stored: result.node.code,
          claims: await liveClaims(store.backend, graphId, "SvcSuffixed_code"),
        },
        correct: {
          stored: "x!",
          claims: [{ key: codeKey("x!"), node_id: "row" }],
        },
        defects: [
          {
            label: "get-or-create update re-validates validated props",
            on: {},
            today: {
              stored: "x!!",
              claims: [{ key: codeKey("x!!"), node_id: "row" }],
            },
          },
        ],
      });
    });

    it("getOrCreateByConstraint resurrects a tombstone holding a date under z.lazy", async () => {
      const graphId = nextGraphId();
      const store = await context.createStore(buildGraph(graphId));
      const at = new Date("2024-01-01T00:00:00.000Z");
      await store.nodes.SvcLazyEvent.create({ name: "row", at }, { id: "row" });
      await store.nodes.SvcLazyEvent.delete(
        "row" as NodeId<typeof SvcLazyEvent>,
      );

      const result = await store.nodes.SvcLazyEvent.getOrCreateByConstraint(
        "SvcLazyEvent_at",
        { name: "again", at },
      );

      // The key owner follows `z.lazy`, so the tombstone's stored text keys
      // as the `Date` a create claimed and the lookup finds the node holding
      // the released claim. The previous revision keyed the text and created
      // a second node.
      expect({ action: result.action, id: result.node.id }).toEqual({
        action: "resurrected",
        id: "row",
      });
    });

    for (const kind of ["SvcSuffixed", "SvcLazyEvent"] as const) {
      it(`a ${kind} fact reopened by provenance holds the claim of its stored value`, async () => {
        const graphId = nextGraphId();
        const store = await context.createHistoryStore(buildGraph(graphId));
        const source = await store.nodes.SvcSource.create(
          { label: "source", retracted: false },
          { id: "source" },
        );
        const fact =
          kind === "SvcSuffixed" ?
            await store.nodes.SvcSuffixed.create({ code: "x" }, { id: "fact" })
          : await store.nodes.SvcLazyEvent.create(
              { name: "fact", at: new Date("2024-01-01T00:00:00.000Z") },
              { id: "fact" },
            );
        const justification = await store.nodes.SvcJustification.create(
          { label: "justification" },
          { id: "justification" },
        );
        await store.edges.svcPremiseOf.create(source, justification, {});
        await store.edges.svcDerives.create(justification, fact, {});
        const constraintName = `${kind}_${kind === "SvcSuffixed" ? "code" : "at"}`;
        const before = await liveClaims(store.backend, graphId, constraintName);
        const provenance = createRetractionCapability(store, {
          source: { kind: "SvcSource" },
          justification: { kind: "SvcJustification" },
          fact: { kinds: [kind] },
          premiseOf: { kind: "svcPremiseOf" },
          derives: { kind: "svcDerives" },
        });

        await provenance.retract(source);
        const reopened = await outcome(() => provenance.unRetract(source));

        expect(reopened).toBe("written");
        // A date under `z.lazy` keys from its stored text as the `Date` a
        // create claimed, so the reopen reclaims exactly the key it gave up.
        expect(
          await liveClaims(store.backend, graphId, constraintName),
        ).toEqual(before);
      });
    }

    for (const bulk of [false, true]) {
      it(`a scoped ${bulk ? "bulkGetOrCreateByConstraint" : "getOrCreateByConstraint"} update hands the matched child kind the validated value`, async () => {
        const store = await context.createStore(buildGraph(nextGraphId()));
        await store.nodes.SvcPartnerAccount.create(
          { code: "123" },
          { id: "partner" },
        );

        // The parent coerces `123` to `"123"`, the child's key.
        const results =
          bulk ?
            await store.nodes.SvcAccount.bulkGetOrCreateByConstraint(
              "SvcAccount_code",
              [
                {
                  props: {
                    code: 123,
                    note: "matched",
                  },
                },
              ],
              { ifExists: "update" },
            )
          : [];
        const result =
          bulk ?
            requireDefined(results[0])
          : await store.nodes.SvcAccount.getOrCreateByConstraint(
              "SvcAccount_code",
              { code: 123, note: "matched" },
              { ifExists: "update" },
            );

        expect({
          action: result.action,
          kind: result.node.kind,
          id: result.node.id,
          note: result.node.note,
        }).toEqual({
          action: "updated",
          kind: "SvcPartnerAccount",
          id: "partner",
          note: "matched",
        });
      });
    }
    // A claim written before the axis move sits under its owner's own concrete
    // kind. A child whose update moves its code onto a key it holds there is
    // accepted as its owner, and releasing its old key keeps the legacy row.
    // A parent create of the same key later in
    // the same import slice must be refused for that row alone, not fail the
    // import's flush and roll the child's update back.
    for (const shape of LEGACY_AXIS_SHAPES) {
      it(`an import update onto a key its node holds at a legacy axis (${shape.name}) keeps a later create of that key from aborting the import`, async () => {
        const graphId = nextGraphId();
        const store = await context.createStore(buildGraph(graphId));
        await store.nodes[shape.child].create({ code: "j" }, { id: "child" });
        await store.backend.insertUnique({
          graphId,
          nodeKind: shape.legacyAxis,
          constraintName: shape.constraintName,
          key: codeKey("k"),
          nodeId: "child",
          concreteKind: shape.child,
        });

        const imported = await outcomeOf(() =>
          importGraph(
            store,
            {
              formatVersion: FORMAT_VERSION,
              exportedAt: new Date().toISOString(),
              source: { type: "external", description: "legacy axis" },
              nodes: [
                { kind: shape.child, id: "child", properties: { code: "k" } },
                { kind: shape.parent, id: "parent", properties: { code: "k" } },
              ],
              edges: [],
            },
            { onConflict: "update", onUnknownProperty: "error" },
          ),
        );
        const child = await store.nodes[shape.child].getById("child" as never);
        const parent = await store.nodes[shape.parent].getById(
          "parent" as never,
        );
        const legacyClaim = await store.backend.checkUnique({
          graphId,
          nodeKind: shape.legacyAxis,
          constraintName: shape.constraintName,
          key: codeKey("k"),
        });

        expect({
          import:
            typeof imported === "string" ? imported : (
              imported.errors.map((error) => error.id)
            ),
          childCode: child?.code,
          parent,
          legacyClaimOwner: legacyClaim?.concrete_kind,
        }).toEqual({
          import: ["parent"],
          childCode: "k",
          parent: undefined,
          legacyClaimOwner: shape.child,
        });
        expect(
          await liveClaims(store.backend, graphId, shape.constraintName),
        ).not.toContainEqual({ key: codeKey("j"), node_id: "child" });
      });
    }

    it("refuses the legacy mixed-scope import before either row or claim changes", async () => {
      const graphId = nextGraphId();
      const base = buildLegacyShelfBase(graphId);
      const initial = await context.createStore(base);
      const child = await initial.nodes.SvcBookShelf.create(
        { code: "j" },
        { id: "child" },
      );

      // An earlier schema could join the kinds and leave the child's claim
      // for k at the parent's kind. This is the original import-cache
      // counterexample: the update keeps that row, but the cache reflects
      // its owner at the child's canonical axis. A later kind-scoped parent
      // only looks at its own axis and so never sees that cached owner.
      const legacy = mergeGraphExtension(
        base,
        defineGraphExtension({
          ontology: [
            {
              metaEdge: "subClassOf",
              from: "SvcBookShelf",
              to: "SvcShelf",
            },
          ],
        }),
      );
      const schemaDocument = serializeSchema(legacy, 2);
      await initial.backend.commitSchemaVersion({
        graphId,
        expected: { kind: "active", version: 1 },
        version: 2,
        schemaDoc: schemaDocument,
        schemaHash: await computeSchemaHash(schemaDocument),
      });
      const legacyClaim = {
        graphId,
        nodeKind: "SvcShelf",
        constraintName: SHELF_CODE_NAME,
        key: codeKey("k"),
      };
      await initial.backend.insertUnique({
        ...legacyClaim,
        nodeId: child.id,
        concreteKind: child.kind,
      });

      const store = await context.createStore(base);
      expect(store.introspect().schemaVersion).toBe(2);
      expect(await store.nodes.SvcBookShelf.getById(child.id)).toMatchObject({
        code: "j",
      });
      const before = await liveClaims(store.backend, graphId, SHELF_CODE_NAME);
      expect(before).toEqual([
        { key: codeKey("j"), node_id: child.id },
        { key: codeKey("k"), node_id: child.id },
      ]);

      await expect(
        importGraph(
          store,
          {
            formatVersion: FORMAT_VERSION,
            exportedAt: new Date().toISOString(),
            source: { type: "external", description: "legacy mixed scope" },
            nodes: [
              { kind: "SvcBookShelf", id: child.id, properties: { code: "k" } },
              { kind: "SvcShelf", id: "parent", properties: { code: "k" } },
            ],
            edges: [],
          },
          { onConflict: "update", onUnknownProperty: "error" },
        ),
      ).rejects.toMatchObject({
        name: "ConfigurationError",
        details: {
          code: "UNIQUE_CONSTRAINT_SCOPE_CONFLICT",
          constraintName: SHELF_CODE_NAME,
          kinds: ["SvcBookShelf", "SvcShelf"],
          scopes: ["kindWithSubClasses", "kind"],
        },
      });

      await expect(
        store.nodes.SvcBookShelf.getById(child.id),
      ).resolves.toMatchObject({
        code: "j",
      });
      await expect(store.nodes.SvcShelf.count()).resolves.toBe(0);
      await expect(
        store.backend.checkUnique(legacyClaim),
      ).resolves.toMatchObject({
        node_id: child.id,
        concrete_kind: child.kind,
      });
      expect(await liveClaims(store.backend, graphId, SHELF_CODE_NAME)).toEqual(
        before,
      );
    });
  });
}
