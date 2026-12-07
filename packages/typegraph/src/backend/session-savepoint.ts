/**
 * The one savepoint primitive for work TypeGraph recovers inside an open
 * transaction session.
 *
 * TypeGraph isolates a statement that may fail on purpose — a fused write
 * program's deliberate abort, an imported row the database refuses — behind a
 * savepoint, rolls back to it, and reports the typed refusal while the
 * caller's transaction stays usable. The savepoint itself is plain SQL issued
 * through the session's own control channel.
 *
 * Some drivers additionally track the first failed statement of each
 * transaction scope and rethrow it when that scope ends, unless the statement
 * ran inside one of the driver's own savepoint scopes (postgres-js does). A
 * session on such a driver supplies a {@link DriverSavepointScope}; the
 * primitive enters it between its own `SAVEPOINT` and `RELEASE`, so a failure
 * inside the scope is attributed to the nested driver scope and the enclosing
 * one never sees it. The driver scope sits inside TypeGraph's own savepoint,
 * whose release also releases the driver's — a driver that never releases its
 * scopes would otherwise nest every recovered savepoint one level deeper for
 * the rest of the transaction.
 */
import type { CompiledStatementSql } from "../query/sql-intent";
import type { NativeTransactionState } from "../store/native-transaction-state";
import { typeGraphGlobalSymbol } from "../utils/global-symbol";
import {
  backendDerivationChain,
  backendDerivationRoot,
} from "./derive-backend";
import { nativeTransactionRegistry } from "./native-transaction-registry";
import {
  type EstablishedSavepoint,
  establishSavepoint,
  recordSavepointRestoration,
  restoreSavepointUnit,
} from "./statement-failure-evidence";

/**
 * Which cleanup statement of a savepoint unit is issued: the `ROLLBACK TO`
 * that recovers it, or the `RELEASE` that ends it.
 */
export type SavepointCleanup = "rollback" | "release";

/**
 * Submit exactly one cleanup statement on the binding that opened the unit:
 * the owned recovery grant, which the refusals of a doomed transaction and
 * (for a `ROLLBACK TO`) of a failed unit admit.
 */
export async function executeOwnedSavepointCleanup(
  query: CompiledStatementSql,
  target: object,
  generation: object,
  cleanup: SavepointCleanup,
  submit: (query: CompiledStatementSql) => Promise<unknown>,
): Promise<void> {
  const evidence = nativeTransactionRegistry.savepointCleanup;
  evidence.set(query, {
    binding: backendDerivationRoot(target),
    generation,
    cleanup,
  });
  try {
    await submit(query);
  } finally {
    evidence.delete(query);
  }
}

/** The grant of `query`, when it was issued at the same binding and generation. */
function ownedSavepointCleanupGrant(
  query: unknown,
  target: object,
  generation: object,
) {
  const grant =
    typeof query === "object" && query !== null ?
      nativeTransactionRegistry.savepointCleanup.get(query)
    : undefined;
  return (
      grant?.generation === generation &&
        grant.binding === backendDerivationRoot(target)
    ) ?
      grant
    : undefined;
}

/** Consume the grant only at the same bound driver and native generation. */
export function takeOwnedSavepointCleanup(
  query: object | undefined,
  target: object,
  generation: object,
): boolean {
  if (
    query === undefined ||
    ownedSavepointCleanupGrant(query, target, generation) === undefined
  )
    return false;
  return nativeTransactionRegistry.savepointCleanup.delete(query);
}

/**
 * Which owned cleanup `query`, dispatched through `target` on the native
 * transaction `generation`, is ({@link executeOwnedSavepointCleanup}), without
 * consuming its grant; `undefined` for any other statement.
 */
export function ownedSavepointCleanup(
  query: unknown,
  target: object,
  generation: object,
): SavepointCleanup | undefined {
  return ownedSavepointCleanupGrant(query, target, generation)?.cleanup;
}

/** What a savepoint scope decided once its work ran without throwing. */
export type SavepointDecision<T> =
  | Readonly<{ action: "release"; value: T }>
  | Readonly<{ action: "rollback"; value: T; cause: unknown }>;

/**
 * Runs `scope` inside one of the driver's own savepoint scopes. A throw rolls
 * the driver scope back and propagates; a resolution leaves it to the
 * enclosing TypeGraph savepoint, unless a statement inside the scope failed:
 * the driver then rolls its scope back and rejects with that failure even
 * though the scope caught it (postgres-js).
 */
export type DriverSavepointScope = <T>(scope: () => Promise<T>) => Promise<T>;

/**
 * Called with the `SAVEPOINT` statement as TypeGraph is about to send it;
 * returns what to run right after TypeGraph rolls back to that savepoint, or
 * `undefined` when nothing needs restoring. A transaction whose commit
 * evidence can land inside one of TypeGraph's savepoints supplies one (see
 * `native-transaction-release.ts`).
 */
export type SavepointGuard = (
  savepointStatement: string,
) => (() => void) | undefined;

type SessionSavepointPort = Readonly<{
  /** Issues one savepoint control statement on the enclosing session handle. */
  executeControl: (statement: string) => Promise<unknown>;
  /** Issues the savepoint's `cleanup` statement; `executeControl` by default. */
  executeCleanup?: (
    statement: string,
    cleanup: SavepointCleanup,
  ) => Promise<unknown>;
  /** A Store kernel unit issues these statements; engine units use the SQL callbacks above. */
  unitIssuer?:
    | Readonly<{
        open: () => Promise<void>;
        release: () => Promise<void>;
        rollback: (cause: unknown) => Promise<void>;
      }>
    | undefined;
  enterDriverScope?: DriverSavepointScope | undefined;
  guardSavepoint?: SavepointGuard | undefined;
  /**
   * The native transaction the session runs on, and who owns the savepoint.
   * When given, the savepoint is recorded as established on it from its
   * successful `SAVEPOINT` until its cleanup is issued, and an error the
   * scope rethrows after its savepoint was restored carries restoration
   * evidence bound to it (`statement-failure-evidence.ts`).
   */
  establishment?:
    | Readonly<{
        native: NativeTransactionState;
        owner: "store" | "member";
      }>
    | undefined;
}>;

/** The scope failed and rolling its savepoint back failed too. */
export class SavepointRecoveryFailure extends AggregateError {
  constructor(cause: unknown, recoveryError: unknown) {
    super(
      [cause, recoveryError],
      "A TypeGraph savepoint could not be restored after its scope failed.",
      { cause },
    );
    this.name = "SavepointRecoveryFailure";
  }
}

/** Carries a rollback decision out of a driver scope, which rolls back only on a throw. */
class SavepointRollbackDecision<T> extends Error {
  constructor(readonly decision: SavepointDecision<T>) {
    super("TypeGraph savepoint rollback decision");
    this.name = "SavepointRollbackDecision";
  }
}

type ReleaseDecision<T> = Extract<SavepointDecision<T>, { action: "release" }>;

/**
 * What a scope decided, run inside the driver scope when there is one. A
 * release the driver overrode carries the caught failure it rejected with:
 * the driver has already rolled the scope's work back.
 */
type DriverScopedDecision<T> =
  | Readonly<{ decision: SavepointDecision<T> }>
  | Readonly<{ decision: ReleaseDecision<T>; driverFailure: unknown }>;

async function decideInsideDriverScope<T>(
  enterDriverScope: DriverSavepointScope | undefined,
  scope: () => Promise<SavepointDecision<T>>,
): Promise<DriverScopedDecision<T>> {
  if (enterDriverScope === undefined) return { decision: await scope() };
  const decided: { release?: ReleaseDecision<T> } = {};
  try {
    return {
      decision: await enterDriverScope(async () => {
        const decision = await scope();
        if (decision.action === "rollback") {
          throw new SavepointRollbackDecision(decision);
        }
        decided.release = decision;
        return decision;
      }),
    };
  } catch (error) {
    if (error instanceof SavepointRollbackDecision) {
      return { decision: error.decision };
    }
    // The release stays the scope's request, decided as on any other driver.
    if (decided.release !== undefined) {
      return { decision: decided.release, driverFailure: error };
    }
    throw error;
  }
}

/**
 * Runs `scope` inside savepoint `savepoint` on the session behind `port`,
 * handing it the savepoint as it is recorded established on the native
 * transaction of `port.establishment` (`undefined` when none is given).
 *
 * A `release` decision releases the savepoint and returns its value. A
 * `rollback` decision, or a throw, rolls back to the savepoint, calls
 * `onRolledBack` with the rollback cause, and releases it; the decision's value is returned, the
 * thrown error rethrown, carrying restoration evidence for the native
 * transaction of `port.establishment` when given, on which the savepoint is
 * also recorded as established while its scope runs. A failed rollback is
 * reported as a
 * {@link SavepointRecoveryFailure}, since the session can no longer be
 * trusted to be at the savepoint's state.
 */
export async function runSessionSavepoint<T>(
  port: SessionSavepointPort,
  savepoint: string,
  scope: (
    established: EstablishedSavepoint | undefined,
  ) => Promise<SavepointDecision<T>>,
  onRolledBack?: (cause: unknown) => void,
): Promise<T> {
  const {
    executeControl,
    executeCleanup = executeControl,
    enterDriverScope,
    guardSavepoint,
    establishment,
    unitIssuer,
  } = port;
  const openStatement = `SAVEPOINT ${savepoint}`;
  const afterRollback = guardSavepoint?.(openStatement);

  if (unitIssuer === undefined) await executeControl(openStatement);
  else await unitIssuer.open();
  // Established only once its SAVEPOINT succeeded, and no longer once its
  // cleanup is issued: a failed cleanup statement is not one it can recover.
  const established:
    | Readonly<{ native: NativeTransactionState; unit: EstablishedSavepoint }>
    | undefined =
    establishment === undefined ? undefined : (
      {
        native: establishment.native,
        unit: { owner: establishment.owner, savepoint },
      }
    );
  const closeEstablished =
    established === undefined ? undefined : (
      establishSavepoint(established.native, established.unit)
    );

  async function rollBack(cause: unknown): Promise<void> {
    closeEstablished?.();
    try {
      if (unitIssuer === undefined)
        await executeCleanup(`ROLLBACK TO SAVEPOINT ${savepoint}`, "rollback");
      else await unitIssuer.rollback(cause);
      // Whatever a failure inside the unit aborted or left pending is undone.
      if (established !== undefined)
        restoreSavepointUnit(established.native, established.unit);
      afterRollback?.();
      onRolledBack?.(cause);
      if (unitIssuer === undefined)
        await executeCleanup(`RELEASE SAVEPOINT ${savepoint}`, "release");
      else await unitIssuer.release();
    } catch (recoveryError) {
      throw new SavepointRecoveryFailure(cause, recoveryError);
    }
  }

  let decided: DriverScopedDecision<T>;
  try {
    decided = await decideInsideDriverScope(enterDriverScope, () =>
      scope(established?.unit),
    );
    if (decided.decision.action === "release") {
      closeEstablished?.();
      // Refused while the unit failed: the throw rolls it back instead.
      if (unitIssuer === undefined)
        await executeCleanup(`RELEASE SAVEPOINT ${savepoint}`, "release");
      else await unitIssuer.release();
    }
  } catch (error) {
    await rollBack(error);
    if (establishment !== undefined)
      recordSavepointRestoration(error, establishment.native, {
        restoredBy: "session-savepoint",
        savepoint,
      });
    throw error;
  }
  // Released over work the driver had already rolled back: nothing of the
  // scope remains, and its failure is the outcome.
  if ("driverFailure" in decided) throw decided.driverFailure;
  const { decision } = decided;
  if (decision.action === "release") return decision.value;
  await rollBack(decision.cause);
  return decision.value;
}

const DRIVER_SAVEPOINT_SCOPES = new WeakMap<object, DriverSavepointScope>();
const SAVEPOINT_GUARDS = new WeakMap<object, SavepointGuard>();

/**
 * Registers the savepoint guard of one transaction session's backend: the
 * session of a transaction whose commit evidence a rollback to one of
 * TypeGraph's savepoints can undo.
 */
export function registerSavepointGuard(
  backend: object,
  guardSavepoint: SavepointGuard,
): void {
  SAVEPOINT_GUARDS.set(backend, guardSavepoint);
}

/**
 * The savepoint guard of the session `target` executes on, resolved along
 * its derivation chain like {@link resolveDriverSavepointScope}.
 */
export function resolveSavepointGuard(
  target: object,
): SavepointGuard | undefined {
  for (const link of backendDerivationChain(target)) {
    const guardSavepoint = SAVEPOINT_GUARDS.get(link);
    if (guardSavepoint !== undefined) return guardSavepoint;
  }
  return undefined;
}

/**
 * Registers the driver scope of one transaction session's backend. Only a
 * session whose driver attributes failed statements to their own scope
 * registers one.
 */
export function registerDriverSavepointScope(
  backend: object,
  enterDriverScope: DriverSavepointScope,
): void {
  DRIVER_SAVEPOINT_SCOPES.set(backend, enterDriverScope);
}

/**
 * The driver scope of the session `target` executes on. Backends derived from
 * a session's backend issue their statements on that same session, so they
 * resolve its scope along their derivation chain.
 */
export function resolveDriverSavepointScope(
  target: object,
): DriverSavepointScope | undefined {
  for (const link of backendDerivationChain(target)) {
    const enterDriverScope = DRIVER_SAVEPOINT_SCOPES.get(link);
    if (enterDriverScope !== undefined) return enterDriverScope;
  }
  return undefined;
}

const SAVEPOINTLESS_SESSION = typeGraphGlobalSymbol("savepointless-session-v1");

/** Records a session whose engine forbids SQL savepoint control. */
export function registerSavepointlessSession(backend: object): void {
  Object.defineProperty(backend, SAVEPOINTLESS_SESSION, { value: true });
}

export function isSavepointlessSession(target: object): boolean {
  for (const source of backendDerivationChain(target)) {
    if (Object.hasOwn(source, SAVEPOINTLESS_SESSION)) return true;
  }
  return false;
}
