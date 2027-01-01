/**
 * Pins specs/HistoryErasure.tla: an erasure takes a subject's recorded history,
 * and no consumer of that history mistakes the gap for "nothing changed" or for
 * an entity that never existed. And a merge's commit writes over no row that its
 * plan has not read: the erased subject may have a successor at the same version.
 *
 * The conformance runs hold a real store's consumer between its statements,
 * where they are handed to the backend, and commit writes and erasures there.
 * The graph's state is read from the tables after each commit and the outcome
 * from the public call. The failing controls hide the floor, or the consumer's
 * later reading of it, or show the commit the row the plan read. The erasure is
 * `store.erase()`, except in two cases it does not have: a store without
 * history, and a commit that leaves another subject's row at the erasing
 * revision. `tests/erase-recorded-history.ts` follows the spec's transaction
 * there. The replay of identity history has its conformance runs in
 * `history-erasure-replay.test.ts`.
 */
import { readFileSync } from "node:fs";
import path from "node:path";

import { check, conform, type Observation } from "everystate";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";

import {
  asEdgeId,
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
import type { EngineRevision, LineageDelta } from "../../src/backend/types";
import {
  asRecordedInstant,
  RECORDED_MAX_REVISION,
  recordedInstantRevision,
} from "../../src/core/temporal";
import {
  ReadSetChangedError,
  ReadSetUnverifiableError,
} from "../../src/errors";
import {
  applyMergePlan,
  branch,
  type GraphBranch,
  isErr,
  mergeIncremental,
  planMerge,
  planMergeIncremental,
  unwrap,
} from "../../src/graph-merge";
import {
  BaseVersionMismatchError,
  StaleMergePlanError,
} from "../../src/graph-merge/errors";
import { resolveRevisionChangesTableName } from "../../src/query/compiler/schema";
import { sql, type SqlFragment } from "../../src/query/sql-fragment";
import {
  asCompiledReadRowsSql,
  type CompiledRowsSql,
} from "../../src/query/sql-intent";
import { requireDefined } from "../../src/utils/presence";
import { eraseRecordedHistory } from "../erase-recorded-history";
import { propertyRuns } from "../property/run-budget";

const root = "HistoryErasure";
const specs = path.resolve(import.meta.dirname, "../../specs");
const modules = {
  HistoryErasure: readFileSync(path.join(specs, "HistoryErasure.tla"), "utf8"),
};
const config = readFileSync(path.join(specs, "HistoryErasure.cfg"), "utf8");
const CHECK_TIMEOUT_MS = 180_000;

const INVARIANTS = [
  "NoSilentOmission",
  "NoResurrection",
  "NoLostWrite",
  "ReportIsTrue",
  "CompleteFromTheFloor",
] as const;

/** Each mutant with the invariant that must catch it on its own. */
const MUTANTS = [
  ["raises-no-floor", "NoResurrection"],
  ["floor-below-the-revision", "NoSilentOmission"],
  ["keeps-the-revision", "NoResurrection"],
  ["finds-before-the-lock", "ReportIsTrue"],
  ["erases-by-entity", "ReportIsTrue"],
  ["refuses-the-floor-itself", "CompleteFromTheFloor"],
  ["checks-before-the-last", "NoSilentOmission"],
  ["one-statement-carries", "NoSilentOmission"],
  ["trusts-another-origin", "NoSilentOmission"],
  ["fence-ignores-the-floor", "NoSilentOmission"],
  ["plan-ignores-the-floor", "NoResurrection"],
  ["commit-ignores-the-floor", "NoResurrection"],
  ["saved-plan-is-unfenced", "NoResurrection"],
  ["commit-trusts-the-version", "NoLostWrite"],
  ["commit-ignores-an-absent-row", "NoLostWrite"],
  ["replay-judges-first", "NoSilentOmission"],
  ["replay-trusts-the-erasing-revision", "NoSilentOmission"],
] as const;

describe("HistoryErasure", () => {
  it(
    "holds in every reachable state",
    () => {
      expect(check({ root, modules, config }).result).toMatchObject({
        status: "ok",
        queue: 0,
      });
    },
    CHECK_TIMEOUT_MS,
  );

  it.each(MUTANTS)(
    "%s violates %s",
    (mutant, invariant) => {
      const others = INVARIANTS.filter((name) => name !== invariant);
      let changed = config.replace('"none"', JSON.stringify(mutant));
      for (const other of others)
        changed = changed.replace(`INVARIANT ${other}`, "");
      expect(check({ root, modules, config: changed }).result).toMatchObject({
        status: "invariant",
        name: invariant,
      });
    },
    CHECK_TIMEOUT_MS,
  );

  // The one rule no invariant states: everybody who waits is let in.
  it("nothing-keeps-the-lock deadlocks", () => {
    const changed = config.replace('"none"', '"nothing-keeps-the-lock"');
    expect(check({ root, modules, config: changed }).result).toMatchObject({
      status: "deadlock",
    });
  });
});

const Item = defineNode("Item", { schema: z.object({ label: z.string() }) });
const linked = defineEdge("linked", {
  schema: z.object({ label: z.string() }),
});
const graph = defineGraph({
  id: "history_erasure_spec",
  nodes: { Item: { type: Item, onDelete: "cascade" } },
  edges: { linked: { type: linked, from: [Item], to: [Item] } },
});
type SpecStore = Store<typeof graph>;

const SUBJECT = { kind: "Item", id: asNodeId<typeof Item>("subject") } as const;
const LINK = asEdgeId<typeof linked>("link");
/** What the subject holds at first. */
const FIRST_LABEL = "first";
const BRANCH_LABEL = "from the branch";

const ROLES = [
  "reader",
  "journal",
  "fence",
  "incremental",
  "saved",
  "snapshot",
] as const;
type Role = (typeof ROLES)[number];

const MOVES = [
  "put",
  "putFirst",
  "link",
  "delete",
  "other",
  "putWithOther",
  "erase",
  "eraseWithOther",
  "clear",
] as const;
type Move = (typeof MOVES)[number];

/** One commit beside the consumer, before the nth statement it sends. */
type Beside = Readonly<{ before: number; move: Move }>;
type Schedule = Readonly<{
  role: Role;
  /** Commits before the consumer begins. */
  setup: readonly Move[];
  /** The anchor: this many of the setup's commits back. */
  back: number;
  beside: readonly Beside[];
}>;

/**
 * "hidden-floor" strips the floor from every statement the consumer sends;
 * "first-floor" lets only the first statement that carries one keep it.
 * "planned-row" shows the commit's check the subject as the plan read it.
 */
type Tampering = "none" | "hidden-floor" | "first-floor" | "planned-row";

type GraphState = Readonly<{
  clock: number;
  floor: number;
  version: number;
  /** What a merge's subject holds, as the revision that put it there. */
  holds?: number;
  nodes: readonly number[];
  edges: readonly number[];
  others: readonly number[];
}>;
type Run = Readonly<{
  trace: readonly Observation[];
  outcome: "bounded" | "unbounded" | "merged" | "refused";
  missed: boolean;
  /** How many statements and transactions the consumer sent. */
  statements: number;
}>;
type Row = Record<string, unknown>;

const opened: GraphBackend[] = [];

afterEach(async () => {
  for (const backend of opened.splice(0)) await backend.close();
});

function openBackend(): GraphBackend {
  const { backend } = createLocalSqliteBackend();
  opened.push(backend);
  return backend;
}

/** The setup each role's anchor is minted in, before the consumer begins. */
const isReader = (role: Role) => role === "reader" || role === "journal";

/** An erasure comes once, as in the model. */
function admissible(moves: readonly Move[], role: Role): readonly Move[] {
  let erased = false;
  let cleared = false;
  return moves.filter((move) => {
    if (move === "erase" || move === "eraseWithOther") {
      if (erased || cleared) return false;
      erased = true;
    }
    if (move === "clear") {
      if (cleared || !isReader(role)) return false;
      cleared = true;
    }
    return true;
  });
}

/** The model's number for a label: the revision that put it there, 0 for no row. */
function contentOf(label: string | undefined): number {
  if (label === undefined) return 0;
  return label === FIRST_LABEL ? 1 : Number(label.replace("put at ", ""));
}

/** Erases the subject, and returns the revision if there was one to erase. */
async function eraseSubject(store: SpecStore): Promise<number | undefined> {
  const { floor, subjects } = await store.erase([SUBJECT]);
  return subjects.found === 0 || floor === undefined ?
      undefined
    : recordedInstantRevision(floor);
}

async function exercise(
  schedule: Schedule,
  tampering: Tampering = "none",
): Promise<Run> {
  const { role } = schedule;
  const all = admissible(
    [...schedule.setup, ...schedule.beside.map(({ move }) => move)],
    role,
  );
  // The moves that stay, in order; a dropped one leaves the others in place.
  const remaining = [...all];
  const keep = (move: Move) => {
    if (remaining[0] !== move) return false;
    remaining.shift();
    return true;
  };
  const setup = schedule.setup.filter((move) => keep(move));
  const beside = schedule.beside.filter(({ move }) => keep(move));

  const backend = openBackend();
  const storeOptions =
    role === "journal" ?
      ({ revisionTracking: true } as const)
    : ({ history: true } as const);
  const [writer] = (await createStoreWithSchema(
    graph,
    backend,
    storeOptions,
  )) as readonly [SpecStore, ...unknown[]];
  const schema = writer.revisionSchema;

  async function revisions(query: SqlFragment): Promise<readonly number[]> {
    const rows = await backend.execute<Readonly<{ revision: number }>>(
      asCompiledReadRowsSql(query),
    );
    return [...new Set(rows.map((row) => row.revision))].toSorted(
      (left, right) => left - right,
    );
  }
  /** The revisions at which one relation holds a row that `where` selects. */
  function recordedRevisions(table: SqlFragment, where: SqlFragment) {
    return revisions(sql`
      SELECT recorded_from AS revision FROM ${table}
      WHERE graph_id = ${graph.id} AND ${where}
      UNION
      SELECT recorded_to AS revision FROM ${table}
      WHERE graph_id = ${graph.id} AND ${where} AND recorded_to <> ${RECORDED_MAX_REVISION}
    `);
  }
  const journal = sql.identifier(
    resolveRevisionChangesTableName(schema.tables),
  );
  function journalRevisions(where: SqlFragment) {
    return revisions(
      sql`SELECT revision FROM ${journal} WHERE graph_id = ${graph.id} AND ${where}`,
    );
  }
  async function readState(): Promise<GraphState> {
    const [clock] = await backend.execute<
      Readonly<{ revision: number; erasure_floor: string | null }>
    >(
      asCompiledReadRowsSql(
        sql`SELECT revision, erasure_floor FROM ${schema.recordedClockTable} WHERE graph_id = ${graph.id}`,
      ),
    );
    const subject = await writer.nodes.Item.getById(SUBJECT.id);
    const floor = clock?.erasure_floor ?? undefined;
    return {
      clock: clock?.revision ?? 0,
      floor:
        floor === undefined ? 0 : (
          recordedInstantRevision(asRecordedInstant(floor))
        ),
      version: subject?.meta.version ?? 0,
      ...(isReader(role) || role === "fence" ?
        {}
      : { holds: contentOf(subject?.label) }),
      ...(role === "journal" ?
        {
          nodes: await journalRevisions(
            sql`entity = 'node' AND id = ${SUBJECT.id}`,
          ),
          edges: await journalRevisions(sql`entity = 'edge'`),
          others: await journalRevisions(
            sql`entity = 'node' AND id <> ${SUBJECT.id}`,
          ),
        }
      : {
          nodes: await recordedRevisions(
            schema.recordedNodesTable,
            sql`id = ${SUBJECT.id}`,
          ),
          edges: await recordedRevisions(schema.recordedEdgesTable, sql`1 = 1`),
          others: await recordedRevisions(
            schema.recordedNodesTable,
            sql`id <> ${SUBJECT.id}`,
          ),
        }),
    };
  }

  const trace: Observation[] = [];
  /** The reader's answer is decided; what comes after cannot change it. */
  let answered = false;
  let state: GraphState | undefined;
  /** The revisions at which the subject and its edge changed, erased or not. */
  const wasNode = new Set<number>();
  const wasEdge = new Set<number>();
  let hasEdge = false;
  async function observe(
    action: string,
    params?: readonly unknown[],
  ): Promise<GraphState> {
    state = await readState();
    trace.push({
      action,
      ...(params === undefined ? {} : { params: [...params] }),
      state: { role, ...state },
    });
    return state;
  }

  let created = 0;
  async function createOther(
    target: Pick<SpecStore, "nodes">,
  ): Promise<string> {
    created += 1;
    const id = `other-${created}`;
    await target.nodes.Item.create(
      { label: id },
      { id: asNodeId<typeof Item>(id) },
    );
    return id;
  }

  await writer.transaction(async (tx) => {
    await tx.nodes.Item.create({ label: FIRST_LABEL }, { id: SUBJECT.id });
    await createOther(tx);
  });
  // A row holds its valid time too, so putting the first one back states it.
  const first = requireDefined(await writer.nodes.Item.getById(SUBJECT.id));
  const validFrom = requireDefined(first.meta.validFrom);
  wasNode.add(1);
  state = await readState();
  trace.push({ state: { role, ...state } });

  async function move(name: Move): Promise<void> {
    if (answered) return;
    const before = requireDefined(state);
    const live = before.version > 0;
    const next = before.clock + 1;
    switch (name) {
      case "put":
      case "putFirst":
      case "putWithOther": {
        const other = name === "putWithOther";
        await writer.transaction(async (tx) => {
          const label = name === "putFirst" ? FIRST_LABEL : `put at ${next}`;
          await (live ?
            tx.nodes.Item.update(SUBJECT.id, { label })
          : tx.nodes.Item.create(
              { label },
              {
                id: SUBJECT.id,
                ...(name === "putFirst" ? { validFrom } : {}),
              },
            ));
          if (other) await createOther(tx);
        });
        wasNode.add(next);
        await observe("Write", ["put", false, other]);
        return;
      }
      case "other": {
        await createOther(writer);
        await observe("Write", ["keep", false, true]);
        return;
      }
      case "link": {
        if (!live) return;
        const label = `linked at ${next}`;
        if (hasEdge) {
          await writer.edges.linked.update(LINK, { label });
          await observe("Write", ["keep", true, false]);
        } else {
          await writer.transaction(async (tx) => {
            const id = await createOther(tx);
            await tx.edges.linked.create(
              SUBJECT,
              { kind: "Item", id: asNodeId<typeof Item>(id) },
              { label },
              { id: LINK },
            );
          });
          await observe("Write", ["keep", true, true]);
        }
        hasEdge = true;
        wasEdge.add(next);
        return;
      }
      case "delete": {
        if (!live) return;
        await writer.nodes.Item.hardDelete(SUBJECT.id);
        wasNode.add(next);
        if (hasEdge) wasEdge.add(next);
        hasEdge = false;
        await observe("Write", ["delete", false, false]);
        return;
      }
      case "erase":
      case "eraseWithOther": {
        const other = name === "eraseWithOther";
        const revision =
          other || role === "journal" ?
            await eraseRecordedHistory(writer, backend, SUBJECT, {
              deletedEdges: [LINK],
              // The first other node has no edge, so nothing dangles.
              ...(other ? { alsoDelete: { kind: "Item", id: "other-1" } } : {}),
            })
          : await eraseSubject(writer);
        // Either takes the lock and reads before it writes, and nothing it did
        // is visible until it commits.
        for (const action of ["EraseLock", "EraseFind"])
          trace.push({ action, state: { ...before } });
        if (revision === undefined) {
          await observe("EraseNothing");
          return;
        }
        if (live) wasNode.add(revision);
        if (hasEdge) wasEdge.add(revision);
        hasEdge = false;
        await observe("EraseCommit", [other]);
        return;
      }
      case "clear": {
        await writer.clear();
        hasEdge = false;
        await observe("Clear");
        return;
      }
    }
  }

  const tokens: EngineRevision[] = [
    requireDefined(await writer.lineageRevisionNow()),
  ];
  for (const name of setup) {
    await move(name);
    // A cleared graph mints anchors of its own; the model follows the first.
    if (name !== "clear")
      tokens.push(requireDefined(await writer.lineageRevisionNow()));
  }
  const firstClear = setup.indexOf("clear");
  const anchors = firstClear === -1 ? tokens : tokens.slice(0, firstClear + 1);
  const anchorIndex = Math.max(0, anchors.length - 1 - schedule.back);
  const anchor = requireDefined(anchors[anchorIndex]);
  const since = tokenRevision(anchor);

  let statements = 0;
  let consuming = false;
  let floorsSeen = 0;
  async function beforeStatement(): Promise<void> {
    if (!consuming) return;
    consuming = false;
    for (const { before, move: name } of beside)
      if (before === statements) {
        observePlanReads();
        await move(name);
      }
    statements += 1;
    consuming = true;
  }
  function tamper(rows: readonly Row[]): Row[] {
    const carries = rows.some((row) => "history_erasure_floor" in row);
    if (carries) floorsSeen += 1;
    const hides =
      carries &&
      (tampering === "hidden-floor" ||
        (tampering === "first-floor" && floorsSeen > 1));
    return rows.map((row) =>
      hides ? { ...row, history_erasure_floor: undefined } : row,
    );
  }
  /** What the consumer's statement is in the model, when it is one. */
  async function afterStatement(text: string): Promise<void> {
    if (!consuming) return;
    consuming = false;
    if (isReader(role)) await observeReader(text);
    else if (role !== "fence") await observePlan(text);
    consuming = true;
  }
  /** The states a plan noted the target's revision in, and judged its fork in. */
  const plan: {
    fenced?: GraphState;
    opened?: GraphState;
    read?: true;
    locked?: true;
  } = {};
  /** The fork point, and whether the plan's first check refuses it. */
  let forkedAt = 0;
  const refusedAtOnce = (): boolean =>
    plan.opened !== undefined &&
    (role === "snapshot" ?
      plan.opened.clock !== forkedAt
    : plan.opened.floor > forkedAt);
  /**
   * The plan's reads of its ancestor and of the target. Nothing but a move can
   * change what they see, and a planner that a move falls into refuses, so they
   * are recorded before the first move, or before the commit.
   */
  function observePlanReads(): void {
    if (plan.opened === undefined || plan.read === true || refusedAtOnce())
      return;
    plan.read = true;
    for (const action of ["PlanAncestor", "PlanTarget"])
      trace.push({ action, state: { ...state } });
  }
  async function observePlan(text: string): Promise<void> {
    if (!text.includes("clock_graph_id")) return;
    const judges =
      role === "snapshot" || text.includes("history_erasure_floor");
    if (plan.fenced === undefined) plan.fenced = await observe("PlanFence");
    else if (plan.opened === undefined && judges)
      plan.opened = await observe("PlanOpen");
  }
  async function observeReader(text: string): Promise<void> {
    const action =
      text.includes("clock_graph_id") ? "ReaderOpen"
      : role === "journal" && text.includes("all_complete") ? "JournalRead"
      : text.includes("lineage_evidenced_revisions") ? "ReaderCount"
      : text.includes("history_erasure_floor") ? "ReaderKeys"
      : undefined;
    if (action === undefined || answered) return;
    const after = await observe(action);
    if (action === "ReaderOpen")
      Object.assign(requireDefined(trace.at(-1)?.state), { since });
    // The reader sends its key statements together. What the first one decides
    // the others cannot change.
    answered =
      action === "ReaderKeys" && (after.floor > since || after.clock < since);
  }
  /** One statement at a time, also when the consumer sends several together. */
  let sending: Promise<unknown> = Promise.resolve();
  const tapped = deriveBackend(backend, {
    execute: async <T>(query: CompiledRowsSql) => {
      const sent = sending.then(async () => {
        await beforeStatement();
        const rows = tamper(await backend.execute<Row>(query));
        await afterStatement(requireDefined(backend.compileSql)(query).sql);
        return rows as T[];
      });
      sending = Promise.allSettled([sent]);
      return sent;
    },
    transaction: async (run, options) => {
      if (consuming) observePlanReads();
      let shown =
        tampering === "planned-row" && consuming ?
          [await backend.getNode(graph.id, SUBJECT.kind, SUBJECT.id)]
        : undefined;
      await beforeStatement();
      if (consuming) {
        plan.locked = true;
        trace.push({ action: "ConsumerLock", state: { ...state } });
      }
      const resume = consuming;
      consuming = false;
      try {
        return await backend.transaction(
          (transaction) =>
            run(
              deriveBackend(transaction, {
                execute: async <T>(query: CompiledRowsSql) =>
                  tamper(await transaction.execute<Row>(query)) as T[],
                ...(shown === undefined || transaction.getNodes === undefined ?
                  {}
                : {
                    getNodes: async (graphId, kind, ids) => {
                      if (shown === undefined)
                        return requireDefined(transaction.getNodes)(
                          graphId,
                          kind,
                          ids,
                        );
                      const [row] = shown;
                      shown = undefined;
                      return row === undefined ? [] : [row];
                    },
                  }),
              }),
            ),
          options,
        );
      } finally {
        consuming = resume;
      }
    },
  });
  const [consumer] = (await createStoreWithSchema(
    graph,
    tapped,
    storeOptions,
  )) as readonly [SpecStore, ...unknown[]];

  /** A change of the subject in the span that the answer does not name. */
  function omits(
    answer: Readonly<{ node: boolean; edge: boolean }>,
    upTo: number,
  ): boolean {
    const inSpan = (revision: number) => revision > since && revision <= upTo;
    return (
      (!answer.node && [...wasNode].some((revision) => inSpan(revision))) ||
      (!answer.edge && [...wasEdge].some((revision) => inSpan(revision)))
    );
  }
  /** Completes the last observation with what the public call returned. */
  function finish(
    outcome: Run["outcome"],
    final: Readonly<Record<string, unknown>>,
    missed = false,
  ): Run {
    const last = requireDefined(trace.pop());
    trace.push({ ...last, state: { ...last.state, ...final } });
    return { trace, outcome, missed, statements };
  }

  if (isReader(role)) {
    consuming = true;
    const delta: LineageDelta = await consumer.changesSince(anchor);
    consuming = false;
    const opening = requireDefined(
      trace.findLast(({ action }) => action === "ReaderOpen"),
    );
    const seen = Number(opening.state?.["clock"]);
    if (delta.kind === "unbounded") {
      const last = requireDefined(trace.at(-1)?.state);
      const erased =
        Number(last["floor"]) > since && trace.at(-1)?.action !== "ReaderCount";
      return finish("unbounded", {
        since,
        step: erased ? "erased" : "unbounded",
      });
    }
    const missed = omits(
      {
        node: delta.nodes.some(({ id }) => id === SUBJECT.id),
        edge: delta.edges.length > 0,
      },
      seen,
    );
    return finish("bounded", { since, step: "bounded", missed }, missed);
  }

  if (role === "fence") {
    consuming = true;
    const answer = await consumer
      .transaction((tx) => tx.assertUnchangedSince(anchor, [{ graph: true }]))
      .then(
        () => ({ node: false, edge: false }),
        (error: unknown) => {
          if (error instanceof ReadSetUnverifiableError) return;
          if (!(error instanceof ReadSetChangedError)) throw error;
          const [change] = error.details.changes;
          return {
            node: (change?.nodes ?? []).some(({ id }) => id === SUBJECT.id),
            edge: (change?.edges ?? []).length > 0,
          };
        },
      );
    consuming = false;
    const last = await observe("FenceDecide");
    if (answer === undefined) {
      return finish("unbounded", {
        since,
        step: last.floor > since ? "erased" : "unbounded",
      });
    }
    const missed = omits(answer, last.clock);
    return finish("bounded", { since, step: "bounded", missed }, missed);
  }

  // A branch is cut from the target as the setup left it, and edits the subject.
  if (requireDefined(state).version === 0) await move("put");
  const recorded = requireDefined(await writer.recordedNow());
  const fork: GraphBranch<typeof graph> = unwrap(
    await branch(writer, () => Promise.resolve(openBackend())),
  );
  await fork.store.nodes.Item.update(SUBJECT.id, { label: BRANCH_LABEL });
  await observe("Fork");
  forkedAt = recordedInstantRevision(recorded);
  const forkPoint = { recorded, base: fork.base };
  const branches = [fork];

  consuming = true;
  const merge = async () => {
    switch (role) {
      case "incremental": {
        return mergeIncremental({ forkPoint, target: consumer, branches });
      }
      case "saved": {
        const plan = await planMergeIncremental({
          forkPoint,
          target: consumer,
          branches,
        });
        return isErr(plan) ? plan : applyMergePlan(consumer, plan.data);
      }
      case "snapshot": {
        const plan = await planMerge(consumer, branches);
        return isErr(plan) ? plan : applyMergePlan(consumer, plan.data);
      }
    }
  };
  const result = await merge();
  consuming = false;
  if (isErr(result)) {
    if (
      !(result.error instanceof BaseVersionMismatchError) &&
      !(result.error instanceof StaleMergePlanError)
    )
      throw result.error;
    await observe(plan.locked === true ? "MergeRefuse" : "PlanRefuse");
    // A refusal at the plan's first check ends it before whatever came after.
    if (refusedAtOnce()) trace.splice(-1, 1, { state: { ...state } });
    const last = requireDefined(trace.pop());
    trace.push({ ...last, state: { ...last.state, step: "refused" } });
    return { trace, outcome: "refused", missed: false, statements };
  }
  const planned = requireDefined(state);
  const { holds: _holds, ...merged } = await readState();
  // What the merged row holds ends the behaviour, so nothing depends on it.
  const wrote = (revisions: readonly number[]) =>
    merged.clock > planned.clock && revisions.includes(merged.clock);
  const removed = merged.version === 0;
  trace.push({
    action: "MergeCommit",
    params: [
      wrote(merged.nodes) ?
        removed ? "delete"
        : "put"
      : "keep",
      wrote(merged.edges) && !(removed && wrote(merged.nodes)),
      wrote(merged.others),
    ],
    state: { role, ...merged },
  });
  return finish("merged", { step: "merged" });
}

/** The clock's revision in a lineage token, 0 for the genesis one. */
function tokenRevision(token: EngineRevision): number {
  const instant = token.slice(token.indexOf(":") + 1);
  return instant.includes("genesis") ? 0 : (
      recordedInstantRevision(asRecordedInstant(instant))
    );
}

/** The model bounds the clock to enumerate it; a recorded run needs no bound. */
const conformanceConfig = config.replace(
  "Last = 3 Contents = 2",
  "Last = 30 Contents = 30",
);
function verdictOf(run: Run): ReturnType<typeof conform> {
  return conform({
    root,
    modules,
    config: conformanceConfig,
    trace: [...run.trace],
    stutter: true,
  });
}

function expectConforms(run: Run, schedule: Schedule): void {
  const verdict = verdictOf(run);
  if (verdict.status !== "conforms")
    throw new Error(JSON.stringify({ schedule, run, verdict }, undefined, 1));
  expect(run.missed).toBe(false);
}

const scheduleOf = (
  role: Role,
  setup: readonly Move[],
  beside: readonly Beside[] = [],
  back = 0,
): Schedule => ({ role, setup, back, beside });

/**
 * A schedule the code is known to get wrong, with the defect. Remove an entry
 * together with its fix.
 */
const KNOWN_NONCONFORMANCE: Readonly<Record<string, Schedule>> = {};

describe("HistoryErasure conformance", { timeout: CHECK_TIMEOUT_MS }, () => {
  it.each(ROLES)("lets a %s work when nothing was erased", async (role) => {
    const schedule = scheduleOf(role, ["link", "put", "other"], [], 2);
    const run = await exercise(schedule);
    expectConforms(run, schedule);
    expect(run.outcome).toBe(
      isReader(role) || role === "fence" ? "bounded" : "merged",
    );
  });

  it.each(["reader", "journal", "fence"] as const)(
    "answers a %s anchored at the floor, and none below it",
    async (role) => {
      const setup = ["putWithOther", "eraseWithOther", "other"] as const;
      for (const [back, outcome] of [
        [1, "bounded"],
        [2, "unbounded"],
      ] as const) {
        const schedule = scheduleOf(role, setup, [], back);
        const run = await exercise(schedule);
        expectConforms(run, schedule);
        expect(run.outcome).toBe(outcome);
      }
    },
  );

  // The usual order: the subject is deleted first and its history erased later.
  // A graph that only keeps a journal has no row left that names its edges.
  it.each(["reader", "journal", "fence"] as const)(
    "erases a subject that was deleted earlier, beside a %s",
    async (role) => {
      const setup = ["link", "delete", "eraseWithOther"] as const;
      for (let back = 0; back <= setup.length; back += 1) {
        const schedule = scheduleOf(role, setup, [], back);
        const run = await exercise(schedule);
        expectConforms(run, schedule);
        expect(run.outcome).toBe(back === 0 ? "bounded" : "unbounded");
      }
    },
  );

  it("refuses a reader at each statement an erasure or a clear falls before", async () => {
    for (const role of ["reader", "journal"] as const) {
      const setup = ["link", "putWithOther"] as const;
      const { statements } = await exercise(scheduleOf(role, setup, [], 2));
      expect(statements).toBeGreaterThan(1);
      for (const move of ["erase", "eraseWithOther", "clear"] as const) {
        for (let before = 0; before < statements; before += 1) {
          const schedule = scheduleOf(role, setup, [{ before, move }], 2);
          const run = await exercise(schedule);
          expectConforms(run, schedule);
          expect(run.outcome).toBe("unbounded");
        }
      }
    }
  });

  it.each(["incremental", "saved", "snapshot"] as const)(
    "refuses a %s merge wherever the erasure falls",
    async (role) => {
      const { statements } = await exercise(scheduleOf(role, []));
      for (let before = 0; before < statements; before += 1) {
        // The subject's successor carries the version the plan saw.
        for (const moves of [["erase"], ["erase", "put"]] as const) {
          const schedule = scheduleOf(
            role,
            [],
            moves.map((move) => ({ before, move })),
          );
          const run = await exercise(schedule);
          expectConforms(run, schedule);
          expect(run.outcome).toBe("refused");
        }
      }
    },
    120_000,
  );

  // Nothing is erased here, and the row's version is the one the plan saw.
  const LAST = Number.POSITIVE_INFINITY;
  const REPLACED = [
    [
      "a successor at the planned version",
      [
        { before: LAST, move: "delete" },
        { before: LAST, move: "put" },
      ],
      "refused",
    ],
    [
      "a row that was absent when it was planned",
      [
        { before: 0, move: "delete" },
        { before: LAST, move: "put" },
      ],
      "refused",
    ],
    [
      "a successor that holds the same",
      [
        { before: LAST, move: "delete" },
        { before: LAST, move: "putFirst" },
      ],
      "merged",
    ],
  ] as const satisfies readonly (readonly [
    string,
    readonly Beside[],
    Run["outcome"],
  ])[];

  /** Puts the moves set at `LAST` before the transaction that commits the merge. */
  async function atTheCommit(schedule: Schedule): Promise<Schedule> {
    const earlier = schedule.beside.filter(({ before }) => before !== LAST);
    const { statements } = await exercise({ ...schedule, beside: earlier });
    return {
      ...schedule,
      beside: schedule.beside.map(({ before, move }) => ({
        before: before === LAST ? statements - 1 : before,
        move,
      })),
    };
  }

  it.each(REPLACED)(
    "judges %s at the commit of a merge",
    async (_name, beside, outcome) => {
      const schedule = await atTheCommit(scheduleOf("incremental", [], beside));
      const run = await exercise(schedule);
      expectConforms(run, schedule);
      expect(run.outcome).toBe(outcome);
    },
  );

  // What the floor and the commit's comparison add: without them these are wrong.
  it.each([
    [
      "a reader that started below the floor",
      scheduleOf("reader", ["putWithOther", "eraseWithOther"], [], 2),
      "hidden-floor",
    ],
    [
      "a fence below the floor",
      scheduleOf("fence", ["putWithOther", "eraseWithOther"], [], 2),
      "hidden-floor",
    ],
    [
      "a journal below the floor",
      scheduleOf("journal", ["putWithOther", "eraseWithOther"], [], 2),
      "hidden-floor",
    ],
    [
      "a reader that reads the floor once",
      scheduleOf(
        "reader",
        ["putWithOther"],
        [{ before: 2, move: "eraseWithOther" }],
        1,
      ),
      "first-floor",
    ],
    [
      "a merge whose commit does not read the floor",
      scheduleOf(
        "incremental",
        [],
        [
          { before: LAST, move: "erase" },
          // Only the floor tells this successor from the row the plan read.
          { before: LAST, move: "putFirst" },
        ],
      ),
      "first-floor",
    ],
    [
      "a merge that deletes a row created since it was planned",
      scheduleOf("incremental", [], REPLACED[1][1]),
      "planned-row",
    ],
  ] as const)("rejects %s", async (_name, schedule, tampering) => {
    const run = await exercise(await atTheCommit(schedule), tampering);
    expect(["bounded", "merged"]).toContain(run.outcome);
    expect(verdictOf(run).status).not.toBe("conforms");
  });

  it("conforms under generated interleavings", async () => {
    const move = fc.constantFrom(...MOVES);
    await fc.assert(
      fc.asyncProperty(
        fc.record({
          role: fc.constantFrom(...ROLES),
          setup: fc.array(move, { maxLength: 4 }),
          back: fc.nat({ max: 4 }),
          beside: fc
            .array(fc.record({ before: fc.nat({ max: 40 }), move }), {
              maxLength: 3,
            })
            .map((entries) =>
              entries.toSorted((left, right) => left.before - right.before),
            ),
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
