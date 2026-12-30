/**
 * A history store's node delete records what it deletes in its own second
 * statement. The oracle is the same store over a decorated backend, whose
 * deletes run the whole pipeline in a transaction. Both run the same steps on
 * one database, each on a graph of its own, and their outcomes and everything
 * they store are compared.
 */
import { drizzle } from "drizzle-orm/pglite";
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";

import {
  asNodeId,
  createStoreWithSchema,
  defineEdge,
  defineGraph,
  defineNode,
  searchable,
  type Store,
} from "../src";
import { createPostgresBackend } from "../src/backend/drizzle/postgres";
import { requireDefined } from "../src/utils/presence";
import { propertyRuns } from "./property/run-budget";
import {
  openRecordedPaths,
  type RecordedPaths,
  settledOutcome,
  withoutGeneratedValues,
} from "./recorded-autocommit-paths";

const Tag = defineNode("Tag", { schema: z.object({ label: z.string() }) });
const Post = defineNode("Post", { schema: z.object({ title: z.string() }) });
/** Each of these deletes in a transaction. */
const Searched = defineNode("Searched", {
  schema: z.object({ title: searchable({ language: "english" }) }),
});
const Cascading = defineNode("Cascading", { schema: z.object({}) });
const tagged = defineEdge("tagged", { schema: z.object({}) });

function tagGraph<const Id extends string>(id: Id) {
  return defineGraph({
    id,
    nodes: {
      Tag: {
        type: Tag,
        unique: [
          {
            name: "tag_label",
            fields: ["label"],
            scope: "kind",
            collation: "binary",
          },
        ],
      },
      Post: { type: Post },
      Searched: { type: Searched },
      Cascading: { type: Cascading, onDelete: "cascade" },
    },
    edges: { tagged: { type: tagged, from: [Post], to: [Tag] } },
  });
}
const fusedGraph = tagGraph("recorded_delete_fused");
const portableGraph = tagGraph("recorded_delete_portable");
type TagStore = Store<typeof fusedGraph> | Store<typeof portableGraph>;

const TAG_IDS = ["t0", "t1", "t2"] as const;
type TagId = (typeof TAG_IDS)[number];

type Step =
  | Readonly<{
      action:
        | "create"
        | "delete"
        | "hardDelete"
        | "connect"
        | "disconnect"
        | "forgetHistory";
      id: TagId;
    }>
  | Readonly<{ action: "bulkDelete"; ids: readonly TagId[] }>;

const step: fc.Arbitrary<Step> = fc.oneof(
  {
    weight: 6,
    arbitrary: fc.record({
      action: fc.constantFrom(
        "create" as const,
        "create" as const,
        "delete" as const,
        "delete" as const,
        "connect" as const,
        "disconnect" as const,
        "hardDelete" as const,
        "forgetHistory" as const,
      ),
      id: fc.constantFrom(...TAG_IDS),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      action: fc.constant("bulkDelete" as const),
      ids: fc.array(fc.constantFrom(...TAG_IDS), { maxLength: 4 }),
    }),
  },
);

const TIMES = new Set([
  "created_at",
  "updated_at",
  "deleted_at",
  "valid_from",
  "recorded_at",
  "history_id",
  "origin",
]);

const STORED_TABLES = [
  "nodes",
  "node_uniques",
  "edges",
  "recorded_nodes",
  "recorded_edges",
  "recorded_clock",
  "recorded_anchors",
];

const COMPLETION = '"recorded_deletion"';

type PlanNode = Readonly<{
  "Relation Name"?: string;
  "Actual Loops": number;
  Plans?: readonly PlanNode[];
}>;

function loopsOver(relation: string, plan: PlanNode): readonly number[] {
  return [
    ...(plan["Relation Name"] === relation ? [plan["Actual Loops"]] : []),
    ...(plan.Plans ?? []).flatMap((child) => loopsOver(relation, child)),
  ];
}

describe("recorded node delete", () => {
  let paths: RecordedPaths<typeof fusedGraph, typeof portableGraph>;

  beforeEach(async () => {
    paths = await openRecordedPaths(fusedGraph, portableGraph);
  });

  afterEach(async () => {
    await paths.backend.close();
  });

  async function apply(store: TagStore, step: Step): Promise<unknown> {
    const { Tag: tags } = store.nodes;
    if (step.action === "bulkDelete")
      return tags.bulkDelete(step.ids.map((id) => asNodeId<typeof Tag>(id)));
    const id = asNodeId<typeof Tag>(step.id);
    switch (step.action) {
      case "create": {
        const { id: created } = await tags.create({ label: step.id }, { id });
        return created;
      }
      case "delete": {
        return tags.delete(id);
      }
      case "hardDelete": {
        return tags.hardDelete(id);
      }
      case "connect": {
        await store.edges.tagged.create(
          { kind: "Post", id: "post" },
          { kind: "Tag", id },
          {},
          { id: `e-${step.id}` },
        );
        return undefined;
      }
      case "disconnect": {
        const edges = await store.edges.tagged.find();
        for (const edge of edges.filter((candidate) => candidate.toId === id))
          await store.edges.tagged.delete(edge.id);
        return undefined;
      }
      case "forgetHistory": {
        await paths.client.query(
          "DELETE FROM typegraph_recorded_nodes WHERE graph_id = $1 AND id = $2",
          [store.graphId, step.id],
        );
        return undefined;
      }
    }
  }

  async function stored(store: TagStore): Promise<unknown> {
    const tables = [];
    for (const table of STORED_TABLES) {
      const { rows } = await paths.client.query<{
        row: Record<string, unknown>;
      }>(
        `SELECT to_jsonb(stored) - 'graph_id' AS row FROM typegraph_${table} AS stored WHERE graph_id = $1`,
        [store.graphId],
      );
      const kept = rows.map(({ row }) =>
        JSON.stringify(
          Object.entries(row).map(([key, value]) => [
            key,
            TIMES.has(key) ? value !== null : value,
          ]),
        ),
      );
      tables.push([table, kept.toSorted()]);
    }
    return tables;
  }

  /** What `steps` do on each path, once each graph has a clock. */
  async function bothPaths(steps: readonly Step[]) {
    await paths.clear();
    const results: unknown[] = [];
    for (const store of [paths.fused, paths.portable]) {
      await store.nodes.Post.create({ title: "post" }, { id: "post" });
      const outcomes: unknown[] = [];
      for (const step of steps)
        outcomes.push(await settledOutcome(() => apply(store, step)));
      results.push({
        outcomes: withoutGeneratedValues(outcomes, store.graphId, []),
        stored: await stored(store),
      });
    }
    return results;
  }

  it("stores and refuses what a delete in a transaction does", async () => {
    let completions = 0;
    paths.rewriteWith((text) => {
      if (text.includes(COMPLETION)) completions += 1;
      return text;
    });
    await fc.assert(
      fc.asyncProperty(
        fc.array(step, { minLength: 2, maxLength: 8 }),
        async (steps) => {
          const [fused, portable] = await bothPaths(steps);
          expect(fused).toEqual(portable);
        },
      ),
      { numRuns: propertyRuns({ ci: 80, local: 40 }) },
    );
    expect(completions).toBeGreaterThan(0);
  }, 60_000);

  it.each([
    [
      "leaves the claims",
      "RETURNING 1",
      "AND FALSE RETURNING 1",
      [
        { action: "create", id: "t0" },
        { action: "delete", id: "t0" },
      ],
    ],
    [
      "leaves the interval open",
      "SET recorded_to =",
      "SET recorded_to = -1 +",
      [
        { action: "create", id: "t0" },
        { action: "delete", id: "t0" },
      ],
    ],
    [
      "does not see an edge",
      '"typegraph_edges"."to_kind" =',
      '"typegraph_edges"."to_kind" <>',
      [
        { action: "create", id: "t0" },
        { action: "connect", id: "t0" },
        { action: "delete", id: "t0" },
      ],
    ],
    [
      "records nothing",
      "WHERE NOT EXISTS (",
      "WHERE FALSE AND NOT EXISTS (",
      [
        { action: "create", id: "t0" },
        { action: "delete", id: "t0" },
      ],
    ],
  ] as const satisfies readonly (readonly [
    string,
    string | RegExp,
    string,
    readonly Step[],
  ])[])(
    "the comparison reports a statement that %s",
    async (_name, from, to, steps) => {
      const [fused, portable] = await bothPaths(steps);
      expect(fused).toEqual(portable);
      const rewritten = new Set<boolean>();
      paths.rewriteWith((text) => {
        if (!text.includes(COMPLETION)) return text;
        const changed = text.replace(from, to);
        rewritten.add(changed !== text);
        return changed;
      });
      const [changed, oracle] = await bothPaths(steps);
      expect([...rewritten]).toEqual([true]);
      expect(changed).not.toEqual(oracle);
    },
  );

  it("sends two statements for any number of nodes", async () => {
    const { fused, traffic } = paths;
    const tags = fused.nodes.Tag;
    await fused.nodes.Post.create({ title: "post" });
    for (const size of [1, 40]) {
      const created = await Promise.all(
        Array.from({ length: size }, (_, index) =>
          tags.create({ label: `label ${index}` }),
        ),
      );
      const ids = created.map(({ id }) => id);
      const sent = await traffic(() => tags.bulkDelete(ids));
      expect(sent.transactions).toBe(1);
      expect(sent.inTransactions).toHaveLength(2);
      expect(await tags.count()).toBe(0);
    }
  });

  it("splits a delete that needs more bind parameters than are allowed", async () => {
    const { client, traffic } = paths;
    const backend = createPostgresBackend(drizzle(client), {
      capabilities: { maxBindParameters: 100 },
      vector: false,
    });
    const [store] = await createStoreWithSchema(fusedGraph, backend, {
      history: true,
    });
    const posts = store.nodes.Post;
    for (const [size, fits] of [
      [2, true],
      [60, false],
    ] as const) {
      const created = await posts.bulkCreate(
        Array.from({ length: size }, () => ({ props: { title: "post" } })),
      );
      const sent = await traffic(() =>
        posts.bulkDelete(created.map(({ id }) => id)),
      );
      expect(
        sent.inTransactions.some((text) => text.includes(COMPLETION)),
      ).toBe(fits);
      expect(await posts.count()).toBe(0);
    }
  });

  /** How often the completion of one delete of `size` nodes read the edges. */
  async function edgeReads(size: number): Promise<readonly number[]> {
    const { client, fused } = paths;
    const posts = await fused.nodes.Post.bulkCreate(
      Array.from({ length: size }, () => ({ props: { title: "post" } })),
    );
    const plans: PlanNode[] = [];
    const transaction = client.transaction.bind(client);
    client.transaction = (run) =>
      transaction((session) => {
        const send = session.query.bind(session);
        session.query = (async (text: string, ...rest: readonly unknown[]) => {
          if (!text.includes(COMPLETION))
            return Reflect.apply(send, session, [text, ...rest]) as unknown;
          const explained = (await Reflect.apply(send, session, [
            `EXPLAIN (ANALYZE, FORMAT JSON) ${text}`,
            ...rest,
          ])) as { rows: { "QUERY PLAN": { Plan: PlanNode }[] }[] };
          for (const row of explained.rows)
            plans.push(...row["QUERY PLAN"].map(({ Plan }) => Plan));
          return explained;
        }) as typeof session.query;
        return run(session);
      });
    try {
      await fused.nodes.Post.bulkDelete(posts.map(({ id }) => id));
    } finally {
      client.transaction = transaction;
    }
    return plans.flatMap((plan) => loopsOver("typegraph_edges", plan));
  }

  it("looks for the edges of a batch once", async () => {
    const { fused, client } = paths;
    const [from, to] = [
      await fused.nodes.Post.create({ title: "from" }),
      await fused.nodes.Tag.create({ label: "to" }),
    ];
    await fused.edges.tagged.bulkCreate(
      Array.from({ length: 500 }, () => ({ from, to, props: {} })),
    );
    await client.exec("ANALYZE");
    expect(new Set(await edgeReads(100))).toEqual(new Set([1]));

    paths.rewriteWith((text) =>
      text.replace(
        /("tg_connected_ids"\(id\) AS) MATERIALIZED/,
        "$1 NOT MATERIALIZED",
      ),
    );
    expect(Math.max(...(await edgeReads(100)))).toBeGreaterThan(1);
  });

  it("does not record again a node closed at the delete's time", async () => {
    const { fused, client } = paths;
    const closed = asNodeId<typeof Tag>("t0");
    const live = asNodeId<typeof Tag>("t1");
    const other = asNodeId<typeof Tag>("t2");
    for (const id of [closed, live, other])
      await fused.nodes.Tag.create({ label: String(id) }, { id });
    await fused.nodes.Tag.delete(closed);
    const history = async () => {
      const { rows } = await client.query<{ count: number }>(
        "SELECT count(*)::int AS count FROM typegraph_recorded_nodes WHERE graph_id = $1 AND id = $2",
        [fused.graphId, closed],
      );
      return rows[0]?.count;
    };
    const recorded = await history();
    // Reads the node another delete closed as if both had the same time.
    let shared = 0;
    const sharesTime = (text: string): string =>
      text.replace(
        /AND (("typegraph_nodes"\."deleted_at") = \$\d+)(\s+AND \(SELECT count)/,
        (_match, equal: string, column: string, rest: string) => {
          shared += 1;
          return `AND (${equal} OR ${column} IS NOT NULL)${rest}`;
        },
      );
    paths.rewriteWith((text) => sharesTime(text));
    await fused.nodes.Tag.bulkDelete([closed, live]);
    expect(shared).toBe(1);
    expect(await history()).toBe(recorded);

    // Without the check, the closed node is recorded again.
    paths.rewriteWith((text) =>
      sharesTime(text).replace("latest.deleted_at IS NOT NULL", "FALSE"),
    );
    await fused.nodes.Tag.bulkDelete([closed, other]);
    expect(shared).toBe(2);
    expect(await history()).toBe(requireDefined(recorded) + 1);
  });

  it("leaves to a transaction what the program does not carry", async () => {
    const { fused, traffic } = paths;
    await fused.nodes.Post.create({ title: "post" });
    const searched = await fused.nodes.Searched.create({ title: "word" });
    const cascading = await fused.nodes.Cascading.create({});
    const deletes = [
      () => fused.nodes.Searched.delete(searched.id),
      () => fused.nodes.Cascading.delete(cascading.id),
    ];
    for (const run of deletes) {
      const sent = await traffic(run);
      expect(
        sent.inTransactions.filter((text) => text.includes(COMPLETION)),
      ).toEqual([]);
    }
    expect(await fused.nodes.Searched.count()).toBe(0);
    expect(await fused.nodes.Cascading.count()).toBe(0);
  });
});
