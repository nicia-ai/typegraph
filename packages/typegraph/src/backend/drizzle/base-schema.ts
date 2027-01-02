import { BaseSchemaMigrationError, CompilerInvariantError } from "../../errors";
import {
  isNextBaseSchemaVersion,
  parseBaseSchemaVersion,
} from "../../utils/base-schema-version";

/**
 * Immutable release ledger for TypeGraph-owned physical storage.
 *
 * A new base-table shape replaces neither an older entry nor its digests: add
 * the next version here and add the corresponding adoption step to every
 * bundled backend. The ordered-shape ratchet tests compare the latest entry
 * with generated base DDL, while the lifecycle refuses a backend whose step
 * registry does not reach the same version.
 *
 * `version` is the stored integer (`utils/base-schema-version.ts`). After 10
 * (10.0) comes 10001 (10.1) for a new table or index, which the previous
 * release keeps working with, or 11000 (11.0) for anything else. A new column
 * is not an addition: TypeGraph reads whole rows with `SELECT *`, and
 * PostgreSQL refuses to run such a prepared statement again on a connection
 * that outlives the change ("cached plan must not change result type").
 * `tests/base-schema-previous-release.test.ts` runs the previous release on a
 * migrated database, and `tests/backends/postgres/base-schema-rolling-deploy.test.ts`
 * keeps a connection open across an addition.
 */
export const BASE_SCHEMA_RELEASES = [
  {
    version: 1,
    id: "versioned-base-storage",
    orderedShapeDigests: {
      postgres:
        "b8f25c291cc75a36102ba7160c25923926f263f61ed1d3d05619708936d0246f",
      sqlite:
        "68363b5bf1c91c5f3e7528ebd255b542a1cd26677a01c7b2271e100e08a1e354",
    },
  },
  {
    version: 2,
    id: "fence-rows",
    orderedShapeDigests: {
      postgres:
        "6ceed53669691b9eb8974d0ef371dd86cab3cb33d187a328b3dd3d905776b024",
      sqlite:
        "1b7ef8370ac366e48d1517a5eb98a3d4d6a1c71c2d8e74e77bd78367af0cc042",
    },
  },
  {
    version: 3,
    id: "lineage-since-index",
    orderedShapeDigests: {
      postgres:
        "3566f85b41ee4139e580fb6964ef6258ba9fa1d3756dcc42b47a5235690d6375",
      sqlite:
        "4bd7e6a5caeb3b5e54933b26f6697e53fc7a9aa916c0606c77006fdc93080981",
    },
  },
  {
    version: 4,
    id: "revision-changes",
    orderedShapeDigests: {
      postgres:
        "2a4c801c10b2c10d87b78bc66a91f23e0140c524e8cdf2fb5ab6b04a91b2ce32",
      sqlite:
        "1af1dd3e48559a59034490abd728290ca46ec8b4c1912b9a4b24880a918cc739",
    },
  },
  {
    version: 5,
    // SQLite's shape is unchanged: its text indexes are already in byte order,
    // so its digest is the previous release's.
    id: "graph-id-byte-order-index",
    orderedShapeDigests: {
      postgres:
        "9d254c4c28fdf3e084910fe50dcdba17bd7a7e705046b07f0377de4ff5aa2264",
      sqlite:
        "1af1dd3e48559a59034490abd728290ca46ec8b4c1912b9a4b24880a918cc739",
    },
  },
  {
    version: 6,
    id: "recorded-adjacency-indexes",
    orderedShapeDigests: {
      postgres:
        "bd58d4009d8b443c35cd8296526dda69e7494cda6917b7f096ae6acd3faa45e6",
      sqlite:
        "a4bd95aa94fb0b522538739e1f3b8d2f61a577bc651b75e48889d4c64e8c7aa5",
    },
  },
  {
    version: 7,
    id: "recorded-anchor-log",
    orderedShapeDigests: {
      postgres:
        "eb61608f4b1141bb848264da45be69d895b2e0048b16b8cfc797e23c0f7ad81b",
      sqlite:
        "f35830b0c0c4de107858bbc5a09b701548e866d0cddd7c3ed535f3bb3c04e621",
    },
  },
  {
    version: 8,
    id: "durable-store-operation-outcomes",
    orderedShapeDigests: {
      postgres:
        "3f3ce0cc5077fc1b7c9e414494863e9d7fd036f0f15e63016cda3cf42f6bfd51",
      sqlite:
        "4af4a4e35c414a6022745c1178086b424bf9488bc73ca84b5f70c31bdf298b1c",
    },
  },
  {
    version: 9,
    id: "recorded-retention-and-identity-transition-log",
    orderedShapeDigests: {
      postgres:
        "5dadec3edb40abcd5baa306e4c7992bfba8f037d456afeb3bc53265ba5bbda02",
      sqlite:
        "41593e08cc5e3b8f15077f705ece8def6b24e8f344d4dad95b879227cb3c81da",
    },
  },
  {
    version: 10,
    id: "recorded-erasure-floor",
    orderedShapeDigests: {
      postgres:
        "c12bfce6ce7c001b4eda931629ee10e7ad65edfec13d53bc4f054dd8ae6c36a9",
      sqlite:
        "8eb0e020ba9192c017f5896271149e5f0d4679192a9eb173ba1f20aa7dc20e25",
    },
  },
] as const;

function currentBaseSchemaVersion(): number {
  const release = BASE_SCHEMA_RELEASES.at(-1);
  if (release === undefined) {
    throw new CompilerInvariantError(
      "The base schema release ledger must not be empty.",
    );
  }
  return release.version;
}

export const CURRENT_BASE_SCHEMA_VERSION = currentBaseSchemaVersion();

export type BaseSchemaLifecycle = Readonly<{
  adopt(): Promise<void>;
  /** Read and refuse a newer marker before bootstrap emits any DDL. */
  prepareBootstrap(): Promise<number | undefined>;
  /** Repair existing relations before bootstrap creates dependent indexes. */
  adoptBeforeBootstrap(startingVersion: number | undefined): Promise<void>;
  /** Complete adoption after the adapter's full current-schema DDL ran. */
  adoptAfterBootstrap(startingVersion: number | undefined): Promise<void>;
  assertCurrent(): Promise<void>;
}>;

type BaseSchemaBootstrapStrategy =
  | Readonly<{ phase: "covered-by-generated-ddl" }>
  | Readonly<{ phase: "before"; adopt(): Promise<void> }>
  | Readonly<{ phase: "after"; adopt(): Promise<void> }>;

type BaseSchemaStep = Readonly<{
  version: number;
  /** Steps may be retried or raced by concurrent adopters and must be idempotent. */
  adopt(): Promise<void>;
  bootstrap: BaseSchemaBootstrapStrategy;
}>;

type BaseSchemaLifecycleOptions = Readonly<{
  /**
   * The released versions in order; `steps` has exactly one for each. Override
   * only for isolated state-machine tests. Bundled backends omit it.
   */
  releases?: readonly number[];
  readVersion(): Promise<number | undefined>;
  ensureVersionTable(): Promise<void>;
  /** Monotonically stamp `version` and return the version observed afterward. */
  writeVersion(version: number): Promise<number | undefined>;
  steps: readonly BaseSchemaStep[];
}>;

/**
 * THE decision whether a release whose own version is `currentVersion` can use
 * a database at `installedVersion`. An installed version of the same major and
 * a later minor only adds to what this release knows, and counts as current.
 */
function classifyVersion(
  installedVersion: number | undefined,
  currentVersion: number,
): "current" | "missing" | "newer" | "stale" {
  if (installedVersion === undefined) return "missing";
  if (installedVersion < currentVersion) return "stale";
  const installed = parseBaseSchemaVersion(installedVersion);
  const current = parseBaseSchemaVersion(currentVersion);
  return installed.major === current.major ? "current" : "newer";
}

function migrationError(
  installedVersion: number | undefined,
  requiredVersion: number,
  reason: "missing" | "newer" | "stale",
): BaseSchemaMigrationError {
  return new BaseSchemaMigrationError({
    installedVersion,
    requiredVersion,
    reason,
  });
}

/**
 * Refuses with `BaseSchemaMigrationError` unless `installedVersion` is this
 * release's base schema or a later minor version of it. The one verdict both
 * the root backend's `assertBaseSchemaCurrent` and a schema-write adoption
 * (which reads the marker on the caller's own transaction) apply.
 */
export function assertBaseSchemaVersionCurrent(
  installedVersion: number | undefined,
  currentVersion: number = CURRENT_BASE_SCHEMA_VERSION,
): void {
  const state = classifyVersion(installedVersion, currentVersion);
  if (state === "current") return;
  throw migrationError(installedVersion, currentVersion, state);
}

/**
 * One owner for deployment-wide physical schema adoption.
 *
 * The ordered registry is deliberately separate from per-graph schema
 * versions: a base relation added by a library release must be adopted once
 * per database, regardless of how many graph documents it stores. Every
 * not-yet-adopted step runs, in order, publishing the marker after each step
 * (see `runSteps`) — a step that throws aborts before that step's write, so a
 * failed upgrade is retried from the last durably stamped version rather
 * than published as current.
 */
export function createBaseSchemaLifecycle(
  options: BaseSchemaLifecycleOptions,
): BaseSchemaLifecycle {
  const releases =
    options.releases ?? BASE_SCHEMA_RELEASES.map((release) => release.version);
  for (const [index, version] of releases.entries()) {
    const previous = releases[index - 1];
    const follows =
      previous === undefined ?
        version === 1
      : isNextBaseSchemaVersion(previous, version);
    if (!follows) {
      throw new CompilerInvariantError(
        "Base schema releases must start at version 1, each the next minor or major version.",
        { previousVersion: previous, actualVersion: version },
      );
    }
  }
  const currentVersion = releases.at(-1);
  if (currentVersion === undefined) {
    throw new CompilerInvariantError("The base schema has no release.");
  }
  const steps = options.steps.toSorted(
    (left, right) => left.version - right.version,
  );
  const registered = steps.map((step) => step.version);
  if (
    registered.length !== releases.length ||
    registered.some((version, index) => version !== releases[index])
  ) {
    throw new CompilerInvariantError(
      "The base schema adoption registry must have one step for every released version.",
      { releases, registered },
    );
  }

  async function assertCurrent(): Promise<void> {
    assertBaseSchemaVersionCurrent(await options.readVersion(), currentVersion);
  }

  async function writeVersion(version: number): Promise<number> {
    const observedVersion = await options.writeVersion(version);
    if (observedVersion === undefined) {
      throw migrationError(observedVersion, currentVersion, "missing");
    }
    if (observedVersion < version) {
      throw migrationError(observedVersion, currentVersion, "stale");
    }
    return observedVersion;
  }

  /**
   * Runs every not-yet-adopted step's `adoptStep` in order, publishing the
   * marker after each one. A step whose `adoptStep` throws aborts before its
   * marker write, so a retry re-adopts from the last durably published
   * version, including the step that threw. Publishing after every step
   * (rather than once at the end) lets a concurrent adopter's observed
   * version short-circuit the remaining steps: once `writeVersion` reports a
   * version another process already published, every later step in this
   * call is superseded and skipped — a process on an older release must
   * never keep applying steps against a database a newer release already
   * brought current.
   */
  async function runSteps(
    startingVersion: number,
    adoptStep: (step: BaseSchemaStep) => Promise<void>,
  ): Promise<void> {
    let observedVersion = startingVersion;
    for (const step of steps) {
      if (step.version <= observedVersion) continue;
      await adoptStep(step);
      observedVersion = await writeVersion(step.version);
    }
    assertBaseSchemaVersionCurrent(observedVersion, currentVersion);
  }

  async function adopt(): Promise<void> {
    const installedVersion = await options.readVersion();
    const state = classifyVersion(installedVersion, currentVersion);
    if (state === "current") return;
    if (state === "newer") {
      throw migrationError(installedVersion, currentVersion, state);
    }

    if (installedVersion === undefined) await options.ensureVersionTable();
    await runSteps(installedVersion ?? 0, async (step) => step.adopt());
  }

  async function prepareBootstrap(): Promise<number | undefined> {
    const installedVersion = await options.readVersion();
    const state = classifyVersion(installedVersion, currentVersion);
    if (state === "newer") {
      throw migrationError(installedVersion, currentVersion, state);
    }
    return installedVersion;
  }

  async function adoptAfterBootstrap(
    startingVersion: number | undefined,
  ): Promise<void> {
    // Generated DDL owns explicitly covered steps. Before/after strategies own
    // only upgrades that CREATE TABLE cannot apply to a pre-existing relation.
    const state = classifyVersion(startingVersion, currentVersion);
    if (state === "current") return;
    if (state === "newer") {
      throw migrationError(startingVersion, currentVersion, state);
    }
    await runSteps(startingVersion ?? 0, async (step) => {
      if (step.bootstrap.phase === "after") await step.bootstrap.adopt();
    });
  }

  async function adoptBeforeBootstrap(
    startingVersion: number | undefined = 0,
  ): Promise<void> {
    const state = classifyVersion(startingVersion, currentVersion);
    if (state === "newer") {
      throw migrationError(startingVersion, currentVersion, state);
    }
    for (const step of steps) {
      if (step.version <= startingVersion) continue;
      if (step.bootstrap.phase === "before") await step.bootstrap.adopt();
    }
  }

  return {
    adopt,
    prepareBootstrap,
    adoptBeforeBootstrap,
    adoptAfterBootstrap,
    assertCurrent,
  };
}

/** Refuse future storage before a synchronous factory performs additive adoption. */
export function assertBaseSchemaVersionNotNewer(
  installedVersion: number | undefined,
  currentVersion = CURRENT_BASE_SCHEMA_VERSION,
): void {
  if (classifyVersion(installedVersion, currentVersion) === "newer")
    throw migrationError(installedVersion, currentVersion, "newer");
}
