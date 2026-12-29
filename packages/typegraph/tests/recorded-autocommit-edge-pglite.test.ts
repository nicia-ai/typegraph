/**
 * A history store's edge create commits its row and its history in one
 * statement. The oracle is the same store over a decorated backend, whose
 * creates open a transaction. Both run the same steps on one database, each on a
 * graph of its own, and their outcomes and everything they store are compared.
 */
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";

import {
  asEdgeId,
  asNodeId,
  defineEdge,
  defineGraph,
  defineNode,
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

const Page = defineNode("Page", { schema: z.object({}) });
const Tag = defineNode("Tag", { schema: z.object({}) });
const mentions = defineEdge("mentions", {
  schema: z.object({ weight: z.number() }),
});
/** Owes a cardinality claim, so its creates stay in a transaction. */
const heads = defineEdge("heads", { schema: z.object({}) });

function pageGraph<const Id extends string>(id: Id) {
  return defineGraph({
    id,
    nodes: { Page: { type: Page }, Tag: { type: Tag } },
    edges: {
      mentions: { type: mentions, from: [Page], to: [Page, Tag] },
      heads: { type: heads, from: [Page], to: [Page], cardinality: "one" },
    },
  });
}
const fusedGraph = pageGraph("recorded_edge_fused");
const portableGraph = pageGraph("recorded_edge_portable");
type PageStore = Store<typeof fusedGraph> | Store<typeof portableGraph>;

const EDGE_IDS = ["e0", "e1"] as const;
const PAGE_IDS = ["p0", "p1", "missing"] as const;
type Ends = Readonly<{
  from: (typeof PAGE_IDS)[number];
  to: (typeof PAGE_IDS)[number] | "tag";
}>;
type Step = Ends &
  Readonly<{
    /** The `forget` steps delete a row alone, as a foreign writer can. */
    action:
      | "create"
      | "update"
      | "delete"
      | "hardDelete"
      | "forgetEdge"
      | "deletePage"
      | "restorePage";
    /** Absent for a create whose id the store generates. */
    id: (typeof EDGE_IDS)[number] | undefined;
    window: Readonly<{ validFrom?: string; validTo?: string }>;
  }>;
const step: fc.Arbitrary<Step> = fc.record({
  action: fc.constantFrom(
    "create",
    "create",
    "create",
    "update",
    "delete",
    "hardDelete",
    "forgetEdge",
    "deletePage",
    "restorePage",
  ),
  id: fc.constantFrom(undefined, ...EDGE_IDS),
  from: fc.constantFrom("p0", "p0", "p1", "missing"),
  to: fc.constantFrom("p0", "p1", "p1", "tag", "missing"),
  window: fc.constantFrom(
    {},
    { validFrom: "2020-01-01T00:00:00.000Z" },
    {
      validFrom: "2020-01-01T00:00:00.000Z",
      validTo: "2030-01-01T00:00:00.000Z",
    },
  ),
});

const CREATE: Step = {
  action: "create",
  id: "e0",
  from: "p0",
  to: "p1",
  window: {},
};

function isFused(text: string): boolean {
  return text.includes('"inserted_edge"');
}

describe("recorded autocommit create of an edge", () => {
  let paths: RecordedPaths<typeof fusedGraph, typeof portableGraph>;

  beforeEach(async () => {
    paths = await openRecordedPaths(fusedGraph, portableGraph);
  });

  afterEach(() => paths.backend.close());

  function page(id: (typeof PAGE_IDS)[number]) {
    return { kind: "Page", id: asNodeId<typeof Page>(id) } as const;
  }

  async function apply(
    store: PageStore,
    { action, id, from, to, window }: Step,
    generated: string[],
  ): Promise<unknown> {
    const edges = store.edges.mentions;
    const edgeId = asEdgeId<typeof mentions>(id ?? "e0");
    switch (action) {
      case "create": {
        const target =
          to === "tag" ?
            ({ kind: "Tag", id: asNodeId<typeof Tag>("tag") } as const)
          : page(to);
        const edge = await edges.create(
          page(from),
          target,
          { weight: 1 },
          { ...window, ...(id === undefined ? {} : { id: edgeId }) },
        );
        if (id === undefined) generated.push(edge.id);
        const { createdAt, updatedAt, validFrom, ...meta } = edge.meta;
        return {
          edge: { ...edge, meta },
          sameInstant: createdAt === updatedAt,
          startsNow: validFrom === createdAt,
        };
      }
      case "update": {
        const edge = await edges.update(edgeId, { weight: 2 });
        return { weight: edge.weight };
      }
      case "delete": {
        return edges.delete(edgeId);
      }
      case "hardDelete": {
        return edges.hardDelete(edgeId);
      }
      case "forgetEdge": {
        await paths.client.query(
          "DELETE FROM typegraph_edges WHERE graph_id = $1 AND id = $2",
          [store.graphId, edgeId],
        );
        return undefined;
      }
      case "deletePage": {
        return store.nodes.Page.delete(page(from).id);
      }
      case "restorePage": {
        await store.nodes.Page.create({}, { id: page("p1").id });
        return undefined;
      }
    }
  }

  /** What `steps` returned, refused and stored, free of generated values. */
  async function run(
    store: PageStore,
    steps: readonly Step[],
  ): Promise<unknown> {
    const { graphId } = store;
    const generated: string[] = [];
    // The first commit starts the clock, which is a transaction's to do.
    for (const id of ["p0", "p1"] as const)
      await store.nodes.Page.create({}, { id: page(id).id });
    await store.nodes.Tag.create({}, { id: asNodeId<typeof Tag>("tag") });
    const outcomes: unknown[] = [];
    for (const next of steps)
      outcomes.push(await settledOutcome(() => apply(store, next, generated)));
    const read = async (text: string) => {
      const { rows } = await paths.client.query(text, [graphId]);
      return rows;
    };
    const stored = {
      outcomes,
      live: await read(
        `SELECT id, kind, from_kind, from_id, to_kind, to_id, props, valid_to,
           valid_from = created_at AS starts_now, deleted_at IS NULL AS live
         FROM typegraph_edges WHERE graph_id = $1 ORDER BY created_at, id`,
      ),
      history: await read(
        `SELECT id, kind, from_kind, from_id, to_kind, to_id, props, op,
           valid_to, valid_from = created_at AS starts_now,
           recorded_from, recorded_to
         FROM typegraph_recorded_edges WHERE graph_id = $1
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
    return [await run(paths.fused, steps), await run(paths.portable, steps)];
  }

  it("leaves and reports what a create in a transaction does", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(step, { minLength: 1, maxLength: 6 }),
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
      "attaches an edge to a deleted endpoint",
      [{ ...CREATE, action: "deletePage" }, CREATE],
      (text: string) =>
        text.replace('"from_node"."deleted_at" IS NULL', "TRUE"),
    ],
    [
      "leaves an earlier interval of the id open",
      [CREATE, { ...CREATE, action: "forgetEdge" }, CREATE],
      (text: string) =>
        text.replace(
          /IS DISTINCT FROM (?=9007199254740991)/,
          "IS DISTINCT FROM -",
        ),
    ],
    [
      "swaps the ends in the history",
      [CREATE],
      (text: string) =>
        text
          .replace('"inserted_edge".from_id', '"inserted_edge".to_id')
          .replace(
            /("inserted_edge"\.to_kind, )"inserted_edge"\.to_id/,
            '$1"inserted_edge".from_id',
          ),
    ],
  ] as const)(
    "the comparison reports a statement that %s",
    async (_name, steps, mutate) => {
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
    },
  );

  it("sends one statement, and a transaction for what the statement cannot decide", async () => {
    const { fused, traffic } = paths;
    await run(fused, []);
    async function sent(next: Step) {
      const { statements, transactions } = await traffic(() =>
        apply(fused, next, []),
      );
      return {
        statements: statements.length,
        fused: statements.filter((text) => isFused(text)).length,
        transactions,
      };
    }
    const alone = { statements: 1, fused: 1, transactions: 0 };
    const declined = { ...alone, transactions: 1 };
    expect(await sent(CREATE)).toEqual(alone);
    expect(await sent({ ...CREATE, id: undefined })).toEqual(alone);
    expect(await sent(CREATE)).toEqual(declined);
    expect(await sent({ ...CREATE, id: "e1", to: "missing" })).toEqual(
      declined,
    );

    const constrained = await traffic(() =>
      fused.edges.heads.create(page("p0"), page("p1"), {}),
    );
    expect(constrained.transactions).toBe(1);
    expect(constrained.statements.some((text) => isFused(text))).toBe(false);
  });

  it("locks its endpoints in the order every statement does", async () => {
    const { fused, traffic } = paths;
    await run(fused, []);
    const lockOf = async (from: "p0" | "p1", to: "p0" | "p1") => {
      const { statements } = await traffic(() =>
        apply(fused, { ...CREATE, id: undefined, from, to }, []),
      );
      return /FOR KEY SHARE OF .*/.exec(requireDefined(statements[0]))?.[0];
    };
    expect(await lockOf("p0", "p1")).toBe(
      'FOR KEY SHARE OF "from_node", "to_node"',
    );
    expect(await lockOf("p1", "p0")).toBe(
      'FOR KEY SHARE OF "to_node", "from_node"',
    );
  });
});
