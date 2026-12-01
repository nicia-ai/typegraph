/**
 * The in-process PGlite lane of the shared integration suite.
 *
 * Part of the PGlite correctness lane: the same `createIntegrationTestSuite`
 * the Docker lane runs (predicates, aggregates, ordering, traversals, recursive
 * CTEs, fulltext/tsvector, cross-backend consistency, …), exercising the real
 * PG dialect on every `pnpm test` with zero Docker. Driver/concurrency behavior
 * stays Docker-only (see `pglite-correctness-harness.ts`).
 *
 * Shared by this lane's `pglite-integration-slice-*.test.ts` files. Each slice
 * file is its own vitest worker, so each owns one shared engine and one
 * isolated-fixture pool for its part of the suite; data is reset between tests.
 */
import { afterAll, beforeAll, beforeEach } from "vitest";

import { createPostgresTables } from "../../../src/backend/drizzle/schema/postgres";
import { sql } from "../../../src/query/sql-fragment";
import { asCompiledRowsSql } from "../../../src/query/sql-intent";
import { createPgliteFixturePool } from "../../graph-merge/pglite-fixture-pool";
import { openReopenablePgliteStorage } from "../../helpers/reopenable-storage";
import { openTracedPgliteConnection } from "../../helpers/traced-connection";
import type { IntegrationSuiteSlice } from "../integration-registrations";
import { createIntegrationTestSuite } from "../integration-test-suite";
import {
  setupSharedPgliteEngine,
  type SharedPgliteEngine,
} from "./pglite-correctness-harness";

export function registerPgliteIntegrationLane(
  params: Readonly<{ slice: IntegrationSuiteSlice }>,
): void {
  const isolatedPool = createPgliteFixturePool();
  let engine: SharedPgliteEngine;

  beforeAll(async () => {
    engine = await setupSharedPgliteEngine();
  });

  afterAll(async () => {
    try {
      const leakedWorkingTables = await engine.makeBackend().execute(
        asCompiledRowsSql(sql`
          SELECT relation.relname
          FROM pg_catalog.pg_class relation
          WHERE relation.relpersistence = 't'
            AND relation.relname LIKE 'typegraph_iterative_%'
        `),
      );
      if (leakedWorkingTables.length > 0) {
        throw new Error(
          `Iterative graph operations leaked temporary tables: ${JSON.stringify(leakedWorkingTables)}`,
        );
      }
    } finally {
      await Promise.all([engine.dispose(), isolatedPool.dispose()]);
    }
  });

  // The integration suite builds the store in its own `beforeEach`, so the
  // root-level reset here is the correct lifecycle: clear state first, then the
  // suite bootstraps the schema on the shared engine. `truncateVectorTables`
  // keeps the reset complete for the shared fixture's vector-capable `Article`
  // embedding field, which a future hybrid-search test could exercise.
  beforeEach(async () => {
    await engine.resetData();
    await engine.truncateVectorTables();
  });

  // No `cleanup` is returned: closing per test would dispose nothing useful
  // (the backend close is a no-op) and the engine must survive for the next
  // test.
  createIntegrationTestSuite(
    "PGlite",
    () => ({
      backend: engine.makeBackend(),
      // PGlite is one in-process instance, so a backend over the lane's own
      // engine is already the serialized fixture. Closing stays a no-op because
      // the engine outlives each test. `overrides.capabilities` is forwarded
      // into `makeBackend` itself — applied at construction, before this
      // backend's write-fence target and derived `unitOfWork` are resolved —
      // for a test that needs this shared engine to declare a non-default
      // write fence.
      createSerializedBackend: (overrides) => {
        const serializedArguments = [
          overrides?.capabilities,
          overrides?.schemaProvisioning,
          overrides?.tableNames === undefined ?
            undefined
          : createPostgresTables(overrides.tableNames),
        ] as const;
        const makeSerializedBackend = () =>
          engine.makeBackend(...serializedArguments);
        return Promise.resolve({
          backend: makeSerializedBackend(),
          // The factory again over the same PGlite instance: a second
          // wrapper, not a derivation of `backend`.
          createWrapper: () => Promise.resolve(makeSerializedBackend()),
          // The same, through the factory module the registry resolves now.
          createWrapperOfLoadedCopy: () =>
            engine.makeBackendOfLoadedCopy(...serializedArguments),
          close: () => Promise.resolve(),
        });
      },
    }),
    {
      slice: params.slice,
      driver: "pglite",
      openTracedConnection: openTracedPgliteConnection,
      openReopenableStorage: openReopenablePgliteStorage,
      // Branches and review targets need independent transactions. Reuse an
      // engine only after its fixture schema has been dropped at test cleanup.
      createIsolatedBackend: () => isolatedPool.makeFixture(),
      // One in-process PGlite instance backs every `createSerializedBackend()`
      // handle: two "connections" can never demonstrate one session blocking
      // another. Explicit rather than relying on the default so this
      // registration states its own answer to the question it's known for.
      serverLaneConcurrency: false,
    },
  );
}
