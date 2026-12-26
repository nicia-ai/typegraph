/**
 * Records a TypeGraph-owned transaction as a trace of `specs/TransactionSession.tla`
 * and checks it with `everystate conform`.
 *
 * The trace is ground truth taken outside TypeGraph:
 *  - public calls, by wrapping the transaction context in a proxy;
 *  - SQL statements, by a driver tap (`session-taps.ts`): better-sqlite3's
 *    `Statement` and `exec`, or a PGlite transaction handle;
 *  - each call's net effect, by hashing every table before and after the call
 *    on the transaction's own connection, when the change is attributable to it.
 *
 * Nothing here reads TypeGraph's own doom or effect bookkeeping: that
 * bookkeeping is what the trace checks.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { readFileSync } from "node:fs";
import path from "node:path";

import { conform, type ConformResult, type Observation } from "everystate";

import { TypeGraphError } from "../../src";
import {
  type DriverTap,
  type Engine,
  INJECTED_FAILURE_MESSAGE,
} from "./session-taps";

const SPEC_DIR = path.resolve(import.meta.dirname, "../../specs");
const SPEC_SOURCE = readFileSync(
  path.join(SPEC_DIR, "TransactionSession.tla"),
  "utf8",
);

const CONFORMANCE_CALL_SLOTS = ["c1", "c2", "c3", "c4"] as const;
type CallSlot = (typeof CONFORMANCE_CALL_SLOTS)[number];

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

export type StatementClass =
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
export function classifyStatement(sql: string): StatementClass {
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
  before: string | Promise<string | undefined> | undefined;
  overlapped: boolean;
  statements: number;
}

const callContext = new AsyncLocalStorage<CallSlot>();

// `instanceof`, not a `then` probe: TypeGraph's collection proxies refuse
// unknown members, `then` among them.
function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return value instanceof Promise;
}

/**
 * Fails the `nth` write statement of the first call named `call`, as a
 * statement-level CHECK failure would: the statement has no effect.
 *
 * Where the failure is raised depends on the engine (`DriverTap.injection`).
 * SQLite throws at the driver before the statement runs, and SQLite keeps the
 * transaction through a statement error, so the trace records the failure as
 * the statement error the spec models. On PostgreSQL a throw before sending
 * would be a client-side failure the engine never saw: the spec's PostgreSQL
 * abort rule would not apply and the trace would certify nothing about it.
 * The tap instead replaces the write with a statement the server rejects, so
 * PostgreSQL itself aborts the transaction (or the open savepoint), the
 * failure is a real `StatementError`, and the check covers how TypeGraph
 * reacts to a genuine abort.
 */
export type InjectedWriteFailure = Readonly<{ call: string; nth: number }>;

/**
 * One traced `store.transaction()`. Create it, run {@link SessionTrace.run},
 * then {@link SessionTrace.check}.
 */
export class SessionTrace {
  readonly observations: Observation[] = [];
  readonly notes: string[] = [];
  readonly #tap: DriverTap;
  readonly #slots = new Map<CallSlot, SlotState>();
  #inTransaction = false;
  #ended = false;
  #settled = false;
  #transactionHash: string | undefined;
  readonly #injection: InjectedWriteFailure | undefined;
  #injectionSlot: CallSlot | undefined;
  #injectionWrites = 0;
  injected = false;

  constructor(
    tap: DriverTap,
    options: Readonly<{ inject?: InjectedWriteFailure }> = {},
  ) {
    this.#tap = tap;
    this.#injection = options.inject;
  }

  get engine(): Engine {
    return this.#tap.engine;
  }

  /** Runs `body` inside `store.transaction` and records the whole session. */
  async run<T>(
    transaction: <R>(fn: (tx: T) => Promise<R>) => Promise<R>,
    body: (tx: T) => Promise<unknown>,
  ): Promise<Readonly<{ committed: boolean; error: unknown }>> {
    this.#transactionHash = await this.#hash();
    const detach = this.#tap.attach((sql, execute) =>
      this.observeStatement(sql, execute),
    );
    try {
      await transaction(async (tx) => {
        // better-sqlite3 may begin natively, without a statement the tap sees.
        this.#inTransaction = this.#tap.inTransaction?.() ?? false;
        const traced = this.#wrap(tx) as T;
        try {
          const value = await body(traced);
          this.#settled = true;
          this.#log({ action: "Settle", params: ["returned"] });
          return value;
        } catch (error) {
          this.#settled = true;
          this.#log({ action: "Settle", params: ["threw"] });
          throw error;
        }
      });
      this.#log({ action: "Commit" });
      return { committed: true, error: undefined };
    } catch (error) {
      this.#log({ action: "Reject" });
      // A rejected transaction must leave the database as it found it.
      const after = await this.#hash();
      if (after !== undefined && after !== this.#transactionHash) {
        this.#log({ action: "RejectedButChanged" });
      }
      return { committed: false, error };
    } finally {
      detach();
    }
  }

  /** Checks the recorded trace against the spec. */
  check(): ConformResult {
    return conform({
      root: "TransactionSession",
      modules: { TransactionSession: SPEC_SOURCE },
      config: conformanceConfig(this.#tap.engine),
      trace: this.observations,
    });
  }

  /** Called by the driver tap for every statement on this connection. */
  observeStatement(
    sql: string,
    execute: (replacementSql?: string) => unknown,
  ): unknown {
    const slot = callContext.getStore();
    for (const [other, state] of this.#slots) {
      if (other !== slot) state.overlapped = true;
    }
    const kind = classifyStatement(sql);
    if (kind === "begin") {
      const result = execute();
      this.#inTransaction = true;
      return result;
    }
    if (kind === "commit" || kind === "rollback") {
      const result = execute();
      // An external owner can end a live SQLite call during preparation.
      // Observe that loss before a prepared statement can reach the driver.
      if (kind === "rollback" && this.#slots.size > 0) this.#checkEngineEnded();
      this.#inTransaction = false;
      return result;
    }
    const caller = slot ?? "none";
    const held = slot === undefined ? undefined : this.#slots.get(slot);
    if (held !== undefined) held.statements += 1;
    const injectNow =
      kind === "write" &&
      slot !== undefined &&
      slot === this.#injectionSlot &&
      this.#injectionWrites + 1 === this.#injection?.nth;
    if (kind === "write" && slot !== undefined && slot === this.#injectionSlot)
      this.#injectionWrites += 1;
    if (injectNow) this.injected = true;
    const { injection } = this.#tap;
    if (injectNow && "throws" in injection) {
      this.#recordFailure(
        kind,
        caller,
        sql,
        new Error(INJECTED_FAILURE_MESSAGE),
      );
      throw injection.throws();
    }
    const run = () =>
      injectNow && "rejectWith" in injection ?
        execute(injection.rejectWith)
      : execute();
    let result: unknown;
    try {
      result = run();
    } catch (error) {
      this.#recordFailure(kind, caller, sql, error);
      throw error;
    }
    if (isPromiseLike(result)) {
      return Promise.resolve(result).then(
        (value) => {
          this.#recordSuccess(kind, caller, sql);
          return value;
        },
        (error: unknown) => {
          this.#recordFailure(kind, caller, sql, error);
          throw error;
        },
      );
    }
    this.#recordSuccess(kind, caller, sql);
    return result;
  }

  #recordSuccess(kind: StatementClass, caller: string, sql: string): void {
    this.#log({ action: actionFor(kind), params: [caller], sql });
    this.#checkEngineEnded();
  }

  #recordFailure(
    kind: StatementClass,
    caller: string,
    sql: string,
    error: unknown,
  ): void {
    this.#log({
      action: kind === "rollbackTo" ? "RollbackToFailed" : "StatementError",
      params: [caller],
      sql,
      message: error instanceof Error ? error.message : String(error),
    });
    this.#checkEngineEnded();
  }

  #checkEngineEnded(): void {
    const stillOpen = this.#tap.inTransaction?.();
    if (stillOpen === undefined) return;
    if (this.#inTransaction && !this.#ended && !stillOpen) {
      this.#ended = true;
      this.#inTransaction = false;
      this.#log({ action: "EngineEnded" });
    }
  }

  #log(observation: Observation): void {
    this.observations.push(observation);
  }

  #hash(): string | Promise<string | undefined> {
    return this.#tap.hash();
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
    // A synchronous digest taken before the first call remains attributable
    // until a sibling actually sends SQL. An asynchronous digest can race
    // another call even while the digest itself is being read.
    if (this.#tap.hashIsAsync) {
      for (const state of this.#slots.values()) state.overlapped = true;
    }
    const alone = this.#slots.size === 0;
    this.#slots.set(slot, {
      before: alone ? this.#hash() : undefined,
      overlapped: !alone,
      statements: 0,
    });
    return slot;
  }

  /**
   * Ends a call. Settles synchronously when the engine's hash is synchronous,
   * otherwise once the after-hash is read, so the caller sees the call end
   * only after its `CallEnd` is logged.
   */
  #release(slot: CallSlot, error: unknown): Promise<void> | undefined {
    const state = this.#slots.get(slot);
    this.#slots.delete(slot);
    if (this.#injectionSlot === slot) this.#injectionSlot = undefined;
    const end = (net: NetEffect): void => {
      this.#log({
        action: "CallEnd",
        params: [slot, classifyCallResult(error), net],
        ...(error === undefined ? {} : { error: describeError(error) }),
      });
    };
    // An asynchronous hash cannot be read once the callback settled: the
    // transaction may be closing under it, and an unawaited call would
    // otherwise log its end after the transaction's own commit.
    if (
      state?.before === undefined ||
      state.overlapped ||
      (this.#tap.hashIsAsync && this.#settled)
    ) {
      // Overlap hides the global delta, but a tapped call with zero
      // statements cannot have changed database state.
      end(state?.statements === 0 ? "no" : "unknown");
      return undefined;
    }
    const after = this.#hash();
    if (typeof state.before === "string" && typeof after === "string") {
      end(after === state.before ? "no" : "yes");
      return undefined;
    }
    return Promise.all([state.before, after]).then(([before, now]) => {
      end(
        before === undefined || now === undefined ?
          // An aborted PostgreSQL transaction cannot be read, but a call that
          // sent no statement changed nothing.
          state.statements === 0 ?
            "no"
          : "unknown"
        : before === now ? "no"
        : "yes",
      );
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
      void this.#release(slot, error);
      throw error;
    }
    if (isPromiseLike(result)) {
      return Promise.resolve(result).then(
        (value) => {
          const ending = this.#release(slot, undefined);
          return ending === undefined ? value : ending.then(() => value);
        },
        (error: unknown) => {
          const ending = this.#release(slot, error);
          if (ending === undefined) throw error;
          return ending.then(() => {
            throw error;
          });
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

export function describeError(error: unknown): string {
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
