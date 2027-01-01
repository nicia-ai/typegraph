import { resolve } from "node:path";

import {
  cloudflarePool,
  cloudflareTest,
} from "@cloudflare/vitest-pool-workers";
import { defineConfig } from "vitest/config";

const workersOptions = {
  main: "./tests/do-sqlite/worker.ts",
  wrangler: { configPath: "./tests/do-sqlite/wrangler.jsonc" },
};

export default defineConfig({
  plugins: [cloudflareTest(workersOptions)],
  resolve: {
    alias: {
      "@nicia-ai/typegraph/adapters/drizzle/sqlite": resolve(
        import.meta.dirname,
        "../typegraph/src/backend/sqlite/index.ts",
      ),
      "@nicia-ai/typegraph/store": resolve(
        import.meta.dirname,
        "../typegraph/src/store-entry.ts",
      ),
      "@nicia-ai/typegraph/errors": resolve(
        import.meta.dirname,
        "../typegraph/src/errors-entry.ts",
      ),
      "@nicia-ai/typegraph/query": resolve(
        import.meta.dirname,
        "../typegraph/src/query-entry.ts",
      ),
      "@nicia-ai/typegraph": resolve(
        import.meta.dirname,
        "../typegraph/src/index.ts",
      ),
    },
  },
  test: {
    include: ["tests/do-sqlite/**/*.test.ts"],
    pool: cloudflarePool(workersOptions),
  },
});
