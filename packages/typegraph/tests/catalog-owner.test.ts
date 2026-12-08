import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  assertCatalogAvailable,
  requireCatalog,
} from "../src/backend/capabilities/catalog";
import { deriveBackend } from "../src/backend/derive-backend";
import { createLocalPgliteBackend } from "../src/backend/postgres/pglite";
import { createLocalSqliteBackend } from "../src/backend/sqlite/local";
import { operationFacts } from "../src/backend/statements";
import type { GraphBackend } from "../src/backend/types";
import {
  enterOperation,
  openTransactionSession,
} from "../src/store/operation-scope";

const backends: GraphBackend[] = [];

function sqliteBackend(): Promise<GraphBackend> {
  return Promise.resolve(createLocalSqliteBackend().backend);
}

async function pgliteBackend(): Promise<GraphBackend> {
  const result = await createLocalPgliteBackend();
  return result.backend;
}

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(directory, entry.name);
    return (
      entry.isDirectory() ? sourceFiles(file)
      : entry.name.endsWith(".ts") ? [file]
      : []
    );
  });
}

afterEach(async () => {
  await Promise.all(backends.splice(0).map((backend) => backend.close()));
});

describe("catalog refusal owner", () => {
  it("spells CATALOG_UNAVAILABLE at one source site", () => {
    const sourceRoot = path.join(import.meta.dirname, "../src");
    const count = sourceFiles(sourceRoot)
      .map((file) => readFileSync(file, "utf8"))
      .join("\n")
      .matchAll(/"CATALOG_UNAVAILABLE"/g);
    expect([...count]).toHaveLength(1);
  });

  it.each([
    ["SQLite", sqliteBackend],
    ["PGlite", pgliteBackend],
  ])(
    "uses the same declaration and refusal on %s",
    async (_name, makeBackend) => {
      const backend = await makeBackend();
      backends.push(backend);

      expect(requireCatalog(backend, "x")).toBe(backend.catalog);
      await backend.transaction((transaction) => {
        const operation = enterOperation(
          openTransactionSession(transaction, "adopted"),
        );
        expect(assertCatalogAvailable(operation, "x")).toBe(
          operationFacts(operation).catalogIndexBehavior,
        );
        return Promise.resolve();
      });

      const withoutCatalog = deriveBackend(backend, { catalog: undefined });
      let operationError: unknown;
      await backend.transaction((transaction) => {
        const withoutCatalogTransaction = deriveBackend(transaction, {
          catalog: undefined,
        });
        const operation = enterOperation(
          openTransactionSession(withoutCatalogTransaction, "adopted"),
        );
        try {
          assertCatalogAvailable(operation, "x");
        } catch (error) {
          operationError = error;
        }
        return Promise.resolve();
      });
      let backendError: unknown;
      try {
        requireCatalog(withoutCatalog, "x");
      } catch (error) {
        backendError = error;
      }
      expect(operationError).toBeInstanceOf(Error);
      expect(backendError).toBeInstanceOf(Error);
      if (
        !(operationError instanceof Error) ||
        !(backendError instanceof Error)
      ) {
        throw new Error("Catalog refusal did not throw an Error");
      }
      expect("details" in operationError && operationError.details).toEqual({
        code: "CATALOG_UNAVAILABLE",
        operation: "x",
      });
      expect("details" in backendError && backendError.details).toEqual(
        "details" in operationError && operationError.details,
      );
    },
  );
});
