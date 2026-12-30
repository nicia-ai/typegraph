import {
  type AtomicEdgeMutationProgramExecutor,
  type AtomicNodeResolvedMutationSetExecutor,
  resolveAtomicMutationPrograms,
} from "../backend/capabilities/atomic-mutation-program";
import { DatabaseOperationError } from "../errors";
import {
  type OperationEntry,
  operationEntryBackend,
  type StatementBackend,
} from "./operation-scope";
import {
  resolveWriteTransactionMode,
  runOwnedMutationSetTransaction,
} from "./operations/write-transaction";

type ResolvedMutationSetExecutor =
  AtomicNodeResolvedMutationSetExecutor | AtomicEdgeMutationProgramExecutor;

/**
 * An operation-level atomic attempt. `unsupported` is emitted only before the
 * operation executor is invoked, so it is affirmative evidence that the
 * attempt executed no SQL and the caller may enter the complete portable path.
 */
export type ResolvedMutationSetAttempt<T> =
  | Readonly<{ outcome: "applied"; value: T }>
  | Readonly<{ outcome: "unsupported" }>;

/** Constructs the only successful operation-level attempt verdict. */
export function appliedResolvedMutationSet<T>(
  value: T,
): ResolvedMutationSetAttempt<T> {
  return { outcome: "applied", value };
}

/** Constructs the no-SQL fallback verdict. */
export function unsupportedResolvedMutationSet<
  T,
>(): ResolvedMutationSetAttempt<T> {
  return { outcome: "unsupported" };
}

/**
 * Internal retry signal for a resolved mutation set whose authoritative
 * preconditions moved before its atomic program ran. The collection owns the
 * create/update partition, so only it can honestly re-read and rebuild the
 * complete set; store/backend layers must not reinterpret one stale member in
 * isolation.
 */
export class ResolvedMutationSetMoved extends Error {
  constructor(
    entity: "node" | "edge",
    private readonly executor: ResolvedMutationSetExecutor,
  ) {
    super(`Resolved ${entity} mutation set moved before execution.`);
    this.name = "ResolvedMutationSetMoved";
  }

  /** Only the target whose registered executor minted the signal may retry. */
  isOwnedBy(entity: "node" | "edge", backend: StatementBackend): boolean {
    const profile = resolveAtomicMutationPrograms(backend);
    return (
      (entity === "node" ? profile?.mutateNodes : profile?.mutateEdges) ===
      this.executor
    );
  }
}

const RESOLVED_MUTATION_SET_ATTEMPTS = 2;

/**
 * How one attempt at a mutation set may write it: through the closed atomic
 * program, or only through the portable path, whose write plan locks each row
 * it updates and so waits its turn instead of missing.
 */
export type ResolvedMutationSetRoute = "prefer-program" | "portable";

/**
 * The route of one attempt.
 *
 * The program writes from an unlocked read, and a row that moved in between
 * fails its terminal assertion. A failed attempt leaves nothing behind: it
 * takes the transaction the store opened with it, or rolls back to the
 * program's own savepoint inside a caller's. So where there is a transaction
 * the second attempt takes the route that locks. A backend with none has no
 * other way to write the set as a unit and keeps the program.
 */
function resolvedMutationSetRoute(
  backend: StatementBackend,
  attempt: number,
): ResolvedMutationSetRoute {
  return attempt === 1 || resolveWriteTransactionMode(backend) === "none" ?
      "prefer-program"
    : "portable";
}

/**
 * Runs `body` as one unit ({@link runOwnedMutationSetTransaction}) and, when an
 * authoritative precondition moved under it, runs the whole unit once more so
 * the collection re-reads its rows and rebuilds its partition.
 */
export async function runResolvedMutationSetConverging<T>(
  entity: "node" | "edge",
  entry: OperationEntry,
  body: (frame: OperationEntry, route: ResolvedMutationSetRoute) => Promise<T>,
  options?: Readonly<{ isMovement?: (error: unknown) => boolean }>,
): Promise<T> {
  const backend = operationEntryBackend(entry);
  for (
    let attempt = 1;
    attempt <= RESOLVED_MUTATION_SET_ATTEMPTS;
    attempt += 1
  ) {
    const route = resolvedMutationSetRoute(backend, attempt);
    // The program is registered on the session the unit opened, not on the
    // root the call entered on, so that is the target a signal is judged by.
    let target = backend;
    try {
      return await runOwnedMutationSetTransaction(entry, (frame) => {
        target = operationEntryBackend(frame);
        return body(frame, route);
      });
    } catch (error) {
      const isOwnedAtomicMovement =
        error instanceof ResolvedMutationSetMoved &&
        error.isOwnedBy(entity, target);
      if (!isOwnedAtomicMovement && options?.isMovement?.(error) !== true) {
        throw error;
      }
      if (attempt === RESOLVED_MUTATION_SET_ATTEMPTS) {
        throw new DatabaseOperationError(
          `Atomic ${entity} upsert set could not be applied to stable rows after ${RESOLVED_MUTATION_SET_ATTEMPTS} attempts.`,
          { operation: "update", entity },
          { cause: error },
        );
      }
    }
  }
  throw new DatabaseOperationError(
    `Atomic ${entity} upsert set exhausted its retry budget.`,
    { operation: "update", entity },
  );
}
