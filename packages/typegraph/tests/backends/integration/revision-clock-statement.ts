/**
 * Names the statement that advances a graph's revision clock, for a test that
 * fails or pauses a commit there. The clock advances in one upsert through
 * `execute`, or, where that declines, in a write through `executeStatement`
 * after the clock was read. A wrapper therefore watches both members.
 */
const ADVANCE = /revision = excluded\.revision|\.revision \+ 1/u;

export function advancesRevisionClock(statement: unknown): boolean {
  return ADVANCE.test(JSON.stringify(statement));
}
