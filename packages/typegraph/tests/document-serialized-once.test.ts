/**
 * How often one write turns a document into JSON text and back, and how often
 * a statement binds it. The document is the part of a write whose size the
 * caller chooses, so each extra copy is a cost that grows with it.
 */
import { type SQL, sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { createStoreWithSchema, defineGraph, defineNode } from "../src";
import { buildVerifiedEdgeResolvedUpdate } from "../src/backend/drizzle/operations/edges";
import { buildVerifiedNodeResolvedUpdate } from "../src/backend/drizzle/operations/nodes";
import { tables } from "../src/backend/drizzle/schema/postgres";
import { requireDefined } from "../src/utils/presence";
import { createTestBackend } from "./test-utils";

const BODY = "b".repeat(2000);
const TIMESTAMP = "2030-01-01T00:00:00.000Z";
const Note = defineNode("Note", {
  schema: z.object({ title: z.string(), body: z.string() }),
});
const graph = defineGraph({
  id: "document_once",
  nodes: {
    Note: {
      type: Note,
      unique: [
        {
          name: "title",
          fields: ["title"],
          scope: "kind",
          collation: "binary",
        },
      ],
    },
  },
  edges: {},
});

function holdsDocument(text: unknown): boolean {
  return typeof text === "string" && text.includes(BODY);
}

async function openStore() {
  const [store] = await createStoreWithSchema(graph, createTestBackend());
  return store;
}

describe("JSON work of one write", () => {
  const stringify = vi.spyOn(JSON, "stringify");
  const parse = vi.spyOn(JSON, "parse");
  let store: Awaited<ReturnType<typeof openStore>>;

  beforeEach(async () => {
    store = await openStore();
    stringify.mockClear();
    parse.mockClear();
  });
  afterEach(() => {
    vi.clearAllMocks();
  });

  function documentPasses() {
    return {
      serialized: stringify.mock.results.filter(({ value }) =>
        holdsDocument(value),
      ).length,
      parsed: parse.mock.calls.filter(([text]) => holdsDocument(text)).length,
    };
  }

  it("serializes each created document once", async () => {
    await store.nodes.Note.bulkCreate([
      { props: { title: "a", body: BODY } },
      { props: { title: "b", body: BODY } },
    ]);
    expect(documentPasses().serialized).toBe(2);
  });

  it("parses the row an update reads and the row it writes once each", async () => {
    const { id } = await store.nodes.Note.create({ title: "a", body: BODY });
    stringify.mockClear();
    parse.mockClear();
    await store.nodes.Note.update(id, { title: "b" });
    expect(documentPasses()).toEqual({ serialized: 1, parsed: 2 });
  });

  it("serializes no document to compare and set one field", async () => {
    const { id } = await store.nodes.Note.create({ title: "a", body: BODY });
    stringify.mockClear();
    await store.nodes.Note.compareAndSet(id, {
      expected: { title: "a" },
      patch: { title: "b" },
    });
    expect(documentPasses().serialized).toBe(0);
  });
});

describe("documents a fused update binds", () => {
  const fence = { graphId: graph.id, expectedVersion: 1 };
  const props = { title: "after", body: BODY };

  function timesBound(statement: SQL | undefined): number {
    const { params } = new PgDialect().sqlToQuery(requireDefined(statement));
    return params.filter((value) => value === JSON.stringify(props)).length;
  }

  it("binds a node's new document once", () => {
    const entries = ["n1", "n2"].map((id) => ({
      graphId: graph.id,
      kind: "Note",
      id,
      props,
      expectedVersion: 1,
      expectedProps: "{}",
    }));
    const statement = buildVerifiedNodeResolvedUpdate(
      tables,
      "postgres",
      entries,
      TIMESTAMP,
      fence,
      sql`FOR SHARE`,
    );
    expect(timesBound(statement)).toBe(entries.length);
  });

  it("binds an edge's new document once", () => {
    const entries = ["e1", "e2"].map((id) => ({
      existing: {
        graph_id: graph.id,
        id,
        kind: "about",
        from_kind: "Note",
        from_id: "n1",
        to_kind: "Note",
        to_id: "n2",
        props: "{}",
        valid_from: undefined,
        valid_to: undefined,
        created_at: TIMESTAMP,
        updated_at: TIMESTAMP,
        deleted_at: undefined,
      },
      props,
    }));
    const statement = buildVerifiedEdgeResolvedUpdate(
      tables,
      "postgres",
      entries,
      TIMESTAMP,
      fence,
      sql`FOR SHARE`,
    );
    expect(timesBound(statement)).toBe(entries.length);
  });
});
