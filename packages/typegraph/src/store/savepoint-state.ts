/**
 * Savepoint-local state: what a TypeGraph savepoint unit restores when it
 * rolls back, and the success hooks it holds until it settles.
 *
 * The registry is the native transaction's, not a binding's: it lives on the
 * {@link NativeTransactionState} every session of one native transaction
 * shares (`native-transaction-state.ts`). A unit opened through any binding
 * of that transaction (a second Store, an adoption, a backend constructed
 * over the caller's handle) therefore restores the state every binding
 * registered, and a success hook published on any of them joins the unit
 * that is open on the transaction. Which calls a unit is checked against is
 * `operation-scope.ts`'s decision, not this registry's: `store.transaction()`
 * on a Store over the caller's handle does not count the statements it sends
 * after its callback, so a unit another binding opens beside them is not
 * refused (a known defect). The sessions of a binding the engine
 * recorded no native transaction for share the state of that binding alone,
 * and so its registry: the scope this registry had when it was keyed by the
 * binding's derivation root.
 */
import type { NativeTransactionState } from "./native-transaction-state";

type Checkpoint = () => () => void;
type SavepointEffect = Readonly<{
  publish: () => void;
  discard: (cause: unknown) => void;
}>;
interface SavepointScope {
  restores: (() => void)[];
  pending: SavepointEffect[];
  parent: SavepointScope | undefined;
  rollback: Readonly<{ cause: unknown }> | undefined;
}

/**
 * One native transaction's savepoint bookkeeping: the checkpoints its
 * sessions registered and the innermost unit open on it. Built by
 * {@link createSavepointRegistry} for each {@link NativeTransactionState} and
 * written only by this module.
 */
export interface SavepointRegistry {
  readonly checkpoints: Set<Checkpoint>;
  scope: SavepointScope | undefined;
}

/** A new, empty registry, for a new {@link NativeTransactionState}. */
export function createSavepointRegistry(): SavepointRegistry {
  return { checkpoints: new Set(), scope: undefined };
}

/** Registers transaction-local state that mirrors writes on this transaction. */
export function registerSavepointState(
  native: NativeTransactionState,
  checkpoint: Checkpoint,
): () => void {
  const registry = native.savepoints;
  if (!registry.checkpoints.has(checkpoint)) {
    registry.checkpoints.add(checkpoint);
    // A measure created inside a savepoint starts with empty counts, which
    // every enclosing savepoint must also be able to restore.
    for (
      let scope = registry.scope;
      scope !== undefined;
      scope = scope.parent
    ) {
      scope.restores.push(checkpoint());
    }
  }
  return () => {
    registry.checkpoints.delete(checkpoint);
  };
}

/**
 * Withdraws `checkpoint`, registered with {@link registerSavepointState} by a
 * transaction context that has ended, from `native`'s registry: what a
 * native transaction state holds for a context is released when the context
 * ends, since the state can outlive it (the state of a connection-level
 * handle, `native-transaction-state.ts`). Idempotent.
 */
export function releaseSavepointState(
  native: NativeTransactionState,
  checkpoint: Checkpoint,
): void {
  native.savepoints.checkpoints.delete(checkpoint);
}

/** Successes publish outside savepoints; rollback reports their original cause. */
export function publishSavepointEffect(
  native: NativeTransactionState | undefined,
  publish: () => void,
  discard: (cause: unknown) => void,
): void {
  const scope = native?.savepoints.scope;
  if (scope !== undefined) {
    scope.pending.push({ publish, discard });
    return;
  }
  publish();
}

/** A unit outside any session has no transaction-local state to restore. */
function ignoreRestore(): void {
  return;
}

/**
 * The one owner of savepoint-local state and success/error hook settlement.
 * `native` is the state of the transaction the unit's savepoint is taken on;
 * `undefined` for a unit outside any session (the pooled root), which has no
 * transaction-local state to restore and no hook to hold.
 */
export async function withSavepointState<T>(
  native: NativeTransactionState | undefined,
  run: (restore: (cause: unknown) => void) => Promise<T>,
): Promise<T> {
  if (native === undefined) return run(ignoreRestore);
  const registry = native.savepoints;
  const scope: SavepointScope = {
    restores: [...registry.checkpoints].map((checkpoint) => checkpoint()),
    pending: [],
    parent: registry.scope,
    rollback: undefined,
  };
  registry.scope = scope;
  let failure: Readonly<{ cause: unknown }> | undefined;
  let result: T;
  try {
    result = await run((cause) => {
      scope.rollback = { cause };
      for (const restore of scope.restores) restore();
    });
  } catch (error) {
    failure = { cause: error };
    throw error;
  } finally {
    registry.scope = scope.parent;
    const discarded = scope.rollback ?? failure;
    // Notify only after SQL recovery and after leaving this hook scope, as the
    // enclosing transaction's buffered runner does when its transaction ends.
    if (discarded !== undefined) {
      for (const effect of scope.pending) effect.discard(discarded.cause);
    }
  }
  if (scope.rollback === undefined) {
    for (const effect of scope.pending) {
      publishSavepointEffect(native, effect.publish, effect.discard);
    }
  }
  return result;
}
