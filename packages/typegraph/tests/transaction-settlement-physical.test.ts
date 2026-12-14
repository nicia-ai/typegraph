/**
 * O8, physically: one settlement decision for every gate route.
 *
 * Each cell opens a real SQLite or PGlite transaction, enters a call through
 * one gate route's own wrapper and drives one member outcome through it: a
 * proven no-change refusal, an unproved failure after a real write, a failure
 * inside a unit restored by a real `ROLLBACK TO`, an engine end inside the
 * member, and the same unproved failure while a sibling call keeps the unit
 * unavailable. A cell asserts the outcome class its trust level owes (usable,
 * doomed or unit-restored), the rows committed afterwards, and that the call
 * went through its route's wrapper: the route-tagged gate observation site
 * reports the member exactly once.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";

import { createStoreWithSchema, defineGraph, defineNode } from "../src";
import {
  replaceRegisteredAtomicMutationPrograms,
  resolveAtomicMutationPrograms,
} from "../src/backend/capabilities/atomic-mutation-program";
import { statementExecutionVerdict } from "../src/backend/capabilities/resolve";
import {
  backendKeys,
  carryBackendEvidenceForGate,
  deriveBackend,
} from "../src/backend/derive-backend";
import { createLazyBackendFactory } from "../src/backend/lazy-backend";
import {
  markProvenZeroRowRejection,
  registerBundledTransactionBackend,
} from "../src/backend/native-transaction-handle";
import { boundGateOwner } from "../src/backend/transaction-gate";
import type {
  AdapterBackend,
  GraphCommand,
  InsertNodeParams,
  TransactionBackend,
} from "../src/backend/types";
import { TransactionDoomedError } from "../src/errors";
import { sql } from "../src/query/sql-fragment";
import { asCompiledControlStatementSql } from "../src/query/sql-intent";
import {
  enterCall,
  enterOperation,
  exitCall,
  failWriteCall,
  markTransactionSessionCallerOwned,
  openAttemptUnit,
  openTransactionSession,
  type Operation,
} from "../src/store/operation-scope";
import { runRecordedTransactionSavepoint } from "../src/store/recorded-capture";
import { requireDefined } from "../src/utils/presence";
import {
  type GateRoute,
  observeTransactionGateCalls,
} from "./helpers/gate-observation";
import {
  openTracedPgliteConnection,
  openTracedSqliteConnection,
  prefixedTableNames,
  type TracedConnection,
} from "./helpers/traced-connection";

const Item = defineNode("Item", { schema: z.object({ text: z.string() }) });
const graph = defineGraph({
  id: "physical_settlement_matrix",
  nodes: { Item: { type: Item } },
  edges: {},
});

const OUTCOMES = [
  "proven no-change refusal",
  "unproved failure after write",
  "failure inside restored unit",
  "engine end mid-member",
  "unit unavailable",
] as const;

type Engine = "sqlite" | "pglite";
type Outcome = (typeof OUTCOMES)[number];
type OutcomeClass = "usable" | "doomed" | "unit-restored";

/** What one cell's member does, and the row it physically writes. */
type CellContext = Readonly<{
  engine: Engine;
  outcome: Outcome;
  prefix: string;
  /** The row the member writes before it fails; never written when proven. */
  writtenId: string;
  counters: { wrapperCalls: number };
}>;

type GridRoute = Readonly<{
  name: string;
  trust: "trusted" | "untrusted";
  /** The observation-site route tag and member this route's wrapper reports. */
  observed: (
    outcome: Outcome,
  ) => Readonly<{ route: GateRoute; member: string }>;
  /** Connection setup before the transaction (triggers). */
  prepare?: (root: AdapterBackend<unknown>, cell: CellContext) => Promise<void>;
  /** The backend the transaction session is opened on. */
  sessionBackend: (
    raw: TransactionBackend,
    cell: CellContext,
    adopt: () => TransactionBackend,
  ) => TransactionBackend;
  /** Issues the call through this route's wrapper; rejects when it fails. */
  invoke: (tx: Operation, cell: CellContext) => Promise<unknown>;
  /** Marks the session caller-owned (the guarded custom command's gate). */
  callerOwned?: boolean;
  /** The class each outcome must produce on this route. */
  expected: (outcome: Outcome) => OutcomeClass;
  /** A cell that cannot exist on an engine, with the reason. */
  impossible?: (outcome: Outcome, engine: Engine) => string | undefined;
  /** Whether the cell issues a `ROLLBACK TO`; by default, iff restored. */
  restoreAttempted?: (outcome: Outcome) => boolean;
  /** How often the custom member body runs; by default once if untrusted. */
  memberRuns?: (outcome: Outcome) => number;
}>;

const ROLLBACK_STATEMENT = asCompiledControlStatementSql(sql.raw("ROLLBACK"));
const COMMAND_CONTEXT = {
  session: "transaction",
  coordination: "none",
} as const;

function insertParams(id: string): InsertNodeParams {
  return { graphId: graph.id, kind: "Item", id, props: { text: id } };
}

function nodeCreateCommand(id: string): GraphCommand {
  return {
    kind: "node.create",
    plan: {
      entity: "node",
      params: insertParams(id),
      idGenerated: false,
      mode: { kind: "ordinary" },
      claims: [],
      projections: [],
    },
  };
}

/**
 * A command the bundled port declines before it issues any SQL: a
 * schema-fenced create that also carries a claim resolves `unsupported`,
 * which is the port's proven no-change resolution.
 */
function declinedNodeCreateCommand(id: string): GraphCommand {
  return {
    kind: "node.create",
    plan: {
      entity: "node",
      params: insertParams(id),
      idGenerated: false,
      mode: {
        kind: "schema-fenced",
        schemaFence: { graphId: graph.id, expectedVersion: 1 },
      },
      claims: [
        {
          axis: "text",
          constraintName: "declined",
          key: id,
          placement: "pre-insert",
          verdict: {
            kind: "uniqueness",
            probeAxes: ["text"],
            fields: ["text"],
          },
        },
      ],
      projections: [],
    },
  };
}

/**
 * The untrusted member body every custom route shares: a proven-marked
 * refusal without a write, or a real side write followed by a failure, with
 * the engine transaction ended first in the engine-end cell.
 */
async function untrustedMemberBody(
  raw: TransactionBackend,
  cell: CellContext,
): Promise<never> {
  cell.counters.wrapperCalls += 1;
  if (cell.outcome === "proven no-change refusal") {
    throw markProvenZeroRowRejection(
      new Error(`${cell.prefix} custom proven-marked refusal`),
    );
  }
  await raw.insertNode(insertParams(cell.writtenId));
  if (cell.outcome === "engine end mid-member") {
    await requireDefined(raw.executeStatement)(ROLLBACK_STATEMENT);
  }
  throw new Error(`${cell.prefix} custom member failed after its write`);
}

function untrustedExpected(outcome: Outcome): OutcomeClass {
  return outcome === "failure inside restored unit" ? "unit-restored" : (
      "doomed"
    );
}

function trustedExpected(outcome: Outcome): OutcomeClass {
  if (outcome === "proven no-change refusal") return "usable";
  return untrustedExpected(outcome);
}

/**
 * Real engine failures for trusted bundled members. SQLite's `RAISE(FAIL)`
 * keeps the failing statement's own row, so the member has written when it
 * fails; `RAISE(ROLLBACK)` ends the engine transaction inside the member.
 * PostgreSQL aborts the transaction on the trigger's exception.
 */
async function installFailureTriggers(
  root: AdapterBackend<unknown>,
  cell: CellContext,
): Promise<void> {
  const execute = requireDefined(root.executeStatement);
  const run = (text: string) =>
    execute(asCompiledControlStatementSql(sql.raw(text)));
  const nodes = `${cell.prefix}_nodes`;
  if (cell.engine === "sqlite") {
    await run(
      `CREATE TRIGGER "${cell.prefix}_fail" AFTER INSERT ON "${nodes}" WHEN NEW.id LIKE 'fail-%' BEGIN SELECT RAISE(FAIL, 'trigger failed after the row was written'); END`,
    );
    await run(
      `CREATE TRIGGER "${cell.prefix}_end" AFTER INSERT ON "${nodes}" WHEN NEW.id LIKE 'end-%' BEGIN SELECT RAISE(ROLLBACK, 'trigger ended the engine transaction'); END`,
    );
    return;
  }
  await run(
    `CREATE FUNCTION "${cell.prefix}_fail_fn"() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'trigger failed after the row was written'; END $$`,
  );
  await run(
    `CREATE TRIGGER "${cell.prefix}_fail" AFTER INSERT ON "${nodes}" FOR EACH ROW WHEN (NEW.id LIKE 'fail-%') EXECUTE FUNCTION "${cell.prefix}_fail_fn"()`,
  );
}

/** The id a trusted member writes: the trigger fires on that row itself. */
function trustedWrittenId(outcome: Outcome, prefix: string): string {
  if (outcome === "proven no-change refusal") return `missing-${prefix}`;
  if (outcome === "engine end mid-member") return `end-${prefix}`;
  return `fail-${prefix}`;
}

const PG_TRUSTED_ENGINE_END =
  "PostgreSQL ends a transaction inside a trusted statement only by aborting it; a trusted member has no ROLLBACK path, so that abort is the unproved-failure cell on this engine";

function trustedImpossible(
  outcome: Outcome,
  engine: Engine,
): string | undefined {
  return engine === "pglite" && outcome === "engine end mid-member" ?
      PG_TRUSTED_ENGINE_END
    : undefined;
}

/** A lazily built bundled session whose `insertNode` is replaced. */
function lazyWrappedBackend(
  raw: TransactionBackend,
  insertNode: TransactionBackend["insertNode"],
): TransactionBackend {
  const snapshot: Record<string, unknown> = {};
  for (const key of backendKeys(raw)) {
    if (typeof key === "string") snapshot[key] = Reflect.get(raw, key, raw);
  }
  snapshot["insertNode"] = insertNode;
  const factory = createLazyBackendFactory<
    Record<string, unknown>,
    TransactionBackend
  >([{ name: "core", build: (base) => ({ ...base }) }]);
  const lazy = registerBundledTransactionBackend(factory(snapshot));
  carryBackendEvidenceForGate(lazy, raw);
  return lazy;
}

function customCommandPort(
  raw: TransactionBackend,
  cell: CellContext,
): TransactionBackend {
  return deriveBackend(raw, {
    commands: {
      session: raw.commands.session,
      execute: () => untrustedMemberBody(raw, cell),
    },
  });
}

async function executeCreated(
  tx: Operation,
  command: GraphCommand,
): Promise<void> {
  const result = await tx.backend.commands.execute(command, COMMAND_CONTEXT);
  if (result.outcome !== "created") {
    throw new Error(`The command port answered ${result.outcome}.`);
  }
}

function trustedInsertOrProvenUpdate(
  tx: Operation,
  cell: CellContext,
): Promise<unknown> {
  return cell.outcome === "proven no-change refusal" ?
      tx.backend.updateNode(insertParams(cell.writtenId))
    : tx.backend.insertNode(insertParams(cell.writtenId));
}

function trustedMember(outcome: Outcome): string {
  return outcome === "proven no-change refusal" ? "updateNode" : "insertNode";
}

const GRID_ROUTES: readonly GridRoute[] = [
  {
    name: "custom proxy",
    trust: "untrusted",
    observed: () => ({ route: "custom-proxy", member: "insertNode" }),
    sessionBackend: (raw, cell) =>
      deriveBackend(raw, { insertNode: () => untrustedMemberBody(raw, cell) }),
    invoke: (tx, cell) =>
      tx.backend.insertNode(insertParams(`requested-${cell.prefix}`)),
    expected: untrustedExpected,
  },
  {
    name: "bundled prototype fast path",
    trust: "trusted",
    observed: (outcome) => ({
      route: "bundled-prototype",
      member: trustedMember(outcome),
    }),
    prepare: installFailureTriggers,
    sessionBackend: (_raw, _cell, adopt) => adopt(),
    invoke: trustedInsertOrProvenUpdate,
    expected: trustedExpected,
    impossible: trustedImpossible,
  },
  {
    name: "lazy wrapper",
    trust: "untrusted",
    observed: () => ({ route: "lazy-in-place", member: "insertNode" }),
    sessionBackend: (raw, cell) =>
      lazyWrappedBackend(raw, () => untrustedMemberBody(raw, cell)),
    invoke: (tx, cell) =>
      tx.backend.insertNode(insertParams(`requested-${cell.prefix}`)),
    expected: untrustedExpected,
  },
  {
    name: "lazy wrapper over a bundled session",
    trust: "trusted",
    observed: (outcome) => ({
      route: "lazy-in-place",
      member: trustedMember(outcome),
    }),
    prepare: installFailureTriggers,
    sessionBackend: (raw) => raw,
    invoke: trustedInsertOrProvenUpdate,
    expected: trustedExpected,
    impossible: trustedImpossible,
  },
  {
    name: "fast command port",
    trust: "trusted",
    observed: () => ({
      route: "fast-command-port",
      member: "commands.execute",
    }),
    prepare: installFailureTriggers,
    sessionBackend: (raw) => raw,
    invoke: (tx, cell) =>
      executeCreated(
        tx,
        cell.outcome === "proven no-change refusal" ?
          declinedNodeCreateCommand(cell.writtenId)
        : nodeCreateCommand(cell.writtenId),
      ),
    expected: trustedExpected,
    impossible: trustedImpossible,
  },
  {
    name: "gated command port",
    trust: "untrusted",
    observed: () => ({
      route: "gated-command-port",
      member: "commands.execute",
    }),
    sessionBackend: customCommandPort,
    invoke: (tx, cell) =>
      executeCreated(tx, nodeCreateCommand(`requested-${cell.prefix}`)),
    expected: untrustedExpected,
  },
  {
    name: "savepoint-guarded custom command",
    trust: "untrusted",
    observed: () => ({
      route: "savepoint-guarded-command",
      member: "commands.execute",
    }),
    sessionBackend: customCommandPort,
    callerOwned: true,
    invoke: (tx, cell) =>
      executeCreated(tx, nodeCreateCommand(`requested-${cell.prefix}`)),
    // The gate's own guard restores every failure it can roll back to. Its
    // guard unit is refused beside a sibling call before the member runs, so
    // that call is refused with nothing written and the transaction usable.
    expected: (outcome) => {
      if (outcome === "unit unavailable") return "usable";
      return outcome === "engine end mid-member" ? "doomed" : "unit-restored";
    },
    restoreAttempted: (outcome) => outcome !== "unit unavailable",
    memberRuns: (outcome) => (outcome === "unit unavailable" ? 0 : 1),
  },
  {
    name: "sub-object member",
    trust: "untrusted",
    observed: () => ({ route: "sub-object", member: "catalog.tableExists" }),
    sessionBackend: (raw, cell) =>
      deriveBackend(raw, {
        catalog: {
          ...requireDefined(raw.catalog),
          tableExists: () => untrustedMemberBody(raw, cell),
        },
      }),
    invoke: (tx, cell) =>
      requireDefined(tx.backend.catalog).tableExists(`table_${cell.prefix}`),
    expected: untrustedExpected,
  },
  {
    name: "atomic program",
    trust: "untrusted",
    observed: () => ({
      route: "atomic-program",
      member: "atomicMutationProgram.mutateNodes",
    }),
    sessionBackend: (raw, cell) => {
      const profile = requireDefined(resolveAtomicMutationPrograms(raw));
      const bundledMutate = requireDefined(profile.mutateNodes);
      const mutateNodes = Object.assign(
        () => untrustedMemberBody(raw, cell),
        bundledMutate,
      );
      return replaceRegisteredAtomicMutationPrograms(
        raw,
        { ...profile, mutateNodes },
        false,
      );
    },
    invoke: (tx) => {
      const mutateNodes = requireDefined(
        resolveAtomicMutationPrograms(tx.backend)?.mutateNodes,
      );
      return Promise.resolve(Reflect.apply(mutateNodes, undefined, [[]]));
    },
    expected: untrustedExpected,
    impossible: (_outcome, engine) =>
      engine === "sqlite" ?
        "SQLite backends register no atomic mutation program; the route exists only on PostgreSQL engines"
      : undefined,
  },
];

async function openConnection(
  engine: Engine,
  prefix: string,
): Promise<TracedConnection> {
  return engine === "sqlite" ?
      openTracedSqliteConnection([prefixedTableNames(prefix)])
    : openTracedPgliteConnection([prefixedTableNames(prefix)]);
}

type CellObservation = Readonly<{
  outcomeClass: unknown;
  routeCalls: number;
  boundOwner: boolean;
  unitOpened: boolean | undefined;
  callFailed: boolean;
  rollbackTo: boolean;
  written: boolean;
  after: boolean;
  wrapperCalls: number;
}>;

/**
 * Runs one cell: opens a real transaction on the connection, enters the
 * route's call (beside an in-flight sibling for "unit unavailable", inside a
 * recorded savepoint unit for "failure inside restored unit"), then writes an
 * after-row that commits only if the transaction is still usable.
 */
async function runGridCell(
  engine: Engine,
  route: GridRoute,
  outcome: Outcome,
  prefix: string,
): Promise<CellObservation> {
  const connection = await openConnection(engine, prefix);
  const root = requireDefined(connection.backends[0]);
  const cell: CellContext = {
    engine,
    outcome,
    prefix,
    writtenId:
      route.trust === "trusted" ?
        trustedWrittenId(outcome, prefix)
      : `side-${prefix}`,
    counters: { wrapperCalls: 0 },
  };
  const statementExecution = statementExecutionVerdict(root);
  if (!statementExecution.supported) throw new Error("No statement execution");
  const observed = route.observed(outcome);
  let routeCalls = 0;
  let boundOwner = false;
  let unitOpened: boolean | undefined;
  let callFailed = false;
  const afterId = `after-${prefix}`;
  try {
    await createStoreWithSchema(graph, root);
    await route.prepare?.(root, cell);
    connection.reset();
    const result = await root
      .transactionWithNative(async (raw, native) => {
        const backend = route.sessionBackend(raw, cell, () =>
          root.adoptTransaction(native),
        );
        const stop = observeTransactionGateCalls(
          backend,
          (member, _argument, observedRoute) => {
            if (observedRoute === observed.route && member === observed.member)
              routeCalls += 1;
          },
        );
        const session = openTransactionSession(backend);
        if (route.callerOwned === true)
          markTransactionSessionCallerOwned(session);
        const sibling =
          outcome === "unit unavailable" ?
            enterCall(enterOperation(session))
          : undefined;
        const tx = enterCall(enterOperation(session));
        boundOwner = boundGateOwner(tx.backend) !== undefined;
        try {
          if (outcome === "unit unavailable") unitOpened = openAttemptUnit(tx);
          if (outcome === "failure inside restored unit") {
            await runRecordedTransactionSavepoint(
              tx,
              tx.control,
              statementExecution,
              `grid_${prefix}`,
              async () => {
                try {
                  await route.invoke(tx, cell);
                } catch (error) {
                  callFailed = true;
                  return { action: "rollback", value: undefined, cause: error };
                }
                throw new Error(`${route.name} unexpectedly resolved`);
              },
              "s4-attempt",
            );
          } else {
            await route.invoke(tx, cell);
          }
        } catch (error) {
          callFailed = true;
          failWriteCall(tx, error);
        } finally {
          exitCall(tx);
          if (sibling !== undefined) exitCall(sibling);
          stop();
        }
        // A later call on the same session: it commits only if the
        // transaction is still usable, and no route replaces this member.
        const later = enterCall(enterOperation(session));
        try {
          const insertBatch = requireDefined(later.backend.insertNodesBatch);
          await insertBatch([insertParams(afterId)]);
        } finally {
          exitCall(later);
        }
      })
      .then(
        () => "committed" as const,
        (error: unknown) => error,
      );
    const rollbackTo = connection
      .statements()
      .some((statement) => /ROLLBACK TO/i.test(statement.text));
    const outcomeClass =
      result instanceof TransactionDoomedError ? "doomed"
      : result === "committed" ?
        rollbackTo ? "unit-restored"
        : "usable"
      : result;
    return {
      outcomeClass,
      routeCalls,
      boundOwner,
      unitOpened,
      callFailed,
      rollbackTo,
      written:
        (await root.getNode(graph.id, "Item", cell.writtenId)) !== undefined,
      after: (await root.getNode(graph.id, "Item", afterId)) !== undefined,
      wrapperCalls: cell.counters.wrapperCalls,
    };
  } finally {
    await connection.close();
  }
}

function cellPrefix(engine: Engine, routeIndex: number, outcome: Outcome) {
  return `${engine === "sqlite" ? "s" : "p"}_r${routeIndex}_o${OUTCOMES.indexOf(outcome)}`;
}

describe.each(["sqlite", "pglite"] as const)(
  "Physical O8 %s transaction settlement",
  (engine) => {
    for (const [routeIndex, route] of GRID_ROUTES.entries()) {
      describe(`${route.name} (${route.trust})`, () => {
        for (const outcome of OUTCOMES) {
          const reason = route.impossible?.(outcome, engine);
          if (reason !== undefined) {
            it.todo(`${outcome}: ${reason}`);
            continue;
          }
          it(`settles ${outcome}`, async () => {
            const observation = await runGridCell(
              engine,
              route,
              outcome,
              cellPrefix(engine, routeIndex, outcome),
            );
            const expected = route.expected(outcome);
            expect(observation.outcomeClass).toBe(expected);
            expect(observation.routeCalls).toBe(1);
            expect(observation.wrapperCalls).toBe(
              route.memberRuns?.(outcome) ??
                (route.trust === "untrusted" ? 1 : 0),
            );
            expect(observation.callFailed).toBe(true);
            expect(observation.written).toBe(false);
            expect(observation.after).toBe(expected !== "doomed");
            expect(observation.rollbackTo).toBe(
              route.restoreAttempted?.(outcome) ?? expected === "unit-restored",
            );
            expect(observation.unitOpened).toBe(
              outcome === "unit unavailable" ? false : undefined,
            );
            expect(observation.boundOwner).toBe(outcome === "unit unavailable");
          });
        }
      });
    }
  },
);

const BOUND_TARGET_NO_UNIT =
  "a bound operation target exists only while a sibling call is in flight, and a unit is refused beside a sibling (siblings-in-flight), so no member on this route can run inside a restored unit";

/**
 * The bound operation target, through the real Store: `tx.backend` (and, for
 * the unit-unavailable cell, a Store update) is called while a Store read is
 * parked in flight, so the call runs on its own operation-bound handle. The
 * decorated member is untrusted, so every outcome dooms.
 */
describe.each(["sqlite", "pglite"] as const)(
  "Physical O8 %s transaction settlement: bound operation target (untrusted)",
  (engine) => {
    for (const outcome of OUTCOMES) {
      if (outcome === "failure inside restored unit") {
        it.todo(`${outcome}: ${BOUND_TARGET_NO_UNIT}`);
        continue;
      }
      it(`settles ${outcome}`, async () => {
        const prefix = `${engine === "sqlite" ? "s" : "p"}_bound_o${OUTCOMES.indexOf(outcome)}`;
        const connection = await openConnection(engine, prefix);
        const root = requireDefined(connection.backends[0]);
        const viaStoreWrite = outcome === "unit unavailable";
        const member = viaStoreWrite ? "updateNode" : "getNode";
        const cell: CellContext = {
          engine,
          outcome,
          prefix,
          writtenId: `side-${prefix}`,
          counters: { wrapperCalls: 0 },
        };
        let enteredRead: (() => void) | undefined;
        let releaseRead: (() => void) | undefined;
        const entered = new Promise<void>((resolve) => {
          enteredRead = resolve;
        });
        const release = new Promise<void>((resolve) => {
          releaseRead = resolve;
        });
        let armed = false;
        let siblingInFlight = false;
        let siblingInFlightAtMember = false;
        let routeCalls = 0;
        const decoratedRoot = deriveBackend(root, {
          transaction(callback, options) {
            return root.transaction(async (raw) => {
              const memberBody = () => {
                siblingInFlightAtMember = siblingInFlight;
                return untrustedMemberBody(raw, cell);
              };
              const decorated = deriveBackend(raw, {
                countNodesByKind: async (params) => {
                  if (armed) {
                    siblingInFlight = true;
                    enteredRead?.();
                    await release;
                    siblingInFlight = false;
                  }
                  return raw.countNodesByKind(params);
                },
                ...(viaStoreWrite ?
                  {
                    // The wrapper delegates unchanged row predicates to raw.
                    capabilities: raw.capabilities,
                    updateNode: memberBody,
                  }
                : { getNode: memberBody }),
              });
              const stop = observeTransactionGateCalls(
                decorated,
                (observedMember, _argument, observedRoute) => {
                  if (
                    observedRoute === "custom-proxy" &&
                    observedMember === member
                  )
                    routeCalls += 1;
                },
              );
              try {
                return await callback(decorated);
              } finally {
                stop();
              }
            }, options);
          },
        });
        try {
          const [store] = await createStoreWithSchema(graph, decoratedRoot);
          await store.nodes.Item.create({ text: "target" }, { id: "target" });
          const result = await store
            .transaction(async (tx) => {
              armed = true;
              const sibling = tx.nodes.Item.count();
              await entered;
              try {
                await (viaStoreWrite ?
                  tx.nodes.Item.update("target" as never, { text: "updated" })
                : tx.backend.getNode(graph.id, "Item", "requested"));
              } catch {
                // The caller catches; settlement decides whether it may go on.
              } finally {
                releaseRead?.();
                await sibling;
              }
              await tx.nodes.Item.create({ text: "after" }, { id: "after" });
            })
            .then(
              () => "committed" as const,
              (error: unknown) => error,
            );
          expect(routeCalls).toBe(1);
          expect(cell.counters.wrapperCalls).toBe(1);
          expect(siblingInFlightAtMember).toBe(true);
          expect(result).toBeInstanceOf(TransactionDoomedError);
          expect(await root.getNode(graph.id, "Item", cell.writtenId)).toBe(
            undefined,
          );
          expect(await root.getNode(graph.id, "Item", "after")).toBe(undefined);
          // The doomed update left the target as created, on either route.
          const target = await root.getNode(graph.id, "Item", "target");
          const props = target?.props;
          // SQLite returns the stored JSON text, PostgreSQL the parsed value.
          expect(
            typeof props === "string" ? (JSON.parse(props) as unknown) : props,
          ).toEqual({ text: "target" });
        } finally {
          releaseRead?.();
          await connection.close();
        }
      });
    }
  },
);
