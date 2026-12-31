/* eslint-disable unicorn/no-null -- null is the public unbounded validFrom sentinel. */
/**
 * Pins specs/RecordedRead.tla: a read pinned to a recorded anchor never returns
 * the history of another graph origin, although the revision numbers of a
 * cleared graph start over and match the anchor's again.
 *
 * The conformance runs hold a real store's read between its statements, where
 * they are handed to the backend, and clear or refill the graph there. The
 * origin is read from the table and the outcome from the public call. The
 * failing controls answer with the origin of before the read.
 */
import { readFileSync } from "node:fs";
import path from "node:path";

import { check, conform, type Observation } from "everystate";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";

import {
  asNodeId,
  createStoreWithSchema,
  defineEdge,
  defineGraph,
  defineNode,
  type GraphBackend,
  type Store,
} from "../../src";
import { deriveBackend } from "../../src/backend/derive-backend";
import { createLocalSqliteBackend } from "../../src/backend/sqlite/local";
import { type RecordedInstant, recordedInstantRevision } from "../../src/core";
import { sql } from "../../src/query/sql-fragment";
import {
  asCompiledReadRowsSql,
  type CompiledRowsSql,
} from "../../src/query/sql-intent";
import { requireDefined } from "../../src/utils/presence";
import { propertyRuns } from "../property/run-budget";

const root = "RecordedRead";
const specs = path.resolve(import.meta.dirname, "../../specs");
const modules = {
  RecordedRead: readFileSync(path.join(specs, "RecordedRead.tla"), "utf8"),
};
const config = readFileSync(path.join(specs, "RecordedRead.cfg"), "utf8");

const INVARIANTS = ["ReadsItsOwnHistory", "RefusalIsTrue"] as const;

/** Each mutant with the invariant that must catch it on its own. */
const MUTANTS = [
  ["an-origin-returns", "ReadsItsOwnHistory"],
  ["an-earlier-origin", "ReadsItsOwnHistory"],
  ["asks-before", "ReadsItsOwnHistory"],
  ["trusts-an-empty-read", "ReadsItsOwnHistory"],
  ["refuses-an-empty-read", "RefusalIsTrue"],
] as const;

describe("RecordedRead", () => {
  it("holds in every reachable state", () => {
    expect(check({ root, modules, config }).result).toMatchObject({
      status: "ok",
      queue: 0,
    });
  });

  it.each(MUTANTS)("%s violates %s", (mutant, invariant) => {
    const others = INVARIANTS.filter((name) => name !== invariant);
    let changed = config.replace('"none"', JSON.stringify(mutant));
    for (const other of others)
      changed = changed.replace(`INVARIANT ${other}`, "");
    expect(check({ root, modules, config: changed }).result).toMatchObject({
      status: "invariant",
      name: invariant,
    });
  });
});

const Item = defineNode("Item", { schema: z.object({ label: z.string() }) });
const linked = defineEdge("linked", { schema: z.object({}) });
const graph = defineGraph({
  id: "recorded_read_spec",
  nodes: { Item: { type: Item } },
  edges: { linked: { type: linked, from: [Item], to: [Item] } },
});
type SpecStore = Store<typeof graph>;

const ITEM = { kind: "Item", id: asNodeId<typeof Item>("item") } as const;
const OTHER = { kind: "Item", id: asNodeId<typeof Item>("other") } as const;
const MISSING = asNodeId<typeof Item>("missing");
const ORIGIN_COLUMN = "__tg_recorded_origin";
const LAST_ORIGIN = 3;

type View = ReturnType<SpecStore["asOfRecorded"]>;

/** A read, what the spec calls its result, and the labels it returned. */
type ReadCase = Readonly<{
  matches: "never" | "row" | "always";
  carries: boolean;
  /** What it sends when nothing happens beside it. */
  actions: readonly string[];
  run: (view: View) => Promise<unknown>;
}>;

const READS = {
  "point read": {
    matches: "row",
    carries: true,
    actions: ["Read"],
    run: async (view) => {
      const node = await view.nodes.Item.getById(ITEM.id);
      return node?.label;
    },
  },
  "point read of nothing": {
    matches: "never",
    carries: true,
    actions: ["Read", "Ask"],
    run: (view) => view.nodes.Item.getById(MISSING),
  },
  scan: {
    matches: "row",
    carries: true,
    actions: ["Read"],
    run: async (view) => {
      const page = await view.nodes.Item.scan();
      return page.data.map((node) => node.label);
    },
  },
  query: {
    matches: "row",
    carries: true,
    actions: ["Read"],
    run: (view) =>
      view
        .query()
        .from("Item", "item")
        .select((fields) => fields.item.label)
        .execute(),
  },
  "query of nothing": {
    matches: "never",
    carries: true,
    actions: ["Read", "Ask"],
    run: (view) =>
      view
        .query()
        .from("Item", "item")
        .whereNode("item", (item) => item.id.eq(MISSING))
        .select((fields) => fields.item.label)
        .execute(),
  },
  "recursive query": {
    matches: "row",
    carries: true,
    actions: ["Read"],
    run: (view) =>
      view
        .query()
        .from("Item", "item")
        .whereNode("item", (item) => item.id.eq(ITEM.id))
        .traverse("linked", "link")
        .recursive({ maxHops: 2 })
        .to("Item", "reached")
        .select((fields) => fields.reached.label)
        .execute(),
  },
  count: {
    matches: "always",
    carries: true,
    actions: ["Read"],
    run: (view) =>
      view
        .query()
        .from("Item", "item")
        .select((fields) => fields.item.label)
        .count(),
  },
  adjacency: {
    matches: "row",
    carries: false,
    actions: ["Read", "ReadMore", "ReadMore", "Ask"],
    run: async (view) => {
      const page = await view.adjacency(ITEM, { edgeKinds: ["linked"] });
      return page.data.length;
    },
  },
} as const satisfies Readonly<Record<string, ReadCase>>;
type ReadName = keyof typeof READS;
const READ_NAMES = Object.keys(READS) as readonly ReadName[];

type Move = "clear" | "refill";
/** `moves[n]` happens before the read's statement `n`. */
type Schedule = Readonly<{
  read: ReadName;
  moves: readonly (readonly Move[])[];
}>;

/** What reaches the store of the origins its statements read. */
type Tampering = "none" | "stale-origin" | "no-carried-origin";

type Run = Readonly<{
  trace: readonly Observation[];
  outcome: "returned" | "refused";
  result: unknown;
}>;

type Row = Record<string, unknown>;

const opened: GraphBackend[] = [];

afterEach(async () => {
  for (const backend of opened.splice(0)) await backend.close();
});

/** Hands every statement of `base` to `around`, with its text and its send. */
function tapReads(
  base: GraphBackend,
  around: (text: string, send: () => Promise<readonly Row[]>) => Promise<Row[]>,
): GraphBackend {
  return deriveBackend(base, {
    execute: async <T>(query: CompiledRowsSql) =>
      (await around(requireDefined(base.compileSql)(query).sql, () =>
        base.execute<Row>(query),
      )) as T[],
    executeRaw: async <T>(text: string, params: readonly unknown[]) =>
      (await around(text, () =>
        requireDefined(base.executeRaw)<Row>(text, params),
      )) as T[],
  });
}

async function exercise(
  schedule: Schedule,
  tampering: Tampering = "none",
): Promise<Run> {
  const { backend } = createLocalSqliteBackend();
  opened.push(backend);
  const [writer] = await createStoreWithSchema(graph, backend, {
    history: true,
  });
  const originsTable = writer.revisionSchema.revisionOriginsTable;
  async function currentOrigin(): Promise<string | undefined> {
    const rows = await backend.execute<Readonly<{ origin: string }>>(
      asCompiledReadRowsSql(
        sql`SELECT origin FROM ${originsTable} WHERE graph_id = ${graph.id}`,
      ),
    );
    return rows[0]?.origin;
  }

  const minted: string[] = [];
  /**
   * Commits the same revisions each time, valid at any time, so that only the
   * origin tells one history from the next.
   */
  async function fill(): Promise<RecordedInstant> {
    const label = `origin ${minted.length + 1}`;
    const validFrom = null;
    await writer.transaction(async (tx) => {
      await tx.nodes.Item.create({ label }, { id: ITEM.id, validFrom });
      await tx.nodes.Item.create({ label }, { id: OTHER.id, validFrom });
      await tx.edges.linked.create(ITEM, OTHER, {}, { validFrom });
    });
    minted.push(requireDefined(await currentOrigin()));
    return requireDefined(await writer.recordedNow());
  }
  const anchor = await fill();

  const readCase: ReadCase = READS[schedule.read];
  const fixed = {
    matches: readCase.matches,
    carries: readCase.carries && tampering !== "no-carried-origin",
  };
  const trace: Observation[] = [];
  let filled = true;
  async function observe(action: string): Promise<void> {
    const origin = await currentOrigin();
    trace.push({
      action,
      state: {
        ...fixed,
        origin: origin === undefined ? 0 : minted.indexOf(origin) + 1,
        minted: minted.length,
        rows: filled ? minted.length : 0,
      },
    });
  }
  async function move(name: Move): Promise<void> {
    if (name === "clear") {
      if (!filled || minted.length === LAST_ORIGIN) return;
      await writer.clear();
      filled = false;
      await observe("Clear");
      return;
    }
    if (filled) return;
    const refilled = await fill();
    // Without this the numbers would tell the histories apart by themselves.
    expect(recordedInstantRevision(refilled)).toBe(
      recordedInstantRevision(anchor),
    );
    filled = true;
    await observe("Refill");
  }

  let statements = 0;
  let reading = true;
  const tapped = tapReads(backend, async (text, send) => {
    if (!reading) return [...(await send())];
    for (const name of schedule.moves[statements] ?? []) await move(name);
    const reads = text.includes("typegraph_recorded_");
    const rows = await send();
    await observe(
      reads ?
        statements === 0 ?
          "Read"
        : "ReadMore"
      : "Ask",
    );
    statements += 1;
    return rows.map((row) => tamper(row, tampering, minted));
  });
  reading = false;
  const [reader] = await createStoreWithSchema(graph, tapped, {
    history: true,
  });
  reading = true;

  const { outcome, result } = await readCase
    .run(reader.asOfRecorded(anchor))
    .then(
      (value: unknown) => ({ outcome: "returned" as const, result: value }),
      (error: unknown) => {
        expect(error).toMatchObject({
          code: "GRAPH_ALLOCATION_OWNER_MISMATCH",
        });
        return { outcome: "refused" as const, result: undefined };
      },
    );
  const last = requireDefined(trace.at(-1));
  return {
    trace: [
      ...trace.slice(0, -1),
      { ...last, state: { ...last.state, read: outcome } },
    ],
    outcome,
    result,
  };
}

function tamper(
  row: Row,
  tampering: Tampering,
  minted: readonly string[],
): Row {
  switch (tampering) {
    case "none": {
      return row;
    }
    case "no-carried-origin": {
      const { [ORIGIN_COLUMN]: _carried, ...rest } = row;
      return rest;
    }
    case "stale-origin": {
      return Object.fromEntries(
        Object.entries(row).map(([name, value]) => [
          name,
          name === ORIGIN_COLUMN || name === "origin" ? minted[0] : value,
        ]),
      );
    }
  }
}

function verdictOf(run: Run): ReturnType<typeof conform> {
  return conform({ root, modules, config, trace: [...run.trace] });
}

function expectConforms(run: Run, schedule: Schedule): void {
  const verdict = verdictOf(run);
  if (verdict.status !== "conforms")
    throw new Error(JSON.stringify({ schedule, run, verdict }));
}

function actionsOf(run: Run): readonly string[] {
  return run.trace.map(({ action }) => action ?? "");
}

/**
 * A schedule the code is known to get wrong, with the defect. Remove an entry
 * together with its fix.
 */
const KNOWN_NONCONFORMANCE: Readonly<Record<string, Schedule>> = {};

const RETIRED: readonly Move[] = ["clear", "refill"];

describe("RecordedRead conformance", () => {
  it.each(READ_NAMES)(
    "sends a %s in as few statements as it can",
    async (read) => {
      const run = await exercise({ read, moves: [] });
      expectConforms(run, { read, moves: [] });
      expect(run.outcome).toBe("returned");
      expect(actionsOf(run)).toEqual(READS[read].actions);
    },
  );

  it.each(READ_NAMES)("refuses a %s of a retired origin", async (read) => {
    for (const moves of [[RETIRED], [["clear"] as const]]) {
      const run = await exercise({ read, moves });
      expectConforms(run, { read, moves });
      expect(run.outcome).toBe("refused");
    }
  });

  // The rows are another origin's, and nothing but the origin says so.
  it.each(READ_NAMES)(
    "rejects a %s judged by an earlier origin",
    async (read) => {
      const run = await exercise({ read, moves: [RETIRED] }, "stale-origin");
      expect(run.outcome).toBe("returned");
      expect(verdictOf(run).status).toBe("mismatch");
    },
  );

  const move = fc.constantFrom<Move>("clear", "refill");
  const schedules = fc.record({
    read: fc.constantFrom(...READ_NAMES),
    moves: fc.array(fc.array(move, { maxLength: 3 }), { maxLength: 4 }),
  });

  it("conforms under generated interleavings", async () => {
    await fc.assert(
      fc.asyncProperty(
        schedules,
        fc.constantFrom<Tampering>("none", "no-carried-origin"),
        async (schedule, tampering) => {
          expectConforms(await exercise(schedule, tampering), schedule);
        },
      ),
      { numRuns: propertyRuns({ ci: 60, local: 150 }) },
    );
  }, 120_000);

  // The statement that asks is the slow path of the origin a row carries.
  it("decides by the carried origin what asking for it decides", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(...READ_NAMES),
        fc.array(move, { maxLength: 4 }),
        async (read, before) => {
          const schedule = { read, moves: [before] };
          const carried = await exercise(schedule);
          const asked = await exercise(schedule, "no-carried-origin");
          expect(carried.outcome).toBe(asked.outcome);
          expect(carried.result).toEqual(asked.result);
        },
      ),
      { numRuns: propertyRuns({ ci: 30, local: 60 }) },
    );
  }, 120_000);

  it("lists every known non-conformance", async () => {
    for (const schedule of Object.values(KNOWN_NONCONFORMANCE))
      expect(verdictOf(await exercise(schedule)).status).toBe("mismatch");
  });
});
