/**
 * Where a recorded-capture transaction learns the session's isolation, and
 * what a session at an isolation capture must refuse leaves behind.
 *
 * Capture may only write at read committed, and the server decides the
 * isolation: a requested level is no evidence, because a role or database
 * default can differ from it. The evidence is the row of the statement that
 * takes the graph's write lock, so:
 *
 * - a transaction TypeGraph opened refuses at its first write, inside the
 *   callback, and rolls back; one that writes nothing owes no evidence;
 * - an adopted transaction refuses before its callback runs, holding neither
 *   the schema row's lock nor the graph's, because the caller's transaction
 *   outlives the refusal.
 *
 * The fused adoption fence is an optimization of three statements (the
 * isolation, the schema version's fence, the graph lock). The oracle at the
 * end runs generated adoptions through both, and its mutation check drops the
 * fused statement's isolation predicate and expects the oracle to report it.
 */
import { PGlite } from "@electric-sql/pglite";
import { sql as nativeSql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/pglite";
import fc from "fast-check";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";

import {
  createAdapterStore,
  createAdapterStoreWithSchema,
  defineGraph,
  defineNode,
} from "../src";
import { readCommittedPredicate } from "../src/backend/capabilities/write-fence";
import { normalizeGraphCommandIsolation } from "../src/backend/command-contract";
import {
  deriveBackend,
  projectBackendWithout,
} from "../src/backend/derive-backend";
import { generatePostgresDDL } from "../src/backend/drizzle/ddl";
import { toDrizzleSql } from "../src/backend/drizzle/execution/types";
import { createPostgresBackend } from "../src/backend/drizzle/postgres";
import type { TransactionBackend } from "../src/backend/types";
import { sql } from "../src/query/sql-fragment";
import { requireDefined } from "../src/utils/presence";
import { propertyRuns } from "./property/run-budget";

const Note = defineNode("Note", { schema: z.object({ body: z.string() }) });
const graph = defineGraph({
  id: "capture_isolation_evidence",
  nodes: { Note: { type: Note } },
  edges: {},
});

type Isolation =
  "read uncommitted" | "read committed" | "repeatable read" | "serializable";
const ISOLATIONS = [
  "read uncommitted",
  "read committed",
  "repeatable read",
  "serializable",
] as const satisfies readonly Isolation[];
const REFUSED = ["repeatable read", "serializable"] as const;

type SchemaMode = "managed" | "unversioned";
const SCHEMA_MODES = ["managed", "unversioned"] as const;

/** How an adopted transaction's fences are taken. */
type AdoptionPath = "fused" | "portable" | "predicate-dropped";

let client: PGlite;

function pathOf(path: AdoptionPath, target: TransactionBackend) {
  if (path === "fused") return target;
  if (path === "portable") {
    return projectBackendWithout(target, ["lockSchemaVersionAndGraphWrite"]);
  }
  const fused = requireDefined(target.lockSchemaVersionAndGraphWrite);
  return deriveBackend(target, {
    lockSchemaVersionAndGraphWrite: ({ acquireOnlyAt: _dropped, ...params }) =>
      fused(params),
  });
}

function openBackend(path: AdoptionPath = "fused") {
  const backend = createPostgresBackend(drizzle(client), { vector: false });
  if (path === "fused") return backend;
  const adopt = requireDefined(backend.adoptTransaction);
  return deriveBackend(backend, {
    adoptTransaction: (native) => pathOf(path, adopt(native)),
  });
}

async function openStore(mode: SchemaMode, path?: AdoptionPath) {
  const backend = openBackend(path);
  if (mode === "unversioned") {
    return {
      backend,
      store: createAdapterStore(graph, backend, { history: true }),
    };
  }
  const [store] = await createAdapterStoreWithSchema(graph, backend, {
    history: true,
  });
  return { backend, store };
}

async function setDefaultIsolation(isolation: Isolation): Promise<void> {
  await client.exec(`SET default_transaction_isolation = '${isolation}'`);
}

async function emptyGraph(): Promise<void> {
  await client.exec(
    `TRUNCATE typegraph_nodes, typegraph_recorded_nodes,
       typegraph_recorded_clock, typegraph_recorded_anchors`,
  );
}

async function noteCount(): Promise<number> {
  const { rows } = await client.query<{ count: number }>(
    "SELECT count(*)::int AS count FROM typegraph_nodes",
  );
  return requireDefined(rows[0]).count;
}

const ISOLATION_REFUSAL = {
  code: "CONFIGURATION_ERROR",
  message: expect.stringMatching(/read.committed/i) as unknown,
};

beforeAll(async () => {
  client = await PGlite.create();
  await client.exec(generatePostgresDDL().join("\n\n"));
  await openStore("managed");
});

beforeEach(async () => {
  await setDefaultIsolation("read committed");
  await emptyGraph();
});

afterAll(async () => {
  await client.close();
});

describe.each(SCHEMA_MODES)("%s Store with history", (mode) => {
  describe.each(REFUSED)("on a server that defaults to %s", (isolation) => {
    it("refuses the first write of an owned transaction and commits nothing", async () => {
      const { store } = await openStore(mode);
      await setDefaultIsolation(isolation);
      let entered = false;
      await expect(
        store.transaction(async (tx) => {
          entered = true;
          await tx.nodes.Note.create({ body: "refused" });
        }),
      ).rejects.toMatchObject(ISOLATION_REFUSAL);
      expect(entered).toBe(true);
      expect(await noteCount()).toBe(0);
    });

    it("refuses every write of an owned transaction that catches the refusals", async () => {
      const { store } = await openStore(mode);
      await setDefaultIsolation(isolation);
      const failures: unknown[] = [];
      const outcomes: string[] = [];
      for (const attempt of ["first", "second"]) {
        await store
          .transaction(async (tx) => {
            for (const body of [attempt, "again"]) {
              await tx.nodes.Note.create({ body }).catch((error: unknown) => {
                failures.push(error);
              });
            }
          })
          .then(
            () => outcomes.push("resolved"),
            () => outcomes.push("rejected"),
          );
      }
      // Nothing was written, so committing is honest: every write was refused.
      expect(outcomes).toEqual(["resolved", "resolved"]);
      expect(failures).toHaveLength(4);
      expect(await noteCount()).toBe(0);
    });

    it("admits an owned transaction that writes nothing", async () => {
      const { store } = await openStore(mode);
      const note = await store.nodes.Note.create({ body: "present" });
      await setDefaultIsolation(isolation);
      await store.transaction(() => Promise.resolve());
      const read = await store.transaction((tx) =>
        tx.nodes.Note.getById(note.id),
      );
      expect(read?.body).toBe("present");
    });

    it("refuses a write outside a transaction, and tx.clear()", async () => {
      const { store } = await openStore(mode);
      await store.nodes.Note.create({ body: "present" });
      await setDefaultIsolation(isolation);
      await expect(
        store.nodes.Note.create({ body: "refused" }),
      ).rejects.toMatchObject(ISOLATION_REFUSAL);
      await expect(store.transaction((tx) => tx.clear())).rejects.toMatchObject(
        ISOLATION_REFUSAL,
      );
      expect(await noteCount()).toBe(1);
    });
  });
});

type Adoption = Readonly<{
  mode: SchemaMode;
  isolation: Isolation;
  bodies: readonly string[];
  staleSchema: boolean;
}>;

type AdoptionRecord = Readonly<{
  entered: boolean;
  failure: unknown;
  /** Locks the caller's transaction holds when the adoption returned. */
  graphLocks: number;
  schemaRowLocked: boolean;
  live: readonly string[];
  recorded: readonly string[];
}>;

/**
 * Runs one adoption on a transaction the caller keeps open past a refusal,
 * looks at the locks it is left with, and commits it.
 */
async function adopt(
  { mode, isolation, bodies, staleSchema }: Adoption,
  path: AdoptionPath,
): Promise<AdoptionRecord> {
  await setDefaultIsolation("read committed");
  await emptyGraph();
  const { backend, store } = await openStore(mode, path);
  await setDefaultIsolation(isolation);
  let entered = false;
  let failure: unknown;
  let graphLocks = -1;
  let schemaRowLocked = false;
  await backend.transactionWithNative(async (_target, native) => {
    if (staleSchema) {
      await native.execute(
        nativeSql.raw("UPDATE typegraph_schema_versions SET is_active = FALSE"),
      );
    }
    try {
      await store.withRecordedTransaction(native, async (tx) => {
        entered = true;
        for (const body of bodies) await tx.nodes.Note.create({ body });
      });
    } catch (error) {
      failure = error;
    }
    const { rows } = (await native.execute(
      nativeSql.raw(
        `SELECT count(*)::int AS graph_locks,
                (SELECT bool_or(xmax::text <> '0') FROM typegraph_schema_versions)
                  AS schema_row_locked
           FROM pg_locks
          WHERE locktype = 'advisory' AND pid = pg_backend_pid()`,
      ),
    )) as {
      rows: [{ graph_locks: number; schema_row_locked: boolean }];
    };
    graphLocks = rows[0].graph_locks;
    schemaRowLocked = rows[0].schema_row_locked;
    // Undo the staged staleness: a new marker for the next adoption.
    if (staleSchema) {
      await native.execute(
        nativeSql.raw("UPDATE typegraph_schema_versions SET is_active = TRUE"),
      );
    }
  });
  const bodiesOf = async (table: string): Promise<readonly string[]> => {
    const { rows } = await client.query<{ body: string }>(
      `SELECT props->>'body' AS body FROM ${table} ORDER BY 1`,
    );
    return rows.map((row) => row.body);
  };
  return {
    entered,
    failure:
      failure === undefined ? undefined : (
        {
          name: (failure as Error).name,
          code: Reflect.get(failure as object, "code") as unknown,
          message: (failure as Error).message,
        }
      ),
    graphLocks,
    schemaRowLocked,
    live: await bodiesOf("typegraph_nodes"),
    recorded: await bodiesOf("typegraph_recorded_nodes"),
  };
}

describe("adopted transactions", () => {
  it.each(
    SCHEMA_MODES.flatMap((mode) =>
      REFUSED.map((isolation) => [mode, isolation] as const),
    ),
  )(
    "a %s Store refuses %s before the callback, holding no lock",
    async (mode, isolation) => {
      const refused = await adopt(
        { mode, isolation, bodies: ["refused"], staleSchema: false },
        "fused",
      );
      expect(refused).toMatchObject({
        entered: false,
        failure: ISOLATION_REFUSAL,
        graphLocks: 0,
        live: [],
        recorded: [],
      });
    },
  );

  const adoptions = fc.record<Adoption>({
    mode: fc.constantFrom(...SCHEMA_MODES),
    isolation: fc.constantFrom(...ISOLATIONS),
    bodies: fc.array(fc.constantFrom("a", "b", "c"), { maxLength: 3 }),
    staleSchema: fc.boolean(),
  });

  it("leaves what the three separate statements leave", async () => {
    await fc.assert(
      fc.asyncProperty(adoptions, async (adoption) => {
        expect(await adopt(adoption, "fused")).toEqual(
          await adopt(adoption, "portable"),
        );
      }),
      { numRuns: propertyRuns({ ci: 40, local: 25 }) },
    );
  }, 120_000);

  it("reports a fused statement that lost its isolation predicate", async () => {
    const adoption: Adoption = {
      mode: "managed",
      isolation: "repeatable read",
      bodies: ["a"],
      staleSchema: false,
    };
    const portable = await adopt(adoption, "portable");
    expect(await adopt(adoption, "fused")).toEqual(portable);
    expect(await adopt(adoption, "predicate-dropped")).not.toEqual(portable);
  });
});

describe("the isolation a fence reports", () => {
  // A custom fence spells its own fact expression. The statement decides
  // whether to lock, the reader whether to refuse: they must agree on any text.
  const spelling = fc
    .tuple(
      fc.constantFrom(...ISOLATIONS, "snapshot", "", "read  committed"),
      fc.constantFrom(" ", "_"),
      fc.boolean(),
    )
    .map(([setting, separator, upper]) => {
      const spelled = setting.replaceAll(" ", separator);
      return upper ? spelled.toUpperCase() : spelled;
    });

  it("is judged alike by the statement and its reader, however it is spelled", async () => {
    const dialect = new PgDialect();
    await fc.assert(
      fc.asyncProperty(spelling, async (spelled) => {
        const query = dialect.sqlToQuery(
          toDrizzleSql(
            readCommittedPredicate(() => sql`CAST(${spelled} AS text)`),
            "postgres",
          ),
        );
        const { rows } = await client.query<{ admitted: boolean }>(
          `SELECT ${query.sql} AS admitted`,
          query.params,
        );
        expect(rows).toEqual([
          {
            admitted:
              normalizeGraphCommandIsolation(spelled) === "read_committed",
          },
        ]);
      }),
      { numRuns: propertyRuns({ ci: 60, local: 40 }) },
    );
  });
});
