/**
 * What the base-schema version promises during a rolling deploy.
 *
 * A minor version only adds, so a worker of the release before it keeps
 * opening, reading and writing the database after the migration ran. The
 * published previous release runs against a database this code creates, and
 * against one it created itself and this code migrated. While both have the
 * same version, the additions are applied by hand.
 *
 * The migration runs on a backend over a plain driver connection. The managed
 * factories run the fresh-installation DDL first, which adds whatever table or
 * index an adoption step forgot.
 */
import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { PGlite } from "@electric-sql/pglite";
import Database from "better-sqlite3";
import { drizzle as drizzleSqlite } from "drizzle-orm/better-sqlite3";
import { drizzle as drizzlePglite } from "drizzle-orm/pglite";
import { afterEach, describe, expect, it } from "vitest";

import * as core from "../src";
import { CURRENT_BASE_SCHEMA_VERSION } from "../src/backend/drizzle/base-schema";
import { createPostgresBackend } from "../src/backend/postgres";
import { createLocalPgliteBackend } from "../src/backend/postgres/pglite";
import { createSqliteBackend } from "../src/backend/sqlite";
import { createLocalSqliteBackend } from "../src/backend/sqlite/local";
import { createVerifiedStore } from "../src/schema";
import { parseBaseSchemaVersion } from "../src/utils/base-schema-version";
import {
  additions,
  type BaseSchemaRuntime,
  type DatabaseLocation,
  listPeople,
  migrate,
  openBackend,
  provision,
  work,
  type WorkerRequest,
} from "./oracles/base-schema/scenario";
import {
  NEXT_MAJOR_BASE_SCHEMA_VERSION,
  NEXT_MINOR_BASE_SCHEMA_VERSION,
} from "./oracles/base-schema/versions";

const MARKER_TABLE = "typegraph_base_schema_versions";

const current: BaseSchemaRuntime = {
  core,
  createVerifiedStore,
  sqlite: createLocalSqliteBackend,
  pglite: createLocalPgliteBackend,
};

const directories: string[] = [];

function newDatabase(dialect: DatabaseLocation["dialect"]): DatabaseLocation {
  const directory = mkdtempSync(path.join(tmpdir(), "typegraph-base-schema-"));
  directories.push(directory);
  return {
    dialect,
    path: path.join(directory, dialect === "sqlite" ? "graph.db" : "pgdata"),
  };
}

afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

/** Runs statements on the database itself and returns the last one's rows. */
async function runSql(
  at: DatabaseLocation,
  statements: readonly string[],
): Promise<readonly Record<string, unknown>[]> {
  let rows: readonly Record<string, unknown>[] = [];
  if (at.dialect === "sqlite") {
    const sqlite = new Database(at.path);
    try {
      for (const statement of statements) {
        const prepared = sqlite.prepare(statement);
        if (prepared.reader) rows = prepared.all() as typeof rows;
        else prepared.run();
      }
    } finally {
      sqlite.close();
    }
    return rows;
  }
  const client = await PGlite.create(at.path);
  try {
    for (const statement of statements) {
      const result = await client.query<Record<string, unknown>>(statement);
      rows = result.rows;
    }
  } finally {
    await client.close();
  }
  return rows;
}

async function installedVersion(at: DatabaseLocation): Promise<number> {
  const [row] = await runSql(at, [`SELECT version FROM ${MARKER_TABLE}`]);
  return Number(row?.["version"]);
}

/** One JSON array per column and index, without the order of columns. */
const CATALOG_SQL = {
  sqlite: `
    SELECT json_array('column', t.name, c.name, c.type, c."notnull", c.dflt_value, c.pk) AS entry
    FROM sqlite_master t, pragma_table_xinfo(t.name) c
    WHERE t.type = 'table' AND t.name NOT LIKE 'sqlite_%'
    UNION ALL
    SELECT json_array('index', i.tbl_name, i.name, i.sql, c.seqno, c.name, c.desc, c.coll, c.key)
    FROM sqlite_master i, pragma_index_xinfo(i.name) c
    WHERE i.type = 'index'`,
  pglite: `
    SELECT json_build_array('column', table_name, column_name, udt_name, is_nullable, column_default)::text AS entry
    FROM information_schema.columns WHERE table_schema = 'public'
    UNION ALL
    SELECT json_build_array('index', tablename, indexname, indexdef)::text
    FROM pg_indexes WHERE schemaname = 'public'
    UNION ALL
    SELECT json_build_array('constraint', conrelid::regclass::text, conname, pg_get_constraintdef(oid))::text
    FROM pg_constraint WHERE connamespace = 'public'::regnamespace`,
} as const;

/** What the database stores things in: its tables, columns and indexes. */
async function catalog(at: DatabaseLocation): Promise<readonly string[]> {
  const rows = await runSql(at, [CATALOG_SQL[at.dialect]]);
  return rows
    .map((row) => String(row["entry"]).replaceAll(/(?:\\n|\s)+/g, " "))
    .toSorted();
}

/** Everyone in the database after this release's privileged open of it. */
async function migratedPeople(
  backend: core.GraphBackend,
): Promise<readonly string[]> {
  return listPeople(await migrate(current, backend));
}

/** Creates or migrates the database with the DDL of its adoption steps only. */
async function migrateWithoutFactory(
  at: DatabaseLocation,
): Promise<readonly string[]> {
  if (at.dialect === "sqlite") {
    const sqlite = new Database(at.path);
    try {
      return await migratedPeople(createSqliteBackend(drizzleSqlite(sqlite)));
    } finally {
      sqlite.close();
    }
  }
  const client = await PGlite.create(at.path);
  try {
    return await migratedPeople(
      createPostgresBackend(drizzlePglite(client), { vector: false }),
    );
  } finally {
    await client.close();
  }
}

async function migrateWithFactory(
  at: DatabaseLocation,
): Promise<readonly string[]> {
  const { backend } = await openBackend(current, at);
  try {
    return await migratedPeople(backend);
  } finally {
    await backend.close();
  }
}

/** Every kind of change a minor version may make. */
async function applyAdditions(
  at: DatabaseLocation,
  version: number,
): Promise<void> {
  const tables = await runSql(at, [
    at.dialect === "sqlite" ?
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'typegraph%' AND sql NOT LIKE 'CREATE VIRTUAL%' AND name NOT LIKE '%fulltext%'"
    : "SELECT tablename AS name FROM pg_tables WHERE schemaname = 'public' AND tablename LIKE 'typegraph%'",
  ]);
  const names = tables.map((row) => String(row["name"]));
  expect(names).toEqual(
    expect.arrayContaining([
      "typegraph_nodes",
      "typegraph_edges",
      "typegraph_recorded_nodes",
      "typegraph_recorded_clock",
      MARKER_TABLE,
    ]),
  );
  await runSql(at, [
    ...additions(names),
    `UPDATE ${MARKER_TABLE} SET version = ${String(version)}`,
  ]);
}

async function runPrevious(request: WorkerRequest): Promise<unknown> {
  const childPath = fileURLToPath(
    new URL("oracles/base-schema/previous-child.ts", import.meta.url),
  );
  const child = spawn(
    process.execPath,
    ["--import", "tsx", childPath, JSON.stringify(request)],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  const output: Buffer[] = [];
  const errors: Buffer[] = [];
  child.stdout.on("data", (chunk: Buffer) => output.push(chunk));
  child.stderr.on("data", (chunk: Buffer) => errors.push(chunk));
  const exit = await new Promise<number | null>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code) => {
      resolve(code);
    });
  });
  if (exit !== 0)
    throw new Error(
      `previous release process exited ${String(exit)}: ${Buffer.concat(errors).toString("utf8")}`,
    );
  return JSON.parse(Buffer.concat(output).toString("utf8")) as unknown;
}

function worked(writer: string): unknown {
  return {
    opened: true,
    people: expect.arrayContaining([
      "first=first",
      `${writer}-created=${writer}`,
      `${writer}-kept=${writer}`,
      `${writer}-deleted=again`,
    ]) as unknown,
  };
}

const REFUSED_AS_NEWER = { opened: false, reason: "newer" };

describe.each(["sqlite", "pglite"] as const)(
  "a database migrated by a later release [%s]",
  (dialect) => {
    it("stays usable after a minor version and keeps its marker", async () => {
      const at = newDatabase(dialect);
      await provision(current, at);
      await applyAdditions(at, NEXT_MINOR_BASE_SCHEMA_VERSION);

      expect(await work(current, at, "verified")).toEqual(worked("verified"));
      // A privileged open of this release has nothing to adopt and must not
      // publish its own, earlier version.
      const { backend } = await openBackend(current, at);
      await backend.adoptBaseSchema?.();
      await backend.close();
      expect(await installedVersion(at)).toBe(NEXT_MINOR_BASE_SCHEMA_VERSION);
    });

    it("is refused after a major version", async () => {
      const at = newDatabase(dialect);
      await provision(current, at);
      await runSql(at, [
        `UPDATE ${MARKER_TABLE} SET version = ${String(NEXT_MAJOR_BASE_SCHEMA_VERSION)}`,
      ]);

      expect(await work(current, at, "refused")).toEqual(REFUSED_AS_NEWER);
    });
  },
);

type PackageManifest = Readonly<{ version: string }>;

function readManifest(url: URL): PackageManifest {
  return JSON.parse(readFileSync(url, "utf8")) as PackageManifest;
}

function previousManifest(): PackageManifest {
  const entry = createRequire(import.meta.url).resolve("typegraph-previous");
  const root = entry.slice(0, entry.lastIndexOf(`${path.sep}dist${path.sep}`));
  return JSON.parse(
    readFileSync(path.join(root, "package.json"), "utf8"),
  ) as PackageManifest;
}

function releaseLine(version: string): string {
  return version.split(".").slice(0, 2).join(".");
}

/** Whether a pending changeset already makes the next release a minor one. */
function pendingMinorRelease(): boolean {
  const directory = new URL("../../../.changeset/", import.meta.url);
  return readdirSync(directory)
    .filter((name) => name.endsWith(".md") && name !== "README.md")
    .some((name) =>
      /^"?@nicia-ai\/typegraph"?:\s*(?:minor|major)\s*$/mu.test(
        readFileSync(new URL(name, directory), "utf8"),
      ),
    );
}

/** The last release that opens a database of exactly its own version only. */
const LAST_EXACT_RELEASE = "0.78.0";

/** Databases the previous release meets while workers are being replaced. */
const DEPLOYMENTS = [
  {
    name: "this release created",
    prepare: async (at: DatabaseLocation) => provision(current, at),
  },
  {
    name: "it created and this release migrated",
    prepare: async (at: DatabaseLocation) => {
      await runPrevious({ ...at, task: "provision", writer: "previous" });
      expect(await migrateWithoutFactory(at)).toEqual(["first=first"]);
    },
  },
  {
    name: "it created and this release's managed factory migrated",
    prepare: async (at: DatabaseLocation) => {
      await runPrevious({ ...at, task: "provision", writer: "previous" });
      expect(await migrateWithFactory(at)).toEqual(["first=first"]);
    },
  },
] as const;

describe.each(["sqlite", "pglite"] as const)(
  "the published previous release [%s]",
  (dialect) => {
    it.each(DEPLOYMENTS)(
      "keeps working on a database $name, unless the major version changed",
      async ({ prepare }) => {
        const own = newDatabase(dialect);
        await runPrevious({ ...own, task: "provision", writer: "previous" });
        const previousVersion = await installedVersion(own);
        const at = newDatabase(dialect);
        await prepare(at);
        expect(await installedVersion(at)).toBe(CURRENT_BASE_SCHEMA_VERSION);

        const outcome = await runPrevious({
          ...at,
          task: "work",
          writer: "previous",
        });
        const compatible =
          previousVersion === CURRENT_BASE_SCHEMA_VERSION ||
          (previousManifest().version !== LAST_EXACT_RELEASE &&
            parseBaseSchemaVersion(previousVersion).major ===
              parseBaseSchemaVersion(CURRENT_BASE_SCHEMA_VERSION).major);
        expect(outcome).toEqual(
          compatible ? worked("previous") : REFUSED_AS_NEWER,
        );
        // This release reads and writes what the previous one left behind.
        const after = await work(current, at, "current");
        const writers = compatible ? ["previous", "current"] : ["current"];
        for (const writer of writers) expect(after).toEqual(worked(writer));
      },
    );

    it("leaves a database that migrates to the tables and indexes of a new one", async () => {
      const migrated = newDatabase(dialect);
      await runPrevious({
        ...migrated,
        task: "provision",
        writer: "previous",
      });
      await migrateWithoutFactory(migrated);
      const fresh = newDatabase(dialect);
      await migrateWithoutFactory(fresh);

      expect(await installedVersion(migrated)).toBe(
        CURRENT_BASE_SCHEMA_VERSION,
      );
      expect(await catalog(migrated)).toEqual(await catalog(fresh));
    });
  },
);

// Otherwise the comparison above could not see an adoption step that stamps its
// version without adding its table: opening the database would add it.
it.each(["sqlite", "pglite"] as const)(
  "a migration adds nothing that its adoption steps do not [%s]",
  async (dialect) => {
    const at = newDatabase(dialect);
    await migrateWithoutFactory(at);
    const complete = await catalog(at);
    const forgotten = "typegraph_identity_transition_retention";
    await runSql(at, [`DROP TABLE ${forgotten}`]);

    await migrateWithoutFactory(at);

    const incomplete = complete.filter((entry) => !entry.includes(forgotten));
    expect(incomplete.length).toBeLessThan(complete.length);
    expect(await catalog(at)).toEqual(incomplete);
    await migrateWithFactory(at);
    expect(await catalog(at)).toEqual(complete);
  },
);

describe("the base-schema version and the package version", () => {
  it("changes the base schema only in a minor or major release", async () => {
    const at = newDatabase("sqlite");
    await runPrevious({ ...at, task: "provision", writer: "previous" });
    if ((await installedVersion(at)) === CURRENT_BASE_SCHEMA_VERSION) return;

    const own = readManifest(new URL("../package.json", import.meta.url));
    expect(
      releaseLine(own.version) !== releaseLine(previousManifest().version) ||
        pendingMinorRelease(),
      "The base schema changed, so the next release cannot be a patch: add a minor changeset.",
    ).toBe(true);
  });
});
