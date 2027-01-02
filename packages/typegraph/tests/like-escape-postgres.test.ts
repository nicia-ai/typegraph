/**
 * PostgreSQL reads `LIKE` and `ILIKE` without an `ESCAPE` clause exactly as it
 * reads them with `ESCAPE '\'`, so the PostgreSQL dialect emits none
 * (`src/query/dialect/like-escape.ts`).
 *
 * Every subject and every pattern of up to three characters over the escape
 * character, both wildcards and two letters is matched under both spellings,
 * bound and as a literal, with the error a dangling escape raises compared
 * too. PGlite always runs; a PostgreSQL server runs when `POSTGRES_URL` is set.
 *
 * MUTATION CHECK, committed below: the same comparison against another escape
 * character reports differences.
 */
import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";

import { defineNode } from "../src";
import { defineNodeIndex } from "../src/indexes";
import { generateIndexDDL } from "../src/indexes/ddl";
import { getDialect } from "../src/query/dialect";
import { jsonPointer } from "../src/query/json-pointer";
import { renderPostgres, sql } from "../src/query/sql-fragment";
import { provisionPostgresTestDatabase } from "./postgres-test-database";

type Row = Readonly<Record<string, unknown>>;
type Session = Readonly<{
  query: (text: string, parameters?: unknown[]) => Promise<readonly Row[]>;
  close: () => Promise<void>;
}>;

const ALPHABET = ["\\", "%", "_", "a", "B"] as const;
const MAX_LENGTH = 3;

function textsOfLength(length: number): readonly string[] {
  if (length === 0) return [""];
  return textsOfLength(length - 1).flatMap((prefix) =>
    ALPHABET.map((character) => `${prefix}${character}`),
  );
}
const TEXTS = Array.from({ length: MAX_LENGTH + 1 }, (_, length) =>
  textsOfLength(length),
).flat();

/** A literal under `standard_conforming_strings`, PostgreSQL's default. */
function literal(text: string): string {
  return `'${text.replaceAll("'", "''")}'`;
}

/** `subject <operator> pattern <clause>`, or the error it raises. */
function tryMatchFunction(name: string, operator: string, clause: string) {
  return `CREATE FUNCTION pg_temp.${name}(subject text, pattern text) RETURNS text LANGUAGE plpgsql AS $body$
    BEGIN RETURN (subject ${operator} pattern ${clause})::text;
    EXCEPTION WHEN OTHERS THEN RETURN SQLSTATE; END $body$`;
}

async function differences(
  session: Session,
  operator: string,
  clause: string,
): Promise<number> {
  await session.query("DROP FUNCTION IF EXISTS pg_temp.plain(text, text)");
  await session.query("DROP FUNCTION IF EXISTS pg_temp.declared(text, text)");
  await session.query(tryMatchFunction("plain", operator, ""));
  await session.query(tryMatchFunction("declared", operator, clause));
  const rows = await session.query(
    `SELECT count(*) AS differences FROM unnest($1::text[]) AS s(subject), unnest($1::text[]) AS p(pattern)
     WHERE pg_temp.plain(subject, pattern) IS DISTINCT FROM pg_temp.declared(subject, pattern)`,
    [TEXTS],
  );
  return Number(rows[0]?.["differences"]);
}

const TEST_DATABASE_URL = await provisionPostgresTestDatabase(import.meta.url);

async function openPglite(): Promise<Session> {
  const client = await PGlite.create({ extensions: { pg_trgm } });
  return {
    query: async (text, parameters) => {
      const { rows } = await client.query<Row>(text, parameters);
      return rows;
    },
    close: () => client.close(),
  };
}

async function openServer(): Promise<Session> {
  const client = new Client({ connectionString: TEST_DATABASE_URL });
  await client.connect();
  return {
    query: async (text, parameters) => {
      const { rows } = await client.query<Row>(text, parameters);
      return rows;
    },
    close: () => client.end(),
  };
}

const ENGINES = [
  { name: "PGlite", open: openPglite },
  ...(process.env["POSTGRES_URL"] ?
    [{ name: "PostgreSQL", open: openServer }]
  : []),
];

describe.each(ENGINES)("LIKE without ESCAPE on $name", ({ open }) => {
  let session: Session;

  beforeAll(async () => {
    session = await open();
  }, 30_000);
  afterAll(async () => {
    await session.close();
  });

  it.each(["LIKE", "ILIKE"])(
    "%s matches and refuses bound patterns alike",
    async (operator) => {
      expect(await differences(session, operator, String.raw`ESCAPE '\'`)).toBe(
        0,
      );
      expect(
        await differences(session, operator, "ESCAPE '!'"),
      ).toBeGreaterThan(0);
    },
    60_000,
  );

  it.each(["LIKE", "ILIKE"])(
    "%s matches literal patterns alike",
    async (operator) => {
      const trailing = /(?<!\\)(?:\\\\)*\\$/u;
      const comparisons = TEXTS.filter((text) => !trailing.test(text)).map(
        (text) =>
          String.raw`(subject ${operator} ${literal(text)}) IS DISTINCT FROM (subject ${operator} ${literal(text)} ESCAPE '\')`,
      );
      const rows = await session.query(
        `SELECT count(*) AS differences FROM unnest($1::text[]) AS s(subject) WHERE ${comparisons.join(" OR ")}`,
        [TEXTS],
      );
      expect(Number(rows[0]?.["differences"])).toBe(0);
    },
    60_000,
  );

  it("plans the emitted predicate on a declared trigram index, as with the clause", async () => {
    const Document = defineNode("Document", {
      schema: z.object({ title: z.string() }),
    });
    const index = defineNodeIndex(Document, {
      fields: ["title"],
      method: "trigram",
    });
    await session.query("CREATE EXTENSION IF NOT EXISTS pg_trgm");
    await session.query(
      "CREATE TEMP TABLE typegraph_nodes (graph_id text, kind text, id text, props jsonb, deleted_at timestamptz)",
    );
    await session.query(
      `INSERT INTO typegraph_nodes SELECT 'g', 'Document', n::text, jsonb_build_object('title', md5(n::text)) FROM generate_series(1, 2000) AS n`,
    );
    await session.query(generateIndexDDL(index, "postgres"));
    await session.query("ANALYZE typegraph_nodes");

    const dialect = getDialect("postgres");
    const predicate = renderPostgres(
      dialect.ilike(
        dialect.jsonExtractText(sql`props`, jsonPointer(["title"])),
        sql`${String.raw`%c4ca\_42%`}`,
      ),
    );
    expect(predicate.sql).not.toContain("ESCAPE");
    const planOf = async (clause: string) => {
      const rows = await session.query(
        `EXPLAIN (COSTS OFF) SELECT id FROM typegraph_nodes WHERE ${predicate.sql}${clause}`,
        [...predicate.params],
      );
      return rows.map((row) => String(row["QUERY PLAN"])).join("\n");
    };
    const plan = await planOf("");
    expect(plan).toContain(index.name);
    expect(plan).toBe(await planOf(String.raw` ESCAPE '\'`));
  }, 60_000);
});
