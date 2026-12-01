/**
 * One branch of a {@link settleAll} fan-out: the work, not yet started.
 * `settleAll` starts it.
 */
export type SettleBranch = () => unknown;

/** What `settleAll` resolves with for `Branches`, in order. */
export type SettledValues<Branches extends readonly SettleBranch[]> = {
  -readonly [Index in keyof Branches]: Branches[Index] extends (
    () => infer Value
  ) ?
    Awaited<Value>
  : never;
};

/**
 * Starts every one of `branches`, awaits them all and then resolves with
 * their results, in order, or rejects with the first failure to occur:
 * `Promise.all`, except that it settles only once every branch has. A
 * failure a nested `settleAll` rejects with keeps the moment it occurred,
 * so an enclosing fan-out surfaces the same failure nested `Promise.all`
 * calls would.
 *
 * `Promise.all` rejects on its first rejection while the others keep
 * running. Inside a call counted as running on a transaction session (and
 * library code cannot tell whether it is inside one: that is its caller's
 * extent), the call is released once its promise settles, so a savepoint
 * unit another call opens could then take a savepoint while one of this
 * call's statements is still pending, and that statement would land inside
 * it. Settling every branch first keeps the call in flight until its last
 * statement has settled, and the original failure is the one surfaced.
 *
 * The branches are thunks, and this function is the only place they start:
 * a branch that throws synchronously (a backend member breaking its promise
 * contract) is that branch's failure, after its siblings already started,
 * never an escape from a caller that built its promises one by one before
 * handing them over. The branches start in order, synchronously, before the
 * first await, so the statements they issue keep their order.
 */
export async function settleAll<const Branches extends readonly SettleBranch[]>(
  branches: Branches,
): Promise<SettledValues<Branches>> {
  // The first failure to occur, not the first in order: the one
  // `Promise.all` would have rejected with.
  let first: Readonly<{ error: unknown; occurrence: number }> | undefined;
  // eslint-disable-next-line no-restricted-properties -- The owner: every branch was started here, by startBranch.
  const outcomes = await Promise.allSettled(
    branches.map((branch) =>
      startBranch(branch).catch((error: unknown) => {
        const occurrence = occurrenceOf(error);
        if (first === undefined || occurrence < first.occurrence) {
          first = { error, occurrence };
        }
        throw error;
      }),
    ),
  );
  if (first !== undefined) throw first.error;
  return outcomes.map((outcome) =>
    outcome.status === "fulfilled" ? outcome.value : undefined,
  ) as SettledValues<Branches>;
}

/**
 * When each failure a fan-out recorded first occurred, in one sequence
 * shared by every fan-out. A nested `settleAll` rejects only once all its
 * branches have settled, so its failure reaches the enclosing fan-out late;
 * the occurrence it was given when the inner fan-out recorded it is what
 * lets the enclosing one still reject with the failure that occurred first,
 * as nested `Promise.all` calls would. A thrown primitive has no identity to
 * carry: it counts from when this fan-out saw it.
 */
const FAILURE_OCCURRENCES = new WeakMap<object, number>();
let nextOccurrence = 0;

function occurrenceOf(error: unknown): number {
  const carried =
    typeof error === "object" && error !== null ?
      FAILURE_OCCURRENCES.get(error)
    : undefined;
  if (carried !== undefined) return carried;
  nextOccurrence += 1;
  if (typeof error === "object" && error !== null) {
    FAILURE_OCCURRENCES.set(error, nextOccurrence);
  }
  return nextOccurrence;
}

/**
 * `branch` started now, its synchronous throw as its rejection. A native
 * promise it returns is handed back as itself (`Promise.resolve`), so the
 * failure handler attaches to it at once: wrapping it in a new promise would
 * adopt it a turn later, and two branches rejecting in the same turn would
 * then be recorded in branch order rather than in the order they failed.
 */
function startBranch(branch: SettleBranch): Promise<unknown> {
  try {
    return Promise.resolve(branch());
  } catch (error) {
    // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- The branch's own thrown value, unchanged, as `Promise.all` would surface it.
    return Promise.reject(error);
  }
}
