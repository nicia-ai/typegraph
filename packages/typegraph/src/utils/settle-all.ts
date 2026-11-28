/**
 * Awaits every one of `values` and then resolves with their results, in
 * order, or rejects with the first rejection to occur: `Promise.all`, except
 * that it settles only once every value has.
 *
 * `Promise.all` rejects on its first rejection while the others keep
 * running. Inside a call counted as running on a transaction session (and
 * library code cannot tell whether it is inside one: that is its caller's
 * extent), the call is released once its promise settles, so a savepoint
 * unit another call opens could then take a savepoint while one of this
 * call's statements is still pending, and that statement would land inside
 * it. Settling every value first keeps the call in flight until its last
 * statement has settled, and the original failure is the one surfaced.
 */
export async function settleAll<const Values extends readonly unknown[]>(
  values: Values,
): Promise<{ -readonly [Index in keyof Values]: Awaited<Values[Index]> }> {
  // The first rejection to occur, not the first in order: the one
  // `Promise.all` would have rejected with.
  const failures: { error: unknown }[] = [];
  const outcomes = await Promise.allSettled(
    values.map((value) =>
      Promise.resolve(value).catch((error: unknown) => {
        failures.push({ error });
        throw error;
      }),
    ),
  );
  const [first] = failures;
  if (first !== undefined) throw first.error;
  return outcomes.map((outcome) =>
    outcome.status === "fulfilled" ? outcome.value : undefined,
  ) as { -readonly [Index in keyof Values]: Awaited<Values[Index]> };
}
