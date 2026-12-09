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
  DatabaseOperationError,
  TransactionDoomedError,
  TypeGraphError,
  UniquenessError,
} from "../errors";
import { sql } from "../query/sql-fragment";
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
import { carriesEngineSqlState } from "../utils/sql-errors";
import {
  AtomicEdgeBatchCardinalityRefusalError,
  AtomicEdgeBatchEndpointRefusalError,
  AtomicEdgeConvergenceTombstoneRefusalError,
  AtomicEdgeDeleteIdentityRefusalError,
  type AtomicMutationProgramRegistration,
  AtomicNodeDeleteRestrictedRefusalError,
  registerAtomicMutationPrograms,
  resolveAtomicMutationPrograms,
} from "./capabilities/atomic-mutation-program";
import {
  type AtomicSqlBatchExecutor,
  registerAtomicSqlProgram,
  resolveRegisteredAtomicSqlBatchExecutor,
} from "./capabilities/atomic-sql-program";
import { carryGraphCommandPortSessionMetadata } from "./command-contract";
import {
  backendDerivationChain,
  backendKeys,
  carryBackendEvidenceForGate,
} from "./derive-backend";
import {
  attachLazyBackendGate,
  getAttachedLazyBackendGateState,
  getLazyBackendShapeToken,
  type LazyBackendGateHandler,
} from "./lazy-backend";
import { GRAPH_BACKEND_MEMBER_CLASSES } from "./member-classes";
import {
  isBundledCommandsExecute,
  isBundledGuardedEdgeClaim,
  isBundledTransactionBackend,
  isNativeTransactionEndedByEngine,
  isProvenZeroRowRejectionError,
  isSavepointRecoveredError,
  markBundledCommandsExecute,
  markBundledGuardedEdgeClaim,
  resolveBundledTransactionBaseViaSymbol,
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

const GATE_RAW: unique symbol = Symbol("typegraph.gateRaw");
const GATE_STATE: unique symbol = Symbol("typegraph.gateState");
const GATE_OWNER_OP: unique symbol = Symbol("typegraph.gateOwnerOp");
const GATE_COMMANDS_CACHE: unique symbol = Symbol("typegraph.gateCommands");
const GATE_SUB_OBJECT_CACHE: unique symbol = Symbol("typegraph.gateSubObjects");
const GATE_BOUND_CACHE: unique symbol = Symbol("typegraph.gateBound");

/** Tracks gated targets whose underlying raw backend is an undecorated bundled tx. */
const TRUSTED_BUNDLED_TARGETS = new WeakSet<object>();

/** Maps gated command/sub-object ports back to their raw underlying port for per-operation binding. */
const GATED_PORT_RAW = new WeakMap<object, object>();

/** Tracks owned savepoint cleanup SQL objects granted by `runRecordedTransactionSavepoint`. */
const OWNED_SAVEPOINT_CLEANUP = new WeakMap<
  object,
  Readonly<{ kind: "rollback" | "release"; native: NativeTransactionState }>
>();

/** Grants one savepoint cleanup statement (`ROLLBACK TO` or `RELEASE`) on `native`. */
export function markGateSavepointCleanup(
  query: object,
  kind: "rollback" | "release",
  native: NativeTransactionState,
): void {
  OWNED_SAVEPOINT_CLEANUP.set(query, { kind, native });
}

/** Clears a savepoint cleanup grant after dispatch settles. */
export function clearGateSavepointCleanup(query: object): void {
  OWNED_SAVEPOINT_CLEANUP.delete(query);
}

/** Whether `target` runs directly over an undecorated bundled transaction backend. */
export function isTrustedBundledWriteTarget(target: object): boolean {
  return (
    isBundledTransactionBackend(target) || TRUSTED_BUNDLED_TARGETS.has(target)
  );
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

/** Minimal unit-ownership hooks supplied by `openTransactionSession` for non-bundled backends. */
export interface GateUnitHost {
  readonly openUnit: (ownerOp: OperationEffectOwner | undefined) => void;
  readonly closeUnit: () => void;
}

interface GateState {
  readonly raw: TransactionBackend;
  readonly native: NativeTransactionState;
  readonly trustedBundled: boolean;
  readonly bundledBase: TransactionBackend | undefined;
  readonly unitHost: GateUnitHost | undefined;
  callerSession: boolean;
  probePromise: Promise<void> | undefined;
  probeDispatchQuery: object | undefined;
}

function resolveBundledBase(
  raw: TransactionBackend,
  trustedBundled: boolean,
): TransactionBackend | undefined {
  if (trustedBundled) return raw;
  for (const link of backendDerivationChain(raw)) {
    if (isBundledTransactionBackend(link)) {
      return link as TransactionBackend;
    }
  }
  const viaSymbol = resolveBundledTransactionBaseViaSymbol(raw);
  return viaSymbol === undefined ? undefined : (
      (viaSymbol as TransactionBackend)
    );
}

function isMemberTrustedBundled(
  state: GateState,
  property: PropertyKey,
  fn: unknown,
): boolean {
  if (state.trustedBundled) return true;
  const base = state.bundledBase;
  if (base === undefined) return false;
  return Reflect.get(base, property, base) === fn;
}

function isCommandPortExecuteTrustedBundled(
  state: GateState,
  rawPort: GraphCommandPort,
): boolean {
  if (state.trustedBundled) return true;
  if (!isBundledCommandsExecute(rawPort.execute)) return false;
  const base = state.bundledBase;
  if (base === undefined) return false;
  const baseCommands: unknown = Reflect.get(base, "commands", base);
  return (
    typeof baseCommands === "object" &&
    baseCommands !== null &&
    Reflect.get(baseCommands, "execute", baseCommands) === rawPort.execute
  );
}

function isSubObjectMemberTrustedBundled(
  state: GateState,
  groupName: string,
  property: PropertyKey,
  fn: unknown,
): boolean {
  if (state.trustedBundled) return true;
  const base = state.bundledBase;
  if (base === undefined) return false;
  const baseSub: unknown = Reflect.get(base, groupName, base);
  return (
    typeof baseSub === "object" &&
    baseSub !== null &&
    Reflect.get(baseSub, property, baseSub) === fn
  );
}

interface GatedCarrier {
  [GATE_RAW]: TransactionBackend;
  [GATE_STATE]: GateState;
  [GATE_OWNER_OP]: OperationEffectOwner | undefined;
  [GATE_COMMANDS_CACHE]?: GraphCommandPort | undefined;
  [GATE_SUB_OBJECT_CACHE]?: Map<PropertyKey, object> | undefined;
  [GATE_BOUND_CACHE]?: Record<string, unknown> | undefined;
}

function resolveOwnerOperation(
  carrier: GatedCarrier,
  native: NativeTransactionState,
): OperationEffectOwner | undefined {
  if (carrier[GATE_OWNER_OP] !== undefined) return carrier[GATE_OWNER_OP];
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

export type InsertRejectionContext = Readonly<{
  member: object;
  firstArgument: unknown;
}>;

export type StatementOutcome =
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

function isUpdateNoRowError(member: PropertyKey, error: unknown): boolean {
  return (
    (member === "updateNode" || member === "updateEdge") &&
    (isProvenZeroRowRejectionError(error) ||
      (error instanceof DatabaseOperationError &&
        error.details.operation === "update" &&
        error.details.reason === "no_row_returned"))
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
    (isProvenZeroRowRejectionError(error) || error instanceof UniquenessError)
  ) {
    return true;
  }
  if (
    insertContext !== undefined &&
    NODE_INSERT_RECEIPT_MEMBERS.has(member) &&
    error instanceof DatabaseOperationError &&
    error.details.operation === "insert" &&
    error.details.reason === "duplicate_key"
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
    error instanceof DatabaseOperationError &&
    error.details.operation === "insert" &&
    error.details.reason === "duplicate_key"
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

function recordResolvedOutcome(
  state: GateState,
  member: PropertyKey,
  kind: StatementKind,
  resolved: unknown,
  ownerOp: OperationEffectOwner | undefined,
  memberTrustedBundled = state.trustedBundled,
): void {
  if (
    doesStatementOutcomeCountAsEffect({
      trustedBundled: memberTrustedBundled,
      member,
      kind,
      outcome: { status: "resolved", value: resolved },
    })
  ) {
    recordEffectApplied(state.native, ownerOp);
  }
}

function recordEffectApplied(
  native: NativeTransactionState,
  ownerOp: OperationEffectOwner | undefined,
): void {
  const frame = activeSavepointFrame(native);
  if (frame !== undefined) {
    frame.hasEffect = true;
    return;
  }
  if (ownerOp !== undefined) {
    ownerOp.hasEffect = true;
  }
}

function recordEffectFailure(
  native: NativeTransactionState,
  cause: unknown,
): void {
  const frame = activeSavepointFrame(native);
  if (frame !== undefined) {
    if (frame.status === "open") frame.status = "pending";
    frame.hasEffect = true;
    frame.failure ??= { cause };
    return;
  }
  const engineSavepoint = native.engineSavepointRecoveries.at(-1);
  if (engineSavepoint !== undefined) {
    engineSavepoint.failure ??= { cause };
    return;
  }
  doomNativeTransaction(native, cause);
}

function recordEngineSqlStateAbort(
  native: NativeTransactionState,
  cause: unknown,
): void {
  const frame = activeSavepointFrame(native);
  if (frame !== undefined) {
    frame.status = "aborted";
    frame.failure ??= { cause };
    return;
  }
  const engineSavepoint = native.engineSavepointRecoveries.at(-1);
  if (engineSavepoint !== undefined) {
    engineSavepoint.failure ??= { cause };
    return;
  }
  markNativeTransactionEngineAborted(native, cause);
}

function checkPreStatementSync(
  state: GateState,
  cleanup: Readonly<{ kind: "rollback" | "release" }> | undefined,
): "ok" | "needs-probe" {
  const { native } = state;
  if (native.engine.status === "ended") {
    throw new TransactionDoomedError({
      cause: native.engine.failure?.cause ?? native.doom.failure?.cause,
    });
  }
  if (cleanup === undefined && native.engineSavepointRecoveries.length > 0) {
    const engineSavepointFailure =
      native.engineSavepointRecoveries.at(-1)?.failure;
    if (engineSavepointFailure !== undefined) {
      throw new TransactionDoomedError({ cause: engineSavepointFailure.cause });
    }
  }
  if (cleanup !== undefined) {
    if (cleanup.kind === "rollback") {
      if (native.engine.status === "aborted") {
        throw new TransactionDoomedError({
          cause: native.engine.failure?.cause ?? native.doom.failure?.cause,
        });
      }
      return "ok";
    }
    // Owned `RELEASE SAVEPOINT` — either normal release (caller verified frame
    // open) or post-rollback release (cleanup after successful ROLLBACK TO).
    return "ok";
  }
  if (native.doom.failure !== undefined) {
    throw new TransactionDoomedError({ cause: native.doom.failure.cause });
  }
  if (native.engine.status === "aborted") {
    throw new TransactionDoomedError({ cause: native.engine.failure?.cause });
  }
  const frame = activeSavepointFrame(native);
  if (frame !== undefined && frame.status !== "open") {
    throw new TransactionDoomedError({ cause: frame.failure?.cause });
  }
  if (
    native.engine.status === "needs-probe" ||
    state.probePromise !== undefined
  ) {
    return "needs-probe";
  }
  return "ok";
}

function startOrJoinLivenessProbe(state: GateState): Promise<void> {
  if (state.probePromise !== undefined) {
    return state.probePromise;
  }
  const { raw, native } = state;
  const originalCause = native.engine.failure?.cause;
  const probeQuery = asCompiledControlRowsSql(sql`SELECT 1`);
  const probe = Promise.resolve().then(async () => {
    try {
      let execution: Promise<unknown>;
      state.probeDispatchQuery = probeQuery;
      try {
        execution = raw.execute(probeQuery);
      } finally {
        state.probeDispatchQuery = undefined;
      }
      await execution;
      clearNativeTransactionNeedsProbe(native);
    } catch (probeError) {
      const cause = originalCause ?? probeError;
      if (isNativeTransactionEndedByEngine(raw)) {
        markNativeTransactionEngineEnded(native, cause);
      } else {
        markNativeTransactionEngineAborted(native, cause);
      }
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
  ownerOp?: OperationEffectOwner,
  insertContext?: InsertRejectionContext,
  memberTrustedBundled = state.trustedBundled,
): never {
  const { raw, native } = state;

  // 1. Check whether the database engine itself ended the transaction
  //    (e.g., SQLite trigger `RAISE(ROLLBACK)` or closed libSQL tx handle).
  if (isNativeTransactionEndedByEngine(raw)) {
    markNativeTransactionEngineEnded(native, error);
    throw error;
  }

  // 2. A bundled atomic mutation program wraps its own SQL in an internal
  //    savepoint; its typed refusal classes are thrown only after that
  //    savepoint rolled back cleanly.
  if (
    isAtomicProgram &&
    memberTrustedBundled &&
    isBundledAtomicProgramRefusal(error)
  ) {
    throw error;
  }

  // 3. PostgreSQL server statement error (SQLSTATE): aborts the active
  //    savepoint frame (if one is open) or the entire native transaction,
  //    unless an engine-internal savepoint (`runSessionSavepoint`) already
  //    rolled back cleanly. Effect-bearing aborts outside a savepoint also
  //    set `doom.failure` so commit settlement refuses with
  //    `TransactionDoomedError` before any capture flush.
  if (carriesEngineSqlState(error) && !isSavepointRecoveredError(error)) {
    recordEngineSqlStateAbort(native, error);
    if (
      kind === "effect" &&
      native.savepointFrames.length === 0 &&
      native.engineSavepointRecoveries.length === 0
    ) {
      doomNativeTransaction(native, error);
    }
    throw error;
  }

  // 4. Effect-bearing statement failure: unless it is a proven no-change
  //    refusal, we cannot prove tables are unchanged. Inside a savepoint frame
  //    mark the frame pending immediately; outside a frame, when an active
  //    Store operation owns this call and the engine is still live, record
  //    the unproved effect on the owner so in-call cleanup can finish before
  //    `failWriteCall`/`exitCall` dooms the transaction before returning.
  if (kind === "effect") {
    if (
      doesStatementOutcomeCountAsEffect({
        trustedBundled: memberTrustedBundled,
        member,
        kind,
        outcome: { status: "rejected", error, insertContext },
      })
    ) {
      if (!memberTrustedBundled && isUpdateNoRowError(member, error)) {
        // On a decorated/custom backend, a zero-row update error cannot prove
        // the wrapper had no side effects if the Store call ultimately fails,
        // so mark `hasEffect` without dooming mid-call: if the Store retries
        // and succeeds the call resolves cleanly; if retries are exhausted,
        // `failWriteCall` dooms the transaction with the call's error.
        recordEffectApplied(native, ownerOp);
      } else if (native.savepointFrames.length > 0 || ownerOp === undefined) {
        recordEffectFailure(native, error);
      } else {
        ownerOp.hasEffect = true;
        ownerOp.unprovedEffectFailure ??= { cause: error };
      }
    }
    throw error;
  }

  // 5. Read or control statement rejected with an error that carries neither
  //    a SQLSTATE nor a client-side TypeGraphError classification (for
  //    example, a wrapper that stripped SQLSTATE): probe with `SELECT 1`
  //    before admitting the next statement.
  if (
    !(error instanceof TypeGraphError) ||
    error instanceof DatabaseOperationError
  ) {
    markNativeTransactionNeedsProbe(native, error);
  }
  throw error;
}

function executeGatedMethod(
  carrier: GatedCarrier,
  member: PropertyKey,
  kind: StatementKind,
  fn: (...fnArguments: readonly unknown[]) => unknown,
  target: object,
  args: readonly unknown[],
  cleanup: Readonly<{ kind: "rollback" | "release" }> | undefined,
): unknown {
  const state = carrier[GATE_STATE];
  const native = state.native;
  if (
    cleanup === undefined &&
    state.probePromise === undefined &&
    native.doom.failure === undefined &&
    native.engine.status === "live" &&
    native.savepointFrames.length === 0
  ) {
    // Fast path: live transaction, no open savepoint frame, not a cleanup call.
    if (kind !== "effect") {
      try {
        const result: unknown = Reflect.apply(fn, target, args);
        if (result instanceof Promise) {
          return result.then(undefined, (error: unknown) =>
            handleStatementRejection(state, member, kind, false, error),
          );
        }
        return result;
      } catch (syncError) {
        handleStatementRejection(state, member, kind, false, syncError);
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
            recordResolvedOutcome(state, member, "effect", resolved, ownerOp);
            return resolved;
          },
          (error: unknown) =>
            handleStatementRejection(
              state,
              member,
              "effect",
              false,
              error,
              ownerOp,
              insertContext,
            ),
        );
      }
      recordResolvedOutcome(state, member, "effect", result, ownerOp);
      return result;
    } catch (syncError) {
      handleStatementRejection(
        state,
        member,
        "effect",
        false,
        syncError,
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
  cleanup: Readonly<{ kind: "rollback" | "release" }> | undefined,
  isAtomicProgram: boolean,
  insertContext?: InsertRejectionContext,
  memberTrustedBundled?: boolean,
): unknown {
  const state = carrier[GATE_STATE];
  const effectiveTrustedBundled = memberTrustedBundled ?? state.trustedBundled;
  let preCheck: "ok" | "needs-probe";
  try {
    preCheck = checkPreStatementSync(state, cleanup);
  } catch (error) {
    return Promise.reject(
      error instanceof Error ? error : new Error(String(error)),
    );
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
        ownerOp,
        insertContext,
        effectiveTrustedBundled,
      );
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
            effectiveTrustedBundled,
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
            ownerOp,
            insertContext,
            effectiveTrustedBundled,
          ),
      );
    }
    recordResolvedOutcome(
      state,
      member,
      kind,
      result,
      ownerOp,
      effectiveTrustedBundled,
    );
    return result;
  };

  if (preCheck === "needs-probe") {
    return startOrJoinLivenessProbe(state).then(() => {
      const postCheck = checkPreStatementSync(state, cleanup);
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
  command: Parameters<GraphCommandPort["execute"]>[0],
  context: Parameters<GraphCommandPort["execute"]>[1],
  ordinal: number,
): ReturnType<GraphCommandPort["execute"]> {
  const state = carrier[GATE_STATE];
  const bundledBase = state.bundledBase;
  const unitHost = state.unitHost;
  const executeStatement: unknown =
    bundledBase === undefined ? undefined : (
      Reflect.get(bundledBase, "executeStatement", bundledBase)
    );
  if (
    bundledBase === undefined ||
    unitHost === undefined ||
    typeof executeStatement !== "function" ||
    isSavepointlessSession(bundledBase)
  ) {
    return (await executeGatedCall(
      carrier,
      "commands.execute",
      "effect",
      () => rawPort.execute(command, context),
      undefined,
      false,
      undefined,
      false,
    )) as Awaited<ReturnType<GraphCommandPort["execute"]>>;
  }
  const ownerOp = resolveOwnerOperation(carrier, state.native);
  // Admit through the Store's single savepoint-unit owner so concurrent
  // sibling calls cannot overlap or land inside this savepoint.
  unitHost.openUnit(ownerOp);
  const savepointName = `typegraph_cmd_probe_${String(ordinal)}`;
  const submitBundledControl = (
    query: ReturnType<typeof asCompiledControlStatementSql>,
    cleanup: Readonly<{ kind: "rollback" | "release" }> | undefined,
  ): Promise<unknown> =>
    executeGatedCall(
      carrier,
      "executeStatement",
      "control",
      () => Reflect.apply(executeStatement, bundledBase, [query]),
      cleanup,
      false,
      undefined,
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
              bundledBase,
              state.native,
              (ownedQuery) =>
                submitBundledControl(ownedQuery, { kind: cleanupKind }),
            );
          } finally {
            clearGateSavepointCleanup(query);
          }
        },
        enterDriverScope: resolveDriverSavepointScope(bundledBase),
        guardSavepoint: resolveSavepointGuard(bundledBase),
      },
      savepointName,
      async () => {
        const commandResult = await rawPort.execute(command, context);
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
      doomNativeTransaction(state.native, error);
    }
    throw error;
  } finally {
    unitHost.closeUnit();
  }
}

function createGatedCommandPort(
  carrier: GatedCarrier,
  rawPort: GraphCommandPort,
): GraphCommandPort {
  const state = carrier[GATE_STATE];
  const portTrustedBundled = isCommandPortExecuteTrustedBundled(state, rawPort);
  let probeCounter = 0;
  const gatedPort: GraphCommandPort = {
    session: rawPort.session,
    execute(command, context) {
      const bundledBase = state.bundledBase;
      if (
        !portTrustedBundled &&
        state.callerSession &&
        state.unitHost !== undefined &&
        bundledBase !== undefined &&
        typeof Reflect.get(state.raw, "executeStatement", state.raw) ===
          "function" &&
        typeof Reflect.get(bundledBase, "executeStatement", bundledBase) ===
          "function" &&
        !isSavepointlessSession(state.raw) &&
        !isSavepointlessSession(bundledBase)
      ) {
        probeCounter += 1;
        return executeSavepointGuardedCustomCommand(
          carrier,
          rawPort,
          command,
          context,
          probeCounter,
        );
      }
      return executeGatedCall(
        carrier,
        "commands.execute",
        "effect",
        () => rawPort.execute(command, context),
        undefined,
        false,
        undefined,
        portTrustedBundled,
      ) as ReturnType<GraphCommandPort["execute"]>;
    },
  };
  if (portTrustedBundled && isBundledCommandsExecute(rawPort.execute)) {
    markBundledCommandsExecute(gatedPort.execute);
  }
  carryGraphCommandPortSessionMetadata(rawPort, gatedPort);
  GATED_PORT_RAW.set(gatedPort, rawPort);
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

function createGatedSubObject(
  carrier: GatedCarrier,
  subObject: object,
  memberName: string,
): object {
  const shell = Object.create(Reflect.getPrototypeOf(subObject)) as object;
  const wrapped = new Proxy(shell, {
    get(_target, property) {
      const value: unknown = Reflect.get(subObject, property, subObject);
      if (typeof value !== "function") return value;
      const qualified = `${memberName}.${String(property)}`;
      const memberTrustedBundled = isSubObjectMemberTrustedBundled(
        carrier[GATE_STATE],
        memberName,
        property,
        value,
      );
      const statementKind = classifySubObjectMember(
        memberTrustedBundled,
        memberName,
        property,
      );
      return (...args: readonly unknown[]) =>
        executeGatedCall(
          carrier,
          qualified,
          statementKind,
          () => Reflect.apply(value, subObject, args),
          undefined,
          false,
          undefined,
          memberTrustedBundled,
        );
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

function registerGatedAtomicPrograms(
  gated: TransactionBackend,
  carrier: GatedCarrier,
  raw: TransactionBackend,
  eligibilityTarget: TransactionBackend = raw,
): void {
  const sqlBatchExecutor =
    resolveRegisteredAtomicSqlBatchExecutor(eligibilityTarget) === undefined ?
      undefined
    : resolveRegisteredAtomicSqlBatchExecutor(raw);
  if (sqlBatchExecutor !== undefined) {
    const gatedBatchExecutor: AtomicSqlBatchExecutor = <TRow>(
      statements: Parameters<AtomicSqlBatchExecutor>[0],
    ): Promise<readonly (readonly TRow[])[]> =>
      executeGatedCall(
        carrier,
        "atomicSqlProgram.executeAtomicBatch",
        "effect",
        () => sqlBatchExecutor<TRow>(statements),
        undefined,
        true,
      ) as Promise<readonly (readonly TRow[])[]>;
    registerAtomicSqlProgram(gated, {
      executeAtomicBatch: gatedBatchExecutor,
    });
  }

  const profile =
    resolveAtomicMutationPrograms(eligibilityTarget) === undefined ? undefined
    : resolveAtomicMutationPrograms(raw);
  if (profile !== undefined) {
    const wrappedProfile = Object.create(Object.prototype) as Record<
      string,
      unknown
    >;
    for (const [key, value] of Object.entries(profile)) {
      if (typeof value === "function") {
        const fn = value as (...args: readonly unknown[]) => unknown;
        const wrapped = (...args: readonly unknown[]) =>
          executeGatedCall(
            carrier,
            `atomicMutationProgram.${key}`,
            "effect",
            () => Reflect.apply(fn, profile, args),
            undefined,
            true,
          );
        const descriptors = Object.getOwnPropertyDescriptors(fn);
        for (const property of Reflect.ownKeys(descriptors)) {
          if (
            property === "length" ||
            property === "name" ||
            property === "prototype"
          ) {
            continue;
          }
          const descriptor = descriptors[property as keyof typeof descriptors];
          if (descriptor !== undefined) {
            Object.defineProperty(wrapped, property, descriptor);
          }
        }
        wrappedProfile[key] = wrapped;
      } else {
        wrappedProfile[key] = value;
      }
    }
    registerAtomicMutationPrograms(
      gated,
      wrappedProfile as AtomicMutationProgramRegistration,
    );
  }
}

function resolveRawCleanup(
  member: PropertyKey,
  firstArgument: unknown,
  native: NativeTransactionState,
): Readonly<{ kind: "rollback" | "release" }> | undefined {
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

function getBoundCache(carrier: GatedCarrier): Record<string, unknown> {
  let cache = carrier[GATE_BOUND_CACHE];
  if (cache === undefined) {
    cache = Object.create(null) as Record<string, unknown>;
    carrier[GATE_BOUND_CACHE] = cache;
  }
  return cache;
}

function bindBundledRawMethod(carrier: GatedCarrier, key: string): unknown {
  const cache = getBoundCache(carrier);
  if (key in cache) return cache[key];
  const target = carrier[GATE_RAW];
  const rawValue: unknown = Reflect.get(target, key, target);
  if (typeof rawValue !== "function") {
    cache[key] = rawValue;
    return rawValue;
  }
  const fn = rawValue as (...fnArguments: readonly unknown[]) => unknown;
  const native = carrier[GATE_STATE].native;
  const bound = (...args: readonly unknown[]) => {
    const statementKind = classifyRawCall(key, args[0]);
    const cleanup = resolveRawCleanup(key, args[0], native);
    return executeGatedMethod(
      carrier,
      key,
      statementKind,
      fn,
      target,
      args,
      cleanup,
    );
  };
  cache[key] = bound;
  return bound;
}

function bindBundledMemberMethod(
  carrier: GatedCarrier,
  key: string,
  statementKind: StatementKind,
): unknown {
  const cache = getBoundCache(carrier);
  if (key in cache) return cache[key];
  const target = carrier[GATE_RAW];
  const rawValue: unknown = Reflect.get(target, key, target);
  if (typeof rawValue !== "function") {
    cache[key] = rawValue;
    return rawValue;
  }
  const fn = rawValue as (...fnArguments: readonly unknown[]) => unknown;
  const bound = (...args: readonly unknown[]) =>
    executeGatedMethod(
      carrier,
      key,
      statementKind,
      fn,
      target,
      args,
      undefined,
    );
  if (
    (key === "compareAndSetNode" || key === "updateNodeSet") &&
    isBundledNodeSetUpdateMember(fn)
  ) {
    markBundledNodeSetUpdateMember(bound);
  }
  if (key === "claimEdgeCardinalityGuarded" && isBundledGuardedEdgeClaim(fn)) {
    markBundledGuardedEdgeClaim(bound);
  }
  registerAdmittedNodeInsertMember(key, bound, fn);
  cache[key] = bound;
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
            return Reflect.get(this[GATE_RAW], name, this[GATE_RAW]) as unknown;
          },
        });
        break;
      }
      case "commands": {
        Object.defineProperty(proto, name, {
          enumerable: true,
          configurable: true,
          get(this: GatedCarrier) {
            let cachedPort = this[GATE_COMMANDS_CACHE];
            if (cachedPort === undefined) {
              const rawPort = Reflect.get(
                this[GATE_RAW],
                name,
                this[GATE_RAW],
              ) as GraphCommandPort | undefined;
              if (rawPort === undefined) return;
              cachedPort = createGatedCommandPort(this, rawPort);
              this[GATE_COMMANDS_CACHE] = cachedPort;
            }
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
            const rawSub: unknown = Reflect.get(
              this[GATE_RAW],
              name,
              this[GATE_RAW],
            );
            if (typeof rawSub !== "object" || rawSub === null) return rawSub;
            let map = this[GATE_SUB_OBJECT_CACHE];
            if (map === undefined) {
              map = new Map();
              this[GATE_SUB_OBJECT_CACHE] = map;
            }
            let wrapped = map.get(name);
            if (wrapped === undefined) {
              wrapped = createGatedSubObject(this, rawSub, name);
              map.set(name, wrapped);
            }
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
      property === GATE_COMMANDS_CACHE ||
      property === GATE_SUB_OBJECT_CACHE
    ) {
      return Object.hasOwn(ownerCarrier, property) ?
          Reflect.get(ownerCarrier, property)
        : Reflect.get(carrier, property);
    }
    if (typeof property === "symbol") return value;
    const memberClass = classifyMember(property);
    if (memberClass === "identity") return value;
    if (memberClass === "commands") {
      if (typeof value !== "object" || value === null) return value;
      let cached = ownerCarrier[GATE_COMMANDS_CACHE];
      if (cached === undefined) {
        cached = createGatedCommandPort(
          ownerCarrier,
          value as GraphCommandPort,
        );
        ownerCarrier[GATE_COMMANDS_CACHE] = cached;
      }
      return cached;
    }
    if (memberClass === "sub-object") {
      if (typeof value !== "object" || value === null) return value;
      let map = ownerCarrier[GATE_SUB_OBJECT_CACHE];
      if (map === undefined) {
        map = new Map();
        ownerCarrier[GATE_SUB_OBJECT_CACHE] = map;
      }
      let wrapped = map.get(property);
      if (wrapped === undefined) {
        wrapped = createGatedSubObject(ownerCarrier, value, String(property));
        map.set(property, wrapped);
      }
      return wrapped;
    }
    if (typeof value !== "function") return value;
    const fn = value as (...args: readonly unknown[]) => unknown;
    if (memberClass === "raw") {
      return (...args: readonly unknown[]) => {
        const statementKind = classifyRawCall(property, args[0]);
        const cleanup = resolveRawCleanup(property, args[0], state.native);
        return executeGatedCall(
          ownerCarrier,
          property,
          statementKind,
          () => Reflect.apply(fn, raw, args),
          cleanup,
          false,
        );
      };
    }
    const isInsertReceiptMember = NODE_INSERT_RECEIPT_MEMBERS.has(property);
    const memberTrustedBundled = isMemberTrustedBundled(state, property, fn);
    const statementKind: StatementKind =
      memberTrustedBundled ? memberClass : "effect";
    const wrappedFunction = (...args: readonly unknown[]) =>
      executeGatedCall(
        ownerCarrier,
        property,
        statementKind,
        () => Reflect.apply(fn, raw, args),
        undefined,
        false,
        isInsertReceiptMember ?
          { member: fn, firstArgument: args[0] }
        : undefined,
        memberTrustedBundled,
      );
    if (isBundledNodeSetUpdateMember(fn)) {
      markBundledNodeSetUpdateMember(wrappedFunction);
    }
    if (isBundledGuardedEdgeClaim(fn)) {
      markBundledGuardedEdgeClaim(wrappedFunction);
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
  cleanup: Readonly<{ kind: "rollback" | "release" }> | undefined,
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
    NODE_INSERT_RECEIPT_MEMBERS.has(member) ?
      { member: fn, firstArgument: a0 }
    : undefined,
  );
}

const IN_PLACE_LAZY_GATE_HANDLER: LazyBackendGateHandler<GateState> = {
  wrapFunction(state, key, fn, target) {
    const memberClass = classifyMember(key);
    if (memberClass === "identity") return fn;
    const native = state.native;
    if (memberClass === "raw") {
      let onRejectRead: ((error: unknown) => never) | undefined;
      let onRejectControl: ((error: unknown) => never) | undefined;
      let onRejectEffect: ((error: unknown) => never) | undefined;
      let onFulfillEffect: ((resolved: unknown) => unknown) | undefined;
      return function gatedRaw(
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
        if (
          state.probeDispatchQuery !== undefined &&
          a0 === state.probeDispatchQuery
        ) {
          return invokeDirect(fn, target, argc, a0, a1, a2, rest);
        }
        const statementKind = classifyRawCall(key, a0);
        const cleanup = resolveRawCleanup(key, a0, native);
        if (
          cleanup !== undefined ||
          state.probePromise !== undefined ||
          native.doom.failure !== undefined ||
          native.engine.status !== "live" ||
          native.savepointFrames.length > 0
        ) {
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
                    handleStatementRejection(state, key, "read", false, error))
                : (onRejectControl ??= (error: unknown): never =>
                    handleStatementRejection(
                      state,
                      key,
                      "control",
                      false,
                      error,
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
          receiverHasOwner ? ownerOp : (
            (native.calls.activeRoot as OperationEffectOwner | undefined)
          );
        try {
          beginSyncFulfilledCapture();
          const result = invokeDirect(fn, target, argc, a0, a1, a2, rest);
          const syncFulfilled = endSyncFulfilledCapture(result);
          if (result === RESOLVED_VOID_PROMISE || syncFulfilled) {
            recordResolvedOutcome(state, key, "effect", undefined, targetOwner);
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
                  );
                  return resolved;
                }
              : (onFulfillEffect ??= (resolved: unknown): unknown => {
                  recordResolvedOutcome(
                    state,
                    key,
                    "effect",
                    resolved,
                    native.calls.activeRoot as OperationEffectOwner | undefined,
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
                    ownerOp,
                  )
              : (onRejectEffect ??= (error: unknown): never =>
                  handleStatementRejection(
                    state,
                    key,
                    "effect",
                    false,
                    error,
                    native.calls.activeRoot as OperationEffectOwner | undefined,
                  )),
            );
          }
          recordResolvedOutcome(state, key, "effect", result, targetOwner);
          return result;
        } catch (syncError) {
          clearSyncFulfilledCapture();
          handleStatementRejection(
            state,
            key,
            "effect",
            false,
            syncError,
            targetOwner,
          );
        }
      };
    }
    if (memberClass === "read" || memberClass === "control") {
      let onReject: ((error: unknown) => never) | undefined;
      return function gatedReadOrControl(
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
        if (
          state.probePromise !== undefined ||
          native.doom.failure !== undefined ||
          native.engine.status !== "live" ||
          native.savepointFrames.length > 0
        ) {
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
                )),
            );
          }
          return result;
        } catch (syncError) {
          clearSyncFulfilledCapture();
          handleStatementRejection(state, key, memberClass, false, syncError);
        }
      };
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
      const argc = arguments.length;
      const rest =
        argc > 3 ?
          // eslint-disable-next-line prefer-rest-params -- avoid rest-array allocation on the 0-3 arg hot path
          (Array.prototype.slice.call(arguments) as unknown[])
        : undefined;
      if (
        state.probePromise !== undefined ||
        native.doom.failure !== undefined ||
        native.engine.status !== "live" ||
        native.savepointFrames.length > 0
      ) {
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
        receiverHasOwner ? ownerOp : (
          (native.calls.activeRoot as OperationEffectOwner | undefined)
        );
      try {
        beginSyncFulfilledCapture();
        const result = invokeDirect(fn, target, argc, a0, a1, a2, rest);
        const syncFulfilled = endSyncFulfilledCapture(result);
        if (
          result === RESOLVED_VOID_PROMISE ||
          (syncFulfilled && !canResolveNoChange)
        ) {
          recordResolvedOutcome(state, key, "effect", undefined, targetOwner);
          return result;
        }
        if (result instanceof Promise) {
          return result.then(
            receiverHasOwner ?
              (resolved: unknown) => {
                recordResolvedOutcome(state, key, "effect", resolved, ownerOp);
                return resolved;
              }
            : (onFulfill ??= (resolved: unknown): unknown => {
                recordResolvedOutcome(
                  state,
                  key,
                  "effect",
                  resolved,
                  native.calls.activeRoot as OperationEffectOwner | undefined,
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
                  native.calls.activeRoot as OperationEffectOwner | undefined,
                )),
          );
        }
        recordResolvedOutcome(state, key, "effect", result, targetOwner);
        return result;
      } catch (syncError) {
        clearSyncFulfilledCapture();
        handleStatementRejection(
          state,
          key,
          "effect",
          false,
          syncError,
          targetOwner,
          isInsertReceiptMember ? { member: fn, firstArgument: a0 } : undefined,
        );
      }
    };
    if (
      (key === "compareAndSetNode" || key === "updateNodeSet") &&
      isBundledNodeSetUpdateMember(fn)
    ) {
      markBundledNodeSetUpdateMember(bound);
    }
    if (
      key === "claimEdgeCardinalityGuarded" &&
      isBundledGuardedEdgeClaim(fn)
    ) {
      markBundledGuardedEdgeClaim(bound);
    }
    registerAdmittedNodeInsertMember(key, bound, fn);
    return bound;
  },
  wrapObject(state, key, value) {
    if (key === "commands") {
      const carrier: GatedCarrier = {
        [GATE_RAW]: state.raw,
        [GATE_STATE]: state,
        [GATE_OWNER_OP]: undefined,
      };
      return createGatedCommandPort(carrier, value as GraphCommandPort);
    }
    if (key === "catalog" || key === "lineage" || key === "recordedTime") {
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
  unitHost?: GateUnitHost,
): Engine {
  const existingLazyState = getAttachedLazyBackendGateState(raw) as
    GateState | undefined;
  if (existingLazyState?.native === native) {
    return raw;
  }
  const existingCarrier = raw as unknown as Partial<GatedCarrier>;
  if (existingCarrier[GATE_STATE]?.native === native) {
    return raw;
  }
  const trustedBundled = isBundledTransactionBackend(raw);
  const state: GateState = {
    raw,
    native,
    trustedBundled,
    bundledBase: resolveBundledBase(raw, trustedBundled),
    unitHost,
    callerSession: false,
    probePromise: undefined,
    probeDispatchQuery: undefined,
  };

  if (!trustedBundled) {
    return wrapCustomTransactionWithProxy(raw, state);
  }

  // Fast in-place path for bundled lazy transaction backends without registered
  // atomic programs (100% of SQLite transactions): attaches the state and
  // singleton handler directly to the lazy target with zero wrapper objects,
  // zero per-transaction handler closures, and zero WeakMap copies.
  if (
    existingLazyState === undefined &&
    resolveRegisteredAtomicSqlBatchExecutor(raw) === undefined &&
    resolveAtomicMutationPrograms(raw) === undefined &&
    attachLazyBackendGate(raw, state, IN_PLACE_LAZY_GATE_HANDLER)
  ) {
    return raw;
  }

  const proto = buildBundledGatePrototype(raw);
  const gated = Object.create(proto) as Engine & GatedCarrier;
  gated[GATE_RAW] = raw;
  gated[GATE_STATE] = state;
  gated[GATE_OWNER_OP] = undefined;
  gated[GATE_COMMANDS_CACHE] = undefined;
  gated[GATE_SUB_OBJECT_CACHE] = undefined;
  gated[GATE_BOUND_CACHE] = undefined;

  TRUSTED_BUNDLED_TARGETS.add(gated);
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
    const derived = Object.create(gated) as Engine & GatedCarrier;
    derived[GATE_RAW] = source[GATE_RAW];
    derived[GATE_STATE] = source[GATE_STATE];
    derived[GATE_OWNER_OP] = ownerOp;
    derived[GATE_COMMANDS_CACHE] = undefined;
    derived[GATE_SUB_OBJECT_CACHE] = undefined;
    derived[GATE_BOUND_CACHE] = undefined;
    bound = derived;
  } else {
    const ownerCarrier: GatedCarrier = {
      [GATE_RAW]: attachedLazyState.raw,
      [GATE_STATE]: attachedLazyState,
      [GATE_OWNER_OP]: ownerOp,
    };
    const boundMethodCache = new Map<PropertyKey, unknown>();
    const shell = Object.create(Reflect.getPrototypeOf(gated)) as Engine;
    bound = new Proxy(shell, {
      get(_target, property) {
        if (property === "commands") {
          let cachedPort = ownerCarrier[GATE_COMMANDS_CACHE];
          if (cachedPort === undefined) {
            const gatedPort: unknown = Reflect.get(gated, property, gated);
            if (typeof gatedPort !== "object" || gatedPort === null) {
              return gatedPort;
            }
            const rawPort = (GATED_PORT_RAW.get(gatedPort) ??
              gatedPort) as GraphCommandPort;
            cachedPort = createGatedCommandPort(ownerCarrier, rawPort);
            ownerCarrier[GATE_COMMANDS_CACHE] = cachedPort;
          }
          return cachedPort;
        }
        if (
          property === "catalog" ||
          property === "lineage" ||
          property === "recordedTime"
        ) {
          let map = ownerCarrier[GATE_SUB_OBJECT_CACHE];
          if (map === undefined) {
            map = new Map();
            ownerCarrier[GATE_SUB_OBJECT_CACHE] = map;
          }
          let wrapped = map.get(property);
          if (wrapped === undefined) {
            const gatedSub: unknown = Reflect.get(gated, property, gated);
            if (typeof gatedSub !== "object" || gatedSub === null) {
              return gatedSub;
            }
            const rawSub = GATED_PORT_RAW.get(gatedSub) ?? gatedSub;
            wrapped = createGatedSubObject(ownerCarrier, rawSub, property);
            map.set(property, wrapped);
          }
          return wrapped;
        }
        const value: unknown = Reflect.get(gated, property, gated);
        if (typeof value !== "function") return value;
        let cached = boundMethodCache.get(property);
        if (cached === undefined) {
          const fn = value as (...fnArguments: readonly unknown[]) => unknown;
          cached = (...args: readonly unknown[]) =>
            Reflect.apply(fn, ownerCarrier, args);
          boundMethodCache.set(property, cached);
        }
        return cached;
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
  if (TRUSTED_BUNDLED_TARGETS.has(gated) || attachedLazyState !== undefined) {
    TRUSTED_BUNDLED_TARGETS.add(bound);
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
  }
  return bound;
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
export function markGateSessionCallerOwned(target: object): void {
  const gateState = resolveGateStateInChain(target);
  if (gateState !== undefined) {
    gateState.callerSession = true;
  }
}

/**
 * Whether `target.insertNodeIfAbsent` may be invoked without a pre-read
 * existence probe: true outside a caller-facing transaction session (where no
 * enclosing caller transaction can be doomed) and true inside one when the
 * underlying gated backend's `insertNodeIfAbsent` is the bundled member.
 */
export function isBundledInsertNodeIfAbsentMember(target: object): boolean {
  const gateState = resolveGateStateInChain(target);
  if (gateState === undefined || gateState.trustedBundled) return true;
  if (!gateState.callerSession) return true;
  const member: unknown = Reflect.get(
    gateState.raw,
    "insertNodeIfAbsent",
    gateState.raw,
  );
  return isMemberTrustedBundled(gateState, "insertNodeIfAbsent", member);
}
