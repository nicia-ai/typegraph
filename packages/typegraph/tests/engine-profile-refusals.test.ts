/**
 * `createSqlBackend`'s refusals and derived-capability coherence
 * (`src/backend/drizzle/engine/create-sql-backend.ts`): the checks that make
 * marking a profile-built backend sound for a profile this factory did not
 * write itself, and the proof that copying a bundled profile with one field
 * overridden is a coherent way to build a variant — because `createSqlBackend`
 * is the single place capabilities, the write-fence plan, and the
 * first-party mark are all derived. Nothing downstream holds a second copy
 * that an override could leave stale, and first-party standing is bound to
 * the exact object each bundled builder returns — a copy or spread is a new
 * object and never carries it forward.
 *
 * Every profile here starts from a real `buildSqliteEngineProfile` or
 * `buildPostgresEngineProfile` result — built against a real database
 * connection exactly like the corresponding bundled factory builds one —
 * with a single field replaced by a plain object literal. Per the
 * construction ratchet (AGENTS.md), nothing here spreads a backend or a call
 * whose name ends in "Backend"; a profile is not a backend, so spreading a
 * profile-builder result is the sanctioned way to build a variant.
 */
import { PGlite } from "@electric-sql/pglite";
import RealDatabase from "better-sqlite3";
import { drizzle as drizzleSqlite } from "drizzle-orm/better-sqlite3";
import { drizzle as drizzlePg } from "drizzle-orm/pglite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import {
  createStore,
  createStoreWithSchema,
  defineGraph,
  defineNode,
} from "../src";
import { isBundledRootAutocommitEligible } from "../src/backend/capabilities/autocommit-single-statement";
import { requireCatalog } from "../src/backend/capabilities/catalog";
import {
  isSchemaFencedInsertEligible,
  markSchemaFencedInsertEligibleUnderFence,
} from "../src/backend/capabilities/schema-fenced-insert";
import {
  isFirstPartyFactory,
  resolveWriteFencePlan,
  writeFenceDeclarationLine,
} from "../src/backend/capabilities/write-fence";
import {
  deriveBackend,
  projectBackendWithout,
} from "../src/backend/derive-backend";
import {
  createSqlBackend,
  deriveEngineProfile,
} from "../src/backend/drizzle/engine";
import { resolveEngineAssembly } from "../src/backend/drizzle/engine/assembly";
import { finalizeEngineCapabilities } from "../src/backend/drizzle/engine/capabilities";
import type { SqlEngineProfile } from "../src/backend/drizzle/engine/profile";
import type { AnyPgTransaction } from "../src/backend/drizzle/execution/postgres-execution";
import type { AnySqliteDatabase } from "../src/backend/drizzle/execution/sqlite-execution";
import type { InternalOperationBackend } from "../src/backend/drizzle/operation-backend-core";
import { buildPostgresEngineProfile } from "../src/backend/drizzle/postgres";
import { buildSqliteEngineProfile } from "../src/backend/drizzle/sqlite";
import type {
  EngineRecordedTimeMembers,
  EngineRevision,
  LineageMembers,
} from "../src/backend/types";
import { ConfigurationError } from "../src/errors";
import { sqliteVecStrategy } from "../src/query/dialect/vector/sqlite-vec-strategy";
import { buildVectorCapabilities } from "../src/query/dialect/vector-strategy";
import { sql } from "../src/query/sql-fragment";
import { assertRecordedCaptureTransactionIsolation } from "../src/store/recorded-capture/guards";
import { withBackendRead } from "../src/store/statements";
import { requireDefined } from "../src/utils/presence";
import { createTestBackend, enterTransactionOperation } from "./test-utils";

const Item = defineNode("Item", {
  schema: z.object({ label: z.string() }),
});

const captureGraph = defineGraph({
  id: "capture_statement_refusal",
  nodes: { Item: { type: Item } },
  edges: {},
});

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

function createRealSqliteProfile(): SqlEngineProfile<AnySqliteDatabase> {
  const sqlite = new RealDatabase(":memory:");
  cleanups.push(() => {
    sqlite.close();
  });
  return buildSqliteEngineProfile(drizzleSqlite(sqlite), {
    executionProfile: { isSync: true },
  });
}

async function createRealPostgresProfile(): Promise<
  SqlEngineProfile<AnyPgTransaction>
> {
  const client = await PGlite.create();
  cleanups.push(() => client.close());
  return buildPostgresEngineProfile(drizzlePg(client), { vector: false });
}

describe("createSqlBackend refusals", () => {
  it("refuses a profile whose resolved capabilities omit writeFence", () => {
    const base = createRealSqliteProfile();
    const profile = {
      ...base,
      declaredCapabilities: {
        ...base.declaredCapabilities,
        writeFence: undefined,
      },
    };

    let thrown: unknown;
    try {
      createSqlBackend(profile);
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(ConfigurationError);
    const configurationError = thrown as ConfigurationError;
    expect(configurationError.details["code"]).toBe(
      "ENGINE_PROFILE_REQUIRES_WRITE_FENCE_DECLARATION",
    );
    expect(configurationError.message).toContain(
      writeFenceDeclarationLine("sqlite"),
    );
  });

  it("refuses a hand-built profile whose assembly is a plain object, naming ENGINE_ASSEMBLY_UNRECOGNIZED", () => {
    const base = createRealSqliteProfile();
    const profile = {
      ...base,
      // A profile built by hand can copy every other field off a bundled
      // builder's result, but it cannot fabricate a real `EngineAssembly`:
      // the brand is opaque and the only constructor (`assembleEngine`) is
      // exported from no entrypoint. This plain object is exactly the shape
      // such a caller would end up with.
      assembly: {} as SqlEngineProfile<AnySqliteDatabase>["assembly"],
    };

    let thrown: unknown;
    try {
      createSqlBackend(profile);
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(ConfigurationError);
    const configurationError = thrown as ConfigurationError;
    expect(configurationError.details["code"]).toBe(
      "ENGINE_ASSEMBLY_UNRECOGNIZED",
    );
  });

  it("marks isBundledRootAutocommitEligible only when the profile declares singleStatementDurable", () => {
    const base = createRealSqliteProfile();
    const profile = {
      ...base,
      autocommit: { singleStatementDurable: false },
    };

    const backend = createSqlBackend(profile);

    expect(isBundledRootAutocommitEligible(backend)).toBe(false);
    // A spread copy is a new object, so it is never first-party regardless
    // of which field the spread overrode — a fact this factory's other
    // marks (schema-fenced-insert eligibility here) are otherwise
    // unaffected by.
    expect(isFirstPartyFactory(backend)).toBe(false);
    expect(isSchemaFencedInsertEligible(backend)).toBe(true);
  });

  it('refuses a profile that declares writeFence.mechanism: "advisory" but supplies no fenceSql', () => {
    const base = createRealSqliteProfile();
    const profile = {
      ...base,
      declaredCapabilities: {
        ...base.declaredCapabilities,
        writeFence: {
          mechanism: "advisory" as const,
          drain: "table-lock" as const,
        },
      },
    };
    // `base.fenceTarget` (the real SQLite profile's) carries no `fenceSql` —
    // exactly the shape a lock declaration without a spelling refuses.

    let thrown: unknown;
    try {
      createSqlBackend(profile);
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(ConfigurationError);
    const configurationError = thrown as ConfigurationError;
    expect(configurationError.details["code"]).toBe(
      "WRITE_FENCE_SQL_UNAVAILABLE",
    );
  });

  it("marks isSchemaFencedInsertEligible only when the resolved fence plan is not unfenced", () => {
    // `createSqlBackend` itself can never resolve `unfenced` — its own
    // construction-time gate refuses a profile with no `writeFence` before a
    // backend exists — so this exercises the mark directly, the same way
    // `markSchemaFencedInsertEligibleUnderFence`'s one caller
    // (`createSqlBackend`) would for a hypothetical unfenced resolution.
    const fenced = {};
    const unfenced = {};
    markSchemaFencedInsertEligibleUnderFence(fenced, {
      kind: "engine-serialized",
    });
    markSchemaFencedInsertEligibleUnderFence(unfenced, { kind: "unfenced" });

    expect(isSchemaFencedInsertEligible(fenced)).toBe(true);
    expect(isSchemaFencedInsertEligible(unfenced)).toBe(false);
  });

  it("reports isFirstPartyFactory true for both bundled roots, and false for a spread copy of each — including on a transaction() handle each backend opens", async () => {
    const sqliteProfile = createRealSqliteProfile();
    const postgresProfile = await createRealPostgresProfile();

    const sqliteBackend = createSqlBackend(sqliteProfile);
    const postgresBackend = createSqlBackend(postgresProfile);
    expect(isFirstPartyFactory(sqliteBackend)).toBe(true);
    expect(isFirstPartyFactory(postgresBackend)).toBe(true);
    // Pinned again here, on top of `engine-profile-parity.test.ts`'s own
    // pin, because this test is what proves the CONTRAST with the
    // spread copy below.
    await sqliteBackend.transaction((tx) => {
      expect(isFirstPartyFactory(tx)).toBe(true);
      return Promise.resolve();
    });
    await postgresBackend.transaction((tx) => {
      expect(isFirstPartyFactory(tx)).toBe(true);
      return Promise.resolve();
    });

    // A spread copy with every field unchanged is still a NEW object:
    // first-party standing is bound to the object identity the bundled
    // builder returned, not to anything the object contains, so this
    // profile is never recognized even though it is field-for-field
    // identical to one that is.
    const sqliteProfileCopy = { ...sqliteProfile };
    const postgresProfileCopy = { ...postgresProfile };

    const sqliteBackendFromCopy = createSqlBackend(sqliteProfileCopy);
    const postgresBackendFromCopy = createSqlBackend(postgresProfileCopy);
    expect(isFirstPartyFactory(sqliteBackendFromCopy)).toBe(false);
    expect(isFirstPartyFactory(postgresBackendFromCopy)).toBe(false);

    // The root/handle disagreement identity-bound standing exists to
    // remove: a transaction() handle opened on a profile this factory
    // never registered must NOT carry the mark either, even though
    // `createTransactionBackend` used to apply it unconditionally
    // regardless of the root's own standing.
    await sqliteBackendFromCopy.transaction((tx) => {
      expect(isFirstPartyFactory(tx)).toBe(false);
      return Promise.resolve();
    });
    await postgresBackendFromCopy.transaction((tx) => {
      expect(isFirstPartyFactory(tx)).toBe(false);
      return Promise.resolve();
    });
  });

  it("never marks an adopted transaction first-party, even on a bundled root", async () => {
    // adoptTransaction stays unmarked regardless of the profile's own
    // first-party standing: an adopted transaction's lifetime is the
    // caller's, not one TypeGraph has audited, so it must not qualify for
    // the dialect-derivation fallback or the lazy schema-fence lease
    // first-party standing grants.
    const sqliteBackend = createSqlBackend(createRealSqliteProfile());
    expect(isFirstPartyFactory(sqliteBackend)).toBe(true);
    await sqliteBackend.transactionWithNative((_tx, nativeTx) => {
      const adopted = sqliteBackend.adoptTransaction(nativeTx);
      expect(isFirstPartyFactory(adopted)).toBe(false);
      return Promise.resolve();
    });

    const postgresBackend = createSqlBackend(await createRealPostgresProfile());
    expect(isFirstPartyFactory(postgresBackend)).toBe(true);
    await postgresBackend.transactionWithNative((_tx, nativeTx) => {
      const adopted = postgresBackend.adoptTransaction(nativeTx);
      expect(isFirstPartyFactory(adopted)).toBe(false);
      return Promise.resolve();
    });
  });

  it("derives capabilities.vector from profile.vector rather than a stale declaredCapabilities value, with no vector members when the strategy is absent", () => {
    const base = createRealSqliteProfile();
    const profile = {
      ...base,
      vector: undefined,
      declaredCapabilities: {
        ...base.declaredCapabilities,
        // A leftover a dialect builder wrongly baked in, or a caller
        // otherwise smuggled through `declaredCapabilities` directly, must
        // not survive the tail derivation: it reads `profile.vector` fresh
        // instead of trusting whatever `declaredCapabilities` already says.
        vector: buildVectorCapabilities(sqliteVecStrategy),
      },
    };

    const backend = createSqlBackend(profile);

    expect(backend.capabilities.vector).toBeUndefined();
    expect(backend.upsertEmbedding).toBeUndefined();
    expect(backend.vectorSearch).toBeUndefined();
    expect(backend.deleteEmbedding).toBeUndefined();
  });

  it("keeps a caller's declared vector/fulltext capabilities when the profile's strategy IS present, rather than overwriting them with the strategy-derived default", () => {
    // Distinct from the stale-value test above: there `profile.vector` is
    // `undefined`, so the override is dropped because the strategy is
    // absent. Here the strategy IS present, going through
    // `buildSqliteEngineProfile`'s own `options.capabilities` factory option
    // exactly as `createSqliteBackend` callers set it — a value that must be
    // applied, not silently replaced by the default the strategy would
    // otherwise derive.
    const overriddenVector = {
      ...buildVectorCapabilities(sqliteVecStrategy),
      maxDimensions: 4096,
    };
    const overriddenFulltext = {
      supported: true,
      languages: ["klingon"],
      phraseQueries: false,
      prefixQueries: false,
      highlighting: false,
    };
    const sqlite = new RealDatabase(":memory:");
    cleanups.push(() => {
      sqlite.close();
    });
    const profile = buildSqliteEngineProfile(drizzleSqlite(sqlite), {
      executionProfile: { isSync: true },
      vector: sqliteVecStrategy,
      capabilities: {
        vector: overriddenVector,
        fulltext: overriddenFulltext,
      },
    });

    const backend = createSqlBackend(profile);

    expect(backend.capabilities.vector).toEqual(overriddenVector);
    expect(backend.capabilities.fulltext).toEqual(overriddenFulltext);
  });
});

function scriptedRecordedTime(): EngineRecordedTimeMembers {
  return {
    source: (table) => sql.identifier(`engine_${table}`),
    revisionNow: () =>
      Promise.resolve({
        revision: "engine-r0",
        recordedAt: "2026-01-01T00:00:00.000Z",
      }),
  };
}

function scriptedLineage(): LineageMembers {
  return {
    revision: () => Promise.resolve("engine-r0" as EngineRevision),
    changesSince: () => Promise.resolve({ kind: "unbounded" }),
  };
}

describe("createSqlBackend's recordedTime/lineage co-requirement", () => {
  it("refuses a profile that declares recordedTime without lineage, naming both members", () => {
    const base = createRealSqliteProfile();
    const profile = {
      ...base,
      provisioning: {
        ...base.provisioning,
        recordedTime: scriptedRecordedTime(),
      },
    };

    let thrown: unknown;
    try {
      createSqlBackend(profile);
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(ConfigurationError);
    const configurationError = thrown as ConfigurationError;
    expect(configurationError.details["code"]).toBe(
      "ENGINE_PROFILE_RECORDED_TIME_REQUIRES_LINEAGE",
    );
    expect(configurationError.message).toContain("recordedTime");
    expect(configurationError.message).toContain("lineage");
  });

  it("constructs a backend that declares BOTH recordedTime and lineage", () => {
    const base = createRealSqliteProfile();
    const recordedTime = scriptedRecordedTime();
    const lineage = scriptedLineage();
    const profile = {
      ...base,
      provisioning: { ...base.provisioning, recordedTime, lineage },
    };

    const backend = createSqlBackend(profile);

    expect(backend.recordedTime).toBe(recordedTime);
    expect(backend.lineage).toBe(lineage);
  });

  it("constructs a backend that declares lineage without recordedTime — the pre-existing shape", () => {
    const base = createRealSqliteProfile();
    const lineage = scriptedLineage();
    const profile = {
      ...base,
      provisioning: { ...base.provisioning, lineage },
    };

    const backend = createSqlBackend(profile);

    expect(backend.lineage).toBe(lineage);
    expect(backend.recordedTime).toBeUndefined();
  });
});

describe("finalizeEngineCapabilities", () => {
  it("omits capabilities.fulltext and reduces contributions.rebuild to the fence condition when the profile supplies no fulltext strategy", () => {
    // A profile built with `fulltext: false` reaches this arm: with no
    // fulltext contribution to tear down, the rebuild answer is the
    // transactional-fence condition alone.
    const base = createRealSqliteProfile();

    const capabilities = finalizeEngineCapabilities(base.declaredCapabilities, {
      execution: base.execution,
      vectorStrategy: undefined,
      fulltextStrategy: undefined,
      fulltextTableName: base.tableNames.fulltext,
      writeFenceConflict: undefined,
    });

    expect(capabilities.fulltext).toBeUndefined();
    expect(capabilities.vector).toBeUndefined();
    expect(capabilities.contributions?.rebuild).toBe(
      base.declaredCapabilities.execution.interactiveTransactions,
    );
  });

  it("derives execution.unitOfWork from the engine facts and overwrites any declared value", () => {
    const base = createRealSqliteProfile();
    const deps = {
      execution: base.execution,
      vectorStrategy: undefined,
      fulltextStrategy: undefined,
      fulltextTableName: base.tableNames.fulltext,
      writeFenceConflict: undefined,
    };

    const declaredBatch = finalizeEngineCapabilities(
      {
        ...base.declaredCapabilities,
        execution: {
          ...base.declaredCapabilities.execution,
          unitOfWork: "batch",
        },
      },
      deps,
    );
    expect(declaredBatch.execution.unitOfWork).toBe("interactive");

    const nonInteractive = finalizeEngineCapabilities(
      {
        ...base.declaredCapabilities,
        execution: {
          ...base.declaredCapabilities.execution,
          interactiveTransactions: false,
          unitOfWork: "interactive",
        },
      },
      deps,
    );
    expect(nonInteractive.execution.unitOfWork).toBe(
      nonInteractive.execution.atomicBatch === "none" ? "none" : "batch",
    );
    expect(nonInteractive.execution.unitOfWork).not.toBe("interactive");
  });

  it("derives optimistic-retry only when interactive AND the resolved fence conflict is commit-time", () => {
    const base = createRealSqliteProfile();
    const deps = {
      execution: base.execution,
      vectorStrategy: undefined,
      fulltextStrategy: undefined,
      fulltextTableName: base.tableNames.fulltext,
    };

    const waitConflict = finalizeEngineCapabilities(base.declaredCapabilities, {
      ...deps,
      writeFenceConflict: "wait",
    });
    expect(waitConflict.execution.unitOfWork).toBe("interactive");

    const commitTimeConflict = finalizeEngineCapabilities(
      base.declaredCapabilities,
      { ...deps, writeFenceConflict: "commit-time" },
    );
    expect(commitTimeConflict.execution.unitOfWork).toBe("optimistic-retry");
    expect(commitTimeConflict.durableStoreOperations).toBe(false);

    const nonInteractiveCommitTime = finalizeEngineCapabilities(
      {
        ...base.declaredCapabilities,
        execution: {
          ...base.declaredCapabilities.execution,
          interactiveTransactions: false,
        },
      },
      { ...deps, writeFenceConflict: "commit-time" },
    );
    // `commit-time` alone does not derive `optimistic-retry`: the tier
    // still requires an interactive transaction to replay inside.
    expect(nonInteractiveCommitTime.execution.unitOfWork).not.toBe(
      "optimistic-retry",
    );
  });
});

describe("resolveWriteFencePlan refusals", () => {
  it('refuses a postgres-dialect target that declares writeFence.mechanism: "advisory" but supplies no fenceSql, naming postgresFenceSql', () => {
    const base = createRealSqliteProfile();

    let thrown: unknown;
    try {
      resolveWriteFencePlan({
        dialect: "postgres",
        capabilities: {
          ...base.declaredCapabilities,
          writeFence: { mechanism: "advisory", drain: "table-lock" },
        },
        // No `fenceSql` — the exact shape a lock declaration without a
        // spelling refuses, reached this time through `resolveWriteFencePlan`
        // directly rather than through `createSqlBackend`'s construction-time
        // gate above.
      });
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(ConfigurationError);
    const configurationError = thrown as ConfigurationError;
    expect(configurationError.details["code"]).toBe(
      "WRITE_FENCE_SQL_UNAVAILABLE",
    );
    expect(configurationError.suggestion).toContain("postgresFenceSql");
    expect(configurationError.message).toContain(
      'capabilities.writeFence: { mechanism: "advisory", drain: "table-lock" }',
    );
  });
});

describe("bundled factories accept a declared writeFence", () => {
  it("buildSqliteEngineProfile + createSqlBackend resolves a declared writeFence", () => {
    const sqlite = new RealDatabase(":memory:");
    cleanups.push(() => {
      sqlite.close();
    });
    const profile = buildSqliteEngineProfile(drizzleSqlite(sqlite), {
      executionProfile: { isSync: true },
      capabilities: {
        writeFence: { mechanism: "caller-serialized" },
      },
    });

    // `createSqlBackend` must not throw: the construction-time gate above
    // accepts a caller-declared `writeFence` overriding the bundled default.
    const backend = createSqlBackend(profile);

    expect(resolveWriteFencePlan(backend)).toEqual({
      kind: "caller-serialized",
    });
  });

  it("buildPostgresEngineProfile + createSqlBackend resolves a declared writeFence", async () => {
    const client = await PGlite.create();
    cleanups.push(() => client.close());
    const profile = buildPostgresEngineProfile(drizzlePg(client), {
      vector: false,
      capabilities: {
        writeFence: { mechanism: "advisory", drain: "table-lock" },
      },
    });

    const backend = createSqlBackend(profile);

    expect(resolveWriteFencePlan(backend)).toEqual(
      expect.objectContaining({
        kind: "lock",
        drain: "table-lock",
      }),
    );
  });
});

describe("assertRecordedCaptureTransactionIsolation refusals", () => {
  it("refuses a postgres-dialect target with no fenceSql via the session-fact refusal, not the lock refusal", async () => {
    // A real PostgreSQL backend with its `fenceSql` fact removed — the
    // extensibility case (a custom backend with an `engine-serialized`
    // mechanism and no advisory locks) the lock-plan refusal's message would
    // misdescribe by claiming `mechanism: "advisory"`.
    const target = deriveBackend(
      createSqlBackend(await createRealPostgresProfile()),
      {
        fenceSql: undefined,
        execute: () => Promise.reject(new Error("must not be called")),
      },
    );

    let thrown: unknown;
    try {
      await withBackendRead(target, async (operation) => {
        await assertRecordedCaptureTransactionIsolation(operation);
      });
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(ConfigurationError);
    const configurationError = thrown as ConfigurationError;
    expect(configurationError.details["code"]).toBe(
      "WRITE_FENCE_SQL_UNAVAILABLE",
    );
    expect(configurationError.message).not.toContain('mechanism: "advisory"');
    expect(configurationError.message).toContain("fenceSql");
    expect(configurationError.suggestion).toContain("postgresFenceSql");
  });

  it("returns undefined synchronously on SQLite and read-only PostgreSQL, and rejects unsupported PostgreSQL isolation", async () => {
    const sqliteTarget = createSqlBackend(createRealSqliteProfile());
    await withBackendRead(sqliteTarget, (operation) => {
      const sqliteResult = assertRecordedCaptureTransactionIsolation(operation);
      expect(sqliteResult).toBeUndefined();
      expect(sqliteResult).not.toBeInstanceOf(Promise);
      return Promise.resolve();
    });

    const postgresTarget = createSqlBackend(await createRealPostgresProfile());
    await withBackendRead(postgresTarget, (operation) => {
      const postgresReadOnlyResult = assertRecordedCaptureTransactionIsolation(
        operation,
        { accessMode: "read_only" },
      );
      expect(postgresReadOnlyResult).toBeUndefined();
      expect(postgresReadOnlyResult).not.toBeInstanceOf(Promise);
      return Promise.resolve();
    });

    await postgresTarget.transaction(
      async (tx) => {
        const unsupportedResult = assertRecordedCaptureTransactionIsolation(
          enterTransactionOperation(tx),
        );
        expect(unsupportedResult).toBeInstanceOf(Promise);
        await expect(unsupportedResult).rejects.toBeInstanceOf(
          ConfigurationError,
        );
      },
      { isolationLevel: "repeatable_read" },
    );
  });
});

describe("requireCatalog refusals", () => {
  it("refuses a backend with no catalog member, naming both catalog and the caller's operation", () => {
    const backendWithNoCatalog = { catalog: undefined };

    let thrown: unknown;
    try {
      requireCatalog(backendWithNoCatalog, "index materialization");
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(ConfigurationError);
    const configurationError = thrown as ConfigurationError;
    expect(configurationError.details["code"]).toBe("CATALOG_UNAVAILABLE");
    expect(configurationError.message).toContain("catalog");
    expect(configurationError.message).toContain("index materialization");
  });

  it("returns the backend's own catalog probes, on the root and on a transaction() handle it opens, when present", async () => {
    const sqliteBackend = createSqlBackend(createRealSqliteProfile());
    expect(requireCatalog(sqliteBackend, "test")).toBe(sqliteBackend.catalog);
    await sqliteBackend.transaction((tx) => {
      expect(requireCatalog(tx, "test")).toBe(tx.catalog);
      return Promise.resolve();
    });

    const postgresBackend = createSqlBackend(await createRealPostgresProfile());
    expect(requireCatalog(postgresBackend, "test")).toBe(
      postgresBackend.catalog,
    );
    await postgresBackend.transaction((tx) => {
      expect(requireCatalog(tx, "test")).toBe(tx.catalog);
      return Promise.resolve();
    });
  });

  it("root backend.catalog is the SAME object EngineProvisioning.catalog built — buildOperations does not build a second one", async () => {
    // Asserting on the ASSEMBLED backend's `catalog` alone would not catch a
    // regression here: `createSqlBackend` always sets the root's exposed
    // `catalog` from `profile.provisioning.catalog` regardless of what
    // `buildOperations` returns, so a `buildOperations` that built its OWN,
    // different bag would still leave `backend.catalog` looking correct.
    // Spying on `buildOperations` itself catches exactly that — the bag it
    // actually returned, before `createSqlBackend` overwrites `catalog` on
    // the final object. `buildOperations` lives inside the profile's opaque
    // `assembly` rather than on the profile directly, so the spy target is
    // the resolved parts object `resolveEngineAssembly` returns — the SAME
    // object `createSqlBackend` itself resolves `profile.assembly` to.
    const sqliteProfile = createRealSqliteProfile();
    const sqliteParts = resolveEngineAssembly(sqliteProfile.assembly);
    const sqliteBuildOperations = vi.spyOn(sqliteParts, "buildOperations");
    createSqlBackend(sqliteProfile);
    const sqliteOperations = requireDefined(
      sqliteBuildOperations.mock.results[0],
    ).value as InternalOperationBackend;
    expect(sqliteOperations.catalog).toBe(sqliteProfile.provisioning.catalog);

    const postgresProfile = await createRealPostgresProfile();
    const postgresParts = resolveEngineAssembly(postgresProfile.assembly);
    const postgresBuildOperations = vi.spyOn(postgresParts, "buildOperations");
    createSqlBackend(postgresProfile);
    const postgresOperations = requireDefined(
      postgresBuildOperations.mock.results[0],
    ).value as InternalOperationBackend;
    expect(postgresOperations.catalog).toBe(
      postgresProfile.provisioning.catalog,
    );
  });

  it("refuses dropInvalidIndex on a transaction-scoped PostgreSQL catalog: PostgreSQL cannot run DROP INDEX CONCURRENTLY inside a transaction block", async () => {
    const postgresBackend = createSqlBackend(await createRealPostgresProfile());

    let thrown: unknown;
    await postgresBackend.transaction(async (tx) => {
      try {
        await requireDefined(tx.catalog).dropInvalidIndex(
          "zz_catalog_probe_tx_drop_invalid_index",
        );
      } catch (error) {
        thrown = error;
      }
    });

    expect(thrown).toBeInstanceOf(ConfigurationError);
    const configurationError = thrown as ConfigurationError;
    expect(configurationError.details["code"]).toBe(
      "CATALOG_DROP_INVALID_INDEX_REQUIRES_ROOT_BACKEND",
    );

    // The root backend's own catalog carries no such refusal — the same
    // call succeeds there (a no-op: the index does not exist).
    await expect(
      requireDefined(postgresBackend.catalog).dropInvalidIndex(
        "zz_catalog_probe_tx_drop_invalid_index",
      ),
    ).resolves.toBeUndefined();
  });
});

describe("registerFirstPartyProfile freezes the bundled profile", () => {
  it("assigning to a field of a bundled profile throws a TypeError", () => {
    const profile = createRealSqliteProfile();
    // Cast to a mutable view of the SAME object rather than `@ts-expect-error`
    // past `SqlEngineProfile`'s own `Readonly`: this exercises the runtime
    // `Object.freeze` `registerFirstPartyProfile` applies, not the type.
    const mutableProfile = profile as { autocommit: unknown };

    expect(() => {
      mutableProfile.autocommit = { singleStatementDurable: false };
    }).toThrow(TypeError);
  });

  it("deriveEngineProfile still works on a frozen base — spreading a frozen object is fine", () => {
    const baseProfile = createRealSqliteProfile();
    expect(Object.isFrozen(baseProfile)).toBe(true);

    const derivedProfile = deriveEngineProfile(baseProfile, {
      autocommit: { singleStatementDurable: false },
    });

    expect(Object.isFrozen(derivedProfile)).toBe(false);
    expect(derivedProfile.autocommit.singleStatementDurable).toBe(false);
    expect(baseProfile.autocommit.singleStatementDurable).toBe(true);
  });
});

describe("recorded capture refuses a transaction target without executeStatement", () => {
  it("refuses the capture scope with ConfigurationError before any statement", async () => {
    const backend = createTestBackend();
    const [rootStore] = await createStoreWithSchema(captureGraph, backend, {
      history: true,
    });
    const withoutTransactionStatements = deriveBackend(backend, {
      transaction: (fn, options) =>
        backend.transaction(
          (transaction) =>
            fn(projectBackendWithout(transaction, ["executeStatement"])),
          options,
        ),
    });
    const store = createStore(captureGraph, withoutTransactionStatements, {
      history: true,
    });

    const attempt = store.nodes.Item.create({ label: "refused" });

    await expect(attempt).rejects.toBeInstanceOf(ConfigurationError);
    await expect(attempt).rejects.toThrow(
      "Recorded-time capture requires backend.executeStatement support on the transaction backend.",
    );
    await expect(rootStore.nodes.Item.count()).resolves.toBe(0);
    await expect(rootStore.recordedNow()).resolves.toBeUndefined();
  });
});
