/**
 * The executor of creates that record history in their own statement
 * (`../../capabilities/recorded-node-create`), as a bundled profile supplies
 * it. Bound to the exact profile object a bundled builder returned, not a field
 * of the public profile type: a custom or derived profile could otherwise state
 * one that is never honored.
 */
import type { RecordedNodeCreateExecutor } from "../../capabilities/recorded-node-create";
import type { SqlExecutionAdapter } from "../execution/types";

/** Builds the executor over the adapter of the backend being built. */
type RecordedNodeCreateFactory = (
  execution: SqlExecutionAdapter,
) => RecordedNodeCreateExecutor;

const FACTORIES = new WeakMap<object, RecordedNodeCreateFactory>();

export function bindRecordedNodeCreateFactory(
  profile: object,
  factory: RecordedNodeCreateFactory,
): void {
  FACTORIES.set(profile, factory);
}

export function recordedNodeCreateFactoryOf(
  profile: object,
): RecordedNodeCreateFactory | undefined {
  return FACTORIES.get(profile);
}
