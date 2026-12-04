/** KT-1 black-box BFS: replay every representative prefix on a fresh kernel. */
import { readFileSync } from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { setImmediate } from "node:timers/promises";

import { conform } from "everystate";

import { createKernel, kernelRefusalOf } from "../../src/backend/kernel";
import type {
  Kernel,
  KernelOperation,
  KernelPredicates,
  KernelSession,
} from "../../src/backend/kernel/api";
import { createFakeBackend } from "./fake-backend";
import {
  edgeLabel,
  EMPTY_HISTORY,
  historyOf,
  INITIAL_STATE,
  type SpecAttempt,
  type SpecGraph,
  type SpecObservation,
  type SpecState,
  stateKey,
} from "./spec-state-graph";

export type Engine = "sqlite" | "pg";
export type Slot = "c1" | "c2" | "c3";
export interface CallSlot {
  call: KernelOperation | undefined;
  current: KernelOperation | undefined;
  parent: KernelOperation | undefined;
}
export interface Run {
  kernel: Kernel;
  session: KernelSession;
  fake: ReturnType<typeof createFakeBackend>;
  slots: Record<Slot, CallSlot>;
}
type Node = Readonly<{
  key: string;
  state: SpecState;
  trace: readonly SpecAttempt[];
  observations: readonly SpecObservation[];
  view: string;
}>;
export type KernelGraphResult = Readonly<{
  states: number;
  projections: number;
  edges: number;
  histories: ReadonlySet<string>;
  maxDepth: number;
  replayMs: number;
}>;

const SPEC_DIR = path.resolve(import.meta.dirname, "../../specs");
const MODULES = {
  TransactionSession: readFileSync(
    path.join(SPEC_DIR, "TransactionSession.tla"),
    "utf8",
  ),
  KernelCoverage: readFileSync(
    path.join(SPEC_DIR, "KernelCoverage.tla"),
    "utf8",
  ),
};
const CHARGE = { effect: () => 0 };
const SLOTS: readonly Slot[] = ["c1", "c2", "c3"];

export function createRun(engine: Engine, predicates?: KernelPredicates): Run {
  const fake = createFakeBackend({ engine });
  const kernel = createKernel(predicates === undefined ? {} : { predicates });
  const session = kernel.openGeneration(
    fake.backend,
    "transaction",
    "typegraph",
    "begin",
    fake.statements,
  );
  return {
    kernel,
    session,
    fake,
    slots: {
      c3: { call: undefined, current: undefined, parent: undefined },
      c1: { call: undefined, current: undefined, parent: undefined },
      c2: { call: undefined, current: undefined, parent: undefined },
    },
  };
}

function slotFor(run: Run, call: number | undefined): Slot | undefined {
  if (call === undefined) return undefined;
  return SLOTS.find((slot) => run.slots[slot].call?.scope.call === call);
}

function project(run: Run): SpecState {
  const view = run.kernel.view(run.session);
  const unit = slotFor(run, view.unitHolder);
  if (unit === "c3") throw new Error("KT-1 projection has no c3 slot");
  const root = [...view.units.entries()].find(
    ([, entry]) => entry.parent === undefined,
  )?.[0];
  const held = [...view.units.values()].find(
    (entry) => entry.parent === root && entry.holder === view.unitHolder,
  );
  let unitState: SpecState["unitState"] = "none";
  if (unit !== undefined) {
    if (held === undefined)
      throw new Error("Unprojectable view: no held top-level unit");
    switch (held.state) {
      case "open": {
        unitState = held.epoch === 0 ? "open" : "rolledback";
        break;
      }
      case "failed": {
        unitState = "rolledback";
        break;
      }
      case "pending":
      case "aborted": {
        unitState = held.state;
        break;
      }
      case "released":
      case "rolledBack": {
        throw new Error(`Unprojectable held state: ${held.state}`);
      }
    }
  }
  return {
    gen: view.gen,
    doomed: view.doomed,
    cb: view.settle,
    call: {
      c1:
        run.slots.c1.call === undefined ?
          "idle"
        : (view.calls.get(run.slots.c1.call.scope.call) ?? "idle"),
      c2:
        run.slots.c2.call === undefined ?
          "idle"
        : (view.calls.get(run.slots.c2.call.scope.call) ?? "idle"),
    },
    unit: unit ?? "NoCall",
    unitState,
    tx: view.outcome,
  };
}

function normalizedView(run: Run): string {
  const view = run.kernel.view(run.session);
  const root = [...view.units.entries()].find(
    ([, unit]) => unit.parent === undefined,
  )?.[0];
  const units = [...view.units.entries()]
    .map(([id, unit]) => ({
      id: id === root ? "root" : "held",
      parent:
        unit.parent === undefined ? undefined
        : unit.parent === root ? "root"
        : "held",
      holder: slotFor(run, unit.holder),
      state: unit.state,
      epoch: unit.epoch,
      pending: unit.pending,
    }))
    .toSorted((left, right) => left.id.localeCompare(right.id));
  return JSON.stringify({
    gen: view.gen,
    doomed: view.doomed,
    settle: view.settle,
    calls: SLOTS.map((slot) =>
      run.slots[slot].call === undefined ?
        "idle"
      : view.calls.get(run.slots[slot].call.scope.call),
    ),
    unitHolder: slotFor(run, view.unitHolder),
    units,
    outcome: view.outcome,
  });
}

function attempts(state: SpecState, engine: Engine): readonly SpecAttempt[] {
  if (state.tx !== "open") return [];
  const result: SpecAttempt[] = [];
  for (const slot of ["c1", "c2"] as const) {
    if (state.call[slot] === "idle")
      result.push({ action: "CallStart", params: [slot] });
    else {
      if (state.call[slot] === "active") {
        for (const action of [
          "Read",
          "Write",
          "StatementError",
          "StepFailedAfterEffect",
        ])
          result.push({ action, params: [slot] });
        if (state.unit === "NoCall")
          result.push({ action: "SavepointOpen", params: [slot] });
        if (state.unit === slot) {
          for (const action of ["RollbackTo", "RollbackToFailed", "Release"])
            result.push({ action, params: [slot] });
        }
      }
      if (state.unit !== slot) {
        for (const ending of ["ok", "refusal", "failure", "refused"])
          for (const net of ["yes", "no", "unknown"])
            result.push({ action: "CallEnd", params: [slot, ending, net] });
      }
    }
  }
  if (engine === "sqlite") result.push({ action: "EngineEnded" });
  result.push({ action: "LockOrderLost" });
  for (const how of ["returned", "threw"])
    result.push({ action: "Settle", params: [how] });
  if (state.cb === "returned") result.push({ action: "EndCommit" });
  if (state.cb !== "running") result.push({ action: "EndReject" });
  return result;
}

export async function apply(
  run: Run,
  attempt: SpecAttempt,
): Promise<SpecAttempt | undefined> {
  const slot = attempt.params?.[0] as Slot | undefined;
  const call = slot === undefined ? undefined : run.slots[slot];
  const before = run.kernel.view(run.session);
  const wireStart = run.fake.wire.length;
  let scriptedSequence: number | undefined;
  try {
    switch (attempt.action) {
      case "CallStart": {
        if (slot === undefined || call === undefined) return undefined;
        const operation = run.kernel.startCall(run.session, CHARGE, "write");
        call.call = operation;
        call.current = operation;
        return attempt;
      }
      case "Read": {
        if (call?.current === undefined) return undefined;
        await run.kernel.dispatch(call.current, "getNode", "g", "Person", "p");
        break;
      }
      case "Write":
      case "StatementError": {
        if (call?.current === undefined) return undefined;
        if (attempt.action === "StatementError") {
          const next = (run.fake.wire.at(-1)?.seq ?? 0) + 1;
          run.fake.scripts.set(next, "statement-error");
          scriptedSequence = next;
        }
        await run.kernel.dispatch(call.current, "insertNode", {
          graphId: "g",
          kind: "Person",
          id: "p",
          props: {},
        });
        break;
      }
      case "StepFailedAfterEffect": {
        if (call?.current === undefined) return undefined;
        run.kernel.failStep(call.current, "unknown");
        return attempt;
      }
      case "SavepointOpen": {
        if (call?.current === undefined) return undefined;
        const child = await run.kernel.openUnit(call.current);
        call.parent = call.current;
        call.current = child;
        break;
      }
      case "RollbackTo":
      case "RollbackToFailed": {
        if (call?.current === undefined || call.parent === undefined)
          return undefined;
        if (attempt.action === "RollbackToFailed") {
          const next = (run.fake.wire.at(-1)?.seq ?? 0) + 1;
          run.fake.scripts.set(next, "statement-error");
          scriptedSequence = next;
        }
        const result = await run.kernel.rollbackUnit(call.current);
        if (result.result === "ok") call.current = result.operation;
        break;
      }
      case "Release": {
        if (call?.current === undefined || call.parent === undefined)
          return undefined;
        await run.kernel.releaseUnit(call.current);
        call.current = call.parent;
        call.parent = undefined;
        return attempt;
      }
      case "CallEnd": {
        if (call?.call === undefined) return undefined;
        run.kernel.endCall(
          call.call,
          attempt.params?.[1] as "ok",
          attempt.params?.[2] as "no",
        );
        call.call = undefined;
        call.current = undefined;
        call.parent = undefined;
        return attempt;
      }
      case "EngineEnded":
      case "LockOrderLost": {
        run.kernel.engineEnded(run.session, "ended");
        return before.gen === run.kernel.view(run.session).gen ?
            undefined
          : attempt;
      }
      case "Settle": {
        await run.kernel.settle(run.session, attempt.params?.[0] as "returned");
        return before.settle === run.kernel.view(run.session).settle ?
            undefined
          : attempt;
      }
      case "EndCommit":
      case "EndReject": {
        const ending =
          attempt.action === "EndCommit" ?
            run.kernel.commit(run.session)
          : run.kernel.reject(run.session);
        let endError: unknown;
        const settled = await Promise.race([
          ending.then(
            () => true,
            (error: unknown) => {
              endError = error;
              return true;
            },
          ),
          setImmediate().then(() => false),
        ]);
        if (!settled) return undefined;
        const outcome = run.kernel.view(run.session).outcome;
        if (outcome === "open") {
          const refusal = kernelRefusalOf(endError)?.code;
          if (
            attempt.action === "EndCommit" &&
            (refusal === "GENERATION_DOOMED" || refusal === "ENGINE_ENDED")
          ) {
            if (run.fake.wire.length !== wireStart)
              throw new Error("Refused commit reached the transaction wire");
            await run.kernel.reject(run.session);
          }
          return undefined;
        }
        return { action: outcome === "committed" ? "Commit" : "Reject" };
      }
      default: {
        return undefined;
      }
    }
  } catch {
    // A scripted StatementError and RollbackToFailed are taken when they reach the wire.
  }
  const reached = run.fake.wire
    .slice(wireStart)
    .some((entry) => entry.phase === "start");
  if (!reached && scriptedSequence !== undefined)
    run.fake.scripts.delete(scriptedSequence);
  if (!reached) return undefined;
  return attempt;
}

async function replay(
  engine: Engine,
  trace: readonly SpecAttempt[],
  predicates?: KernelPredicates,
): Promise<Run> {
  const run = createRun(engine, predicates);
  for (const attempt of trace) {
    const taken = await apply(run, attempt);
    if (taken === undefined)
      throw new Error(
        `Replay refused ${edgeLabel(attempt.action, attempt.params)}`,
      );
  }
  return run;
}

function mismatchDetails(
  engine: Engine,
  trace: readonly SpecAttempt[],
  source: string,
  graph: SpecGraph,
): string {
  const verdict = conform({
    root: "KernelCoverage",
    modules: MODULES,
    config: readFileSync(
      path.join(
        SPEC_DIR,
        engine === "sqlite" ?
          "TransactionSession.cfg"
        : "TransactionSessionPg.cfg",
      ),
      "utf8",
    ),
    trace: trace.map((attempt) => ({
      action: attempt.action,
      params: [...(attempt.params ?? [])],
    })),
    behavior: true,
  });
  return JSON.stringify({
    verdict,
    enabled: [...(graph.specEdges.get(source)?.keys() ?? [])],
  });
}

export async function exploreKernelGraph(
  engine: Engine,
  graph: SpecGraph,
  predicates?: KernelPredicates,
): Promise<KernelGraphResult> {
  const started = performance.now();
  const initialRun = createRun(engine, predicates);
  const initialState = project(initialRun);
  const initialKey = stateKey(initialState, EMPTY_HISTORY);
  if (initialKey !== stateKey(INITIAL_STATE, EMPTY_HISTORY))
    throw new Error("Initial kernel projection differs from spec");
  const initialNode: Node = {
    key: initialKey,
    state: initialState,
    trace: [],
    observations: [],
    view: normalizedView(initialRun),
  };
  const queue: Node[] = [initialNode];
  const seen = new Map<string, Node>([[initialKey, initialNode]]);
  const projections = new Set([JSON.stringify(initialState)]);
  const histories = new Set([JSON.stringify(EMPTY_HISTORY)]);
  const edges = new Set<string>();
  let maxDepth = 0;
  for (const node of queue) {
    for (const attempt of attempts(node.state, engine)) {
      const run = await replay(engine, node.trace, predicates);
      const taken = await apply(run, attempt);
      if (taken === undefined) continue;
      const state = project(run);
      const observations = [
        ...node.observations,
        { attempt: taken, state, specHistory: EMPTY_HISTORY },
      ];
      const history = historyOf(observations);
      const target = stateKey(state, history);
      const label = edgeLabel(taken.action, taken.params);
      const expected = graph.specEdges.get(node.key)?.get(label);
      if (expected !== target) {
        const trace = [...node.trace, taken];
        throw new Error(
          `${engine} O1/O2 mismatch after ${trace.map((step) => edgeLabel(step.action, step.params)).join(" -> ")}: expected ${expected}, got ${target}; ${mismatchDetails(engine, trace, node.key, graph)}`,
        );
      }
      edges.add(`${node.key} ${label}`);
      const view = normalizedView(run);
      const prior = seen.get(target);
      if (prior !== undefined && prior.view !== view)
        throw new Error("dedup merged distinct kernel states");
      if (prior === undefined) {
        const trace = [...node.trace, taken];
        maxDepth = Math.max(maxDepth, trace.length);
        if (maxDepth > 9)
          throw new Error(`${engine} O7 depth exceeded: ${maxDepth}`);
        const next = { key: target, state, trace, observations, view };
        queue.push(next);
        seen.set(target, next);
        projections.add(JSON.stringify(state));
        histories.add(JSON.stringify(history));
      }
    }
  }
  const specEdges = new Set(
    [...graph.specEdges].flatMap(([source, labels]) =>
      [...labels.keys()].map((label) => `${source} ${label}`),
    ),
  );
  const missing = [...specEdges].filter((edge) => !edges.has(edge));
  const extra = [...edges].filter((edge) => !specEdges.has(edge));
  if (missing.length > 0 || extra.length > 0)
    throw new Error(
      `${engine} O6 edges differ: missing ${JSON.stringify(missing.slice(0, 20))}; extra ${JSON.stringify(extra.slice(0, 20))}`,
    );
  return {
    states: seen.size,
    projections: projections.size,
    edges: edges.size,
    histories,
    maxDepth,
    replayMs: performance.now() - started,
  };
}
