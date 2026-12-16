/** Slice files that run observer-dependent integration suites. */
export const GATE_OBSERVATION_SLICE_FILES = [
  "tests/transaction-settlement-physical.test.ts",
  "tests/backends/sqlite/sqlite-integration-slice-0.test.ts",
  "tests/backends/sqlite/sqlite-integration-slice-1.test.ts",
  "tests/backends/sqlite/libsql-integration-slice-2.test.ts",
  "tests/backends/sqlite/libsql-integration-slice-3.test.ts",
  "tests/backends/postgres/pglite-integration-slice-2.test.ts",
  "tests/backends/postgres/pglite-integration-slice-3.test.ts",
  "tests/backends/postgres/postgres-integration-slice-2.test.ts",
  "tests/backends/postgres/postgres-integration-slice-3.test.ts",
  "tests/backends/postgres/postgres-js-integration-slice-2.test.ts",
  "tests/backends/postgres/postgres-js-integration-slice-3.test.ts",
] as const;
