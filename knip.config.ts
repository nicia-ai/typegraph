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
        // is loaded by @cloudflare/vitest-plugin, not imported.
        "tests/do-sqlite/worker.ts",
        // Run in a child process by lazy-backend-heap.test.ts, so its heap
        // is measured apart from the test runner's; never imported.
        "tests/fixtures/lazy-backend-heap-probe.ts",
        // The previous-release oracle loads this entry in an isolated process.
        "tests/oracles/workload/previous-child.ts",
      ],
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
      entry: [
        "src/**/*.{astro,ts,tsx}",
        // Run by path, by hand, to draw a post's cover; never imported.
        "src/content/docs/blog/**/generate-images.mjs",
      ],
      project: ["src/**/*.{astro,ts,tsx}"],
    },
    "packages/benchmarks": {
      // Run by path, by hand or as child processes of run.mjs; never imported.
      entry: ["scripts/cost-baseline/*.mjs"],
      // Neo4j head-to-head harness is a standalone package installed with
      // pnpm --ignore-workspace. Its src files are entrypoints invoked
      // from its own package.json scripts; the monorepo never imports
      // them.
      ignore: ["neo4j-compare/**"],
      // sqlite-vec is loaded dynamically via createRequire so the optional
      // peer dep stays optional; knip's static scan doesn't see it.
      ignoreDependencies: ["sqlite-vec"],
    },
    "packages/blood-csr": {
      entry: ["src/index.ts", "tests/do-sqlite/worker.ts"],
      project: ["src/**/*.ts", "tests/**/*.ts"],
      ignoreDependencies: ["cloudflare"],
      ignoreBinaries: ["blood"],
    },
  },
};

export default config;
