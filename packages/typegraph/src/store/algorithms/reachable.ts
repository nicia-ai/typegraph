import { findReachableNodes, findShortestPath } from "./breadth-first";
import {
  type AlgorithmContext,
  assertEdgeKinds,
  DEFAULT_ALGORITHM_MAX_HOPS,
  DEFAULT_NEIGHBOR_DEPTH,
  type InternalTraversalOptions,
  pickTemporalOptions,
  resolveMaxHops,
  resolveNodeEndpoint,
} from "./context";
import {
  assertSemanticOptionsSupported,
  pickSemanticOptions,
} from "./semantic";
import type { NodeIdentifier, ReachableNode } from "./types";

type InternalReachableOptions = InternalTraversalOptions &
  Readonly<{ excludeSource?: boolean }>;

type InternalNeighborsOptions = Omit<InternalTraversalOptions, "maxHops"> &
  Readonly<{ depth?: number }>;

export async function executeReachable(
  ctx: AlgorithmContext,
  from: NodeIdentifier,
  options: InternalReachableOptions,
): Promise<readonly ReachableNode[]> {
  assertSemanticOptionsSupported(ctx, options, "reachable");
  assertEdgeKinds(ctx, options.edges);
  const maxHops = resolveMaxHops(
    options.maxHops,
    DEFAULT_ALGORITHM_MAX_HOPS,
    "maxHops",
  );

  const reached = await findReachableNodes(
    ctx,
    resolveNodeEndpoint(ctx, from),
    maxHops,
    options,
  );
  // Depth zero holds exactly the seeded sources. A node of another kind that
  // merely shares the source's id is an ordinary result.
  return options.excludeSource === true ?
      reached.filter((node) => node.depth > 0)
    : reached;
}

export async function executeCanReach(
  ctx: AlgorithmContext,
  from: NodeIdentifier,
  to: NodeIdentifier,
  options: InternalTraversalOptions,
): Promise<boolean> {
  assertSemanticOptionsSupported(ctx, options, "canReach");
  assertEdgeKinds(ctx, options.edges);

  const maxHops = resolveMaxHops(
    options.maxHops,
    DEFAULT_ALGORITHM_MAX_HOPS,
    "maxHops",
  );

  return (
    (await findShortestPath(
      ctx,
      resolveNodeEndpoint(ctx, from),
      resolveNodeEndpoint(ctx, to),
      maxHops,
      options,
    )) !== undefined
  );
}

export async function executeNeighbors(
  ctx: AlgorithmContext,
  from: NodeIdentifier,
  options: InternalNeighborsOptions,
): Promise<readonly ReachableNode[]> {
  assertSemanticOptionsSupported(ctx, options, "neighbors");
  const depth = resolveMaxHops(options.depth, DEFAULT_NEIGHBOR_DEPTH, "depth");

  return executeReachable(ctx, from, {
    edges: options.edges,
    maxHops: depth,
    direction: options.direction ?? "out",
    cyclePolicy: options.cyclePolicy ?? "prevent",
    ...pickTemporalOptions(options),
    ...pickSemanticOptions(options),
    ...(options.workingMemory !== undefined && {
      workingMemory: options.workingMemory,
    }),
    excludeSource: true,
  });
}
