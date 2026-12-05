/**
 * I-tail-a oracles:
 * - I-tail-O-facade: identity reads and mutations inside `store.transaction` and
 *   through `withOverrides(operation, { execute: record }, "restate")` reach
 *   the entered transaction/overlay backend, never the Store's root.
 */
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";

import { defineGraph, defineNode, type GraphBackend } from "../src";
import { deriveBackend } from "../src/backend/derive-backend";
import { createLocalPgliteBackend } from "../src/backend/postgres/pglite";
import { createLocalSqliteBackend } from "../src/backend/sqlite/local";
import { withOverrides } from "../src/backend/statements";
import type { AdapterBackend, TransactionBackend } from "../src/backend/types";
import { createIdentityFacade } from "../src/identity/service-facade";
import { createSqlSchema } from "../src/query/compiler/schema";
import { renderPostgres, type SqlFragment } from "../src/query/sql-fragment";
import type {
  CompiledRowsSql,
  CompiledStatementSql,
} from "../src/query/sql-intent";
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
          scope: openTransactionSession(overlaid.backend),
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
