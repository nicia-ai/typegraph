# Guard Classification (Step 0)

Classification of every test file matched by the legacy selector
`rg -l "ratchet|population|inventory|ledger" tests --glob '*.test.ts'` at base
commit `ddc8d29c8` (123 files), plus guards outside that selector discovered by
static-scan audit.

A file is a **guard** when it reads or enforces a committed count, set,
inventory, allowlist, or ledger. Categories:

- `count ratchet` — pins one or more numeric baselines/ceilings over a scan or
  registry.
- `inventory` — asserts an enumerated set of sites, symbols, or files in both
  directions (undeclared and stale).
- `empty-ledger` — asserts a committed defect/nonconformance ledger is empty.
- `allowlist` — pins an exempted file/import/site set (often paired with ESLint
  or a static scan).
- `behavioural` — not a guard; tests runtime, query, store, merge, identity, or
  property behaviour and matched the legacy regex only via domain vocabulary
  (`population`, `ledger`, `inventory`, or comments citing the construction
  ratchet).

## Legacy `rg` selector files (123)

| File | Class | Guard | Evidence |
| --- | --- | --- | --- |
| `tests/adapter-suite-skip-axes.test.ts` | inventory | yes | Pins 11 member guards, 3 option-axis sites, and 5 transaction call lines in `adapter-test-suite.ts` (line-numbered; convert to symbol keys). |
| `tests/algorithms.test.ts` | behavioural | no | Tests graph algorithm execution and temporary table cleanup; mentions working-table `population`. |
| `tests/api-surface-compat.test.ts` | behavioural | no | Unit tests `scripts/api-surface-compat.ts` rules against synthetic fixtures; mentions exception `ledger`. |
| `tests/api-surface-exceptions-ledger.test.ts` | allowlist | yes | Validates `etc/api-surface-exceptions.json` structure and stale-entry rejection against `etc/*.api.md`. |
| `tests/atomic-durable-convergence-program-ratchets.test.ts` | behavioural | no | Executes SQLite/libSQL atomic durable edge convergence batches; graph id contains `ratchets`. |
| `tests/atomic-edge-claim-relation.test.ts` | behavioural | no | Tests atomic edge claim SQL statements; comments refer to target `population`. |
| `tests/backend-construction-lint.test.ts` | allowlist | yes | Pins per-column ESLint `no-restricted-syntax` exemption sets across all `src/**` modules. |
| `tests/backend-contracts.test.ts` | behavioural | no | Tests serialized transaction resource ownership at runtime; comment mentions driver `population`. |
| `tests/backend-derivation-inventory.test.ts` | inventory | yes | Pins every `deriveBackend`/`projectBackend`/`wrapWithManagedClose` call site in `src/**` by `(file, line)` (convert to symbol keys). |
| `tests/backend-derivation-population.test.ts` | count ratchet | yes | Pins `AUDIT_RELEVANT_BASELINE = 2` and `TRANSACTION_SCOPED_BASELINE = 35` over `tests/**`, plus `EXEMPT_SITES` (convert counts + symbol keys). |
| `tests/backend-key-enumeration-ratchet.test.ts` | allowlist | yes | Pins `ALLOWED_FILES` and `NOT_A_BACKEND_TYPES` for `Object.keys`/`Reflect.ownKeys`/`for..in` on backend types. |
| `tests/backends/postgres/concurrent-claim-fence.test.ts` | behavioural | no | Server-PG concurrency test for cardinality claim fencing; comment mentions active `population`. |
| `tests/backends/postgres/concurrent-edge-acyclicity.test.ts` | behavioural | no | Server-PG concurrency test for edge acyclicity; comment mentions relation `population`. |
| `tests/backends/postgres/filtered-ann-recall.test.ts` | behavioural | no | Server-PG vector recall test; comment mentions materialization `ledger`. |
| `tests/backends/postgres/graph-storage-consistency.test.ts` | behavioural | no | Server-PG test for `inspectGraphStorage`; graph id contains `inventory`. |
| `tests/backends/postgres/identity-interchange-order.test.ts` | behavioural | no | Server-PG interchange ordering test over the identity assertion `ledger`. |
| `tests/backends/postgres/namespace-fork-operation-entry.test.ts` | behavioural | no | Server-PG namespace fork test; comment mentions `ledger` check. |
| `tests/backends/postgres/pglite-identity-upgrade-fence.test.ts` | behavioural | no | PGlite test for Operational Identity upgrade fencing; comment mentions assertion `ledger`. |
| `tests/backends/postgres/pglite-interchange-roundtrip.test.ts` | behavioural | no | PGlite interchange export/import roundtrip test; test name mentions identity `ledger`. |
| `tests/backends/postgres/postgres-working-copy-allocation-schema.test.ts` | behavioural | no | Server-PG working-copy allocation schema test; helper reads allocation `ledger` rows. |
| `tests/backends/postgres/postgres-working-copy-base-schema-reopen.test.ts` | behavioural | no | Server-PG working-copy reopen test; queries allocation `ledger`. |
| `tests/backends/postgres/postgres-working-copy-make-backend.test.ts` | behavioural | no | Server-PG `makeBackend` working-copy test; helper counts `ledgerRows`. |
| `tests/backends/postgres/postgres-working-copy-operations.test.ts` | behavioural | no | Server-PG working-copy operations test; helper named `population` and queries `ledger`. |
| `tests/backends/postgres/postgres-working-copy.test.ts` | behavioural | no | Server-PG working-copy lifecycle test; queries table `inventory` and allocation `ledger`. |
| `tests/backends/postgres/transaction-clear.test.ts` | behavioural | no | Server-PG transaction clear test; mentions `population` in comments. |
| `tests/backends/sqlite/edge-acyclicity-query-plan.test.ts` | behavioural | no | SQLite EXPLAIN QUERY PLAN test for edge acyclicity; comment mentions live `population`. |
| `tests/base-schema-lifecycle.test.ts` | behavioural | no | Tests base schema adoption state machine; test name mentions release `ledger`. |
| `tests/base-schema-shape-ratchet.test.ts` | inventory | yes | Pins SHA-256 DDL shape digests of base schema contributions against `BASE_SCHEMA_RELEASES`. |
| `tests/bundle-member-access.test.ts` | count ratchet | yes | Pins live optional-member access counts (`REASONED_FLOOR`, `DEFERRED_LIVE_TOTAL`, `TOTAL_ROW_COUNT`, etc.) and line-pinned residue keys (convert counts + symbol keys). |
| `tests/caller-serialized-queue.test.ts` | behavioural | no | PGlite + SQLite behavioural suite for caller-serialized queue with an inline member totality check. |
| `tests/capability-bundle-totality.test.ts` | count ratchet | yes | Pins bundled=16, unbundled=94, total=110, reasoned=43/161, deferred=51/282 counts over `bundle-registry.ts` (convert counts). |
| `tests/capability-decision-threading.test.ts` | allowlist | yes | Contains the one-owner ratchet pinning `ONE_OWNER_MINTING_ALLOWLIST` `(file#name -> count)` across `src/store`, `src/interchange`, `src/provenance`. |
| `tests/composition-cascade.test.ts` | behavioural | no | Tests composition cascade delete behaviour; comments mention `population` predicate. |
| `tests/composition-reparent-instant.test.ts` | behavioural | no | Tests composition reparenting; uses `population: "one"` ontology option. |
| `tests/composition-row-membership.test.ts` | behavioural | no | Tests composition row membership; uses `population` ontology option. |
| `tests/composition-window-decision.test.ts` | behavioural | no | Tests composition window decision predicate; uses `population: "one"`. |
| `tests/constraint-claim-inventory.test.ts` | behavioural | no | PGlite + SQLite behavioural test asserting constrained edge writes write claim rows; edge named `inventoryReportsTo`. |
| `tests/constraint-enforcement.test.ts` | behavioural | no | Tests cardinality and uniqueness constraint enforcement; comment mentions `population`. |
| `tests/constraint-fence-capability.test.ts` | behavioural | no | Tests constrained write refusals on unfenced backends; comment mentions `population` cardinality. |
| `tests/constraint-write-fence.test.ts` | behavioural | no | PGlite + SQLite behavioural suite verifying constrained writes acquire the per-graph write fence. |
| `tests/contribution-health.test.ts` | behavioural | no | Tests `rebuildContribution` refusals; imports `ContributionRepopulationStats`. |
| `tests/custom-table-names.test.ts` | behavioural | no | Tests custom table name wiring across store operations; test name mentions storage `inventory`. |
| `tests/data-keyed-bag-ratchet.test.ts` | allowlist | yes | Pins `ALLOWLIST` of statement-position `{}` literals in `src/**` by `(file, line)` (convert to symbol keys) plus NUL-byte check. |
| `tests/dialect-literal-inventory.test.ts` | allowlist | yes | Pins `DIALECT_LITERAL_EXEMPTIONS` file list and per-file `sites` counts in `eslint.config.mjs` against AST scan. |
| `tests/do-sqlite/do-sqlite-transactions.test.ts` | behavioural | no | Workerd DO-SQLite transaction test (excluded from Node suite); comment mentions product `ledger`. |
| `tests/drizzle-claim-sites.test.ts` | inventory | yes | Pins 13 claim sites across 11 files repo-wide against `scripts/drizzle-claim-inventory.ts` (line-numbered; convert to text/symbol anchors). |
| `tests/drizzle-reachability.test.ts` | inventory | yes | Pins `RECORDED_CLASSIFICATIONS`, `RECORDED_SOURCE_VERDICTS`, `RECORDED_DIST_VERDICTS`, `RECORDED_STAGE_DIRTY_COUNTS`, and empty `PORTABILITY_EXEMPTIONS`. |
| `tests/drizzle-zone-inventory.test.ts` | allowlist | yes | Pins `DRIZZLE_ZONE` (35 files) in `eslint.config.mjs` both directions against module-graph scan. |
| `tests/engine-profile-derivable-keys.test.ts` | inventory | yes | Pins `DERIVABLE_KEY_REASONS` and `NON_DERIVABLE_KEY_REASONS` both directions against `DERIVABLE_ENGINE_PROFILE_KEYS` and a live bundled Postgres profile (`guards-pglite` project). |
| `tests/engine-profile-parity.test.ts` | behavioural | no | PGlite + SQLite suite verifying engine-profile member parity; doc comment mentions construction `ratchet`. |
| `tests/engine-profile-refusals.test.ts` | behavioural | no | PGlite + SQLite suite verifying `createSqlBackend` refusals; doc comment mentions construction `ratchet`. |
| `tests/entrypoint-rendering-parity.test.ts` | inventory | yes | Pins exact parity across `package.json#exports`, `tsconfig.json#paths`, and `vitest.config.ts#resolve.alias`. |
| `tests/graph-merge/candidate-identity-closure.test.ts` | behavioural | no | Graph-merge PGlite/SQLite behavioural test for identity closure; mentions assertion `ledger`. |
| `tests/graph-merge/cascade-retraction.test.ts` | behavioural | no | Graph-merge behavioural test for cascade retraction; mentions `ledger` column. |
| `tests/graph-merge/composition-orphan-cross-branch.test.ts` | behavioural | no | Graph-merge behavioural test for cross-branch composition orphans; uses `population`. |
| `tests/graph-merge/durable-branch.test.ts` | behavioural | no | Graph-merge behavioural test for durable branches; mentions identity `ledger`. |
| `tests/graph-merge/identity-commit-closure.test.ts` | behavioural | no | Graph-merge behavioural test for identity commit closure; mentions `ledger`. |
| `tests/graph-merge/identity-key.test.ts` | behavioural | no | Graph-merge unit test for identity assertion key ordering; mentions `ledger` tuples. |
| `tests/graph-merge/identity-merge.test.ts` | behavioural | no | Graph-merge behavioural test for identity merge planning; mentions assertion `ledger`. |
| `tests/graph-merge/identity-separation-storage-missing.test.ts` | behavioural | no | Graph-merge behavioural test for missing separation storage; mentions `ledger`. |
| `tests/graph-merge/identity-separation-veto.test.ts` | behavioural | no | Graph-merge behavioural test for identity separation veto; mentions `ledger` truth. |
| `tests/graph-merge/identity-target-history.test.ts` | behavioural | no | Graph-merge behavioural test for target history; mentions `ledger`. |
| `tests/graph-merge/identity-three-way.test.ts` | behavioural | no | Graph-merge behavioural test for three-way identity merge; mentions `ledger`. |
| `tests/graph-merge/identity-universe-guards.test.ts` | behavioural | no | Graph-merge behavioural test for identity universe guards; mentions `ledger`. |
| `tests/graph-merge/namespace-fork.test.ts` | behavioural | no | Graph-merge behavioural test for `forkGraphNamespace`; mentions `inventory` and `ledger`. |
| `tests/graph-merge/provenance-store.test.ts` | behavioural | no | Graph-merge behavioural test for `readProvenanceStore`; comment mentions shared `inventory`. |
| `tests/graph-relations.test.ts` | inventory | yes | Pins `GRAPH_RELATIONS` and `NOT_GRAPH_SCOPED` against every bundled SQLite/Postgres Drizzle table. |
| `tests/graph-storage-consistency.test.ts` | behavioural | no | Tests `inspectGraphStorage` consistency; imports `inventoryRelationTargets`. |
| `tests/identity-frontier-bounded.test.ts` | behavioural | no | Tests frontier-bounded identity expansion; comment mentions identity `population`. |
| `tests/identity-import-hardening.test.ts` | behavioural | no | Tests archival identity import window bounds; comment mentions `ledger`. |
| `tests/identity-review-fixes.test.ts` | behavioural | no | Tests identity closure mismatch diagnostics; comment mentions `ledger`. |
| `tests/identity-separation-probe-cost.test.ts` | behavioural | no | Tests separation probe cost bounds; comment mentions `ledger`. |
| `tests/identity-separation-upgrade-heal.test.ts` | behavioural | no | Tests separation relation under refused identity migration; comment mentions assertion `ledger`. |
| `tests/identity-standalone-migrate-capture.test.ts` | behavioural | no | Tests standalone `migrateSchema` recorded capture; comment mentions `ledger` pre-images. |
| `tests/identity-transition-log-ratchet.test.ts` | allowlist | yes | Pins `MODULE_ALLOWLIST` of `src/**` files permitted to reference `typegraph_identity_transitions`. |
| `tests/identity-traversal-sql.test.ts` | behavioural | no | Tests identity traversal SQL shape; mentions assertion `ledger` and `population`. |
| `tests/identity.test.ts` | behavioural | no | Core Operational Identity store tests; test names mention identity `ledger`. |
| `tests/interchange/composition-existence-import.test.ts` | behavioural | no | Tests interchange import composition existence validation; parameter named `population`. |
| `tests/lock-fence-plan-inventory.test.ts` | inventory | yes | Pins 29 `CALL_SITES`, 5 `NON_LOCK_EXEMPTIONS`, and 2 `FENCE_TOKEN_PROSE_EXEMPTIONS` by `(file, line)` (convert to symbol keys). |
| `tests/lock-fence-plan.test.ts` | behavioural | no | PGlite + SQLite behavioural tests for J1-J8 lock-fence plans; comment mentions defect `population`. |
| `tests/migrate-recorded-time.test.ts` | behavioural | no | Tests `migrateLegacyRecordedTime`; mentions `ledger` and `population`. |
| `tests/missing-peer-refusal.test.ts` | inventory | yes | Pins `MISSING_PEER_LEDGER` arms against `classifyEntrypoints()` and checks dynamic-import wrapping in store entrypoints. |
| `tests/no-change-receipt-ratchet.test.ts` | inventory | yes | Pins `mintNoChangeReceipt(` calls to `operation-backend-core.ts` and asserts every `NO_CHANGE_BRANCHES` member is minted. |
| `tests/ontology-composition-declaration.test.ts` | behavioural | no | Tests `validateOntologyRelations` composition shape checks; mentions `population`. |
| `tests/operation-scope-ratchet.test.ts` | count ratchet | yes | Pins `RAW_STATEMENT_TARGET_BASELINE` (9 families), `MINT_SITES`, `BOUNDARY_MINT_SITES`, `BOUNDARY_MINT_CALLS`, `RAW_TRANSACTION_DECLARATIONS` (convert counts). |
| `tests/perf/identity-current-traversal-scaling.test.ts` | behavioural | no | Scaling benchmark/perf test; comment mentions identity `population`. |
| `tests/pglite-project-inventory.test.ts` | inventory | yes | Pins `PGLITE_TEST_FILES` in `vitest.pglite-project.ts` against discovered PGlite-booting test suites. |
| `tests/postgres-working-copy-name-seams.test.ts` | behavioural | no | Tests allocation-schema vector DDL and `ledger` prefix recovery. |
| `tests/prepared-bindings.test.ts` | behavioural | no | Tests prepared query binding validation; test name mentions expression `inventory`. |
| `tests/property/composition-model.test.ts` | behavioural | no | Property test for composition model; field named `population`. |
| `tests/property/constraint-claims.test.ts` | behavioural | no | Property test for constraint claims; comment mentions `population`. |
| `tests/property/graph-merge/identity-laws.test.ts` | behavioural | no | Property test for identity merge laws; mentions `ledger` and `population`. |
| `tests/property/identity-ledger-model.test.ts` | behavioural | no | Model-based property test for live identity `ledger`. |
| `tests/property/identity-separation-probe.test.ts` | behavioural | no | Property test comparing separation probe against assertion `ledger`. |
| `tests/property/interchange-composition-roundtrip.test.ts` | behavioural | no | Property test for interchange roundtrip over composition (`population`) and identity (`ledger`). |
| `tests/property/schema-serialization.test.ts` | behavioural | no | Property test for schema serialization; mentions whole-side `population`. |
| `tests/property/subgraph.test.ts` | behavioural | no | Property test for subgraph queries; uses `population: "one"`. |
| `tests/provenance-composition.test.ts` | behavioural | no | Tests provenance composition existence; comment mentions `ledger`. |
| `tests/read-only-guarantee-ledger.test.ts` | count ratchet | yes | Pins `read-only-guarantee-ledger.json` rows and `READ_ONLY_GUARANTEE_CEILING = 127` (convert ceiling to shared helper + data). |
| `tests/recursive-traversal-inventory.test.ts` | inventory | yes | Pins 10 `EMISSION_SITES` and 1 `ASSUME_CALL_SITES` by `(file, line)` (convert to symbol keys). |
| `tests/schema-composition-load.test.ts` | behavioural | no | Tests persisted composition relation loading; uses `population: "one"`. |
| `tests/search-filter-pushdown.test.ts` | behavioural | no | Tests search filter pushdown; comment mentions filtered `population`. |
| `tests/session-sidecar-completeness.test.ts` | behavioural | no | Tests write session sidecar completeness; comment mentions counted `population`. |
| `tests/statement-brand-soundness.test.ts` | behavioural | no | Unit tests `statement-brand-soundness.ts` SQL classifier predicates on synthetic strings; doc comment mentions `ratchet`. |
| `tests/statement-site-ledger.test.ts` | count ratchet | yes | Pins per-file `(s, p, d, o, v, b)` statement-site counts in `statement-site-ledger.json` (convert to shared helper + update mode). |
| `tests/store-clear.test.ts` | behavioural | no | Tests `store.clear()` runtime semantics; comment mentions `inventory`. |
| `tests/store-identity-lifecycle.test.ts` | behavioural | no | Tests identity lifecycle across Store operations; comment mentions assertion `ledger`. |
| `tests/store-identity-provisioning.test.ts` | behavioural | no | Tests Operational Identity provisioning; comment mentions `ledger`-driven rebuild. |
| `tests/store-materialize-indexes.test.ts` | behavioural | no | Tests `Store.materializeIndexes`; comment cites AGENTS.md construction `ratchet`. |
| `tests/strict-consumer-fixture-contract.test.ts` | inventory | yes | Pins `MISSING_PEER_LEDGER` + portable entrypoint partition of `package.json#exports` for the strict consumer fixture. |
| `tests/structural-subsumption-enforcement.test.ts` | allowlist | yes | Pins `EXPECTED_UNENFORCED_CALL_SITES` and `EXPECTED_DIRECT_CALL_SITES` for `buildValidatedKindRegistry` in `src/**`. |
| `tests/structural-subtype.test.ts` | behavioural | no | Tests structural subtype verdicts and Zod JSON-Schema keyword projection coverage (`ratchet` in comment). |
| `tests/temporal-builder-inventory.test.ts` | inventory | yes | Pins `WRITER_INVENTORY` call counts, `LEAK_ALLOWLIST` lines, and `BACKEND_COLUMN_FILES` (16 files) under `src/backend/**`. |
| `tests/temporal-oracle-imports.test.ts` | allowlist | yes | Pins `ALLOWED_MODEL_IMPORTS` for `temporal-oracle-model.ts` and `TEMPORAL_OP_SHAPES` coverage. |
| `tests/temporal-repair.test.ts` | behavioural | no | Tests `repairInvertedValidityWindows` runtime repair; comment mentions `ledger`. |
| `tests/transaction-gateway.test.ts` | behavioural | no | Runtime write-gateway suite with inline member-class checks over fake and SQLite stores. |
| `tests/transaction-receipt.test.ts` | behavioural | no | Tests transaction receipts; comment mentions `ledger` truth rows. |
| `tests/transaction-registry-ratchet.test.ts` | count ratchet | yes | Pins `OBJECT_KEYED_COLLECTIONS`, `TRANSACTION_BINDING_KEYED_BASELINE = 2`, and `TRANSACTION_MEMBER_PROBE_BASELINE = 2` (convert counts). |
| `tests/vector-cross-backend-parity.test.ts` | behavioural | no | Tests vector + hybrid cross-backend parity; comment mentions `population`. |
| `tests/write-exchange-inventory.test.ts` | behavioural | no | Tests managed write exchange counts on SQLite/libSQL backends; graph id contains `inventory`. |
| `tests/write-ledgers-empty.test.ts` | empty-ledger | yes | Asserts `write-fault-injection.ledger.json` is `{}` and `KNOWN_NONCONFORMANCE` is empty on both engines. |
| `tests/write-pipeline-ratchet.test.ts` | count ratchet | yes | Pins `WRITE_PIPELINE_EXEMPTIONS`, `RATCHET` counts (`0`, `2`, `5`), `UNFENCED_TARGET_ESCAPE_INVENTORY`, and `MEMBER_COUNT = 144` (convert counts). |
| `tests/write-plan-fence-threading.test.ts` | behavioural | no | PGlite + SQLite behavioural test for write-plan fence threading; comment mentions active `population`. |

## Additional guard files outside the legacy `rg` selector (20)

Discovered via static-scan audit of `tests/**/*.test.ts` (R3 + plain-path `src/`
read, helper-parameter reader, subprocess `git grep`/`rg`/`grep` scan, and spec
count-pin audit); included in the `guards` and `guards-pglite` vitest projects:

| File | Class | Guard | Evidence |
| --- | --- | --- | --- |
| `tests/api-report-internal-reachability.test.ts` | count ratchet | yes | Pins `PUBLISHED_HANDLES`, `PRE_SR_DEBT_CEILINGS` against `scripts/api-report.ts`, and runtime-symbol read discipline. |
| `tests/atomic-mutation-program-profile.test.ts` | allowlist | yes | Runs `execFileSync("git", ["grep", "-l", "markBundledRootAtomicMutationPrograms", "--", "packages/typegraph/src"])` to pin production callers to `atomic-mutation-program.ts`. |
| `tests/backend-facts-source.test.ts` | inventory | yes | Pins `BackendFactsSource` union members in `src/backend/statements.ts` to `["StatementSource", "GraphBackend"]`. |
| `tests/capability-operation-cover.test.ts` | inventory | yes | Reads `tests/fixtures/bundle-member-access-baseline.json` and verifies 1-to-1 cover of all 59 pilot keys. |
| `tests/claim-key-owner-ratchet.test.ts` | allowlist | yes | Pins `computeUniqueKey`/`claimKeyValue` callers in `src/**` to `constraints/index.ts`. |
| `tests/claim-props-identity-ratchet.test.ts` | allowlist | yes | Asserts zero `{ ...props }` / `Object.assign` / `structuredClone` copies in `src/store/claims` and `src/constraints`. |
| `tests/composite-children-ratchet.test.ts` | allowlist | yes | Pins `ALLOWED_USES` of root-form transaction write members in `src/**`. |
| `tests/bundled-statement.test.ts` | allowlist | yes | Scans `src/backend/statements.ts` to pin that the set-update accessor and `dispatch` route through the shared `dispatchMember` routine (structural guard until K1-3), plus SQLite/PGlite bundled set-update tests (`guards-pglite` project; G0-stops R13). |
| `tests/fence-binding.test.ts` | allowlist | yes | AST-scans `src/**/*.ts` to pin exact importer lists for `unkeyedSource`, `fenceTargetOf`, and `graphCommandPortOf`, plus PGlite fence-refusal tests (`guards-pglite` project). |
| `tests/graph-merge/composition-orphan-docs.test.ts` | allowlist | yes | Reads `apps/docs/src/content/docs/graph-merge.md` and `CHANGELOG.md` via `readFileSync` to enforce `NEVER_REPORTED_CLAIMS` and exact documentation wording (excluded from `graph-merge` so it runs once in `guards`). |
| `tests/integration-suite-slices.test.ts` | inventory | yes | Pins `EXPECTED_LANES`, slice file completeness, and `INTEGRATION_REGISTRATIONS` coverage. |
| `tests/kernel/frozen-keys.test.ts` | inventory | yes | Builds a TypeScript program over `src/backend/kernel/api.ts` to pin `DispatchKey`, `OptionalDispatchKey`, and `GenericDispatchKey` against `FROZEN_*_KEYS`. |
| `tests/kernel/kernel-coverage-spec.test.ts` | count ratchet | yes | Reads `specs/TransactionSession.tla`, `specs/KernelCoverage.tla`, and `specs/*.cfg` via `readFileSync` to pin exact state-space counts (`ENGINE_PINS`: `full`, `projected`, `generated`, `edges`, `duplicates`, `noRecovery`). |
| `tests/operation-scope-review-edits.test.ts` | inventory | yes | Pins four virtual-file review-edit mutations against `src/**` to exact TypeScript error codes. |
| `tests/postgres-lane-coverage.test.ts` | inventory | yes | Pins `scripts/test-postgres.sh` targets and exclusions against every Postgres-provisioning test file. |
| `tests/public-type-reachability.test.ts` | allowlist | yes | Pins `PENDING_BACKEND_CONTRACT_LEAKS` and `DECLARATION_LOADS` necessity over `etc/*.api.md`. |
| `tests/recorded-scope-release-ratchet.test.ts` | inventory | yes | Pins every `createRecordedTransactionScope` call site in `src/**` by symbol (`file#enclosingMember`). |
| `tests/root-export-surface.test.ts` | inventory | yes | Pins `ROOT_VALUE_EXPORTS`, `ROOT_TYPE_EXPORTS`, `EXPECTED_ROOT_EXPORT_COUNT = 114`, and `etc/root-export-moves.json`. |
| `tests/root-handle-transaction-hazard.test.ts` | allowlist | yes | Reads `src/store/store.ts` and `apps/docs/src/content/docs/recipes.md` via `readFileSync` to pin the #528 transaction-adoption warning in source and docs. |
| `tests/root-savepoint-unit-ratchet.test.ts` | inventory | yes | Pins `SAVEPOINT_SITES` (every `.transaction` call and savepoint SQL literal under `src/backend/**`). |
| `tests/write-boundary-allowlist-ratchet.test.ts` | allowlist | yes | Pins `DOOM_CALL_ALLOWLIST` and `EFFECT_COUNTER_ALLOWLIST` in `eslint/declared-refusal-catch.mjs` both directions. |

## Summary counts

- Legacy `rg` selector: **123** files total -> **34** guards (**8** count
  ratchets, **15** inventories, **1** empty-ledger, **10** allowlists) and
  **89** behavioural (non-guard) files.
- Additional guards outside legacy `rg` selector: **20** files (**2** count
  ratchets, **9** inventories, **9** allowlists).
- New guards added by G0: **3** files
  (`tests/guards/transitional-ledger.test.ts`,
  `tests/guards/guards-project-completeness.test.ts`,
  `tests/guards/ratchet-helper.test.ts`).
- Post-base upstream guards: **7** files (`kernel-binding`, `catalog-owner`,
  `fence-evidence`, `node-operation-source-types`,
  `identity-tail-statement-source`, `opener-extent-call-count`, and
  `edge-operation-root-arms`).
- Total guard suites selected by `test:guards`: **67** files (**58** in
  `guards`, **9** PGlite-booting guards in `guards-pglite`, including
  `tests/kernel-binding.test.ts` promoted in batch 19 and
  `tests/atomic-mutation-program-profile.test.ts` caught by the subprocess scan
  meta-guard).

## Post-base upstream test files merged in batches 22–24

| File | Class | Guard | Evidence |
| --- | --- | --- | --- |
| `tests/node-operation-source-types.test.ts` | allowlist | yes (`guards`) | Reads node operation source and pins the entry root arms against an explicit source set. |
| `tests/identity-tail-statement-source.test.ts` | allowlist | yes (`guards-pglite`) | Reads identity source to pin statement target routing, and also boots PGlite. |
| `tests/write-helper-source.test.ts` | behavioural | no | Executes write helper source flows on SQLite and PGlite without a committed scan inventory. |
| `tests/write-helper-source-types.test.ts` | behavioural | no | Compile-time `expectTypeOf` pins on write helper key sets without a source scan. |
| `tests/operation-entry-dispatch.test.ts` | behavioural | no | Runtime checks that hard-delete gate reads use the transaction entry. |

## Post-base upstream test files merged in batch 25

| File | Class | Guard | Evidence |
| --- | --- | --- | --- |
| `tests/opener-extent-call-count.test.ts` | count ratchet | yes (`guards`) | Pins the committed 3978 source-call ceiling and exact kernel start/end call counts through a child-process probe. |
| `tests/opener-extent-brackets.test.ts` | behavioural | no | Exercises opener bracket and admission behavior across SQLite and PGlite; it reads no committed scan count, set, or ledger. |

## Post-base upstream test files merged in batches 26–27

| File | Class | Guard | Evidence |
| --- | --- | --- | --- |
| `tests/edge-operation-root-arms.test.ts` | allowlist | yes (`guards-pglite`) | Reads edge-operation and import source to pin the exact root bracket and backend identity consumers; also boots PGlite. |
| `tests/identity-read-source-types.test.ts` | behavioural | no | Type-level assertion of identity statement source key sets; it does not scan source files or read a committed inventory. |

## Post-base upstream test files merged from `origin/feat/write-gateway` (`dcf32156`) (7)

Audited when merging batches 12–16 into `phase0/g0`:

| File | Class | Guard | Evidence |
| --- | --- | --- | --- |
| `tests/api-report-normalize.test.ts` | behavioural | no | Unit tests `scripts/api-report-normalize.ts` ZodEnum normalization rules on synthetic strings. |
| `tests/identity-source-types.test.ts` | behavioural | no | Compile-time `expectTypeOf` type pins on `IdentityTarget`, `lockIdentityGraph`, and clock/owner readers (no static scan or committed baseline/allowlist). |
| `tests/identity-statement-source.test.ts` | behavioural | no | SQLite + PGlite runtime suite verifying identity statements and locks execute through `StatementSource`. |
| `tests/root-entry-brackets.test.ts` | behavioural | no | SQLite + PGlite runtime suite (`K2-O6`, `K2-O7`) for `entryOperation`, `withEntryOperation`, `withBackendRead`, and `withBackendWrite`. |
| `tests/search-sync-source-types.test.ts` | behavioural | no | Compile-time `expectTypeOf` / `@ts-expect-error` type pins for `FulltextSyncContext`, `EmbeddingSyncContext`, and `ensureFocusedStatusTable`. |
| `tests/search-sync-source.test.ts` | behavioural | no | SQLite + PGlite runtime suite verifying fulltext and embedding sync route writes through keyed sources. |
| `tests/write-guard-source-types.test.ts` | behavioural | no | Compile-time `expectTypeOf` type pins for `ConstraintContext["backend"]` and `AcyclicityProbeContext["target"]` ("write guard" = runtime constraint/acyclicity check, not a static ratchet/inventory/allowlist). |

## Post-base upstream test files merged from `origin/feat/write-gateway` (`06185738`) (3)

Audited when merging batches 17–18 (C5b final, R-b1) into `phase0/g0`:

| File | Class | Guard | Evidence |
| --- | --- | --- | --- |
| `tests/backends/postgres/search-hydration-transaction.test.ts` | behavioural | no | Server-PostgreSQL hydration oracle verifying boundary overlap and wire serialization on a single `pg` client (skipped when `POSTGRES_URL` unset). |
| `tests/read-path-source-types.test.ts` | behavioural | no | Compile-time `expectTypeOf` / `@ts-expect-error` type pins for keyed read-path sources (`lineageSessionOf`, `readRecordedAdjacency`, `graphCapturesRecordedHistory`, `recordedNodeChunkSize`). |
| `tests/search-hydration.test.ts` | behavioural | no | SQLite + PGlite runtime suite (`pglite`) verifying search hydration batch-or-point-read policy and soft-deleted hit filtering. |

## Post-base upstream test files merged from `origin/feat/write-gateway` (`d1b2ce4e`) (2 new, 1 promoted)

Audited when merging batch 19 (K1-2 + KT rounds 4–5) into `phase0/g0`:

| File | Class | Guard | Evidence |
| --- | --- | --- | --- |
| `tests/kernel-binding.test.ts` | allowlist | yes (`guards-pglite`) | Batch 19 (K1-2) added `describe("no command session in the kernel (K-O19)")` reading `src/backend/kernel/**`, `src/store/kernel-binding.ts`, and `src/store/operation-scope.ts` via `readFileSync` to forbid `commandSession` / `scope.session`; also boots PGlite so registered in `GUARDS_PGLITE_TEST_FILES`. |
| `tests/kernel/kernel-additive-contract.test.ts` | behavioural | no | Runtime kernel tests for K1-S8 additive unit-name and `failStep` outcome contracts over `fake-backend.ts`. |
| `tests/kernel/kernel-predicate-sweep.test.ts` | behavioural | no | Opt-in KT-3 public-predicate mutant sweep against the KT-1 graph oracle (skipped unless `TYPEGRAPH_KT3_SWEEP=1`). |

## Post-base upstream test files merged from `origin/feat/write-gateway` (`ea31984e`) (4 new, 2 guards)

Audited when merging batches 20–21 (B1a + E-core) into `phase0/g0`:

| File | Class | Guard | Evidence |
| --- | --- | --- | --- |
| `tests/bundle-binding-dispatch.test.ts` | behavioural | no | SQLite + PGlite runtime suite (`pglite`) verifying capability bundle binding dispatch across statement handles. |
| `tests/bundled-statement.test.ts` | behavioural | no | SQLite + PGlite runtime suite (`pglite`) verifying bundled set-update statement execution. |
| `tests/catalog-owner.test.ts` | allowlist | yes (`guards-pglite`) | Batch 20 (B1a) statically scans `src/**/*.ts` via `readFileSync` to assert `"CATALOG_UNAVAILABLE"` is spelled at one source site, and boots PGlite; registered in `GUARDS_PGLITE_TEST_FILES`. |
| `tests/fence-evidence.test.ts` | allowlist | yes (`guards`) | Batch 21 (E-core) statically scans `src/` via TypeScript AST and `readFileSync` (E-O7, E-O9, E-O10, E-O11 static pins) without booting PGlite; registered in `GUARDS_TEST_FILES`. |

## Post-base upstream test files merged from `origin/feat/write-gateway` (batch 28–29)

| File | Class | Guard | Evidence |
| --- | --- | --- | --- |
| `tests/algorithm-source-types.test.ts` | allowlist | yes (`guards-pglite`) | Reads algorithm source files to pin operation-source routing and boots PGlite for runtime coverage. |
| `tests/recorded-read-source.test.ts` | allowlist | yes (`guards-pglite`) | Reads Store source files to pin root read brackets and boots PGlite for runtime coverage. |
| `tests/fence-evidence-tail.test.ts` | behavioural | no | Exercises keyed fence evidence across SQLite and in-process PGlite without scanning source or reading committed guard data. |
