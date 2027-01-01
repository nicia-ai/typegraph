/**
 * Trace conformance of the "replay" role of specs/HistoryErasure.tla, whose
 * model checks and mutants are in `history-erasure.test.ts`: a page of identity
 * history that lost an entry to an erasure says so, wherever the erasure falls
 * among the statements the page is read with.
 *
 * The model's edge is an identity assertion here. Its rows are the recorded
 * versions of the assertions and the entries of the transition log, read from
 * the tables after each commit. The answer is what `transitionsOf()` returns for
 * the subject, whose every change of an assertion has an entry. The failing
 * control hides the floor from the statement that reads it.
 */
import { readFileSync } from "node:fs";
import path from "node:path";

import { conform, type Observation } from "everystate";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";

import {
  asNodeId,
  createStoreWithSchema,
  defineGraph,
  defineNode,
  type GraphBackend,
} from "../../src";
import { deriveBackend } from "../../src/backend/derive-backend";
import { createLocalSqliteBackend } from "../../src/backend/sqlite/local";
import {
  asRecordedInstant,
  createRecordedInstant,
  RECORDED_MAX_REVISION,
  recordedInstantOwner,
  recordedInstantRevision,
  recordedInstantWallTime,
} from "../../src/core/temporal";
import { sql, type SqlFragment } from "../../src/query/sql-fragment";
import {
  asCompiledReadRowsSql,
  type CompiledRowsSql,
} from "../../src/query/sql-intent";
import { requireDefined } from "../../src/utils/presence";
import { completenessReason } from "../identity-history-completeness";
import { propertyRuns } from "../property/run-budget";

const root = "HistoryErasure";
const specs = path.resolve(import.meta.dirname, "../../specs");
const modules = {
  HistoryErasure: readFileSync(path.join(specs, "HistoryErasure.tla"), "utf8"),
};
/** The model bounds the clock to enumerate it; a recorded run needs no bound. */
const config = readFileSync(
  path.join(specs, "HistoryErasure.cfg"),
  "utf8",
).replace("Last = 3 Contents = 2", "Last = 30 Contents = 30");

const Item = defineNode("Item", { schema: z.object({ label: z.string() }) });
const graph = defineGraph({
  id: "history_erasure_replay",
  nodes: { Item: { type: Item } },
  edges: {},
  identity: { sameIdAcrossKinds: "ignore" },
});
const itemId = (id: string) => asNodeId<typeof Item>(id);
const SUBJECT = { kind: "Item", id: itemId("subject") } as const;

const MOVES = ["put", "link", "delete", "other", "erase"] as const;
type Move = (typeof MOVES)[number];
/** One commit before the nth statement of the page. */
type Beside = Readonly<{ before: number; move: Move }>;
type Schedule = Readonly<{
  /** Commits before the page is asked for. */
  setup: readonly Move[];
  /** The range starts after this many of the setup's commits were undone. */
  back: number;
  beside: readonly Beside[];
}>;
type Run = Readonly<{
  trace: readonly Observation[];
  outcome: "bounded" | "erased";
  missed: boolean;
  statements: number;
}>;
type Row = Record<string, unknown>;

const opened: GraphBackend[] = [];
afterEach(async () => {
  for (const backend of opened.splice(0)) await backend.close();
});

async function exercise(schedule: Schedule, hidesFloor = false): Promise<Run> {
  const { backend } = createLocalSqliteBackend();
  opened.push(backend);
  const [writer] = await createStoreWithSchema(graph, backend, {
    history: true,
  });
  const schema = writer.revisionSchema;

  async function revisions(query: SqlFragment): Promise<readonly number[]> {
    const rows = await backend.execute<Readonly<{ revision: number }>>(
      asCompiledReadRowsSql(query),
    );
    return rows.map((row) => row.revision);
  }
  const versionsIn = (table: SqlFragment, where: SqlFragment) =>
    revisions(sql`
      SELECT recorded_from AS revision FROM ${table}
      WHERE graph_id = ${graph.id} AND ${where}
      UNION
      SELECT recorded_to AS revision FROM ${table}
      WHERE graph_id = ${graph.id} AND ${where} AND recorded_to <> ${RECORDED_MAX_REVISION}
    `);
  async function readState() {
    const subject = await writer.nodes.Item.getById(SUBJECT.id);
    const floor = await writer.recordedErasureFloor();
    const edges = [
      ...(await versionsIn(schema.recordedIdentityAssertionsTable, sql`1 = 1`)),
      ...(await revisions(
        sql`SELECT recorded_revision AS revision FROM ${schema.identityTransitionsTable} WHERE graph_id = ${graph.id}`,
      )),
    ];
    return {
      role: "replay",
      clock: recordedInstantRevision(
        requireDefined(await writer.recordedNow()),
      ),
      floor: floor === undefined ? 0 : recordedInstantRevision(floor),
      version: subject?.meta.version ?? 0,
      nodes: await versionsIn(
        schema.recordedNodesTable,
        sql`id = ${SUBJECT.id}`,
      ),
      edges: [...new Set(edges)].toSorted((left, right) => left - right),
      others: await versionsIn(
        schema.recordedNodesTable,
        sql`id <> ${SUBJECT.id}`,
      ),
    };
  }

  const trace: Observation[] = [];
  let state = await writer
    .transaction(async (tx) => {
      await tx.nodes.Item.create({ label: "first" }, { id: SUBJECT.id });
      await tx.nodes.Item.create({ label: "first" }, { id: itemId("other") });
    })
    .then(() => readState());
  trace.push({ state });
  const wasLinked = new Set<number>();
  let linked = false;
  let erased = false;
  let created = 0;

  async function observe(
    action: string,
    params?: readonly unknown[],
    extra: Readonly<Row> = {},
  ): Promise<void> {
    state = await readState();
    trace.push({
      action,
      ...(params === undefined ? {} : { params: [...params] }),
      state: { ...state, ...extra },
    });
  }

  async function move(name: Move): Promise<void> {
    const live = state.version > 0;
    const next = state.clock + 1;
    created += 1;
    const other = itemId(`other-${String(created)}`);
    switch (name) {
      case "put": {
        const label = `put at ${String(next)}`;
        await (live ?
          writer.nodes.Item.update(SUBJECT.id, { label })
        : writer.nodes.Item.create({ label }, { id: SUBJECT.id }));
        await observe("Write", ["put", false, false]);
        return;
      }
      case "other": {
        await writer.nodes.Item.create({ label: "other" }, { id: other });
        await observe("Write", ["keep", false, true]);
        return;
      }
      case "link": {
        if (!live) return;
        await writer.transaction(async (tx) => {
          await tx.nodes.Item.create({ label: "other" }, { id: other });
          await tx.identity.assertSame(SUBJECT, { kind: "Item", id: other });
        });
        linked = true;
        wasLinked.add(next);
        await observe("Write", ["keep", true, true]);
        return;
      }
      case "delete": {
        if (!live) return;
        await writer.nodes.Item.hardDelete(SUBJECT.id);
        if (linked) wasLinked.add(next);
        linked = false;
        await observe("Write", ["delete", false, false]);
        return;
      }
      case "erase": {
        if (erased) return;
        erased = true;
        const before = state;
        const { subjects } = await writer.erase([SUBJECT]);
        for (const action of ["EraseLock", "EraseFind"])
          trace.push({ action, state: { ...before } });
        expect(subjects.found).toBe(1);
        if (linked) wasLinked.add(next);
        linked = false;
        await observe("EraseCommit", [false]);
        return;
      }
    }
  }

  const clocks = [state.clock];
  for (const name of schedule.setup) {
    await move(name);
    clocks.push(state.clock);
  }
  const since = requireDefined(
    clocks[Math.max(0, clocks.length - 1 - schedule.back)],
  );
  const seen = state.clock;

  let statements = 0;
  let reading = false;
  async function beforeStatement(text: string): Promise<void> {
    // The floor is read by the statement that reads the log's other cuts, last.
    const judges = text.includes("restored_pruned_before_revision");
    if (judges) await observe("ReplayRead");
    for (const entry of schedule.beside)
      if (entry.before === statements) await move(entry.move);
    statements += 1;
  }
  const tapped = deriveBackend(backend, {
    execute: async <T>(query: CompiledRowsSql) => {
      if (!reading) return backend.execute<T>(query);
      reading = false;
      const text = requireDefined(backend.compileSql)(query).sql;
      await beforeStatement(text);
      const rows = await backend.execute<Row>(query);
      reading = true;
      return rows.map((row) =>
        hidesFloor && "erasure_floor" in row ?
          { ...row, erasure_floor: undefined }
        : row,
      ) as T[];
    },
  });
  const [reader] = await createStoreWithSchema(graph, tapped, {
    history: true,
  });
  const now = requireDefined(await reader.recordedNow());
  trace.push({ action: "ReplayOpen", state: { ...state, since, seen } });
  reading = true;
  const page = await reader.identity.transitionsOf(SUBJECT, {
    fromRecorded: createRecordedInstant(
      since + 1,
      recordedInstantWallTime(now),
      recordedInstantOwner(now),
    ),
  });
  reading = false;

  const outcome =
    completenessReason(page, "erased") === undefined ? "bounded" : "erased";
  const names = page.transitions.some(
    (transition) =>
      recordedInstantRevision(asRecordedInstant(transition.recorded)) > since,
  );
  const missed =
    !names &&
    [...wasLinked].some((revision) => revision > since && revision <= seen);
  await observe("ReplayFloor", undefined, {
    step: outcome,
    ...(outcome === "bounded" ? { missed } : {}),
  });
  return { trace, outcome, missed, statements };
}

const verdictOf = (run: Run) =>
  conform({ root, modules, config, trace: [...run.trace], stutter: true });

function expectConforms(run: Run, schedule: Schedule): void {
  const verdict = verdictOf(run);
  if (verdict.status !== "conforms")
    throw new Error(JSON.stringify({ schedule, run, verdict }, undefined, 1));
  expect(run.outcome === "bounded" && run.missed).toBe(false);
}

/**
 * A schedule the code is known to get wrong, with the defect. Remove an entry
 * together with its fix.
 */
const KNOWN_NONCONFORMANCE: Readonly<Record<string, Schedule>> = {};

describe("HistoryErasure conformance of identity replay", () => {
  it("is whole from any start when nothing was erased", async () => {
    for (let back = 0; back <= 3; back += 1) {
      const schedule = {
        setup: ["link", "put", "link"],
        back,
        beside: [],
      } as const;
      const run = await exercise(schedule);
      expectConforms(run, schedule);
      expect(run.outcome).toBe("bounded");
    }
  });

  // The erasing revision lost its entry as well, so only a later start is whole.
  it.each([
    ["live", ["link", "erase", "other"]],
    ["deleted earlier", ["link", "delete", "erase", "other"]],
  ] as const)(
    "is whole only after the erasure of a %s subject",
    async (_name, setup) => {
      for (let back = 0; back <= setup.length; back += 1) {
        const schedule = { setup, back, beside: [] };
        const run = await exercise(schedule);
        expectConforms(run, schedule);
        expect(run.outcome).toBe(back <= 1 ? "bounded" : "erased");
      }
    },
  );

  it("reports an erasure that falls before any of its statements", async () => {
    const setup = ["link", "link"] as const;
    const { statements } = await exercise({ setup, back: 2, beside: [] });
    expect(statements).toBeGreaterThan(3);
    for (let before = 0; before < statements; before += 1) {
      const schedule = {
        setup,
        back: 2,
        beside: [{ before, move: "erase" }],
      } as const;
      const run = await exercise(schedule);
      expectConforms(run, schedule);
      expect(run.outcome).toBe("erased");
    }
  });

  it("rejects a page that does not see the floor", async () => {
    const run = await exercise(
      { setup: ["link", "erase"], back: 2, beside: [] },
      true,
    );
    expect(run.outcome).toBe("bounded");
    expect(verdictOf(run).status).not.toBe("conforms");
  });

  it("conforms under generated interleavings", async () => {
    const move = fc.constantFrom(...MOVES);
    await fc.assert(
      fc.asyncProperty(
        fc.record({
          setup: fc.array(move, { maxLength: 4 }),
          back: fc.nat({ max: 4 }),
          beside: fc.array(fc.record({ before: fc.nat({ max: 20 }), move }), {
            maxLength: 3,
          }),
        }),
        async (schedule) => {
          expectConforms(await exercise(schedule), schedule);
        },
      ),
      { numRuns: propertyRuns({ ci: 60, local: 150 }) },
    );
  }, 180_000);

  it("lists every known non-conformance", async () => {
    for (const schedule of Object.values(KNOWN_NONCONFORMANCE))
      expect(verdictOf(await exercise(schedule)).status).not.toBe("conforms");
  });
});
