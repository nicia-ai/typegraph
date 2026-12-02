import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  ConfigurationError,
  createAdapterStoreWithSchema,
  defineGraph,
  defineNode,
  embedding,
  type GraphDef,
  MigrationError,
} from "../../../src";
import { deriveBackend } from "../../../src/backend/derive-backend";
import type {
  AdapterBackend,
  GraphBackend,
  IdentityTableNames,
} from "../../../src/backend/types";
import { resolveGraphVectorSlots } from "../../../src/core";
import {
  type MigrationErrorDetails,
  SchemaContentConflictError,
  TransactionClosedError,
  TransactionDoomedError,
  UnsupportedBackendCapabilityError,
} from "../../../src/errors-entry";
import {
  defineGraphExtension,
  type GraphExtension,
} from "../../../src/graph-extension";
import { mergeGraphExtension } from "../../../src/graph-extension/merge";
import { sql } from "../../../src/query/sql-fragment";
import { asCompiledStatementSql } from "../../../src/query/sql-intent";
import type { EvolutionPlan } from "../../../src/schema";
import type { EvolvedTransactionOptions } from "../../../src/store/evolution";
import type { AdapterStore } from "../../../src/store-entry";
import { requireDefined } from "../../../src/utils/presence";
import type { IntegrationTestContext } from "./test-context";

const Person = defineNode("AdoptedPerson", {
  schema: z.object({ name: z.string() }),
});
const graph = defineGraph({
  id: "shared_adopted_evolution",
  nodes: { AdoptedPerson: { type: Person } },
  edges: {},
});
const otherGraph = defineGraph({
  id: "shared_adopted_evolution_other_graph",
  nodes: { AdoptedPerson: { type: Person } },
  edges: {},
});
const rollbackVectorGraph = defineGraph({
  id: "shared_adopted_vector_rollback",
  nodes: { AdoptedPerson: { type: Person } },
  edges: {},
});
const driftVectorGraph = defineGraph({
  id: "shared_adopted_vector_drift",
  nodes: { AdoptedPerson: { type: Person } },
  edges: {},
});
const extension = defineGraphExtension({
  nodes: {
    AdoptedTag: { properties: { label: { type: "string", optional: true } } },
  },
});
const requiredTag = defineGraphExtension({
  nodes: { AdoptedTag: { properties: { label: { type: "string" } } } },
});
const vectorExtension = defineGraphExtension({
  nodes: {
    AdoptedVector: {
      properties: {
        vector: {
          type: "array",
          items: { type: "number" },
          embedding: { dimensions: 3 },
          optional: true,
        },
      },
    },
  },
});
const widerVectorExtension = defineGraphExtension({
  nodes: {
    AdoptedVector: {
      properties: {
        vector: {
          type: "array",
          items: { type: "number" },
          embedding: { dimensions: 4 },
          optional: true,
        },
      },
    },
  },
});
const IdentityPerson = defineNode("AdoptedIdentityPerson", {
  schema: z.object({ name: z.string() }),
});
const IdentityAuthor = defineNode("AdoptedIdentityAuthor", {
  schema: z.object({ penName: z.string() }),
});
const identityGraph = defineGraph({
  id: "shared_adopted_identity_evolution",
  nodes: {
    AdoptedIdentityPerson: { type: IdentityPerson },
    AdoptedIdentityAuthor: { type: IdentityAuthor },
  },
  edges: {},
  identity: { sameIdAcrossKinds: "fold" },
});
const identityExtension = defineGraphExtension({
  ontology: [
    {
      metaEdge: "disjointWith",
      from: "AdoptedIdentityPerson",
      to: "AdoptedIdentityAuthor",
    },
  ],
});
const UnrelatedVector = defineNode("AdoptedUnrelatedVector", {
  schema: z.object({ vector: embedding(3).optional() }),
});
const unrelatedFeatureGraph = defineGraph({
  id: "shared_adopted_unrelated_features",
  nodes: {
    AdoptedIdentityPerson: { type: IdentityPerson },
    AdoptedIdentityAuthor: { type: IdentityAuthor },
    AdoptedUnrelatedVector: { type: UnrelatedVector },
  },
  edges: {},
  identity: { sameIdAcrossKinds: "fold" },
});
const DisjointLeft = defineNode("AdoptedDisjointLeft", {
  schema: z.object({}),
});
const DisjointRight = defineNode("AdoptedDisjointRight", {
  schema: z.object({}),
});
const disjointTighteningGraph = defineGraph({
  id: "shared_adopted_disjoint_tightening",
  nodes: {
    AdoptedDisjointLeft: { type: DisjointLeft },
    AdoptedDisjointRight: { type: DisjointRight },
  },
  edges: {},
});
const disjointTighteningExtension = defineGraphExtension({
  ontology: [
    {
      metaEdge: "disjointWith",
      from: "AdoptedDisjointLeft",
      to: "AdoptedDisjointRight",
    },
  ],
});
const AcyclicTask = defineNode("AdoptedAcyclicTask", {
  schema: z.object({}),
});
const acyclicTighteningGraph = defineGraph({
  id: "shared_adopted_acyclic_tightening",
  nodes: { AdoptedAcyclicTask: { type: AcyclicTask } },
  edges: {},
});
function acyclicTighteningExtension(acyclic: boolean) {
  return defineGraphExtension({
    edges: {
      adoptedDependsOn: {
        from: ["AdoptedAcyclicTask"],
        to: ["AdoptedAcyclicTask"],
        ...(acyclic ? { acyclic: true } : {}),
      },
    },
  });
}
const standaloneKindExtension = defineGraphExtension({
  nodes: {
    AdoptedStandaloneTag: {
      properties: { label: { type: "string", optional: true } },
    },
  },
});

function ontologyTighteningViolations(
  error: unknown,
): MigrationErrorDetails & { reason: "ontology-tightening-violated" } {
  expect(error).toBeInstanceOf(MigrationError);
  const details = (error as MigrationError).details;
  if (details.reason !== "ontology-tightening-violated") {
    throw new Error(
      `expected ontology-tightening-violated, got ${details.reason}`,
    );
  }
  return details;
}

/**
 * Plans `tightening` against `store`, then asserts the adopted apply refuses
 * with exactly the refusal `store.evolve(tightening)` raises, before the
 * callback runs and without publishing a schema version.
 */
async function assertAdoptedTighteningRefusedLikeEvolve<
  G extends GraphDef,
  TNativeTransaction,
>(
  backend: AdapterBackend<TNativeTransaction>,
  store: AdapterStore<G, TNativeTransaction>,
  tightening: GraphExtension,
): Promise<void> {
  const graphId = store.graphId;
  const baseline = await backend.getActiveSchema(graphId);
  const evolveDetails = ontologyTighteningViolations(
    await store.evolve(tightening).catch((error: unknown) => error),
  );
  const plan = await store.planEvolution(tightening);
  if (plan.status !== "change") throw new Error("Expected tightening plan.");
  expect(
    plan.requirements.filter(
      (requirement) =>
        requirement.kind === "ontology-tightening" ||
        requirement.kind === "edge-tightening",
    ),
  ).toEqual([
    ...(evolveDetails.changes.length > 0 ?
      [{ kind: "ontology-tightening", changes: evolveDetails.changes }]
    : []),
    ...(evolveDetails.edgeKinds.length > 0 ?
      [
        {
          kind: "edge-tightening",
          edgeKinds: evolveDetails.edgeKinds,
          edgeCardinalityAxes: evolveDetails.axes,
        },
      ]
    : []),
  ]);
  if (backend.adoptSchemaWriteTransaction === undefined) {
    await assertUnsupportedAdoption(() =>
      backend.transactionWithNative(async (_target, nativeTx) =>
        store.withEvolvedTransaction(nativeTx, plan, async () => {
          await Promise.resolve();
        }),
      ),
    );
    return;
  }
  let callbackRan = false;
  const adoptedError = await backend
    .transactionWithNative(async (_target, nativeTx) =>
      store.withEvolvedTransaction(nativeTx, plan, async () => {
        callbackRan = true;
        await Promise.resolve();
      }),
    )
    .catch((error: unknown) => error);
  const adoptedDetails = ontologyTighteningViolations(adoptedError);
  expect(adoptedDetails.violations).toEqual(evolveDetails.violations);
  expect(adoptedDetails.changes).toEqual(evolveDetails.changes);
  expect(callbackRan).toBe(false);
  const active = await backend.getActiveSchema(graphId);
  expect(active?.version).toBe(baseline?.version);
}

async function assertUnsupportedAdoption(
  run: () => Promise<unknown>,
): Promise<void> {
  await expect(run()).rejects.toThrow(UnsupportedBackendCapabilityError);
}

function identityTablesForBackend(
  backend: AdapterBackend<unknown>,
): IdentityTableNames {
  const names = requireDefined(backend.tableNames);
  return {
    identityAssertions: requireDefined(names.identityAssertions),
    recordedIdentityAssertions: requireDefined(
      names.recordedIdentityAssertions,
    ),
    identityClosure: requireDefined(names.identityClosure),
    identitySeparation: requireDefined(names.identitySeparation),
    identityTransitions: requireDefined(names.identityTransitions),
    identityTransitionRetention: requireDefined(
      names.identityTransitionRetention,
    ),
  };
}

/**
 * Replaces the stored document of `version` with one stating a different
 * schema, as a concurrent writer committing other content at the same
 * version would, and returns the original document to restore. A
 * conflicting version is a different DOCUMENT: the stored `schema_hash`
 * column is the writer's record, and comparisons hash the document itself.
 */
async function storeConflictingSchemaDocument(
  backend: GraphBackend,
  graphId: string,
  version: number,
): Promise<string> {
  const execute = requireDefined(backend.executeStatement);
  const row = requireDefined(await backend.getSchemaVersion(graphId, version));
  const document = JSON.parse(row.schema_doc) as {
    nodes: Record<string, { description?: string }>;
  };
  for (const node of Object.values(document.nodes)) {
    node.description = "written by a conflicting writer";
  }
  const tableName =
    backend.tableNames?.schemaVersions ?? "typegraph_schema_versions";
  await execute(
    asCompiledStatementSql(sql`
      UPDATE ${sql.raw(tableName)} SET schema_doc = ${JSON.stringify(document)}
      WHERE graph_id = ${graphId} AND version = ${version}
    `),
  );
  return row.schema_doc;
}

async function restoreSchemaDocument(
  backend: GraphBackend,
  graphId: string,
  version: number,
  schemaDocument: string,
): Promise<void> {
  const tableName =
    backend.tableNames?.schemaVersions ?? "typegraph_schema_versions";
  await requireDefined(backend.executeStatement)(
    asCompiledStatementSql(sql`
      UPDATE ${sql.raw(tableName)} SET schema_doc = ${schemaDocument}
      WHERE graph_id = ${graphId} AND version = ${version}
    `),
  );
}

export function registerAdoptedEvolutionIntegrationTests(
  context: IntegrationTestContext,
): void {
  describe("Adopted schema evolution", () => {
    it.each([
      "recorded write",
      "recorded no-op",
      "evolved schema only",
    ] as const)(
      "#930 rejects a caught %s callback failure and rolls back the outer Store transaction",
      async (variant) => {
        const backend = context.getBackend();
        const [store] = await createAdapterStoreWithSchema(graph, backend);
        const [history] = await createAdapterStoreWithSchema(graph, backend, {
          history: true,
        });
        const baseline = await backend.getActiveSchema(graph.id);
        const recordedBefore = await history.recordedNow();
        const plan = await store.planEvolution(extension);
        if (
          variant === "evolved schema only" &&
          backend.adoptSchemaWriteTransaction === undefined
        ) {
          await backend.transactionWithNative(async (_target, native) => {
            await assertUnsupportedAdoption(() =>
              store.withEvolvedTransaction(native, plan, () =>
                Promise.reject(new Error("callback must not be invoked")),
              ),
            );
            await store.withTransaction(native).nodes.AdoptedPerson.count();
          });
          return;
        }
        const failure = new Error("application callback rejected");
        let adoptionFailure: unknown;
        let followUp: unknown;
        const outcome = await store
          .transaction(async (outer) => {
            if (outer.sqlAvailability !== "available") {
              throw new Error("Expected an exposed native transaction.");
            }
            const native = outer.sql;
            const adoption =
              variant === "evolved schema only" ?
                store.withEvolvedTransaction(native, plan, () =>
                  Promise.reject(failure),
                )
              : history.withRecordedTransaction(native, async (tx) => {
                  if (variant === "recorded write") {
                    await tx.nodes.AdoptedPerson.create({ name: "unrecorded" });
                  }
                  throw failure;
                });
            adoptionFailure = await adoption.catch((error: unknown) => error);
            // Catch further refusals too so the outer commit gate must reject.
            followUp = await outer.nodes.AdoptedPerson.count().catch(
              (error: unknown) => error,
            );
            return "caught";
          })
          .catch((error: unknown) => error);
        expect(adoptionFailure).toBe(failure);
        expect(followUp).toBeInstanceOf(TransactionDoomedError);
        expect(followUp).toMatchObject({ cause: failure });
        expect(outcome).toBeInstanceOf(TransactionDoomedError);
        expect(outcome).toMatchObject({ cause: failure });
        expect(await backend.getActiveSchema(graph.id)).toEqual(baseline);
        expect(await store.nodes.AdoptedPerson.count()).toBe(0);
        expect(await history.recordedNow()).toEqual(recordedBefore);
      },
    );

    it("#930 keeps a pre-callback refusal and a handled callback error recoverable", async () => {
      const backend = context.getBackend();
      const [store] = await createAdapterStoreWithSchema(graph, backend);
      const [history] = await createAdapterStoreWithSchema(graph, backend, {
        history: true,
      });
      const plan = await store.planEvolution(extension);

      await store.transaction(async (outer) => {
        if (outer.sqlAvailability !== "available") {
          throw new Error("Expected an exposed native transaction.");
        }
        const native = outer.sql;
        let invoked = false;
        await expect(
          store.withEvolvedTransaction(
            native,
            plan,
            () => {
              invoked = true;
              return Promise.resolve();
            },
            { waitBudgetMs: 0 },
          ),
        ).rejects.toMatchObject({
          details: { code: "INVALID_SCHEMA_FENCE_BUDGET" },
        });
        expect(invoked).toBe(false);
        await history.withRecordedTransaction(native, async (tx) => {
          const failure = new Error("handled inside the callback");
          await expect(Promise.reject(failure)).rejects.toBe(failure);
          await tx.nodes.AdoptedPerson.create({ name: "recorded" });
        });
      });
      expect(await store.nodes.AdoptedPerson.count()).toBe(1);
      expect(await history.recordedNow()).toBeDefined();
    });

    it("dooms the caller's transaction when the schema commit fails after writing", async () => {
      const backend = context.getBackend();
      const originalAdopt = backend.adoptSchemaWriteTransaction;
      if (originalAdopt === undefined) return;
      const failure = new Error("schema commit failed after its write");
      const failingCommitBackend = deriveBackend(backend, {
        adoptSchemaWriteTransaction: async (nativeTx, graphId, options) => {
          const adopted = await originalAdopt(nativeTx, graphId, options);
          const commitSchemaVersion = adopted.backend.commitSchemaVersion;
          return {
            ...adopted,
            backend: deriveBackend(adopted.backend, {
              commitSchemaVersion: async (params) => {
                await commitSchemaVersion(params);
                throw failure;
              },
            }),
          };
        },
      });
      const [store] = await createAdapterStoreWithSchema(
        graph,
        failingCommitBackend,
      );
      const baseline = await backend.getActiveSchema(graph.id);
      const plan = await store.planEvolution(extension);
      let adoptionFailure: unknown;
      let followUp: unknown;
      const outcome = await store
        .transaction(async (outer) => {
          if (outer.sqlAvailability !== "available") {
            throw new Error("Expected an exposed native transaction.");
          }
          adoptionFailure = await store
            .withEvolvedTransaction(outer.sql, plan, () =>
              Promise.reject(new Error("callback must not be invoked")),
            )
            .catch((error: unknown) => error);
          followUp = await outer.nodes.AdoptedPerson.count().catch(
            (error: unknown) => error,
          );
          return "caught";
        })
        .catch((error: unknown) => error);
      // REVERT CHECK: with the preflight's failure path calling `exitCall`
      // instead of settling the schema-write operation, the caught failure
      // leaves the transaction to commit the schema version it wrote.
      expect(adoptionFailure).toBe(failure);
      expect(followUp).toBeInstanceOf(TransactionDoomedError);
      expect(outcome).toBeInstanceOf(TransactionDoomedError);
      expect(await backend.getActiveSchema(graph.id)).toEqual(baseline);
    });

    it("applies a cached Store's plan through a compatible rebound Store", async () => {
      const backend = context.getBackend();
      const [cachedStore] = await createAdapterStoreWithSchema(graph, backend);
      await cachedStore.planEvolution(extension);
      const plan = await cachedStore.planEvolution(extension, {
        source: "cached",
      });
      if (plan.status !== "change") throw new Error("Expected change plan.");
      const writerStore = cachedStore.withBackend(deriveBackend(backend, {}));
      if (backend.adoptSchemaWriteTransaction === undefined) {
        await assertUnsupportedAdoption(() =>
          backend.transactionWithNative(async (_target, nativeTx) =>
            writerStore.withEvolvedTransaction(nativeTx, plan, async () => {
              await Promise.resolve();
            }),
          ),
        );
        return;
      }
      const outcome = await backend.transactionWithNative(
        async (_target, nativeTx) =>
          writerStore.withEvolvedTransaction(nativeTx, plan, async (tx) => {
            await tx.nodes.AdoptedPerson.create({ name: "portable plan" });
          }),
      );
      expect(outcome.receipt.schema).toEqual(plan.result);
      const active = await backend.getActiveSchema(graph.id);
      expect(active?.version).toBe(plan.result.version);
    });

    it("refuses to adopt a native transaction handle whose transaction has ended", async () => {
      const backend = context.getBackend();
      const [store] = await createAdapterStoreWithSchema(graph, backend);
      const adopt = backend.adoptSchemaWriteTransaction;
      if (adopt === undefined) {
        const plan = await store.planEvolution(extension);
        await assertUnsupportedAdoption(() =>
          backend.transactionWithNative(async (_target, nativeTx) =>
            store.withEvolvedTransaction(nativeTx, plan, async () => {
              await Promise.resolve();
            }),
          ),
        );
        return;
      }
      const endedTransaction = await backend.transactionWithNative(
        (_target, nativeTx) => Promise.resolve(nativeTx),
      );

      await expect(
        adopt(endedTransaction, graph.id, { waitBudgetMs: 1000 }),
      ).rejects.toBeInstanceOf(
        backend.dialect === "postgres" ?
          TransactionClosedError
        : ConfigurationError,
      );

      const person = await store.nodes.AdoptedPerson.create({
        name: "after the refused adoption",
      });
      await expect(
        store.nodes.AdoptedPerson.getById(person.id),
      ).resolves.toMatchObject({ name: "after the refused adoption" });
    });

    it("refuses copied plans and plans for another graph before the callback", async () => {
      const backend = context.getBackend();
      const [store] = await createAdapterStoreWithSchema(graph, backend);
      const [otherStore] = await createAdapterStoreWithSchema(
        otherGraph,
        backend,
      );
      const plan = await store.planEvolution(extension);
      const copiedPlan: EvolutionPlan = { ...plan };
      for (const [target, candidate] of [
        [store, copiedPlan],
        [otherStore, plan],
      ] as const) {
        await expect(
          backend.transactionWithNative(async (_target, nativeTx) =>
            target.withEvolvedTransaction(nativeTx, candidate, async () => {
              await Promise.resolve();
              throw new Error("Callback must not run.");
            }),
          ),
        ).rejects.toMatchObject({
          details: { code: "EVOLUTION_PLAN_OWNER_MISMATCH" },
        });
      }
      const active = await backend.getActiveSchema(graph.id);
      const otherActive = await backend.getActiveSchema(otherGraph.id);
      expect(active?.version).toBe(1);
      expect(otherActive?.version).toBe(1);
    });

    it("refuses unknown evolved transaction options before the callback", async () => {
      const backend = context.getBackend();
      const [store] = await createAdapterStoreWithSchema(graph, backend);
      const plan = await store.planEvolution(extension);
      const options = { waitBudgetMs: 5000, future: true };
      await expect(
        backend.transactionWithNative(async (_target, nativeTx) =>
          store.withEvolvedTransaction(
            nativeTx,
            plan,
            async () => {
              await Promise.resolve();
              throw new Error("Callback must not run.");
            },
            options,
          ),
        ),
      ).rejects.toMatchObject({
        details: { code: "EVOLUTION_OPTIONS_UNSUPPORTED" },
      });
      const active = await backend.getActiveSchema(graph.id);
      expect(active?.version).toBe(1);
    });

    it("commits schema, graph writes, and an exact receipt in one native transaction", async () => {
      const backend = context.getBackend();
      const [store] = await createAdapterStoreWithSchema(graph, backend, {
        history: true,
        revisionTracking: true,
      });
      const plan = await store.planEvolution(extension);
      expect(plan.status).toBe("change");
      if (plan.status !== "change") return;
      if (backend.adoptSchemaWriteTransaction === undefined) {
        await assertUnsupportedAdoption(() =>
          backend.transactionWithNative(async (_target, nativeTx) =>
            store.withEvolvedTransaction(nativeTx, plan, async () => {
              await Promise.resolve();
              return "unreached";
            }),
          ),
        );
        return;
      }
      const outcome = await backend.transactionWithNative(
        async (_target, nativeTx) =>
          store.withEvolvedTransaction(nativeTx, plan, async (tx) => {
            tx.requestRecordedRevision();
            await tx.nodes.AdoptedPerson.create({ name: "Ada" });
            return "applied";
          }),
      );
      expect(outcome.result).toBe("applied");
      expect(outcome.receipt.schema).toEqual({
        version: plan.result.version,
        hash: plan.result.hash,
      });
      expect(outcome.receipt.writes.nodes).toEqual({ AdoptedPerson: 1 });
      expect(outcome.receipt.recorded).toBeDefined();
      const active = await backend.getActiveSchema(graph.id);
      expect(active?.version).toBe(plan.result.version);
      expect(active?.schema_hash).toBe(plan.result.hash);
      expect(store.getNodeCollection("AdoptedTag")).toBeUndefined();
      const refreshed = await store.refreshSchema({
        minVersion: plan.result.version,
      });
      expect(refreshed.getNodeCollection("AdoptedTag")).toBeDefined();
    });

    it("allocates a recorded checkpoint for a schema-only evolution", async () => {
      const backend = context.getBackend();
      const [store] = await createAdapterStoreWithSchema(graph, backend, {
        history: true,
        revisionTracking: true,
      });
      const plan = await store.planEvolution(extension);
      if (plan.status !== "change") throw new Error("Expected change plan.");
      if (backend.adoptSchemaWriteTransaction === undefined) {
        await assertUnsupportedAdoption(() =>
          backend.transactionWithNative(async (_target, nativeTx) =>
            store.withEvolvedTransaction(nativeTx, plan, async () => {
              await Promise.resolve();
            }),
          ),
        );
        return;
      }
      const outcome = await backend.transactionWithNative(
        async (_target, nativeTx) =>
          store.withEvolvedTransaction(nativeTx, plan, async (tx) => {
            tx.requestRecordedRevision();
            await Promise.resolve();
          }),
      );
      expect(outcome.receipt.writes.total).toBe(0);
      expect(outcome.receipt.recorded).toBeDefined();
      expect(outcome.receipt.schema).toEqual({
        version: plan.result.version,
        hash: plan.result.hash,
      });
    });

    it("rolls back caller application SQL with schema and graph writes", async () => {
      const backend = context.getBackend();
      if (
        backend.executeDdl === undefined ||
        backend.executeRaw === undefined ||
        backend.compileSql === undefined
      )
        return;
      const [store] = await createAdapterStoreWithSchema(graph, backend);
      const plan = await store.planEvolution(extension);
      if (backend.adoptSchemaWriteTransaction === undefined) {
        await assertUnsupportedAdoption(() =>
          backend.transactionWithNative(async (_target, nativeTx) =>
            store.withEvolvedTransaction(nativeTx, plan, async () => {
              await Promise.resolve();
            }),
          ),
        );
        return;
      }
      const tableName = "shared_evolution_app_events";
      await backend.executeDdl(
        `CREATE TABLE IF NOT EXISTS ${tableName} (graph_id TEXT, label TEXT)`,
      );
      const before = await backend.getActiveSchema(graph.id);
      await expect(
        backend.transactionWithNative(async (target, nativeTx) => {
          await store.withEvolvedTransaction(nativeTx, plan, async (tx) => {
            await tx.nodes.AdoptedPerson.create({ name: "atomic" });
          });
          if (target.executeStatement === undefined)
            throw new Error("Native target lacks application SQL execution.");
          await target.executeStatement(
            asCompiledStatementSql(sql`
              INSERT INTO ${sql.raw(tableName)} (graph_id, label)
              VALUES (${graph.id}, ${"rolled back"})
            `),
          );
          throw new Error("application rollback");
        }),
      ).rejects.toThrow("application rollback");
      const query = backend.compileSql(sql`
        SELECT graph_id, label FROM ${sql.raw(tableName)} WHERE graph_id = ${graph.id}
      `);
      const events = await backend.executeRaw<{
        graph_id: string;
        label: string;
      }>(query.sql, query.params);
      expect(events).toEqual([]);
      expect(await store.nodes.AdoptedPerson.find()).toEqual([]);
      const after = await backend.getActiveSchema(graph.id);
      expect(after?.version).toBe(before?.version);
    });

    it("rolls back schema and callback writes when the outer unit fails", async () => {
      const backend = context.getBackend();
      const [store] = await createAdapterStoreWithSchema(graph, backend);
      const plan = await store.planEvolution(extension);
      if (backend.adoptSchemaWriteTransaction === undefined) {
        await assertUnsupportedAdoption(() =>
          backend.transactionWithNative(async (_target, nativeTx) =>
            store.withEvolvedTransaction(nativeTx, plan, async () => {
              await Promise.resolve();
            }),
          ),
        );
        return;
      }
      const before = await backend.getActiveSchema(graph.id);
      await expect(
        backend.transactionWithNative(async (_target, nativeTx) => {
          await store.withEvolvedTransaction(nativeTx, plan, async (tx) => {
            await tx.nodes.AdoptedPerson.create({ name: "Rolled back" });
          });
          throw new Error("outer application failure");
        }),
      ).rejects.toThrow("outer application failure");
      const after = await backend.getActiveSchema(graph.id);
      expect(after?.version).toBe(before?.version);
      expect(await store.nodes.AdoptedPerson.find()).toEqual([]);
    });

    it("rolls back schema and graph writes when the evolved callback fails", async () => {
      const backend = context.getBackend();
      const [store] = await createAdapterStoreWithSchema(graph, backend, {
        history: true,
        revisionTracking: true,
      });
      const plan = await store.planEvolution(extension);
      if (plan.status !== "change") throw new Error("Expected change plan.");
      if (backend.adoptSchemaWriteTransaction === undefined) {
        await assertUnsupportedAdoption(() =>
          backend.transactionWithNative(async (_target, nativeTx) =>
            store.withEvolvedTransaction(nativeTx, plan, async () => {
              await Promise.resolve();
            }),
          ),
        );
        return;
      }
      const before = await backend.getActiveSchema(graph.id);
      await expect(
        backend.transactionWithNative(async (_target, nativeTx) =>
          store.withEvolvedTransaction(nativeTx, plan, async (tx) => {
            tx.requestRecordedRevision();
            await tx.nodes.AdoptedPerson.create({ name: "callback failure" });
            throw new Error("evolved callback failed");
          }),
        ),
      ).rejects.toThrow("evolved callback failed");
      expect(await backend.getActiveSchema(graph.id)).toEqual(before);
      expect(await store.nodes.AdoptedPerson.find()).toEqual([]);
    });

    it("rolls back schema and live rows when recorded capture fails", async () => {
      const backend = context.getBackend();
      const originalAdopt = backend.adoptSchemaWriteTransaction;
      if (originalAdopt === undefined) return;
      const recordedNodesTable =
        backend.tableNames?.recordedNodes ?? "typegraph_recorded_nodes";
      const capture = { callbackWriteCompleted: false, insertObserved: false };
      const captureFailureBackend = deriveBackend(backend, {
        adoptSchemaWriteTransaction: async (nativeTx, graphId, options) => {
          const adopted = await originalAdopt(nativeTx, graphId, options);
          const executeStatement = adopted.backend.executeStatement;
          return {
            ...adopted,
            backend: deriveBackend(adopted.backend, {
              executeStatement: async (statement) => {
                const text = statement.chunks
                  .filter((chunk) => chunk.kind === "text")
                  .map((chunk) => chunk.value)
                  .join(" ");
                const recordedTable = statement.chunks.some(
                  (chunk) =>
                    chunk.kind === "identifier" &&
                    chunk.value === recordedNodesTable,
                );
                if (text.includes("INSERT INTO") && recordedTable) {
                  capture.insertObserved = true;
                  throw new Error("forced recorded capture failure");
                }
                return executeStatement(statement);
              },
            }),
          };
        },
      });
      const [store] = await createAdapterStoreWithSchema(
        graph,
        captureFailureBackend,
        { history: true, revisionTracking: true },
      );
      const plan = await store.planEvolution(extension);
      if (plan.status !== "change") throw new Error("Expected change plan.");
      const before = await backend.getActiveSchema(graph.id);
      await expect(
        backend.transactionWithNative(async (_target, nativeTx) =>
          store.withEvolvedTransaction(nativeTx, plan, async (tx) => {
            await tx.nodes.AdoptedPerson.create({ name: "capture failure" });
            capture.callbackWriteCompleted = true;
          }),
        ),
      ).rejects.toThrow("forced recorded capture failure");
      expect(capture).toEqual({
        callbackWriteCompleted: true,
        insertObserved: true,
      });
      expect(await backend.getActiveSchema(graph.id)).toEqual(before);
      expect(await store.nodes.AdoptedPerson.find()).toEqual([]);
    });

    it("refuses forged and stale plans before callback writes", async () => {
      const backend = context.getBackend();
      const [store] = await createAdapterStoreWithSchema(graph, backend);
      const plan = await store.planEvolution(extension);
      if (backend.adoptSchemaWriteTransaction === undefined) {
        await assertUnsupportedAdoption(() =>
          backend.transactionWithNative(async (_target, nativeTx) =>
            store.withEvolvedTransaction(nativeTx, plan, async () => {
              await Promise.resolve();
            }),
          ),
        );
        return;
      }
      const forged: EvolutionPlan = { ...plan };
      await expect(
        backend.transactionWithNative(async (_target, nativeTx) =>
          store.withEvolvedTransaction(nativeTx, forged, async (tx) => {
            await tx.nodes.AdoptedPerson.create({ name: "Forged" });
          }),
        ),
      ).rejects.toThrow();
      expect(await store.nodes.AdoptedPerson.find()).toEqual([]);

      await store.evolve(extension);
      await expect(
        backend.transactionWithNative(async (_target, nativeTx) =>
          store.withEvolvedTransaction(nativeTx, plan, async (tx) => {
            await tx.nodes.AdoptedPerson.create({ name: "Stale" });
          }),
        ),
      ).rejects.toThrow();
      expect(await store.nodes.AdoptedPerson.find()).toEqual([]);
    });

    it("refuses unsupported options before callback execution", async () => {
      const backend = context.getBackend();
      const [store] = await createAdapterStoreWithSchema(graph, backend);
      const plan = await store.planEvolution(extension);
      const runtimeOptions = {
        waitBudgetMs: 5000,
        ref: { current: store },
      } as unknown as EvolvedTransactionOptions;
      await expect(
        backend.transactionWithNative(async (_target, nativeTx) =>
          store.withEvolvedTransaction(
            nativeTx,
            plan,
            async (tx) => {
              await tx.nodes.AdoptedPerson.create({
                name: "unsupported option",
              });
            },
            runtimeOptions,
          ),
        ),
      ).rejects.toThrow(ConfigurationError);
      expect(await store.nodes.AdoptedPerson.find()).toEqual([]);
    });

    it("rejects a same-version schema hash conflict under the fence", async () => {
      const backend = context.getBackend();
      if (backend.executeStatement === undefined) return;
      const [store] = await createAdapterStoreWithSchema(graph, backend);
      const plan = await store.planEvolution(extension);
      if (backend.adoptSchemaWriteTransaction === undefined) {
        await assertUnsupportedAdoption(() =>
          backend.transactionWithNative(async (_target, nativeTx) =>
            store.withEvolvedTransaction(nativeTx, plan, async () => {
              await Promise.resolve();
            }),
          ),
        );
        return;
      }
      const originalDocument = await storeConflictingSchemaDocument(
        backend,
        graph.id,
        plan.baseline.version,
      );
      try {
        await expect(
          backend.transactionWithNative(async (_target, nativeTx) =>
            store.withEvolvedTransaction(nativeTx, plan, async (tx) => {
              await tx.nodes.AdoptedPerson.create({ name: "wrong hash" });
            }),
          ),
        ).rejects.toThrow(SchemaContentConflictError);
        expect(await store.nodes.AdoptedPerson.find()).toEqual([]);
      } finally {
        await restoreSchemaDocument(
          backend,
          graph.id,
          plan.baseline.version,
          originalDocument,
        );
      }
    });

    it("refuses a no-op plan when the fenced version has a different hash", async () => {
      const backend = context.getBackend();
      if (backend.executeStatement === undefined) return;
      const [store] = await createAdapterStoreWithSchema(graph, backend);
      await store.evolve(extension);
      const plan = await store.planEvolution(extension);
      if (plan.status !== "noop") throw new Error("Expected no-op plan.");
      const originalDocument = await storeConflictingSchemaDocument(
        backend,
        graph.id,
        plan.baseline.version,
      );
      try {
        await expect(
          backend.transactionWithNative(async (_target, nativeTx) =>
            store.withEvolvedTransaction(nativeTx, plan, async (tx) => {
              await tx.nodes.AdoptedPerson.create({ name: "wrong no-op hash" });
            }),
          ),
        ).rejects.toThrow(SchemaContentConflictError);
        expect(await store.nodes.AdoptedPerson.find()).toEqual([]);
      } finally {
        await restoreSchemaDocument(
          backend,
          graph.id,
          plan.baseline.version,
          originalDocument,
        );
      }
    });

    it("dispatches a satisfied no-op through ordinary adopted capture", async () => {
      const backend = context.getBackend();
      const [store] = await createAdapterStoreWithSchema(graph, backend);
      const evolved = await store.evolve(extension);
      const plan = await evolved.planEvolution(extension);
      expect(plan.status).toBe("noop");
      const version = requireDefined(
        await backend.getActiveSchema(graph.id),
      ).version;
      await expect(
        backend.transactionWithNative(async (_target, nativeTx) =>
          evolved.withEvolvedTransaction(
            nativeTx,
            plan,
            async (tx) => {
              await tx.nodes.AdoptedPerson.create({ name: "budget ignored" });
            },
            { waitBudgetMs: 10 },
          ),
        ),
      ).rejects.toMatchObject({
        code: "CONFIGURATION_ERROR",
        details: { code: "EVOLUTION_NOOP_FENCE_BUDGET_UNSUPPORTED" },
      });
      expect(await evolved.nodes.AdoptedPerson.find()).toEqual([]);
      const outcome = await backend.transactionWithNative(
        async (_target, nativeTx) =>
          evolved.withEvolvedTransaction(nativeTx, plan, async (tx) => {
            await tx.nodes.AdoptedPerson.create({ name: "No-op" });
          }),
      );
      expect(outcome.receipt.schema.version).toBe(version);
      expect(
        requireDefined(await backend.getActiveSchema(graph.id)).version,
      ).toBe(version);
    });

    it("expires escaped callback reads after success and failure", async () => {
      const backend = context.getBackend();
      const [store] = await createAdapterStoreWithSchema(graph, backend);
      const plan = await store.planEvolution(extension);
      if (backend.adoptSchemaWriteTransaction === undefined) {
        await assertUnsupportedAdoption(() =>
          backend.transactionWithNative(async (_target, nativeTx) =>
            store.withEvolvedTransaction(nativeTx, plan, async () => {
              await Promise.resolve();
            }),
          ),
        );
        return;
      }
      let escapedRead: (() => Promise<unknown>) | undefined;
      let escapedPrepared: (() => Promise<unknown>) | undefined;
      let escapedBatch: (() => Promise<unknown>) | undefined;
      await backend.transactionWithNative(async (_target, nativeTx) => {
        await store.withEvolvedTransaction(nativeTx, plan, async (tx) => {
          escapedRead = () => tx.nodes.AdoptedPerson.find();
          const prepared = tx
            .query()
            .from("AdoptedPerson", "person")
            .select((select) => select.person.name)
            .prepare();
          escapedPrepared = () => prepared.execute();
          escapedBatch = () =>
            tx.batchOnce(
              () =>
                [
                  tx
                    .query()
                    .from("AdoptedPerson", "person")
                    .select((select) => select.person.name),
                ] as const,
            );
          await Promise.resolve();
        });
        // The caller's SQL transaction is still open; the callback scope is sealed.
        await expect(
          Promise.resolve().then(() => requireDefined(escapedRead)()),
        ).rejects.toThrow(TransactionClosedError);
        await expect(
          Promise.resolve().then(() => requireDefined(escapedPrepared)()),
        ).rejects.toThrow(TransactionClosedError);
        await expect(
          Promise.resolve().then(() => requireDefined(escapedBatch)()),
        ).rejects.toThrow(TransactionClosedError);
      });

      const caughtUp = await store.refreshSchema({ minVersion: 2 });
      const noOp = await caughtUp.planEvolution(extension);
      await expect(
        backend.transactionWithNative(async (_target, nativeTx) => {
          await caughtUp.withEvolvedTransaction(nativeTx, noOp, async (tx) => {
            escapedRead = () => tx.nodes.AdoptedPerson.find();
            await Promise.resolve();
            throw new Error("callback failed");
          });
        }),
      ).rejects.toThrow("callback failed");
      await expect(
        Promise.resolve().then(() => requireDefined(escapedRead)()),
      ).rejects.toThrow(TransactionClosedError);
    });

    it("rechecks required-empty tightening against current rows", async () => {
      const backend = context.getBackend();
      const [store] = await createAdapterStoreWithSchema(graph, backend);
      const evolved = await store.evolve(extension);
      await evolved
        .getNodeCollectionOrThrow("AdoptedTag")
        .create({ label: "present" });
      const plan = await evolved.planEvolution(requiredTag);
      if (plan.status !== "change")
        throw new Error("Expected tightening plan.");
      if (backend.adoptSchemaWriteTransaction === undefined) {
        await assertUnsupportedAdoption(() =>
          backend.transactionWithNative(async (_target, nativeTx) =>
            evolved.withEvolvedTransaction(nativeTx, plan, async () => {
              await Promise.resolve();
            }),
          ),
        );
        return;
      }
      expect(
        plan.requirements.filter(
          (requirement) => requirement.kind === "require-empty",
        ),
      ).toEqual([
        { kind: "require-empty", entity: "node", kindName: "AdoptedTag" },
      ]);
      await expect(
        backend.transactionWithNative(async (_target, nativeTx) =>
          evolved.withEvolvedTransaction(nativeTx, plan, async () => {
            await Promise.resolve();
            return "unreached";
          }),
        ),
      ).rejects.toThrow();
      const active = await backend.getActiveSchema(graph.id);
      expect(active?.version).toBe(plan.baseline.version);
    });

    it("refuses a disjointWith tightening existing rows violate, exactly as evolve() does", async () => {
      const backend = context.getBackend();
      const [store] = await createAdapterStoreWithSchema(
        disjointTighteningGraph,
        backend,
      );
      await store.nodes.AdoptedDisjointLeft.create({}, { id: "shared" });
      await store.nodes.AdoptedDisjointRight.create({}, { id: "shared" });

      await assertAdoptedTighteningRefusedLikeEvolve(
        backend,
        store,
        disjointTighteningExtension,
      );
    });

    it("refuses an acyclic: true tightening over an existing cycle, exactly as evolve() does", async () => {
      const backend = context.getBackend();
      const [store] = await createAdapterStoreWithSchema(
        acyclicTighteningGraph,
        backend,
      );
      const evolved = await store.evolve(acyclicTighteningExtension(false));
      const tasks = evolved.getNodeCollectionOrThrow("AdoptedAcyclicTask");
      const first = await tasks.create({});
      const second = await tasks.create({});
      const dependsOn = evolved.getEdgeCollectionOrThrow("adoptedDependsOn");
      await dependsOn.create(first, second, {});
      await dependsOn.create(second, first, {});

      await assertAdoptedTighteningRefusedLikeEvolve(
        backend,
        evolved,
        acyclicTighteningExtension(true),
      );
    });

    it("accepts required-empty tightening when the kind has no rows", async () => {
      const backend = context.getBackend();
      const [store] = await createAdapterStoreWithSchema(graph, backend);
      const evolved = await store.evolve(extension);
      const plan = await evolved.planEvolution(requiredTag);
      if (plan.status !== "change")
        throw new Error("Expected tightening plan.");
      if (backend.adoptSchemaWriteTransaction === undefined) {
        await assertUnsupportedAdoption(() =>
          backend.transactionWithNative(async (_target, nativeTx) =>
            evolved.withEvolvedTransaction(nativeTx, plan, async () => {
              await Promise.resolve();
            }),
          ),
        );
        return;
      }
      const outcome = await backend.transactionWithNative(
        async (_target, nativeTx) =>
          evolved.withEvolvedTransaction(nativeTx, plan, async (tx) => {
            await tx.nodes.AdoptedPerson.create({ name: "after tightening" });
          }),
      );
      expect(outcome.receipt.schema.version).toBe(plan.result.version);
      const active = await backend.getActiveSchema(graph.id);
      expect(active?.version).toBe(plan.result.version);
    });

    it("refuses vector provisioning before adopting the native transaction", async () => {
      const backend = context.getBackend();
      const originalAdopt = backend.adoptSchemaWriteTransaction;
      let adoptCalls = 0;
      const guarded = deriveBackend(
        backend,
        originalAdopt === undefined ?
          {}
        : {
            adoptSchemaWriteTransaction: async (nativeTx, graphId, options) => {
              adoptCalls += 1;
              return originalAdopt(nativeTx, graphId, options);
            },
          },
      );
      const [store] = await createAdapterStoreWithSchema(graph, guarded);
      const plan = await store.planEvolution(vectorExtension);
      if (plan.status !== "change") return;
      expect(
        plan.requirements.filter(
          (requirement) => requirement.kind === "vector-slot",
        ),
      ).toEqual([
        { kind: "vector-slot", nodeKind: "AdoptedVector", fieldPath: "vector" },
      ]);
      await expect(
        backend.transactionWithNative(async (_target, nativeTx) =>
          store.withEvolvedTransaction(nativeTx, plan, async () => {
            await Promise.resolve();
            return "unreached";
          }),
        ),
      ).rejects.toThrow(UnsupportedBackendCapabilityError);
      expect(adoptCalls).toBe(0);
    });

    it("evolves a metadata-only kind without provisioning unrelated identity or vector storage", async () => {
      const backend = context.getBackend();
      const [store] = await createAdapterStoreWithSchema(
        unrelatedFeatureGraph,
        backend,
      );
      const first = await store.nodes.AdoptedIdentityPerson.create({
        name: "unrelated first",
      });
      const second = await store.nodes.AdoptedIdentityPerson.create({
        name: "unrelated second",
      });
      await store.identity.assertSame(first, second);
      const plan = await store.planEvolution(standaloneKindExtension);
      if (plan.status !== "change")
        throw new Error("Expected standalone kind change plan.");
      expect(
        plan.requirements.filter(
          (requirement) => requirement.kind === "vector-slot",
        ),
      ).toEqual([]);
      expect(
        plan.requirements.filter(
          (requirement) => requirement.kind === "identity",
        ),
      ).toEqual([]);
      if (backend.adoptSchemaWriteTransaction === undefined) {
        await assertUnsupportedAdoption(() =>
          backend.transactionWithNative(async (_target, nativeTx) =>
            store.withEvolvedTransaction(nativeTx, plan, async () => {
              await Promise.resolve();
            }),
          ),
        );
        return;
      }
      const outcome = await backend.transactionWithNative(
        async (_target, nativeTx) =>
          store.withEvolvedTransaction(nativeTx, plan, async (tx) => {
            await tx.nodes.AdoptedIdentityPerson.create({
              name: "metadata only",
            });
          }),
      );
      expect(outcome.receipt.schema.version).toBe(plan.result.version);
      const refreshed = await store.refreshSchema({
        minVersion: plan.result.version,
      });
      expect(refreshed.getNodeCollection("AdoptedStandaloneTag")).toBeDefined();
      expect(await refreshed.identity.membersOf(first)).toEqual(
        expect.arrayContaining([
          { kind: "AdoptedIdentityPerson", id: first.id },
          { kind: "AdoptedIdentityPerson", id: second.id },
        ]),
      );
    });

    it("provisions a vector slot with schema and callback writes on a privileged session", async (ctx) => {
      const handle = await context.createSerializedBackend({
        schemaProvisioning: "transactional",
      });
      try {
        const backend = handle.backend;
        if (
          backend.capabilities.vector?.supported !== true ||
          backend.adoptSchemaWriteTransaction === undefined ||
          backend.probeContributions === undefined ||
          backend.schemaWriteTransaction === undefined ||
          backend.vectorStrategy === undefined
        ) {
          ctx.skip();
          return;
        }
        expect(backend.schemaProvisioning).toBe("transactional");
        const [store] = await createAdapterStoreWithSchema(graph, backend, {
          history: true,
          revisionTracking: true,
        });
        const plan = await store.planEvolution(vectorExtension);
        if (plan.status !== "change")
          throw new Error("Expected vector change plan.");
        const slots = resolveGraphVectorSlots(
          mergeGraphExtension(graph, vectorExtension),
        );
        expect(slots).toHaveLength(1);
        const vectorTable = backend.vectorStrategy.tableName(
          graph.id,
          "AdoptedVector",
          "vector",
        );
        expect(
          await backend.schemaWriteTransaction(graph.id, (tx) =>
            tx.tableExists(vectorTable),
          ),
        ).toBe(false);
        const outcome = await backend.transactionWithNative(
          async (_target, nativeTx) =>
            store.withEvolvedTransaction(nativeTx, plan, async (tx) => {
              tx.requestRecordedRevision();
              await tx.nodes.AdoptedPerson.create({
                name: "vector provisioned",
              });
              return "provisioned";
            }),
        );
        expect(outcome.result).toBe("provisioned");
        expect(outcome.receipt.schema.version).toBe(plan.result.version);
        expect(outcome.receipt.recorded).toBeDefined();
        expect(
          await backend.schemaWriteTransaction(graph.id, (tx) =>
            tx.tableExists(vectorTable),
          ),
        ).toBe(true);
        expect(await backend.probeContributions(graph.id, slots)).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ contribution: "vector", state: "ready" }),
          ]),
        );
        const refreshed = await store.refreshSchema({
          minVersion: plan.result.version,
        });
        expect(await refreshed.nodes.AdoptedPerson.find()).toHaveLength(1);
      } finally {
        await handle.close();
      }
    });

    it("rolls back vector storage with schema and callback writes on a privileged session", async (ctx) => {
      const handle = await context.createSerializedBackend({
        schemaProvisioning: "transactional",
      });
      try {
        const backend = handle.backend;
        if (
          backend.capabilities.vector?.supported !== true ||
          backend.adoptSchemaWriteTransaction === undefined ||
          backend.probeContributions === undefined ||
          backend.schemaWriteTransaction === undefined ||
          backend.vectorStrategy === undefined
        ) {
          ctx.skip();
          return;
        }
        const [store] = await createAdapterStoreWithSchema(
          rollbackVectorGraph,
          backend,
        );
        const plan = await store.planEvolution(vectorExtension);
        if (plan.status !== "change")
          throw new Error("Expected vector change plan.");
        const slots = resolveGraphVectorSlots(
          mergeGraphExtension(rollbackVectorGraph, vectorExtension),
        );
        const vectorTable = backend.vectorStrategy.tableName(
          rollbackVectorGraph.id,
          "AdoptedVector",
          "vector",
        );
        const beforeSchema = await backend.getActiveSchema(
          rollbackVectorGraph.id,
        );
        const beforeVector = await backend.probeContributions(
          rollbackVectorGraph.id,
          slots,
        );
        expect(
          await backend.schemaWriteTransaction(rollbackVectorGraph.id, (tx) =>
            tx.tableExists(vectorTable),
          ),
        ).toBe(false);
        await expect(
          backend.transactionWithNative(async (_target, nativeTx) =>
            store.withEvolvedTransaction(nativeTx, plan, async (tx) => {
              await tx.nodes.AdoptedPerson.create({ name: "rollback vector" });
              throw new Error("roll back provisioned vector");
            }),
          ),
        ).rejects.toThrow("roll back provisioned vector");
        expect(await backend.getActiveSchema(rollbackVectorGraph.id)).toEqual(
          beforeSchema,
        );
        expect(
          await backend.probeContributions(rollbackVectorGraph.id, slots),
        ).toEqual(beforeVector);
        expect(
          await backend.schemaWriteTransaction(rollbackVectorGraph.id, (tx) =>
            tx.tableExists(vectorTable),
          ),
        ).toBe(false);
        expect(await store.nodes.AdoptedPerson.find()).toEqual([]);
      } finally {
        await handle.close();
      }
    });

    it("refuses a vector slot whose physical shape drifted after planning", async (ctx) => {
      const handle = await context.createSerializedBackend({
        schemaProvisioning: "transactional",
      });
      try {
        const backend = handle.backend;
        if (
          backend.capabilities.vector?.supported !== true ||
          backend.adoptSchemaWriteTransaction === undefined ||
          backend.ensureVectorSlotContributions === undefined
        ) {
          ctx.skip();
          return;
        }
        const [store] = await createAdapterStoreWithSchema(
          driftVectorGraph,
          backend,
        );
        const plan = await store.planEvolution(vectorExtension);
        if (plan.status !== "change")
          throw new Error("Expected vector slot change plan.");
        expect(
          plan.requirements.filter(
            (requirement) => requirement.kind === "vector-slot",
          ),
        ).not.toEqual([]);
        const widerSlots = resolveGraphVectorSlots(
          mergeGraphExtension(driftVectorGraph, widerVectorExtension),
        );
        await backend.ensureVectorSlotContributions(widerSlots);
        const beforeSchema = await backend.getActiveSchema(driftVectorGraph.id);
        await expect(
          backend.transactionWithNative(async (_target, nativeTx) =>
            store.withEvolvedTransaction(nativeTx, plan, async (tx) => {
              await tx.nodes.AdoptedPerson.create({ name: "drift refused" });
            }),
          ),
        ).rejects.toThrow(/already materialized with a different signature/);
        expect(await backend.getActiveSchema(driftVectorGraph.id)).toEqual(
          beforeSchema,
        );
        expect(await store.nodes.AdoptedPerson.find()).toEqual([]);
      } finally {
        await handle.close();
      }
    });

    it("refuses a missing vector marker table before callback or sidecar provisioning", async (ctx) => {
      const handle = await context.createSerializedBackend({
        schemaProvisioning: "transactional",
      });
      try {
        const backend = handle.backend;
        if (
          backend.capabilities.vector?.supported !== true ||
          backend.adoptSchemaWriteTransaction === undefined
        ) {
          ctx.skip();
          return;
        }
        // The shared lane factories use the default materialization schema.
        const markerTable = "typegraph_contribution_materializations";
        const [store] = await createAdapterStoreWithSchema(
          driftVectorGraph,
          backend,
        );
        const plan = await store.planEvolution(vectorExtension);
        if (plan.status !== "change")
          throw new Error("Expected vector slot change plan.");
        const beforeSchema = await backend.getActiveSchema(driftVectorGraph.id);
        const callback = { reached: false };
        await expect(
          backend.transactionWithNative(async (target, nativeTx) => {
            if (target.executeStatement === undefined)
              throw new Error("Native target lacks statement execution.");
            await target.executeStatement(
              asCompiledStatementSql(sql`
                DROP TABLE ${sql.identifier(markerTable)}
              `),
            );
            await expect(
              store.withEvolvedTransaction(nativeTx, plan, async (tx) => {
                callback.reached = true;
                await tx.nodes.AdoptedPerson.create({ name: "marker missing" });
              }),
            ).rejects.toMatchObject({
              details: { capability: "schemaProvisioning.vectorMarkers" },
            });
            throw new Error("restore dropped marker through outer rollback");
          }),
        ).rejects.toThrow("restore dropped marker through outer rollback");
        expect(callback.reached).toBe(false);
        expect(await backend.getActiveSchema(driftVectorGraph.id)).toEqual(
          beforeSchema,
        );
        expect(await store.nodes.AdoptedPerson.find()).toEqual([]);
        const schemaWriteTransaction = requireDefined(
          backend.schemaWriteTransaction,
        );
        expect(
          await schemaWriteTransaction(driftVectorGraph.id, (tx) =>
            tx.tableExists(markerTable),
          ),
        ).toBe(true);
      } finally {
        await handle.close();
      }
    });

    it("revalidates identity on a privileged adopted evolution with graph writes", async () => {
      const handle = await context.createSerializedBackend({
        schemaProvisioning: "transactional",
      });
      try {
        const backend = handle.backend;
        const [store] = await createAdapterStoreWithSchema(
          identityGraph,
          backend,
          { history: true, revisionTracking: true },
        );
        const first = await store.nodes.AdoptedIdentityPerson.create({
          name: "first",
        });
        const second = await store.nodes.AdoptedIdentityPerson.create({
          name: "second",
        });
        await store.identity.assertSame(first, second);
        const plan = await store.planEvolution(identityExtension);
        if (plan.status !== "change")
          throw new Error("Expected identity ontology change plan.");
        expect(
          plan.requirements.filter(
            (requirement) => requirement.kind === "identity",
          ),
        ).not.toEqual([]);
        if (backend.adoptSchemaWriteTransaction === undefined) {
          await assertUnsupportedAdoption(() =>
            backend.transactionWithNative(async (_target, nativeTx) =>
              store.withEvolvedTransaction(nativeTx, plan, async () => {
                await Promise.resolve();
              }),
            ),
          );
          return;
        }
        const outcome = await backend.transactionWithNative(
          async (_target, nativeTx) =>
            store.withEvolvedTransaction(nativeTx, plan, async (tx) => {
              await tx.nodes.AdoptedIdentityAuthor.create({ penName: "new" });
              return "identity validated";
            }),
        );
        expect(outcome.result).toBe("identity validated");
        expect(outcome.receipt.schema.version).toBe(plan.result.version);
        const refreshed = await store.refreshSchema({
          minVersion: plan.result.version,
        });
        expect(await refreshed.identity.membersOf(first)).toEqual(
          expect.arrayContaining([
            { kind: "AdoptedIdentityPerson", id: first.id },
            { kind: "AdoptedIdentityPerson", id: second.id },
          ]),
        );
        expect(await refreshed.nodes.AdoptedIdentityAuthor.find()).toHaveLength(
          1,
        );
      } finally {
        await handle.close();
      }
    });

    it("rolls back privileged identity evolution and callback writes", async () => {
      const handle = await context.createSerializedBackend({
        schemaProvisioning: "transactional",
      });
      try {
        const backend = handle.backend;
        const [store] = await createAdapterStoreWithSchema(
          identityGraph,
          backend,
        );
        const first = await store.nodes.AdoptedIdentityPerson.create({
          name: "first",
        });
        const second = await store.nodes.AdoptedIdentityPerson.create({
          name: "second",
        });
        await store.identity.assertSame(first, second);
        const plan = await store.planEvolution(identityExtension);
        if (plan.status !== "change")
          throw new Error("Expected identity ontology change plan.");
        if (backend.adoptSchemaWriteTransaction === undefined) {
          await assertUnsupportedAdoption(() =>
            backend.transactionWithNative(async (_target, nativeTx) =>
              store.withEvolvedTransaction(nativeTx, plan, async () => {
                await Promise.resolve();
              }),
            ),
          );
          return;
        }
        const beforeSchema = await backend.getActiveSchema(identityGraph.id);
        const beforeMembers = await store.identity.membersOf(first);
        await expect(
          backend.transactionWithNative(async (_target, nativeTx) =>
            store.withEvolvedTransaction(nativeTx, plan, async (tx) => {
              await tx.nodes.AdoptedIdentityAuthor.create({
                penName: "rolled back",
              });
              throw new Error("roll back identity evolution");
            }),
          ),
        ).rejects.toThrow("roll back identity evolution");
        expect(await backend.getActiveSchema(identityGraph.id)).toEqual(
          beforeSchema,
        );
        expect(await store.identity.membersOf(first)).toEqual(beforeMembers);
        expect(await store.nodes.AdoptedIdentityAuthor.find()).toEqual([]);
      } finally {
        await handle.close();
      }
    });

    it("rolls back a newly provisioned identity relation with the adopted schema", async () => {
      const handle = await context.createSerializedBackend({
        schemaProvisioning: "transactional",
      });
      try {
        const backend = handle.backend;
        if (
          backend.adoptSchemaWriteTransaction === undefined ||
          backend.executeDdl === undefined ||
          backend.schemaWriteTransaction === undefined ||
          backend.ensureIdentityTables === undefined
        )
          return;
        const identityTables = identityTablesForBackend(backend);
        const [store] = await createAdapterStoreWithSchema(
          identityGraph,
          backend,
        );
        const plan = await store.planEvolution(identityExtension);
        if (plan.status !== "change")
          throw new Error("Expected identity ontology change plan.");
        const beforeSchema = await backend.getActiveSchema(identityGraph.id);
        await backend.executeDdl(
          `DROP TABLE IF EXISTS "${identityTables.identitySeparation.replaceAll('"', '""')}"`,
        );
        try {
          await expect(
            backend.transactionWithNative(async (_target, nativeTx) => {
              await store.withEvolvedTransaction(nativeTx, plan, async (tx) => {
                await tx.nodes.AdoptedIdentityPerson.create({
                  name: "identity DDL rolled back",
                });
              });
              throw new Error("outer identity DDL rollback");
            }),
          ).rejects.toThrow("outer identity DDL rollback");
          expect(await backend.getActiveSchema(identityGraph.id)).toEqual(
            beforeSchema,
          );
          expect(await store.nodes.AdoptedIdentityPerson.find()).toEqual([]);
          expect(
            await backend.schemaWriteTransaction(identityGraph.id, (tx) =>
              tx.tableExists(identityTables.identitySeparation),
            ),
          ).toBe(false);
          const committed = await backend.transactionWithNative(
            async (_target, nativeTx) =>
              store.withEvolvedTransaction(nativeTx, plan, async () => {
                await Promise.resolve();
              }),
          );
          expect(committed.receipt.schema.version).toBe(plan.result.version);
          expect(
            await backend.schemaWriteTransaction(identityGraph.id, (tx) =>
              tx.tableExists(identityTables.identitySeparation),
            ),
          ).toBe(true);
        } finally {
          await backend.ensureIdentityTables(identityTables, {
            provisionMissing: true,
          });
        }
      } finally {
        await handle.close();
      }
    });

    it("refuses missing identity ledger storage without publishing a schema", async () => {
      const handle = await context.createSerializedBackend({
        schemaProvisioning: "transactional",
      });
      try {
        const backend = handle.backend;
        if (
          backend.adoptSchemaWriteTransaction === undefined ||
          backend.executeDdl === undefined ||
          backend.schemaWriteTransaction === undefined ||
          backend.ensureIdentityTables === undefined
        )
          return;
        const identityTables = identityTablesForBackend(backend);
        const [store] = await createAdapterStoreWithSchema(
          identityGraph,
          backend,
        );
        const plan = await store.planEvolution(identityExtension);
        if (plan.status !== "change")
          throw new Error("Expected identity ontology change plan.");
        const beforeSchema = await backend.getActiveSchema(identityGraph.id);
        await backend.executeDdl(
          `DROP TABLE IF EXISTS "${identityTables.identityAssertions.replaceAll('"', '""')}"`,
        );
        try {
          await expect(
            backend.transactionWithNative(async (_target, nativeTx) =>
              store.withEvolvedTransaction(nativeTx, plan, async (tx) => {
                await tx.nodes.AdoptedIdentityPerson.create({
                  name: "missing ledger",
                });
              }),
            ),
          ).rejects.toMatchObject({
            code: "CONFIGURATION_ERROR",
            details: { code: "IDENTITY_STORAGE_MISSING" },
          });
          expect(await backend.getActiveSchema(identityGraph.id)).toEqual(
            beforeSchema,
          );
          expect(await store.nodes.AdoptedIdentityPerson.find()).toEqual([]);
          expect(
            await backend.schemaWriteTransaction(identityGraph.id, (tx) =>
              tx.tableExists(identityTables.identityAssertions),
            ),
          ).toBe(false);
        } finally {
          await backend.ensureIdentityTables(identityTables, {
            provisionMissing: true,
          });
        }
      } finally {
        await handle.close();
      }
    });

    it("refuses an evolved boundary entered inside an active recorded callback", async () => {
      const backend = context.getBackend();
      const [store] = await createAdapterStoreWithSchema(graph, backend);
      const plan = await store.planEvolution(extension);
      await expect(
        backend.transactionWithNative(async (_target, nativeTx) =>
          store.withRecordedTransaction(nativeTx, async () =>
            store.withEvolvedTransaction(nativeTx, plan, async () => {
              await Promise.resolve();
              return "nested";
            }),
          ),
        ),
      ).rejects.toThrow();
      const active = await backend.getActiveSchema(graph.id);
      expect(active?.version).toBe(plan.baseline.version);
    });
  });
}
