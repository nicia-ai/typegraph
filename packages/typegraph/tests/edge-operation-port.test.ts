import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import {
  createAdapterStore,
  defineEdge,
  defineGraph,
  defineNode,
} from "../src";
import { generateSqliteDDL } from "../src/backend/drizzle/ddl";
import { createSqliteBackend } from "../src/backend/drizzle/sqlite";
import { tables } from "../src/backend/sqlite";
import { EdgeOperationPort } from "../src/store/edge-operation-port";

const Person = defineNode("Person", { schema: z.object({ name: z.string() }) });
const knows = defineEdge("knows", { schema: z.object({ label: z.string() }) });
const follows = defineEdge("follows");

function fixture() {
  const graph = defineGraph({
    id: "edge_operation_port",
    nodes: { Person: { type: Person } },
    edges: {
      knows: { type: knows, from: [Person], to: [Person] },
      follows: { type: follows, from: [Person], to: [Person] },
    },
  });
  const readDefaultTemporalMode = vi.fn(() => "current" as const);
  Object.defineProperty(graph.defaults, "temporalMode", {
    get: readDefaultTemporalMode,
  });
  const sqlite = new Database(":memory:");
  for (const statement of generateSqliteDDL(tables)) {
    if (!statement.includes(tables.fulltextTableName)) sqlite.exec(statement);
  }
  const db = drizzle(sqlite);
  const backend = createSqliteBackend(db, {
    executionProfile: { isSync: true },
    tables,
  });
  return { graph, sqlite, db, backend, readDefaultTemporalMode };
}

describe("edge operation port", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("resolves one port for valid edge kinds on each bundled adoption", async () => {
    const { graph, sqlite, db, backend, readDefaultTemporalMode } = fixture();
    try {
      const store = createAdapterStore(graph, backend);
      const from = await store.nodes.Person.create({ name: "from" });
      const to = await store.nodes.Person.create({ name: "to" });
      const executeCreate = vi.spyOn(
        EdgeOperationPort.prototype,
        "executeCreate",
      );
      readDefaultTemporalMode.mockClear();

      sqlite.exec("BEGIN");
      const empty = store.withTransaction(db);
      expect(empty.edges).toBe(empty.edges);
      expect(() => {
        Reflect.get(empty.edges, "missing");
      }).toThrow();
      expect(readDefaultTemporalMode).not.toHaveBeenCalled();
      sqlite.exec("COMMIT");

      sqlite.exec("BEGIN");
      const first = store.withTransaction(db);
      expect(readDefaultTemporalMode).not.toHaveBeenCalled();
      const firstKnows = first.edges.knows;
      expect(first.edges.knows).toBe(firstKnows);
      const firstFollows = first.edges.follows;
      expect(readDefaultTemporalMode).toHaveBeenCalledTimes(1);
      await firstKnows.create(from, to, { label: "first" });
      await firstFollows.create(from, to, {});
      sqlite.exec("COMMIT");

      sqlite.exec("BEGIN");
      const second = store.withTransaction(db);
      await second.edges.knows.create(from, to, { label: "second" });
      sqlite.exec("COMMIT");

      const [knowsPort, followsPort, nextPort] = executeCreate.mock.contexts;
      expect(executeCreate).toHaveBeenCalledTimes(3);
      expect(knowsPort).toBe(followsPort);
      expect(knowsPort).not.toBe(nextPort);
      if (!(knowsPort instanceof EdgeOperationPort)) {
        throw new TypeError(
          "Create did not use its scoped edge operation port.",
        );
      }
      expect(Object.getPrototypeOf(knowsPort)).toBe(
        EdgeOperationPort.prototype,
      );
      expect(Object.hasOwn(knowsPort, "executeCreate")).toBe(false);
    } finally {
      sqlite.close();
    }
  });

  it("keeps an extracted edge write on its original receipt scope", async () => {
    const { graph, sqlite, db, backend } = fixture();
    try {
      const store = createAdapterStore(graph, backend, { history: true });
      const from = await store.nodes.Person.create({ name: "from" });
      const to = await store.nodes.Person.create({ name: "to" });
      sqlite.exec("BEGIN");
      const outcome = await store.withRecordedTransaction(db, async (tx) => {
        const measured = await tx.measure(async (scope) => {
          const create = scope.edges.knows.create;
          expect(scope.edges.knows.create).toBe(create);
          await expect(
            Reflect.apply(create, tx.edges.follows, [
              from,
              to,
              { label: "scoped" },
            ]),
          ).resolves.toMatchObject({ kind: "knows", label: "scoped" });
          return create;
        });
        expect(measured.receipt.writes.edges).toEqual({ knows: 1 });
        return measured.result;
      });
      expect(outcome.receipt.writes.edges).toEqual({ knows: 1 });
      await expect(
        outcome.result(from, to, { label: "sealed" }),
      ).rejects.toThrow();
      sqlite.exec("COMMIT");

      const persisted = await store.edges.knows.findFrom(from);
      expect(persisted.map((edge) => edge.label)).toEqual(["scoped"]);
      expect(await store.edges.follows.findFrom(from)).toEqual([]);
    } finally {
      sqlite.close();
    }
  });
});
