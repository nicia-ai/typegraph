/**
 * Every member of an engine built over a caller's transaction is admitted as
 * a call of that transaction (`src/store/root-savepoint-units.ts`).
 *
 * Such an engine (`createPostgresBackend(tx)`, `createSqliteBackend(tx)` over
 * a Drizzle transaction object) opens each transaction as a savepoint on the
 * caller's handle, a unit of the caller's transaction. A member that ran
 * while another call's unit was open would run inside that savepoint and be
 * rolled back with it after it reported success; a read would observe the
 * unit's uncommitted rows. Admitting each member at the one place every caller
 * reaches it, rather than at each statement site, is what makes that hold for
 * a member whose statements reach the handle straight through Drizzle, and for
 * a member added later.
 *
 * The admission is decided per member, from the member taxonomy
 * (`src/backend/member-classes.ts`), never from a second hand-kept list:
 *
 * - **A read** (the taxonomy's `read` class, the raw-SQL members that only
 *   read, and the members of a probe bag) opens no savepoint, and is a call
 *   for its whole extent: refused while a unit is open on the handle or
 *   another member is in flight there, then in flight itself until its
 *   promise settles, so a unit or a member that would start meanwhile is
 *   refused. Reads run side by side.
 * - **An adoption** (`adoptTransaction`, `adoptSchemaWriteTransaction`) binds
 *   a session over the handle it is handed: refused while a unit is open on
 *   THAT handle (`"adopted-under-savepoint"`, the reason a Store's own
 *   adoption gives), and `adoptSchemaWriteTransaction` also while a member or a
 *   read is in flight there (`adoptTransaction` binds synchronously and
 *   issues no statement on the handle). Neither is held in
 *   flight by this overlay: schema-write adoption holds the handle itself,
 *   over exactly its probe, fence and schema read, and opens its probe unit
 *   inside that hold. Adopting a unit's own savepoint handle, inside the
 *   unit, is the unit composing on its own handle and is not refused.
 * - **Every other callable member** is a call for its whole extent: refused
 *   at its entry, before any statement, while a unit is open on the handle or
 *   a member or a read is in flight there, then in flight itself until its
 *   promise settles, so no unit, read or member another caller starts on the
 *   handle runs between its statements. A unit it opens itself
 *   (`runRootSavepointUnit`) is its own work and is not refused by it.
 *   `executeStatement` and `executeRaw` run SQL TypeGraph cannot classify,
 *   and `executeTemporaryStatement` changes connection-local state, so each
 *   is such a call, never a read.
 * - **Not a call**: a value, a synchronous derivation that issues no
 *   statement, and `close` ({@link UNADMITTED_MEMBER_REASONS}).
 *
 * `createSqlBackend` applies the overlay through `deriveBackend`, so every proof the engine
 * recorded on its backend (the native-transaction record among them) is
 * reached along the derivation chain, and the members the engine's own
 * transactions call on it (`EngineAssemblyContext.self()`) are the
 * unadmitted originals: a unit's own work is never refused by the unit.
 */
import { hasWriteIntent } from "../../../query/sql-intent";
import {
  admitRootAdoption,
  admitRootCall,
  admitRootRead,
  checkRootSchemaWriteAdoption,
  holdBindingCall,
} from "../../../store/root-savepoint-units";
import { createDataKeyedBag } from "../../../utils/object";
import {
  isTrustedBundledCommandPort,
  isTrustedBundledMember,
  recordBundledMemberFunction,
  recordTrustedBundledCommandPort,
  registerBundledHeldBindingSource,
  registerBundledSavepointControl,
  registerStoreAdoptionHolds,
  resolveBundledExecuteStatementForOwner,
} from "../../bundled-member-trust";
import { carryGraphCommandPortSessionMetadata } from "../../command-contract";
import {
  backendKeys,
  deriveTransactionSessionBackend,
  type ExactBackendOverlay,
} from "../../derive-backend";
import { isUnmutatedBundledLazyBackend } from "../../lazy-backend";
import { backendMemberAccess } from "../../member-access";
import { GRAPH_BACKEND_MEMBER_CLASSES } from "../../member-classes";
import {
  isBundledTransactionBackend,
  type NativeHandle,
  registerBundledTransactionBackend,
} from "../../native-transaction-handle";
import { registerAdmittedNodeInsertMember } from "../../node-insert-refusal";
import type {
  AdapterBackend,
  GraphCommandPort,
  TransactionBackend,
} from "../../types";

function backendWriteOperation(key: PropertyKey): string | undefined {
  return typeof key === "string" && backendMemberAccess(key) === "write" ?
      `backend.${key}()`
    : undefined;
}

function admittedWriteOperation(
  key: PropertyKey,
  writeOperation: string | undefined,
  args: readonly unknown[],
): string | undefined {
  if (key === "transaction" || key === "transactionWithNative") {
    const options = args[1] as Readonly<{ accessMode?: unknown }> | undefined;
    if (options?.accessMode === "read_only") return undefined;
  }
  if (
    typeof key === "string" &&
    backendMemberAccess(key) === "raw" &&
    hasWriteIntent(args[0])
  ) {
    return `backend.${key}()`;
  }
  return writeOperation;
}

/** What an engine built over a caller's transaction admits its calls on. */
export type RootCallAdmission = Readonly<{
  /** The caller's transaction handle the engine was built over. */
  handle: NativeHandle;
  /**
   * A transaction handle passed to an adoption member, as the dialect
   * classifies it; `undefined` for a value that is no handle at all, which
   * the member itself refuses.
   */
  handleOf: (transaction: unknown) => NativeHandle | undefined;
}>;

/**
 * Raw-SQL members admitted as reads: `execute` runs one compiled rows
 * statement. `executeStatement` and `executeRaw` are absent: their SQL is
 * opaque (a write as readily as a read), and `executeTemporaryStatement`
 * changes connection-local state, so each is admitted as a call.
 * `compileSql` only compiles.
 */
const STATEMENT_MEMBER_KEYS = ["execute"] as const;

/** Members admitted as reads (see the module comment). */
const ROOT_READ_MEMBER_KEYS: ReadonlySet<string> = new Set<string>([
  ...GRAPH_BACKEND_MEMBER_CLASSES.read,
  ...STATEMENT_MEMBER_KEYS,
]);

/** Bags of read-only probe functions; each function is admitted as a read. */
const PROBE_BAG_KEYS: ReadonlySet<string> = new Set([
  "catalog",
  "lineage",
  "recordedTime",
]);

/** Adoption members, admitted on the handle they are handed (argument 0). */
const ADOPTION_MEMBER_KEYS: ReadonlySet<string> = new Set([
  "adoptTransaction",
  "adoptSchemaWriteTransaction",
]);

/** The one adoption member that is synchronous by contract. */
const SYNCHRONOUS_ADOPTION_KEY = "adoptTransaction";

/**
 * Callable members that are not calls of the caller's transaction, each with
 * why. `tests/backends/integration/transaction-root-admission.ts` audits that
 * every other member of such an engine is admitted.
 */
const UNADMITTED_MEMBER_REASONS: Readonly<Record<string, string>> = {
  compileSql: "compiles a fragment synchronously; issues no statement",
  identityTableDdl: "derives DDL text synchronously; issues no statement",
  recordedTableDdl: "derives DDL text synchronously; issues no statement",
  close:
    "ends this engine's own use of the caller's transaction; issues no statement on it",
};

type AsyncMember = (...args: readonly unknown[]) => Promise<unknown>;

function admittedReads(
  bag: Readonly<Record<string, unknown>>,
  handle: NativeHandle,
  bagName: string,
): Readonly<Record<string, unknown>> {
  return Object.fromEntries(
    Object.entries(bag).map(([key, value]) => {
      if (typeof value !== "function") return [key, value];
      const read = value as AsyncMember;
      const wrapped = (...args: readonly unknown[]) =>
        admitRootRead(handle, () => read(...args));
      const qualified = `${bagName}.${key}`;
      if (isTrustedBundledMember(qualified, value)) {
        recordBundledMemberFunction(qualified, wrapped);
      }
      return [key, wrapped];
    }),
  );
}

function admittedCommandPort(
  port: GraphCommandPort,
  handle: NativeHandle,
): GraphCommandPort {
  const rawExecute = port.execute;
  const execute: GraphCommandPort["execute"] = (command, context) =>
    admitRootCall(
      handle,
      () => rawExecute(command, context),
      "backend.commands.execute()",
    );
  const trusted = isTrustedBundledCommandPort(port);
  if (trusted) {
    recordBundledMemberFunction("commands.execute", execute);
  }
  const admittedPort = {
    session: port.session,
    execute,
  };
  if (trusted) recordTrustedBundledCommandPort(Object.freeze(admittedPort));
  return admittedPort;
}

function admittedMember(
  key: string,
  value: unknown,
  admission: RootCallAdmission,
): unknown {
  if (PROBE_BAG_KEYS.has(key) && typeof value === "object" && value !== null) {
    return admittedReads(
      value as Readonly<Record<string, unknown>>,
      admission.handle,
      key,
    );
  }
  if (key === "commands" && typeof value === "object" && value !== null) {
    return admittedCommandPort(value as GraphCommandPort, admission.handle);
  }
  if (typeof value !== "function" || key in UNADMITTED_MEMBER_REASONS) {
    return value;
  }
  const member = value as AsyncMember;
  const trusted = isTrustedBundledMember(key, value);
  let wrapped: AsyncMember;
  if (key === SYNCHRONOUS_ADOPTION_KEY) {
    wrapped = (...args: readonly unknown[]) => {
      const adopted = admission.handleOf(args[0]);
      if (adopted !== undefined) admitRootAdoption(adopted);
      return member(...args);
    };
  } else if (ADOPTION_MEMBER_KEYS.has(key)) {
    wrapped = (...args: readonly unknown[]) => {
      const adopted = admission.handleOf(args[0]);
      return adopted === undefined ?
          member(...args)
        : checkRootSchemaWriteAdoption(adopted, () => member(...args));
    };
  } else {
    const writeOperation = backendWriteOperation(key);
    wrapped =
      ROOT_READ_MEMBER_KEYS.has(key) ?
        (...args: readonly unknown[]) =>
          admitRootRead(
            admission.handle,
            () => member(...args),
            admittedWriteOperation(key, writeOperation, args),
          )
      : (...args: readonly unknown[]) =>
          admitRootCall(
            admission.handle,
            () => member(...args),
            admittedWriteOperation(key, writeOperation, args),
          );
  }
  if (trusted) {
    recordBundledMemberFunction(key, wrapped);
  }
  return wrapped;
}

/**
 * The overlay `createSqlBackend` decorates `backend`, an engine built over a
 * caller's transaction, with: every member admitted as a call of that
 * transaction (see the module comment).
 */
export function buildRootCallAdmissionOverlay<TTx>(
  backend: AdapterBackend<TTx>,
  admission: RootCallAdmission,
): ExactBackendOverlay<AdapterBackend<TTx>, Partial<AdapterBackend<TTx>>> {
  const entries = backendKeys(backend).flatMap((key) => {
    if (typeof key !== "string") return [];
    const value: unknown = Reflect.get(backend, key);
    const admitted = admittedMember(key, value, admission);
    return admitted === value ? [] : [[key, admitted] as const];
  });
  // Every entry re-wraps that exact member of `backend` with the same
  // signature (a probe bag and the command port keep their shape), so the
  // overlay names only members `backend` has.
  // The admission wrappers forward every row predicate and lock argument.
  return Object.fromEntries([
    ...entries,
    ["capabilities", backend.capabilities],
  ]);
}

/**
 * The function members of a transaction backend's nested operation ports,
 * each of which issues statements as a member of the backend does.
 */
const BINDING_MEMBER_PORTS: ReadonlySet<PropertyKey> = new Set([
  "commands",
  "catalog",
  "lineage",
  "recordedTime",
]);

// Preserve the adoption-time snapshot of user-supplied probe bags. The
// bundled transaction factories build their own catalog on the bound
// session. Commands are needed to carry the port's session evidence.
const EAGER_BINDING_PORTS = ["commands", "lineage", "recordedTime"] as const;

/** `port`, a nested operation port of `backend`, with its members held. */
function holdBindingPort(
  backend: object,
  portName: PropertyKey,
  port: object,
  writeOperation: string | undefined,
): object {
  const members = createDataKeyedBag<unknown>() as Record<PropertyKey, unknown>;
  const prefix = String(portName);
  for (const key of Reflect.ownKeys(port)) {
    const value: unknown = Reflect.get(port, key, port);
    if (typeof value === "function") {
      const wrapped = (...args: readonly unknown[]) =>
        holdBindingCall(
          backend,
          () => Reflect.apply(value, port, args),
          writeOperation,
        );
      const qualified = `${prefix}.${String(key)}`;
      if (isTrustedBundledMember(qualified, value)) {
        recordBundledMemberFunction(qualified, wrapped);
      }
      members[key] = wrapped;
    } else {
      members[key] = value;
    }
  }
  if (portName === "commands" && isTrustedBundledCommandPort(port)) {
    recordTrustedBundledCommandPort(Object.freeze(members));
  }
  return members;
}

function holdBindingMember(
  backend: object,
  key: PropertyKey,
  value: unknown,
  trustedMembers?: (readonly [PropertyKey, unknown])[],
): unknown {
  const writeOperation = backendWriteOperation(key);
  if (typeof value === "function") {
    const admitted = (...args: readonly unknown[]) =>
      holdBindingCall(
        backend,
        () => Reflect.apply(value, backend, args),
        admittedWriteOperation(key, writeOperation, args),
      );
    if (isTrustedBundledMember(key, value)) {
      if (trustedMembers === undefined) {
        recordBundledMemberFunction(key, admitted);
      } else {
        trustedMembers.push([key, admitted]);
      }
    }
    registerAdmittedNodeInsertMember(key, admitted, value);
    return admitted;
  }
  if (
    BINDING_MEMBER_PORTS.has(key) &&
    typeof value === "object" &&
    value !== null
  ) {
    return holdBindingPort(backend, key, value, writeOperation);
  }
  return value;
}

/**
 * `backend`, the transaction backend a backend's `adoptTransaction` returned
 * over a caller's transaction handle, derived so each of its members, and
 * each member of its nested operation ports, is held as running at that
 * handle from its call until it settles (`holdBindingCall`, `root-savepoint-units.ts`): a batch
 * insert between two of its chunks is still running, so a schema-write
 * adoption that would open its probe savepoint there is refused rather than
 * refusing the batch's next chunk after the first applied. Every bundled
 * adapter's `adoptTransaction` returns its backend through here. The
 * derivation keeps the session's own execution evidence (its atomic batch
 * included); the adapter carries the session's atomic-program registrations
 * onto it (`carryAtomicMutationSessionRegistration`), as it does for every
 * derivation it hands out.
 */
export function holdBindingMembers<Backend extends TransactionBackend>(
  backend: Backend,
  forStore = false,
): Backend {
  const overlay = createDataKeyedBag<unknown>() as Record<PropertyKey, unknown>;
  const bundled = isBundledTransactionBackend(backend);
  const lazy = bundled && isUnmutatedBundledLazyBackend(backend);
  const trustedMembers: (readonly [PropertyKey, unknown])[] = [];
  for (const key of lazy ? EAGER_BINDING_PORTS : backendKeys(backend)) {
    const value: unknown = Reflect.get(backend, key, backend);
    const held = holdBindingMember(backend, key, value, trustedMembers);
    if (held !== value) overlay[key] = held;
  }
  // A Store can attach these holds while installing its gate, before any
  // member escapes. Keep the binding-time snapshot for caller-provided bags.
  // Direct adapter callers need a complete independent binding immediately.
  if (
    forStore &&
    lazy &&
    Object.isExtensible(backend) &&
    isTrustedBundledCommandPort(overlay["commands"]) &&
    Object.isFrozen(overlay["commands"])
  ) {
    const commands = overlay["commands"] as GraphCommandPort;
    carryGraphCommandPortSessionMetadata(backend.commands, commands);
    registerStoreAdoptionHolds(backend, {
      commands,
      member: (key, value) =>
        Object.hasOwn(overlay, key) ?
          overlay[key]
        : holdBindingMember(backend, key, value),
    });
    return backend;
  }
  const wrapped = deriveTransactionSessionBackend(
    backend,
    overlay as Backend,
    lazy ?
      {
        immutable: true,
        mapOwnMember: (key, value) => holdBindingMember(backend, key, value),
      }
    : { immutable: bundled },
  );
  if (bundled) {
    registerBundledTransactionBackend(wrapped, { skipSnapshot: true });
    registerBundledSavepointControl(wrapped, () =>
      resolveBundledExecuteStatementForOwner(backend),
    );
  }
  for (const [memberKey, memberFunction] of trustedMembers) {
    recordBundledMemberFunction(memberKey, memberFunction);
  }
  if (
    lazy &&
    Object.isFrozen(wrapped.commands) &&
    isTrustedBundledCommandPort(wrapped.commands)
  ) {
    registerBundledHeldBindingSource(wrapped, backend);
  }
  return wrapped;
}
