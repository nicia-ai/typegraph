import type { IntegrationLaneDriver } from "../backends/integration/test-context";

/**
 * Integration lanes whose TypeGraph-owned transaction callback receives a
 * distinct native object per BEGIN. On better-sqlite3, TypeGraph creates a
 * generation-bound view using the driver's transaction status probe. A
 * manual opener without a probe still hands out the shared database object.
 *
 * Asserted per driver by `native-transaction-handle-probes.ts`.
 */
export const PER_BEGIN_NATIVE_DRIVERS: ReadonlySet<IntegrationLaneDriver> =
  new Set([
    "better-sqlite3",
    "libsql",
    "pglite",
    "node-postgres",
    "postgres-js",
  ]);
