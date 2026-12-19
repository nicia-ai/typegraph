/**
 * Records the operations sharing one physical connection as a trace of
 * `specs/ConnectionOwnership.tla` and checks it with `everystate conform`.
 *
 * Ground truth is taken outside TypeGraph, never from its own bookkeeping:
 *  - every statement the connection ran, from a statement tap
 *    (`session-taps.ts`), and any physical shutdown tapped at the driver;
 *  - how each operation's promise settled, and with which error class;
 *  - which rows exist at the end, from a read on the engine itself.
 * The spec's `holder` is TypeGraph-internal and is left out of every
 * observation: it is what the trace checks.
 *
 * Attribution rule. The harness runs each operation inside its own
 * `AsyncLocalStorage` context, and a tapped statement belongs to the
 * operation whose context the driver call ran in. A statement with no
 * context is not guessed at: it is a recorder fault. The rule is checked
 * against the data: each operation writes only rows named by its own marker,
 * and {@link OwnershipTrace.verify} compares the markers a final read finds
 * with what the tap says was committed for each operation.
 *
 * The engine's transaction is the tap's own word where it has one
 * (`inTransaction`), and otherwise replayed by the engine's rule: one
 * transaction per connection, a BEGIN inside it opens nothing, the next
 * COMMIT or ROLLBACK ends it. Writes, BEGIN, COMMIT, ROLLBACK and physical
 * shutdown have steps; reads and savepoint statements are left out.
 *
 * The spec's `Issue` is the issue and the operation's meeting with the
 * connection in one step, and when an operation was issued is not a fact of
 * the connection. The recording is therefore rendered once it is complete:
 *  - an operation that never sent is logged where it was issued, refused if
 *    its promise rejected with a typed error and waiting otherwise;
 *  - one that first sent after the transaction open at its issue had ended
 *    waited: it is logged waiting where it was issued and granted where it
 *    first sent;
 *  - any other is logged where it first sent.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { readFileSync } from "node:fs";
import path from "node:path";

import { conform, type ConformResult, type Observation } from "everystate";

import { TransactionOutcomeUnknownError, TypeGraphError } from "../../src";
import type { StatementTap } from "./session-taps";
import { classifyStatement, describeError } from "./session-trace";

const SPEC_DIR = path.resolve(import.meta.dirname, "../../specs");
const SPEC_ROOT = "ConnectionOwnership";
const SPEC_SOURCE = readFileSync(path.join(SPEC_DIR, `${SPEC_ROOT}.tla`), {
  encoding: "utf8",
});

export type Design = "refuse" | "wait";
/** The spec's rule under check: the contract, or a weakened one. */
type Mutant = "none" | "per-statement-queue";

const DESIGN_CONFIGS: Readonly<Record<Design, string>> = {
  refuse: "ConnectionOwnershipRefuse.cfg",
  wait: "ConnectionOwnership.cfg",
};

const INVARIANT_LINE = /^INVARIANT (\w+)$/;
const TYPE_INVARIANT = "TypeOK";

function readModelConfig(design: Design): string {
  return readFileSync(path.join(SPEC_DIR, DESIGN_CONFIGS[design]), "utf8");
}

/** The invariants that state the contract, as the model configuration lists them. */
export const OWNERSHIP_INVARIANTS: readonly string[] = readModelConfig("wait")
  .split("\n")
  .flatMap((line) => {
    const name = INVARIANT_LINE.exec(line)?.[1];
    return name === undefined || name === TYPE_INVARIANT ? [] : [name];
  });

/**
 * Which invariants a check applies: all of the configuration's, none (is the
 * trace a behaviour of the rule at all), or the named ones alone.
 */
export type InvariantSelection = "all" | "none" | readonly string[];

/** `config` with only the invariants `selection` names left to check. */
export function selectInvariants(
  config: string,
  selection: InvariantSelection,
): string {
  if (selection === "all") return config;
  const kept: readonly string[] = selection === "none" ? [] : selection;
  return config
    .split("\n")
    .filter((line) => {
      const name = INVARIANT_LINE.exec(line)?.[1];
      return name === undefined || kept.includes(name);
    })
    .join("\n");
}

export type CheckOptions = Readonly<{
  mutant?: Mutant;
  invariants?: InvariantSelection;
}>;

const OWNERSHIP_OP_SLOTS = ["o1", "o2", "o3", "o4", "o5"] as const;
export type OpSlot = (typeof OWNERSHIP_OP_SLOTS)[number];

/** The spec's model values. */
export const OUTSIDE = "Outside";
const NONE = "None";

type Kind = "frame" | "direct" | "shutdown";
type Issuer = OpSlot | typeof OUTSIDE;

type Phase =
  | "new"
  | "issued"
  | "open"
  | "closed"
  | "sent"
  | "committed"
  | "rolledback"
  | "commit-lost"
  | "rollback-lost";

/** How an operation's promise settled, in the spec's `Reports`. */
type Reported = "ok" | "error" | "refused" | "unknown";

/** The statements the spec has a step for. */
type SpecStatement = "begin" | "commit" | "rollback" | "write";
type DriverAction = SpecStatement | "shutdown";

function specStatement(sql: string): SpecStatement | undefined {
  const statement = classifyStatement(sql);
  switch (statement) {
    case "begin":
    case "commit":
    case "rollback":
    case "write": {
      return statement;
    }
    case "savepoint":
    case "release":
    case "rollbackTo":
    case "read": {
      return undefined;
    }
  }
}

type Settlement = Readonly<{ reported: Reported; description: string }>;

interface Operation {
  readonly slot: OpSlot;
  readonly parent: Issuer;
  readonly awaited: boolean;
  /** Calls of any class the driver was asked to run for it. */
  driverCalls: number;
  bodyOpen: boolean;
  settlement: Settlement | undefined;
}

/**
 * A rejection with a typed error from an operation that sent nothing is a
 * refusal; the typed unknown-outcome error is `unknown` wherever it arrives.
 */
function classifyRejection(error: unknown, sentNothing: boolean): Reported {
  if (error instanceof TransactionOutcomeUnknownError) return "unknown";
  return sentNothing && error instanceof TypeGraphError ? "refused" : "error";
}

type RecordedEvent =
  | Readonly<{ type: "issue"; operation: Operation }>
  | Readonly<{ type: "close"; operation: Operation }>
  | Readonly<{ type: "report"; operation: Operation }>
  | Readonly<{
      type: "driver-call";
      operation: Operation;
      statement: DriverAction;
      sql: string;
      /** The tap's word on the engine's transaction before the driver call. */
      engineOpen: boolean | undefined;
    }>;

type DriverEvent = Extract<RecordedEvent, { type: "driver-call" }>;

interface SpecState {
  phase: Record<OpSlot, Phase>;
  reported: Record<OpSlot, Reported | "none">;
  /** Only of operations that sent: the connection shows no other's kind. */
  kind: Partial<Record<OpSlot, Kind>>;
  parent: Record<OpSlot, string>;
  awaited: Record<OpSlot, boolean>;
  engine: string;
  pending: Record<OpSlot, boolean>;
  durable: Record<OpSlot, boolean>;
  gone: Record<OpSlot, boolean>;
  foreign: boolean;
  nested: boolean;
}

function perOperation<Value>(value: Value): Record<OpSlot, Value> {
  return Object.fromEntries(
    OWNERSHIP_OP_SLOTS.map((slot) => [slot, value]),
  ) as Record<OpSlot, Value>;
}

function initialState(): SpecState {
  return {
    phase: perOperation<Phase>("new"),
    reported: perOperation<Reported | "none">("none"),
    kind: {},
    parent: perOperation(NONE),
    awaited: perOperation(false),
    engine: NONE,
    pending: perOperation(false),
    durable: perOperation(false),
    gone: perOperation(false),
    foreign: false,
    nested: false,
  };
}

/** Whether the engine had a transaction open before the driver call. */
function engineOpenBefore(event: DriverEvent, tracked: boolean): boolean {
  return event.engineOpen ?? tracked;
}

/** The parameters of `Issue` the recorder knows before the operation sends. */
function issueParams(operation: Operation): Record<string, unknown> {
  return { o: operation.slot, p: operation.parent, a: operation.awaited };
}

type Replay = Readonly<{
  observations: Observation[];
  state: SpecState;
  faults: readonly string[];
}>;

const SQL_PREVIEW_LENGTH = 48;

/** Enough of a statement to recognize it in a printed trace. */
function previewSql(sql: string): string {
  return sql.trim().replaceAll(/\s+/gu, " ").slice(0, SQL_PREVIEW_LENGTH);
}

const operationContext = new AsyncLocalStorage<OpSlot>();

/** A handle on one issued operation. */
export type IssuedOperation = Readonly<{
  slot: OpSlot;
  /** Names the rows this operation writes, and nothing else writes. */
  marker: string;
  /** Settles when the operation does; never rejects. */
  settled: Promise<Reported>;
  /**
   * A frame's body calls this when it settles, so `Close` is recorded where
   * it happened. A frame that never calls it is closed as the connection
   * runs its COMMIT or ROLLBACK, the latest it can have happened.
   */
  bodySettled: () => void;
}>;

type OperationSpec = Readonly<{
  /** The frame whose body issues the operation, or {@link OUTSIDE}. */
  parent: Issuer;
  /** Whether the issuing body awaits it before carrying on. */
  awaited: boolean;
  run: (
    operation: Pick<IssuedOperation, "slot" | "marker" | "bodySettled">,
  ) => Promise<unknown>;
}>;

/**
 * One traced connection. Create it outside every frame, {@link attach}, issue
 * operations, await them, {@link detach}, {@link verify}, then {@link check}.
 */
export class OwnershipTrace {
  readonly #tap: StatementTap;
  readonly #operations = new Map<OpSlot, Operation>();
  readonly #events: RecordedEvent[] = [];
  readonly #recordingFaults: string[] = [];
  readonly #beforeEnd = new Map<OpSlot, () => void>();
  // Runs a function in the context this trace was created in: outside every
  // frame, the harness's and TypeGraph's own.
  readonly #outside = AsyncLocalStorage.snapshot();
  #detach: (() => void) | undefined;
  #presentMarkers: ReadonlySet<string> | undefined;

  constructor(tap: StatementTap) {
    this.#tap = tap;
  }

  attach(): void {
    this.#detach = this.#tap.attach((sql, execute) =>
      this.#observeDriverCall(sql, execute, specStatement(sql)),
    );
  }

  /** Runs the tapped driver close and records its successful completion. */
  observeShutdown(close: () => void): void {
    this.#observeDriverCall("driver.close()", close, "shutdown");
  }

  detach(): void {
    this.#detach?.();
    this.#detach = undefined;
  }

  /**
   * Issues an operation. From a frame's body it must be called inside that
   * body; from {@link OUTSIDE} it may be called anywhere, and runs outside
   * every frame's context.
   */
  issue(spec: OperationSpec): IssuedOperation {
    const slot = OWNERSHIP_OP_SLOTS.find(
      (candidate) => !this.#operations.has(candidate),
    );
    if (slot === undefined) {
      throw new Error(
        `OwnershipTrace: more than ${OWNERSHIP_OP_SLOTS.length} operations`,
      );
    }
    if (
      spec.parent !== OUTSIDE &&
      operationContext.getStore() !== spec.parent
    ) {
      this.#recordingFaults.push(
        `${slot} was not issued from the body of ${spec.parent}`,
      );
    }
    const operation: Operation = {
      slot,
      parent: spec.parent,
      awaited: spec.awaited,
      driverCalls: 0,
      bodyOpen: false,
      settlement: undefined,
    };
    this.#operations.set(slot, operation);
    this.#events.push({ type: "issue", operation });
    const handle = {
      slot,
      marker: slot,
      bodySettled: () => {
        this.#close(operation);
      },
    };
    const start = (): Promise<unknown> =>
      operationContext.run(slot, async () => spec.run(handle));
    const running =
      spec.parent === OUTSIDE ? this.#outside(() => start()) : start();
    const settle = (reported: Reported, description: string): Reported => {
      operation.settlement = { reported, description };
      this.#events.push({ type: "report", operation });
      return reported;
    };
    const settled = running.then(
      () => settle("ok", "ok"),
      (error: unknown) => {
        const reported = classifyRejection(error, operation.driverCalls === 0);
        return settle(reported, `${reported}: ${describeError(error)}`);
      },
    );
    return { ...handle, settled };
  }

  /**
   * Runs `hook` once, synchronously, when `frame`'s COMMIT or ROLLBACK
   * reaches the driver and before the driver runs it.
   */
  beforeEnd(frame: OpSlot, hook: () => void): void {
    this.#beforeEnd.set(frame, hook);
  }

  /**
   * Takes the markers a read made after everything settled found. They are
   * compared with what the tap recorded as committed for each operation.
   */
  verify(presentMarkers: ReadonlySet<string>): void {
    this.#presentMarkers = presentMarkers;
  }

  /** Reasons the recording cannot be trusted; a sound recording has none. */
  get faults(): readonly string[] {
    const { state, faults } = this.#replay();
    const present = this.#presentMarkers;
    if (present === undefined) return [...faults, "verify was never called"];
    const disagreements = [...this.#operations.keys()].flatMap((slot) => {
      if (state.pending[slot]) return [`${slot}: a write is still pending`];
      return present.has(slot) === state.durable[slot] ?
          []
        : [
            `${slot}: marker ${present.has(slot) ? "present" : "absent"}, but the tap recorded durable=${state.durable[slot]} gone=${state.gone[slot]}`,
          ];
    });
    return [...faults, ...disagreements];
  }

  /** The recorded trace as observations of the spec. */
  get observations(): Observation[] {
    return this.#replay().observations;
  }

  /** How each operation's promise settled. */
  get reports(): Readonly<Record<string, string>> {
    return Object.fromEntries(
      [...this.#operations.values()].map((operation) => [
        operation.slot,
        operation.settlement?.description ?? "unsettled",
      ]),
    );
  }

  /** Checks the recorded trace against the spec under `design`. */
  check(design: Design, options: CheckOptions = {}): ConformResult {
    return conformOwnership(this.observations, design, options);
  }

  #observeDriverCall(
    sql: string,
    execute: () => unknown,
    statement: DriverAction | undefined,
  ): unknown {
    const slot = operationContext.getStore();
    const operation =
      slot === undefined ? undefined : this.#operations.get(slot);
    if (operation === undefined) {
      this.#recordingFaults.push(`driver call outside every operation: ${sql}`);
      return execute();
    }
    operation.driverCalls += 1;
    if (statement === undefined) return execute();
    if (statement === "commit" || statement === "rollback") {
      const hook = this.#beforeEnd.get(operation.slot);
      if (hook !== undefined) {
        this.#beforeEnd.delete(operation.slot);
        hook();
      }
    }
    const engineOpen = this.#tap.inTransaction?.();
    const ran = (): void => {
      if (statement === "begin") operation.bodyOpen = true;
      else if (statement === "commit" || statement === "rollback") {
        this.#close(operation);
      }
      this.#events.push({
        type: "driver-call",
        operation,
        statement,
        sql,
        engineOpen,
      });
    };
    const failed = (error: unknown): void => {
      this.#recordingFaults.push(
        `${operation.slot}: driver call failed (${error instanceof Error ? error.message : String(error)}): ${sql}`,
      );
    };
    let result: unknown;
    try {
      result = execute();
    } catch (error) {
      failed(error);
      throw error;
    }
    if (result instanceof Promise) {
      return result.then(
        (value: unknown) => {
          ran();
          return value;
        },
        (error: unknown) => {
          failed(error);
          throw error;
        },
      );
    }
    ran();
    return result;
  }

  #close(operation: Operation): void {
    if (!operation.bodyOpen) return;
    operation.bodyOpen = false;
    this.#events.push({ type: "close", operation });
  }

  /**
   * The operations that first sent after the transaction open at their issue
   * had ended.
   */
  #waitedOperations(): ReadonlySet<OpSlot> {
    const waited = new Set<OpSlot>();
    const endedWhenIssuedHeld = new Map<OpSlot, number>();
    const sent = new Set<OpSlot>();
    let open = false;
    let ended = 0;
    for (const event of this.#events) {
      if (event.type === "issue") {
        if (open) endedWhenIssuedHeld.set(event.operation.slot, ended);
        continue;
      }
      if (event.type !== "driver-call") continue;
      const { slot } = event.operation;
      const wasOpen = engineOpenBefore(event, open);
      if (!sent.has(slot)) {
        sent.add(slot);
        const held = endedWhenIssuedHeld.get(slot);
        if (held !== undefined && held !== ended) waited.add(slot);
      }
      if (event.statement === "begin") open = true;
      else if (event.statement === "commit" || event.statement === "rollback") {
        if (wasOpen) ended += 1;
        open = false;
      }
    }
    return waited;
  }

  #replay(): Replay {
    const state = initialState();
    const faults = [...this.#recordingFaults];
    const observations: Observation[] = [];
    const waited = this.#waitedOperations();
    const sends = new Set(
      this.#events.flatMap((event) =>
        event.type === "driver-call" ? [event.operation.slot] : [],
      ),
    );
    const log = (
      action: string,
      params: Record<string, unknown>,
      sql?: string,
    ): void => {
      observations.push({
        action,
        params,
        state: { ...structuredClone(state), kind: { ...state.kind, "...": 0 } },
        ...(sql === undefined ? {} : { sql: previewSql(sql) }),
      });
    };
    const issued = (operation: Operation): void => {
      state.parent[operation.slot] = operation.parent;
      state.awaited[operation.slot] = operation.awaited;
    };

    for (const event of this.#events) {
      const { operation } = event;
      const { slot } = operation;
      switch (event.type) {
        case "issue": {
          if (sends.has(slot) && !waited.has(slot)) break;
          issued(operation);
          state.phase[slot] = "issued";
          if (operation.settlement?.reported === "refused") {
            state.reported[slot] = "refused";
          }
          log("Issue", issueParams(operation));
          break;
        }
        case "close": {
          state.phase[slot] = "closed";
          log("Close", { o: slot });
          break;
        }
        case "report": {
          const reported = operation.settlement?.reported;
          // A refusal is the operation's `Issue` step.
          if (reported === undefined || reported === "refused") break;
          state.reported[slot] = reported;
          log("Report", { o: slot, r: reported });
          break;
        }
        case "driver-call": {
          const { statement, sql } = event;
          const tracked = state.engine !== NONE;
          const open = engineOpenBefore(event, tracked);
          if (tracked !== open) {
            faults.push(
              `${slot}: the engine's transaction was ${open ? "open" : "ended"} with no statement seen to do it, before: ${sql}`,
            );
            if (!open) state.engine = NONE;
          }
          const phase = state.phase[slot];
          if (phase === "new" || phase === "issued") {
            if (statement === "commit" || statement === "rollback") {
              faults.push(`${slot} sent ${statement} first`);
              break;
            }
            issued(operation);
            if (statement === "begin") {
              state.kind[slot] = "frame";
              state.nested ||= open;
              if (!open) state.engine = slot;
              state.phase[slot] = "open";
            } else if (statement === "shutdown") {
              state.kind[slot] = "shutdown";
              state.phase[slot] = "sent";
            } else {
              state.kind[slot] = "direct";
              state.foreign ||= open;
              state.pending[slot] = open;
              state.durable[slot] = !open;
              state.phase[slot] = "sent";
            }
            if (phase === "issued") log("Grant", { o: slot }, sql);
            else {
              log(
                "Issue",
                { ...issueParams(operation), k: state.kind[slot] },
                sql,
              );
            }
            break;
          }
          if (statement === "begin" || statement === "shutdown") {
            faults.push(
              `${slot} sent ${statement} after its first driver call`,
            );
            break;
          }
          if (statement === "write") {
            if (state.kind[slot] === "direct") {
              faults.push(
                `${slot}: a direct operation sent a second statement, which the spec has no step for: ${sql}`,
              );
              break;
            }
            state.foreign ||= state.engine !== slot;
            state.pending[slot] ||= open;
            state.durable[slot] ||= !open;
            log("Statement", { o: slot }, sql);
            break;
          }
          const commit = statement === "commit";
          if (open) {
            state.phase[slot] = commit ? "committed" : "rolledback";
            state.foreign ||= state.engine !== slot;
            for (const other of OWNERSHIP_OP_SLOTS) {
              if (!state.pending[other]) continue;
              state.pending[other] = false;
              if (commit) state.durable[other] = true;
              else state.gone[other] = true;
            }
          } else {
            state.phase[slot] = commit ? "commit-lost" : "rollback-lost";
          }
          state.engine = NONE;
          log("End", { o: slot, commit }, sql);
          break;
        }
      }
    }
    return { observations, state, faults };
  }
}

/** Checks `observations` against the spec under `design`. */
export function conformOwnership(
  observations: Observation[],
  design: Design,
  options: CheckOptions = {},
): ConformResult {
  return conform({
    root: SPEC_ROOT,
    modules: { [SPEC_ROOT]: SPEC_SOURCE },
    config: conformanceConfig(design, options),
    trace: observations,
  });
}

/**
 * The configuration a recorded trace is checked under: the committed model
 * configuration of `design`, with a slot for every operation of a scenario,
 * the rule under check and the selected invariants.
 */
function conformanceConfig(
  design: Design,
  { mutant = "none", invariants = "all" }: CheckOptions,
): string {
  return selectInvariants(
    readModelConfig(design)
      .replace(/^\s*Ops = .*$/m, `  Ops = {${OWNERSHIP_OP_SLOTS.join(", ")}}`)
      .replace(/Mutant = "none"/, `Mutant = "${mutant}"`),
    invariants,
  );
}
