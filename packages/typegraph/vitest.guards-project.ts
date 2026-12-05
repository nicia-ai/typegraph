/**
 * Explicit inventory of static guard, ratchet, inventory, allowlist, and
 * ledger suites. Running `pnpm --filter @nicia-ai/typegraph test:guards`
 * executes this project directly instead of scraping `tests/` with a regex.
 *
 * Kept disjoint from `main`, `pglite`, and `graph-merge` so a full `vitest run`
 * never executes any guard twice. Completeness is enforced by
 * `tests/guards/guards-project-completeness.test.ts`.
 */
export const GUARDS_TEST_FILES = [
  "tests/adapter-suite-skip-axes.test.ts",
  "tests/api-report-internal-reachability.test.ts",
  "tests/api-surface-exceptions-ledger.test.ts",
  "tests/backend-construction-lint.test.ts",
  "tests/backend-derivation-inventory.test.ts",
  "tests/backend-derivation-population.test.ts",
  "tests/backend-facts-source.test.ts",
  "tests/backend-key-enumeration-ratchet.test.ts",
  "tests/base-schema-shape-ratchet.test.ts",
  "tests/bundle-member-access.test.ts",
  "tests/capability-bundle-totality.test.ts",
  "tests/capability-decision-threading.test.ts",
  "tests/capability-operation-cover.test.ts",
  "tests/claim-key-owner-ratchet.test.ts",
  "tests/claim-props-identity-ratchet.test.ts",
  "tests/composite-children-ratchet.test.ts",
  "tests/data-keyed-bag-ratchet.test.ts",
  "tests/dialect-literal-inventory.test.ts",
  "tests/drizzle-claim-sites.test.ts",
  "tests/drizzle-reachability.test.ts",
  "tests/drizzle-zone-inventory.test.ts",
  "tests/entrypoint-rendering-parity.test.ts",
  "tests/graph-relations.test.ts",
  "tests/guards/guards-project-completeness.test.ts",
  "tests/guards/ratchet-helper.test.ts",
  "tests/guards/transitional-ledger.test.ts",
  "tests/identity-transition-log-ratchet.test.ts",
  "tests/integration-suite-slices.test.ts",
  "tests/lock-fence-plan-inventory.test.ts",
  "tests/missing-peer-refusal.test.ts",
  "tests/no-change-receipt-ratchet.test.ts",
  "tests/operation-scope-ratchet.test.ts",
  "tests/operation-scope-review-edits.test.ts",
  "tests/pglite-project-inventory.test.ts",
  "tests/postgres-lane-coverage.test.ts",
  "tests/public-type-reachability.test.ts",
  "tests/read-only-guarantee-ledger.test.ts",
  "tests/recorded-scope-release-ratchet.test.ts",
  "tests/recursive-traversal-inventory.test.ts",
  "tests/root-export-surface.test.ts",
  "tests/root-savepoint-unit-ratchet.test.ts",
  "tests/statement-site-ledger.test.ts",
  "tests/strict-consumer-fixture-contract.test.ts",
  "tests/structural-subsumption-enforcement.test.ts",
  "tests/temporal-builder-inventory.test.ts",
  "tests/temporal-oracle-imports.test.ts",
  "tests/transaction-registry-ratchet.test.ts",
  "tests/write-boundary-allowlist-ratchet.test.ts",
  "tests/write-ledgers-empty.test.ts",
  "tests/write-pipeline-ratchet.test.ts",
] as const;

export const GUARDS_GLOBS = [...GUARDS_TEST_FILES] as const;
