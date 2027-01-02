/**
 * Origin evidence for the schema-fenced INSERT fast path.
 *
 * The fused statements are not merely an optional structural convenience:
 * their PostgreSQL `FOR SHARE` and SQLite transaction-fence contract is owned
 * by the bundled factories. A custom backend can expose methods with the same
 * names, and an adopted transaction is bound to a caller-owned boundary, so
 * neither is eligible by inference. Factory-owned root backends and the
 * transaction handles those factories open carry this out-of-band evidence.
 */
import {
  gateEvidenceSource,
  nativeTransactionRegistry,
} from "../native-transaction-registry";
import type { WriteFencePlan } from "./write-fence";

const ELIGIBLE_SCHEMA_FENCED_INSERT_BACKENDS =
  nativeTransactionRegistry.eligibleSchemaFencedInsertBackends;

/**
 * Every caller that could mark a backend or transaction handle eligible goes
 * through {@link markSchemaFencedInsertEligibleUnderFence} instead of this
 * primitive directly, so eligibility can never be granted without a resolved
 * fence plan backing it.
 */
function markSchemaFencedInsertEligible<T extends object>(target: T): T {
  ELIGIBLE_SCHEMA_FENCED_INSERT_BACKENDS.add(target);
  return target;
}

/**
 * THE decision whether a statement that checks the schema version beside its
 * write also excludes a concurrent schema change. `lock` embeds `FOR SHARE`,
 * and serialized writers leave nothing to exclude. Otherwise the schema fence
 * has to be taken before the write, or the write refused.
 */
export function statementCarriesSchemaFence(plan: WriteFencePlan): boolean {
  return plan.kind !== "unfenced" && plan.kind !== "row";
}

/**
 * Marks `target` schema-fenced-insert eligible only when `fencePlan` fences
 * concurrent writers with a mechanism the fused insert can actually compose
 * itself into ({@link statementCarriesSchemaFence}). A `row` plan's
 * keyed exclusion is a full standalone statement against the fences relation
 * (`FenceStatements.acquireKeyed`, an `INSERT ... RETURNING`), not a bare
 * expression like `row`'s `lock` sibling supplies: there is no fragment to
 * embed inside the fused INSERT the way `FOR SHARE`/an advisory-lock
 * subquery embeds today. A `row` target's managed write therefore always
 * runs the portable two-statement path (`lockSchemaVersionForStoreWrite`,
 * the one place the fence-row acquisition actually happens for a write),
 * exactly like the no-spelling case this function already excluded.
 *
 * @internal Called only by bundled factories for their root/owned-tx handles.
 */
export function markSchemaFencedInsertEligibleUnderFence<T extends object>(
  target: T,
  fencePlan: WriteFencePlan,
): T {
  if (statementCarriesSchemaFence(fencePlan)) {
    markSchemaFencedInsertEligible(target);
  }
  return target;
}

/** @internal `deriveBackend` carries origin evidence across wrappers/projections. */
export function carrySchemaFencedInsertEligibility(
  derived: object,
  base: object,
): void {
  if (ELIGIBLE_SCHEMA_FENCED_INSERT_BACKENDS.has(gateEvidenceSource(base))) {
    ELIGIBLE_SCHEMA_FENCED_INSERT_BACKENDS.add(derived);
  }
}

/** Whether this backend originated in a bundled root or factory-owned transaction. */
export function isSchemaFencedInsertEligible(target: object): boolean {
  return ELIGIBLE_SCHEMA_FENCED_INSERT_BACKENDS.has(gateEvidenceSource(target));
}
