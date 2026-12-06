import { resolve } from "node:path";

import { configDefaults, defineConfig } from "vitest/config";

import { propertyTestTimeout } from "./tests/property/run-budget";
import { GUARDS_GLOBS, GUARDS_PGLITE_GLOBS } from "./vitest.guards-project";
import { PGLITE_GLOBS } from "./vitest.pglite-project";
import { DurationBalancedSequencer } from "./vitest.shard-sequencer";

/**
 * Test globs for the graph-merge subsystem. These suites exercise an in-process
 * PGlite (WASM Postgres) backend and run on BOTH backends, so they get their own
 * project with file serialization + generous timeouts. The rest of the package
 * keeps default parallelism and fast-fail timeouts.
 */
const UNIT_SCOPE = process.env.TYPEGRAPH_TEST_SCOPE === "unit";

const GRAPH_MERGE_GLOBS = [
  "tests/graph-merge/**/*.test.ts",
  ...(UNIT_SCOPE ? [] : ["tests/property/graph-merge/**/*.test.ts"]),
];

/**
 * Every suite that boots an in-process PGlite, by whichever route it reaches
 * one: the backend suite that names it, and the statement-recorder suites,
 * which create one PGlite per case. Membership is the fact that decides the
 * budget, not the directory — these recorder files sat in the default project
 * on a five-second budget, where a slow WASM Postgres boot under file-parallel
 * load reported as a failed assertion about statements that were in fact
 * issued.
 */
const SHARED_EXCLUDE = [
  ...configDefaults.exclude,
  // #140: workerd-only do-sqlite suite — runs via `test:do`
  // (vitest.workers.config.ts), not the Node suite.
  "tests/do-sqlite/**",
  "**/dist/**",
  "**/.{idea,git,cache,output,temp}/**",
  "**/{karma,rollup,webpack,vite,vitest,jest,ava,babel,nyc}.config.*",
];

const UNIT_PROPERTY_EXCLUDE = UNIT_SCOPE ? ["tests/property/**"] : [];
const BAG_BUDGET_EXCLUDE =
  process.env.TYPEGRAPH_EXCLUDE_BAG === "1"
    ? ["tests/data-keyed-bag-ratchet.test.ts"]
    : [];

export default defineConfig({
  resolve: {
    alias: {
      "@nicia-ai/typegraph/sqlite/local": resolve(
        __dirname,
        "src/backend/sqlite/local-store.ts",
      ),
      "@nicia-ai/typegraph/postgres/pglite": resolve(
        __dirname,
        "src/backend/postgres/pglite-store.ts",
      ),
      "@nicia-ai/typegraph/indexes": resolve(__dirname, "src/indexes/index.ts"),
      "@nicia-ai/typegraph/interchange": resolve(
        __dirname,
        "src/interchange/index.ts",
      ),
      "@nicia-ai/typegraph/adapters/drizzle/postgres/pglite": resolve(
        __dirname,
        "src/backend/postgres/pglite.ts",
      ),
      "@nicia-ai/typegraph/adapters/drizzle/postgres/working-copy": resolve(
        __dirname,
        "src/backend/postgres/working-copy.ts",
      ),
      "@nicia-ai/typegraph/adapters/drizzle/postgres": resolve(
        __dirname,
        "src/backend/postgres/index.ts",
      ),
      "@nicia-ai/typegraph/profiler": resolve(
        __dirname,
        "src/profiler/index.ts",
      ),
      "@nicia-ai/typegraph/schema": resolve(__dirname, "src/schema/index.ts"),
      "@nicia-ai/typegraph/graph-merge": resolve(
        __dirname,
        "src/graph-merge/index.ts",
      ),
      "@nicia-ai/typegraph/adapters/drizzle/sqlite/local": resolve(
        __dirname,
        "src/backend/sqlite/local.ts",
      ),
      "@nicia-ai/typegraph/adapters/drizzle/sqlite/libsql": resolve(
        __dirname,
        "src/backend/sqlite/libsql.ts",
      ),
      "@nicia-ai/typegraph/adapters/drizzle/sqlite": resolve(
        __dirname,
        "src/backend/sqlite/index.ts",
      ),
      "@nicia-ai/typegraph/backend": resolve(__dirname, "src/backend/index.ts"),
      "@nicia-ai/typegraph/core": resolve(__dirname, "src/core/index.ts"),
      "@nicia-ai/typegraph/graph-extension": resolve(
        __dirname,
        "src/graph-extension/index.ts",
      ),
      "@nicia-ai/typegraph/provenance": resolve(
        __dirname,
        "src/provenance/index.ts",
      ),
      "@nicia-ai/typegraph/store": resolve(__dirname, "src/store-entry.ts"),
      "@nicia-ai/typegraph/query": resolve(__dirname, "src/query-entry.ts"),
      "@nicia-ai/typegraph/errors": resolve(__dirname, "src/errors-entry.ts"),
      "@nicia-ai/typegraph/identity": resolve(
        __dirname,
        "src/identity-entry.ts",
      ),
      "@nicia-ai/typegraph/maintenance": resolve(
        __dirname,
        "src/maintenance.ts",
      ),
      "@nicia-ai/typegraph/adapters/drizzle/indexes": resolve(
        __dirname,
        "src/backend/drizzle/indexes.ts",
      ),
      "@nicia-ai/typegraph/adapters/drizzle/engine": resolve(
        __dirname,
        "src/backend/drizzle/engine/index.ts",
      ),
      "@nicia-ai/typegraph": resolve(__dirname, "src/index.ts"),
    },
  },
  test: {
    globals: false,
    // The write gateway's shadow differential: a possible effect the
    // hand-placed effect boundary records must also advance the gateway's
    // per-root counter.
    setupFiles: ["tests/gateway-ratchet.setup.ts"],
    // `--shard` splits by recorded duration, not by vitest's path hash.
    sequence: { sequencer: DurationBalancedSequencer },
    coverage: {
      provider: "v8",
      reporter: ["text", "html", "json-summary"],
      include: ["src/**/*.ts"],
      exclude: ["src/**/*.d.ts", "src/backend/drizzle/ddl.ts"],
      thresholds: {
        branches: 64,
        functions: 74,
        lines: 75,
      },
    },
    projects: [
      {
        extends: true,
        test: {
          name: "main",
          // Keep the coverage lane's 15s allowance on this project. A CLI
          // override also shortens the PGlite and graph-merge budgets below.
          // Every project default stretches with the deep property lane's
          // run multiplier (tests/property/run-budget.ts); it is 1 elsewhere.
          testTimeout: propertyTestTimeout(15_000),
          include: ["tests/**/*.test.ts"],
          // Graph-merge runs under its own (serialized) project below.
          exclude: [
            ...SHARED_EXCLUDE,
            ...GRAPH_MERGE_GLOBS,
            ...PGLITE_GLOBS,
            ...GUARDS_GLOBS,
            ...GUARDS_PGLITE_GLOBS,
            ...UNIT_PROPERTY_EXCLUDE,
          ],
        },
      },
      {
        extends: true,
        test: {
          name: "guards",
          include: [...GUARDS_GLOBS],
          exclude: [...SHARED_EXCLUDE, ...BAG_BUDGET_EXCLUDE],
          testTimeout: propertyTestTimeout(120_000),
        },
      },
      {
        extends: true,
        test: {
          name: "guards-pglite",
          include: [...GUARDS_PGLITE_GLOBS],
          exclude: SHARED_EXCLUDE,
          fileParallelism: process.env.TYPEGRAPH_HEAVY_FILE_PARALLELISM === "1",
          testTimeout: propertyTestTimeout(60_000),
          hookTimeout: 60_000,
        },
      },
      {
        extends: true,
        test: {
          name: "pglite",
          include: PGLITE_GLOBS,
          exclude: [...SHARED_EXCLUDE, ...GUARDS_PGLITE_GLOBS],
          // These suites provision in-process Postgres instances and exercise
          // persistence plus bulk-write paths. Keep their normal startup and
          // teardown latency from competing with file-parallel unit tests or
          // the default five-second budget. The PostgreSQL lane opts back in:
          // it provisions an explicit server connection budget for parallel
          // files (scripts/test-postgres.sh), and the 60s budgets below
          // already absorb concurrent PGlite startup latency.
          fileParallelism: process.env.TYPEGRAPH_HEAVY_FILE_PARALLELISM === "1",
          testTimeout: propertyTestTimeout(60_000),
          hookTimeout: 60_000,
        },
      },
      {
        extends: true,
        test: {
          name: "graph-merge",
          include: GRAPH_MERGE_GLOBS,
          exclude: [...SHARED_EXCLUDE, ...GUARDS_GLOBS],
          // PGlite boots an in-process Postgres per fixture. Serialize files and
          // use generous budgets so normal PGlite startup/cleanup latency does
          // not masquerade as a correctness failure. Scoped to this project so
          // the rest of the package keeps default parallelism + fast timeouts.
          // The PostgreSQL lane opts back in (see the pglite project note).
          fileParallelism: process.env.TYPEGRAPH_HEAVY_FILE_PARALLELISM === "1",
          testTimeout: propertyTestTimeout(60_000),
          hookTimeout: 60_000,
        },
      },
    ],
  },
});
