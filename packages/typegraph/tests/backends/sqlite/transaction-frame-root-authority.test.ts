/**
 * A SQL-mode SQLite backend lends its connection-shared execution adapter to
 * each transaction it frames with BEGIN and COMMIT on its one connection.
 * Closing the transaction's ordinary statements (after its calls drain) and
 * releasing the connection's loan are two different moments:
 *
 * - the transaction's own surface is closed once its calls drain, before the
 *   frame's COMMIT or ROLLBACK, and refuses everything from then on;
 * - the connection stays on loan until that COMMIT or ROLLBACK has finished:
 *   an ordinary statement sent through the adapter's general (root) handle
 *   meanwhile would run inside the still-open transaction, so it is refused
 *   and sends nothing; once the frame completes, the root handle runs again.
 *
 * Both openers that lend the adapter are covered: the business transaction
 * and the schema-write transaction. The frame's own statement is hooked at
 * the driver, so the root send happens while that frame is still open.
 */
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { createStore, defineGraph, defineNode } from "../../../src";
import type * as SqliteExecution from "../../../src/backend/drizzle/execution/sqlite-execution";
import type { SqliteExecutionAdapter } from "../../../src/backend/drizzle/execution/sqlite-execution";
import { createSqliteBackend } from "../../../src/backend/drizzle/sqlite";
import { ConfigurationError } from "../../../src/errors";
import { sql } from "../../../src/query/sql-fragment";
import { requireDefined } from "../../../src/utils/presence";

/** Every SQLite execution adapter built, in order. */
const built = vi.hoisted(() => ({ adapters: [] as object[] }));

vi.mock(
  "../../../src/backend/drizzle/execution/sqlite-execution",
  async (importOriginal) => {
    const original = await importOriginal<typeof SqliteExecution>();
    return {
      ...original,
      createSqliteExecutionAdapter(
        ...args: Parameters<typeof original.createSqliteExecutionAdapter>
      ) {
        const adapter = original.createSqliteExecutionAdapter(...args);
        built.adapters.push(adapter);
        return adapter;
      },
    };
  },
);

const Person = defineNode("Person", { schema: z.object({ name: z.string() }) });
const graph = defineGraph({
  id: "frame_root_authority",
  nodes: { Person: { type: Person } },
  edges: {},
});

type FrameStatement = "COMMIT" | "ROLLBACK";

let connection: Database.Database;
/** Runs once, just before the driver runs the named frame statement. */
const beforeFrame = new Map<string, () => void>();
/** Every driver statement, in order. */
let sent: string[] = [];

beforeEach(() => {
  connection = new Database(":memory:");
  connection.exec("CREATE TABLE root_probe (id TEXT PRIMARY KEY)");
  beforeFrame.clear();
  sent = [];
  const prepare = connection.prepare.bind(connection);
  Object.defineProperty(connection, "prepare", {
    configurable: true,
    value: (sqlText: string) => {
      const statement = prepare(sqlText);
      return new Proxy(statement, {
        get(target, property) {
          const value: unknown = Reflect.get(target, property);
          if (typeof value !== "function") return value;
          return (...params: unknown[]) => {
            if (
              property === "run" ||
              property === "all" ||
              property === "get"
            ) {
              const hook = beforeFrame.get(sqlText);
              if (hook !== undefined) {
                beforeFrame.delete(sqlText);
                hook();
              }
              sent.push(sqlText);
            }
            return Reflect.apply(value, target, params) as unknown;
          };
        },
      });
    },
  });
});

afterEach(() => {
  connection.close();
});

async function openBackend() {
  const before = built.adapters.length;
  const backend = createSqliteBackend(drizzle(connection));
  // The connection-shared adapter: the first one the backend builds.
  const shared = requireDefined(
    built.adapters[before],
  ) as SqliteExecutionAdapter;
  await requireDefined(backend.bootstrapTables)();
  return { backend, shared, store: createStore(graph, backend) };
}

function probeRows(): readonly string[] {
  return connection
    .prepare("SELECT id FROM root_probe ORDER BY id")
    .all()
    .map((row) => (row as { id: string }).id);
}

function insertProbe(id: string) {
  return sql.raw(`INSERT INTO root_probe (id) VALUES ('${id}')`);
}

/**
 * Arms `frame` to send one root statement through `shared`'s general handle
 * while the frame is still open; returns that send's outcome once settled.
 */
function rootSendBefore(
  frame: FrameStatement,
  shared: SqliteExecutionAdapter,
): () => Promise<unknown> {
  let outcome: Promise<unknown> = Promise.resolve("not sent");
  beforeFrame.set(frame, () => {
    outcome = shared.handle.run(insertProbe("in-frame")).then(
      () => "ran",
      (error: unknown) => error,
    );
  });
  return () => outcome;
}

type Opener = Readonly<{
  name: string;
  run: (
    opened: Awaited<ReturnType<typeof openBackend>>,
    fail: boolean,
  ) => Promise<unknown>;
}>;

const OPENERS: readonly Opener[] = [
  {
    name: "business transaction",
    run: ({ store }, fail) =>
      store.transaction(async (tx) => {
        await tx.nodes.Person.create({ name: "body" });
        if (fail) throw new Error("body failed");
      }),
  },
  {
    name: "schema-write transaction",
    run: ({ backend }, fail) =>
      requireDefined(backend.schemaWriteTransaction)(graph.id, async (tx) => {
        await tx.tableExists("root_probe");
        if (fail) throw new Error("body failed");
      }),
  },
];

describe("a SQL-mode SQLite transaction frame", () => {
  for (const opener of OPENERS) {
    for (const frame of ["COMMIT", "ROLLBACK"] as const) {
      it(`refuses a root send before its ${frame} completes, then runs it after (${opener.name})`, async () => {
        const opened = await openBackend();
        const outcome = rootSendBefore(frame, opened.shared);

        const body = await opener.run(opened, frame === "ROLLBACK").then(
          () => "committed",
          (error: unknown) => (error instanceof Error ? error.message : error),
        );
        const inFrame = await outcome();
        const frameIndex = sent.lastIndexOf(frame);
        const probeSentInFrame = sent
          .slice(0, frameIndex)
          .some((statement) => statement.includes("in-frame"));
        await opened.shared.handle.run(insertProbe("after-frame"));

        expect({
          body,
          frameRan: frameIndex !== -1,
          inFrame:
            inFrame instanceof ConfigurationError ? inFrame.details : inFrame,
          probeSentInFrame,
          rows: probeRows(),
        }).toEqual({
          body: frame === "ROLLBACK" ? "body failed" : "committed",
          frameRan: true,
          inFrame: {
            code: "SERIALIZED_QUEUE_REENTRANT_SUBMISSION",
            subject: "sqlite",
          },
          probeSentInFrame: false,
          rows: ["after-frame"],
        });
      });
    }
  }
});

it("keeps another Store on the same SQLite client outside the transaction", async () => {
  const first = await openBackend();
  const second = await openBackend();
  await first.store.transaction(async (tx) => {
    await tx.nodes.Person.create({ name: "holder" });
    const before = sent.length;
    await expect(second.store.nodes.Person.count()).rejects.toMatchObject({
      details: { code: "SERIALIZED_QUEUE_REENTRANT_SUBMISSION" },
    });
    await expect(
      second.shared.handle.run(insertProbe("foreign")),
    ).rejects.toMatchObject({
      details: { code: "SERIALIZED_QUEUE_REENTRANT_SUBMISSION" },
    });
    expect(sent).toHaveLength(before);
  });
  expect(await second.store.nodes.Person.count()).toBe(1);
  expect(probeRows()).toEqual([]);
});

it("never dispatches construction probes inside another wrapper's held frame", async () => {
  const { store } = await openBackend();
  await store.transaction(async (tx) => {
    await tx.nodes.Person.count();
    sent.length = 0;
    createSqliteBackend(drizzle(connection));
    expect(sent).toEqual([]);
  });
});

it("keeps root reads and writes outside a caller's raw transaction", async () => {
  const { store, backend } = await openBackend();
  connection.exec("BEGIN IMMEDIATE");
  sent.length = 0;
  try {
    const expected = { details: { code: "CONNECTION_TRANSACTION_ACTIVE" } };
    await expect(
      requireDefined(backend.bootstrapTables)(),
    ).rejects.toMatchObject(expected);
    await expect(store.nodes.Person.count()).rejects.toMatchObject(expected);
    await expect(
      store.nodes.Person.create({ name: "foreign" }),
    ).rejects.toMatchObject(expected);
    expect(sent).toEqual([]);
    expect(connection.inTransaction).toBe(true);
  } finally {
    connection.exec("ROLLBACK");
  }
  expect(await store.nodes.Person.count()).toBe(0);
});
