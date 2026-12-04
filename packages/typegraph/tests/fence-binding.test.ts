/**
 * The fence seam's bindings: which modules may resolve a source's fence
 * target and command port, and what a fence does with a source that cannot
 * honor it.
 *
 * The importer scan parses each module with the TypeScript AST, so a mention
 * in a doc comment is not an import.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import ts from "typescript";
import { describe, expect, it } from "vitest";

import {
  isFirstPartyFactory,
  resolveWriteFencePlan,
} from "../src/backend/capabilities/write-fence";
import {
  deriveBackend,
  projectBackendWithout,
} from "../src/backend/derive-backend";
import { createLocalSqliteBackend } from "../src/backend/sqlite/local";
import { CompilerInvariantError, ConfigurationError } from "../src/errors";
import { lockStoreWriteFence } from "../src/store/operations/write-fence-prelude";
import { lockRecordedGraphWrite } from "../src/store/recorded-capture/clock";
import { createLoggedPostgresBackend } from "./lock-fence-test-utils";
import { enterTransactionOperation } from "./test-utils";

const SOURCE_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../src",
);
const PACKAGE_ROOT = path.dirname(SOURCE_ROOT);

function sourceFiles(directory: string): readonly string[] {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) return sourceFiles(entryPath);
    return entry.name.endsWith(".ts") ? [entryPath] : [];
  });
}

function importedNames(file: string): ReadonlySet<string> {
  const source = ts.createSourceFile(
    file,
    fs.readFileSync(file, "utf8"),
    ts.ScriptTarget.Latest,
    true,
  );
  const names = new Set<string>();
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement)) continue;
    const bindings = statement.importClause?.namedBindings;
    if (bindings === undefined || !ts.isNamedImports(bindings)) continue;
    for (const element of bindings.elements) {
      names.add((element.propertyName ?? element.name).text);
    }
  }
  return names;
}

function importersOf(names: readonly string[]): readonly string[] {
  return sourceFiles(SOURCE_ROOT)
    .filter((file) => {
      const imported = importedNames(file);
      return names.some((name) => imported.has(name));
    })
    .map((file) => path.relative(PACKAGE_ROOT, file).split(path.sep).join("/"))
    .toSorted();
}

describe("the fence seam's resolvers", () => {
  it("are imported by clock.ts alone", () => {
    expect(importersOf(["fenceTargetOf", "graphCommandPortOf"])).toEqual([
      "src/store/recorded-capture/clock.ts",
    ]);
  });
});

describe("a graph-write fence over a source without a command port", () => {
  it("is refused before any statement", async () => {
    const logged = await createLoggedPostgresBackend();
    try {
      await logged.backend.transaction(async (transaction) => {
        let executes = 0;
        const portless = projectBackendWithout(
          deriveBackend(transaction, {
            execute: (query) => {
              executes += 1;
              return transaction.execute(query);
            },
          }),
          ["commands"],
        );
        logged.reset();

        await expect(
          lockRecordedGraphWrite(
            enterTransactionOperation(portless),
            "graph-a",
            undefined,
          ),
        ).rejects.toThrow(
          expect.objectContaining({
            name: CompilerInvariantError.name,
            message: expect.stringContaining(
              "has no graph command port",
            ) as unknown,
          }),
        );
        expect({ executes, statements: logged.statements.length }).toEqual({
          executes: 0,
          statements: 0,
        });
      });
    } finally {
      await logged.close();
    }
  });
});

describe("the write-fence plan of a first-party factory backend with no declared writeFence", () => {
  it("is its dialect's fenced mode when reached through the operation path", async () => {
    const { backend } = createLocalSqliteBackend();
    try {
      await backend.transaction(async (transaction) => {
        const { writeFence: _declared, ...undeclared } =
          transaction.capabilities;
        const firstPartyUndeclared = deriveBackend(transaction, {
          capabilities: undeclared,
        });
        expect({
          declared: firstPartyUndeclared.capabilities.writeFence,
          firstParty: isFirstPartyFactory(firstPartyUndeclared),
          plan: resolveWriteFencePlan(firstPartyUndeclared).kind,
        }).toEqual({
          declared: undefined,
          firstParty: true,
          plan: "engine-serialized",
        });

        // A fresh-snapshot write fence admits an engine-serialized plan with
        // no coordination. A plan read off anything but the backend the
        // factory marked resolves `unfenced`, and the fence refuses.
        await lockStoreWriteFence(
          enterTransactionOperation(firstPartyUndeclared),
          {
            graphId: "first-party-plan",
            schemaVersion: undefined,
            graphLock: "required",
            requireFreshSnapshot: true,
            freshSnapshotError: (isolation) =>
              new ConfigurationError("no fresh snapshot", { isolation }),
            staleSchemaError: (cause) => cause,
          },
        );
      });
    } finally {
      await backend.close();
    }
  });
});
