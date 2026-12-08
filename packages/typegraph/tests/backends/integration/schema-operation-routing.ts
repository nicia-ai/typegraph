/**
 * A schema or evolution path sends its statements through an operation of
 * the session it opened where the engine handed it the transaction.
 *
 * The engine opens a schema-write or schema-commit transaction (or adopts the
 * caller's) and hands the Store its callback; the Store opens ONE session for
 * that transaction there and enters an operation of it for the work. An
 * operation's handle is, today, the very transaction object its session
 * holds, so a path that kept a whole-transaction handle and never opened a
 * session would be indistinguishable by its rows. These cases make every
 * layer distinguishable: the backend's schema-channel members hand their
 * callbacks a recording derivation of the transaction, every operation the
 * Store enters (through `enterOperation`, or handed to a boundary mint's
 * callback) carries a recording derivation of its session's transaction, and
 * each statement the transaction receives is attributed to the operation
 * handle it came through. Each case checks, on every backend,
 * that every transaction the engine handed the Store got exactly one session
 * (by identity), that ONE operation was entered from that session, and that
 * every statement it received came through that operation's handle.
 */
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import {
  createAdapterStoreWithSchema,
  defineEdge,
  defineGraph,
  defineNode,
} from "../../../src";
import { resolveWriteFencePlan } from "../../../src/backend/capabilities/write-fence";
import {
  deriveBackend,
  type ExactBackendOverlay,
} from "../../../src/backend/derive-backend";
import type { AdapterBackend } from "../../../src/backend/types";
import type { IdentityTableNames } from "../../../src/backend/types";
import { defineGraphExtension } from "../../../src/graph-extension";
import { rollbackSchema } from "../../../src/schema/manager";
import * as operationScope from "../../../src/store/operation-scope";
import { requireDefined } from "../../../src/utils/presence";
import {
  allowedHandleStatementRead,
  type HandleStatementRead,
  observeHandleStatementReads,
} from "./kernel-handle-read-recorder";
import {
  activeKernelDispatch,
  dispatchBelongsToSource,
  type KernelDispatchRecord,
  type KernelResolutionRecord,
  type KernelStepRecord,
  observeKernelResolutions,
  observeKernelSteps,
} from "./kernel-routing-recorder";
import type { IntegrationTestContext } from "./test-context";

/** One statement member call a transaction the engine handed out received. */
type ReceivedCall = Readonly<{
  transaction: object;
  member: string;
  /** The session of the operation handle the call came through, if any. */
  session: operationScope.TransactionSession | undefined;
  /** The operation whose handle the call came through, if any. */
  operation: object | undefined;
}>;

/** One operation the Store entered from a session. */
type EnteredOperation = Readonly<{
  session: operationScope.TransactionSession;
  operation: operationScope.OperationEntry;
}>;

/** One session the Store opened, and the transaction it was opened over. */
type OpenedSession = Readonly<{
  transaction: object;
  session: operationScope.TransactionSession;
}>;

type Recording = Readonly<{
  /** Every transaction a schema-channel member handed the Store, in order. */
  handed: object[];
  received: ReceivedCall[];
  opened: OpenedSession[];
  entered: EnteredOperation[];
  siblings: Map<object, operationScope.OperationEntry>;
  steps: KernelStepRecord[];
  resolutions: KernelResolutionRecord[];
  dispatches: KernelDispatchRecord[];
}>;

/** Members a Store transaction may read: identity and SQL compilation. */
const IDENTITY_MEMBERS: ReadonlySet<string> = new Set(["compileSql"]);

/**
 * `target` with each of its function members replaced by `wrap(member,
 * call)`, as a derivation (so every carried mark survives).
 */
function deriveWithWrappedMembers<T extends object>(
  target: T,
  wrap: (
    member: string,
    call: (...args: unknown[]) => unknown,
  ) => (...args: unknown[]) => unknown,
): T {
  const overlay: Record<string, (...args: unknown[]) => unknown> = {};
  for (const member in target) {
    if (IDENTITY_MEMBERS.has(member)) continue;
    const value: unknown = Reflect.get(target, member);
    if (typeof value !== "function") continue;
    const call = (...args: unknown[]): unknown =>
      Reflect.apply(value, target, args);
    overlay[member] = wrap(member, call);
  }
  return deriveBackend<T, Partial<T>>(
    target,
    overlay as ExactBackendOverlay<T, Partial<T>>,
  );
}

/**
 * Routes the Store's schema channel through recording layers: `backend`'s
 * schema-write, preflight and adoption members hand out a recording
 * derivation of each transaction, `openTransactionSession` and each boundary
 * mint's callback record what a session was opened over, and every operation
 * entered (by `enterOperation` or handed to a boundary mint's callback) gets
 * a handle of its own that tags the calls it carries with its session.
 * Restore with the returned `restore()`.
 */
function recordSchemaChannel(base: AdapterBackend<unknown>) {
  const recording: Recording = {
    handed: [],
    received: [],
    opened: [],
    entered: [],
    siblings: new Map(),
    steps: [],
    resolutions: [],
    dispatches: [],
  };
  const stopRecordingSteps = observeKernelSteps((step) => {
    recording.steps.push(step);
  });
  const stopRecordingResolutions = observeKernelResolutions((resolution) => {
    recording.resolutions.push(resolution);
  });
  // The operation handle a call is passing through right now, and its
  // session. A handle tags synchronously around its call into the
  // transaction, so no await separates the tag from the call it attributes.
  let throughSession: operationScope.TransactionSession | undefined;
  let throughOperation: object | undefined;
  // The transaction a schema-channel member handed out last. A boundary
  // mint opens its session over the transaction the engine passes and calls
  // the Store's callback synchronously, so that callback starts before
  // anything else is handed out.
  let lastHanded: Pick<operationScope.OperationBackend, "dialect"> | undefined;

  function handOut<T extends Pick<operationScope.OperationBackend, "dialect">>(
    transaction: T,
  ): T {
    const recorded = deriveWithWrappedMembers(
      transaction,
      (member, call) =>
        (...args) => {
          const dispatch = activeKernelDispatch();
          if (dispatch?.key === member) recording.dispatches.push(dispatch);
          const routed =
            dispatch?.key === member ?
              recording.entered.find((entry) =>
                dispatchBelongsToSource(
                  dispatch,
                  entry.operation,
                  operationScope.kernelSessionOf(entry.session).generation,
                  recording.resolutions,
                  recording.steps,
                ),
              )
            : undefined;
          // A nested kernel step can dispatch through another operation while
          // the entered handle still owns this transaction's session.
          const throughOwnsTransaction =
            throughSession !== undefined &&
            operationScope.isSessionStatementSurface(throughSession, recorded);
          recording.received.push({
            transaction: recorded,
            member,
            session: throughOwnsTransaction ? throughSession : routed?.session,
            operation:
              throughOwnsTransaction ? throughOperation : routed?.operation,
          });
          return call(...args);
        },
    );
    recording.handed.push(recorded);
    lastHanded = recorded;
    return recorded;
  }

  const schemaWriteTransaction = base.schemaWriteTransaction;
  const commitWithPreflight = base.commitSchemaVersionWithPreflight;
  const setActiveWithPreflight = base.setActiveVersionWithPreflight;
  const adoptSchemaWrite = base.adoptSchemaWriteTransaction;
  const adopt = base.adoptTransaction;
  const backend = deriveBackend(base, {
    ...(schemaWriteTransaction === undefined ?
      {}
    : {
        schemaWriteTransaction: (graphId, fn, options) =>
          schemaWriteTransaction(
            graphId,
            (transaction) => fn(handOut(transaction)),
            options,
          ),
      }),
    ...(commitWithPreflight === undefined ?
      {}
    : {
        commitSchemaVersionWithPreflight: (params, preflight) =>
          commitWithPreflight(params, (transaction) =>
            preflight(handOut(transaction)),
          ),
      }),
    ...(setActiveWithPreflight === undefined ?
      {}
    : {
        setActiveVersionWithPreflight: (params, preflight) =>
          setActiveWithPreflight(params, (transaction) =>
            preflight(handOut(transaction)),
          ),
      }),
    ...(adoptSchemaWrite === undefined ?
      {}
    : {
        adoptSchemaWriteTransaction: async (externalTx, graphId, options) => {
          const adopted = await adoptSchemaWrite(externalTx, graphId, options);
          return { ...adopted, backend: handOut(adopted.backend) };
        },
      }),
    adoptTransaction: (externalTx) => handOut(adopt(externalTx)),
  });

  const openTransactionSession = operationScope.openTransactionSession;
  const opened = vi
    .spyOn(operationScope, "openTransactionSession")
    .mockImplementation((transaction) => {
      const session = openTransactionSession(transaction, "adopted");
      recording.opened.push({ transaction, session });
      return session;
    });

  /**
   * `entry` with a handle of its own that tags the calls it carries with its
   * session, recorded as entered from that session.
   */
  function routeEntry<Entry extends operationScope.OperationEntry>(
    entry: Entry,
  ): Entry {
    const session = operationScope.operationEntrySession(entry);
    if (session === undefined) return entry;
    const routed = deriveBackend(entry as operationScope.Operation, {
      backend: deriveWithWrappedMembers(
        operationScope.operationEntryBackend(entry),
        (_member, call) =>
          (...args) => {
            const outerSession = throughSession;
            const outerOperation = throughOperation;
            throughSession = session;
            throughOperation = routed;
            try {
              return call(...args);
            } finally {
              throughSession = outerSession;
              throughOperation = outerOperation;
            }
          },
      ) as operationScope.OperationBackend,
    });
    recording.entered.push({ session, operation: routed });
    recording.siblings.set(routed, enterOperation(session));
    return routed as Entry;
  }
  const enterOperation = operationScope.enterOperation;
  const entered = vi
    .spyOn(operationScope, "enterOperation")
    .mockImplementation((scope, parent) =>
      routeEntry(enterOperation(scope, parent)),
    );

  /**
   * The operation a boundary mint handed the Store's callback, recorded as
   * the mint opened and entered it: its session, opened over the
   * transaction the engine passed (checked by identity, so a session over
   * anything else records none), and the operation routed as
   * `enterOperation` routes every other.
   */
  function mintedOperation<Entry extends operationScope.OperationEntry>(
    operation: Entry,
  ): Entry {
    const session = requireDefined(
      operationScope.operationEntrySession(operation),
    );
    if (
      lastHanded !== undefined &&
      operationScope.isSessionStatementSurface(session, lastHanded)
    ) {
      recording.opened.push({ transaction: lastHanded, session });
    }
    return routeEntry(operation);
  }
  // The boundary mints open their session and enter its operation inside
  // `operation-scope.ts`, where a spy on the module's exports cannot see
  // them; the callback each mint hands the Store is observed instead. That
  // each mint opens exactly one session per transaction is pinned on its
  // source by the operation-scope ratchet.
  const storeSchemaWriteTransaction =
    operationScope.storeSchemaWriteTransaction;
  const mintedSchemaWrite = vi
    .spyOn(operationScope, "storeSchemaWriteTransaction")
    .mockImplementation((open) => {
      const member = storeSchemaWriteTransaction(open);
      return member === undefined ? undefined : (
          (graphId, fn, options) =>
            member(
              graphId,
              (operation) => fn(mintedOperation(operation)),
              options,
            )
        );
    });
  const storeCommitSchemaVersionWithPreflight =
    operationScope.storeCommitSchemaVersionWithPreflight;
  const mintedCommitPreflight = vi
    .spyOn(operationScope, "storeCommitSchemaVersionWithPreflight")
    .mockImplementation((commit) => {
      const member = storeCommitSchemaVersionWithPreflight(commit);
      return member === undefined ? undefined : (
          (params, preflight) =>
            member(params, (operation) => preflight(mintedOperation(operation)))
        );
    });
  const storeSetActiveVersionWithPreflight =
    operationScope.storeSetActiveVersionWithPreflight;
  const mintedActivatePreflight = vi
    .spyOn(operationScope, "storeSetActiveVersionWithPreflight")
    .mockImplementation((activate) => {
      const member = storeSetActiveVersionWithPreflight(activate);
      return member === undefined ? undefined : (
          (params, preflight) =>
            member(params, (operation) => preflight(mintedOperation(operation)))
        );
    });

  return {
    backend,
    recording,
    restore: () => {
      stopRecordingSteps();
      stopRecordingResolutions();
      mintedActivatePreflight.mockRestore();
      mintedCommitPreflight.mockRestore();
      mintedSchemaWrite.mockRestore();
      entered.mockRestore();
      opened.mockRestore();
    },
  };
}

/**
 * Every transaction the engine handed the Store got exactly one session, one
 * operation was entered from that session, and every statement the
 * transaction received came through that operation's handle. Returns the
 * number of statements so checked.
 */
function expectOneOperationPerHandedTransaction(recording: Recording): number {
  expect(recording.handed.length).toBeGreaterThan(0);
  let checked = 0;
  for (const transaction of recording.handed) {
    const sessions = recording.opened.filter(
      (opened) => opened.transaction === transaction,
    );
    expect(sessions).toHaveLength(1);
    const [only] = sessions;
    if (only === undefined) continue;
    expect(only.transaction).toBe(transaction);
    const operations = recording.entered.filter(
      (entered) => entered.session === only.session,
    );
    expect(operations).toHaveLength(1);
    const [operation] = operations;
    for (const call of recording.received) {
      if (call.transaction !== transaction) continue;
      expect(call.session).toBe(only.session);
      expect(call.operation).toBe(operation?.operation);
      checked += 1;
    }
  }
  return checked;
}

/** The real keyed step is attributed; each forbidden ownership mutation is refused. */
function expectKeyedStepOwnership(recording: Recording): void {
  const step = requireDefined(
    recording.steps.find((candidate) =>
      recording.entered.some((entry) => entry.operation === candidate.source),
    ),
  );
  const owner = requireDefined(
    recording.entered.find((entry) => entry.operation === step.source),
  );
  const dispatch = requireDefined(
    recording.dispatches.find(
      (candidate) =>
        candidate.call === step.operation.scope.call &&
        candidate.generation === step.operation.scope.generation,
    ),
  );
  const foreign = requireDefined(
    recording.entered.find((entry) => entry.session !== owner.session),
  );
  const sibling = requireDefined(recording.siblings.get(owner.operation));
  const generation = operationScope.kernelSessionOf(owner.session).generation;
  const foreignGeneration = operationScope.kernelSessionOf(
    foreign.session,
  ).generation;
  const matches = (
    source: object,
    sessionGeneration: typeof generation | undefined,
  ) =>
    dispatchBelongsToSource(
      dispatch,
      source,
      sessionGeneration,
      recording.resolutions,
      recording.steps,
    );
  expect(matches(owner.operation, generation)).toBe(true);
  expect(matches(owner.operation, undefined)).toBe(false);
  expect(matches(owner.operation, foreignGeneration)).toBe(false);
  expect(matches(foreign.operation, generation)).toBe(false);
  expect(matches(sibling, generation)).toBe(false);
}

const RoutedPerson = defineNode("RoutedPerson", {
  schema: z.object({ name: z.string() }),
});
const RoutedAuthor = defineNode("RoutedAuthor", {
  schema: z.object({ penName: z.string() }),
});
const routedDependsOn = defineEdge("routedDependsOn", {
  schema: z.object({}),
});
const routedKnows = defineEdge("routedKnows", {
  schema: z.object({ label: z.string() }),
});

function identityGraph(id: string) {
  return defineGraph({
    id,
    nodes: {
      RoutedPerson: { type: RoutedPerson },
      RoutedAuthor: { type: RoutedAuthor },
    },
    edges: {},
    identity: { sameIdAcrossKinds: "fold" },
  });
}

const disjointExtension = defineGraphExtension({
  ontology: [
    { metaEdge: "disjointWith", from: "RoutedPerson", to: "RoutedAuthor" },
  ],
});

const widgetExtension = defineGraphExtension({
  nodes: { RoutedWidget: { properties: { label: { type: "string" } } } },
});

const embeddingExtension = defineGraphExtension({
  nodes: {
    RoutedDocument: {
      properties: {
        title: { type: "string" },
        embedding: {
          type: "array",
          items: { type: "number" },
          embedding: { dimensions: 3 },
        },
      },
    },
  },
});

/** The same kind with the embedding modifier dropped: the field is orphaned. */
const plainArrayExtension = defineGraphExtension({
  nodes: {
    RoutedDocument: {
      properties: {
        title: { type: "string" },
        embedding: { type: "array", items: { type: "number" } },
      },
    },
  },
});

function identityTablesOf(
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

function acyclicGraph(id: string, acyclic: boolean) {
  return defineGraph({
    id,
    nodes: { RoutedPerson: { type: RoutedPerson } },
    edges: {
      routedDependsOn: {
        type: routedDependsOn,
        from: [RoutedPerson],
        to: [RoutedPerson],
        ...(acyclic ? { acyclic: true } : {}),
      },
    },
  });
}

function matchIdentityGraph(id: string) {
  return defineGraph({
    id,
    nodes: { RoutedPerson: { type: RoutedPerson } },
    edges: {
      routedKnows: {
        type: routedKnows,
        from: [RoutedPerson],
        to: [RoutedPerson],
        matchIdentity: { name: "routed-knows-label", fields: ["label"] },
      },
    },
  });
}

export function registerSchemaOperationRoutingIntegrationTests(
  context: IntegrationTestContext,
): void {
  describe("schema and evolution routing", () => {
    it("an identity graph's first commit and an identity evolution run their preflights through one session each", async () => {
      const base = context.getBackend();
      if (base.commitSchemaVersionWithPreflight === undefined) return;
      const channel = recordSchemaChannel(base);
      try {
        const [store] = await createAdapterStoreWithSchema(
          identityGraph("schema_routing_identity"),
          channel.backend,
        );
        const initialized = channel.recording.handed.length;
        expect(initialized).toBe(1);
        await store.nodes.RoutedPerson.create({ name: "Alice" });
        await store.evolve(disjointExtension);
        expect(channel.recording.handed).toHaveLength(initialized + 1);
        expect(
          expectOneOperationPerHandedTransaction(channel.recording),
        ).toBeGreaterThan(0);
        if (resolveWriteFencePlan(base).kind === "lock") {
          expectKeyedStepOwnership(channel.recording);
        }
      } finally {
        channel.restore();
      }
    });

    it("an edge match identity's first commit runs its preflight through one session", async () => {
      const base = context.getBackend();
      if (base.commitSchemaVersionWithPreflight === undefined) return;
      const channel = recordSchemaChannel(base);
      try {
        await createAdapterStoreWithSchema(
          matchIdentityGraph("schema_routing_match_identity"),
          channel.backend,
        );
        expect(channel.recording.handed).toHaveLength(1);
        expect(
          expectOneOperationPerHandedTransaction(channel.recording),
        ).toBeGreaterThan(0);
      } finally {
        channel.restore();
      }
    });

    it("a tightening migration and a reactivation run their preflights through one session each", async () => {
      const base = context.getBackend();
      if (
        base.commitSchemaVersionWithPreflight === undefined ||
        base.setActiveVersionWithPreflight === undefined
      ) {
        return;
      }
      const id = "schema_routing_tightening";
      await createAdapterStoreWithSchema(acyclicGraph(id, false), base);
      const auditId = "schema_routing_tightening_audit";
      await createAdapterStoreWithSchema(acyclicGraph(auditId, false), base);
      const handleReads: HandleStatementRead[] = [];
      const restoreHandleReads = observeHandleStatementReads((read) => {
        handleReads.push(read);
      });
      try {
        await createAdapterStoreWithSchema(acyclicGraph(auditId, true), base);
      } finally {
        restoreHandleReads();
      }
      const channel = recordSchemaChannel(base);
      try {
        // v2 declares `acyclic`: committing it owes the tightening preflight.
        await createAdapterStoreWithSchema(
          acyclicGraph(id, true),
          channel.backend,
        );
        expect(channel.recording.handed).toHaveLength(1);
        // v3 drops it again; reactivating v2 owes the same preflight.
        await createAdapterStoreWithSchema(acyclicGraph(id, false), base);
        await rollbackSchema(channel.backend, id, 2);
        expect(channel.recording.handed).toHaveLength(2);
        const active = await base.getActiveSchema(id);
        expect(active?.version).toBe(2);
        expect(
          expectOneOperationPerHandedTransaction(channel.recording),
        ).toBeGreaterThan(0);
      } finally {
        channel.restore();
      }
      const direct = handleReads.filter((read) => read.route === "direct");
      const counts = new Map<string, number>();
      for (const read of direct)
        counts.set(read.acquisition, (counts.get(read.acquisition) ?? 0) + 1);
      const auditAcquisition = "at Object.run (src/schema/manager.ts:1111)";
      expect([...counts.keys()]).toEqual([auditAcquisition]);
      expect(counts.get(auditAcquisition)).toBeLessThanOrEqual(2);
      expect(
        direct.some(
          (read) =>
            allowedHandleStatementRead(read) === "auditConstraintFences",
        ),
      ).toBe(true);
    });

    it("a kind removal's commit and its materialization run through one session per transaction", async () => {
      const base = context.getBackend();
      if (
        base.commitSchemaVersionWithPreflight === undefined ||
        base.schemaWriteTransaction === undefined
      ) {
        return;
      }
      const channel = recordSchemaChannel(base);
      try {
        const [store] = await createAdapterStoreWithSchema(
          identityGraph("schema_routing_removal"),
          channel.backend,
        );
        const evolved = await store.evolve(widgetExtension);
        await evolved
          .getNodeCollectionOrThrow("RoutedWidget")
          .create({ label: "removed" });
        const before = channel.recording.handed.length;
        // On an identity graph the identity cascade runs inside the removal
        // commit's preflight.
        const removed = await evolved.removeKinds(["RoutedWidget"]);
        expect(channel.recording.handed.length).toBeGreaterThan(before);
        const committed = channel.recording.handed.length;
        const result = await removed.materializeRemovals();
        expect(
          result.results.filter((entry) => entry.status === "removed"),
        ).toHaveLength(1);
        // One schema-write transaction per removed kind.
        expect(channel.recording.handed).toHaveLength(committed + 1);
        expect(
          expectOneOperationPerHandedTransaction(channel.recording),
        ).toBeGreaterThan(0);
        if (resolveWriteFencePlan(base).kind === "lock") {
          expectKeyedStepOwnership(channel.recording);
        }
      } finally {
        channel.restore();
      }
    });

    it("a derived identity storage repair runs its schema-write transaction through one session", async () => {
      const base = context.getBackend();
      if (
        base.schemaWriteTransaction === undefined ||
        base.identityTableDdl === undefined ||
        base.executeDdl === undefined ||
        base.ensureIdentityTables === undefined
      ) {
        return;
      }
      const graph = identityGraph("schema_routing_separation_repair");
      const identityTables = identityTablesOf(base);
      const [seeded] = await createAdapterStoreWithSchema(graph, base);
      const alice = await seeded.nodes.RoutedPerson.create({ name: "Alice" });
      const bob = await seeded.nodes.RoutedPerson.create({ name: "Bob" });
      await seeded.identity.assertDifferent(alice, bob);
      // A deployment provisioned before the separation relation existed,
      // whose ledger already records a separation: reopening owes the
      // CREATE and its fill in one schema-write transaction.
      await base.executeDdl(
        `DROP TABLE "${identityTables.identitySeparation.replaceAll('"', '""')}"`,
      );
      const channel = recordSchemaChannel(base);
      try {
        const [reopened] = await createAdapterStoreWithSchema(
          graph,
          channel.backend,
        );
        expect(channel.recording.handed).toHaveLength(1);
        expect(await reopened.identity.areDifferent(alice, bob)).toBe(true);
        expect(
          expectOneOperationPerHandedTransaction(channel.recording),
        ).toBeGreaterThan(0);
      } finally {
        channel.restore();
        await base.ensureIdentityTables(identityTables, {
          provisionMissing: true,
        });
      }
    });

    it("a removed vector field's reclamation runs through one session", async () => {
      const base = context.getBackend();
      if (
        base.capabilities.vector?.supported !== true ||
        base.vectorStrategy === undefined ||
        base.schemaWriteTransaction === undefined
      ) {
        return;
      }
      const channel = recordSchemaChannel(base);
      try {
        const [store] = await createAdapterStoreWithSchema(
          defineGraph({ id: "schema_routing_vector", nodes: {}, edges: {} }),
          channel.backend,
        );
        const withField = await store.evolve(embeddingExtension);
        await withField
          .getNodeCollectionOrThrow("RoutedDocument")
          .create({ title: "a", embedding: [1, 0, 0] });
        const evolved = await withField.evolve(plainArrayExtension);
        const before = channel.recording.handed.length;
        const result = await evolved.materializeRemovals();
        expect(result.reclaimedVectorFields).toEqual([
          {
            kind: "RoutedDocument",
            fieldPath: "embedding",
            status: "reclaimed",
          },
        ]);
        // One schema-write transaction per orphaned field.
        expect(channel.recording.handed).toHaveLength(before + 1);
        expect(
          expectOneOperationPerHandedTransaction(channel.recording),
        ).toBeGreaterThan(0);
      } finally {
        channel.restore();
      }
    });

    it("an adopted evolution joins the caller's transaction through one session per adoption", async () => {
      const base = context.getBackend();
      // A backend without schema-write adoption refuses
      // `withEvolvedTransaction`; `adopted-evolution.ts` pins that refusal.
      if (base.adoptSchemaWriteTransaction === undefined) return;
      const channel = recordSchemaChannel(base);
      try {
        const [store] = await createAdapterStoreWithSchema(
          acyclicGraph("schema_routing_adopted", false),
          channel.backend,
        );
        await store.nodes.RoutedPerson.create({ name: "Alice" });
        const before = channel.recording.handed.length;
        const plan = await store.planEvolution(widgetExtension);
        if (plan.status !== "change") throw new Error("Expected change plan.");
        await base.transactionWithNative(async (_target, nativeTx) =>
          store.withEvolvedTransaction(nativeTx, plan, async (tx) => {
            await tx.nodes.RoutedPerson.create({ name: "Bob" });
          }),
        );
        // The isolation probe's ordinary adoption, then the schema-write one.
        expect(channel.recording.handed).toHaveLength(before + 2);
        const settled = channel.recording.handed.length;
        // Planned from the database again, the same extension is a no-op.
        const noop = await store.planEvolution(widgetExtension);
        if (noop.status !== "noop") throw new Error("Expected no-op plan.");
        await base.transactionWithNative(async (_target, nativeTx) =>
          store.withEvolvedTransaction(nativeTx, noop, async (tx) => {
            await tx.nodes.RoutedPerson.create({ name: "Carol" });
          }),
        );
        expect(channel.recording.handed).toHaveLength(settled + 1);
        expect(
          expectOneOperationPerHandedTransaction(channel.recording),
        ).toBeGreaterThan(0);
      } finally {
        channel.restore();
      }
    });
  });
}
