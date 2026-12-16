/**
 * An update of a kind with uniqueness claims decides its claim plan from
 * state beside the row it read. The row predicate
 * (`nodeUpdatePrecondition: "version-and-props"`) does not cover that state:
 * a peer can move the row onto the key the update is about to probe, then
 * delete it and create it again with its original version and props, and the
 * update commits a key no claim reserves. Such an update therefore runs only
 * where the actual transaction target declares `"held-read"`, and is refused
 * with `NODE_UPDATE_CLAIMS_REQUIRE_HELD_READ` before any statement on an
 * interactive backend that declares the weaker level. Updates of a kind with
 * no unique constraint keep running there.
 *
 * REVERT CHECK: with `assertClaimReadsHeld` (`node-row-precondition.ts`)
 * returning without refusing, every "refuses" case fails: the update is
 * written, and the caught refusal commits a fresh row.
 */
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";

import {
  createStoreWithSchema,
  defineGraph,
  defineNode,
  type GraphBackend,
} from "../src";
import { backendKeys, deriveBackend } from "../src/backend/derive-backend";
import { createLocalSqliteBackend } from "../src/backend/sqlite/local";
import { TransactionDoomedError } from "../src/errors";

const Tag = defineNode("Tag", {
  schema: z.object({ name: z.string(), note: z.string().optional() }),
});
const Note = defineNode("Note", {
  schema: z.object({ text: z.string() }),
});

const graph = defineGraph({
  id: "node_update_claims_require_held_read",
  nodes: {
    Tag: {
      type: Tag,
      unique: [
        {
          name: "tag_name",
          fields: ["name"],
          scope: "kind",
          collation: "binary",
        },
      ],
    },
    Note: { type: Note },
  },
  edges: {},
});

/** A property of a node a read returned, or `undefined` when none was. */
function propertyOf(node: unknown, key: string): unknown {
  return (node as Readonly<Record<string, unknown>> | undefined)?.[key];
}

const closers: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

type Calls = string[];

/**
 * Every function member of `target` forwarded through an overlay that records
 * its name, with the capabilities restated at `"version-and-props"`: a custom
 * interactive backend that keeps the row predicate but does not hold the read.
 */
function weakerLevel<B extends object>(target: B, calls: Calls): B {
  const overlay: Record<string, unknown> = {
    capabilities: {
      ...(target as unknown as GraphBackend).capabilities,
      nodeUpdatePrecondition: "version-and-props",
    },
  };
  for (const key of backendKeys(target)) {
    if (typeof key !== "string") continue;
    const member = (target as unknown as Record<string, unknown>)[key];
    if (typeof member !== "function" || key === "transaction") continue;
    overlay[key] = (...args: unknown[]): unknown => {
      calls.push(key);
      return (member as (...parameters: unknown[]) => unknown).apply(
        target,
        args,
      );
    };
  }
  return deriveBackend(target, overlay as never);
}

function customBackend(): Readonly<{
  base: GraphBackend;
  backend: GraphBackend;
  calls: Calls;
}> {
  const { backend: base } = createLocalSqliteBackend();
  closers.push(() => base.close());
  const calls: Calls = [];
  const backend = deriveBackend(weakerLevel(base, calls), {
    transaction: (fn, options) => {
      calls.push("transaction");
      return base.transaction((tx) => fn(weakerLevel(tx, calls)), options);
    },
  });
  return { base, backend, calls };
}

function codeOf(error: unknown): unknown {
  return (error as { details?: { code?: unknown } }).details?.code;
}

async function outcome(run: () => Promise<unknown>): Promise<
  Readonly<{
    code: unknown;
    kind?: unknown;
    constraint?: unknown;
  }>
> {
  try {
    await run();
    return { code: "written" };
  } catch (error) {
    const details = (error as { details?: Record<string, unknown> }).details;
    return {
      code: codeOf(error),
      kind: details?.["kind"],
      constraint: details?.["constraint"],
    };
  }
}

const REFUSED = {
  code: "NODE_UPDATE_CLAIMS_REQUIRE_HELD_READ",
  kind: "Tag",
  constraint: "tag_name",
} as const;

describe("an update of a claimed kind through an interactive backend that does not hold its read", () => {
  it("declares the weaker level", () => {
    const { backend } = customBackend();
    expect(backend.capabilities.nodeUpdatePrecondition).toBe(
      "version-and-props",
    );
    expect(backend.capabilities.execution.interactiveTransactions).toBe(true);
  });

  for (const entry of [
    {
      name: "update",
      run: (nodes: Collections) =>
        nodes.Tag.update("tag" as never, { name: "moved" }),
    },
    {
      name: "bulkReplaceById",
      run: (nodes: Collections) =>
        nodes.Tag.bulkReplaceById([{ id: "tag", props: { name: "moved" } }]),
    },
  ] as const) {
    it(`refuses ${entry.name} with zero statements`, async () => {
      const { base, backend, calls } = customBackend();
      const [seed] = await createStoreWithSchema(graph, base);
      await seed.nodes.Tag.create({ name: "before" }, { id: "tag" });
      const [store] = await createStoreWithSchema(graph, backend);

      calls.length = 0;
      const result = await outcome(() =>
        entry.run(store.nodes as unknown as Collections),
      );

      expect({ result, calls }).toEqual({ result: REFUSED, calls: [] });
      expect(
        propertyOf(await seed.nodes.Tag.getById("tag" as never), "name"),
      ).toBe("before");
    });
  }

  for (const entry of [
    {
      name: "upsertById of a live row",
      seed: "live",
      run: (nodes: Collections) =>
        nodes.Tag.upsertById("tag", { name: "moved" }),
    },
    {
      name: "bulkUpsertById of a live row",
      seed: "live",
      run: (nodes: Collections) =>
        nodes.Tag.bulkUpsertById([{ id: "tag", props: { name: "moved" } }]),
    },
    {
      name: "getOrCreateByConstraint with ifExists update",
      seed: "live",
      run: (nodes: Collections) =>
        nodes.Tag.getOrCreateByConstraint(
          "tag_name",
          { name: "before", note: "noted" },
          { ifExists: "update" },
        ),
    },
    {
      name: "create on a tombstone (the resurrecting leg)",
      seed: "tombstone",
      run: (nodes: Collections) =>
        nodes.Tag.create({ name: "moved" }, { id: "tag" }),
    },
    {
      name: "bulkCreate on a tombstone",
      seed: "tombstone",
      run: (nodes: Collections) =>
        nodes.Tag.bulkCreate([{ id: "tag", props: { name: "moved" } }]),
    },
  ] as const) {
    it(`refuses ${entry.name} before it writes`, async () => {
      const { base, backend, calls } = customBackend();
      const [seed] = await createStoreWithSchema(graph, base);
      await seed.nodes.Tag.create({ name: "before" }, { id: "tag" });
      if (entry.seed === "tombstone")
        await seed.nodes.Tag.delete("tag" as never);
      const [store] = await createStoreWithSchema(graph, backend);

      calls.length = 0;
      const result = await outcome(() =>
        entry.run(store.nodes as unknown as Collections),
      );

      expect(result).toEqual(REFUSED);
      expect(calls.filter((name) => WRITE_MEMBER.test(name))).toEqual([]);
      const stored = await seed.nodes.Tag.getById("tag" as never, {
        temporalMode: "includeTombstones",
      });
      expect({ name: stored?.name, note: stored?.note }).toEqual({
        name: "before",
        note: undefined,
      });
    });
  }

  it("refuses an import that updates existing rows of a claimed kind, before any chunk", async () => {
    const { importGraph } = await import("../src/interchange");
    const { base, backend } = customBackend();
    const [seed] = await createStoreWithSchema(graph, base);
    await seed.nodes.Tag.create({ name: "before" }, { id: "tag" });
    const [store] = await createStoreWithSchema(graph, backend);

    const result = await outcome(() =>
      importGraph(
        store,
        {
          formatVersion: "1.0",
          exportedAt: new Date().toISOString(),
          source: {
            type: "typegraph-export",
            graphId: graph.id,
            schemaVersion: 1,
          },
          nodes: [{ kind: "Tag", id: "tag", properties: { name: "moved" } }],
          edges: [],
        } as never,
        { onConflict: "update", onUnknownProperty: "error" } as never,
      ),
    );

    expect(result).toEqual(REFUSED);
    expect(
      propertyOf(await seed.nodes.Tag.getById("tag" as never), "name"),
    ).toBe("before");
  });

  it("admits updates of a kind with no unique constraint", async () => {
    const { base, backend } = customBackend();
    const [seed] = await createStoreWithSchema(graph, base);
    await seed.nodes.Note.create({ text: "before" }, { id: "note" });
    const [store] = await createStoreWithSchema(graph, backend);

    await store.nodes.Note.update("note" as never, { text: "after" });
    await store.nodes.Note.bulkUpsertById([
      { id: "note", props: { text: "upserted" } },
      { id: "fresh", props: { text: "fresh" } },
    ]);

    expect({
      note: propertyOf(await seed.nodes.Note.getById("note" as never), "text"),
      fresh: propertyOf(
        await seed.nodes.Note.getById("fresh" as never),
        "text",
      ),
    }).toEqual({ note: "upserted", fresh: "fresh" });
  });

  it("writes nothing when the refusal is caught inside store.transaction()", async () => {
    const { base, backend } = customBackend();
    const [seed] = await createStoreWithSchema(graph, base);
    await seed.nodes.Tag.create({ name: "before" }, { id: "tag" });
    const [store] = await createStoreWithSchema(graph, backend);

    // `customBackend()` wraps every member including `getNodes`; the
    // `bulkUpsertById` refusal follows that decorated partition read, which is
    // effect-bearing under CONTRACT.md Terms + G2, so settlement dooms the
    // transaction and writes nothing.
    const caught: unknown[] = [];
    await expect(
      store.transaction(async (tx) => {
        for (const run of [
          () => tx.nodes.Tag.update("tag" as never, { name: "moved" }),
          () =>
            tx.nodes.Tag.bulkUpsertById([
              { id: "tag", props: { name: "moved" } },
              { id: "fresh", props: { name: "fresh" } },
            ]),
        ]) {
          try {
            await run();
          } catch (error) {
            caught.push(codeOf(error));
          }
        }
      }),
    ).rejects.toBeInstanceOf(TransactionDoomedError);

    expect({
      caught,
      tag: propertyOf(await seed.nodes.Tag.getById("tag" as never), "name"),
      fresh: await seed.nodes.Tag.getById("fresh" as never),
    }).toEqual({
      caught: [REFUSED.code, REFUSED.code],
      tag: "before",
      fresh: undefined,
    });
  });
});

/** Backend members that write rows or claims. */
const WRITE_MEMBER =
  /^(insert|update|upsert|delete|hardDelete|softDelete|retire|purge|execute(?!Raw)|claim)/u;

type TagCollection = Readonly<{
  update: (id: never, props: Record<string, unknown>) => Promise<unknown>;
  upsertById: (id: string, props: Record<string, unknown>) => Promise<unknown>;
  bulkUpsertById: (
    items: readonly Readonly<{ id: string; props: Record<string, unknown> }>[],
  ) => Promise<unknown>;
  bulkReplaceById: (
    items: readonly Readonly<{ id: string; props: Record<string, unknown> }>[],
  ) => Promise<unknown>;
  bulkCreate: (
    items: readonly Readonly<{ id: string; props: Record<string, unknown> }>[],
  ) => Promise<unknown>;
  create: (
    props: Record<string, unknown>,
    options: Readonly<{ id: string }>,
  ) => Promise<unknown>;
  getOrCreateByConstraint: (
    constraint: string,
    props: Record<string, unknown>,
    options: Readonly<{ ifExists: "update" }>,
  ) => Promise<unknown>;
}>;

type Collections = Readonly<{ Tag: TagCollection }>;
