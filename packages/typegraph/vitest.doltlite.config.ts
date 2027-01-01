import { defineConfig } from "vitest/config";

import baseConfig from "./vitest.config";
import { gateObservationPlugin } from "./vitest.gate-observation";

export default defineConfig({
  plugins: [gateObservationPlugin()],
  resolve: baseConfig.resolve,
  test: {
    include: ["tests/doltlite/**/*.test.ts"],
    setupFiles: ["./tests/helpers/gate-observation-reset.ts"],
    maxWorkers: 4,
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
