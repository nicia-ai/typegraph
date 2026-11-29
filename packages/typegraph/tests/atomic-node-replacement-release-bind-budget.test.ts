/**
 * The atomic node replacement's first claim release locks the owners' node
 * rows in a CTE where the engine takes row locks (`ownerRowLock`), which binds
 * the graph, the kind and every owner id a second time. Its chunking must
 * budget those binds, so no release statement exceeds the backend's declared
 * `maxBindParameters`.
 *
 * The replacement here takes no claims, so the budget's per-member share is
 * the one owner id alone, where the owner lock binds it twice.
 *
 * The chunks are packed in code-point order of id, so across the whole
 * submission the owner rows are locked in the order every other node-row lock
 * takes them in, and a replacement and a bulk update of overlapping rows
 * cannot each hold one row while waiting on the other.
 *
 * REVERT CHECK: without the owner-lock binds in the release chunk budget
 * (`operation-backend-core.ts`) the backend refuses the first release with 87
 * bound parameters against its limit of 60; without the sort the owners come
 * out in input order.
 */
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";

import { createStoreWithSchema, defineGraph, defineNode } from "../src";
import { createPostgresBackend } from "../src/backend/drizzle/postgres";
import { requireDefined } from "../src/utils/presence";

const Tag = defineNode("Tag", {
  schema: z.object({ name: z.string(), code: z.string().optional() }),
});

const graph = defineGraph({
  id: "replacement_release_bind_budget",
  nodes: {
    Tag: {
      type: Tag,
      unique: [
        {
          name: "Tag_code",
          fields: ["code"],
          scope: "kind",
          collation: "binary",
          where: (fields) => requireDefined(fields["code"]).isNotNull(),
        },
      ],
    },
  },
  edges: {},
});

const MAX_BIND_PARAMETERS = 60;
const MEMBERS = 40;

interface RecordedStatement {
  sql: string;
  binds: number;
  params: unknown[];
}

function recordStatement(
  statements: RecordedStatement[],
  sqlText: string,
  params: unknown[] | undefined,
): void {
  statements.push({
    sql: sqlText,
    binds: params?.length ?? 0,
    params: params ?? [],
  });
}

/** Records every statement the client runs, inside its transactions too. */
function recordQueries(client: PGlite, statements: RecordedStatement[]): void {
  const query = client.query.bind(client);
  const transaction = client.transaction.bind(client);
  client.query = ((sqlText: string, params?: unknown[], options?: never) => {
    recordStatement(statements, sqlText, params);
    return query(sqlText, params, options);
  }) as PGlite["query"];
  client.transaction = ((run: Parameters<PGlite["transaction"]>[0]) =>
    transaction((tx) => {
      const txQuery = tx.query.bind(tx);
      tx.query = ((sqlText: string, params?: unknown[], options?: never) => {
        recordStatement(statements, sqlText, params);
        return txQuery(sqlText, params, options);
      }) as typeof tx.query;
      return run(tx);
    })) as PGlite["transaction"];
}

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

describe("the atomic node replacement's owner-locking release", () => {
  it("stays under the declared bind ceiling", async () => {
    const statements: RecordedStatement[] = [];
    const client = await PGlite.create();
    closers.push(() => client.close());
    recordQueries(client, statements);
    const db = drizzle(client);
    const backend = createPostgresBackend(db, {
      capabilities: { maxBindParameters: MAX_BIND_PARAMETERS },
    });
    const [store] = await createStoreWithSchema(graph, backend);
    const ids = Array.from(
      { length: MEMBERS },
      (_, index) => `tag-${String(index).padStart(2, "0")}`,
    );
    await store.nodes.Tag.bulkCreate(
      ids.map((id) => ({ id, props: { name: "row" } })),
    );

    statements.length = 0;
    await store.transaction(async (tx) => {
      await tx.nodes.Tag.bulkReplaceById(
        // No member states the unique field, which the constraint covers
        // only when present, so none takes a claim and the budget counts one
        // bind per member.
        ids.toReversed().map((id) => ({ id, props: { name: "replaced" } })),
      );
    });

    const releases = statements.filter((statement) =>
      statement.sql.includes("atomic_node_claim_locked_owner_rows"),
    );
    expect(releases.length).toBeGreaterThan(0);
    expect(
      releases.filter((statement) => statement.binds > MAX_BIND_PARAMETERS),
    ).toEqual([]);
    // Several chunks, and across them the owners in id order, whatever the
    // input order: each owner appears twice in its statement (lock, release).
    expect(releases.length).toBeGreaterThan(1);
    const owners = releases.flatMap((statement) => [
      ...new Set(
        statement.params.filter(
          (parameter): parameter is string =>
            typeof parameter === "string" && parameter.startsWith("tag-"),
        ),
      ),
    ]);
    expect(owners).toEqual(ids);
    const stored = await store.nodes.Tag.getById("tag-00" as never);
    expect(stored).toMatchObject({ name: "replaced" });
    expect(stored?.code).toBeUndefined();
  });
});
