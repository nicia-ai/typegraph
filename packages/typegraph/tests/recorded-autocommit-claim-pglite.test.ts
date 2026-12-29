/**
 * A history store's create that owes a uniqueness claim commits its row, its
 * claim and its history in one statement. The oracle is the same store over a
 * decorated backend, whose creates open a transaction, as every custom
 * backend's do. Both run the same steps on one database, each on a graph of
 * its own, and their outcomes and everything they store are compared.
 */
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";

import { asNodeId, defineGraph, defineNode, type Store } from "../src";
import { requireDefined } from "../src/utils/presence";
import { propertyRuns } from "./property/run-budget";
import {
  openRecordedPaths,
  type RecordedPaths,
  settledOutcome,
  withoutGeneratedValues,
} from "./recorded-autocommit-paths";

const Member = defineNode("Member", {
  schema: z.object({ email: z.string().optional() }),
});

function memberGraph<const Id extends string>(id: Id) {
  return defineGraph({
    id,
    nodes: {
      Member: {
        type: Member,
        unique: [
          {
            name: "member_email",
            fields: ["email"],
            // A member without an address owes no claim.
            where: (props) => requireDefined(props["email"]).isNotNull(),
            scope: "kind",
            collation: "caseInsensitive",
          },
        ],
      },
    },
    edges: {},
  });
}
const fusedGraph = memberGraph("recorded_claim_fused");
const portableGraph = memberGraph("recorded_claim_portable");
type MemberStore = Store<typeof fusedGraph> | Store<typeof portableGraph>;

const IDS = ["m0", "m1"] as const;
const EMAILS = ["a@x", "A@x", "b@x", undefined] as const;
type Step = Readonly<{
  /** `forget` deletes the row, not its claim, as a foreign writer can. */
  action: "create" | "update" | "delete" | "hardDelete" | "forget";
  /** Absent for a create whose id the store generates. */
  id: (typeof IDS)[number] | undefined;
  email: (typeof EMAILS)[number];
}>;
const step: fc.Arbitrary<Step> = fc.record({
  action: fc.constantFrom(
    "create",
    "create",
    "create",
    "update",
    "delete",
    "hardDelete",
    "forget",
  ),
  id: fc.constantFrom(undefined, ...IDS),
  email: fc.constantFrom(...EMAILS),
});

/** The part that declines a held key before the statement writes anything. */
const HOLDER_PROBE =
  /AND NOT EXISTS \(\s*SELECT\s+"recorded_claim_wanted"[\s\S]*?(?=FOR SHARE)/;

function isFused(text: string): boolean {
  return text.includes('"inserted_node"');
}

/** The id a refused create had generated, which its error names. */
function refusedNewId(outcome: unknown): string | undefined {
  const { details } = (outcome ?? {}) as Readonly<{
    details?: Readonly<{ newId?: string }>;
  }>;
  const newId = details?.newId;
  return IDS.includes(newId as (typeof IDS)[number]) ? undefined : newId;
}

describe("recorded autocommit create with a uniqueness claim", () => {
  let paths: RecordedPaths<typeof fusedGraph, typeof portableGraph>;

  beforeEach(async () => {
    paths = await openRecordedPaths(fusedGraph, portableGraph);
  });

  afterEach(() => paths.backend.close());

  async function apply(
    store: MemberStore,
    { action, id, email }: Step,
    generated: string[],
  ): Promise<unknown> {
    const members = store.nodes.Member;
    const nodeId = asNodeId<typeof Member>(id ?? "m0");
    const props = email === undefined ? {} : { email };
    switch (action) {
      case "create": {
        const node = await members.create(
          props,
          id === undefined ? {} : { id: nodeId },
        );
        if (id === undefined) generated.push(node.id);
        return { email: node.email, version: node.meta.version };
      }
      case "update": {
        const node = await members.update(nodeId, props);
        return { email: node.email, version: node.meta.version };
      }
      case "delete": {
        return members.delete(nodeId);
      }
      case "hardDelete": {
        return members.hardDelete(nodeId);
      }
      case "forget": {
        await paths.client.query(
          "DELETE FROM typegraph_nodes WHERE graph_id = $1 AND id = $2",
          [store.graphId, nodeId],
        );
        return undefined;
      }
    }
  }

  const FIRST: Step = {
    action: "create",
    id: "m0",
    email: "b@x",
  };

  /** What `steps` returned, refused and stored, free of generated values. */
  async function run(
    store: MemberStore,
    steps: readonly Step[],
  ): Promise<unknown> {
    const { graphId } = store;
    const generated: string[] = [];
    const outcomes: unknown[] = [];
    // The first commit starts the clock, which is a transaction's to do.
    for (const next of [FIRST, ...steps]) {
      const outcome = await settledOutcome(() => apply(store, next, generated));
      outcomes.push(outcome);
      // The id of a create that was refused is known to nobody but its error.
      const refusedId = refusedNewId(outcome);
      if (refusedId !== undefined) generated.push(refusedId);
    }
    const read = async (text: string) => {
      const { rows } = await paths.client.query(text, [graphId]);
      return rows;
    };
    const stored = {
      outcomes,
      live: await read(
        `SELECT id, props, version, deleted_at IS NULL AS live
         FROM typegraph_nodes WHERE graph_id = $1 ORDER BY created_at, id`,
      ),
      claims: await read(
        `SELECT node_kind, constraint_name, key, node_id, concrete_kind,
           deleted_at IS NULL AS live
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

  const HELD: Step = {
    action: "create",
    id: undefined,
    email: "b@x",
  };
  const FREE: Step = { ...HELD, email: "a@x" };

  it.each([
    [
      "takes a held key",
      [HELD],
      (text: string) =>
        text
          .replace(HOLDER_PROBE, "")
          .replace(/JOIN "recorded_claim_holder" ON .*\n.*/, ""),
    ],
    [
      "does not claim its key",
      [FREE],
      (text: string) =>
        text.replace(
          'SELECT "recorded_claim_wanted".* FROM',
          `SELECT 'elsewhere' AS graph_id, axis, constraint_name, key, node_id, concrete_kind FROM`,
        ),
    ],
    [
      "keeps the row of a refused claim",
      [HELD],
      (text: string) =>
        text
          .replace(HOLDER_PROBE, "")
          .replace(
            /("nodes_opened" AS[\s\S]*FROM )"inserted_node"/,
            '$1"claimed_node"',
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

  it("takes back its row when the key is taken while it waits", async () => {
    const [, oracle] = await bothPaths([HELD]);
    // Without the probe the statement learns of the holder from its claim, as
    // it does when that holder commits after the statement's snapshot.
    paths.rewriteWith((text) =>
      isFused(text) ? text.replace(HOLDER_PROBE, "") : text,
    );
    const [late] = await bothPaths([HELD]);
    expect(late).toEqual(oracle);
  });

  it("sends one statement for a free key and a transaction for a held one", async () => {
    const { fused, traffic } = paths;
    await run(fused, []);
    let sentFirst: string | undefined;
    async function sent(props: z.input<typeof Member.schema>) {
      const { statements, transactions } = await traffic(() =>
        fused.nodes.Member.create(props),
      );
      sentFirst = statements[0];
      return { statements: statements.length, transactions };
    }
    expect(await sent({ email: "a@x" })).toEqual({
      statements: 1,
      transactions: 0,
    });
    expect(isFused(requireDefined(sentFirst))).toBe(true);
    // Without an address it owes no claim.
    expect(await sent({})).toEqual({
      statements: 1,
      transactions: 0,
    });
    expect(await sent({ email: "a@x" })).toEqual({
      statements: 1,
      transactions: 1,
    });
  });
});
