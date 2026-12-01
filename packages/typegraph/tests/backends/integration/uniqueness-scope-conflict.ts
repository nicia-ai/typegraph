/**
 * Cross-backend contract for a unique constraint name declared at two scopes
 * on kinds of one `subClassOf` hierarchy.
 *
 * Such a pair is decided by insertion order: a `kind`-scoped declaration
 * probes only its own kind while a `kindWithSubClasses` one probes the whole
 * hierarchy, so a value held by both kinds is admitted in one order and
 * refused in the other. `defineGraph` and every schema activation refuse the
 * pair (`uniquenessScopesCompatible`). A database whose persisted schema
 * already holds the pair — a graph extension committed before the check —
 * stays readable; its writes that owe such a claim, and any activation, are
 * refused with the same typed error.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  ConfigurationError,
  createAdapterStoreWithSchema,
  defineGraph,
  defineNode,
  subClassOf,
} from "../../../src";
import type { UniqueConstraint } from "../../../src/core/types";
import {
  defineGraphExtension,
  type GraphExtension,
} from "../../../src/graph-extension";
import { mergeGraphExtension } from "../../../src/graph-extension/merge";
import {
  computeSchemaHash,
  getActiveSchema,
  instantiateGraphTemplate,
  registerGraphTemplate,
  rollbackSchema,
  serializeSchema,
} from "../../../src/schema";
import { requireDefined } from "../../../src/utils/presence";
import { type IntegrationTestContext } from "./test-context";

const HELD = "held";

const MixedBase = defineNode("MixedBase", {
  schema: z.object({ x: z.string(), exempt: z.string().optional() }),
});
const MixedSub = defineNode("MixedSub", {
  schema: z.object({ x: z.string(), exempt: z.string().optional() }),
});
/** Sorts before both declarers, so it is `MixedSub`'s claim axis. */
const MixedAaa = defineNode("MixedAaa", {
  schema: z.object({ x: z.string(), exempt: z.string().optional() }),
});

const KIND_SCOPED = {
  name: "mixed_x",
  fields: ["x"],
  where: (fields) => requireDefined(fields["exempt"]).isNull(),
  scope: "kind",
  collation: "binary",
} as const satisfies UniqueConstraint;
const HIERARCHY_SCOPED = {
  ...KIND_SCOPED,
  scope: "kindWithSubClasses",
} as const;

const CONFLICT_DETAILS = {
  code: "UNIQUE_CONSTRAINT_SCOPE_CONFLICT",
  constraintName: "mixed_x",
  kinds: ["MixedBase", "MixedSub"],
  scopes: ["kind", "kindWithSubClasses"],
} as const;

function expectScopeConflict(error: unknown): void {
  expect(error).toBeInstanceOf(ConfigurationError);
  expect((error as ConfigurationError).details).toMatchObject(CONFLICT_DETAILS);
}

/**
 * The reported shape, declared in one graph: `MixedSub subClassOf MixedBase`,
 * `MixedAaa subClassOf MixedSub`.
 */
function conflictingGraph(id: string) {
  return defineGraph({
    id,
    nodes: {
      MixedBase: { type: MixedBase, unique: [KIND_SCOPED] },
      MixedSub: { type: MixedSub, unique: [HIERARCHY_SCOPED] },
      MixedAaa: { type: MixedAaa },
    },
    edges: {},
    ontology: [subClassOf(MixedSub, MixedBase), subClassOf(MixedAaa, MixedSub)],
  });
}

/**
 * The same declarations with `MixedSub` and `MixedBase` in two hierarchies,
 * which is compatible: the scopes never meet. `withBaseConstraint: false` is
 * the fix the upgrade note gives — the declaration dropped from one kind.
 */
function separatedGraph(id: string, withBaseConstraint = true) {
  return defineGraph({
    id,
    nodes: {
      MixedBase:
        withBaseConstraint ?
          { type: MixedBase, unique: [KIND_SCOPED] }
        : { type: MixedBase },
      MixedSub: { type: MixedSub, unique: [HIERARCHY_SCOPED] },
      MixedAaa: { type: MixedAaa },
    },
    edges: {},
    ontology: [subClassOf(MixedAaa, MixedSub)],
  });
}

/** Joins the two hierarchies, which a release before the check accepted. */
const JOINING_EXTENSION: GraphExtension = defineGraphExtension({
  ontology: [{ metaEdge: "subClassOf", from: "MixedSub", to: "MixedBase" }],
});

async function xOf(
  read: Promise<Readonly<{ x: string }> | undefined>,
): Promise<string | undefined> {
  const node = await read;
  return node?.x;
}

async function activeVersion(
  context: IntegrationTestContext,
  id: string,
): Promise<number> {
  const active = await getActiveSchema(context.getBackend(), id);
  return requireDefined(active, "active schema").version;
}

/**
 * A database as a release without the check leaves it after
 * `MixedSub.create({ x })` then `MixedBase.create({ x })` under the joined
 * hierarchy: both holders written, `MixedSub`'s claim at axis `MixedAaa` and
 * `MixedBase`'s at `MixedBase`, and schema version 2 carrying the joining
 * extension. The rows are written under version 1, whose `MixedSub`
 * component already has `MixedAaa` as its axis, so each claim sits where the
 * older release puts it; version 2 is the document that release's
 * `Store.evolve` commits, written through the backend's own commit primitive.
 */
async function seedJoinedDatabase(context: IntegrationTestContext, id: string) {
  const graph = separatedGraph(id);
  const store = await context.createStore(graph);
  const sub = await store.nodes.MixedSub.create({ x: HELD });
  const base = await store.nodes.MixedBase.create({ x: HELD });
  const joined = mergeGraphExtension(graph, JOINING_EXTENSION);
  const schemaDocument = serializeSchema(joined, 2);
  await context.getBackend().commitSchemaVersion({
    graphId: id,
    expected: { kind: "active", version: 1 },
    version: 2,
    schemaHash: await computeSchemaHash(schemaDocument),
    schemaDoc: schemaDocument,
  });
  return { subId: sub.id, baseId: base.id };
}

export function registerUniquenessScopeConflictIntegrationTests(
  context: IntegrationTestContext,
): void {
  describe("one unique constraint name at two scopes in one hierarchy", () => {
    it("is refused at defineGraph, so neither insertion order can run", () => {
      expectScopeConflict(
        (() => {
          try {
            conflictingGraph("unique_scope_conflict_define");
          } catch (error) {
            return error;
          }
          return;
        })(),
      );
    });
    // MUTATION CHECK: removing `assertUniqueConstraintScopesAgree` from
    // `defineGraph` lets the graph build; `MixedSub` then `MixedBase` admits
    // both holders while the reverse order refuses the second.

    it("refuses a cold first install of a graph whose extension joins the scopes", async () => {
      const id = "unique_scope_conflict_first_install";
      const graph = mergeGraphExtension(separatedGraph(id), JOINING_EXTENSION);
      const backend = context.getBackend();
      expect(await getActiveSchema(backend, id)).toBeUndefined();
      expectScopeConflict(
        await createAdapterStoreWithSchema(graph, backend).catch(
          (error: unknown) => error,
        ),
      );
      expect(await getActiveSchema(backend, id)).toBeUndefined();
    });

    it("refuses a legacy mixed-scope template before installing the target schema", async () => {
      const backend = context.getBackend();
      const legacyId = "unique_scope_conflict_template_source";
      await seedJoinedDatabase(context, legacyId);
      const [legacy] = await createAdapterStoreWithSchema(
        separatedGraph(legacyId),
        backend,
      );
      const template = await registerGraphTemplate(backend, {
        templateId: "unique_scope_conflict_legacy_template",
        reconciled: legacy.reconciledSchema,
      });
      const targetId = "unique_scope_conflict_template_target";
      expect(await getActiveSchema(backend, targetId)).toBeUndefined();
      expectScopeConflict(
        await instantiateGraphTemplate(backend, {
          template,
          graphId: targetId,
        }).catch((error: unknown) => error),
      );
      expect(await getActiveSchema(backend, targetId)).toBeUndefined();

      const [compatible] = await createAdapterStoreWithSchema(
        separatedGraph("unique_scope_compatible_template_source"),
        backend,
      );
      const compatibleTemplate = await registerGraphTemplate(backend, {
        templateId: "unique_scope_compatible_template",
        reconciled: compatible.reconciledSchema,
      });
      const compatibleTarget = "unique_scope_compatible_template_target";
      await expect(
        instantiateGraphTemplate(backend, {
          template: compatibleTemplate,
          graphId: compatibleTarget,
        }),
      ).resolves.toMatchObject({ status: "ready" });
      const installed = await getActiveSchema(backend, compatibleTarget);
      expect(installed?.version).toBe(1);
    });

    it("keeps a database that already persists the pair readable, and refuses its writes in either order", async () => {
      const id = "unique_scope_conflict_seeded";
      const seeded = await seedJoinedDatabase(context, id);

      const store = await context.createStore(separatedGraph(id));
      expect(store.introspect().schemaVersion).toBe(2);
      expect(await xOf(store.nodes.MixedSub.getById(seeded.subId))).toBe(HELD);
      expect(await xOf(store.nodes.MixedBase.getById(seeded.baseId))).toBe(
        HELD,
      );
      expect(await store.nodes.MixedBase.count()).toBe(1);

      // Both insertion orders of a fresh value are refused before either
      // holder is written.
      expectScopeConflict(
        await store.nodes.MixedSub.create({ x: "fresh" }).catch(
          (error: unknown) => error,
        ),
      );
      expectScopeConflict(
        await store.nodes.MixedBase.create({ x: "fresh" }).catch(
          (error: unknown) => error,
        ),
      );
      expect(await store.nodes.MixedSub.count()).toBe(1);
      expect(await store.nodes.MixedBase.count()).toBe(1);
      // A kind that owes no such claim still writes, and a holder can be
      // deleted.
      await store.nodes.MixedAaa.create({ x: "unconstrained" });
      await store.nodes.MixedBase.delete(seeded.baseId);
      expect(await store.nodes.MixedBase.count()).toBe(0);
    });

    it("allows a legacy holder to release its conditional claim and refuses a new acquisition", async () => {
      const id = "unique_scope_conflict_partial";
      const seeded = await seedJoinedDatabase(context, id);
      const store = await context.createStore(separatedGraph(id));
      const base = store.nodes.MixedBase;
      expectScopeConflict(
        await base
          .update(seeded.baseId, { x: "requires-claim" })
          .catch((error: unknown) => error),
      );
      expect(await xOf(base.getById(seeded.baseId))).toBe(HELD);
      await base.update(seeded.baseId, { exempt: "released" });
      await base.create({ x: HELD, exempt: "outside predicate" });
      expect(await base.count()).toBe(2);
      expect(await store.verifyConstraintFences()).toEqual([]);
    });

    it("reports the duplicate the older release admitted", async () => {
      const id = "unique_scope_conflict_audit";
      await seedJoinedDatabase(context, id);
      const store = await context.createStore(separatedGraph(id));
      const violations = await store.verifyConstraintFences();
      expect(violations).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ family: "nodeUniqueness" }),
        ]),
      );
    });

    it("refuses activating any schema that keeps the pair", async () => {
      const id = "unique_scope_conflict_activation";
      await seedJoinedDatabase(context, id);
      const store = await context.createStore(separatedGraph(id));

      expectScopeConflict(
        await store
          .evolve(
            defineGraphExtension({
              nodes: { MixedExtra: { properties: { y: { type: "string" } } } },
            }),
          )
          .catch((error: unknown) => error),
      );
      expect(await activeVersion(context, id)).toBe(2);
    });
    // MUTATION CHECK: removing the scope check from `prepareNewSchemaVersion`
    // commits version 3 with the pair still declared.

    it("activates the fix, and refuses rolling back to the version that declared the pair", async () => {
      const id = "unique_scope_conflict_fix";
      const seeded = await seedJoinedDatabase(context, id);

      const legacy = await context.createStore(separatedGraph(id));
      await legacy.nodes.MixedBase.update(seeded.baseId, {
        exempt: "released",
      });
      // A live row outside the conditional constraint still counts toward occupancy.
      await expect(
        context.createStore(separatedGraph(id, false)),
      ).rejects.toMatchObject({
        details: {
          reason: "unique-constraint-requires-empty-kind",
          constraints: [{ kind: "MixedBase", cause: "constraint-removed" }],
        },
      });
      expect(await activeVersion(context, id)).toBe(2);
      await legacy.nodes.MixedBase.delete(seeded.baseId);
      const fixed = await context.createStore(separatedGraph(id, false));
      expect(await activeVersion(context, id)).toBe(3);
      await fixed.nodes.MixedSub.create({ x: "fresh" });
      expect(await fixed.nodes.MixedBase.count()).toBe(0);

      expectScopeConflict(
        await rollbackSchema(context.getBackend(), id, 2).catch(
          (error: unknown) => error,
        ),
      );
      expect(await activeVersion(context, id)).toBe(3);
    });
    // MUTATION CHECK: removing the scope check from `prepareRollbackPreflight`
    // reactivates version 2.
  });
}
