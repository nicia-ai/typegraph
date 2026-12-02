/**
 * Records a TypeGraph-owned transaction as a trace of `specs/TransactionSession.tla`
 * and checks it with `everystate conform`.
 *
 * The trace is ground truth taken outside TypeGraph:
 *  - public calls, by wrapping the transaction context in a proxy;
 *  - SQL statements, by tapping better-sqlite3's `Statement` and `exec`;
 *  - each call's net effect, by hashing every table before and after the call
 *    on the transaction's own connection, when no other call overlapped it.
 *
 * Nothing here reads TypeGraph's own doom or effect bookkeeping: that
 * bookkeeping is what the trace checks.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";

import BetterSqlite3 from "better-sqlite3";
import { conform, type ConformResult, type Observation } from "everystate";

import { TypeGraphError } from "../../src";

const SPEC_DIR = path.resolve(import.meta.dirname, "../../specs");
const SPEC_SOURCE = readFileSync(
  path.join(SPEC_DIR, "TransactionSession.tla"),
  "utf8",
);

const CONFORMANCE_CALL_SLOTS = ["c1", "c2", "c3", "c4"] as const;
type CallSlot = (typeof CONFORMANCE_CALL_SLOTS)[number];

type Engine = "sqlite" | "pg";
type CallResult = "ok" | "refusal" | "failure" | "refused";
type NetEffect = "yes" | "no" | "unknown";

const CALL_LEVEL_REFUSAL_CODES: ReadonlySet<string> = new Set([
  "TRANSACTION_DOOMED",
  "TRANSACTION_CALL_REFUSED",
  "TRANSACTION_CLOSED",
  "TRANSACTION_ROLLED_BACK",
]);

/** The spec's result class for how a public call settled. */
function classifyCallResult(error: unknown): CallResult {
  if (error === undefined) return "ok";
  if (error instanceof TypeGraphError) {
    if (CALL_LEVEL_REFUSAL_CODES.has(error.code)) return "refused";
    if (error.category === "user" || error.category === "constraint") {
      return "refusal";
    }
  }
  return "failure";
}

type StatementClass =
  | "begin"
  | "commit"
  | "rollback"
  | "savepoint"
  | "release"
  | "rollbackTo"
  | "write"
  | "read";

const WRITE_VERB = /\b(insert|update|delete|replace)\b/i;

/** What a SQL statement does to the session, read off its text. */
function classifyStatement(sql: string): StatementClass {
  const text = sql.trim().toLowerCase();
  if (text.startsWith("begin")) return "begin";
  if (text.startsWith("commit") || text.startsWith("end")) return "commit";
  if (text.startsWith("rollback to")) return "rollbackTo";
  if (text.startsWith("rollback")) return "rollback";
  if (text.startsWith("savepoint")) return "savepoint";
  if (text.startsWith("release")) return "release";
  if (text.startsWith("select") || text.startsWith("pragma")) return "read";
  if (text.startsWith("with") && !WRITE_VERB.test(text)) return "read";
  return WRITE_VERB.test(text) ? "write" : "read";
}

interface SlotState {
  before: string | undefined;
  overlapped: boolean;
}

type ActiveRecorder = Readonly<{
  trace: SessionTrace;
  database: BetterSqlite3.Database;
}>;

const callContext = new AsyncLocalStorage<CallSlot>();
const recorders: ActiveRecorder[] = [];
const installedTaps = { count: 0 };
const originals: {
  run?: (...args: unknown[]) => unknown;
  get?: (...args: unknown[]) => unknown;
  all?: (...args: unknown[]) => unknown;
  iterate?: (...args: unknown[]) => unknown;
  exec?: (sql: string) => unknown;
} = {};

function recorderFor(
  database: BetterSqlite3.Database,
): ActiveRecorder | undefined {
  return recorders.find((recorder) => recorder.database === database);
}

function statementPrototype(): Record<string, unknown> {
  const scratch = new BetterSqlite3(":memory:");
  try {
    return Object.getPrototypeOf(scratch.prepare("select 1")) as Record<
      string,
      unknown
    >;
  } finally {
    scratch.close();
  }
}

function tapStatementMethod(
  prototype: Record<string, unknown>,
  name: "run" | "get" | "all" | "iterate",
): void {
  const original = prototype[name] as (...args: unknown[]) => unknown;
  originals[name] = original;
  prototype[name] = function tapped(
    this: BetterSqlite3.Statement,
    ...args: unknown[]
  ): unknown {
    const recorder = recorderFor(this.database);
    if (recorder === undefined || recorder.trace.paused) {
      return original.apply(this, args);
    }
    return recorder.trace.observeStatement(this.source, () =>
      original.apply(this, args),
    );
  };
}

function installTaps(): void {
  installedTaps.count += 1;
  if (installedTaps.count > 1) return;
  const prototype = statementPrototype();
  tapStatementMethod(prototype, "run");
  tapStatementMethod(prototype, "get");
  tapStatementMethod(prototype, "all");
  tapStatementMethod(prototype, "iterate");
  const databasePrototype = BetterSqlite3.prototype as unknown as Record<
    string,
    unknown
  >;
  const originalExec = databasePrototype["exec"] as (sql: string) => unknown;
  originals.exec = originalExec;
  databasePrototype["exec"] = function tappedExec(
    this: BetterSqlite3.Database,
    sql: string,
  ): unknown {
    const recorder = recorderFor(this);
    if (recorder === undefined || recorder.trace.paused) {
      return originalExec.call(this, sql);
    }
    return recorder.trace.observeStatement(sql, () =>
      originalExec.call(this, sql),
    );
  };
}

function removeTaps(): void {
  installedTaps.count -= 1;
  if (installedTaps.count > 0) return;
  const prototype = statementPrototype();
  for (const name of ["run", "get", "all", "iterate"] as const) {
    if (originals[name] !== undefined) prototype[name] = originals[name];
  }
  if (originals.exec !== undefined) {
    (BetterSqlite3.prototype as unknown as Record<string, unknown>)["exec"] =
      originals.exec;
  }
}

// `instanceof`, not a `then` probe: TypeGraph's collection proxies refuse
// unknown members, `then` among them.
function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return value instanceof Promise;
}

/**
 * Fails the `nth` write statement of the first call named `call`, at the
 * driver and before the statement runs, as a statement-level CHECK failure
 * would: the statement has no effect and the engine keeps the transaction.
 */
export type InjectedWriteFailure = Readonly<{ call: string; nth: number }>;

const INJECTED_FAILURE_MESSAGE = "injected statement failure";

function injectedStatementFailure(): Error {
  return Object.assign(new Error(INJECTED_FAILURE_MESSAGE), {
    code: "SQLITE_CONSTRAINT_CHECK",
  });
}

/**
 * One traced `store.transaction()`. Create it, run {@link SessionTrace.run},
 * then {@link SessionTrace.check}.
 */
export class SessionTrace {
  readonly observations: Observation[] = [];
  readonly notes: string[] = [];
  paused = false;
  readonly #database: BetterSqlite3.Database;
  readonly #engine: Engine;
  readonly #slots = new Map<CallSlot, SlotState>();
  #inTransaction = false;
  #ended = false;
  #transactionHash: string | undefined;
  readonly #injection: InjectedWriteFailure | undefined;
  #injectionSlot: CallSlot | undefined;
  #injectionWrites = 0;
  injected = false;

  constructor(
    database: BetterSqlite3.Database,
    options: Readonly<{ engine?: Engine; inject?: InjectedWriteFailure }> = {},
  ) {
    this.#database = database;
    this.#engine = options.engine ?? "sqlite";
    this.#injection = options.inject;
  }

  /** Runs `body` inside `store.transaction` and records the whole session. */
  async run<T>(
    transaction: <R>(fn: (tx: T) => Promise<R>) => Promise<R>,
    body: (tx: T) => Promise<unknown>,
  ): Promise<Readonly<{ committed: boolean; error: unknown }>> {
    installTaps();
    const recorder: ActiveRecorder = { trace: this, database: this.#database };
    recorders.push(recorder);
    this.#transactionHash = this.#hash();
    try {
      await transaction(async (tx) => {
        // better-sqlite3 may begin natively, without a statement the tap sees.
        this.#inTransaction = this.#database.inTransaction;
        const traced = this.#wrap(tx) as T;
        try {
          const value = await body(traced);
          this.#log({ action: "Settle", params: ["returned"] });
          return value;
        } catch (error) {
          this.#log({ action: "Settle", params: ["threw"] });
          throw error;
        }
      });
      this.#log({ action: "Commit" });
      return { committed: true, error: undefined };
    } catch (error) {
      this.#log({ action: "Reject" });
      // A rejected transaction must leave the database as it found it.
      if (this.#hash() !== this.#transactionHash) {
        this.#log({ action: "RejectedButChanged" });
      }
      return { committed: false, error };
    } finally {
      recorders.splice(recorders.indexOf(recorder), 1);
      removeTaps();
    }
  }

  /** Checks the recorded trace against the spec. */
  check(): ConformResult {
    return conform({
      root: "TransactionSession",
      modules: { TransactionSession: SPEC_SOURCE },
      config: conformanceConfig(this.#engine),
      trace: this.observations,
    });
  }

  /** Called by the driver tap for every statement on this connection. */
  observeStatement(sql: string, execute: () => unknown): unknown {
    const kind = classifyStatement(sql);
    if (kind === "begin") {
      const result = execute();
      this.#inTransaction = true;
      return result;
    }
    if (kind === "commit" || kind === "rollback") {
      const result = execute();
      this.#inTransaction = false;
      return result;
    }
    const slot = callContext.getStore();
    const caller = slot ?? "none";
    if (
      kind === "write" &&
      slot !== undefined &&
      slot === this.#injectionSlot
    ) {
      this.#injectionWrites += 1;
      if (this.#injectionWrites === this.#injection?.nth) {
        this.injected = true;
        this.#log({
          action: "StatementError",
          params: [caller],
          sql,
          message: INJECTED_FAILURE_MESSAGE,
        });
        throw injectedStatementFailure();
      }
    }
    try {
      const result = execute();
      this.#log({ action: actionFor(kind), params: [caller], sql });
      this.#checkEngineEnded();
      return result;
    } catch (error) {
      this.#log({
        action: kind === "rollbackTo" ? "RollbackToFailed" : "StatementError",
        params: [caller],
        sql,
        message: error instanceof Error ? error.message : String(error),
      });
      this.#checkEngineEnded();
      throw error;
    }
  }

  #checkEngineEnded(): void {
    if (this.#inTransaction && !this.#ended && !this.#database.inTransaction) {
      this.#ended = true;
      this.#inTransaction = false;
      this.#log({ action: "EngineEnded" });
    }
  }

  #log(observation: Observation): void {
    this.observations.push(observation);
  }

  #hash(): string {
    this.paused = true;
    try {
      const tables = this.#database
        .prepare(
          "select name from sqlite_master where type = 'table' and name not like 'sqlite_%' order by name",
        )
        .all() as { name: string }[];
      const hash = createHash("sha256");
      for (const { name } of tables) {
        const rows = this.#database
          .prepare(`select * from "${name.replaceAll('"', '""')}"`)
          .raw()
          .all();
        const lines = rows.map((row) => JSON.stringify(row)).toSorted();
        hash.update(name).update("\n").update(lines.join("\n"));
      }
      return hash.digest("hex");
    } finally {
      this.paused = false;
    }
  }

  #acquire(): CallSlot {
    const slot = CONFORMANCE_CALL_SLOTS.find(
      (candidate) => !this.#slots.has(candidate),
    );
    if (slot === undefined) {
      throw new Error(
        `SessionTrace: more than ${CONFORMANCE_CALL_SLOTS.length} concurrent calls`,
      );
    }
    for (const state of this.#slots.values()) state.overlapped = true;
    const alone = this.#slots.size === 0;
    this.#slots.set(slot, {
      before: alone ? this.#hash() : undefined,
      overlapped: !alone,
    });
    return slot;
  }

  #release(slot: CallSlot, error: unknown): void {
    const state = this.#slots.get(slot);
    this.#slots.delete(slot);
    if (this.#injectionSlot === slot) this.#injectionSlot = undefined;
    const net: NetEffect =
      state?.before === undefined || state.overlapped ? "unknown"
      : this.#hash() === state.before ? "no"
      : "yes";
    this.#log({
      action: "CallEnd",
      params: [slot, classifyCallResult(error), net],
      ...(error === undefined ? {} : { error: describeError(error) }),
    });
  }

  #invoke(
    target: object,
    method: (...args: unknown[]) => unknown,
    args: unknown[],
    name: string,
  ): unknown {
    const slot = this.#acquire();
    if (
      this.#injection?.call === name &&
      this.#injectionSlot === undefined &&
      !this.injected
    ) {
      this.#injectionSlot = slot;
    }
    const startIndex = this.observations.length;
    this.#log({ action: "CallStart", params: [slot], call: name });
    let result: unknown;
    try {
      result = callContext.run(slot, () => method.apply(target, args));
    } catch (error) {
      this.#release(slot, error);
      throw error;
    }
    if (isPromiseLike(result)) {
      return Promise.resolve(result).then(
        (value) => {
          this.#release(slot, undefined);
          return value;
        },
        (error: unknown) => {
          this.#release(slot, error);
          throw error;
        },
      );
    }
    // A synchronous member (a query builder step) is not a call: it sends no
    // statement. Drop its start unless it did.
    const sentStatement = this.observations
      .slice(startIndex + 1)
      .some(
        (observation) =>
          Array.isArray(observation.params) && observation.params[0] === slot,
      );
    this.#slots.delete(slot);
    if (sentStatement) {
      this.notes.push(`synchronous member ${name} sent a statement`);
      this.#log({ action: "CallEnd", params: [slot, "ok", "unknown"] });
    } else {
      this.observations.splice(startIndex, 1);
    }
    return this.#wrap(result, name);
  }

  #wrap(value: unknown, name = "tx"): unknown {
    if (
      (typeof value !== "object" && typeof value !== "function") ||
      value === null ||
      isPromiseLike(value)
    ) {
      return value;
    }
    const target = value;
    const invoke = (
      member: (...args: unknown[]) => unknown,
      args: unknown[],
      memberName: string,
    ): unknown => this.#invoke(target, member, args, memberName);
    const wrap = (member: unknown, memberName: string): unknown =>
      this.#wrap(member, memberName);
    // The proxy wraps an empty shadow, so frozen TypeGraph objects impose no
    // proxy invariants; members are read off the real object with itself as
    // receiver, so private fields and getters still work.
    return new Proxy(Object.create(null) as object, {
      get(_shadow, property) {
        const member: unknown = Reflect.get(target, property, target);
        if (typeof property === "symbol" || property === "then") return member;
        const memberName = `${name}.${property}`;
        if (typeof member === "function") {
          return (...args: unknown[]) =>
            invoke(member as (...args: unknown[]) => unknown, args, memberName);
        }
        return wrap(member, memberName);
      },
      has(_shadow, property) {
        return Reflect.has(target, property);
      },
    });
  }
}

function actionFor(kind: StatementClass): string {
  switch (kind) {
    case "write": {
      return "Write";
    }
    case "savepoint": {
      return "SavepointOpen";
    }
    case "release": {
      return "Release";
    }
    case "rollbackTo": {
      return "RollbackTo";
    }
    case "begin":
    case "commit":
    case "rollback":
    case "read": {
      return "Read";
    }
  }
}

function describeError(error: unknown): string {
  if (error instanceof TypeGraphError) return `${error.name}(${error.code})`;
  return error instanceof Error ? error.name : typeof error;
}

/**
 * The configuration a recorded trace is checked under: the committed model
 * configuration, with enough call slots for overlapping calls and the
 * engine that produced the trace.
 */
function conformanceConfig(engine: Engine): string {
  const modelConfig = readFileSync(
    path.join(SPEC_DIR, "TransactionSession.cfg"),
    "utf8",
  );
  return modelConfig
    .replace(
      /^\s*Calls = .*$/m,
      `  Calls = {${CONFORMANCE_CALL_SLOTS.join(", ")}}`,
    )
    .replace(/^\s*Engine = .*$/m, `  Engine = "${engine}"`);
}

/** A failed conformance check, in words a reader can act on. */
export function describeConformance(
  result: ConformResult,
  observations: readonly Observation[],
): string {
  const lines = [`status=${result.status} ${result.message ?? ""}`];
  if (result.failed !== undefined) {
    lines.push(
      `failed at observation ${result.failed.index}: ${JSON.stringify(result.failed.observation)}`,
    );
  }
  for (const nearest of result.nearest ?? []) {
    lines.push(
      `  nearest ${nearest.action}: ${JSON.stringify(nearest.differs)}`,
    );
  }
  if (result.enabled !== undefined) {
    lines.push(
      `  enabled: ${result.enabled.map((step) => step.action).join(", ")}`,
    );
  }
  lines.push(
    "trace:",
    ...observations.map(
      (observation, index) => `  ${index + 1}. ${JSON.stringify(observation)}`,
    ),
  );
  return lines.join("\n");
}
