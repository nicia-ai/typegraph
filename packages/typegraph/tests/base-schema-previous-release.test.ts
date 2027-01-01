/**
 * What the base-schema version promises during a rolling deploy.
 *
 * A minor version only adds, so a worker of the release before it keeps
 * opening, reading and writing the database after the migration ran. The
 * published previous release runs against a database this code creates; while
 * both have the same version, the additions are applied by hand.
 */
import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { PGlite } from "@electric-sql/pglite";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";

import * as core from "../src";
import { CURRENT_BASE_SCHEMA_VERSION } from "../src/backend/drizzle/base-schema";
import { createLocalPgliteBackend } from "../src/backend/postgres/pglite";
import { createLocalSqliteBackend } from "../src/backend/sqlite/local";
import { createVerifiedStore } from "../src/schema";
import {
  encodeBaseSchemaVersion,
  parseBaseSchemaVersion,
} from "../src/utils/base-schema-version";
import {
  type BaseSchemaRuntime,
  type DatabaseLocation,
  provision,
  work,
  type WorkerRequest,
} from "./oracles/base-schema/scenario";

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

/** Every kind of change a minor version may make, on every base table. */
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
    ...names.flatMap((name) => [
      `ALTER TABLE "${name}" ADD COLUMN "added_nullable" TEXT`,
      `ALTER TABLE "${name}" ADD COLUMN "added_default" INTEGER NOT NULL DEFAULT 0`,
      `CREATE INDEX "${name}_added_idx" ON "${name}" ("added_nullable")`,
    ]),
    'CREATE TABLE "typegraph_added" ("graph_id" TEXT PRIMARY KEY NOT NULL)',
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

const { major, minor } = parseBaseSchemaVersion(CURRENT_BASE_SCHEMA_VERSION);

describe.each(["sqlite", "pglite"] as const)(
  "a database migrated by a later release [%s]",
  (dialect) => {
    it("stays usable after a minor version and keeps its marker", async () => {
      const at = newDatabase(dialect);
      await provision(current, at);
      const later = encodeBaseSchemaVersion({ major, minor: minor + 1 });
      await applyAdditions(at, later);

      expect(await work(current, at, "verified")).toEqual(worked("verified"));
      // A privileged open of this release has nothing to adopt and must not
      // publish its own, earlier version.
      const { backend } =
        dialect === "sqlite" ?
          createLocalSqliteBackend({ path: at.path })
        : await createLocalPgliteBackend({ dataDir: at.path, vector: false });
      await backend.adoptBaseSchema?.();
      await backend.close();
      expect(await installedVersion(at)).toBe(later);
    });

    it("is refused after a major version", async () => {
      const at = newDatabase(dialect);
      await provision(current, at);
      await runSql(at, [
        `UPDATE ${MARKER_TABLE} SET version = ${String(encodeBaseSchemaVersion({ major: major + 1, minor: 0 }))}`,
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

describe.each(["sqlite", "pglite"] as const)(
  "the published previous release [%s]",
  (dialect) => {
    it("keeps working on a database this release migrated, unless the major version changed", async () => {
      const previous = previousManifest().version;
      const own = newDatabase(dialect);
      const at = newDatabase(dialect);
      await runPrevious({ ...own, task: "provision", writer: "previous" });
      await provision(current, at);
      const previousVersion = await installedVersion(own);

      const outcome = await runPrevious({
        ...at,
        task: "work",
        writer: "previous",
      });
      const compatible =
        previousVersion === CURRENT_BASE_SCHEMA_VERSION ||
        (previous !== LAST_EXACT_RELEASE &&
          parseBaseSchemaVersion(previousVersion).major === major);
      expect(outcome).toEqual(
        compatible ? worked("previous") : REFUSED_AS_NEWER,
      );
      if (!compatible) return;
      // And this release reads and writes what the previous one left behind.
      const after = await work(current, at, "current");
      expect(after).toEqual(worked("previous"));
      expect(after).toEqual(worked("current"));
    });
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
