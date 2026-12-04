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
import { z } from "zod";

import {
  createStore,
  createStoreWithSchema,
  defineGraph,
  defineNode,
  type GraphBackend,
} from "../src";
import {
  isFirstPartyFactory,
  resolveWriteFencePlan,
  type WriteFencePlan,
  type WriteFenceTarget,
} from "../src/backend/capabilities/write-fence";
import {
  deriveBackend,
  projectBackendWithout,
} from "../src/backend/derive-backend";
import { createLocalSqliteBackend } from "../src/backend/sqlite/local";
import { operationFacts } from "../src/backend/statements";
import { CompilerInvariantError, ConfigurationError } from "../src/errors";
import { lockStoreWriteFence } from "../src/store/operations/write-fence-prelude";
import { lockRecordedGraphWrite } from "../src/store/recorded-capture/clock";
import { withRootWrite } from "../src/store/statements";
import {
  createLoggedPostgresBackend,
  createLoggedSqliteBackend,
  type LoggedBackend,
} from "./lock-fence-test-utils";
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

describe("the keyed source's way back", () => {
  it("is imported by statements.ts alone", () => {
    expect(importersOf(["unkeyedSource"])).toEqual([
      "src/backend/statements.ts",
    ]);
  });
});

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

const Probe = defineNode("Probe", {
  schema: z.object({ name: z.string() }),
});

const IDENTITY_BOUND_GRAPH = defineGraph({
  id: "identity-bound-facts",
  nodes: { Probe: { type: Probe } },
  edges: {},
});

/**
 * A backend the factory marked first-party, with its declared `writeFence`
 * removed: only the factory mark on this very object plans it fenced.
 */
function withoutDeclaredWriteFence(backend: GraphBackend): GraphBackend {
  const { writeFence: _declared, ...undeclared } = backend.capabilities;
  return deriveBackend(backend, { capabilities: undeclared });
}

/**
 * A plan as data: a keyed plan's statement builders are closures each
 * resolution builds afresh, so they compare by the statement they render.
 */
function renderedPlan(plan: WriteFencePlan): unknown {
  if (!("sql" in plan)) return plan;
  return { ...plan, sql: plan.sql.acquireKeyed("graph", "identity-bound") };
}

type IdentityBoundBackendCase = Readonly<{
  name: string;
  fencedKind: string;
  open: () => Promise<
    Readonly<{ backend: GraphBackend; close: () => Promise<void> }>
  >;
}>;

const IDENTITY_BOUND_BACKEND_CASES: readonly IdentityBoundBackendCase[] = [
  {
    name: "SQLite",
    fencedKind: "engine-serialized",
    open: () => {
      const { backend } = createLocalSqliteBackend();
      return Promise.resolve({ backend, close: () => backend.close() });
    },
  },
  {
    name: "PGlite",
    fencedKind: "lock",
    open: async () => {
      const logged = await createLoggedPostgresBackend();
      return { backend: logged.backend, close: () => logged.close() };
    },
  },
];

describe("an identity-bound write-fence decision read through the operation path", () => {
  it.each(IDENTITY_BOUND_BACKEND_CASES)(
    "is resolved on the backend the factory marked ($name)",
    async ({ open, fencedKind }) => {
      const { backend, close } = await open();
      try {
        const fixture = withoutDeclaredWriteFence(backend);
        const store = createStore(IDENTITY_BOUND_GRAPH, fixture);

        const observed = await withRootWrite(store, (operation) => {
          const facts = operationFacts(operation);
          return Promise.resolve({
            writeFencePlan: facts.writeFencePlan,
            firstPartyFactory: facts.firstPartyFactory,
          });
        });

        expect({
          writeFencePlan: renderedPlan(observed.writeFencePlan),
          firstPartyFactory: observed.firstPartyFactory,
        }).toEqual({
          writeFencePlan: renderedPlan(resolveWriteFencePlan(fixture)),
          firstPartyFactory: true,
        });
        expect({
          declared: fixture.capabilities.writeFence,
          kind: observed.writeFencePlan.kind,
        }).toEqual({ declared: undefined, kind: fencedKind });
      } finally {
        await close();
      }
    },
  );

  it("refuses a facts view that reached an identity test past the type", async () => {
    const { backend } = createLocalSqliteBackend();
    try {
      const store = createStore(
        IDENTITY_BOUND_GRAPH,
        withoutDeclaredWriteFence(backend),
      );
      await withRootWrite(store, (operation) => {
        // A facts view typed as the plan's structural target: the shape a
        // facts-only `Pick` parameter hands an identity test.
        const facts: WriteFenceTarget = operationFacts(operation);
        expect(() => resolveWriteFencePlan(facts)).toThrow(
          expect.objectContaining({
            name: CompilerInvariantError.name,
            message:
              "resolveWriteFencePlan tests backend identity and was handed a facts view.",
          }),
        );
        expect(() => isFirstPartyFactory(facts)).toThrow(
          expect.objectContaining({
            name: CompilerInvariantError.name,
            message:
              "isFirstPartyFactory tests backend identity and was handed a facts view.",
          }),
        );
        return Promise.resolve();
      });
    } finally {
      await backend.close();
    }
  });
});

const IDENTITY_DDL_LOCK_KEY = "typegraph:identity-ddl";

const IdentityMember = defineNode("IdentityMember", {
  schema: z.object({ name: z.string() }),
});

const IDENTITY_DDL_GRAPH = defineGraph({
  id: "identity-ddl-fence-binding",
  nodes: { IdentityMember: { type: IdentityMember } },
  edges: {},
  identity: { sameIdAcrossKinds: "fold" },
});

function identityDdlLocks(logged: LoggedBackend): number {
  return logged.statements.filter(
    (statement) =>
      statement.query.includes("pg_advisory_xact_lock") &&
      (statement.query.includes(IDENTITY_DDL_LOCK_KEY) ||
        statement.params.includes(IDENTITY_DDL_LOCK_KEY)),
  ).length;
}

type IdentityDdlBackendCase = Readonly<{
  name: string;
  identityDdlLocks: number;
  open: () => Promise<LoggedBackend>;
}>;

const IDENTITY_DDL_BACKEND_CASES: readonly IdentityDdlBackendCase[] = [
  {
    name: "SQLite",
    identityDdlLocks: 0,
    open: () => Promise.resolve(createLoggedSqliteBackend()),
  },
  {
    name: "PGlite",
    identityDdlLocks: 1,
    open: () => createLoggedPostgresBackend(),
  },
];

describe("the identity DDL lock of a schema transition", () => {
  it.each(IDENTITY_DDL_BACKEND_CASES)(
    "plans from the identity-bound decision ($name)",
    async ({ open, identityDdlLocks: expectedLocks }) => {
      const logged = await open();
      try {
        const fixture = withoutDeclaredWriteFence(logged.backend);
        const [seeded] = await createStoreWithSchema(
          IDENTITY_DDL_GRAPH,
          fixture,
        );
        const alice = await seeded.nodes.IdentityMember.create(
          { name: "Alice" },
          { id: "alice" },
        );
        const bob = await seeded.nodes.IdentityMember.create(
          { name: "Bob" },
          { id: "bob" },
        );
        await seeded.identity.assertDifferent(alice, bob);
        // A live separation the relation no longer holds: reopening owes the
        // derived relation, which the transition creates under the lock.
        await logged.execRaw("DROP TABLE typegraph_identity_separation");
        logged.reset();

        await expect(
          createStoreWithSchema(IDENTITY_DDL_GRAPH, fixture),
        ).resolves.toBeDefined();
        expect(identityDdlLocks(logged)).toBe(expectedLocks);
      } finally {
        await logged.close();
      }
    },
  );
});
