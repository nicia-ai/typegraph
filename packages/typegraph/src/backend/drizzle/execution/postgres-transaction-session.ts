import { CompilerInvariantError } from "../../../errors";
import type { NativeHandle } from "../../native-transaction-handle";
import { type DriverSavepointScope } from "../../session-savepoint";
import {
  type AnyPgDatabase,
  createPostgresExecutionAdapterOn,
  getPinnedPostgresTransactionClient,
  isPostgresJsClient,
  type PostgresDispatchAdapter,
  type PostgresExecutionAdapterOptions,
} from "./postgres-execution";
import {
  adapterExecution,
  admitExecutionDispatch,
  admitThenDispatch,
  adoptCallerTransaction,
  bindPendingTransactionExecution,
  type Execution,
  isPendingTransactionExecution,
  mintTransactionExecution,
} from "./transaction-execution";
import type {
  CompiledSqlQuery,
  ExecutableSql,
  PreparedSqlStatement,
  SqlExecutionAdapter,
} from "./types";

type ScopeExecution = Readonly<{
  db: AnyPgDatabase;
  operation: PostgresDispatchAdapter;
  compiled: PostgresDispatchAdapter;
}>;

/**
 * The execution surfaces of one open PostgreSQL transaction session.
 *
 * `operation` keeps ordinary transaction work on Drizzle's session; `compiled`
 * runs already-compiled statements on the pinned driver client.
 * `enterDriverScope` is present when the driver attributes a failed statement
 * to the scope whose handle issued it (postgres-js rethrows the first one when
 * its `begin` or `savepoint` scope ends). While such a scope is open, both
 * surfaces issue every statement through its handle: PostgreSQL places them
 * inside the savepoint whichever handle sent them, and routing them through it
 * keeps the driver's attribution in step with the server.
 *
 * Driver scopes on one session must nest strictly: the scope that exits is
 * always the innermost one still open. Two scopes that overlap without nesting
 * (both opened by concurrent work in one transaction, the outer one exiting
 * first) have no single innermost scope to route to, so the out-of-order exit
 * throws a `CompilerInvariantError` and poisons the session: the driver rolls
 * back the outer scope's savepoint together with the inner one, so every later
 * statement, scope entry and scope exit on the session refuses with that same
 * error instead of running outside any savepoint.
 */
type PostgresTransactionSession = Readonly<{
  operation: SqlExecutionAdapter;
  compiled: SqlExecutionAdapter;
  enterDriverScope: DriverSavepointScope | undefined;
  /**
   * The session's own driver adapters, which admit every physical dispatch
   * through the transaction execution their `execution` names. A driver
   * scope entered later inherits it.
   */
  outerOperation: PostgresDispatchAdapter;
  outerCompiled: PostgresDispatchAdapter;
}>;

function bindScopeExecution(
  execution: Execution,
  db: AnyPgDatabase,
  options: PostgresExecutionAdapterOptions | undefined,
): ScopeExecution {
  return {
    db,
    operation: createPostgresExecutionAdapterOn(execution, db, options),
    compiled: createPostgresExecutionAdapterOn(execution, db, {
      ...options,
      useTransactionClient: true,
    }),
  };
}

function missingScopeMember(name: string): CompilerInvariantError {
  return new CompilerInvariantError(
    `A PostgreSQL driver savepoint scope lost the ${name} execution member its transaction exposes.`,
    { member: name },
  );
}

/**
 * An adapter shaped like `outer` whose statements run on whichever scope
 * `current` names when they execute. A transaction handle exposes no atomic
 * batch, exclusive window or serialization classifier of its own, so these
 * four I/O members are its complete surface.
 */
function overlappingScopes(cause?: unknown): CompilerInvariantError {
  return new CompilerInvariantError(
    "Overlapping savepoint scopes in one PostgreSQL transaction: a driver savepoint scope ended while a scope opened after it was still open. Savepoint-protected writes on one transaction must not run concurrently.",
    { code: "OVERLAPPING_SAVEPOINT_SCOPES" },
    cause === undefined ? undefined : { cause },
  );
}

function routeThroughCurrentScope(
  outer: SqlExecutionAdapter,
  current: () => SqlExecutionAdapter,
): SqlExecutionAdapter {
  return {
    compile(query: ExecutableSql): CompiledSqlQuery {
      return current().compile(query);
    },
    execute<TRow>(query: ExecutableSql): Promise<readonly TRow[]> {
      return current().execute<TRow>(query);
    },
    ...(outer.executeCompiled === undefined ?
      {}
    : {
        executeCompiled<TRow>(
          compiledQuery: CompiledSqlQuery,
        ): Promise<readonly TRow[]> {
          const scope = current();
          if (scope.executeCompiled === undefined) {
            throw missingScopeMember("executeCompiled");
          }
          return scope.executeCompiled<TRow>(compiledQuery);
        },
      }),
    ...(outer.prepare === undefined ?
      {}
    : {
        prepare(sqlText: string): PreparedSqlStatement {
          return {
            execute<TRow>(
              params: readonly unknown[],
            ): Promise<readonly TRow[]> {
              const scope = current();
              if (scope.prepare === undefined) {
                throw missingScopeMember("prepare");
              }
              return scope.prepare(sqlText).execute<TRow>(params);
            },
          };
        },
      }),
  };
}

/**
 * The session of the transaction `db` is a handle of. Its adapters dispatch
 * on the caller's transaction `callerTransaction` names, adopted here; or,
 * without one, on the execution of the transaction backend built over the
 * session, which binds it ({@link bindTransactionSession}) and until then
 * refuses every dispatch.
 */
export function createPostgresTransactionSession(
  db: AnyPgDatabase,
  options: PostgresExecutionAdapterOptions | undefined,
  callerTransaction?: NativeHandle,
): PostgresTransactionSession {
  const execution =
    callerTransaction === undefined ?
      mintTransactionExecution(undefined, undefined, undefined)
    : adoptCallerTransaction(callerTransaction);
  const outer = bindScopeExecution(execution, db, options);
  if (!isPostgresJsClient(getPinnedPostgresTransactionClient(db))) {
    return {
      operation: outer.operation,
      compiled: outer.compiled,
      enterDriverScope: undefined,
      outerOperation: outer.operation,
      outerCompiled: outer.compiled,
    };
  }

  const openScopes: ScopeExecution[] = [];
  let overlapFailure: CompilerInvariantError | undefined;

  function current(): ScopeExecution {
    if (overlapFailure !== undefined) throw overlapFailure;
    return openScopes.at(-1) ?? outer;
  }

  function leave(scope: ScopeExecution, cause?: unknown): void {
    const wasInnermost = openScopes.at(-1) === scope;
    openScopes.splice(openScopes.indexOf(scope), 1);
    if (!wasInnermost) overlapFailure ??= overlappingScopes(cause);
    if (overlapFailure !== undefined) throw overlapFailure;
  }

  /** Runs `scope` with `entered` as the innermost open scope. */
  async function runInScope<T>(
    entered: ScopeExecution,
    scope: () => Promise<T>,
  ): Promise<T> {
    let result: T;
    try {
      result = await scope();
    } catch (error) {
      leave(entered, error);
      throw error;
    }
    leave(entered);
    return result;
  }

  // Drizzle's nested transaction on postgres-js is the driver's own
  // `savepoint()` scope, bound to a Drizzle session over its handle. The
  // driver issues the scope's opening `savepoint` and, when the scope fails,
  // its closing `rollback to` (it sends no `RELEASE`). Both are physical
  // dispatches of this transaction: the opener is admitted on the session's
  // execution in the turn the driver sends it (D1), the closer as the
  // scope's own cleanup, and a driver rejection of either is recorded on it
  // in the driver's turn (D3).
  async function enterDriverScope<T>(scope: () => Promise<T>): Promise<T> {
    const execution = adapterExecution(outer.operation);
    const scopeDb = current().db;
    let scopeFailure: Readonly<{ error: unknown }> | undefined;
    return await admitThenDispatch(
      execution,
      "control",
      () =>
        scopeDb.transaction(async (nested) => {
          const entered = bindScopeExecution(execution, nested, options);
          openScopes.push(entered);
          try {
            return await runInScope(entered, scope);
          } catch (error) {
            // The driver closes a failed scope with its own `rollback to`.
            scopeFailure = { error };
            admitExecutionDispatch(execution, "control", "rollback");
            throw error;
          }
        }),
      // Only an error the driver raised itself, from its own opener or
      // closer, is a rejection of a dispatch this scope admitted; the
      // scope's own failure was recorded by the statement that raised it.
      (error) => error === scopeFailure?.error,
    );
  }

  return {
    operation: routeThroughCurrentScope(
      outer.operation,
      () => current().operation,
    ),
    compiled: routeThroughCurrentScope(
      outer.compiled,
      () => current().compiled,
    ),
    enterDriverScope,
    outerOperation: outer.operation,
    outerCompiled: outer.compiled,
  };
}

/**
 * Binds `session`, opened for the transaction backend `backend` built over
 * it, to that backend: every dispatch of its adapters is admitted on the
 * backend's transaction execution, kept on `backend` for the gate that binds
 * it, with the session's own adapter as its liveness-probe capability.
 */
export function bindTransactionSession(
  session: PostgresTransactionSession,
  backend: object,
  pinnedOpen: (() => boolean) | undefined,
): void {
  const execution = adapterExecution(session.outerOperation);
  if (!isPendingTransactionExecution(execution)) {
    throw new CompilerInvariantError(
      "A PostgreSQL transaction session was bound to a transaction backend twice, or after it adopted a caller's transaction.",
    );
  }
  bindPendingTransactionExecution(
    execution as never,
    backend,
    session.outerOperation,
    undefined,
    pinnedOpen,
  );
}
