/**
 * A managed create of a kind with one uniqueness constraint takes its schema
 * fence, its claim and its row in one statement, outside a transaction. The
 * oracle is the same create inside a transaction, which takes them apart.
 */
import type { PGlite } from "@electric-sql/pglite";
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";

import {
  createStoreWithSchema,
  defineGraph,
  defineNode,
  StaleVersionError,
  subClassOf,
  UniquenessError,
} from "../src";
import { createLocalPgliteBackend } from "../src/backend/postgres/pglite";
import type { GraphBackend } from "../src/backend/types";
import { defineGraphExtension } from "../src/graph-extension";

const Account = defineNode("Account", {
  schema: z.object({ email: z.string(), team: z.string().optional() }),
});
const Party = defineNode("Party", { schema: z.object({ code: z.string() }) });
const Company = defineNode("Company", {
  schema: z.object({ code: z.string() }),
});

const byCode = {
  name: "code",
  fields: ["code"],
  scope: "kindWithSubClasses",
  collation: "binary",
} as const;

const graph = defineGraph({
  id: "claimed-autocommit-create",
  nodes: {
    Account: {
      type: Account,
      unique: [
        {
          name: "email",
          fields: ["email"],
          scope: "kind",
          collation: "caseInsensitive",
        },
      ],
    },
    Party: { type: Party, unique: [byCode] },
    Company: { type: Company, unique: [byCode] },
  },
  edges: {},
  ontology: [subClassOf(Company, Party)],
});

describe("claimed autocommit create", () => {
  let backend: GraphBackend;
  let client: PGlite;
  let statements: string[];

  beforeEach(async () => {
    const local = await createLocalPgliteBackend({ vector: false });
    ({ backend, client } = local);
    statements = [];
    const query = client.query.bind(client);
    client.query = ((text: string, ...rest: readonly unknown[]) => {
      statements.push(text);
      return Reflect.apply(query, client, [text, ...rest]) as unknown;
    }) as typeof client.query;
  });

  afterEach(() => backend.close());

  async function stored() {
    const { rows } = await client.query(
      `SELECT n.props->>'email' AS email, count(u.key)::int AS claims
       FROM typegraph_nodes n
       LEFT JOIN typegraph_node_uniques u
         ON u.node_id = n.id AND u.deleted_at IS NULL
       GROUP BY n.id, 1 ORDER BY 1`,
    );
    return rows;
  }

  it("sends one statement and refuses a taken key without writing", async () => {
    const [store] = await createStoreWithSchema(graph, backend);
    statements = [];
    const first = await store.nodes.Account.create({ email: "a@x" });
    expect(statements).toHaveLength(1);
    expect(statements[0]).toContain("typegraph_schema_versions");
    expect(statements[0]).toContain("typegraph_node_uniques");

    statements = [];
    const refusal = await store.nodes.Account.create({ email: "A@X" }).catch(
      (error: unknown) => error,
    );
    expect(refusal).toBeInstanceOf(UniquenessError);
    expect(refusal).toMatchObject({
      details: { existingId: first.id, constraintName: "email" },
    });
    expect(statements).toHaveLength(1);
    expect(await stored()).toEqual([{ email: "a@x", claims: 1 }]);
  });

  it("reports a superseded schema before a taken key", async () => {
    const [store] = await createStoreWithSchema(graph, backend);
    await store.nodes.Account.create({ email: "a@x" });
    await store.evolve(
      defineGraphExtension({
        nodes: { Extra: { properties: { label: { type: "string" } } } },
      }),
    );
    for (const email of ["a@x", "b@x"]) {
      await expect(
        store.nodes.Account.create({ email }),
      ).rejects.toBeInstanceOf(StaleVersionError);
    }
    expect(await stored()).toEqual([{ email: "a@x", claims: 1 }]);
  });

  it("keeps the transaction for a claim another kind can hold", async () => {
    const [store] = await createStoreWithSchema(graph, backend);
    await store.nodes.Party.create({ code: "1" });
    await expect(
      store.nodes.Company.create({ code: "1" }),
    ).rejects.toBeInstanceOf(UniquenessError);
    await store.nodes.Company.create({ code: "2" });
    await expect(
      store.nodes.Party.create({ code: "2" }),
    ).rejects.toBeInstanceOf(UniquenessError);
  });

  it("decides generated sequences as the transactional create does", async () => {
    const [store] = await createStoreWithSchema(graph, backend);
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.constantFrom("a", "A", "b", "", "ü", "c'"), {
          minLength: 1,
          maxLength: 6,
        }),
        async (emails) => {
          async function decide(
            create: (email: string) => Promise<unknown>,
          ): Promise<unknown> {
            await store.clear();
            const outcomes: string[] = [];
            for (const email of emails) {
              outcomes.push(
                await create(email).then(
                  () => "created",
                  (error: unknown) => (error as Error).name,
                ),
              );
            }
            return { outcomes, stored: await stored() };
          }
          const oneStatement = await decide((email) =>
            store.nodes.Account.create({ email }),
          );
          const transactional = await decide((email) =>
            store.transaction((tx) => tx.nodes.Account.create({ email })),
          );
          expect(oneStatement).toEqual(transactional);
        },
      ),
      { numRuns: 25 },
    );
  });
});
