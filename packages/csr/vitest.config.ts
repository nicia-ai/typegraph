import { resolve } from "node:path";

import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      "@nicia-ai/typegraph/adapters/drizzle/postgres/pglite": resolve(
        import.meta.dirname,
        "../typegraph/src/backend/postgres/pglite.ts",
      ),
      "@nicia-ai/typegraph/postgres/pglite": resolve(
        import.meta.dirname,
        "../typegraph/src/backend/postgres/pglite-store.ts",
      ),
      "@nicia-ai/typegraph/sqlite/local": resolve(
        import.meta.dirname,
        "../typegraph/src/backend/sqlite/local-store.ts",
      ),
      "@nicia-ai/typegraph/adapters/drizzle/sqlite/local": resolve(
        import.meta.dirname,
        "../typegraph/src/backend/sqlite/local.ts",
      ),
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
    include: ["tests/**/*.test.ts"],
    exclude: ["tests/do-sqlite/**"],
  },
});
