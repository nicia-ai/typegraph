/**
 * A set update refused inside `store.transaction()` leaves nothing behind.
 *
 * `updateWhere` and `compareAndSet` run their UPDATE inside one rollback
 * unit and then validate the rows it returned. A refusal — the schema, the
 * normalization check, the uniqueness verdict across the resolved set — rolls
 * the unit back before the error reaches the caller. A caller that catches it
 * and lets its transaction commit must find the database — rows, recorded
 * history, the receipt, hooks and every sidecar — exactly as it was before the
 * call (#948). Each case checks the whole end state in one assertion.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  ConfigurationError,
  createAdapterStoreWithSchema,
  createStoreWithSchema,
  defineGraph,
  defineNode,
  embedding,
  searchable,
  UniquenessError,
  ValidationError,
} from "../../../src";
import {
  deriveBackend,
  projectBackendWithout,
  projectGraphBackend,
} from "../../../src/backend/derive-backend";
import { rowPropsToObject } from "../../../src/backend/types";
import { computeUniqueKey } from "../../../src/constraints";
import { TransactionDoomedError } from "../../../src/errors";
import { buildKindRegistry } from "../../../src/registry";
import { uniquenessClaimAxis } from "../../../src/store/claims/axis";
import { kernelDriftCounts } from "../../../src/store/kernel-binding";
import { requireDefined } from "../../../src/utils/presence";
import { createGate } from "../../concurrency-utils";
import { type IntegrationTestContext } from "./test-context";
import {
  callerTransactionBackendOn,
  gatedBackend,
  refusalOf,
  SAVEPOINT_OPEN_REFUSAL,
} from "./transaction-session-hazards";

const SET_UPDATE_VERBS = ["updateWhere", "compareAndSet"] as const;

/** An enterprise account needs an owner: a cross-field refinement. */
function enterpriseNeedsOwner(
  account: Readonly<{
    plan: "free" | "enterprise";
    ownerId?: string | undefined;
  }>,
): boolean {
  return account.plan !== "enterprise" || account.ownerId !== undefined;
}

const OWNER_REFINEMENT = {
  path: ["ownerId"],
  message: "enterprise accounts need an owner",
};

const REFUSAL_NAME_UNIQUE = {
  name: "set_update_refusal_name",
  fields: ["name"],
  scope: "kind",
  collation: "binary",
} as const;

const RefusalAccount = defineNode("RefusalAccount", {
  schema: z
    .object({
      name: z.string(),
      plan: z.enum(["free", "enterprise"]),
      ownerId: z.string().optional(),
    })
    .refine((account) => enterpriseNeedsOwner(account), OWNER_REFINEMENT),
});

const refusalGraph = defineGraph({
  id: "set_update_refusal",
  nodes: {
    RefusalAccount: { type: RefusalAccount, unique: [REFUSAL_NAME_UNIQUE] },
  },
  edges: {},
});

const refusalRegistry = buildKindRegistry(refusalGraph);

const SearchAccount = defineNode("SearchAccount", {
  schema: z
    .object({
      plan: z.enum(["free", "enterprise"]),
      ownerId: z.string().optional(),
      bio: searchable({ language: "english" }),
    })
    .refine((account) => enterpriseNeedsOwner(account), OWNER_REFINEMENT),
});

const searchRefusalGraph = defineGraph({
  id: "set_update_refusal_fulltext",
  nodes: { SearchAccount: { type: SearchAccount } },
  edges: {},
});

const VectorAccount = defineNode("VectorAccount", {
  schema: z
    .object({
      plan: z.enum(["free", "enterprise"]),
      ownerId: z.string().optional(),
      vector: embedding(4),
    })
    .refine((account) => enterpriseNeedsOwner(account), OWNER_REFINEMENT),
});

const vectorRefusalGraph = defineGraph({
  id: "set_update_refusal_vector",
  nodes: { VectorAccount: { type: VectorAccount } },
  edges: {},
});

const TieredAccount = defineNode("TieredAccount", {
  schema: z.object({
    name: z.string(),
    tier: z.string().default("basic"),
  }),
});

const normalizationGraph = defineGraph({
  id: "set_update_refusal_normalization",
  nodes: { TieredAccount: { type: TieredAccount } },
  edges: {},
});

/** What a call threw, or `"resolved"` when it did not throw. */
async function settle(call: Promise<unknown>): Promise<unknown> {
  return call.then(
    () => "resolved",
    (error: unknown) => error,
  );
}

/** What a refused call threw, reduced to whether it was the schema refusal. */
function refusalClass(thrown: unknown): string {
  return thrown instanceof ValidationError ? "ValidationError" : String(thrown);
}

/**
 * Asserts a case's whole end state in one observation: the state with the
 * refused call undone.
 */
function expectRefusal<TValue>(
  observed: TValue,
  correct: NoInfer<TValue>,
): void {
  expect(observed).toEqual(correct);
}

export function registerSetUpdateRefusalIntegrationTests(
  context: IntegrationTestContext,
): void {
  describe.runIf(context.serverLaneConcurrency)(
    "set update sibling over a caller-owned PostgreSQL handle",
    () => {
      it.for(SET_UPDATE_VERBS)(
        "%s refuses a second binding while the UPDATE is parked and preserves earlier and later siblings",
        async (verb) => {
          const root = context.getBackend();
          const siblingPort = gatedBackend(root, { adoptions: true });
          const [store] = await createAdapterStoreWithSchema(
            refusalGraph,
            siblingPort.backend as typeof root,
          );
          const account = await store.nodes.RefusalAccount.create({
            name: "Target",
            plan: "free",
          });

          const observed = await root.transactionWithNative(
            async (_target, native) => {
              const sibling = store.withTransaction(native);
              const before = await sibling.nodes.RefusalAccount.create({
                name: "Before",
                plan: "free",
              });
              const reached = createGate();
              const release = createGate();
              const port = gatedBackend(
                callerTransactionBackendOn(context.driver, native),
                {
                  after: {
                    [verb === "updateWhere" ? "updateNodeSet" : (
                      "compareAndSetNode"
                    )]: async () => {
                      reached.open();
                      await release.opened;
                    },
                  },
                },
              );
              const [writer] = await createStoreWithSchema(
                refusalGraph,
                projectGraphBackend(port.backend),
              );
              const pending = settle(
                verb === "updateWhere" ?
                  writer.nodes.RefusalAccount.updateWhere({
                    patch: { plan: "enterprise" },
                    where: (candidate) => candidate.id.eq(account.id),
                  })
                : writer.nodes.RefusalAccount.compareAndSet(account.id, {
                    expected: { plan: "free" },
                    patch: { plan: "enterprise" },
                  }),
              );
              const parked = await Promise.race([
                reached.opened.then(() => true),
                pending.then(() => false),
              ]);
              if (!parked)
                throw new Error(
                  "Set update did not reach its post-statement barrier",
                  { cause: await pending },
                );
              const mark = siblingPort.trace.length;
              try {
                const refusal = await refusalOf(
                  sibling.nodes.RefusalAccount.create({
                    name: "Overlapping",
                    plan: "free",
                  }),
                );
                const siblingStatements = siblingPort.trace.length - mark;
                release.open();
                const failure = await pending;
                const after = await sibling.nodes.RefusalAccount.create({
                  name: "After",
                  plan: "free",
                });
                return {
                  refusal,
                  siblingStatements,
                  failure: refusalClass(failure),
                  retained: [before.id, after.id],
                };
              } finally {
                release.open();
                await pending;
              }
            },
          );
          expect(observed).toMatchObject({
            refusal: SAVEPOINT_OPEN_REFUSAL,
            siblingStatements: 0,
            failure: "ValidationError",
          });
          const rows = await store.nodes.RefusalAccount.find();
          expect(rows.map((row) => row.name).toSorted()).toEqual([
            "After",
            "Before",
            "Target",
          ]);
          expect(
            rows.filter((row) => observed.retained.includes(row.id)),
          ).toHaveLength(2);
          const retained = requireDefined(
            rows.find((row) => row.id === account.id),
          );
          expect([retained.plan, retained.meta.version]).toEqual([
            "free",
            account.meta.version,
          ]);
        },
      );
    },
  );

  describe("a set update refused by validation leaves nothing behind", () => {
    describe.for(SET_UPDATE_VERBS)("%s", (verb) => {
      it("does not commit the refused row, and reports the refusal through onError only", async () => {
        const events: string[] = [];
        const store = await context.createStore(refusalGraph, {
          hooks: {
            onBulkOperationStart: (hook) => {
              events.push(`start:${hook.operation}`);
            },
            onBulkOperationEnd: (hook, result) => {
              events.push(`end:${hook.operation}:${result.affectedCount}`);
            },
            onError: () => {
              events.push("error");
            },
          },
        });
        const account = await store.nodes.RefusalAccount.create({
          name: "Plain",
          plan: "free",
        });

        const thrown = await store.transaction(async (tx) =>
          settle(
            verb === "updateWhere" ?
              tx.nodes.RefusalAccount.updateWhere({
                patch: {
                  plan: "enterprise",
                },
                where: (candidate) => candidate.id.eq(account.id),
              })
            : tx.nodes.RefusalAccount.compareAndSet(account.id, {
                expected: { plan: "free" },
                patch: {
                  plan: "enterprise",
                },
              }),
          ),
        );

        const stored = requireDefined(
          await store.nodes.RefusalAccount.getById(account.id),
        );
        expectRefusal(
          {
            thrown: refusalClass(thrown),
            plan: stored.plan,
            version: stored.meta.version,
            events,
          },
          {
            thrown: "ValidationError",
            plan: "free",
            version: account.meta.version,
            events: [`start:${verb}`, "error"],
          },
        );
      });

      it("rolls a caught child back after its sidecar write, keeping the other writes and the receipt", async () => {
        const root = context.getBackend();
        const failure = new Error(
          "rejected after rebuilding the fulltext sidecar",
        );
        let fail = false;
        const port = gatedBackend(root, {
          after: {
            upsertFulltextBatch: () => {
              if (fail) throw failure;
            },
          },
        });
        const [store] = await createStoreWithSchema(
          searchRefusalGraph,
          port.backend,
        );
        const account = await store.nodes.SearchAccount.create({
          plan: "free",
          bio: "aardvark",
        });

        const { receipt, result } = await store.transactionWithReceipt(
          async (tx) => {
            await tx.nodes.SearchAccount.create({
              plan: "free",
              bio: "wombat",
            });
            const child = await tx.measure(async (scope) => {
              fail = true;
              try {
                return await settle(
                  verb === "updateWhere" ?
                    scope.nodes.SearchAccount.updateWhere({
                      patch: { bio: "pangolin" },
                      where: (candidate) => candidate.id.eq(account.id),
                    })
                  : scope.nodes.SearchAccount.compareAndSet(account.id, {
                      expected: { plan: "free" },
                      patch: { bio: "pangolin" },
                    }),
                );
              } finally {
                fail = false;
              }
            });
            await tx.nodes.SearchAccount.create({
              plan: "free",
              bio: "marmot",
            });
            return child;
          },
        );
        expect(result.result).toBe(failure);
        expect(result.receipt.writes.total).toBe(0);
        expect(receipt.writes.total).toBe(2);
        const rows = await store.nodes.SearchAccount.find();
        expect(rows.map((node) => node.bio).toSorted()).toEqual([
          "aardvark",
          "marmot",
          "wombat",
        ]);
        expect(
          await store.search.fulltext("SearchAccount", {
            query: "pangolin",
            limit: 10,
          }),
        ).toHaveLength(0);
        expect(
          await store.search.fulltext("SearchAccount", {
            query: "aardvark",
            limit: 10,
          }),
        ).toHaveLength(1);
      });

      it("rolls back the row when an adopted call's final revision advance fails", async () => {
        const root = context.getBackend();
        const failure = new Error("revision advance refused");
        const beforeKernelOnly = kernelDriftCounts().kernelOnly;
        let openedSetUpdateUnits = 0;
        let fail = false;
        const adapter = deriveBackend(root, {
          adoptTransaction: (native: unknown) => {
            const target = root.adoptTransaction(native);
            const executeStatement = requireDefined(target.executeStatement);
            return deriveBackend(target, {
              executeStatement: (statement) => {
                const text = JSON.stringify(statement);
                if (
                  fail &&
                  text.includes("SAVEPOINT typegraph_set_update") &&
                  !text.includes(
                    "ROLLBACK TO SAVEPOINT typegraph_set_update",
                  ) &&
                  !text.includes("RELEASE SAVEPOINT typegraph_set_update")
                )
                  openedSetUpdateUnits += 1;
                return fail && text.includes("revision = excluded.revision") ?
                    Promise.reject(failure)
                  : executeStatement(statement);
              },
            });
          },
        });
        const [store] = await createAdapterStoreWithSchema(
          refusalGraph,
          adapter,
          { revisionTracking: true },
        );
        const account = await store.nodes.RefusalAccount.create({
          name: "Before",
          plan: "free",
        });

        const observation = await root.transactionWithNative(
          async (_target, native) => {
            const tx = store.withTransaction(native);
            fail = true;
            const error = await settle(
              verb === "updateWhere" ?
                tx.nodes.RefusalAccount.updateWhere({
                  patch: { name: "Failed" },
                  where: (candidate) => candidate.id.eq(account.id),
                })
              : tx.nodes.RefusalAccount.compareAndSet(account.id, {
                  expected: { name: "Before" },
                  patch: { name: "Failed" },
                }),
            );
            fail = false;
            const row = await tx.nodes.RefusalAccount.getById(account.id);
            const healthy = await tx.nodes.RefusalAccount.create({
              name: "Later",
              plan: "free",
            });
            return { error, row, healthy };
          },
        );
        expect(observation.error).toBe(failure);
        expect(openedSetUpdateUnits).toBe(1);
        expect(kernelDriftCounts().kernelOnly).toBe(beforeKernelOnly);
        expect([observation.row?.name, observation.row?.meta.version]).toEqual([
          "Before",
          account.meta.version,
        ]);
        expect(
          await store.nodes.RefusalAccount.getById(observation.healthy.id),
        ).toBeDefined();
      });

      it("runs at the executing port's bind limit and refuses one parameter over", async () => {
        const root = context.getBackend();
        const ordinary = await context.createStore(refusalGraph);
        const account = await ordinary.nodes.RefusalAccount.create({
          name: "Before",
          plan: "free",
        });
        // Five bindings in the selected query, one patch binding, graph,
        // kind and timestamp. CAS also binds the non-null expectation.
        const required = verb === "updateWhere" ? 9 : 10;
        let budget = required;
        const port = deriveBackend(root, {
          transaction: (run, options) =>
            root.transaction(
              (target) =>
                run(
                  deriveBackend(target, {
                    capabilities: {
                      ...target.capabilities,
                      maxBindParameters: budget,
                    },
                  }),
                ),
              options,
            ),
        });
        const [store] = await createStoreWithSchema(refusalGraph, port);
        const update = (expected: string, next: string) =>
          verb === "updateWhere" ?
            store.nodes.RefusalAccount.updateWhere({
              patch: { name: next },
              where: (candidate) => candidate.id.eq(account.id),
            })
          : store.nodes.RefusalAccount.compareAndSet(account.id, {
              expected: { name: expected },
              patch: { name: next },
            });

        await expect(update("Before", "At limit")).resolves.toEqual(
          verb === "updateWhere" ? { affectedCount: 1 } : true,
        );
        budget -= 1;
        const refusal = await settle(update("At limit", "Over limit"));
        expect(refusal).toBeInstanceOf(ConfigurationError);
        expect((refusal as ConfigurationError).details["code"]).toBe(
          "SET_UPDATE_BIND_BUDGET_EXCEEDED",
        );
        const stored = await ordinary.nodes.RefusalAccount.getById(account.id);
        expect(stored?.name).toBe("At limit");
      });

      it("refuses a missing claim writer before issuing statements on the executing transaction", async () => {
        const root = context.getBackend();
        const ordinary = await context.createStore(refusalGraph);
        const account = await ordinary.nodes.RefusalAccount.create({
          name: "Original",
          plan: "free",
        });
        const narrowed = deriveBackend(root, {
          transaction: (run, options) =>
            root.transaction(
              (target) =>
                run(projectBackendWithout(target, ["insertUniqueBatch"])),
              options,
            ),
        });
        const port = gatedBackend(narrowed, {});
        const [store] = await createStoreWithSchema(refusalGraph, port.backend);
        const refusal = await store.transaction(async (tx) => {
          const mark = port.trace.length;
          const failure = await settle(
            verb === "updateWhere" ?
              tx.nodes.RefusalAccount.updateWhere({
                patch: { name: "Changed" },
                where: (candidate) => candidate.id.eq(account.id),
              })
            : tx.nodes.RefusalAccount.compareAndSet(account.id, {
                expected: { name: "Original" },
                patch: { name: "Changed" },
              }),
          );
          expect(port.trace.slice(mark)).toEqual([]);
          return failure;
        });
        expect(refusal).toMatchObject({
          name: "ConfigurationError",
          details: { code: "SET_UPDATE_UNIQUENESS_UNSUPPORTED" },
        });
        const stored = await ordinary.nodes.RefusalAccount.getById(account.id);
        expect(stored?.name).toBe("Original");
      });

      it("dooms the transaction if the set update's savepoint cannot be restored", async () => {
        const root = context.getBackend();
        let breakRecovery = false;
        const port = deriveBackend(root, {
          transaction: (run, options) =>
            root.transaction((target) => {
              const executeStatement = requireDefined(target.executeStatement);
              return run(
                deriveBackend(target, {
                  executeStatement: (statement) => {
                    if (
                      breakRecovery &&
                      JSON.stringify(statement).includes(
                        "ROLLBACK TO SAVEPOINT typegraph_set_update",
                      )
                    ) {
                      throw new Error("recovery refused");
                    }
                    return executeStatement(statement);
                  },
                }),
              );
            }, options),
        });
        const [store] = await createStoreWithSchema(refusalGraph, port);
        const account = await store.nodes.RefusalAccount.create({
          name: "Before",
          plan: "free",
        });
        let updateFailure: unknown;
        let laterFailure: unknown;
        const transaction = await settle(
          store.transaction(async (tx) => {
            await tx.nodes.RefusalAccount.create({
              name: "Sibling",
              plan: "free",
            });
            breakRecovery = true;
            updateFailure = await settle(
              verb === "updateWhere" ?
                tx.nodes.RefusalAccount.updateWhere({
                  patch: { plan: "enterprise" },
                  where: (candidate) => candidate.id.eq(account.id),
                })
              : tx.nodes.RefusalAccount.compareAndSet(account.id, {
                  expected: { plan: "free" },
                  patch: { plan: "enterprise" },
                }),
            );
            breakRecovery = false;
            laterFailure = await settle(tx.nodes.RefusalAccount.count());
          }),
        );
        expect(updateFailure).toMatchObject({
          name: "SavepointRecoveryFailure",
        });
        expect(laterFailure).toBeInstanceOf(TransactionDoomedError);
        expect(transaction).toBeInstanceOf(TransactionDoomedError);
        expect(laterFailure).toMatchObject({ cause: updateFailure });
        const [stored] = await store.nodes.RefusalAccount.find();
        expect(stored).toMatchObject({
          name: "Before",
          plan: "free",
          meta: { version: account.meta.version },
        });
        expect(await store.nodes.RefusalAccount.count()).toBe(1);
      });

      it("leaves the recorded history of a history store unchanged", async () => {
        const store = await context.createHistoryStore(refusalGraph);
        const account = await store.nodes.RefusalAccount.create({
          name: "Recorded",
          plan: "free",
        });
        const beforeRefusal = requireDefined(await store.recordedNow());

        const thrown = await store.transaction(async (tx) =>
          settle(
            verb === "updateWhere" ?
              tx.nodes.RefusalAccount.updateWhere({
                patch: {
                  plan: "enterprise",
                },
                where: (candidate) => candidate.id.eq(account.id),
              })
            : tx.nodes.RefusalAccount.compareAndSet(account.id, {
                expected: { plan: "free" },
                patch: {
                  plan: "enterprise",
                },
              }),
          ),
        );

        const afterCommit = requireDefined(await store.recordedNow());
        const live = requireDefined(
          await store.nodes.RefusalAccount.getById(account.id),
        );
        const recorded = requireDefined(
          await store
            .asOfRecorded(afterCommit)
            .nodes.RefusalAccount.getById(account.id),
        );
        expectRefusal(
          {
            thrown: refusalClass(thrown),
            recordedAdvanced: afterCommit !== beforeRefusal,
            livePlan: live.plan,
            recordedPlan: recorded.plan,
            recordedVersion: recorded.meta.version,
          },
          {
            thrown: "ValidationError",
            recordedAdvanced: false,
            livePlan: "free",
            recordedPlan: "free",
            recordedVersion: account.meta.version,
          },
        );
      });

      it("counts nothing in the receipt and commits nothing it did not count", async () => {
        const store = await context.createStore(refusalGraph);
        const account = await store.nodes.RefusalAccount.create({
          name: "Receipted",
          plan: "free",
        });

        const outcome = await store.transactionWithReceipt(async (tx) =>
          settle(
            verb === "updateWhere" ?
              tx.nodes.RefusalAccount.updateWhere({
                patch: {
                  plan: "enterprise",
                },
                where: (candidate) => candidate.id.eq(account.id),
              })
            : tx.nodes.RefusalAccount.compareAndSet(account.id, {
                expected: { plan: "free" },
                patch: {
                  plan: "enterprise",
                },
              }),
          ),
        );

        const stored = requireDefined(
          await store.nodes.RefusalAccount.getById(account.id),
        );
        expectRefusal(
          {
            thrown: refusalClass(outcome.result),
            receiptNodes: outcome.receipt.writes.nodes,
            receiptTotal: outcome.receipt.writes.total,
            plan: stored.plan,
          },
          {
            thrown: "ValidationError",
            receiptNodes: {},
            receiptTotal: 0,
            plan: "free",
          },
        );
      });

      it("keeps the refused row's uniqueness claim on its old key", async () => {
        const store = await context.createStore(refusalGraph);
        const account = await store.nodes.RefusalAccount.create({
          name: "Before",
          plan: "free",
        });

        const thrown = await store.transaction(async (tx) =>
          settle(
            verb === "updateWhere" ?
              tx.nodes.RefusalAccount.updateWhere({
                patch: {
                  plan: "enterprise",
                  name: "After",
                },
                where: (candidate) => candidate.id.eq(account.id),
              })
            : tx.nodes.RefusalAccount.compareAndSet(account.id, {
                expected: { plan: "free" },
                patch: {
                  plan: "enterprise",
                  name: "After",
                },
              }),
          ),
        );

        const axis = uniquenessClaimAxis(
          "RefusalAccount",
          REFUSAL_NAME_UNIQUE.scope,
          refusalRegistry,
        );
        async function claimOwner(name: string): Promise<string | undefined> {
          const row = await store.backend.checkUnique({
            graphId: refusalGraph.id,
            nodeKind: axis,
            constraintName: REFUSAL_NAME_UNIQUE.name,
            key: computeUniqueKey(
              { name },
              REFUSAL_NAME_UNIQUE.fields,
              REFUSAL_NAME_UNIQUE.collation,
            ),
            includeDeleted: false,
          });
          return row?.node_id;
        }
        const stored = requireDefined(
          await store.nodes.RefusalAccount.getById(account.id),
        );
        const oldKeyOwner = await claimOwner("Before");
        const newKeyOwner = await claimOwner("After");
        // A later writer takes the name the refused call wrote: with the row
        // unchanged that name is free, so exactly one row may carry it.
        await store.nodes.RefusalAccount.create({
          name: "After",
          plan: "free",
        });
        const carryingNewName = await store.nodes.RefusalAccount.find({
          where: (candidate) => candidate.name.eq("After"),
        });
        expectRefusal(
          {
            thrown: refusalClass(thrown),
            name: stored.name,
            plan: stored.plan,
            oldKeyOwner,
            newKeyOwner,
            rowsCarryingNewName: carryingNewName.length,
          },
          {
            thrown: "ValidationError",
            name: "Before",
            plan: "free",
            oldKeyOwner: account.id,
            newKeyOwner: undefined,
            rowsCarryingNewName: 1,
          },
        );
      });

      it("keeps the refused row's fulltext entry and row in agreement", async (ctx) => {
        const store = await context.createStore(searchRefusalGraph);
        if (store.backend.capabilities.fulltext?.supported !== true) {
          ctx.skip();
        }
        const account = await store.nodes.SearchAccount.create({
          plan: "free",
          bio: "giraffe",
        });

        const thrown = await store.transaction(async (tx) =>
          settle(
            verb === "updateWhere" ?
              tx.nodes.SearchAccount.updateWhere({
                patch: {
                  plan: "enterprise",
                  bio: "zebra",
                },
                where: (candidate) => candidate.id.eq(account.id),
              })
            : tx.nodes.SearchAccount.compareAndSet(account.id, {
                expected: { plan: "free" },
                patch: {
                  plan: "enterprise",
                  bio: "zebra",
                },
              }),
          ),
        );

        async function hits(query: string): Promise<readonly string[]> {
          const results = await store.search.fulltext("SearchAccount", {
            query,
            limit: 10,
          });
          return results.map((hit) => `${hit.node.id}:${hit.node.bio}`);
        }
        const stored = requireDefined(
          await store.nodes.SearchAccount.getById(account.id),
        );
        expectRefusal(
          {
            thrown: refusalClass(thrown),
            bio: stored.bio,
            plan: stored.plan,
            oldTermHits: await hits("giraffe"),
            newTermHits: await hits("zebra"),
          },
          {
            thrown: "ValidationError",
            bio: "giraffe",
            plan: "free",
            oldTermHits: [`${account.id}:giraffe`],
            newTermHits: [],
          },
        );
      });

      it("keeps the refused row's embedding and row in agreement", async (ctx) => {
        const store = await context.createStore(vectorRefusalGraph);
        if (store.backend.capabilities.vector?.supported !== true) {
          ctx.skip();
        }
        const account = await store.nodes.VectorAccount.create({
          plan: "free",
          vector: [1, 0, 0, 0],
        });

        const thrown = await store.transaction(async (tx) =>
          settle(
            verb === "updateWhere" ?
              tx.nodes.VectorAccount.updateWhere({
                patch: {
                  plan: "enterprise",
                  vector: [0, 1, 0, 0],
                },
                where: (candidate) => candidate.id.eq(account.id),
              })
            : tx.nodes.VectorAccount.compareAndSet(account.id, {
                expected: { plan: "free" },
                patch: {
                  plan: "enterprise",
                  vector: [0, 1, 0, 0],
                },
              }),
          ),
        );

        const vectorHits = await store.search.vector("VectorAccount", {
          fieldPath: "vector",
          queryEmbedding: [1, 0, 0, 0],
          limit: 1,
        });
        const nearest = requireDefined(vectorHits[0]);
        const stored = requireDefined(
          await store.nodes.VectorAccount.getById(account.id),
        );
        expectRefusal(
          {
            thrown: refusalClass(thrown),
            vector: [...stored.vector],
            plan: stored.plan,
            nearestId: nearest.node.id,
            nearestScore: Math.round(nearest.score * 1000) / 1000,
          },
          {
            thrown: "ValidationError",
            vector: [1, 0, 0, 0],
            plan: "free",
            nearestId: account.id,
            nearestScore: 1,
          },
        );
      });
    });

    it("updateWhere: leaves every candidate unchanged when exactly one violates the schema", async () => {
      const store = await context.createStore(refusalGraph);
      const ownedA = await store.nodes.RefusalAccount.create({
        name: "OwnedA",
        plan: "free",
        ownerId: "rep-1",
      });
      const unowned = await store.nodes.RefusalAccount.create({
        name: "Unowned",
        plan: "free",
      });
      const ownedB = await store.nodes.RefusalAccount.create({
        name: "OwnedB",
        plan: "free",
        ownerId: "rep-2",
      });

      const thrown = await store.transaction(async (tx) =>
        settle(
          tx.nodes.RefusalAccount.updateWhere({
            patch: { plan: "enterprise" },
            where: (account) => account.plan.eq("free"),
          }),
        ),
      );

      const plans: Record<string, string> = {};
      for (const [label, id] of [
        ["ownedA", ownedA.id],
        ["unowned", unowned.id],
        ["ownedB", ownedB.id],
      ] as const) {
        plans[label] = requireDefined(
          await store.nodes.RefusalAccount.getById(id),
        ).plan;
      }
      expectRefusal(
        { thrown: refusalClass(thrown), plans },
        {
          thrown: "ValidationError",
          plans: { ownedA: "free", unowned: "free", ownedB: "free" },
        },
      );
    });
    describe.for(SET_UPDATE_VERBS)("%s", (verb) => {
      it("refuses a rename onto another row's unique key and leaves both rows and their claims as they were", async () => {
        const store = await context.createStore(refusalGraph);
        const renamed = await store.nodes.RefusalAccount.create({
          name: "Alpha",
          plan: "free",
        });
        const holder = await store.nodes.RefusalAccount.create({
          name: "Beta",
          plan: "free",
        });

        const outcome = await store.transactionWithReceipt(async (tx) =>
          settle(
            verb === "updateWhere" ?
              tx.nodes.RefusalAccount.updateWhere({
                patch: { name: "Beta" },
                where: (candidate) => candidate.id.eq(renamed.id),
              })
            : tx.nodes.RefusalAccount.compareAndSet(renamed.id, {
                expected: { name: "Alpha" },
                patch: { name: "Beta" },
              }),
          ),
        );

        const axis = uniquenessClaimAxis(
          "RefusalAccount",
          REFUSAL_NAME_UNIQUE.scope,
          refusalRegistry,
        );
        async function claimOwner(name: string): Promise<string | undefined> {
          const row = await store.backend.checkUnique({
            graphId: refusalGraph.id,
            nodeKind: axis,
            constraintName: REFUSAL_NAME_UNIQUE.name,
            key: computeUniqueKey(
              { name },
              REFUSAL_NAME_UNIQUE.fields,
              REFUSAL_NAME_UNIQUE.collation,
            ),
            includeDeleted: false,
          });
          return row?.node_id;
        }
        const stored = requireDefined(
          await store.nodes.RefusalAccount.getById(renamed.id),
        );
        const carryingBeta = await store.nodes.RefusalAccount.find({
          where: (candidate) => candidate.name.eq("Beta"),
        });
        expectRefusal(
          {
            thrown:
              outcome.result instanceof UniquenessError ?
                "UniquenessError"
              : String(outcome.result),
            receiptTotal: outcome.receipt.writes.total,
            name: stored.name,
            version: stored.meta.version,
            alphaOwner: await claimOwner("Alpha"),
            betaOwner: await claimOwner("Beta"),
            rowsCarryingBeta: carryingBeta.map((row) => row.id),
          },
          {
            thrown: "UniquenessError",
            receiptTotal: 0,
            name: "Alpha",
            version: renamed.meta.version,
            alphaOwner: renamed.id,
            betaOwner: holder.id,
            rowsCarryingBeta: [holder.id],
          },
        );
      });

      it("refuses an after-image that needs schema normalization and leaves the row as it was", async () => {
        const store = await context.createStore(normalizationGraph);
        // Stored before the kind declared its default: the row lacks `tier`,
        // so every after-image of it needs the default filled in.
        await store.backend.insertNode({
          graphId: normalizationGraph.id,
          kind: "TieredAccount",
          id: "tiered-legacy",
          props: { name: "Legacy" },
        });

        const thrown = await store.transaction(async (tx) =>
          settle(
            verb === "updateWhere" ?
              tx.nodes.TieredAccount.updateWhere({
                patch: { name: "Renamed" },
                where: (candidate) => candidate.name.eq("Legacy"),
              })
            : tx.nodes.TieredAccount.compareAndSet(
                "tiered-legacy" as Parameters<
                  typeof tx.nodes.TieredAccount.compareAndSet
                >[0],
                { expected: { name: "Legacy" }, patch: { name: "Renamed" } },
              ),
          ),
        );

        const stored = requireDefined(
          await store.backend.getNode(
            normalizationGraph.id,
            "TieredAccount",
            "tiered-legacy",
          ),
        );
        expectRefusal(
          {
            thrown: refusalClass(thrown),
            props: rowPropsToObject(stored.props),
            version: stored.version,
          },
          {
            thrown: "ValidationError",
            props: { name: "Legacy" },
            version: 1,
          },
        );
      });
    });
  });
}
