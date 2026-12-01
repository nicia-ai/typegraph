import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { type Client, createClient, type InStatement } from "@libsql/client";
import Database from "better-sqlite3";
import { drizzle as drizzleBetter } from "drizzle-orm/better-sqlite3";
import { drizzle as drizzleLibsql } from "drizzle-orm/libsql";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  ConfigurationError,
  createAdapterStoreWithSchema,
  createStore,
  createStoreWithSchema,
  defineGraph,
  defineNode,
  ReadSetChangedError,
} from "../src";
import { deriveBackend } from "../src/backend/derive-backend";
import {
  createSqliteBackend,
  generateSqliteMigrationSQL,
} from "../src/backend/sqlite";
import { createLibsqlBackend } from "../src/backend/sqlite/libsql";
import { requireDefined } from "../src/utils/presence";

const Fact = defineNode("Fact", { schema: z.object({ label: z.string() }) });
const graph = defineGraph({
  id: "read_set_freshness",
  nodes: { Fact: { type: Fact } },
  edges: {},
});
const scope = [{ nodeKind: "Fact" }] as const;

async function observeAssertion(
  assertUnchanged: () => Promise<void>,
  statements: readonly unknown[],
): Promise<Readonly<{ refusal: unknown; dispatched: number }>> {
  const before = statements.length;
  const refusal = await assertUnchanged().catch((error: unknown) => error);
  return { refusal, dispatched: statements.length - before };
}

function expectUnprovenSnapshot(
  observed: Awaited<ReturnType<typeof observeAssertion>>,
): void {
  const { refusal, dispatched } = observed;
  expect(dispatched).toBe(0);
  if (!(refusal instanceof ConfigurationError))
    throw new Error("Expected a typed freshness refusal", { cause: refusal });
  expect(refusal.suggestion).toContain("store.transaction()");
  expect(refusal.details).toMatchObject({
    code: "READ_SET_SNAPSHOT_NOT_WRITE_FENCED",
    graphId: graph.id,
  });
}

function runInTemporaryDatabase(
  test: (databaseFile: string) => Promise<void>,
): () => Promise<void> {
  return async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "typegraph-freshness-"));
    try {
      await test(path.join(directory, "db.sqlite"));
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  };
}

describe("adopted SQLite read-set freshness", () => {
  it(
    "better-sqlite3 refuses without SQL and reuses the original client",
    runInTemporaryDatabase(async (file) => {
      const statements: unknown[] = [];
      const owner = new Database(file, {
        verbose: (statement: unknown) => {
          statements.push(statement);
        },
      });
      const other = new Database(file);
      try {
        owner.pragma("journal_mode = WAL");
        owner.exec(generateSqliteMigrationSQL());
        const ownerDb = drizzleBetter(owner);
        const ownerBackend = createSqliteBackend(ownerDb, {
          executionProfile: { isSync: true },
        });
        const [store] = await createAdapterStoreWithSchema(
          graph,
          ownerBackend,
          {
            history: true,
          },
        );
        const [writer] = await createStoreWithSchema(
          graph,
          createSqliteBackend(drizzleBetter(other), {
            executionProfile: { isSync: true },
          }),
          { history: true },
        );
        const fact = await store.nodes.Fact.create({ label: "first" });
        const anchor = requireDefined(await store.lineageRevisionNow());

        owner.exec("BEGIN DEFERRED");
        try {
          const { result: stale } = await store.withRecordedTransaction(
            ownerDb,
            async (tx) => {
              const snapshot = await tx.nodes.Fact.getById(fact.id);
              assert.equal(snapshot?.label, "first");
              await writer.nodes.Fact.update(fact.id, { label: "second" });
              return observeAssertion(
                () => tx.assertUnchangedSince(anchor, scope),
                statements,
              );
            },
          );
          expectUnprovenSnapshot(stale);
          // A custom GraphBackend can invoke a "transaction" callback on
          // the already-open reader. Store-managed state is no engine proof.
          const custom = createStore(
            graph,
            deriveBackend(ownerBackend, {
              transaction: (run) => run(ownerBackend.adoptTransaction(ownerDb)),
            }),
            { history: true },
          );
          const observed = await custom.transaction((tx) =>
            observeAssertion(
              () => tx.assertUnchangedSince(anchor, scope),
              statements,
            ),
          );
          expectUnprovenSnapshot(observed);
        } finally {
          if (owner.inTransaction) owner.exec("ROLLBACK");
        }
        await expect(
          store.transaction((tx) => tx.assertUnchangedSince(anchor, scope)),
        ).rejects.toBeInstanceOf(ReadSetChangedError);
        const current = requireDefined(await store.lineageRevisionNow());
        await store.transaction((tx) =>
          tx.assertUnchangedSince(current, scope),
        );
        await ownerBackend.transactionWithNative((_target, native) =>
          store.withRecordedTransaction(native, (tx) =>
            tx.assertUnchangedSince(current, scope),
          ),
        );
        owner.exec("BEGIN IMMEDIATE");
        try {
          const { result } = await store.withRecordedTransaction(
            ownerDb,
            (tx) => tx.nodes.Fact.getById(fact.id),
          );
          expect(result?.label).toBe("second");
        } finally {
          if (owner.inTransaction) owner.exec("ROLLBACK");
        }
        expect(await store.nodes.Fact.getById(fact.id)).toHaveProperty(
          "label",
          "second",
        );
      } finally {
        other.close();
        owner.close();
      }
    }),
  );

  it(
    "libSQL refuses without SQL and reuses the original client",
    runInTemporaryDatabase(async (file) => {
      const url = `file:${file}`;
      const owner = createClient({ url });
      const other = createClient({ url });
      try {
        await owner.execute("PRAGMA journal_mode = WAL");
        const { backend: ownerBackend, db } = await createLibsqlBackend(owner);
        const [store] = await createAdapterStoreWithSchema(
          graph,
          ownerBackend,
          { history: true },
        );
        const { backend: writerBackend } = await createLibsqlBackend(other);
        const [writer] = await createStoreWithSchema(graph, writerBackend, {
          history: true,
        });
        const fact = await store.nodes.Fact.create({ label: "first" });
        const anchor = requireDefined(await store.lineageRevisionNow());

        // Drizzle's libSQL opener ignores "deferred". Wrap the client's real
        // pinned transaction so both the first read and assertion use it.
        const deferred = await owner.transaction("deferred");
        try {
          const statements: InStatement[] = [];
          const deferredDb = drizzleLibsql({
            execute: (statement: InStatement) => {
              statements.push(statement);
              return deferred.execute(statement);
            },
            batch: (batch: InStatement[]) => {
              statements.push(...batch);
              return deferred.batch(batch);
            },
          } as unknown as Client);
          const { result: stale } = await store.withRecordedTransaction(
            deferredDb,
            async (tx) => {
              const snapshot = await tx.nodes.Fact.getById(fact.id);
              assert.equal(snapshot?.label, "first");
              await writer.nodes.Fact.update(fact.id, { label: "second" });
              return observeAssertion(
                () => tx.assertUnchangedSince(anchor, scope),
                statements,
              );
            },
          );
          expectUnprovenSnapshot(stale);
        } finally {
          try {
            if (!deferred.closed) await deferred.rollback();
          } finally {
            deferred.close();
          }
        }

        await expect(
          store.transaction((tx) => tx.assertUnchangedSince(anchor, scope)),
        ).rejects.toBeInstanceOf(ReadSetChangedError);
        const current = requireDefined(await store.lineageRevisionNow());
        await store.transaction((tx) =>
          tx.assertUnchangedSince(current, scope),
        );
        const { result } = await db.transaction((native) =>
          store.withRecordedTransaction(native, (tx) =>
            tx.nodes.Fact.getById(fact.id),
          ),
        );
        expect(result?.label).toBe("second");
        expect(await store.nodes.Fact.getById(fact.id)).toHaveProperty(
          "label",
          "second",
        );
      } finally {
        other.close();
        owner.close();
      }
    }),
  );
});
