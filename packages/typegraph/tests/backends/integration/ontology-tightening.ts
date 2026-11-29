/**
 * Cross-backend contract for ontology change classification with
 * data-validated tightening.
 *
 * The preflight path (`createSchemaVersionMembers`) is dialect-agnostic, so
 * there is deliberately no per-dialect file here — a SQLite-only or
 * PG-only test would certify nothing the shared suite does not. Every case
 * states, in its own comment, the mutation that must make it fail.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  ConfigurationError,
  createAdapterStoreWithSchema,
  defineEdge,
  defineGraph,
  defineNode,
  disjointWith,
  inverseOf,
  MigrationError,
  relatedTo,
  subClassOf,
} from "../../../src";
import {
  deriveBackend,
  projectBackendWithout,
} from "../../../src/backend/derive-backend";
import { type AdapterBackend } from "../../../src/backend/types";
import { computeUniqueKey } from "../../../src/constraints";
import { defineGraphExtension } from "../../../src/graph-extension";
import { buildKindRegistry } from "../../../src/registry";
import {
  getActiveSchema,
  migrateSchema,
  rollbackSchema,
} from "../../../src/schema";
import {
  DISJOINT_CONSTRAINT_NAME,
  disjointnessClaimAxis,
} from "../../../src/store/claims/axis";
import { compareStrings } from "../../../src/utils/compare";
import { requireDefined } from "../../../src/utils/presence";
import { expectObservation } from "../../helpers/known-defect";
import { matchingObject } from "../../test-utils";
import { type IntegrationTestContext } from "./test-context";

const Person = defineNode("Person", { schema: z.object({}) });
const Company = defineNode("Company", { schema: z.object({}) });
const Organization = defineNode("Organization", { schema: z.object({}) });
const worksFor = defineEdge("worksFor", { schema: z.object({}) });
const keyedKnows = defineEdge("keyedKnows", {
  schema: z.object({ label: z.string(), note: z.string() }),
});

/**
 * A subClassOf/disjointWith relation between these two never changes across
 * a test's before/after graphs. `serializeOntology` derives a schema's
 * `metaEdges` dict from the meta-edges its surviving RELATIONS actually
 * reference, so removing the only relation that names a meta-edge also
 * removes the meta-edge itself — an unrelated, pre-existing `breaking`
 * change ("meta-edge removed") that would otherwise mask the relation-level
 * classification these tests are about. Keeping one relation of each
 * meta-edge alive on both sides isolates the assertion to the relation this
 * test actually adds or removes.
 */
const Bystander = defineNode("Bystander", { schema: z.object({}) });
const OtherBystander = defineNode("OtherBystander", { schema: z.object({}) });

/** Used only by the removed-kind-rule test: a kind removed alongside its own `subClassOf` relation. */
const Gadget = defineNode("Gadget", { schema: z.object({}) });

const SIBLING_EMAIL_UNIQUE = {
  name: "sibling_email_unique",
  fields: ["email"],
  scope: "kindWithSubClasses",
  collation: "binary",
} as const;
const SiblingA = defineNode("SiblingA", {
  schema: z.object({ email: z.string() }),
});
const SiblingB = defineNode("SiblingB", {
  schema: z.object({ email: z.string() }),
});

/** Re-pairing neighbours that sort after `SiblingA` / `SiblingB`. */
const SiblingTailA = defineNode("SiblingTailA", {
  schema: z.object({ email: z.string() }),
});
const SiblingTailB = defineNode("SiblingTailB", {
  schema: z.object({ email: z.string() }),
});

async function activeVersion(
  context: IntegrationTestContext,
  id: string,
): Promise<number> {
  const active = await getActiveSchema(context.getBackend(), id);
  return requireDefined(active, "active schema").version;
}

/**
 * Wraps `backend.commitSchemaVersionWithPreflight` so the preflight closure
 * runs against a target lacking `readConstraintFenceViolations` — the
 * shape a custom port takes, never a spread copy (`src/backend/derive-backend.ts`).
 */
function withoutFenceAudit(
  backend: AdapterBackend<unknown>,
): AdapterBackend<unknown> {
  const commitWithPreflight = requireDefined(
    backend.commitSchemaVersionWithPreflight,
  );
  return deriveBackend(backend, {
    commitSchemaVersionWithPreflight: (params, preflight) =>
      commitWithPreflight(params, (target) =>
        preflight(
          projectBackendWithout(target, ["readConstraintFenceViolations"]),
        ),
      ),
  });
}

/**
 * Wraps `backend.commitSchemaVersionWithPreflight` so the preflight closure's
 * `readConstraintFenceViolations` answers every existing family but never
 * `misassignedEdgeEndpointRows` — the shape a custom backend takes when it
 * implemented the audit contract before the `edgeEndpointAssignability`
 * family existed and has not been updated for it. `ignoreRestSiblings`
 * covers the destructured, deliberately unused field.
 */
function withoutEdgeEndpointFamily(
  backend: AdapterBackend<unknown>,
): AdapterBackend<unknown> {
  const commitWithPreflight = requireDefined(
    backend.commitSchemaVersionWithPreflight,
  );
  return deriveBackend(backend, {
    commitSchemaVersionWithPreflight: (params, preflight) =>
      commitWithPreflight(params, (target) => {
        const audit = requireDefined(target.readConstraintFenceViolations);
        return preflight(
          deriveBackend(target, {
            readConstraintFenceViolations: async (auditParams) => {
              const { misassignedEdgeEndpointRows, ...rest } =
                await audit(auditParams);
              return rest;
            },
          }),
        );
      }),
  });
}

/**
 * Strips `commitSchemaVersionWithPreflight` entirely — the shape a custom
 * backend that never implemented the atomic preflight primitive takes.
 */
function withoutCommitWithPreflight(
  backend: AdapterBackend<unknown>,
): AdapterBackend<unknown> {
  return projectBackendWithout(backend, ["commitSchemaVersionWithPreflight"]);
}

/** v1 = `subClassOf(Company, Organization)`; v2 additionally declares `disjointWith(Person, Organization)`. */
const Task = defineNode("Task", { schema: z.object({}) });
const dependsOn = defineEdge("dependsOn", { schema: z.object({}) });

/** Acyclicity tightening: `acyclic` absent, then declared `true`. */
function acyclicTighteningGraph(id: string, withAcyclic: boolean) {
  return defineGraph({
    id,
    nodes: { Task: { type: Task } },
    edges: {
      dependsOn: {
        type: dependsOn,
        from: [Task],
        to: [Task],
        ...(withAcyclic ? { acyclic: true } : {}),
      },
    },
  });
}

/**
 * v1 declares `acyclic: true`, v2 drops it, and (when `withCycle`) a cycle is
 * written under v2: reactivating v1 is the same tightening as committing it
 * forward.
 */
async function cycleWrittenAfterDroppingAcyclic(
  context: IntegrationTestContext,
  id: string,
  withCycle: boolean,
): Promise<void> {
  await context.createStore(acyclicTighteningGraph(id, true));
  const [relaxed] = await createAdapterStoreWithSchema(
    acyclicTighteningGraph(id, false),
    context.getBackend(),
  );
  expect(await activeVersion(context, id)).toBe(2);
  const a = await relaxed.nodes.Task.create({});
  const b = await relaxed.nodes.Task.create({});
  await relaxed.edges.dependsOn.create(a, b);
  if (withCycle) await relaxed.edges.dependsOn.create(b, a);
}

const Animal = defineNode("Animal", { schema: z.object({}) });
const likes = defineEdge("likes", { schema: z.object({}) });

/** `likes(Person → Animal)`, with the subclass chain added by {@link MID_CHAIN_EXTENSION}. */
function midChainHostGraph(id: string) {
  return defineGraph({
    id,
    nodes: { Person: { type: Person }, Animal: { type: Animal } },
    edges: { likes: { type: likes, from: [Person], to: [Animal] } },
  });
}

/** `Dog ⊂ Mammal ⊂ Animal`: removing `Mammal` cuts `Dog` off from `Animal`. */
const MID_CHAIN_EXTENSION = defineGraphExtension({
  nodes: { Mammal: { properties: {} }, Dog: { properties: {} } },
  ontology: [
    { metaEdge: "subClassOf", from: "Mammal", to: "Animal" },
    { metaEdge: "subClassOf", from: "Dog", to: "Mammal" },
  ],
});

/**
 * `worksFor(Person → Organization | Company)`, or the same edge kind with
 * `Company` dropped from its targets — as a plain list, or as a
 * source-dependent map.
 */
function declaredEndpointGraph(
  id: string,
  endpoints: "wide" | "list" | "bySource",
) {
  const to =
    endpoints === "wide" ? [Organization, Company]
    : endpoints === "list" ? [Organization]
    : { Person: [Organization] };
  return defineGraph({
    id,
    nodes: {
      Person: { type: Person },
      Company: { type: Company },
      Organization: { type: Organization },
    },
    edges: { worksFor: { type: worksFor, from: [Person], to } },
  });
}

/**
 * An edge kind a graph declares, drops with its rows left in the table
 * (`discardDroppedKindRows`), and then re-adds: `acyclic` and `narrowed` shape
 * the re-added declaration.
 */
const Gizmo = defineNode("Gizmo", { schema: z.object({}) });
const Widget = defineNode("Widget", { schema: z.object({}) });
const feeds = defineEdge("feeds", { schema: z.object({}) });
function reAddedEdgeGraph(
  id: string,
  state: "declared" | "dropped" | "acyclic" | "narrowed",
) {
  return defineGraph({
    id,
    nodes: { Gizmo: { type: Gizmo }, Widget: { type: Widget } },
    edges:
      state === "dropped" ?
        {}
      : {
          feeds: {
            type: feeds,
            from: [Gizmo],
            to: state === "narrowed" ? [Widget] : [Gizmo, Widget],
            ...(state === "acyclic" ? { acyclic: true } : {}),
          },
        },
  });
}

/** Drops `feeds` from `id`'s schema while keeping its rows. */
async function dropKeepingRows(
  context: IntegrationTestContext,
  id: string,
): Promise<void> {
  await migrateSchema(
    context.getBackend(),
    reAddedEdgeGraph(id, "dropped"),
    1,
    { discardDroppedKindRows: true },
  );
  expect(await activeVersion(context, id)).toBe(2);
}

function probeGraph(id: string, withDisjoint: boolean) {
  return defineGraph({
    id,
    nodes: {
      Person: { type: Person },
      Company: { type: Company },
      Organization: { type: Organization },
    },
    edges: {},
    ontology: [
      subClassOf(Company, Organization),
      ...(withDisjoint ? [disjointWith(Person, Organization)] : []),
    ],
  });
}

export function registerOntologyTighteningIntegrationTests(
  context: IntegrationTestContext,
): void {
  describe("ontology change classification with data-validated tightening", () => {
    it("refuses a disjointWith addition existing rows already violate (the disjointness probe)", async () => {
      const id = "ontology_tightening_probe";
      const store = await context.createStore(probeGraph(id, false));
      await store.nodes.Person.create({}, { id: "shared" });
      await store.nodes.Company.create({}, { id: "shared" });

      const v2 = probeGraph(id, true);
      const registry = buildKindRegistry(v2);

      const error = await createAdapterStoreWithSchema(
        v2,
        context.getBackend(),
      ).catch((error_: unknown) => error_);

      expect(error).toBeInstanceOf(MigrationError);
      const details = (error as MigrationError).details;
      if (details.reason !== "ontology-tightening-violated") {
        throw new Error(
          `expected ontology-tightening-violated, got ${details.reason}`,
        );
      }
      expect(details.violations).toEqual([
        {
          family: "nodeDisjointness",
          target: {
            relation: "uniques",
            graphId: id,
            axis: disjointnessClaimAxis("Company", "Person", registry),
            constraintName: DISJOINT_CONSTRAINT_NAME,
            key: "shared",
          },
          owners: [
            { concreteKind: "Company", nodeId: "shared" },
            { concreteKind: "Person", nodeId: "shared" },
          ],
        },
      ]);
      expect(await activeVersion(context, id)).toBe(1);
    });
    // MUTATION CHECK: this case fails against
    // today's `main` (the commit migrates instead of refusing) and fails
    // again when the classifier's `disjointWith`-added row is flipped to
    // "safe".

    it("refuses declaring acyclic: true on an edge kind whose live rows already carry a cycle", async () => {
      const id = "ontology_tightening_acyclic_probe";
      const store = await context.createStore(
        acyclicTighteningGraph(id, false),
      );
      const a = await store.nodes.Task.create({});
      const b = await store.nodes.Task.create({});
      // Legal under v1: `dependsOn` declares no `acyclic` yet, so the store
      // enforces nothing about the relation's shape.
      const forward = await store.edges.dependsOn.create(a, b);
      const backward = await store.edges.dependsOn.create(b, a);

      const error = await createAdapterStoreWithSchema(
        acyclicTighteningGraph(id, true),
        context.getBackend(),
      ).catch((error_: unknown) => error_);

      expect(error).toBeInstanceOf(MigrationError);
      const details = (error as MigrationError).details;
      if (details.reason !== "ontology-tightening-violated") {
        throw new Error(
          `expected ontology-tightening-violated, got ${details.reason}`,
        );
      }
      expect(details.violations).toEqual([
        {
          family: "edgeAcyclicity",
          relation: "dependsOn",
          edgeIds: [forward.id, backward.id].toSorted(compareStrings),
        },
      ]);
      expect(await activeVersion(context, id)).toBe(1);
    });
    // MUTATION CHECK: classifying the `acyclic`
    // addition `safe` instead of `warning` (dropping its `probes` entry in
    // `edgeAcyclicityAddedDelta`'s caller) makes the commit migrate instead
    // of refusing — the defect the tightening preflight exists to close,
    // reproduced for the acyclicity axis.

    it("refuses rolling back to a stricter version whose acyclic declaration live rows violate", async () => {
      const id = "ontology_tightening_rollback_acyclic";
      await cycleWrittenAfterDroppingAcyclic(context, id, true);

      const error = await rollbackSchema(context.getBackend(), id, 1).catch(
        (error_: unknown) => error_,
      );

      expect(error).toBeInstanceOf(MigrationError);
      expect((error as MigrationError).details).toMatchObject({
        reason: "ontology-tightening-violated",
        fromVersion: 2,
        toVersion: 1,
      });
      expect(await activeVersion(context, id)).toBe(2);
    });
    // MUTATION CHECK: flipping through `backend.setActiveVersion` without the
    // tightening preflight in `rollbackSchema` makes the rollback succeed and
    // this case fail.

    it("refuses rolling back to a version that keys a populated edge kind by a different match identity", async () => {
      const id = "ontology_tightening_rollback_match_identity";
      const keyedGraph = (fields: readonly ("label" | "note")[]) =>
        defineGraph({
          id,
          nodes: { Person: { type: Person } },
          edges: {
            keyedKnows: {
              type: keyedKnows,
              from: [Person],
              to: [Person],
              matchIdentity: { name: `keyed-${fields.join("-")}`, fields },
            },
          },
        });
      await context.createStore(keyedGraph(["label"]));
      await migrateSchema(
        context.getBackend(),
        keyedGraph(["label", "note"]),
        1,
      );
      const [store] = await createAdapterStoreWithSchema(
        keyedGraph(["label", "note"]),
        context.getBackend(),
      );
      const alice = await store.nodes.Person.create({});
      const bob = await store.nodes.Person.create({});
      await store.edges.keyedKnows.create(alice, bob, {
        label: "friend",
        note: "met at work",
      });

      const error = await rollbackSchema(context.getBackend(), id, 1).catch(
        (error_: unknown) => error_,
      );

      expect(error).toBeInstanceOf(MigrationError);
      expect((error as MigrationError).details).toMatchObject({
        reason: "edge-match-identity-rekey",
        fromVersion: 2,
        toVersion: 1,
        edgeKinds: ["keyedKnows"],
      });
      expect(await activeVersion(context, id)).toBe(2);
    });
    // MUTATION CHECK (verified): passing `edgeMatchIdentity: undefined` to
    // `planSchemaCommitPreflight` in `prepareRollbackPreflight`
    // (src/schema/manager.ts) reactivates version 1 over rows keyed by
    // version 2's identity, and this case fails.

    it("rolls back to a stricter version when live rows satisfy it", async () => {
      const id = "ontology_tightening_rollback_clean";
      await cycleWrittenAfterDroppingAcyclic(context, id, false);

      await rollbackSchema(context.getBackend(), id, 1);

      expect(await activeVersion(context, id)).toBe(1);
    });

    it("rolls back a version that tightens nothing on a backend without setActiveVersionWithPreflight", async () => {
      const id = "ontology_tightening_rollback_loosening";
      await context.createStore(acyclicTighteningGraph(id, false));
      await createAdapterStoreWithSchema(
        acyclicTighteningGraph(id, true),
        context.getBackend(),
      );
      expect(await activeVersion(context, id)).toBe(2);
      const restrictedBackend = projectBackendWithout(context.getBackend(), [
        "setActiveVersionWithPreflight",
      ]);

      await rollbackSchema(restrictedBackend, id, 1);

      expect(await activeVersion(context, id)).toBe(1);
    });

    it("refuses a tightening rollback on a backend without setActiveVersionWithPreflight, leaving the active version", async () => {
      const id = "ontology_tightening_rollback_capability";
      await cycleWrittenAfterDroppingAcyclic(context, id, false);
      const restrictedBackend = projectBackendWithout(context.getBackend(), [
        "setActiveVersionWithPreflight",
      ]);

      const error = await rollbackSchema(restrictedBackend, id, 1).catch(
        (error_: unknown) => error_,
      );

      expect(error).toBeInstanceOf(ConfigurationError);
      expect((error as ConfigurationError).details).toMatchObject({
        code: "ONTOLOGY_TIGHTENING_REQUIRES_ATOMIC_BACKEND",
      });
      expect(await activeVersion(context, id)).toBe(2);
    });

    it("still migrates cleanly when the newly-acyclic edge kind's data has no cycle", async () => {
      const id = "ontology_tightening_acyclic_clean";
      const store = await context.createStore(
        acyclicTighteningGraph(id, false),
      );
      const a = await store.nodes.Task.create({});
      const b = await store.nodes.Task.create({});
      await store.edges.dependsOn.create(a, b);

      const [migrated] = await createAdapterStoreWithSchema(
        acyclicTighteningGraph(id, true),
        context.getBackend(),
      );

      expect(await activeVersion(context, id)).toBe(2);
      await expect(migrated.edges.dependsOn.create(b, a)).rejects.toMatchObject(
        { name: "EdgeAcyclicityError" },
      );
    });

    it("excludes an unrelated safe change from a refused tightening's details.changes", async () => {
      const id = "ontology_tightening_details_changes_filtered";
      const graphWith = (withTighteningAndUnrelated: boolean) =>
        defineGraph({
          id,
          nodes: {
            Person: { type: Person },
            Company: { type: Company },
            Organization: { type: Organization },
            Bystander: { type: Bystander },
            OtherBystander: { type: OtherBystander },
          },
          edges: {},
          ontology: [
            subClassOf(Company, Organization),
            ...(withTighteningAndUnrelated ?
              [
                disjointWith(Person, Organization),
                relatedTo(Bystander, OtherBystander),
              ]
            : []),
          ],
        });

      const store = await context.createStore(graphWith(false));
      await store.nodes.Person.create({}, { id: "shared" });
      await store.nodes.Company.create({}, { id: "shared" });

      const error = await createAdapterStoreWithSchema(
        graphWith(true),
        context.getBackend(),
      ).catch((error_: unknown) => error_);

      expect(error).toBeInstanceOf(MigrationError);
      const details = (error as MigrationError).details;
      if (details.reason !== "ontology-tightening-violated") {
        throw new Error(
          `expected ontology-tightening-violated, got ${details.reason}`,
        );
      }
      // The `relatedTo` addition classifies `safe` and carries no probe: it
      // must not appear in `details.changes` alongside the `disjointWith`
      // addition that actually required (and failed) a data check.
      expect(details.changes).toHaveLength(1);
      expect(details.changes[0]).toMatchObject({
        entity: "relation",
        type: "added",
        name: "disjointWith:Person:Organization",
      });
      expect(await activeVersion(context, id)).toBe(1);
    });
    // MUTATION CHECK: reporting the full unfiltered `classifyOntologyChanges`
    // result instead of `probedChanges` in
    // `buildOntologyTighteningViolatedError` makes `details.changes` carry
    // both entries and this test fail.

    it("refuses the same tightening through Store.evolve()", async () => {
      const id = "ontology_tightening_evolve_twin";
      const store = await context.createStore(probeGraph(id, false));
      await store.nodes.Person.create({}, { id: "shared" });
      await store.nodes.Company.create({}, { id: "shared" });

      await expect(
        store.evolve(
          defineGraphExtension({
            ontology: [
              { metaEdge: "disjointWith", from: "Person", to: "Organization" },
            ],
          }),
        ),
      ).rejects.toMatchObject({
        name: "MigrationError",
        details: matchingObject({ reason: "ontology-tightening-violated" }),
      });
      expect(await activeVersion(context, id)).toBe(1);
    });
    // MUTATION CHECK: removing the
    // `ontologyPreflight` step from `Store.evolve`'s composed callback makes
    // the evolve succeed and this test fail.

    it("refuses a subClassOf removal a live edge's endpoint relies on", async () => {
      const id = "ontology_tightening_endpoint_shrink";
      const graphWith = (withSubClass: boolean) =>
        defineGraph({
          id,
          nodes: {
            Person: { type: Person },
            Company: { type: Company },
            Organization: { type: Organization },
            Bystander: { type: Bystander },
            OtherBystander: { type: OtherBystander },
          },
          edges: {
            worksFor: { type: worksFor, from: [Person], to: [Organization] },
          },
          ontology: [
            subClassOf(Bystander, OtherBystander),
            ...(withSubClass ? [subClassOf(Company, Organization)] : []),
          ],
        });

      const store = await context.createStore(graphWith(true));
      const person = await store.nodes.Person.create({});
      const company = await store.nodes.Company.create({});
      // Written through the backend directly: Company is only assignable to
      // `worksFor`'s declared `to: [Organization]` via the live subClassOf
      // relation, which the compile-time edge-collection types cannot
      // express — this is the exact shape the removal below invalidates.
      const edgeRow = await store.backend.insertEdge({
        graphId: id,
        id: "shrink-endpoint-edge",
        kind: "worksFor",
        fromKind: "Person",
        fromId: person.id,
        toKind: "Company",
        toId: company.id,
        props: {},
      });

      const error = await createAdapterStoreWithSchema(
        graphWith(false),
        context.getBackend(),
      ).catch((error_: unknown) => error_);

      expect(error).toBeInstanceOf(MigrationError);
      const details = (error as MigrationError).details;
      if (details.reason !== "ontology-tightening-violated") {
        throw new Error(
          `expected ontology-tightening-violated, got ${details.reason}`,
        );
      }
      expect(details.violations).toEqual([
        {
          family: "edgeEndpointAssignability",
          edgeKind: "worksFor",
          allowedPairs: [["Person", "Organization"]],
          edges: [
            {
              edgeKind: "worksFor",
              edgeId: edgeRow.id,
              fromKind: "Person",
              fromId: person.id,
              toKind: "Company",
              toId: company.id,
            },
          ],
        },
      ]);
      expect(await activeVersion(context, id)).toBe(1);
    });
    // MUTATION CHECK: dropping
    // `edgeEndpointAllowances` from the probe plan makes the commit succeed
    // and this test fail.

    it("refuses a subClassOf addition that merges two duplicate-holding uniqueness components", async () => {
      const id = "ontology_tightening_uniqueness_merge";
      const graphWith = (merged: boolean) =>
        defineGraph({
          id,
          nodes: {
            SiblingA: { type: SiblingA, unique: [SIBLING_EMAIL_UNIQUE] },
            SiblingB: { type: SiblingB, unique: [SIBLING_EMAIL_UNIQUE] },
          },
          edges: {},
          ontology: merged ? [subClassOf(SiblingA, SiblingB)] : [],
        });

      const store = await context.createStore(graphWith(false));
      const nodeA = await store.nodes.SiblingA.create({
        email: "dup@example.com",
      });
      const nodeB = await store.nodes.SiblingB.create({
        email: "dup@example.com",
      });

      const error = await createAdapterStoreWithSchema(
        graphWith(true),
        context.getBackend(),
      ).catch((error_: unknown) => error_);

      expect(error).toBeInstanceOf(MigrationError);
      const details = (error as MigrationError).details;
      if (details.reason !== "ontology-tightening-violated") {
        throw new Error(
          `expected ontology-tightening-violated, got ${details.reason}`,
        );
      }
      expect(details.violations).toEqual([
        {
          family: "nodeUniqueness",
          target: {
            relation: "uniques",
            graphId: id,
            axis: "SiblingA",
            constraintName: "sibling_email_unique",
            key: computeUniqueKey(
              { email: "dup@example.com" },
              ["email"],
              "binary",
            ),
          },
          owners: [
            { concreteKind: "SiblingA", nodeId: nodeA.id },
            { concreteKind: "SiblingB", nodeId: nodeB.id },
          ],
        },
      ]);
      expect(await activeVersion(context, id)).toBe(1);
    });
    // MUTATION CHECK: dropping the
    // `nodeUniquenessComponent` probe makes the commit succeed and this
    // test fail.

    // The preflight reads claim contention, so two holders of one value whose
    // claims are keyed in two forms (one written by an earlier release) do
    // not contend, and the merge commits. `verifyConstraintFences()` reports
    // the duplicate afterwards, from the stored values.
    it("refuses a subClassOf addition that merges two holders of one value whose claims are keyed in two forms", async () => {
      const id = "ontology_tightening_uniqueness_merge_legacy_key";
      const graphWith = (merged: boolean) =>
        defineGraph({
          id,
          nodes: {
            SiblingA: { type: SiblingA, unique: [SIBLING_EMAIL_UNIQUE] },
            SiblingB: { type: SiblingB, unique: [SIBLING_EMAIL_UNIQUE] },
          },
          edges: {},
          ontology: merged ? [subClassOf(SiblingA, SiblingB)] : [],
        });

      const store = await context.createStore(graphWith(false));
      await store.nodes.SiblingA.create({ email: "dup@example.com" });
      const nodeB = await store.nodes.SiblingB.create({
        email: "dup@example.com",
      });
      const claimRow = {
        graphId: id,
        nodeKind: "SiblingB",
        constraintName: "sibling_email_unique",
        concreteKind: "SiblingB",
        nodeId: nodeB.id,
      };
      await store.backend.deleteUnique({
        ...claimRow,
        key: computeUniqueKey(
          { email: "dup@example.com" },
          ["email"],
          "binary",
        ),
      });
      await store.backend.insertUnique({ ...claimRow, key: "legacy-form" });

      const outcome = await createAdapterStoreWithSchema(
        graphWith(true),
        context.getBackend(),
      ).then(
        () => "committed",
        (error: unknown) =>
          error instanceof MigrationError ?
            error.details.reason
          : String(error),
      );
      expectObservation({
        lane: { driver: context.driver },
        observed: { outcome, activeVersion: await activeVersion(context, id) },
        correct: { outcome: "ontology-tightening-violated", activeVersion: 1 },
        defects: [
          {
            label: "claim-upgrade-path-defect-tightening-value-duplicates",
            on: {},
            today: { outcome: "committed", activeVersion: 2 },
          },
        ],
      });

      // Whichever way the tightening went, the audit names both holders of the
      // value once their kinds share an axis: from their stored values, since
      // their claims are keyed in two forms and do not contend.
      const reportedHolders = async (): Promise<readonly string[]> => {
        const [merged] = await createAdapterStoreWithSchema(
          graphWith(true),
          context.getBackend(),
        );
        const report = await merged.verifyConstraintFences();
        return report.flatMap((violation) =>
          violation.family === "nodeUniqueness" ?
            violation.owners.map((owner) => owner.concreteKind)
          : [],
        );
      };
      expect(
        outcome === "committed" ?
          await reportedHolders()
        : ["SiblingA", "SiblingB"],
      ).toEqual(["SiblingA", "SiblingB"]);
    });

    it("refuses a re-pairing that merges two duplicate-holding kinds while each loses its old neighbour", async () => {
      const id = "ontology_tightening_uniqueness_repair";
      const nodes = {
        SiblingA: { type: SiblingA, unique: [SIBLING_EMAIL_UNIQUE] },
        SiblingB: { type: SiblingB, unique: [SIBLING_EMAIL_UNIQUE] },
        SiblingTailA: { type: SiblingTailA },
        SiblingTailB: { type: SiblingTailB },
      };
      // Before: {SiblingA, SiblingTailA} and {SiblingB, SiblingTailB}. After:
      // {SiblingA, SiblingB}. Neither sibling's component GREW as a set — each
      // swapped one neighbour for another — yet the two now share an axis.
      // Each old neighbour sorts AFTER its sibling, so every existing claim
      // sits at an axis the merged component still probes: the commit is
      // decided by the collision probe, not refused as a stranded axis.
      const before = defineGraph({
        id,
        nodes,
        edges: {},
        ontology: [
          subClassOf(SiblingA, SiblingTailA),
          subClassOf(SiblingB, SiblingTailB),
        ],
      });
      const after = defineGraph({
        id,
        nodes,
        edges: {},
        ontology: [subClassOf(SiblingA, SiblingB)],
      });

      const store = await context.createStore(before);
      const nodeA = await store.nodes.SiblingA.create({
        email: "dup@example.com",
      });
      const nodeB = await store.nodes.SiblingB.create({
        email: "dup@example.com",
      });

      const error = await createAdapterStoreWithSchema(
        after,
        context.getBackend(),
      ).catch((error_: unknown) => error_);

      expect(error).toBeInstanceOf(MigrationError);
      const details = (error as MigrationError).details;
      if (details.reason !== "ontology-tightening-violated") {
        throw new Error(
          `expected ontology-tightening-violated, got ${details.reason}`,
        );
      }
      expect(details.violations).toEqual([
        {
          family: "nodeUniqueness",
          target: {
            relation: "uniques",
            graphId: id,
            axis: "SiblingA",
            constraintName: "sibling_email_unique",
            key: computeUniqueKey(
              { email: "dup@example.com" },
              ["email"],
              "binary",
            ),
          },
          owners: [
            { concreteKind: "SiblingA", nodeId: nodeA.id },
            { concreteKind: "SiblingB", nodeId: nodeB.id },
          ],
        },
      ]);
      expect(await activeVersion(context, id)).toBe(1);
    });
    // MUTATION CHECK: restoring the proper-subset test in
    // `nodeUniquenessComponentGroups` (a component must strictly GROW)
    // yields no group for this diff, the commit migrates, and the store
    // resolves instead of throwing.

    it("classifies an added inverseOf relation as breaking, blocking auto-migrate", async () => {
      const id = "ontology_tightening_inverse_breaking";
      const likes = defineEdge("likes", { schema: z.object({}) });
      const likedBy = defineEdge("likedBy", { schema: z.object({}) });
      const graphWith = (withInverse: boolean) =>
        defineGraph({
          id,
          nodes: { Person: { type: Person } },
          edges: {
            likes: { type: likes, from: [Person], to: [Person] },
            likedBy: { type: likedBy, from: [Person], to: [Person] },
          },
          ontology: withInverse ? [inverseOf(likes, likedBy)] : [],
        });
      await context.createStore(graphWith(false));
      const v2 = graphWith(true);

      const error = await createAdapterStoreWithSchema(
        v2,
        context.getBackend(),
      ).catch((error_: unknown) => error_);
      expect(error).toBeInstanceOf(MigrationError);
      const details = (error as MigrationError).details;
      if (details.reason !== "breaking-change") {
        throw new Error(`expected breaking-change, got ${details.reason}`);
      }
      expect(await activeVersion(context, id)).toBe(1);

      await migrateSchema(
        context.getBackend(),
        v2,
        await activeVersion(context, id),
      );
      expect(await activeVersion(context, id)).toBe(2);
    });
    // MUTATION CHECK: setting the `inverseOf` row
    // to "warning" makes the first half of this test fail (auto-migrate
    // would succeed instead of throwing `breaking-change`).

    it("still auto-migrates a clean tightening", async () => {
      const id = "ontology_tightening_clean";
      const graphWith = (withSubClass: boolean, withDisjoint: boolean) =>
        defineGraph({
          id,
          nodes: {
            Person: { type: Person },
            Company: { type: Company },
            Organization: { type: Organization },
          },
          edges: {
            worksFor: { type: worksFor, from: [Person], to: [Organization] },
          },
          ontology: [
            ...(withSubClass ? [subClassOf(Company, Organization)] : []),
            ...(withDisjoint ? [disjointWith(Person, Organization)] : []),
          ],
        });

      const store = await context.createStore(graphWith(true, false));
      const person = await store.nodes.Person.create({});
      const organization = await store.nodes.Organization.create({});
      await store.edges.worksFor.create(person, organization, {});

      const [evolvedStore, result] = await createAdapterStoreWithSchema(
        graphWith(true, true),
        context.getBackend(),
      );
      expect(result.status).toBe("migrated");
      expect(await activeVersion(context, id)).toBe(2);
      expect(await evolvedStore.verifyConstraintFences()).toEqual([]);
    });
    // MUTATION CHECK: making the preflight throw
    // unconditionally makes this test fail (status would never reach
    // "migrated").

    it("still auto-migrates removing a disjointWith declaration with existing conflicts", async () => {
      const id = "ontology_tightening_disjoint_removal_safe";
      const graphWith = (withDisjoint: boolean) =>
        defineGraph({
          id,
          nodes: {
            Person: { type: Person },
            Organization: { type: Organization },
            Bystander: { type: Bystander },
            OtherBystander: { type: OtherBystander },
          },
          edges: {},
          ontology: [
            disjointWith(Bystander, OtherBystander),
            ...(withDisjoint ? [disjointWith(Person, Organization)] : []),
          ],
        });

      const store = await context.createStore(graphWith(true));
      const person = await store.nodes.Person.create({}, { id: "conflict" });
      // Seeded through the backend directly: the store's own write path
      // enforces the live `disjointWith` declaration and would refuse this.
      await store.backend.insertNode({
        graphId: id,
        kind: "Organization",
        id: person.id,
        props: {},
      });

      const [, result] = await createAdapterStoreWithSchema(
        graphWith(false),
        context.getBackend(),
      );
      expect(result.status).toBe("migrated");
      expect(await activeVersion(context, id)).toBe(2);
    });
    // MUTATION CHECK: classifying a `disjointWith`
    // removal as "breaking" makes this migration refuse instead of
    // auto-migrating, and the test fails. (Reclassifying it as "warning"
    // alone does not: the `nodeDisjointness` delta is computed from pairs the
    // AFTER registry adds that the BEFORE registry lacks, so a pure removal
    // always folds to an empty probe payload regardless of the severity
    // label, and `ontologyTighteningProbes` drops an empty-payload probe
    // before it ever reaches a preflight.)

    it("lets removeKinds drop an extension kind that participates in disjointWith with live rows on the surviving side", async () => {
      const id = "ontology_tightening_remove_kinds";
      const hostGraph = defineGraph({
        id,
        nodes: { Person: { type: Person } },
        edges: {},
      });
      const store = await context.createStore(hostGraph);
      const evolved = await store.evolve(
        defineGraphExtension({
          nodes: { Widget: { properties: {} } },
          ontology: [
            { metaEdge: "disjointWith", from: "Person", to: "Widget" },
          ],
        }),
      );
      await evolved.nodes.Person.create({});

      const afterRemoval = await evolved.removeKinds(["Widget"]);
      expect(
        afterRemoval.introspect().kinds.map((kind) => kind.name),
      ).not.toContain("Widget");
      expect(await activeVersion(context, id)).toBe(3);
    });
    // A regression guard for "removeKinds is not refused over a relation
    // naming the removed kind"; the next case guards the removed-kind rule
    // through `migrateSchema`, and the mid-chain cases below guard what a
    // removal still owes a SURVIVING kind.

    it("classifies a subClassOf removal alongside its own kind's removal as safe, through migrateSchema", async () => {
      const id = "ontology_tightening_removed_kind_rule";
      const graphWith = (withGadgetAndSubClass: boolean) =>
        defineGraph({
          id,
          nodes: {
            Person: { type: Person },
            Organization: { type: Organization },
            ...(withGadgetAndSubClass ? { Gadget: { type: Gadget } } : {}),
          },
          edges: {
            worksFor: { type: worksFor, from: [Person], to: [Organization] },
          },
          ontology: [
            ...(withGadgetAndSubClass ?
              [subClassOf(Gadget, Organization)]
            : []),
          ],
        });

      const store = await context.createStore(graphWith(true));
      const person = await store.nodes.Person.create({});
      // Relies on the live `subClassOf(Gadget, Organization)` relation:
      // `worksFor` only declares `to: [Organization]`. No `Gadget` NODE is
      // ever created, so dropping the `Gadget` kind destroys no node rows —
      // `migrateSchema`'s own structural drop guard
      // (`assertDroppedKindsEmpty`) has nothing to refuse on that basis,
      // isolating the assertion to the ontology classifier's own
      // removed-kind rule. `ensureSchema`'s auto-migrate branch cannot host
      // this case: removing ANY node kind is unconditionally `breaking`
      // (unrelated to ontology), so it always requires the explicit
      // `migrateSchema()` this case drives directly.
      const edgeRow = await store.backend.insertEdge({
        graphId: id,
        id: "removed-kind-edge",
        kind: "worksFor",
        fromKind: "Person",
        fromId: person.id,
        toKind: "Gadget",
        toId: "phantom-gadget",
        props: {},
      });

      // v2 drops the `Gadget` node kind AND its `subClassOf` relation in the
      // SAME commit. Without the removed-kind rule, this relation removal
      // classifies as `warning` + `edgeEndpointAssignability` like any other
      // `subClassOf` removal, and the probe would find the edge above
      // sitting outside the shrunken `worksFor` allowance. With the rule,
      // the relation is `safe` (it names a kind THIS commit removes), and
      // the only admitted pair lost names that removed kind, so no probe
      // runs at all.
      const version = await migrateSchema(
        context.getBackend(),
        graphWith(false),
        await activeVersion(context, id),
      );
      expect(version).toBe(2);
      expect(await activeVersion(context, id)).toBe(2);
      // The edge that would have been flagged is untouched: the commit
      // never ran a probe over it.
      expect(await store.backend.getEdge(id, edgeRow.id)).toBeDefined();
    });
    // MUTATION CHECK (verified): deleting the removed-kind guard in
    // `classifyRelation` (`src/schema/ontology-change.ts`) makes this
    // classify the `subClassOf` removal as an ordinary `warning` +
    // `edgeEndpointAssignability` change; the probe then finds the edge
    // above outside the shrunken allowance, `migrateSchema` throws
    // `MigrationError` `reason: "ontology-tightening-violated"` instead of
    // returning the new version, and this test fails.

    it("refuses removeKinds of a mid-chain kind that strands a surviving subclass's live edge", async () => {
      const id = "ontology_tightening_mid_chain_removal";
      const store = await context.createStore(midChainHostGraph(id));
      const evolved = await store.evolve(MID_CHAIN_EXTENSION);
      const person = await evolved.nodes.Person.create({});
      const dog = await evolved.getNodeCollectionOrThrow("Dog").create({});
      const mammal = await evolved
        .getNodeCollectionOrThrow("Mammal")
        .create({});
      const dogEdge = await store.backend.insertEdge({
        graphId: id,
        id: "likes-dog",
        kind: "likes",
        fromKind: "Person",
        fromId: person.id,
        toKind: "Dog",
        toId: dog.id,
        props: {},
      });
      await store.backend.insertEdge({
        graphId: id,
        id: "likes-mammal",
        kind: "likes",
        fromKind: "Person",
        fromId: person.id,
        toKind: "Mammal",
        toId: mammal.id,
        props: {},
      });
      expect(await evolved.verifyConstraintFences()).toEqual([]);

      // Dropping Mammal drops both `subClassOf` relations, so `likes(Person →
      // Animal)` stops admitting Dog while the Dog edge survives. Only that
      // edge is reported: the Mammal edge belongs to the removed kind, whose
      // rows the removal itself reclaims.
      const error = await evolved
        .removeKinds(["Mammal"])
        .catch((error_: unknown) => error_);

      expect(error).toBeInstanceOf(MigrationError);
      const details = (error as MigrationError).details;
      if (details.reason !== "ontology-tightening-violated") {
        throw new Error(
          `expected ontology-tightening-violated, got ${details.reason}`,
        );
      }
      expect(details.violations).toEqual([
        {
          family: "edgeEndpointAssignability",
          edgeKind: "likes",
          allowedPairs: [
            ["Person", "Animal"],
            ["Person", "Mammal"],
          ],
          edges: [
            {
              edgeKind: "likes",
              edgeId: dogEdge.id,
              fromKind: "Person",
              fromId: person.id,
              toKind: "Dog",
              toId: dog.id,
            },
          ],
        },
      ]);
      expect(await activeVersion(context, id)).toBe(2);
      expect(await evolved.verifyConstraintFences()).toEqual([]);
    });

    it("lets removeKinds drop a mid-chain kind when only its own rows relied on the chain", async () => {
      const id = "ontology_tightening_mid_chain_removal_clean";
      const store = await context.createStore(midChainHostGraph(id));
      const evolved = await store.evolve(MID_CHAIN_EXTENSION);
      const person = await evolved.nodes.Person.create({});
      const mammal = await evolved
        .getNodeCollectionOrThrow("Mammal")
        .create({});
      await store.backend.insertEdge({
        graphId: id,
        id: "likes-mammal",
        kind: "likes",
        fromKind: "Person",
        fromId: person.id,
        toKind: "Mammal",
        toId: mammal.id,
        props: {},
      });

      const afterRemoval = await evolved.removeKinds(["Mammal"], {
        eager: {},
      });

      expect(await activeVersion(context, id)).toBe(3);
      expect(await afterRemoval.verifyConstraintFences()).toEqual([]);
    });

    it("refuses narrowing an edge kind's declared endpoints out from under a live edge", async () => {
      const id = "ontology_tightening_declared_endpoint_narrowing";
      const store = await context.createStore(
        declaredEndpointGraph(id, "wide"),
      );
      const person = await store.nodes.Person.create({});
      const company = await store.nodes.Company.create({});
      const edge = await store.edges.worksFor.create(person, company, {});

      for (const narrowing of ["list", "bySource"] as const) {
        // A narrowed source-dependent map is `breaking`, so it only ever
        // commits through an explicit `migrateSchema()`; a narrowed list
        // auto-migrates. Both owe the same probe.
        const commit =
          narrowing === "list" ?
            createAdapterStoreWithSchema(
              declaredEndpointGraph(id, narrowing),
              context.getBackend(),
            )
          : migrateSchema(
              context.getBackend(),
              declaredEndpointGraph(id, narrowing),
              1,
            );
        const error = await commit.catch((error_: unknown) => error_);

        expect(error).toBeInstanceOf(MigrationError);
        const details = (error as MigrationError).details;
        if (details.reason !== "ontology-tightening-violated") {
          throw new Error(
            `expected ontology-tightening-violated, got ${details.reason}`,
          );
        }
        expect(details.changes).toEqual([]);
        expect(details.edgeKinds).toEqual(["worksFor"]);
        expect(details.violations).toEqual([
          {
            family: "edgeEndpointAssignability",
            edgeKind: "worksFor",
            allowedPairs: [["Person", "Organization"]],
            edges: [
              {
                edgeKind: "worksFor",
                edgeId: edge.id,
                fromKind: "Person",
                fromId: person.id,
                toKind: "Company",
                toId: company.id,
              },
            ],
          },
        ]);
        expect(await activeVersion(context, id)).toBe(1);
      }
      expect(await store.verifyConstraintFences()).toEqual([]);
    });

    it("refuses narrowing an edge kind's endpoints out from under an edge that is not yet current", async () => {
      const id = "ontology_tightening_endpoint_narrowing_pending_edge";
      const store = await context.createStore(
        declaredEndpointGraph(id, "wide"),
      );
      const person = await store.nodes.Person.create({});
      const company = await store.nodes.Company.create({});
      const pending = await store.edges.worksFor.create(
        person,
        company,
        {},
        { validFrom: "2999-01-01T00:00:00.000Z" },
      );

      const error = await createAdapterStoreWithSchema(
        declaredEndpointGraph(id, "list"),
        context.getBackend(),
      ).catch((error_: unknown) => error_);

      // The edge becomes current once the clock reaches its window, so it
      // must not end up on a pair the narrowed declaration no longer admits.
      expect(error).toBeInstanceOf(MigrationError);
      expect((error as MigrationError).details).toMatchObject({
        reason: "ontology-tightening-violated",
        violations: [
          matchingObject({
            family: "edgeEndpointAssignability",
            edges: [matchingObject({ edgeId: pending.id })],
          }),
        ],
      });
      expect(await activeVersion(context, id)).toBe(1);
    });
    // MUTATION CHECK: reading the endpoint family through the current-window
    // predicate instead of `auditedRowTerm` in
    // `buildMisassignedEdgeEndpointAudit` commits this narrowing.

    it("refuses re-adding an edge kind as acyclic over rows a discarded drop left in a cycle", async () => {
      const id = "ontology_tightening_readded_acyclic";
      const store = await context.createStore(reAddedEdgeGraph(id, "declared"));
      const a = await store.nodes.Gizmo.create({});
      const b = await store.nodes.Gizmo.create({});
      const forward = await store.edges.feeds.create(a, b);
      const backward = await store.edges.feeds.create(b, a);
      await dropKeepingRows(context, id);

      const error = await createAdapterStoreWithSchema(
        reAddedEdgeGraph(id, "acyclic"),
        context.getBackend(),
      ).catch((error_: unknown) => error_);

      expect(error).toBeInstanceOf(MigrationError);
      expect((error as MigrationError).details).toMatchObject({
        reason: "ontology-tightening-violated",
        violations: [
          {
            family: "edgeAcyclicity",
            relation: "feeds",
            edgeIds: [forward.id, backward.id].toSorted(compareStrings),
          },
        ],
      });
      expect(await activeVersion(context, id)).toBe(2);
    });
    // MUTATION CHECK: returning no `acyclicEdgeKinds` from
    // `addedEdgeKindProbes` commits the re-added kind over the cycle.

    it("refuses re-adding an edge kind with narrower endpoints than the rows a discarded drop left", async () => {
      const id = "ontology_tightening_readded_narrowed";
      const store = await context.createStore(reAddedEdgeGraph(id, "declared"));
      const a = await store.nodes.Gizmo.create({});
      const b = await store.nodes.Gizmo.create({});
      const stranded = await store.edges.feeds.create(a, b);
      await dropKeepingRows(context, id);

      const error = await createAdapterStoreWithSchema(
        reAddedEdgeGraph(id, "narrowed"),
        context.getBackend(),
      ).catch((error_: unknown) => error_);

      expect(error).toBeInstanceOf(MigrationError);
      expect((error as MigrationError).details).toMatchObject({
        reason: "ontology-tightening-violated",
        violations: [
          matchingObject({
            family: "edgeEndpointAssignability",
            edgeKind: "feeds",
            allowedPairs: [["Gizmo", "Widget"]],
            edges: [matchingObject({ edgeId: stranded.id })],
          }),
        ],
      });
      expect(await activeVersion(context, id)).toBe(2);
    });
    // MUTATION CHECK: returning no `endpointAllowances` from
    // `addedEdgeKindProbes` commits the re-added kind over the stranded row.

    it("re-adds an edge kind whose declaration admits the rows a discarded drop left", async () => {
      const id = "ontology_tightening_readded_admitted";
      const store = await context.createStore(reAddedEdgeGraph(id, "declared"));
      const a = await store.nodes.Gizmo.create({});
      const b = await store.nodes.Gizmo.create({});
      await store.edges.feeds.create(a, b);
      await dropKeepingRows(context, id);

      const [reAdded] = await createAdapterStoreWithSchema(
        reAddedEdgeGraph(id, "acyclic"),
        context.getBackend(),
      );

      expect(await activeVersion(context, id)).toBe(3);
      expect(await reAdded.verifyConstraintFences()).toEqual([]);
    });

    it("auto-migrates a narrowed endpoint declaration no live edge sits outside", async () => {
      const id = "ontology_tightening_declared_endpoint_narrowing_clean";
      const store = await context.createStore(
        declaredEndpointGraph(id, "wide"),
      );
      const person = await store.nodes.Person.create({});
      const organization = await store.nodes.Organization.create({});
      await store.edges.worksFor.create(person, organization, {});

      const [narrowed] = await createAdapterStoreWithSchema(
        declaredEndpointGraph(id, "list"),
        context.getBackend(),
      );

      expect(await activeVersion(context, id)).toBe(2);
      expect(await narrowed.verifyConstraintFences()).toEqual([]);
    });

    it("refuses rolling back to a version whose narrower endpoints a live edge sits outside", async () => {
      const id = "ontology_tightening_declared_endpoint_rollback";
      await context.createStore(declaredEndpointGraph(id, "list"));
      const [widened] = await createAdapterStoreWithSchema(
        declaredEndpointGraph(id, "wide"),
        context.getBackend(),
      );
      const person = await widened.nodes.Person.create({});
      const company = await widened.nodes.Company.create({});
      await widened.edges.worksFor.create(person, company, {});

      await expect(
        rollbackSchema(context.getBackend(), id, 1),
      ).rejects.toMatchObject({
        details: matchingObject({ reason: "ontology-tightening-violated" }),
      });
      expect(await activeVersion(context, id)).toBe(2);
    });

    it("refuses the same probe-1 tightening through migrateSchema directly", async () => {
      const id = "ontology_tightening_via_migrate_schema";
      const store = await context.createStore(probeGraph(id, false));
      await store.nodes.Person.create({}, { id: "shared" });
      await store.nodes.Company.create({}, { id: "shared" });

      const error = await migrateSchema(
        context.getBackend(),
        probeGraph(id, true),
        await activeVersion(context, id),
      ).catch((error_: unknown) => error_);

      expect(error).toBeInstanceOf(MigrationError);
      const details = (error as MigrationError).details;
      if (details.reason !== "ontology-tightening-violated") {
        throw new Error(
          `expected ontology-tightening-violated, got ${details.reason}`,
        );
      }
      expect(await activeVersion(context, id)).toBe(1);
    });
    // Proves the documented `migrateSchema()` escape hatch is not a path
    // that skips the probe.

    it("refuses with CONSTRAINT_FENCE_AUDIT_UNSUPPORTED when the preflight target cannot run the audit", async () => {
      const id = "ontology_tightening_custom_port_refusal";
      const store = await context.createStore(probeGraph(id, false));
      const shared = await store.nodes.Person.create({}, { id: "shared" });
      await store.nodes.Company.create({}, { id: "shared" });

      const restrictedBackend = withoutFenceAudit(context.getBackend());
      const error = await createAdapterStoreWithSchema(
        probeGraph(id, true),
        restrictedBackend,
      ).catch((error_: unknown) => error_);

      expect(error).toBeInstanceOf(ConfigurationError);
      expect((error as ConfigurationError).details).toMatchObject({
        code: "CONSTRAINT_FENCE_AUDIT_UNSUPPORTED",
      });
      expect(await activeVersion(context, id)).toBe(1);
      // No rows moved: the "shared" id still resolves, unaffected by the
      // refused (and therefore rolled-back) commit.
      expect(await store.nodes.Person.getById(shared.id)).toBeDefined();
    });
    // MUTATION CHECK: skipping the probe when
    // `readConstraintFenceViolations` is absent from the preflight target
    // (instead of refusing) makes the tightening commit and this test fail.

    it("refuses with CONSTRAINT_FENCE_AUDIT_FAMILY_UNSUPPORTED when the audit answers no misassignedEdgeEndpointRows", async () => {
      const id = "ontology_tightening_family_unsupported";
      const graphWith = (withSubClass: boolean) =>
        defineGraph({
          id,
          nodes: {
            Person: { type: Person },
            Company: { type: Company },
            Organization: { type: Organization },
            Bystander: { type: Bystander },
            OtherBystander: { type: OtherBystander },
          },
          edges: {
            worksFor: { type: worksFor, from: [Person], to: [Organization] },
          },
          // `subClassOf(Bystander, OtherBystander)` never changes: removing
          // the only relation naming a meta-edge also removes the meta-edge
          // itself, an unrelated, pre-existing `breaking` change that would
          // otherwise mask this case's family-unsupported refusal behind a
          // plain "breaking-change" one. See the module-level Bystander
          // doc comment.
          ontology: [
            subClassOf(Bystander, OtherBystander),
            ...(withSubClass ? [subClassOf(Company, Organization)] : []),
          ],
        });

      const store = await context.createStore(graphWith(true));
      const person = await store.nodes.Person.create({});
      const company = await store.nodes.Company.create({});
      const edgeRow = await store.backend.insertEdge({
        graphId: id,
        id: "family-unsupported-edge",
        kind: "worksFor",
        fromKind: "Person",
        fromId: person.id,
        toKind: "Company",
        toId: company.id,
        props: {},
      });

      const restrictedBackend = withoutEdgeEndpointFamily(context.getBackend());
      const error = await createAdapterStoreWithSchema(
        graphWith(false),
        restrictedBackend,
      ).catch((error_: unknown) => error_);

      expect(error).toBeInstanceOf(ConfigurationError);
      expect((error as ConfigurationError).details).toMatchObject({
        code: "CONSTRAINT_FENCE_AUDIT_FAMILY_UNSUPPORTED",
      });
      expect(await activeVersion(context, id)).toBe(1);
      // No rows moved: the edge the tightening would have flagged is
      // untouched by the refused (and therefore rolled-back) commit.
      expect(await store.backend.getEdge(id, edgeRow.id)).toBeDefined();
    });
    // MUTATION CHECK: reporting `rest` (which never carries
    // `misassignedEdgeEndpointRows`) as a clean, present result instead of
    // refusing — i.e. defaulting the omitted key to `[]` in
    // `auditConstraintFences` rather than treating `undefined` as "the
    // backend did not answer" — makes the tightening commit and this test
    // fail.

    it("refuses with ONTOLOGY_TIGHTENING_REQUIRES_ATOMIC_BACKEND when the backend cannot commit a preflight atomically", async () => {
      const id = "ontology_tightening_capability_atomic";
      await context.createStore(probeGraph(id, false));

      const restrictedBackend = withoutCommitWithPreflight(
        context.getBackend(),
      );
      const error = await createAdapterStoreWithSchema(
        probeGraph(id, true),
        restrictedBackend,
      ).catch((error_: unknown) => error_);

      expect(error).toBeInstanceOf(ConfigurationError);
      expect((error as ConfigurationError).details).toMatchObject({
        code: "ONTOLOGY_TIGHTENING_REQUIRES_ATOMIC_BACKEND",
      });
      expect(await activeVersion(context, id)).toBe(1);
    });
    // MUTATION CHECK: defaulting `commitNewSchemaVersionWithPreflight`'s
    // `capabilityError` parameter to the ontology error unconditionally
    // (losing the "identity contributed no step of its own" distinction)
    // would not be caught here alone — the next case pins the other side.

    it("still names IDENTITY_REQUIRES_ATOMIC_BACKEND for an identity-only commit facing the same backend limitation", async () => {
      const id = "ontology_tightening_identity_capability";
      const graphWith = (withIdentity: boolean) =>
        defineGraph({
          id,
          nodes: { Person: { type: Person } },
          edges: {},
          ...(withIdentity ?
            { identity: { sameIdAcrossKinds: "ignore" as const } }
          : {}),
        });

      await context.createStore(graphWith(false));

      const restrictedBackend = withoutCommitWithPreflight(
        context.getBackend(),
      );
      const error = await createAdapterStoreWithSchema(
        graphWith(true),
        restrictedBackend,
      ).catch((error_: unknown) => error_);

      expect(error).toBeInstanceOf(ConfigurationError);
      expect((error as ConfigurationError).details).toMatchObject({
        code: "IDENTITY_REQUIRES_ATOMIC_BACKEND",
      });
      expect(await activeVersion(context, id)).toBe(1);
    });
    // MUTATION CHECK: always passing
    // `ONTOLOGY_TIGHTENING_ATOMIC_PREFLIGHT_CAPABILITY_ERROR` (instead of
    // only when identity contributed no preflight step) would misdirect this
    // identity-only commit's refusal and make this case fail.

    it("names EDGE_CARDINALITY_TIGHTENING_REQUIRES_ATOMIC_BACKEND, not the ontology code, for a commit that only newly constrains an edge cardinality", async () => {
      // v1 declares no ontology relation at all and no edge kinds; v2 adds a
      // BRAND-NEW edge kind with a constrained `cardinality` — no
      // disjointness, uniqueness, or endpoint-assignability axiom is touched
      // by either version, so a refusal naming the ontology code would be
      // actively misleading about which axis this commit tightened.
      const id = "edge_cardinality_tightening_capability_atomic";
      const graphWith = (withEdge: boolean) =>
        defineGraph({
          id,
          nodes: {
            Person: { type: Person },
            Organization: { type: Organization },
          },
          edges:
            withEdge ?
              {
                worksFor: {
                  type: worksFor,
                  from: [Person],
                  to: [Organization],
                  cardinality: "one" as const,
                },
              }
            : {},
        });

      await context.createStore(graphWith(false));

      const restrictedBackend = withoutCommitWithPreflight(
        context.getBackend(),
      );
      const error = await createAdapterStoreWithSchema(
        graphWith(true),
        restrictedBackend,
      ).catch((error_: unknown) => error_);

      expect(error).toBeInstanceOf(ConfigurationError);
      expect((error as ConfigurationError).details).toMatchObject({
        code: "EDGE_CARDINALITY_TIGHTENING_REQUIRES_ATOMIC_BACKEND",
      });
      expect(await activeVersion(context, id)).toBe(1);
    });
    // MUTATION CHECK (verified): reverting `prepareSchemaTighteningPreflight`
    // to always report `ONTOLOGY_TIGHTENING_ATOMIC_PREFLIGHT_CAPABILITY_ERROR`
    // makes this case fail with
    // `details.code` reading `"ONTOLOGY_TIGHTENING_REQUIRES_ATOMIC_BACKEND"`.
  });
}
