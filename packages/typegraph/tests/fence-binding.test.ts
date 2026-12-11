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
  asNodeId,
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
import type { BackendCapabilities } from "../src/backend/types";
import { CompilerInvariantError, ConfigurationError } from "../src/errors";
import { branch } from "../src/graph-merge/branch";
import {
  applyMergePlanInTransaction,
  planMerge,
} from "../src/graph-merge/merge";
import { openProvenanceStore } from "../src/graph-merge/provenance-store";
import { unwrap } from "../src/graph-merge/result";
import { asBranchId } from "../src/graph-merge/types";
import { lockStoreWriteFence } from "../src/store/operations/write-fence-prelude";
import {
  executeGraphCommand,
  isKeyedGraphWriteLock,
  lockRecordedGraphWrite,
} from "../src/store/recorded-capture/clock";
import { withRootWrite } from "../src/store/statements";
import { requireDefined } from "../src/utils/presence";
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

const FENCE_TARGET_IMPORTERS: readonly Readonly<{
  file: string;
  reason: string;
  lane: string;
}>[] = [
  {
    file: "src/store/operations/autocommit-single-statement.ts",
    reason: "single-statement fence eligibility",
    lane: "W2b-early",
  },
  {
    file: "src/store/operations/node-row-locks.ts",
    reason: "node row lock session identity",
    lane: "B1b",
  },
  {
    file: "src/store/operations/write-transaction.ts",
    reason: "write transaction fence identity",
    lane: "O1-1",
  },
  {
    file: "src/store/recorded-capture/clock.ts",
    reason: "recorded command clock identity",
    lane: "base",
  },
  {
    file: "src/store/operations/composition-create.ts",
    reason: "deferred composition existence identity",
    lane: "B2a-c",
  },
  {
    file: "src/store/claims/composition-windows.ts",
    reason: "composition window verdict identity",
    lane: "B2a-c",
  },
];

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
  it("fence target importers match the exact grant", () => {
    expect(importersOf(["fenceTargetOf"])).toEqual(
      FENCE_TARGET_IMPORTERS.map((row) => row.file).toSorted(),
    );
  });

  it("every allowlisted file imports a resolver", () => {
    const importers = importersOf(["fenceTargetOf", "graphCommandPortOf"]);
    expect(importers).toEqual(
      expect.arrayContaining(FENCE_TARGET_IMPORTERS.map((row) => row.file)),
    );
  });

  it("graph command port resolution belongs to the recorded clock alone", () => {
    expect(importersOf(["graphCommandPortOf"])).toEqual([
      "src/store/recorded-capture/clock.ts",
    ]);
  });
});

describe("the bundled statement resolver", () => {
  it("is imported by bind.ts alone", () => {
    expect(importersOf(["statementMembers"])).toEqual([
      "src/backend/capabilities/bind.ts",
    ]);
  });
});

describe("a graph-write fence over a source without a command port", () => {
  it("acquires without a port and refuses the first command before another statement", async () => {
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

        const operation = enterTransactionOperation(portless);
        const lock = await lockRecordedGraphWrite(
          operation,
          "graph-a",
          undefined,
        );
        expect(executes).toBe(1);
        expect(isKeyedGraphWriteLock(lock)).toBe(true);
        const statementsAfterFence = logged.statements.length;

        expect(() =>
          executeGraphCommand(
            operation,
            {
              kind: "node.create",
              plan: {
                entity: "node",
                params: {
                  graphId: "graph-a",
                  kind: "FenceProbe",
                  id: "probe",
                  props: {},
                },
                idGenerated: true,
                mode: { kind: "ordinary" },
                claims: [],
                projections: [],
              },
            },
            { graphId: "graph-a", lock },
          ),
        ).toThrow(
          expect.objectContaining({
            name: CompilerInvariantError.name,
            message: expect.stringContaining(
              "has no graph command port",
            ) as unknown,
          }),
        );
        expect(logged.statements).toHaveLength(statementsAfterFence);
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
  return deriveBackend(backend, {
    capabilities: undeclaredWriteFence(backend.capabilities),
  });
}

function undeclaredWriteFence(
  capabilities: BackendCapabilities,
): BackendCapabilities {
  const { writeFence: _declared, ...undeclared } = capabilities;
  return undeclared;
}

/**
 * {@link withoutDeclaredWriteFence}, carried into every transaction the
 * backend opens: each transaction-scoped object a factory builds carries the
 * factory's own declared `writeFence`, so the root's removal alone never
 * reaches a statement issued inside a transaction. Each opener hands its
 * callback the transaction derived without it, which keeps the factory mark.
 */
function withoutDeclaredSessionWriteFence(backend: GraphBackend): GraphBackend {
  const schemaWriteTransaction = requireDefined(backend.schemaWriteTransaction);
  const commitSchemaVersionWithPreflight = requireDefined(
    backend.commitSchemaVersionWithPreflight,
  );
  const setActiveVersionWithPreflight = requireDefined(
    backend.setActiveVersionWithPreflight,
  );
  return deriveBackend(withoutDeclaredWriteFence(backend), {
    transaction: (fn, options) =>
      backend.transaction(
        (transaction) =>
          fn(
            deriveBackend(transaction, {
              capabilities: undeclaredWriteFence(transaction.capabilities),
            }),
          ),
        options,
      ),
    schemaWriteTransaction: (graphId, fn, options) =>
      schemaWriteTransaction(
        graphId,
        (transaction) =>
          fn(
            deriveBackend(transaction, {
              capabilities: undeclaredWriteFence(transaction.capabilities),
            }),
          ),
        options,
      ),
    commitSchemaVersionWithPreflight: (params, preflight) =>
      commitSchemaVersionWithPreflight(params, (transaction) =>
        preflight(
          deriveBackend(transaction, {
            capabilities: undeclaredWriteFence(transaction.capabilities),
          }),
        ),
      ),
    setActiveVersionWithPreflight: (params, preflight) =>
      setActiveVersionWithPreflight(params, (transaction) =>
        preflight(
          deriveBackend(transaction, {
            capabilities: undeclaredWriteFence(transaction.capabilities),
          }),
        ),
      ),
  });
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
  fixture: (backend: GraphBackend) => GraphBackend;
}>;

const IDENTITY_DDL_BACKENDS = [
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
] as const;

const IDENTITY_DDL_BACKEND_CASES: readonly IdentityDdlBackendCase[] =
  IDENTITY_DDL_BACKENDS.flatMap((backendCase) => [
    {
      ...backendCase,
      name: `${backendCase.name}, root writeFence removed`,
      fixture: (backend: GraphBackend) => withoutDeclaredWriteFence(backend),
    },
    {
      ...backendCase,
      name: `${backendCase.name}, every transaction's writeFence removed`,
      fixture: (backend: GraphBackend) =>
        withoutDeclaredSessionWriteFence(backend),
    },
  ]);

describe("the identity DDL lock of a schema transition", () => {
  it.each(IDENTITY_DDL_BACKEND_CASES)(
    "plans from the identity-bound decision ($name)",
    async ({ open, fixture: undeclare, identityDdlLocks: expectedLocks }) => {
      const logged = await open();
      try {
        const fixture = undeclare(logged.backend);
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

const MergedNode = defineNode("MergedNode", {
  schema: z.object({ name: z.string() }),
});

const MERGE_FENCE_GRAPH = defineGraph({
  id: "graph-merge-fence-binding",
  nodes: { MergedNode: { type: MergedNode } },
  edges: {},
});

const ENGINE_WRITER_SLOT = "SET graph_id = graph_id WHERE 0";

function writerSlotStatements(logged: LoggedBackend): number {
  return logged.statements.filter((statement) =>
    statement.query.includes(ENGINE_WRITER_SLOT),
  ).length;
}

describe("a graph-merge fence over transactions without a declared writeFence", () => {
  it("takes the engine writer slot before an adopted merge applies (SQLite)", async () => {
    const logged = createLoggedSqliteBackend();
    const branchBackends: GraphBackend[] = [];
    try {
      const fixture = withoutDeclaredSessionWriteFence(logged.backend);
      const [target] = await createStoreWithSchema(MERGE_FENCE_GRAPH, fixture, {
        revisionTracking: true,
      });
      await target.nodes.MergedNode.create({ name: "kept" }, { id: "kept" });
      const source = unwrap(
        await branch(
          target,
          () => {
            const { backend } = createLocalSqliteBackend();
            branchBackends.push(backend);
            return Promise.resolve(backend);
          },
          { id: asBranchId("merge-fence") },
        ),
      );
      await source.store.nodes.MergedNode.create(
        { name: "merged" },
        { id: "merged" },
      );
      const artifact = unwrap(await planMerge(target, [source]));
      logged.reset();

      await target.transaction(async (tx) => {
        expect(writerSlotStatements(logged)).toBe(0);
        await applyMergePlanInTransaction(target, tx, artifact);
      });

      expect(writerSlotStatements(logged)).toBeGreaterThan(0);
      expect(
        await target.nodes.MergedNode.getById(asNodeId("merged")),
      ).toBeDefined();
    } finally {
      for (const backend of branchBackends) await backend.close();
      await logged.close();
    }
  });

  it("drains unfenced row writers before claiming a provenance sidecar (PGlite)", async () => {
    const logged = await createLoggedPostgresBackend();
    try {
      const fixture = withoutDeclaredSessionWriteFence(logged.backend);
      logged.reset();

      await expect(
        openProvenanceStore(fixture, "graph-merge-fence-binding"),
      ).resolves.toBeDefined();

      expect(
        logged.statements
          .map((statement) => statement.query)
          .filter((query) => query.includes("LOCK TABLE")),
      ).toEqual([
        'LOCK TABLE "typegraph_nodes", "typegraph_edges" IN SHARE ROW EXCLUSIVE MODE',
      ]);
    } finally {
      await logged.close();
    }
  });
});
