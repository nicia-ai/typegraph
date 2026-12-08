/**
 * Operation-scoped statement targets: how a statement reaches a transaction.
 *
 * Store code (everything outside `src/backend`, the engine) never holds the
 * engine's transaction type. Where a transaction is opened or joined it
 * receives a {@link StoreTransactionBackend}: identity and SQL compilation,
 * no statement member. A statement inside a transaction is issued only
 * through an {@link OperationBackend}, and a Store function that issues
 * statements declares its target as one (or as {@link StatementBackend},
 * which also admits the pooled root).
 *
 * The path has two steps, each a value handed down explicitly and never
 * looked up from the object a caller happens to hold:
 *
 * - **Session.** Where a Store opens or joins a transaction it opens a
 *   {@link TransactionSession}: that transaction as this binding holds it
 *   ({@link openTransactionSession}, or {@link openBoundTransactionSession}
 *   where the binding builds a statement surface over the transaction).
 *   Where it opens a transaction on a root, {@link openRootTransaction}
 *   hands it the one session of that transaction: the session a backend
 *   layer opened itself (recorded capture's overlay, bound over the capture
 *   surface), or one opened over what the root handed out. A transaction
 *   context carries its session to privileged internals on its runtime
 *   ({@link transactionRuntimeSession}).
 * - **Operation.** Each public Store call inside the transaction enters one
 *   {@link Operation} of that session when it executes: {@link enterOperation}
 *   from a session the caller holds, {@link enterTransactionOperation} from a
 *   transaction context, {@link enterTargetOperation} for a target arriving
 *   through a public signature (a transaction there joins as a binding of
 *   its own). The operation carries the handle its statements go through;
 *   work the call composes runs under the same operation.
 *
 * The other mints are narrower: {@link scopeWriteFrameTarget}
 * is the write executor's mint for the target it hands row work, and the
 * boundary mints ({@link storeSchemaWriteTransaction},
 * {@link storeCommitSchemaVersionWithPreflight},
 * {@link storeSetActiveVersionWithPreflight},
 * {@link storeAdoptSchemaWriteTransaction}) grant a specialised
 * (schema-write or preflight) transaction at the engine member that opens
 * it. No other function produces a handle, so every call path into
 * statement work is visible at a mint. `tests/operation-scope-ratchet.test.ts`
 * also scans Store code for any value still typed as the engine transaction:
 * the declarations whose type the public API spells are listed there, and
 * nothing else may appear.
 *
 * The backend brand is a phantom over the write gateway
 * (`src/backend/transaction-gateway.ts`): a session holds its gateway's
 * session layer, and an operation hands out the call layer its root call
 * binds over it, one object per root call that every operation of the call
 * shares. Both are derived through `derive-backend.ts`, so the layers above
 * still discriminate a root from a transaction with `"transaction" in
 * target`, and Store state not carried by a session or its native
 * transaction but keyed by a target's identity (a merge apply's composition
 * frames) keys by the session backend the layers dispatch to
 * (`gatewaySessionBackend`), not by a call's layer. An {@link Operation} is
 * a separate small value that CARRIES the handle and its session, not a
 * replacement for the handle.
 *
 * Only this module may produce an {@link OperationScoped} value. The brand key
 * is a declared-only unique symbol that is not exported, so no other module
 * can spell it: building a branded value from an object literal, a computed
 * key, `satisfies` or a module augmentation is a type error. TypeScript
 * cannot refuse an assertion to a subtype, so the remaining routes (`as`,
 * `as never`, a generic instantiated to the brand, a type predicate, an
 * overload, `declare`, a widened consumer) are found by the checker-backed
 * scan in `tests/operation-scope-ratchet.test.ts`, which identifies the brand
 * by this key rather than by a type name and pins its sites in `src` to the
 * mints below. ESLint's `OPERATION_BRAND_RESTRICTIONS` reports the
 * spellings a selector can see before the test runs.
 */
import { isCaptureOverrideTable } from "../backend/capture-override-context";
/* eslint-disable no-restricted-syntax -- the statement facades' overlays and session capture tables derive the session's or operation's own backend */
import {
  deriveBackend,
  isBackendDerivedFrom,
  registerInheritedBackendBrand,
} from "../backend/derive-backend";
/* eslint-enable no-restricted-syntax */
import type {
  CapabilityAttestation,
  CaptureKey,
  CaptureOverrideTable,
  ChargeSink,
  DispatchKey,
  EffectMark,
  ExactKeys,
  GenerationKind,
  GenerationOwner,
  GenerationView,
  KernelOperation,
  KernelSession,
  NetEffect,
  OverrideTable,
} from "../backend/kernel/api";
import {
  isEngineSavepointBinding,
  resolveBoundTransactionHandle,
  usesObservedAdoptionInterval,
} from "../backend/native-transaction-handle";
import { bindRootDispatchBackend } from "../backend/root-dispatch-backend";
import {
  executeOwnedSavepointCleanup,
  type SavepointDecision,
} from "../backend/session-savepoint";
import { asControlSql } from "../backend/statement-class";
import {
  enclosingEngineSavepoint,
  type EstablishedSavepoint,
  pendingSavepointUnitFailure,
  recordSavepointUnitFailure,
} from "../backend/statement-failure-evidence";
import {
  assertCaptureTable,
  overrideTableMembers,
} from "../backend/statement-members";
import {
  dispatch,
  hasStatement,
  type LegacyStatementSource,
  type StatementSource,
} from "../backend/statements";
import {
  bindGatewayCharge,
  deriveTransactionGateway,
  type GatewayBeforeDispatchSlot,
  type GatewayLiveness,
  gatewaySessionBackend,
  isDerivedFromGatewayCallLayer,
  isPromiseLike,
  isSameSessionBackend,
} from "../backend/transaction-gateway";
import type {
  AdapterBackend,
  AdoptedSchemaWriteTransaction,
  BackendIdentity,
  GraphBackend,
  SchemaCommitPreflightBackend,
  SchemaWriteTransactionBackend,
  SqlCompilationBackend,
  TransactionBackend,
} from "../backend/types";
import {
  CompilerInvariantError,
  ConfigurationError,
  TransactionClosedError,
  TransactionDoomedError,
} from "../errors";
import { sql as portableSql } from "../query/sql-fragment";
import {
  asCompiledStatementSql,
  type CompiledStatementSql,
} from "../query/sql-intent";
import { typeGraphGlobalSymbol } from "../utils/global-symbol";
import {
  failStoreStep,
  recordStoreOnlyEffect,
  rootCallCharge,
  STORE_KERNEL,
  storeGenerationStatements,
} from "./kernel-binding";
import {
  assertNativeTransactionLive,
  closeNativeTransactionCalls,
  doomNativeTransaction,
  isNativeTransactionEnding,
  type NativeTransactionState,
  releaseNativeTransactionWork,
  resolveNativeTransactionState,
} from "./native-transaction-state";
import type { ManagedWriteState } from "./operations/managed-write-state";
import type { GraphWriteLock } from "./recorded-capture/clock";
import type { RecordedSessionState } from "./recorded-capture/session-state";
import { nativeTransactionStartRefusal } from "./root-savepoint-units";
import { TRANSACTION_RUNTIME, type TransactionRuntime } from "./types";

declare const TRANSACTION_RUNTIME_HANDLE: unique symbol;

/** @internal A transaction context's opaque runtime port. */
export type TransactionRuntimeHandle = Readonly<{
  [TRANSACTION_RUNTIME_HANDLE]: true;
}>;

/** Erases a transaction runtime to its published handle. */
export function transactionRuntimeHandle(
  runtime: Readonly<{ backend: StoreTransactionBackend }>,
): TransactionRuntimeHandle {
  // STORE-RUNTIME-handle-spec.md §2: preserve the runtime object's shape behind the handle.
  return runtime as unknown as TransactionRuntimeHandle;
}

/** The one read of a transaction context's runtime port. */
export function transactionRuntime<Runtime = TransactionRuntime>(
  transaction: Readonly<{ [TRANSACTION_RUNTIME]?: TransactionRuntimeHandle }>,
): Runtime | undefined {
  const handle = transaction[TRANSACTION_RUNTIME];
  // STORE-RUNTIME-handle-spec.md §2: widen only in this one owner.
  return handle as unknown as Runtime | undefined;
}

// Declared only and never exported: the brand cannot be spelled outside this
// module. The ratchet test asserts both properties.
declare const OPERATION_SCOPED: unique symbol;

// Declared only and never exported, like the brand key: the phantom that
// records a specialised Store transaction's engine type cannot be read,
// spelled or produced outside this module.
declare const ENGINE_TRANSACTION: unique symbol;

/**
 * `T` as handed out by an operation mint. A handle to a specialised engine
 * transaction also carries its {@link EngineRecord}, so the specialisation
 * stays a privilege at the handle too: an ordinary handle is not assignable
 * to `OperationScoped<SchemaCommitPreflightBackend>` even though, member for
 * member, the preflight target is an ordinary transaction.
 */
export type OperationScoped<T extends object> = T &
  Readonly<{ [OPERATION_SCOPED]: "operation" }> &
  EngineRecordOf<T>;

/** A transaction backend that has passed through an operation mint. */
export type OperationBackend = OperationScoped<TransactionBackend>;

/**
 * What a statement-issuing Store function accepts: a pooled root backend, or
 * a transaction backend that has passed through an operation mint.
 */
export type StatementBackend = GraphBackend | OperationBackend;

/**
 * A transaction as Store code receives it where the transaction is opened or
 * joined: its identity and SQL compilation, and no statement member. Inside a
 * transaction, Store code issues a statement only through an
 * {@link OperationBackend}, so a statement sent on the raw transaction itself
 * is a type error.
 *
 * The engine's {@link TransactionBackend} (the public name, unchanged) is
 * assignable to the plain form, so a transaction a backend hands the Store
 * narrows to it without a conversion. The reverse direction exists only as
 * this module's mints.
 *
 * `Engine` names a SPECIALISED engine transaction: one with members the plain
 * transaction lacks, such as the schema-write transaction
 * ({@link SchemaWriteTransactionBackend}) or the schema-commit preflight
 * target ({@link SchemaCommitPreflightBackend}). A mint hands back a handle to
 * THAT type, so a specialisation is a privilege: it reaches DDL. It is
 * therefore recorded in a REQUIRED phantom ({@link EngineEvidence}) under a
 * module-private key that no value has and no other module can spell. No
 * engine transaction is assignable to a specialised form, so annotating an
 * ordinary transaction callback with one is a type error. The only callbacks
 * that receive one are those passed to the members this module's boundary
 * mints return ({@link storeSchemaWriteTransaction},
 * {@link storeCommitSchemaVersionWithPreflight},
 * {@link storeSetActiveVersionWithPreflight}), and the transaction
 * {@link storeAdoptSchemaWriteTransaction}'s member adopts: the engine members
 * that actually open the specialised transaction.
 */
export type StoreTransactionBackend<
  Engine extends TransactionBackend = TransactionBackend,
> = Readonly<BackendIdentity & SqlCompilationBackend & EngineEvidence<Engine>>;

/**
 * The phantom a specialised {@link StoreTransactionBackend}, or a handle to a
 * specialised engine transaction, carries: the engine transaction it is.
 * Required, so no value lacking it — every value outside this module's mints
 * — satisfies it.
 */
type EngineRecord<Engine extends TransactionBackend> = Readonly<{
  [ENGINE_TRANSACTION]: Engine;
}>;

/**
 * The {@link EngineRecord} `T` carries: one when `T` is an engine
 * transaction with members the plain {@link TransactionBackend} lacks,
 * nothing for the plain transaction, the root, or a statement fragment.
 */
type EngineRecordOf<T> =
  [T] extends [GraphBackend] ? unknown
  : [T] extends [TransactionBackend] ?
    [Exclude<keyof T, keyof TransactionBackend>] extends [never] ?
      unknown
    : EngineRecord<T>
  : unknown;

/**
 * The {@link EngineRecord} a Store transaction must carry to be named as
 * `Engine`: none for the plain {@link TransactionBackend} alone, and one for
 * every other engine type — one with a member the plain transaction lacks,
 * one that only narrows a member, and the pooled root's type, whose
 * `transaction` member no transaction has. Every session and operation
 * specialisation is opened from a Store transaction of its engine type
 * ({@link openTransactionSession}), so an engine type exempt here could be
 * named onto an ordinary transaction through that mint's type argument.
 * Stricter than {@link EngineRecordOf}, which describes a handle, where the
 * root (or a root-or-handle union) is honestly what the value is.
 */
type EngineEvidence<Engine extends TransactionBackend> =
  [TransactionBackend] extends [Engine] ?
    [Exclude<keyof Engine, keyof TransactionBackend>] extends [never] ?
      unknown
    : EngineRecord<Engine>
  : EngineRecord<Engine>;

// ---------------------------------------------------------------------------
// Sessions and operations
// ---------------------------------------------------------------------------

// Module-private runtime keys: no other module can read a session's
// transaction, build a session or an operation from a literal, or tell an
// operation from a root backend except through the functions below.
const SESSION_LIFETIME: unique symbol = typeGraphGlobalSymbol(
  "transaction-view-lifetime-v1",
);
const SESSION_CALLBACK: unique symbol = typeGraphGlobalSymbol(
  "transaction-callback-end-v1",
);
const SESSION_TRANSACTION: unique symbol = Symbol("typegraph.session");
const OPERATION_SESSION: unique symbol = Symbol("typegraph.operation");
const mintedOperations = new WeakMap<object, Operation>();
registerInheritedBackendBrand(mintedOperations);

// eslint-disable-next-line no-restricted-syntax -- The predicate is backed by the mint-owned map and cannot forge an Operation.
function isOperation(source: object): source is Operation {
  return mintedOperations.has(source);
}
const SESSION_CONTROL: unique symbol = Symbol("typegraph.sessionControl");
const OPERATION_ROOT: unique symbol = Symbol("typegraph.operationRoot");
const OPERATION_CAPTURE_COUNT: unique symbol = Symbol(
  "typegraph.operationCaptureCount",
);
const OPERATION_UNITS: unique symbol = Symbol("typegraph.operationUnits");
const OPERATION_SINCE: unique symbol = Symbol("typegraph.operationSince");
const OPERATION_FAIL_SINCE: unique symbol = Symbol(
  "typegraph.operationFailSince",
);
const OPERATION_PARENT: unique symbol = Symbol("typegraph.operationParent");
const OPERATION_IN_FLIGHT: unique symbol = Symbol(
  "typegraph.operationInFlight",
);
const OPERATION_MARKS: unique symbol = Symbol("typegraph.operationMarks");
const OPERATION_BINDINGS: unique symbol = Symbol("typegraph.operationBindings");
const OPERATION_SURFACE: unique symbol = Symbol("typegraph.operationSurface");
const SESSION_KERNEL: unique symbol = Symbol("typegraph.sessionKernel");
const SESSION_UNBRACKETED: unique symbol = Symbol(
  "typegraph.sessionUnbracketed",
);
const SESSION_ENDING: unique symbol = Symbol("typegraph.sessionEnding");
const OPERATION_KERNEL: unique symbol = Symbol("typegraph.operationKernel");
const OPERATION_KERNEL_SINCE: unique symbol = Symbol(
  "typegraph.operationKernelSince",
);
const OPERATION_KERNEL_OVERLAY: unique symbol = Symbol(
  "typegraph.operationKernelOverlay",
);

type KernelOverlay =
  | Readonly<{
      kind: "withOverrides";
      parent: Operation;
      table: OverrideTable;
      attestation: CapabilityAttestation;
    }>
  | Readonly<{ kind: "unoverlaid"; parent: Operation }>;

interface ResolvedKernelOperation {
  base: SessionKernelOperation;
  captureCount: number;
  operation: SessionKernelOperation;
  otherCaptures?: SessionKernelOperation[];
}

const resolvedKernelOperations = new WeakMap<
  Operation,
  ResolvedKernelOperation
>();

/** Session capture tables for each operation's no-retroactivity snapshot. */
const sessionCaptureTables = new WeakMap<TransactionSession, OverrideTable[]>();

/** Only capture-key overrides, after the session's capture-table validation. */
type CaptureSnapshotTable = Pick<OverrideTable, CaptureKey>;
const OPERATION_EXTENT_LAZY: unique symbol = Symbol(
  "typegraph.operationExtentLazy",
);
const OPERATION_BEFORE_DISPATCH: unique symbol = Symbol(
  "typegraph.operationBeforeDispatch",
);

/**
 * One native transaction as one Store binding opened or joined it: the value
 * every public write inside that transaction enters its {@link Operation}
 * from. Opened by {@link openTransactionSession} where the Store opens the
 * transaction (`store.transaction`, a write that opens its own) or joins one
 * (an adopted, recorded or evolved transaction), and handed down from there
 * as a value.
 *
 * Two Stores on one native transaction hold two sessions, one per binding:
 * every piece of state a session carries is state about the transaction
 * together with one Store's graph, tables and configuration, and pooling it
 * across Stores changes outcomes (`shared-native-transaction.ts`).
 *
 * What it carries today is the write executor's per-binding state: the graph
 * write locks its frames hold or are acquiring
 * ({@link GraphWriteLock}, see `write-transaction.ts`), and the managed
 * write state of the `store.transaction` attempt that opened it with the
 * schema fences it leased (`managed-write-state.ts`), and the recorded
 * capture scope or engine-native mutation witness bound to it
 * (`recorded-capture/session-state.ts`). It never hands out its
 * transaction; an operation entered from it does, as its statement surface
 * (`Operation.backend`) and as the undecorated holding beneath it
 * (`Operation.control`).
 *
 * State about the native transaction alone, shared by every binding of it,
 * is on {@link TransactionSession.native}, not on the session: which root
 * calls are running and which one holds a savepoint unit open, and the
 * savepoint-local state a unit restores (`savepoint-state.ts`).
 */
export type TransactionSession<
  Engine extends TransactionBackend = TransactionBackend,
> = OperationScoped<
  {
    /**
     * The gateway's session layer over what the session's operations
     * dispatch to: the transaction, or the statement surface
     * {@link openBoundTransactionSession} bound over it. Each root call
     * hands out its own call layer over it. Written only by this module (the
     * key is module-private), and only before the session reaches anyone but
     * its binder.
     */
    [SESSION_TRANSACTION]: OperationScoped<Engine>;
    /**
     * Whether the session's end handshake has begun: once it has, no kernel
     * call may start on the session ({@link kernelOperationOf},
     * {@link withKernelStep}), because nothing would end it. Never set yet:
     * no handshake ends a generation.
     */
    [SESSION_ENDING]: boolean;
  } & Readonly<{
    /**
     * The gateway's session layer over the transaction as the session holds
     * it, undecorated: what {@link Operation.control} binds over. The same
     * object as {@link SESSION_TRANSACTION}, unless the session was bound
     * over a statement surface.
     */
    [SESSION_CONTROL]: OperationScoped<Engine>;
    /**
     * The kernel generation this session is: opened with the session, over
     * its own gateway session layer, and never looked up by anything but the
     * session that carries it.
     */
    [SESSION_KERNEL]: KernelSession<OperationScoped<Engine>>;
    /**
     * The kernel calls of this session's root calls that no bracket
     * ({@link enterCall}) started: each started on its root's first
     * {@link kernelOperationOf}, and adopted out of this set by a bracket
     * that enters the root later.
     */
    [SESSION_UNBRACKETED]: Set<SessionKernelOperation>;
    /**
     * Graph write locks a still-running write frame on this session holds or
     * is still acquiring, by graph id: owned by `write-transaction.ts`.
     */
    heldGraphWriteLocks: Map<string, Promise<GraphWriteLock>>;
    /**
     * The managed write session and the schema-fence leases of this session,
     * read through `managedWriteState` from the operation a reader holds:
     * owned by `write-transaction.ts`.
     */
    managedWrite: ManagedWriteState;
    /**
     * The state every session of this session's native transaction shares
     * (`native-transaction-state.ts`): the same object for every binding
     * the engine recorded as running on that transaction, and one of the
     * session's own when it recorded none.
     */
    native: NativeTransactionState;
    /**
     * The exact driver handle the session's transaction was bound over (a
     * caller's transaction object, or a savepoint handle of it), as the
     * engine recorded it; `undefined` when it recorded none. While an engine
     * built over that same handle holds a savepoint unit open on it, every
     * operation of the session is refused (`root-savepoint-units.ts`).
     */
    boundHandle: object | undefined;
    /**
     * The engine savepoint unit the whole session runs inside, when it was
     * opened over a driver's nested transaction
     * (`enclosingEngineSavepoint`): established before any of the session's
     * work, so its rollback undoes everything the session did
     * ({@link failAtBoundary}).
     */
    enclosingUnit: EstablishedSavepoint | undefined;
    /**
     * The recorded-capture scope or engine-native mutation witness bound to
     * this session, read through `recordedSessionBinding` from the operation
     * a reader holds: owned by `recorded-capture.ts`.
     */
    recorded: RecordedSessionState;
  }>
>;

/**
 * One public Store call inside a transaction, a read or a write: the session
 * it belongs to and the operation-scoped handle its statements go through.
 * Entered by {@link enterOperation}, once per public call, when the call
 * executes; work the call composes (a nested write frame, a mutation set's
 * legs, a query's selective attempt and its fallback) runs under the same
 * operation rather than entering another.
 *
 * A call that another call composes through a public surface of its own
 * (merge apply's collection writes, say) is a CHILD: it is entered with its
 * parent operation, passed explicitly, and belongs to the parent's root call.
 * A savepoint unit is held by a root call, and a call of any other root is
 * refused while it is open ({@link enterOperation}).
 */
export type Operation<Engine extends TransactionBackend = TransactionBackend> =
  OperationScoped<
    {
      /**
       * On a root call: whether {@link enterCall} counted it as running on
       * its session and {@link exitCall} has not yet released it.
       */
      [OPERATION_IN_FLIGHT]: boolean;
      /**
       * On a root call: the savepoint units it holds open whose savepoint is
       * established, outermost first ({@link runOperationSavepointScope}).
       * Read on the root only.
       */
      [OPERATION_UNITS]: OperationUnit[] | undefined;
      /**
       * On a root call: how many effect-bearing statements its calls have
       * dispatched and seen settle, as the write gateway counted them
       * (`src/backend/transaction-gateway.ts`). Read on the root only.
       */
      [OPERATION_MARKS]: number;
      /**
       * On a root call: the gateway's call layer its operations dispatch
       * through, one per session gateway they reached, minted on first use
       * ({@link callStatementBinding}).
       */
      [OPERATION_BINDINGS]: OperationGatewayBinding[] | undefined;
      /**
       * On a root call: the kernel call of its extent, started by its bracket
       * ({@link enterCall}) or by the first {@link kernelOperationOf} that
       * reaches it. On a step's operation ({@link withKernelStep}): its step
       * call, which it was minted with. No other operation carries one, and
       * none carries a copy of its root's.
       */
      [OPERATION_KERNEL]: SessionKernelOperation | undefined;
      /**
       * On a root call: its kernel call's effect mark when that call started,
       * what the call's net effect is judged against when it ends
       * ({@link rootCallNet}). Written with {@link OPERATION_KERNEL}.
       */
      [OPERATION_KERNEL_SINCE]: EffectMark | undefined;
      /**
       * On a root call: whether a running {@link withOpenerExtent} bracket has
       * armed a deferred kernel call that no dispatch or
       * {@link kernelOperationOf} has started yet.
       */
      [OPERATION_EXTENT_LAZY]: boolean;
      /**
       * On a root call: mutable one-shot pre-dispatch hook slot shared by
       * every gateway call layer {@link callStatementBinding} binds for it.
       */
      [OPERATION_BEFORE_DISPATCH]: GatewayBeforeDispatchSlot | undefined;
    } & Readonly<{
      /**
       * Its root call's {@link OPERATION_MARKS} when this operation was
       * entered: what the boundary rule compares against when the call this
       * operation serves fails ({@link settleCall}).
       */
      [OPERATION_SINCE]: number;
      [OPERATION_FAIL_SINCE]: EffectMark | undefined;
      [OPERATION_KERNEL_OVERLAY]: KernelOverlay | undefined;
      [OPERATION_CAPTURE_COUNT]: number;
      [OPERATION_SESSION]: TransactionSession<Engine>;
      /**
       * The root call this operation belongs to: itself when it was entered
       * without a parent, its parent's root otherwise.
       */
      [OPERATION_ROOT]: Operation;
      /** The operation this one was entered as a child of, if any. */
      [OPERATION_PARENT]: Operation | undefined;
      backend: OperationScoped<Engine>;
      /**
       * The session's undecorated holding, as this operation holds it: the
       * transaction beneath the statement surface `backend` hands out, or
       * `backend` itself when the session was bound over none. The Store's
       * own control statements (a savepoint, a fence that bypasses row
       * capture, a recorded identity write) go through it, in the operation
       * the call entered.
       */
      control: OperationScoped<Engine>;
    }>
  >;

/**
 * A kernel call of a session's root call. Its scope's backend is the
 * session's gateway layer, an operation-scoped handle, never the raw
 * transaction beneath it.
 */
export type SessionKernelOperation = KernelOperation<
  OperationScoped<TransactionBackend>
>;

/**
 * One savepoint unit of a root call, from the moment its savepoint is
 * established until its scope settles: the root's
 * {@link OPERATION_MARKS} as it opened, and the savepoint its rollback
 * restores.
 */
type OperationUnit = Readonly<{
  marksAtOpen: number;
  savepoint: EstablishedSavepoint;
}>;

/** The exact failure already judged inside a still-open operation unit. */
const judgedUnitFailures = new WeakMap<OperationUnit, unknown>();

/** A session gateway and the call layer a root call bound over it. */
type OperationGatewayBinding = readonly [
  gateway: object,
  binding: OperationScoped<TransactionBackend>,
];

/**
 * Where a public Store call enters, a write (into the write executor) or a
 * read (a query terminal, a read member): the pooled root backend itself (a
 * root call allocates nothing), or an {@link Operation} of a transaction
 * session.
 */
export type OperationEntry = GraphBackend | StatementOperation;

/**
 * What a mint produced: an operation, a transaction surface an operation mint
 * branded, or a root backend. Every fence feeder holds one; a raw
 * `TransactionBackend` is none of them, so a parameter of this type is not a
 * raw statement target. C6b narrows it to `Operation` with the legacy arm.
 */
export type ScopedStatementSource =
  OperationEntry | OperationScoped<LegacyStatementSource>;

/**
 * Where a Store surface's calls enter from: the root backend, or the session
 * of the transaction the surface belongs to.
 */
export type EntryScope = GraphBackend | TransactionSession;

/**
 * The mint where a Store opens or joins a transaction: a new session for
 * `transaction` as this binding holds it.
 *
 * `Engine` names a specialised engine transaction (the schema-write
 * transaction, say) when `transaction` is the Store form of one; the
 * session's operations then hand out a handle to that type. Only the boundary
 * mints below produce such a Store form, so naming the specialisation here
 * grants nothing the caller did not already hold.
 */
export function openTransactionSession<
  Engine extends TransactionBackend = TransactionBackend,
>(transaction: StoreTransactionBackend<Engine>): TransactionSession<Engine> {
  return openSession(transaction, "caller", "adopted");
}

/**
 * {@link openTransactionSession}, opening its kernel generation as `owner`'s
 * and `kind`.
 */
function openSession<Engine extends TransactionBackend>(
  transaction: StoreTransactionBackend<Engine>,
  owner: GenerationOwner,
  kind: Exclude<GenerationKind, "autocommit">,
): TransactionSession<Engine> {
  const liveness: GatewayLiveness = {
    native: resolveNativeTransactionState(transaction),
    at: resolveBoundTransactionHandle(transaction),
  };
  const gateway = sessionGateway(transaction, liveness);
  /** G4's generation-owned statements run before any Operation exists. */
  function issueSessionGenerationStatement(
    query: CompiledStatementSql,
  ): Promise<void> {
    if (!hasStatement(gateway, "executeStatement"))
      throw new CompilerInvariantError(
        "Kernel unit statements are issued only on savepoint-capable sessions.",
      );
    return dispatch(gateway, "executeStatement", query);
  }
  /* eslint-disable no-restricted-syntax -- This module is the mint: a session over a transaction the Store opened or joined is built here and nowhere else. */
  const session = {
    [SESSION_TRANSACTION]: gateway,
    [SESSION_CONTROL]: gateway,
    [SESSION_KERNEL]: STORE_KERNEL.openGeneration(
      gateway,
      owner,
      kind,
      storeGenerationStatements(liveness.native, async (statement, cleanup) => {
        const query = asControlSql(
          asCompiledStatementSql(portableSql.raw(statement)),
        );
        if (cleanup === undefined) {
          await issueSessionGenerationStatement(query);
          return;
        }
        await executeOwnedSavepointCleanup(
          query,
          gateway,
          liveness.native,
          cleanup,
          async (ownedQuery) => issueSessionGenerationStatement(ownedQuery),
        );
      }),
    ),
    [SESSION_UNBRACKETED]: new Set<SessionKernelOperation>(),
    [SESSION_ENDING]: false,
    heldGraphWriteLocks: new Map<string, Promise<GraphWriteLock>>(),
    managedWrite: { writeSession: undefined, schemaFenceLeases: undefined },
    native: liveness.native,
    boundHandle: liveness.at,
    enclosingUnit:
      isEngineSavepointBinding(transaction) ?
        enclosingEngineSavepoint(liveness.native)
      : undefined,
    recorded: { binding: undefined, captureTarget: undefined },
  } as TransactionSession<Engine>;
  sessionCaptureTables.set(session, []);
  return session;
  /* eslint-enable no-restricted-syntax */
}

/**
 * The write gateway's session layer over `surface`, a session's statement
 * surface (`src/backend/transaction-gateway.ts`): what the session holds and
 * hands out in its place, so every statement an operation of the session
 * dispatches is classified, and refused once the session's native
 * transaction (`liveness`, the session's own) can no longer take it, at one
 * wrapper.
 */
function sessionGateway<Engine extends TransactionBackend>(
  surface: StoreTransactionBackend<Engine> | OperationScoped<Engine>,
  liveness: GatewayLiveness,
): OperationScoped<Engine> {
  /* eslint-disable no-restricted-syntax -- This module is the mint: the gateway over a session's own transaction is a handle of that session. */
  return deriveTransactionGateway(
    surface as unknown as Engine,
    liveness,
  ) as OperationScoped<Engine>;
  /* eslint-enable no-restricted-syntax */
}

/** What a session's gateway decides liveness from: the session's own facts. */
function sessionLiveness(session: TransactionSession): GatewayLiveness {
  return { native: session.native, at: session.boundHandle };
}

/**
 * Where a Store opens or joins a transaction whose writes go through a
 * capture table or a narrowed statement surface: the session, opened once
 * for the transaction as this binding holds it.
 *
 * `bind` receives the new session and the transaction the session holds.
 * An operation it enters hands out the transaction itself, so the opener's
 * own statements (those that must precede the surface, such as an isolation
 * check or a lock, and those it issues later on the undecorated transaction,
 * such as a capture flush or a pre-commit hook) go through that operation of
 * THIS session. `bind` sets up the surface the session's later operations
 * hand out itself, through the session's own mints
 * ({@link installSessionCaptureOverrides}, {@link narrowSessionSurface}), so
 * a refusal from either reaches the cleanup of whatever `bind` built before
 * it, and rejects; nothing that can refuse runs after `bind` returns.
 *
 * `Engine` is as for {@link openTransactionSession}: the session it opens is
 * that mint's, specialised only when `transaction` carries the evidence of
 * its specialisation.
 */
export async function openBoundTransactionSession<
  Binding,
  Engine extends TransactionBackend = TransactionBackend,
>(
  transaction: StoreTransactionBackend<Engine>,
  bind: (
    session: TransactionSession<Engine>,
    transaction: OperationScoped<Engine>,
  ) => Binding | Promise<Binding>,
): Promise<
  Readonly<{ session: TransactionSession<Engine>; binding: Binding }>
> {
  const session = openTransactionSession(transaction);
  try {
    const binding = await bind(session, session[SESSION_TRANSACTION]);
    return { session, binding };
  } finally {
    settledBoundSessions.add(session);
  }
}

// Module-private: only `withSessionOpener` puts an opener on a backend's
// `transaction` member, and only `openRootTransaction` reads one back.
const SESSION_OPENER: unique symbol = Symbol("typegraph.sessionOpener");

/**
 * A backend layer's own way to open a transaction for a Store: it opens the
 * transaction, opens the one session over it, and hands the Store that
 * session, bound over whatever statement surface the layer builds.
 */
export type SessionTransactionOpener = <T>(
  fn: (session: TransactionSession) => Promise<T>,
  options?: Parameters<GraphBackend["transaction"]>[1],
) => Promise<T>;

type SessionOpeningTransaction = GraphBackend["transaction"] &
  Readonly<{ [SESSION_OPENER]?: SessionTransactionOpener }>;

/**
 * Marks `transaction`, a backend layer's `transaction` member, as one whose
 * layer opens the session for the transaction it opens (recorded capture's
 * overlay): {@link openRootTransaction} then hands the Store that session
 * instead of opening a second one over the surface the member hands out.
 * Carried by the member function itself, so a derivation that overrides
 * `transaction` (and so opens its transaction some other way) carries none.
 */
export function withSessionOpener(
  transaction: GraphBackend["transaction"],
  opener: SessionTransactionOpener,
): GraphBackend["transaction"] {
  Object.defineProperty(transaction, SESSION_OPENER, { value: opener });
  return transaction;
}

/**
 * Narrows the statement surface `session`'s later operations hand out to
 * `surface`, a derivation of the surface it hands out now, and returns the
 * session. For a backend layer that opened the transaction with its session
 * ({@link openRootTransaction}) and guards the statements its caller issues
 * (the recorded read overlay's origin checks) before it hands the session on
 * through its own opener ({@link withSessionOpener}): the caller runs in that
 * one session, not in a second one opened over the guarded surface.
 * Operations entered before the narrowing keep the surface they hold; the
 * undecorated holding ({@link Operation.control}) is unchanged.
 *
 * Refuses a `surface` that is not derived from the current one through
 * `src/backend/derive-backend.ts`: anything else would drop the layers
 * beneath it, a capture surface among them. Refuses, with a
 * `CompilerInvariantError`, a `surface` built over a root call's write-gateway
 * layer (an operation's `backend`) above the current surface: every later
 * call's statements would be charged to that one call. Build it over the
 * session's own surface ({@link enterReadCall}). A call layer beneath the
 * current surface is not the narrowing's: a session opened over one root
 * call's handle (an evolved transaction adopts its schema-write call's) is
 * charged to that call already, before and after.
 */
export function narrowSessionSurface<Engine extends TransactionBackend>(
  session: TransactionSession<Engine>,
  surface: OperationScoped<Engine>,
): TransactionSession<Engine> {
  const current = gatewaySessionBackend(session[SESSION_TRANSACTION]);
  if (!isBackendDerivedFrom(surface, current)) {
    throw new TypeError(
      "A session's statement surface can only be narrowed to a derivation of it.",
    );
  }
  if (isDerivedFromGatewayCallLayer(surface, current)) {
    throw new CompilerInvariantError(
      "A session's statement surface cannot be narrowed to a derivation of one root call's write-gateway layer.",
    );
  }
  STORE_KERNEL.narrowSessionBackend(session[SESSION_KERNEL], surface);
  session[SESSION_TRANSACTION] = sessionGateway(
    surface,
    sessionLiveness(session),
  );
  return session;
}

/**
 * The mint where a Store opens a transaction on a root backend: `fn`
 * receives the one session of the transaction `root` opens. When `root`'s
 * `transaction` member opens a session of its own (recorded capture's
 * overlay, {@link withSessionOpener}), that session is the one; otherwise
 * the session opens here, over what the member hands out.
 */
export function openRootTransaction<T>(
  root: Pick<GraphBackend, "transaction">,
  fn: (session: TransactionSession) => Promise<T>,
  options?: Parameters<GraphBackend["transaction"]>[1],
): Promise<T> {
  const member: SessionOpeningTransaction = root.transaction;
  const opener = member[SESSION_OPENER];
  // The transaction is this Store's to commit: a unit whose savepoint could
  // not be rolled back doomed it, so it rolls back even when `fn` caught that
  // failure and returned.
  const run = async (session: TransactionSession): Promise<T> => {
    const result = await fn(session);
    assertNativeTransactionLive(session.native);
    return result;
  };
  if (opener !== undefined) return opener(run, options);
  return root.transaction(
    (transaction: StoreTransactionBackend) =>
      run(openSession(transaction, "typegraph", "begin")),
    options,
  );
}

/**
 * The mint at a public Store member: the root backend as itself, or a new
 * {@link Operation} of the session.
 *
 * `parent` is the operation of the call that composes this one, passed
 * explicitly by that call and never looked up: the new operation is its
 * child and belongs to its root call. Without one, the operation is a root
 * call of its own.
 *
 * A call that starts while a call of another root holds a savepoint unit open
 * on the session's native transaction ({@link openOperationUnit}) is refused
 * here, before it can issue any statement, with a
 * {@link TransactionCallRefusedError} (`"savepoint-open"`): its writes would
 * run inside that savepoint and be lost if the unit rolled back. The unit is
 * the native transaction's ({@link TransactionSession.native}), so the call is
 * refused whichever binding of that transaction (this Store's session or
 * another's) holds the unit.
 *
 * The operation is not counted as running: a call that brackets its extent
 * hands it to {@link enterCall}, and a read to {@link countReadCall}, so a
 * unit opening beside it, through any binding of the native transaction, is
 * refused.
 */
export function enterOperation<Engine extends TransactionBackend>(
  scope: TransactionSession<Engine>,
  parent?: Operation,
): Operation<Engine>;
export function enterOperation(
  scope: EntryScope,
  parent?: Operation,
): OperationEntry;
export function enterOperation(
  scope: EntryScope,
  parent?: Operation,
): OperationEntry {
  const admission = admitCall(scope, parent);
  if (admission.root !== undefined) return admission.root;
  const session = admission.session;
  const sessionTables = sessionCaptureTables.get(session);
  if (sessionTables === undefined) {
    throw new CompilerInvariantError(
      "A kernel session has no capture table record.",
    );
  }
  // Entering a child must not start its parent's call: session capture can
  // still be installed before the first statement of that call.
  const parentKernelOperation = parent?.[OPERATION_ROOT][OPERATION_KERNEL];
  // This module is the mint: an operation of a session is built here and
  // nowhere else. Its root is set once the object exists, so a root call's
  // root is the operation itself.
  const operation = {
    __proto__: ENTERED_OPERATION_SURFACES,
    [OPERATION_SESSION]: session,
    [OPERATION_ROOT]: undefined,
    [OPERATION_CAPTURE_COUNT]: sessionTables.length,
    [OPERATION_PARENT]: parent,
    [OPERATION_IN_FLIGHT]: false,
    [OPERATION_UNITS]: undefined,
    [OPERATION_SINCE]: parent?.[OPERATION_ROOT][OPERATION_MARKS] ?? 0,
    [OPERATION_FAIL_SINCE]:
      (
        parentKernelOperation === undefined ||
        parent?.[OPERATION_ROOT][OPERATION_EXTENT_LAZY]
      ) ?
        undefined
      : STORE_KERNEL.effectMark(parentKernelOperation),
    [OPERATION_MARKS]: 0,
    [OPERATION_BINDINGS]: undefined,
    [OPERATION_KERNEL]: undefined,
    [OPERATION_KERNEL_OVERLAY]: undefined,
    [OPERATION_KERNEL_SINCE]: undefined,
    [OPERATION_EXTENT_LAZY]: false,
    [OPERATION_BEFORE_DISPATCH]: undefined,
    [OPERATION_SURFACE]: session[SESSION_TRANSACTION],
  } as unknown as EnteredOperation;
  operation[OPERATION_ROOT] = parent?.[OPERATION_ROOT] ?? operation;
  mintedOperations.set(operation, operation);
  return operation;
}

/**
 * An operation {@link enterOperation} minted: the session's statement surface
 * as the operation was entered, which its `backend` hands out bound for its
 * root call.
 */
type EnteredOperation = MintedOperation & {
  [OPERATION_SURFACE]: OperationBackend;
};

/**
 * The handles of an operation {@link enterOperation} minted, shared by every
 * one of them: each binds its root call's statements lazily
 * ({@link callStatementBinding}), so an operation that issues none mints no
 * call layer.
 */
const ENTERED_OPERATION_SURFACES = {
  get backend(): OperationBackend {
    const operation = this as unknown as EnteredOperation;
    return callStatementBinding(operation, operation[OPERATION_SURFACE]);
  },
  get control(): OperationBackend {
    const operation = this as unknown as EnteredOperation;
    return callStatementBinding(
      operation,
      operation[OPERATION_SESSION][SESSION_CONTROL],
    );
  },
};

/**
 * The adoption's own call resumes for its flush after it has sealed the
 * callback view. It still has to earn admission on the native transaction.
 */
export function resumeAdoptionForFlush(operation: Operation): Operation {
  const refusal = callRefusal(operation[OPERATION_SESSION], operation);
  if (refusal !== undefined) throw refusal;
  return enterCall(operation);
}

/** An operation as its mint builds it, before its root is set. */
type MintedOperation = { -readonly [Key in keyof Operation]: Operation[Key] };

/**
 * What `operation`'s statements to `gateway`, a session gateway of its
 * session, go through: the call layer its root call binds over that gateway
 * (`bindGatewayCharge`), minted on first use and shared by every operation of
 * the root call, so each settled effect-bearing statement any of them
 * dispatches advances the root's {@link OPERATION_MARKS}.
 */
function callStatementBinding(
  operation: Operation,
  gateway: OperationBackend,
): OperationBackend {
  const root = operation[OPERATION_ROOT];
  const bindings = (root[OPERATION_BINDINGS] ??= []);
  for (const [bound, binding] of bindings) {
    if (bound === gateway) return binding;
  }
  const beforeDispatch = (root[OPERATION_BEFORE_DISPATCH] ??= {
    beforeDispatch: undefined,
  });
  const binding = bindGatewayCharge(
    gateway,
    () => {
      root[OPERATION_MARKS] += 1;
      operationMarksObserver?.(root);
    },
    beforeDispatch,
  );
  bindings.push([gateway, binding]);
  return binding;
}

/**
 * Counts `entry`, the operation a call just entered ({@link enterOperation}),
 * as running on its session's native transaction until {@link exitCall}
 * releases it, so a savepoint unit another root call tries to open meanwhile,
 * through any binding of that transaction, is refused
 * (`"siblings-in-flight"`), and returns it. For a call whose extent the
 * caller brackets: call {@link exitCall} in a `finally` once the call's work
 * has settled. A child (entered with a `parent`) is not counted: it runs
 * within its root call's extent. The pooled root has no session to count on.
 */
export function enterCall<Entry extends OperationEntry>(entry: Entry): Entry {
  const operation = mintedOperations.get(entry);
  if (operation === undefined || operation[OPERATION_PARENT] !== undefined) {
    return entry;
  }
  const root = operation[OPERATION_ROOT];
  if (!root[OPERATION_IN_FLIGHT]) {
    root[OPERATION_IN_FLIGHT] = true;
    countRootCall(operation[OPERATION_SESSION]);
    bracketKernelCall(root);
  }
  return entry;
}

/**
 * The kernel call of the extent `root`'s bracket opens: the call a
 * {@link kernelOperationOf} already started on it and no bracket has adopted,
 * or a fresh one (a root's first bracket, or a bracket re-entered after its
 * last one ended: {@link resumeAdoptionForFlush}).
 */
function bracketKernelCall(root: Operation): void {
  const started = root[OPERATION_KERNEL];
  const session = root[OPERATION_SESSION];
  if (started !== undefined && session[SESSION_UNBRACKETED].delete(started)) {
    return;
  }
  holdRootCall(
    root,
    STORE_KERNEL.startCall(session[SESSION_KERNEL], rootCharge(root), "write"),
  );
}

/**
 * THE one owner of a lazy opener extent's deferred kernel call: starts a fresh
 * call on `root`'s session, adopts it immediately into `root`'s running
 * bracket (never adding it to {@link SESSION_UNBRACKETED}), and disarms both
 * lazy triggers (the gateway's pre-dispatch slot and
 * {@link OPERATION_EXTENT_LAZY}).
 */
function startLazyExtentCall(root: Operation): SessionKernelOperation {
  const call = startSessionCall(root);
  holdRootCall(root, call);
  root[OPERATION_EXTENT_LAZY] = false;
  const slot = root[OPERATION_BEFORE_DISPATCH];
  if (slot !== undefined) slot.beforeDispatch = undefined;
  return call;
}

/** Makes `call`, just started, `root`'s kernel call, with its starting mark. */
function holdRootCall(root: Operation, call: SessionKernelOperation): void {
  root[OPERATION_KERNEL] = call;
  root[OPERATION_KERNEL_SINCE] = STORE_KERNEL.effectMark(call);
}

/**
 * The net effect of `call`: `"yes"` once its effect mark passed `since`, the
 * mark it started with; otherwise `"no"`.
 */
function callNet(call: KernelOperation, since: EffectMark): NetEffect {
  return STORE_KERNEL.effectMark(call) > since ? "yes" : "no";
}

/** The net effect of the kernel call `root`'s bracket is ending. */
function rootCallNet(root: Operation, call: KernelOperation): NetEffect {
  const since = root[OPERATION_KERNEL_SINCE];
  if (since === undefined) {
    throw new CompilerInvariantError(
      "A root call's kernel call has no starting effect mark.",
    );
  }
  return callNet(call, since);
}

/**
 * The charge sink of a root's kernel call. The gateway's call layer still
 * counts the root's effect marks ({@link callStatementBinding}), so the
 * kernel's count is not read.
 */
function rootCharge(root: Operation): ChargeSink {
  return rootCallCharge(() => {
    root[OPERATION_MARKS] += 1;
    operationMarksObserver?.(root);
  });
}

const READ_CALL_CHARGE: ChargeSink = Object.freeze({
  effect: () => {
    // Read calls have no Store effect-mark receipt.
  },
});

/**
 * Marks the root call `entry` counts ({@link enterCall}) as running a
 * schema-write adoption of its native transaction as its own work
 * (`store.withEvolvedTransaction()`), until the returned release is called
 * once the adoption settles (`NativeTransactionState.schemaWriteAdoptingCalls`):
 * the adoption is refused beside every other Store call running at the handle
 * the call's session is bound over (`nativeTransactionStartRefusal`), not
 * beside the call that encloses it. Mark before the adoption is called.
 */
export function markOwnSchemaWriteAdoption(entry: Operation): () => void {
  const session = entry[OPERATION_SESSION];
  const at = session.boundHandle;
  if (at === undefined) return noRelease;
  const adopting = session.native.schemaWriteAdoptingCalls;
  adopting.push(at);
  return () => {
    adopting.splice(adopting.lastIndexOf(at), 1);
  };
}

/** The release of a mark that marked nothing. */
function noRelease(): void {
  // Nothing was marked.
}

/**
 * Closes this callback's view to fresh calls and waits for the calls it already
 * admitted to publish their results. Existing operations can still run child
 * calls and finish their receipt and savepoint bookkeeping.
 */
export async function settleStoreTransactionCallback<T>(
  session: SessionCallbackView,
  invoke: () => Promise<T>,
  options: Readonly<{
    closesNativeTransaction?: true;
    refusal?: (() => Error) | undefined;
  }> = {},
): Promise<T> {
  // The callback is the first code that can start a call on this view.
  // An adoption has released its setup call before reaching this boundary.
  const end: CallbackEnd = { inFlight: 0 };
  session[SESSION_CALLBACK] = end;
  let result: T;
  try {
    result = await invoke();
  } finally {
    end.refusal = options.refusal ?? closedCallbackError;
    const nativeDrain =
      options.closesNativeTransaction === true ?
        closeNativeTransactionCalls(session[SESSION_CONTROL], session.native)
      : undefined;
    if (nativeDrain !== undefined) {
      await nativeDrain;
    } else if (end.inFlight > 0) {
      await new Promise<void>((resolve) => {
        end.drained = resolve;
      });
    }
  }
  assertNativeTransactionLive(session.native);
  return result;
}

/**
 * Releases a call {@link enterCall} counted as running, as a call that
 * returned; idempotent. A call whose work failed is released by
 * {@link settleCall}.
 */
export function exitCall(entry: OperationEntry): void {
  exitSettledCall(entry, "returned");
}

/**
 * Releases a call {@link enterCall} counted as running, ending its kernel
 * call as it `settled`; idempotent.
 */
function exitSettledCall(
  entry: OperationEntry,
  settled: "returned" | "threw",
): void {
  if (!isOperation(entry) || entry[OPERATION_PARENT] !== undefined) {
    return;
  }
  const root = entry[OPERATION_ROOT];
  if (!root[OPERATION_IN_FLIGHT]) return;
  root[OPERATION_IN_FLIGHT] = false;
  const started = !root[OPERATION_EXTENT_LAZY];
  if (!started) {
    root[OPERATION_EXTENT_LAZY] = false;
    const slot = root[OPERATION_BEFORE_DISPATCH];
    if (slot !== undefined) slot.beforeDispatch = undefined;
  }
  try {
    if (started) {
      const call = bracketedKernelCall(root);
      STORE_KERNEL.endCallSettled(call, settled, rootCallNet(root, call));
    }
  } finally {
    releaseRootCall(entry[OPERATION_SESSION]);
  }
}

/**
 * Runs `work`, an extent in which `operation`'s root may issue statements and
 * no sibling root call of its session is admitted, as one bracketed call of
 * that root: unless an unbracketed call already exists on `root` (adopted at
 * entry), the extent's kernel call starts lazily on the first statement
 * dispatched inside the extent (or the first {@link kernelOperationOf} lookup)
 * through {@link startLazyExtentCall}, and ends when `work` settles if one
 * started, so an extent that dispatches nothing starts and ends no kernel
 * call. Calls `work()` synchronously with no `async` wrapper: a synchronous
 * return or throw settles immediately, and a thenable attaches one
 * continuation. On return or fulfilment, the call ends through
 * {@link exitCall}; on throw or rejection, it settles through
 * {@link settleCallSince} against the root's marks at bracket entry and
 * rethrows. Refuses a child operation or a root whose bracket is already
 * running by throwing {@link CompilerInvariantError} synchronously: a nested
 * exit would end the outer bracket's call.
 */
export function withOpenerExtent<T>(
  operation: Operation,
  work: () => Promise<T>,
): Promise<T>;
export function withOpenerExtent<T>(operation: Operation, work: () => T): T;
export function withOpenerExtent(
  operation: Operation,
  work: () => unknown,
): unknown {
  const root = operation[OPERATION_ROOT];
  if (operation[OPERATION_PARENT] !== undefined || root[OPERATION_IN_FLIGHT]) {
    throw new CompilerInvariantError(
      "An opener extent brackets a root operation whose call is not already running.",
    );
  }
  const since = root[OPERATION_MARKS];
  const session = operation[OPERATION_SESSION];
  root[OPERATION_IN_FLIGHT] = true;
  countRootCall(session);
  const started = root[OPERATION_KERNEL];
  if (started === undefined || !session[SESSION_UNBRACKETED].delete(started)) {
    root[OPERATION_EXTENT_LAZY] = true;
    const slot = (root[OPERATION_BEFORE_DISPATCH] ??= {
      beforeDispatch: undefined,
    });
    slot.beforeDispatch = () => {
      startLazyExtentCall(root);
    };
  }
  let result: unknown;
  let promise: Promise<unknown> | undefined;
  try {
    result = work();
    promise =
      result instanceof Promise ? result
      : isPromiseLike(result) ? Promise.resolve(result)
      : undefined;
  } catch (error) {
    settleCallSince(operation, since, callFailed(error));
    throw error;
  }
  if (promise === undefined) {
    exitCall(operation);
    return result;
  }
  return promise.then(
    (value: unknown) => {
      exitCall(operation);
      return value;
    },
    (error: unknown) => {
      settleCallSince(operation, since, callFailed(error));
      throw error;
    },
  );
}

/** The kernel call `root`'s running bracket started or adopted. */
function bracketedKernelCall(root: Operation): SessionKernelOperation {
  const call = root[OPERATION_KERNEL];
  if (call === undefined) {
    throw new CompilerInvariantError(
      "A bracketed root call has no kernel call to end.",
    );
  }
  return call;
}

/**
 * The kernel operation `source`'s statements belong to: for an
 * {@link Operation}, the step call it was minted with
 * ({@link withKernelStep}), or else its root call's kernel call, started
 * here (and recorded as unbracketed on its session) when neither the root's
 * bracket nor an earlier lookup started one; `undefined` for a root backend
 * or any other legacy source, an operation's handle among them. Throws a
 * `CompilerInvariantError` rather than start a call once the session's end
 * handshake has begun: nothing would end it.
 */
const activeKernelUnits = new WeakMap<Operation, SessionKernelOperation>();

export function kernelOperationOf(source: Operation): SessionKernelOperation;
export function kernelOperationOf(
  source: StatementSource,
): KernelOperation | undefined;
export function kernelOperationOf(
  source: StatementSource,
): KernelOperation | undefined {
  if (isRootOperation(source)) return source[ROOT_CALL].kernel;
  const operation = mintedOperations.get(source);
  if (operation === undefined) return undefined;
  const root = operation[OPERATION_ROOT];
  const lazyExtent = root[OPERATION_EXTENT_LAZY];
  const started =
    activeKernelUnits.get(root) ??
    (operation === root ? undefined : operation[OPERATION_KERNEL]) ??
    (lazyExtent ? undefined : root[OPERATION_KERNEL]);
  const base =
    started ??
    (lazyExtent ? startLazyExtentCall(root) : startSessionCall(root));
  if (started === undefined && !lazyExtent) {
    holdRootCall(root, base);
    root[OPERATION_SESSION][SESSION_UNBRACKETED].add(base);
  }
  const captureCount = operation[OPERATION_CAPTURE_COUNT];
  const cached = resolvedKernelOperations.get(operation);
  if (cached?.base === base) {
    if (cached.captureCount === captureCount) return cached.operation;
    const alternate = cached.otherCaptures?.[captureCount];
    if (alternate !== undefined) return alternate;
  }
  const sharesRoot =
    operation[OPERATION_KERNEL_OVERLAY] === undefined &&
    operation[OPERATION_KERNEL] === undefined;
  const rootCached =
    sharesRoot ? resolvedKernelOperations.get(root) : undefined;
  if (rootCached?.base === base) {
    if (rootCached.captureCount === captureCount) return rootCached.operation;
    const alternate = rootCached.otherCaptures?.[captureCount];
    if (alternate !== undefined) return alternate;
  }
  const session = operation[OPERATION_SESSION];
  const sessionTables = sessionCaptureTables.get(session);
  if (sessionTables === undefined) {
    throw new CompilerInvariantError(
      "A kernel session has no capture table record.",
    );
  }
  let scopedBase: SessionKernelOperation = base;
  if (captureCount !== sessionTables.length) {
    scopedBase = STORE_KERNEL.unoverlaid(base);
    for (const table of sessionTables.slice(0, captureCount)) {
      scopedBase = STORE_KERNEL.withOverrides(scopedBase, table, "restate");
    }
  }
  const resolved = resolveKernelOverlay(operation, scopedBase);
  if (sharesRoot) {
    if (rootCached?.base === base) {
      rootCached.otherCaptures ??= [];
      rootCached.otherCaptures[captureCount] = resolved;
    } else {
      resolvedKernelOperations.set(root, {
        base,
        captureCount,
        operation: resolved,
      });
    }
  } else {
    resolvedKernelOperations.set(operation, {
      base,
      captureCount,
      operation: resolved,
    });
  }
  return resolved;
}

/** The kernel call of an entered Store savepoint; roots have no kernel unit. */
export function kernelUnitParentOf(
  entry: OperationEntry,
): SessionKernelOperation | undefined {
  const operation = storeOperationOf(entry);
  return operation === undefined ? undefined : kernelOperationOf(operation);
}

function resolveKernelOverlay(
  source: Operation,
  base: SessionKernelOperation,
): SessionKernelOperation {
  const overlay = source[OPERATION_KERNEL_OVERLAY];
  if (overlay === undefined) return base;
  const parent = resolveKernelOverlay(overlay.parent, base);
  return overlay.kind === "withOverrides" ?
      STORE_KERNEL.withOverrides(parent, overlay.table, overlay.attestation)
    : STORE_KERNEL.unoverlaid(parent);
}

/**
 * Runs `step` on a kernel operation whose call is live for exactly the step,
 * by the first of these that applies:
 * - a root backend or any other legacy source: `step` runs on itself with no
 *   kernel operation;
 * - `source` carries its own call (a step's operation, so this step is nested
 *   in that one): `step` runs on `source` and that call, and nothing starts or
 *   ends here. Once that call ended, the kernel refuses its entries;
 * - its root call is live (a bracket or an earlier lookup started it, and it
 *   has not ended): `step` runs on `source` and that call;
 * - otherwise a step call is started here and ended when `step` settles, and
 *   never becomes the root's: `step` runs on the same call's operation over
 *   `source`'s own handles, carrying the step call.
 *
 * Throws a `CompilerInvariantError` rather than start a step call once the
 * session's end handshake has begun.
 */
export function withKernelStep<S extends StatementSource, T>(
  source: S,
  step: (stepSource: S, operation: KernelOperation | undefined) => Promise<T>,
): Promise<T>;
export function withKernelStep<S extends StatementSource, T>(
  source: S,
  step: (stepSource: S, operation: KernelOperation | undefined) => T,
): T;
export function withKernelStep(
  source: StatementSource,
  step: (
    stepSource: StatementSource,
    operation: KernelOperation | undefined,
  ) => unknown,
): unknown {
  if (!isOperation(source)) return step(source, undefined);
  const root = source[OPERATION_ROOT];
  const own = source === root ? undefined : source[OPERATION_KERNEL];
  if (own !== undefined) return step(source, own);
  const live =
    root[OPERATION_EXTENT_LAZY] ?
      startLazyExtentCall(root)
    : liveRootCall(root);
  if (live !== undefined) return step(source, live);
  const call = startSessionCall(root);
  const since = STORE_KERNEL.effectMark(call);
  const endStep = (settled: "returned" | "threw"): void => {
    STORE_KERNEL.endCallSettled(call, settled, callNet(call, since));
  };
  const stepSource = withOwnCall(source, call);
  const result = runEndingOnThrow(() => step(stepSource, call), endStep);
  if (!isPromiseLike(result)) {
    endStep("returned");
    return result;
  }
  return Promise.resolve(result).then(
    (value) => {
      endStep("returned");
      return value;
    },
    (error: unknown) => {
      endStep("threw");
      throw error;
    },
  );
}

/** `run()`, ending its call as thrown before a synchronous throw leaves it. */
function runEndingOnThrow(
  run: () => unknown,
  end: (settled: "threw") => void,
): unknown {
  try {
    return run();
  } catch (error) {
    end("threw");
    throw error;
  }
}

/**
 * `root`'s kernel call while it is live: its bracket is running
 * ({@link enterCall}), or a lookup started it and it is still unbracketed.
 */
function liveRootCall(root: Operation): SessionKernelOperation | undefined {
  if (root[OPERATION_EXTENT_LAZY]) return undefined;
  const call = root[OPERATION_KERNEL];
  if (call === undefined) return undefined;
  return (
      root[OPERATION_IN_FLIGHT] ||
        root[OPERATION_SESSION][SESSION_UNBRACKETED].has(call)
    ) ?
      call
    : undefined;
}

/** A fresh kernel call on `session`, refused once its end handshake began. */
function startSessionCall(root: Operation): SessionKernelOperation {
  const session = root[OPERATION_SESSION];
  if (session[SESSION_ENDING]) {
    throw new CompilerInvariantError(
      "A kernel call cannot start once its transaction session's end handshake has begun.",
    );
  }
  return STORE_KERNEL.startCall(
    session[SESSION_KERNEL],
    rootCharge(root),
    "write",
  );
}

/** How a call {@link settleCall} settles ended: its work succeeded, or failed. */
export type CallOutcome =
  Readonly<{ failed: false }> | Readonly<{ failed: true; failure: unknown }>;

/** The outcome of a call whose work succeeded. */
export const CALL_SUCCEEDED: CallOutcome = { failed: false };

/** The outcome of a call whose work failed with `failure`. */
export function callFailed(failure: unknown): CallOutcome {
  return { failed: true, failure };
}

/**
 * THE settlement of a public Store call `entry` entered ({@link enterCall}),
 * once its work has settled with `outcome`: a failure is judged by the
 * boundary rule ({@link failAtBoundary}) against the marks its root call had
 * as `entry` was entered, and a root call is then released
 * ({@link exitCall}). An admitted root call that fails once its callback has
 * settled (the callback returned without awaiting it, or the native
 * transaction's owner is closing it) dooms the transaction whatever it did:
 * nobody is left to catch the failure, and the transaction must not commit
 * past it. Call it in a `finally`, after everything the call itself does on
 * failure ({@link runSettledCall}).
 */
export function settleCall(entry: OperationEntry, outcome: CallOutcome): void {
  const operation = mintedOperations.get(entry);
  if (operation === undefined) return;
  settleCallSince(operation, operation[OPERATION_SINCE], outcome);
}

/**
 * Shared settlement for a public call ({@link settleCall}) and an opener
 * extent ({@link withOpenerExtent}): judges a failure against `since`, applies
 * the ending-transaction doom, and ends the kernel call as it settled.
 */
function settleCallSince(
  entry: Operation,
  since: number,
  outcome: CallOutcome,
): void {
  try {
    if (outcome.failed) {
      try {
        failAtBoundary(
          entry,
          since,
          outcome.failure,
          entry[OPERATION_FAIL_SINCE] ??
            entry[OPERATION_ROOT][OPERATION_KERNEL_SINCE],
        );
      } catch (error) {
        const failure = outcome.failure;
        try {
          if (
            ((typeof failure === "object" && failure !== null) ||
              typeof failure === "function") &&
            Object.isExtensible(failure) &&
            !("cause" in failure)
          ) {
            Object.defineProperty(failure, "cause", {
              value: error,
              configurable: true,
            });
          }
        } catch {
          // Cause attachment is optional; the work failure must still escape.
        }
        throw failure;
      }
      const session: SessionCallbackView = entry[OPERATION_SESSION];
      if (
        entry[OPERATION_PARENT] === undefined &&
        (session[SESSION_CALLBACK]?.refusal !== undefined ||
          isNativeTransactionEnding(session.native))
      ) {
        doomNativeTransaction(session.native, outcome.failure);
      }
    }
  } finally {
    exitSettledCall(entry, outcome.failed ? "threw" : "returned");
  }
}

/**
 * Runs `run`, the whole work of the call `entry` entered, and settles the
 * call with how it ended ({@link settleCall}).
 */
export async function runSettledCall<T>(
  entry: OperationEntry,
  run: () => Promise<T>,
): Promise<T> {
  let outcome = CALL_SUCCEEDED;
  try {
    return await run();
  } catch (error) {
    outcome = callFailed(error);
    throw error;
  } finally {
    settleCall(entry, outcome);
  }
}

/** What {@link rowOutcome} reports for one row of a composite call. */
export type RowOutcome<T, Failure> =
  Readonly<{ ok: true; value: T }> | Readonly<{ ok: false; failure: Failure }>;

/**
 * THE one place a composite call (an import's rows, a merge apply's) turns
 * the failure of one row into a value it reports and carries on past:
 * `run`, the row's work under `entry`, is run, and a failure `isRowFailure`
 * accepts is returned as the row's outcome only when the row left no effect
 * behind: when no effect-bearing statement of the root call settled since
 * the row began, or the row ran in a savepoint unit of its own whose rollback
 * rewound them (`operationMarksCheckpoint`). Otherwise the row's effects
 * survive a failure the caller would report as a value, so it is judged by
 * the boundary rule ({@link failAtBoundary}) and rethrown: the composite
 * stops at that row. Where no savepoint can be taken, that is the first row
 * that fails after an effect.
 *
 * Any failure `isRowFailure` does not accept is rethrown as it is.
 */
export async function rowOutcome<T, Failure>(
  entry: OperationEntry,
  run: () => Promise<T>,
  isRowFailure: (error: unknown) => error is Failure,
): Promise<RowOutcome<T, Failure>> {
  const since = operationEffectMarks(entry);
  const kernelSince = operationKernelEffectMark(entry);
  try {
    return { ok: true, value: await run() };
  } catch (error) {
    if (!isRowFailure(error)) throw error;
    if (operationEffectMarks(entry) <= since)
      return { ok: false, failure: error };
    failAtBoundary(entry, since, error, kernelSince);
    throw error;
  }
}

/**
 * Admits a read call on `scope` and returns what its statements go through:
 * the root backend as itself, or the session's transaction handle. A read is
 * a call like any other: it is refused here, before any statement, while a
 * savepoint unit of another root call is open (`"savepoint-open"`, the
 * decision {@link enterOperation} makes), and a root read is counted as
 * running on its native transaction until {@link exitReadCall} releases it,
 * so a unit another call tries to open meanwhile, through any binding of the
 * transaction, is refused (`"siblings-in-flight"`).
 *
 * No operation is minted: for a read whose statements go through the
 * session's transaction handle as it already holds it (a collection's point
 * and list reads), admission costs a counter update. A read that routes its
 * statements through an operation's handle enters one and is counted with
 * {@link countReadCall} instead, by the same decision. A read with a
 * `parent` (merge apply's own collection reads) is that call's child:
 * checked against the parent's root, and not counted, as it runs within its
 * root call's extent. Call {@link exitReadCall} with the returned handle in a
 * `finally` once the read has settled; a stream admits each page on its own.
 */
const READ_CALL: unique symbol = Symbol("typegraph.readCall");

interface ReadCallRecord {
  session: TransactionSession | undefined;
  operation: KernelOperation | undefined;
  counted: boolean;
  ownsOperation: boolean;
  exited: boolean;
}

/** One admitted read, with the exact call and native count its exit releases. */
export type ReadCall<Backend = StatementBackend> = Readonly<{
  backend: Backend;
  [READ_CALL]: ReadCallRecord;
}>;

function readCall<Backend>(
  backend: Backend,
  record: ReadCallRecord,
): ReadCall<Backend> {
  return { backend, [READ_CALL]: record };
}

export function enterReadCall<Engine extends TransactionBackend>(
  scope: TransactionSession<Engine>,
  parent?: Operation,
): ReadCall<OperationScoped<Engine>>;
export function enterReadCall(scope: EntryScope, parent?: Operation): ReadCall;
export function enterReadCall(scope: EntryScope, parent?: Operation): ReadCall {
  const admission = admitCall(scope, parent, "read");
  if (admission.root !== undefined) {
    return readCall(admission.root, {
      session: undefined,
      operation: undefined,
      counted: false,
      ownsOperation: false,
      exited: false,
    });
  }
  const session = admission.session;
  if (parent !== undefined) {
    return readCall(session[SESSION_TRANSACTION], {
      session,
      operation: undefined,
      counted: false,
      ownsOperation: false,
      exited: false,
    });
  }
  countRootCall(session);
  try {
    const operation = STORE_KERNEL.startCall(
      session[SESSION_KERNEL],
      READ_CALL_CHARGE,
      "read",
    );
    return readCall(session[SESSION_TRANSACTION], {
      session,
      operation,
      counted: true,
      ownsOperation: true,
      exited: false,
    });
  } catch (error) {
    releaseRootCall(session);
    throw error;
  }
}

/**
 * Where a call admitted by {@link admitCall} runs: the pooled root as
 * itself, or a session of a transaction.
 */
export type CallAdmission =
  | Readonly<{ root: GraphBackend; session?: undefined }>
  | Readonly<{ root?: undefined; session: TransactionSession }>;

/**
 * THE admission of a call on `scope`, as `parent`'s child when one is given:
 * the decision {@link enterOperation} and {@link enterReadCall} both make
 * before any statement. The pooled root admits every call (a child there is
 * a `TypeError`). On a session, a child entered on another session than its
 * parent's is a `TypeError`; a doomed native transaction admits no further
 * call through any of its sessions (`TransactionDoomedError`); and a call is
 * refused while a savepoint unit of another root call is open on the
 * session (`TransactionCallRefusedError`, `"savepoint-open"`).
 */
export function admitCall(
  scope: EntryScope,
  parent: Operation | undefined,
  kind: "call" | "read" = "call",
): CallAdmission {
  if (!(SESSION_TRANSACTION in scope)) {
    if (parent !== undefined) {
      throw new TypeError(
        "A call on the root backend cannot be the child of an operation of a transaction session.",
      );
    }
    return { root: scope };
  }
  if (parent !== undefined && parent[OPERATION_SESSION] !== scope) {
    throw new TypeError(
      "A child operation must be entered on its parent's session.",
    );
  }
  if (parent === undefined) assertTransactionSessionAdmitting(scope);
  assertTransactionSessionOpen(scope);
  const refusal = callRefusal(scope, parent?.[OPERATION_ROOT], kind);
  if (refusal !== undefined) throw refusal;
  return { session: scope };
}

/**
 * Counts a read call that entered `entry` ({@link enterOperation}, whose
 * refusal it has passed) as running on its native transaction until
 * {@link exitReadCall} releases it with `entry`'s session: for a read whose
 * statements go through an operation's handle (a query terminal, a
 * `tx.backend` member), admitted by the same decision as
 * {@link enterReadCall}. A child, or the pooled root, is not counted.
 */
export function countReadCall<Engine extends TransactionBackend>(
  entry: Operation<Engine>,
): ReadCall<OperationScoped<Engine>>;
export function countReadCall(entry: OperationEntry): ReadCall;
export function countReadCall(entry: OperationEntry): ReadCall {
  if (!isOperation(entry) || entry[OPERATION_PARENT] !== undefined) {
    return readCall(operationEntryBackend(entry), {
      session: operationEntrySession(entry),
      operation: undefined,
      counted: false,
      ownsOperation: false,
      exited: false,
    });
  }
  const session = entry[OPERATION_SESSION];
  countRootCall(session);
  try {
    const operation = kernelOperationOf(entry);
    return readCall(operationEntryBackend(entry), {
      session,
      operation,
      counted: true,
      ownsOperation: true,
      exited: false,
    });
  } catch (error) {
    releaseRootCall(session);
    throw error;
  }
}

/** Releases exactly the read handle's call and native count, at most once. */
export function exitReadCall<Backend>(read: ReadCall<Backend>): void {
  const record = read[READ_CALL];
  if (record.exited) return;
  record.exited = true;
  try {
    if (record.ownsOperation && record.operation !== undefined) {
      STORE_KERNEL.endCallSettled(record.operation, "returned", "no");
      if (record.session !== undefined) {
        const unbracketed = record.session[SESSION_UNBRACKETED];
        for (const call of unbracketed) {
          if (call === record.operation) {
            unbracketed.delete(call);
            break;
          }
        }
      }
    }
  } finally {
    if (record.counted && record.session !== undefined) {
      releaseRootCall(record.session);
    }
  }
}

// Only the lifetime helpers see this view of the session. The key still
// lives on the runtime object so another module format reads the same guard.
type SessionLifetimeView = TransactionSession & {
  [SESSION_LIFETIME]?: () => void;
};

/** A Store adoption closes only its own context, not the surrounding driver. */
interface CallbackEnd {
  inFlight: number;
  refusal?: () => Error;
  drained?: () => void;
}

type SessionCallbackView = TransactionSession & {
  [SESSION_CALLBACK]?: CallbackEnd;
};

/** Refuses a fresh call before it reaches a closed callback's statement view. */
export function assertTransactionSessionAdmitting(
  session: SessionCallbackView,
): void {
  const refusal = session[SESSION_CALLBACK]?.refusal;
  if (refusal !== undefined) throw refusal();
}

function closedCallbackError(): TransactionClosedError {
  return new TransactionClosedError();
}

/** Binds one callback view's lifetime before handing it to the caller. */
export function guardTransactionSessionLifetime(
  session: SessionLifetimeView,
  assertOpen: () => void,
): void {
  session[SESSION_LIFETIME] = assertOpen;
}

export function assertTransactionSessionOpen(
  session: SessionLifetimeView,
): void {
  session[SESSION_LIFETIME]?.();
}

/**
 * Whether an operation of root call `root` (`undefined` for a new root call)
 * may start `kind` on `session` now: THE decision every layer binding the
 * native transaction shares (`nativeTransactionStartRefusal`,
 * `root-savepoint-units.ts`), asked as a Store start at the handle the
 * session is bound over. Refused while the transaction is doomed, while a
 * unit of another root call is open on it, through any binding, while an
 * engine built over that handle holds a savepoint unit open there or has a
 * member other than a read running there, and, for a unit, while another
 * root call or an engine read is running beside it.
 */
function callRefusal(
  session: TransactionSession,
  root: Operation | undefined,
  kind: "call" | "read" | "unit" = "call",
): Error | undefined {
  const pending = root === undefined ? undefined : pendingUnitFailure(root);
  if (pending !== undefined) {
    return new TransactionDoomedError({ cause: pending.cause });
  }
  return nativeTransactionStartRefusal(session.native, {
    layer: "store",
    kind,
    at: session.boundHandle,
    root,
    rootInFlight: root?.[OPERATION_IN_FLIGHT] ?? false,
  });
}

/** @internal Today's call-level refusal for a statement on this operation. */
export function operationCallRefusal(operation: Operation): Error | undefined {
  return callRefusal(operation[OPERATION_SESSION], operation[OPERATION_ROOT]);
}

/**
 * Counts a root call as running on `session`'s native transaction: in
 * {@link NativeTransactionCalls.inFlight}, which a Store unit reads, and at
 * the handle the session is bound over, which an engine member there reads.
 */
function countRootCall(session: SessionCallbackView): void {
  const end = session[SESSION_CALLBACK];
  if (end !== undefined) end.inFlight += 1;
  session.native.calls.inFlight += 1;
  if (session.boundHandle !== undefined) {
    session.native.storeCallsInFlight.push(session.boundHandle);
  }
}

/** Releases one root call {@link countRootCall} counted on `session`. */
function releaseRootCall(session: SessionCallbackView): void {
  session.native.calls.inFlight -= 1;
  const bound = session.boundHandle;
  if (bound !== undefined) {
    const inFlight = session.native.storeCallsInFlight;
    inFlight.splice(inFlight.lastIndexOf(bound), 1);
  }
  const end = session[SESSION_CALLBACK];
  if (end !== undefined) {
    end.inFlight -= 1;
    if (end.inFlight === 0 && end.drained !== undefined) {
      const notifyDrained = end.drained;
      delete end.drained;
      notifyDrained();
    }
  }
  releaseNativeTransactionWork(session.native);
}

/**
 * Admits `session`, just opened where a Store adopts a caller's native
 * transaction (`withTransaction`, `withRecordedTransaction`,
 * `withEvolvedTransaction`), and returns it. Refused with a
 * {@link TransactionCallRefusedError} (`"adopted-under-savepoint"`) while any
 * call holds a savepoint unit open on that native transaction, through any
 * binding of it, or an engine built over the handle being adopted holds one
 * open on it (`rootAdoptionRefusal`, which an engine's `adoptTransaction`
 * reaches first on a Store built over that handle): an adoption is a new binding, never a call of the unit's
 * root, and everything it wrote, the recorded version and the receipt it
 * returns included, would be lost if the unit rolled back. Refused first with
 * `TransactionDoomedError` on a doomed native transaction. Call it where the
 * session opens, before the adoption issues any statement and before its
 * callback runs.
 */
export function admitAdoptedSession<Engine extends TransactionBackend>(
  session: TransactionSession<Engine>,
  backend?: object,
  handle?: unknown,
): TransactionSession<Engine> {
  const refusal = nativeTransactionStartRefusal(session.native, {
    layer: "store",
    kind: "adoption",
    at: session.boundHandle,
    root: undefined,
    rootInFlight: false,
  });
  if (refusal !== undefined) {
    if (
      refusal instanceof TransactionDoomedError &&
      backend !== undefined &&
      usesObservedAdoptionInterval(backend, session[SESSION_CONTROL], handle)
    ) {
      Object.defineProperty(refusal, "suggestion", {
        value:
          'Roll back the active raw transaction. While the same physical connection is idle, run await store.transaction(async () => {}, { accessMode: "read_only" }) using its ordinary Store. Then begin the next raw transaction and adopt it.',
      });
    }
    throw refusal;
  }
  return session;
}

/**
 * Opens a savepoint unit of `entry`'s root call on its session's native
 * transaction, before the unit's first statement. Refused with a
 * {@link TransactionCallRefusedError} while a unit of another root call is
 * open on that transaction (`"savepoint-open"`), and while a root call other
 * than `entry`'s own is running on it through any of its bindings
 * (`"siblings-in-flight"`), whose statements would otherwise land inside the
 * savepoint. A unit the same root call already holds open nests. Refused
 * first with `TransactionDoomedError` on a doomed native transaction, whichever
 * binding's call doomed it. Pair with {@link closeOperationUnit} in a
 * `finally`. The pooled root has no session
 * and opens nothing.
 */
export function openOperationUnit(entry: OperationEntry): void {
  if (!isOperation(entry)) return;
  const session = entry[OPERATION_SESSION];
  const calls = session.native.calls;
  const root = entry[OPERATION_ROOT];
  // An operation admitted before its transaction was doomed opens no unit on
  // it after: refused before the unit's savepoint statement.
  assertTransactionSessionOpen(session);
  const refusal = callRefusal(session, root, "unit");
  if (refusal !== undefined) throw refusal;
  calls.unitDepth += 1;
  calls.unitRoot = root;
}

/**
 * Runs `run`, the whole of a call that takes a savepoint unit on its session,
 * holding that unit open from before the call's first statement: the call is
 * refused before any statement beside running sibling calls, and a call
 * started while it runs (its pre-savepoint reads included) is refused before
 * any statement of its own. The savepoints the call takes inside nest in it.
 */
export async function runOperationUnit<T>(
  entry: OperationEntry,
  run: () => Promise<T>,
): Promise<T> {
  openOperationUnit(entry);
  try {
    return await run();
  } finally {
    closeOperationUnit(entry);
  }
}

/** Closes the unit {@link openOperationUnit} opened for `entry`. */
export function closeOperationUnit(entry: OperationEntry): void {
  if (!isOperation(entry)) return;
  const calls = entry[OPERATION_SESSION].native.calls;
  calls.unitDepth -= 1;
  if (calls.unitDepth === 0) {
    calls.unitRoot = undefined;
    releaseNativeTransactionWork(entry[OPERATION_SESSION].native);
  }
}

/**
 * The mint where an outside target enters through a public signature
 * (`executeOn`, which `store.batch()` also goes through), or where a Store
 * opener receives a bare target from `runOptionallyInTransaction`: the
 * root backend as itself, or the first {@link Operation} of a NEW session for
 * a transaction. The Store runtime port never enters here: its members take
 * the caller's {@link OperationEntry} and run in that operation.
 * The public type carries no session and none is looked up from the object,
 * so whatever transaction the caller holds — one of this Store's, another
 * Store's, or one built on the engine directly — joins as a binding of its
 * own.
 */
export function enterTargetOperation(
  target: GraphBackend | StoreTransactionBackend,
): OperationEntry {
  return isRootBackend(target) ? target : (
      enterOperation(openTransactionSession(target))
    );
}

/**
 * A read call entered on its target: what its statements go through, and the
 * release to call in a `finally` once the read, its row decoding included,
 * has settled.
 */
export type EnteredRead = Readonly<{
  backend: StatementBackend;
  release: () => void;
}>;

/**
 * Counts the read a public `executeOn` makes on the outside target it is
 * handed as a read call of its own: `entry` is what
 * {@link enterTargetOperation} entered for that target (refused there, before
 * any statement, on a doomed native transaction or while another root call's
 * savepoint unit is open on it), and it is counted as running on the native
 * transaction the target joins until its release ({@link countReadCall}).
 * Sessions over one native transaction share its call state, so a unit
 * another binding of that transaction tries to open while the read runs is
 * refused (`"siblings-in-flight"`).
 *
 * The one owner of an `executeOn` read's count: the query, projection,
 * relation, set-operation and edge batch-read terminals hand their entry
 * here ({@link runTargetRead}), after their own refusals.
 */
export function enterTargetRead(entry: OperationEntry): EnteredRead {
  const read = countReadCall(entry);
  return {
    backend: operationEntryBackend(entry),
    release: () => {
      exitReadCall(read);
    },
  };
}

/**
 * Runs `read` as the read call {@link enterTargetRead} counts for `entry`,
 * released once `read` has settled. `read` receives what its statements go
 * through.
 */
export async function runTargetRead<T>(
  entry: OperationEntry,
  read: (backend: StatementBackend) => Promise<T>,
): Promise<T> {
  const entered = enterTargetRead(entry);
  try {
    return await read(entered.backend);
  } finally {
    entered.release();
  }
}

/**
 * THE one owner of the root-or-transaction decision for a value held as a
 * backend or an entry: only the pooled root has a `transaction` member.
 */
export function isRootBackend(
  target: GraphBackend | StoreTransactionBackend | OperationEntry,
  mode: "bare",
): target is GraphBackend;
export function isRootBackend(
  target: GraphBackend | StoreTransactionBackend | OperationEntry,
): target is GraphBackend | RootOperation;
export function isRootBackend(
  target: GraphBackend | StoreTransactionBackend | OperationEntry,
  mode?: "bare",
): target is GraphBackend | RootOperation {
  return (
    (mode === undefined && isRootOperation(target)) || "transaction" in target
  );
}

// ---------------------------------------------------------------------------
// The session a transaction context carries
// ---------------------------------------------------------------------------

// Module-private: only `transactionRuntimeSession` puts a session on a
// transaction context's runtime, and only `enterTransactionOperation` and
// `transactionContextNativeState` read one back.
const RUNTIME_SESSION: unique symbol = Symbol("typegraph.runtimeSession");

/**
 * THE refusal of a transaction context that carries no runtime port: a
 * context this copy of TypeGraph cannot read at all.
 */
export function requireTransactionRuntime<Runtime = TransactionRuntime>(
  transaction: Readonly<{ [TRANSACTION_RUNTIME]?: TransactionRuntimeHandle }>,
): Runtime {
  const runtime = transactionRuntime<Runtime>(transaction);
  if (runtime === undefined) {
    throw new TypeError(
      "Cannot access this transaction's runtime port. The transaction may come from an incompatible TypeGraph version.",
    );
  }
  return runtime;
}

/**
 * What a transaction context's runtime carries for its session, spread into
 * the runtime where the context is built: `session`, under a module-private
 * key. The runtime's public type names one `backend` and is spelled by the
 * API report, so the session travels beside it the way a query's operation
 * source travels beside its configuration; nothing is looked up from the
 * object.
 */
export function transactionRuntimeSession(
  session: TransactionSession,
): Readonly<{ [RUNTIME_SESSION]: TransactionSession }> {
  return { [RUNTIME_SESSION]: session };
}

/**
 * A transaction context as {@link enterTransactionOperation} reads it: its
 * runtime's transaction, in the Store form, and the session the runtime
 * carries when this module's carrier put one there.
 */
type SessionCarryingContext = Readonly<{
  [TRANSACTION_RUNTIME]?: TransactionRuntimeHandle;
}>;

type SessionCarryingRuntime = Readonly<{
  backend: StoreTransactionBackend;
  [RUNTIME_SESSION]?: TransactionSession;
}>;

/**
 * The mint where a privileged internal holding a transaction context
 * (provenance, a working copy's durable operation) enters: a new
 * {@link Operation} of the session the context's runtime carries. Enter it
 * once per public call, after the call's refusals, and hand it to everything
 * the call itself sends; a collection or runtime member the call invokes
 * enters its own.
 *
 * A runtime without a session is not one this copy of TypeGraph built: its
 * transaction joins as a binding of its own, as a transaction arriving
 * through {@link enterTargetOperation} does.
 */
export function enterTransactionOperation(
  transaction: SessionCarryingContext,
): Operation {
  const runtime =
    requireTransactionRuntime<SessionCarryingRuntime>(transaction);
  return enterOperation(
    runtime[RUNTIME_SESSION] ?? openTransactionSession(runtime.backend),
  );
}

/**
 * The native transaction state of the session a transaction context's runtime
 * carries, read WITHOUT entering an operation: for a call whose refusal is
 * decided on that state (provenance's section, `src/provenance/section.ts`)
 * and which, per {@link enterTransactionOperation}, enters its operation only
 * after its refusals. A runtime without a session resolves the state its
 * transaction's engine record gives, which is the state the session
 * `enterTransactionOperation` would open for it carries.
 */
export function transactionContextNativeState(
  transaction: SessionCarryingContext,
): NativeTransactionState {
  const runtime =
    requireTransactionRuntime<SessionCarryingRuntime>(transaction);
  return (
    runtime[RUNTIME_SESSION]?.native ??
    resolveNativeTransactionState(runtime.backend)
  );
}

/**
 * The same call's operation, of the same session, whose statements go
 * through `backend`: what {@link overlayStatementOperation} and
 * {@link unoverlaidStatementOperation} mint.
 */
function rebindOperation<Engine extends TransactionBackend>(
  operation: Operation<Engine>,
  backend: OperationBackend,
  kernelOverlay: KernelOverlay,
): Operation {
  const session: TransactionSession = operation[OPERATION_SESSION];
  const control: OperationBackend = operation.control;
  /* eslint-disable no-restricted-syntax -- This module is the mint: an operation of a session is built here and nowhere else. */
  const rebound = {
    [OPERATION_SESSION]: session,
    [OPERATION_ROOT]: operation[OPERATION_ROOT],
    [OPERATION_CAPTURE_COUNT]: operation[OPERATION_CAPTURE_COUNT],
    [OPERATION_PARENT]: operation[OPERATION_PARENT],
    [OPERATION_IN_FLIGHT]: false,
    [OPERATION_UNITS]: undefined,
    [OPERATION_SINCE]: operation[OPERATION_SINCE],
    [OPERATION_FAIL_SINCE]: operation[OPERATION_FAIL_SINCE],
    [OPERATION_MARKS]: 0,
    [OPERATION_BINDINGS]: undefined,
    [OPERATION_KERNEL]: undefined,
    [OPERATION_KERNEL_OVERLAY]: kernelOverlay,
    [OPERATION_KERNEL_SINCE]: undefined,
    [OPERATION_EXTENT_LAZY]: false,
    [OPERATION_BEFORE_DISPATCH]: undefined,
    backend,
    control,
  } as Operation;
  mintedOperations.set(rebound, rebound);
  return rebound;
  /* eslint-enable no-restricted-syntax */
}

/**
 * The same call's operation as `operation`, carrying `ownCall` as its own
 * kernel call ({@link withKernelStep}): every handle `operation` holds, or
 * binds through its root call, is inherited from it rather than read, so
 * the step's statements go through exactly what `operation`'s go through.
 */
function withOwnCall(
  operation: Operation,
  ownCall: SessionKernelOperation,
): Operation {
  /* eslint-disable no-restricted-syntax -- This module is the mint: an operation of a session is built here and nowhere else. */
  const stepOperation = {
    __proto__: operation,
    [OPERATION_IN_FLIGHT]: false,
    [OPERATION_UNITS]: undefined,
    [OPERATION_MARKS]: 0,
    [OPERATION_BINDINGS]: undefined,
    [OPERATION_KERNEL]: ownCall,
    [OPERATION_KERNEL_SINCE]: undefined,
    [OPERATION_EXTENT_LAZY]: false,
    [OPERATION_BEFORE_DISPATCH]: undefined,
  } as unknown as Operation;
  mintedOperations.set(stepOperation, stepOperation);
  return stepOperation;
  /* eslint-enable no-restricted-syntax */
}

/** Admits the root or an operation this copy minted before a port member runs. */
export function portOperationEntry(entry: OperationEntry): OperationEntry {
  if (isRootBackend(entry) || storeOperationOf(entry) !== undefined)
    return entry;
  throw new ConfigurationError(
    "A Store runtime port member cannot run in an operation another copy of TypeGraph minted: this copy cannot see that operation's session.",
    { code: "OPERATION_FROM_ANOTHER_COPY" },
    {
      suggestion:
        "Call this function from the copy of TypeGraph that built the Store.",
    },
  );
}

/**
 * THE test of whether `target` is a statement surface of `session`: what the
 * session holds or hands out, a backend derived from either through
 * `src/backend/derive-backend.ts`. Evidence the
 * session's operations earned (a recorded graph-lock memo) serves a statement
 * on `target` only when this holds. It reads which backend `target` is and
 * was derived from, never a value off one of its members.
 */
export function isSessionStatementSurface(
  session: TransactionSession,
  target: Pick<OperationBackend, "dialect">,
): boolean {
  return (
    isSameSessionBackend(target, session[SESSION_CONTROL]) ||
    isSameSessionBackend(target, session[SESSION_TRANSACTION])
  );
}

/** The operation this module minted, if `source` carries one. */
export function storeOperationOf(
  source: StatementOperation | LegacyStatementSource,
): Operation | undefined {
  return isRootOperation(source) ? undefined : mintedOperations.get(source);
}

/** The session `operation` belongs to. */
export function operationSession<Engine extends TransactionBackend>(
  operation: Operation<Engine>,
): TransactionSession {
  return operation[OPERATION_SESSION];
}

/** The session `entry` belongs to, or `undefined` for the root backend. */
export function operationEntrySession(
  entry: OperationEntry,
): TransactionSession | undefined {
  return isRootOperation(entry) ? undefined : (
      mintedOperations.get(entry)?.[OPERATION_SESSION]
    );
}

/**
 * THE boundary rule (contracts G1 and G2): what a failure of work that ran
 * under `entry` does to its transaction, given `since`, its root call's
 * {@link OPERATION_MARKS} when that work began. Applied at every write frame
 * (`write-transaction.ts`), at every public call's settlement
 * ({@link settleCall}) and at every row outcome a composite returns as a
 * value ({@link rowOutcome}); nothing else decides it.
 *
 * 1. The kernel's effect mark and the gateway's failure receipt establish no
 *    effect since `kernelSince`: nothing. A rollback below the mark also
 *    leaves the transaction usable and unchanged.
 * 2. Otherwise, when the root call holds open a savepoint unit established
 *    at or before `since`, the innermost such unit records the failure as
 *    pending (`recordSavepointUnitFailure`): no statement but its owned
 *    `ROLLBACK TO` reaches the transaction until the unit rolls back, and it
 *    cannot release ({@link runOperationSavepointScope}). Its rollback
 *    restores the transaction and rewinds the root's marks
 *    ({@link operationMarksCheckpoint}); a rollback that fails dooms. A
 *    session opened inside an engine savepoint unit
 *    ({@link TransactionSession.enclosingUnit}) has that unit as its
 *    outermost one: the failure is recorded on it, every later statement is
 *    refused until the engine rolls it back, and only a failed rollback dooms.
 * 3. Otherwise the native transaction is doomed with `failure`.
 *
 * The pooled root has no transaction to decide for. On the success path the
 * caller makes no call at all. The boundary checks the kernel's failure
 * evidence and the root's savepoint state before deciding whether to doom.
 */
export function failAtBoundary(
  entry: OperationEntry,
  since: number,
  failure: unknown,
  kernelSince?: EffectMark,
): void {
  if (!isOperation(entry)) return;
  const root = entry[OPERATION_ROOT];
  // A lazy extent whose first dispatch was refused has no kernel call to
  // judge. Looking one up here would retry the refused start during settlement.
  if (root[OPERATION_EXTENT_LAZY] && root[OPERATION_MARKS] === since) return;
  // A write frame can judge a failure before its enclosing call settles.
  // The same failure has already been assigned to this unit, whether the
  // gateway recorded its native state as pending or aborted. Judging it
  // again would consume the unit's recovery and doom the transaction.
  const unit = innermostUnitOpenedBy(root, since);
  if (
    unit !== undefined &&
    judgedUnitFailures.has(unit) &&
    judgedUnitFailures.get(unit) === failure
  )
    return;
  const kernelOperation = kernelOperationOf(entry);
  const effectMark = kernelSince ?? root[OPERATION_KERNEL_SINCE] ?? "unknown";
  // A decorated member can settle an inner statement, then reject its outer
  // dispatch. The gateway receipts that inner effect while the kernel cannot
  // give the failed outer dispatch a settled effect mark. Ask failStep to
  // decide from unknown effect evidence in that case.
  const uncertainEffect =
    root[OPERATION_MARKS] > since &&
    effectMark !== "unknown" &&
    STORE_KERNEL.effectMark(kernelOperation) === effectMark;
  if (uncertainEffect) recordStoreOnlyEffect();
  const outcome = failStoreStep(
    kernelOperation,
    uncertainEffect ? "unknown" : effectMark,
  );
  if (outcome === undefined || outcome === "unchanged") return;
  const native = entry[OPERATION_SESSION].native;
  if (outcome === "unit-pending") {
    if (
      unit === undefined ||
      !recordSavepointUnitFailure(native, unit.savepoint, "pending", failure)
    ) {
      throw new CompilerInvariantError(
        "A pending kernel unit has no matching native savepoint.",
      );
    }
    judgedUnitFailures.set(unit, failure);
    return;
  }
  const { enclosingUnit } = entry[OPERATION_SESSION];
  if (
    enclosingUnit !== undefined &&
    recordSavepointUnitFailure(native, enclosingUnit, "pending", failure)
  ) {
    return;
  }
  doomNativeTransaction(native, failure);
}

/**
 * The innermost unit `root` holds open whose savepoint was established when
 * its marks were at most `since`: the one whose rollback undoes everything
 * the failing work did.
 */
function innermostUnitOpenedBy(
  root: Operation,
  since: number,
): OperationUnit | undefined {
  const units = root[OPERATION_UNITS];
  if (units === undefined) return undefined;
  for (let index = units.length - 1; index >= 0; index -= 1) {
    const unit = units[index];
    if (unit !== undefined && unit.marksAtOpen <= since) return unit;
  }
  return undefined;
}

/** The failure a unit `root` holds open was left pending with, if any. */
function pendingUnitFailure(
  root: Operation,
): Readonly<{ cause: unknown }> | undefined {
  const units = root[OPERATION_UNITS];
  if (units === undefined) return undefined;
  const native = root[OPERATION_SESSION].native;
  for (const unit of units) {
    const pending = pendingSavepointUnitFailure(native, unit.savepoint);
    if (pending !== undefined) return pending;
  }
  return undefined;
}

/**
 * Runs `run`, the scope of a savepoint unit `entry`'s root call holds, whose
 * savepoint `savepoint` is established (`undefined` when no session records
 * one): the unit the boundary rule ({@link failAtBoundary}) leaves a failure
 * pending on while it runs. A scope that asks to release a unit a failure was
 * left pending on rolls it back instead, with that failure as the cause: a
 * pending unit never releases.
 */
export async function runOperationSavepointScope<T>(
  entry: OperationEntry,
  savepoint: EstablishedSavepoint | undefined,
  run: () => Promise<SavepointDecision<T>>,
  kernelUnit?: SessionKernelOperation,
): Promise<SavepointDecision<T>> {
  if (!isOperation(entry) || savepoint === undefined) return run();
  const root = entry[OPERATION_ROOT];
  const enclosingKernelUnit = activeKernelUnits.get(root);
  if (kernelUnit !== undefined) activeKernelUnits.set(root, kernelUnit);
  const units = (root[OPERATION_UNITS] ??= []);
  const unit: OperationUnit = {
    marksAtOpen: root[OPERATION_MARKS],
    savepoint,
  };
  units.push(unit);
  try {
    const decision = await run();
    if (decision.action === "release") {
      const pending = pendingSavepointUnitFailure(
        entry[OPERATION_SESSION].native,
        savepoint,
      );
      if (pending !== undefined) throw pending.cause;
    }
    return decision;
  } finally {
    units.splice(units.lastIndexOf(unit), 1);
    if (kernelUnit !== undefined) {
      if (enclosingKernelUnit === undefined) activeKernelUnits.delete(root);
      else activeKernelUnits.set(root, enclosingKernelUnit);
    }
  }
}

/**
 * The savepoint checkpoint of `entry`'s root call's marks
 * (`registerSavepointState`): a unit that rolls back restores them to what
 * they were as it opened, since what its rollback undid can no longer be an
 * effect of the call. A restore never raises them: an enclosing unit's
 * rollback, which restores every checkpoint registered inside it too, lands
 * on the lowest. `undefined` on the pooled root.
 */
export function operationMarksCheckpoint(
  entry: OperationEntry,
): (() => () => void) | undefined {
  if (!isOperation(entry)) return undefined;
  const root = entry[OPERATION_ROOT];
  return () => {
    const marksAtOpen = root[OPERATION_MARKS];
    return () => {
      root[OPERATION_MARKS] = Math.min(root[OPERATION_MARKS], marksAtOpen);
    };
  };
}

let operationMarksObserver: ((root: OperationEntry) => void) | undefined;

/**
 * @internal Test seam: `observer` sees each root call whose counter the
 * gateway advances, as it advances, until the returned restore is called.
 */
export function observeOperationEffectMarks(
  observer: (root: OperationEntry) => void,
): () => void {
  const enclosing = operationMarksObserver;
  operationMarksObserver = observer;
  return () => {
    operationMarksObserver = enclosing;
  };
}

/**
 * @internal Test seam: the effect-bearing statements `entry`'s root call has
 * dispatched and seen settle, as the write gateway counted them; `0` on the
 * pooled root, which has no gateway.
 */
export function operationEffectMarks(entry: OperationEntry): number {
  return isRootOperation(entry) ? 0 : (
      (mintedOperations.get(entry)?.[OPERATION_ROOT][OPERATION_MARKS] ?? 0)
    );
}

/** The kernel's effect mark at a Store work boundary, when it has a session. */
export function operationKernelEffectMark(
  entry: OperationEntry,
): EffectMark | undefined {
  if (!(OPERATION_SESSION in entry)) return undefined;
  const root = entry[OPERATION_ROOT];
  if (root[OPERATION_EXTENT_LAZY]) return undefined;
  const call = activeKernelUnits.get(root) ?? root[OPERATION_KERNEL];
  return call === undefined ? undefined : STORE_KERNEL.effectMark(call);
}

/**
 * @internal Test seam: the kernel's view of `entry`'s session (`Kernel.view`);
 * `undefined` on the pooled root. Production code never branches on it.
 */
export function kernelViewOf(
  entry: OperationEntry,
): GenerationView | undefined {
  if (isRootOperation(entry)) {
    const root = rootCallBackends.get(entry);
    if (root === undefined) {
      throw new CompilerInvariantError("A root call has no original backend.");
    }
    return STORE_KERNEL.view(STORE_KERNEL.rootSession(root));
  }
  const operation = mintedOperations.get(entry);
  return operation === undefined ? undefined : (
      STORE_KERNEL.view(operation[OPERATION_SESSION][SESSION_KERNEL])
    );
}

/** @internal The kernel session a Store transaction session opened. */
export function kernelSessionOf<Engine extends TransactionBackend>(
  session: TransactionSession<Engine>,
): KernelSession<OperationScoped<Engine>> {
  return session[SESSION_KERNEL];
}

/** What `entry`'s statements go through: the root, or the operation's handle. */
export function operationEntryBackend(entry: OperationEntry): StatementBackend {
  return (
    isRootOperation(entry) ? entry[ROOT_CALL].backend
    : isOperation(entry) ? entry.backend
    : entry
  );
}

/**
 * What `entry`'s control statements go through: the root, or the
 * operation's {@link Operation.control}.
 */
export function operationEntryControl(entry: OperationEntry): StatementBackend {
  return (
    isRootOperation(entry) ? entry[ROOT_CALL].backend
    : isOperation(entry) ? entry.control
    : entry
  );
}

/**
 * The executor's mint for the target it hands row work: the transaction it
 * opened for this write, the root a non-interactive write runs on, or the
 * operation-scoped target it was given. Returns the same object.
 */
export function scopeWriteFrameTarget<T extends object>(
  target: T,
): OperationScoped<T> {
  // eslint-disable-next-line no-restricted-syntax -- This module is the mint: the one place a target may be asserted to the operation brand.
  return target as OperationScoped<T>;
}

// ---------------------------------------------------------------------------
// Boundary mints: the engine members that open a specialised transaction
// ---------------------------------------------------------------------------

type SchemaWriteOptions = Parameters<
  NonNullable<GraphBackend["schemaWriteTransaction"]>
>[2];

/**
 * The engine's schema-write opener as Store code calls it: the same opener,
 * whose callback receives an operation of a session opened over the
 * schema-write transaction the engine passes.
 */
export type StoreSchemaWriteTransaction = <T>(
  graphId: string,
  fn: (operation: Operation<SchemaWriteTransactionBackend>) => Promise<T>,
  options?: SchemaWriteOptions,
) => Promise<T>;

/** The engine's schema-write opener as the engine grants it. */
type GrantedSchemaWriteTransaction = <T>(
  graphId: string,
  fn: (
    transaction: StoreTransactionBackend<SchemaWriteTransactionBackend>,
  ) => Promise<T>,
  options?: SchemaWriteOptions,
) => Promise<T>;

/**
 * An engine member that runs a preflight inside the schema-write transaction
 * it opens, as Store code calls it: the same member, whose preflight receives
 * an operation of a session opened over the preflight target the engine
 * passes.
 */
type StoreSchemaPreflightMember<Params, Result> = (
  params: Params,
  preflight: (
    operation: Operation<SchemaCommitPreflightBackend>,
  ) => Promise<void>,
) => Promise<Result>;

/** A preflight-running engine member as the engine grants it. */
type GrantedSchemaPreflightMember<Params, Result> = (
  params: Params,
  preflight: (
    transaction: StoreTransactionBackend<SchemaCommitPreflightBackend>,
  ) => Promise<void>,
) => Promise<Result>;

/** {@link storeCommitSchemaVersionWithPreflight}'s member, as the engine grants it. */
type GrantedCommitSchemaVersionWithPreflight = GrantedSchemaPreflightMember<
  Parameters<NonNullable<GraphBackend["commitSchemaVersionWithPreflight"]>>[0],
  Awaited<
    ReturnType<NonNullable<GraphBackend["commitSchemaVersionWithPreflight"]>>
  >
>;

/** {@link storeSetActiveVersionWithPreflight}'s member, as the engine grants it. */
type GrantedSetActiveVersionWithPreflight = GrantedSchemaPreflightMember<
  Parameters<NonNullable<GraphBackend["setActiveVersionWithPreflight"]>>[0],
  Awaited<
    ReturnType<NonNullable<GraphBackend["setActiveVersionWithPreflight"]>>
  >
>;

/** {@link storeCommitSchemaVersionWithPreflight}'s member, as Store code calls it. */
export type StoreCommitSchemaVersionWithPreflight = StoreSchemaPreflightMember<
  Parameters<NonNullable<GraphBackend["commitSchemaVersionWithPreflight"]>>[0],
  Awaited<
    ReturnType<NonNullable<GraphBackend["commitSchemaVersionWithPreflight"]>>
  >
>;

/** {@link storeSetActiveVersionWithPreflight}'s member, as Store code calls it. */
export type StoreSetActiveVersionWithPreflight = StoreSchemaPreflightMember<
  Parameters<NonNullable<GraphBackend["setActiveVersionWithPreflight"]>>[0],
  Awaited<
    ReturnType<NonNullable<GraphBackend["setActiveVersionWithPreflight"]>>
  >
>;

/**
 * The boundary mint for the schema-write transaction: the engine's own
 * `schemaWriteTransaction`, or `undefined` when the backend has none,
 * wrapped so that its callback receives an operation of a session opened
 * over the transaction the engine passes. That transaction is the one place
 * a {@link StoreTransactionBackend} specialised to
 * {@link SchemaWriteTransactionBackend} exists.
 *
 * It takes the member as the call site reads it off the backend
 * (`storeX(backend.member)`), so every engine member read stays where it is
 * written, and returns that same function. `tests/operation-scope-ratchet.test.ts`
 * checks that every argument of a boundary mint is a read of its own member:
 * a function the Store wrote itself could call the callback with an ordinary
 * transaction, and for the preflight target no type can tell the two apart.
 */
export function storeSchemaWriteTransaction(
  open: GraphBackend["schemaWriteTransaction"],
): StoreSchemaWriteTransaction | undefined {
  /* eslint-disable no-restricted-syntax -- This module is the mint: the schema-write specialisation is granted here, at the engine member that opens that transaction, and nowhere else. */
  const granted = open as GrantedSchemaWriteTransaction | undefined;
  /* eslint-enable no-restricted-syntax */
  return granted === undefined ? undefined : (
      (graphId, fn, options) =>
        granted(
          graphId,
          (transaction) =>
            fn(
              enterOperation(
                openTransactionSession<SchemaWriteTransactionBackend>(
                  transaction,
                ),
              ),
            ),
          options,
        )
    );
}

/**
 * The boundary mint for a schema commit's preflight: the engine's own
 * `commitSchemaVersionWithPreflight`, or `undefined` when the backend has
 * none, wrapped so that its preflight receives an operation of a session
 * opened over the target the engine passes. That target is one of the two
 * places a
 * {@link StoreTransactionBackend} specialised to
 * {@link SchemaCommitPreflightBackend} exists. Member for member that target
 * IS an ordinary transaction (each extra member is optional), so no type can
 * tell the two apart where a callback is written; only the engine member that
 * runs the preflight can.
 *
 * It takes the member as the call site reads it off the backend
 * (`storeX(backend.member)`), so every engine member read stays where it is
 * written, and returns that same function. `tests/operation-scope-ratchet.test.ts`
 * checks that every argument of a boundary mint is a read of its own member:
 * a function the Store wrote itself could call the callback with an ordinary
 * transaction, and for the preflight target no type can tell the two apart.
 */
export function storeCommitSchemaVersionWithPreflight(
  commit: GraphBackend["commitSchemaVersionWithPreflight"],
): StoreCommitSchemaVersionWithPreflight | undefined {
  /* eslint-disable no-restricted-syntax -- This module is the mint: the preflight specialisation is granted here, at the engine member that runs the preflight, and nowhere else. */
  const granted = commit as GrantedCommitSchemaVersionWithPreflight | undefined;
  /* eslint-enable no-restricted-syntax */
  return granted === undefined ? undefined : (
      (params, preflight) =>
        granted(params, (transaction) =>
          preflight(
            enterOperation(
              openTransactionSession<SchemaCommitPreflightBackend>(transaction),
            ),
          ),
        )
    );
}

/**
 * The boundary mint for a reactivation's preflight: the engine's own
 * `setActiveVersionWithPreflight`, or `undefined` when the backend has
 * none, wrapped so that its preflight receives an operation of a session
 * opened over the target the engine passes. That target is the other place
 * a preflight-specialised {@link StoreTransactionBackend} exists.
 *
 * It takes the member as the call site reads it off the backend
 * (`storeX(backend.member)`), so every engine member read stays where it is
 * written, and returns that same function. `tests/operation-scope-ratchet.test.ts`
 * checks that every argument of a boundary mint is a read of its own member:
 * a function the Store wrote itself could call the callback with an ordinary
 * transaction, and for the preflight target no type can tell the two apart.
 */
export function storeSetActiveVersionWithPreflight(
  activate: GraphBackend["setActiveVersionWithPreflight"],
): StoreSetActiveVersionWithPreflight | undefined {
  /* eslint-disable no-restricted-syntax -- This module is the mint: the preflight specialisation is granted here, at the engine member that runs the preflight, and nowhere else. */
  const granted = activate as GrantedSetActiveVersionWithPreflight | undefined;
  /* eslint-enable no-restricted-syntax */
  return granted === undefined ? undefined : (
      (params, preflight) =>
        granted(params, (transaction) =>
          preflight(
            enterOperation(
              openTransactionSession<SchemaCommitPreflightBackend>(transaction),
            ),
          ),
        )
    );
}

/**
 * A schema-write transaction the engine adopted, as Store code receives it:
 * the Store form of the adopted transaction, and the schema it found active.
 */
type StoreAdoptedSchemaWriteTransaction = Readonly<{
  backend: StoreTransactionBackend<AdoptedSchemaWriteTransaction["backend"]>;
  activeSchema: AdoptedSchemaWriteTransaction["activeSchema"];
}>;

/** {@link storeAdoptSchemaWriteTransaction}'s member, as Store code calls it. */
export type StoreAdoptSchemaWriteTransaction<TNativeTransaction> = (
  ...args: Parameters<
    NonNullable<
      AdapterBackend<TNativeTransaction>["adoptSchemaWriteTransaction"]
    >
  >
) => Promise<StoreAdoptedSchemaWriteTransaction>;

/**
 * The boundary mint for an adopted schema-write transaction: the adapter
 * backend's own `adoptSchemaWriteTransaction`, or `undefined` when there
 * is none. The transaction it resolves to is the one place a
 * {@link StoreTransactionBackend} specialised to the adopted schema-write
 * transaction exists.
 *
 * It takes the member as the call site reads it off the backend
 * (`storeX(backend.member)`), so every engine member read stays where it is
 * written, and returns that same function. `tests/operation-scope-ratchet.test.ts`
 * checks that every argument of a boundary mint is a read of its own member:
 * a function the Store wrote itself could call the callback with an ordinary
 * transaction, and for the preflight target no type can tell the two apart.
 */
export function storeAdoptSchemaWriteTransaction<TNativeTransaction>(
  adopt: AdapterBackend<TNativeTransaction>["adoptSchemaWriteTransaction"],
): StoreAdoptSchemaWriteTransaction<TNativeTransaction> | undefined {
  /* eslint-disable no-restricted-syntax -- This module is the mint: the adopted schema-write specialisation is granted here, at the engine member that adopts that transaction, and nowhere else. */
  return adopt as
    StoreAdoptSchemaWriteTransaction<TNativeTransaction> | undefined;
  /* eslint-enable no-restricted-syntax */
}

// ---------------------------------------------------------------------------
// The statement facades' operations (`src/backend/statements.ts`)
// ---------------------------------------------------------------------------

// Declared only and never exported: only `rootStatementOperation` hands a
// root backend out as a root call's operation.
const ROOT_CALL: unique symbol = Symbol("typegraph.rootCall");
const rootCallBackends = new WeakMap<object, GraphBackend>();

/** One call on a pooled root backend. */
type RootOperation = Readonly<{
  [ROOT_CALL]: Readonly<{ backend: GraphBackend; kernel: KernelOperation }>;
}>;

/** Checks the mint-owned root brand without observing backend Proxy traps. */
function isRootOperation(source: object): source is RootOperation {
  return rootCallBackends.has(source);
}

declare const STATEMENT_KEYS: unique symbol; // declared only: never exported, never present at run time

/**
 * The phantom arm of a keyed source: the keys its holder may dispatch or test,
 * contravariant in `K`. No value ever has this type alone, and no operation
 * type carries it.
 */
export type StatementKeys<K extends DispatchKey> = Readonly<{
  [STATEMENT_KEYS]: (key: K) => void;
}>;

/**
 * What the statement facades take as an operation: one of a transaction
 * session, or the pooled root as a root call's. Opaque to its holders, who
 * only hand it to the facades.
 */
export type StatementOperation = Operation | RootOperation;

/**
 * The statement source a capability-bundle binding dispatches through, for a
 * port a caller has not narrowed to a source yet. At run time the port is a
 * backend object, whose members the facade's legacy arm reads one by one, so
 * this only renames its type. Deleted with the legacy arm (C6b-L).
 */
export function legacyBundleSource(
  port:
    StatementSource | StatementKeys<never> | Readonly<Partial<GraphBackend>>,
): StatementSource {
  // eslint-disable-next-line no-restricted-syntax -- This module is the mint: a legacy bundle port is a backend object, and it is named a source here and nowhere else.
  return port as StatementSource;
}

/**
 * A keyed source as the statement it is: at run time every keyed source is an
 * operation or a legacy backend value. The phantom arm has no run-time
 * inhabitant, so this only erases it.
 */
export function unkeyedSource(
  source: StatementSource | StatementKeys<never>,
): StatementSource {
  // eslint-disable-next-line no-restricted-syntax -- This module is the mint: the keyed phantom arm has no run-time inhabitant, and it is erased here and nowhere else.
  return source as StatementSource;
}

/**
 * The mint where a root Store call (`withRootRead` / `withRootWrite`) runs:
 * the root backend itself, as that call's operation.
 */
export function rootStatementOperation(
  root: GraphBackend,
  call: KernelOperation,
): RootOperation {
  const operation: RootOperation = {
    [ROOT_CALL]: Object.freeze({ backend: root, kernel: call }),
  };
  Object.freeze(operation);
  rootCallBackends.set(operation, root);
  return operation;
}

/** The pooled backend behind a root operation or the pooled backend itself. */
export function rootBackendOf(
  source: GraphBackend | RootOperation,
): GraphBackend {
  return isRootOperation(source) ? source[ROOT_CALL].backend : source;
}

/**
 * The backend `source`'s statements go through: an operation's handle, or
 * `source` itself when it is the root's operation or a backend value.
 */
export function statementHandle(
  source: StatementOperation | LegacyStatementSource,
): LegacyStatementSource {
  return (
    isRootOperation(source) ? source[ROOT_CALL].backend
    : isOperation(source) ? source.backend
    : source
  );
}

/**
 * `operation` with `table` in front of the backend its statements go through
 * now: the same call's operation, of the same session
 * or the root's derivation as the root call's
 * operation. `restates`: the overlay restates its base's capabilities;
 * otherwise `deriveBackend` attenuates them for the overridden keys.
 */
export function overlayStatementOperation(
  operation: StatementOperation,
  table: OverrideTable,
  restates: boolean,
): StatementOperation {
  if (isRootOperation(operation)) {
    const base = operation[ROOT_CALL];
    const kernel = STORE_KERNEL.withOverrides(
      base.kernel,
      table,
      restates ? "restate" : "attenuate",
    );
    const overlaid = rootStatementOperation(
      deriveBackend(base.backend, { capabilities: kernel.capabilities }),
      kernel,
    );
    bindRootDispatchBackend(kernel, overlaid[ROOT_CALL].backend);
    rootCallBackends.set(
      overlaid,
      rootCallBackends.get(operation) ?? base.backend,
    );
    return overlaid;
  }
  return overlayOperation(operation, table, restates);
}

/** The same session operation with `table` over its statement backend. */
export function overlayOperation(
  operation: Operation,
  table: OverrideTable,
  restates: boolean,
): Operation {
  const base = operation.backend;
  return rebindOperation(
    operation,
    deriveBackend(
      base,
      overrideTableMembers(
        base,
        table,
        restates,
        isCaptureOverrideTable(table) ? operationSession(operation) : undefined,
      ),
    ),
    {
      kind: "withOverrides",
      parent: operation,
      table,
      attestation: restates ? "restate" : "attenuate",
    },
  );
}

/**
 * `operation` with none of its overlays: the same call's operation over the
 * session's undecorated holding ({@link Operation.control}), session capture
 * included; the root's operation unchanged.
 */
export function unoverlaidStatementOperation(
  operation: StatementOperation,
): StatementOperation {
  if (isRootOperation(operation)) {
    const original = rootCallBackends.get(operation);
    if (original === undefined) {
      throw new CompilerInvariantError(
        "A root call has no backend to restore.",
      );
    }
    return rootStatementOperation(
      original,
      STORE_KERNEL.unoverlaid(operation[ROOT_CALL].kernel),
    );
  }
  const minted = mintedOperations.get(operation);
  return minted === undefined ? operation : (
      rebindOperation(minted, minted.control, {
        kind: "unoverlaid",
        parent: minted,
      })
    );
}

/**
 * Installs `table`, capture keys only, on `session`'s statement surface:
 * every operation entered from the session afterwards hands out a surface
 * whose overridden members run the table's overrides, restating the
 * surface's capabilities as recorded capture's overlay does. Operations
 * already entered keep the surface they hold.
 */
export function installSessionCaptureOverrides<T extends CaptureOverrideTable>(
  session: TransactionSession,
  table: ExactKeys<T, CaptureKey>,
): void {
  if (handedOutSessions.has(session)) {
    throw new CompilerInvariantError(
      "A session capture table cannot be installed after the session's surface was handed out.",
      { code: "SESSION_SURFACE_HANDED_OUT" },
    );
  }
  if (settledBoundSessions.has(session)) {
    const activeCalls = [...STORE_KERNEL.view(session[SESSION_KERNEL]).calls]
      .map(([id, state]) => `${id} (${state})`)
      .join(", ");
    throw new CompilerInvariantError(
      `A session capture table cannot be installed after its binder settled; active calls: ${activeCalls.length === 0 ? "none" : activeCalls}.`,
      { code: "SESSION_CAPTURE_LATE_INSTALL" },
    );
  }
  assertCaptureTable(table);
  const held = session[SESSION_TRANSACTION];
  // The kernel generation belongs to this session. Its capture delegate
  // reads the same live state as the legacy statement overlay, without
  // cloning the Store's shared override table or changing a gateway proxy.
  Object.defineProperty(session[SESSION_KERNEL], "recorded", {
    value: session.recorded,
  });
  const surface = deriveBackend(
    held,
    overrideTableMembers(
      held,
      table,
      true,
      isCaptureOverrideTable(table) ? session : undefined,
    ),
  );
  STORE_KERNEL.installSessionCaptureOverrides(session[SESSION_KERNEL], table);
  session[SESSION_TRANSACTION] = sessionGateway(
    surface,
    sessionLiveness(session),
  );
  const captureTable: CaptureSnapshotTable = table;
  const capturedTable: OverrideTable = Object.fromEntries(
    Object.entries(captureTable),
  );
  const sessionTables = sessionCaptureTables.get(session);
  if (sessionTables === undefined) {
    throw new CompilerInvariantError(
      "A kernel session has no capture table record.",
    );
  }
  sessionTables.push(capturedTable);
}

const handedOutSessions = new WeakSet<TransactionSession>();
const settledBoundSessions = new WeakSet<TransactionSession>();

/** @internal The session's stored backend, without a handed-out surface or call layer. */
export function sessionBackendForNarrowing<Engine extends TransactionBackend>(
  session: TransactionSession<Engine>,
): OperationScoped<Engine> {
  return session[SESSION_TRANSACTION];
}

/** The current statement surface for code the kernel does not run: a transaction callback a backend layer hands out, or a surface a binder derives from. */
export function sessionSurface<Engine extends TransactionBackend>(
  session: TransactionSession<Engine>,
): OperationScoped<Engine> {
  handedOutSessions.add(session);
  return STORE_KERNEL.sessionSurface(session[SESSION_KERNEL]);
}
