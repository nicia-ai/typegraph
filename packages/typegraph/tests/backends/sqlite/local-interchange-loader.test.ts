import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { defineEdge, defineGraph, defineNode } from "../../../src";
import { openLocalSqliteStoreFromInterchange } from "../../../src/backend/sqlite/local-store";
import { type GraphData } from "../../../src/interchange";

const Person = defineNode("Person", {
  schema: z.object({ name: z.string() }),
});
const knows = defineEdge("knows", { schema: z.object({}) });
const graph = defineGraph({
  id: "local_interchange_loader",
  nodes: { Person: { type: Person } },
  edges: { knows: { type: knows, from: [Person], to: [Person] } },
});

const snapshot = {
  formatVersion: "1.0",
  exportedAt: "2026-11-26T00:00:00.000Z",
  source: { type: "external" },
  nodes: [
    { kind: "Person", id: "alice", properties: { name: "Alice" } },
    { kind: "Person", id: "bob", properties: { name: "Bob" } },
  ],
  edges: [
    {
      kind: "knows",
      id: "alice-knows-bob",
      from: { kind: "Person", id: "alice" },
      to: { kind: "Person", id: "bob" },
      properties: {},
    },
  ],
} satisfies GraphData;

afterEach(() => {
  vi.restoreAllMocks();
});

describe("openLocalSqliteStoreFromInterchange", () => {
  it("loads nodes and edges into a fresh store that stays open for its owner", async () => {
    const close = vi.spyOn(Database.prototype, "close");
    const store = await openLocalSqliteStoreFromInterchange(graph, snapshot);
    try {
      expect(await store.nodes.Person.find()).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: "alice", name: "Alice" }),
          expect.objectContaining({ id: "bob", name: "Bob" }),
        ]),
      );
      expect(await store.edges.knows.find()).toMatchObject([
        { id: "alice-knows-bob", fromId: "alice", toId: "bob" },
      ]);
      expect(close).not.toHaveBeenCalled();

      const empty = await openLocalSqliteStoreFromInterchange(graph, {
        ...snapshot,
        nodes: [],
        edges: [],
      });
      try {
        expect(await empty.nodes.Person.find()).toEqual([]);
      } finally {
        await empty.close();
      }
    } finally {
      await store.close();
    }
    expect(close).toHaveBeenCalledTimes(2);
    expect(close.mock.contexts).toMatchObject([
      { open: false },
      { open: false },
    ]);
  });

  it("validates the snapshot before the SQLite factory starts provisioning", async () => {
    const pragma = vi.spyOn(Database.prototype, "pragma");
    const close = vi.spyOn(Database.prototype, "close");

    await expect(
      openLocalSqliteStoreFromInterchange(graph, {
        ...snapshot,
        nodes: "invalid",
      }),
    ).rejects.toBeInstanceOf(z.ZodError);
    expect(pragma).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
  });

  it("closes the native connection when an edge fails after importing nodes", async () => {
    const close = vi.spyOn(Database.prototype, "close");
    const [edge] = snapshot.edges;
    await expect(
      openLocalSqliteStoreFromInterchange(graph, {
        ...snapshot,
        edges: [{ ...edge, to: { kind: "Person", id: "missing" } }],
      }),
    ).rejects.toMatchObject({
      code: "LOCAL_SQLITE_INTERCHANGE_IMPORT_FAILED",
      details: {
        errors: [{ entityType: "edge", kind: "knows", id: "alice-knows-bob" }],
      },
    });

    expect(close).toHaveBeenCalledExactlyOnceWith();
    expect(close.mock.contexts[0]).toHaveProperty("open", false);
  });

  it("preserves a thrown import error even if cleanup also throws", async () => {
    const close = vi.spyOn(Database.prototype, "close");
    const cleanup = vi.fn(function (this: Database.Database) {
      close.mockRestore();
      this.close();
      throw new Error("secondary cleanup failure");
    });
    close.mockImplementationOnce(cleanup);

    await expect(
      openLocalSqliteStoreFromInterchange(graph, {
        ...snapshot,
        formatVersion: "3.0",
        identity: {
          profile: "typegraph-identity-v1",
          mode: "state",
          assertions: [],
        },
      }),
    ).rejects.toMatchObject({
      details: { code: "IDENTITY_IMPORT_REQUIRES_PROFILE" },
    });
    expect(cleanup).toHaveBeenCalledExactlyOnceWith();
    expect(cleanup.mock.contexts[0]).toHaveProperty("open", false);
  });

  it("forwards import policy options", async () => {
    const store = await openLocalSqliteStoreFromInterchange(
      graph,
      {
        ...snapshot,
        nodes: [
          {
            kind: "Person",
            id: "alice",
            properties: { name: "Alice", extra: "ignored" },
          },
        ],
        edges: [],
      },
      { onUnknownProperty: "strip" },
    );
    try {
      const [alice] = await store.nodes.Person.find();
      expect(alice).toMatchObject({ id: "alice", name: "Alice" });
      expect(alice).not.toHaveProperty("extra");
    } finally {
      await store.close();
    }
  });

  it.each([
    { option: "onStreamChunkError", value: "continue" },
    { option: "path", value: "unsupported.db" },
  ])("refuses $option before opening SQLite", async ({ option, value }) => {
    const pragma = vi.spyOn(Database.prototype, "pragma");
    const options = { onConflict: "error", [option]: value } as const;
    await expect(
      openLocalSqliteStoreFromInterchange(graph, snapshot, options),
    ).rejects.toMatchObject({
      details: {
        code: "INTERCHANGE_OPTION_UNKNOWN",
        option,
      },
    });
    expect(pragma).not.toHaveBeenCalled();
  });
});
