/** KT-1's spec-only state graph and independent history accumulator. */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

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
const HISTORY_FLAGS = [
  "partial",
  "lateFail",
  "misadmit",
  "needless",
  "deadStmt",
  "overlap",
  "undrained",
  "lostRecovery",
  "stray",
] as const;
export type HistoryFlag = (typeof HISTORY_FLAGS)[number];
export type SpecHistory = Readonly<Record<HistoryFlag, boolean>>;
export type SpecState = Readonly<{
  gen: "live" | "aborted" | "ended";
  doomed: boolean;
  cb: "running" | "returned" | "threw";
  call: Readonly<Record<"c1" | "c2", "idle" | "active" | "refusing">>;
  unit: "c1" | "c2" | "NoCall";
  unitState: "none" | "open" | "pending" | "aborted" | "rolledback";
  tx: "open" | "committed" | "rejected";
}>;
export type SpecAttempt = Readonly<{
  action: string;
  params?: readonly string[];
}>;
export type SpecObservation = Readonly<{
  attempt: SpecAttempt;
  state: SpecState;
  specHistory: SpecHistory;
}>;
export type SpecGraph = Readonly<{
  fullStates: number;
  projectedStates: number;
  edges: number;
  generated: number;
  specEdges: ReadonlyMap<string, ReadonlyMap<string, string>>;
  duplicates: Readonly<Record<string, number>>;
  histories: ReadonlySet<string>;
}>;

export const INITIAL_STATE: SpecState = {
  gen: "live",
  doomed: false,
  cb: "running",
  call: { c1: "idle", c2: "idle" },
  unit: "NoCall",
  unitState: "none",
  tx: "open",
};
export const EMPTY_HISTORY: SpecHistory = {
  partial: false,
  lateFail: false,
  misadmit: false,
  needless: false,
  deadStmt: false,
  overlap: false,
  undrained: false,
  lostRecovery: false,
  stray: false,
};

function parseAtom(text: string | undefined): string | boolean {
  if (text === undefined) throw new Error("Missing TLA state value");
  if (text === "TRUE") return true;
  if (text === "FALSE") return false;
  if (text.startsWith('"')) return JSON.parse(text) as string;
  return text;
}

function parseState(raw: Readonly<Record<string, string>>): SpecState {
  const pairs = [
    ...(raw["call"] ?? "")
      .slice(1, -1)
      .matchAll(/(c[12]) :> "(idle|active|refusing)"/gu),
  ];
  const c1 = pairs.find((pair) => pair[1] === "c1")?.[2];
  const c2 = pairs.find((pair) => pair[1] === "c2")?.[2];
  if (c1 === undefined || c2 === undefined)
    throw new Error(`Unparseable call state: ${raw["call"]}`);
  const calls = { c1, c2 };
  return {
    gen: parseAtom(raw["gen"]) as SpecState["gen"],
    doomed: parseAtom(raw["doomed"]) as boolean,
    cb: parseAtom(raw["cb"]) as SpecState["cb"],
    call: calls as SpecState["call"],
    unit: parseAtom(raw["unit"]) as SpecState["unit"],
    unitState: parseAtom(raw["unitState"]) as SpecState["unitState"],
    tx: parseAtom(raw["tx"]) as SpecState["tx"],
  };
}

function parseHistory(raw: Readonly<Record<string, string>>): SpecHistory {
  return Object.fromEntries(
    HISTORY_FLAGS.map((flag) => [flag, parseAtom(raw[flag])]),
  ) as SpecHistory;
}

/** Recomputes all nine flags from observations, without reading specHistory. */
export function historyOf(
  observations: readonly SpecObservation[],
): SpecHistory {
  let previous: SpecState = INITIAL_STATE;
  let history: SpecHistory = EMPTY_HISTORY;
  for (const { attempt, state } of observations) {
    const call = attempt.params?.[0] as "c1" | "c2" | undefined;
    const result = attempt.params?.[1];
    const net = attempt.params?.[2];
    const active =
      call === undefined ? false : previous.call[call] === "active";
    const sendable =
      previous.gen === "live" &&
      !previous.doomed &&
      !(
        call === previous.unit &&
        ["pending", "aborted"].includes(previous.unitState)
      );
    const statement = [
      "Read",
      "Write",
      "StatementError",
      "SavepointOpen",
    ].includes(attempt.action);
    const isEnd = attempt.action === "CallEnd";
    const doomedNow = !previous.doomed && state.doomed;
    history = {
      partial: history.partial || (isEnd && result !== "ok" && net === "yes"),
      lateFail:
        history.lateFail ||
        (isEnd &&
          previous.cb !== "running" &&
          active &&
          ["refusal", "failure"].includes(result ?? "")),
      misadmit:
        history.misadmit ||
        (attempt.action === "CallStart" &&
          call !== undefined &&
          state.call[call] === "active" &&
          (previous.doomed ||
            previous.gen !== "live" ||
            previous.cb !== "running" ||
            !["NoCall", call].includes(previous.unit))),
      needless:
        history.needless ||
        (isEnd &&
          doomedNow &&
          ["refusal", "refused"].includes(result ?? "") &&
          net === "no" &&
          previous.gen === "live" &&
          previous.cb === "running"),
      deadStmt: history.deadStmt || (statement && !sendable),
      overlap:
        history.overlap ||
        (attempt.action === "SavepointOpen" &&
          call !== undefined &&
          (call === "c1" ? previous.call.c2 : previous.call.c1) === "active"),
      undrained:
        history.undrained ||
        (["Commit", "Reject"].includes(attempt.action) &&
          Object.values(previous.call).some((value) => value !== "idle")),
      lostRecovery:
        history.lostRecovery || attempt.action === "RollbackToFailed",
      stray:
        history.stray ||
        (attempt.action === "Release" && previous.unitState === "pending") ||
        (attempt.action === "StepFailedAfterEffect" &&
          previous.unitState !== "open" &&
          !state.doomed),
    };
    previous = state;
  }
  return history;
}

export function edgeLabel(
  action: string,
  params: readonly string[] = [],
): string {
  if (params.length === 0) return action;
  return `${action}(${params.map((parameter) => (/^c[1-3]$/u.test(parameter) ? parameter : JSON.stringify(parameter))).join(",")})`;
}

function parseLabel(label: string): Readonly<Record<string, string>> {
  const result: Record<string, string> = {};
  for (const line of label.split("\n")) {
    const match = /^\/\\ (\w+) = (.*)$/u.exec(line);
    if (match === null) throw new Error(`Unparseable TLA state line: ${line}`);
    result[match[1] ?? ""] = match[2] ?? "";
  }
  return result;
}

export function stateKey(state: SpecState, history: SpecHistory): string {
  return JSON.stringify([state, history]);
}

/** Parse the native everystate dump. Duplicate disjuncts must have one target. */
export function parseSpecDump(dot: string): SpecGraph {
  const nodePattern = /^(-?\d+) \[label=("(?:[^"\\]|\\.)*")/u;
  const edgePattern = /^(-?\d+) -> (-?\d+) \[label=("(?:[^"\\]|\\.)*")/u;
  const nodes = new Map<
    string,
    { state: SpecState; history: SpecHistory; key: string }
  >();
  const rawEdges: { source: string; target: string; label: string }[] = [];
  for (const line of dot.split("\n")) {
    const edge = edgePattern.exec(line);
    if (edge !== null) {
      rawEdges.push({
        source: edge[1] ?? "",
        target: edge[2] ?? "",
        label: JSON.parse(edge[3] ?? "") as string,
      });
      continue;
    }
    const node = nodePattern.exec(line);
    if (node !== null) {
      const raw = parseLabel(JSON.parse(node[2] ?? "") as string);
      const state = parseState(raw);
      const history = parseHistory(raw);
      nodes.set(node[1] ?? "", {
        state,
        history,
        key: stateKey(state, history),
      });
    }
  }
  const keys = new Set([...nodes.values()].map((node) => node.key));
  if (keys.size !== nodes.size)
    throw new Error("Dump node keys are not injective");
  const edges = new Map<string, string>();
  const specEdges = new Map<string, Map<string, string>>();
  let callEndDuplicates = 0;
  let rejectDuplicates = 0;
  for (const edge of rawEdges) {
    const source = nodes.get(edge.source);
    const target = nodes.get(edge.target);
    if (source === undefined || target === undefined)
      throw new Error("Dump edge has missing node");
    const key = `${source.key} ${edge.label}`;
    const prior = edges.get(key);
    if (prior === undefined) {
      edges.set(key, target.key);
      const from = specEdges.get(source.key) ?? new Map<string, string>();
      from.set(edge.label, target.key);
      specEdges.set(source.key, from);
    } else {
      if (prior !== target.key)
        throw new Error(`Dump edge has different targets: ${key}`);
      if (edge.label.startsWith("CallEnd(")) callEndDuplicates += 1;
      else if (edge.label === "Reject") rejectDuplicates += 1;
      else throw new Error(`Unexpected duplicate edge: ${edge.label}`);
    }
  }
  const projected = new Set(
    [...nodes.values()].map((node) => JSON.stringify(node.state)),
  );
  const histories = new Set(
    [...nodes.values()].map((node) => JSON.stringify(node.history)),
  );
  return {
    fullStates: nodes.size,
    projectedStates: projected.size,
    edges: edges.size,
    generated: rawEdges.length + 1,
    specEdges,
    duplicates: { CallEnd: callEndDuplicates, Reject: rejectDuplicates },
    histories,
  };
}

export function exploreSpecGraph(engine: "sqlite" | "pg"): SpecGraph {
  const directory = mkdtempSync(path.join(tmpdir(), "typegraph-kt1-"));
  try {
    for (const [name, source] of Object.entries(MODULES))
      writeFileSync(path.join(directory, `${name}.tla`), source);
    const configName =
      engine === "sqlite" ?
        "TransactionSession.cfg"
      : "TransactionSessionPg.cfg";
    writeFileSync(
      path.join(directory, configName),
      readFileSync(path.join(SPEC_DIR, configName), "utf8"),
    );
    const launcher = path.join(
      path.dirname(fileURLToPath(import.meta.resolve("everystate"))),
      "../bin/everystate.mjs",
    );
    execFileSync(
      process.execPath,
      [
        launcher,
        "-config",
        configName,
        "-dump",
        "dot,actionlabels",
        "graph.dot",
        "KernelCoverage.tla",
      ],
      { cwd: directory },
    );
    const dot = path.join(directory, "graph.dot");
    try {
      return parseSpecDump(readFileSync(dot, "utf8"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT")
        throw new Error("KT-1 needs everystate's native binary for -dump", {
          cause: error,
        });
      throw error;
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
