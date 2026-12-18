/** A public-contract model for the graph declared by runWorkload.
 * Rules come from schemas-stores.md (create/update/delete, transactions,
 * recorded reads), store/types.ts (row shapes and no-op deletes), and the
 * public error classes. The model does not import a backend or store code.
 */
import type { AtomicStep, Observation, Workload } from "./commands";

const MISSING = { $undefined: true } as const;
const START = "<start>";
const AFTER_START = "<at-or-after-start>";

type ModelNode = Readonly<{
  kind: "User" | "Article";
  id: string;
  key: string;
  label: string;
  version: number;
  deleted: boolean;
}>;
type ModelEdge = Readonly<{
  kind: "authored" | "related";
  id: string;
  fromKind: "User" | "Article";
  fromId: string;
  toId: string;
  label: string;
  deleted: boolean;
}>;
type HistoryRow = Readonly<{
  entity: "node" | "edge";
  key: string;
  opened: number;
  closed?: number;
  value: ModelNode | ModelEdge;
}>;
interface State {
  nodes: Map<string, ModelNode>;
  edges: Map<string, ModelEdge>;
  history: HistoryRow[];
  revision: number;
}
type Verdict = Observation["results"][number];

class Refusal extends Error {
  constructor(
    readonly errorName: string,
    readonly code?: string,
  ) {
    super(errorName);
  }
}

function failure(error: unknown): Verdict {
  if (error instanceof Refusal)
    return {
      error: {
        name: error.errorName,
        ...(error.code === undefined ? {} : { code: error.code }),
      },
    };
  throw error;
}

function nodeKey(kind: string, id: string): string {
  return `${kind}:${id}`;
}

function nodeValue(node: ModelNode): unknown {
  return {
    id: node.id,
    key: node.key,
    kind: node.kind,
    label: node.label,
    meta: {
      createdAt: START,
      deletedAt: node.deleted ? AFTER_START : MISSING,
      updatedAt: AFTER_START,
      validFrom: START,
      validTo: MISSING,
      version: node.version,
    },
  };
}

function edgeValue(edge: ModelEdge): unknown {
  return {
    fromId: edge.fromId,
    fromKind: edge.fromKind,
    id: edge.id,
    kind: edge.kind,
    label: edge.label,
    meta: {
      createdAt: START,
      deletedAt: edge.deleted ? AFTER_START : MISSING,
      updatedAt: AFTER_START,
      validFrom: START,
      validTo: MISSING,
    },
    toId: edge.toId,
    toKind: "Article",
  };
}

function sorted(values: readonly unknown[]): readonly unknown[] {
  return values.toSorted((left, right) =>
    JSON.stringify(left).localeCompare(JSON.stringify(right)),
  );
}

function stateValue(state: State): Observation["state"] {
  return {
    nodes: sorted([...state.nodes.values()].map((node) => nodeValue(node))),
    edges: sorted([...state.edges.values()].map((edge) => edgeValue(edge))),
  };
}

function visibleValue(state: State): Observation["state"] {
  return {
    nodes: sorted(
      [...state.nodes.values()]
        .filter((node) => !node.deleted)
        .map((node) => nodeValue(node)),
    ),
    edges: sorted(
      [...state.edges.values()]
        .filter((edge) => !edge.deleted)
        .map((edge) => edgeValue(edge)),
    ),
  };
}

function recordWrite(
  state: State,
  enabled: boolean,
  entity: HistoryRow["entity"],
  key: string,
  value: ModelNode | ModelEdge | undefined,
): void {
  if (!enabled) return;
  const open = state.history.findLast(
    (row) =>
      row.entity === entity && row.key === key && row.closed === undefined,
  );
  if (open) {
    state.history.splice(state.history.indexOf(open), 1, {
      ...open,
      closed: state.revision,
    });
  }
  if (value !== undefined)
    state.history.push({ entity, key, opened: state.revision, value });
}

function applyAtomic(
  state: State,
  step: AtomicStep,
  history: boolean,
  skipVersionAdvance: boolean,
): unknown {
  switch (step.kind) {
    case "createNode": {
      const key = nodeKey(step.node, step.id);
      const before = state.nodes.get(key);
      if (before !== undefined && !before.deleted)
        throw new Refusal("ValidationError", "VALIDATION_ERROR");
      if (
        [...state.nodes.values()].some(
          (node) =>
            !node.deleted && node.kind === step.node && node.key === step.key,
        )
      )
        throw new Refusal("UniquenessError", "UNIQUENESS_VIOLATION");
      const node: ModelNode = {
        kind: step.node,
        id: step.id,
        key: step.key,
        label: step.label,
        version: before === undefined ? 1 : before.version + 1,
        deleted: false,
      };
      state.nodes.set(key, node);
      recordWrite(state, history, "node", key, node);
      return nodeValue(node);
    }
    case "updateNode": {
      const key = nodeKey(step.node, step.id);
      const before = state.nodes.get(key);
      if (step.expectedLabel !== undefined) {
        if (
          before === undefined ||
          before.deleted ||
          before.label !== step.expectedLabel
        )
          return false;
      } else if (before === undefined || before.deleted)
        throw new Refusal("NodeNotFoundError", "NODE_NOT_FOUND");
      const newKey = step.key ?? before.key;
      if (
        [...state.nodes.values()].some(
          (node) =>
            !node.deleted &&
            node.kind === step.node &&
            node.id !== step.id &&
            node.key === newKey,
        )
      )
        throw new Refusal("UniquenessError", "UNIQUENESS_VIOLATION");
      const after: ModelNode = {
        ...before,
        key: newKey,
        label: step.label,
        version: before.version + (skipVersionAdvance ? 0 : 1),
      };
      state.nodes.set(key, after);
      recordWrite(state, history, "node", key, after);
      return step.expectedLabel === undefined ? nodeValue(after) : true;
    }
    case "deleteNode": {
      const key = nodeKey(step.node, step.id);
      const before = state.nodes.get(key);
      if (before === undefined || before.deleted) return MISSING;
      if (
        [...state.edges.values()].some(
          (edge) =>
            !edge.deleted &&
            ((edge.fromKind === step.node && edge.fromId === step.id) ||
              (step.node === "Article" && edge.toId === step.id)),
        )
      )
        throw new Refusal("RestrictedDeleteError", "RESTRICTED_DELETE");
      const after = { ...before, deleted: true };
      state.nodes.set(key, after);
      recordWrite(state, history, "node", key, undefined);
      return MISSING;
    }
    case "createEdge": {
      const fromKind = step.edge === "authored" ? "User" : "Article";
      const from = state.nodes.get(nodeKey(fromKind, step.from));
      if (from === undefined || from.deleted)
        throw new Refusal("EndpointNotFoundError", "ENDPOINT_NOT_FOUND");
      const to = state.nodes.get(nodeKey("Article", step.to));
      if (to === undefined || to.deleted)
        throw new Refusal("EndpointNotFoundError", "ENDPOINT_NOT_FOUND");
      if (state.edges.has(step.id))
        throw new Refusal("ValidationError", "VALIDATION_ERROR");
      const edge: ModelEdge = {
        kind: step.edge,
        id: step.id,
        fromKind,
        fromId: step.from,
        toId: step.to,
        label: step.label,
        deleted: false,
      };
      state.edges.set(step.id, edge);
      recordWrite(state, history, "edge", step.id, edge);
      return edgeValue(edge);
    }
    case "updateEdge": {
      const before = state.edges.get(step.id);
      if (before === undefined || before.deleted)
        throw new Refusal("EdgeNotFoundError", "EDGE_NOT_FOUND");
      if (before.kind !== step.edge)
        throw new Refusal("ValidationError", "VALIDATION_ERROR");
      const after = { ...before, label: step.label };
      state.edges.set(step.id, after);
      recordWrite(state, history, "edge", step.id, after);
      return edgeValue(after);
    }
    case "deleteEdge": {
      const before = state.edges.get(step.id);
      if (before === undefined) return MISSING;
      if (before.kind !== step.edge)
        throw new Refusal("ValidationError", "VALIDATION_ERROR");
      if (before.deleted) return MISSING;
      state.edges.set(step.id, { ...before, deleted: true });
      recordWrite(state, history, "edge", step.id, undefined);
      return MISSING;
    }
  }
}

function assertSingleOpenRow(state: State): void {
  const open = new Set<string>();
  for (const row of state.history) {
    if (row.closed !== undefined) continue;
    const key = `${row.entity}:${row.key}`;
    if (open.has(key)) throw new Error(`multiple open history rows: ${key}`);
    open.add(key);
  }
}

export type ReferenceResult = Readonly<{
  observation: Observation;
  visibleAfterStep: readonly Observation["state"][];
  firstRecordedStep: number | undefined;
}>;

/** Apply the same serialized public-API program without using TypeGraph. */
export function runReferenceModel(
  workload: Workload,
  options: Readonly<{ skipVersionAdvance?: boolean }> = {},
): ReferenceResult {
  let state: State = {
    nodes: new Map(),
    edges: new Map(),
    history: [],
    revision: 0,
  };
  const results: Verdict[] = [];
  const visibleAfterStep: Observation["state"][] = [];
  let firstRecordedStep: number | undefined;
  for (const [index, step] of workload.steps.entries()) {
    const nested: Verdict[] = [];
    if (step.kind === "transaction") {
      const pending = structuredClone(state);
      try {
        const values: unknown[] = [];
        for (const member of step.steps) {
          try {
            if (member.kind === "outer" || member.kind === "outerTransaction")
              throw new Refusal("ConfigurationError", "CONFIGURATION_ERROR");
            pending.revision += 1;
            const value = applyAtomic(
              pending,
              member,
              workload.history,
              options.skipVersionAdvance ?? false,
            );
            values.push(value);
            nested.push({ value });
          } catch (error) {
            nested.push(failure(error));
            throw error;
          }
        }
        if (step.outcome === "rollback") throw new Refusal("Error");
        state = pending;
        results.push({ value: values, nested });
      } catch (error) {
        results.push({ ...failure(error), nested });
      }
    } else {
      try {
        state.revision += 1;
        const value = applyAtomic(
          state,
          step,
          workload.history,
          options.skipVersionAdvance ?? false,
        );
        results.push({ value, nested });
      } catch (error) {
        results.push({ ...failure(error), nested });
      }
    }
    assertSingleOpenRow(state);
    if (state.history.length > 0) firstRecordedStep ??= index;
    visibleAfterStep.push(visibleValue(state));
  }
  return {
    observation: {
      results,
      state: stateValue(state),
      statements: [],
    },
    visibleAfterStep,
    firstRecordedStep,
  };
}

/** Compare the public error identity while retaining every returned value. */
export function publicVerdict(verdict: Verdict): unknown {
  const result =
    "error" in verdict ?
      { error: { name: verdict.error.name, code: verdict.error.code } }
    : { value: verdict.value };
  return "nested" in verdict ?
      {
        ...result,
        nested: verdict.nested.map((member) => publicVerdict(member)),
      }
    : result;
}

export function publicState(state: Observation["state"]): Observation["state"] {
  return {
    nodes: sorted(state.nodes),
    edges: sorted(state.edges),
  };
}
