/**
 * A history store's edge create commits its row and its history in one
 * statement, and so do an edge update and a soft delete. The oracle is the same store over a
 * decorated backend, whose writes open a transaction. Both run the same steps on one database, each on a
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
  withoutClosing,
  withoutGeneratedValues,
} from "./recorded-autocommit-paths";

const Page = defineNode("Page", { schema: z.object({}) });
const Tag = defineNode("Tag", { schema: z.object({}) });
const mentions = defineEdge("mentions", {
  schema: z.object({ weight: z.number(), note: z.string().optional() }),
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
type PageId = "p0" | "p1" | "missing";
type Ends = Readonly<{
  from: PageId;
  to: PageId | "tag";
}>;
type Step = Ends &
  Readonly<{
    /** The `forget` steps delete a row alone, as a foreign writer can. */
    action:
      | "create"
      | "update"
      | "updateWindow"
      | "delete"
      | "hardDelete"
      | "forgetEdge"
      | "forgetHistory"
      | "deletePage"
      | "restorePage";
    /** Absent for a create whose id the store generates. */
    id: (typeof EDGE_IDS)[number] | undefined;
    window: Readonly<{ validFrom?: string; validTo?: string }>;
    /** What an update changes. */
    changes: Readonly<{ weight?: number; note?: string | undefined }>;
  }>;
const step: fc.Arbitrary<Step> = fc.record({
  action: fc.constantFrom(
    "create",
    "create",
    "create",
    "update",
    "update",
    "updateWindow",
    "delete",
    "hardDelete",
    "forgetEdge",
    "forgetHistory",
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
  changes: fc.constantFrom<Step["changes"]>(
    {},
    { weight: 2 },
    { note: "added" },
    { weight: 3, note: undefined },
  ),
});

const CREATE: Step = {
  action: "create",
  id: "e0",
  from: "p0",
  to: "p1",
  window: {},
  changes: { weight: 2 },
};
const UPDATE: Step = { ...CREATE, action: "update" };

function isFused(text: string): boolean {
  return text.includes('"written_edge"');
}

describe("recorded autocommit writes of an edge", () => {
  let paths: RecordedPaths<typeof fusedGraph, typeof portableGraph>;

  beforeEach(async () => {
    paths = await openRecordedPaths(fusedGraph, portableGraph);
  });

  afterEach(() => paths.backend.close());

  function page(id: PageId) {
    return { kind: "Page", id: asNodeId<typeof Page>(id) } as const;
  }

  async function apply(
    store: PageStore,
    { action, id, from, to, window, changes }: Step,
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
        const { id, weight, note } = await edges.update(edgeId, changes);
        return { id, weight, note };
      }
      case "updateWindow": {
        const { meta } = await edges.update(edgeId, changes, {
          validTo: "2040-01-01T00:00:00.000Z",
        });
        return { validTo: meta.validTo };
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
      case "forgetHistory": {
        await paths.client.query(
          "DELETE FROM typegraph_recorded_edges WHERE graph_id = $1 AND id = $2",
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

  it("leaves and reports what the same writes in a transaction do", async () => {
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
          .replace('"written_edge".from_id', '"written_edge".to_id')
          .replace(
            /("written_edge"\.to_kind, )"written_edge"\.to_id/,
            '$1"written_edge".from_id',
          ),
    ],
    [
      "leaves the last interval of an updated edge open",
      [CREATE, UPDATE],
      withoutClosing,
    ],
    [
      "records other props than it stored",
      [CREATE, UPDATE],
      (text: string) =>
        text.replace(
          /("edges_image" \([^)]*\) AS \([^)]*?)"written_edge"\.props/,
          "$1'{}'::jsonb",
        ),
    ],
    [
      "records a deleted edge as a live one",
      [CREATE, { ...CREATE, action: "delete" }],
      (text: string) =>
        text.replace(
          /("edges_image" \([^)]*\) AS \([^)]*?)"written_edge"\.deleted_at/,
          "$1NULL::timestamptz",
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

    // An update reads the edge first, and needs an interval to close.
    const updated = { ...alone, statements: 2 };
    expect(await sent(UPDATE)).toEqual(updated);
    expect(await sent({ ...UPDATE, action: "updateWindow" })).toEqual({
      statements: 1,
      fused: 0,
      transactions: 1,
    });
    await apply(fused, { ...UPDATE, action: "forgetHistory" }, []);
    expect(await sent(UPDATE)).toEqual({ ...updated, transactions: 1 });
    expect(await sent(UPDATE)).toEqual(updated);

    const remove: Step = { ...CREATE, action: "delete" };
    expect(await sent(remove)).toEqual(updated);
    // The edge is read, and is gone.
    expect(await sent(remove)).toEqual({
      statements: 1,
      fused: 0,
      transactions: 0,
    });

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
