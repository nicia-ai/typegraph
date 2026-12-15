import type { TestProject } from "vitest/node";

declare module "vitest" {
  export interface ProvidedContext {
    /**
     * Whether this run instruments source for coverage. Coverage rewrites
     * every module with counters, so a test that measures allocations or
     * timings cannot hold a bound taken on uninstrumented code.
     */
    coverageEnabled: boolean;
  }
}

/** Provides the run's coverage setting to every test file. */
export default function provideCoverageFlag(project: TestProject): void {
  project.provide("coverageEnabled", project.globalConfig.coverage.enabled);
}
