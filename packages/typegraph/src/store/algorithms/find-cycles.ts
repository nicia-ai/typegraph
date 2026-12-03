import type { GraphDef } from "../../core/define-graph";
import { GraphAlgorithmSearchLimitError } from "../../errors";
import { compareCodePoints } from "../../utils/compare";
import { requireDefined } from "../../utils/presence";
import {
  type AlgorithmContext,
  assertPositiveSafeIntegerOption,
} from "./context";
import {
  compareIdThenKind,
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
  PathEdge,
  PathNode,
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

type CycleVertex = Readonly<{
  identity: PathNode;
  outgoing: CycleHop[];
  incoming: CycleVertex[];
}> & {
  selfLoop: CycleHop | undefined;
  // Zero marks a vertex retired from searches for cycles of length > 1.
  activeIncoming: number;
};

type CycleHop = Readonly<{
  identity: PathEdge;
  target: CycleVertex;
}>;

type SearchFrame = Readonly<{
  node: CycleVertex;
  outgoing: Iterator<CycleHop>;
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

/**
 * Enumerates elementary cycles shortest-first. The depth-first search emits
 * each length in canonical node-tuple order, so a full result set evicts the
 * canonically last cycle of its longest length for every shorter cycle found,
 * and `maxCycles` drops only the longest cycles. Searches only cyclic
 * components in the already loaded graph.
 */
export function enumerateElementaryCycles(
  nodes: Iterable<WorkingNode>,
  { maxCycles, maxLength, maxSearchSteps }: CycleSearchLimits,
): FindCyclesResult {
  const starts = buildCycleVertices(nodes).toSorted((left, right) =>
    compareNodes(left.identity, right.identity),
  );
  const cyclesByLength = new Map<number, ElementaryCycle[]>();
  let cycleCount = 0;
  let truncated = false;
  let remainingSteps = maxSearchSteps;

  function spendSteps(steps: number): void {
    if (remainingSteps < steps) {
      throw new GraphAlgorithmSearchLimitError(ALGORITHM, maxSearchSteps);
    }
    remainingSteps -= steps;
  }

  function longestKeptLength(): number {
    return Math.max(...cyclesByLength.keys());
  }

  /**
   * Longest cycle still worth finding. A full result set must keep looking
   * at every length until some cycle is dropped, because any further cycle
   * makes the result truncated. After that, only a strictly shorter cycle
   * than the longest kept one can still change it.
   */
  function searchBound(): number {
    if (cycleCount < maxCycles || !truncated) return maxLength;
    return longestKeptLength() - 1;
  }

  function keep(cycle: ElementaryCycle): void {
    const sameLength = cyclesByLength.get(cycle.length);
    if (sameLength === undefined) cyclesByLength.set(cycle.length, [cycle]);
    else sameLength.push(cycle);
    cycleCount += 1;
    if (cycleCount <= maxCycles) return;

    const longest = longestKeptLength();
    const longestCycles = requireDefined(cyclesByLength.get(longest));
    longestCycles.pop();
    if (longestCycles.length === 0) cyclesByLength.delete(longest);
    cycleCount -= 1;
    truncated = true;
  }

  for (const start of starts) {
    const startHops =
      maxLength > 1 && start.activeIncoming > 0 ? start.outgoing
      : start.selfLoop === undefined ? []
      : [start.selfLoop];
    if (startHops.length === 0) continue;

    const stack: SearchFrame[] = [];
    const pathNodes = new Set<CycleVertex>();
    const pathEdges: PathEdge[] = [];
    let returnDistances: ReadonlyMap<CycleVertex, number> | undefined;

    function enter(node: CycleVertex, outgoing = node.outgoing): void {
      stack.push({ node, outgoing: outgoing.values() });
      pathNodes.add(node);
    }

    enter(start, startHops);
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
      const bound = searchBound();
      if (target === start) {
        const length = stack.length;
        if (length > bound) continue;
        if (cycleCount === maxCycles && length >= longestKeptLength()) {
          // Equal length found later is canonically later: it is the cut.
          truncated = true;
          continue;
        }

        // The closing hop pays for one pair. Charge for the rest of the
        // copied path as well: many cycles can share a long DFS prefix.
        spendSteps(length - 1);
        keep({
          nodes: stack.map(({ node }) => node.identity),
          edges: [...pathEdges, identity],
          length,
        });
        continue;
      }

      if (
        stack.length >= bound ||
        target.activeIncoming === 0 ||
        pathNodes.has(target)
      ) {
        continue;
      }

      returnDistances ??= findReturnDistances(start, maxLength, spendSteps);
      const distance = returnDistances.get(target);
      // Shortest return distance is a lower bound, since it can use vertices
      // already on the path. Pruning here preserves the order of all cycles.
      if (distance !== undefined && stack.length + distance <= bound) {
        enter(target);
        pathEdges.push(identity);
      }
    }
    if (maxLength > 1) retireCycleVertex(start);
  }
  return cycleResult(cyclesByLength, truncated);
}

function cycleResult(
  cyclesByLength: ReadonlyMap<number, readonly ElementaryCycle[]>,
  truncated: boolean,
): FindCyclesResult {
  const cycles = [...cyclesByLength]
    .toSorted(([left], [right]) => left - right)
    .flatMap(([, sameLength]) => sameLength);
  return { cycles, truncated };
}

function findReturnDistances(
  start: CycleVertex,
  maxLength: number,
  spendSteps: (steps: number) => void,
): ReadonlyMap<CycleVertex, number> {
  const distances = new Map<CycleVertex, number>([[start, 0]]);
  const queue = [start];
  for (const target of queue) {
    const distance = requireDefined(distances.get(target)) + 1;
    if (distance >= maxLength) break;
    for (const source of target.incoming) {
      spendSteps(1);
      if (source.activeIncoming === 0 || distances.has(source)) continue;
      distances.set(source, distance);
      queue.push(source);
    }
  }
  return distances;
}

/**
 * Removes the current start and any vertices that lose their last incoming
 * non-loop hop. No later multi-vertex cycle can contain those vertices and
 * each outgoing hop is processed at most once by this bookkeeping.
 */
function retireCycleVertex(start: CycleVertex): void {
  if (start.activeIncoming === 0) return;
  start.activeIncoming = 0;
  const retired = [start];
  for (const vertex of retired) {
    for (const { target } of vertex.outgoing) {
      if (target.activeIncoming === 0) continue;
      target.activeIncoming -= 1;
      if (target.activeIncoming === 0) retired.push(target);
    }
  }
}

function buildCycleVertices(nodes: Iterable<WorkingNode>): CycleVertex[] {
  const starts: CycleVertex[] = [];
  for (const component of partitionDirectedWorkingGraph(nodes)) {
    if (!isCyclicComponent(component)) continue;
    const vertices = new Map<WorkingNode, CycleVertex>();
    for (const node of component) {
      const vertex: CycleVertex = {
        identity: node.identity,
        outgoing: [],
        incoming: [],
        selfLoop: undefined,
        activeIncoming: 0,
      };
      vertices.set(node, vertex);
      starts.push(vertex);
    }

    for (const node of component) {
      const source = requireDefined(vertices.get(node));
      const representativeHops = new Map<WorkingNode, WorkingEdge>();
      for (const edge of node.outgoing) {
        if (!vertices.has(edge.target)) continue;
        const existing = representativeHops.get(edge.target);
        if (
          existing === undefined ||
          (compareCodePoints(edge.identity.id, existing.identity.id) ||
            compareCodePoints(edge.identity.kind, existing.identity.kind)) < 0
        ) {
          representativeHops.set(edge.target, edge);
        }
      }
      const hops = [...representativeHops.values()].toSorted((left, right) =>
        compareNodes(left.target.identity, right.target.identity),
      );
      for (const edge of hops) {
        const target = requireDefined(vertices.get(edge.target));
        const hop = { identity: edge.identity, target };
        source.outgoing.push(hop);
        if (target === source) {
          target.selfLoop = hop;
        } else {
          target.incoming.push(source);
          target.activeIncoming += 1;
        }
      }
    }
  }
  return starts;
}

function compareNodes(left: PathNode, right: PathNode): number {
  return compareIdThenKind(left.id, left.kind, right.id, right.kind);
}
