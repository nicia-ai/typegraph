/**
 * Records what user code does with the objects of its transactions as a trace
 * of `specs/SurfaceLifetime.tla` and checks it with `everystate conform`.
 *
 * Ground truth is taken outside TypeGraph, never from its own bookkeeping:
 *  - `phase` and `holder`, from the engine's own word (`inTransaction`) as
 *    the driver runs a transaction's BEGIN, COMMIT or ROLLBACK;
 *  - `foreign` and `stray`, from every statement the driver was asked to run
 *    during a call through a captured object or a copy of one, by a statement
 *    tap (`session-taps.ts`);
 *  - `held` and `copied`, which are the harness's own acts.
 *
 * Attribution rule. The harness runs each transaction, and each call through
 * a captured object, inside its own `AsyncLocalStorage` context, and a tapped
 * statement belongs to the context the driver call ran in. A statement of a
 * call is a dispatch: `stray` when the engine has no transaction open as it
 * arrives, `foreign` when the open transaction is not the one that issued the
 * object. A statement with no context is not guessed at: it is a recorder
 * fault ({@link SurfaceLifetimeTrace.faults}), and so is a driver that runs
 * a transaction's BEGIN or end asynchronously, whose engine state cannot be
 * read as the statement takes effect.
 *
 * The spec's flags are history ("a call has ever ..."), so the two the
 * recorder observes are accumulated the same way and logged with every step:
 * a wrong dispatch fails the check at the call that made it. The rest of the
 * spec's state is what TypeGraph keeps to itself and is left out of every
 * observation, which `conform` reads as unconstrained:
 *  - `surface`, `mints`, `slot` and `bound`: how the objects are built. No
 *    statement shows it; `foreign` and `stray` are where a wrong `slot` or
 *    `bound` becomes visible.
 *  - `trustedCopy`, `untrustedRan` and `ranCustom`: whether TypeGraph took a
 *    copy or a custom member for its own. Every recorded transaction runs
 *    over a base TypeGraph built, so no custom member exists to run, and
 *    trust in a copy changes no statement.
 * A call through a copy is still checked for what it sends: the spec's
 * `CallCopy` sets neither dispatch flag, so a copy that reaches the driver
 * outside its own transaction is a mismatch.
 *
 * Transactions map onto the model's `Txs` in the order they begin, on the
 * first of its `Conns`, over its bundled base. The committed configuration is
 * checked as it stands, so one recording holds at most as many transactions
 * as the model has; a scenario with more is split into recordings, each on a
 * store of its own so that each starts in the spec's `Init`.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { readFileSync } from "node:fs";
import path from "node:path";

import { conform, type ConformResult, type Observation } from "everystate";

import { requireDefined } from "../../src/utils/presence";
import {
  type InvariantSelection,
  selectInvariants,
} from "./connection-ownership-trace";
import type { StatementTap } from "./session-taps";
import { classifyStatement } from "./session-trace";

const SPEC_DIR = path.resolve(import.meta.dirname, "../../specs");
const SPEC_ROOT = "SurfaceLifetime";
const SPEC_SOURCE = readFileSync(path.join(SPEC_DIR, `${SPEC_ROOT}.tla`), {
  encoding: "utf8",
});

type Design = "per-write" | "reuse";
/** The spec's rule under check: the contract, or the weakened one a recorded gap matches. */
type Mutant = "none" | "view-outlives-transaction";

const DESIGN_CONFIGS: Readonly<Record<Design, string>> = {
  "per-write": "SurfaceLifetimePerWrite.cfg",
  reuse: "SurfaceLifetime.cfg",
};

export const SURFACE_LIFETIME_DESIGNS = Object.keys(
  DESIGN_CONFIGS,
) as readonly Design[];

type CheckOptions = Readonly<{
  mutant?: Mutant;
  invariants?: InvariantSelection;
}>;

function readModelConfig(design: Design): string {
  return readFileSync(path.join(SPEC_DIR, DESIGN_CONFIGS[design]), "utf8");
}

/** The model values the committed configuration gives the constant `name`. */
function modelValues(name: string): readonly string[] {
  const assignment = new RegExp(String.raw`^\s*${name} = \{(.*)\}$`, "m");
  const values = requireDefined(assignment.exec(readModelConfig("reuse"))?.[1]);
  return values.split(",").map((value) => value.trim());
}

/** The model's transactions, in the order a recording's transactions take them. */
export const TRANSACTION_SLOTS = modelValues("Txs");
export type TransactionSlot = string;

const CONNECTION = requireDefined(modelValues("Conns")[0]);
const BUNDLED_BASE = requireDefined(modelValues("Bundled")[0]);
const NONE = "None";
/** Marks a logged function as partial: the entries left out are unobserved. */
const OTHER_ENTRIES = { "...": 0 } as const;

type Phase = "new" | "open" | "ended";

/** How a call reached the object: on the captured object, or on a copy of it. */
export type Through = "object" | "copy";

const CALL_ACTIONS: Readonly<Record<Through, string>> = {
  object: "Call",
  copy: "CallCopy",
};

interface ObservedState {
  phase: Record<TransactionSlot, Phase>;
  /** The transaction the engine has open on the recorded connection, or {@link NONE}. */
  holder: TransactionSlot;
  held: TransactionSlot[];
  copied: TransactionSlot[];
  foreign: boolean;
  stray: boolean;
}

interface CallInFlight {
  readonly view: TransactionSlot;
  sent: number;
  settled: boolean;
}

type TraceContext = Readonly<{
  transaction?: TransactionSlot;
  call?: CallInFlight;
}>;

const traceContext = new AsyncLocalStorage<TraceContext>();

/** What one call through a captured object did, as the driver shows it. */
type RecordedCall<Value> = Readonly<{
  value: Value;
  /** Statements the driver was asked to run for it. */
  sent: number;
}>;

type Transact<Context> = <Result>(
  body: (tx: Context) => Promise<Result>,
) => Promise<Result>;

function forEachTransaction<Value>(
  value: Value,
): Record<TransactionSlot, Value> {
  return Object.fromEntries(TRANSACTION_SLOTS.map((slot) => [slot, value]));
}

/**
 * One traced connection of a store nothing has run a transaction on. Create
 * it, {@link attach}, run transactions through {@link transaction}, capture,
 * copy and call inside or after them, {@link detach}, then {@link check}.
 */
export class SurfaceLifetimeTrace {
  readonly observations: Observation[] = [];
  readonly #tap: StatementTap;
  readonly #engineOpen: () => boolean;
  readonly #faults: string[] = [];
  readonly #state: ObservedState = {
    phase: forEachTransaction<Phase>("new"),
    holder: NONE,
    held: [],
    copied: [],
    foreign: false,
    stray: false,
  };
  #begun = 0;
  #detach: (() => void) | undefined;

  constructor(tap: StatementTap) {
    this.#tap = tap;
    this.#engineOpen = requireDefined(tap.inTransaction);
    if (this.#engineOpen()) {
      this.#faults.push("a transaction was open before the recording began");
    }
    this.observations.push({
      state: {
        ...this.#snapshot(),
        conn: forEachTransaction(CONNECTION),
        base: forEachTransaction(BUNDLED_BASE),
      },
    });
  }

  attach(): void {
    this.#detach = this.#tap.attach((sql, execute) =>
      this.#observeStatement(sql, execute),
    );
  }

  detach(): void {
    this.#detach?.();
    this.#detach = undefined;
  }

  /** Reasons the recording cannot be trusted; a sound recording has none. */
  get faults(): readonly string[] {
    return this.#faults;
  }

  /**
   * Runs `body` in a transaction `transact` opens, as the model's next
   * transaction. Its `Begin` and `End` are logged as the driver runs them.
   */
  transaction<Context, Result>(
    transact: Transact<Context>,
    body: (tx: Context) => Promise<Result>,
  ): Promise<Result> {
    const transaction = TRANSACTION_SLOTS[this.#begun];
    if (transaction === undefined) {
      throw new Error(
        `SurfaceLifetimeTrace: more than ${TRANSACTION_SLOTS.length} transactions in one recording`,
      );
    }
    this.#begun += 1;
    return traceContext.run({ transaction }, () => transact(body));
  }

  /** User code keeps an object of the transaction whose body is running. */
  capture(): TransactionSlot {
    const view = this.#currentTransaction("capture");
    if (!this.#state.held.includes(view)) this.#state.held.push(view);
    this.#log("Capture", { v: view });
    return view;
  }

  /** User code copies an object it captured from `view`. */
  copy(view: TransactionSlot): void {
    if (!this.#state.copied.includes(view)) this.#state.copied.push(view);
    this.#log("Copy", { v: view });
  }

  /**
   * Runs one call through an object captured from `view`, or through a copy
   * of one, and logs it once it settled. A rejection passes through.
   */
  async call<Value>(
    view: TransactionSlot,
    through: Through,
    run: () => Value | PromiseLike<Value>,
  ): Promise<RecordedCall<Value>> {
    const call: CallInFlight = { view, sent: 0, settled: false };
    try {
      const value = await traceContext.run(
        { ...traceContext.getStore(), call },
        run,
      );
      return { value, sent: call.sent };
    } finally {
      call.settled = true;
      this.#log(CALL_ACTIONS[through], { v: view }, { sent: call.sent });
    }
  }

  /** Checks the recorded trace against the spec under `design`. */
  check(design: Design, options: CheckOptions = {}): ConformResult {
    return conform({
      root: SPEC_ROOT,
      modules: { [SPEC_ROOT]: SPEC_SOURCE },
      config: conformanceConfig(design, options),
      trace: this.observations,
    });
  }

  #currentTransaction(act: string): TransactionSlot {
    const transaction = traceContext.getStore()?.transaction;
    if (transaction === undefined) {
      throw new Error(`SurfaceLifetimeTrace: ${act} outside every transaction`);
    }
    return transaction;
  }

  #snapshot(): Record<string, unknown> {
    const { holder, ...observed } = structuredClone(this.#state);
    return { ...observed, holder: { [CONNECTION]: holder, ...OTHER_ENTRIES } };
  }

  #log(
    action: string,
    params: Record<string, unknown>,
    notes: Record<string, unknown> = {},
  ): void {
    this.observations.push({
      action,
      params,
      state: this.#snapshot(),
      ...notes,
    });
  }

  #observeStatement(sql: string, execute: () => unknown): unknown {
    const context = traceContext.getStore();
    if (context?.call !== undefined) {
      this.#observeDispatch(context.call, sql);
      return execute();
    }
    const transaction = context?.transaction;
    if (transaction === undefined) {
      this.#faults.push(`statement outside every transaction and call: ${sql}`);
      return execute();
    }
    const statement = classifyStatement(sql);
    if (
      statement !== "begin" &&
      statement !== "commit" &&
      statement !== "rollback"
    ) {
      return execute();
    }
    const result = execute();
    if (result instanceof Promise) {
      this.#faults.push(`${transaction}: an asynchronous driver ran: ${sql}`);
      return result;
    }
    if (statement === "begin") this.#began(transaction);
    else this.#ended(transaction);
    return result;
  }

  /** A statement of a call through a captured object or a copy of one. */
  #observeDispatch(call: CallInFlight, sql: string): void {
    if (call.settled) {
      this.#faults.push(
        `a call through an object of ${call.view} sent after it settled: ${sql}`,
      );
    }
    call.sent += 1;
    const { holder } = this.#state;
    if (!this.#engineOpen() || holder === NONE) this.#state.stray = true;
    else if (holder !== call.view) this.#state.foreign = true;
  }

  #began(transaction: TransactionSlot): void {
    if (this.#state.phase[transaction] !== "new") {
      this.#faults.push(`${transaction} sent a second BEGIN`);
      return;
    }
    if (this.#engineOpen()) {
      this.#state.phase[transaction] = "open";
      this.#state.holder = transaction;
    }
    this.#log("Begin", { t: transaction });
  }

  #ended(transaction: TransactionSlot): void {
    if (!this.#engineOpen()) {
      this.#state.phase[transaction] = "ended";
      this.#state.holder = NONE;
    }
    this.#log("End", { t: transaction });
  }
}

/**
 * The configuration a recorded trace is checked under: the committed model
 * configuration of `design`, with the rule under check and the selected
 * invariants.
 */
function conformanceConfig(
  design: Design,
  { mutant = "none", invariants = "all" }: CheckOptions,
): string {
  return selectInvariants(
    readModelConfig(design).replace(/Mutant = "none"/, `Mutant = "${mutant}"`),
    invariants,
  );
}
