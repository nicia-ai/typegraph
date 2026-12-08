import { readdirSync, readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { PGLITE_TEST_FILES } from "../vitest.pglite-project";

const PGLITE_BOOT_MARKERS = [
  /\bPGlite\.create\(/u,
  /\bcreateLocalPgliteBackend\(/u,
  /\bsetupSharedPgliteEngine\(/u,
  /\bcreateLoggedPostgresBackend\(/u,
  /\bcreateRecordedPostgresStore\(/u,
  /\bcreateTransactionFaultInjector\(/u,
  /\bcreateNeonHttpBatchEngineHarness\(/u,
  /\bregisterWriteShapeGoldenFile\("pglite"\)/u,
  /\bregisterEdgeCreatePathGoldenFile\("pglite",/u,
  /\bopenWriteShapeEngine\(/u,
] as const;

/** Directories, relative to `tests/`, whose own files the inventory covers. */
const INVENTORIED_DIRECTORIES = ["", "formal"] as const;

function discoverPgliteSuites(): readonly string[] {
  return INVENTORIED_DIRECTORIES.flatMap((directory) => {
    const root = new URL(
      directory === "" ? "." : `${directory}/`,
      import.meta.url,
    );
    return readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith(".test.ts"))
      .filter((entry) => {
        const source = readFileSync(new URL(entry.name, root), "utf8");
        return PGLITE_BOOT_MARKERS.some((marker) => marker.test(source));
      })
      .map(
        (entry) =>
          `tests/${directory === "" ? "" : `${directory}/`}${entry.name}`,
      );
  }).toSorted((left, right) => left.localeCompare(right));
}

describe("PGlite project inventory", () => {
  it("keeps every suite that boots PGlite off the pure-unit budget", () => {
    expect(discoverPgliteSuites()).toEqual([...PGLITE_TEST_FILES]);
  });
});
