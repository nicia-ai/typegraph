/**
 * The slow-path oracle of the fused atomic programs
 * (`operations/fused-program-statements.ts`): each generated program runs once
 * as the separate statements it stands in for and once as its one statement,
 * from the same stored graph, and must report the same outcome and leave the
 * same rows.
 */
import type { PGlite } from "@electric-sql/pglite";
import { type SQL, sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";

import { buildAtomicDeletedNodeClaimReleaseWithSchemaFence } from "../src/backend/drizzle/operations/atomic-node-claims";
import {
  buildAssertAtomicEdgeMutationPostimages,
  buildAtomicEdgeDeleteBatchWithSchemaFence,
  buildAtomicEdgeResolvedUpdateBatch,
  buildFencedEdgeDelete,
  buildReadAtomicEdgeMutationPostimages,
  buildVerifiedEdgeResolvedUpdate,
} from "../src/backend/drizzle/operations/edges";
import {
  type FencedDeleteRow,
  verifiedWriteStatement,
} from "../src/backend/drizzle/operations/fused-program-statements";
import {
  buildNodeDeleteCompletion,
  buildNodeDeleteRestriction,
  buildTombstoneLockedNodes,
  type NodeDeleteCompletionRow,
} from "../src/backend/drizzle/operations/node-delete-program";
import {
  buildAssertAtomicNodeMutationPostimages,
  buildAtomicNodeDeleteBatchWithSchemaFence,
  buildAtomicNodeResolvedUpdateBatch,
  buildReadAtomicNodeMutationPostimages,
  buildVerifiedNodeResolvedUpdate,
} from "../src/backend/drizzle/operations/nodes";
import { buildSchemaFenceProbe } from "../src/backend/drizzle/operations/schema";
import { NODE_ROW_LOCK_CLAUSES } from "../src/backend/drizzle/operations/strategy";
import { tables } from "../src/backend/drizzle/schema/postgres";
import { createLocalPgliteBackend } from "../src/backend/postgres/pglite";
import {
  type EdgeRow,
  type NodeRow,
  rowPropsToJsonText,
} from "../src/backend/types";
import { defineEdge, defineGraph, defineNode } from "../src/core";
import { createStoreWithSchema } from "../src/store";
import { requireDefined } from "../src/utils/presence";

const Person = defineNode("Person", { schema: z.object({ name: z.string() }) });
const knows = defineEdge("knows", { schema: z.object({ label: z.string() }) });
const likes = defineEdge("likes", { schema: z.object({}) });
const graph = defineGraph({
  id: "fused-program-oracle",
  nodes: {
    Person: {
      type: Person,
      unique: [
        { name: "name", fields: ["name"], scope: "kind", collation: "binary" },
      ],
    },
  },
  edges: {
    knows: { type: knows, from: [Person], to: [Person] },
    likes: { type: likes, from: [Person], to: [Person] },
  },
});

/** `p0`-`p2` have edges, `p3`-`p5` none, `p6` is a tombstone, `p7` never was. */
const NODE_IDS = ["p0", "p1", "p2", "p3", "p4", "p5", "p6", "p7"] as const;
/** `k0`-`k2` are live `knows`, `k3` a tombstone, `l0` a `likes`, `k9` never was. */
const EDGE_IDS = ["k0", "k1", "k2", "k3", "l0", "k9"] as const;
const TIMESTAMP = "2030-01-01T00:00:00.000Z";
const LOCK = sql`FOR SHARE`;
const ROW_LOCKS = NODE_ROW_LOCK_CLAUSES.postgres;

type Outcome = Readonly<{ result: unknown; state: unknown }>;
type Runner = (
  run: (send: (query: SQL) => Promise<readonly unknown[]>) => Promise<unknown>,
) => Promise<Outcome>;

const fenceArbitrary = fc
  .constantFrom(1, 1, 1, 2)
  .map((expectedVersion) => ({ graphId: graph.id, expectedVersion }));

const updateArbitrary = <TId extends string>(ids: readonly TId[]) =>
  fc.record({
    fence: fenceArbitrary,
    members: fc.uniqueArray(
      fc.record({
        id: fc.constantFrom(...ids),
        value: fc.constantFrom("x", "y'\"", "z"),
        preimage: fc.constantFrom(
          "current",
          "current",
          "current",
          "moved-props",
          "moved-version",
        ),
      }),
      { minLength: 1, maxLength: 4, selector: (member) => member.id },
    ),
  });

const deleteArbitrary = <TId extends string>(ids: readonly TId[]) =>
  fc.record({
    fence: fenceArbitrary,
    ids: fc.uniqueArray(fc.constantFrom(...ids), {
      minLength: 1,
      maxLength: 4,
    }),
  });

/** Whether a program was refused, whatever constraint did the refusing. */
function comparable({ result, state }: Outcome) {
  const refused =
    typeof result === "object" && result !== null && "refused" in result;
  return { result: refused ? "refused" : result, state };
}

function fencedOutcome(rows: readonly unknown[]) {
  const row = requireDefined(rows[0]) as FencedDeleteRow;
  return { affected: row.affected_count, matched: row.fence_matched };
}

describe("fused atomic programs against their separate statements", () => {
  let client: PGlite;
  let close: () => Promise<void>;
  let inTransaction: Runner;
  const nodeRows = new Map<string, NodeRow>();
  const edgeRows = new Map<string, EdgeRow>();

  beforeAll(async () => {
    const local = await createLocalPgliteBackend({ vector: false });
    client = local.client;
    close = () => local.backend.close();
    const [store] = await createStoreWithSchema(graph, local.backend);
    const people = await store.nodes.Person.bulkCreate(
      NODE_IDS.slice(0, 7).map((id) => ({ id, props: { name: id } })),
    );
    const at = (index: number) => requireDefined(people[index]);
    await store.edges.knows.bulkCreate(
      [0, 1, 2, 0].map((from, index) => ({
        id: `k${index}`,
        from: at(from),
        to: at((from + 1) % 3),
        props: { label: `k${index}` },
      })),
    );
    await store.edges.likes.create(at(0), at(1), {}, { id: "l0" });
    await store.edges.knows.delete("k3" as never);
    await store.nodes.Person.delete(at(6).id);
    const stored = await Promise.all([
      requireDefined(local.backend.getNodes)(graph.id, "Person", NODE_IDS),
      requireDefined(local.backend.getEdges)(graph.id, EDGE_IDS),
    ]);
    for (const row of stored[0]) nodeRows.set(row.id, row);
    for (const row of stored[1]) edgeRows.set(row.id, row);

    const dialect = new PgDialect();
    inTransaction = async (run) => {
      const send = async (query: SQL) => {
        const compiled = dialect.sqlToQuery(query);
        const { rows } = await client.query(compiled.sql, compiled.params);
        return rows;
      };
      await client.exec("BEGIN; SAVEPOINT program");
      try {
        const result = await run(send).catch(async (error: unknown) => {
          await client.exec("ROLLBACK TO SAVEPOINT program");
          return { refused: (error as Readonly<{ code?: string }>).code };
        });
        const state = await client.query(
          `SELECT 'node' AS t, to_jsonb(n) AS r FROM typegraph_nodes n
           UNION ALL SELECT 'edge', to_jsonb(e) FROM typegraph_edges e
           UNION ALL SELECT 'claim', to_jsonb(u) FROM typegraph_node_uniques u
           ORDER BY 1, 2`,
        );
        return { result, state: state.rows };
      } finally {
        await client.exec("ROLLBACK");
      }
    };
  });

  afterAll(() => close());

  type UpdateCase = Readonly<{
    fence: Readonly<{ graphId: string; expectedVersion: number }>;
    members: readonly Readonly<{
      id: string;
      value: string;
      preimage: string;
    }>[];
  }>;

  function byId(rows: readonly unknown[]): readonly unknown[] {
    return (rows as readonly Readonly<{ id: string }>[]).toSorted(
      (left, right) => (left.id < right.id ? -1 : 1),
    );
  }

  function nodeEntries({ members }: UpdateCase) {
    return members.map(({ id, value, preimage }) => {
      const stored = nodeRows.get(id);
      return {
        graphId: graph.id,
        kind: "Person",
        id,
        props: { name: value },
        expectedVersion:
          (stored?.version ?? 1) + (preimage === "moved-version" ? 1 : 0),
        expectedProps:
          stored === undefined || preimage === "moved-props" ?
            '{"name":"someone else"}'
          : rowPropsToJsonText(stored.props),
      };
    });
  }

  async function nodeUpdate(
    input: UpdateCase,
    fused: (entries: ReturnType<typeof nodeEntries>) => SQL | undefined,
  ): Promise<readonly [Outcome, Outcome]> {
    const entries = nodeEntries(input);
    const separate = await inTransaction(async (send) => {
      await send(
        buildAtomicNodeResolvedUpdateBatch(
          tables,
          entries,
          TIMESTAMP,
          input.fence,
          LOCK,
        ),
      );
      await send(
        buildAssertAtomicNodeMutationPostimages(
          tables,
          "postgres",
          [],
          entries,
          TIMESTAMP,
          input.fence,
        ),
      );
      return byId(
        await send(
          buildReadAtomicNodeMutationPostimages(
            tables,
            "postgres",
            graph.id,
            "Person",
            entries.map((entry) => entry.id),
            input.fence,
          ),
        ),
      );
    });
    const one = await inTransaction(async (send) =>
      byId(await send(requireDefined(fused(entries)))),
    );
    return [separate, one];
  }

  it("updates nodes alike", async () => {
    const seen = new Set<string>();
    await fc.assert(
      fc.asyncProperty(updateArbitrary(NODE_IDS), async (input) => {
        const [separate, one] = await nodeUpdate(input, (entries) =>
          buildVerifiedNodeResolvedUpdate(
            tables,
            "postgres",
            entries,
            TIMESTAMP,
            input.fence,
            LOCK,
          ),
        );
        expect(comparable(one)).toEqual(comparable(separate));
        seen.add(comparable(one).result === "refused" ? "refused" : "applied");
      }),
      { numRuns: 60 },
    );
    expect(seen).toEqual(new Set(["applied", "refused"]));
  });

  it("reports a fused update that lost its assertion", async () => {
    const input: UpdateCase = {
      fence: { graphId: graph.id, expectedVersion: 1 },
      members: [{ id: "p0", value: "x", preimage: "moved-version" }],
    };
    const [separate, one] = await nodeUpdate(input, (entries) =>
      verifiedWriteStatement(
        tables,
        [],
        buildAtomicNodeResolvedUpdateBatch(
          tables,
          entries,
          TIMESTAMP,
          input.fence,
          LOCK,
        ),
        () => sql`SELECT 1`,
      ),
    );
    expect(comparable(one)).not.toEqual(comparable(separate));
  });

  it("updates edges alike", async () => {
    await fc.assert(
      fc.asyncProperty(updateArbitrary(EDGE_IDS), async (input) => {
        const entries = input.members.map(({ id, value, preimage }) => {
          const existing =
            edgeRows.get(id) ??
            ({ ...requireDefined(edgeRows.get("k0")), id } satisfies EdgeRow);
          return {
            existing:
              preimage === "current" ? existing : (
                { ...existing, updated_at: "2001-01-01T00:00:00.000Z" }
              ),
            props: { label: value },
          };
        });
        const separate = await inTransaction(async (send) => {
          await send(
            buildAtomicEdgeResolvedUpdateBatch(
              tables,
              "postgres",
              entries,
              TIMESTAMP,
              input.fence,
              LOCK,
            ),
          );
          await send(
            buildAssertAtomicEdgeMutationPostimages(
              tables,
              [],
              entries,
              TIMESTAMP,
              input.fence,
            ),
          );
          return byId(
            await send(
              buildReadAtomicEdgeMutationPostimages(
                tables,
                graph.id,
                entries.map((entry) => entry.existing.id),
                input.fence,
              ),
            ),
          );
        });
        const one = await inTransaction(async (send) =>
          byId(
            await send(
              requireDefined(
                buildVerifiedEdgeResolvedUpdate(
                  tables,
                  "postgres",
                  entries,
                  TIMESTAMP,
                  input.fence,
                  LOCK,
                  ROW_LOCKS.update,
                ),
              ),
            ),
          ),
        );
        expect(comparable(one)).toEqual(comparable(separate));
      }),
      {
        numRuns: 60,
        // Two edges as they are stored: the statement locks and updates both.
        examples: [
          [
            {
              fence: { graphId: graph.id, expectedVersion: 1 },
              members: [
                { id: "k0", value: "x", preimage: "current" },
                { id: "k1", value: "y", preimage: "current" },
              ],
            },
          ],
        ],
      },
    );
  });

  it("deletes nodes and releases their claims alike", async () => {
    const seen = new Set<string>();
    await fc.assert(
      fc.asyncProperty(deleteArbitrary(NODE_IDS), async ({ fence, ids }) => {
        const input = {
          graphId: graph.id,
          kind: "Person",
          ids,
          schemaFence: fence,
        };
        const separate = await inTransaction(async (send) => {
          const deleted = await send(
            buildAtomicNodeDeleteBatchWithSchemaFence(
              tables,
              input,
              TIMESTAMP,
              LOCK,
            ),
          );
          await send(
            buildAtomicDeletedNodeClaimReleaseWithSchemaFence(
              tables,
              { ...input, timestamp: TIMESTAMP },
              fence,
              LOCK,
            ),
          );
          const probe = await send(buildSchemaFenceProbe(tables, fence, LOCK));
          return { affected: deleted.length, matched: probe.length === 1 };
        });
        const tombstone = buildTombstoneLockedNodes(
          tables,
          "postgres",
          input,
          TIMESTAMP,
          LOCK,
          () => sql`FOR UPDATE`,
        );
        const steps = await inTransaction(async (send) => {
          const deleted = await send(tombstone);
          await send(buildNodeDeleteRestriction(tables, input, TIMESTAMP));
          await send(
            buildAtomicDeletedNodeClaimReleaseWithSchemaFence(
              tables,
              { ...input, timestamp: TIMESTAMP },
              fence,
              LOCK,
            ),
          );
          const probe = await send(buildSchemaFenceProbe(tables, fence, LOCK));
          return { affected: deleted.length, matched: probe.length === 1 };
        });
        const one = await inTransaction(async (send) => {
          const deleted = await send(tombstone);
          const [row] = (await send(
            requireDefined(
              buildNodeDeleteCompletion(
                tables,
                "postgres",
                input,
                TIMESTAMP,
                LOCK,
              ),
            ),
          )) as readonly NodeDeleteCompletionRow[];
          return {
            affected: deleted.length,
            matched: requireDefined(row).fence_matched,
          };
        });
        expect(steps).toEqual(separate);
        expect(one).toEqual(separate);
        seen.add(JSON.stringify(one.result));
      }),
      { numRuns: 80 },
    );
    // A connected edge's refusal, a stale fence, a delete, and a no-op.
    expect(seen).toContain('{"refused":"23502"}');
    expect(seen).toContain('{"affected":0,"matched":false}');
    expect(seen).toContain('{"affected":1,"matched":true}');
  });

  it("deletes edges alike", async () => {
    await fc.assert(
      fc.asyncProperty(deleteArbitrary(EDGE_IDS), async ({ fence, ids }) => {
        const input = {
          graphId: graph.id,
          expectedKind: "knows",
          ids,
          schemaFence: fence,
        };
        const separate = await inTransaction(async (send) => {
          const deleted = await send(
            buildAtomicEdgeDeleteBatchWithSchemaFence(
              tables,
              "postgres",
              input,
              TIMESTAMP,
              LOCK,
            ),
          );
          const probe = await send(buildSchemaFenceProbe(tables, fence, LOCK));
          return { affected: deleted.length, matched: probe.length === 1 };
        });
        const one = await inTransaction(async (send) =>
          fencedOutcome(
            await send(
              requireDefined(
                buildFencedEdgeDelete(
                  tables,
                  "postgres",
                  input,
                  TIMESTAMP,
                  LOCK,
                  ROW_LOCKS.update,
                ),
              ),
            ),
          ),
        );
        expect(one).toEqual(separate);
      }),
      { numRuns: 60 },
    );
  });
});
