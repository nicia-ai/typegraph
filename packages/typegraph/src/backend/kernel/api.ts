/**
 * The frozen kernel API (s8-design §14.2, amended by §15): types and
 * signatures only. The runtime entries live in `./index.ts`.
 *
 * The scope of every statement is the per-transaction backend object itself,
 * or an audited projection derived from it through `derive-backend.ts`. The
 * kernel adds what that object cannot carry: call/unit admission per
 * `specs/TransactionSession.tla`, the override stacks (per operation and per
 * session), capability attenuation, epoch-path evidence bound to the fence's
 * observed acquisition, and the query bracket. An operation another copy of
 * TypeGraph minted is not entered: the runtime port refuses it.
 */
import type { CompiledRowsSql } from "../../query/sql-intent";
import type { GRAPH_BACKEND_MEMBER_CLASSES } from "../member-classes";
import type {
  BackendCapabilities,
  GraphBackend,
  GraphWriteFenceAcquisition,
  SchemaWriteTransactionBackend,
  TransactionBackend,
  TrustedImportSession,
} from "../types";

// ---------------------------------------------------------------------------
// Keys
// ---------------------------------------------------------------------------

type Callable = (this: void, ...args: never[]) => unknown;

type FunctionKeysOf<T> = {
  [K in keyof T]-?: NonNullable<T[K]> extends Callable ? K : never;
}[keyof T] &
  string;

type ClassMember<C extends keyof typeof GRAPH_BACKEND_MEMBER_CLASSES> =
  (typeof GRAPH_BACKEND_MEMBER_CLASSES)[C][number];

/** Facts (identity class) and the entries the kernel itself owns. Never dispatched. */
export type NonDispatchedKey =
  | ClassMember<"identity">
  | "compileSql"
  | "transaction"
  | "schemaWriteTransaction"
  | "close";

/** Locks and fences a write takes before it decides anything (`member-classes.ts`). */
export type ControlKey = ClassMember<"control">;

/** The bag members of `GraphBackend` that hold executable members. */
export type PortBagKey = "commands" | "catalog" | "lineage" | "recordedTime";

type PortBag<B extends PortBagKey> = NonNullable<GraphBackend[B]>;

/** Bag members that are data or pure functions: read as facts, never dispatched. */
type PortFactMember<B extends PortBagKey> =
  B extends "commands" ? "session"
  : B extends "catalog" ? "indexBehavior"
  : B extends "recordedTime" ? "source"
  : never;

/**
 * §18.4 (C0-F): the schema-write transaction's own statement members. A
 * schema-write transaction object is a scope like any other (§14), so its
 * members are statements; they are optional keys, present wherever the
 * scope's backend object has them (`hasStatement`; a first-party plain
 * transaction object may carry them too). Presence is not a test for a
 * schema-write scope. Top-level `tableExists` is not `catalog.tableExists`:
 * a custom backend may implement either without the other.
 */
export type SchemaWriteStatementKey =
  "tableExists" | "executeSchemaDdl" | "deleteSchemaVectorSlotContribution";

/** The members whose signatures and presence define dispatch keys. */
export type StatementMembers = GraphBackend &
  Partial<Pick<SchemaWriteTransactionBackend, SchemaWriteStatementKey>>;

/** Executable bag members, as dotted keys: `commands.execute`, `catalog.dropInvalidIndex`, … */
export type PortKey = {
  [
    B in PortBagKey
  ]: `${B}.${Exclude<FunctionKeysOf<PortBag<B>>, PortFactMember<B>>}`;
}[PortBagKey];

/** Statement members: every function member that is neither control, fact nor kernel entry. */
export type StatementKey = Exclude<
  FunctionKeysOf<StatementMembers>,
  ControlKey | NonDispatchedKey
>;

/** Everything `dispatch` accepts. */
export type DispatchKey = StatementKey | ControlKey | PortKey;

/** Keys whose member a backend may omit. Presence is per backend object, read with `hasStatement`. */
export type OptionalDispatchKey = {
  [K in DispatchKey]: K extends `${infer B extends PortBagKey}.${string}` ?
    undefined extends GraphBackend[B] ?
      K
    : never
  : K extends keyof StatementMembers ?
    undefined extends StatementMembers[K] ?
      K
    : never
  : never;
}[DispatchKey];

/**
 * Keys whose member is generic in its result (round-3 finding 4). Inference
 * over a generic member erases its type parameter, so these three have
 * explicit overloads on `dispatch` and explicit override types. Frozen in
 * `C0-frozen-keys.ts` (`FROZEN_GENERIC_KEYS`), re-derived from the checker by
 * `tests/kernel/frozen-keys.test.ts` (signature.typeParameters), so a new
 * generic member fails there instead of silently returning `unknown` rows.
 */
export type GenericDispatchKey = "execute" | "executeRaw" | "trustedImport";

/** Every key whose signature `DispatchArgs` / `DispatchResult` derive exactly. */
export type PlainDispatchKey = Exclude<DispatchKey, GenericDispatchKey>;

/**
 * Port members that take the session they run on as their first argument
 * (`LineageSession` / `RecordedTimeSession`). `dispatch` supplies the
 * operation's own backend; callers never pass a session.
 */
export type SessionParameterKey =
  "lineage.revision" | "lineage.changesSince" | "recordedTime.revisionNow";

type MemberOf<K extends DispatchKey> =
  K extends `${infer B extends PortBagKey}.${infer M}` ?
    M extends keyof PortBag<B> ?
      NonNullable<PortBag<B>[M]>
    : never
  : K extends keyof StatementMembers ? NonNullable<StatementMembers[K]>
  : never;

type Tail<T extends readonly unknown[]> =
  T extends readonly [unknown, ...infer Rest] ? Rest : never;

// eslint-disable-next-line unicorn/name-replacements -- the frozen kernel API's name, spelled by the call-site recipe
export type DispatchArgs<K extends PlainDispatchKey> =
  MemberOf<K> extends (...args: infer A) => unknown ?
    K extends SessionParameterKey ?
      Tail<A>
    : A
  : never;

export type DispatchResult<K extends PlainDispatchKey> =
  MemberOf<K> extends (...args: never[]) => infer R ? R : never;

/** A bound plain member whose calls follow kernel dispatch. */
export type KernelStatementCallable<K extends PlainDispatchKey> = (
  ...args: DispatchArgs<K>
) => DispatchResult<K>;

type TrustedImportOptions = Parameters<
  NonNullable<GraphBackend["trustedImport"]>
>[1];

/**
 * Keys recorded capture may override: entity, sidecar and bulk writes, the
 * raw-write guards (`rawWriteGuards` refuses these two under capture), and
 * the command port. No control key, so a lock never reaches capture.
 */
export type CaptureKey =
  | Extract<
      | ClassMember<"entityWrite">
      | ClassMember<"sidecarWrite">
      | ClassMember<"bulkWrite">
      | "executeStatement"
      | "executeDdl",
      StatementKey
    >
  | "commands.execute";

// ---------------------------------------------------------------------------
// Generations, units, calls, scope
// ---------------------------------------------------------------------------

declare const GENERATION: unique symbol;
declare const UNIT: unique symbol;
declare const CALL: unique symbol;
export type GenerationId = number & Readonly<{ [GENERATION]: true }>;
export type UnitId = number & Readonly<{ [UNIT]: true }>;
export type CallId = number & Readonly<{ [CALL]: true }>;

/** `(unit, epoch)` from the generation's root unit down to a unit, root first. */
export type EpochPath = readonly Readonly<{ unit: UnitId; epoch: number }>[];

/**
 * SQL savepoint semantics (§15 ruling 9, refined by KT N3/N4). `open` units
 * are established. A successful `ROLLBACK TO U` keeps U `open` at
 * `epoch + 1` for its single retry and turns every descendant (released ones
 * included) `rolledBack`, which is terminal. U cannot be recovered again
 * (`UNIT_RECOVERED`); KT-1 projects "open at epoch ≥ 1" onto the spec's
 * `"rolledback"`. `pending`: an effect may have landed after a failure.
 * `aborted`: a PG statement error in the unit, after which only
 * `ROLLBACK TO` is accepted.
 */
export type UnitState =
  "open" | "pending" | "aborted" | "released" | "rolledBack" | "failed";

/** A root read (queries, `withRootRead`) or anything else. */
export type CallKind = "read" | "write";

/**
 * Where a statement runs: the session's backend object (the lazy
 * per-transaction backend on first-party engines, the caller's object on
 * custom ones, or a projection narrowed onto the session) plus the kernel
 * position it occupies. Minted only by the kernel, which never copies,
 * spreads or re-derives `backend`.
 */
export type KernelScope<B extends TransactionBackend = TransactionBackend> =
  Readonly<{
    backend: B;
    generation: GenerationId;
    unit: UnitId;
    call: CallId;
    kind: CallKind;
    /**
     * The epoch path of `unit` when this operation was minted (KT N1). An
     * operation whose path is no longer current is stale: every entry on it
     * refuses per `pathCurrency` before any statement.
     */
    path: EpochPath;
  }>;

/** Receipt attribution for one root call: effect-bearing statements that settled. */
export type ChargeSink = Readonly<{ effect: (key: DispatchKey) => void }>;

// ---------------------------------------------------------------------------
// Overrides (round-2 P0-1; round-3 findings 1, 3, 4, 7)
// ---------------------------------------------------------------------------

export type OverrideFor<K extends PlainDispatchKey> = (
  this: void,
  next: (...args: DispatchArgs<K>) => DispatchResult<K>,
  ...args: DispatchArgs<K>
) => DispatchResult<K>;

/** The generic keys' overrides stay generic: an override sees and returns the caller's row type. */
export type GenericOverrides = Readonly<{
  execute?: <Row>(
    this: void,
    next: (query: CompiledRowsSql) => Promise<readonly Row[]>,
    query: CompiledRowsSql,
  ) => Promise<readonly Row[]>;
  executeRaw?: <Row>(
    this: void,
    next: (
      sqlText: string,
      params: readonly unknown[],
    ) => Promise<readonly Row[]>,
    sqlText: string,
    params: readonly unknown[],
  ) => Promise<readonly Row[]>;
  trustedImport?: <T>(
    this: void,
    next: (
      fn: (session: TrustedImportSession) => Promise<T>,
      options?: TrustedImportOptions,
    ) => Promise<T>,
    fn: (session: TrustedImportSession) => Promise<T>,
    options?: TrustedImportOptions,
  ) => Promise<T>;
}>;

/**
 * One table over statement, control and port keys. An overlay registers only
 * the keys it overrides; `dispatch` resolves every key through the stack.
 */
export type OverrideTable = Readonly<{
  [K in PlainDispatchKey]?: OverrideFor<K>;
}> &
  GenericOverrides;

/**
 * What recorded capture may register. Every non-capture key is present as
 * `?: never`, so a value typed `OverrideTable` (or any table holding a
 * control key) is not assignable to it, by annotation or by inference
 * (round-3 finding 7). The installers also take it through an exact-key
 * generic and re-check its own keys at run time (`CAPTURE_TABLE_KEY`).
 */
export type CaptureOverrideTable = Readonly<
  {
    [K in Extract<CaptureKey, PlainDispatchKey>]?: OverrideFor<K>;
  } & Partial<Record<Exclude<DispatchKey, CaptureKey>, never>>
>;

/**
 * `T` with every key outside `Allowed` forced to be absent (the exact-key
 * constraint): a `T` inferred from, or annotated as, a wider table fails.
 */
export type ExactKeys<T, Allowed extends PropertyKey> = T &
  Readonly<Partial<Record<Exclude<keyof T, Allowed>, never>>>;

/**
 * How an override stack affects `capabilities` (finding 3). `"attenuate"`
 * applies `capabilitiesUnderOverrides` (THE decision, extracted from
 * `deriveBackend`'s `withdrawUnrestatedNodeUpdatePrecondition` into
 * `src/backend/capability-attenuation.ts` and called by both): replacing a
 * node-row write withdraws `nodeUpdatePrecondition`, replacing `lockNodes`
 * lowers `"held-read"` to `"version-and-props"`. `"restate"` is today's
 * overlay that passes `capabilities: base.capabilities`: the overrider
 * upholds them. Required, so no caller inherits a guarantee by omission.
 *
 * Under either attestation, every table push (operation-level or
 * session-level) withdraws `execution.atomicBatch: "session"` through
 * `downgradeAtomicBatch`: an atomic program bypasses per-key overrides, so a
 * scope with any override table can never claim session atomic batches.
 *
 * N15: a session's surface snapshots its facts. `sessionSurface` computes the
 * surface's `capabilities` once, when it is built, from the session's tables
 * as they stand then; so every session-level install must come first. Once a
 * session's surface is built, `installSessionOverrides` and
 * `installSessionCaptureOverrides` refuse `SESSION_SURFACE_HANDED_OUT` before
 * installing anything, so no holder of a surface can still see
 * `atomicBatch: "session"` over a table it does not run. `withOverrides` never
 * reaches the surface and is unaffected.
 */
export type CapabilityAttestation = "attenuate" | "restate";

/** The Store's operation as the kernel sees it. Opaque outside the kernel; minted only by kernel entries. */
export type KernelOperation<B extends TransactionBackend = TransactionBackend> =
  Readonly<{
    scope: KernelScope<B>;
    /** Session-installed tables first (outermost), then this operation's own. */
    overrides: readonly OverrideTable[];
    /** `scope.backend.capabilities` after every table's attestation, computed once per table push. */
    capabilities: BackendCapabilities;
    charge: ChargeSink;
  }>;

// ---------------------------------------------------------------------------
// Evidence (round-2 P0-2; round-3 findings 9, 10)
// ---------------------------------------------------------------------------

export type EvidenceKind = "lock" | "isolation" | "fence";

/**
 * Minted only after the fence statement succeeded, from what THAT statement
 * reported (`readGraphWriteFenceAcquisition`, the one reader): the session's
 * effective isolation and whether the fence row advanced. Never from a
 * requested option or a server default.
 */
export type Evidence = Readonly<{
  kind: EvidenceKind;
  graphId: string;
  generation: GenerationId;
  /** The minting unit's epoch path at mint time. */
  path: EpochPath;
  acquisition: GraphWriteFenceAcquisition;
}>;

export type EvidenceRefusalCode =
  | "EVIDENCE_OTHER_GENERATION"
  | "EVIDENCE_GENERATION_ENDED"
  | "EVIDENCE_OTHER_GRAPH"
  | "EVIDENCE_UNIT_ROLLED_BACK"
  | "EVIDENCE_EPOCH_ADVANCED"
  | "EVIDENCE_NOT_ON_PATH";

export type EvidenceRefusal = Readonly<{
  code: EvidenceRefusalCode;
  unit: UnitId | undefined;
}>;

/**
 * The fence questions, each answered by its one owner in
 * `command-contract.ts`: `observesPostFenceCommits` and
 * `observesEveryEarlierFenceHolder`.
 */
export type FenceQuestion = "post-fence-commits" | "every-earlier-holder";

/**
 * THE decision a consumer acts on ("return the decision, not a flag"). The
 * consumer maps each refusal to the typed error it throws today; it never
 * re-reads isolation or the fence row.
 */
export type FenceDecision =
  | Readonly<{ decision: "admitted"; acquisition: GraphWriteFenceAcquisition }>
  | Readonly<{ decision: "evidence-refused"; refusal: EvidenceRefusal }>
  | Readonly<{
      decision: "stale-snapshot";
      acquisition: GraphWriteFenceAcquisition;
    }>;

// ---------------------------------------------------------------------------
// Observable state, refusals and predicates (the KT-3 injection seam)
// ---------------------------------------------------------------------------

export type KernelRefusalCode =
  | "GENERATION_ENDED"
  | "GENERATION_DOOMED"
  | "ENGINE_ENDED"
  | "SETTLING"
  | "CALL_ENDED"
  /** A unit of the generation not yet closed is `pending` or `aborted` (TLA `Sendable`): every statement of the generation waits for its recovery. */
  | "UNIT_FAILED"
  /** Work beside another call's unit: a call started while another call holds a unit (TLA `MustRefuse`), or a unit opened beside an active sibling call or beside a parent's child not yet closed (`SavepointOpen`, N10). */
  | "UNIT_BESIDE_SIBLING"
  | "RELEASE_WITH_PENDING"
  /** `hasStatement` would answer false: the member read is not a function. Refused before any statement. */
  | "MEMBER_ABSENT"
  /** A capture table carries a non-capture key at run time. */
  | "CAPTURE_TABLE_KEY"
  /** A session backend narrowed to a value not derived from it through `derive-backend.ts`. */
  | "SESSION_BACKEND_NOT_DERIVED"
  /** A session-level install after the session's surface was built (N15). Refused before installing anything. */
  | "SESSION_SURFACE_HANDED_OUT"
  /** The operation's unit is released, rolled back, or `failed` (N2; S15), or a proper ancestor on its path is `rolledBack` or `failed`. */
  | "UNIT_CLOSED"
  /** A unit on the operation's path was rolled back to since it was minted (N1/N2). */
  | "UNIT_EPOCH_ADVANCED"
  /** A second `rollbackUnit` on a unit that already used its one recovery (N3). */
  | "UNIT_RECOVERED"
  /** `endCall` reports a result the kernel's own state contradicts (N7). */
  | "CALL_RESULT_CONTRADICTED";

export type KernelRefusal = Readonly<{
  code: KernelRefusalCode;
  key: DispatchKey | undefined;
}>;

export type CallResult = "ok" | "refusal" | "failure" | "refused";
export type NetEffect = "yes" | "no" | "unknown";

/**
 * Kernel state, shaped so KT-1 projects it onto the spec's variables
 * `gen, doomed, cb, call, unit, unitState, tx` without interpretation. The
 * spec has one unit level; `units` carries the tree that can still change:
 * the generation root, every unit not yet closed (`open`, `pending`,
 * `aborted`, `failed`), and every closed unit (`released`, `rolledBack`)
 * whose parent is a non-root unit not yet closed, since that parent's
 * rollback still marks it. A unit closed into the root, or whose parent has
 * closed, leaves `units`, so a top-level unit's full cycle returns the view
 * to the state it started from. Units not yet closed form one chain (N10),
 * root first, which is the chain of savepoints SQL nests.
 *
 * Closure, not state, decides retention: `releaseUnit` closes a `failed`
 * unit and its state stays `failed`. A closed `failed` unit leaves `units`
 * at once, whatever its parent, and retires per N16 (S15): its parent's
 * rollback could not make it more stale, and so `failed` in `units` always
 * means not yet closed. A unit that would leave `units` while
 * a base invocation on it is in flight (`pending > 0`) leaves when the last
 * one settles, so `drainBeforeSettle` still sees it (N9); it then retires
 * per N16 if that applies.
 *
 * N16: `retiredUnits` keeps the final `{ state, epoch }` of every unit that
 * left `units` after it was recovered (epoch ≥ 1) or after it became
 * `failed`, until the generation ends. Leaving `units` must not make an old
 * epoch current again: PostgreSQL's `ROLLBACK TO` releases the locks taken
 * after the savepoint. A unit on a path found in neither map closed by a
 * clean `RELEASE` at epoch 0: current on an evidence path, and `UNIT_CLOSED`
 * as an operation's own unit. Being `rolledBack` earns no entry by itself,
 * because the ancestor whose rollback marked it is recovered, so it is
 * retained and decides first on any path through both. A unit retained for
 * its own recovery keeps the state it left with, so `rolledBack` appears
 * when a recovered unit is later marked by an ancestor's rollback. The map grows only with
 * recoveries and failed units, never with units opened, so no decision
 * scans it: `pathCurrency` looks up the path's units, and the `UNIT_FAILED`
 * check reads `units` alone. KT-1's projection and hidden-state check do not
 * read it.
 */
export type GenerationView = Readonly<{
  gen: "live" | "aborted" | "ended";
  doomed: boolean;
  settle: "running" | "returned" | "threw";
  calls: ReadonlyMap<CallId, "active" | "refusing">;
  unitHolder: CallId | undefined;
  units: ReadonlyMap<
    UnitId,
    Readonly<{
      parent: UnitId | undefined;
      holder: CallId | undefined;
      state: UnitState;
      epoch: number;
      pending: number;
    }>
  >;
  retiredUnits: ReadonlyMap<
    UnitId,
    Readonly<{ state: "released" | "rolledBack" | "failed"; epoch: number }>
  >;
  outcome: "open" | "committed" | "rejected";
}>;

/**
 * Every decision the TLA model names, one owner each. Production uses
 * `DEFAULT_KERNEL_PREDICATES`; KT-3 passes a table with one predicate
 * replaced by its mutant. No `vi.spyOn`.
 */
export type KernelPredicates = Readonly<{
  admissionRefusal: (generation: GenerationView) => KernelRefusal | undefined;
  /**
   * Consumes `pathCurrency` for the operation's own path (N2), then
   * `UNIT_FAILED` while any unit of the generation not yet closed is
   * `pending` or `aborted`, whatever the dispatching operation's own unit
   * (TLA `Sendable`: SQL runs every statement inside the innermost open
   * savepoint, so the block is generation-wide, not per path). It reads the
   * units `GenerationView` retains, never every unit the generation opened.
   */
  statementRefusal: (
    generation: GenerationView,
    path: EpochPath,
  ) => KernelRefusal | undefined;
  unitOpenRefusal: (
    generation: GenerationView,
    call: CallId,
    parent: UnitId,
  ) => KernelRefusal | undefined;
  releaseRefusal: (
    generation: GenerationView,
    unit: UnitId,
  ) => KernelRefusal | undefined;
  recoveryFailureDooms: (generation: GenerationView, unit: UnitId) => boolean;
  /**
   * `unit` is the innermost unit of the generation not yet closed, not the
   * failing operation's own unit (TLA `StatementError` /
   * `StepFailedAfterEffect` act on the held unit), or the root when none is
   * open.
   */
  observeStatementFailure: (
    generation: GenerationView,
    unit: UnitId,
    afterEffect: boolean,
  ) => "doom" | "unit-pending" | "none";
  doomOnCallEnd: (
    generation: GenerationView,
    result: CallResult,
    net: NetEffect,
  ) => boolean;
  /**
   * [Commit / Reject: `Settled`] `true` while the generation must still
   * drain: a call is registered, `"refusing"` ones included (`view.calls`
   * non-empty), or a base invocation is in flight (some `units[u].pending >
   * 0`, N9). `commit` and `reject` wait while it is `true`, then evaluate
   * their own guards; `settle` never consults it. The spec mutant
   * `skip-drain` is `() => false`.
   */
  drainBeforeSettle: (generation: GenerationView) => boolean;
  /**
   * Precedence (N11): generation (`OTHER_GENERATION`, then
   * `GENERATION_ENDED` when `outcome !== "open"` or `gen !== "live"`) →
   * graph → the presenter's own path (`pathCurrency`, mapped to the
   * `EVIDENCE_*` codes) → `evidence.path` (`pathCurrency`) → reachability
   * (`NOT_ON_PATH`).
   */
  evidenceRefusal: (
    generation: GenerationView,
    evidence: Evidence,
    presenting: EpochPath,
  ) => EvidenceRefusal | undefined;
}>;

// ---------------------------------------------------------------------------
// Statements the kernel itself issues (savepoints, end of generation)
// ---------------------------------------------------------------------------

/**
 * What a failed statement did, as the engine's receipts show it (N5). The
 * transaction entry supplies it from today's evidence
 * (`statement-failure-evidence.ts`, `no-change-receipt.ts`, the SQLite end
 * probe); the kernel holds no dialect. `dispatch` decides from it among
 * StatementError (`abort`), failure after effect (`effect: "possible"`) and
 * engine end.
 */
export type FailureClass = Readonly<{
  abort: "none" | "unit" | "transaction";
  effect: "none" | "possible";
  engineEnded: boolean;
}>;

declare const EFFECT_MARK: unique symbol;
/** A call's effect-bearing statement count at a point, for `failStep` (N6). */
export type EffectMark = number & Readonly<{ [EFFECT_MARK]: true }>;

/** The decision made at a failed step's effect boundary. */
export type FailStepOutcome = "unchanged" | "unit-pending" | "doomed";

/** Supplied by the transaction entry that owns the native transaction (today's dialect code, unchanged). */
export type GenerationStatements = Readonly<{
  savepoint: (name: string) => Promise<void>;
  release: (name: string) => Promise<void>;
  rollbackTo: (name: string) => Promise<void>;
  /** Resolves or rejects with COMMIT's reply: the only commit-outcome source (G4). */
  commit: () => Promise<void>;
  rollback: () => Promise<void>;
  classifyFailure: (error: unknown) => FailureClass;
}>;

export type GenerationOwner = "typegraph" | "caller";
export type GenerationKind = "autocommit" | "begin" | "adopted";

export type KernelSession<B extends TransactionBackend = TransactionBackend> =
  Readonly<{
    generation: GenerationId;
    backend: B;
    owner: GenerationOwner;
    kind: GenerationKind;
  }>;

export type KernelOptions = Readonly<{ predicates?: KernelPredicates }>;

// ---------------------------------------------------------------------------
// Query execution bracket (round-3 finding 11)
// ---------------------------------------------------------------------------

/** How a query execution settled. The bracket derives it; callers never pass one. */
export type QueryOutcome =
  | Readonly<{ settled: "returned" }>
  | Readonly<{ settled: "threw"; refusal: boolean }>;

// ---------------------------------------------------------------------------
// Functions (TLA action in brackets)
// ---------------------------------------------------------------------------

/** `dispatch`: explicit overloads for the generic keys, derived signatures for the rest. */
export interface Dispatch {
  <Row>(
    operation: KernelOperation,
    key: "execute",
    query: CompiledRowsSql,
  ): Promise<readonly Row[]>;
  <Row>(
    operation: KernelOperation,
    key: "executeRaw",
    sqlText: string,
    params: readonly unknown[],
  ): Promise<readonly Row[]>;
  <T>(
    operation: KernelOperation,
    key: "trustedImport",
    fn: (session: TrustedImportSession) => Promise<T>,
    options?: TrustedImportOptions,
  ): Promise<T>;
  <K extends PlainDispatchKey>(
    operation: KernelOperation,
    key: K,
    ...args: DispatchArgs<K>
  ): DispatchResult<K>;
}

/** Installs `table` with an exact-key generic; the runtime check refuses `CAPTURE_TABLE_KEY`. */
export type CaptureInstaller<Target, Result> = <T extends CaptureOverrideTable>(
  target: Target,
  table: ExactKeys<T, CaptureKey>,
) => Result;

export type Kernel = Readonly<{
  /**
   * (Init / adoption) `statements` is `undefined` exactly for kind
   * `"autocommit"`; a `"begin"` or `"adopted"` generation opened without
   * them, or an autocommit one opened with them, is a
   * `CompilerInvariantError`.
   *
   * An autocommit generation is no transaction (§11.0: it ends only at
   * `backend.close()`): nothing dooms it, aborts it or ends it. The kernel
   * applies no doom from `doomOnCallEnd`, `failStep` or
   * `observeStatementFailure` to it, and a base failure on it changes no
   * kernel state (there is no `classifyFailure`; the error reaches the
   * caller unchanged). `openUnit`, `settle`, `commit`, `reject` and
   * `engineEnded` on it are a `CompilerInvariantError`. `endCall` still
   * refuses `CALL_ENDED` and `CALL_RESULT_CONTRADICTED` (N7).
   */
  openGeneration: <B extends TransactionBackend>(
    backend: B,
    owner: GenerationOwner,
    kind: GenerationKind,
    statements: GenerationStatements | undefined,
  ) => KernelSession<B>;
  /**
   * The autocommit session of a root backend, one per backend object
   * (WeakMap), allocated on first use: what root reads and writes, and a
   * query built without a transaction, start calls on.
   */
  rootSession: <B extends TransactionBackend>(backend: B) => KernelSession<B>;
  /**
   * [CallStart] Always returns an operation (N7). When `admissionRefusal`
   * refuses, the call is registered `"refusing"`: every entry on it refuses
   * with the admission code, and only `endCall(op, "refused", "no")` ends
   * it. Otherwise `"active"`; the operation inherits the session's installed
   * tables as they stand now (outermost), and the session's current backend
   * (`narrowSessionBackend`).
   *
   * Admission precedence (TLA `MustRefuse`): `GENERATION_ENDED` (outcome not
   * `"open"`) → `ENGINE_ENDED` (`gen !== "live"`) → `GENERATION_DOOMED` →
   * `SETTLING` (`settle !== "running"`) → `UNIT_BESIDE_SIBLING` (another call
   * holds a unit). The admission code is fixed when the call starts: later
   * events in the generation do not change it. After the call's own
   * `endCall`, its entries refuse `CALL_ENDED` instead.
   */
  startCall: <B extends TransactionBackend>(
    session: KernelSession<B>,
    charge: ChargeSink,
    kind: CallKind,
  ) => KernelOperation<B>;
  /**
   * [Read / Write / StatementError / StepFailedAfterEffect] Overrides
   * resolve for every key, control and port keys included. The refusal
   * decision is re-evaluated immediately before every base invocation, so a
   * `next` captured earlier is checked when it reaches the base (N9);
   * `units[u].pending` counts base invocations in flight only. Refusal
   * precedence (N11): `GENERATION_ENDED` → `ENGINE_ENDED` → `CALL_ENDED` →
   * `GENERATION_DOOMED` → path currency (`UNIT_CLOSED` /
   * `UNIT_EPOCH_ADVANCED`) → `UNIT_FAILED` / `UNIT_RECOVERED` →
   * `MEMBER_ABSENT`. A base failure is classified by
   * `GenerationStatements.classifyFailure` (N5).
   *
   * No dispatch key is exempt from the refusal. The two keys that issue no
   * statement (`identityTableDdl`, `recordedTableDdl`: DDL as data) refuse
   * like every other key; their value and a refusal of them are synchronous,
   * as `DispatchResult` types them. The facts that issue no statement
   * (`compileSql`, `recordedTime.source`) are not dispatch keys and are never
   * refused.
   */
  dispatch: Dispatch;
  /** A bound member that re-enters `dispatch` on every invocation. */
  statementMember: <K extends PlainDispatchKey>(
    operation: KernelOperation,
    key: K,
  ) => KernelStatementCallable<K> | undefined;
  /**
   * `typeof <member> === "function"` on the operation's own backend object,
   * read once (§15 ruling 5). Bag keys read the bag, then the member. Any
   * key, so a presence test on a member the types call required keeps its
   * runtime meaning; for such a key it is `true` on every well-typed backend.
   * Overrides never make a key present: `dispatch` refuses `MEMBER_ABSENT`
   * for an absent base member before any override runs.
   */
  hasStatement: (operation: KernelOperation, key: DispatchKey) => boolean;
  /** Same scope, same charge, `table` innermost; capabilities per `attestation`. */
  withOverrides: <B extends TransactionBackend>(
    operation: KernelOperation<B>,
    table: OverrideTable,
    attestation: CapabilityAttestation,
  ) => KernelOperation<B>;
  /**
   * (§15 ruling 1) Installs `table` on the session: every `startCall` after
   * this returns, and every unit those calls open, inherits it, outermost in
   * installation order. Operations already started keep their stack. Removed
   * when the generation ends (`commit`, `reject`, `engineEnded`); there is no
   * other removal. Refuses `SESSION_SURFACE_HANDED_OUT` once
   * `sessionSurface(session)` has been built (N15).
   */
  installSessionOverrides: (
    session: KernelSession,
    table: OverrideTable,
    attestation: CapabilityAttestation,
  ) => void;
  /**
   * `installSessionOverrides` for recorded capture and the mutation witness:
   * capture keys only, always `"restate"` (today's two capture overlays pass
   * `capabilities: target.capabilities`). The only capture installer: there
   * is no operation-level capture (§15.1).
   */
  installSessionCaptureOverrides: CaptureInstaller<KernelSession, void>;
  /**
   * (§15 ruling 7) Replaces the session's backend with `projection`, which
   * must be derived from it through `derive-backend.ts`
   * (`isBackendDerivedFrom`), else `SESSION_BACKEND_NOT_DERIVED`. Later
   * `startCall`s scope to it; earlier operations keep theirs. Today's
   * `narrowSessionSurface` (recorded reads' origin guard).
   */
  narrowSessionBackend: <B extends TransactionBackend>(
    session: KernelSession<B>,
    projection: B,
  ) => void;
  /**
   * The session as a backend object for code that takes one and that the
   * kernel does not run: a transaction callback a backend layer hands out
   * (recorded capture's opener). Built ONCE
   * per session through `deriveBackend` over the session's backend: each
   * dispatchable member starts a call on the session (charged to a fresh
   * root), dispatches with the session's tables, and ends the call with the
   * member's settlement. Facts pass through, attenuated, computed once at
   * build from the session's tables as they stand then (N15): building it
   * closes the session to further session-level installs. Build it only where
   * it is handed out.
   */
  sessionSurface: <B extends TransactionBackend>(
    session: KernelSession<B>,
  ) => TransactionBackend;
  /**
   * Whether `value` is an operation THIS kernel minted (module-private
   * brand; nothing another copy builds carries it). The runtime port admits
   * a root backend or an operation this holds for, and refuses anything else
   * before any statement (`OPERATION_FROM_ANOTHER_COPY`, store layer). There
   * is no cross-copy entry: no bridge, no rejoin, no bare-handle join.
   */
  isKernelOperation: (value: unknown) => value is KernelOperation;
  /** Same scope, same charge, no overrides (session tables included): today's `operation.control`. */
  unoverlaid: <B extends TransactionBackend>(
    operation: KernelOperation<B>,
  ) => KernelOperation<B>;
  /**
   * [SavepointOpen] Returns the child operation, bound to the new unit at
   * epoch 0. `UNIT_BESIDE_SIBLING` when the operation's unit already has a
   * child not yet closed (SQL nests a second `SAVEPOINT`; N10), or when
   * another call of the generation is `"active"` (the spec's `beside`).
   * Refusal precedence: `dispatch`'s in full (`SavepointOpen` needs
   * `CanSend`), then `UNIT_BESIDE_SIBLING`.
   *
   * The child, and every operation `rollbackUnit` later yields for its unit,
   * carries `operation`'s call, charge, whole override stack and
   * capabilities: the session tables as its call inherited them at
   * `startCall`, then its own. A session table installed after the call
   * started does not reach it.
   */
  openUnit: <B extends TransactionBackend>(
    operation: KernelOperation<B>,
    name?: string,
  ) => Promise<KernelOperation<B>>;
  /**
   * [Release] (N10) `open` → `RELEASE`; `pending` / `aborted` →
   * `RELEASE_WITH_PENDING` (the unit's state, never its in-flight count
   * `pending`; an open unit with invocations in flight closes and stays in
   * `units` until they settle); `failed` → closes with no statement and stays
   * `failed` (the spec's `Release` after `RollbackToFailed`); released /
   * rolled back / closed `failed` → `UNIT_CLOSED`. Under a `failed` ancestor
   * a unit refuses `UNIT_CLOSED` by path currency, before its own state is
   * read; the failed chain closes from its top: `releaseUnit` on a `failed`
   * unit closes it and every descendant not yet closed, all `failed`, with no
   * statement.
   *
   * `releaseUnit` and `rollbackUnit` follow the spec's enabling: `Release`,
   * `RollbackTo` and `RollbackToFailed` need only `Open`, an active call and
   * the call's own unit, so neither refuses `ENGINE_ENDED` or
   * `GENERATION_DOOMED`. Their precedence: `GENERATION_ENDED` → `CALL_ENDED`
   * → path currency (`UNIT_CLOSED` / `UNIT_EPOCH_ADVANCED`) → their own
   * unit-state codes. When `gen !== "live"`, `releaseUnit` closes the unit
   * with no `RELEASE` (the engine has already discarded or aborted it, and
   * the spec's `Release` cannot fail).
   */
  releaseUnit: (child: KernelOperation) => Promise<void>;
  /**
   * [RollbackTo / RollbackToFailed] (§15 ruling 9 with N1/N3). `"ok"`: U
   * stays `open`, held by the same call, at `epoch + 1`, and the result
   * carries U's operation at that epoch, the only one usable for the single
   * retry; `child` (the pre-rollback operation) is stale and refuses
   * `UNIT_EPOCH_ADVANCED` from every entry; every descendant of U (released
   * ones included) is `rolledBack` and closed. A unit already recovered
   * refuses `UNIT_RECOVERED` with no statement, and so does a unit whose own
   * `ROLLBACK TO` failed (`failed`: that was its one recovery; the spec's
   * `RollbackTo` is not enabled from `"rolledback"`). On `"ok"` the call's effect
   * mark becomes `min(mark, mark when U opened)` (what the rollback undid is
   * no longer an effect of the call; a restore never raises it). `"failed"`:
   * U and its descendants not yet closed are `failed` (as `endCall` with a
   * held unit), closed descendants are unchanged (U decides first on their
   * paths), the mark is unchanged, and `recoveryFailureDooms` decides the
   * generation. Refusals as
   * `releaseUnit`'s. It issues `ROLLBACK TO` whatever `gen` is, and the
   * reply alone decides `"ok"` or `"failed"`.
   */
  rollbackUnit: <B extends TransactionBackend>(
    child: KernelOperation<B>,
  ) => Promise<
    | Readonly<{ result: "ok"; operation: KernelOperation<B> }>
    | Readonly<{ result: "failed" }>
  >;
  /**
   * The operation's call's effect mark now (N6): effect-bearing base
   * invocations that settled, lowered only by `rollbackUnit`'s `"ok"`.
   */
  effectMark: (operation: KernelOperation) => EffectMark;
  /**
   * [StepFailedAfterEffect] (N6) The kernel owner of a step's failure
   * boundary: marks unchanged since `since` → nothing; else `pending` on the
   * innermost unit opened before `since`; else doom. `"unknown"` is the
   * fused-command reply lost. Enabled from `pending` / `aborted` units,
   * where `dispatch` is refused. Refuses first, in N11 order,
   * `GENERATION_ENDED` → `ENGINE_ENDED` → `CALL_ENDED` → `GENERATION_DOOMED`
   * (a `"refusing"` call: its admission code), before any mark is read: the
   * spec's `StepFailedAfterEffect` needs a live, undoomed generation. A
   * refusal means the failure is already decided; the caller rethrows its
   * own error.
   */
  failStep: (
    operation: KernelOperation,
    since: EffectMark | "unknown",
  ) => FailStepOutcome;
  /**
   * [CallEnd] At most once per call; a second `endCall` or a dispatch after
   * it refuses `CALL_ENDED`. Refuses `CALL_RESULT_CONTRADICTED`, leaving the
   * call registered, for a `"refusing"` call reporting anything but
   * `("refused", "no")`, or an active call reporting `"refused"` while the
   * generation is live and not doomed (N7). A call that still holds an
   * open / pending / aborted unit ends anyway: the generation is doomed and
   * that unit and its descendants become `failed`, with no statement
   * (refusing would deadlock the drain).
   */
  endCall: (
    operation: KernelOperation,
    result: CallResult,
    net: NetEffect,
  ) => void;
  /**
   * [CallEnd] `endCall` with the result derived from how the call settled, by
   * the rule `runQuery` applies: a `"refusing"` call → `"refused"`; `"returned"`
   * → `"ok"`; `"threw"` while the generation is doomed or not live →
   * `"refused"`; any other `"threw"` → `"failure"`. `runQuery` calls it.
   */
  endCallSettled: (
    operation: KernelOperation,
    settled: "returned" | "threw",
    net: NetEffect,
  ) => void;
  /**
   * The query bracket (§15 ruling 10). Starts a `"read"` call on `session`,
   * runs `run`, and ends the call exactly once with the result it derives,
   * net always `"no"` (a read call dispatches no effect key): a `"refusing"`
   * call → `"refused"` (`run` is not called; the admission refusal is
   * thrown); returned → `"ok"`; threw while the generation is doomed or not
   * live → `"refused"`; threw anything else, a `KernelRefusal` included
   * (`MEMBER_ABSENT` on a live generation) → `"failure"`, so it never
   * reports a result N7 contradicts. Rethrows the original error. Each
   * stream page is one bracket; no operation outlives its page.
   */
  runQuery: <B extends TransactionBackend, T>(
    session: KernelSession<B>,
    charge: ChargeSink,
    run: (operation: KernelOperation<B>) => Promise<T>,
  ) => Promise<T>;
  /**
   * [Settle] Records how the callback settled, at once: the spec's `Settle`
   * has no drain guard, so `settle` never waits for calls or base
   * invocations. Later `startCall`s refuse `SETTLING`.
   */
  settle: (session: KernelSession, how: "returned" | "threw") => Promise<void>;
  /**
   * [Commit] Waits while `drainBeforeSettle` is `true` (the spec's
   * `Settled`), then applies its own guards. Outcome from COMMIT's reply.
   * `commit` after `settle(session, "threw")` is owner misuse, not a
   * refusal: the owner knows its callback threw and calls `reject`. It throws
   * `CompilerInvariantError` after the drain and the `GENERATION_ENDED`
   * check, before every other guard, with no statement and `outcome` still
   * `"open"`. A doomed or dead generation is refused (`GENERATION_DOOMED` /
   * `ENGINE_ENDED`) with no statement and `outcome` still `"open"`. The owner
   * cannot know about an orphan's doom in advance, so it catches the refusal
   * and then calls `reject`, which issues `ROLLBACK`.
   */
  commit: (session: KernelSession) => Promise<void>;
  /** [Reject] Waits as `commit` does, then applies its own guards. */
  reject: (session: KernelSession) => Promise<void>;
  /** [EngineEnded / LockOrderLost] */
  engineEnded: (session: KernelSession, how: "ended" | "aborted") => void;
  /**
   * [Acquire] Called only after the fence statement resolved, with what that
   * statement reported (`readGraphWriteFenceAcquisition` of its row, or of
   * the fused fence's row). Binds generation, epoch path and acquisition.
   */
  mintEvidence: (
    operation: KernelOperation,
    graphId: string,
    kind: EvidenceKind,
    acquisition: GraphWriteFenceAcquisition,
  ) => Evidence;
  /**
   * [Present] Liveness of `evidence` for `operation`. Accepts only if: same
   * generation and it is live; same graph; walking `evidence.path` root
   * first, every unit is neither `rolledBack` nor `failed` (else
   * `EVIDENCE_UNIT_ROLLED_BACK`) and is still at its recorded epoch (else
   * `EVIDENCE_EPOCH_ADVANCED`), the first failing pair deciding the code and
   * `unit`; and the minting unit, followed up through units released into
   * their parents, reaches an open unit that is ancestor-or-self of the
   * presenting operation's unit (else `EVIDENCE_NOT_ON_PATH`).
   */
  checkEvidence: (
    operation: KernelOperation,
    evidence: Evidence,
    graphId: string,
  ) => EvidenceRefusal | undefined;
  /**
   * `checkEvidence`, then `question` answered by its one owner in
   * `command-contract.ts` over `evidence.acquisition`:
   * `answersFenceQuestion(acquisition, question)`, the selection between
   * `observesPostFenceCommits` and `observesEveryEarlierFenceHolder` that
   * the port-level `presentFenceEvidence` there also calls. Every consumer of
   * a fence acquisition calls this; none reads `acquisition.isolation` or
   * `fenceRow`, or selects between the two owners, itself.
   */
  presentFenceEvidence: (
    operation: KernelOperation,
    evidence: Evidence,
    graphId: string,
    question: FenceQuestion,
  ) => FenceDecision;
  /** Read-only state for predicates and KT; never for production branching. */
  view: (session: KernelSession) => GenerationView;
}>;
