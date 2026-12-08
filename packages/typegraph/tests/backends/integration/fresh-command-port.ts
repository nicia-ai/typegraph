/**
 * A history store over a backend whose `commands` getter hands out a new port
 * wrapper on every read.
 *
 * A custom backend may expose its command port through a getter that builds a
 * fresh wrapper object for the same pinned transaction each time it is read.
 * Nothing in the backend contract asks a property read to return the same
 * object twice, so recorded capture must not tie evidence it keeps for a
 * transaction session (the single-flight graph-lock memo) to the identity of
 * one value read off that property. Every lane runs the same writes: an
 * autocommit create, and a Store transaction that creates twice and updates,
 * which consults the session's memo on every write after the first.
 *
 * The same transaction also runs over a port getter that hands out ONE
 * wrapper per transaction, and the two must issue the same statements and
 * command calls. Equal totals alone would not show the memo is reused — both
 * lanes would also agree if each re-took the graph lock on every write — so
 * the transaction's graph-fence acquisitions are counted on their own: under a
 * keyed fence plan, exactly one, by the first write; under an
 * engine-serialized plan, none.
 *
 * Those three cases are controls: under a Store the recorded capture overlay
 * builds the transaction's command port once, so they pass with a memo that
 * names no owner at all. The last case runs the lock-only decision itself on a
 * transaction surface whose getter still hands out a new port on every read:
 * the memo of the transaction's own session serves it, and a memo or a held
 * lock another transaction filled is refused before any statement.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";

import { createStoreWithSchema, defineGraph, defineNode } from "../../../src";
import { RECORDED_GRAPH_WRITE_ADVISORY_LOCK_NAMESPACE } from "../../../src/backend/advisory-lock-namespaces";
import { resolveWriteFencePlan } from "../../../src/backend/capabilities/write-fence";
import { carryGraphCommandPortSessionMetadata } from "../../../src/backend/command-contract";
import { deriveBackend } from "../../../src/backend/derive-backend";
import type {
  GraphBackend,
  GraphCommandPort,
} from "../../../src/backend/types";
import { CompilerInvariantError } from "../../../src/errors";
import { isSqlFragment } from "../../../src/query/sql-fragment";
import {
  type Operation,
  operationSession,
} from "../../../src/store/operation-scope";
import {
  createRecordedGraphLockMemo,
  executeGraphCommand,
  fenceLockOnlyDecision,
  type GraphWriteLock,
  lockRecordedGraphDecision,
  type RecordedGraphLockMemo,
} from "../../../src/store/recorded-capture/clock";
import { requireDefined } from "../../../src/utils/presence";
import { enterTransactionOperation } from "../../test-utils";
import type { IntegrationTestContext } from "./test-context";

const FreshPortItem = defineNode("FreshPortItem", {
  schema: z.object({ label: z.string() }),
});

function freshPortGraphOf(id: string) {
  return defineGraph({
    id,
    nodes: { FreshPortItem: { type: FreshPortItem } },
    edges: {},
  });
}

const freshPortGraph = freshPortGraphOf("fresh_command_port");

type TransactionCallback = (transaction: object) => unknown;
type TransactionMember = (
  callback: TransactionCallback,
  options?: unknown,
) => unknown;

/** How a wrapped backend hands out its command port. */
type PortReads = "fresh" | "stable";

/** Statement and command calls a wrapped transaction issued. */
interface CallCounts {
  statements: number;
  commands: number;
  commandReads: number;
  /**
   * Acquisitions of the recorded per-graph write fence: a call of the fused
   * schema-and-graph fence member, or a statement that takes the graph write
   * lock by its advisory key namespace.
   */
  graphFences: number;
}

const STATEMENT_MEMBERS = ["execute", "executeRaw", "executeStatement"];

/** The backend member that takes the schema fence and the graph fence at once. */
const FUSED_GRAPH_FENCE_MEMBER = "lockSchemaVersionAndGraphWrite";

/**
 * A statement member call's SQL text and parameters: a raw string as given, a
 * query as the transaction compiles it, and nothing for anything else.
 */
function statementText(
  transaction: Pick<GraphBackend, "compileSql">,
  args: readonly unknown[],
): string {
  const [statement, params] = args;
  if (typeof statement === "string") {
    return `${statement} ${JSON.stringify(params ?? [])}`;
  }
  if (!isSqlFragment(statement) || transaction.compileSql === undefined) {
    return "";
  }
  const compiled = transaction.compileSql(statement);
  return `${compiled.sql} ${JSON.stringify(compiled.params)}`;
}

/** Whether a statement member call takes the recorded graph write lock. */
function takesGraphWriteLock(
  transaction: Pick<GraphBackend, "compileSql">,
  args: readonly unknown[],
): boolean {
  return statementText(transaction, args).includes(
    RECORDED_GRAPH_WRITE_ADVISORY_LOCK_NAMESPACE,
  );
}

/**
 * `value`'s own function members, each counted into `counts` under `key`, and
 * under `graphFences` as well when `acquiresGraphFence` says the call does.
 */
function countedMembers(
  value: object,
  names: readonly string[],
  counts: CallCounts,
  key: keyof CallCounts,
  acquiresGraphFence: (args: readonly unknown[]) => boolean = () => false,
): PropertyDescriptorMap {
  const members: PropertyDescriptorMap = {};
  for (const name of names) {
    const member: unknown = Reflect.get(value, name);
    if (typeof member !== "function") continue;
    members[name] = {
      enumerable: true,
      value: (...args: unknown[]): unknown => {
        counts[key] += 1;
        if (acquiresGraphFence(args)) counts.graphFences += 1;
        return Reflect.apply(member, value, args) as unknown;
      },
    };
  }
  return members;
}

/** The fused schema-and-graph fence member, counted as a graph fence. */
function countedFusedGraphFence(
  value: object,
  counts: CallCounts,
): PropertyDescriptorMap {
  const member: unknown = Reflect.get(value, FUSED_GRAPH_FENCE_MEMBER);
  if (typeof member !== "function") return {};
  return {
    [FUSED_GRAPH_FENCE_MEMBER]: {
      enumerable: true,
      value: (...args: unknown[]): unknown => {
        counts.graphFences += 1;
        return Reflect.apply(member, value, args) as unknown;
      },
    },
  };
}

/**
 * A hand-written backend over `backend`: every member is `backend`'s own
 * (backend members are receiver-free by contract), except a `commands`
 * getter and a `transaction` member that hands its callback each
 * transaction it opens built the same way. Under `fresh` the getter returns
 * a new wrapper around the same port on every read; under `stable`, one
 * wrapper for the object's lifetime. With `counts`, a transaction's
 * statement members and command port members count their calls.
 */
function withCommandPorts<T extends object>(
  backend: T,
  reads: PortReads,
  counts?: CallCounts,
): T {
  const inTransaction = !("transaction" in backend);
  const counting = inTransaction ? counts : undefined;
  const wrapPort = (): unknown => {
    const commands: unknown = Reflect.get(backend, "commands");
    if (typeof commands !== "object" || commands === null) return commands;
    if (counting === undefined) return { ...commands };
    return Object.create(
      commands,
      countedMembers(commands, Object.keys(commands), counting, "commands"),
    ) as unknown;
  };
  let stablePort: unknown;
  const members: PropertyDescriptorMap = {
    ...(counting === undefined ?
      {}
    : {
        ...countedMembers(
          backend,
          STATEMENT_MEMBERS,
          counting,
          "statements",
          (args) => takesGraphWriteLock(backend, args),
        ),
        ...countedFusedGraphFence(backend, counting),
      }),
    commands: {
      enumerable: true,
      get(): unknown {
        if (counting !== undefined) counting.commandReads += 1;
        if (reads === "fresh") return wrapPort();
        stablePort ??= wrapPort();
        return stablePort;
      },
    },
  };
  const transaction: unknown = Reflect.get(backend, "transaction");
  if (typeof transaction === "function") {
    const open = transaction as TransactionMember;
    members["transaction"] = {
      enumerable: true,
      value: (callback: TransactionCallback, options?: unknown): unknown =>
        open(
          (opened: object) => callback(withCommandPorts(opened, reads, counts)),
          options,
        ),
    };
  }
  return Object.create(backend, members) as T;
}

/**
 * A history Store over `backend` wrapped with `reads`, after one autocommit
 * create; then the calls its transaction of two creates and an update issues.
 */
async function transactionCalls(
  backend: object,
  reads: PortReads,
  graphId: string,
): Promise<CallCounts> {
  const counts: CallCounts = {
    statements: 0,
    commands: 0,
    commandReads: 0,
    graphFences: 0,
  };
  const wrapped = withCommandPorts(
    backend as ReturnType<IntegrationTestContext["getStore"]>["backend"],
    reads,
    counts,
  );
  const [store] = await createStoreWithSchema(
    freshPortGraphOf(graphId),
    wrapped,
    { history: true },
  );
  await store.nodes.FreshPortItem.create({ label: "warm" });
  counts.statements = 0;
  counts.commands = 0;
  counts.commandReads = 0;
  counts.graphFences = 0;
  await store.transaction(async (tx) => {
    const created = await tx.nodes.FreshPortItem.create({ label: "second" });
    await tx.nodes.FreshPortItem.create({ label: "third" });
    await tx.nodes.FreshPortItem.update(created.id, { label: "second'" });
  });
  return { ...counts };
}

/** How a lock-only decision ended: the lock it handed out, or its refusal. */
async function decisionOutcome(
  decision: Promise<GraphWriteLock>,
): Promise<string> {
  try {
    await decision;
    return "decided";
  } catch (error) {
    return error instanceof CompilerInvariantError ? "refused" : (
        `rejected: ${String(error)}`
      );
  }
}

/** A memo created for a new session over `transaction`. */
function sessionMemo(operation: Operation): RecordedGraphLockMemo {
  return createRecordedGraphLockMemo(operationSession(operation));
}

function isCommandPort(value: unknown): value is GraphCommandPort {
  return (
    typeof value === "object" &&
    value !== null &&
    "session" in value &&
    (value.session === "root" || value.session === "transaction") &&
    "execute" in value &&
    typeof value.execute === "function"
  );
}

export function registerFreshCommandPortIntegrationTests(
  context: IntegrationTestContext,
): void {
  describe("History writes over a backend whose command port getter returns a new wrapper per read", () => {
    it("control: the getter hands out a new object on every read", () => {
      const backend = withCommandPorts(context.getStore().backend, "fresh");
      expect(backend.commands).toBeDefined();
      expect(backend.commands).not.toBe(backend.commands);
    });

    it("control: records an autocommit create and a multi-write transaction", async () => {
      const backend = withCommandPorts(context.getStore().backend, "fresh");
      const [store] = await createStoreWithSchema(freshPortGraph, backend, {
        history: true,
      });

      const first = await store.nodes.FreshPortItem.create({ label: "first" });
      const [second, third] = await store.transaction(async (tx) => {
        const created = await tx.nodes.FreshPortItem.create({
          label: "second",
        });
        const another = await tx.nodes.FreshPortItem.create({
          label: "third",
        });
        await tx.nodes.FreshPortItem.update(created.id, { label: "second'" });
        return [created, another] as const;
      });

      const recordedAt = requireDefined(await store.recordedNow());
      const recorded = store.asOfRecorded(recordedAt);
      const labels = await Promise.all(
        [first.id, second.id, third.id].map(async (id) => {
          const node = await recorded.nodes.FreshPortItem.getById(id);
          return node?.label;
        }),
      );
      expect(labels).toEqual(["first", "second'", "third"]);
    });

    it("control: issues the same statements as over a port getter with one wrapper per transaction", async () => {
      const backend = context.getStore().backend;
      const stable = await transactionCalls(
        backend,
        "stable",
        "fresh_command_port_stable",
      );
      const fresh = await transactionCalls(
        backend,
        "fresh",
        "fresh_command_port_fresh",
      );
      const plan = resolveWriteFencePlan(backend);
      const keyed = plan.kind === "lock" || plan.kind === "row";
      expect(stable.statements).toBeGreaterThan(0);
      // The session's memo is consulted and reused: the first write takes the
      // graph fence, and the other two find it held.
      expect({ plan: plan.kind, graphFences: stable.graphFences }).toEqual({
        plan: plan.kind,
        graphFences: keyed ? 1 : 0,
      });
      expect(fresh).toEqual(stable);
    });

    it("a lock-only decision reuses its session memo without a port read while commands read fresh ports", async () => {
      const backend = context.getStore().backend;
      const counts: CallCounts = {
        statements: 0,
        commands: 0,
        commandReads: 0,
        graphFences: 0,
      };
      const wrapped = withCommandPorts(backend, "fresh", counts);
      const graphId = "fresh_command_port_decision";
      // A memo and a lock another transaction filled, by a decision of its own.
      const other = await wrapped.transaction(async (transaction) => {
        const operation = enterTransactionOperation(transaction);
        const memo = sessionMemo(operation);
        const lock = await lockRecordedGraphDecision(
          operation,
          graphId,
          undefined,
          memo,
        );
        return { memo, lock };
      });
      const observed = await wrapped.transaction(async (transaction) => {
        const commandPorts: object[] = [];
        const observedTransaction = deriveBackend(transaction, {
          get commands() {
            const rawTransaction: unknown = Object.getPrototypeOf(transaction);
            const basePort: unknown =
              (
                typeof rawTransaction === "object" &&
                rawTransaction !== null &&
                "commands" in rawTransaction
              ) ?
                rawTransaction.commands
              : undefined;
            if (!isCommandPort(basePort)) {
              throw new Error("The transaction has no command port.");
            }
            const port: GraphCommandPort = {
              session: basePort.session,
              execute: (command, executionContext) => {
                counts.commands += 1;
                return basePort.execute(command, executionContext);
              },
            };
            counts.commandReads += 1;
            carryGraphCommandPortSessionMetadata(basePort, port);
            commandPorts.push(port);
            return port;
          },
        });
        const operation = enterTransactionOperation(observedTransaction);
        const memo = sessionMemo(operation);
        counts.graphFences = 0;
        counts.commandReads = 0;
        commandPorts.length = 0;
        const own = await decisionOutcome(
          lockRecordedGraphDecision(operation, graphId, undefined, memo),
        );
        const initialReads = counts.commandReads;
        const held = await lockRecordedGraphDecision(
          operation,
          graphId,
          undefined,
          memo,
        );
        const memoReads = counts.commandReads - initialReads;
        await fenceLockOnlyDecision(operation, graphId, held, {
          code: "SESSION_FENCE_UNAVAILABLE",
          subject: "fresh command port",
        });
        const freshnessReads = counts.commandReads - initialReads - memoReads;
        const command = (id: string) => ({
          kind: "node.create" as const,
          plan: {
            entity: "node" as const,
            params: {
              graphId,
              kind: "FreshPortItem",
              id,
              props: { label: id },
            },
            idGenerated: true,
            mode: { kind: "ordinary" as const },
            claims: [],
            projections: [],
          },
        });
        const beforeCommands = counts.commandReads;
        await executeGraphCommand(operation, command("first-command"), {
          graphId,
          lock: held,
        });
        const firstCommandReads = counts.commandReads - beforeCommands;
        const afterFirstCommand = counts.commandReads;
        await executeGraphCommand(operation, command("second-command"), {
          graphId,
          lock: held,
        });
        const secondCommandReads = counts.commandReads - afterFirstCommand;
        const freshCommands =
          commandPorts.length === 2 && commandPorts[0] !== commandPorts[1];
        const ownFences = counts.graphFences;
        counts.statements = 0;
        counts.graphFences = 0;
        const otherMemo = await decisionOutcome(
          lockRecordedGraphDecision(operation, graphId, undefined, other.memo),
        );
        const otherLock = await decisionOutcome(
          lockRecordedGraphDecision(operation, graphId, other.lock),
        );
        return {
          own,
          ownFences,
          ownPortReads: [initialReads, memoReads, freshnessReads],
          commandPortReads: [firstCommandReads, secondCommandReads],
          freshCommands,
          otherMemo,
          otherLock,
          otherStatements: counts.statements,
        };
      });
      // An engine- or caller-serialized plan takes no keyed fence and keeps no
      // memo, so nothing there is checked or refused.
      const plan = resolveWriteFencePlan(backend);
      const keyed = plan.kind === "lock" || plan.kind === "row";
      expect({ plan: plan.kind, ...observed }).toEqual({
        plan: plan.kind,
        own: "decided",
        ownFences: keyed ? 1 : 0,
        ownPortReads: [0, 0, 0],
        commandPortReads: [1, 1],
        freshCommands: true,
        otherMemo: keyed ? "refused" : "decided",
        otherLock: keyed ? "refused" : "decided",
        otherStatements: 0,
      });
    });
  });
}
