/**
 * The executor of creates that record history in their own statement
 * (`../../capabilities/recorded-write`), as a bundled profile supplies
 * it. Bound to the exact profile object a bundled builder returned, not a field
 * of the public profile type: a custom or derived profile could otherwise state
 * one that is never honored.
 */
import type { RecordedWriteExecutor } from "../../capabilities/recorded-write";
import type { ContributionMaterializer } from "../contribution-materializations";
import type { SqlExecutionAdapter } from "../execution/types";

/** Builds the executor from what belongs to the backend being built. */
type RecordedWriteFactory = (
  backend: Readonly<{
    execution: SqlExecutionAdapter;
    contributions: ContributionMaterializer;
  }>,
) => RecordedWriteExecutor;

const FACTORIES = new WeakMap<object, RecordedWriteFactory>();

export function bindRecordedWriteFactory(
  profile: object,
  factory: RecordedWriteFactory,
): void {
  FACTORIES.set(profile, factory);
}

export function recordedWriteFactoryOf(
  profile: object,
): RecordedWriteFactory | undefined {
  return FACTORIES.get(profile);
}
