/**
 * The single transaction statement gate for Store sessions.
 *
 * Every statement a Store session sends on a transaction — entity writes,
 * sidecar writes, reads, locks, savepoints, raw SQL, authoritative commands,
 * atomic mutation programs, and any custom/decorated member — passes through
 * this gate. It is the sole owner of:
 *
 * 1. **Pre-statement admission (G2 / G3):** refusing every non-cleanup
 *    statement before SQL is sent once the transaction is doomed, ended or
 *    aborted by the engine, or inside an aborted/pending savepoint frame;
 *    probing liveness (`SELECT 1`) when an earlier read/control error left
 *    engine state ambiguous; refusing even savepoint cleanup once the engine
 *    ended the transaction itself (SQLite `RAISE(ROLLBACK)`).
 * 2. **Statement classification (fail-closed):** compile-time total partition
 *    over `GraphBackend | AdapterBackend | SchemaWriteTransactionBackend` into
 *    `identity`, `sub-object`, `read`, `control`, `commands`, `raw`, and
 *    `effect`. Every unknown/custom member and every unmarked raw statement
 *    fails closed as `effect`.
 * 3. **Effect & failure transitions (G1 / G2 / G3):** recording whether the
 *    active savepoint frame or root call has produced an unrolled-back effect,
 *    recognising proven no-change refusals ONLY on undecorated bundled
 *    backends, detecting SQLite engine-ended transactions and PostgreSQL
 *    SQLSTATE aborts, and dooming / aborting the frame or transaction on
 *    effect-bearing failures.
 *
 * Performance: undecorated bundled transaction backends use a prototype cached
 * once per key-shape (`Object.create(proto)` + two internal fields, zero
 * per-transaction closure allocation). Custom, decorated, or Proxy-wrapped
 * backends use a total `Proxy` that intercepts every member, including custom
 * additions, and never assumes a refusal is no-change.
 */
import {
  CompilerInvariantError,
  DatabaseOperationError,
  TransactionClosedError,
  TransactionDoomedError,
  TypeGraphError,
} from "../errors";
import { sql, type SqlFragment } from "../query/sql-fragment";
import {
  asCompiledControlRowsSql,
  asCompiledControlStatementSql,
  hasControlIntent,
  hasReadIntent,
  hasWriteIntent,
} from "../query/sql-intent";
import {
  activeSavepointFrame,
  clearNativeTransactionNeedsProbe,
  doomNativeTransaction,
  markNativeTransactionEngineAborted,
  markNativeTransactionEngineEnded,
  markNativeTransactionNeedsProbe,
  type NativeTransactionState,
  popSavepointFrame,
  pushSavepointFrame,
  type SavepointFrame,
} from "../store/native-transaction-state";
import { createDataKeyedBag } from "../utils/object";
import { requireDefined } from "../utils/presence";
import { carriesEngineSqlState } from "../utils/sql-errors";
import {
  type BundledExecuteStatementFunction,
  isBundledFrozenStrategyObject,
  isFastBundledCommandPort,
  isTrustedBundledCommandPort,
  isTrustedBundledMember,
  markFastBundledCommandPort,
  recordBundledMemberFunction,
  recordTrustedBundledCommandPort,
  resolveBundledBaseForSession,
  resolveBundledExecuteStatementForOwner,
} from "./bundled-member-trust";
import {
  AtomicEdgeBatchCardinalityRefusalError,
  AtomicEdgeBatchEndpointRefusalError,
  AtomicEdgeConvergenceTombstoneRefusalError,
  AtomicEdgeDeleteIdentityRefusalError,
  type AtomicMutationProgramRegistration,
  AtomicNodeDeleteRestrictedRefusalError,
  isBundledAtomicMutationPrograms,
  registerAtomicMutationPrograms,
  registerBundledAtomicMutationPrograms,
  replaceRegisteredAtomicMutationPrograms,
  resolveAtomicMutationPrograms,
} from "./capabilities/atomic-mutation-program";
import {
  type AtomicSqlBatchExecutor,
  isBundledAtomicSqlProgram,
  registerAtomicSqlProgram,
  registerBundledAtomicSqlProgram,
  replaceRegisteredAtomicSqlProgram,
  resolveRegisteredAtomicSqlBatchExecutor,
} from "./capabilities/atomic-sql-program";
import { carryGraphCommandPortSessionMetadata } from "./command-contract";
import {
  backendDerivationChain,
  backendKeys,
  carryBackendEvidenceForGate,
} from "./derive-backend";
import {
  getAttachedLazyBackendGateState,
  getLazyBackendShapeToken,
  isLazyBackendMutated,
  isUnmutatedBundledLazyBackend,
  lazyBackendDispatchBinder,
  type LazyBackendGateHandler,
  readRawLazyMember,
  registerLazyBackendDispatchBinder,
  tryAttachBundledLazyGate,
} from "./lazy-backend";
import { GRAPH_BACKEND_MEMBER_CLASSES } from "./member-classes";
import {
  isBundledTransactionBackend,
  isProvenZeroRowRejectionError,
  isSavepointRecoveredError,
} from "./native-transaction-handle";
import {
  registerAdmittedNodeInsertMember,
  takeNodeInsertStatementRefusal,
} from "./node-insert-refusal";
import {
  isBundledNodeSetUpdateMember,
  markBundledNodeSetUpdateMember,
} from "./node-set-update-bindings";
import {
  executeOwnedSavepointCleanup,
  isSavepointlessSession,
  resolveDriverSavepointScope,
  resolveSavepointGuard,
  runSessionSavepoint,
  SavepointRecoveryFailure,
} from "./session-savepoint";
import {
  beginSyncFulfilledCapture,
  clearSyncFulfilledCapture,
  endSyncFulfilledCapture,
  RESOLVED_VOID_PROMISE,
} from "./sync-promise";
import { admission, FAST, isAdmissionRefusal } from "./transaction-decision";
import {
  type AdapterBackend,
  type GraphBackend,
  type GraphCommandPort,
  type InsertNodeParams,
  type SchemaWriteTransactionBackend,
  type TransactionBackend,
} from "./types";

/** Minimal interface implemented by a root `Operation` to track its own effect state. */
export interface OperationEffectOwner {
  hasEffect: boolean;
  unprovedEffectFailure: Readonly<{ cause: unknown }> | undefined;
}

/** The call owner carried by an operation-bound gate handle. */
export function boundGateOwner(
  handle: object,
): OperationEffectOwner | undefined {
  return (handle as Partial<GatedCarrier>)[GATE_OWNER_OP];
}

const GATE_RAW: unique symbol = Symbol("typegraph.gateRaw");
const GATE_STATE: unique symbol = Symbol("typegraph.gateState");
const GATE_OWNER_OP: unique symbol = Symbol("typegraph.gateOwnerOp");
const GATE_CACHES: unique symbol = Symbol("typegraph.gateCaches");
/** The liveness probe's statement where no synchronous engine reading exists. */
const LIVENESS_PROBE_QUERY = asCompiledControlRowsSql(sql`SELECT 1`);

function markUntrustedMemberPath(native: NativeTransactionState): void {
  native.untrustedRan = true;
}

function markUntrustedCommandPath(native: NativeTransactionState): void {
  native.untrustedRan = true;
}

function markUntrustedAtomicPath(native: NativeTransactionState): void {
  native.untrustedRan = true;
}

/** One lookup seam for the native registry's bundled transaction evidence. */
function hasBundledTransactionEvidence(raw: object): boolean {
  return isBundledTransactionBackend(raw);
}

/**
 * The plain fields an execution adapter carries so it admits its own physical
 * dispatches: the native transaction the gate bound, whether the binding has
 * closed, and the driver's engine-open reading. A transaction binding writes
 * them on the transaction backend's own lazy state
 * (`registerLazyBackendDispatchBinder`), so admission adds no object.
 */
export interface DispatchSlot {
  dispatchNative: NativeTransactionState | undefined;
  dispatchClosed: boolean;
  dispatchEngineOpen: (() => boolean) | undefined;
  /** The one compiled statement `compile` resolved a cleanup grant for. */
  dispatchGrantedQuery: object | undefined;
  dispatchGrantedCleanup: "rollback" | "release" | undefined;
  /**
   * The execution adapter admitting through this slot, set when the
   * transaction backend is built: the liveness probe's capability, so the
   * probe is a dispatch of the transaction, never a member call.
   */
  dispatchExecutor: DispatchExecutor | undefined;
}

/** What the liveness probe dispatches through: an adapter admitting on a slot. */
export type DispatchExecutor = Readonly<{
  execute: (query: SqlFragment) => Promise<readonly unknown[]>;
}> & { dispatch: DispatchSlot | undefined };

/**
 * Registers a bundled transaction backend's own lazy state as the dispatch
 * slot its execution adapters admit through, unbound until the gate binds it,
 * with `executor`, the adapter that admits through it, as the transaction's
 * liveness-probe capability.
 */
export function requireTransactionDispatchSlot(
  backend: object,
  executor: DispatchExecutor,
): DispatchSlot {
  const slot = registerLazyBackendDispatchBinder(backend);
  if (slot === undefined) {
    throw new CompilerInvariantError(
      "A bundled transaction backend has no lazy state to admit its dispatches through.",
    );
  }
  slot.dispatchExecutor = executor;
  return slot;
}

/**
 * Binds the dispatch slot of `backend`, a bundled transaction backend that
 * runs its own statements with no Store gate wrapping it (a trusted import's
 * owned transaction), to `native`, the state of the transaction it runs on,
 * and returns that slot: every execution adapter admitting through it then
 * admits each physical statement (D1) and records a driver failure in its
 * own turn (D3), exactly as the gate's binding does
 * ({@link wrapTransactionWithGate}). The slot closes with the transaction's
 * binding, so an adapter bound to it sends nothing afterwards.
 */
export function bindUngatedTransactionDispatchSlot(
  backend: object,
  native: NativeTransactionState,
): DispatchSlot {
  const slot = lazyBackendDispatchBinder(backend);
  if (slot === undefined) {
    throw new CompilerInvariantError(
      "A bundled transaction backend has no dispatch slot to bind its statements to.",
    );
  }
  slot.dispatchNative = native;
  return slot;
}

/** Whether `slot` needs admission: bound to a native transaction or closed. */
export function isDispatchSlotActive(slot: DispatchSlot): boolean {
  return slot.dispatchNative !== undefined || slot.dispatchClosed;
}

/** Admits one physical statement on `slot`'s binding. */
export function admitSlotDispatch(
  slot: DispatchSlot,
  kind: DispatchKind,
  cleanup?: "rollback" | "release",
): void {
  const native = slot.dispatchNative;
  if (native === undefined) {
    if (slot.dispatchClosed) throw new TransactionClosedError();
    return;
  }
  admitDispatch(
    native,
    kind,
    slot.dispatchClosed,
    slot.dispatchEngineOpen,
    cleanup,
  );
}

/**
 * THE admission of a native atomic batch (R1-SPEC D1′): a batch the driver
 * applies all-or-nothing in a transaction of its own (a D1 or libSQL
 * `batch`, an HTTP driver's `transaction` batch) is one indivisible effect-bearing
 * dispatch, admitted once on `slot` immediately before submission. Returns
 * the kind to record the batch's rejection with ({@link rejectSlotDispatch})
 * in the turn its promise rejects (D3), or `undefined` when no transaction
 * binding is active.
 */
export function admitNativeBatchDispatch(
  slot: DispatchSlot | undefined,
): DispatchKind | undefined {
  if (slot === undefined || !isDispatchSlotActive(slot)) return undefined;
  admitSlotDispatch(slot, "effect");
  return "effect";
}

/**
 * Admits one compiled statement on an adapter's bound slot and returns its
 * dispatch kind, or `undefined` when no transaction binding is active.
 */
export function admitCompiledDispatch(
  slot: DispatchSlot | undefined,
  compiled: Readonly<{ sql: string }>,
): DispatchKind | undefined {
  if (slot === undefined || !isDispatchSlotActive(slot)) return undefined;
  const kind = classifyDispatchSql(compiled.sql);
  admitSlotDispatch(
    slot,
    kind,
    kind === "control" ? takeSlotCleanupGrant(slot, compiled) : undefined,
  );
  return kind;
}

/**
 * Admits one uncompiled statement whose leading SQL text is `sqlText`, with
 * the cleanup grant `query` itself carries, on an adapter's bound slot.
 */
export function admitQueryDispatch(
  slot: DispatchSlot | undefined,
  query: object,
  sqlText: string,
): DispatchKind | undefined {
  if (slot === undefined || !isDispatchSlotActive(slot)) return undefined;
  const kind = classifyDispatchSql(sqlText);
  admitSlotDispatch(
    slot,
    kind,
    kind === "control" ?
      resolveSlotCleanupGrant(slot, query, sqlText)
    : undefined,
  );
  return kind;
}

/** Remembers the cleanup grant `query` carries for its compiled form. */
export function noteCompiledCleanupGrant(
  slot: DispatchSlot | undefined,
  query: object,
  compiled: Readonly<{ sql: string }>,
): void {
  if (slot?.dispatchNative === undefined) return;
  resolveSlotCleanupGrant(slot, query, compiled.sql, compiled);
}

/** Records a driver rejection of a statement `slot` admitted. */
export function rejectSlotDispatch(
  slot: DispatchSlot,
  kind: DispatchKind,
  error: unknown,
): void {
  const native = slot.dispatchNative;
  if (native === undefined) return;
  admitDispatch(
    native,
    kind,
    slot.dispatchClosed,
    slot.dispatchEngineOpen,
    undefined,
    { status: "rejected", error },
  );
}

/**
 * The cleanup grant `query` carries on `slot`'s binding, read only for control
 * SQL. `compiled`, when given, is remembered as the one statement the grant
 * applies to when it later dispatches by its compiled form.
 */
export function resolveSlotCleanupGrant(
  slot: DispatchSlot,
  query: object,
  sqlText: string,
  compiled?: object,
): "rollback" | "release" | undefined {
  const native = slot.dispatchNative;
  if (native === undefined || classifyDispatchSql(sqlText) !== "control") {
    return undefined;
  }
  const grant = dispatchCleanupKind(query, native);
  const cleanup =
    grant === "rollback" || grant === "release" ? grant : undefined;
  if (compiled !== undefined && cleanup !== undefined) {
    slot.dispatchGrantedQuery = compiled;
    slot.dispatchGrantedCleanup = cleanup;
  }
  return cleanup;
}

/** Takes the cleanup grant `compile` remembered for `compiled`, if any. */
export function takeSlotCleanupGrant(
  slot: DispatchSlot,
  compiled: object,
): "rollback" | "release" | undefined {
  if (slot.dispatchGrantedQuery !== compiled) return undefined;
  const cleanup = slot.dispatchGrantedCleanup;
  slot.dispatchGrantedQuery = undefined;
  slot.dispatchGrantedCleanup = undefined;
  return cleanup;
}

export type DispatchKind = "read" | "control" | "effect";
type DispatchOutcome =
  | Readonly<{ status: "rejected"; error: unknown }>
  | Readonly<{
      status: "probe-live";
      /** The uncertainty the probe was started for. */
      pending: NativeTransactionState["engine"]["failure"];
    }>
  | Readonly<{ status: "probe-rejected"; error: unknown }>;

const CHAR_SPACE = 32;
const CHAR_LOWER_OFFSET = 32;
const CHAR_UPPER_A = 65;
const CHAR_UPPER_Z = 90;
const CHAR_LOWER_A = 97;
const CHAR_LOWER_Z = 122;

/** The upper-cased letter at `index`, or 0 past the leading word. */
function upperLetterAt(sqlText: string, index: number): number {
  const code = sqlText.codePointAt(index) ?? 0;
  if (code >= CHAR_UPPER_A && code <= CHAR_UPPER_Z) return code;
  if (code >= CHAR_LOWER_A && code <= CHAR_LOWER_Z) {
    return code - CHAR_LOWER_OFFSET;
  }
  return 0;
}

/** Whether the leading word starting at `start` is exactly `word`. */
function leadingWordIs(sqlText: string, start: number, word: string): boolean {
  for (let offset = 0; offset < word.length; offset += 1) {
    if (upperLetterAt(sqlText, start + offset) !== word.codePointAt(offset)) {
      return false;
    }
  }
  return upperLetterAt(sqlText, start + word.length) === 0;
}

/**
 * Classifies the SQL text before a physical dispatch by its leading keyword:
 * a scan of one word that allocates nothing.
 */
export function classifyDispatchSql(sqlText: string): DispatchKind {
  let start = 0;
  while ((sqlText.codePointAt(start) ?? CHAR_LOWER_A) <= CHAR_SPACE) start += 1;
  if (leadingWordIs(sqlText, start, "SELECT")) return "read";
  if (
    leadingWordIs(sqlText, start, "BEGIN") ||
    leadingWordIs(sqlText, start, "COMMIT") ||
    leadingWordIs(sqlText, start, "ROLLBACK") ||
    leadingWordIs(sqlText, start, "SAVEPOINT") ||
    leadingWordIs(sqlText, start, "RELEASE")
  ) {
    return "control";
  }
  return "effect";
}

/** A typed refusal can wrap the driver error whose savepoint was restored. */
function hasRecoveredSavepointCause(error: unknown): boolean {
  const seen = new Set<object>();
  let current = error;
  while (typeof current === "object" && current !== null) {
    if (seen.has(current)) return false;
    seen.add(current);
    if (isSavepointRecoveredError(current)) return true;
    current = "cause" in current ? current.cause : undefined;
  }
  return false;
}

/**
 * Admits one physical statement (R1-SPEC D1) and records its rejection in the
 * driver's turn (D3). Admission is {@link admission}'s verdict; then, once an
 * untrusted path has run on the transaction (D2′), the driver's synchronous
 * engine-open reading must confirm the transaction before ANY ordinary
 * dispatch, savepoint opening included: only an untrusted path can end a
 * SQLite transaction silently, and a statement sent after that runs in
 * autocommit (or `SAVEPOINT` opens a new transaction). The owning unit's
 * `ROLLBACK TO` / `RELEASE` are exempt only from the doom and abort checks:
 * an ended engine refuses them too, so no restore proof can be minted.
 */
export function admitDispatch(
  native: NativeTransactionState,
  kind: DispatchKind,
  isClosed: boolean,
  isEngineOpen: (() => boolean) | undefined,
  cleanup?: "rollback" | "release" | "open-guarded",
  outcome?: DispatchOutcome,
): void {
  if (outcome !== undefined) {
    // D3, THE termination classifier: the only writer of `engine.status` for
    // a driver-reported failure, run in the turn the driver reports it.
    if (outcome.status === "probe-live") {
      clearNativeTransactionNeedsProbe(native, outcome.pending);
      return;
    }
    const { error } = outcome;
    if (outcome.status === "probe-rejected") {
      if (isEngineOpen?.() === false) {
        markNativeTransactionEngineEnded(native, error);
      } else {
        markNativeTransactionEngineAborted(native, error);
      }
      return;
    }
    if (isEngineOpen?.() === false) {
      markNativeTransactionEngineEnded(native, error);
    } else if (
      carriesEngineSqlState(error) &&
      !hasRecoveredSavepointCause(error)
    ) {
      const frame = activeSavepointFrame(native);
      if (frame === undefined) {
        const engineSavepoint = native.engineSavepointRecoveries.at(-1);
        if (engineSavepoint === undefined) {
          markNativeTransactionEngineAborted(native, error);
        } else {
          engineSavepoint.failure ??= { cause: error };
        }
      } else {
        frame.status = "aborted";
        frame.failure ??= { cause: error };
      }
    } else if (
      kind !== "effect" &&
      (!(error instanceof TypeGraphError) ||
        error instanceof DatabaseOperationError)
    ) {
      markNativeTransactionNeedsProbe(native, error);
    }
    return;
  }
  if (isClosed) throw new TransactionClosedError();
  const decision = admission(native, cleanup);
  if (isAdmissionRefusal(decision)) throw decision;
  if (native.untrustedRan && isEngineOpen?.() === false) {
    const failure = new Error("The SQLite engine ended this transaction.");
    markNativeTransactionEngineEnded(native, failure);
    throw new TransactionDoomedError({ cause: failure });
  }
}

interface GatedCarrierCaches {
  commands?: GraphCommandPort | undefined;
  subObjects?: Map<PropertyKey, object> | undefined;
  bound?: Record<string, CachedBoundMember> | undefined;
}

/** Maps gated command/sub-object ports back to their raw underlying port for per-operation binding. */
const GATED_PORT_RAW = new WeakMap<object, object>();

/** Tracks owned savepoint cleanup SQL objects granted by `runRecordedTransactionSavepoint`. */
const OWNED_SAVEPOINT_CLEANUP = new WeakMap<
  object,
  Readonly<{
    kind: "open-guarded" | "rollback" | "release";
    native: NativeTransactionState;
  }>
>();

/** Grants one savepoint cleanup statement (`ROLLBACK TO`, `RELEASE`, or guarded inner `SAVEPOINT`) on `native`. */
export function markGateSavepointCleanup(
  query: object,
  kind: "open-guarded" | "rollback" | "release",
  native: NativeTransactionState,
): void {
  OWNED_SAVEPOINT_CLEANUP.set(query, { kind, native });
}

/** Clears a savepoint cleanup grant after dispatch settles. */
export function clearGateSavepointCleanup(query: object): void {
  OWNED_SAVEPOINT_CLEANUP.delete(query);
}

/** The cleanup grant the dispatcher may honor for this exact statement. */
export function dispatchCleanupKind(
  query: object,
  native: NativeTransactionState,
): "rollback" | "release" | "open-guarded" | undefined {
  const grant = OWNED_SAVEPOINT_CLEANUP.get(query);
  return grant?.native === native ? grant.kind : undefined;
}

// ---------------------------------------------------------------------------
// Compile-time total statement classification
// ---------------------------------------------------------------------------

type GateMemberClass =
  | "identity"
  | "sub-object"
  | "read"
  | "control"
  | "effect"
  | "raw"
  | "commands";

type ExtraBackendMember = Exclude<
  keyof AdapterBackend<unknown> | keyof SchemaWriteTransactionBackend,
  keyof GraphBackend
>;

const CLASS_DEFAULT = {
  identity: "identity",
  read: "read",
  entityWrite: "effect",
  sidecarWrite: "effect",
  bulkWrite: "effect",
  maintenance: "effect",
  schema: "effect",
  provisioning: "effect",
  rawSql: "raw",
  lifecycle: "effect",
} as const satisfies Record<
  keyof typeof GRAPH_BACKEND_MEMBER_CLASSES,
  GateMemberClass
>;

const EXTRA_MEMBER_CLASS = {
  schemaProvisioning: "identity",
  tableExists: "read",
  adoptTransaction: "identity",
  transactionWithNative: "effect",
  adoptSchemaWriteTransaction: "effect",
  executeSchemaDdl: "effect",
  deleteSchemaVectorSlotContribution: "effect",
} as const satisfies Record<ExtraBackendMember, GateMemberClass>;

const MEMBER_REFINEMENTS = {
  commands: "commands",
  lockNodes: "control",
  lockSchemaVersionForWrite: "control",
  lockSchemaVersionAndGraphWrite: "control",
  assertBaseSchemaCurrent: "read",
  assertRuntimeContributionsInitialized: "read",
  assertVectorSlotInitialized: "read",
  assertVectorSlotsInitialized: "read",
  catalog: "sub-object",
  lineage: "sub-object",
  recordedTime: "sub-object",
  fulltextStrategy: "sub-object",
  vectorStrategy: "sub-object",
  fenceSql: "sub-object",
  identityTableDdl: "identity",
  recordedTableDdl: "identity",
  compileSql: "identity",
  close: "identity",
} as const satisfies Partial<Record<keyof GraphBackend, GateMemberClass>>;

const GATE_MEMBER_CLASS_MAP: ReadonlyMap<PropertyKey, GateMemberClass> =
  new Map([
    ...Object.entries(CLASS_DEFAULT).flatMap(([className, memberClass]) =>
      GRAPH_BACKEND_MEMBER_CLASSES[
        className as keyof typeof GRAPH_BACKEND_MEMBER_CLASSES
      ].map((member) => [member, memberClass] as const),
    ),
    ...Object.entries(MEMBER_REFINEMENTS),
    ...Object.entries(EXTRA_MEMBER_CLASS),
  ]);

function classifyMember(property: PropertyKey): GateMemberClass {
  // Unknown/custom properties fail closed as effect-bearing (if callable).
  return GATE_MEMBER_CLASS_MAP.get(property) ?? "effect";
}

export type StatementKind = "read" | "control" | "effect";

export function classifyRawCall(
  member: PropertyKey,
  firstArgument: unknown,
): StatementKind {
  if (hasControlIntent(firstArgument)) return "control";
  if (member === "execute") {
    if (hasWriteIntent(firstArgument)) return "effect";
    if (hasReadIntent(firstArgument)) return "read";
    return "effect";
  }
  if (member === "executeStatement") {
    return "effect";
  }
  if (member === "executeRaw") {
    return "effect";
  }
  // `executeTemporaryStatement` manages connection-local scratch tables for
  // iterative algorithms (not graph tables). On PostgreSQL any SQL error still
  // aborts via `carriesEngineSqlState`; on SQLite a temp-table cleanup hook
  // failure must not block dropping the remaining scratch table in `finally`.
  return "control";
}

// ---------------------------------------------------------------------------
// Gate state & statement lifecycle
// ---------------------------------------------------------------------------

/** Module-level unit-ownership callbacks registered once by `operation-scope.ts`. */
type GateUnitCallbacks = Readonly<{
  openUnit: (
    session: object,
    ownerOp: OperationEffectOwner | undefined,
  ) => void;
  closeUnit: (session: object) => void;
}>;

let gateUnitCallbacks: GateUnitCallbacks | undefined;

/** Registers `operation-scope.ts`'s unit-ownership hooks once at module init. */
export function registerGateUnitCallbacks(callbacks: GateUnitCallbacks): void {
  gateUnitCallbacks = callbacks;
}

interface GateState {
  readonly raw: TransactionBackend;
  readonly native: NativeTransactionState;
  /**
   * The session's own bundled savepoint base, captured once at gate
   * construction strictly from the unforgeable `deriveBackend` chain.
   * `undefined` when `raw` has no bundled base in its derivation chain (for
   * example, a user `new Proxy(...)` wrapper).
   */
  readonly bundledSavepointOwner: object | undefined;
  session: object | undefined;
  callerSession: boolean;
  probePromise: Promise<void> | undefined;
  rawAtomicSqlBatch: AtomicSqlBatchExecutor | undefined;
  rawAtomicSqlBatchBundled: boolean;
  rawAtomicMutationPrograms: AtomicMutationProgramRegistration | undefined;
  rawAtomicMutationProgramsBundled: boolean;
}

type CachedBoundMember = Readonly<{
  source: unknown;
  wrapped: unknown;
}>;

interface GatedCarrier {
  [GATE_RAW]: TransactionBackend;
  [GATE_STATE]: GateState;
  [GATE_OWNER_OP]: OperationEffectOwner | undefined;
  [GATE_CACHES]?: GatedCarrierCaches | undefined;
}

function resolveOwnerOperation(
  carrier: GatedCarrier,
  native: NativeTransactionState,
): OperationEffectOwner | undefined {
  if (carrier[GATE_OWNER_OP] !== undefined) return carrier[GATE_OWNER_OP];
  return resolveOnlyActiveOwner(native);
}

function resolveOnlyActiveOwner(
  native: NativeTransactionState,
): OperationEffectOwner | undefined {
  if (native.calls.inFlight > 1) return undefined;
  const active = native.calls.activeRoot;
  if (active !== undefined && "hasEffect" in active) {
    return active as OperationEffectOwner;
  }
  return undefined;
}

function isBundledAtomicProgramRefusal(error: unknown): boolean {
  return (
    error instanceof AtomicEdgeBatchEndpointRefusalError ||
    error instanceof AtomicEdgeBatchCardinalityRefusalError ||
    error instanceof AtomicEdgeConvergenceTombstoneRefusalError ||
    error instanceof AtomicEdgeDeleteIdentityRefusalError ||
    error instanceof AtomicNodeDeleteRestrictedRefusalError
  );
}

const SINGLE_ROW_INSERT_MEMBERS: ReadonlySet<PropertyKey> = new Set([
  "insertNode",
  "insertNodeNoReturn",
  "insertNodeIfAbsent",
  "insertNodeIfAbsentWithSchemaFence",
  "insertNodeWithSchemaFence",
  "insertEdge",
  "insertEdgeNoReturn",
]);

const NO_CHANGE_RESOLUTION_MEMBERS: ReadonlySet<PropertyKey> = new Set([
  "insertNodeIfAbsent",
  "insertNodeIfAbsentWithSchemaFence",
  "insertNodeWithSchemaFence",
  "claimEdgeCardinality",
  "claimEdgeCardinalityGuarded",
  "claimEdgeCardinalityBatch",
  "commands.execute",
  "compareAndSetNode",
  "updateNodeSet",
  "hardDeleteEdge",
  "hardDeleteEdgesBatch",
  "atomicMutationProgram.createNodes",
  "atomicMutationProgram.replaceNodes",
  "atomicMutationProgram.mutateNodes",
  "atomicMutationProgram.mutateEdges",
]);

type InsertRejectionContext = Readonly<{
  member: object;
  firstArgument: unknown;
}>;

type StatementOutcome =
  | Readonly<{ status: "resolved"; value: unknown }>
  | Readonly<{
      status: "rejected";
      error: unknown;
      insertContext?: InsertRejectionContext | undefined;
    }>;

export type StatementEffectInput = Readonly<{
  trustedBundled: boolean;
  member: PropertyKey;
  kind: StatementKind;
  outcome: StatementOutcome;
}>;

function isProvenBundledNoChangeResolution(
  member: PropertyKey,
  result: unknown,
): boolean {
  switch (member) {
    case "insertNodeIfAbsent":
    case "insertNodeIfAbsentWithSchemaFence":
    case "insertNodeWithSchemaFence": {
      return result === undefined;
    }
    case "compareAndSetNode":
    case "updateNodeSet": {
      return (
        typeof result === "object" &&
        result !== null &&
        (result as Readonly<{ affectedCount?: unknown }>).affectedCount === 0
      );
    }
    case "commands.execute": {
      if (typeof result !== "object" || result === null) return false;
      const outcome = (result as Readonly<{ outcome?: unknown }>).outcome;
      return (
        outcome === "unsupported" ||
        outcome === "rejected" ||
        outcome === "found"
      );
    }
    case "claimEdgeCardinality":
    case "claimEdgeCardinalityGuarded": {
      return (
        typeof result === "object" &&
        result !== null &&
        (result as Readonly<{ status?: unknown }>).status === "refused"
      );
    }
    case "claimEdgeCardinalityBatch": {
      return (
        Array.isArray(result) &&
        result.every(
          (entry) =>
            typeof entry === "object" &&
            entry !== null &&
            (entry as Readonly<{ status?: unknown }>).status === "refused",
        )
      );
    }
    case "hardDeleteEdge": {
      return result === false;
    }
    case "hardDeleteEdgesBatch": {
      return Array.isArray(result) && result.length === 0;
    }
    case "atomicMutationProgram.createNodes":
    case "atomicMutationProgram.replaceNodes": {
      return result === 0 || (Array.isArray(result) && result.length === 0);
    }
    case "atomicMutationProgram.mutateNodes":
    case "atomicMutationProgram.mutateEdges": {
      return (
        typeof result === "object" &&
        result !== null &&
        (result as Readonly<{ supported?: unknown }>).supported === false
      );
    }
    default: {
      return false;
    }
  }
}

const NODE_INSERT_RECEIPT_MEMBERS: ReadonlySet<PropertyKey> = new Set([
  "insertNode",
  "insertNodeNoReturn",
  "insertNodeWithSchemaFence",
  "insertNodesBatch",
  "insertNodesBatchReturning",
]);

function hasErrorCodeAndDetails(
  error: unknown,
  code: "DATABASE_OPERATION_ERROR" | "UNIQUENESS_VIOLATION",
): boolean {
  if (typeof error !== "object" || error === null) return false;
  const value = error as Readonly<{ code?: unknown; details?: unknown }>;
  if (
    value.code !== code ||
    typeof value.details !== "object" ||
    value.details === null
  )
    return false;
  const details = value.details as Readonly<{
    operation?: unknown;
    entity?: unknown;
    constraintName?: unknown;
    kind?: unknown;
    existingId?: unknown;
    newId?: unknown;
    fields?: unknown;
  }>;
  if (code === "DATABASE_OPERATION_ERROR") {
    return (
      typeof details.operation === "string" &&
      typeof details.entity === "string"
    );
  }
  return (
    typeof details.constraintName === "string" &&
    typeof details.kind === "string" &&
    typeof details.existingId === "string" &&
    typeof details.newId === "string" &&
    Array.isArray(details.fields) &&
    details.fields.every((field: unknown) => typeof field === "string")
  );
}

function databaseOperationDetails(
  error: unknown,
): Readonly<{ operation?: unknown; reason?: unknown }> | undefined {
  return hasErrorCodeAndDetails(error, "DATABASE_OPERATION_ERROR") ?
      (
        error as Readonly<{
          details: Readonly<{ operation?: unknown; reason?: unknown }>;
        }>
      ).details
    : undefined;
}

function isUpdateNoRowError(member: PropertyKey, error: unknown): boolean {
  const details = databaseOperationDetails(error);
  return (
    (member === "updateNode" || member === "updateEdge") &&
    isProvenZeroRowRejectionError(error) &&
    details?.operation === "update" &&
    details.reason === "no_row_returned"
  );
}

function isProvenBundledNoChangeRefusal(
  member: PropertyKey,
  error: unknown,
  insertContext: InsertRejectionContext | undefined,
): boolean {
  if (isUpdateNoRowError(member, error)) {
    return true;
  }
  if (
    (member === "insertUnique" || member === "commands.execute") &&
    isProvenZeroRowRejectionError(error) &&
    hasErrorCodeAndDetails(error, "UNIQUENESS_VIOLATION")
  ) {
    return true;
  }
  if (
    insertContext !== undefined &&
    NODE_INSERT_RECEIPT_MEMBERS.has(member) &&
    databaseOperationDetails(error)?.operation === "insert" &&
    databaseOperationDetails(error)?.reason === "duplicate_key"
  ) {
    const submitted =
      member === "insertNodesBatch" || member === "insertNodesBatchReturning" ?
        Array.isArray(insertContext.firstArgument) ?
          (insertContext.firstArgument as readonly InsertNodeParams[])
        : undefined
      : insertContext.firstArgument === undefined ? undefined
      : ([
          insertContext.firstArgument as InsertNodeParams,
        ] as readonly InsertNodeParams[]);
    if (
      submitted !== undefined &&
      takeNodeInsertStatementRefusal(error, submitted, insertContext.member) ===
        "whole-submission"
    ) {
      return true;
    }
  }
  if (
    SINGLE_ROW_INSERT_MEMBERS.has(member) &&
    !NODE_INSERT_RECEIPT_MEMBERS.has(member) &&
    databaseOperationDetails(error)?.operation === "insert" &&
    databaseOperationDetails(error)?.reason === "duplicate_key"
  ) {
    return true;
  }
  return false;
}

/**
 * Single owner of whether a statement or member outcome counts as an effect.
 *
 * - Read and control statements never count as effects.
 * - On non-bundled (custom or decorated) backends, every effect-bearing
 *   resolution or rejection fails closed as an effect: a refusal or "no-change"
 *   reply from a custom or decorated member is never trusted as proven no-change.
 * - On undecorated bundled backends, only proven no-change resolutions and
 *   proven no-change refusals return `false`.
 */
export function doesStatementOutcomeCountAsEffect(
  input: StatementEffectInput,
): boolean {
  if (input.kind !== "effect") return false;
  if (!input.trustedBundled) return true;
  if (input.outcome.status === "resolved") {
    return !isProvenBundledNoChangeResolution(
      input.member,
      input.outcome.value,
    );
  }
  return !isProvenBundledNoChangeRefusal(
    input.member,
    input.outcome.error,
    input.outcome.insertContext,
  );
}

export function settleMember(
  state: GateState | NativeTransactionState,
  member: PropertyKey,
  kind: StatementKind,
  ownerOp: OperationEffectOwner | undefined,
  memberTrustedBundled: boolean,
  outcome:
    | Readonly<{ status: "resolved"; value: unknown }>
    | Readonly<{ status: "unrecoverable"; error: unknown }>
    | Readonly<{ status: "recovery-failure"; error: unknown }>
    | Readonly<{
        status: "frame-effect";
        frame: SavepointFrame;
        hasEffect: boolean;
      }>
    | Readonly<{
        status: "rejected";
        error: unknown;
        isAtomicProgram: boolean;
        insertContext?: InsertRejectionContext | undefined;
      }>,
): void {
  const native = "native" in state ? state.native : state;
  if (outcome.status === "frame-effect") {
    outcome.frame.hasEffect = outcome.hasEffect;
    return;
  }
  if (outcome.status === "resolved") {
    if (
      !doesStatementOutcomeCountAsEffect({
        trustedBundled: memberTrustedBundled,
        member,
        kind,
        outcome,
      })
    )
      return;
    const frame = activeSavepointFrame(native);
    if (frame !== undefined) frame.hasEffect = true;
    else if (ownerOp !== undefined) ownerOp.hasEffect = true;
    return;
  }
  if (outcome.status === "unrecoverable") {
    doomNativeTransaction(native, outcome.error);
    return;
  }
  if (outcome.status === "recovery-failure") {
    const recovery = native.engineSavepointRecoveries.at(-1);
    if (recovery === undefined) doomNativeTransaction(native, outcome.error);
    else recovery.failure ??= { cause: outcome.error };
    return;
  }
  // The rejected outcome: effect attribution only. Termination was decided
  // by the physical dispatch that failed (D3), the one classifier; a member
  // rejection never re-classifies it. An untrusted rejection is effect-bearing
  // and never proven no-change, so without (R) it cannot be continued past.
  {
    const { error } = outcome;
    if (native.engine.status === "ended") return;
    if (
      outcome.isAtomicProgram &&
      memberTrustedBundled &&
      (isBundledAtomicProgramRefusal(error) || isSavepointRecoveredError(error))
    )
      return;
    if (carriesEngineSqlState(error) && !hasRecoveredSavepointCause(error)) {
      if (
        kind === "effect" &&
        native.savepointFrames.length === 0 &&
        native.engineSavepointRecoveries.length === 0
      )
        doomNativeTransaction(native, error);
      return;
    }
    if (
      !doesStatementOutcomeCountAsEffect({
        trustedBundled: memberTrustedBundled,
        member,
        kind,
        outcome: {
          status: "rejected",
          error,
          insertContext: outcome.insertContext,
        },
      })
    )
      return;
    const frame = activeSavepointFrame(native);
    if (frame !== undefined) {
      if (frame.status === "open") frame.status = "pending";
      frame.hasEffect = true;
      frame.failure ??= { cause: error };
      return;
    }
    if (ownerOp !== undefined) {
      ownerOp.hasEffect = true;
      ownerOp.unprovedEffectFailure ??= { cause: error };
      return;
    }
    const engineSavepoint = native.engineSavepointRecoveries.at(-1);
    if (engineSavepoint !== undefined) {
      engineSavepoint.failure ??= { cause: error };
      return;
    }
    doomNativeTransaction(native, error);
  }
}

function recordResolvedOutcome(
  state: GateState,
  member: PropertyKey,
  kind: StatementKind,
  resolved: unknown,
  ownerOp: OperationEffectOwner | undefined,
  memberTrustedBundled: boolean,
): void {
  settleMember(state, member, kind, ownerOp, memberTrustedBundled, {
    status: "resolved",
    value: resolved,
  });
}

type GateSavepointCleanup = Readonly<{
  kind: "open-guarded" | "rollback" | "release";
}>;

function admitMember(
  state: GateState,
  cleanup: GateSavepointCleanup | undefined,
): "ok" | "needs-probe" {
  const decision = admission(state.native, cleanup?.kind);
  if (isAdmissionRefusal(decision)) throw decision;
  return decision === "needs-probe" ? "needs-probe" : "ok";
}

/**
 * The transaction's liveness-probe capability: the dispatch slot of the
 * session's bundled base, bound to this very native transaction and still
 * admitting through its executor. `undefined` on a backend with no bundled
 * base (a fully custom one), where the probe fails closed.
 */
function probeBinding(state: GateState): DispatchSlot | undefined {
  const owner = state.bundledSavepointOwner;
  if (owner === undefined) return undefined;
  const slot = lazyBackendDispatchBinder(owner);
  if (
    slot?.dispatchNative !== state.native ||
    slot.dispatchExecutor?.dispatch !== slot
  ) {
    return undefined;
  }
  return slot;
}

/**
 * Starts, or joins, the liveness probe for the uncertainty pending now (F6 L4).
 *
 * The probe is a control dispatch of the transaction's own capability
 * ({@link probeBinding}), admitted with `admission(native, "probe")`: it
 * refuses once the transaction ended, aborted or was doomed, and it never
 * runs through a member, so it cannot join itself and never sends SQL
 * through caller code. On SQLite the driver's synchronous engine-open
 * reading is the probe; elsewhere `SELECT 1`. A backend without the
 * capability fails closed: the probe is a failed one, and the next call is
 * refused with the original cause.
 *
 * A successful probe clears only the uncertainty it was started for, and
 * only while that uncertainty is still current (the `probe-live` outcome):
 * it never overwrites an ended, aborted or doomed state, and a probe started
 * before a newer uncertainty cannot clear it. A probe establishes liveness
 * only: it never clears an effect failure, which continuation still needs
 * (N) or (R) for.
 */
function startOrJoinLivenessProbe(state: GateState): Promise<void> {
  if (state.probePromise !== undefined) {
    return state.probePromise;
  }
  const { native } = state;
  const pending = native.engine.failure;
  const originalCause = pending?.cause;
  const probe = Promise.resolve().then(async () => {
    const binding = probeBinding(state);
    const isEngineOpen = binding?.dispatchEngineOpen;
    try {
      const decision = admission(native, "probe");
      if (isAdmissionRefusal(decision)) throw decision;
      if (binding === undefined) {
        throw new Error(
          "This transaction has no liveness-probe capability to establish that it is still live.",
        );
      }
      if (binding.dispatchClosed) throw new TransactionClosedError();
      if (isEngineOpen === undefined) {
        await requireDefined(binding.dispatchExecutor).execute(
          LIVENESS_PROBE_QUERY,
        );
      } else if (!isEngineOpen()) {
        throw new Error("The SQLite engine ended this transaction.");
      }
      admitDispatch(native, "control", false, undefined, undefined, {
        status: "probe-live",
        pending,
      });
    } catch (probeError) {
      if (
        probeError instanceof TransactionDoomedError ||
        probeError instanceof TransactionClosedError
      ) {
        throw probeError;
      }
      const cause = originalCause ?? probeError;
      admitDispatch(native, "control", false, isEngineOpen, undefined, {
        status: "probe-rejected",
        error: cause,
      });
      throw new TransactionDoomedError({ cause });
    } finally {
      if (state.probePromise === probe) {
        state.probePromise = undefined;
      }
    }
  });
  state.probePromise = probe;
  return probe;
}

function handleStatementRejection(
  state: GateState,
  member: PropertyKey,
  kind: StatementKind,
  isAtomicProgram: boolean,
  error: unknown,
  memberTrustedBundled: boolean,
  ownerOp?: OperationEffectOwner,
  insertContext?: InsertRejectionContext,
): never {
  settleMember(state, member, kind, ownerOp, memberTrustedBundled, {
    status: "rejected",
    error,
    isAtomicProgram,
    insertContext,
  });
  throw error;
}

function executeGatedMethod(
  carrier: GatedCarrier,
  member: PropertyKey,
  kind: StatementKind,
  fn: (...fnArguments: readonly unknown[]) => unknown,
  target: object,
  args: readonly unknown[],
  cleanup: GateSavepointCleanup | undefined,
  memberTrustedBundled: boolean,
): unknown {
  const state = carrier[GATE_STATE];
  /* @testGateCall state, member, args[0], "bundled-prototype" */
  const native = state.native;
  if (!memberTrustedBundled) markUntrustedMemberPath(native);
  if (admission(native, cleanup?.kind) === FAST) {
    // Fast path: the one admission decision found nothing to attribute,
    // clean up or probe.
    if (kind !== "effect") {
      try {
        const result: unknown = Reflect.apply(fn, target, args);
        if (result instanceof Promise) {
          return result.then(undefined, (error: unknown) =>
            handleStatementRejection(
              state,
              member,
              kind,
              false,
              error,
              memberTrustedBundled,
            ),
          );
        }
        return result;
      } catch (syncError) {
        handleStatementRejection(
          state,
          member,
          kind,
          false,
          syncError,
          memberTrustedBundled,
        );
      }
    }
    const ownerOp = resolveOwnerOperation(carrier, native);
    const insertContext =
      NODE_INSERT_RECEIPT_MEMBERS.has(member) ?
        { member: fn, firstArgument: args[0] }
      : undefined;
    try {
      const result: unknown = Reflect.apply(fn, target, args);
      if (result instanceof Promise) {
        return result.then(
          (resolved: unknown) => {
            recordResolvedOutcome(
              state,
              member,
              "effect",
              resolved,
              ownerOp,
              memberTrustedBundled,
            );
            return resolved;
          },
          (error: unknown) =>
            handleStatementRejection(
              state,
              member,
              "effect",
              false,
              error,
              memberTrustedBundled,
              ownerOp,
              insertContext,
            ),
        );
      }
      recordResolvedOutcome(
        state,
        member,
        "effect",
        result,
        ownerOp,
        memberTrustedBundled,
      );
      return result;
    } catch (syncError) {
      handleStatementRejection(
        state,
        member,
        "effect",
        false,
        syncError,
        memberTrustedBundled,
        ownerOp,
        insertContext,
      );
    }
  }

  return executeGatedCall(
    carrier,
    member,
    kind,
    () => Reflect.apply(fn, target, args),
    cleanup,
    false,
    memberTrustedBundled,
    NODE_INSERT_RECEIPT_MEMBERS.has(member) ?
      { member: fn, firstArgument: args[0] }
    : undefined,
  );
}

function executeGatedCall(
  carrier: GatedCarrier,
  member: PropertyKey,
  kind: StatementKind,
  invoke: () => unknown,
  cleanup: GateSavepointCleanup | undefined,
  isAtomicProgram: boolean,
  memberTrustedBundled: boolean,
  insertContext?: InsertRejectionContext,
  syncOnly = false,
): unknown {
  const state = carrier[GATE_STATE];
  if (!memberTrustedBundled) {
    if (isAtomicProgram) markUntrustedAtomicPath(state.native);
    else if (member === "commands.execute")
      markUntrustedCommandPath(state.native);
    else markUntrustedMemberPath(state.native);
  }
  let preCheck: "ok" | "needs-probe";
  try {
    preCheck = admitMember(state, cleanup);
  } catch (error) {
    const wrappedError =
      error instanceof Error ? error : new Error(String(error));
    if (syncOnly) {
      throw wrappedError;
    }
    return Promise.reject(wrappedError);
  }

  const ownerOp = resolveOwnerOperation(carrier, state.native);

  const runAfterProbe = (): unknown => {
    let result: unknown;
    try {
      result = invoke();
    } catch (syncError) {
      handleStatementRejection(
        state,
        member,
        kind,
        isAtomicProgram,
        syncError,
        memberTrustedBundled,
        ownerOp,
        insertContext,
      );
    }
    if (result === RESOLVED_VOID_PROMISE) {
      recordResolvedOutcome(
        state,
        member,
        kind,
        undefined,
        ownerOp,
        memberTrustedBundled,
      );
      return RESOLVED_VOID_PROMISE;
    }
    if (
      typeof result === "object" &&
      result !== null &&
      "then" in result &&
      typeof (result as PromiseLike<unknown>).then === "function"
    ) {
      return (result as Promise<unknown>).then(
        (resolved) => {
          recordResolvedOutcome(
            state,
            member,
            kind,
            resolved,
            ownerOp,
            memberTrustedBundled,
          );
          return resolved;
        },
        (error: unknown) =>
          handleStatementRejection(
            state,
            member,
            kind,
            isAtomicProgram,
            error,
            memberTrustedBundled,
            ownerOp,
            insertContext,
          ),
      );
    }
    recordResolvedOutcome(
      state,
      member,
      kind,
      result,
      ownerOp,
      memberTrustedBundled,
    );
    return result;
  };

  if (preCheck === "needs-probe") {
    if (syncOnly) {
      throw new TransactionDoomedError({
        cause: state.native.engine.failure?.cause,
      });
    }
    return startOrJoinLivenessProbe(state).then(() => {
      const postCheck = admitMember(state, cleanup);
      if (postCheck === "needs-probe") {
        return startOrJoinLivenessProbe(state).then(() => runAfterProbe());
      }
      return runAfterProbe();
    });
  }
  return runAfterProbe();
}

// ---------------------------------------------------------------------------
// Sub-object, command port, and atomic program gating
// ---------------------------------------------------------------------------

function isRefusedOrUnsupportedCommandResult(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  const outcome = (value as { outcome?: unknown }).outcome;
  return outcome === "unsupported" || outcome === "rejected";
}

async function executeSavepointGuardedCustomCommand(
  carrier: GatedCarrier,
  rawPort: GraphCommandPort,
  executeFunction: GraphCommandPort["execute"],
  bundledOwner: object,
  bundledExecuteStatement: BundledExecuteStatementFunction,
  command: Parameters<GraphCommandPort["execute"]>[0],
  context: Parameters<GraphCommandPort["execute"]>[1],
  ordinal: number,
): ReturnType<GraphCommandPort["execute"]> {
  const state = carrier[GATE_STATE];
  /* @testGateCall state, "commands.execute", command, "savepoint-guarded-command" */
  const session = state.session;
  const unitCallbacks = gateUnitCallbacks;
  if (
    session === undefined ||
    unitCallbacks === undefined ||
    isSavepointlessSession(bundledOwner)
  ) {
    return (await executeGatedCall(
      carrier,
      "commands.execute",
      "effect",
      () => Reflect.apply(executeFunction, rawPort, [command, context]),
      undefined,
      false,
      false,
    )) as Awaited<ReturnType<GraphCommandPort["execute"]>>;
  }
  const ownerOp = resolveOwnerOperation(carrier, state.native);
  // Admit through the Store's single savepoint-unit owner so concurrent
  // sibling calls cannot overlap or land inside this savepoint.
  unitCallbacks.openUnit(session, ownerOp);
  const savepointName = `typegraph_cmd_probe_${String(ordinal)}`;
  const submitBundledControl = (
    query: ReturnType<typeof asCompiledControlStatementSql>,
    cleanup: Readonly<{ kind: "rollback" | "release" }> | undefined,
  ): Promise<unknown> =>
    executeGatedCall(
      carrier,
      "executeStatement",
      "control",
      () => Reflect.apply(bundledExecuteStatement, bundledOwner, [query]),
      cleanup,
      false,
      true,
    ) as Promise<unknown>;

  let frame: SavepointFrame | undefined;
  try {
    const result = await runSessionSavepoint<
      Awaited<ReturnType<GraphCommandPort["execute"]>>
    >(
      {
        executeControl: async (statement) => {
          const query = asCompiledControlStatementSql(sql.raw(statement));
          await submitBundledControl(query, undefined);
          frame = pushSavepointFrame(state.native);
        },
        executeCleanup: async (statement) => {
          const query = asCompiledControlStatementSql(sql.raw(statement));
          const cleanupKind =
            statement.startsWith("ROLLBACK") ? "rollback" : "release";
          markGateSavepointCleanup(query, cleanupKind, state.native);
          try {
            await executeOwnedSavepointCleanup(
              query,
              bundledOwner,
              state.native,
              (ownedQuery) =>
                submitBundledControl(ownedQuery, { kind: cleanupKind }),
            );
          } finally {
            clearGateSavepointCleanup(query);
          }
        },
        enterDriverScope: resolveDriverSavepointScope(bundledOwner),
        guardSavepoint: resolveSavepointGuard(bundledOwner),
      },
      savepointName,
      async () => {
        const commandResult = (await Reflect.apply(executeFunction, rawPort, [
          command,
          context,
        ])) as Awaited<ReturnType<GraphCommandPort["execute"]>>;
        if (isRefusedOrUnsupportedCommandResult(commandResult)) {
          return {
            action: "rollback",
            value: commandResult,
            cause: new Error("Custom command port declined."),
          };
        }
        return { action: "release", value: commandResult };
      },
      () => {
        if (frame !== undefined) {
          popSavepointFrame(state.native, frame);
          frame = undefined;
        }
      },
    );
    if (frame !== undefined) {
      popSavepointFrame(state.native, frame);
      frame = undefined;
      recordResolvedOutcome(
        state,
        "commands.execute",
        "effect",
        result,
        ownerOp,
        false,
      );
    }
    return result;
  } catch (error) {
    if (frame !== undefined) {
      popSavepointFrame(state.native, frame);
      frame = undefined;
    }
    if (error instanceof SavepointRecoveryFailure) {
      settleMember(state, "commands.execute", "effect", ownerOp, false, {
        status: "unrecoverable",
        error,
      });
    }
    throw error;
  } finally {
    unitCallbacks.closeUnit(session);
  }
}

function createFastBundledCommandPort(
  state: GateState,
  rawPort: GraphCommandPort,
  ownerOp?: OperationEffectOwner,
): GraphCommandPort {
  const bundledExecute = rawPort.execute;
  const native = state.native;
  let slowCarrier: GatedCarrier | undefined;

  const gatedExecute: GraphCommandPort["execute"] = (command, context) => {
    /* @testGateCall state, "commands.execute", command, "fast-command-port" */
    if (admission(native, undefined) === FAST) {
      const targetOwner = ownerOp ?? resolveOnlyActiveOwner(native);
      try {
        beginSyncFulfilledCapture();
        const result = bundledExecute(command, context);
        endSyncFulfilledCapture(result);
        return result.then(
          (resolved) => {
            recordResolvedOutcome(
              state,
              "commands.execute",
              "effect",
              resolved,
              targetOwner,
              true,
            );
            return resolved;
          },
          (error: unknown) =>
            handleStatementRejection(
              state,
              "commands.execute",
              "effect",
              false,
              error,
              true,
              targetOwner,
            ),
        );
      } catch (syncError) {
        clearSyncFulfilledCapture();
        handleStatementRejection(
          state,
          "commands.execute",
          "effect",
          false,
          syncError,
          true,
          targetOwner,
        );
      }
    }
    const carrier = (slowCarrier ??= {
      [GATE_RAW]: state.raw,
      [GATE_STATE]: state,
      [GATE_OWNER_OP]: ownerOp,
    });
    return executeGatedCall(
      carrier,
      "commands.execute",
      "effect",
      () => bundledExecute(command, context),
      undefined,
      false,
      true,
    ) as ReturnType<GraphCommandPort["execute"]>;
  };

  const gatedPort = markFastBundledCommandPort({
    session: rawPort.session,
    execute: gatedExecute,
  }) as GraphCommandPort;
  carryGraphCommandPortSessionMetadata(rawPort, gatedPort);
  return gatedPort;
}

function createGatedCommandPort(
  carrier: GatedCarrier,
  rawPort: GraphCommandPort,
): GraphCommandPort {
  const state = carrier[GATE_STATE];
  // Capture `execute` once when the gated port is built, then classify and
  // invoke that captured function on every call rather than re-reading the
  // property per command.
  const capturedExecute: unknown = Reflect.get(rawPort, "execute", rawPort);
  const executeFunction =
    typeof capturedExecute === "function" ?
      (capturedExecute as GraphCommandPort["execute"])
    : undefined;
  // The gate and Store use the same exact-port trust decision.
  const trustedPort = isTrustedBundledCommandPort(rawPort);
  const trustedCall = trustedPort && executeFunction !== undefined;
  // This proves only the captured bundled function's no-change result; it never
  // grants port trust or skips the savepoint guard. It is sound because bundled
  // executeCommand reads neither `this` nor any member of the supplying port.
  // Revisit this proof if executeCommand ever starts using either.
  const bundledResultProof =
    executeFunction !== undefined &&
    isTrustedBundledMember("commands.execute", executeFunction);
  let probeCounter = 0;
  const gatedExecute: GraphCommandPort["execute"] = (command, context) => {
    /* @testGateCall state, "commands.execute", command, "gated-command-port" */
    if (!trustedCall) markUntrustedCommandPath(state.native);
    if (executeFunction === undefined) {
      return executeGatedCall(
        carrier,
        "commands.execute",
        "effect",
        () => {
          throw new TypeError("commands.execute is not a function");
        },
        undefined,
        false,
        false,
      ) as ReturnType<GraphCommandPort["execute"]>;
    }
    if (
      !trustedCall &&
      state.callerSession &&
      state.session !== undefined &&
      gateUnitCallbacks !== undefined
    ) {
      const bundledOwner = state.bundledSavepointOwner;
      const bundledExecuteStatement =
        bundledOwner === undefined ? undefined : (
          resolveBundledExecuteStatementForOwner(bundledOwner)
        );
      if (
        bundledOwner !== undefined &&
        bundledExecuteStatement !== undefined &&
        typeof Reflect.get(state.raw, "executeStatement", state.raw) ===
          "function" &&
        !isSavepointlessSession(state.raw) &&
        !isSavepointlessSession(bundledOwner)
      ) {
        probeCounter += 1;
        return executeSavepointGuardedCustomCommand(
          carrier,
          rawPort,
          executeFunction,
          bundledOwner,
          bundledExecuteStatement,
          command,
          context,
          probeCounter,
        );
      }
    }
    const pending = executeGatedCall(
      carrier,
      "commands.execute",
      "effect",
      () => Reflect.apply(executeFunction, rawPort, [command, context]),
      undefined,
      false,
      bundledResultProof,
    ) as ReturnType<GraphCommandPort["execute"]>;
    if (trustedCall || bundledResultProof || !state.callerSession)
      return pending;
    return pending.then((result) => {
      // An untrusted command port ran without a session savepoint guard and
      // reported `rejected`. Because it may have left arbitrary side writes
      // that cannot be rolled back by a savepoint, doom the transaction rather
      // than letting a portable fallback succeed and commit those side writes.
      const resolved: unknown = result;
      if (
        typeof resolved === "object" &&
        resolved !== null &&
        (resolved as Readonly<{ outcome?: unknown }>).outcome === "rejected"
      ) {
        const cause = new Error(
          "Untrusted command port rejected without savepoint recovery.",
        );
        settleMember(
          state,
          "commands.execute",
          "effect",
          resolveOwnerOperation(carrier, state.native),
          false,
          { status: "unrecoverable", error: cause },
        );
        throw new TransactionDoomedError({ cause });
      }
      return result;
    });
  };

  if (trustedPort) {
    recordBundledMemberFunction("commands.execute", gatedExecute);
  }

  const shell = Object.create(
    Reflect.getPrototypeOf(rawPort),
  ) as GraphCommandPort;
  const gatedPort = new Proxy(shell, {
    get(_target, property) {
      if (typeof property === "symbol") return;
      if (property === "execute") return gatedExecute;
      return Reflect.get(rawPort, property, rawPort) as unknown;
    },
    set() {
      return false;
    },
    defineProperty() {
      return false;
    },
    deleteProperty() {
      return false;
    },
    setPrototypeOf() {
      return false;
    },
    has(_target, property) {
      if (typeof property === "symbol") return false;
      return Reflect.has(rawPort, property);
    },
    ownKeys() {
      return Reflect.ownKeys(rawPort).filter(
        (property) => typeof property !== "symbol",
      );
    },
    getOwnPropertyDescriptor(_target, property) {
      if (typeof property === "symbol") return;
      const descriptor = Reflect.getOwnPropertyDescriptor(rawPort, property);
      if (descriptor === undefined) return;
      if (property === "execute" && "value" in descriptor) {
        return { ...descriptor, value: gatedExecute, configurable: true };
      }
      return { ...descriptor, configurable: true };
    },
  });
  carryGraphCommandPortSessionMetadata(rawPort, gatedPort);
  GATED_PORT_RAW.set(gatedPort, rawPort);
  if (trustedPort) recordTrustedBundledCommandPort(gatedPort);
  return gatedPort;
}

const BUNDLED_READ_SUB_OBJECT_MEMBERS: ReadonlySet<string> = new Set([
  "catalog.tableExists",
  "catalog.tablesExist",
  "catalog.indexStates",
  "catalog.columnTypes",
  "lineage.revision",
  "lineage.changesSince",
  "recordedTime.source",
  "recordedTime.revisionNow",
]);

export function classifySubObjectMember(
  trustedBundled: boolean,
  memberName: string,
  property: PropertyKey,
): StatementKind {
  if (!trustedBundled || typeof property !== "string") {
    return "effect";
  }
  return BUNDLED_READ_SUB_OBJECT_MEMBERS.has(`${memberName}.${property}`) ?
      "read"
    : "effect";
}

const BUNDLED_SYNC_STRATEGY_SUB_OBJECTS: ReadonlySet<string> = new Set([
  "fulltextStrategy",
  "vectorStrategy",
  "fenceSql",
]);

function createGatedSubObject(
  carrier: GatedCarrier,
  subObject: object,
  memberName: string,
): object {
  const isSyncStrategy = BUNDLED_SYNC_STRATEGY_SUB_OBJECTS.has(memberName);
  if (isSyncStrategy && isBundledFrozenStrategyObject(subObject)) {
    return subObject;
  }
  const shell = Object.create(Reflect.getPrototypeOf(subObject)) as object;
  let methodCache: Map<PropertyKey, CachedBoundMember> | undefined;
  const wrapped = new Proxy(shell, {
    get(_target, property) {
      const value: unknown = Reflect.get(subObject, property, subObject);
      if (typeof value !== "function") return value;
      const hit = methodCache?.get(property);
      if (hit?.source === value) return hit.wrapped;
      const qualified = `${memberName}.${String(property)}`;
      const memberTrustedBundled = isTrustedBundledMember(qualified, value);
      if (memberTrustedBundled && isSyncStrategy) {
        methodCache ??= new Map();
        methodCache.set(property, { source: value, wrapped: value });
        return value;
      }
      const allowSyncReturn =
        isSyncStrategy || qualified === "recordedTime.source";
      const statementKind = classifySubObjectMember(
        memberTrustedBundled,
        memberName,
        property,
      );
      const gatedMethod = (...args: readonly unknown[]) => {
        /* @testGateCall carrier[GATE_STATE], qualified, args[0], "sub-object" */
        return executeGatedCall(
          carrier,
          qualified,
          statementKind,
          () => Reflect.apply(value, subObject, args),
          undefined,
          false,
          memberTrustedBundled,
          undefined,
          allowSyncReturn,
        );
      };
      methodCache ??= new Map();
      methodCache.set(property, { source: value, wrapped: gatedMethod });
      return gatedMethod;
    },
    set() {
      return false;
    },
    defineProperty() {
      return false;
    },
    deleteProperty() {
      return false;
    },
    setPrototypeOf() {
      return false;
    },
    has(_target, property) {
      return Reflect.has(subObject, property);
    },
    ownKeys() {
      return Reflect.ownKeys(subObject);
    },
    getOwnPropertyDescriptor(_target, property) {
      const descriptor = Reflect.getOwnPropertyDescriptor(subObject, property);
      if (descriptor === undefined) return;
      return { ...descriptor, configurable: true };
    },
  });
  GATED_PORT_RAW.set(wrapped, subObject);
  return wrapped;
}

type CachedAtomicProgram = Readonly<{
  key: keyof AtomicMutationProgramRegistration;
  qualified: string;
  properties: readonly Readonly<{
    key: PropertyKey;
    descriptor: PropertyDescriptor;
  }>[];
}>;

type CachedAtomicProfile = Readonly<{
  programs: readonly CachedAtomicProgram[];
}>;

function atomicProgramProperties(
  fn: (...args: readonly unknown[]) => unknown,
): CachedAtomicProgram["properties"] {
  const descriptors = Object.getOwnPropertyDescriptors(fn);
  return Reflect.ownKeys(descriptors).flatMap((property) => {
    if (
      property === "length" ||
      property === "name" ||
      property === "prototype"
    )
      return [];
    const descriptor = descriptors[property as keyof typeof descriptors];
    return descriptor === undefined ? [] : [{ key: property, descriptor }];
  });
}

// A lazy factory's shape token is shared by its sessions, unlike the session
// backend itself. The token is private to that factory and its eager key shape.
const ATOMIC_PROFILE_BY_BUNDLED_SHAPE = new WeakMap<
  object,
  CachedAtomicProfile
>();

function cachedAtomicProfile(
  carrier: GatedCarrier,
  raw: TransactionBackend,
  profile: AtomicMutationProgramRegistration | undefined,
  sqlBatchExecutor: AtomicSqlBatchExecutor | undefined,
  programsBundledOption: boolean | undefined,
  sqlBatchBundledOption: boolean | undefined,
): CachedAtomicProfile | undefined {
  // An operation-bound custom Proxy may hide this otherwise required symbol.
  const state = (carrier as Partial<GatedCarrier>)[GATE_STATE];
  const base = state?.bundledSavepointOwner;
  // A derived session can replace a program while retaining the factory base
  // in its provenance chain. Only the factory's exact session gets this cache.
  const shape = base === raw ? getLazyBackendShapeToken(base) : undefined;
  if (shape === undefined) return undefined;
  const programsBundled =
    programsBundledOption ?? isBundledAtomicMutationPrograms(raw);
  const sqlBatchBundled =
    sqlBatchBundledOption ?? isBundledAtomicSqlProgram(raw);
  if (!programsBundled || (sqlBatchExecutor !== undefined && !sqlBatchBundled))
    return undefined;
  const hit = ATOMIC_PROFILE_BY_BUNDLED_SHAPE.get(shape);
  if (hit !== undefined) return hit;
  const programs = Object.entries(profile ?? {}).flatMap(([key, value]) => {
    if (typeof value !== "function") return [];
    const properties = atomicProgramProperties(
      value as (...args: readonly unknown[]) => unknown,
    ).map((property) => ({
      ...property,
      descriptor:
        "value" in property.descriptor ?
          { ...property.descriptor, value: undefined }
        : property.descriptor,
    }));
    return [
      {
        key: key as keyof AtomicMutationProgramRegistration,
        qualified: `atomicMutationProgram.${key}`,
        properties,
      },
    ];
  });
  if (
    programs.some((program) =>
      program.properties.some((property) => !("value" in property.descriptor)),
    )
  ) {
    return undefined;
  }
  const result = { programs };
  ATOMIC_PROFILE_BY_BUNDLED_SHAPE.set(shape, result);
  return result;
}

function copyCachedProgramProperties(
  wrapped: (...args: readonly unknown[]) => unknown,
  fn: (...args: readonly unknown[]) => unknown,
  properties: CachedAtomicProgram["properties"],
): void {
  if (properties.length === 0) return;
  const descriptors: PropertyDescriptorMap = createDataKeyedBag();
  for (const property of properties) {
    // Metadata objects such as maxEntries are minted per session. Preserve
    // their current values and descriptor flags without enumerating the fn.
    const value: unknown = Reflect.get(fn, property.key);
    descriptors[property.key] =
      "value" in property.descriptor ?
        { ...property.descriptor, value }
      : property.descriptor;
  }
  Object.defineProperties(wrapped, descriptors);
}

function registerGatedAtomicPrograms(
  gated: TransactionBackend,
  carrier: GatedCarrier,
  raw: TransactionBackend,
  eligibilityTarget: TransactionBackend = raw,
  options?: Readonly<{
    inPlace?: boolean;
    rawSqlBatch?: AtomicSqlBatchExecutor | undefined;
    rawSqlBatchBundled?: boolean;
    rawMutationPrograms?: AtomicMutationProgramRegistration | undefined;
    rawMutationProgramsBundled?: boolean;
  }>,
): void {
  const inPlace = options?.inPlace === true;
  const sqlBatchExecutor =
    options?.rawSqlBatch ??
    (resolveRegisteredAtomicSqlBatchExecutor(eligibilityTarget) === undefined ?
      undefined
    : resolveRegisteredAtomicSqlBatchExecutor(raw));
  const profile =
    options?.rawMutationPrograms ??
    (resolveAtomicMutationPrograms(eligibilityTarget) === undefined ? undefined
    : resolveAtomicMutationPrograms(raw));
  const cached = cachedAtomicProfile(
    carrier,
    raw,
    profile,
    sqlBatchExecutor,
    options?.rawMutationProgramsBundled,
    options?.rawSqlBatchBundled,
  );
  if (sqlBatchExecutor !== undefined) {
    const sqlBatchTrusted =
      (options?.rawSqlBatchBundled ?? isBundledAtomicSqlProgram(raw)) ||
      isTrustedBundledMember(
        "atomicSqlProgram.executeAtomicBatch",
        sqlBatchExecutor,
      );
    const gatedBatchExecutor: AtomicSqlBatchExecutor = <TRow>(
      statements: Parameters<AtomicSqlBatchExecutor>[0],
    ): Promise<readonly (readonly TRow[])[]> => {
      /* @testGateCall carrier[GATE_STATE], "atomicSqlProgram.executeAtomicBatch", statements, "atomic-program" */
      return executeGatedCall(
        carrier,
        "atomicSqlProgram.executeAtomicBatch",
        "effect",
        () => sqlBatchExecutor<TRow>(statements),
        undefined,
        true,
        sqlBatchTrusted,
      ) as Promise<readonly (readonly TRow[])[]>;
    };
    if (inPlace) {
      replaceRegisteredAtomicSqlProgram(
        gated,
        { executeAtomicBatch: gatedBatchExecutor },
        sqlBatchTrusted,
      );
    } else if (sqlBatchTrusted) {
      registerBundledAtomicSqlProgram(gated, {
        executeAtomicBatch: gatedBatchExecutor,
      });
    } else {
      registerAtomicSqlProgram(gated, {
        executeAtomicBatch: gatedBatchExecutor,
      });
    }
  }

  if (profile !== undefined) {
    const programsBundled =
      options?.rawMutationProgramsBundled ??
      isBundledAtomicMutationPrograms(raw);
    const wrappedProfile = Object.create(Object.prototype) as Record<
      string,
      unknown
    >;
    let allTrusted = programsBundled;
    const entries =
      cached?.programs ??
      Object.entries(profile).map(([key]) => ({
        key: key as keyof AtomicMutationProgramRegistration,
        qualified: `atomicMutationProgram.${key}`,
        properties: [],
      }));
    for (const program of entries) {
      const { key } = program;
      const value = profile[key];
      if (typeof value === "function") {
        const fn = value as (...args: readonly unknown[]) => unknown;
        const qualified = program.qualified;
        const fnTrusted =
          programsBundled || isTrustedBundledMember(qualified, fn);
        if (!fnTrusted) allTrusted = false;
        const wrapped = (...args: readonly unknown[]) => {
          /* @testGateCall carrier[GATE_STATE], qualified, args[0], "atomic-program" */
          return executeGatedCall(
            carrier,
            qualified,
            "effect",
            () => Reflect.apply(fn, profile, args),
            undefined,
            true,
            fnTrusted,
          );
        };
        if (cached === undefined) {
          for (const property of atomicProgramProperties(fn)) {
            Object.defineProperty(wrapped, property.key, property.descriptor);
          }
        } else {
          copyCachedProgramProperties(wrapped, fn, program.properties);
        }
        wrappedProfile[key] = wrapped;
      } else {
        wrappedProfile[key] = value;
      }
    }
    const registration = wrappedProfile as AtomicMutationProgramRegistration;
    if (inPlace) {
      replaceRegisteredAtomicMutationPrograms(gated, registration, allTrusted);
    } else if (allTrusted) {
      registerBundledAtomicMutationPrograms(gated, registration);
    } else {
      registerAtomicMutationPrograms(gated, registration);
    }
  }
}

function resolveRawCleanup(
  member: PropertyKey,
  firstArgument: unknown,
  native: NativeTransactionState,
): GateSavepointCleanup | undefined {
  if (
    member !== "executeStatement" ||
    typeof firstArgument !== "object" ||
    firstArgument === null
  ) {
    return undefined;
  }
  const grant = OWNED_SAVEPOINT_CLEANUP.get(firstArgument);
  return grant?.native === native ? { kind: grant.kind } : undefined;
}

// ---------------------------------------------------------------------------
// Fast cached prototype for undecorated bundled transaction backends
// ---------------------------------------------------------------------------

const BUNDLED_GATE_PROTOTYPES_BY_TOKEN = new WeakMap<object, object>();
const BUNDLED_GATE_PROTOTYPES = new Map<string, object>();

function createCarrierCaches(): GatedCarrierCaches {
  return {
    commands: undefined,
    subObjects: undefined,
    bound: undefined,
  };
}

function getCarrierCaches(carrier: GatedCarrier): GatedCarrierCaches {
  let caches = carrier[GATE_CACHES];
  if (caches === undefined) {
    caches = createCarrierCaches();
    carrier[GATE_CACHES] = caches;
  }
  return caches;
}

function getBoundCache(
  carrier: GatedCarrier,
): Record<string, CachedBoundMember> {
  const caches = getCarrierCaches(carrier);
  let cache = caches.bound;
  if (cache === undefined) {
    cache = Object.create(null) as Record<string, CachedBoundMember>;
    caches.bound = cache;
  }
  return cache;
}

function bindBundledIdentityMember(
  carrier: GatedCarrier,
  key: string,
): unknown {
  const cache = getBoundCache(carrier);
  if (key in cache) return cache[key]?.wrapped;
  const target = carrier[GATE_RAW];
  const rawValue: unknown = Reflect.get(target, key, target);
  if (typeof rawValue !== "function") {
    cache[key] = { source: rawValue, wrapped: rawValue };
    return rawValue;
  }
  if (isTrustedBundledMember(key, rawValue)) {
    cache[key] = { source: rawValue, wrapped: rawValue };
    return rawValue;
  }
  const fn = rawValue as (...fnArguments: readonly unknown[]) => unknown;
  const wrapped = (...args: readonly unknown[]) =>
    executeGatedCall(
      carrier,
      key,
      "effect",
      () => Reflect.apply(fn, target, args),
      undefined,
      false,
      false,
      undefined,
      true,
    );
  cache[key] = { source: rawValue, wrapped };
  return wrapped;
}

function bindBundledRawMethod(carrier: GatedCarrier, key: string): unknown {
  const cache = getBoundCache(carrier);
  if (key in cache) return cache[key]?.wrapped;
  const target = carrier[GATE_RAW];
  const rawValue: unknown = Reflect.get(target, key, target);
  if (typeof rawValue !== "function") {
    cache[key] = { source: rawValue, wrapped: rawValue };
    return rawValue;
  }
  const fn = rawValue as (...fnArguments: readonly unknown[]) => unknown;
  const trusted = isTrustedBundledMember(key, fn);
  const native = carrier[GATE_STATE].native;
  const bound = (...args: readonly unknown[]) => {
    const statementKind: StatementKind =
      trusted ? classifyRawCall(key, args[0]) : "effect";
    const cleanup = resolveRawCleanup(key, args[0], native);
    return executeGatedMethod(
      carrier,
      key,
      statementKind,
      fn,
      target,
      args,
      cleanup,
      trusted,
    );
  };
  if (trusted) {
    recordBundledMemberFunction(key, bound);
  }
  cache[key] = { source: rawValue, wrapped: bound };
  return bound;
}

function bindBundledMemberMethod(
  carrier: GatedCarrier,
  key: string,
  statementKind: StatementKind,
): unknown {
  const cache = getBoundCache(carrier);
  if (key in cache) return cache[key]?.wrapped;
  const target = carrier[GATE_RAW];
  const rawValue: unknown = Reflect.get(target, key, target);
  if (typeof rawValue !== "function") {
    cache[key] = { source: rawValue, wrapped: rawValue };
    return rawValue;
  }
  const fn = rawValue as (...fnArguments: readonly unknown[]) => unknown;
  const trusted = isTrustedBundledMember(key, fn);
  const effectiveKind: StatementKind = trusted ? statementKind : "effect";
  const bound = (...args: readonly unknown[]) =>
    executeGatedMethod(
      carrier,
      key,
      effectiveKind,
      fn,
      target,
      args,
      undefined,
      trusted,
    );
  if (trusted) {
    recordBundledMemberFunction(key, bound);
    if (
      (key === "compareAndSetNode" || key === "updateNodeSet") &&
      isBundledNodeSetUpdateMember(fn)
    ) {
      markBundledNodeSetUpdateMember(bound);
    }
  }
  registerAdmittedNodeInsertMember(key, bound, fn);
  cache[key] = { source: rawValue, wrapped: bound };
  return bound;
}

function buildBundledGatePrototype(raw: TransactionBackend): object {
  const shapeToken = getLazyBackendShapeToken(raw);
  if (shapeToken !== undefined) {
    const cachedByToken = BUNDLED_GATE_PROTOTYPES_BY_TOKEN.get(shapeToken);
    if (cachedByToken !== undefined) return cachedByToken;
  }

  // Enumerate keys through `backendKeys` without reading any property value so
  // lazy transaction backend groups are never materialized up front.
  const keys = backendKeys(raw) as readonly PropertyKey[];
  let shapeKey: string | undefined;
  if (shapeToken === undefined) {
    const parts: string[] = [];
    for (const key of keys) {
      parts.push(typeof key === "symbol" ? String(key) : String(key));
    }
    shapeKey = parts.join("\u0000");
    const cachedByKey = BUNDLED_GATE_PROTOTYPES.get(shapeKey);
    if (cachedByKey !== undefined) return cachedByKey;
  }

  const proto = Object.create(Object.prototype) as Record<PropertyKey, unknown>;

  for (const key of keys) {
    if (typeof key === "symbol") {
      Object.defineProperty(proto, key, {
        enumerable: false,
        configurable: true,
        get(this: GatedCarrier) {
          return Reflect.get(this[GATE_RAW], key, this[GATE_RAW]) as unknown;
        },
      });
      continue;
    }
    const name = String(key);
    const memberClass = classifyMember(name);

    switch (memberClass) {
      case "identity": {
        Object.defineProperty(proto, name, {
          enumerable: true,
          configurable: true,
          get(this: GatedCarrier) {
            return bindBundledIdentityMember(this, name);
          },
        });
        break;
      }
      case "commands": {
        Object.defineProperty(proto, name, {
          enumerable: true,
          configurable: true,
          get(this: GatedCarrier) {
            const caches = getCarrierCaches(this);
            if (caches.commands !== undefined) return caches.commands;
            const rawPort: unknown = Reflect.get(
              this[GATE_RAW],
              name,
              this[GATE_RAW],
            );
            if (typeof rawPort !== "object" || rawPort === null) {
              return rawPort;
            }
            const cachedPort = createGatedCommandPort(
              this,
              rawPort as GraphCommandPort,
            );
            caches.commands = cachedPort;
            return cachedPort;
          },
        });
        break;
      }
      case "sub-object": {
        Object.defineProperty(proto, name, {
          enumerable: true,
          configurable: true,
          get(this: GatedCarrier) {
            const caches = getCarrierCaches(this);
            let map = caches.subObjects;
            const existing = map?.get(name);
            if (existing !== undefined) return existing;
            const rawSub: unknown = Reflect.get(
              this[GATE_RAW],
              name,
              this[GATE_RAW],
            );
            if (typeof rawSub !== "object" || rawSub === null) return rawSub;
            if (map === undefined) {
              map = new Map();
              caches.subObjects = map;
            }
            const wrapped = createGatedSubObject(this, rawSub, name);
            map.set(name, wrapped);
            return wrapped;
          },
        });
        break;
      }
      case "raw": {
        Object.defineProperty(proto, name, {
          enumerable: true,
          configurable: true,
          get(this: GatedCarrier) {
            return bindBundledRawMethod(this, name);
          },
        });
        break;
      }
      case "read":
      case "control":
      case "effect": {
        const statementKind: StatementKind = memberClass;
        Object.defineProperty(proto, name, {
          enumerable: true,
          configurable: true,
          get(this: GatedCarrier) {
            return bindBundledMemberMethod(this, name, statementKind);
          },
        });
        break;
      }
    }
  }

  Object.freeze(proto);
  if (shapeToken !== undefined) {
    BUNDLED_GATE_PROTOTYPES_BY_TOKEN.set(shapeToken, proto);
  } else if (shapeKey !== undefined) {
    BUNDLED_GATE_PROTOTYPES.set(shapeKey, proto);
  }
  return proto;
}

// ---------------------------------------------------------------------------
// Total Proxy fallback for custom, decorated, or Proxy-wrapped backends
// ---------------------------------------------------------------------------

function wrapCustomTransactionWithProxy<Engine extends TransactionBackend>(
  raw: Engine,
  state: GateState,
): Engine {
  const carrier: GatedCarrier = {
    [GATE_RAW]: raw,
    [GATE_STATE]: state,
    [GATE_OWNER_OP]: undefined,
  };
  const shell = Object.create(Reflect.getPrototypeOf(raw)) as Engine;

  function resolveProperty(
    property: PropertyKey,
    value: unknown,
    ownerCarrier: GatedCarrier,
  ): unknown {
    if (
      property === GATE_RAW ||
      property === GATE_STATE ||
      property === GATE_OWNER_OP ||
      property === GATE_CACHES
    ) {
      return Object.hasOwn(ownerCarrier, property) ?
          Reflect.get(ownerCarrier, property)
        : Reflect.get(carrier, property);
    }
    if (typeof property === "symbol") return value;
    const memberClass = classifyMember(property);
    if (memberClass === "identity") {
      if (typeof value !== "function") return value;
      if (isTrustedBundledMember(property, value)) return value;
      const fn = value as (...args: readonly unknown[]) => unknown;
      return (...args: readonly unknown[]) =>
        executeGatedCall(
          ownerCarrier,
          property,
          "effect",
          () => Reflect.apply(fn, raw, args),
          undefined,
          false,
          false,
          undefined,
          true,
        );
    }
    if (memberClass === "commands") {
      if (typeof value !== "object" || value === null) return value;
      const caches = getCarrierCaches(ownerCarrier);
      let cached = caches.commands;
      if (cached === undefined || GATED_PORT_RAW.get(cached) !== value) {
        cached = createGatedCommandPort(
          ownerCarrier,
          value as GraphCommandPort,
        );
        caches.commands = cached;
      }
      return cached;
    }
    if (memberClass === "sub-object") {
      if (typeof value !== "object" || value === null) return value;
      const caches = getCarrierCaches(ownerCarrier);
      let map = caches.subObjects;
      if (map === undefined) {
        map = new Map();
        caches.subObjects = map;
      }
      let wrapped = map.get(property);
      if (wrapped === undefined || GATED_PORT_RAW.get(wrapped) !== value) {
        wrapped = createGatedSubObject(ownerCarrier, value, String(property));
        map.set(property, wrapped);
      }
      return wrapped;
    }
    if (typeof value !== "function") return value;
    const fn = value as (...args: readonly unknown[]) => unknown;
    const memberTrustedBundled = isTrustedBundledMember(property, fn);
    if (memberClass === "raw") {
      const wrappedRaw = (...args: readonly unknown[]) => {
        /* @testGateCall state, property, args[0], "custom-proxy" */
        const statementKind: StatementKind =
          memberTrustedBundled ? classifyRawCall(property, args[0]) : "effect";
        const cleanup = resolveRawCleanup(property, args[0], state.native);
        return executeGatedCall(
          ownerCarrier,
          property,
          statementKind,
          () => Reflect.apply(fn, raw, args),
          cleanup,
          false,
          memberTrustedBundled,
        );
      };
      if (memberTrustedBundled) {
        recordBundledMemberFunction(property, wrappedRaw);
      }
      return wrappedRaw;
    }
    const isInsertReceiptMember = NODE_INSERT_RECEIPT_MEMBERS.has(property);
    const statementKind: StatementKind =
      memberTrustedBundled ? memberClass : "effect";
    const wrappedFunction = (...args: readonly unknown[]) => {
      /* @testGateCall state, property, args[0], "custom-proxy" */
      return executeGatedCall(
        ownerCarrier,
        property,
        statementKind,
        () => Reflect.apply(fn, raw, args),
        undefined,
        false,
        memberTrustedBundled,
        isInsertReceiptMember ?
          { member: fn, firstArgument: args[0] }
        : undefined,
      );
    };
    if (memberTrustedBundled) {
      recordBundledMemberFunction(property, wrappedFunction);
      if (isBundledNodeSetUpdateMember(fn)) {
        markBundledNodeSetUpdateMember(wrappedFunction);
      }
    }
    registerAdmittedNodeInsertMember(property, wrappedFunction, fn);
    return wrappedFunction;
  }

  const proxy = new Proxy(shell, {
    get(_target, property, receiver) {
      const ownerCarrier =
        (
          receiver !== proxy &&
          typeof receiver === "object" &&
          receiver !== null &&
          GATE_OWNER_OP in receiver
        ) ?
          (receiver as GatedCarrier)
        : carrier;
      return resolveProperty(
        property,
        Reflect.get(raw, property, raw),
        ownerCarrier,
      );
    },
    has(_target, property) {
      return Reflect.has(raw, property);
    },
    ownKeys() {
      return [...backendKeys(raw)] as (string | symbol)[];
    },
    getOwnPropertyDescriptor(_target, property) {
      const descriptor = Reflect.getOwnPropertyDescriptor(raw, property);
      if (descriptor === undefined) return;
      if ("value" in descriptor) {
        return {
          ...descriptor,
          value: resolveProperty(property, descriptor.value, carrier),
          configurable: true,
        };
      }
      return { ...descriptor, configurable: true };
    },
  });

  carryBackendEvidenceForGate(proxy, raw);
  registerGatedAtomicPrograms(proxy, carrier, raw);
  return proxy;
}

// ---------------------------------------------------------------------------
// Public entry points for `operation-scope.ts`
// ---------------------------------------------------------------------------

function invokeDirect(
  fn: (...fnArguments: readonly unknown[]) => unknown,
  target: object,
  argc: number,
  a0: unknown,
  a1: unknown,
  a2: unknown,
  rest: readonly unknown[] | undefined,
): unknown {
  if (rest !== undefined) return Reflect.apply(fn, target, rest);
  switch (argc) {
    case 0: {
      return fn.call(target);
    }
    case 1: {
      return fn.call(target, a0);
    }
    case 2: {
      return fn.call(target, a0, a1);
    }
    default: {
      return fn.call(target, a0, a1, a2);
    }
  }
}

function runSlowInPlace(
  state: GateState,
  receiver: unknown,
  member: string,
  kind: StatementKind,
  fn: (...fnArguments: readonly unknown[]) => unknown,
  target: object,
  argc: number,
  a0: unknown,
  a1: unknown,
  a2: unknown,
  rest: readonly unknown[] | undefined,
  cleanup: GateSavepointCleanup | undefined,
  memberTrustedBundled: boolean,
): unknown {
  const carrier: GatedCarrier = {
    [GATE_RAW]: state.raw,
    [GATE_STATE]: state,
    [GATE_OWNER_OP]:
      (
        typeof receiver === "object" &&
        receiver !== null &&
        GATE_OWNER_OP in receiver
      ) ?
        (receiver as GatedCarrier)[GATE_OWNER_OP]
      : undefined,
  };
  return executeGatedCall(
    carrier,
    member,
    kind,
    () => invokeDirect(fn, target, argc, a0, a1, a2, rest),
    cleanup,
    false,
    memberTrustedBundled,
    NODE_INSERT_RECEIPT_MEMBERS.has(member) ?
      { member: fn, firstArgument: a0 }
    : undefined,
  );
}

/**
 * In-place gate handler attached ONLY by `tryAttachBundledLazyGate` to an
 * unmutated, immutable bundled lazy backend.
 *
 * Trust equivalence:
 * - `wrapFunction`: `lazy-backend.ts` enforces that every top-level function on
 *   a bundled lazy backend comes from a `factoryOwned: true` group, and bundled
 *   lazy backends reject `set`/`defineProperty`/`delete`/`setPrototypeOf`.
 *   Therefore every function handed to `wrapFunction` is strictly equivalent to
 *   `isTrustedBundledMember(key, fn) === true` without recording each wrapper
 *   function in the member registry.
 * - `wrapObject("commands")`: the `commands` group is exclusively built by
 *   `operation-backend-core.ts` on an unmutated, immutable bundled lazy backend
 *   (never user-supplied or mutable), so `createFastBundledCommandPort` is
 *   marked as an exact trusted port after it is frozen. A copied port is not
 *   trusted even when it carries the same execute function.
 * - `wrapObject` for every sub-object (`catalog`, `lineage`, `recordedTime`,
 *   `fulltextStrategy`, `vectorStrategy`, `fenceSql`): ALWAYS routes through
 *   `createGatedSubObject` -> `isTrustedBundledMember` per invoked function, so
 *   profile/user-supplied provisioning bags are never trusted.
 */
const IN_PLACE_LAZY_GATE_HANDLER: LazyBackendGateHandler<GateState> = {
  wrapFunction(state, key, fn, target) {
    const memberClass = classifyMember(key);
    const native = state.native;
    if (memberClass === "identity") return fn;
    if (memberClass === "raw") {
      let onRejectRead: ((error: unknown) => never) | undefined;
      let onRejectControl: ((error: unknown) => never) | undefined;
      let onRejectEffect: ((error: unknown) => never) | undefined;
      let onFulfillEffect: ((resolved: unknown) => unknown) | undefined;
      const boundRaw = function gatedRaw(
        this: unknown,
        a0?: unknown,
        a1?: unknown,
        a2?: unknown,
      ) {
        const argc = arguments.length;
        const rest =
          argc > 3 ?
            // eslint-disable-next-line prefer-rest-params -- avoid rest-array allocation on the 0-3 arg hot path
            (Array.prototype.slice.call(arguments) as unknown[])
          : undefined;
        /* @testGateCall state, key, a0, "lazy-in-place" */
        const statementKind = classifyRawCall(key, a0);
        const cleanup = resolveRawCleanup(key, a0, native);
        if (admission(native, cleanup?.kind) !== FAST) {
          return runSlowInPlace(
            state,
            this,
            key,
            statementKind,
            fn,
            target,
            argc,
            a0,
            a1,
            a2,
            rest,
            cleanup,
            true,
          );
        }
        if (statementKind !== "effect") {
          try {
            beginSyncFulfilledCapture();
            const result = invokeDirect(fn, target, argc, a0, a1, a2, rest);
            const syncFulfilled = endSyncFulfilledCapture(result);
            if (result === RESOLVED_VOID_PROMISE || syncFulfilled) {
              return result;
            }
            if (result instanceof Promise) {
              const onReject =
                statementKind === "read" ?
                  (onRejectRead ??= (error: unknown): never =>
                    handleStatementRejection(
                      state,
                      key,
                      "read",
                      false,
                      error,
                      true,
                    ))
                : (onRejectControl ??= (error: unknown): never =>
                    handleStatementRejection(
                      state,
                      key,
                      "control",
                      false,
                      error,
                      true,
                    ));
              return result.then(undefined, onReject);
            }
            return result;
          } catch (syncError) {
            clearSyncFulfilledCapture();
            handleStatementRejection(
              state,
              key,
              statementKind,
              false,
              syncError,
              true,
            );
          }
        }
        const receiverHasOwner =
          this !== state.raw &&
          typeof this === "object" &&
          this !== null &&
          Object.hasOwn(this, GATE_OWNER_OP);
        const ownerOp =
          receiverHasOwner ? (this as GatedCarrier)[GATE_OWNER_OP] : undefined;
        const targetOwner =
          receiverHasOwner ? ownerOp : resolveOnlyActiveOwner(native);
        try {
          beginSyncFulfilledCapture();
          const result = invokeDirect(fn, target, argc, a0, a1, a2, rest);
          const syncFulfilled = endSyncFulfilledCapture(result);
          if (result === RESOLVED_VOID_PROMISE || syncFulfilled) {
            recordResolvedOutcome(
              state,
              key,
              "effect",
              undefined,
              targetOwner,
              true,
            );
            return result;
          }
          if (result instanceof Promise) {
            return result.then(
              receiverHasOwner ?
                (resolved: unknown) => {
                  recordResolvedOutcome(
                    state,
                    key,
                    "effect",
                    resolved,
                    ownerOp,
                    true,
                  );
                  return resolved;
                }
              : (onFulfillEffect ??= (resolved: unknown): unknown => {
                  recordResolvedOutcome(
                    state,
                    key,
                    "effect",
                    resolved,
                    resolveOnlyActiveOwner(native),
                    true,
                  );
                  return resolved;
                }),
              receiverHasOwner ?
                (error: unknown) =>
                  handleStatementRejection(
                    state,
                    key,
                    "effect",
                    false,
                    error,
                    true,
                    ownerOp,
                  )
              : (onRejectEffect ??= (error: unknown): never =>
                  handleStatementRejection(
                    state,
                    key,
                    "effect",
                    false,
                    error,
                    true,
                    resolveOnlyActiveOwner(native),
                  )),
            );
          }
          recordResolvedOutcome(
            state,
            key,
            "effect",
            result,
            targetOwner,
            true,
          );
          return result;
        } catch (syncError) {
          clearSyncFulfilledCapture();
          handleStatementRejection(
            state,
            key,
            "effect",
            false,
            syncError,
            true,
            targetOwner,
          );
        }
      };
      return boundRaw;
    }
    if (memberClass === "read" || memberClass === "control") {
      let onReject: ((error: unknown) => never) | undefined;
      const boundReadOrControl = function gatedReadOrControl(
        this: unknown,
        a0?: unknown,
        a1?: unknown,
        a2?: unknown,
      ) {
        /* @testGateCall state, key, a0, "lazy-in-place" */
        const argc = arguments.length;
        const rest =
          argc > 3 ?
            // eslint-disable-next-line prefer-rest-params -- avoid rest-array allocation on the 0-3 arg hot path
            (Array.prototype.slice.call(arguments) as unknown[])
          : undefined;
        if (admission(native, undefined) !== FAST) {
          return runSlowInPlace(
            state,
            this,
            key,
            memberClass,
            fn,
            target,
            argc,
            a0,
            a1,
            a2,
            rest,
            undefined,
            true,
          );
        }
        try {
          beginSyncFulfilledCapture();
          const result = invokeDirect(fn, target, argc, a0, a1, a2, rest);
          const syncFulfilled = endSyncFulfilledCapture(result);
          if (result === RESOLVED_VOID_PROMISE || syncFulfilled) return result;
          if (result instanceof Promise) {
            return result.then(
              undefined,
              (onReject ??= (error: unknown): never =>
                handleStatementRejection(
                  state,
                  key,
                  memberClass,
                  false,
                  error,
                  true,
                )),
            );
          }
          return result;
        } catch (syncError) {
          clearSyncFulfilledCapture();
          handleStatementRejection(
            state,
            key,
            memberClass,
            false,
            syncError,
            true,
          );
        }
      };
      return boundReadOrControl;
    }
    const canResolveNoChange = NO_CHANGE_RESOLUTION_MEMBERS.has(key);
    const isInsertReceiptMember = NODE_INSERT_RECEIPT_MEMBERS.has(key);
    let onReject: ((error: unknown) => never) | undefined;
    let onFulfill: ((resolved: unknown) => unknown) | undefined;
    const bound = function gatedEffect(
      this: unknown,
      a0?: unknown,
      a1?: unknown,
      a2?: unknown,
    ) {
      /* @testGateCall state, key, a0, "lazy-in-place" */
      const argc = arguments.length;
      const rest =
        argc > 3 ?
          // eslint-disable-next-line prefer-rest-params -- avoid rest-array allocation on the 0-3 arg hot path
          (Array.prototype.slice.call(arguments) as unknown[])
        : undefined;
      if (admission(native, undefined) !== FAST) {
        return runSlowInPlace(
          state,
          this,
          key,
          "effect",
          fn,
          target,
          argc,
          a0,
          a1,
          a2,
          rest,
          undefined,
          true,
        );
      }
      const receiverHasOwner =
        this !== state.raw &&
        typeof this === "object" &&
        this !== null &&
        Object.hasOwn(this, GATE_OWNER_OP);
      const ownerOp =
        receiverHasOwner ? (this as GatedCarrier)[GATE_OWNER_OP] : undefined;
      const targetOwner =
        receiverHasOwner ? ownerOp : resolveOnlyActiveOwner(native);
      try {
        beginSyncFulfilledCapture();
        const result = invokeDirect(fn, target, argc, a0, a1, a2, rest);
        const syncFulfilled = endSyncFulfilledCapture(result);
        if (
          result === RESOLVED_VOID_PROMISE ||
          (syncFulfilled && !canResolveNoChange)
        ) {
          recordResolvedOutcome(
            state,
            key,
            "effect",
            undefined,
            targetOwner,
            true,
          );
          return result;
        }
        if (result instanceof Promise) {
          return result.then(
            receiverHasOwner ?
              (resolved: unknown) => {
                recordResolvedOutcome(
                  state,
                  key,
                  "effect",
                  resolved,
                  ownerOp,
                  true,
                );
                return resolved;
              }
            : (onFulfill ??= (resolved: unknown): unknown => {
                recordResolvedOutcome(
                  state,
                  key,
                  "effect",
                  resolved,
                  resolveOnlyActiveOwner(native),
                  true,
                );
                return resolved;
              }),
            receiverHasOwner || isInsertReceiptMember ?
              (error: unknown) =>
                handleStatementRejection(
                  state,
                  key,
                  "effect",
                  false,
                  error,
                  true,
                  targetOwner,
                  isInsertReceiptMember ?
                    { member: fn, firstArgument: a0 }
                  : undefined,
                )
            : (onReject ??= (error: unknown): never =>
                handleStatementRejection(
                  state,
                  key,
                  "effect",
                  false,
                  error,
                  true,
                  resolveOnlyActiveOwner(native),
                )),
          );
        }
        recordResolvedOutcome(state, key, "effect", result, targetOwner, true);
        return result;
      } catch (syncError) {
        clearSyncFulfilledCapture();
        handleStatementRejection(
          state,
          key,
          "effect",
          false,
          syncError,
          true,
          targetOwner,
          isInsertReceiptMember ? { member: fn, firstArgument: a0 } : undefined,
        );
      }
    };
    if (key === "claimEdgeCardinalityGuarded") {
      recordBundledMemberFunction(key, bound);
    }
    if (
      (key === "compareAndSetNode" || key === "updateNodeSet") &&
      isBundledNodeSetUpdateMember(fn)
    ) {
      markBundledNodeSetUpdateMember(bound);
    }
    if (isInsertReceiptMember) {
      registerAdmittedNodeInsertMember(key, bound, fn);
    }
    return bound;
  },
  wrapObject(state, key, value) {
    if (key === "commands") {
      return createFastBundledCommandPort(state, value as GraphCommandPort);
    }
    if (
      key === "fulltextStrategy" ||
      key === "vectorStrategy" ||
      key === "fenceSql" ||
      key === "catalog" ||
      key === "lineage" ||
      key === "recordedTime"
    ) {
      const carrier: GatedCarrier = {
        [GATE_RAW]: state.raw,
        [GATE_STATE]: state,
        [GATE_OWNER_OP]: undefined,
      };
      return createGatedSubObject(carrier, value, key);
    }
    return value;
  },
};

/**
 * Wraps a transaction backend with the Store's unified statement gate.
 * Called once per `TransactionSession` in `openTransactionSession`.
 */
export function wrapTransactionWithGate<Engine extends TransactionBackend>(
  raw: Engine,
  native: NativeTransactionState,
  trustTarget?: { untrustedReadMembers: boolean },
): Engine {
  const dispatchSlot = lazyBackendDispatchBinder(raw);
  if (dispatchSlot !== undefined) dispatchSlot.dispatchNative = native;
  let lazyState: GateState | undefined;
  const lazyAttempt = tryAttachBundledLazyGate(
    raw,
    (existing) => (existing as GateState).native === native,
    () => true,
    () => {
      lazyState = {
        raw,
        native,
        bundledSavepointOwner: raw,
        session: undefined,
        callerSession: false,
        probePromise: undefined,
        rawAtomicSqlBatch: undefined,
        rawAtomicSqlBatchBundled: false,
        rawAtomicMutationPrograms: undefined,
        rawAtomicMutationProgramsBundled: false,
      };
      return lazyState;
    },
    IN_PLACE_LAZY_GATE_HANDLER,
  );
  if (lazyAttempt === "already-gated") {
    if (trustTarget !== undefined) trustTarget.untrustedReadMembers = true;
    return raw;
  }
  if (lazyAttempt === "attached") {
    if (trustTarget !== undefined) trustTarget.untrustedReadMembers = false;
    if (lazyState !== undefined) {
      const rawSqlBatch = resolveRegisteredAtomicSqlBatchExecutor(raw);
      const rawMutationPrograms = resolveAtomicMutationPrograms(raw);
      if (rawSqlBatch !== undefined || rawMutationPrograms !== undefined) {
        lazyState.rawAtomicSqlBatch = rawSqlBatch;
        lazyState.rawAtomicSqlBatchBundled =
          rawSqlBatch !== undefined && isBundledAtomicSqlProgram(raw);
        lazyState.rawAtomicMutationPrograms = rawMutationPrograms;
        lazyState.rawAtomicMutationProgramsBundled =
          rawMutationPrograms !== undefined &&
          isBundledAtomicMutationPrograms(raw);
        const carrier: GatedCarrier = {
          [GATE_RAW]: raw,
          [GATE_STATE]: lazyState,
          [GATE_OWNER_OP]: undefined,
        };
        registerGatedAtomicPrograms(raw, carrier, raw, raw, {
          inPlace: true,
          rawSqlBatch,
          rawSqlBatchBundled: lazyState.rawAtomicSqlBatchBundled,
          rawMutationPrograms,
          rawMutationProgramsBundled:
            lazyState.rawAtomicMutationProgramsBundled,
        });
      }
    }
    return raw;
  }

  const existingCarrier = raw as unknown as Partial<GatedCarrier>;
  if (existingCarrier[GATE_STATE]?.native === native) {
    if (trustTarget !== undefined) trustTarget.untrustedReadMembers = true;
    return raw;
  }
  const state: GateState = {
    raw,
    native,
    bundledSavepointOwner: resolveBundledBaseForSession(raw),
    session: undefined,
    callerSession: false,
    probePromise: undefined,
    rawAtomicSqlBatch: undefined,
    rawAtomicSqlBatchBundled: false,
    rawAtomicMutationPrograms: undefined,
    rawAtomicMutationProgramsBundled: false,
  };

  const trustedBundled =
    lazyAttempt !== "fallback-custom" &&
    hasBundledTransactionEvidence(raw) &&
    !isLazyBackendMutated(raw);
  if (trustTarget !== undefined)
    trustTarget.untrustedReadMembers = !trustedBundled;
  if (!trustedBundled) {
    return wrapCustomTransactionWithProxy(raw, state);
  }

  const proto = buildBundledGatePrototype(raw);
  const gated = Object.create(proto) as Engine & GatedCarrier;
  gated[GATE_RAW] = raw;
  gated[GATE_STATE] = state;
  gated[GATE_OWNER_OP] = undefined;
  gated[GATE_CACHES] = createCarrierCaches();
  Object.freeze(gated);

  carryBackendEvidenceForGate(gated, raw);
  registerGatedAtomicPrograms(gated, gated, raw);
  return gated;
}

/**
 * Creates a lightweight per-operation view over `gated` that attributes
 * effects to `ownerOp` when concurrent sibling calls overlap on the same
 * transaction (`Promise.all`). Never called for sequential single-call work.
 */
export function bindOperationGateTarget<Engine extends TransactionBackend>(
  gated: Engine,
  ownerOp: OperationEffectOwner,
): Engine {
  const attachedLazyState = getAttachedLazyBackendGateState(gated) as
    GateState | undefined;
  let bound: Engine;
  if (attachedLazyState === undefined) {
    const source = gated as unknown as GatedCarrier;
    const derived = Object.create(
      Object.isFrozen(gated) ? Reflect.getPrototypeOf(gated) : gated,
      {
        [GATE_RAW]: {
          value: source[GATE_RAW],
          writable: true,
          configurable: true,
        },
        [GATE_STATE]: {
          value: source[GATE_STATE],
          writable: true,
          configurable: true,
        },
        [GATE_OWNER_OP]: {
          value: ownerOp,
          writable: true,
          configurable: true,
        },
        [GATE_CACHES]: {
          value: createCarrierCaches(),
          writable: true,
          configurable: true,
        },
      },
    ) as Engine & GatedCarrier;
    bound = derived;
  } else {
    const ownerCaches = createCarrierCaches();
    const ownerCarrier: GatedCarrier = {
      [GATE_RAW]: attachedLazyState.raw,
      [GATE_STATE]: attachedLazyState,
      [GATE_OWNER_OP]: ownerOp,
      [GATE_CACHES]: ownerCaches,
    };
    const boundMethodCache = new Map<PropertyKey, CachedBoundMember>();
    const shell = Object.create(Reflect.getPrototypeOf(gated)) as Engine;
    bound = new Proxy(shell, {
      get(_target, property) {
        if (property === GATE_OWNER_OP) return ownerOp;
        if (property === "commands") {
          const gatedPort: unknown = Reflect.get(gated, property, gated);
          if (typeof gatedPort !== "object" || gatedPort === null) {
            return gatedPort;
          }
          // Only createFastBundledCommandPort marks this form. That factory
          // never enters GATED_PORT_RAW, so a second WeakMap probe adds no
          // evidence here.
          const fastPort = isFastBundledCommandPort(gatedPort);
          const rawPort = (
            fastPort ?
              readRawLazyMember(attachedLazyState.raw, "commands")
            : (GATED_PORT_RAW.get(gatedPort) ?? gatedPort)) as GraphCommandPort;
          let cachedPort = ownerCaches.commands;
          if (
            cachedPort === undefined ||
            (!fastPort && GATED_PORT_RAW.get(cachedPort) !== rawPort)
          ) {
            cachedPort =
              fastPort ?
                createFastBundledCommandPort(
                  attachedLazyState,
                  rawPort,
                  ownerOp,
                )
              : createGatedCommandPort(ownerCarrier, rawPort);
            ownerCaches.commands = cachedPort;
          }
          return cachedPort;
        }
        if (
          property === "catalog" ||
          property === "lineage" ||
          property === "recordedTime" ||
          property === "fulltextStrategy" ||
          property === "vectorStrategy" ||
          property === "fenceSql"
        ) {
          const gatedSub: unknown = Reflect.get(gated, property, gated);
          if (typeof gatedSub !== "object" || gatedSub === null) {
            return gatedSub;
          }
          const rawSub = GATED_PORT_RAW.get(gatedSub) ?? gatedSub;
          let map = ownerCaches.subObjects;
          if (map === undefined) {
            map = new Map();
            ownerCaches.subObjects = map;
          }
          let wrapped = map.get(property);
          if (wrapped === undefined || GATED_PORT_RAW.get(wrapped) !== rawSub) {
            wrapped = createGatedSubObject(ownerCarrier, rawSub, property);
            map.set(property, wrapped);
          }
          return wrapped;
        }
        const value: unknown = Reflect.get(gated, property, gated);
        if (typeof value !== "function") return value;
        const hit = boundMethodCache.get(property);
        if (hit?.source === value) return hit.wrapped;
        const fn = value as (...fnArguments: readonly unknown[]) => unknown;
        const wrapped = (...args: readonly unknown[]) =>
          Reflect.apply(fn, ownerCarrier, args);
        if (isTrustedBundledMember(property, value)) {
          recordBundledMemberFunction(property, wrapped);
        }
        boundMethodCache.set(property, { source: value, wrapped });
        return wrapped;
      },
      has(_target, property) {
        return Reflect.has(gated, property);
      },
      ownKeys() {
        return [...backendKeys(gated)] as (string | symbol)[];
      },
      getOwnPropertyDescriptor(_target, property) {
        const descriptor = Reflect.getOwnPropertyDescriptor(gated, property);
        if (descriptor === undefined) return;
        return { ...descriptor, configurable: true };
      },
    });
  }
  carryBackendEvidenceForGate(bound, gated);
  if (attachedLazyState === undefined) {
    const source = gated as unknown as GatedCarrier;
    registerGatedAtomicPrograms(
      bound,
      bound as unknown as GatedCarrier,
      source[GATE_RAW],
      gated,
    );
  } else if (
    attachedLazyState.rawAtomicSqlBatch !== undefined ||
    attachedLazyState.rawAtomicMutationPrograms !== undefined
  ) {
    const ownerCarrier: GatedCarrier = {
      [GATE_RAW]: attachedLazyState.raw,
      [GATE_STATE]: attachedLazyState,
      [GATE_OWNER_OP]: ownerOp,
    };
    registerGatedAtomicPrograms(
      bound,
      ownerCarrier,
      attachedLazyState.raw,
      attachedLazyState.raw,
      {
        rawSqlBatch: attachedLazyState.rawAtomicSqlBatch,
        rawSqlBatchBundled: attachedLazyState.rawAtomicSqlBatchBundled,
        rawMutationPrograms: attachedLazyState.rawAtomicMutationPrograms,
        rawMutationProgramsBundled:
          attachedLazyState.rawAtomicMutationProgramsBundled,
      },
    );
  }
  return bound;
}

export type BundledSavepointGuard = Readonly<{
  executeControlStatement: BundledExecuteStatementFunction;
  executeCleanupStatement: (
    query: Parameters<BundledExecuteStatementFunction>[0],
    cleanupKind: "rollback" | "release",
  ) => Promise<void>;
  savepointTarget: object;
}>;

/**
 * When `control` wraps a bundled backend whose `memberKey` (`executeStatement`
 * or `execute`) has been decorated (not trusted-bundled), returns a bundled
 * savepoint-control handle so Store savepoint / fence boundaries can wrap the
 * decorated call inside an outer bundled guard savepoint. Any side-write
 * injected by the decorator is rolled back by the guard if the unit fails,
 * while the decorated member still observes its statements (preserving
 * fault-injection and routing tests).
 * Returns `undefined` when `memberKey` is already trusted-bundled or when no
 * bundled owner exists.
 */
export function resolveDecoratedMemberSavepointGuard(
  control: object,
  memberKey: "executeStatement" | "execute",
): BundledSavepointGuard | undefined {
  const gateState = resolveGateStateInChain(control);
  if (gateState === undefined) return undefined;
  if (isUnmutatedBundledLazyBackend(gateState.raw)) return undefined;
  const rawMember: unknown = Reflect.get(
    gateState.raw,
    memberKey,
    gateState.raw,
  );
  if (isTrustedBundledMember(memberKey, rawMember)) {
    return undefined;
  }
  const bundledOwner = gateState.bundledSavepointOwner;
  const bundledExecuteStatement =
    bundledOwner === undefined ? undefined : (
      resolveBundledExecuteStatementForOwner(bundledOwner)
    );
  if (
    bundledOwner === undefined ||
    bundledExecuteStatement === undefined ||
    isSavepointlessSession(bundledOwner)
  ) {
    return undefined;
  }
  const carrier: GatedCarrier =
    GATE_RAW in control ?
      (control as unknown as GatedCarrier)
    : {
        [GATE_RAW]: gateState.raw,
        [GATE_STATE]: gateState,
        [GATE_OWNER_OP]: undefined,
      };
  return {
    executeControlStatement: (query) =>
      executeGatedCall(
        carrier,
        "executeStatement",
        "control",
        () => Reflect.apply(bundledExecuteStatement, bundledOwner, [query]),
        undefined,
        false,
        true,
      ) as Promise<void>,
    executeCleanupStatement: (query, cleanupKind) =>
      executeGatedCall(
        carrier,
        "executeStatement",
        "control",
        () => Reflect.apply(bundledExecuteStatement, bundledOwner, [query]),
        { kind: cleanupKind },
        false,
        true,
      ) as Promise<void>,
    savepointTarget: bundledOwner,
  };
}

/**
 * Convenience wrapper for {@link resolveDecoratedMemberSavepointGuard} targeting
 * a decorated `executeStatement` on `control`.
 */
export function resolveDecoratedSavepointGuard(
  control: object,
): BundledSavepointGuard | undefined {
  return resolveDecoratedMemberSavepointGuard(control, "executeStatement");
}

/** Returns the unwrapped raw transaction backend behind a gated target, if any. */
export function unwrapTransactionGate(target: object): object {
  const raw = (target as Partial<GatedCarrier>)[GATE_RAW];
  if (raw !== undefined) {
    return raw;
  }
  const attachedLazyState = getAttachedLazyBackendGateState(target) as
    GateState | undefined;
  if (attachedLazyState !== undefined) {
    return attachedLazyState.raw;
  }
  return target;
}

function resolveGateStateInChain(target: object): GateState | undefined {
  for (const link of backendDerivationChain(target)) {
    const carrierState = (link as Partial<GatedCarrier>)[GATE_STATE];
    if (carrierState !== undefined) return carrierState;
    const attachedLazyState = getAttachedLazyBackendGateState(link) as
      GateState | undefined;
    if (attachedLazyState !== undefined) return attachedLazyState;
  }
  return undefined;
}

/** Marks the gate state behind `target` as belonging to a caller-facing transaction session. */
export function markGateSessionCallerOwned(
  target: object,
  session?: object,
): void {
  const direct = (target as Partial<GatedCarrier>)[GATE_STATE];
  if (direct !== undefined) {
    direct.callerSession = true;
    if (session !== undefined) direct.session = session;
    return;
  }
  const lazy = getAttachedLazyBackendGateState(target) as GateState | undefined;
  if (lazy !== undefined) {
    lazy.callerSession = true;
    if (session !== undefined) lazy.session = session;
    return;
  }
  const gateState = resolveGateStateInChain(target);
  if (gateState !== undefined) {
    gateState.callerSession = true;
    if (session !== undefined) gateState.session = session;
  }
}

/**
 * Whether `target.insertNodeIfAbsent` may be invoked without a pre-read
 * existence probe: true outside a caller-facing transaction session (where no
 * enclosing caller transaction can be doomed) and true inside one only when
 * the live `insertNodeIfAbsent` function is proven trusted-bundled.
 */
export function isBundledInsertNodeIfAbsentMember(target: object): boolean {
  const gateState = resolveGateStateInChain(target);
  if (!gateState?.callerSession) return true;
  if (isUnmutatedBundledLazyBackend(gateState.raw)) return true;
  const member: unknown = Reflect.get(
    gateState.raw,
    "insertNodeIfAbsent",
    gateState.raw,
  );
  return isTrustedBundledMember("insertNodeIfAbsent", member);
}
