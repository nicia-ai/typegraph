import { createClient } from "@libsql/client";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { drizzle as drizzleLibsql } from "drizzle-orm/libsql";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import {
  createAdapterStoreWithSchema,
  defineGraph,
  defineNode,
  type TransactionContext,
} from "../../../src";
import { createSqliteBackend } from "../../../src/backend/drizzle/sqlite";
import { createLocalSqliteBackend } from "../../../src/backend/sqlite/local";
import {
  ConfigurationError,
  TransactionClosedError,
  TransactionDoomedError,
} from "../../../src/errors";
import { requireDefined } from "../../../src/utils/presence";
import { sqliteTap } from "../../formal/session-taps";

const Item = defineNode("Item", { schema: z.object({ label: z.string() }) });
const graph = defineGraph({
  id: "adoption_statement_cache",
  nodes: { Item: { type: Item } },
  edges: {},
});
const stableOptions = {
  adoptionStatementCache: "stable-connection",
  fulltext: false,
} as const;

function rawClient(db: object): Database.Database {
  const client: unknown = Reflect.get(db, "$client");
  if (!(client instanceof Database)) throw new Error("Expected better-sqlite3");
  return client;
}

function nodeInput(id: string) {
  return { graphId: graph.id, kind: "Item", id, props: { label: id } };
}

async function manualTransaction<T>(
  sqlite: Database.Database,
  body: () => Promise<T>,
): Promise<T> {
  sqlite.exec("BEGIN");
  try {
    const result = await body();
    sqlite.exec("COMMIT");
    return result;
  } catch (error) {
    if (sqlite.inTransaction) sqlite.exec("ROLLBACK");
    throw error;
  }
}

describe("SQLite adopted statement cache", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([false, true])(
    "reuses warmed statements across manual adoptions with history %s",
    async (history) => {
      const sqlite = new Database(":memory:");
      try {
        // Observe preparation without changing the opted-in callable after binding.
        const prepare = vi.spyOn(sqlite, "prepare");
        const db = drizzle(sqlite);
        const backend = createSqliteBackend(db, stableOptions);
        const [plainStore] =
          history ? [] : await createAdapterStoreWithSchema(graph, backend);
        const [historyStore] =
          history ?
            await createAdapterStoreWithSchema(graph, backend, {
              history: true,
            })
          : [];
        const store = requireDefined(historyStore ?? plainStore);
        const seed = await store.nodes.Item.create({ label: "seed" });

        async function write(
          tx: TransactionContext<typeof graph>,
          label: string,
        ) {
          const created = await tx.nodes.Item.create({ label });
          const updated = await tx.nodes.Item.update(seed.id, { label });
          return { created, updated };
        }

        function writeInAdoption(label: string) {
          return manualTransaction(sqlite, async () => {
            if (plainStore !== undefined) {
              return {
                result: await write(plainStore.withTransaction(db), label),
                recorded: undefined,
              };
            }
            const { result, receipt } = await requireDefined(
              historyStore,
            ).withRecordedTransaction(db, (tx) => write(tx, label));
            return { result, recorded: receipt.recorded };
          });
        }

        prepare.mockClear();
        const first = await writeInAdoption("first");
        expect(prepare.mock.calls.length).toBeGreaterThan(0);
        prepare.mockClear();
        const second = await writeInAdoption("second");
        expect(prepare.mock.calls).toEqual([]);

        expect(first.result.created.id).not.toBe(second.result.created.id);
        expect(second.result.updated.label).toBe("second");
        async function recordedLabel(anchor: typeof first.recorded) {
          const row = await requireDefined(historyStore)
            .asOfRecorded(requireDefined(anchor))
            .nodes.Item.getById(seed.id);
          return row?.label;
        }
        const recordedLabels =
          history ?
            [
              await recordedLabel(first.recorded),
              await recordedLabel(second.recorded),
            ]
          : [];
        expect(recordedLabels).toEqual(history ? ["first", "second"] : []);
      } finally {
        sqlite.close();
      }
    },
  );

  it("retains fresh preparations when the option is omitted", async () => {
    const { backend, db } = createLocalSqliteBackend({ fulltext: false });
    const sqlite = rawClient(db);
    const prepare = vi.spyOn(sqlite, "prepare");
    try {
      await manualTransaction(sqlite, () =>
        backend.adoptTransaction(db).insertNode(nodeInput("first")),
      );
      expect(prepare.mock.calls.length).toBeGreaterThan(0);
      prepare.mockClear();
      await manualTransaction(sqlite, () =>
        backend.adoptTransaction(db).insertNode(nodeInput("second")),
      );
      expect(prepare.mock.calls.length).toBeGreaterThan(0);
    } finally {
      await backend.close();
    }
  });

  it("retains fresh preparations for adoption of a separate callback handle", async () => {
    const prepare = vi.spyOn(Database.prototype, "prepare");
    const { backend, db } = createLocalSqliteBackend(stableOptions);
    try {
      for (const id of ["first", "second"]) {
        await backend.transactionWithNative(async (_target, native) => {
          expect(native).not.toBe(db);
          prepare.mockClear();
          await backend.adoptTransaction(native).insertNode(nodeInput(id));
          expect(prepare.mock.calls.length).toBeGreaterThan(0);
        });
      }
    } finally {
      await backend.close();
    }
  });

  it("keeps the cached statement separate from a detached member's lifetime", async () => {
    const prepare = vi.spyOn(Database.prototype, "prepare");
    const { backend, db } = createLocalSqliteBackend(stableOptions);
    const sqlite = rawClient(db);
    try {
      const staleInsert = await manualTransaction(sqlite, async () => {
        const insert = backend.adoptTransaction(db).insertNode;
        await insert(nodeInput("first"));
        return insert;
      });
      const sent: string[] = [];
      const detach = sqliteTap(sqlite).attach((statement, execute) => {
        sent.push(statement);
        return execute();
      });
      try {
        await expect(staleInsert(nodeInput("idle"))).rejects.toBeInstanceOf(
          TransactionDoomedError,
        );
        expect(sent).toEqual([]);
        await manualTransaction(sqlite, async () => {
          sent.length = 0;
          await expect(
            staleInsert(nodeInput("foreign")),
          ).rejects.toBeInstanceOf(TransactionClosedError);
          expect(sent).toEqual([]);
          prepare.mockClear();
          const currentInsert = backend.adoptTransaction(db).insertNode;
          await expect(
            currentInsert(nodeInput("second")),
          ).resolves.toMatchObject({ id: "second" });
          expect(prepare.mock.calls).toEqual([]);
        });
      } finally {
        detach();
      }
      expect(
        sqlite.prepare("SELECT id FROM typegraph_nodes ORDER BY id").all(),
      ).toEqual([{ id: "first" }, { id: "second" }]);
    } finally {
      await backend.close();
    }
  });

  it("gives each backend its own cache even when both wrap the same connection", async () => {
    const sqlite = new Database(":memory:");
    try {
      const db = drizzle(sqlite);
      const prepare = vi.spyOn(sqlite, "prepare");
      const firstBackend = createSqliteBackend(db, stableOptions);
      const secondBackend = createSqliteBackend(db, stableOptions);
      await createAdapterStoreWithSchema(graph, firstBackend);

      await manualTransaction(sqlite, () =>
        firstBackend.adoptTransaction(db).insertNode(nodeInput("first")),
      );
      prepare.mockClear();
      await manualTransaction(sqlite, () =>
        secondBackend.adoptTransaction(db).insertNode(nodeInput("second")),
      );
      expect(
        prepare.mock.calls.some(([source]) =>
          source.includes('INSERT INTO "typegraph_nodes"'),
        ),
      ).toBe(true);

      prepare.mockClear();
      await manualTransaction(sqlite, () =>
        firstBackend.adoptTransaction(db).insertNode(nodeInput("third")),
      );
      await manualTransaction(sqlite, () =>
        secondBackend.adoptTransaction(db).insertNode(nodeInput("fourth")),
      );
      expect(prepare.mock.calls).toEqual([]);
    } finally {
      sqlite.close();
    }
  });

  it("checks the live transaction again after a cold prepare callback rolls it back", async () => {
    const sqlite = new Database(":memory:");
    try {
      const db = drizzle(sqlite);
      const originalPrepare = sqlite.prepare.bind(sqlite);
      let insertPrepares = 0;
      let armed = false;
      vi.spyOn(sqlite, "prepare").mockImplementation((source) => {
        const statement = originalPrepare(source);
        if (source.includes('INSERT INTO "typegraph_nodes"')) {
          insertPrepares++;
          if (armed) sqlite.exec("ROLLBACK");
        }
        return statement;
      });
      const backend = createSqliteBackend(db, stableOptions);
      await createAdapterStoreWithSchema(graph, backend);

      sqlite.exec("BEGIN");
      const sent: string[] = [];
      const detach = sqliteTap(sqlite).attach((statement, execute) => {
        sent.push(statement);
        return execute();
      });
      try {
        armed = true;
        await expect(
          backend.adoptTransaction(db).insertNode(nodeInput("cold")),
        ).rejects.toBeInstanceOf(TransactionDoomedError);
        expect(insertPrepares).toBe(1);
        expect(sent).toEqual(["ROLLBACK"]);
      } finally {
        detach();
      }
      expect(await backend.getNode(graph.id, "Item", "cold")).toBeUndefined();
      armed = false;
      await manualTransaction(sqlite, () =>
        backend.adoptTransaction(db).insertNode(nodeInput("retry")),
      );
      expect(insertPrepares).toBe(2);
    } finally {
      sqlite.close();
    }
  });

  it("refuses a changed prepare on the original Drizzle database before the next adoption", async () => {
    const sqlite = new Database(":memory:");
    try {
      const db = drizzle(sqlite);
      const backend = createSqliteBackend(db, stableOptions);
      const [store] = await createAdapterStoreWithSchema(graph, backend);
      await manualTransaction(sqlite, () =>
        store.withTransaction(db).nodes.Item.create({ label: "warm" }),
      );

      sqlite.exec("BEGIN");
      const replacedPrepare = vi.spyOn(sqlite, "prepare");
      const sent: string[] = [];
      const detach = sqliteTap(sqlite).attach((statement, execute) => {
        sent.push(statement);
        return execute();
      });
      try {
        expect(() => store.withTransaction(db)).toThrow(ConfigurationError);
        expect(sent).toEqual([]);
        expect(replacedPrepare).not.toHaveBeenCalled();
      } finally {
        detach();
        sqlite.exec("ROLLBACK");
      }
    } finally {
      sqlite.close();
    }
  });

  it("refuses a changed native client on the original Drizzle database", async () => {
    const sqlite = new Database(":memory:");
    const replacement = new Database(":memory:");
    try {
      const db = drizzle(sqlite);
      const backend = createSqliteBackend(db, stableOptions);
      await createAdapterStoreWithSchema(graph, backend);
      await manualTransaction(sqlite, () =>
        backend.adoptTransaction(db).insertNode(nodeInput("warm")),
      );
      sqlite.exec("BEGIN");
      replacement.exec("BEGIN");
      Object.defineProperty(db, "$client", { value: replacement });
      const prepare = vi.spyOn(replacement, "prepare");
      expect(() => backend.adoptTransaction(db)).toThrow(ConfigurationError);
      expect(prepare).not.toHaveBeenCalled();
      expect(sqlite.inTransaction).toBe(true);
      expect(replacement.inTransaction).toBe(true);
    } finally {
      replacement.close();
      sqlite.close();
    }
  });

  it("refuses disabled interactive transactions", () => {
    const sqlite = new Database(":memory:");
    try {
      expect(() =>
        createSqliteBackend(drizzle(sqlite), {
          ...stableOptions,
          capabilities: { execution: { interactiveTransactions: false } },
        }),
      ).toThrow(ConfigurationError);
    } finally {
      sqlite.close();
    }
  });

  it("rejects a prepared statement owned by a different connection before sending", async () => {
    const sqlite = new Database(":memory:");
    const foreign = new Database(":memory:");
    try {
      const db = drizzle(sqlite);
      const prepare = sqlite.prepare.bind(sqlite);
      vi.spyOn(sqlite, "prepare").mockImplementation((source) =>
        source.includes('INSERT INTO "typegraph_nodes"') ?
          foreign.prepare(source)
        : prepare(source),
      );
      const backend = createSqliteBackend(db, stableOptions);
      await createAdapterStoreWithSchema(graph, backend);
      await createAdapterStoreWithSchema(
        graph,
        createSqliteBackend(drizzle(foreign), stableOptions),
      );
      await expect(
        manualTransaction(sqlite, () =>
          backend.adoptTransaction(db).insertNode(nodeInput("wrong")),
        ),
      ).rejects.toBeInstanceOf(ConfigurationError);
      expect(foreign.prepare("SELECT id FROM typegraph_nodes").all()).toEqual(
        [],
      );
    } finally {
      foreign.close();
      sqlite.close();
    }
  });

  it("refuses an unknown configuration mode", () => {
    const sqlite = new Database(":memory:");
    try {
      expect(() => {
        createSqliteBackend(drizzle(sqlite), {
          // @ts-expect-error -- exercise runtime validation of JavaScript input.
          adoptionStatementCache: "unknown-mode",
        });
      }).toThrow(ConfigurationError);
    } finally {
      sqlite.close();
    }
  });

  it("refuses the opt-in on libSQL at construction", () => {
    const libsql = createClient({ url: "file::memory:" });
    try {
      expect(() => {
        createSqliteBackend(drizzleLibsql(libsql), stableOptions);
      }).toThrow(ConfigurationError);
    } finally {
      libsql.close();
    }
  });
});
