// Doltgres spike smoke test — run: pnpm smoke:doltgres
// Needs a clean DoltgreSQL 1.6.1 or later on localhost:4132 (DOLTGRES_PORT overrides the port):
//   docker run -d -p 4132:5432 -e POSTGRES_PASSWORD=password dolthub/doltgresql:1.6.1
// Not wired into CI: it needs that server, and the spike is exploratory. The steps share
// one database, so use a fresh one per run.
//
// Measured 2027-01-01 on TypeGraph 0.78.0 against DoltgreSQL 1.6.1.
//
// How to read a result:
//   - PASS on a probe means the engine still answers as pinned, INCLUDING a pinned gap.
//     A gap that upstream closes turns its probe red, which is when to re-run the walk.
//   - SKIP is a typed operation stopped by a pinned gap. A different error is a FAIL.
//   - A version string is never evidence: the fence probes measure what COMMIT does.
//
// What 1.6.1 supports for TypeGraph: `row` / `conflict: "commit-time"` is a true fence
// declaration (doltgresql#3887), and schema bootstrap, CRUD, transactions, traversal,
// recorded history and Dolt branch/diff/merge all run under it.
//
// What the backend has to declare, because the bundled PostgreSQL defaults promise more
// than the engine does:
//   - `recordedCommit: "per-step"`: no data-modifying CTE. `"atomic-clock"` is out of
//     reach too, because its statement calls `isfinite()`.
//   - `atomicNodeInsertClaims: false`: the claim and the node are one such CTE.
import { drizzle } from "drizzle-orm/node-postgres";
import { Client, Pool } from "pg";
import { z } from "zod";

import {
  createAdapterStoreWithSchema,
  createStore,
  defineEdge,
  defineGraph,
  defineNode,
  EndpointNotFoundError,
  type Store,
} from "../src";
import { type WriteFenceDeclaration } from "../src/backend";
import { createPostgresBackend } from "../src/backend/postgres";

const DOLTGRES_CONNECTION = {
  host: "localhost",
  port: Number(process.env["DOLTGRES_PORT"] ?? 4132),
  user: "postgres",
  password: "password",
  database: "postgres",
} as const;
const DEMO_BRANCH = "experiment";

// caller-serialized stays in the matrix only: a second branch-pinned backend would violate
// its single-backend deployment promise.
const DOLTGRES_BACKEND_OPTIONS = {
  vector: false,
  // No `to_tsvector` and no GIN (doltgresql#3335), so fulltext is off. `fulltext: false`
  // is now a bundled option, symmetric to `vector: false`.
  fulltext: false,
  capabilities: {
    writeFence: {
      mechanism: "row",
      drain: "none",
      conflict: "commit-time",
    },
    // `WITH` refuses data-modifying members, so history commits statement by statement
    // and a uniqueness claim is a statement of its own.
    recordedCommit: "per-step",
    atomicNodeInsertClaims: false,
  },
} as const satisfies Parameters<typeof createPostgresBackend>[1];

// The declarations the matrix measures, in the order it reports them. `writeFence:
// undefined` is a deliberate own-property that overwrites the bundled factory's advisory
// default, producing the "declares no usable write fence" refusal; `{}` leaves the default
// in place. `undefined` is typed explicitly because the override bag is `Partial`.
type Posture = Readonly<{
  label: string;
  capabilities: {
    writeFence?: WriteFenceDeclaration | undefined;
  };
}>;

const POSTURES: readonly Posture[] = [
  {
    label: "omitted (bundled advisory + table-lock)",
    capabilities: {},
  },
  {
    label: "writeFence: undefined",
    capabilities: { writeFence: undefined },
  },
  {
    label: 'advisory / drain "none"',
    capabilities: { writeFence: { mechanism: "advisory", drain: "none" } },
  },
  {
    label: 'row / drain "none" / conflict "wait"',
    capabilities: {
      writeFence: { mechanism: "row", drain: "none", conflict: "wait" },
    },
  },
  {
    label: 'row / drain "none" / conflict "commit-time"',
    capabilities: {
      writeFence: {
        mechanism: "row",
        drain: "none",
        conflict: "commit-time",
      },
    },
  },
  {
    label: "caller-serialized",
    capabilities: { writeFence: { mechanism: "caller-serialized" } },
  },
];

/** The bundled default and the advisory mechanism both emit `FOR UPDATE` / `FOR SHARE`. */
function usesRowLocks(posture: Posture): boolean {
  return (
    posture.label.startsWith("omitted") || posture.label.startsWith("advisory")
  );
}

function observedFenceDetail(posture: Posture): string {
  if (rowLocksInert && usesRowLocks(posture)) {
    return " — UNSOUND: its row-locking clauses are accepted but inert";
  }
  const fence = posture.capabilities.writeFence;
  if (fence?.mechanism !== "row") return "";
  if (fence.conflict === "wait") {
    return " — UNSOUND: fence acquisition did not block";
  }
  return " — commit-time conflict, rollback and retry measured above";
}

const Person = defineNode("Person", {
  schema: z.object({
    name: z.string(),
    email: z.string(),
    metadata: z.object({ tags: z.array(z.string()) }).optional(),
  }),
});

const knows = defineEdge("knows", {
  schema: z.object({ since: z.string() }),
});

const graph = defineGraph({
  id: "doltgres-smoke",
  nodes: { Person: { type: Person } },
  edges: { knows: { type: knows, from: [Person], to: [Person] } },
});

// Same graph with Operational Identity switched on, used only to measure the drain gap:
// identity enablement is a table-lock site, so it refuses under `row`/`drain: "none"`.
const identityGraph = defineGraph({
  id: "doltgres-smoke-identity",
  nodes: { Person: { type: Person } },
  edges: { knows: { type: knows, from: [Person], to: [Person] } },
  identity: { sameIdAcrossKinds: "fold" },
});

/** A graph of its own, so recorded writes leave the walk's graph untouched. */
const historyGraph = defineGraph({
  id: "doltgres-smoke-history",
  nodes: { Person: { type: Person } },
  edges: { knows: { type: knows, from: [Person], to: [Person] } },
});

/** A graph of its own, so the journaled write leaves the walk's graph untouched. */
const revisionGraph = defineGraph({
  id: "doltgres-smoke-revision",
  nodes: { Person: { type: Person } },
  edges: { knows: { type: knows, from: [Person], to: [Person] } },
});

type StepOutcome = "pass" | "fail" | "skip";
type StepResult = Readonly<{
  step: string;
  outcome: StepOutcome;
  detail: string;
}>;
const results: StepResult[] = [];

function firstLine(value: string): string {
  return value.split("\n")[0] ?? "";
}

/**
 * Drizzle replaces the message of any wrapped failure with the SQL text and keeps the
 * real driver error on `.cause`, so both are needed to say anything useful — and the
 * driver error is often the only one with content. A refused connection arrives as an
 * `AggregateError` with an empty message and one entry per address family, so those are
 * pulled out too: that is the failure a reader hits first when the container isn't
 * running.
 */
function describeError(error: unknown): string {
  const parts: string[] = [];
  if (error instanceof Error) {
    parts.push(firstLine(error.message));
    if (error instanceof AggregateError && Array.isArray(error.errors)) {
      for (const nested of error.errors) {
        if (nested instanceof Error) parts.push(firstLine(nested.message));
      }
    }
    if (error.cause instanceof Error)
      parts.push(firstLine(error.cause.message));
  } else {
    parts.push(String(error));
  }
  const detail = [...new Set(parts.filter((part) => part !== ""))].join(" | ");
  return (detail || "unknown error").slice(0, 300);
}

/**
 * The `code` a `ConfigurationError` carries in its details bag. Read structurally rather
 * than by importing the error class: the point of these steps is that the refusal is
 * identified by a stable code, which is what an external backend author would key on.
 */
function configurationErrorCode(error: unknown): string | undefined {
  if (!(error instanceof Error) || !("details" in error)) return undefined;
  const { details } = error as { details?: unknown };
  if (typeof details !== "object" || details === null) return undefined;
  const { code } = details as { code?: unknown };
  return typeof code === "string" ? code : undefined;
}

async function step(
  name: string,
  fn: () => Promise<string | undefined>,
): Promise<boolean> {
  try {
    const detail = (await fn()) ?? "ok";
    const outcome = detail.startsWith("ERROR:") ? "fail" : "pass";
    results.push({ step: name, outcome, detail });
    return outcome === "pass";
  } catch (error) {
    results.push({ step: name, outcome: "fail", detail: describeError(error) });
    return false;
  }
}

function skip(name: string, reason: string): void {
  results.push({ step: name, outcome: "skip", detail: reason });
}

/**
 * A `step` for a walk operation that TypeGraph emits correctly but that a currently
 * missing Doltgres feature rejects. `pinnedGap` maps the observed failure to a reason when
 * it is the known engine gap, in which case the step is reported as SKIP — a blocked step
 * is not a broken store — and returns `undefined` for any other failure, which stays a
 * FAIL.
 */
async function stepAllowingPinnedGap(
  name: string,
  fn: () => Promise<string>,
  pinnedGap: (detail: string) => string | undefined,
): Promise<void> {
  try {
    const detail = await fn();
    results.push({
      step: name,
      outcome: detail.startsWith("ERROR:") ? "fail" : "pass",
      detail,
    });
  } catch (error) {
    const detail = describeError(error);
    const gap = pinnedGap(detail);
    if (gap !== undefined) {
      results.push({ step: name, outcome: "skip", detail: gap });
      return;
    }
    results.push({ step: name, outcome: "fail", detail });
  }
}

const OUTCOME_LABEL: Readonly<Record<StepOutcome, string>> = {
  pass: "PASS",
  fail: "FAIL",
  skip: "SKIP",
};

function report(): void {
  console.log("\n=== Doltgres smoke results ===");
  for (const result of results) {
    console.log(
      `${OUTCOME_LABEL[result.outcome]}  ${result.step} — ${result.detail}`,
    );
  }
  const passed = results.filter((result) => result.outcome === "pass").length;
  const failed = results.filter((result) => result.outcome === "fail").length;
  const skipped = results.filter((result) => result.outcome === "skip").length;
  console.log(
    `\n${String(passed)} passed, ${String(failed)} failed, ${String(skipped)} skipped` +
      ` (of ${String(results.length)})`,
  );
  if (failed > 0) process.exitCode = 1;
}

// === Act 0: the deviation battery ===
//
// Every row below is a PIN on Doltgres behavior, not a wish: the step passes when the
// engine answers what this PR's body says it answers, and fails the moment that changes —
// in either direction. A gap that upstream closes turns the battery red, which is
// precisely when someone should come back and re-run the walk in Act 1.
//
// Each probe runs on its own client rather than the shared pool: one of them
// (doltgresql#3234) used to panic the server and tear the connection down, and a poisoned
// pool connection would then be handed to an unrelated step.

/**
 * What stops the revision-change journal's first write: its trigger function's
 * `EXECUTE format('... $1 ...') USING` has the `$1` substituted inside the literal.
 */
const BIND_SUBSTITUTION_ISSUE = "doltgresql#3771";
const FORMAT_BIND_SUBSTITUTION = 'at or near "{": syntax error';

/** What a probe is pinned to produce. */
type Expectation =
  | Readonly<{ kind: "supported" }>
  /** The engine must reject it, with an error containing `message`. */
  | Readonly<{ kind: "unsupported"; message: string; issue: string }>;

const SUPPORTED: Expectation = { kind: "supported" };

function unsupported(message: string, issue: string): Expectation {
  return { kind: "unsupported", message, issue };
}

/**
 * Runs `statements` (all but the last are setup and must succeed) on a fresh connection
 * and compares the last one's outcome to `expectation`.
 */
async function probe(
  name: string,
  expectation: Expectation,
  statements: readonly (
    string | Readonly<{ text: string; values: unknown[] }>
  )[],
  expectedRows?: readonly Readonly<Record<string, unknown>>[],
): Promise<void> {
  const client = new Client(DOLTGRES_CONNECTION);
  try {
    await client.connect();
    const setup = statements.slice(0, -1);
    const subject = statements.at(-1);
    if (subject === undefined) throw new Error("probe needs a statement");
    for (const statement of setup) {
      await (typeof statement === "string" ?
        client.query(statement)
      : client.query(statement.text, statement.values));
    }
    let failure: unknown;
    try {
      const response = await (typeof subject === "string" ?
        client.query(subject)
      : client.query(subject.text, subject.values));
      if (
        expectedRows !== undefined &&
        JSON.stringify(response.rows) !== JSON.stringify(expectedRows)
      ) {
        throw new Error(
          `unexpected probe rows: ${JSON.stringify(response.rows)}`,
        );
      }
    } catch (error) {
      failure = error;
    }
    if (expectation.kind === "supported") {
      results.push(
        failure === undefined ?
          { step: name, outcome: "pass", detail: "supported" }
        : {
            step: name,
            outcome: "fail",
            detail: `expected support, got: ${describeError(failure)}`,
          },
      );
      return;
    }
    if (failure === undefined) {
      results.push({
        step: name,
        outcome: "fail",
        detail: `NOW SUPPORTED — ${expectation.issue} looks fixed; re-run the walk`,
      });
      return;
    }
    const detail = describeError(failure);
    results.push(
      detail.includes(expectation.message) ?
        {
          step: name,
          outcome: "pass",
          detail: `gap as pinned (${expectation.issue})`,
        }
      : {
          step: name,
          outcome: "fail",
          detail: `unsupported for a DIFFERENT reason than ${expectation.issue}: ${detail}`,
        },
    );
  } catch (error) {
    results.push({ step: name, outcome: "fail", detail: describeError(error) });
  } finally {
    // A panicked connection is already gone, so closing it throws — and that failure is
    // not the probe's result.
    try {
      await client.end();
    } catch {
      // Intentionally ignored: see above.
    }
  }
}

const PROBE_SETUP: readonly string[] = [
  `DROP TABLE IF EXISTS "probe_rows"`,
  `CREATE TABLE "probe_rows" (
     "id" TEXT PRIMARY KEY,
     "version" INT NOT NULL,
     "embedding" vector(3),
     "updated_at" TIMESTAMPTZ NOT NULL DEFAULT now()
   )`,
  `INSERT INTO "probe_rows" ("id", "version", "embedding") VALUES ('a', 1, '[1,2,3]')`,
];

/** True once `probeRowLocking` saw row-locking clauses accepted but not enforced. */
let rowLocksInert = false;

/**
 * A PIN on the row-locking clauses (`FOR UPDATE` / `FOR SHARE`), which the server can
 * answer two ways, both expected:
 *
 *   - default config: refused with "locking clauses are not yet supported" (#2600);
 *   - `behavior.permit_unsupported_locking_statements: true` (doltgresql#3405): ACCEPTED AND IGNORED. The second locker returns immediately, so there is
 *     still no exclusion. A declaration that leans on the clause is not fenced by it.
 *
 * It turns red only if the clause is accepted AND the second locker blocks, which is
 * #2600's row-lock half actually landing.
 */
async function probeRowLocking(): Promise<void> {
  const name = "write fence: row-locking clauses still missing";
  const first = new Client(DOLTGRES_CONNECTION);
  const second = new Client(DOLTGRES_CONNECTION);
  const lock = `SELECT "id" FROM "probe_rows" WHERE "id" = 'a' FOR UPDATE`;
  try {
    await first.connect();
    await second.connect();
    for (const statement of PROBE_SETUP) await first.query(statement);
    await first.query(`BEGIN`);
    try {
      await first.query(lock);
    } catch (error) {
      const detail = describeError(error);
      results.push(
        detail.includes("locking clauses are not yet supported") ?
          {
            step: name,
            outcome: "pass",
            detail: "unsupported as pinned (doltgresql#2600): refused",
          }
        : {
            step: name,
            outcome: "fail",
            detail: `refused for a DIFFERENT reason than doltgresql#2600: ${detail}`,
          },
      );
      return;
    }
    await second.query(`BEGIN`);
    const secondCompleted = await Promise.race([
      second.query(lock).then(() => true),
      new Promise<boolean>((resolve) =>
        setTimeout(() => {
          resolve(false);
        }, 1500),
      ),
    ]);
    await Promise.allSettled([
      first.query(`ROLLBACK`),
      second.query(`ROLLBACK`),
    ]);
    if (!secondCompleted) {
      results.push({
        step: name,
        outcome: "fail",
        detail:
          "NOW SUPPORTED — doltgresql#2600 row locks exclude; re-run the declaration matrix",
      });
      return;
    }
    rowLocksInert = true;
    results.push({
      step: name,
      outcome: "pass",
      detail:
        "accepted but INERT as pinned (permit_unsupported_locking_statements, doltgresql#3405): " +
        "a second FOR UPDATE on the same row did not block — no exclusion, no freshness",
    });
  } catch (error) {
    results.push({ step: name, outcome: "fail", detail: describeError(error) });
  } finally {
    for (const client of [first, second]) {
      try {
        await client.end();
      } catch {
        // Intentionally ignored: a failed connection is already closed.
      }
    }
  }
}

/**
 * Both acquisitions proceed, and COMMIT decides: the second committer fails with 40001, its
 * unrelated payload rolls back, and a fresh attempt acquires generation 2
 * (doltgresql#3887). This is what makes `row` / `conflict: "commit-time"` a true
 * declaration.
 */
async function probeFenceRowRace(seeded: boolean): Promise<void> {
  const name = `write fence: ${seeded ? "existing" : "new"} fence row (commit outcomes + rollback)`;
  const first = new Client(DOLTGRES_CONNECTION);
  const second = new Client(DOLTGRES_CONNECTION);
  const upsert = `INSERT INTO "probe_race" ("key", "generation") VALUES ('k', 1)
    ON CONFLICT ("key") DO UPDATE SET "generation" = "probe_race"."generation" + 1
    RETURNING "generation"`;
  try {
    await first.connect();
    await second.connect();
    await first.query(`DROP TABLE IF EXISTS "probe_race"`);
    await first.query(`DROP TABLE IF EXISTS "probe_race_payload"`);
    await first.query(
      `CREATE TABLE "probe_race" ("key" TEXT PRIMARY KEY, "generation" BIGINT NOT NULL)`,
    );
    await first.query(
      `CREATE TABLE "probe_race_payload" ("writer" TEXT PRIMARY KEY)`,
    );
    if (seeded) await first.query(`INSERT INTO "probe_race" VALUES ('k', 0)`);
    await first.query(`BEGIN`);
    const firstResult = await first.query<{ generation: string }>(upsert);
    await first.query(`INSERT INTO "probe_race_payload" VALUES ('first')`);
    await second.query(`BEGIN`);
    const acquisition = second.query<{ generation: string }>(upsert);
    const secondResult = await Promise.race([
      acquisition,
      new Promise<undefined>((resolve) =>
        setTimeout(() => {
          resolve(undefined);
        }, 1500),
      ),
    ]);
    // Deliberately commit in a fixed order: the second transaction must be the loser.
    await first.query(`COMMIT`);
    if (secondResult === undefined) {
      await acquisition;
      throw new Error(
        "NOW AN EXCLUSION: the second acquisition blocked; remeasure the wait declaration",
      );
    }
    await second.query(`INSERT INTO "probe_race_payload" VALUES ('second')`);
    let commitFailure: unknown;
    try {
      await second.query(`COMMIT`);
    } catch (error) {
      commitFailure = error;
      await second.query(`ROLLBACK`);
    }
    const final = await first.query<{ generation: string }>(
      `SELECT "generation" FROM "probe_race" WHERE "key" = 'k'`,
    );
    const payload = await first.query<{ writer: string }>(
      `SELECT "writer" FROM "probe_race_payload" ORDER BY "writer"`,
    );
    if (
      firstResult.rows[0]?.generation !== "1" ||
      secondResult.rows[0]?.generation !== "1" ||
      final.rows[0]?.generation !== "1"
    ) {
      throw new Error(
        `unexpected fence generations: ${JSON.stringify({ first: firstResult.rows, second: secondResult.rows, final: final.rows })}`,
      );
    }
    if (sqlState(commitFailure) !== "40001") {
      throw new Error(
        `expected second COMMIT to fail with 40001, got ${commitFailure === undefined ? "success" : describeError(commitFailure)}`,
      );
    }
    if (
      JSON.stringify(payload.rows) !== JSON.stringify([{ writer: "first" }])
    ) {
      throw new Error(
        `loser's payload survived rollback: ${JSON.stringify(payload.rows)}`,
      );
    }
    await second.query(`BEGIN`);
    const retry = await second.query<{ generation: string }>(upsert);
    await second.query(`INSERT INTO "probe_race_payload" VALUES ('second')`);
    await second.query(`COMMIT`);
    const afterRetry = await first.query<{ generation: string }>(
      `SELECT "generation" FROM "probe_race" WHERE "key" = 'k'`,
    );
    const payloadAfterRetry = await first.query<{ writer: string }>(
      `SELECT "writer" FROM "probe_race_payload" ORDER BY "writer"`,
    );
    if (
      retry.rows[0]?.generation !== "2" ||
      afterRetry.rows[0]?.generation !== "2" ||
      JSON.stringify(payloadAfterRetry.rows) !==
        JSON.stringify([{ writer: "first" }, { writer: "second" }])
    ) {
      throw new Error(
        "retry did not observe the winner and commit exactly one payload",
      );
    }
    results.push({
      step: name,
      outcome: "pass",
      detail:
        "both acquired generation 1; first COMMIT succeeded, second failed 40001; loser payload rolled back; fresh retry committed generation 2 (doltgresql#3887)",
    });
  } catch (error) {
    results.push({ step: name, outcome: "fail", detail: describeError(error) });
  } finally {
    for (const client of [first, second]) {
      try {
        await client.query(`ROLLBACK`);
        await client.end();
      } catch {
        // A failed connection is already closed.
      }
    }
  }
}

function sqlState(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  if ("code" in error && typeof error.code === "string") return error.code;
  return error instanceof Error ? sqlState(error.cause) : undefined;
}

async function runDeviationBattery(): Promise<void> {
  // pgvector — emulated in Go since 1.3.0 (doltgresql#3126). `CREATE EXTENSION vector`
  // succeeds and reports 0.8.6, which is what `createIterativeScanProbe` keys the
  // iterative-scan decision on.
  await probe("pgvector: extension installs", SUPPORTED, [
    `CREATE EXTENSION IF NOT EXISTS vector`,
  ]);
  await probe(
    "pgvector: reports a version TypeGraph reads as >= 0.8",
    SUPPORTED,
    [
      `CREATE EXTENSION IF NOT EXISTS vector`,
      `SELECT extversion FROM pg_extension WHERE extname = 'vector'`,
    ],
  );
  await probe(
    "pgvector: vector column, distance operators, ORDER BY search",
    SUPPORTED,
    [
      ...PROBE_SETUP,
      `SELECT "id" FROM "probe_rows"
       WHERE "embedding" IS NOT NULL
       ORDER BY ("embedding" <=> '[1,2,3]'::vector)
       LIMIT 5 OFFSET 0`,
    ],
  );
  // The write path works too: `EXCLUDED` (doltgresql#1258) is published.
  await probe("pgvector: embedding upsert (EXCLUDED)", SUPPORTED, [
    ...PROBE_SETUP,
    `INSERT INTO "probe_rows" ("id", "version", "embedding") VALUES ('a', 1, '[4,5,6]')
     ON CONFLICT ("id") DO UPDATE SET "embedding" = EXCLUDED."embedding"`,
  ]);
  // The per-search `efSearch` override is applied with `SET LOCAL` inside the search's own
  // transaction.
  await probe("pgvector: per-search efSearch (SET LOCAL)", SUPPORTED, [
    `BEGIN`,
    `SET LOCAL hnsw.ef_search = 40`,
  ]);
  // `materializeIndexes()` builds the ANN index CONCURRENTLY. The index is a
  // real one: EXPLAIN of `ORDER BY embedding <=> $1 LIMIT k` reads it in vector order.
  await probe(
    "pgvector: ANN index build (CREATE INDEX CONCURRENTLY)",
    SUPPORTED,
    [
      ...PROBE_SETUP,
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS "probe_ann"
         ON "probe_rows" USING hnsw ("embedding" vector_cosine_ops)`,
    ],
  );
  // With CIC in place, TypeGraph's ANN build still stops one statement earlier: it resets
  // the vector table's `parallel_workers` storage parameter before every build.
  await probe(
    "pgvector: ANN build's parallel_workers reset (ALTER TABLE ... RESET)",
    unsupported(
      "ALTER TABLE with unsupported command type *tree.AlterTableSetStorage",
      "doltgresql#3772",
    ),
    [...PROBE_SETUP, `ALTER TABLE "probe_rows" RESET (parallel_workers)`],
  );
  // A node create with an embedding writes the node and its vector row in one statement,
  // the second INSERT reading the first through a data-modifying CTE.
  await probe(
    "pgvector: fused node + embedding write (data-modifying CTE)",
    unsupported(
      "unsupported CTE statement type: *tree.Insert",
      "doltgresql#3099",
    ),
    [
      ...PROBE_SETUP,
      `WITH "inserted" AS (
         INSERT INTO "probe_rows" ("id", "version") VALUES ('c', 1) RETURNING *
       )
       SELECT "id" FROM "inserted"`,
    ],
  );

  // The write fence. `hashtext` (doltgresql#3188) and the one-argument
  // `pg_advisory_xact_lock(bigint)` (doltgresql#3256) are published in 1.3.1; the
  // two-argument form every namespaced TypeGraph lock takes, and every row-locking clause,
  // are not.
  await probe("write fence: hashtext implemented", SUPPORTED, [
    `SELECT hashtext('typegraph')`,
  ]);
  await probe(
    "write fence: advisory xact lock, one-argument bigint",
    SUPPORTED,
    [`SELECT pg_advisory_xact_lock(hashtext('typegraph'))`],
  );
  await probe(
    "write fence: advisory xact lock, two-argument int4",
    unsupported(
      "pg_advisory_xact_lock(integer, integer) does not exist",
      "doltgresql#2600",
    ),
    [
      `SELECT pg_advisory_xact_lock(hashtext('typegraph:identity'), hashtext('g1'))`,
    ],
  );
  await probeRowLocking();
  await probe(
    "write fence: LOCK TABLE still missing",
    unsupported("LOCK TABLE is not yet supported", "doltgresql#2600"),
    [...PROBE_SETUP, `BEGIN`, `LOCK TABLE "probe_rows" IN SHARE MODE`],
  );
  await probe("revision journal: to_regprocedure", SUPPORTED, [
    `SELECT to_regprocedure('pg_catalog.now()')`,
  ]);
  // The journal's trigger function reads its table names from TG_ARGV and splices them
  // with format('%I').
  await probe(
    "revision journal: TG_ARGV in a trigger function",
    SUPPORTED,
    [
      `DROP TABLE IF EXISTS "probe_trigger"`,
      `DROP FUNCTION IF EXISTS probe_trigger_argv()`,
      `CREATE TABLE "probe_trigger" ("id" text PRIMARY KEY, "seen" text)`,
      `CREATE FUNCTION probe_trigger_argv() RETURNS trigger LANGUAGE plpgsql AS $probe$
       BEGIN NEW."seen" := TG_ARGV[0]; RETURN NEW; END $probe$`,
      `CREATE TRIGGER "probe_trigger_argv" BEFORE INSERT ON "probe_trigger"
       FOR EACH ROW EXECUTE FUNCTION probe_trigger_argv('journal')`,
      `INSERT INTO "probe_trigger" ("id") VALUES ('a') RETURNING "seen"`,
    ],
    [{ seen: "journal" }],
  );
  // Check both arity and identifier quoting: merely accepting a call would miss the
  // old MySQL formatter silently returning zero for a PostgreSQL format string.
  await probe(
    "revision journal: PostgreSQL format()",
    SUPPORTED,
    [
      `SELECT format('hello') AS greeting, format('%I', 'journal table') AS identifier`,
    ],
    [{ greeting: "hello", identifier: '"journal table"' }],
  );
  // Scalar FOR .. IN query targets (#3420, #3409).
  await probe(
    "PL/pgSQL: scalar FOR query target",
    SUPPORTED,
    [
      `CREATE OR REPLACE FUNCTION probe_scalar_loop() RETURNS int LANGUAGE plpgsql AS $probe$
       DECLARE value int; total int := 0;
       BEGIN
         FOR value IN SELECT 7 LOOP total := total + value; END LOOP;
         RETURN total;
       END $probe$`,
      `SELECT probe_scalar_loop() AS total`,
    ],
    [{ total: 7 }],
  );
  await probeFenceRowRace(false);
  await probeFenceRowRace(true);

  // The two bootstrap writes this spike filed, now fixed and released in 1.3.1.
  await probe("bootstrap: ON CONFLICT ... DO UPDATE ... WHERE", SUPPORTED, [
    ...PROBE_SETUP,
    `INSERT INTO "probe_rows" ("id", "version") VALUES ('a', 2)
       ON CONFLICT ("id") DO UPDATE SET "version" = 2
       WHERE "probe_rows"."version" <= 2`,
  ]);
  await probe(
    "managed writes: INSERT ... SELECT with uncast bind params",
    SUPPORTED,
    [
      ...PROBE_SETUP,
      {
        text: `INSERT INTO "probe_rows" ("id", "version") SELECT $1, $2`,
        values: ["b", 1],
      },
    ],
  );

  // `materializeSystemIndexes()` adds its columns this way.
  await probe(
    "system indexes: ALTER TABLE ... ADD COLUMN IF NOT EXISTS",
    SUPPORTED,
    [
      ...PROBE_SETUP,
      `ALTER TABLE "probe_rows" ADD COLUMN IF NOT EXISTS "extra" TEXT`,
    ],
  );

  // fulltext: both halves missing (doltgresql#3335).
  await probe(
    "fulltext: to_tsvector missing",
    unsupported("function: 'to_tsvector' not found", "doltgresql#3335"),
    [`SELECT to_tsvector('english', 'hello world')`],
  );
  await probe(
    "fulltext: @@ missing",
    unsupported("@@ is not yet supported", "doltgresql#3335"),
    [
      `SELECT to_tsvector('english', 'hello world') @@ to_tsquery('english', 'hello')`,
    ],
  );

  // TypeGraph's match-identity constraint, reduced to its two columns: the saved
  // expression has to keep its grouping (doltgresql#3324).
  await probe("managed writes: match-identity CHECK", SUPPORTED, [
    `DROP TABLE IF EXISTS "probe_check"`,
    `CREATE TABLE "probe_check" (
       "a" TEXT,
       "b" TEXT,
       CONSTRAINT "probe_check_pair" CHECK (("a" IS NULL) = ("b" IS NULL))
     )`,
    `INSERT INTO "probe_check" ("a", "b") VALUES (NULL, NULL)`,
  ]);
  await probeCheckBesideExpressionIndex();
  // Before 1.5.1 the planner replaced this sort with a scan of the partial index, so only
  // the three rows inside the index predicate came back (doltgresql#3813).
  await probe(
    "queries: a sort beside a partial index returns every row",
    SUPPORTED,
    [
      `DROP TABLE IF EXISTS "probe_partial_sort"`,
      `CREATE TABLE "probe_partial_sort" ("id" INT PRIMARY KEY, "a" INT NOT NULL, "b" INT)`,
      `INSERT INTO "probe_partial_sort" ("id", "a", "b")
       SELECT k, 100 - k, CASE WHEN k <= 3 THEN NULL ELSE k END
       FROM generate_series(1, 10) AS k`,
      `CREATE INDEX "probe_partial_sort_a" ON "probe_partial_sort" ("a") WHERE "b" IS NULL`,
      `SELECT count(1)::int AS "rows"
       FROM (SELECT "id" FROM "probe_partial_sort" ORDER BY "a") AS sorted`,
    ],
    [{ rows: 10 }],
  );
  // Before 1.5.2 this stored `EXCLUDED.u` in `s`, without an error (doltgresql#3789).
  // A declared index over `props` is such an index.
  await probe(
    "upserts: ON CONFLICT DO UPDATE beside an expression index",
    SUPPORTED,
    [
      `DROP TABLE IF EXISTS "probe_upsert_expr"`,
      `CREATE TABLE "probe_upsert_expr" ("id" INT PRIMARY KEY, "s" TEXT, "u" TEXT)`,
      `CREATE INDEX "probe_upsert_expr_u" ON "probe_upsert_expr" ((length("u")))`,
      `INSERT INTO "probe_upsert_expr" VALUES (1, 'a', 'x')`,
      `INSERT INTO "probe_upsert_expr" VALUES (1, 'named', 'neighbor')
       ON CONFLICT ("id") DO UPDATE SET "s" = EXCLUDED."s"
       RETURNING "s", "u"`,
    ],
    [{ s: "named", u: "x" }],
  );
  // The atomic node mutation statement behind `bulkUpsertById` aliases its target so the
  // conflict arm can read the stored row.
  await probe("bulk node upsert: INSERT INTO ... AS alias", SUPPORTED, [
    `DROP TABLE IF EXISTS "probe_aliased_insert"`,
    `CREATE TABLE "probe_aliased_insert" ("id" INT PRIMARY KEY, "version" INT NOT NULL)`,
    `INSERT INTO "probe_aliased_insert" AS "stored" ("id", "version") VALUES (1, 1)
       ON CONFLICT ("id") DO UPDATE SET "version" = "stored"."version" + 1`,
  ]);
  // Every compiled LIKE and ILIKE declares its escape character, so `contains`,
  // `startsWith`, `endsWith`, `like` and `ilike` all fail. The character is the one
  // PostgreSQL assumes when none is declared, and the next probe shows that Doltgres
  // assumes it too: without the clause the same patterns match correctly.
  await probe(
    "queries: LIKE ... ESCAPE (like)",
    unsupported("function: 'like_escape' not found", "doltgresql#3099"),
    [String.raw`SELECT 'Alice' LIKE 'A%' ESCAPE '\' AS matched`],
  );
  await probe(
    "queries: ILIKE ... ESCAPE (contains, startsWith, endsWith, ilike)",
    unsupported("function: 'ilike_escape' not found", "doltgresql#3099"),
    [String.raw`SELECT 'Alice' ILIKE 'a%' ESCAPE '\' AS matched`],
  );
  await probe(
    "queries: LIKE and ILIKE escape with a backslash by default",
    SUPPORTED,
    [
      String.raw`SELECT 'a%b' LIKE 'a\%b' AS a, 'axb' LIKE 'a\%b' AS b,
        'a_b' ILIKE 'A\_b' AS c, 'axb' ILIKE 'A\_b' AS d`,
    ],
    [{ a: true, b: false, c: true, d: false }],
  );
  // `materializeIndexes()` refreshes statistics this way after it creates an index.
  await probe("statistics: ANALYZE (SKIP_LOCKED)", SUPPORTED, [
    ...PROBE_SETUP,
    `ANALYZE (SKIP_LOCKED) "probe_rows"`,
  ]);
  await probeQueryDefects();
  await probeMissingStatementForms();
}

const UNFILED = "no upstream issue";

/** Statements the engine accepts and answers wrongly, or breaks on because of an index. */
async function probeQueryDefects(): Promise<void> {
  // Silent: one stored row comes back twice when the planner reads `v IS NULL OR v <= k`
  // through this composite index. Every current or valid-time read carries that shape on
  // `valid_from`, and the edge endpoint indexes have it as a key column, so `degree()`
  // over-counts. Present since at least 1.5.2.
  await probe(
    "queries: IS NULL OR <= through a composite index returns a row twice",
    unsupported('unexpected probe rows: [{"id":1},{"id":1}]', UNFILED),
    [
      `DROP TABLE IF EXISTS "probe_null_range"`,
      `CREATE TABLE "probe_null_range" ("id" INT PRIMARY KEY, "g" INT, "a" INT, "b" INT, "v" INT)`,
      `CREATE INDEX "probe_null_range_i" ON "probe_null_range" ("g", "a", "b", "v")`,
      `INSERT INTO "probe_null_range" VALUES (1, 1, 1, 1, 1)`,
      `SELECT "id" FROM "probe_null_range" WHERE "g" = 1 AND ("v" IS NULL OR "v" <= 5)`,
    ],
    [{ id: 1 }],
  );
  // A declared property index is an expression index, and `bulkFindByIndex` orders by an
  // alias beside it.
  await probe(
    "queries: ORDER BY an output alias beside an expression index",
    unsupported('column "!hidden!probe_alias_sort_i!0!0"', UNFILED),
    [
      `DROP TABLE IF EXISTS "probe_alias_sort"`,
      `CREATE TABLE "probe_alias_sort" ("id" INT PRIMARY KEY, "n" INT)`,
      `CREATE INDEX "probe_alias_sort_i" ON "probe_alias_sort" ((CASE WHEN "n" > 0 THEN "n" END))`,
      `SELECT "id", "n" AS "p" FROM "probe_alias_sort" ORDER BY "p"`,
    ],
  );
}

/** Functions and statement forms that TypeGraph's PostgreSQL paths send. */
async function probeMissingStatementForms(): Promise<void> {
  await probe(
    "writes: UPDATE ... RETURNING inside WITH",
    unsupported(
      "unsupported CTE statement type: *tree.Update",
      "doltgresql#3099",
    ),
    [
      ...PROBE_SETUP,
      `WITH "updated" AS (UPDATE "probe_rows" SET "version" = 2 RETURNING *)
       SELECT "id" FROM "updated"`,
    ],
  );
  await probe("writes: INSERT, UPDATE and DELETE after WITH", SUPPORTED, [
    ...PROBE_SETUP,
    `WITH "given" AS (SELECT 'b' AS "id", 5 AS "version")
     INSERT INTO "probe_rows" ("id", "version") SELECT "id", "version" FROM "given"`,
    `WITH "given" AS (SELECT 'b' AS "id", 6 AS "version")
     UPDATE "probe_rows" SET "version" = "given"."version" FROM "given"
     WHERE "probe_rows"."id" = "given"."id"`,
    `WITH "given" AS (SELECT 'b' AS "id")
     DELETE FROM "probe_rows" WHERE "id" IN (SELECT "id" FROM "given")`,
  ]);
  await probe(
    "bulk writes: json_populate_recordset",
    unsupported("table function: 'json_populate_recordset' not found", UNFILED),
    [
      ...PROBE_SETUP,
      `SELECT "id" FROM json_populate_recordset(
         (SELECT stored FROM "probe_rows" AS stored WHERE FALSE), '[{"id":"b"}]'::json)`,
    ],
  );
  await probe(
    "erase() and packed lists: jsonb_array_elements_text",
    unsupported(
      "table function: 'jsonb_array_elements_text' not found",
      UNFILED,
    ),
    [`SELECT value FROM jsonb_array_elements_text('["a"]'::jsonb) AS t(value)`],
  );
  await probe(
    "erase(): jsonb_path_query",
    unsupported("function: 'jsonb_path_query' not found", UNFILED),
    [`SELECT jsonb_path_query('{"a":["b"]}'::jsonb, '$.**')`],
  );
  await probe(
    "history: isfinite (the atomic-clock commit)",
    unsupported("function: 'isfinite' not found", UNFILED),
    [`SELECT isfinite(now())`],
  );
  await probe(
    "queries: jsonb @> (array contains, containsAny, containsAll)",
    unsupported("JSON contains is not yet supported", UNFILED),
    [`SELECT '["a"]'::jsonb @> '["a"]'::jsonb`],
  );
  await probe(
    "queries: make_interval (date predicates)",
    unsupported("named argument notation is not yet supported", UNFILED),
    [`SELECT make_interval(hours => 1)`],
  );
  // `SELECT $1 * 1.5` works: only beside the subquery is the parameter taken for text.
  await probe(
    "algorithms: untyped parameter beside a scalar subquery (pageRank)",
    unsupported("operator does not exist: text * double precision", UNFILED),
    [
      `DROP TABLE IF EXISTS "probe_untyped"`,
      `CREATE TABLE "probe_untyped" ("a" DOUBLE PRECISION)`,
      `INSERT INTO "probe_untyped" VALUES (1)`,
      {
        text: `SELECT $1 * (SELECT COALESCE(SUM("a"), 0.0) FROM "probe_untyped")`,
        values: [0.8],
      },
    ],
  );
}

/**
 * A support check whose regression is a SUCCESS: with an expression index on the table,
 * 1.4.0 never evaluated its CHECK constraints (doltgresql#3680, fixed in 1.5.0), so a
 * violating row was accepted. TypeGraph's edge table carries the match-identity CHECK,
 * and declared indexes are expression indexes over `props`.
 */
async function probeCheckBesideExpressionIndex(): Promise<void> {
  const name = "managed writes: CHECK enforced beside an expression index";
  const client = new Client(DOLTGRES_CONNECTION);
  try {
    await client.connect();
    await client.query(`DROP TABLE IF EXISTS "probe_check_expr"`);
    await client.query(
      `CREATE TABLE "probe_check_expr" (
         "id" TEXT PRIMARY KEY,
         "a" TEXT,
         "b" TEXT,
         "props" JSONB,
         CONSTRAINT "probe_check_expr_pair" CHECK (("a" IS NULL) = ("b" IS NULL))
       )`,
    );
    await client.query(
      `CREATE INDEX "probe_check_expr_props" ON "probe_check_expr" (("props" ->> 'k'))`,
    );
    try {
      await client.query(
        `INSERT INTO "probe_check_expr" VALUES ('violating', 'x', NULL, '{}')`,
      );
    } catch (error) {
      const detail = describeError(error);
      results.push(
        detail.includes("Check constraint") ?
          {
            step: name,
            outcome: "pass",
            detail: "violating row refused",
          }
        : {
            step: name,
            outcome: "fail",
            detail: `refused for a DIFFERENT reason than doltgresql#3680: ${detail}`,
          },
      );
      return;
    }
    results.push({
      step: name,
      outcome: "fail",
      detail:
        "violating row ACCEPTED: CHECK skipped beside an expression index (doltgresql#3680 regressed)",
    });
  } catch (error) {
    results.push({ step: name, outcome: "fail", detail: describeError(error) });
  } finally {
    try {
      await client.end();
    } catch {
      // Intentionally ignored: a failed connection is already closed.
    }
  }
}

/**
 * Act 1a — the declaration matrix.
 *
 * Each `capabilities.writeFence` posture gets its own backend and a mini-walk, so the
 * report says how far EACH gets rather than how far the one this file happened to pick
 * gets. Construction and a single-writer walk are distinct from the conflict semantics
 * measured by the concurrent probes; the report names the unsound declarations.
 */
async function runDeclarationMatrix(pool: Pool): Promise<void> {
  for (const [index, posture] of POSTURES.entries()) {
    const name = `declaration: ${posture.label}`;
    const postureGraph = defineGraph({
      id: `doltgres-matrix-${String(index)}`,
      nodes: { Person: { type: Person } },
      edges: { knows: { type: knows, from: [Person], to: [Person] } },
    });
    let backend: ReturnType<typeof createPostgresBackend>;
    try {
      backend = createPostgresBackend(drizzle(pool), {
        vector: false,
        fulltext: false,
        capabilities: posture.capabilities,
      });
    } catch (error) {
      const code = configurationErrorCode(error);
      if (code === "ENGINE_PROFILE_REQUIRES_WRITE_FENCE_DECLARATION") {
        results.push({
          step: name,
          outcome: "pass",
          detail: `refused at construction with ${code}`,
        });
        continue;
      }
      results.push({
        step: name,
        outcome: "fail",
        detail: describeError(error),
      });
      continue;
    }
    try {
      const [store, validation] = await createAdapterStoreWithSchema(
        postureGraph,
        backend,
        {},
      );
      const source = await store.nodes.Person.create({
        name: "Alice",
        email: "alice@example.com",
      });
      const target = await store.nodes.Person.create({
        name: "Bob",
        email: "bob@example.com",
      });
      await store.edges.knows.create(source, target, { since: "2024" });
      await store.transaction(async (tx) => {
        await tx.nodes.Person.create({
          name: "Carol",
          email: "carol@example.com",
        });
      });
      const rows = await store
        .query()
        .from("Person", "p")
        .select((ctx) => ({ name: ctx.p.name }))
        .execute();
      results.push({
        step: name,
        outcome: "pass",
        detail:
          `constructs and walks (schema ${validation.status}; ${String(rows.length)} rows)` +
          observedFenceDetail(posture),
      });
    } catch (error) {
      const detail = describeError(error);
      // A missing row lock or two-argument advisory lock (doltgresql#2600) is a pin.
      const expected =
        detail.includes("locking clauses are not yet supported") ||
        detail.includes("pg_advisory_xact_lock(integer, integer)");
      results.push({
        step: name,
        outcome: expected ? "pass" : "fail",
        detail: expected ? `blocked as pinned: ${detail}` : detail,
      });
    }
  }
}

// === Act 1b: the typed store walk ===
//
// The walk's 22 steps and the three posture gates, in report order. Listed so a blocked
// walk still SHOWS what is not being measured — a run that silently shrinks to the steps
// that happen to execute would read as a passing spike.
const WALK_STEPS: readonly string[] = [
  "create nodes",
  "create edge",
  "findById",
  "query whereNode predicate (JSON extract)",
  "query orderBy + limit",
  "update node",
  "update node (inside a transaction)",
  "transaction (multi-write commit)",
  "1-hop traversal query",
  "edge findFrom",
  "subgraph extraction (WITH RECURSIVE)",
  "soft delete + visibility",
  "delete protection (connected edges refuse delete)",
  "string predicate (contains)",
  "edge update + delete (inside a transaction)",
  "edge getOrCreateByEndpoints (create)",
  "bulkCreate nodes",
  "history: create + update, then read the earlier revision",
  "history: bulkCreate",
  "history: bulkUpsertById over an existing node",
  "history: erase()",
  "system indexes: materialized (ADD COLUMN IF NOT EXISTS)",
  "typed row/commit-time: concurrent increments + retry",
  "typed row/commit-time: edge create racing an endpoint delete",
  "dolt: commit baseline on main",
  `dolt: create branch '${DEMO_BRANCH}'`,
  "dolt: TypeGraph store on branch-pinned connection",
  "dolt: typed write on branch (Eve + edge)",
  "dolt: branch isolation (main does not see Eve)",
  "dolt: commit branch work",
  `dolt: diff main..${DEMO_BRANCH}`,
  `dolt: merge ${DEMO_BRANCH} into main`,
  "dolt: main sees merged data via TypeGraph",
];

/**
 * Why a `revisionTracking: true` store cannot journal a write, by the error that surfaces.
 * Ordered as an engine meets them: each one masks the next.
 */
const REVISION_JOURNAL_GAPS: readonly Readonly<{
  message: string;
  reason: string;
}>[] = [
  {
    message: FORMAT_BIND_SUBSTITUTION,
    reason:
      `blocked at the first write (${BIND_SUBSTITUTION_ISSUE}): evaluating ` +
      "format('SELECT ... $1 ... %I', TG_ARGV[1]) raises a syntax error at '{', because " +
      "PL/pgSQL substitutes the function's own $1 inside the string literal. The trigger-variable " +
      "and format fixes are present, but the journal's dynamic SQL still cannot run.",
  },
];

/**
 * Removes the revision-change journal's triggers and function. They are installed on the
 * shared node, edge and identity tables, so a journal whose function cannot run would
 * otherwise fail every write the rest of this battery makes.
 */
async function dropRevisionJournalTriggers(): Promise<void> {
  const client = new Client(DOLTGRES_CONNECTION);
  await client.connect();
  try {
    const installed = await client.query<{ tgname: string; relname: string }>(
      `SELECT t.tgname, c.relname FROM pg_trigger t
       JOIN pg_class c ON c.oid = t.tgrelid
       WHERE t.tgname LIKE 'tg_rc_%'`,
    );
    for (const { tgname, relname } of installed.rows) {
      await client.query(
        `DROP TRIGGER IF EXISTS ${quoteIdentifier(tgname)} ON ${quoteIdentifier(relname)}`,
      );
    }
    await client.query(
      `DROP FUNCTION IF EXISTS "typegraph_record_revision_change"()`,
    );
  } finally {
    await client.end();
  }
}

function quoteIdentifier(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`;
}

/**
 * Act 2 — the posture gates.
 *
 * These are about TypeGraph's capability model rather than Doltgres's SQL, and they are
 * the reason the walk above is legible: they show which declarations the model ACCEPTS and
 * which it refuses, and that the refusals are typed and happen before any write.
 */
async function runPostureGates(
  backend: ReturnType<typeof createPostgresBackend>,
): Promise<void> {
  await step("history constructs under row (keyed fence only)", async () => {
    const [, validation] = await createAdapterStoreWithSchema(graph, backend, {
      history: true,
    });
    return `schema ${validation.status}`;
  });

  // Construction alone is not the measurement: with `to_regprocedure` present the journal
  // installs, and it is the first journaled write that shows whether its trigger function
  // can run. The triggers sit on the shared node/edge tables, so they are dropped again
  // whatever happened — otherwise every later write in the walk would fail with them.
  await stepAllowingPinnedGap(
    "revisionTracking constructs and journals a write under row",
    async () => {
      try {
        const [revisionStore, validation] = await createAdapterStoreWithSchema(
          revisionGraph,
          backend,
          { revisionTracking: true },
        );
        const person = await revisionStore.nodes.Person.create({
          name: "Revision",
          email: "revision@example.com",
        });
        const client = new Client(DOLTGRES_CONNECTION);
        await client.connect();
        try {
          const journal = await client.query<{
            entity: string;
            kind: string;
            id: string;
          }>(
            `SELECT entity, kind, id FROM typegraph_revision_changes
             WHERE graph_id = $1 AND id = $2`,
            ["doltgres-smoke-revision", person.id],
          );
          if (
            journal.rows.length !== 1 ||
            journal.rows[0]?.entity !== "node" ||
            journal.rows[0].kind !== "Person"
          ) {
            throw new Error(
              `unexpected revision journal rows: ${JSON.stringify(journal.rows)}`,
            );
          }
        } finally {
          await client.end();
        }
        return `schema ${validation.status}, journaled write verified`;
      } finally {
        await dropRevisionJournalTriggers();
      }
    },
    (detail) =>
      REVISION_JOURNAL_GAPS.find((gap) => detail.includes(gap.message))?.reason,
  );

  await step("identity graph refused (table-lock drain)", async () => {
    try {
      await createAdapterStoreWithSchema(identityGraph, backend, {});
    } catch (error) {
      const code = configurationErrorCode(error);
      const detail = describeError(error);
      if (code === "WRITE_FENCE_UNAVAILABLE" && detail.includes("table lock")) {
        // Identity enablement is a table-lock drain site, and `LOCK TABLE` is the missing
        // half of doltgresql#2600. `drain: "table-lock"` would only reach the syntax error.
        return `${code}: identity enablement needs a table lock (doltgresql#2600)`;
      }
      throw error;
    }
    throw new Error("identity should have been refused under drain: none");
  });
}

/** Exercise the declared optimistic tier through actual concurrent typed writes. */
async function probeTypedCommitTimeRetry(pool: Pool): Promise<void> {
  await step(
    "typed row/commit-time: concurrent increments + retry",
    async () => {
      const Counter = defineNode("Counter", {
        schema: z.object({ value: z.number() }),
      });
      const retryGraph = defineGraph({
        id: "doltgres-smoke-retry",
        nodes: { Counter: { type: Counter } },
        edges: {},
      });
      const backend = createPostgresBackend(drizzle(pool), {
        ...DOLTGRES_BACKEND_OPTIONS,
        capabilities: {
          writeFence: {
            mechanism: "row",
            drain: "none",
            conflict: "commit-time",
          },
        },
      });
      if (backend.capabilities.execution.unitOfWork !== "optimistic-retry") {
        throw new Error(
          "row/commit-time did not derive the optimistic-retry tier",
        );
      }
      const [store] = await createAdapterStoreWithSchema(
        retryGraph,
        backend,
        {},
      );
      const initial = await store.nodes.Counter.create({ value: 0 });
      let releaseBoth: (() => void) | undefined;
      const bothRead = new Promise<void>((resolve) => {
        releaseBoth = resolve;
      });
      let readers = 0;
      const attempts = [0, 0];
      const outcomes = await Promise.allSettled(
        [0, 1].map((index) =>
          store.transaction(
            async (tx) => {
              attempts[index] = (attempts[index] ?? 0) + 1;
              const counter = await tx.nodes.Counter.getById(initial.id);
              if (counter === undefined) throw new Error("counter disappeared");
              if (attempts[index] === 1) {
                readers += 1;
                if (readers === 2) releaseBoth?.();
                let timeout: ReturnType<typeof setTimeout> | undefined;
                try {
                  await Promise.race([
                    bothRead,
                    new Promise<never>((_resolve, reject) => {
                      timeout = setTimeout(() => {
                        reject(
                          new Error("concurrent readers did not rendezvous"),
                        );
                      }, 5000);
                    }),
                  ]);
                } finally {
                  clearTimeout(timeout);
                }
              }
              await tx.nodes.Counter.update(initial.id, {
                value: counter.value + 1,
              });
              await tx.nodes.Counter.create(
                { value: index },
                { id: `writer-${String(index)}` },
              );
            },
            { retry: { attempts: 3 } },
          ),
        ),
      );
      const failure = outcomes.find((outcome) => outcome.status === "rejected");
      if (failure?.status === "rejected") {
        throw new Error(
          `typed increment failed: ${describeError(failure.reason)}`,
        );
      }
      const counter = await store.nodes.Counter.getById(initial.id);
      const count = await store.nodes.Counter.count();
      const totalAttempts = attempts.reduce(
        (total, attempt) => total + attempt,
        0,
      );
      const retried = counter?.value === 2 && totalAttempts === 3;
      // Differing metadata timestamps can cause a conflict of their own. The raw
      // same-value fence races, not this typed update alone, pin the fence.
      if (count !== 3 || !retried) {
        throw new Error(
          `unexpected typed retry result: ${JSON.stringify({ value: counter?.value, count, attempts })}`,
        );
      }
      return "two successful increments, value 2, three callback attempts, exactly two writer markers: loser retried on fresh state";
    },
  );
}

/**
 * The invariant TypeGraph #807 protects on a `row` backend, measured end to end: an
 * edge create and a delete of its endpoint must not both commit and leave a live edge
 * on a deleted node. The store is unmanaged, so the only fence row the two writers
 * share is bob's node fence; a managed store would also serialize them on its schema
 * fence row and hide whether the node fences work. Each transaction finishes its write
 * and waits for the other before committing, so neither can see the other's commit.
 *
 * The later COMMIT fails 40001 on bob's fence row and the loser replays: a replayed edge
 * create is refused (EndpointNotFoundError), a replayed delete cascades the edge it now
 * sees.
 */
async function probeTypedEndpointRace(pool: Pool): Promise<void> {
  await step(
    "typed row/commit-time: edge create racing an endpoint delete",
    async () => {
      const Person = defineNode("Person", {
        schema: z.object({ name: z.string() }),
      });
      const knows = defineEdge("knows", { schema: z.object({}) });
      const raceGraph = defineGraph({
        id: `doltgres-smoke-endpoint-race-${String(Date.now())}`,
        nodes: { Person: { type: Person, onDelete: "cascade" } },
        edges: { knows: { type: knows, from: [Person], to: [Person] } },
      });
      const backend = createPostgresBackend(drizzle(pool), {
        ...DOLTGRES_BACKEND_OPTIONS,
        capabilities: {
          writeFence: {
            mechanism: "row",
            drain: "none",
            conflict: "commit-time",
          },
        },
      });
      const store = createStore(raceGraph, backend);
      const alice = await store.nodes.Person.create({ name: "Alice" });
      const bob = await store.nodes.Person.create({ name: "Bob" });

      let releaseBoth: (() => void) | undefined;
      const bothWrote = new Promise<void>((resolve) => {
        releaseBoth = resolve;
      });
      let writers = 0;
      async function meetBeforeCommit(): Promise<void> {
        writers += 1;
        if (writers === 2) releaseBoth?.();
        let timeout: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            bothWrote,
            new Promise<never>((_resolve, reject) => {
              timeout = setTimeout(() => {
                reject(new Error("the two writers did not rendezvous"));
              }, 5000);
            }),
          ]);
        } finally {
          clearTimeout(timeout);
        }
      }

      const attempts = { edge: 0, delete: 0 };
      const [edgeOutcome, deleteOutcome] = await Promise.allSettled([
        store.transaction(
          async (tx) => {
            attempts.edge += 1;
            await tx.edges.knows.create(alice, bob, {});
            if (attempts.edge === 1) await meetBeforeCommit();
          },
          { retry: { attempts: 3 } },
        ),
        store.transaction(
          async (tx) => {
            attempts.delete += 1;
            await tx.nodes.Person.delete(bob.id);
            if (attempts.delete === 1) await meetBeforeCommit();
          },
          { retry: { attempts: 3 } },
        ),
      ]);

      const dangling = await pool.query<{ dangling: number }>(
        `SELECT count(*)::int AS dangling
         FROM typegraph_edges AS e
         LEFT JOIN typegraph_nodes AS f
           ON f.graph_id = e.graph_id AND f.kind = e.from_kind AND f.id = e.from_id
         LEFT JOIN typegraph_nodes AS t
           ON t.graph_id = e.graph_id AND t.kind = e.to_kind AND t.id = e.to_id
         WHERE e.graph_id = $1 AND e.deleted_at IS NULL
           AND (f.id IS NULL OR f.deleted_at IS NOT NULL
             OR t.id IS NULL OR t.deleted_at IS NOT NULL)`,
        [raceGraph.id],
      );
      const observed = {
        edge:
          edgeOutcome.status === "fulfilled" ?
            "ok"
          : describeError(edgeOutcome.reason),
        delete:
          deleteOutcome.status === "fulfilled" ?
            "ok"
          : describeError(deleteOutcome.reason),
        attempts,
        dangling: dangling.rows[0]?.dangling,
        bobLive: (await store.nodes.Person.getById(bob.id)) !== undefined,
      };
      if (deleteOutcome.status === "rejected") {
        throw new Error(`the delete failed: ${JSON.stringify(observed)}`);
      }
      const edgeRefusedOnReplay =
        edgeOutcome.status === "rejected" &&
        edgeOutcome.reason instanceof EndpointNotFoundError &&
        attempts.edge === 2 &&
        attempts.delete === 1;
      const deleteCascadedOnReplay =
        edgeOutcome.status === "fulfilled" &&
        attempts.edge === 1 &&
        attempts.delete === 2;
      const sound =
        observed.dangling === 0 &&
        !observed.bobLive &&
        (edgeRefusedOnReplay || deleteCascadedOnReplay);
      if (!sound) {
        throw new Error(
          `unexpected endpoint race result: ${JSON.stringify(observed)}`,
        );
      }
      return edgeRefusedOnReplay ?
          "delete committed first; the edge create's COMMIT failed on bob's fence row and its replay was refused with EndpointNotFoundError; no dangling edge"
        : "edge committed first; the delete's COMMIT failed on bob's fence row and its replay cascaded the edge; no dangling edge";
    },
  );
}

type WalkStore = Store<typeof graph>;

/** Two fresh people, so a step's edge does not change what the walk counts. */
async function createPair(store: WalkStore) {
  const from = await store.nodes.Person.create({
    name: "Pair from",
    email: "from@example.com",
  });
  const to = await store.nodes.Person.create({
    name: "Pair to",
    email: "to@example.com",
  });
  return [from, to] as const;
}

function writeInsideWithGap(detail: string): string | undefined {
  return detail.includes("unsupported CTE statement type: *tree.") ?
      "blocked (doltgresql#3099): the statement places a write inside WITH. TypeGraph has " +
        "the separate statements and chooses them by dialect, with no declaration for it."
    : undefined;
}

function jsonRowsGap(detail: string): string | undefined {
  return detail.includes("'json_populate_recordset' not found") ?
      `blocked (${UNFILED}): batch rows travel as one JSON parameter. TypeGraph has the ` +
        "VALUES form and chooses it by dialect, with no declaration for it."
    : undefined;
}

function rowLockGap(detail: string): string | undefined {
  return detail.includes("locking clauses are not yet supported") ?
      "blocked in TypeGraph: this statement takes its row lock from the dialect instead of " +
        "from the declared `row` write fence, which has no row-lock clause."
    : undefined;
}

/**
 * The write paths that send the most PostgreSQL-specific SQL. A history store runs the
 * recorded commit beside each write, so it gets a graph of its own.
 */
async function runWritePathSteps(
  store: WalkStore,
  backend: ReturnType<typeof createPostgresBackend>,
): Promise<void> {
  await stepAllowingPinnedGap(
    "string predicate (contains)",
    async () => {
      const rows = await store
        .query()
        .from("Person", "p")
        .whereNode("p", (person) => person.name.contains("ALICE"))
        .select((ctx) => ctx.p.name)
        .execute();
      return rows.length === 1 ?
          "one match"
        : `ERROR: ${String(rows.length)} matches`;
    },
    (detail) =>
      detail.includes("'ilike_escape' not found") ?
        "blocked (doltgresql#3099): the compiled ILIKE declares its escape character. " +
        "PostgreSQL and Doltgres both assume that character when none is declared."
      : undefined,
  );

  await step("edge update + delete (inside a transaction)", async () => {
    const [from, to] = await createPair(store);
    const edge = await store.edges.knows.create(from, to, { since: "1" });
    await store.transaction((tx) =>
      tx.edges.knows.update(edge.id, { since: "2" }),
    );
    const updated = await store.edges.knows.getById(edge.id);
    await store.transaction((tx) => tx.edges.knows.delete(edge.id));
    const deleted = await store.edges.knows.getById(edge.id);
    return updated?.since === "2" && deleted === undefined ?
        "updated, then deleted"
      : "ERROR: the edge does not hold what was written";
  });

  await stepAllowingPinnedGap(
    "edge getOrCreateByEndpoints (create)",
    async () => {
      const [from, to] = await createPair(store);
      const result = await store.edges.knows.getOrCreateByEndpoints(from, to, {
        since: "1",
      });
      return result.action;
    },
    writeInsideWithGap,
  );

  await stepAllowingPinnedGap(
    "bulkCreate nodes",
    async () => {
      const created = await store.nodes.Person.bulkCreate([
        { props: { name: "Bulk 1", email: "bulk1@example.com" } },
        { props: { name: "Bulk 2", email: "bulk2@example.com" } },
      ]);
      return `created ${String(created.length)}`;
    },
    jsonRowsGap,
  );

  const [history] = await createAdapterStoreWithSchema(historyGraph, backend, {
    history: true,
  });
  const person = await history.nodes.Person.create({
    name: "Before",
    email: "history@example.com",
  });

  await step(
    "history: create + update, then read the earlier revision",
    async () => {
      const before = await history.recordedNow();
      if (before === undefined) return "ERROR: the create recorded nothing";
      await history.nodes.Person.update(person.id, { name: "After" });
      const earlier = await history
        .asOfRecorded(before)
        .nodes.Person.getById(person.id);
      const current = await history.nodes.Person.getById(person.id);
      return earlier?.name === "Before" && current?.name === "After" ?
          "the earlier revision reads Before, the current one After"
        : `ERROR: read ${String(earlier?.name)}, then ${String(current?.name)}`;
    },
  );

  await stepAllowingPinnedGap(
    "history: bulkCreate",
    async () => {
      const created = await history.nodes.Person.bulkCreate([
        { props: { name: "Bulk 1", email: "bulk1@example.com" } },
        { props: { name: "Bulk 2", email: "bulk2@example.com" } },
      ]);
      return `created ${String(created.length)}`;
    },
    jsonRowsGap,
  );

  await stepAllowingPinnedGap(
    "history: bulkUpsertById over an existing node",
    async () => {
      const [upserted] = await history.nodes.Person.bulkUpsertById([
        {
          id: person.id,
          props: { name: "Upserted", email: "history@example.com" },
        },
      ]);
      return upserted?.name === "Upserted" ?
          `version ${String(upserted.meta.version)}`
        : "ERROR: the upsert did not apply";
    },
    rowLockGap,
  );

  // Three engine or TypeGraph gaps in turn: this one, then jsonb_path_query, and the row lock
  // on edge claims (see `rowLockGap`) when the node has edges.
  await stepAllowingPinnedGap(
    "history: erase()",
    async () => {
      const report = await history.erase([{ kind: "Person", id: person.id }]);
      const found = await history.nodes.Person.getById(person.id);
      return found === undefined && report.removed.recordedNodes > 0 ?
          `removed ${String(report.removed.recordedNodes)} recorded rows`
        : "ERROR: the node or its history is still there";
    },
    (detail) =>
      detail.includes("jsonb_array_elements_text") ?
        `blocked (${UNFILED}): the statement unpacks its id list with jsonb_array_elements_text`
      : undefined,
  );
}

async function runSmoke(pool: Pool, branchPool: Pool): Promise<void> {
  const backend = createPostgresBackend(
    drizzle(pool),
    DOLTGRES_BACKEND_OPTIONS,
  );

  await runDeviationBattery();
  await runDeclarationMatrix(pool);

  // === The typed store walk ===
  const bootstrap = await createAdapterStoreWithSchema(graph, backend, {}).then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, detail: describeError(error) }),
  );

  if (!bootstrap.ok) {
    results.push({
      step: "schema bootstrap (DDL + ensureSchema)",
      outcome: "fail",
      detail: `blocked for an UNPINNED reason: ${bootstrap.detail}`,
    });
    for (const name of WALK_STEPS) {
      skip(name, "no store — bootstrap failed");
    }
    await runPostureGates(backend);
    return;
  }

  const [store, validation] = bootstrap.value;
  results.push({
    step: "schema bootstrap (DDL + ensureSchema)",
    outcome: "pass",
    detail: `status: ${validation.status}`,
  });

  type PersonNode = Awaited<ReturnType<typeof store.nodes.Person.create>>;
  let alice: PersonNode | undefined;
  let bob: PersonNode | undefined;
  let eve: PersonNode | undefined;

  await step("create nodes", async () => {
    alice = await store.nodes.Person.create({
      name: "Alice",
      email: "alice@example.com",
      metadata: { tags: ["engineer"] },
    });
    bob = await store.nodes.Person.create({
      name: "Bob",
      email: "bob@example.com",
    });
    return `created ${alice.id}, ${bob.id}`;
  });

  await step("create edge", async () => {
    if (!alice || !bob) throw new Error("prerequisite create failed");
    await store.edges.knows.create(alice, bob, { since: "2024" });
    return "edge created";
  });

  await step("findById", async () => {
    if (!alice) throw new Error("prerequisite create failed");
    const found = await store.nodes.Person.getById(alice.id);
    return `found: ${found?.name ?? "MISSING"}`;
  });

  await step("query whereNode predicate (JSON extract)", async () => {
    const rows = await store
      .query()
      .from("Person", "p")
      .whereNode("p", (personRow) => personRow.name.eq("Alice"))
      .select((ctx) => ({ name: ctx.p.name }))
      .execute();
    return `rows: ${String(rows.length)}`;
  });

  await stepAllowingPinnedGap(
    "query orderBy + limit",
    async () => {
      const rows = await store
        .query()
        .from("Person", "p")
        .select((ctx) => ({ name: ctx.p.name }))
        .orderBy("p", "name", "asc")
        .limit(10)
        .execute();
      return `rows: ${String(rows.length)}`;
    },
    (detail) =>
      detail.includes('at or near "last"') ?
        "blocked (doltgresql#3388): Doltgres rejects the explicit spelling of PostgreSQL's " +
        "default null ordering (`ASC NULLS LAST`, and `DESC NULLS FIRST`); the non-default " +
        "forms parse. Every ascending TypeGraph order emits `ASC NULLS LAST`."
      : undefined,
  );

  await stepAllowingPinnedGap(
    "update node",
    async () => {
      if (!alice) throw new Error("prerequisite create failed");
      await store.nodes.Person.update(alice.id, { name: "Alice Prime" });
      const found = await store.nodes.Person.getById(alice.id);
      return `name now: ${found?.name ?? "MISSING"}`;
    },
    writeInsideWithGap,
  );

  // The same update joins its transaction as separate statements, with no write in a CTE.
  await step("update node (inside a transaction)", async () => {
    if (!alice) throw new Error("prerequisite create failed");
    const { id } = alice;
    await store.transaction((tx) =>
      tx.nodes.Person.update(id, { name: "Alice Prime" }),
    );
    const found = await store.nodes.Person.getById(id);
    return found?.name === "Alice Prime" ?
        "name now: Alice Prime"
      : `ERROR: name is ${found?.name ?? "MISSING"}`;
  });

  await step("transaction (multi-write commit)", async () => {
    await store.transaction(async (tx) => {
      const carol = await tx.nodes.Person.create({
        name: "Carol",
        email: "carol@example.com",
      });
      if (!alice) throw new Error("prerequisite create failed");
      await tx.edges.knows.create(alice, carol, { since: "2025" });
    });
    return "committed";
  });

  await step("1-hop traversal query", async () => {
    const rows = await store
      .query()
      .from("Person", "a")
      .traverse("knows", "e")
      .to("Person", "b")
      .select((ctx) => ({
        from: ctx.a.name,
        to: ctx.b.name,
        since: ctx.e.since,
      }))
      .execute();
    return `pairs: ${String(rows.length)}`;
  });

  await step("edge findFrom", async () => {
    if (!alice) throw new Error("prerequisite create failed");
    const edges = await store.edges.knows.findFrom(alice);
    return `edges: ${String(edges.length)}`;
  });

  await step("subgraph extraction (WITH RECURSIVE)", async () => {
    if (!alice) throw new Error("prerequisite create failed");
    const sub = await store.subgraph(alice, {
      edges: ["knows"],
      maxDepth: 2,
    });
    return `nodes: ${String(sub.nodes.length)}, edges: ${String(sub.edges.length)}`;
  });

  await step("soft delete + visibility", async () => {
    const dave = await store.nodes.Person.create({
      name: "Dave",
      email: "dave@example.com",
    });
    await store.nodes.Person.delete(dave.id);
    const found = await store.nodes.Person.getById(dave.id);
    return found === undefined ?
        "deleted row invisible"
      : "ERROR: still visible";
  });

  await stepAllowingPinnedGap(
    "delete protection (connected edges refuse delete)",
    async () => {
      if (!bob) throw new Error("prerequisite create failed");
      try {
        await store.nodes.Person.delete(bob.id);
        return "ERROR: delete should have been refused";
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (message.includes("connected edge")) return "refused as expected";
        throw error;
      }
    },
    (detail) =>
      detail.includes("is non-nullable but attempted to set a value of null") ?
        "blocked (doltgresql#3389): Doltgres emits SQLSTATE 23502 for TypeGraph's " +
        "guarded-delete NOT NULL sentinel but omits the `table`/`column`/`schema` protocol " +
        "fields, so isNotNullColumnViolation cannot classify it and the raw error surfaces " +
        "instead of the connected-edge refusal. The guard itself fired; only the diagnosis " +
        "is lost."
      : undefined,
  );

  await runWritePathSteps(store, backend);

  await step(
    "system indexes: materialized (ADD COLUMN IF NOT EXISTS)",
    async () => {
      await store.materializeSystemIndexes();
      return "system indexes materialized";
    },
  );

  await runPostureGates(backend);
  await probeTypedCommitTimeRetry(pool);
  await probeTypedEndpointRace(pool);

  // === Act 3: Dolt version control underneath TypeGraph ===

  await step("dolt: commit baseline on main", async () => {
    await pool.query("select dolt_add('-A')");
    const commitResult = await pool.query<{ hash: string }>(
      "select dolt_commit('--allow-empty', '-m', 'typegraph baseline') as hash",
    );
    return `commit ${commitResult.rows[0]?.hash ?? "?"}`;
  });

  await step(`dolt: create branch '${DEMO_BRANCH}'`, async () => {
    // Reset any leftover demo branch from a previous run.
    try {
      await pool.query(`select dolt_branch('-D', '${DEMO_BRANCH}')`);
    } catch {
      // No leftover branch — nothing to reset.
    }
    await pool.query(`select dolt_branch('${DEMO_BRANCH}')`);
    return "branch created";
  });

  let branchStore: typeof store | undefined;

  await step("dolt: TypeGraph store on branch-pinned connection", async () => {
    const branchBackend = createPostgresBackend(
      drizzle(branchPool),
      DOLTGRES_BACKEND_OPTIONS,
    );
    const [created, branchValidation] = await createAdapterStoreWithSchema(
      graph,
      branchBackend,
      {},
    );
    branchStore = created;
    return `schema status on branch: ${branchValidation.status}`;
  });

  await step("dolt: typed write on branch (Eve + edge)", async () => {
    if (!branchStore || !alice) throw new Error("prerequisite failed");
    const aliceOnBranch = await branchStore.nodes.Person.getById(alice.id);
    if (!aliceOnBranch) throw new Error("Alice missing on branch");
    eve = await branchStore.nodes.Person.create({
      name: "Eve",
      email: "eve@example.com",
    });
    await branchStore.edges.knows.create(aliceOnBranch, eve, {
      since: "2026",
    });
    return "Eve + edge written on branch";
  });

  await step("dolt: branch isolation (main does not see Eve)", async () => {
    if (!branchStore || !eve) throw new Error("prerequisite failed");
    const onMain = await store.nodes.Person.getById(eve.id);
    const onBranch = await branchStore.nodes.Person.getById(eve.id);
    if (onMain !== undefined) return "ERROR: Eve leaked to main";
    return `branch sees Eve: ${String(onBranch?.name === "Eve")}, main sees Eve: false`;
  });

  await step("dolt: commit branch work", async () => {
    await branchPool.query("select dolt_add('-A')");
    const commitResult = await branchPool.query<{ hash: string }>(
      "select dolt_commit('-m', 'Eve added on experiment') as hash",
    );
    return `commit ${commitResult.rows[0]?.hash ?? "?"}`;
  });

  await step(`dolt: diff main..${DEMO_BRANCH}`, async () => {
    const diffResult = await pool.query<{ diff_type: string }>(
      `select diff_type from dolt_diff('main', '${DEMO_BRANCH}', 'typegraph_nodes')`,
    );
    return `typegraph_nodes rows changed: ${String(diffResult.rows.length)}`;
  });

  await step(`dolt: merge ${DEMO_BRANCH} into main`, async () => {
    // dolt_merge returns a record; select from it to get named columns. node-postgres
    // hands back int8/numeric columns as strings, so coerce before comparing rather than
    // trusting the declared type.
    const mergeResult = await pool.query<{
      hash: string | null;
      fast_forward: string | number;
      conflicts: string | number;
      message: string;
    }>(`select * from dolt_merge('${DEMO_BRANCH}')`);
    const merge = mergeResult.rows[0];
    if (!merge) throw new Error("dolt_merge returned no row");
    const conflicts = Number(merge.conflicts);
    if (conflicts !== 0) return `ERROR: ${String(conflicts)} conflict(s)`;
    return `${merge.message} (fast_forward: ${String(Number(merge.fast_forward))})`;
  });

  await step("dolt: main sees merged data via TypeGraph", async () => {
    if (!alice || !eve) throw new Error("prerequisite failed");
    const onMain = await store.nodes.Person.getById(eve.id);
    const edges = await store.edges.knows.findFrom(alice);
    return `Eve on main: ${onMain?.name ?? "MISSING"}, alice edges: ${String(edges.length)}`;
  });
}

async function main(): Promise<void> {
  const pool = new Pool({ ...DOLTGRES_CONNECTION, max: 4 });
  // Dolt selects a branch via the database name (`<db>/<branch>`). That slash can't
  // survive a connection URL, so the branch pool is built from discrete fields rather than
  // `connectionString`. Pools connect lazily, so building this one up front costs nothing
  // before the branch exists.
  const branchPool = new Pool({
    ...DOLTGRES_CONNECTION,
    database: `${DOLTGRES_CONNECTION.database}/${DEMO_BRANCH}`,
    max: 4,
  });

  try {
    await runSmoke(pool, branchPool);
  } catch (error) {
    // Escapes the step harness only if something outside it failed — usually because the
    // container isn't up. Report it as a failed step rather than a bare stack trace, since
    // that's the first thing a reader will hit.
    results.push({
      step: "schema bootstrap (DDL + ensureSchema)",
      outcome: "fail",
      detail: describeError(error),
    });
    process.exitCode = 1;
  } finally {
    report();
    await Promise.all([pool.end(), branchPool.end()]);
  }
}

await main();
