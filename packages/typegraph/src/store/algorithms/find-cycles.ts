import type { GraphDef } from "../../core/define-graph";
import { GraphAlgorithmSearchLimitError } from "../../errors";
import { compareCodePoints } from "../../utils/compare";
import { requireDefined } from "../../utils/presence";
import {
  type AlgorithmContext,
  assertPositiveSafeIntegerOption,
} from "./context";
import {
  compareKindThenId,
  isCyclicComponent,
  loadDirectedWorkingGraph,
  partitionDirectedWorkingGraph,
  type WorkingEdge,
  type WorkingNode,
} from "./directed-working-graph";
import type {
  ElementaryCycle,
  FindCyclesResult,
  InternalFindCyclesOptions,
} from "./types";

const ALGORITHM = "findCycles";
const DEFAULT_MAX_CYCLES = 100;
const DEFAULT_MAX_LENGTH = 20;
const DEFAULT_MAX_SEARCH_STEPS = 1_000_000;

type CycleSearchLimits = Readonly<{
  maxCycles: number;
  maxLength: number;
  maxSearchSteps: number;
}>;

type SearchFrame = Readonly<{
  node: WorkingNode;
  outgoing: Iterator<WorkingEdge>;
}>;

export async function executeFindCycles<G extends GraphDef>(
  ctx: AlgorithmContext,
  options: InternalFindCyclesOptions<G>,
): Promise<FindCyclesResult> {
  const { maxCycles, maxLength, maxSearchSteps } = options;
  assertPositiveSafeIntegerOption(maxCycles, ALGORITHM, "maxCycles");
  assertPositiveSafeIntegerOption(maxLength, ALGORITHM, "maxLength");
  assertPositiveSafeIntegerOption(maxSearchSteps, ALGORITHM, "maxSearchSteps");
  const nodes = await loadDirectedWorkingGraph(ctx, options, ALGORITHM);
  return enumerateElementaryCycles(nodes, {
    maxCycles: maxCycles ?? DEFAULT_MAX_CYCLES,
    maxLength: maxLength ?? DEFAULT_MAX_LENGTH,
    maxSearchSteps: maxSearchSteps ?? DEFAULT_MAX_SEARCH_STEPS,
  });
}

/** Searches only cyclic components in the already loaded graph. */
export function enumerateElementaryCycles(
  nodes: Iterable<WorkingNode>,
  { maxCycles, maxLength, maxSearchSteps }: CycleSearchLimits,
): FindCyclesResult {
  const adjacency = canonicalCycleAdjacency(nodes);
  const starts = [...adjacency.keys()].toSorted((left, right) =>
    compareNodes(left, right),
  );
  const cyclesByLength = new Map<number, ElementaryCycle[]>();
  let cycleCount = 0;
  let remainingSteps = maxSearchSteps;

  function spendSteps(steps: number): void {
    if (remainingSteps < steps) {
      throw new GraphAlgorithmSearchLimitError(ALGORITHM, maxSearchSteps);
    }
    remainingSteps -= steps;
  }

  for (const start of starts) {
    const stack: SearchFrame[] = [];
    const pathNodes = new Set<WorkingNode>();
    const pathEdges: WorkingEdge["identity"][] = [];

    function enter(node: WorkingNode): void {
      stack.push({
        node,
        outgoing: requireDefined(adjacency.get(node)).values(),
      });
      pathNodes.add(node);
    }

    enter(start);
    while (stack.length > 0) {
      const frame = requireDefined(stack.at(-1));
      const edge = frame.outgoing.next();
      if (edge.done) {
        stack.pop();
        pathNodes.delete(frame.node);
        pathEdges.pop();
        continue;
      }

      spendSteps(1);
      const { identity, target } = edge.value;
      if (target === start) {
        if (cycleCount === maxCycles) {
          return cycleResult(cyclesByLength, true);
        }

        const length = stack.length;
        // The closing hop pays for one pair. Charge for the rest of the
        // copied path as well: many cycles can share a long DFS prefix.
        spendSteps(length - 1);
        const cycle: ElementaryCycle = {
          nodes: stack.map(({ node }) => node.identity),
          edges: [...pathEdges, identity],
          length,
        };
        const sameLength = cyclesByLength.get(length);
        if (sameLength === undefined) cyclesByLength.set(length, [cycle]);
        else sameLength.push(cycle);
        cycleCount += 1;
      } else if (
        stack.length < maxLength &&
        !pathNodes.has(target) &&
        compareNodes(target, start) > 0
      ) {
        // The least vertex is the only start allowed to visit the whole
        // cycle. Other rotations terminate when they meet a lower vertex.
        enter(target);
        pathEdges.push(identity);
      }
    }
  }
  return cycleResult(cyclesByLength, false);
}

function cycleResult(
  cyclesByLength: ReadonlyMap<number, readonly ElementaryCycle[]>,
  truncated: boolean,
): FindCyclesResult {
  // The ordered DFS already emits each length in canonical node-tuple order.
  const cycles = [...cyclesByLength]
    .toSorted(([left], [right]) => left - right)
    .flatMap(([, sameLength]) => sameLength);
  return { cycles, truncated };
}

function canonicalCycleAdjacency(
  nodes: Iterable<WorkingNode>,
): ReadonlyMap<WorkingNode, readonly WorkingEdge[]> {
  const adjacency = new Map<WorkingNode, readonly WorkingEdge[]>();
  for (const component of partitionDirectedWorkingGraph(nodes)) {
    if (!isCyclicComponent(component)) continue;
    const members = new Set(component);
    for (const node of component) {
      const representativeHops = new Map<WorkingNode, WorkingEdge>();
      for (const edge of node.outgoing) {
        if (!members.has(edge.target)) continue;
        const existing = representativeHops.get(edge.target);
        if (
          existing === undefined ||
          (compareCodePoints(edge.identity.id, existing.identity.id) ||
            compareCodePoints(edge.identity.kind, existing.identity.kind)) < 0
        ) {
          representativeHops.set(edge.target, edge);
        }
      }
      adjacency.set(
        node,
        [...representativeHops.values()].toSorted((left, right) =>
          compareNodes(left.target, right.target),
        ),
      );
    }
  }
  return adjacency;
}

function compareNodes(left: WorkingNode, right: WorkingNode): number {
  return compareKindThenId(
    left.identity.kind,
    left.identity.id,
    right.identity.kind,
    right.identity.id,
  );
}
