/**
 * The kernel's private records: generations (each one a session and its live
 * `GenerationView`), savepoint units, calls and operations.
 *
 * The records are mutable on purpose. Every refusal decision reads the live
 * generation, and the budget (s8 §6) allows no per-statement snapshot, so the
 * generation IS the `GenerationView` the predicates read, and a call's first
 * operation's scope IS its call record. Nothing outside the kernel reaches a
 * record except through its public type.
 *
 * Generations and operations are classes for one reason: a `#kernel` field is
 * a module-private brand that a structural copy (`{ ...operation }`) or
 * another copy of TypeGraph cannot carry (§16.9: `isKernelOperation` is a
 * brand, never structural).
 */
import type {
  BackendCapabilities,
  GraphCommandSession,
  TransactionBackend,
} from "../types";
import type {
  CallId,
  ChargeSink,
  EpochPath,
  GenerationId,
  GenerationKind,
  GenerationOwner,
  GenerationStatements,
  GenerationView,
  KernelOperation,
  KernelPredicates,
  KernelRefusal,
  KernelScope,
  KernelSession,
  OverrideTable,
  UnitId,
  UnitState,
} from "./api";

/** One kernel built by `createKernel`: its predicate snapshot and its root sessions. */
export type KernelState = Readonly<{
  predicates: KernelPredicates;
  rootSessions: WeakMap<object, GenerationRecord>;
}>;

// Identifiers are unique across every kernel of this module copy, so a unit
// id names one generation: evidence and paths from another generation (or
// another kernel) never alias a unit of this one.
const IDENTIFIERS = { generation: 0, unit: 0, call: 0 };

function nextGenerationId(): GenerationId {
  IDENTIFIERS.generation += 1;
  return IDENTIFIERS.generation as GenerationId;
}

function nextUnitId(): UnitId {
  IDENTIFIERS.unit += 1;
  return IDENTIFIERS.unit as UnitId;
}

export function nextCallId(): CallId {
  IDENTIFIERS.call += 1;
  return IDENTIFIERS.call as CallId;
}

/**
 * A savepoint unit, and the `GenerationView.units` entry for it (`parent`,
 * `holder`, `state`, `epoch`, `pending`). The root unit is the generation
 * itself: no parent, no holder, `open` while the generation is.
 */
export interface UnitRecord {
  readonly id: UnitId;
  readonly parent: UnitId | undefined;
  holder: CallId | undefined;
  state: UnitState;
  epoch: number;
  /** Base invocations in flight on operations scoped to this unit. */
  pending: number;
  readonly parentRecord: UnitRecord | undefined;
  /** The savepoint name the kernel's statements use. */
  readonly name: string;
  /** The unit's epoch path at its current epoch, root first. */
  path: EpochPath;
  /**
   * The unit no longer exists in SQL: released, rolled back, or a `failed`
   * unit `releaseUnit` closed. Closure, not state, decides retention.
   */
  closed: boolean;
  /**
   * The unit closed while a base invocation on it was still in flight: it
   * leaves `units` once that invocation settles (`pending` counts it, N9).
   */
  detached: boolean;
  /** The holding call's effect count when the unit opened (N6). */
  readonly openedAt: number;
  children: UnitRecord[] | undefined;
}

export function createUnit(
  parent: UnitRecord | undefined,
  holder: CallId | undefined,
  openedAt: number,
): UnitRecord {
  const id = nextUnitId();
  return {
    id,
    parent: parent?.id,
    holder,
    state: "open",
    epoch: 0,
    pending: 0,
    parentRecord: parent,
    name: `typegraph_unit_${id}`,
    path: Object.freeze([
      ...(parent?.path ?? []),
      Object.freeze({ unit: id, epoch: 0 }),
    ]),
    closed: false,
    detached: false,
    openedAt,
    children: undefined,
  };
}

/** N16: the final state and epoch of a unit that left `units` after a recovery or a failure. */
export type RetiredUnit = Readonly<{
  state: "released" | "rolledBack" | "failed";
  epoch: number;
}>;

/** A call's state; the record is also the scope of the call's first operation. */
export type CallRecord = KernelScope & {
  state: "active" | "refusing";
  /** What admission refused, for a `"refusing"` call. */
  readonly admission: KernelRefusal | undefined;
  ended: boolean;
  /** Effect-bearing statements that settled, rewound by a successful rollback. */
  effects: number;
};

/** One override table and its capability attestation. */
export type OverrideLayer = Readonly<{
  table: OverrideTable;
  restates: boolean;
}>;

/** An override as the kernel calls it: `next`, then the dispatched arguments. */
export type Override = (next: unknown, ...args: unknown[]) => unknown;

/** Per key, the overrides of a stack, innermost first. */
export type ResolvedOverrides = ReadonlyMap<string, readonly Override[]>;

/** What a session hands every call it starts: its tables as they stand now. */
export type SessionOverlay = Readonly<{
  layers: readonly OverrideLayer[];
  tables: readonly OverrideTable[];
  resolved: ResolvedOverrides | undefined;
  capabilities: BackendCapabilities;
}>;

/** A generation: its `KernelSession`, its live `GenerationView`, and its private state. */
export class GenerationRecord<B extends TransactionBackend = TransactionBackend>
  implements KernelSession<B>, GenerationView
{
  readonly #kernel: KernelState;
  readonly generation: GenerationId;
  backend: B;
  readonly owner: GenerationOwner;
  readonly kind: GenerationKind;
  readonly commandSession: GraphCommandSession;
  readonly statements: GenerationStatements | undefined;
  gen: "live" | "aborted" | "ended" = "live";
  doomed = false;
  settle: "running" | "returned" | "threw" = "running";
  readonly calls = new Map<CallId, "active" | "refusing">();
  unitHolder: CallId | undefined = undefined;
  readonly units = new Map<UnitId, UnitRecord>();
  readonly retiredUnits = new Map<UnitId, RetiredUnit>();
  outcome: "open" | "committed" | "rejected" = "open";
  readonly root: UnitRecord;
  /** The deepest unit that exists in SQL: the savepoint a statement runs in. */
  innermost: UnitRecord;
  overlay: SessionOverlay;
  surface: TransactionBackend | undefined = undefined;
  /** N15: the surface was built, so session-level installs refuse. */
  surfaceHandedOut = false;
  drainWaiters: (() => void)[] | undefined = undefined;

  constructor(
    kernel: KernelState,
    backend: B,
    commandSession: GraphCommandSession,
    owner: GenerationOwner,
    kind: GenerationKind,
    statements: GenerationStatements | undefined,
  ) {
    this.#kernel = kernel;
    this.generation = nextGenerationId();
    this.backend = backend;
    this.owner = owner;
    this.kind = kind;
    this.commandSession = commandSession;
    this.statements = statements;
    this.root = createUnit(undefined, undefined, 0);
    this.units.set(this.root.id, this.root);
    this.innermost = this.root;
    this.overlay = {
      layers: [],
      tables: [],
      resolved: undefined,
      capabilities: backend.capabilities,
    };
  }

  static isOwnedBy(
    value: unknown,
    kernel: KernelState,
  ): value is GenerationRecord {
    return (
      typeof value === "object" &&
      value !== null &&
      #kernel in value &&
      value.#kernel === kernel
    );
  }
}

/** An operation this kernel minted. */
export class OperationRecord<
  B extends TransactionBackend = TransactionBackend,
> implements KernelOperation<B> {
  readonly #kernel: KernelState;
  readonly scope: KernelScope<B>;
  readonly overrides: readonly OverrideTable[];
  readonly capabilities: BackendCapabilities;
  readonly charge: ChargeSink;
  readonly generationRecord: GenerationRecord;
  readonly callRecord: CallRecord;
  readonly unitRecord: UnitRecord;
  readonly resolved: ResolvedOverrides | undefined;

  constructor(
    kernel: KernelState,
    scope: KernelScope<B>,
    overrides: readonly OverrideTable[],
    capabilities: BackendCapabilities,
    charge: ChargeSink,
    generationRecord: GenerationRecord,
    callRecord: CallRecord,
    unitRecord: UnitRecord,
    resolved: ResolvedOverrides | undefined,
  ) {
    this.#kernel = kernel;
    this.scope = scope;
    this.overrides = overrides;
    this.capabilities = capabilities;
    this.charge = charge;
    this.generationRecord = generationRecord;
    this.callRecord = callRecord;
    this.unitRecord = unitRecord;
    this.resolved = resolved;
  }

  static isOwnedBy(
    value: unknown,
    kernel: KernelState,
  ): value is OperationRecord {
    return (
      typeof value === "object" &&
      value !== null &&
      #kernel in value &&
      value.#kernel === kernel
    );
  }
}

/** The scope of an operation on `unit` of `call`, at the unit's current path. */
export function unitScope(
  call: CallRecord,
  backend: TransactionBackend,
  unit: UnitRecord,
): KernelScope {
  return {
    backend,
    session: call.session,
    generation: call.generation,
    unit: unit.id,
    call: call.call,
    kind: call.kind,
    path: unit.path,
  };
}
