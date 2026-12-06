import type { KnipConfig } from "knip";

const config: KnipConfig = {
  workspaces: {
    "packages/typegraph": {
      entry: [
        "src/**/index.ts",
        // Public subpath entries whose source directory's index.ts is an
        // internal barrel (./store, ./query, ./errors, ./identity).
        "src/*-entry.ts",
        "examples/*.ts",
        "test-d/**/*.test-d.ts",
        "type-smoke/**/*.ts",
        // workerd entry for the do-sqlite test lane: its default export
        // is loaded by @cloudflare/vitest-pool-workers, not imported.
        "tests/do-sqlite/worker.ts",
        // Run in a child process by lazy-backend-heap.test.ts, so its heap
        // is measured apart from the test runner's; never imported.
        "tests/fixtures/lazy-backend-heap-probe.ts",
        // Run in a child process by opener-extent-call-count.test.ts, so V8
        // precise coverage runs apart from the test runner; never imported.
        "tests/fixtures/h1-claim-call-count-probe.ts",
        // Run in a child process by kernel-heap.test.ts, so its heap is
        // measured apart from the test runner's; never imported.
        "tests/kernel/kernel-heap-child.ts",
        // Opt-in KT-4 model walk and its spawned corpus builder.
        "tests/kernel/kt4-exhaustive.ts",
        "tests/kernel/kt4-corpus.ts",
        "scripts/perf-counts/check.ts",
        "scripts/perf-counts/measure.mts",
        "scripts/perf-counts/instructions-workload.mjs",
      ],
      // `cloudflare:test` / `cloudflare:workers` are workerd virtual
      // modules provided by the pool at runtime, not npm packages.
      ignoreDependencies: ["cloudflare"],
      project: [
        "src/**/*.ts",
        "tests/**/*.ts",
        "examples/**/*.ts",
        "test-d/**/*.ts",
        "type-smoke/**/*.ts",
        // The declaration pipeline the package build (`pnpm build`) runs,
        // which owns the rollup-plugin-dts dependency.
        "scripts/declaration-*.ts",
      ],
      ignore: [
        "**/test-utils.ts",
        // Public API utilities for advanced users (schema introspection, vector operations)
        "src/backend/drizzle/columns/vector.ts",
        "src/core/embedding.ts",
        "src/core/external-ref.ts",
        "src/core/searchable.ts",
      ],
    },
    "apps/docs": {
      entry: ["src/**/*.{astro,ts,tsx}"],
      project: ["src/**/*.{astro,ts,tsx}"],
    },
    "packages/benchmarks": {
      // Neo4j head-to-head harness is a standalone package installed with
      // pnpm --ignore-workspace. Its src files are entrypoints invoked
      // from its own package.json scripts; the monorepo never imports
      // them.
      ignore: ["neo4j-compare/**"],
      // sqlite-vec is loaded dynamically via createRequire so the optional
      // peer dep stays optional; knip's static scan doesn't see it.
      ignoreDependencies: ["sqlite-vec"],
    },
  },
};

export default config;
