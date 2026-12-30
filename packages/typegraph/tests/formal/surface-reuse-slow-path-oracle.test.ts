/**
 * The slow path is the oracle for surface reuse. A Store over an unmutated
 * bundled base reuses one recorded write surface across its transactions
 * (`resolveRecordedWriteSurface`); every other base builds the per-write
 * overlay for each transaction (`buildRecordedWriteMembers` and
 * `buildRecordedCommandsPort`), the path a custom backend takes. Reuse is an
 * optimization only: the same generated transaction sequence must send the
 * same statements (normalised SQL text and parameters, in order) and leave
 * the same database state on both paths.
 *
 * The seam: this file mocks `resolveRecordedWriteSurface` to return
 * `undefined` in the `per-write` mode, which is exactly the branch
 * `createRecordedTransactionBackend` takes for a base that is not an
 * unmutated bundled one. The mock is test-only; nothing on disk changes. In
 * the `reuse` mode it calls through and counts the surfaces it hands out, so a
 * run that never reached the reused surface cannot pass for a comparison.
 *
 * Mutation check: the `leak-sink` mutant hands each reused view the previous
 * transaction's touch sink instead of its own, one field of
 * `RecordedWriteState` leaking between transactions. The oracle must report
 * a divergence on it.
 *
 * Surface reuse applies only with history on; with history off both modes
 * take the same path by construction, and the comparison pins that too.
 */
import { PGlite, type Transaction } from "@electric-sql/pglite";
import { createLocalSqliteBackend } from "@nicia-ai/typegraph/adapters/drizzle/sqlite/local";
import BetterSqlite3 from "better-sqlite3";
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import {
  createStoreWithSchema,
  defineEdge,
  defineGraph,
  defineNode,
} from "../../src";
import { createLocalPgliteBackend } from "../../src/backend/postgres/pglite";
import type { GraphBackend } from "../../src/backend/types";
import type * as WriteTouch from "../../src/store/recorded-capture/write-touch";
import { requireDefined } from "../../src/utils/presence";

type Mode = "reuse" | "per-write";
type Mutant = "none" | "leak-sink" | "leak-issuer-sink";

const seam = vi.hoisted(
  (): {
    mode: Mode;
    mutant: Mutant;
    surfacesHandedOut: number;
    /** While a mutant runs: the state the previous view was built for. */
    previousState: WriteTouch.RecordedWriteState | undefined;
  } => ({
    mode: "reuse",
    mutant: "none",
    surfacesHandedOut: 0,
    previousState: undefined,
  }),
);

vi.mock(
  "../../src/store/recorded-capture/write-touch",
  async (importOriginal) => {
    const original = await importOriginal<typeof WriteTouch>();
    return {
      ...original,
      resolveRecordedWriteSurface(
        ...args: Parameters<typeof original.resolveRecordedWriteSurface>
      ) {
        if (seam.mode === "per-write") return;
        const surface = original.resolveRecordedWriteSurface(...args);
        if (surface !== undefined) seam.surfacesHandedOut += 1;
        return surface;
      },
      issueRecordedMembers(
        ...[surface, state]: Parameters<typeof original.issueRecordedMembers>
      ) {
        if (seam.mutant !== "leak-issuer-sink")
          return original.issueRecordedMembers(surface, state);
        const previous = seam.previousState;
        seam.previousState = state;
        return original.issueRecordedMembers(
          surface,
          previous === undefined ? state : { ...state, sink: previous.sink },
        );
      },
      buildRecordedWriteView(
        ...[surface, state]: Parameters<typeof original.buildRecordedWriteView>
      ) {
        if (seam.mutant !== "leak-sink") {
          return original.buildRecordedWriteView(surface, state);
        }
        const leaked =
          seam.previousState === undefined ?
            state
          : { ...state, sink: seam.previousState.sink };
        seam.previousState = state;
        return original.buildRecordedWriteView(surface, leaked);
      },
    };
  },
);

// ---------------------------------------------------------------------------
// Graph and generated sequences
// ---------------------------------------------------------------------------

const Page = defineNode("Page", {
  schema: z.object({ title: z.string(), rank: z.number().int() }),
});
const links = defineEdge("links", {
  schema: z.object({ weight: z.number().int() }),
});
const graph = defineGraph({
  id: "slow_path_oracle",
  nodes: { Page: { type: Page } },
  edges: { links: { type: links, from: [Page], to: [Page] } },
});

const NODE_IDS = ["n0", "n1", "n2", "n3"] as const;
const EDGE_IDS = ["e0", "e1", "e2"] as const;

type Op =
  | Readonly<{ op: "createNode"; id: string; rank: number }>
  | Readonly<{ op: "updateNode"; id: string; rank: number }>
  | Readonly<{ op: "deleteNode"; id: string }>
  | Readonly<{
      op: "createEdge";
      id: string;
      from: string;
      to: string;
      weight: number;
    }>
  | Readonly<{ op: "updateEdge"; id: string; weight: number }>
  | Readonly<{ op: "deleteEdge"; id: string }>;

type Step =
  | Readonly<{ step: "single"; op: Op }>
  | Readonly<{
      step: "transaction";
      ops: readonly Op[];
      outcome: "commit" | "rollback";
    }>;

const nodeId = fc.constantFrom(...NODE_IDS);
const edgeId = fc.constantFrom(...EDGE_IDS);
const small = fc.integer({ min: 0, max: 9 });

const opArbitrary: fc.Arbitrary<Op> = fc.oneof(
  {
    arbitrary: fc.record({
      op: fc.constant("createNode" as const),
      id: nodeId,
      rank: small,
    }),
    weight: 3,
  },
  fc.record({
    op: fc.constant("updateNode" as const),
    id: nodeId,
    rank: small,
  }),
  fc.record({ op: fc.constant("deleteNode" as const), id: nodeId }),
  {
    arbitrary: fc.record({
      op: fc.constant("createEdge" as const),
      id: edgeId,
      from: nodeId,
      to: nodeId,
      weight: small,
    }),
    weight: 2,
  },
  fc.record({
    op: fc.constant("updateEdge" as const),
    id: edgeId,
    weight: small,
  }),
  fc.record({ op: fc.constant("deleteEdge" as const), id: edgeId }),
);

const stepArbitrary: fc.Arbitrary<Step> = fc.oneof(
  fc.record({ step: fc.constant("single" as const), op: opArbitrary }),
  {
    arbitrary: fc.record({
      step: fc.constant("transaction" as const),
      ops: fc.array(opArbitrary, { minLength: 1, maxLength: 4 }),
      outcome: fc.constantFrom("commit" as const, "rollback" as const),
    }),
    weight: 2,
  },
);

const sequenceArbitrary = fc.array(stepArbitrary, {
  minLength: 1,
  maxLength: 6,
});

// ---------------------------------------------------------------------------
// Running a sequence
// ---------------------------------------------------------------------------

type OracleStore = Awaited<
  ReturnType<typeof createStoreWithSchema<typeof graph>>
>[0];
type Writer = Pick<OracleStore, "nodes" | "edges">;

/** Fake clock origin: every write's instants come from the step it runs in. */
const CLOCK_ORIGIN = Date.parse("2026-01-01T00:00:00.000Z");

class RolledBack extends Error {}

function outcomeOf(error: unknown): string {
  if (!(error instanceof Error)) return `threw ${String(error)}`;
  const code = (error as { code?: unknown }).code;
  const codeText =
    typeof code === "string" || typeof code === "number" ? `(${code})` : "";
  return `${error.constructor.name}${codeText}: ${error.message}`;
}

async function applyOp(writer: Writer, op: Op): Promise<void> {
  switch (op.op) {
    case "createNode": {
      await writer.nodes.Page.create(
        { title: `page ${op.id}`, rank: op.rank },
        { id: op.id },
      );
      return;
    }
    case "updateNode": {
      await writer.nodes.Page.update(op.id as never, { rank: op.rank });
      return;
    }
    case "deleteNode": {
      await writer.nodes.Page.delete(op.id as never);
      return;
    }
    case "createEdge": {
      await writer.edges.links.create(
        { kind: "Page", id: op.from },
        { kind: "Page", id: op.to },
        { weight: op.weight },
        { id: op.id },
      );
      return;
    }
    case "updateEdge": {
      await writer.edges.links.update(op.id as never, { weight: op.weight });
      return;
    }
    case "deleteEdge": {
      await writer.edges.links.delete(op.id as never);
      return;
    }
  }
}

/** Runs `op`, reporting how it ended instead of throwing. */
async function settle(writer: Writer, op: Op): Promise<string> {
  try {
    await applyOp(writer, op);
    return "ok";
  } catch (error) {
    return outcomeOf(error);
  }
}

type SequenceRun = Readonly<{
  outcomes: readonly string[];
  /**
   * Writes that persisted: a single write that returned, and each write that
   * returned inside a transaction that then committed. A write inside a
   * transaction that rolled back or failed persisted nothing.
   */
  persistedWrites: number;
}>;

async function runSequence(
  store: OracleStore,
  sequence: readonly Step[],
): Promise<SequenceRun> {
  const outcomes: string[] = [];
  let persistedWrites = 0;
  let tick = 0;
  const advance = (): void => {
    tick += 1;
    vi.setSystemTime(CLOCK_ORIGIN + tick * 1000);
  };
  for (const step of sequence) {
    advance();
    if (step.step === "single") {
      const outcome = await settle(store, step.op);
      if (outcome === "ok") persistedWrites += 1;
      outcomes.push(outcome);
      continue;
    }
    const inner: string[] = [];
    try {
      await store.transaction(async (tx) => {
        for (const op of step.ops) {
          advance();
          inner.push(await settle(tx, op));
        }
        if (step.outcome === "rollback") throw new RolledBack("rollback");
      });
      persistedWrites += inner.filter((outcome) => outcome === "ok").length;
      outcomes.push(`committed [${inner.join(" | ")}]`);
    } catch (error) {
      outcomes.push(
        error instanceof RolledBack ?
          `rolled back [${inner.join(" | ")}]`
        : `failed [${inner.join(" | ")}] ${outcomeOf(error)}`,
      );
    }
  }
  return { outcomes, persistedWrites };
}

// ---------------------------------------------------------------------------
// Engines: statement taps that keep parameters, and the final state
// ---------------------------------------------------------------------------

type SentStatement = Readonly<{ sql: string; params: string }>;

function normalizeSql(sql: string): string {
  return sql.replaceAll(/\s+/gu, " ").trim();
}

function serializeParams(params: unknown): string {
  return JSON.stringify(params ?? [], (_key, value: unknown) => {
    if (typeof value === "bigint") return `${value}n`;
    if (value instanceof Uint8Array)
      return `bytes:${Buffer.from(value).toString("hex")}`;
    if (
      typeof value === "object" &&
      value !== null &&
      (value as { type?: unknown }).type === "Buffer"
    ) {
      return `bytes:${JSON.stringify(value)}`;
    }
    return value;
  });
}

type OpenedEngine = Readonly<{
  backend: GraphBackend;
  /** Records every statement sent until the returned function is called. */
  record: (sent: SentStatement[]) => () => void;
  readState: () => Promise<Readonly<Record<string, readonly string[]>>>;
  close: () => Promise<void>;
}>;

type Engine = Readonly<{
  label: string;
  open: (mode: Mode) => Promise<OpenedEngine>;
  numRuns: number;
}>;

const STATEMENT_METHODS = ["run", "get", "all", "iterate"] as const;

function statementPrototype(): Record<string, unknown> {
  const scratch = new BetterSqlite3(":memory:");
  try {
    return Object.getPrototypeOf(scratch.prepare("select 1")) as Record<
      string,
      unknown
    >;
  } finally {
    scratch.close();
  }
}

/** Taps better-sqlite3's statements and `exec` on `database`, with bindings. */
function recordSqlite(
  database: BetterSqlite3.Database,
  sent: SentStatement[],
): () => void {
  const prototype = statementPrototype();
  const databasePrototype = BetterSqlite3.prototype as unknown as Record<
    string,
    unknown
  >;
  const originals = new Map<string, unknown>();
  for (const name of STATEMENT_METHODS) {
    const original = prototype[name] as (...args: unknown[]) => unknown;
    originals.set(name, original);
    prototype[name] = function recorded(
      this: BetterSqlite3.Statement,
      ...args: unknown[]
    ): unknown {
      if (this.database === database) {
        sent.push({
          sql: normalizeSql(this.source),
          params: serializeParams(args),
        });
      }
      return original.apply(this, args);
    };
  }
  const originalExec = databasePrototype["exec"] as (sql: string) => unknown;
  databasePrototype["exec"] = function recordedExec(
    this: BetterSqlite3.Database,
    sql: string,
  ): unknown {
    if (this === database)
      sent.push({ sql: normalizeSql(sql), params: "exec" });
    return originalExec.call(this, sql);
  };
  return () => {
    for (const name of STATEMENT_METHODS) prototype[name] = originals.get(name);
    databasePrototype["exec"] = originalExec;
  };
}

function readSqliteState(
  database: BetterSqlite3.Database,
): Readonly<Record<string, readonly string[]>> {
  const tables = database
    .prepare(
      "select name from sqlite_master where type = 'table' and name not like 'sqlite_%' order by name",
    )
    .all() as { name: string }[];
  return Object.fromEntries(
    tables.map(({ name }) => [
      name,
      database
        .prepare(`select * from "${name.replaceAll('"', '""')}"`)
        .all()
        .map((row) => serializeParams(row))
        .toSorted(),
    ]),
  );
}

const SQLITE: Engine = {
  label: "SQLite",
  numRuns: 40,
  open: () => {
    const { backend, db } = createLocalSqliteBackend();
    const database = (db as unknown as { $client: BetterSqlite3.Database })
      .$client;
    return Promise.resolve({
      backend,
      record: (sent) => recordSqlite(database, sent),
      readState: () => Promise.resolve(readSqliteState(database)),
      close: () => backend.close(),
    });
  },
};

type PgRunner = Pick<PGlite | Transaction, "query" | "exec">;

function recordedPgRunner<Runner extends PgRunner>(
  runner: Runner,
  sent: SentStatement[],
): Pick<Runner, "query" | "exec"> {
  return {
    query: ((
      text: string,
      params?: unknown[],
      options?: Parameters<PGlite["query"]>[2],
    ) => {
      sent.push({ sql: normalizeSql(text), params: serializeParams(params) });
      return runner.query(text, params, options);
    }) as Runner["query"],
    exec: (text: string, options?: Parameters<PGlite["exec"]>[1]) => {
      sent.push({ sql: normalizeSql(text), params: "exec" });
      return runner.exec(text, options);
    },
  };
}

/** Taps PGlite's client and every transaction handle it opens, with params. */
function recordPglite(client: PGlite, sent: SentStatement[]): () => void {
  const original = {
    query: client.query.bind(client),
    exec: client.exec.bind(client),
    transaction: client.transaction.bind(client),
  };
  const recorded = recordedPgRunner(original, sent);
  client.query = recorded.query;
  client.exec = recorded.exec;
  client.transaction = (async (
    callback: (transaction: Transaction) => Promise<unknown>,
  ) =>
    original.transaction(async (handle) => {
      sent.push({ sql: "BEGIN (client.transaction)", params: "" });
      const observed: Transaction = {
        ...handle,
        get closed() {
          return handle.closed;
        },
        ...recordedPgRunner(handle, sent),
      };
      return callback(observed);
    })) as typeof client.transaction;
  return () => {
    for (const name of ["query", "exec", "transaction"] as const) {
      Reflect.deleteProperty(client, name);
    }
  };
}

async function readPgliteState(
  client: PGlite,
): Promise<Readonly<Record<string, readonly string[]>>> {
  const { rows: tables } = await client.query<{ table_name: string }>(
    "select table_name from information_schema.tables where table_schema = current_schema() and table_type = 'BASE TABLE' order by table_name",
  );
  const state: Record<string, readonly string[]> = {};
  for (const { table_name: table } of tables) {
    const { rows } = await client.query<{ row: string }>(
      `select r::text as row from "${table.replaceAll('"', '""')}" r`,
    );
    state[table] = rows.map(({ row }) => row).toSorted();
  }
  return state;
}

const PGLITE: Engine = {
  label: "PGlite",
  // Enough sequences that the persisted-write control (more persisted
  // writes than runs) holds by a wide margin: a sequence persists about two
  // writes on average, and about one in five persists none.
  numRuns: 32,
  open: async (mode) => {
    const previous = pgliteFixtures.get(mode);
    if (previous !== undefined) await resetPgliteFixture(previous);
    // Reuse only the engine. The real factory still builds and owns all
    // backend authority, and each observation receives a fresh backend.
    const creation =
      previous === undefined ? undefined : (
        vi.spyOn(PGlite, "create").mockResolvedValueOnce(previous.client)
      );
    const { backend, client } = await createLocalPgliteBackend({
      vector: false,
    }).finally(() => creation?.mockRestore());
    if (previous === undefined) {
      try {
        pgliteFixtures.set(mode, {
          client,
          pristine: await readPgliteState(client),
        });
      } catch (error) {
        await backend.close();
        throw error;
      }
    } else {
      if (client !== previous.client) {
        await backend.close();
        throw new Error("PGlite factory did not reuse the supplied client");
      }
      await expectPristinePgliteFixture(previous);
    }
    return {
      backend,
      record: (sent) => recordPglite(client, sent),
      readState: () => readPgliteState(client),
      close: () => {
        // All observed work is awaited. The test closes the retained client.
        expect(client.isInTransaction()).toBe(false);
        return Promise.resolve();
      },
    };
  },
};

// ---------------------------------------------------------------------------
// The oracle
// ---------------------------------------------------------------------------

type Observation = Readonly<{
  outcomes: readonly string[];
  persistedWrites: number;
  statements: readonly SentStatement[];
  state: Readonly<Record<string, readonly string[]>>;
  surfacesHandedOut: number;
}>;

/**
 * A generated id: the 21-character random ids TypeGraph mints for a revision
 * origin and a history row. Two runs of one sequence mint different ones on
 * either path, so they are compared by where each first appears, which keeps
 * every equality between them and nothing else.
 */
const GENERATED_ID = /(?<![\w-])[\w-]{21}(?![\w-])/gu;

/**
 * Written once when the schema is provisioned, before the sequence, and
 * stamped by SQLite's own clock (`CURRENT_TIMESTAMP`), which no fake clock
 * reaches. It is left out of the compared state; a write to it during the
 * sequence would still show in the compared statements.
 */
const INSTALLATION_TABLE = "typegraph_base_schema_versions";

type PgliteFixture = Readonly<{
  client: PGlite;
  pristine: Awaited<ReturnType<typeof readPgliteState>>;
}>;

const pgliteFixtures = new Map<Mode, PgliteFixture>();

async function expectPristinePgliteFixture(
  fixture: PgliteFixture,
): Promise<void> {
  expect(
    await readPgliteState(fixture.client),
    "PGlite fixture differs from its pristine state",
  ).toEqual(fixture.pristine);
}

async function resetPgliteFixture(fixture: PgliteFixture): Promise<void> {
  const { client, pristine } = fixture;
  expect(client.isInTransaction()).toBe(false);
  const tables = Object.keys(pristine)
    .filter((name) => name !== INSTALLATION_TABLE)
    .map((name) => `public."${name.replaceAll('"', '""')}"`);
  await client.exec(
    `TRUNCATE ${tables.join(", ")} RESTART IDENTITY CASCADE; RESET ALL`,
  );
  await expectPristinePgliteFixture(fixture);
}

function canonicalizeGeneratedIds(observation: Observation): Observation {
  const names = new Map<string, string>();
  const rename = (text: string): string =>
    text.replaceAll(GENERATED_ID, (id) => {
      const existing = names.get(id);
      if (existing !== undefined) return existing;
      const name = `<id#${names.size + 1}>`;
      names.set(id, name);
      return name;
    });
  const statements = observation.statements.map((statement) => ({
    sql: statement.sql,
    params: rename(statement.params),
  }));
  const state = Object.fromEntries(
    Object.entries(observation.state)
      .filter(([table]) => table !== INSTALLATION_TABLE)
      .map(([table, rows]) => [
        table,
        rows.map((row) => rename(row)).toSorted(),
      ]),
  );
  return { ...observation, statements, state };
}

async function observe(
  engine: Engine,
  history: boolean,
  mode: Mode,
  sequence: readonly Step[],
): Promise<Observation> {
  // The clock starts at its origin before the database opens: an engine
  // whose server clock follows the process's (PGlite) stamps its own
  // bookkeeping rows from it.
  vi.setSystemTime(CLOCK_ORIGIN);
  const opened = await engine.open(mode);
  seam.mode = mode;
  seam.surfacesHandedOut = 0;
  try {
    const [store] = await createStoreWithSchema(
      graph,
      opened.backend,
      history ? { history: true } : {},
    );
    const statements: SentStatement[] = [];
    const stop = opened.record(statements);
    let run: SequenceRun;
    try {
      run = await runSequence(store, sequence);
    } finally {
      stop();
    }
    return canonicalizeGeneratedIds({
      ...run,
      statements,
      state: await opened.readState(),
      surfacesHandedOut: seam.surfacesHandedOut,
    });
  } finally {
    seam.mode = "reuse";
    await opened.close();
  }
}

/** Every way `reused` differs from `perWrite`; empty when they agree. */
function divergences(reused: Observation, perWrite: Observation): string[] {
  const found: string[] = [];
  if (JSON.stringify(reused.outcomes) !== JSON.stringify(perWrite.outcomes)) {
    found.push(
      `outcomes: reuse ${JSON.stringify(reused.outcomes)} / per-write ${JSON.stringify(perWrite.outcomes)}`,
    );
  }
  const length = Math.max(reused.statements.length, perWrite.statements.length);
  for (let index = 0; index < length; index += 1) {
    const left = reused.statements[index];
    const right = perWrite.statements[index];
    if (left?.sql !== right?.sql || left?.params !== right?.params) {
      found.push(
        `statement ${index}: reuse ${JSON.stringify(left)} / per-write ${JSON.stringify(right)}`,
      );
      break;
    }
  }
  if (reused.statements.length !== perWrite.statements.length) {
    found.push(
      `statement count: reuse ${reused.statements.length} / per-write ${perWrite.statements.length}`,
    );
  }
  const tables = new Set([
    ...Object.keys(reused.state),
    ...Object.keys(perWrite.state),
  ]);
  for (const table of [...tables].toSorted()) {
    const left = JSON.stringify(reused.state[table]);
    const right = JSON.stringify(perWrite.state[table]);
    if (left !== right)
      found.push(`table ${table}: reuse ${left} / per-write ${right}`);
  }
  return found;
}

async function compare(
  engine: Engine,
  history: boolean,
  sequence: readonly Step[],
): Promise<Readonly<{ found: readonly string[]; reused: Observation }>> {
  const reused = await observe(engine, history, "reuse", sequence);
  const perWrite = await observe(engine, history, "per-write", sequence);
  expect(perWrite.surfacesHandedOut).toBe(0);
  return { found: divergences(reused, perWrite), reused };
}

const ENGINES = [SQLITE, PGLITE] as const;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
});

afterEach(async () => {
  vi.useRealTimers();
  seam.mutant = "none";
  seam.previousState = undefined;
  const fixtures = [...pgliteFixtures.values()];
  pgliteFixtures.clear();
  await Promise.all(fixtures.map(({ client }) => client.close()));
});

it("detects an unreset PGlite fixture and a committed rollback marker independently", async () => {
  const sequence: readonly Step[] = [
    { step: "single", op: { op: "createNode", id: "n0", rank: 1 } },
    {
      step: "transaction",
      ops: [{ op: "createNode", id: "n1", rank: 2 }],
      outcome: "rollback",
    },
  ];
  for (const mode of ["reuse", "per-write"] as const) {
    const fresh = await observe(PGLITE, true, mode, sequence);
    expect(fresh.persistedWrites).toBe(1);
    expect(fresh.outcomes[1]).toBe("rolled back [ok]");
    expect(await observe(PGLITE, true, mode, sequence)).toEqual(fresh);
  }
  vi.setSystemTime(CLOCK_ORIGIN);
  const reused = await PGLITE.open("reuse");
  const perWrite = await PGLITE.open("per-write");
  const fixture = requireDefined(pgliteFixtures.get("reuse"));
  const independent = requireDefined(pgliteFixtures.get("per-write"));
  expect(independent.client).not.toBe(fixture.client);
  const [store] = await createStoreWithSchema(graph, reused.backend, {
    history: true,
  });
  const marker = "oracle rollback marker";
  const assertMarkerAbsent = async () => {
    expect(JSON.stringify(await reused.readState())).not.toContain(marker);
  };
  const createMarker = (writer: Writer) =>
    writer.nodes.Page.create({ title: marker, rank: 1 }, { id: "n0" });
  await expect(
    store.transaction(async (tx) => {
      await createMarker(tx);
      throw new RolledBack("rollback");
    }),
  ).rejects.toBeInstanceOf(RolledBack);
  expect(fixture.client.isInTransaction()).toBe(false);
  await assertMarkerAbsent();
  await store.transaction((tx) => createMarker(tx));
  await expect(assertMarkerAbsent()).rejects.toThrow(marker);
  await expect(expectPristinePgliteFixture(fixture)).rejects.toThrow(
    "PGlite fixture differs from its pristine state",
  );
  await expectPristinePgliteFixture(independent);
  await reused.close();
  await perWrite.close();
  const reset = await PGLITE.open("reuse");
  expect(await reset.readState()).toEqual(fixture.pristine);
  await reset.close();
}, 60_000);

describe.each(ENGINES)(
  "surface reuse against its slow path ($label)",
  (engine) => {
    it.each([
      { history: true, label: "history on" },
      { history: false, label: "history off" },
    ])(
      "sends the same statements and leaves the same state as the per-write overlay ($label)",
      async ({ history }) => {
        let transactionsReachingSurface = 0;
        let persistedWrites = 0;
        await fc.assert(
          fc.asyncProperty(sequenceArbitrary, async (sequence) => {
            const { found, reused } = await compare(engine, history, sequence);
            transactionsReachingSurface += reused.surfacesHandedOut;
            persistedWrites += reused.persistedWrites;
            expect(found).toEqual([]);
          }),
          { numRuns: engine.numRuns },
        );
        // The sequences are not all refusals or rolled back: writes persisted.
        expect(persistedWrites).toBeGreaterThan(engine.numRuns);
        // With history on the reused surface must actually have been reached;
        // with it off no surface exists, and both modes are one path.
        expect(transactionsReachingSurface > 0).toBe(history);
      },
      300_000,
    );

    it("detects a collection instruction reporting to the previous transaction", async () => {
      seam.mutant = "leak-issuer-sink";
      const { found } = await compare(engine, true, [
        {
          step: "transaction",
          ops: [{ op: "createNode", id: "n0", rank: 1 }],
          outcome: "commit",
        },
        {
          step: "transaction",
          ops: [{ op: "createNode", id: "n1", rank: 2 }],
          outcome: "commit",
        },
      ]);
      expect(found).toContainEqual(
        expect.stringMatching(/^table typegraph_recorded_nodes: /u),
      );
    }, 60_000);

    it("reports a divergence when a reused view leaks the previous transaction's sink", async () => {
      seam.mutant = "leak-sink";
      // A single create over a deleted node builds a view of its own transaction.
      // Other single writes may commit by themselves and build none.
      const sequence: readonly Step[] = [
        {
          step: "transaction",
          ops: [
            { op: "createNode", id: "n0", rank: 1 },
            { op: "createNode", id: "n1", rank: 2 },
            { op: "deleteNode", id: "n0" },
            { op: "deleteNode", id: "n1" },
          ],
          outcome: "commit",
        },
        { step: "single", op: { op: "createNode", id: "n0", rank: 3 } },
        { step: "single", op: { op: "createNode", id: "n1", rank: 4 } },
      ];
      const { found, reused } = await compare(engine, true, sequence);
      expect(reused.surfacesHandedOut).toBeGreaterThan(0);
      // The second transaction's touches go to the first's closed capture
      // session: its statements and its history rows depart from the slow path.
      expect(found).toContainEqual(expect.stringMatching(/^statement \d+: /u));
      expect(found).toContainEqual(
        expect.stringMatching(/^table typegraph_recorded_nodes: /u),
      );
    }, 60_000);
  },
);
