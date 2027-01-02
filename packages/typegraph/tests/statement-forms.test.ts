/**
 * The declarations a PostgreSQL-dialect backend declines a statement form with
 * (`capabilities.writesInWith`, `capabilities.rowsFromJson`): what may stand
 * beside them, and that a derived profile's declaration reaches the builders.
 *
 * What the portable forms store is compared with the default ones in
 * `tests/backends/postgres/statement-forms-oracle.test.ts`.
 */
import { PGlite } from "@electric-sql/pglite";
import Database from "better-sqlite3";
import { drizzle as drizzleSqlite } from "drizzle-orm/better-sqlite3";
import { drizzle } from "drizzle-orm/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { ConfigurationError } from "../src";
import {
  resolveStatementForms,
  statementFormsOf,
} from "../src/backend/capabilities/statement-forms";
import {
  createSqlBackend,
  deriveEngineProfile,
} from "../src/backend/drizzle/engine";
import { buildPostgresEngineProfile } from "../src/backend/drizzle/postgres";
import { createPostgresBackend } from "../src/backend/postgres";
import { createSqliteBackend } from "../src/backend/sqlite";
import {
  type BackendCapabilities,
  POSTGRES_CAPABILITIES,
  SQLITE_CAPABILITIES,
} from "../src/backend/types";

let client: PGlite;

beforeAll(async () => {
  client = await PGlite.create();
}, 30_000);
afterAll(async () => {
  await client.close();
});

function refusal(build: () => unknown): ConfigurationError {
  try {
    build();
  } catch (error) {
    if (error instanceof ConfigurationError) return error;
    throw error;
  }
  throw new Error("Expected the declaration to be refused.");
}

function postgresBackend(capabilities: Partial<BackendCapabilities>) {
  return createPostgresBackend(drizzle(client), {
    vector: false,
    capabilities,
  });
}

const DECLINED = {
  writesInWith: false,
  rowsFromJson: false,
  recordedCommit: "per-step",
  atomicNodeInsertClaims: false,
} as const satisfies Partial<BackendCapabilities>;

describe("statement-form declarations", () => {
  it("reads an absent declaration as what the dialect has", () => {
    expect(
      resolveStatementForms({
        dialect: "postgres",
        capabilities: POSTGRES_CAPABILITIES,
      }),
    ).toEqual(statementFormsOf("postgres"));
    expect(
      resolveStatementForms({
        dialect: "sqlite",
        capabilities: SQLITE_CAPABILITIES,
      }),
    ).toEqual(statementFormsOf("sqlite"));
  });

  it.each([
    {
      declared: { writesInWith: false },
      members: ["recordedCommit", "atomicNodeInsertClaims"],
    },
    { declared: { rowsFromJson: false }, members: ["recordedCommit"] },
    {
      declared: { ...DECLINED, recordedCommit: "single-statement" },
      members: ["recordedCommit"],
    },
    // Without RETURNING the commit runs step by step, whatever is declared; the
    // declaration still contradicts itself.
    {
      declared: { rowsFromJson: false, returning: false },
      members: ["recordedCommit"],
    },
    {
      declared: { ...DECLINED, atomicNodeInsertClaims: true },
      members: ["atomicNodeInsertClaims"],
    },
  ] satisfies readonly Readonly<{
    declared: Partial<BackendCapabilities>;
    members: readonly string[];
  }>[])("refuses $declared, naming $members", ({ declared, members }) => {
    const error = refusal(() => postgresBackend(declared));
    expect(error.details).toMatchObject({
      code: "CAPABILITY_DECLARATION_CONTRADICTION",
      members,
    });
    for (const member of members) {
      expect(error.suggestion).toContain(`Declare ${member}:`);
    }
  });

  it("accepts rows bound apart beside writes in a WITH", () => {
    const { capabilities } = postgresBackend({
      rowsFromJson: false,
      recordedCommit: "atomic-clock",
    });
    expect(capabilities.rowsFromJson).toBe(false);
    expect(capabilities.atomicNodeInsertClaims).toBe(true);
  });

  it.each(["writesInWith", "rowsFromJson"] as const)(
    "refuses %s on SQLite, which has no such statement",
    (member) => {
      const sqlite = new Database(":memory:");
      try {
        const error = refusal(() =>
          createSqliteBackend(drizzleSqlite(sqlite), {
            capabilities: { [member]: true },
          }),
        );
        expect(error.details).toMatchObject({
          code: "CAPABILITY_DECLARATION_CONTRADICTION",
          members: [member],
        });
      } finally {
        sqlite.close();
      }
    },
  );

  it("follows a derived profile's declaration, not its base's", async () => {
    const base = buildPostgresEngineProfile(drizzle(client), { vector: false });
    const declining = createSqlBackend(
      deriveEngineProfile(base, {
        declaredCapabilities: { ...base.declaredCapabilities, ...DECLINED },
      }),
    );
    const bundled = createPostgresBackend(drizzle(client), { vector: false });

    // Members whose one statement is a write inside a WITH.
    await bundled.transaction((tx) => {
      expect(tx.upsertHeterogeneousNodes).toBeDefined();
      expect(tx.lockSchemaVersionAndGraphWrite).toBeDefined();
      return Promise.resolve();
    });
    await declining.transaction((tx) => {
      expect(tx.upsertHeterogeneousNodes).toBeUndefined();
      expect(tx.lockSchemaVersionAndGraphWrite).toBeUndefined();
      return Promise.resolve();
    });
  });
});
