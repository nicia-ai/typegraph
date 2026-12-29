/**
 * The executor of creates that record history in their own statement
 * (`../../capabilities/recorded-create`), as a bundled profile supplies
 * it. Bound to the exact profile object a bundled builder returned, not a field
 * of the public profile type: a custom or derived profile could otherwise state
 * one that is never honored.
 */
import type { RecordedCreateExecutor } from "../../capabilities/recorded-create";
import type { ContributionMaterializer } from "../contribution-materializations";
import type { SqlExecutionAdapter } from "../execution/types";

/** Builds the executor from what belongs to the backend being built. */
type RecordedCreateFactory = (
  backend: Readonly<{
    execution: SqlExecutionAdapter;
    contributions: ContributionMaterializer;
  }>,
) => RecordedCreateExecutor;

const FACTORIES = new WeakMap<object, RecordedCreateFactory>();

export function bindRecordedCreateFactory(
  profile: object,
  factory: RecordedCreateFactory,
): void {
  FACTORIES.set(profile, factory);
}

export function recordedCreateFactoryOf(
  profile: object,
): RecordedCreateFactory | undefined {
  return FACTORIES.get(profile);
}
