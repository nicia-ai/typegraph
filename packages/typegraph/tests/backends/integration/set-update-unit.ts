/**
 * A set update (`updateWhere`, `compareAndSet`) runs as one exclusively owned
 * rollback unit, from its UPDATE to its last sidecar write.
 *
 * The statement writes the rows and returns them; the Store then validates
 * exactly those rows, drops their old claims, re-claims their keys and
 * rebuilds their sidecars. A refusal or failure anywhere after the statement
 * rolls the whole unit back — row, claims, sidecars, history, receipt — and
 * is rethrown, so a caller that catches it inside `store.transaction()` and
 * commits keeps none of it. Inside a transaction the unit is a savepoint the
 * call owns exclusively: a sibling call started while it is open is refused
 * with nothing sent, and the update is refused when it would open beside a
 * sibling still running. A transaction that cannot hold a savepoint refuses
 * the update before its first statement rather than running it unprotected.
 *
 * Each case asserts what survived: stored rows, live claims, fulltext
 * entries, the receipt, and a follow-up create or get-or-create.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  createAdapterStoreWithSchema,
  createStore,
  createStoreWithSchema,
  defineEdge,
  defineGraph,
  defineNode,
  type GraphBackend,
  searchable,
  TypeGraphError,
} from "../../../src";
import { statementExecutionVerdict } from "../../../src/backend/capabilities/resolve";
import {
  deriveBackend,
  projectBackendWithout,
  projectGraphBackend,
} from "../../../src/backend/derive-backend";
import {
  type NodeSetUpdateBindingParams,
  nodeSetUpdateBindParameterCount,
} from "../../../src/backend/node-set-update-bindings";
import {
  type AdapterBackend,
  rowPropsToObject,
  type TransactionBackend,
  type UniqueRow,
} from "../../../src/backend/types";
import { computeUniqueKey } from "../../../src/constraints";
import { branch } from "../../../src/graph-merge/branch";
import {
  applyMergePlanInTransaction,
  planMerge,
} from "../../../src/graph-merge/merge";
import { asBranchId } from "../../../src/graph-merge/types";
import { buildKindRegistry } from "../../../src/registry";
import { uniquenessClaimAxis } from "../../../src/store/claims/axis";
import {
  enterOperation,
  openRootTransaction,
} from "../../../src/store/operation-scope";
import { runRecordedTransactionSavepoint } from "../../../src/store/recorded-capture";
import { requireDefined } from "../../../src/utils/presence";
import { unwrap } from "../../../src/utils/result";
import { createGate } from "../../concurrency-utils";
import { expectObservation } from "../../helpers/known-defect";
import {
  type InspectableStore,
  type IntegrationTestContext,
} from "./test-context";
import {
  gatedBackend,
  inCallerTransaction,
  type Refusal,
  refusalOf,
  SAVEPOINT_OPEN_REFUSAL,
  SIBLINGS_IN_FLIGHT_REFUSAL,
  statementsMentioning,
} from "./transaction-session-hazards";

const SET_UPDATE_VERBS = ["updateWhere", "compareAndSet"] as const;
type SetUpdateVerb = (typeof SET_UPDATE_VERBS)[number];

const UNIT_EMAIL_UNIQUE = {
  name: "unit_account_email",
  fields: ["email"],
  scope: "kind",
  collation: "binary",
} as const;

const UnitAccount = defineNode("UnitAccount", {
  schema: z.object({
    email: z.string(),
    plan: z.enum(["free", "team"]),
    bio: searchable({ language: "english" }),
  }),
});

export const unitGraph = defineGraph({
  id: "set_update_unit",
  nodes: { UnitAccount: { type: UnitAccount, unique: [UNIT_EMAIL_UNIQUE] } },
  edges: {},
});

const unitRegistry = buildKindRegistry(unitGraph);

const unitLink = defineEdge("unitLink", { schema: z.object({}) });

/** {@link unitGraph} with an edge, for the cases that hard-delete one. */
const clockGraph = defineGraph({
  id: "set_update_unit_clock",
  nodes: { UnitAccount: { type: UnitAccount, unique: [UNIT_EMAIL_UNIQUE] } },
  edges: {
    unitLink: { type: unitLink, from: [UnitAccount], to: [UnitAccount] },
  },
});

/** Nullable fields a `compareAndSet()` can expect `null` of. */
const BUDGET_NULLABLE_FIELDS = [
  "first",
  "second",
  "third",
  "fourth",
  "fifth",
  "sixth",
  "seventh",
  "eighth",
] as const;

const BudgetItem = defineNode("BudgetItem", {
  schema: z.object({
    label: z.string(),
    ...Object.fromEntries(
      BUDGET_NULLABLE_FIELDS.map((field) => [field, z.string().nullish()]),
    ),
  }) as z.ZodObject<
    { label: z.ZodString } & Record<
      (typeof BUDGET_NULLABLE_FIELDS)[number],
      z.ZodOptional<z.ZodNullable<z.ZodString>>
    >
  >,
});

const budgetGraph = defineGraph({
  id: "set_update_bind_budget",
  nodes: { BudgetItem: { type: BudgetItem } },
  edges: {},
});

/** The claim row `email` keys under the account's unique constraint. */
function emailClaimTarget(email: string, graphId: string = unitGraph.id) {
  return {
    graphId,
    nodeKind: uniquenessClaimAxis(
      "UnitAccount",
      UNIT_EMAIL_UNIQUE.scope,
      unitRegistry,
    ),
    constraintName: UNIT_EMAIL_UNIQUE.name,
    key: computeUniqueKey(
      { email },
      UNIT_EMAIL_UNIQUE.fields,
      UNIT_EMAIL_UNIQUE.collation,
    ),
  } as const;
}

/** The node id holding the live claim of `email`, read off the sidecar. */
async function emailClaimOwner(
  backend: Pick<GraphBackend, "checkUnique">,
  email: string,
  graphId: string = unitGraph.id,
): Promise<string | undefined> {
  const row = await backend.checkUnique({
    ...emailClaimTarget(email, graphId),
    includeDeleted: false,
  });
  return row?.node_id;
}

type UnitStore = InspectableStore<typeof unitGraph>;
type UnitAccounts = UnitStore["nodes"]["UnitAccount"];

/**
 * Everything a set update can leave behind, read from outside any
 * transaction: every stored account (id, email, plan, version), the live
 * claim owner of each email in `emails`, and the fulltext hits of each term.
 */
export async function observeState(
  store: UnitStore,
  emails: readonly string[],
  terms: readonly string[],
  graphId: string = unitGraph.id,
) {
  const rows = await store.nodes.UnitAccount.find();
  const claims: Record<string, string | undefined> = {};
  for (const email of emails) {
    claims[email] = await emailClaimOwner(store.backend, email, graphId);
  }
  const hits: Record<string, readonly string[]> = {};
  if (store.backend.capabilities.fulltext?.supported === true) {
    for (const term of terms) {
      const found = await store.search.fulltext("UnitAccount", {
        query: term,
        limit: 10,
      });
      hits[term] = found.map((hit) => hit.node.id).toSorted();
    }
  }
  return {
    rows: rows
      .map((row) => [row.id, row.email, row.plan, row.meta.version] as const)
      .toSorted((left, right) => left[0].localeCompare(right[0])),
    claims,
    hits,
  };
}

/** A set update of the account `id` (stored with `from`) by `verb`. */
function moveAccount(
  accounts: UnitAccounts,
  verb: SetUpdateVerb,
  id: string,
  from: string,
  patch: Readonly<{ email?: string; plan?: "free" | "team"; bio?: string }>,
): Promise<unknown> {
  return verb === "updateWhere" ?
      accounts.updateWhere({
        patch,
        where: (candidate) => candidate.id.eq(id),
      })
    : accounts.compareAndSet(
        id as Parameters<UnitAccounts["compareAndSet"]>[0],
        {
          expected: { email: from },
          patch,
        },
      );
}

/** A refusal as its class and code, or `"resolved"`. */
export function refusalCode(outcome: unknown): string {
  if (outcome === "resolved") return "resolved";
  if (!(outcome instanceof Error)) return `value:${String(outcome)}`;
  if (outcome instanceof TypeGraphError) {
    const detailCode = outcome.details["code"];
    return typeof detailCode === "string" ?
        `${outcome.name}:${detailCode}`
      : `${outcome.name}:${outcome.code}`;
  }
  return `${outcome.name}:${outcome.message}`;
}

/** What `call` threw, or `"resolved"`. */
export function settle(call: Promise<unknown>): Promise<unknown> {
  return call.then(
    () => "resolved",
    (error: unknown) => error,
  );
}

/**
 * `backend`, whose transaction targets are `decorate`'s derivation of the
 * real one: how a case reaches into the statements a set update runs.
 */
export function decorateTransactions(
  backend: GraphBackend,
  decorate: (target: TransactionBackend) => TransactionBackend,
): GraphBackend {
  // Over a projection: the store's own backend object is frozen.
  return deriveBackend(projectGraphBackend(backend), {
    transaction: (run, options) =>
      backend.transaction((target) => run(decorate(target)), options),
  });
}

/** {@link decorateTransactions} for an adapter backend, as a history store needs. */
function decorateAdapterTransactions<TNative>(
  backend: AdapterBackend<TNative>,
  decorate: (target: TransactionBackend) => TransactionBackend,
): AdapterBackend<TNative> {
  return deriveBackend(backend, {
    transaction: (run, options) =>
      backend.transaction((target) => run(decorate(target)), options),
    transactionWithNative: (run, options) =>
      backend.transactionWithNative(
        (target, native) => run(decorate(target), native),
        options,
      ),
  });
}

/**
 * `target`, whose claim probes do not see the claim of `hiddenEmail` until the
 * set update has dropped its rows' old claims: what the update observes when
 * another writer takes that key after its probe found it free and before its
 * re-claim (between the purge and the rebuild). The holder is a real,
 * committed row and claim; only the probe's view of it is delayed.
 */
function probeBlindUntilPurge(
  target: TransactionBackend,
  hiddenEmail: string,
): TransactionBackend {
  const hiddenKey = emailClaimTarget(hiddenEmail).key;
  let purged = false;
  const checkUniqueBatch = requireDefined(target.checkUniqueBatch);
  const hardDeleteUniquesByNodeIds = requireDefined(
    target.hardDeleteUniquesByNodeIds,
  );
  function visible(rows: readonly UniqueRow[]): readonly UniqueRow[] {
    return purged ? rows : rows.filter((row) => row.key !== hiddenKey);
  }
  return deriveBackend(target, {
    checkUniqueBatch: async (params) => visible(await checkUniqueBatch(params)),
    checkUnique: async (params) => {
      const row = await target.checkUnique(params);
      return row === undefined ? undefined : visible([row])[0];
    },
    hardDeleteUniquesByNodeIds: async (params) => {
      await hardDeleteUniquesByNodeIds(params);
      purged = true;
    },
  });
}

/**
 * `target`, on which another writer moves the node `id` to `email` — its row
 * and its claim, as an ordinary update commits them — immediately before the
 * set update's statement runs: after every check the set update made before
 * writing. On a design that probes and reserves before the statement, this is
 * a sibling moving the node after the claim probe.
 */
function siblingMovesBeforeStatement(
  target: TransactionBackend,
  id: string,
  email: string,
): TransactionBackend {
  let moved = false;
  async function moveFirst(): Promise<void> {
    if (moved) return;
    moved = true;
    const row = requireDefined(
      await target.getNode(unitGraph.id, "UnitAccount", id),
    );
    const props = rowPropsToObject(row.props);
    const previous = String(props["email"]);
    await target.updateNode({
      graphId: unitGraph.id,
      kind: "UnitAccount",
      id,
      props: { ...props, email },
      incrementVersion: true,
    });
    await target.insertUnique({
      ...emailClaimTarget(email),
      nodeId: id,
      concreteKind: "UnitAccount",
    });
    await target.deleteUnique({
      ...emailClaimTarget(previous),
      concreteKind: "UnitAccount",
      nodeId: id,
    });
  }
  const updateNodeSet = requireDefined(target.updateNodeSet);
  const compareAndSetNode = requireDefined(target.compareAndSetNode);
  return deriveBackend(target, {
    updateNodeSet: async (params) => {
      await moveFirst();
      return updateNodeSet(params);
    },
    compareAndSetNode: async (params) => {
      await moveFirst();
      return compareAndSetNode(params);
    },
  });
}

/** A port whose `ROLLBACK TO SAVEPOINT` fails, over `target`. */
function refuseSavepointRollback(
  target: TransactionBackend,
): TransactionBackend {
  const blind = probeBlindUntilPurge(target, "taken@unit.example");
  const executeStatement = requireDefined(blind.executeStatement);
  return deriveBackend(blind, {
    executeStatement: (statement) =>
      JSON.stringify(statement).includes("ROLLBACK TO SAVEPOINT") ?
        Promise.reject(new Error("rollback refused by the port"))
      : executeStatement(statement),
  });
}

export function registerSetUpdateUnitIntegrationTests(
  context: IntegrationTestContext,
): void {
  describe("a set update runs as one exclusively owned rollback unit", () => {
    describe.for(SET_UPDATE_VERBS)("%s", (verb) => {
      it("rolls back the row, claims, sidecars and receipt when a key another writer took between the purge and the re-claim refuses it", async () => {
        const store = await context.createStore(unitGraph);
        const moved = await store.nodes.UnitAccount.create(
          { email: "old@unit.example", plan: "free", bio: "giraffe" },
          { id: "moved" },
        );
        const holder = await store.nodes.UnitAccount.create(
          { email: "taken@unit.example", plan: "free", bio: "otter" },
          { id: "holder" },
        );
        const raced = createStore(
          unitGraph,
          decorateTransactions(store.backend, (target) =>
            probeBlindUntilPurge(target, "taken@unit.example"),
          ),
        );

        const outcome = await raced.transactionWithReceipt(async (tx) =>
          settle(
            moveAccount(
              tx.nodes.UnitAccount,
              verb,
              moved.id,
              "old@unit.example",
              {
                email: "taken@unit.example",
                plan: "team",
                bio: "zebra",
              },
            ),
          ),
        );

        expect({
          refusal: refusalCode(outcome.result),
          receiptTotal: outcome.receipt.writes.total,
          state: await observeState(
            store,
            ["old@unit.example", "taken@unit.example"],
            ["giraffe", "zebra"],
          ),
          duplicate: refusalCode(
            await settle(
              store.nodes.UnitAccount.create({
                email: "taken@unit.example",
                plan: "free",
                bio: "duplicate",
              }),
            ),
          ),
        }).toEqual({
          refusal: "UniquenessError:UNIQUENESS_VIOLATION",
          receiptTotal: 0,
          state: {
            // One row carries the taken value, and it holds the one claim.
            rows: [
              [holder.id, "taken@unit.example", "free", 1],
              [moved.id, "old@unit.example", "free", 1],
            ],
            claims: {
              "old@unit.example": moved.id,
              "taken@unit.example": holder.id,
            },
            hits:
              store.backend.capabilities.fulltext?.supported === true ?
                { giraffe: [moved.id], zebra: [] }
              : {},
          },
          duplicate: "UniquenessError:UNIQUENESS_VIOLATION",
        });
      });

      it("leaves the recorded history of a history store unchanged when the re-claim refuses", async () => {
        const store = await context.createHistoryStore(unitGraph);
        const moved = await store.nodes.UnitAccount.create(
          { email: "old@unit.example", plan: "free", bio: "giraffe" },
          { id: "moved" },
        );
        await store.nodes.UnitAccount.create(
          { email: "taken@unit.example", plan: "free", bio: "otter" },
          { id: "holder" },
        );
        const [raced] = await createAdapterStoreWithSchema(
          unitGraph,
          decorateAdapterTransactions(context.getBackend(), (target) =>
            probeBlindUntilPurge(target, "taken@unit.example"),
          ),
          { history: true },
        );
        const before = requireDefined(await store.recordedNow());

        const thrown = await raced.transaction(async (tx) =>
          settle(
            moveAccount(
              tx.nodes.UnitAccount,
              verb,
              moved.id,
              "old@unit.example",
              {
                email: "taken@unit.example",
                plan: "team",
              },
            ),
          ),
        );

        const after = requireDefined(await store.recordedNow());
        const recorded = requireDefined(
          await store.asOfRecorded(after).nodes.UnitAccount.getById(moved.id),
        );
        expect({
          refusal: refusalCode(thrown),
          recordedAdvanced: after !== before,
          recorded: [recorded.email, recorded.plan, recorded.meta.version],
        }).toEqual({
          refusal: "UniquenessError:UNIQUENESS_VIOLATION",
          recordedAdvanced: false,
          recorded: ["old@unit.example", "free", 1],
        });
      });

      it("control: claims the value the row stores when another writer moved the node after every check made before the statement", async () => {
        const store = await context.createStore(unitGraph);
        const account = await store.nodes.UnitAccount.create(
          { email: "first@unit.example", plan: "free", bio: "giraffe" },
          { id: "account" },
        );
        const raced = createStore(
          unitGraph,
          decorateTransactions(store.backend, (target) =>
            siblingMovesBeforeStatement(
              target,
              account.id,
              "sibling@unit.example",
            ),
          ),
        );

        const outcome = await raced.transactionWithReceipt(async (tx) =>
          settle(
            verb === "updateWhere" ?
              tx.nodes.UnitAccount.updateWhere({
                patch: { plan: "team" },
                where: (candidate) => candidate.id.eq(account.id),
              })
            : tx.nodes.UnitAccount.compareAndSet(account.id, {
                expected: { plan: "free" },
                patch: { plan: "team" },
              }),
          ),
        );

        const state = await observeState(
          store,
          ["first@unit.example", "sibling@unit.example"],
          [],
        );
        expect({
          refusal: refusalCode(outcome.result),
          state,
          duplicate: refusalCode(
            await settle(
              store.nodes.UnitAccount.create({
                email: "sibling@unit.example",
                plan: "free",
                bio: "duplicate",
              }),
            ),
          ),
          freed: refusalCode(
            await settle(
              store.nodes.UnitAccount.create(
                { email: "first@unit.example", plan: "free", bio: "reuse" },
                { id: "reuse" },
              ),
            ),
          ),
        }).toEqual({
          refusal: "resolved",
          // The statement wrote the row the sibling left; the claims describe
          // exactly what it stored.
          state: {
            rows: [[account.id, "sibling@unit.example", "team", 3]],
            claims: {
              "first@unit.example": undefined,
              "sibling@unit.example": account.id,
            },
            hits: {},
          },
          duplicate: "UniquenessError:UNIQUENESS_VIOLATION",
          freed: "resolved",
        });
      });

      it("refuses a sibling call started while the update's unit is open, before any statement of the sibling", async () => {
        const store = await context.createStore(unitGraph);
        const account = await store.nodes.UnitAccount.create(
          { email: "first@unit.example", plan: "free", bio: "giraffe" },
          { id: "account" },
        );
        let sibling: (() => Promise<unknown>) | undefined;
        let siblingOutcome: Refusal | undefined;
        let siblingStatements: readonly string[] | undefined;
        const gated = gatedBackend(store.backend, {
          after: {
            // Right after the update's own statement: its unit is open.
            [verb === "updateWhere" ? "updateNodeSet" : "compareAndSetNode"]:
              async () => {
                const start = sibling;
                if (start === undefined) return;
                sibling = undefined;
                const mark = gated.trace.length;
                siblingOutcome = await refusalOf(start());
                siblingStatements = gated.trace
                  .slice(mark)
                  .map((entry) => entry.member);
              },
          },
        });
        const gatedStore = createStore(unitGraph, gated.backend);

        const outcome = await gatedStore.transactionWithReceipt(async (tx) => {
          sibling = () =>
            tx.nodes.UnitAccount.create(
              { email: "sibling@unit.example", plan: "free", bio: "otter" },
              { id: "sibling" },
            );
          return settle(
            moveAccount(
              tx.nodes.UnitAccount,
              verb,
              account.id,
              "first@unit.example",
              {
                plan: "team",
              },
            ),
          );
        });

        expect({
          update: refusalCode(outcome.result),
          sibling: siblingOutcome,
          siblingStatements,
          receiptTotal: outcome.receipt.writes.total,
          state: await observeState(
            store,
            ["first@unit.example", "sibling@unit.example"],
            [],
          ),
        }).toEqual({
          update: "resolved",
          sibling: SAVEPOINT_OPEN_REFUSAL,
          siblingStatements: [],
          receiptTotal: 1,
          state: {
            rows: [[account.id, "first@unit.example", "team", 2]],
            claims: {
              "first@unit.example": account.id,
              "sibling@unit.example": undefined,
            },
            hits: {},
          },
        });
      });

      it("is refused before any statement when it starts beside a sibling call still running", async () => {
        const store = await context.createStore(unitGraph);
        const account = await store.nodes.UnitAccount.create(
          { email: "first@unit.example", plan: "free", bio: "giraffe" },
          { id: "account" },
        );
        const held = createGate();
        const release = createGate();
        let armed = false;
        const gated = gatedBackend(store.backend, {
          after: {
            getNode: async () => {
              if (!armed) return;
              armed = false;
              held.open();
              await release.opened;
            },
          },
        });
        const gatedStore = createStore(unitGraph, gated.backend);

        const observed = await gatedStore.transaction(async (tx) => {
          armed = true;
          const read = refusalOf(tx.nodes.UnitAccount.getById(account.id));
          await held.opened;
          const mark = gated.trace.length;
          const update = await refusalOf(
            moveAccount(
              tx.nodes.UnitAccount,
              verb,
              account.id,
              "first@unit.example",
              {
                plan: "team",
              },
            ),
          );
          const updateStatements = gated.trace
            .slice(mark)
            .map((entry) => entry.member);
          release.open();
          return { update, updateStatements, read: await read };
        });

        expect({
          ...observed,
          state: await observeState(store, ["first@unit.example"], []),
        }).toEqual({
          update: SIBLINGS_IN_FLIGHT_REFUSAL,
          updateStatements: [],
          read: { fulfilled: true },
          state: {
            rows: [[account.id, "first@unit.example", "free", 1]],
            claims: { "first@unit.example": account.id },
            hits: {},
          },
        });
      });

      it("rolls back the row and every sidecar when a sidecar write fails after the claims moved", async () => {
        const store = await context.createStore(unitGraph);
        const account = await store.nodes.UnitAccount.create(
          { email: "first@unit.example", plan: "free", bio: "giraffe" },
          { id: "account" },
        );
        const failing = createStore(
          unitGraph,
          decorateTransactions(store.backend, (target) =>
            deriveBackend(target, {
              upsertFulltextBatch: () =>
                Promise.reject(new Error("fulltext write failed")),
              upsertEmbeddingBatch: () =>
                Promise.reject(new Error("fulltext write failed")),
            }),
          ),
        );
        // Without fulltext the update obliges no fulltext write: the failing
        // member is never reached, and there is nothing to roll back.
        const fulltext =
          store.backend.capabilities.fulltext?.supported === true;

        const outcome = await failing.transactionWithReceipt(async (tx) =>
          settle(
            moveAccount(
              tx.nodes.UnitAccount,
              verb,
              account.id,
              "first@unit.example",
              {
                email: "second@unit.example",
                bio: "zebra",
              },
            ),
          ),
        );

        expect({
          refusal: refusalCode(outcome.result),
          receiptTotal: outcome.receipt.writes.total,
          state: await observeState(
            store,
            ["first@unit.example", "second@unit.example"],
            ["giraffe", "zebra"],
          ),
        }).toEqual(
          fulltext ?
            {
              refusal: "Error:fulltext write failed",
              receiptTotal: 0,
              state: {
                rows: [[account.id, "first@unit.example", "free", 1]],
                claims: {
                  "first@unit.example": account.id,
                  "second@unit.example": undefined,
                },
                hits: { giraffe: [account.id], zebra: [] },
              },
            }
          : {
              refusal: "resolved",
              receiptTotal: 1,
              state: {
                rows: [[account.id, "second@unit.example", "free", 2]],
                claims: {
                  "first@unit.example": undefined,
                  "second@unit.example": account.id,
                },
                hits: {},
              },
            },
        );
      });

      it("refuses before any statement inside a transaction whose port exposes no statement execution, and runs whole outside it", async () => {
        const store = await context.createStore(unitGraph);
        const account = await store.nodes.UnitAccount.create(
          { email: "first@unit.example", plan: "free", bio: "giraffe" },
          { id: "account" },
        );
        const gated = gatedBackend(store.backend, {
          withoutTransactionStatements: true,
        });
        const narrowed = createStore(unitGraph, gated.backend);

        const inside = await narrowed.transaction(async (tx) => {
          const mark = gated.trace.length;
          const refusal = refusalCode(
            await settle(
              moveAccount(
                tx.nodes.UnitAccount,
                verb,
                account.id,
                "first@unit.example",
                {
                  plan: "team",
                },
              ),
            ),
          );
          return {
            refusal,
            statements: gated.trace.slice(mark).map((entry) => entry.member),
          };
        });
        const afterRefusal = await observeState(
          store,
          ["first@unit.example"],
          [],
        );
        // Outside a transaction the update opens its own, which is its unit.
        const outside = refusalCode(
          await settle(
            moveAccount(
              narrowed.nodes.UnitAccount,
              verb,
              account.id,
              "first@unit.example",
              {
                plan: "team",
              },
            ),
          ),
        );

        expect({
          inside,
          afterRefusal,
          outside,
          afterOutside: await observeState(store, ["first@unit.example"], []),
        }).toEqual({
          inside: {
            refusal: "ConfigurationError:SET_UPDATE_UNIT_UNAVAILABLE",
            statements: [],
          },
          afterRefusal: {
            rows: [[account.id, "first@unit.example", "free", 1]],
            claims: { "first@unit.example": account.id },
            hits: {},
          },
          outside: "resolved",
          afterOutside: {
            rows: [[account.id, "first@unit.example", "team", 2]],
            claims: { "first@unit.example": account.id },
            hits: {},
          },
        });
      });

      it("refuses a statement over the bound-parameter budget before anything is written or reserved", async () => {
        const store = await context.createStore(unitGraph);
        const moved = await store.nodes.UnitAccount.create(
          { email: "old@unit.example", plan: "free", bio: "giraffe" },
          { id: "moved" },
        );
        // The key the update moves onto is held by a soft-deleted node, which a
        // get-or-create of that key resurrects under its original id.
        const tombstoned = await store.nodes.UnitAccount.create(
          { email: "resting@unit.example", plan: "free", bio: "otter" },
          { id: "tombstoned" },
        );
        await store.nodes.UnitAccount.delete(tombstoned.id);
        // The budget is the transaction target's: the statement runs there.
        const budgeted = createStore(
          unitGraph,
          decorateTransactions(store.backend, (target) =>
            deriveBackend(target, {
              capabilities: { ...target.capabilities, maxBindParameters: 1 },
            }),
          ),
        );

        const outcome = await budgeted.transactionWithReceipt(async (tx) =>
          settle(
            moveAccount(
              tx.nodes.UnitAccount,
              verb,
              moved.id,
              "old@unit.example",
              {
                email: "resting@unit.example",
              },
            ),
          ),
        );
        const state = await observeState(
          store,
          ["old@unit.example", "resting@unit.example"],
          [],
        );
        const resurrected =
          await store.nodes.UnitAccount.getOrCreateByConstraint(
            UNIT_EMAIL_UNIQUE.name,
            { email: "resting@unit.example", plan: "free", bio: "otter" },
          );

        expect({
          refusal: refusalCode(outcome.result),
          receiptTotal: outcome.receipt.writes.total,
          state,
          resurrected: [resurrected.action, resurrected.node.id],
        }).toEqual({
          refusal: "ConfigurationError:SET_UPDATE_BIND_BUDGET_EXCEEDED",
          receiptTotal: 0,
          state: {
            rows: [[moved.id, "old@unit.example", "free", 1]],
            claims: {
              "old@unit.example": moved.id,
              "resting@unit.example": undefined,
            },
            hits: {},
          },
          // As it does when no set update was attempted.
          resurrected: ["resurrected", tombstoned.id],
        });
      });
    });

    // A transaction the caller opened and handed to TypeGraph is bound by the
    // bundled adapter too, so the update compiles TypeGraph's statement there
    // and is held to that transaction's budget.
    it.for(SET_UPDATE_VERBS)(
      "%s on an adopted transaction refuses a statement over its bound-parameter budget before any statement",
      async (verb) => {
        const root = context.getBackend();
        const budgetedRoot = deriveBackend(root, {
          adoptTransaction: (native: unknown) => {
            const target = root.adoptTransaction(native);
            return deriveBackend(target, {
              capabilities: { ...target.capabilities, maxBindParameters: 1 },
            });
          },
        });
        const [store] = await createAdapterStoreWithSchema(
          unitGraph,
          budgetedRoot,
        );
        const moved = await store.nodes.UnitAccount.create(
          { email: "old@unit.example", plan: "free", bio: "giraffe" },
          { id: "moved" },
        );

        const outcome = await root.transactionWithNative(
          async (_target, native) =>
            settle(
              moveAccount(
                store.withTransaction(native).nodes.UnitAccount,
                verb,
                moved.id,
                "old@unit.example",
                { email: "new@unit.example" },
              ),
            ),
        );

        expect({
          refusal: refusalCode(outcome),
          state: await observeState(
            store,
            ["old@unit.example", "new@unit.example"],
            [],
          ),
        }).toEqual({
          refusal: "ConfigurationError:SET_UPDATE_BIND_BUDGET_EXCEEDED",
          state: {
            rows: [[moved.id, "old@unit.example", "free", 1]],
            claims: {
              "old@unit.example": moved.id,
              "new@unit.example": undefined,
            },
            hits: {},
          },
        });
      },
    );

    // A BEFORE UPDATE trigger that rewrites the unique value: the statement
    // returns what it stored, so the claims describe the stored value. SQLite
    // triggers cannot assign NEW, so this is PostgreSQL's case.
    it.for(SET_UPDATE_VERBS)(
      "control: %s claims the unique value a BEFORE UPDATE trigger stored, so a duplicate of the stored value is refused",
      async (verb, testContext) => {
        const store = await context.createStore(unitGraph);
        if (store.backend.dialect !== "postgres") testContext.skip();
        const account = await store.nodes.UnitAccount.create(
          { email: "first@unit.example", plan: "free", bio: "giraffe" },
          { id: "account" },
        );
        const executeDdl = requireDefined(store.backend.executeDdl);
        const nodesTable = `"${requireDefined(store.backend.tableNames).nodes}"`;
        await executeDdl(
          `CREATE FUNCTION tg_unit_rewrite_fn() RETURNS trigger LANGUAGE plpgsql AS $$
           BEGIN
             NEW.props := jsonb_set(NEW.props::jsonb, '{email}', '"rewritten@unit.example"')::text;
             RETURN NEW;
           END $$`,
        );
        await executeDdl(
          `CREATE TRIGGER tg_unit_rewrite BEFORE UPDATE ON ${nodesTable}
           FOR EACH ROW WHEN (OLD.graph_id = '${unitGraph.id}')
           EXECUTE FUNCTION tg_unit_rewrite_fn()`,
        );
        try {
          const outcome = await store.transactionWithReceipt(async (tx) =>
            settle(
              moveAccount(
                tx.nodes.UnitAccount,
                verb,
                account.id,
                "first@unit.example",
                {
                  email: "second@unit.example",
                },
              ),
            ),
          );
          const state = await observeState(
            store,
            [
              "first@unit.example",
              "second@unit.example",
              "rewritten@unit.example",
            ],
            [],
          );
          const duplicate = refusalCode(
            await settle(
              store.nodes.UnitAccount.create({
                email: "rewritten@unit.example",
                plan: "free",
                bio: "duplicate",
              }),
            ),
          );
          expect({
            refusal: refusalCode(outcome.result),
            state,
            duplicate,
          }).toEqual({
            refusal: "resolved",
            state: {
              rows: [[account.id, "rewritten@unit.example", "free", 2]],
              claims: {
                "first@unit.example": undefined,
                "second@unit.example": undefined,
                "rewritten@unit.example": account.id,
              },
              hits: {},
            },
            duplicate: "UniquenessError:UNIQUENESS_VIOLATION",
          });
        } finally {
          await executeDdl(`DROP TRIGGER tg_unit_rewrite ON ${nodesTable}`);
          await executeDdl(`DROP FUNCTION tg_unit_rewrite_fn()`);
        }
      },
    );
  });

  // Hazards main has, which a rollback unit around the set update does not
  // close. Each is pinned at what it commits today; see the defect drafts
  // named by each label.
  describe("hazards outside the set update's unit (pinned)", () => {
    const lane = { driver: context.driver };

    it("a SQLite AFTER UPDATE trigger that rewrites the unique value after RETURNING leaves the stored value unclaimed", async (testContext) => {
      const store = await context.createStore(unitGraph);
      if (store.backend.dialect !== "sqlite") testContext.skip();
      const account = await store.nodes.UnitAccount.create(
        { email: "first@unit.example", plan: "free", bio: "giraffe" },
        { id: "account" },
      );
      const executeDdl = requireDefined(store.backend.executeDdl);
      const nodesTable = `"${requireDefined(store.backend.tableNames).nodes}"`;
      await executeDdl(
        `CREATE TRIGGER tg_unit_after AFTER UPDATE ON ${nodesTable}
         WHEN NEW.graph_id = '${unitGraph.id}'
           AND json_extract(NEW.props, '$.email') = 'second@unit.example'
         BEGIN
           UPDATE ${nodesTable}
           SET props = json_set(props, '$.email', 'rewritten@unit.example')
           WHERE graph_id = NEW.graph_id AND kind = NEW.kind AND id = NEW.id;
         END`,
      );
      try {
        const refusal = refusalCode(
          await settle(
            store.nodes.UnitAccount.updateWhere({
              patch: { email: "second@unit.example" },
              where: (candidate) => candidate.id.eq(account.id),
            }),
          ),
        );
        const state = await observeState(
          store,
          ["second@unit.example", "rewritten@unit.example"],
          [],
        );
        const duplicate = refusalCode(
          await settle(
            store.nodes.UnitAccount.create({
              email: "rewritten@unit.example",
              plan: "free",
              bio: "duplicate",
            }),
          ),
        );
        expectObservation({
          lane,
          observed: { refusal, state, duplicate },
          correct: {
            refusal: "resolved",
            state: {
              rows: [[account.id, "rewritten@unit.example", "free", 2]],
              claims: {
                "second@unit.example": undefined,
                "rewritten@unit.example": account.id,
              },
              hits: {},
            },
            duplicate: "UniquenessError:UNIQUENESS_VIOLATION",
          },
          defects: [
            {
              label:
                "set update claims the RETURNING value an AFTER trigger replaced",
              on: { driver: ["better-sqlite3", "libsql"] },
              today: {
                refusal: "resolved",
                state: {
                  rows: [[account.id, "rewritten@unit.example", "free", 2]],
                  claims: {
                    "second@unit.example": account.id,
                    "rewritten@unit.example": undefined,
                  },
                  hits: {},
                },
                duplicate: "resolved",
              },
            },
          ],
        });
      } finally {
        await executeDdl(`DROP TRIGGER tg_unit_after`);
      }
    });
  });

  // Two transaction contexts adopted over one native transaction: a create
  // through the second while the first context's set update holds its unit
  // open would land inside that unit's savepoint, and its reported success
  // would be erased by the unit's rollback. The unit is owned by the native
  // transaction, so the create is refused before any statement, on a
  // caller-begun better-sqlite3 transaction too: adoptions handed one
  // connection-level handle object share that transaction's state.
  describe("a set update's unit seen from a second transaction context", () => {
    for (const callerBegun of [false, true]) {
      const begun = callerBegun ? "a caller-begun" : "an engine-opened";
      it
        .runIf(!callerBegun || context.driver === "better-sqlite3")
        .for(SET_UPDATE_VERBS)(
        `%s on ${begun} transaction: a create through the second context is refused before any statement, and keeps no reported success the unit erases`,
        async (verb) => {
          const root = context.getBackend();
          const reached = createGate();
          const release = createGate();
          let parked = false;
          const gated = gatedBackend(root, {
            adoptions: true,
            after: {
              [verb === "updateWhere" ? "updateNodeSet" : "compareAndSetNode"]:
                async () => {
                  if (parked) return;
                  parked = true;
                  reached.open();
                  await release.opened;
                },
              // The update fails after its statement, so its unit rolls back.
              hardDeleteUniquesByNodeIds: () =>
                Promise.reject(new Error("injected failure after the update")),
            },
          });
          const [store] = await createAdapterStoreWithSchema(
            unitGraph,
            gated.backend as AdapterBackend<unknown>,
          );
          const account = await store.nodes.UnitAccount.create(
            { email: "first@unit.example", plan: "free", bio: "giraffe" },
            { id: "account" },
          );
          const observed = await inCallerTransaction(
            context,
            root,
            callerBegun,
            async (native) => {
              const first = store.withTransaction(native);
              const second = store.withTransaction(native);
              const update = settle(
                moveAccount(
                  first.nodes.UnitAccount,
                  verb,
                  account.id,
                  "first@unit.example",
                  { email: "second@unit.example" },
                ),
              );
              await reached.opened;
              const mark = gated.trace.length;
              const sibling = await refusalOf(
                second.nodes.UnitAccount.create(
                  { email: "sibling@unit.example", plan: "free", bio: "otter" },
                  { id: "sibling" },
                ),
              );
              const siblingStatements = statementsMentioning(
                gated.trace.slice(mark),
                "sibling",
              ).length;
              release.open();
              return {
                update: refusalCode(await update),
                sibling,
                siblingStatements,
              };
            },
          );
          expectObservation({
            lane: { driver: context.driver },
            observed: {
              ...observed,
              state: await observeState(
                store,
                ["first@unit.example", "sibling@unit.example"],
                [],
              ),
            },
            correct: {
              update: "Error:injected failure after the update",
              sibling: SAVEPOINT_OPEN_REFUSAL,
              siblingStatements: 0,
              state: {
                rows: [[account.id, "first@unit.example", "free", 1]],
                claims: {
                  "first@unit.example": account.id,
                  "sibling@unit.example": undefined,
                },
                hits: {},
              },
            },
          });
        },
      );
    }
  });

  // On a revision-tracked store without history, a write on a native
  // transaction handed to TypeGraph advances the revision clock in the
  // write's own frame. A write that runs as one rollback unit (a set update, a
  // node or edge bulkHardDelete) takes that advance inside its unit, so a clock
  // write that fails rolls back the rows it would have stamped, and a caller
  // that catches the failure and commits keeps none of the write. A plain
  // create has no unit, so its failed advance dooms the native transaction:
  // every later call is refused, and the owner rolls back as the docs
  // instruct. Either way nothing of the failed write commits.
  describe("a write's revision-clock advance is inside its unit, or its failure dooms the transaction", () => {
    const CALLS = [
      ...SET_UPDATE_VERBS,
      "bulkHardDelete",
      "edgeBulkHardDelete",
      "create",
    ] as const;

    it.for(CALLS)(
      "%s whose clock write fails inside an adopted transaction leaves nothing committed",
      async (call) => {
        const root = context.getBackend();
        const failingClock = deriveBackend(root, {
          adoptTransaction: (native: unknown) => {
            const target = root.adoptTransaction(native);
            const executeStatement = requireDefined(target.executeStatement);
            return deriveBackend(target, {
              executeStatement: (statement) =>
                (
                  JSON.stringify(statement).includes(
                    "revision = excluded.revision",
                  )
                ) ?
                  Promise.reject(new Error("clock refused"))
                : executeStatement(statement),
            });
          },
        });
        const [store] = await createAdapterStoreWithSchema(
          clockGraph,
          failingClock,
          { revisionTracking: true },
        );
        const account = await store.nodes.UnitAccount.create(
          { email: "first@unit.example", plan: "free", bio: "giraffe" },
          { id: "account" },
        );
        const peer = await store.nodes.UnitAccount.create(
          { email: "peer@unit.example", plan: "free", bio: "otter" },
          { id: "peer" },
        );
        const link = await store.edges.unitLink.create(account, peer, {});
        const loose = await store.nodes.UnitAccount.create(
          { email: "loose@unit.example", plan: "free", bio: "heron" },
          { id: "loose" },
        );
        const before = await store.revisionNow();

        let failure: unknown;
        const ended = await root
          .transactionWithNative(async (_target, native) => {
            const adopted = store.withTransaction(native);
            const accounts = adopted.nodes.UnitAccount;
            failure = await settle(
              call === "create" ?
                accounts.create(
                  { email: "second@unit.example", plan: "free", bio: "otter" },
                  { id: "second" },
                )
              : call === "bulkHardDelete" ? accounts.bulkHardDelete([loose.id])
              : call === "edgeBulkHardDelete" ?
                adopted.edges.unitLink.bulkHardDelete([link.id])
              : moveAccount(accounts, call, account.id, "first@unit.example", {
                  email: "second@unit.example",
                }),
            );
            const later = await settle(accounts.getById(account.id));
            const laterCall =
              (
                later instanceof TypeGraphError &&
                later.code === "TRANSACTION_DOOMED" &&
                later.cause === failure
              ) ?
                "doomed"
              : refusalCode(later);
            // The owner rolls back once a call has raised the doomed error, as
            // the docs instruct, and commits otherwise.
            if (laterCall === "doomed") {
              throw Object.assign(new Error("owner rolls back"), { laterCall });
            }
            return { laterCall, ended: "committed" };
          })
          .catch((error: unknown) => {
            if (!(error instanceof Error) || !("laterCall" in error)) {
              throw error;
            }
            return { laterCall: error.laterCall, ended: "rolled back" };
          });

        const links = await store.edges.unitLink.find();
        expect({
          caught: refusalCode(failure),
          ...ended,
          revisionAdvanced: (await store.revisionNow()) !== before,
          edges: links.map((edge) => edge.id),
          state: await observeState(
            store as unknown as UnitStore,
            ["first@unit.example", "second@unit.example"],
            [],
            clockGraph.id,
          ),
        }).toEqual({
          caught: "Error:clock refused",
          ...(call === "create" ?
            { laterCall: "doomed", ended: "rolled back" }
          : { laterCall: "resolved", ended: "committed" }),
          revisionAdvanced: false,
          edges: [link.id],
          state: {
            rows: [
              [account.id, "first@unit.example", "free", 1],
              [loose.id, "loose@unit.example", "free", 1],
              [peer.id, "peer@unit.example", "free", 1],
            ],
            claims: {
              "first@unit.example": account.id,
              "second@unit.example": undefined,
            },
            hits: {},
          },
        });
      },
    );
  });

  // An adopted merge apply runs its child writes inside its own unit. A child
  // write's failed clock advance propagates to that unit, whose rollback
  // takes the write back, so the transaction is not doomed: the owner's
  // later calls run, and its commit keeps nothing of the merge.
  it("an adopted merge apply whose child write's clock advance fails rolls back whole and leaves the transaction usable", async () => {
    const root = context.getBackend();
    const failingClock = deriveBackend(root, {
      adoptTransaction: (native: unknown) => {
        const target = root.adoptTransaction(native);
        const executeStatement = requireDefined(target.executeStatement);
        return deriveBackend(target, {
          executeStatement: (statement) =>
            JSON.stringify(statement).includes("revision = excluded.revision") ?
              Promise.reject(new Error("clock refused"))
            : executeStatement(statement),
        });
      },
    });
    const [store] = await createAdapterStoreWithSchema(
      clockGraph,
      failingClock,
      { revisionTracking: true },
    );
    const account = await store.nodes.UnitAccount.create(
      { email: "first@unit.example", plan: "free", bio: "giraffe" },
      { id: "account" },
    );
    const source = unwrap(
      await branch(store, () => context.createIsolatedBackend(), {
        id: asBranchId("clock-merge"),
      }),
    );
    await source.store.nodes.UnitAccount.create(
      { email: "merged@unit.example", plan: "free", bio: "heron" },
      { id: "merged" },
    );
    const artifact = unwrap(await planMerge(store, [source]));
    const before = await store.revisionNow();

    const observed = await root.transactionWithNative(async (_target, native) =>
      store.withRecordedTransaction(native, async (tx) => {
        const merge = await settle(
          applyMergePlanInTransaction(store, tx, artifact),
        );
        const later = await settle(tx.nodes.UnitAccount.getById(account.id));
        return {
          merge: refusalCode(merge),
          cause: refusalCode(merge instanceof Error ? merge.cause : undefined),
          later: refusalCode(later),
        };
      }),
    );

    const rows = await store.nodes.UnitAccount.find();
    expect({
      observed: observed.result,
      receiptTotal: observed.receipt.writes.total,
      revisionAdvanced: (await store.revisionNow()) !== before,
      rows: rows.map((row) => row.id),
    }).toEqual({
      observed: {
        merge: "MergeError:GRAPH_MERGE_ERROR",
        cause: "Error:clock refused",
        later: "resolved",
      },
      receiptTotal: 0,
      revisionAdvanced: false,
      rows: [account.id],
    });
  });

  // The refusals the frame's target decides — a claim member the target
  // lacks, a statement over the target's bind budget — come before the frame
  // takes any fence, so a refused update sends nothing to the transaction.
  describe("a set update's target refusals come before the frame's first statement", () => {
    const MISSING_MEMBERS = [
      ["checkUniqueBatch", "RESOLVED_NODE_UNIQUENESS_UNSUPPORTED"],
      ["hardDeleteUniquesByNodeIds", "SET_UPDATE_UNIQUENESS_UNSUPPORTED"],
      ["insertUniqueBatch", "SET_UPDATE_UNIQUENESS_UNSUPPORTED"],
    ] as const;
    const RECEIVERS = ["the store", "store.transaction()"] as const;

    for (const receiver of RECEIVERS) {
      for (const [member, code] of MISSING_MEMBERS) {
        it.for(SET_UPDATE_VERBS)(
          `%s on ${receiver}, on a transaction target without ${member}, refuses with ${code} and no statement`,
          async (verb) => {
            const store = await context.createStore(unitGraph);
            const account = await store.nodes.UnitAccount.create(
              { email: "first@unit.example", plan: "free", bio: "giraffe" },
              { id: "account" },
            );
            const gated = gatedBackend(
              decorateTransactions(store.backend, (target) =>
                projectBackendWithout(target, [member]),
              ),
              {},
            );
            // Schema-managed, so the frame takes its schema fence first.
            const [narrowed] = await createStoreWithSchema(
              unitGraph,
              gated.backend,
            );
            const update = (accounts: UnitAccounts) =>
              moveAccount(accounts, verb, account.id, "first@unit.example", {
                email: "second@unit.example",
              });

            let statements: readonly string[] = [];
            let refusal: string;
            if (receiver === "the store") {
              const mark = gated.trace.length;
              refusal = refusalCode(
                await settle(update(narrowed.nodes.UnitAccount)),
              );
              statements = gated.trace.slice(mark).map((call) => call.member);
            } else {
              refusal = await narrowed.transaction(async (tx) => {
                const mark = gated.trace.length;
                const outcome = refusalCode(
                  await settle(update(tx.nodes.UnitAccount)),
                );
                statements = gated.trace.slice(mark).map((call) => call.member);
                return outcome;
              });
            }

            expect({
              refusal,
              statements,
              state: await observeState(store, ["first@unit.example"], []),
            }).toEqual({
              refusal: `ConfigurationError:${code}`,
              statements: [],
              state: {
                rows: [[account.id, "first@unit.example", "free", 1]],
                claims: { "first@unit.example": account.id },
                hits: {},
              },
            });
          },
        );
      }

      // The budget is the transaction target's, the port the statement runs
      // on, and the count is the compiled statement's: a `null` expectation
      // binds what its predicate binds (nothing on SQLite), and the patch and
      // the statement's own parameters count. A statement at exactly the
      // budget runs; one parameter over it is refused with nothing sent.
      it.for(SET_UPDATE_VERBS)(
        `%s on ${receiver} runs at exactly the executing port's bind budget and is refused one parameter over it`,
        async (verb) => {
          const store = await context.createStore(budgetGraph);
          const item = await store.nodes.BudgetItem.create(
            {
              label: "before",
              ...Object.fromEntries(
                // eslint-disable-next-line unicorn/no-null -- stored nulls a null expectation matches.
                BUDGET_NULLABLE_FIELDS.map((field) => [field, null]),
              ),
            },
            { id: "item" },
          );
          let budget: number | undefined;
          let captured: NodeSetUpdateBindingParams | undefined;
          const gated = gatedBackend(
            decorateTransactions(store.backend, (target) => {
              const updateNodeSet = requireDefined(target.updateNodeSet);
              const compareAndSetNode = requireDefined(
                target.compareAndSetNode,
              );
              return deriveBackend(target, {
                capabilities:
                  budget === undefined ?
                    target.capabilities
                  : { ...target.capabilities, maxBindParameters: budget },
                updateNodeSet: (params) => {
                  captured = params;
                  return updateNodeSet(params);
                },
                compareAndSetNode: (params) => {
                  captured = params;
                  return compareAndSetNode(params);
                },
              });
            }),
            {},
          );
          const budgeted = createStore(budgetGraph, gated.backend);
          const run = async (label: string) => {
            const call = (items: typeof budgeted.nodes.BudgetItem) =>
              verb === "updateWhere" ?
                items.updateWhere({
                  patch: { label, first: label, second: label },
                  where: (candidate) => candidate.id.eq(item.id),
                })
              : items.compareAndSet(item.id, {
                  expected: Object.fromEntries(
                    // eslint-disable-next-line unicorn/no-null -- a null expectation is the case.
                    BUDGET_NULLABLE_FIELDS.map((field) => [field, null]),
                  ),
                  patch: { label },
                });
            if (receiver === "the store") {
              const mark = gated.trace.length;
              const outcome = refusalCode(
                await settle(call(budgeted.nodes.BudgetItem)),
              );
              return {
                outcome,
                statements: gated.trace.length - mark,
              };
            }
            return budgeted.transaction(async (tx) => {
              const mark = gated.trace.length;
              const outcome = refusalCode(
                await settle(call(tx.nodes.BudgetItem)),
              );
              return { outcome, statements: gated.trace.length - mark };
            });
          };
          // Learn the statement's count from a run with no budget.
          const probe = await run("probe");
          expect(probe.outcome).toBe("resolved");
          const count = nodeSetUpdateBindParameterCount(
            store.backend.dialect,
            requireDefined(captured),
          );

          budget = count - 1;
          const over = await run("over");
          const afterOver = await store.nodes.BudgetItem.getById(item.id);
          budget = count;
          const exact = await run("exact");
          const afterExact = await store.nodes.BudgetItem.getById(item.id);

          expect({
            over: over.outcome,
            overStatements: over.statements,
            afterOver: afterOver?.label,
            exact: exact.outcome,
            afterExact: afterExact?.label,
          }).toEqual({
            over: "ConfigurationError:SET_UPDATE_BIND_BUDGET_EXCEEDED",
            overStatements: 0,
            afterOver: "probe",
            exact: "resolved",
            afterExact: "exact",
          });
        },
      );
    }

    // A port TypeGraph did not create compiles a statement of its own, which
    // TypeGraph's count does not describe: its advertised budget is left to
    // its own engine rather than refused on TypeGraph's count.
    it.for(SET_UPDATE_VERBS)(
      "%s on a custom transaction port is not refused on TypeGraph's statement count",
      async (verb) => {
        const store = await context.createStore(unitGraph);
        const account = await store.nodes.UnitAccount.create(
          { email: "first@unit.example", plan: "free", bio: "giraffe" },
          { id: "account" },
        );
        const custom = createStore(
          unitGraph,
          deriveBackend(projectGraphBackend(store.backend), {
            transaction: (run, options) =>
              store.backend.transaction(
                (target) =>
                  run(
                    // Not derived through `deriveBackend`: a wrapper of the
                    // caller's own, so the target carries no first-party mark.
                    new Proxy(target, {
                      get(source, property, receiver): unknown {
                        return property === "capabilities" ?
                            { ...source.capabilities, maxBindParameters: 1 }
                          : Reflect.get(source, property, receiver);
                      },
                    }),
                  ),
                options,
              ),
          }),
        );
        const outcome = await custom.transaction(async (tx) =>
          refusalCode(
            await settle(
              moveAccount(
                tx.nodes.UnitAccount,
                verb,
                account.id,
                "first@unit.example",
                { plan: "team" },
              ),
            ),
          ),
        );
        expect({
          outcome,
          state: await observeState(store, ["first@unit.example"], []),
        }).toEqual({
          outcome: "resolved",
          state: {
            rows: [[account.id, "first@unit.example", "team", 2]],
            claims: { "first@unit.example": account.id },
            hits: {},
          },
        });
      },
    );
  });

  // A unit whose savepoint cannot be rolled back has left statements of a
  // call reported as failed applied. The savepoint owner dooms the native
  // transaction: every later call on it, and the commit TypeGraph owns, raise
  // TransactionDoomedError with the recovery failure as the cause, so a
  // caller that caught the failure cannot commit what the unit left.
  describe("a unit whose savepoint cannot be rolled back dooms its transaction", () => {
    const UNIT_CALLS = ["updateWhere", "bulkHardDelete"] as const;

    it("on a caller-owned transaction, refuses every later call through the failed context, a second context and a new adoption, and the owner's rollback keeps nothing", async () => {
      const root = context.getBackend();
      const failingRoot = deriveBackend(root, {
        adoptTransaction: (native: unknown) =>
          refuseSavepointRollback(root.adoptTransaction(native)),
      });
      const [store] = await createAdapterStoreWithSchema(
        unitGraph,
        failingRoot,
      );
      const moved = await store.nodes.UnitAccount.create(
        { email: "old@unit.example", plan: "free", bio: "giraffe" },
        { id: "moved" },
      );
      const holder = await store.nodes.UnitAccount.create(
        { email: "taken@unit.example", plan: "free", bio: "otter" },
        { id: "holder" },
      );

      const outcome = await root
        .transactionWithNative(async (_target, native) => {
          const first = store.withTransaction(native);
          const second = store.withTransaction(native);
          const unitFailure = await settle(
            first.nodes.UnitAccount.updateWhere({
              patch: { email: "taken@unit.example" },
              where: (candidate) => candidate.id.eq(moved.id),
            }),
          );
          const doomedBy = (outcome: unknown) =>
            (
              outcome instanceof TypeGraphError &&
              outcome.code === "TRANSACTION_DOOMED" &&
              outcome.cause === unitFailure
            ) ?
              "doomed"
            : refusalCode(outcome);
          let newAdoption: unknown = "adopted";
          try {
            store.withTransaction(native);
          } catch (error) {
            newAdoption = error;
          }
          const refusals = {
            unitFailure: refusalCode(unitFailure),
            firstWrite: doomedBy(
              await settle(
                first.nodes.UnitAccount.create(
                  { email: "later@unit.example", plan: "free", bio: "otter" },
                  { id: "later" },
                ),
              ),
            ),
            firstRead: doomedBy(
              await settle(first.nodes.UnitAccount.getById(holder.id)),
            ),
            secondWrite: doomedBy(
              await settle(
                second.nodes.UnitAccount.bulkHardDelete([holder.id]),
              ),
            ),
            secondRead: doomedBy(
              await settle(second.nodes.UnitAccount.count()),
            ),
            newAdoption: doomedBy(newAdoption),
          };
          // TypeGraph cannot roll back a transaction it does not own; its
          // owner does, as the docs instruct.
          throw Object.assign(new Error("owner rolls back"), { refusals });
        })
        .then(
          () => "committed",
          (error: unknown) =>
            error instanceof Error && "refusals" in error ?
              error.refusals
            : error,
        );

      expect({
        outcome,
        state: await observeState(
          store,
          ["old@unit.example", "taken@unit.example", "later@unit.example"],
          [],
        ),
      }).toEqual({
        outcome: {
          unitFailure:
            "SavepointRecoveryFailure:A TypeGraph savepoint could not be restored after its scope failed.",
          firstWrite: "doomed",
          firstRead: "doomed",
          secondWrite: "doomed",
          secondRead: "doomed",
          newAdoption: "doomed",
        },
        state: {
          rows: [
            [holder.id, "taken@unit.example", "free", 1],
            [moved.id, "old@unit.example", "free", 1],
          ],
          claims: {
            "old@unit.example": moved.id,
            "taken@unit.example": holder.id,
            "later@unit.example": undefined,
          },
          hits: {},
        },
      });
    });

    // A transaction the caller begins on better-sqlite3 is identified by its
    // connection, which outlives it: the doom belongs to that transaction,
    // and the next transaction on the connection adopts and writes normally.
    it("a doomed caller-begun transaction does not doom the next transaction on the same connection", async (testContext) => {
      if (context.driver !== "better-sqlite3") testContext.skip();
      const root = context.getBackend();
      const failingRoot = deriveBackend(root, {
        adoptTransaction: (native: unknown) =>
          refuseSavepointRollback(root.adoptTransaction(native)),
      });
      const [store] = await createAdapterStoreWithSchema(
        unitGraph,
        failingRoot,
      );
      const moved = await store.nodes.UnitAccount.create(
        { email: "old@unit.example", plan: "free", bio: "giraffe" },
        { id: "moved" },
      );
      await store.nodes.UnitAccount.create(
        { email: "taken@unit.example", plan: "free", bio: "otter" },
        { id: "holder" },
      );

      const doomed = await inCallerTransaction(
        context,
        root,
        true,
        async (native) => {
          const adopted = store.withTransaction(native).nodes.UnitAccount;
          const failure = await settle(
            adopted.updateWhere({
              patch: { email: "taken@unit.example" },
              where: (candidate) => candidate.id.eq(moved.id),
            }),
          );
          const later = await settle(adopted.getById(moved.id));
          // The owner rolls back, as the docs instruct.
          throw Object.assign(new Error("owner rolls back"), {
            observed: {
              failure: refusalCode(failure),
              later: refusalCode(later),
            },
          });
        },
      ).catch((error: unknown) =>
        error instanceof Error && "observed" in error ? error.observed : error,
      );
      const next = await inCallerTransaction(context, root, true, (native) =>
        settle(
          store
            .withTransaction(native)
            .nodes.UnitAccount.create(
              { email: "next@unit.example", plan: "free", bio: "heron" },
              { id: "next" },
            ),
        ).then((outcome) => refusalCode(outcome)),
      );
      const rows = await store.nodes.UnitAccount.find();

      expect({
        doomed,
        next,
        rows: rows.map((row) => row.id).toSorted(),
      }).toEqual({
        doomed: {
          failure:
            "SavepointRecoveryFailure:A TypeGraph savepoint could not be restored after its scope failed.",
          later: "TransactionDoomedError:TRANSACTION_DOOMED",
        },
        next: "resolved",
        rows: ["holder", "moved", "next"],
      });
    });

    it("refuses tx.measure() on a doomed transaction before its callback runs", async () => {
      const store = await context.createStore(unitGraph);
      const moved = await store.nodes.UnitAccount.create(
        { email: "old@unit.example", plan: "free", bio: "giraffe" },
        { id: "moved" },
      );
      await store.nodes.UnitAccount.create(
        { email: "taken@unit.example", plan: "free", bio: "otter" },
        { id: "holder" },
      );
      const failing = createStore(
        unitGraph,
        decorateTransactions(store.backend, (target) =>
          refuseSavepointRollback(target),
        ),
      );
      let callback = "not run";
      let measured: unknown;
      let unitFailure: unknown;
      await settle(
        failing.transactionWithReceipt(async (tx) => {
          unitFailure = await settle(
            tx.nodes.UnitAccount.updateWhere({
              patch: { email: "taken@unit.example" },
              where: (candidate) => candidate.id.eq(moved.id),
            }),
          );
          measured = await settle(
            tx.measure(() => {
              callback = "ran";
              return Promise.resolve();
            }),
          );
        }),
      );

      expect({
        measured:
          (
            measured instanceof TypeGraphError &&
            measured.code === "TRANSACTION_DOOMED" &&
            measured.cause === unitFailure
          ) ?
            "doomed"
          : refusalCode(measured),
        callback,
      }).toEqual({ measured: "doomed", callback: "not run" });
    });

    it("rolls back a transaction a call opened for itself when its work catches the failure and returns", async () => {
      const store = await context.createStore(unitGraph);
      const failing = decorateTransactions(store.backend, (target) =>
        refuseSavepointRollback(target),
      );
      const statements = statementExecutionVerdict(failing);
      if (!statements.supported) throw new Error("needs statement execution");
      let unitFailure: unknown;
      const outcome = await openRootTransaction(failing, async (session) => {
        const operation = enterOperation(session);
        await operation.backend.insertNode({
          graphId: unitGraph.id,
          kind: "UnitAccount",
          id: "before-unit",
          props: { email: "before@unit.example", plan: "free", bio: "a" },
        });
        unitFailure = await settle(
          runRecordedTransactionSavepoint(
            operation,
            operation.backend,
            statements,
            "test_failing_unit",
            async () => {
              await operation.backend.insertNode({
                graphId: unitGraph.id,
                kind: "UnitAccount",
                id: "inside-unit",
                props: { email: "inside@unit.example", plan: "free", bio: "b" },
              });
              throw new Error("unit failed after its write");
            },
          ),
        );
        return "returned normally";
      }).then(
        (value) => value,
        (error: unknown) =>
          (
            error instanceof TypeGraphError &&
            error.code === "TRANSACTION_DOOMED" &&
            error.cause === unitFailure
          ) ?
            "doomed"
          : refusalCode(error),
      );

      const rows = await store.nodes.UnitAccount.find();
      expect({
        unitFailure: refusalCode(unitFailure),
        outcome,
        rows: rows.map((row) => row.id),
      }).toEqual({
        unitFailure:
          "SavepointRecoveryFailure:A TypeGraph savepoint could not be restored after its scope failed.",
        outcome: "doomed",
        rows: [],
      });
    });

    it.for(UNIT_CALLS)(
      "%s: later calls and the commit raise TransactionDoomedError, and nothing of the unit commits",
      async (unitCall) => {
        const store = await context.createStore(unitGraph);
        const moved = await store.nodes.UnitAccount.create(
          { email: "old@unit.example", plan: "free", bio: "giraffe" },
          { id: "moved" },
        );
        const holder = await store.nodes.UnitAccount.create(
          { email: "taken@unit.example", plan: "free", bio: "otter" },
          { id: "holder" },
        );
        const failing = createStore(
          unitGraph,
          decorateTransactions(store.backend, (target) => {
            // The set update is refused after its statement (a key another
            // writer took); the hard delete fails after its row delete.
            const blind = probeBlindUntilPurge(target, "taken@unit.example");
            const executeStatement = requireDefined(target.executeStatement);
            const hardDeleteNodesBatch = requireDefined(
              target.hardDeleteNodesBatch,
            );
            return deriveBackend(blind, {
              executeStatement: (statement) =>
                JSON.stringify(statement).includes("ROLLBACK TO SAVEPOINT") ?
                  Promise.reject(new Error("rollback refused by the port"))
                : executeStatement(statement),
              hardDeleteNodesBatch: async (params) => {
                await hardDeleteNodesBatch(params);
                throw new Error("injected failure after the delete");
              },
            });
          }),
        );

        let unitFailure: unknown;
        let laterRead: unknown;
        let laterWrite: unknown;
        const committed = await settle(
          failing.transaction(async (tx) => {
            unitFailure = await settle(
              unitCall === "updateWhere" ?
                tx.nodes.UnitAccount.updateWhere({
                  patch: { email: "taken@unit.example" },
                  where: (candidate) => candidate.id.eq(moved.id),
                })
              : tx.nodes.UnitAccount.bulkHardDelete([moved.id]),
            );
            laterRead = await settle(tx.nodes.UnitAccount.getById(holder.id));
            laterWrite = await settle(
              tx.nodes.UnitAccount.create(
                { email: "later@unit.example", plan: "free", bio: "otter" },
                { id: "later" },
              ),
            );
          }),
        );

        const doomedBy = (outcome: unknown) =>
          outcome instanceof TypeGraphError &&
          outcome.code === "TRANSACTION_DOOMED" &&
          outcome.cause === unitFailure;
        expect({
          unitFailure:
            unitFailure instanceof Error ? unitFailure.name : unitFailure,
          laterRead: doomedBy(laterRead) ? "doomed" : laterRead,
          laterWrite: doomedBy(laterWrite) ? "doomed" : laterWrite,
          committed: doomedBy(committed) ? "doomed" : committed,
          state: await observeState(
            store,
            ["old@unit.example", "taken@unit.example", "later@unit.example"],
            [],
          ),
        }).toEqual({
          unitFailure: "SavepointRecoveryFailure",
          laterRead: "doomed",
          laterWrite: "doomed",
          committed: "doomed",
          state: {
            rows: [
              [holder.id, "taken@unit.example", "free", 1],
              [moved.id, "old@unit.example", "free", 1],
            ],
            claims: {
              "old@unit.example": moved.id,
              "taken@unit.example": holder.id,
              "later@unit.example": undefined,
            },
            hits: {},
          },
        });
      },
    );
  });
}
