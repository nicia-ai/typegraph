/**
 * The write gateway in shadow mode (`src/backend/transaction-gateway.ts`):
 * every dispatch through a transaction session is classified, and every
 * settled effect-bearing dispatch of a root call advances that root's own
 * counter. Nothing is refused yet.
 */
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";

import {
  ATOMIC_MUTATION_PROGRAM_FAMILIES,
  type AtomicMutationProgramRegistration,
  registerAtomicMutationPrograms,
  resolveAtomicMutationPrograms,
} from "../src/backend/capabilities/atomic-mutation-program";
import {
  registerAtomicSqlProgram,
  resolveRegisteredAtomicSqlBatchExecutor,
} from "../src/backend/capabilities/atomic-sql-program";
import {
  mintGraphCommandCoordination,
  presentFenceEvidence,
} from "../src/backend/command-contract";
import {
  backendDerivationChain,
  deriveBackend,
} from "../src/backend/derive-backend";
import { GRAPH_BACKEND_MEMBER_CLASSES } from "../src/backend/member-classes";
import {
  mintNoChangeReceipt,
  takeNoChangeReceipt,
} from "../src/backend/no-change-receipt";
import {
  asControlSql,
  type StatementClass,
} from "../src/backend/statement-class";
import {
  bindGatewayCharge,
  deriveTransactionGateway,
  type GatewayBeforeDispatchSlot,
  type GatewayDispatch,
  gatewaySessionBackend,
  isSameSessionBackend,
  observeGatewayDispatches,
} from "../src/backend/transaction-gateway";
import {
  type GraphCommandPort,
  type GraphWriteFenceAcquisition,
  SQLITE_CAPABILITIES,
  type TransactionBackend,
} from "../src/backend/types";
import { defineEdge, defineGraph, defineNode } from "../src/core";
import {
  CompilerInvariantError,
  EdgeAcyclicityError,
  TransactionClosedError,
} from "../src/errors";
import { sql } from "../src/query/sql-fragment";
import {
  asCompiledRowsSql,
  asCompiledScratchRowsSql,
  asCompiledSelectSql,
  asCompiledStatementSql,
  asCompiledTemporaryStatementSql,
  asCompiledWriteRowsSql,
  executeReadTemplate,
  registerReadTemplate,
} from "../src/query/sql-intent";
import {
  recordNativeGenerationEnd,
  resolveNativeTransactionState,
} from "../src/store/native-transaction-state";
import {
  enterOperation,
  observeOperationEffectMarks,
  openTransactionSession,
  operationEffectMarks,
  type OperationEntry,
  type StoreTransactionBackend,
} from "../src/store/operation-scope";
import { requireDefined } from "../src/utils/presence";
import { createInitializedStore, createTestBackend } from "./test-utils";

// ---------------------------------------------------------------------------
// The classification ratchet
// ---------------------------------------------------------------------------

/**
 * What a dispatch of each member class is, before a member's own access
 * refinement. Keyed by every class name: a new class fails to typecheck here
 * until someone decides what its dispatches are.
 */
const CLASS_STATEMENT_CLASS = {
  identity: "description",
  read: "read",
  control: "control",
  entityWrite: "effect",
  sidecarWrite: "effect",
  bulkWrite: "effect",
  maintenance: "effect",
  schema: "effect",
  provisioning: "effect",
  rawSql: "effect",
  lifecycle: "effect",
} as const satisfies Record<
  keyof typeof GRAPH_BACKEND_MEMBER_CLASSES,
  StatementClass | "description"
>;

/**
 * Members of a writing class that only read (`member-access.ts` refines
 * them). Pinned here, independently of that table, so a refinement that
 * turns a member's dispatches into reads is a visible change.
 */
const READ_REFINED_MEMBERS: ReadonlySet<string> = new Set([
  "assertBaseSchemaCurrent",
  "assertRuntimeContributionsInitialized",
  "assertVectorSlotInitialized",
  "assertVectorSlotsInitialized",
  "catalog",
  "lineage",
  "recordedTime",
  "identityTableDdl",
  "recordedTableDdl",
  "compileSql",
  "close",
]);

/** Nested operation ports: each function is dispatched as its port's key. */
const PORT_MEMBERS = {
  commands: "execute",
  catalog: "tableExists",
  lineage: "revision",
  recordedTime: "revisionNow",
} as const;

/** Members outside the portable partition a session may still carry. */
const EXTRA_MEMBERS = {
  // The schema-write session's DDL port.
  executeSchemaDdl: "effect",
  // An adapter's own member no class names: fail closed.
  adapterSpecificMember: "effect",
} as const satisfies Record<string, StatementClass>;

type Invocation = Readonly<{
  member: string;
  receiver: unknown;
  args: readonly unknown[];
}>;

type FakeSession = Readonly<{
  session: TransactionBackend;
  invocations: Invocation[];
  results: Map<string, object>;
}>;

function expectedClassOf(
  className: keyof typeof GRAPH_BACKEND_MEMBER_CLASSES,
  member: string,
): StatementClass | "description" {
  if (READ_REFINED_MEMBERS.has(member)) return "read";
  return CLASS_STATEMENT_CLASS[className];
}

/**
 * A session carrying every classified member, every nested port and every
 * extra member, each function recording how it was invoked and returning a
 * fresh object identifying its member.
 */
function createFakeSession(): FakeSession {
  const invocations: Invocation[] = [];
  const results = new Map<string, object>();
  function recorder(member: string) {
    const result = { member };
    results.set(member, result);
    return function (this: unknown, ...args: readonly unknown[]) {
      invocations.push({ member, receiver: this, args });
      return Promise.resolve(result);
    };
  }
  const session: Record<string, unknown> = {
    dialect: "sqlite",
    capabilities: {
      ...SQLITE_CAPABILITIES,
      execution: { ...SQLITE_CAPABILITIES.execution, atomicBatch: "session" },
      nodeUpdatePrecondition: "held-read",
    },
    tableNames: undefined,
    fulltextStrategy: undefined,
    vectorStrategy: undefined,
    fenceSql: undefined,
  };
  for (const [className, members] of Object.entries(
    GRAPH_BACKEND_MEMBER_CLASSES,
  )) {
    if (className === "identity") continue;
    for (const member of members) {
      if (member in PORT_MEMBERS) {
        const portMember = PORT_MEMBERS[member as keyof typeof PORT_MEMBERS];
        session[member] = {
          ...(member === "commands" ? { session: "transaction" } : {}),
          [portMember]: recorder(`${member}.${portMember}`),
        };
        continue;
      }
      session[member] = recorder(member);
    }
  }
  for (const member of Object.keys(EXTRA_MEMBERS)) {
    session[member] = recorder(member);
  }
  return {
    session: session as unknown as TransactionBackend,
    invocations,
    results,
  };
}

/**
 * The gateway's session layer over `session`, deciding liveness from the
 * native transaction state `session` resolves, bound over no caller's handle.
 */
function sessionLayer<T extends TransactionBackend>(session: T): T {
  return deriveTransactionGateway(session, {
    native: resolveNativeTransactionState(session),
    at: undefined,
  });
}

function observeDispatches(): Readonly<{
  dispatches: GatewayDispatch[];
  restore: () => void;
}> {
  const dispatches: GatewayDispatch[] = [];
  const restore = observeGatewayDispatches((dispatch) => {
    dispatches.push(dispatch);
  });
  return { dispatches, restore };
}

const restores: (() => void)[] = [];

afterEach(() => {
  for (const restore of restores.splice(0).toReversed()) restore();
});

/** A key no session has, which a proxied session still answers a read of. */
const ABSENT_MEMBER = "absentMember";

/** What a proxied session hands out for {@link ABSENT_MEMBER}. */
function handedOutForAbsentMember(): string {
  return ABSENT_MEMBER;
}

/** A member a test writes onto a derivation directly; never called. */
function insertEdgeWrittenDirectly(): Promise<never> {
  return Promise.reject(new Error("never called"));
}

/** A transaction command port of its own; its commands are never executed. */
function commandsPort(): GraphCommandPort {
  return {
    session: "transaction",
    execute: () => Promise.reject(new Error("never executed")),
  };
}

function callMember(
  target: object,
  member: string,
  args: readonly unknown[],
): unknown {
  const value = Reflect.get(target, member) as (
    ...callArguments: readonly unknown[]
  ) => unknown;
  return value(...args);
}

describe("the write gateway classifies every dispatch", () => {
  it("pins the member classes it classifies by", () => {
    expect(Object.keys(GRAPH_BACKEND_MEMBER_CLASSES).toSorted()).toEqual(
      Object.keys(CLASS_STATEMENT_CLASS).toSorted(),
    );
  });

  it("wraps every classified member, nested port and extra member, forwarding arguments unchanged", async () => {
    const { session, invocations, results } = createFakeSession();
    const gateway = sessionLayer(session);
    const { dispatches, restore } = observeDispatches();
    restores.push(restore);

    const cases: { member: string; expected: StatementClass }[] = [];
    for (const [className, members] of Object.entries(
      GRAPH_BACKEND_MEMBER_CLASSES,
    ) as [keyof typeof GRAPH_BACKEND_MEMBER_CLASSES, readonly string[]][]) {
      for (const member of members) {
        const expected = expectedClassOf(className, member);
        if (expected === "description") continue;
        cases.push({ member, expected });
      }
    }
    for (const [member, expected] of Object.entries(EXTRA_MEMBERS)) {
      cases.push({ member, expected });
    }

    for (const { member, expected } of cases) {
      dispatches.length = 0;
      invocations.length = 0;
      const args = [{ argumentOf: member }, 2] as const;
      const port = PORT_MEMBERS[member as keyof typeof PORT_MEMBERS] as
        string | undefined;
      const dispatched = port === undefined ? member : `${member}.${port}`;
      const result =
        port === undefined ?
          await callMember(gateway, member, args)
        : await callMember(Reflect.get(gateway, member) as object, port, args);

      expect(
        { member: dispatched, dispatches, invocations: invocations.length },
        `dispatch of ${dispatched}`,
      ).toEqual({
        member: dispatched,
        dispatches: [{ member: dispatched, statementClass: expected }],
        invocations: 1,
      });
      expect(invocations[0]?.args, `arguments of ${dispatched}`).toEqual(args);
      expect(
        invocations[0]?.args[0],
        `argument identity of ${dispatched}`,
      ).toBe(args[0]);
      expect(result, `result of ${dispatched}`).toBe(results.get(dispatched));
    }
  });

  it("classifies raw SQL by its control brand, failing closed on an unbranded statement", async () => {
    const { session } = createFakeSession();
    const gateway = sessionLayer(session);
    const { dispatches, restore } = observeDispatches();
    restores.push(restore);

    await gateway.execute(asCompiledRowsSql(sql`SELECT 1`));
    await gateway.execute(asControlSql(asCompiledRowsSql(sql`SELECT 1`)));
    await gateway.executeStatement?.(
      asCompiledStatementSql(sql`SAVEPOINT unbranded`),
    );
    await gateway.executeStatement?.(
      asControlSql(asCompiledStatementSql(sql`SAVEPOINT branded`)),
    );

    expect(dispatches.map((dispatch) => dispatch.statementClass)).toEqual([
      "effect",
      "control",
      "effect",
      "control",
    ]);
  });

  it("classifies raw SQL by its read and scratch brands, a write brand outranking both", async () => {
    const { session } = createFakeSession();
    const gateway = sessionLayer(session);
    const { dispatches, restore } = observeDispatches();
    restores.push(restore);

    await gateway.execute(asCompiledSelectSql(sql`SELECT 1`));
    await gateway.execute(
      asCompiledScratchRowsSql(
        sql`UPDATE "typegraph_iterative_run" SET depth = 1 RETURNING node_id`,
      ),
    );
    await gateway.executeTemporaryStatement?.(
      asCompiledTemporaryStatementSql(
        sql`DROP TABLE IF EXISTS "typegraph_iterative_run"`,
      ),
    );
    await gateway.execute(
      asCompiledWriteRowsSql(asCompiledSelectSql(sql`SELECT 2`)),
    );
    await gateway.execute(asCompiledRowsSql(sql`SELECT 3 FOR UPDATE`));

    expect(dispatches.map((dispatch) => dispatch.statementClass)).toEqual([
      "read",
      "scratch",
      "scratch",
      "effect",
      "effect",
    ]);
  });

  it("refuses every class of statement, scratch included, once the engine ended the session's transaction", async () => {
    const { session, invocations } = createFakeSession();
    const gateway = sessionLayer(session);
    const { dispatches, restore } = observeDispatches();
    restores.push(restore);
    const cause = new Error("the engine ended the transaction");
    recordNativeGenerationEnd(
      resolveNativeTransactionState(session),
      "ended",
      cause,
    );

    const refusals = await Promise.all(
      [
        () => gateway.execute(asCompiledSelectSql(sql`SELECT 1`)),
        () =>
          gateway.execute(
            asCompiledScratchRowsSql(
              sql`UPDATE "typegraph_iterative_run" SET depth = 1 RETURNING node_id`,
            ),
          ),
        () =>
          gateway.executeTemporaryStatement?.(
            asCompiledTemporaryStatementSql(
              sql`DROP TABLE IF EXISTS "typegraph_iterative_run"`,
            ),
          ),
        () => gateway.execute(asControlSql(asCompiledRowsSql(sql`SELECT 1`))),
        () => gateway.execute(asCompiledRowsSql(sql`DELETE FROM t`)),
      ].map(async (dispatch) => {
        try {
          await dispatch();
        } catch (error) {
          return error instanceof TransactionClosedError && error.cause;
        }
        return "sent";
      }),
    );

    expect(dispatches.map((dispatch) => dispatch.statementClass)).toEqual([
      "read",
      "scratch",
      "scratch",
      "control",
      "effect",
    ]);
    expect(refusals).toEqual([cause, cause, cause, cause, cause]);
    expect(invocations).toEqual([]);
    // A member that sends no statement still answers.
    gateway.compileSql?.(sql`SELECT 3`);
    expect(invocations.map((invocation) => invocation.member)).toEqual([
      "compileSql",
    ]);
  });

  it("classifies an executeRaw read only for the exact text of a read template being executed", async () => {
    const { session } = createFakeSession();
    const gateway = sessionLayer(session);
    const executeRaw = requireDefined(gateway.executeRaw);
    const { dispatches, restore } = observeDispatches();
    restores.push(restore);
    const compiled = asCompiledSelectSql(sql`SELECT 'registered' AS id`);
    const template = { sql: "SELECT 'registered' AS id", params: [] };
    registerReadTemplate(compiled, template);
    // A statement without the read brand registers nothing.
    const unbranded = { sql: "SELECT 'unbranded' AS id", params: [] };
    registerReadTemplate(
      asCompiledRowsSql(sql`SELECT 'unbranded' AS id`),
      unbranded,
    );

    await executeReadTemplate(template, () => executeRaw(template.sql, []));
    await executeReadTemplate(unbranded, () => executeRaw(unbranded.sql, []));
    // Once its execution settles, the template's text is no longer a read.
    await executeRaw(template.sql, []);
    await executeReadTemplate(template, () =>
      executeRaw(
        'INSERT INTO "typegraph_nodes" SELECT * FROM UNNEST($1::text[])',
        [],
      ),
    );
    await executeReadTemplate(template, () =>
      executeRaw(`${template.sql} `, []),
    );

    expect(dispatches.map((dispatch) => dispatch.statementClass)).toEqual([
      "read",
      "effect",
      "effect",
      "effect",
      "effect",
    ]);
  });

  it("dispatches every executor of the session's atomic registration through the gateway", async () => {
    const { session } = createFakeSession();
    const executed: string[] = [];
    registerAtomicSqlProgram(session, () => {
      executed.push("executeAtomicBatch");
      return Promise.resolve([]);
    });
    // The limits each family's registration validates, so the profile is a
    // real one and the gateway must keep them readable on its executors.
    const familyMetadata: Readonly<Record<string, object>> = {
      replaceNodes: { maxEntries: { plain: 1, claimed: 1 } },
      updateNodes: { maxEntries: 1 },
      updateEdges: { maxEntries: 1 },
      mutateNodes: { maxEntries: 1 },
      mutateEdges: { maxEntries: { resolvedSet: 1, durableConvergence: 1 } },
    };
    const profile = Object.fromEntries(
      ATOMIC_MUTATION_PROGRAM_FAMILIES.map((family) => [
        family,
        Object.assign(() => {
          executed.push(family);
          return Promise.resolve(0);
        }, familyMetadata[family]),
      ]),
    ) as unknown as AtomicMutationProgramRegistration;
    registerAtomicMutationPrograms(session, profile);
    const gateway = sessionLayer(session);
    const { dispatches, restore } = observeDispatches();
    restores.push(restore);

    await resolveRegisteredAtomicSqlBatchExecutor(gateway)?.([]);
    const programs = resolveAtomicMutationPrograms(gateway);
    for (const family of ATOMIC_MUTATION_PROGRAM_FAMILIES) {
      const executor = programs?.[family] as
        ((input: unknown) => Promise<unknown>) | undefined;
      await executor?.({ kind: "convergence", entries: [] });
    }

    const seams = ["executeAtomicBatch", ...ATOMIC_MUTATION_PROGRAM_FAMILIES];
    expect(executed).toEqual(seams);
    for (const [family, metadata] of Object.entries(familyMetadata)) {
      const executor = programs?.[family as keyof typeof programs] as object;
      expect(
        Reflect.get(executor, "maxEntries"),
        `limits of ${family}`,
      ).toEqual(Reflect.get(metadata, "maxEntries"));
    }
    expect(dispatches).toEqual(
      seams.map((seam) => ({
        member: `atomic.${seam}`,
        statementClass: "effect",
      })),
    );
  });

  it("keeps the base session's capabilities on both layers", () => {
    const { session } = createFakeSession();
    const gateway = sessionLayer(session);
    const binding = bindGatewayCharge(gateway, () => {
      // No counter: only the capabilities are under test.
    });

    expect(gateway.capabilities).toEqual(session.capabilities);
    expect(binding.capabilities).toEqual(session.capabilities);
    expect(binding.capabilities.execution.atomicBatch).toBe("session");
    expect(binding.capabilities.nodeUpdatePrecondition).toBe("held-read");
  });
});

// ---------------------------------------------------------------------------
// The call layer's charge
// ---------------------------------------------------------------------------

describe("the call layer charges a settled effect-bearing dispatch", () => {
  it("charges effects once each settles, and never a read or a control dispatch", async () => {
    const { session } = createFakeSession();
    const gateway = sessionLayer(session);
    let charges = 0;
    const binding = bindGatewayCharge(gateway, () => {
      charges += 1;
    });

    await binding.getNode("graph", "Kind", "id");
    await binding.lockNodes("graph", "Kind", [], "update");
    await binding.execute(asControlSql(asCompiledRowsSql(sql`SELECT 1`)));
    expect(charges).toBe(0);

    const pending = binding.insertEdge({} as never);
    expect(charges).toBe(0);
    await pending;
    expect(charges).toBe(1);

    await binding.execute(asCompiledRowsSql(sql`SELECT 1`));
    expect(charges).toBe(2);
  });

  it("never charges a read- or scratch-branded statement or compileSql, and charges a locking read", async () => {
    const { session } = createFakeSession();
    const gateway = sessionLayer(session);
    let charges = 0;
    const binding = bindGatewayCharge(gateway, () => {
      charges += 1;
    });

    await binding.execute(asCompiledSelectSql(sql`SELECT 1`));
    await binding.execute(
      asCompiledScratchRowsSql(
        sql`INSERT INTO "typegraph_iterative_run" (node_id) VALUES (${"a"}) RETURNING node_id`,
      ),
    );
    binding.compileSql?.(sql`SELECT 1`);
    expect(charges).toBe(0);

    await binding.execute(
      asCompiledRowsSql(sql`SELECT id FROM "typegraph_nodes" FOR UPDATE`),
    );
    expect(charges).toBe(1);
  });

  it("charges an effect-bearing dispatch that throws or rejects", async () => {
    const { session } = createFakeSession();
    Reflect.set(session, "insertNode", () => {
      throw new Error("synchronous failure");
    });
    Reflect.set(session, "updateEdge", () =>
      Promise.reject(new Error("asynchronous failure")),
    );
    const gateway = sessionLayer(session);
    let charges = 0;
    const binding = bindGatewayCharge(gateway, () => {
      charges += 1;
    });

    expect(() => binding.insertNode({} as never)).toThrow(
      "synchronous failure",
    );
    await expect(binding.updateEdge({} as never)).rejects.toThrow(
      "asynchronous failure",
    );
    expect(charges).toBe(2);
  });

  it("charges the call layer's dispatches to the call alone, not the session layer's", async () => {
    const { session } = createFakeSession();
    const gateway = sessionLayer(session);
    let first = 0;
    let second = 0;
    const firstBinding = bindGatewayCharge(gateway, () => {
      first += 1;
    });
    const secondBinding = bindGatewayCharge(gateway, () => {
      second += 1;
    });

    await firstBinding.insertEdge({} as never);
    await gateway.insertEdge({} as never);
    await secondBinding.deleteEdge({} as never);
    await secondBinding.deleteEdge({} as never);

    expect({ first, second }).toEqual({ first: 1, second: 2 });
    expect(gatewaySessionBackend(firstBinding)).toBe(session);
    expect(gatewaySessionBackend(gateway)).toBe(session);
  });

  it("is derived from the session layer while reading each session member live", async () => {
    const { session, invocations } = createFakeSession();
    const gateway = sessionLayer(session);
    const binding = bindGatewayCharge(gateway, () => {
      // Charges are not under test here.
    });
    const chain = backendDerivationChain(binding);
    console.log("call layer derivation chain length:", chain.length);
    expect(chain.slice(0, 3)).toEqual([binding, gateway, session]);

    const handedOut = binding.insertEdge;
    expect(binding.insertEdge).toBe(handedOut);

    const replaced = function (this: unknown, ...args: readonly unknown[]) {
      invocations.push({ member: "replaced insertEdge", receiver: this, args });
      return Promise.resolve({ member: "replaced insertEdge" });
    };
    (session as unknown as Record<string, unknown>)["insertEdge"] = replaced;
    const rewrapped = binding.insertEdge;
    expect(rewrapped).not.toBe(handedOut);
    await rewrapped({} as never);
    console.log("invocations after replacement:", invocations);
    expect(invocations.at(-1)?.member).toBe("replaced insertEdge");
  });

  it("forwards, unwrapped and absent, a member the session does not have", () => {
    const { session } = createFakeSession();
    expect(ABSENT_MEMBER in session).toBe(false);
    const answering = new Proxy(session, {
      get: (target, property, receiver) =>
        property === ABSENT_MEMBER ?
          handedOutForAbsentMember
        : (Reflect.get(target, property, receiver) as unknown),
    });
    const binding = bindGatewayCharge(sessionLayer(answering), () => {
      // Charges are not under test here.
    });

    expect(Reflect.get(binding, ABSENT_MEMBER)).toBe(handedOutForAbsentMember);
    expect(ABSENT_MEMBER in binding).toBe(false);
  });

  it("hands back a member written onto it directly, as any derivation does", () => {
    const { session } = createFakeSession();
    const binding = bindGatewayCharge(sessionLayer(session), () => {
      // Charges are not under test here.
    });
    expect(typeof binding.insertEdge).toBe("function");

    (binding as unknown as Record<string, unknown>)["insertEdge"] =
      insertEdgeWrittenDirectly;

    expect(binding.insertEdge).toBe(insertEdgeWrittenDirectly);
    expect(session.insertEdge).not.toBe(insertEdgeWrittenDirectly);
  });

  it("resolves a derivation over a call layer to the session backend beneath it", async () => {
    const { session } = createFakeSession();
    const gateway = sessionLayer(session);
    let charges = 0;
    const binding = bindGatewayCharge(gateway, () => {
      charges += 1;
    });
    const sibling = bindGatewayCharge(gateway, () => {
      // Charges are not under test here.
    });
    // A derivation of an operation's handle (`withOverrides`).
    const decorated = deriveBackend(binding, {});
    const { dispatches, restore } = observeDispatches();
    restores.push(restore);

    // What an engine member handed the session object issues on it
    // (`lineage.revision`, `recordedTime.revisionNow`).
    const engineSession = gatewaySessionBackend(decorated);
    await engineSession.getNode("graph", "Kind", "id");
    await engineSession.insertEdge({} as never);

    console.log("dispatches through the gateway beneath the engine:", {
      dispatches,
      charges,
    });
    expect(engineSession).toBe(session);
    expect({ dispatches, charges }).toEqual({ dispatches: [], charges: 0 });
    expect(isSameSessionBackend(decorated, sibling)).toBe(true);
    expect(isSameSessionBackend(sibling, decorated)).toBe(true);
  });

  it("carries the session's command identity onto each commands port it wraps, a replaced one included", () => {
    const { session } = createFakeSession();
    const binding = bindGatewayCharge(sessionLayer(session), () => {
      // Charges are not under test here.
    });
    const acquired: GraphWriteFenceAcquisition = {
      isolation: "read_committed",
      fenceRow: "advanced",
    };
    function decisionThrough(
      wrapped: GraphCommandPort,
      sessionPort: GraphCommandPort,
    ) {
      return presentFenceEvidence(
        wrapped,
        mintGraphCommandCoordination(sessionPort, "graph", acquired),
        "graph",
        "post-fence-commits",
      );
    }

    const first = commandsPort();
    Reflect.set(session, "commands", first);
    const wrappedFirst = binding.commands;
    // Read between the swaps: the derivation now holds a computed member.
    expect(decisionThrough(wrappedFirst, first)).toEqual({
      decision: "admitted",
      acquisition: acquired,
    });

    const replaced = commandsPort();
    Reflect.set(session, "commands", replaced);
    const wrappedReplaced = binding.commands;

    const observed = {
      rewrapped: wrappedReplaced !== wrappedFirst,
      replacedSession: decisionThrough(wrappedReplaced, replaced),
      firstSession: decisionThrough(wrappedReplaced, first),
    };
    console.log("coordination read through the rewrapped port:", observed);
    expect(observed).toEqual({
      rewrapped: true,
      replacedSession: { decision: "admitted", acquisition: acquired },
      firstSession: {
        decision: "evidence-refused",
        refusal: { code: "EVIDENCE_OTHER_GENERATION", unit: undefined },
      },
    });
  });

  it("binds a call only over a session's gateway", () => {
    const { session } = createFakeSession();

    expect(() =>
      bindGatewayCharge(session, () => {
        // Never reached: the binding is refused.
      }),
    ).toThrow(CompilerInvariantError);
  });

  it("fires a one-shot beforeDispatch hook once across read, control, effect, port, and atomic dispatches while skipping statement-free members", async () => {
    const { session, invocations } = createFakeSession();
    registerAtomicSqlProgram(session, () => Promise.resolve([]));
    registerAtomicMutationPrograms(session, {
      updateNodes: Object.assign(() => Promise.resolve(0), { maxEntries: 1 }),
    } as unknown as AtomicMutationProgramRegistration);
    const gateway = sessionLayer(session);
    const slot: GatewayBeforeDispatchSlot = { beforeDispatch: undefined };
    const binding = bindGatewayCharge(
      gateway,
      () => {
        // Charge not under test here.
      },
      slot,
    );
    const events: string[] = [];

    // Statement-free member skips the hook and leaves it armed.
    slot.beforeDispatch = () => {
      events.push("hook:after-statement-free");
    };
    binding.compileSql?.(sql`SELECT 1`);
    expect(events).toEqual([]);
    expect(slot.beforeDispatch).toBeDefined();

    // Read dispatch fires hook once before invoke; second dispatch skips it.
    await binding.getNode("graph", "Kind", "id-1");
    await binding.getNode("graph", "Kind", "id-2");
    expect(events).toEqual(["hook:after-statement-free"]);
    expect(slot.beforeDispatch).toBeUndefined();

    // Control dispatch fires hook once.
    slot.beforeDispatch = () => {
      events.push("hook:control");
    };
    await binding.lockNodes("graph", "Kind", [], "update");
    await binding.lockNodes("graph", "Kind", [], "update");
    expect(events).toEqual(["hook:after-statement-free", "hook:control"]);

    // Effect dispatch fires hook once.
    slot.beforeDispatch = () => {
      events.push("hook:effect");
    };
    await binding.insertEdge({} as never);
    await binding.insertEdge({} as never);
    expect(events).toEqual([
      "hook:after-statement-free",
      "hook:control",
      "hook:effect",
    ]);

    // Port-path dispatch fires hook once.
    slot.beforeDispatch = () => {
      events.push("hook:port");
    };
    await binding.catalog?.tableExists("typegraph_nodes");
    await binding.catalog?.tableExists("typegraph_nodes");
    expect(events).toEqual([
      "hook:after-statement-free",
      "hook:control",
      "hook:effect",
      "hook:port",
    ]);

    // Atomic-registration dispatch fires hook once.
    slot.beforeDispatch = () => {
      events.push("hook:atomic");
    };
    const atomicBatch = requireDefined(
      resolveRegisteredAtomicSqlBatchExecutor(binding),
    );
    await atomicBatch([]);
    await atomicBatch([]);
    expect(events).toEqual([
      "hook:after-statement-free",
      "hook:control",
      "hook:effect",
      "hook:port",
      "hook:atomic",
    ]);
    expect(invocations.length).toBeGreaterThan(0);
  });

  it("runs beforeDispatch before native refusal and propagates a hook throw without charging, observing a dispatch, recording a native failure, or invoking", () => {
    const { session, invocations } = createFakeSession();
    const native = resolveNativeTransactionState(session);
    const gateway = sessionLayer(session);
    const { dispatches, restore } = observeDispatches();
    restores.push(restore);
    // Native session has already ended, so nativeStatementRefusal would reject.
    recordNativeGenerationEnd(native, "ended", new Error("native ended"));

    let charges = 0;
    let hookCalls = 0;
    const hookError = new Error("before-dispatch start refusal");
    const slot: GatewayBeforeDispatchSlot = {
      beforeDispatch: () => {
        hookCalls += 1;
        throw hookError;
      },
    };
    const binding = bindGatewayCharge(
      gateway,
      () => {
        charges += 1;
      },
      slot,
    );

    let thrownFirst: unknown;
    try {
      void binding.insertEdge({} as never);
    } catch (error) {
      thrownFirst = error;
    }

    expect(thrownFirst).toBe(hookError);
    expect(hookCalls).toBe(1);
    expect(slot.beforeDispatch).toBeDefined();

    // Hook stays armed after throwing, so a second dispatch retries and throws again.
    let thrownSecond: unknown;
    try {
      void binding.insertEdge({} as never);
    } catch (error) {
      thrownSecond = error;
    }

    expect(thrownSecond).toBe(hookError);
    expect(hookCalls).toBe(2);
    expect(slot.beforeDispatch).toBeDefined();
    expect(charges).toBe(0);
    expect(dispatches).toEqual([]);
    expect(invocations).toEqual([]);
    expect(native.generation.undeterminedAbort).toBeUndefined();
    expect(native.doom.failure).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Root calls of a real session
// ---------------------------------------------------------------------------

const Person = defineNode("Person", {
  schema: z.object({ name: z.string() }),
});
const knows = defineEdge("knows", {
  schema: z.object({ since: z.string() }),
});
const graph = defineGraph({
  id: "transaction_gateway",
  nodes: { Person: { type: Person } },
  edges: { knows: { type: knows, from: [Person], to: [Person] } },
});

/** Every root call the gateway charged while `run` ran, with its final marks. */
async function chargedRoots(
  run: () => Promise<unknown>,
): Promise<readonly number[]> {
  const roots = new Set<OperationEntry>();
  const restore = observeOperationEffectMarks((root) => {
    roots.add(root);
  });
  try {
    await run();
  } finally {
    restore();
  }
  return [...roots].map((root) => operationEffectMarks(root));
}

describe("the call layer consumes the adapter's no-change receipts", () => {
  type Params = Readonly<{ id: string }>;

  /** A native member that refuses with a receipt for `branch` on its params. */
  function refusingWithReceipt(
    branch: Parameters<typeof mintNoChangeReceipt>[0]["branch"],
    coverage: (params: Params) => readonly object[] = (params) => [params],
  ) {
    return function nativeMember(params: Params): Promise<never> {
      const refusal = new Error(`refused ${params.id}`);
      mintNoChangeReceipt({
        subject: refusal,
        branch,
        attempt: { member: nativeMember, params: coverage(params) },
      });
      return Promise.reject(refusal);
    };
  }

  function chargedBinding(session: TransactionBackend): Readonly<{
    binding: TransactionBackend;
    charges: () => number;
  }> {
    let charges = 0;
    const binding = bindGatewayCharge(sessionLayer(session), () => {
      charges += 1;
    });
    return { binding, charges: () => charges };
  }

  it("does not charge a refusal whose receipt covers the whole submission", async () => {
    const { session } = createFakeSession();
    Reflect.set(
      session,
      "insertUnique",
      refusingWithReceipt("insert-unique.foreign-holder"),
    );
    const { binding, charges } = chargedBinding(session);

    await expect(
      callMember(binding, "insertUnique", [{ id: "a" }]),
    ).rejects.toThrow("refused a");
    expect(charges()).toBe(0);
  });

  it("does not charge a member returning no object whose receipt rides on its argument", async () => {
    const { session } = createFakeSession();
    function insertNodeIfAbsent(params: Params): Promise<undefined> {
      mintNoChangeReceipt({
        subject: params,
        branch: "node-insert-if-absent.occupied",
        attempt: { member: insertNodeIfAbsent, params: [params] },
      });
      return Promise.resolve(undefined);
    }
    Reflect.set(session, "insertNodeIfAbsent", insertNodeIfAbsent);
    const { binding, charges } = chargedBinding(session);

    await callMember(binding, "insertNodeIfAbsent", [{ id: "a" }]);
    expect(charges()).toBe(0);
  });

  it("charges a member returning a row, whatever receipt rides on its argument", async () => {
    const { session } = createFakeSession();
    function insertNodeIfAbsent(params: Params): Promise<object> {
      mintNoChangeReceipt({
        subject: params,
        branch: "node-insert-if-absent.occupied",
        attempt: { member: insertNodeIfAbsent, params: [params] },
      });
      return Promise.resolve({ id: params.id });
    }
    Reflect.set(session, "insertNodeIfAbsent", insertNodeIfAbsent);
    const { binding, charges } = chargedBinding(session);

    await callMember(binding, "insertNodeIfAbsent", [{ id: "a" }]);
    expect(charges()).toBe(1);
  });

  it("does not charge a command the adapter reports unsupported", async () => {
    const { session } = createFakeSession();
    const unsupported = { outcome: "unsupported" };
    const execute = function executeCommand(command: object): Promise<object> {
      mintNoChangeReceipt({
        subject: unsupported,
        branch: "command.unsupported",
        attempt: { member: executeCommand, params: [command] },
      });
      return Promise.resolve(unsupported);
    };
    Reflect.set(session, "commands", { session: "transaction", execute });
    const { binding, charges } = chargedBinding(session);

    const result = await requireDefined(binding.commands).execute({} as never, {
      session: "transaction",
      coordination: "none",
    });
    expect(result).toBe(unsupported);
    expect(charges()).toBe(0);
  });

  it("charges a batch whose receipt covers only the failed chunk", async () => {
    const { session } = createFakeSession();
    function insertUniqueBatch(entries: readonly Params[]): Promise<never> {
      const refusal = new Error("refused the second chunk");
      mintNoChangeReceipt({
        subject: refusal,
        branch: "insert-unique-batch.foreign-holder",
        attempt: { member: insertUniqueBatch, params: entries.slice(1) },
      });
      return Promise.reject(refusal);
    }
    Reflect.set(session, "insertUniqueBatch", insertUniqueBatch);
    const { binding, charges } = chargedBinding(session);

    await expect(
      callMember(binding, "insertUniqueBatch", [[{ id: "a" }, { id: "b" }]]),
    ).rejects.toThrow("refused the second chunk");
    expect(charges()).toBe(1);
  });

  it("charges a refusal whose receipt is bound to other arguments", async () => {
    const { session } = createFakeSession();
    Reflect.set(
      session,
      "insertUnique",
      refusingWithReceipt("insert-unique.foreign-holder", () => [{ id: "x" }]),
    );
    const { binding, charges } = chargedBinding(session);

    await expect(
      callMember(binding, "insertUnique", [{ id: "a" }]),
    ).rejects.toThrow("refused a");
    expect(charges()).toBe(1);
  });

  it("charges a custom member that forwards to a minting native member", async () => {
    const { session } = createFakeSession();
    const native = refusingWithReceipt("insert-unique.foreign-holder");
    Reflect.set(session, "insertUnique", (params: Params) => native(params));
    const { binding, charges } = chargedBinding(session);

    await expect(
      callMember(binding, "insertUnique", [{ id: "a" }]),
    ).rejects.toThrow("refused a");
    expect(charges()).toBe(1);
  });

  it("consumes the receipt it honours, so no later reader can take it", async () => {
    const { session } = createFakeSession();
    Reflect.set(
      session,
      "insertUnique",
      refusingWithReceipt("insert-unique.foreign-holder"),
    );
    const { binding, charges } = chargedBinding(session);
    const params = { id: "a" };
    const failure = await (
      callMember(binding, "insertUnique", [params]) as Promise<never>
    ).catch((error: unknown) => error);

    expect(charges()).toBe(0);
    expect(
      takeNoChangeReceipt(failure, [params], session.insertUnique),
    ).toBeUndefined();
  });
});

describe("a root call's counter", () => {
  it("advances for an edge create and an edge update, which the hand-placed boundary does not observe", async () => {
    const store = await createInitializedStore(graph, createTestBackend());
    const alice = await store.nodes.Person.create({ name: "Alice" });
    const bob = await store.nodes.Person.create({ name: "Bob" });

    const { created, updated } = await store.transaction(async (tx) => {
      let edgeId = "";
      const createdRoots = await chargedRoots(async () => {
        const edge = await tx.edges.knows.create(alice, bob, {
          since: "2024",
        });
        edgeId = edge.id;
      });
      const updatedRoots = await chargedRoots(() =>
        tx.edges.knows.update(edgeId as never, { since: "2025" }),
      );
      return { created: createdRoots, updated: updatedRoots };
    });

    expect(created.length).toBeGreaterThan(0);
    expect(created.every((marks) => marks > 0)).toBe(true);
    expect(updated.length).toBeGreaterThan(0);
    expect(updated.every((marks) => marks > 0)).toBe(true);
  });

  it("does not advance for a pure read inside a transaction", async () => {
    const store = await createInitializedStore(graph, createTestBackend());
    const alice = await store.nodes.Person.create({ name: "Alice" });

    const read = await store.transaction(async (tx) =>
      chargedRoots(async () => {
        await tx.nodes.Person.getById(alice.id);
        await tx.nodes.Person.getByIds([alice.id]);
      }),
    );

    expect(read).toEqual([]);
  });

  it("is kept on the root operation: children share the root's binding, sibling roots do not", async () => {
    const backend = createTestBackend();
    await backend.transaction(async (transaction) => {
      const session = openTransactionSession(
        transaction as unknown as StoreTransactionBackend,
        "adopted",
      );
      const root = enterOperation(session);
      const child = enterOperation(session, root);
      const sibling = enterOperation(session);

      expect(child.backend).toBe(root.backend);
      expect(root.control).toBe(root.backend);
      expect(sibling.backend).not.toBe(root.backend);

      await root.backend.execute(
        asControlSql(asCompiledRowsSql(sql`SELECT 1`)),
      );
      await child.backend.getNode("transaction_gateway", "Person", "absent");
      expect(operationEffectMarks(root)).toBe(0);

      await child.backend.execute(asCompiledRowsSql(sql`SELECT 1`));
      expect(operationEffectMarks(root)).toBe(1);
      expect(operationEffectMarks(child)).toBe(1);
      expect(operationEffectMarks(sibling)).toBe(0);
    });
  });

  it("keeps a real session's capabilities on its gateway", async () => {
    const backend = createTestBackend();
    await backend.transaction((transaction) => {
      const session = openTransactionSession(
        transaction as unknown as StoreTransactionBackend,
        "adopted",
      );
      const operation = enterOperation(session);

      expect(operation.backend.capabilities).toEqual(transaction.capabilities);
      expect(operation.control.capabilities).toEqual(transaction.capabilities);
      return Promise.resolve();
    });
  });
});

// ---------------------------------------------------------------------------
// Statement brands in a real session
// ---------------------------------------------------------------------------

const dependsOn = defineEdge("dependsOn", { schema: z.object({}) });
const acyclicGraph = defineGraph({
  id: "transaction_gateway_acyclic",
  nodes: { Person: { type: Person } },
  edges: {
    dependsOn: {
      type: dependsOn,
      from: [Person],
      to: [Person],
      cardinality: "many",
      acyclic: true,
    },
  },
});

/** The classes the gateway gave each dispatch of `member` while `run` ran. */
async function dispatchedClasses(
  member: string,
  run: () => Promise<unknown>,
): Promise<readonly StatementClass[]> {
  const { dispatches, restore } = observeDispatches();
  try {
    await run();
  } finally {
    restore();
  }
  return dispatches
    .filter((dispatch) => dispatch.member === member)
    .map((dispatch) => dispatch.statementClass);
}

describe("a root call's counter over branded statements", () => {
  it("does not advance for a query terminal, run through execute and then through its raw read template", async () => {
    const store = await createInitializedStore(graph, createTestBackend());
    await store.nodes.Person.create({ name: "Alice" });

    const { roots, executeRaw } = await store.transaction(async (tx) => {
      const query = tx
        .query()
        .from("Person", "p")
        .select((ctx) => ({ name: ctx.p.name }));
      let rawClasses: readonly StatementClass[] = [];
      const charged = await chargedRoots(async () => {
        rawClasses = await dispatchedClasses("executeRaw", async () => {
          expect(await query.execute()).toEqual([{ name: "Alice" }]);
          expect(await query.execute()).toEqual([{ name: "Alice" }]);
        });
      });
      return { roots: charged, executeRaw: rawClasses };
    });

    expect(roots).toEqual([]);
    expect(executeRaw).not.toEqual([]);
    expect(
      executeRaw.filter((statementClass) => statementClass !== "read"),
    ).toEqual([]);
  });

  it("does not advance for the acyclicity probe that refuses a cycle-closing edge", async () => {
    const store = await createInitializedStore(
      acyclicGraph,
      createTestBackend(),
    );
    const alice = await store.nodes.Person.create({ name: "Alice" });
    const bob = await store.nodes.Person.create({ name: "Bob" });
    await store.edges.dependsOn.create(alice, bob, {});

    const refused = await store.transaction(async (tx) =>
      chargedRoots(async () => {
        await expect(tx.edges.dependsOn.create(bob, alice, {})).rejects.toThrow(
          EdgeAcyclicityError,
        );
      }),
    );

    expect(refused).toEqual([]);
  });

  it("does not advance for an iterative algorithm's working-table writes and reads", async () => {
    const store = await createInitializedStore(graph, createTestBackend());
    const alice = await store.nodes.Person.create({ name: "Alice" });
    const bob = await store.nodes.Person.create({ name: "Bob" });
    await store.edges.knows.create(alice, bob, { since: "2024" });

    const { dispatches, restore } = observeDispatches();
    restores.push(restore);
    const roots = await chargedRoots(() =>
      store.algorithms.weaklyConnectedComponents({ edges: ["knows"] }),
    );

    expect(roots).toEqual([]);
    const classes = dispatches.map((dispatch) => dispatch.statementClass);
    expect(classes).toContain("scratch");
    expect(classes).not.toContain("effect");
  });

  it("advances for a raw INSERT through executeRaw and for an unbranded read", async () => {
    const backend = createTestBackend();
    await createInitializedStore(graph, backend);
    await backend.transaction(async (transaction) => {
      const session = openTransactionSession(
        transaction as unknown as StoreTransactionBackend,
        "adopted",
      );
      const root = enterOperation(session);

      await root.backend.execute(
        asCompiledSelectSql(sql`SELECT COUNT(*) AS count FROM typegraph_nodes`),
      );
      expect(operationEffectMarks(root)).toBe(0);

      await root.backend.executeRaw?.(
        "INSERT INTO typegraph_nodes (graph_id, kind, id, props, version, valid_from, created_at, updated_at) SELECT graph_id, kind, id || '-copy', props, version, valid_from, created_at, updated_at FROM typegraph_nodes WHERE graph_id = ? RETURNING id",
        ["transaction_gateway"],
      );
      expect(operationEffectMarks(root)).toBe(1);

      await root.backend.execute(
        asCompiledRowsSql(sql`SELECT COUNT(*) AS count FROM typegraph_nodes`),
      );
      expect(operationEffectMarks(root)).toBe(2);
    });
  });
});
