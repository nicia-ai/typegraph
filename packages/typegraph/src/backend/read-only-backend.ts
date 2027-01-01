/**
 * The one seam that turns a writable bundled backend into a read-only one.
 *
 * Admission is computed from `backendMemberAccess`, the owner of "can this
 * member write", over every member the backend has. A member added to the
 * backend is therefore refused here as soon as it is classified, and a member
 * nobody classified is refused until someone does. Every Store write reaches
 * the database through one of these members, or through a transaction this
 * module refuses to open for writing. `../store/read-only-store.ts` makes the
 * Store's write verbs fail before the reads some of them start with.
 */
import { UnsupportedBackendCapabilityError } from "../errors";
import { hasWriteIntent } from "../query/sql-intent";
import {
  holdReadOnlyTransaction,
  openTypeGraphTransaction,
  resolveNativeTransactionState,
  transactionBodyOf,
} from "../store/native-transaction-state";
import { typeGraphGlobalSymbol } from "../utils/global-symbol";
import { isSqliteReadOnlyError } from "../utils/sql-errors";
import { backendKeys, deriveBackend } from "./derive-backend";
import { backendMemberAccess } from "./member-access";
import {
  type AdapterBackend,
  type GraphCommandPort,
  type RunOptionallyInTransactionOptions,
} from "./types";

type AsyncMember = (...args: readonly unknown[]) => Promise<unknown>;

// Read through a derivation, so a decorated read-only backend stays one.
const READ_ONLY_BACKEND: unique symbol = typeGraphGlobalSymbol(
  "read-only-backend-v1",
);

/** Names a transaction's scope when no Store has bound it to one graph. */
const EVERY_GRAPH = "*";

/** The typed refusal of every write a read-only backend is asked for. */
export function readOnlyBackendRefusal(
  operation: string,
  cause?: unknown,
): UnsupportedBackendCapabilityError {
  const error = new UnsupportedBackendCapabilityError(
    operation,
    "write transaction access",
    { accessMode: "read_only", reason: "read_only_backend" },
    'This database was opened read-only. Reopen it with openMode: "existing" to write. ' +
      'For a multi-statement read, pass accessMode: "read_only" to transaction().',
  );
  if (cause !== undefined) {
    // Match the non-enumerable Error.cause the native constructor creates.
    Object.defineProperty(error, "cause", {
      configurable: true,
      value: cause,
      writable: true,
    });
  }
  return error;
}

/**
 * Raw SQL carries no classification TypeGraph can trust, so the engine is what
 * refuses an unmarked write. Its refusal is reported as the typed one.
 */
async function refuseEngineReadOnlyError<T>(
  operation: string,
  run: () => Promise<T>,
): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (isSqliteReadOnlyError(error))
      throw readOnlyBackendRefusal(operation, error);
    throw error;
  }
}

function readOnlyTransaction(
  operation: string,
  member: AsyncMember,
): AsyncMember {
  return (...args) => {
    const [body, options] = args as readonly [
      AsyncMember,
      Readonly<{ accessMode?: unknown }> | undefined,
    ];
    if (options?.accessMode !== "read_only")
      return Promise.reject(readOnlyBackendRefusal(operation));
    // Holding the scope makes the transaction's own members refuse writes, as
    // they do inside `store.transaction(fn, { accessMode: "read_only" })`.
    const scoped: AsyncMember = async (...bodyArguments) => {
      const release = holdReadOnlyTransaction(
        resolveNativeTransactionState(bodyArguments[0] as object),
        EVERY_GRAPH,
      );
      try {
        return await body(...bodyArguments);
      } finally {
        release();
      }
    };
    const open = () => member(scoped, options);
    const ownedByTypeGraph = transactionBodyOf(body) === "typegraph";
    return refuseEngineReadOnlyError(operation, () =>
      ownedByTypeGraph ? openTypeGraphTransaction(scoped, open) : open(),
    );
  };
}

function readOnlyMember(key: PropertyKey, value: unknown): unknown {
  const operation = `backend.${String(key)}()`;
  const access = backendMemberAccess(key);
  if (key === "commands") {
    const port = value as GraphCommandPort;
    return {
      session: port.session,
      execute: () =>
        Promise.reject(readOnlyBackendRefusal("backend.commands.execute()")),
    } satisfies GraphCommandPort;
  }
  if (typeof value !== "function") return value;
  const member = value as AsyncMember;
  switch (key) {
    case "transaction":
    case "transactionWithNative": {
      return readOnlyTransaction(operation, member);
    }
    // Adoption binds a caller's transaction without stating an access mode,
    // and it is synchronous by contract.
    case "adoptTransaction": {
      return () => {
        throw readOnlyBackendRefusal(operation);
      };
    }
    // By contract a statement that returns no rows: a write or DDL.
    case "executeStatement": {
      return () => Promise.reject(readOnlyBackendRefusal(operation));
    }
  }
  if (access === "read") return member;
  if (access === "raw") {
    return (...args: readonly unknown[]) =>
      hasWriteIntent(args[0]) ?
        Promise.reject(readOnlyBackendRefusal(operation))
      : refuseEngineReadOnlyError(operation, () => member(...args));
  }
  return () => Promise.reject(readOnlyBackendRefusal(operation));
}

/**
 * Derives a backend that serves every read of `backend` and refuses every
 * write with one typed error before a statement is sent.
 */
export function deriveReadOnlyBackend<TNativeTransaction>(
  backend: AdapterBackend<TNativeTransaction>,
): AdapterBackend<TNativeTransaction> {
  const overlay = Object.fromEntries([
    ...backendKeys(backend).flatMap((key) => {
      const value: unknown = Reflect.get(backend, key);
      const member = readOnlyMember(key, value);
      return member === value ? [] : [[key, member] as const];
    }),
    // Stated so the derivation does not withdraw what the overridden write
    // members advertise: a write must reach its refusal, not a capability check.
    ["capabilities", backend.capabilities] as const,
    [READ_ONLY_BACKEND, true] as const,
  ]) as Partial<AdapterBackend<TNativeTransaction>>;
  return deriveBackend<AdapterBackend<TNativeTransaction>>(backend, overlay);
}

/** Whether `backend` is, or is derived from, a read-only backend. */
export function isReadOnlyBackend(backend: object): boolean {
  return Reflect.get(backend, READ_ONLY_BACKEND) === true;
}

/**
 * The options of a read that opens its own transaction without an access mode.
 * A read-only backend opens no other kind; a writable one keeps the
 * transaction it has always opened.
 */
export function readOnlyBackendTransactionOptions(
  backend: object,
): RunOptionallyInTransactionOptions | undefined {
  return isReadOnlyBackend(backend) ?
      { transaction: { accessMode: "read_only" } }
    : undefined;
}
