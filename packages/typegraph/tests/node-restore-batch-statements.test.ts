/**
 * Restoring soft-deleted nodes with `bulkUpsertById` issues a fixed sequence of
 * statements: its only dependence on the number of nodes is how many
 * statements the bind budget splits them over, and every batch here fits one.
 * A batch of 40 must therefore issue exactly what a batch of 8 issues. Each
 * shape below is one that could bring back a statement per node.
 *
 * REVERT CHECK: without `writeRestoringNodeUpdateSet` every shape issues at
 * least one UPDATE per node; without `prefetchNodeUpdateSet` the shapes with a
 * unique or disjoint kind issue at least one SELECT per node.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  asNodeId,
  createStoreWithSchema,
  defineGraph,
  defineNode,
  disjointWith,
  searchable,
  subClassOf,
} from "../src";
import { createRecordedPostgresStore } from "./statement-recorder";

const schema = z.object({
  key: z.string(),
  note: searchable({ language: "english" }).optional(),
});
const Plain = defineNode("Plain", { schema });
const Account = defineNode("Account", { schema });
const Party = defineNode("Party", { schema });
const Company = defineNode("Company", { schema });
const Ghost = defineNode("Ghost", { schema });
const Spirit = defineNode("Spirit", { schema });
const PARTY_KEY = {
  name: "party_key",
  fields: ["key"],
  scope: "kindWithSubClasses",
  collation: "binary",
} as const;

const graph = defineGraph({
  id: "node_restore_batch_statements",
  nodes: {
    Plain: { type: Plain },
    Account: {
      type: Account,
      unique: [
        {
          name: "account_key",
          fields: ["key"],
          scope: "kind",
          collation: "binary",
        },
      ],
    },
    Party: { type: Party, unique: [PARTY_KEY] },
    Company: { type: Company, unique: [PARTY_KEY] },
    Ghost: { type: Ghost },
    Spirit: { type: Spirit },
  },
  edges: {},
  ontology: [subClassOf(Company, Party), disjointWith(Ghost, Spirit)],
});

const KINDS = ["Plain", "Account", "Company", "Ghost"] as const;
/** What the upsert finds: deleted nodes alone, or beside two new and two live. */
const SETS = ["restores", "creates, updates and restores"] as const;
const CASES = KINDS.flatMap((kind) =>
  SETS.flatMap((set) =>
    [false, true].map((history) => ({ kind, set, history })),
  ),
);

/** The statements of one upsert, without their bound values. */
async function statementsOfUpsert(
  { kind, set, history }: (typeof CASES)[number],
  count: number,
): Promise<readonly string[]> {
  const { backend, statements, reset } =
    await createRecordedPostgresStore(graph);
  const [store] = await createStoreWithSchema(graph, backend, { history });
  const inputs = Array.from({ length: count }, (_, index) => ({
    id: `n${String(index).padStart(3, "0")}`,
    props: { key: `key ${index}`, note: `note ${index}` },
  }));
  const mixed = set !== "restores";
  const stored = mixed ? inputs.slice(2) : inputs;
  const deleted = mixed ? inputs.slice(4) : inputs;
  await store.nodes[kind].bulkCreate(stored);
  await store.nodes[kind].bulkDelete(
    deleted.map(({ id }) => asNodeId<never>(id)),
  );
  reset();

  const nodes = await store.nodes[kind].bulkUpsertById(
    inputs.map(({ id, props }) => ({
      id,
      props: { ...props, key: `${props.key} moved` },
    })),
  );
  expect(nodes).toHaveLength(count);
  // A list of values is as long as the set; the statement is the same one.
  return statements.map(({ query }) =>
    query.replaceAll(/\$\d+/g, "?").replaceAll(/\s+/g, " ").slice(0, 120),
  );
}

describe("statements of a bulkUpsertById that restores nodes", () => {
  it.each(CASES)(
    "do not grow with $set of $kind (history: $history)",
    async (shape) => {
      const few = await statementsOfUpsert(shape, 8);
      const many = await statementsOfUpsert(shape, 40);
      expect(many).toEqual(few);
    },
  );

  // A released claim is locked by the claim write alone, which takes its rows
  // in key order; a purge would lock it in the order it finds the rows.
  it("leave released claims to the claim write", async () => {
    const { backend, statements, reset } =
      await createRecordedPostgresStore(graph);
    const [store] = await createStoreWithSchema(graph, backend);
    const inputs = ["a", "b"].map((id) => ({ id, props: { key: id } }));
    await store.nodes.Account.bulkCreate(inputs);
    await store.nodes.Account.bulkDelete(inputs.map(({ id }) => asNodeId(id)));
    reset();

    await store.nodes.Account.bulkUpsertById(inputs);

    const purges = statements.filter(({ query }) =>
      query.includes('DELETE FROM "typegraph_node_uniques"'),
    );
    expect(purges).toHaveLength(1);
    expect(purges[0]?.query).toContain(
      '"typegraph_node_uniques"."deleted_at" IS NULL',
    );
  });
});
