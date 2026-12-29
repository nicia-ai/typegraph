/**
 * A history store's create or update of a kind with searchable text or
 * embeddings commits its row, its search and embedding rows and its history in
 * one statement. The oracle is the same store over a decorated backend, whose
 * writes open a transaction, as every custom backend's do. Both run the same steps on one
 * database, each on a graph of its own, and their outcomes and everything they
 * store are compared.
 */
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";

import {
  asNodeId,
  defineGraph,
  defineNode,
  embedding,
  searchable,
  type Store,
} from "../src";
import { requireDefined } from "../src/utils/presence";
import { propertyRuns } from "./property/run-budget";
import {
  openRecordedPaths,
  type RecordedPaths,
  settledOutcome,
  withoutGeneratedValues,
} from "./recorded-autocommit-paths";

const Document = defineNode("Document", {
  schema: z.object({
    slug: z.string().optional(),
    title: searchable({ language: "english" }).optional(),
    body: searchable({ language: "english" }).optional(),
    meaning: embedding(2).optional(),
    image: embedding(3).optional(),
  }),
});
const Picture = defineNode("Picture", {
  schema: z.object({ image: embedding(2).optional() }),
});

function documentGraph<const Id extends string>(id: Id) {
  return defineGraph({
    id,
    nodes: {
      Document: {
        type: Document,
        unique: [
          {
            name: "document_slug",
            fields: ["slug"],
            where: (props) => requireDefined(props["slug"]).isNotNull(),
            scope: "kind",
            collation: "binary",
          },
        ],
      },
      Picture: { type: Picture },
    },
    edges: {},
  });
}
const fusedGraph = documentGraph("recorded_projection_fused");
const portableGraph = documentGraph("recorded_projection_portable");
type DocumentStore = Store<typeof fusedGraph> | Store<typeof portableGraph>;
type DocumentProps = z.input<typeof Document.schema>;

const IDS = ["d0", "d1"] as const;
type Step = Readonly<{
  action: "create" | "update" | "delete" | "hardDelete";
  /** Absent for a create whose id the store generates. */
  id: (typeof IDS)[number] | undefined;
  props: DocumentProps;
  /** Where an update ends the node's validity, when it does. */
  validTo?: string | undefined;
}>;
const VALID_TO = "2999-01-01T00:00:00.000Z";
const words = fc.constantFrom(undefined, "", "graphs run", "it's a $1");
const coordinate = fc.constantFrom(-1.5, 0, 1e-7, 2);
const step: fc.Arbitrary<Step> = fc.record({
  action: fc.constantFrom(
    "create",
    "create",
    "create",
    "update",
    "update",
    "update",
    "delete",
    "hardDelete",
  ),
  id: fc.constantFrom(undefined, undefined, ...IDS),
  props: fc
    .record({
      slug: fc.constantFrom(undefined, undefined, "a", "b"),
      title: words,
      body: words,
      meaning: fc.option(fc.tuple(coordinate, coordinate), { nil: undefined }),
      image: fc.option(fc.tuple(coordinate, coordinate, coordinate), {
        nil: undefined,
      }),
    })
    .map((props) => props as DocumentProps),
  validTo: fc.constantFrom(undefined, undefined, undefined, VALID_TO),
});

const FULL: DocumentProps = {
  slug: "a",
  title: "graphs run",
  body: "far",
  meaning: [1, 2],
  image: [1, 2, 3],
};

function create(props: DocumentProps, id?: Step["id"]): Step {
  return { action: "create", id, props };
}

function update(props: DocumentProps, validTo?: string): Step {
  return { action: "update", id: "d0", props, validTo };
}

function isFused(text: string): boolean {
  return text.includes('"written_node"');
}

describe("recorded autocommit writes with search and embedding rows", () => {
  let paths: RecordedPaths<typeof fusedGraph, typeof portableGraph>;

  beforeEach(async () => {
    paths = await openRecordedPaths(fusedGraph, portableGraph, {
      embeddings: true,
    });
  });

  afterEach(() => paths.backend.close());

  function vectorTables(graphId: string) {
    const strategy = requireDefined(paths.backend.vectorStrategy);
    return [
      ["Document", "meaning"],
      ["Document", "image"],
      ["Picture", "image"],
    ].map(([kind, field]) =>
      strategy.tableName(graphId, requireDefined(kind), requireDefined(field)),
    );
  }

  async function apply(
    store: DocumentStore,
    { action, id, props, validTo }: Step,
    generated: string[],
  ): Promise<unknown> {
    const documents = store.nodes.Document;
    const nodeId = asNodeId<typeof Document>(id ?? "d0");
    switch (action) {
      case "create": {
        const node = await documents.create(
          props,
          id === undefined ? {} : { id: nodeId },
        );
        if (id === undefined) generated.push(node.id);
        return { slug: node.slug, version: node.meta.version };
      }
      case "update": {
        const node = await documents.update(
          nodeId,
          props,
          validTo === undefined ? {} : { validTo },
        );
        return { slug: node.slug, version: node.meta.version };
      }
      case "delete": {
        return documents.delete(nodeId);
      }
      case "hardDelete": {
        return documents.hardDelete(nodeId);
      }
    }
  }

  /** The id a refused create had generated, which its error names. */
  function refusedNewId(outcome: unknown): string | undefined {
    const { details } = (outcome ?? {}) as Readonly<{
      details?: Readonly<{ newId?: string }>;
    }>;
    const newId = details?.newId;
    return IDS.includes(newId as (typeof IDS)[number]) ? undefined : newId;
  }

  /** What `steps` returned, refused and stored, free of generated values. */
  async function run(
    store: DocumentStore,
    steps: readonly Step[],
  ): Promise<unknown> {
    const { graphId } = store;
    const generated: string[] = [];
    const outcomes: unknown[] = [];
    // The first commit starts the clock, which is a transaction's to do.
    for (const next of [create({}, "d0"), ...steps]) {
      const outcome = await settledOutcome(() => apply(store, next, generated));
      outcomes.push(outcome);
      const refusedId = refusedNewId(outcome);
      if (refusedId !== undefined) generated.push(refusedId);
    }
    const read = async (text: string) => {
      const { rows } = await paths.client.query(text, [graphId]);
      return rows;
    };
    const order = `ORDER BY (SELECT created_at FROM typegraph_nodes
      WHERE graph_id = $1 AND id = node_id), node_id`;
    const embeddings = [];
    for (const table of vectorTables(graphId)) {
      embeddings.push(
        await read(
          `SELECT node_id, embedding::text FROM "${table}" WHERE graph_id = $1 ${order}`,
        ),
      );
    }
    const stored = {
      outcomes,
      embeddings,
      search: await read(
        `SELECT node_kind, node_id, content, language::text, tsv::text
         FROM typegraph_node_fulltext WHERE graph_id = $1 ${order}`,
      ),
      live: await read(
        `SELECT id, props, version, deleted_at IS NULL AS live
         FROM typegraph_nodes WHERE graph_id = $1 ORDER BY created_at, id`,
      ),
      claims: await read(
        `SELECT constraint_name, key, node_id, deleted_at IS NULL AS live
         FROM typegraph_node_uniques WHERE graph_id = $1 ORDER BY key`,
      ),
      history: await read(
        `SELECT id, props, version, op, recorded_from, recorded_to
         FROM typegraph_recorded_nodes WHERE graph_id = $1
         ORDER BY recorded_from, id`,
      ),
      anchors: await read(
        `SELECT revision FROM typegraph_recorded_anchors
         WHERE graph_id = $1 ORDER BY revision`,
      ),
    };
    return withoutGeneratedValues(stored, graphId, generated);
  }

  async function bothPaths(steps: readonly Step[]) {
    await paths.clear();
    for (const { id } of [fusedGraph, portableGraph])
      for (const table of vectorTables(id))
        await paths.client.exec(`DELETE FROM "${table}"`);
    return [await run(paths.fused, steps), await run(paths.portable, steps)];
  }

  it("leaves and reports what a transaction does", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(step, { minLength: 1, maxLength: 5 }),
        async (steps) => {
          const [actual, oracle] = await bothPaths(steps);
          expect(actual).toEqual(oracle);
        },
      ),
      { numRuns: propertyRuns({ ci: 60, local: 25 }) },
    );
  });

  it.each([
    [
      "indexes no text",
      (text: string) =>
        text.replace(
          /(INSERT INTO "typegraph_node_fulltext"[\s\S]*?FROM "claimed_node")/,
          "$1 WHERE FALSE",
        ),
    ],
    [
      "gives its text to another node",
      (text: string) =>
        text.replace(
          /(INSERT INTO "typegraph_node_fulltext"[\s\S]*?)"claimed_node"\."id"/,
          "$1'd1'",
        ),
    ],
    [
      "stores another embedding",
      (text: string) =>
        text.replace(
          /\$\d+::vector/,
          (bound) => `(left(${bound}::text, 0) || '[9,9]')::vector`,
        ),
    ],
  ])("the comparison reports a statement that %s", async (_name, mutate) => {
    const [actual, oracle] = await bothPaths([create(FULL)]);
    expect(actual).toEqual(oracle);
    let changed = 0;
    paths.rewriteWith((text) => {
      const mutated = isFused(text) ? mutate(text) : text;
      if (mutated !== text) changed += 1;
      return mutated;
    });
    const [broken, still] = await bothPaths([create(FULL)]);
    expect(changed).toBeGreaterThan(0);
    expect(broken).not.toEqual(still);
  });

  it("sends one statement for what a new node owes", async () => {
    const { fused, traffic } = paths;
    await run(fused, [create({ ...FULL, slug: "warm" })]);
    const { slug: _slug, ...unclaimed } = FULL;
    for (const props of [FULL, unclaimed, { title: "" }, {}]) {
      const { statements, transactions } = await traffic(() =>
        fused.nodes.Document.create(props),
      );
      expect({ props, sent: statements.length, transactions }).toEqual({
        props,
        sent: 1,
        transactions: 0,
      });
      expect(isFused(requireDefined(statements[0]))).toBe(true);
    }
    // A key that is held, and an id that can have been used before.
    const held = await traffic(() => fused.nodes.Document.create(FULL));
    expect(held).toMatchObject({ transactions: 1 });
    expect(held.statements).toHaveLength(1);
    const supplied = await traffic(() =>
      fused.nodes.Document.create(unclaimed, { id: "d1" }),
    );
    expect(supplied).toEqual({ statements: [], transactions: 1 });
  });

  it.each([
    [
      "leaves the last interval open",
      (text: string) =>
        text.replace("WHERE stored.", "WHERE FALSE AND stored."),
    ],
    [
      "records other props than it stored",
      (text: string) =>
        text.replace(
          /("nodes_image" \([^)]*\) AS \([^)]*?)"written_node"\.props/,
          "$1'{}'::jsonb",
        ),
    ],
    [
      "keeps the version",
      (text: string) => text.replace('"version" + 1', '"version" + 0'),
    ],
    [
      "keeps the text of before",
      (text: string) =>
        text.replace(
          /(INSERT INTO "typegraph_node_fulltext"[\s\S]*?FROM "written_node")/,
          "$1 WHERE FALSE",
        ),
    ],
  ])("the comparison reports an update that %s", async (_name, mutate) => {
    const steps = [update(FULL), update({ ...FULL, title: "it's a $1" })];
    const [actual, oracle] = await bothPaths(steps);
    expect(actual).toEqual(oracle);
    let changed = 0;
    paths.rewriteWith((text) => {
      const mutated = isFused(text) ? mutate(text) : text;
      if (mutated !== text) changed += 1;
      return mutated;
    });
    const [broken, still] = await bothPaths(steps);
    expect(changed).toBeGreaterThan(0);
    expect(broken).not.toEqual(still);
  });

  it("reads the row and sends one statement for an update it can carry", async () => {
    const { fused, traffic } = paths;
    await run(fused, [update(FULL)]);
    const sentBy = async (step: Step) => {
      const { statements, transactions } = await traffic(() =>
        apply(fused, step, []),
      );
      return {
        reads: statements.filter((text) => !isFused(text)).length,
        writes: statements.filter((text) => isFused(text)).length,
        transactions,
      };
    };
    const carried = { reads: 1, writes: 1, transactions: 0 };
    for (const props of [{ title: "changed" }, { body: "" }, FULL])
      expect(await sentBy(update(props))).toEqual(carried);

    // Decided from the row that was read: a key that moves, an embedding to
    // remove and a node that is not there.
    const left = { reads: 1, writes: 0, transactions: 1 };
    expect(await sentBy(update({ slug: "b" }))).toEqual(left);
    expect(await sentBy(update({ image: undefined }))).toEqual(left);
    expect(await sentBy({ ...update({}), id: "d1" })).toEqual(left);
    // Decided from the call.
    expect(await sentBy(update({}, VALID_TO))).toEqual({
      reads: 0,
      writes: 0,
      transactions: 1,
    });
  });

  it("maintains the indexes before it locks the graph's clock", async () => {
    await run(paths.fused, []);
    await paths.client.exec(`
      CREATE TABLE locks_seen (relation text, held bigint);
      CREATE FUNCTION see_locks() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          INSERT INTO locks_seen SELECT TG_ARGV[0], count(*) FROM pg_locks
            WHERE locktype = 'advisory' AND pid = pg_backend_pid();
          RETURN NEW;
        END $$;
    `);
    const [meaning] = vectorTables(fusedGraph.id);
    for (const [name, table] of [
      ["search", "typegraph_node_fulltext"],
      ["embedding", meaning],
      ["history", "typegraph_recorded_nodes"],
    ])
      await paths.client.exec(
        `CREATE TRIGGER see_locks BEFORE INSERT ON "${table}"
         FOR EACH ROW EXECUTE FUNCTION see_locks('${name}')`,
      );
    await paths.fused.nodes.Document.create(FULL);
    const { rows } = await paths.client.query("SELECT * FROM locks_seen");
    // The graph's lock, and for the history the clock's too.
    expect(rows).toEqual([
      { relation: "search", held: 1 },
      { relation: "embedding", held: 1 },
      { relation: "history", held: 2 },
    ]);
  });

  it.each([
    [
      "search storage is gone",
      () => ["DROP TABLE typegraph_node_fulltext"],
      create(FULL),
      "CREATE TABLE typegraph_node_fulltext (graph_id text, node_id text, node_kind text, content text, language regconfig, tsv tsvector)",
    ],
    [
      "an embedding column holds another number of dimensions",
      () => {
        const tables = [
          ...vectorTables(fusedGraph.id),
          ...vectorTables(portableGraph.id),
        ];
        return tables.map(
          (table) =>
            `DROP TABLE "${table}"; CREATE TABLE "${table}" (graph_id text,
             node_id text, embedding vector(7), created_at timestamptz,
             updated_at timestamptz, PRIMARY KEY (graph_id, node_id))`,
        );
      },
      create({ meaning: [1, 2] }),
      undefined,
    ],
  ] as const)(
    "reports as a transaction does that %s",
    async (_name, damage, refused, repair) => {
      await run(paths.fused, []);
      await run(paths.portable, []);
      for (const statement of damage()) await paths.client.exec(statement);
      const outcomes = [];
      for (const store of [paths.fused, paths.portable])
        outcomes.push(
          withoutGeneratedValues(
            await settledOutcome(() => apply(store, refused, [])),
            store.graphId,
            [],
          ),
        );
      expect(outcomes[0]).toMatchObject({ code: expect.any(String) as string });
      expect(outcomes[0]).toEqual(outcomes[1]);
      if (repair !== undefined) await paths.client.exec(repair);
      const { rows } = await paths.client.query(
        "SELECT id FROM typegraph_nodes WHERE id <> 'd0'",
      );
      expect(rows).toEqual([]);
    },
  );
});
