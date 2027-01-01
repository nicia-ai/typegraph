import { findShortestPath } from "./breadth-first";
import {
  type AlgorithmContext,
  assertEdgeKinds,
  DEFAULT_ALGORITHM_MAX_HOPS,
  type InternalTraversalOptions,
  resolveMaxHops,
  resolveNodeEndpoint,
} from "./context";
import type { NodeIdentifier, ShortestPathResult } from "./types";

export async function executeShortestPath(
  ctx: AlgorithmContext,
  from: NodeIdentifier,
  to: NodeIdentifier,
  options: InternalTraversalOptions,
): Promise<ShortestPathResult | undefined> {
  assertEdgeKinds(ctx, options.edges);
  const maxHops = resolveMaxHops(
    options.maxHops,
    DEFAULT_ALGORITHM_MAX_HOPS,
    "maxHops",
  );
  return findShortestPath(
    ctx,
    resolveNodeEndpoint(ctx, from),
    resolveNodeEndpoint(ctx, to),
    maxHops,
    options,
  );
}
