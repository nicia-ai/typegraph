/** Scriptable transaction port for KT-1, KT-5 and KT-6. */
import { setImmediate } from "node:timers/promises";

import { scopeAtomicBatchToSession } from "../../src/backend/capabilities/execution";
import type {
  FailureClass,
  GenerationStatements,
} from "../../src/backend/kernel/api";
import {
  type InsertNodeParams,
  type NodeRow,
  POSTGRES_CAPABILITIES,
  SQLITE_CAPABILITIES,
  type TransactionBackend,
} from "../../src/backend/types";

type Outcome =
  | "resolve"
  | "statement-error"
  | "after-effect"
  | "engine-ended"
  | "no-transaction"
  | "hold";
export type FakeWireEntry = Readonly<{
  seq: number;
  key: string;
  args: readonly unknown[];
  phase: "start" | "settle";
  outcome?: "resolve" | "reject";
}>;
export type FakeEffect = Readonly<{ key: string; args: readonly unknown[] }>;
export type FakeBackendOptions = Readonly<{
  engine?: "sqlite" | "pg";
  atomicBatch?: "session" | "none";
  nodeUpdatePrecondition?: "held-read";
  schemaWrite?: boolean;
  optionalInsert?:
    | "present"
    | "absent"
    | "own-undefined"
    | "getter"
    | "getter-then-undefined"
    | "true";
}>;

class FakeStatementFailure extends Error {
  constructor(readonly classification: FailureClass) {
    super("scripted fake statement failure");
  }
}

function rowOf(params: InsertNodeParams): NodeRow {
  return {
    graph_id: params.graphId,
    kind: params.kind,
    id: params.id,
    props: params.props,
    version: 1,
    valid_from: params.validFrom ?? undefined,
    valid_to: params.validTo,
    created_at: "2024-01-01T00:00:00.000Z",
    updated_at: "2024-01-01T00:00:00.000Z",
    deleted_at: undefined,
  };
}

async function fakeIdle(): Promise<void> {
  for (let turn = 0; turn < 5; turn += 1) await setImmediate();
}

/** Every scripted call is counted at start, including calls held in flight. */
export function createFakeBackend(options: FakeBackendOptions = {}) {
  const engine = options.engine ?? "sqlite";
  const wire: FakeWireEntry[] = [];
  const effects: FakeEffect[] = [];
  const committed: FakeEffect[] = [];
  const scripts = new Map<number, Outcome>();
  const failures = new Map<number, Error>();
  const held = new Map<number, () => void>();
  const savepoints: { name: string; mark: number }[] = [];
  const decoys = { catalogTableExists: 0, executeDdl: 0, optionalGetter: 0 };
  let sequence = 0;

  async function invoke<T>(
    key: string,
    args: readonly unknown[],
    effect: boolean,
    value: T,
  ): Promise<T> {
    const seq = ++sequence;
    wire.push({ seq, key, args, phase: "start" });
    const outcome = scripts.get(seq) ?? "resolve";
    try {
      if (outcome === "hold")
        await new Promise<void>((resolve) => held.set(seq, resolve));
      if (effect && (outcome === "resolve" || outcome === "after-effect"))
        effects.push({ key, args });
      if (outcome !== "resolve" && outcome !== "hold") {
        if (outcome === "no-transaction")
          throw new Error("cannot commit - no transaction is active");
        const abort =
          outcome !== "statement-error" || engine === "sqlite" ? "none"
          : savepoints.length > 0 ? "unit"
          : "transaction";
        const failure = new FakeStatementFailure({
          abort,
          effect: outcome === "after-effect" ? "possible" : "none",
          engineEnded: outcome === "engine-ended",
        });
        failures.set(seq, failure);
        throw failure;
      }
      wire.push({ seq, key, args: [], phase: "settle", outcome: "resolve" });
      return value;
    } catch (error) {
      wire.push({ seq, key, args: [], phase: "settle", outcome: "reject" });
      throw error;
    } finally {
      held.delete(seq);
    }
  }

  const statements: GenerationStatements = {
    savepoint: async (name) => {
      await invoke("SAVEPOINT", [name], false, undefined);
      savepoints.push({ name, mark: effects.length });
    },
    release: async (name) => {
      await invoke("RELEASE", [name], false, undefined);
      const index = savepoints.findLastIndex((entry) => entry.name === name);
      if (index !== -1) savepoints.splice(index);
    },
    rollbackTo: async (name) => {
      await invoke("ROLLBACK TO", [name], false, undefined);
      const index = savepoints.findLastIndex((entry) => entry.name === name);
      const savepoint = savepoints[index];
      if (savepoint === undefined) throw new Error(`No fake savepoint ${name}`);
      effects.splice(savepoint.mark);
      savepoints.splice(index + 1);
    },
    commit: async () => {
      await invoke("COMMIT", [], false, undefined);
      committed.push(...effects);
    },
    rollback: async () => {
      await invoke("ROLLBACK", [], false, undefined);
      effects.splice(0);
    },
    classifyFailure: (error) =>
      error instanceof FakeStatementFailure ?
        error.classification
      : {
          abort: "none",
          effect: "none",
          engineEnded: false,
        },
  };

  const backendMembers: Record<string, unknown> = {
    dialect: engine === "sqlite" ? "sqlite" : "postgres",
    capabilities: {
      ...scopeAtomicBatchToSession(
        engine === "sqlite" ? SQLITE_CAPABILITIES : POSTGRES_CAPABILITIES,
        (options.atomicBatch ?? "none") === "session",
      ),
      ...(options.nodeUpdatePrecondition === "held-read" ?
        { nodeUpdatePrecondition: "held-read" as const }
      : {}),
    },
    getNode: async (...args: unknown[]) =>
      invoke("getNode", args, false, undefined),
    insertNode: async (params: InsertNodeParams) =>
      invoke("insertNode", [params], true, rowOf(params)),
    lockNodes: async (...args: unknown[]) =>
      invoke("lockNodes", args, false, []),
    executeStatement: async (...args: unknown[]) =>
      invoke("executeStatement", args, true, undefined),
    commands: {
      session: "transaction",
      execute: async (...args: unknown[]) =>
        invoke("commands.execute", args, true, { status: "unsupported" }),
    },
    catalog: {
      tableExists: async (name: string) => {
        decoys.catalogTableExists += 1;
        return invoke("catalog.tableExists", [name], false, true);
      },
      tablesExist: async (names: readonly string[]) =>
        invoke(
          "catalog.tablesExist",
          [names],
          false,
          names.map((name) => ({ name, exists: true })),
        ),
    },
    executeDdl: async (ddl: string) => {
      decoys.executeDdl += 1;
      return invoke("executeDdl", [ddl], true, undefined);
    },
  };
  const optionalInsertMember = async (params: InsertNodeParams) =>
    invoke("insertNodeIfAbsent", [params], true, rowOf(params));
  const optional = options.optionalInsert ?? "present";
  if (optional === "present")
    backendMembers["insertNodeIfAbsent"] = optionalInsertMember;
  if (optional === "own-undefined")
    backendMembers["insertNodeIfAbsent"] = undefined;
  if (optional === "true") backendMembers["insertNodeIfAbsent"] = true;
  if (optional === "getter" || optional === "getter-then-undefined")
    Object.defineProperty(backendMembers, "insertNodeIfAbsent", {
      get() {
        decoys.optionalGetter += 1;
        return optional === "getter" || decoys.optionalGetter === 1 ?
            optionalInsertMember
          : undefined;
      },
      enumerable: true,
    });
  if (options.schemaWrite === true) {
    backendMembers["tableExists"] = async (name: string) =>
      invoke("tableExists", [name], false, true);
    backendMembers["executeSchemaDdl"] = async (ddl: string) =>
      invoke("executeSchemaDdl", [ddl], true, undefined);
    backendMembers["deleteSchemaVectorSlotContribution"] = async (
      slot: unknown,
    ) => invoke("deleteSchemaVectorSlotContribution", [slot], true, undefined);
  }

  return {
    backend: backendMembers as unknown as TransactionBackend,
    statements,
    wire,
    effects,
    committed,
    scripts,
    failures,
    held,
    decoys,
    idle: fakeIdle,
  };
}
