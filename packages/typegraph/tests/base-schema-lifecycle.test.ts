import { describe, expect, it, vi } from "vitest";

import {
  assertBaseSchemaVersionCurrent,
  assertBaseSchemaVersionNotNewer,
  BASE_SCHEMA_RELEASES,
  createBaseSchemaLifecycle,
} from "../src/backend/drizzle/base-schema";
import {
  BaseSchemaMigrationError,
  CompilerInvariantError,
} from "../src/errors-entry";
import {
  encodeBaseSchemaVersion,
  formatBaseSchemaVersion,
  isNextBaseSchemaVersion,
  parseBaseSchemaVersion,
} from "../src/utils/base-schema-version";

function migrationReason(error: unknown): string | undefined {
  return error instanceof BaseSchemaMigrationError ?
      error.details.reason
    : undefined;
}

function resolvedVoid(): Promise<void> {
  return Promise.resolve();
}

function coveredStep(version: number) {
  return {
    version,
    adopt: resolvedVoid,
    bootstrap: { phase: "covered-by-generated-ddl" as const },
  };
}

describe("base schema lifecycle state machine", () => {
  it.each([[[]], [[0]], [[1.5]], [[2]], [[1, 3]], [[1, 2, 2]]])(
    "refuses the release ledger %j",
    (releases) => {
      expect(() =>
        createBaseSchemaLifecycle({
          releases,
          readVersion: () => Promise.resolve(0),
          ensureVersionTable: resolvedVoid,
          writeVersion: (version) => Promise.resolve(version),
          steps: releases.map((version) => coveredStep(version)),
        }),
      ).toThrow(CompilerInvariantError);
    },
  );

  it("requires one contiguous adoption step per version", () => {
    expect(() =>
      createBaseSchemaLifecycle({
        releases: [1, 2, 3],
        readVersion: () => Promise.resolve(0),
        ensureVersionTable: resolvedVoid,
        writeVersion: (version) => Promise.resolve(version),
        steps: [coveredStep(1), coveredStep(3)],
      }),
    ).toThrow(CompilerInvariantError);
  });

  it("refuses a registry that skips a released version between two majors", () => {
    // 1 to 10, then 11000: each is a legal next version, but a database at 10
    // would be stamped 11.0 without the 10.1 step ever running.
    const before = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
    expect(() =>
      createBaseSchemaLifecycle({
        releases: [...before, 10_001, 11_000],
        readVersion: () => Promise.resolve(10),
        ensureVersionTable: resolvedVoid,
        writeVersion: (version) => Promise.resolve(version),
        steps: [...before, 11_000].map((version) => coveredStep(version)),
      }),
    ).toThrow(CompilerInvariantError);
  });

  it("requires the adoption registry to reach the current version", () => {
    expect(() =>
      createBaseSchemaLifecycle({
        releases: [1, 2],
        readVersion: () => Promise.resolve(0),
        ensureVersionTable: resolvedVoid,
        writeVersion: (version) => Promise.resolve(version),
        steps: [coveredStep(1)],
      }),
    ).toThrow(CompilerInvariantError);
  });

  it("refuses the real bundled release ledger's step registry if it stopped one release short", () => {
    // Tied to the real ledger (`BASE_SCHEMA_RELEASES`)
    // rather than a literal, so this keeps proving the same thing — a
    // registry missing its last step is refused — as the ledger grows past
    // today's version 3 ("lineage-since-index"). A bundled dialect factory
    // that forgot to register its newest adoption step would fail to
    // construct ANY backend with exactly this error.
    expect(() =>
      createBaseSchemaLifecycle({
        readVersion: () => Promise.resolve(0),
        ensureVersionTable: resolvedVoid,
        writeVersion: (version) => Promise.resolve(version),
        steps: BASE_SCHEMA_RELEASES.slice(0, -1).map((release) =>
          coveredStep(release.version),
        ),
      }),
    ).toThrow(CompilerInvariantError);
  });

  it.each([
    [undefined, "missing"],
    [1, "stale"],
    [4, "newer"],
  ] as const)("assertCurrent classifies %s as %s", async (version, reason) => {
    const lifecycle = createBaseSchemaLifecycle({
      releases: [1, 2, 3],
      readVersion: () => Promise.resolve(version),
      ensureVersionTable: resolvedVoid,
      writeVersion: (writtenVersion) => Promise.resolve(writtenVersion),
      steps: [1, 2, 3].map((stepVersion) => coveredStep(stepVersion)),
    });

    await expect(lifecycle.assertCurrent()).rejects.toSatisfy(
      (error: unknown) => migrationReason(error) === reason,
    );
  });

  it("runs every missing step in order and publishes each completed version", async () => {
    let installedVersion = 0;
    const adopted: number[] = [];
    const published: number[] = [];
    const lifecycle = createBaseSchemaLifecycle({
      releases: [1, 2, 3],
      readVersion: () => Promise.resolve(installedVersion),
      ensureVersionTable: resolvedVoid,
      writeVersion: (version) => {
        published.push(version);
        installedVersion = version;
        return Promise.resolve(installedVersion);
      },
      steps: [1, 2, 3].map((version) => ({
        version,
        adopt: () => {
          adopted.push(version);
          return Promise.resolve();
        },
        bootstrap: { phase: "covered-by-generated-ddl" },
      })),
    });

    await lifecycle.adopt();

    expect(adopted).toEqual([1, 2, 3]);
    expect(published).toEqual([1, 2, 3]);
  });

  it("accepts a concurrent adopter that reaches this release and skips superseded work", async () => {
    const adopted: number[] = [];
    const lifecycle = createBaseSchemaLifecycle({
      releases: [1, 2, 3],
      readVersion: () => Promise.resolve(0),
      ensureVersionTable: resolvedVoid,
      writeVersion: () => Promise.resolve(3),
      steps: [1, 2, 3].map((version) => ({
        version,
        adopt: () => {
          adopted.push(version);
          return Promise.resolve();
        },
        bootstrap: { phase: "covered-by-generated-ddl" },
      })),
    });

    await lifecycle.adopt();

    expect(adopted).toEqual([1]);
  });

  it("refuses a concurrent adopter from a newer release without a diagnostic reread", async () => {
    const readVersion = vi.fn(() => Promise.resolve(0));
    const lifecycle = createBaseSchemaLifecycle({
      releases: [1, 2, 3],
      readVersion,
      ensureVersionTable: resolvedVoid,
      writeVersion: () => Promise.resolve(4),
      steps: [1, 2, 3].map((version) => coveredStep(version)),
    });

    await expect(lifecycle.adopt()).rejects.toSatisfy(
      (error: unknown) => migrationReason(error) === "newer",
    );
    expect(readVersion).toHaveBeenCalledTimes(1);
  });

  it.each([
    [undefined, "missing"],
    [0, "stale"],
  ] as const)(
    "refuses a step publication that observes %s as %s",
    async (observedVersion, reason) => {
      const lifecycle = createBaseSchemaLifecycle({
        releases: [1],
        readVersion: () => Promise.resolve(0),
        ensureVersionTable: resolvedVoid,
        writeVersion: () => Promise.resolve(observedVersion),
        steps: [coveredStep(1)],
      });

      await expect(lifecycle.adopt()).rejects.toSatisfy(
        (error: unknown) => migrationReason(error) === reason,
      );
    },
  );

  it("uses bootstrap-specific adoption while preserving the final-version gate", async () => {
    const beforeBootstrapAdopt = vi.fn(resolvedVoid);
    const regularAdopt = vi.fn(resolvedVoid);
    const afterBootstrapAdopt = vi.fn(resolvedVoid);
    const lifecycle = createBaseSchemaLifecycle({
      releases: [1, 2],
      readVersion: () => Promise.resolve(0),
      ensureVersionTable: resolvedVoid,
      writeVersion: (version) => Promise.resolve(version),
      steps: [
        {
          version: 1,
          adopt: regularAdopt,
          bootstrap: { phase: "before", adopt: beforeBootstrapAdopt },
        },
        {
          version: 2,
          adopt: regularAdopt,
          bootstrap: { phase: "after", adopt: afterBootstrapAdopt },
        },
      ],
    });

    await lifecycle.adoptBeforeBootstrap(0);
    await lifecycle.adoptAfterBootstrap(0);

    expect(regularAdopt).not.toHaveBeenCalled();
    expect(beforeBootstrapAdopt).toHaveBeenCalledTimes(1);
    expect(afterBootstrapAdopt).toHaveBeenCalledTimes(1);
  });
});

describe("base schema version numbers", () => {
  it.each([
    [{ major: 1, minor: 0 }, 1, "1.0"],
    [{ major: 10, minor: 0 }, 10, "10.0"],
    [{ major: 10, minor: 1 }, 10_001, "10.1"],
    [{ major: 11, minor: 0 }, 11_000, "11.0"],
    [{ major: 11, minor: 12 }, 11_012, "11.12"],
  ])("stores %o as %i", (parts, stored, text) => {
    expect(encodeBaseSchemaVersion(parts)).toBe(stored);
    expect(parseBaseSchemaVersion(stored)).toEqual(parts);
    expect(formatBaseSchemaVersion(stored)).toBe(text);
  });

  it.each([
    [1, 2, true],
    [10, 10_001, true],
    [10, 11_000, true],
    [10_001, 10_002, true],
    [10_001, 11_000, true],
    [10, 11, false],
    [10, 10_002, false],
    [10_001, 12_000, false],
    [10_001, 11_001, false],
    [10_999, 11_000, true],
    [10_001, 10_001, false],
  ])("after %i, %i is the next version: %s", (version, next, expected) => {
    expect(isNextBaseSchemaVersion(version, next)).toBe(expected);
  });
});

function verdict(
  assertion: typeof assertBaseSchemaVersionCurrent,
  installed: number | undefined,
  own: number,
): string | undefined {
  try {
    assertion(installed, own);
    return "accepted";
  } catch (error) {
    return migrationReason(error);
  }
}

function lifecycleAt(
  currentVersion: number,
  installed: number,
  write: (version: number) => number = (version) => version,
) {
  const adopted: number[] = [];
  const published: number[] = [];
  const releases = [
    1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 10_001, 10_002, 11_000,
  ].filter((version) => version <= currentVersion);
  const lifecycle = createBaseSchemaLifecycle({
    releases,
    readVersion: () => Promise.resolve(installed),
    ensureVersionTable: resolvedVoid,
    writeVersion: (version) => {
      published.push(version);
      return Promise.resolve(write(version));
    },
    steps: releases.map((version) => ({
      ...coveredStep(version),
      adopt: () => {
        adopted.push(version);
        return Promise.resolve();
      },
    })),
  });
  return { lifecycle, adopted, published };
}

describe("compatible base schema versions", () => {
  it.each([
    [undefined, 10, "missing"],
    [9, 10, "stale"],
    [10, 10, "accepted"],
    [10_001, 10, "accepted"],
    [10_999, 10, "accepted"],
    [11_000, 10, "newer"],
    [10, 10_001, "stale"],
    [10_001, 10_001, "accepted"],
    [10_002, 10_001, "accepted"],
    [11_000, 10_001, "newer"],
    [11_002, 10_001, "newer"],
    [10_001, 11_000, "stale"],
    [11_001, 11_000, "accepted"],
  ] as const)(
    "a database at %s opened by version %s is %s",
    (installed, own, expected) => {
      expect(verdict(assertBaseSchemaVersionCurrent, installed, own)).toBe(
        expected,
      );
      expect(verdict(assertBaseSchemaVersionNotNewer, installed, own)).toBe(
        expected === "newer" ? "newer" : "accepted",
      );
    },
  );

  it("adopts every minor and major version between the two", async () => {
    const { lifecycle, adopted, published } = lifecycleAt(11_000, 10);
    await lifecycle.adopt();
    expect(adopted).toEqual([10_001, 10_002, 11_000]);
    expect(published).toEqual([10_001, 10_002, 11_000]);
  });

  it("neither adopts nor publishes on a later minor version", async () => {
    const { lifecycle, adopted, published } = lifecycleAt(10_001, 10_002);
    await lifecycle.adopt();
    const observed = await lifecycle.prepareBootstrap();
    await lifecycle.adoptBeforeBootstrap(observed);
    await lifecycle.adoptAfterBootstrap(observed);
    await lifecycle.assertCurrent();
    expect(observed).toBe(10_002);
    expect(adopted).toEqual([]);
    expect(published).toEqual([]);
  });

  it("accepts a concurrent adopter of a later minor version", async () => {
    const { lifecycle, adopted } = lifecycleAt(10_001, 9, () => 10_002);
    await lifecycle.adopt();
    expect(adopted).toEqual([10]);
  });

  it("refuses a concurrent adopter of a later major version", async () => {
    const { lifecycle } = lifecycleAt(10_001, 10, () => 11_000);
    await expect(lifecycle.adopt()).rejects.toSatisfy(
      (error: unknown) => migrationReason(error) === "newer",
    );
  });

  it("names both versions as major.minor", () => {
    expect(() => {
      assertBaseSchemaVersionCurrent(11_000, 10_001);
    }).toThrow(/11\.0.*10\.1/su);
  });
});
