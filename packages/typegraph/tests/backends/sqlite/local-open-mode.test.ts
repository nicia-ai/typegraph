import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";

import { defineGraph, defineNode } from "../../../src";
import {
  createLocalSqliteBackend,
  type LocalSqliteBackendOptions,
} from "../../../src/backend/sqlite/local";
import { createLocalSqliteStore } from "../../../src/backend/sqlite/local-store";
import { ConfigurationError } from "../../../src/errors";

const Claim = defineNode("Claim", {
  schema: z.object({ text: z.string() }),
});

const graph = defineGraph({
  id: "local_open_mode",
  nodes: { Claim: { type: Claim } },
  edges: {},
});

type OpenOptions = Pick<LocalSqliteBackendOptions, "path" | "openMode">;

async function openBackend(options: OpenOptions): Promise<void> {
  const { backend } = createLocalSqliteBackend(options);
  await backend.close();
}

async function openStore(options: OpenOptions): Promise<void> {
  const store = await createLocalSqliteStore(graph, options);
  await store.close();
}

let directory: string;

beforeEach(async () => {
  directory = await mkdtemp(path.join(tmpdir(), "typegraph-open-mode-"));
});

afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

it("rejects invalid adoption cache options before creating a file", () => {
  const databasePath = path.join(directory, "invalid.db");
  expect(() =>
    createLocalSqliteBackend({
      path: databasePath,
      // @ts-expect-error -- exercise JavaScript callers.
      adoptionStatementCache: "invalid",
    }),
  ).toThrow(ConfigurationError);
  expect(existsSync(databasePath)).toBe(false);
});

describe.each([
  { entrypoint: "backend", open: openBackend, openMode: "existing" },
  { entrypoint: "store", open: openStore, openMode: "existing" },
  { entrypoint: "backend", open: openBackend, openMode: "read-only" },
  { entrypoint: "store", open: openStore, openMode: "read-only" },
] as const)(
  "local SQLite $entrypoint in $openMode mode",
  ({ open, openMode }) => {
    it.each(["absent.db", "absent-dir/graph.db"])(
      "refuses missing file %s without creating it",
      async (relativePath) => {
        const databasePath = path.join(directory, relativePath);
        const result = open({ path: databasePath, openMode });

        try {
          await expect(result).rejects.toBeInstanceOf(ConfigurationError);
          await expect(result).rejects.toMatchObject({
            details: {
              code: "LOCAL_SQLITE_DATABASE_NOT_FOUND",
              path: databasePath,
            },
          });
          await expect(result).rejects.toHaveProperty(
            "cause",
            expect.any(Error),
          );
        } finally {
          expect(existsSync(databasePath)).toBe(false);
        }
      },
    );

    it.each([
      {},
      { path: ":memory:" },
      { path: "" },
      { path: "  " },
      { path: " :memory: " },
      { path: "graph.db\0other" },
    ])("requires a valid file path with %j", async (options) => {
      const result = open({ ...options, openMode });
      await expect(result).rejects.toMatchObject({
        name: "ConfigurationError",
        details: { code: "LOCAL_SQLITE_OPEN_MODE_REQUIRES_FILE_PATH" },
      });
    });
  },
);

it("refuses an unknown open mode before creating a file", () => {
  const databasePath = path.join(directory, "invalid-mode.db");

  try {
    expect(() => {
      // @ts-expect-error Emulate JavaScript passing an unsupported mode.
      createLocalSqliteBackend({ path: databasePath, openMode: "invalid" });
    }).toThrow(
      expect.objectContaining({
        name: "ConfigurationError",
        details: {
          code: "LOCAL_SQLITE_INVALID_OPEN_MODE",
          openMode: "invalid",
        },
      }),
    );
  } finally {
    expect(existsSync(databasePath)).toBe(false);
  }
});

it("preserves the driver's open error when the path exists but is a directory", () => {
  expect(() =>
    createLocalSqliteBackend({ path: directory, openMode: "existing" }),
  ).toThrow(expect.objectContaining({ code: "SQLITE_CANTOPEN" }));
});

it("creates a file by default and reopens it for writes in existing mode", async () => {
  const databasePath = path.join(directory, "graph.db");
  const store = await createLocalSqliteStore(graph, { path: databasePath });
  try {
    await store.nodes.Claim.create({ text: "First claim" });
  } finally {
    await store.close();
  }

  const existing = await createLocalSqliteStore(graph, {
    path: databasePath,
    openMode: "existing",
  });
  try {
    expect(await existing.nodes.Claim.find()).toMatchObject([
      { text: "First claim" },
    ]);
    await existing.nodes.Claim.create({ text: "Second claim" });
    expect(await existing.nodes.Claim.find()).toHaveLength(2);
  } finally {
    await existing.close();
  }
});
