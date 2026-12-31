/**
 * The pg_trgm prerequisite is database-global, unlike the per-index build
 * claims held by materializeIndexes. Verify the PostgreSQL backend fences the
 * extension install on one transaction-bound connection without a live server.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";

import { type FenceSql } from "../src/backend/capabilities/write-fence";
import { deriveBackend } from "../src/backend/derive-backend";
import {
  createSqlBackend,
  deriveEngineProfile,
} from "../src/backend/drizzle/engine";
import { type AnyPgDatabase } from "../src/backend/drizzle/execution/postgres-execution";
import {
  buildPostgresEngineProfile,
  createPostgresBackend,
} from "../src/backend/drizzle/postgres";
import {
  type BackendCatalogProbes,
  type GraphBackend,
} from "../src/backend/types";
import { defineGraph } from "../src/core/define-graph";
import { defineNode } from "../src/core/node";
import { defineNodeIndex } from "../src/indexes";
import {
  sql as portableSql,
  type SqlFragment,
} from "../src/query/sql-fragment";
import { createStore, createStoreWithSchema } from "../src/store/store";
import { requireDefined } from "../src/utils/presence";
import { createTestBackend } from "./test-utils";

/**
 * Renders one Drizzle `SQL` chunk to text. `sql\`...\`` (drizzle-orm's own
 * tag) embeds a literal template segment as a bare `StringChunk` — `.value`
 * IS the string array — but `toDrizzleSql`'s conversion of a portable
 * `SqlFragment` builds each text segment via `drizzleSql.raw(...)`, which
 * wraps that same `StringChunk` inside its own nested `SQL` object. This
 * recurses through that nesting so both shapes flatten to the same text; a
 * `Param` chunk has no `queryChunks` and falls through to its bound value.
 */
function chunkText(chunk: unknown): string {
  const nested = (chunk as { queryChunks?: readonly unknown[] }).queryChunks;
  if (Array.isArray(nested)) {
    return nested.map((inner) => chunkText(inner)).join("");
  }
  const value = (chunk as { value?: unknown }).value;
  return Array.isArray(value) ? value.join("") : String(value ?? chunk);
}

function statementText(statement: unknown): string {
  const chunks =
    (statement as { queryChunks?: readonly unknown[] }).queryChunks ?? [];
  return chunks.map((chunk) => chunkText(chunk)).join("");
}

/**
 * A Drizzle-shaped `execute`: like PgRaw, the statement `run` performs starts
 * when the returned query's own `execute` is called.
 */
function lazyExecute(
  run: (statement: unknown) => Promise<Readonly<{ rows: readonly unknown[] }>>,
): (statement: unknown) => Readonly<{
  execute: () => Promise<Readonly<{ rows: readonly unknown[] }>>;
}> {
  return (statement) => ({ execute: () => run(statement) });
}

function stubTransactionalDatabase(): Readonly<{
  db: AnyPgDatabase;
  statements: readonly string[];
}> {
  const statements: string[] = [];
  const transaction = {
    execute: lazyExecute(
      (statement: unknown): Promise<Readonly<{ rows: readonly unknown[] }>> => {
        statements.push(statementText(statement));
        return Promise.resolve({ rows: [] });
      },
    ),
  };
  const db = {
    $client: { query: () => Promise.resolve({ rows: [] }) },
    transaction<T>(fn: (tx: typeof transaction) => Promise<T>): Promise<T> {
      return fn({ ...transaction });
    },
  } as unknown as AnyPgDatabase;
  return { db, statements };
}

function duplicateKeyError(): Error {
  return Object.assign(new Error("duplicate extension catalog row"), {
    code: "23505",
  });
}

/**
 * A derived profile's custom lock spelling: ONE `hashtext(...)` call over a
 * concatenated string, unlike the bundled two-argument
 * `pg_advisory_xact_lock(hashtext($namespace), $key)` form the extension
 * install otherwise emits. Mirrors `engine-profile-derivation.test.ts`'s own
 * `customFenceSql`, kept local rather than imported so this suite's fixture
 * does not depend on that file's internal (unexported) helpers.
 */
function customExtensionAdvisoryLockExpression(
  namespace: string,
  key: string | number,
): SqlFragment {
  const keyText = typeof key === "number" ? String(key) : key;
  return portableSql`pg_advisory_xact_lock(hashtext(${namespace} || ':' || ${keyText}))`;
}

function customExtensionLockTables(): SqlFragment {
  throw new Error("not exercised by the extension-install lock");
}

function customExtensionIsolationFactExpression(): SqlFragment {
  return portableSql`current_setting('transaction_isolation')`;
}

const customExtensionFenceSql: FenceSql = {
  lockTables: customExtensionLockTables,
  advisoryLockExpression: customExtensionAdvisoryLockExpression,
  isolationFactExpression: customExtensionIsolationFactExpression,
};

/**
 * The custom spelling's signature — never produced by the bundled
 * `postgresFenceSql`. This suite's stub reconstructs statement text straight
 * from the Drizzle `SQL` chunk tree (`statementText` above), which embeds
 * each bound value's own text rather than a `$1`-style placeholder — unlike
 * `engine-profile-derivation.test.ts`'s live-PGlite capture, which observes
 * the placeholder form the wire protocol actually sends.
 */
const CUSTOM_EXTENSION_LOCK_PATTERN =
  /pg_advisory_xact_lock\(hashtext\(.+ \|\| ':' \|\| .+\)\)/;

const Document = defineNode("Document", {
  schema: z.object({ title: z.string() }),
});

function trigramGraph(id: string) {
  return defineGraph({
    id,
    nodes: { Document: { type: Document } },
    edges: {},
    indexes: [
      defineNodeIndex(Document, { fields: ["title"], method: "trigram" }),
    ],
  });
}

async function initializedCustomPostgresBackend(
  graph: ReturnType<typeof trigramGraph>,
  overlay: Partial<GraphBackend>,
): Promise<GraphBackend> {
  const baseBackend = createTestBackend();
  await createStoreWithSchema(graph, baseBackend);
  // The SQLite base supplies the catalog probes; only the index-build facts
  // are overridden so the store treats this mock as a PostgreSQL engine.
  const catalog: BackendCatalogProbes = {
    ...requireDefined(baseBackend.catalog),
    indexBehavior: {
      concurrentBuilds: true,
      hasInvalidIndexState: true,
      supportsGinFamily: true,
    },
  };
  return deriveBackend(deriveBackend(baseBackend, overlay), {
    dialect: "postgres",
    catalog,
    execute<T>(): Promise<readonly T[]> {
      return Promise.resolve([]);
    },
  });
}

describe("Postgres pg_trgm extension prerequisite", () => {
  it("takes a constant transaction advisory lock before installing the extension", async () => {
    const { db, statements } = stubTransactionalDatabase();
    const backend = createPostgresBackend(db, { vector: false });

    // eslint-disable-next-line @typescript-eslint/no-deprecated -- this suite covers the deprecated 0.47 seam, which must keep its fence.
    await requireDefined(backend.ensureTrigramExtension)();

    expect(statements).toHaveLength(2);
    expect(statements[0]).toContain("pg_advisory_xact_lock");
    expect(statements[0]).toContain("typegraph:extension-ddl:pg_trgm");
    expect(statements[1]).toContain('CREATE EXTENSION IF NOT EXISTS "pg_trgm"');
  });

  // The fence generalized with the seam it lives on: one install path for every
  // allowlisted extension, keyed per extension so `vector` does not queue
  // behind `pg_trgm` at boot. `ensureTrigramExtension` is the deprecated
  // `pg_trgm` spelling and delegates here, which is why the case above and this
  // one observe the same two statements.
  it("keys the lock on the extension being installed", async () => {
    const { db, statements } = stubTransactionalDatabase();
    const backend = createPostgresBackend(db, { vector: false });

    await requireDefined(backend.ensureExtension)("vector");

    expect(statements).toHaveLength(2);
    expect(statements[0]).toContain("typegraph:extension-ddl:vector");
    expect(statements[1]).toContain('CREATE EXTENSION IF NOT EXISTS "vector"');
  });

  // A peer running an older version takes a different advisory-lock key, so the
  // lock cannot be the only fence: the 23505 it hands the loser is cleared by
  // the same retry the non-transactional path relies on.
  it("retries a concurrent extension catalog race the lock did not prevent", async () => {
    const statements: string[] = [];
    const transaction = {
      execute: lazyExecute(
        (
          statement: unknown,
        ): Promise<Readonly<{ rows: readonly unknown[] }>> => {
          const text = statementText(statement);
          statements.push(text);
          if (text.includes("CREATE EXTENSION") && statements.length === 2) {
            return Promise.reject(duplicateKeyError());
          }
          return Promise.resolve({ rows: [] });
        },
      ),
    };
    const db = {
      $client: { query: () => Promise.resolve({ rows: [] }) },
      transaction<T>(fn: (tx: typeof transaction) => Promise<T>): Promise<T> {
        return fn({ ...transaction });
      },
    } as unknown as AnyPgDatabase;
    const backend = createPostgresBackend(db, { vector: false });

    // eslint-disable-next-line @typescript-eslint/no-deprecated -- this suite covers the deprecated 0.47 seam, which must keep its fence.
    await requireDefined(backend.ensureTrigramExtension)();

    expect(statements).toHaveLength(4);
    expect(statements[2]).toContain("pg_advisory_xact_lock");
    expect(statements[3]).toContain('CREATE EXTENSION IF NOT EXISTS "pg_trgm"');
  });

  it("retries a concurrent extension catalog race without transaction support", async () => {
    const statements: string[] = [];
    const db = {
      $client: { query: () => Promise.resolve({ rows: [] }) },
      execute: lazyExecute(
        (
          statement: unknown,
        ): Promise<Readonly<{ rows: readonly unknown[] }>> => {
          statements.push(statementText(statement));
          if (statements.length === 1)
            return Promise.reject(duplicateKeyError());
          return Promise.resolve({ rows: [] });
        },
      ),
    } as unknown as AnyPgDatabase;
    const backend = createPostgresBackend(db, {
      capabilities: { execution: { interactiveTransactions: false } },
      vector: false,
    });

    // eslint-disable-next-line @typescript-eslint/no-deprecated -- this suite covers the deprecated 0.47 seam, which must keep its fence.
    await requireDefined(backend.ensureTrigramExtension)();

    expect(statements).toHaveLength(2);
    expect(new Set(statements)).toEqual(
      new Set(['CREATE EXTENSION IF NOT EXISTS "pg_trgm";']),
    );
  });

  it("materializes through a custom prerequisite hook before index DDL", async () => {
    const graph = trigramGraph("trigram_custom_hook");
    const events: string[] = [];
    const backend = await initializedCustomPostgresBackend(graph, {
      // eslint-disable-next-line @typescript-eslint/no-deprecated -- the deprecated hook is the subject
      ensureTrigramExtension(): Promise<void> {
        events.push("ensure pg_trgm");
        return Promise.resolve();
      },
      executeDdl(statement): Promise<void> {
        events.push(statement);
        return Promise.resolve();
      },
    });
    const store = createStore(graph, backend);

    const result = await store.materializeIndexes({
      refreshStatistics: false,
    });

    expect(result.results).toEqual([
      expect.objectContaining({ status: "created" }),
    ]);
    expect(events).toHaveLength(2);
    expect(events[0]).toBe("ensure pg_trgm");
    expect(events[1]).toContain("CREATE INDEX CONCURRENTLY IF NOT EXISTS");
  });

  it("retries a custom backend's extension 23505 before materializing its index", async () => {
    const graph = trigramGraph("trigram_custom_retry");
    const events: string[] = [];
    let extensionAttempts = 0;
    const backend = await initializedCustomPostgresBackend(graph, {
      executeDdl(statement): Promise<void> {
        events.push(statement);
        if (statement.includes("CREATE EXTENSION")) {
          extensionAttempts += 1;
          if (extensionAttempts === 1) {
            return Promise.reject(duplicateKeyError());
          }
        }
        return Promise.resolve();
      },
    });
    const store = createStore(graph, backend);

    const result = await store.materializeIndexes({
      refreshStatistics: false,
    });

    expect(result.results).toEqual([
      expect.objectContaining({ status: "created" }),
    ]);
    expect(events).toHaveLength(3);
    expect(events[0]).toBe("CREATE EXTENSION IF NOT EXISTS pg_trgm;");
    expect(events[1]).toBe("CREATE EXTENSION IF NOT EXISTS pg_trgm;");
    expect(events[2]).toContain("CREATE INDEX CONCURRENTLY IF NOT EXISTS");
  });

  // The extension-install lock now resolves the SAME write-fence plan every
  // other lock site does, so a derived profile's own `fenceSql` backs it —
  // never the bundled spelling unconditionally.
  it("emits a derived profile's custom fenceSql spelling for the extension-install lock, not the bundled one", async () => {
    const { db, statements } = stubTransactionalDatabase();
    const baseProfile = buildPostgresEngineProfile(db, { vector: false });
    const derivedProfile = deriveEngineProfile(baseProfile, {
      fenceSql: customExtensionFenceSql,
    });
    const backend = createSqlBackend(derivedProfile);

    await requireDefined(backend.ensureExtension)("pg_trgm");

    expect(statements).toHaveLength(2);
    expect(statements[0]).toMatch(CUSTOM_EXTENSION_LOCK_PATTERN);
    expect(statements[0]).toContain("typegraph:extension-ddl:pg_trgm");
    expect(statements[1]).toContain('CREATE EXTENSION IF NOT EXISTS "pg_trgm"');
  });

  // A plan that resolves `engine-serialized` (or `unfenced`) takes no lock at
  // all: this is the one lock site that DEGRADES instead of refusing,
  // because the duplicate-key retry — not the lock — is what makes a
  // concurrent install correct on such a backend.
  it("takes no lock when the resolved plan is engine-serialized, and still retries a first duplicate-key rejection", async () => {
    const statements: string[] = [];
    const db = {
      $client: { query: () => Promise.resolve({ rows: [] }) },
      execute: lazyExecute(
        (
          statement: unknown,
        ): Promise<Readonly<{ rows: readonly unknown[] }>> => {
          statements.push(statementText(statement));
          if (statements.length === 1)
            return Promise.reject(duplicateKeyError());
          return Promise.resolve({ rows: [] });
        },
      ),
    } as unknown as AnyPgDatabase;
    const baseProfile = buildPostgresEngineProfile(db, { vector: false });
    const derivedProfile = deriveEngineProfile(baseProfile, {
      fenceSql: undefined,
      declaredCapabilities: {
        ...baseProfile.declaredCapabilities,
        writeFence: { mechanism: "engine-serialized" },
      },
    });
    const backend = createSqlBackend(derivedProfile);

    await requireDefined(backend.ensureExtension)("pg_trgm");

    expect(statements).toHaveLength(2);
    expect(new Set(statements)).toEqual(
      new Set(['CREATE EXTENSION IF NOT EXISTS "pg_trgm";']),
    );
  });
});
