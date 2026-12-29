/**
 * Rebuilding the full-text table and dropping a vector table beside sessions
 * that use them, on two PostgreSQL connections.
 *
 * Both operations hold the graph's schema row when they lock the search table.
 * A session that holds the table and then needs that row, or a node row the
 * operation deleted, closes a cycle if the operation waits for the table
 * (`specs/LockOrder.tla`, the `Search*` families beside `FulltextRebuild*` and
 * `VectorStorageDrop`):
 *
 * - A create of a kind with `searchable()` fields is one statement. PostgreSQL
 *   locks its search tables when it plans the statement, before the statement
 *   waits for the schema row.
 * - A transaction that searched keeps the lock of its read, and its first
 *   write then takes the schema row.
 * - A Store without a managed schema takes no schema row, so its transaction
 *   can hold a removed kind's vector table and wait for a node row.
 *
 * Each case stops the operation on its own connection just before the
 * statement that locks the table, starts the other session, waits until
 * `pg_locks` shows it holding the table behind the operation, and lets the
 * operation go on.
 *
 * Skipped when `POSTGRES_URL` is unset.
 */
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool, type PoolClient } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";

import {
  createStore,
  createStoreWithSchema,
  defineGraph,
  defineNode,
  embedding,
  searchable,
  TransactionConflictError,
} from "../../../src";
import { generatePostgresMigrationSQL } from "../../../src/backend/drizzle/ddl";
import {
  createPostgresBackend,
  createPostgresTransactionBackend,
} from "../../../src/backend/postgres";
import { defineGraphExtension } from "../../../src/graph-extension";
import { migrateSchema } from "../../../src/schema";
import { requireDefined } from "../../../src/utils/presence";
import { createGate } from "../../concurrency-utils";
import { provisionPostgresTestDatabase } from "../../postgres-test-database";
import { runServerSuiteSetup } from "./server-suite-setup";

const TEST_DATABASE_URL = await provisionPostgresTestDatabase(import.meta.url);

const CASE_TIMEOUT_MS = 30_000;
const OBSERVATION_TIMEOUT_MS = 10_000;
const POLL_INTERVAL_MS = 15;
const FULLTEXT_TABLE = "typegraph_node_fulltext";
const VECTOR_GRAPH_ID = "search-storage-lock-order-vector";

const Article = defineNode("Article", {
  schema: z.object({ title: searchable({ language: "english" }) }),
});
const Note = defineNode("Note", {
  schema: z.object({ body: searchable({ language: "english" }) }),
});
const articleGraph = defineGraph({
  id: "search-storage-lock-order-alpha",
  nodes: { Article: { type: Article } },
  edges: {},
});
/** Another graph, whose rows live in the same full-text table. */
const noteGraph = defineGraph({
  id: "search-storage-lock-order-beta",
  nodes: { Note: { type: Note } },
  edges: {},
});

const Document = defineNode("Document", {
  schema: z.object({ title: z.string(), embedding: embedding(3) }),
});
const documentGraph = defineGraph({
  id: VECTOR_GRAPH_ID,
  nodes: { Document: { type: Document } },
  edges: {},
});
/** The same graph after its embedding field became a plain array. */
const plainDocumentGraph = defineGraph({
  id: VECTOR_GRAPH_ID,
  nodes: {
    Document: {
      type: defineNode("Document", {
        schema: z.object({
          title: z.string(),
          embedding: z.array(z.number()),
        }),
      }),
    },
  },
  edges: {},
});

/** `Document` as an extension kind: only those can be removed. */
const emptyGraph = defineGraph({ id: VECTOR_GRAPH_ID, nodes: {}, edges: {} });
const documentExtension = defineGraphExtension({
  nodes: {
    Document: {
      properties: {
        title: { type: "string" },
        embedding: {
          type: "array",
          items: { type: "number" },
          embedding: { dimensions: 3 },
        },
      },
    },
  },
});

/** The operation, the other session, and the observer each have connections of their own. */
type SuitePools = Readonly<{ admin: Pool; writer: Pool; observer: Pool }>;

let pools: SuitePools | undefined;

function requirePools(): SuitePools {
  return requireDefined(pools, "setup reported success without its pools");
}

function createPool(applicationName: string): Pool {
  return new Pool({
    connectionString: TEST_DATABASE_URL,
    connectionTimeoutMillis: 5000,
    max: 4,
    application_name: applicationName,
  });
}

const ADMIN_APPLICATION = "search-storage-admin";
const WRITER_APPLICATION = "search-storage-writer";

type Pause = Readonly<{
  pattern: RegExp;
  reached: () => void;
  released: Promise<void>;
}>;

let pendingPause: Pause | undefined;

/** The text of a node-postgres `query` argument. */
function queryText(query: unknown): string {
  if (typeof query === "string") return query;
  const { text } = query as Readonly<{ text?: unknown }>;
  return typeof text === "string" ? text : "";
}

/** Holds the admin connection's next statement that matches a pending pause. */
function tapAdminClient(client: PoolClient): void {
  const send = client.query.bind(client) as (
    ...args: readonly unknown[]
  ) => unknown;
  const tapped = (...args: readonly unknown[]): unknown => {
    const pause = pendingPause;
    if (!pause?.pattern.test(queryText(args[0]))) {
      return send(...args);
    }
    pendingPause = undefined;
    pause.reached();
    return pause.released.then(() => send(...args));
  };
  Object.assign(client, { query: tapped });
}

beforeAll(async () => {
  if (!process.env["POSTGRES_URL"]) return;
  const admin = createPool(ADMIN_APPLICATION);
  admin.on("connect", (client) => {
    tapAdminClient(client);
  });
  const writer = createPool(WRITER_APPLICATION);
  const observer = createPool("search-storage-observer");
  await runServerSuiteSetup(
    "search-storage-lock-order",
    [admin, writer, observer],
    async () => {
      await observer.query(generatePostgresMigrationSQL());
      await admin.query("SELECT 1");
      await writer.query("SELECT 1");
      pools = { admin, writer, observer };
    },
  );
});

afterAll(async () => {
  if (pools === undefined) return;
  await pools.admin.end();
  await pools.writer.end();
  await pools.observer.end();
});

beforeEach(async () => {
  if (pools === undefined) return;
  pendingPause = undefined;
  const vectorTables = await pools.observer.query<{ tablename: string }>(
    String.raw`SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename LIKE 'tg_vec\_%'`,
  );
  for (const { tablename } of vectorTables.rows) {
    await pools.observer.query(`DROP TABLE "${tablename}" CASCADE`);
  }
  await pools.observer.query(`DROP TABLE IF EXISTS ${FULLTEXT_TABLE}`);
  await pools.observer.query(
    "TRUNCATE typegraph_contribution_materializations, " +
      "typegraph_node_uniques, typegraph_edges, typegraph_nodes, " +
      "typegraph_schema_versions",
  );
  // Created on demand by a removal, so an earlier case may have left rows.
  await pools.observer.query(
    "DROP TABLE IF EXISTS typegraph_kind_removals, typegraph_reconciliation_markers",
  );
});

type Outcome<T> =
  | Readonly<{ status: "ok"; value: T }>
  | Readonly<{ status: "error"; error: unknown }>;

function settle<T>(operation: Promise<T>): Promise<Outcome<T>> {
  return operation.then(
    (value) => ({ status: "ok" as const, value }),
    (error: unknown) => ({ status: "error" as const, error }),
  );
}

/** Every `code` on an error's cause chain. */
function errorCodes(outcome: Outcome<unknown>): readonly unknown[] {
  if (outcome.status === "ok") return [];
  const codes: unknown[] = [];
  let current: unknown = outcome.error;
  while (typeof current === "object" && current !== null) {
    const link = current as Readonly<{ code?: unknown; cause?: unknown }>;
    codes.push(link.code);
    current = link.cause;
  }
  return codes;
}

/**
 * Whether a session of `application` holds a lock on `table` while it waits
 * for a session of `holder`.
 */
async function holdsTableBehind(
  observer: Pool,
  application: string,
  table: string,
  holder: string,
): Promise<boolean> {
  const { rowCount } = await observer.query(
    `SELECT 1
       FROM pg_stat_activity AS waiter
       JOIN pg_locks AS held ON held.pid = waiter.pid
       JOIN pg_class AS relation ON relation.oid = held.relation
      WHERE waiter.datname = current_database()
        AND waiter.application_name = $1
        AND relation.relname = $2
        AND held.granted
        AND EXISTS (
          SELECT 1 FROM pg_stat_activity AS blocker
           WHERE blocker.pid = ANY (pg_blocking_pids(waiter.pid))
             AND blocker.application_name = $3)`,
    [application, table, holder],
  );
  return rowCount !== 0;
}

/** Whether a session of `application` waits for a lock on `table`. */
async function waitsForTable(
  observer: Pool,
  application: string,
  table: string,
): Promise<boolean> {
  const { rowCount } = await observer.query(
    `SELECT 1
       FROM pg_stat_activity AS waiter
       JOIN pg_locks AS wanted ON wanted.pid = waiter.pid
       JOIN pg_class AS relation ON relation.oid = wanted.relation
      WHERE waiter.datname = current_database()
        AND waiter.application_name = $1
        AND relation.relname = $2
        AND NOT wanted.granted`,
    [application, table],
  );
  return rowCount !== 0;
}

/** Polls until `observed` holds. The deadline is a failure, not a step. */
async function waitUntil(
  description: string,
  observed: () => Promise<boolean>,
): Promise<void> {
  const deadline = Date.now() + OBSERVATION_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (await observed()) return;
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
  }
  throw new Error(`Timed out waiting until ${description}.`);
}

type Crossing<TAdmin, TWrite> = Readonly<{
  /** Whether `write` was observed holding the table behind the operation. */
  crossed: boolean;
  operation: Outcome<TAdmin>;
  write: Outcome<TWrite>;
}>;

/**
 * Runs `operate`, stops it before its first statement that matches `pattern`,
 * runs `write` until it holds `table` behind the operation or has settled, and
 * lets the operation go on.
 */
async function crossAt<TAdmin, TWrite>(
  scenario: Readonly<{
    pattern: RegExp;
    table: string;
    operate: () => Promise<TAdmin>;
    write: () => Promise<TWrite>;
  }>,
): Promise<Crossing<TAdmin, TWrite>> {
  const { observer } = requirePools();
  const reached = createGate();
  const released = createGate();
  pendingPause = {
    pattern: scenario.pattern,
    reached: reached.open,
    released: released.opened,
  };
  const operation = settle(scenario.operate());
  try {
    const first = await Promise.race([
      reached.opened.then(() => "reached" as const),
      operation,
    ]);
    if (first !== "reached") {
      throw new Error(
        `The operation settled before it sent ${String(scenario.pattern)}.`,
        { cause: first },
      );
    }
    let writeSettled = false;
    const write = settle(scenario.write()).then((outcome) => {
      writeSettled = true;
      return outcome;
    });
    let crossed = false;
    await waitUntil(
      `the other session holds ${scenario.table} or has settled`,
      async () => {
        crossed = await holdsTableBehind(
          observer,
          WRITER_APPLICATION,
          scenario.table,
          ADMIN_APPLICATION,
        );
        return crossed || writeSettled;
      },
    );
    released.open();
    return { crossed, operation: await operation, write: await write };
  } finally {
    released.open();
  }
}

async function tableExists(table: string): Promise<boolean> {
  const { rowCount } = await requirePools().observer.query(
    "SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tablename = $1",
    [table],
  );
  return rowCount !== 0;
}

function documentVectorTable(): string {
  const { vectorStrategy } = createPostgresBackend(
    drizzle(requirePools().observer),
  );
  return requireDefined(vectorStrategy).tableName(
    VECTOR_GRAPH_ID,
    "Document",
    "embedding",
  );
}

/**
 * A Store on the schema with the embedding field, on the writer's
 * connections, and one on the schema without it, on the operation's.
 */
async function openStoresAroundFieldRemoval() {
  const live = requirePools();
  const [older] = await createStoreWithSchema(
    documentGraph,
    createPostgresBackend(drizzle(live.writer)),
  );
  const document = await older.nodes.Document.create({
    title: "first",
    embedding: [1, 0, 0],
  });
  const adminBackend = createPostgresBackend(drizzle(live.admin));
  await migrateSchema(adminBackend, plainDocumentGraph, 1);
  const [evolved] = await createStoreWithSchema(
    plainDocumentGraph,
    adminBackend,
  );
  return { older, evolved, document, table: documentVectorTable() };
}

describe.runIf(process.env["POSTGRES_URL"])(
  "search storage lock order (PostgreSQL)",
  () => {
    it(
      "rebuilds the full-text table beside a create that holds it",
      { timeout: CASE_TIMEOUT_MS },
      async () => {
        const live = requirePools();
        const [rebuilding] = await createStoreWithSchema(
          articleGraph,
          createPostgresBackend(drizzle(live.admin)),
        );
        const [writing] = await createStoreWithSchema(
          articleGraph,
          createPostgresBackend(drizzle(live.writer)),
        );
        await writing.nodes.Article.create({ title: "Alpha first" });

        const crossing = await crossAt({
          pattern: /LOCK TABLE/,
          table: FULLTEXT_TABLE,
          operate: () => rebuilding.rebuildContribution("fulltext"),
          write: () => writing.nodes.Article.create({ title: "Alpha second" }),
        });

        expect([
          ...errorCodes(crossing.operation),
          ...errorCodes(crossing.write),
        ]).toEqual([]);
        expect(crossing).toMatchObject({
          crossed: true,
          operation: {
            status: "ok",
            // The create committed before the attempt that rebuilt.
            value: { rebuilt: [FULLTEXT_TABLE], repopulated: 2 },
          },
          write: { status: "ok" },
        });
        const hits = await writing.search.fulltext("Article", {
          query: "Alpha",
          limit: 10,
        });
        expect(hits).toHaveLength(2);
      },
    );

    it(
      "rebuilds the full-text table beside a transaction that searched it",
      { timeout: CASE_TIMEOUT_MS },
      async () => {
        const live = requirePools();
        const [rebuilding] = await createStoreWithSchema(
          articleGraph,
          createPostgresBackend(drizzle(live.admin)),
        );
        const [writing] = await createStoreWithSchema(
          articleGraph,
          createPostgresBackend(drizzle(live.writer)),
        );
        const article = await writing.nodes.Article.create({
          title: "Alpha first",
        });

        const { crossed, operation, write } = await crossAt({
          pattern: /LOCK TABLE/,
          table: FULLTEXT_TABLE,
          operate: () => rebuilding.rebuildContribution("fulltext"),
          write: () =>
            writing.transaction(async (tx) => {
              await tx
                .query()
                .from("Article", "article")
                .whereNode("article", (candidate) =>
                  candidate.$fulltext.matches("Alpha", 10),
                )
                .select((ctx) => ({ id: ctx.article.id }))
                .execute();
              await tx.nodes.Article.update(article.id, {
                title: "Alpha second",
              });
            }),
        });

        expect(crossed).toBe(true);
        expect([...errorCodes(operation), ...errorCodes(write)]).toEqual([]);
        const hits = await writing.search.fulltext("Article", {
          query: "second",
          limit: 10,
        });
        expect(hits).toHaveLength(1);
      },
    );

    it(
      "keeps a neighbouring graph's row that commits after the rebuild saw none",
      { timeout: CASE_TIMEOUT_MS },
      async () => {
        const live = requirePools();
        const [rebuilding] = await createStoreWithSchema(
          articleGraph,
          createPostgresBackend(drizzle(live.admin)),
        );
        const [neighbour] = await createStoreWithSchema(
          noteGraph,
          createPostgresBackend(drizzle(live.writer)),
        );
        await rebuilding.nodes.Article.create({ title: "Alpha content" });

        const { operation, write } = await crossAt({
          pattern: /LOCK TABLE|DROP TABLE/,
          table: FULLTEXT_TABLE,
          operate: () => rebuilding.rebuildContribution("fulltext"),
          write: () => neighbour.nodes.Note.create({ body: "Beta content" }),
        });

        expect([operation.status, write.status]).toEqual(["ok", "ok"]);
        const hits = await neighbour.search.fulltext("Note", {
          query: "Beta",
          limit: 10,
        });
        expect(hits).toHaveLength(1);
      },
    );

    it(
      "rebuilds one graph's rows in a shared table beside a create of that graph",
      { timeout: CASE_TIMEOUT_MS },
      async () => {
        const live = requirePools();
        const [rebuilding] = await createStoreWithSchema(
          articleGraph,
          createPostgresBackend(drizzle(live.admin)),
        );
        const writerBackend = createPostgresBackend(drizzle(live.writer));
        const [writing] = await createStoreWithSchema(
          articleGraph,
          writerBackend,
        );
        const [neighbour] = await createStoreWithSchema(
          noteGraph,
          writerBackend,
        );
        await writing.nodes.Article.create({ title: "Alpha first" });
        await neighbour.nodes.Note.create({ body: "Beta content" });

        const { operation, write } = await crossAt({
          pattern: /CREATE INDEX/,
          table: FULLTEXT_TABLE,
          operate: () => rebuilding.rebuildContribution("fulltext"),
          write: () => writing.nodes.Article.create({ title: "Alpha second" }),
        });

        expect([...errorCodes(operation), ...errorCodes(write)]).toEqual([]);
        const hits = await writing.search.fulltext("Article", {
          query: "Alpha",
          limit: 10,
        });
        expect(hits).toHaveLength(2);
      },
    );

    it(
      "leaves the shared table writable for other graphs during the refill",
      { timeout: CASE_TIMEOUT_MS },
      async () => {
        const live = requirePools();
        const [rebuilding] = await createStoreWithSchema(
          articleGraph,
          createPostgresBackend(drizzle(live.admin)),
        );
        const [neighbour] = await createStoreWithSchema(
          noteGraph,
          createPostgresBackend(drizzle(live.writer)),
        );
        await rebuilding.nodes.Article.create({ title: "Alpha content" });
        await neighbour.nodes.Note.create({ body: "Beta first" });

        const crossing = crossAt({
          pattern: new RegExp(`INSERT INTO "${FULLTEXT_TABLE}"`),
          table: FULLTEXT_TABLE,
          operate: () => rebuilding.rebuildContribution("fulltext"),
          // The rebuild stays stopped until this settles, so a rebuild that
          // locked the table would keep it waiting past the deadline.
          write: () => neighbour.nodes.Note.create({ body: "Beta second" }),
        });
        await expect(crossing).resolves.toMatchObject({
          operation: { status: "ok" },
          write: { status: "ok" },
        });
      },
    );

    it(
      "drops a removed field's vector table beside a transaction that read it",
      { timeout: CASE_TIMEOUT_MS },
      async () => {
        const { older, evolved, document, table } =
          await openStoresAroundFieldRemoval();

        const { crossed, operation, write } = await crossAt({
          pattern: /LOCK TABLE|DROP TABLE/,
          table,
          operate: () => evolved.materializeRemovals(),
          write: () =>
            older.transaction(async (tx) => {
              await tx
                .query()
                .from("Document", "document")
                .whereNode("document", (candidate) =>
                  candidate.embedding.similarTo([1, 0, 0], 1),
                )
                .select((ctx) => ({ id: ctx.document.id }))
                .execute();
              await tx.nodes.Document.update(document.id, { title: "late" });
            }),
        });

        expect(crossed).toBe(true);
        expect(operation).toMatchObject({
          status: "ok",
          value: {
            reclaimedVectorFields: [
              {
                kind: "Document",
                fieldPath: "embedding",
                status: "reclaimed",
              },
            ],
          },
        });
        // The older Store is told that the schema moved on, not that it lost
        // a deadlock.
        expect(write).toMatchObject({
          status: "error",
          error: { name: "StaleVersionError" },
        });
        expect(await tableExists(table)).toBe(false);
      },
    );

    it(
      "drops a removed kind's vector table beside an unmanaged writer of its rows",
      { timeout: CASE_TIMEOUT_MS },
      async () => {
        const live = requirePools();
        const table = documentVectorTable();
        const [base] = await createStoreWithSchema(
          emptyGraph,
          createPostgresBackend(drizzle(live.admin)),
        );
        const store = await base.evolve(documentExtension);
        const unmanaged = createStore(
          documentGraph,
          createPostgresBackend(drizzle(live.writer)),
        );
        const document = await unmanaged.nodes.Document.create({
          title: "first",
          embedding: [1, 0, 0],
        });
        const without = await store.removeKinds(["Document"]);

        const { crossed, operation, write } = await crossAt({
          pattern: /LOCK TABLE|DROP TABLE/,
          table,
          operate: () => without.materializeRemovals(),
          write: () =>
            unmanaged.transaction(async (tx) => {
              await tx.nodes.Document.create({
                title: "late",
                embedding: [0, 1, 0],
              });
              await tx.nodes.Document.update(document.id, { title: "late" });
            }),
        });

        expect(crossed).toBe(true);
        expect([...errorCodes(operation), ...errorCodes(write)]).toEqual([]);
        expect(operation).toMatchObject({
          value: {
            results: [{ kind: "Document", entity: "node", status: "removed" }],
          },
        });
        expect(await tableExists(table)).toBe(false);
      },
    );

    it(
      "finishes a removal whose vector table was dropped while it waited",
      { timeout: CASE_TIMEOUT_MS },
      async () => {
        const live = requirePools();
        const { evolved, table } = await openStoresAroundFieldRemoval();

        const holder = await live.writer.connect();
        try {
          await holder.query("BEGIN");
          await holder.query(`LOCK TABLE "${table}" IN ROW EXCLUSIVE MODE`);
          const removal = settle(evolved.materializeRemovals());
          await waitUntil(`the removal waits for ${table}`, () =>
            waitsForTable(live.observer, ADMIN_APPLICATION, table),
          );
          await holder.query(`DROP TABLE "${table}" CASCADE`);
          await holder.query("COMMIT");
          await expect(removal).resolves.toMatchObject({
            status: "ok",
            value: { reclaimedVectorFields: [{ status: "reclaimed" }] },
          });
        } finally {
          holder.release();
        }
      },
    );

    it(
      "refuses instead of waiting inside a transaction the caller owns",
      { timeout: CASE_TIMEOUT_MS },
      async () => {
        const live = requirePools();
        const root = createPostgresBackend(drizzle(live.admin));
        await createStoreWithSchema(articleGraph, root);

        const holder = await live.writer.connect();
        try {
          await holder.query("BEGIN");
          await holder.query(
            `LOCK TABLE ${FULLTEXT_TABLE} IN ROW EXCLUSIVE MODE`,
          );
          await root.transactionWithNative(async (_target, tx) => {
            const [store] = await createStoreWithSchema(
              articleGraph,
              createPostgresTransactionBackend(tx),
            );
            const outcome = await settle(store.rebuildContribution("fulltext"));
            expect(outcome).toMatchObject({
              status: "error",
              error: {
                details: {
                  operation: "store.rebuildContribution()",
                  attempts: 1,
                },
              },
            });
            expect(outcome.status === "error" && outcome.error).toBeInstanceOf(
              TransactionConflictError,
            );
            // The refusal rolled back the rebuild alone.
            await expect(
              store.nodes.Article.create({ title: "Alpha content" }),
            ).resolves.toBeDefined();
          });
        } finally {
          await holder.query("ROLLBACK");
          holder.release();
        }
      },
    );
  },
);
