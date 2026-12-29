/**
 * A history store's create that owes a uniqueness claim commits its row, its
 * claim and its history in one statement. The oracle is the same store over a
 * decorated backend, whose creates open a transaction, as every custom
 * backend's do. Both run the same steps on one database, each on a graph of
 * its own, and their outcomes and everything they store are compared.
 */
import type { PGlite } from "@electric-sql/pglite";
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";

import {
  asNodeId,
  createStoreWithSchema,
  defineGraph,
  defineNode,
  type Store,
  TypeGraphError,
} from "../src";
import { deriveBackend } from "../src/backend/derive-backend";
import { createLocalPgliteBackend } from "../src/backend/postgres/pglite";
import type { GraphBackend } from "../src/backend/types";
import { requireDefined } from "../src/utils/presence";
import { propertyRuns } from "./property/run-budget";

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

describe("recorded autocommit create with a uniqueness claim", () => {
  let backend: GraphBackend;
  let client: PGlite;
  let fused: Store<typeof fusedGraph>;
  let portable: Store<typeof portableGraph>;
  /** What the client sent outside a transaction, and how many it opened. */
  let statements: string[];
  let transactions: number;
  let rewrite: (text: string) => string;

  beforeEach(async () => {
    const local = await createLocalPgliteBackend({ vector: false });
    ({ backend, client } = local);
    statements = [];
    transactions = 0;
    rewrite = (text) => text;
    const transaction = client.transaction.bind(client);
    client.transaction = (run) => {
      transactions += 1;
      return transaction(run);
    };
    const query = client.query.bind(client);
    client.query = ((text: string, ...rest: readonly unknown[]) => {
      statements.push(text);
      return Reflect.apply(query, client, [rewrite(text), ...rest]) as unknown;
    }) as typeof client.query;
    const history = { history: true } as const;
    [fused] = await createStoreWithSchema(fusedGraph, backend, history);
    [portable] = await createStoreWithSchema(
      portableGraph,
      deriveBackend(backend, {}),
      history,
    );
  });

  afterEach(() => backend.close());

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
        await client.query(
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
    const stable = (value: unknown): unknown => {
      let text = JSON.stringify(value).replaceAll(graphId, "graph");
      for (const [index, id] of generated.entries())
        text = text.replaceAll(id, `generated ${index}`);
      return JSON.parse(text);
    };
    const outcomes: unknown[] = [];
    // The first commit starts the clock, which is a transaction's to do.
    for (const next of [FIRST, ...steps]) {
      try {
        outcomes.push(await apply(store, next, generated));
      } catch (error) {
        if (!(error instanceof TypeGraphError)) throw error;
        const { name, code, message, details } = error;
        // The id of a create that failed is known to nobody but its error.
        const { newId, ...known } = details;
        const isSupplied = IDS.includes(newId as (typeof IDS)[number]);
        outcomes.push({
          name,
          code,
          message,
          details: isSupplied ? details : known,
        });
      }
    }
    const read = async (text: string) => {
      const { rows } = await client.query(text, [graphId]);
      return rows;
    };
    return stable({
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
    });
  }

  async function clearRows(): Promise<void> {
    await client.exec(`
      DELETE FROM typegraph_nodes; DELETE FROM typegraph_node_uniques;
      DELETE FROM typegraph_recorded_nodes; DELETE FROM typegraph_recorded_anchors;
      DELETE FROM typegraph_recorded_clock; DELETE FROM typegraph_revision_origins;`);
  }

  async function bothPaths(steps: readonly Step[]) {
    await clearRows();
    return [await run(fused, steps), await run(portable, steps)];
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
      rewrite = (text) => {
        const mutated = isFused(text) ? mutate(text) : text;
        if (mutated !== text) changed += 1;
        return mutated;
      };
      const [broken, still] = await bothPaths(steps);
      expect(changed).toBeGreaterThan(0);
      expect(broken).not.toEqual(still);
    },
  );

  it("takes back its row when the key is taken while it waits", async () => {
    const [, oracle] = await bothPaths([HELD]);
    // Without the probe the statement learns of the holder from its claim, as
    // it does when that holder commits after the statement's snapshot.
    rewrite = (text) => (isFused(text) ? text.replace(HOLDER_PROBE, "") : text);
    const [late] = await bothPaths([HELD]);
    expect(late).toEqual(oracle);
  });

  it("sends one statement for a free key and a transaction for a held one", async () => {
    await run(fused, []);
    async function sent(props: z.input<typeof Member.schema>) {
      statements = [];
      transactions = 0;
      await Promise.allSettled([fused.nodes.Member.create(props)]);
      return { statements: statements.length, transactions };
    }
    expect(await sent({ email: "a@x" })).toEqual({
      statements: 1,
      transactions: 0,
    });
    expect(isFused(requireDefined(statements[0]))).toBe(true);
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
