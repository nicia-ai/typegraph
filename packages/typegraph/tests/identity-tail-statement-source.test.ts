/**
 * I-tail-a oracles:
 * - I-tail-O-facade: identity reads and mutations inside `store.transaction` and
 *   through `withOverrides(operation, { execute: record }, "restate")` reach
 *   the entered transaction/overlay backend, never the Store's root.
 * - I-tail-O-root: each converted root-arm family in `schema-transition.ts`
 *   (provisioning and kind-cascade probe) sends its statements through
 *   `withBackendRead` / `withBackendWrite` to the same root backend as BASE.
 */
import { readFileSync } from "node:fs";
import path from "node:path";

import ts from "typescript";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";

import { defineGraph, defineNode, type GraphBackend } from "../src";
import { deriveBackend } from "../src/backend/derive-backend";
import { createLocalPgliteBackend } from "../src/backend/postgres/pglite";
import { createLocalSqliteBackend } from "../src/backend/sqlite/local";
import { withOverrides } from "../src/backend/statements";
import type { AdapterBackend, TransactionBackend } from "../src/backend/types";
import {
  ensureIdentitySchemaStorage,
  identityKindCascadeNeeded,
} from "../src/identity/schema-transition";
import { createIdentityFacade } from "../src/identity/service-facade";
import { createSqlSchema } from "../src/query/compiler/schema";
import { renderPostgres, type SqlFragment } from "../src/query/sql-fragment";
import type {
  CompiledRowsSql,
  CompiledStatementSql,
} from "../src/query/sql-intent";
import { buildKindRegistry } from "../src/registry/builders";
import { openTransactionSession } from "../src/store/operation-scope";
import { storeRuntime } from "../src/store/runtime-port";
import { requireDefined } from "../src/utils/presence";
import {
  createInitializedStore,
  enterTransactionOperation,
} from "./test-utils";

const GRAPH_ID = "identity_tail_statement_source";

type Engine = "sqlite" | "pglite";
const ENGINES: readonly Engine[] = ["sqlite", "pglite"];

const openBackends: GraphBackend[] = [];
afterEach(async () => {
  await Promise.all(openBackends.splice(0).map((backend) => backend.close()));
});

async function openBackend(engine: Engine): Promise<GraphBackend> {
  const local =
    engine === "sqlite" ?
      createLocalSqliteBackend()
    : await createLocalPgliteBackend({ vector: false });
  openBackends.push(local.backend);
  return local.backend;
}

const Person = defineNode("Person", {
  schema: z.object({ name: z.string() }),
});

const identityGraph = defineGraph({
  id: GRAPH_ID,
  nodes: { Person: { type: Person } },
  edges: {},
  identity: { sameIdAcrossKinds: "fold" },
});

type Receiver = "root" | "transaction";
type RecordedStatement = Readonly<{ receiver: Receiver; text: string }>;

function statementText(query: SqlFragment): string {
  const rendered = renderPostgres(query);
  return [rendered.sql, ...rendered.params.map(String)].join(" ");
}

function statementRecorders(
  base: Pick<TransactionBackend, "execute" | "executeStatement">,
  receiver: Receiver,
  log: RecordedStatement[],
): Pick<TransactionBackend, "execute" | "executeStatement"> {
  const executeStatement = requireDefined(base.executeStatement);
  return {
    execute: <T>(query: CompiledRowsSql): Promise<readonly T[]> => {
      log.push({ receiver, text: statementText(query) });
      return base.execute<T>(query);
    },
    executeStatement: (query: CompiledStatementSql): Promise<void> => {
      log.push({ receiver, text: statementText(query) });
      return executeStatement(query);
    },
  };
}

function recordingStoreBackend<TNative>(
  base: AdapterBackend<TNative>,
): Readonly<{
  backend: GraphBackend;
  log: RecordedStatement[];
}> {
  const log: RecordedStatement[] = [];
  const backend = deriveBackend(base, {
    ...statementRecorders(base, "root", log),
    transaction: (fn, options) =>
      base.transaction(
        (transaction) =>
          fn(
            deriveBackend(
              transaction,
              statementRecorders(transaction, "transaction", log),
            ),
          ),
        options,
      ),
    transactionWithNative: (fn, options) =>
      base.transactionWithNative(
        (transaction, nativeTransaction) =>
          fn(
            deriveBackend(
              transaction,
              statementRecorders(transaction, "transaction", log),
            ),
            nativeTransaction,
          ),
        options,
      ),
  });
  return { backend, log };
}

async function openRecordingBackend(engine: Engine): Promise<
  Readonly<{
    backend: GraphBackend;
    log: RecordedStatement[];
  }>
> {
  if (engine === "sqlite") {
    const local = createLocalSqliteBackend();
    openBackends.push(local.backend);
    return recordingStoreBackend(local.backend);
  }
  const local = await createLocalPgliteBackend({ vector: false });
  openBackends.push(local.backend);
  return recordingStoreBackend(local.backend);
}

describe("I-tail-O-facade: identity facade reads and mutations route through the entered operation", () => {
  it.each(ENGINES)(
    "%s: identity read and mutation inside store.transaction reach the transaction backend, never the root",
    async (engine) => {
      const recorder = await openRecordingBackend(engine);
      const store = await createInitializedStore(
        identityGraph,
        recorder.backend,
      );
      const alice = await store.nodes.Person.create({ name: "Alice" });
      const bob = await store.nodes.Person.create({ name: "Bob" });
      const tables = createSqlSchema(recorder.backend.tableNames).tables;
      const isIdentitySql = (text: string): boolean =>
        text.includes(tables.identityAssertions) ||
        text.includes(tables.identityClosure) ||
        text.includes(tables.identitySeparation);

      recorder.log.length = 0;

      await store.transaction(async (tx) => {
        await tx.identity.assertSame(alice, bob);
        const mutationLog = [...recorder.log];
        recorder.log.length = 0;

        const members = await tx.identity.membersOf(alice);
        expect(members).toHaveLength(2);
        const readLog = [...recorder.log];

        expect({
          mutationOnRoot: mutationLog.filter(
            (entry) => entry.receiver === "root" && isIdentitySql(entry.text),
          ).length,
          mutationOnTransaction: mutationLog.some(
            (entry) =>
              entry.receiver === "transaction" && isIdentitySql(entry.text),
          ),
          readOnRoot: readLog.filter(
            (entry) => entry.receiver === "root" && isIdentitySql(entry.text),
          ).length,
          readOnTransaction: readLog.some(
            (entry) =>
              entry.receiver === "transaction" && isIdentitySql(entry.text),
          ),
        }).toEqual({
          mutationOnRoot: 0,
          mutationOnTransaction: true,
          readOnRoot: 0,
          readOnTransaction: true,
        });
      });
    },
  );

  it.each(ENGINES)(
    "%s: identity read and mutation record on a withOverrides(operation, { execute }, 'restate') overlay",
    async (engine) => {
      const base = await openBackend(engine);
      const store = await createInitializedStore(identityGraph, base);
      const alice = await store.nodes.Person.create({ name: "Alice" });
      const bob = await store.nodes.Person.create({ name: "Bob" });
      const tables = createSqlSchema(base.tableNames).tables;
      const isIdentitySql = (query: CompiledRowsSql): boolean => {
        const text = statementText(query);
        return (
          text.includes(tables.identityAssertions) ||
          text.includes(tables.identityClosure) ||
          text.includes(tables.identitySeparation)
        );
      };

      const rootContext = storeRuntime(store).identityContext();
      const recordedOnMutation: CompiledRowsSql[] = [];
      const recordedOnRead: CompiledRowsSql[] = [];
      let activeBucket: CompiledRowsSql[] = recordedOnMutation;

      await base.transaction(async (transaction) => {
        const operation = enterTransactionOperation(transaction);
        const overlaid = withOverrides(
          operation,
          {
            execute: (next, query) => {
              activeBucket.push(query);
              return next(query);
            },
          },
          "restate",
        );
        const facade = createIdentityFacade({
          context: rootContext,
          scope: openTransactionSession(overlaid.backend, "adopted"),
          callContext: (target) => ({ ...rootContext, backend: target }),
        });

        activeBucket = recordedOnMutation;
        await facade.assertSame(alice, bob);

        activeBucket = recordedOnRead;
        const members = await facade.membersOf(alice);
        expect(members).toHaveLength(2);
      });

      expect({
        mutationRecordedOnOverlay: recordedOnMutation.some((query) =>
          isIdentitySql(query),
        ),
        readRecordedOnOverlay: recordedOnRead.some((query) =>
          isIdentitySql(query),
        ),
      }).toEqual({
        mutationRecordedOnOverlay: true,
        readRecordedOnOverlay: true,
      });
    },
  );
});

const CONVERTED_ROOT_ARM_FUNCTIONS = new Set([
  "ensureIdentitySchemaStorage",
  "provisioningForCommit",
  "provisionDerivedRelations",
  "identityKindCascadeNeeded",
]);

const ROOT_STATEMENT_CALLS = new Set([
  "dispatch",
  "hasStatement",
  "separationRebuildRequired",
  "hasAssertionsTouchingKinds",
]);

function directRootBackendCallsInSchemaTransition(): readonly string[] {
  const filePath = path.resolve(
    import.meta.dirname,
    "../src/identity/schema-transition.ts",
  );
  const sourceFile = ts.createSourceFile(
    filePath,
    readFileSync(filePath, "utf8"),
    ts.ScriptTarget.Latest,
    true,
  );
  const directCalls: string[] = [];
  const visitFunction = (functionName: string, node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      ROOT_STATEMENT_CALLS.has(node.expression.text) &&
      node.arguments.length > 0 &&
      node.arguments[0]?.getText(sourceFile) === "backend"
    ) {
      const { line } = sourceFile.getLineAndCharacterOfPosition(
        node.getStart(sourceFile),
      );
      directCalls.push(
        `${functionName}:${String(line + 1)} ${node.expression.text}(backend, ...)`,
      );
    }
    ts.forEachChild(node, (child) => {
      visitFunction(functionName, child);
    });
  };
  for (const statement of sourceFile.statements) {
    if (
      ts.isFunctionDeclaration(statement) &&
      statement.name !== undefined &&
      CONVERTED_ROOT_ARM_FUNCTIONS.has(statement.name.text)
    ) {
      visitFunction(statement.name.text, statement);
    }
  }
  return directCalls;
}

describe("I-tail-O-root: schema-transition root arms route through withBackendRead / withBackendWrite", () => {
  it("routes every root-arm dispatch/hasStatement in schema-transition.ts through a backend bracket", () => {
    expect(directRootBackendCallsInSchemaTransition()).toEqual([]);
  });

  it.each(ENGINES)(
    "%s: provisioning root arms reach the wrapped root backend through the brackets",
    async (engine) => {
      const base = await openBackend(engine);
      const schema = createSqlSchema(base.tableNames);
      const registry = buildKindRegistry(identityGraph);
      const calls: string[] = [];
      const baseEnsure = requireDefined(base.ensureIdentityTables);
      const baseDdl = requireDefined(base.identityTableDdl);
      let reportSeparationMissing = false;

      const wrapped = deriveBackend(base, {
        ensureIdentityTables: (tables, options) => {
          calls.push(
            `ensureIdentityTables:${String(options.provisionMissing)}`,
          );
          if (reportSeparationMissing && !options.provisionMissing) {
            return Promise.resolve(["identitySeparation"]);
          }
          return baseEnsure(tables, options);
        },
        identityTableDdl: (tables) => {
          calls.push("identityTableDdl");
          return baseDdl(tables);
        },
        execute: <T>(query: CompiledRowsSql): Promise<readonly T[]> => {
          calls.push("execute");
          return base.execute<T>(query);
        },
      });

      const enableOutcome = await ensureIdentitySchemaStorage(wrapped, schema, {
        graphId: GRAPH_ID,
        enablement: true,
        registry,
      });
      expect(enableOutcome).toEqual({ provisionInCommit: [] });
      expect(calls).toEqual(["ensureIdentityTables:true"]);

      calls.length = 0;
      reportSeparationMissing = true;
      const upgradeOutcome = await ensureIdentitySchemaStorage(
        wrapped,
        schema,
        {
          graphId: GRAPH_ID,
          enablement: false,
          registry,
        },
      );
      expect(upgradeOutcome.provisionInCommit.length).toBeGreaterThan(0);
      expect(calls).toContain("ensureIdentityTables:false");
      expect(calls).toContain("execute");
      expect(calls).toContain("identityTableDdl");
    },
  );

  it.each(ENGINES)(
    "%s: kind-cascade probe root arms reach the wrapped root backend through withBackendRead",
    async (engine) => {
      const base = await openBackend(engine);
      const store = await createInitializedStore(identityGraph, base);
      const alice = await store.nodes.Person.create({ name: "Alice" });
      const bob = await store.nodes.Person.create({ name: "Bob" });
      await store.identity.assertSame(alice, bob);

      const schema = createSqlSchema(base.tableNames);
      const calls: string[] = [];
      const baseEnsure = requireDefined(base.ensureIdentityTables);
      const wrapped = deriveBackend(base, {
        ensureIdentityTables: (tables, options) => {
          calls.push(
            `ensureIdentityTables:${String(options.provisionMissing)}`,
          );
          return baseEnsure(tables, options);
        },
        execute: <T>(query: CompiledRowsSql): Promise<readonly T[]> => {
          calls.push("execute");
          return base.execute<T>(query);
        },
      });

      const needed = await identityKindCascadeNeeded(
        wrapped,
        schema,
        GRAPH_ID,
        ["Person"],
      );
      expect(needed).toBe(true);
      expect(calls).toEqual(["ensureIdentityTables:false", "execute"]);
    },
  );
});
