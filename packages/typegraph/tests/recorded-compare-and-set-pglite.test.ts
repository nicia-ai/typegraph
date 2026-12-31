/**
 * A history store's compare-and-set reads what it is to write, and commits it
 * with its history in one statement. The oracle is the same store over a
 * decorated backend, whose compare-and-set runs in a transaction. Both run the
 * same steps on one database, each on a graph of its own, and their outcomes and
 * everything they store are compared.
 */
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";

import {
  asNodeId,
  defineGraph,
  defineNode,
  searchable,
  type Store,
} from "../src";
import { compareAndSetAbsent } from "../src/store-entry";
import { propertyRuns } from "./property/run-budget";
import {
  openRecordedPaths,
  type RecordedPaths,
  settledOutcome,
  withoutGeneratedValues,
} from "./recorded-autocommit-paths";

const Task = defineNode("Task", {
  schema: z
    .object({
      owner: z.string().optional(),
      step: z.number().optional(),
      due: z.date().optional(),
      slug: z.string().optional(),
      title: searchable({ language: "english" }).optional(),
    })
    // Only the whole row can be judged by it.
    .refine(({ owner, step }) => step !== 3 || owner !== undefined, {
      message: "step 3 needs an owner",
    }),
});

function taskGraph<const Id extends string>(id: Id) {
  return defineGraph({
    id,
    nodes: {
      Task: {
        type: Task,
        unique: [
          {
            name: "task_slug",
            fields: ["slug"],
            scope: "kind",
            collation: "binary",
          },
        ],
      },
    },
    edges: {},
  });
}
const fusedGraph = taskGraph("recorded_cas_fused");
const portableGraph = taskGraph("recorded_cas_portable");
type TaskStore = Store<typeof fusedGraph> | Store<typeof portableGraph>;

const ID = asNodeId<typeof Task>("task");
const DAYS = [new Date("2026-01-01"), new Date("2026-01-02")] as const;

const owner = fc.constantFrom("ann", "bob");
const taskStep = fc.constantFrom(1, 2, 3);
const due = fc.constantFrom(...DAYS);
const slug = fc.constantFrom("one", "two");
const title = fc.constantFrom("red fox", "blue fish");
const absent = fc.constant(compareAndSetAbsent);

const propsArb = fc.record(
  { owner, step: taskStep, due, slug, title },
  { requiredKeys: [] },
);
const patchArb = fc
  .record(
    {
      owner: fc.option(owner, { nil: undefined }),
      step: fc.option(taskStep, { nil: undefined }),
      due,
      slug: fc.option(slug, { nil: undefined }),
      title: fc.option(title, { nil: undefined }),
    },
    { requiredKeys: [] },
  )
  .filter((patch) => Object.keys(patch).length > 0);
const expectedArb = fc
  .record(
    {
      owner: fc.oneof(owner, absent),
      step: fc.oneof(taskStep, absent),
      due: fc.oneof(due, absent),
    },
    { requiredKeys: [] },
  )
  .filter((expected) => Object.keys(expected).length > 0);

type Step =
  | Readonly<{ action: "create"; props: z.input<typeof Task.schema> }>
  | Readonly<{
      action: "compareAndSet";
      expected: Record<string, unknown>;
      patch: Record<string, unknown>;
    }>
  | Readonly<{ action: "delete" | "other" }>;

const stepArb: fc.Arbitrary<Step> = fc.oneof(
  {
    weight: 6,
    arbitrary: fc.record({
      action: fc.constant("compareAndSet" as const),
      expected: expectedArb,
      patch: patchArb,
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      action: fc.constant("create" as const),
      props: propsArb,
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      action: fc.constantFrom("delete" as const, "other" as const),
    }),
  },
);

const STORED_TABLES = [
  "nodes",
  "node_uniques",
  "node_fulltext",
  "recorded_nodes",
  "recorded_clock",
  "recorded_anchors",
];
const TIMES = new Set([
  "created_at",
  "updated_at",
  "deleted_at",
  "valid_from",
  "recorded_at",
  "history_id",
  "origin",
]);

async function apply(store: TaskStore, step: Step): Promise<unknown> {
  const tasks = store.nodes.Task;
  switch (step.action) {
    case "create": {
      const { id } = await tasks.create(step.props, { id: ID });
      return id;
    }
    case "compareAndSet": {
      return tasks.compareAndSet(ID, {
        expected: step.expected,
        patch: step.patch,
      });
    }
    case "delete": {
      return tasks.delete(ID);
    }
    case "other": {
      // Takes a key the task may ask for.
      const { id } = await tasks.create({ slug: "two" }, { id: "other" });
      return id;
    }
  }
}

/** Changes the task, finds it changed, and is refused by the schema. */
const EACH_ANSWER: readonly Step[] = [
  {
    action: "compareAndSet",
    expected: { step: compareAndSetAbsent },
    patch: { step: 1 },
  },
  {
    action: "compareAndSet",
    expected: { step: compareAndSetAbsent },
    patch: { step: 2 },
  },
  { action: "compareAndSet", expected: { step: 1 }, patch: { step: 3 } },
];

/**
 * Leaves a released claim on the key the task had before its delete. The
 * transaction claims every key anew and drops it; the one statement writes only
 * the claims that change.
 */
const LEAVES_A_RELEASED_CLAIM: readonly Step[] = [
  { action: "delete" },
  { action: "create", props: { due: DAYS[1], slug: "one" } },
  {
    action: "compareAndSet",
    expected: { due: DAYS[1] },
    patch: { title: undefined },
  },
];

/** A released claim of a live node holds nothing and answers no lookup. */
const WITHOUT_INERT_CLAIMS = `AND NOT (deleted_at IS NOT NULL AND EXISTS (
  SELECT 1 FROM typegraph_nodes AS owner
  WHERE owner.graph_id = stored.graph_id AND owner.kind = stored.concrete_kind
    AND owner.id = stored.node_id AND owner.deleted_at IS NULL))`;

describe("recorded compare-and-set", () => {
  let paths: RecordedPaths<typeof fusedGraph, typeof portableGraph>;

  beforeEach(async () => {
    paths = await openRecordedPaths(fusedGraph, portableGraph);
  });

  afterEach(async () => {
    await paths.backend.close();
  });

  async function stored(store: TaskStore): Promise<unknown> {
    const tables = [];
    for (const table of STORED_TABLES) {
      const { rows } = await paths.client.query<{
        row: Record<string, unknown>;
      }>(
        `SELECT to_jsonb(stored) - 'graph_id' AS row FROM typegraph_${table} AS stored WHERE graph_id = $1 ${table === "node_uniques" ? WITHOUT_INERT_CLAIMS : ""}`,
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

  /** What `steps` do on each path to a task that is there. */
  async function bothPaths(steps: readonly Step[]) {
    await paths.clear();
    const results: unknown[] = [];
    for (const store of [paths.fused, paths.portable]) {
      const outcomes: unknown[] = [];
      for (const step of [{ action: "create", props: {} } as const, ...steps])
        outcomes.push(await settledOutcome(() => apply(store, step)));
      results.push({
        outcomes: withoutGeneratedValues(outcomes, store.graphId, []),
        stored: await stored(store),
      });
    }
    return results;
  }

  it("stores and answers what a compare-and-set in a transaction does", async () => {
    const answers = new Set<unknown>();
    await fc.assert(
      fc.asyncProperty(
        fc.array(stepArb, { minLength: 1, maxLength: 5 }),
        async (steps) => {
          const [fused, oracle] = await bothPaths(steps);
          expect(fused).toEqual(oracle);
          const { outcomes } = fused as { outcomes: readonly unknown[] };
          for (const [index, { action }] of steps.entries()) {
            const outcome = outcomes[index + 1];
            if (action === "compareAndSet")
              answers.add(typeof outcome === "boolean" ? outcome : "refused");
          }
        },
      ),
      {
        numRuns: propertyRuns({ ci: 60, local: 40 }),
        examples: [[[...EACH_ANSWER]], [[...LEAVES_A_RELEASED_CLAIM]]],
      },
    );
    expect(answers).toEqual(new Set([true, false, "refused"]));
  });

  it("differs from a transaction when the read inverts what is expected", async () => {
    let rewrote = false;
    paths.rewriteWith((text) => {
      if (!text.includes("tg_patched_props")) return text;
      const changed = text.replace(
        /= CAST\((\$\d+) AS jsonb\)/,
        "IS DISTINCT FROM CAST($1 AS jsonb)",
      );
      rewrote ||= changed !== text;
      return changed;
    });
    const [changed, oracle] = await bothPaths([
      {
        action: "compareAndSet",
        expected: { owner: "ann" },
        patch: { step: 1 },
      },
    ]);
    expect(rewrote).toBe(true);
    expect(changed).not.toEqual(oracle);
  });

  it("sends a read and a write, and a read alone when it answers no", async () => {
    const { fused, traffic } = paths;
    const tasks = fused.nodes.Task;
    const { id } = await tasks.create({ step: 1 });
    const claim = {
      expected: { step: 1, owner: compareAndSetAbsent },
      patch: { owner: "ann", title: "red fox" },
    } as const;

    const won = await traffic(() => tasks.compareAndSet(id, claim));
    expect(won.statements).toHaveLength(2);
    expect(won.transactions).toBe(0);
    const lost = await traffic(() => tasks.compareAndSet(id, claim));
    expect(lost.statements).toHaveLength(1);
    expect(lost.transactions).toBe(0);
    expect(await tasks.getById(id)).toMatchObject({ step: 1, owner: "ann" });
  });

  /** Runs `change` once, before the statement that writes the row is sent. */
  function beforeTheWrite(change: () => Promise<unknown>): void {
    const { client } = paths;
    const query = client.query.bind(client);
    let changed = false;
    client.query = (async (text: string, ...rest: readonly unknown[]) => {
      if (!changed && text.includes('"written_node"')) {
        changed = true;
        await change();
      }
      return Reflect.apply(query, client, [text, ...rest]) as unknown;
    }) as typeof client.query;
  }

  it("answers no without a transaction when another takes the state first", async () => {
    const { fused, traffic } = paths;
    const tasks = fused.nodes.Task;
    const { id } = await tasks.create({ step: 1 });
    beforeTheWrite(() =>
      paths.client.exec(
        `UPDATE typegraph_nodes SET version = version + 1, props = props || '{"step": 2}' WHERE id = '${id}'`,
      ),
    );
    let answer: boolean | undefined;
    const { transactions } = await traffic(async () => {
      answer = await tasks.compareAndSet(id, {
        expected: { step: 1 },
        patch: { step: 2 },
      });
    });
    expect(answer).toBe(false);
    expect(transactions).toBe(0);
  });

  it("changes a row whose other properties changed after the read", async () => {
    const { fused, traffic } = paths;
    const tasks = fused.nodes.Task;
    const { id } = await tasks.create({ step: 1 });
    beforeTheWrite(() =>
      paths.client.exec(
        `UPDATE typegraph_nodes SET version = version + 1, props = props || '{"owner": "bob"}' WHERE id = '${id}'`,
      ),
    );
    let answer: boolean | undefined;
    const { transactions } = await traffic(async () => {
      answer = await tasks.compareAndSet(id, {
        expected: { step: 1 },
        patch: { step: 2 },
      });
    });
    expect(answer).toBe(true);
    expect(transactions).toBe(1);
    expect(await tasks.getById(id)).toMatchObject({ step: 2, owner: "bob" });
  });

  it("is refused by a schema version that is no longer active", async () => {
    const { fused, client } = paths;
    const { id } = await fused.nodes.Task.create({ step: 1 });
    await client.exec("UPDATE typegraph_schema_versions SET is_active = FALSE");
    for (const step of [1, 2])
      await expect(
        fused.nodes.Task.compareAndSet(id, {
          expected: { step },
          patch: { owner: "ann" },
        }),
      ).rejects.toThrow();
  });
});
