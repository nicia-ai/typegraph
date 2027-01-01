import { describe, expect, it, vi } from "vitest";

import type { CreateBaseSchemaMembersDeps } from "../src/backend/drizzle/engine/members/base-schema-members";
import { createBaseSchemaMembers } from "../src/backend/drizzle/engine/members/base-schema-members";
import {
  createIdentityMembers,
  type CreateIdentityMembersDeps,
} from "../src/backend/drizzle/engine/members/identity-members";
import { ConfigurationError } from "../src/errors";

describe("engine member dependency compatibility", () => {
  it("accepts legacy base-schema deps and refuses version-4 adoption without journal DDL", async () => {
    const ensureTable = vi.fn((_ddl: string): Promise<void> =>
      Promise.resolve(),
    );
    const deps: CreateBaseSchemaMembersDeps = {
      baseSchemaVersionsTableDdl: "CREATE TABLE versions",
      ensureTable,
      executeDdl: (_ddl: string): Promise<void> => Promise.resolve(),
      generateDdl: () => [],
      readVersion: () => Promise.resolve(3),
      writeVersion: (version) => Promise.resolve(version),
      ensureGraphTemplatesTable: () => Promise.resolve(),
      fencesTableDdl: "CREATE TABLE fences",
      ensureEdgeMatchIdentityStorage: () => Promise.resolve(),
      sinceIndexDdl: [],
    };
    const members = createBaseSchemaMembers(deps);

    await expect(members.adoptBaseSchema()).rejects.toThrow(ConfigurationError);
    expect(ensureTable).not.toHaveBeenCalled();
  });

  it("accepts base-schema deps without transition-log DDL and refuses version-9 adoption naming it", async () => {
    const ensureTable = vi.fn((_ddl: string): Promise<void> =>
      Promise.resolve(),
    );
    const ensureRecordedAnchorRetentionStorage = vi.fn(
      (_clockProvisioned: boolean): Promise<void> => Promise.resolve(),
    );
    const deps: CreateBaseSchemaMembersDeps = {
      baseSchemaVersionsTableDdl: "CREATE TABLE versions",
      ensureTable,
      executeDdl: (_ddl: string): Promise<void> => Promise.resolve(),
      generateDdl: () => [],
      readVersion: () => Promise.resolve(8),
      writeVersion: (version) => Promise.resolve(version),
      ensureGraphTemplatesTable: () => Promise.resolve(),
      fencesTableDdl: "CREATE TABLE fences",
      ensureEdgeMatchIdentityStorage: () => Promise.resolve(),
      sinceIndexDdl: [],
      ensureRecordedAnchorRetentionStorage,
      identityTransitionsTableDdl: ["CREATE TABLE transitions"],
    };
    const members = createBaseSchemaMembers(deps);

    await expect(members.adoptBaseSchema()).rejects.toMatchObject({
      code: "CONFIGURATION_ERROR",
      details: {
        missingDependencies: ["identityTransitionRetentionTableDdl"],
        adoptionVersion: 9,
      },
    });
    expect(ensureTable).not.toHaveBeenCalledWith("CREATE TABLE transitions");
    expect(ensureRecordedAnchorRetentionStorage).not.toHaveBeenCalled();
  });

  it("accepts base-schema deps without the erasure floor and refuses version-10 adoption naming it", async () => {
    const writeVersion = vi.fn((version: number) => Promise.resolve(version));
    const deps: CreateBaseSchemaMembersDeps = {
      baseSchemaVersionsTableDdl: "CREATE TABLE versions",
      ensureTable: () => Promise.resolve(),
      executeDdl: () => Promise.resolve(),
      generateDdl: () => [],
      readVersion: () => Promise.resolve(9),
      writeVersion,
      ensureGraphTemplatesTable: () => Promise.resolve(),
      fencesTableDdl: "CREATE TABLE fences",
      ensureEdgeMatchIdentityStorage: () => Promise.resolve(),
      sinceIndexDdl: [],
    };

    await expect(
      createBaseSchemaMembers(deps).adoptBaseSchema(),
    ).rejects.toMatchObject({
      code: "CONFIGURATION_ERROR",
      details: {
        missingDependencies: ["ensureRecordedErasureFloorStorage"],
        adoptionVersion: 10,
      },
    });
    expect(writeVersion).not.toHaveBeenCalled();
  });

  it("accepts legacy identity deps and refuses journal setup before partial DDL", async () => {
    const ensureTable = vi.fn((_ddl: string): Promise<void> =>
      Promise.resolve(),
    );
    const deps: CreateIdentityMembersDeps = {
      revisionOriginsTableDdl: "CREATE TABLE origins",
      ensureTable,
      contributionTableExists: () => Promise.resolve(true),
      contributionsForTableNames: () => [],
    };
    const members = createIdentityMembers(deps);

    await expect(members.ensureRevisionChangesJournal()).rejects.toMatchObject({
      code: "CONFIGURATION_ERROR",
      details: {
        missingDependencies: [
          "revisionChangesTableDdl",
          "revisionChangesTriggerDdl",
          "executeDdl",
        ],
      },
    });
    expect(ensureTable).not.toHaveBeenCalled();
  });
});
