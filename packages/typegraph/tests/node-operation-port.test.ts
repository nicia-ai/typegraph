import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { createAdapterStore, defineGraph, defineNode } from "../src";
import { generateSqliteDDL } from "../src/backend/drizzle/ddl";
import { createSqliteBackend } from "../src/backend/drizzle/sqlite";
import { tables } from "../src/backend/sqlite";
import { NodeOperationPort } from "../src/store/node-operation-port";

const Person = defineNode("Person", { schema: z.object({ name: z.string() }) });
const Note = defineNode("Note", { schema: z.object({ name: z.string() }) });

function fixture() {
  const graph = defineGraph({
    id: "node_operation_port",
    nodes: { Person: { type: Person }, Note: { type: Note } },
    edges: {},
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

describe("node operation port", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("resolves a bundled adoption's port on first valid kind access", async () => {
    const { graph, sqlite, db, backend, readDefaultTemporalMode } = fixture();
    try {
      const store = createAdapterStore(graph, backend);
      const executeCreate = vi.spyOn(
        NodeOperationPort.prototype,
        "executeCreate",
      );
      readDefaultTemporalMode.mockClear();
      sqlite.exec("BEGIN");
      const empty = store.withTransaction(db);
      expect(empty.nodes).toBe(empty.nodes);
      expect(readDefaultTemporalMode).not.toHaveBeenCalled();
      sqlite.exec("COMMIT");

      sqlite.exec("BEGIN");
      const first = store.withTransaction(db);
      expect(readDefaultTemporalMode).not.toHaveBeenCalled();
      const people = first.nodes.Person;
      expect(people).toBe(first.nodes.Person);
      const notes = first.nodes.Note;
      expect(readDefaultTemporalMode).toHaveBeenCalledTimes(1);
      await people.create({ name: "first" });
      await notes.create({ name: "first note" });
      sqlite.exec("COMMIT");

      sqlite.exec("BEGIN");
      const second = store.withTransaction(db);
      await second.nodes.Person.create({ name: "second" });
      sqlite.exec("COMMIT");

      const [personPort, notePort, nextPort] = executeCreate.mock.contexts;
      expect(executeCreate).toHaveBeenCalledTimes(3);
      expect(personPort).toBe(notePort);
      expect(personPort).not.toBe(nextPort);
      if (!(personPort instanceof NodeOperationPort)) {
        throw new TypeError(
          "Create did not use its scoped node operation port.",
        );
      }
      expect(Object.getPrototypeOf(personPort)).toBe(
        NodeOperationPort.prototype,
      );
      expect(Object.hasOwn(personPort, "executeCreate")).toBe(false);
    } finally {
      sqlite.close();
    }
  });

  it("detaches writes with their original receiver and receipt scope", async () => {
    const { graph, sqlite, db, backend } = fixture();
    try {
      const store = createAdapterStore(graph, backend, { history: true });
      sqlite.exec("BEGIN");
      const outcome = await store.withRecordedTransaction(db, async (tx) => {
        const measured = await tx.measure(async (scope) => {
          const create = scope.nodes.Person.create;
          expect(scope.nodes.Person.create).toBe(create);
          const otherReceiver = { createFromRecord: vi.fn() };
          await expect(
            Reflect.apply(create, otherReceiver, [{ name: "original scope" }]),
          ).resolves.toMatchObject({ name: "original scope" });
          expect(otherReceiver.createFromRecord).not.toHaveBeenCalled();
          return create;
        });
        expect(measured.receipt.writes.nodes).toEqual({ Person: 1 });
        return measured.result;
      });
      expect(outcome.receipt.writes.nodes).toEqual({ Person: 1 });
      await expect(outcome.result({ name: "sealed" })).rejects.toThrow();
      sqlite.exec("COMMIT");

      const people = await store.nodes.Person.find();
      expect(people.map((person) => person.name)).toEqual(["original scope"]);
    } finally {
      sqlite.close();
    }
  });
});
