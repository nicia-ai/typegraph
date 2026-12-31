/**
 * On PostgreSQL a batch insert reads its rows from one JSON parameter. Its
 * oracle is the `VALUES` list that binds every value apart. Generated rows go
 * through both, and what they read and what they store is compared.
 */
import type { PGlite } from "@electric-sql/pglite";
import { type SQL, sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  buildInsertEdgesBatchReturning,
  buildInsertEdgesDurableBatchReturning,
} from "../src/backend/drizzle/operations/edges";
import { buildInsertNodesBatchReturning } from "../src/backend/drizzle/operations/nodes";
import {
  castBoundValueForColumn,
  type GivenRows,
  givenRowsQuery,
} from "../src/backend/drizzle/operations/shared";
import { tables } from "../src/backend/drizzle/schema/postgres";
import { createLocalPgliteBackend } from "../src/backend/postgres/pglite";
import type { InsertEdgeParams, InsertNodeParams } from "../src/backend/types";
import { requireDefined } from "../src/utils/presence";
import { propertyRuns } from "./property/run-budget";

const TIMESTAMP = "2026-01-02T03:04:05.006Z";
const RUNS = { numRuns: propertyRuns({ ci: 150, local: 60 }) };

// PostgreSQL text holds neither a NUL nor a lone surrogate.
const text = fc.oneof(
  fc.string({ unit: "grapheme" }).map((value) => value.replaceAll("\0", "")),
  fc.constantFrom(
    '"',
    "\\",
    String.raw`\u0041`,
    "'",
    "\n\t",
    "{}",
    "null",
    "é",
    "💡",
    "",
  ),
);
const instant = fc.constantFrom(
  "2026-01-01T00:00:00.000Z",
  "2026-12-31T23:59:59.999Z",
  "0001-01-01T00:00:00.000Z",
);
const props = fc.dictionary(
  text,
  fc.oneof(
    text,
    fc.integer(),
    fc.double({ noNaN: true, noDefaultInfinity: true }),
    fc.boolean(),
    // eslint-disable-next-line unicorn/no-null -- a JSON document may hold one.
    fc.constant(null),
    fc.array(text, { maxLength: 2 }),
  ),
  { maxKeys: 4 },
);
const window = fc.record(
  { validFrom: fc.option(instant), validTo: instant },
  { requiredKeys: [] },
);
const nodes: fc.Arbitrary<readonly InsertNodeParams[]> = fc.uniqueArray(
  fc
    .tuple(
      fc.record({ graphId: fc.constant("g"), kind: text, id: text, props }),
      window,
    )
    .map(([node, bounds]) => ({ ...node, ...bounds })),
  {
    selector: ({ kind, id }) => JSON.stringify([kind, id]),
    minLength: 1,
    maxLength: 5,
  },
);
const edges: fc.Arbitrary<readonly InsertEdgeParams[]> = fc.uniqueArray(
  fc
    .tuple(
      fc.record({
        graphId: fc.constant("g"),
        id: text,
        kind: text,
        fromKind: text,
        fromId: text,
        toKind: text,
        toId: text,
        props,
      }),
      fc.record(
        { matchIdentity: fc.record({ name: text, key: text }) },
        { requiredKeys: [] },
      ),
      window,
    )
    .map(([edge, identity, bounds]) => ({ ...edge, ...identity, ...bounds })),
  { selector: ({ id }) => id, minLength: 1, maxLength: 5 },
);

let client: PGlite;
beforeAll(async () => {
  ({ client } = await createLocalPgliteBackend({ vector: false }));
});
afterAll(async () => {
  await client.close();
});

async function run(statement: SQL): Promise<readonly unknown[]> {
  const query = new PgDialect().sqlToQuery(statement);
  const { rows } = await client.query(query.sql, query.params);
  return rows;
}

/** What `insert` returns, with nothing of it kept. */
async function inserted(insert: SQL): Promise<readonly unknown[]> {
  await client.exec("BEGIN");
  try {
    return await run(insert);
  } finally {
    await client.exec("ROLLBACK");
  }
}

function boundApart({ columns, rows }: GivenRows): SQL {
  const values = rows.map(
    (row) =>
      sql`(${sql.join(
        columns.map((column, index) =>
          castBoundValueForColumn(column, row[index] ?? sql.raw("NULL")),
        ),
        sql`, `,
      )})`,
  );
  const names = columns.map(({ name }) => sql.identifier(name));
  return sql`SELECT * FROM (VALUES ${sql.join(values, sql`, `)}) AS given (${sql.join(names, sql`, `)})`;
}

describe("the rows of a batch insert on PostgreSQL", () => {
  it("are read as their bound values, in order", async () => {
    const { uniques } = tables;
    const columns = [
      uniques.graphId,
      uniques.nodeKind,
      uniques.constraintName,
      uniques.key,
      uniques.nodeId,
      uniques.concreteKind,
      uniques.deletedAt,
    ];
    const claims = fc.array(
      fc.tuple(
        text,
        text,
        text,
        text,
        text,
        text,
        fc.option(instant, { nil: undefined }),
      ),
      { minLength: 1, maxLength: 5 },
    );
    await fc.assert(
      fc.asyncProperty(claims, async (rows) => {
        const given = { table: uniques, columns, rows };
        expect(
          await run(requireDefined(givenRowsQuery(given, "postgres"))),
        ).toEqual(await run(boundApart(given)));
      }),
      RUNS,
    );
  });

  it("store the same nodes", async () => {
    await fc.assert(
      fc.asyncProperty(nodes, async (params) => {
        const [json, values] = (["postgres", "sqlite"] as const).map((form) =>
          buildInsertNodesBatchReturning(tables, form, params, TIMESTAMP),
        );
        expect(await inserted(requireDefined(json))).toEqual(
          await inserted(requireDefined(values)),
        );
      }),
      RUNS,
    );
  });

  it("store the same edges", async () => {
    await fc.assert(
      fc.asyncProperty(edges, async (params) => {
        for (const build of [
          buildInsertEdgesBatchReturning,
          buildInsertEdgesDurableBatchReturning,
        ]) {
          const outcome = (form: "postgres" | "sqlite") =>
            inserted(build(tables, form, params, TIMESTAMP)).catch(
              String,
            );
          const json = await outcome("postgres");
          const values = await outcome("sqlite");
          expect(json).toEqual(values);
        }
      }),
      RUNS,
    );
  });

  it("would differ if one value of one row did", async () => {
    const node = { graphId: "g", kind: "k", id: "a", props: { n: 1 } };
    const stored = await inserted(
      buildInsertNodesBatchReturning(tables, "postgres", [node], TIMESTAMP),
    );
    const other = await inserted(
      buildInsertNodesBatchReturning(
        tables,
        "sqlite",
        [{ ...node, props: { n: 2 } }],
        TIMESTAMP,
      ),
    );
    expect(stored).not.toEqual(other);
  });
});
