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
 * - **A read** (the taxonomy's `read` class, the raw-SQL members that execute
 *   a statement, and the members of a probe bag) opens no savepoint, and is a
 *   call for its whole extent: refused while a unit is open on the handle,
 *   then in flight there until its promise settles, so a unit that would open
 *   meanwhile is refused.
 * - **An adoption** (`adoptTransaction`, `adoptSchemaWriteTransaction`) binds
 *   a session over the handle it is handed: refused while a unit is open on
 *   THAT handle. Adopting a unit's own savepoint handle, inside the unit, is
 *   the unit composing on its own handle and is not refused.
 * - **Every other callable member** is refused while a unit is open on the
 *   handle or a read is in flight there, at its entry: it may open a unit
 *   after statements of its own (a schema commit reads its preflight first),
 *   and is refused before any of them. A unit it opens
 *   (`runRootSavepointUnit`) is admitted again when it opens, so the member
 *   is not held in flight itself: its own unit would otherwise be refused
 *   beside it.
 * - **Not a call**: a value, a synchronous derivation that issues no
 *   statement, and `close` ({@link UNADMITTED_MEMBER_REASONS}).
 *
 * `createSqlBackend` applies the overlay through `deriveBackend`, so every proof the engine
 * recorded on its backend (the native-transaction record among them) is
 * reached along the derivation chain, and the members the engine's own
 * transactions call on it (`EngineAssemblyContext.self()`) are the
 * unadmitted originals: a unit's own work is never refused by the unit.
 */
import {
  admitRootCall,
  admitRootRead,
  admitSynchronousRootCall,
} from "../../../store/root-savepoint-units";
import type { ExactBackendOverlay } from "../../derive-backend";
import { GRAPH_BACKEND_MEMBER_CLASSES } from "../../member-classes";
import type { NativeHandle } from "../../native-transaction-handle";
import type { AdapterBackend, GraphCommandPort } from "../../types";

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

/** Raw-SQL members that execute one statement; `compileSql` only compiles. */
const STATEMENT_MEMBER_KEYS = [
  "execute",
  "executeRaw",
  "executeStatement",
  "executeTemporaryStatement",
] as const;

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
): Readonly<Record<string, unknown>> {
  return Object.fromEntries(
    Object.entries(bag).map(([key, value]) => {
      if (typeof value !== "function") return [key, value];
      const read = value as AsyncMember;
      return [
        key,
        (...args: readonly unknown[]) =>
          admitRootRead(handle, () => read(...args)),
      ];
    }),
  );
}

function admittedCommandPort(
  port: GraphCommandPort,
  handle: NativeHandle,
): GraphCommandPort {
  return {
    session: port.session,
    execute: (command, context) =>
      admitRootCall(handle, () => port.execute(command, context)),
  };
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
    );
  }
  if (key === "commands" && typeof value === "object" && value !== null) {
    return admittedCommandPort(value as GraphCommandPort, admission.handle);
  }
  if (typeof value !== "function" || key in UNADMITTED_MEMBER_REASONS) {
    return value;
  }
  const member = value as AsyncMember;
  if (key === SYNCHRONOUS_ADOPTION_KEY) {
    return (...args: readonly unknown[]) => {
      const adopted = admission.handleOf(args[0]);
      if (adopted !== undefined) admitSynchronousRootCall(adopted);
      return member(...args);
    };
  }
  if (ADOPTION_MEMBER_KEYS.has(key)) {
    return (...args: readonly unknown[]) => {
      const adopted = admission.handleOf(args[0]);
      return adopted === undefined ?
          member(...args)
        : admitRootCall(adopted, () => member(...args));
    };
  }
  if (ROOT_READ_MEMBER_KEYS.has(key)) {
    return (...args: readonly unknown[]) =>
      admitRootRead(admission.handle, () => member(...args));
  }
  return (...args: readonly unknown[]) =>
    admitRootCall(admission.handle, () => member(...args));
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
  const entries = Reflect.ownKeys(backend).flatMap((key) => {
    if (typeof key !== "string") return [];
    const value: unknown = Reflect.get(backend, key);
    const admitted = admittedMember(key, value, admission);
    return admitted === value ? [] : [[key, admitted] as const];
  });
  // Every entry re-wraps that exact member of `backend` with the same
  // signature (a probe bag and the command port keep their shape), so the
  // overlay names only members `backend` has.
  return Object.fromEntries(entries);
}
