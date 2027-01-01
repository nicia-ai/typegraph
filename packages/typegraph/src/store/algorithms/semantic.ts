import { ConfigurationError } from "../../errors";
import { compareCodePoints } from "../../utils/compare";
import type { AlgorithmContext, InternalTemporalOptions } from "./context";
import type { SemanticAlgorithmOptions, TraversalDirection } from "./types";

/**
 * A physical edge kind together with whether it traverses in the opposite
 * physical direction (`to -> from`) relative to the requested logical edge.
 */
export type SemanticEdgeMember = Readonly<{
  edgeKind: string;
  reversed: boolean;
}>;

/**
 * Physical edge-kind partitions for a traversal direction:
 * - `forwardEdgeKinds` are traversed physically `from -> to`
 * - `reverseEdgeKinds` are traversed physically `to -> from`
 * - `allEdgeKinds` is the deduplicated union of every participating physical edge kind
 */
export type OrientedEdgeKinds = Readonly<{
  forwardEdgeKinds: readonly string[];
  reverseEdgeKinds: readonly string[];
  allEdgeKinds: readonly string[];
}>;

/**
 * Validates that requested semantic options can be honored at the resolved
 * temporal coordinate.
 *
 * `resolveIdentity` relies on live `identityClosure`, which materializes only
 * the `"current"` coordinate's equivalence classes; historical `"asOf"`,
 * `"includeEnded"`, `"includeTombstones"`, and `recordedAsOf` coordinates are
 * refused explicitly rather than ignored.
 */
export function assertSemanticOptionsSupported(
  ctx: Pick<AlgorithmContext, "defaultTemporalMode">,
  options: InternalTemporalOptions & SemanticAlgorithmOptions,
  algorithm: string,
): void {
  if (options.resolveIdentity !== true) return;

  if (options.recordedAsOf !== undefined) {
    throw new ConfigurationError(
      `${algorithm} with resolveIdentity: true is not supported on recorded-time coordinates (recordedAsOf).`,
      {
        code: "ALGORITHM_IDENTITY_RECORDED_UNSUPPORTED",
        algorithm,
        recordedAsOf: options.recordedAsOf,
      },
      {
        suggestion:
          'Run resolveIdentity on the live store in "current" temporal mode, or omit resolveIdentity on recorded views.',
      },
    );
  }

  const mode = options.temporalMode ?? ctx.defaultTemporalMode;
  if (mode !== "current" || options.asOf !== undefined) {
    throw new ConfigurationError(
      `${algorithm} with resolveIdentity: true is only supported in "current" temporal mode without asOf, got "${mode}".`,
      {
        code: "ALGORITHM_IDENTITY_TEMPORAL_MODE_UNSUPPORTED",
        algorithm,
        temporalMode: mode,
        ...(options.asOf === undefined ? {} : { asOf: options.asOf }),
      },
      {
        suggestion:
          'Use temporalMode: "current" without asOf when resolveIdentity is enabled.',
      },
    );
  }
}

/**
 * Resolves a node-kind scope, expanding `subClassOf` / `equivalentTo`
 * descendants when `expandOntology` is `true`.
 */
export function resolveSemanticNodeKinds(
  ctx: Pick<AlgorithmContext, "registry">,
  nodeKinds: readonly string[] | undefined,
  expandOntology: boolean | undefined,
): readonly string[] | undefined {
  if (nodeKinds === undefined) return undefined;
  if (expandOntology !== true) {
    return [...new Set(nodeKinds)].toSorted((left, right) =>
      compareCodePoints(left, right),
    );
  }

  const expanded = new Set<string>();
  for (const kind of nodeKinds) {
    for (const descendant of ctx.registry.expandSubClasses(kind)) {
      if (ctx.registry.hasNodeType(descendant)) {
        expanded.add(descendant);
      }
    }
  }
  return [...expanded].toSorted((left, right) =>
    compareCodePoints(left, right),
  );
}

/**
 * Resolves requested logical edge kinds into physical oriented edge members.
 *
 * When `expandOntology` is `true`, computes the closure under `implies`
 * (preserving orientation) and `inverseOf` (flipping orientation): an inverse
 * edge `inv` of requested edge `E` traverses in the opposite physical
 * direction (`reversed: true`), and any edge implying `inv` does as well.
 */
export function resolveSemanticEdgeMembers(
  ctx: Pick<AlgorithmContext, "registry">,
  edges: readonly string[],
  expandOntology: boolean | undefined,
): readonly SemanticEdgeMember[] {
  if (expandOntology !== true) {
    return [...new Set(edges)]
      .toSorted((left, right) => compareCodePoints(left, right))
      .map((edgeKind) => ({ edgeKind, reversed: false }));
  }

  const seen = new Map<string, SemanticEdgeMember>();
  const queue: SemanticEdgeMember[] = [];

  function enqueue(edgeKind: string, reversed: boolean): void {
    if (!ctx.registry.hasEdgeType(edgeKind)) return;
    const key = `${reversed ? "1" : "0"}:${edgeKind}`;
    if (seen.has(key)) return;
    const member: SemanticEdgeMember = { edgeKind, reversed };
    seen.set(key, member);
    queue.push(member);
  }

  for (const edgeKind of edges) {
    enqueue(edgeKind, false);
  }

  for (const current of queue) {
    for (const implying of ctx.registry.expandImplyingEdges(current.edgeKind)) {
      enqueue(implying, current.reversed);
    }
    const inverse = ctx.registry.getInverseEdge(current.edgeKind);
    if (inverse !== undefined) {
      enqueue(inverse, !current.reversed);
    }
  }

  return [...seen.values()].toSorted(
    (left, right) =>
      compareCodePoints(left.edgeKind, right.edgeKind) ||
      (left.reversed === right.reversed ? 0
      : left.reversed ? 1
      : -1),
  );
}

function sortKindSet(values: ReadonlySet<string>): readonly string[] {
  return [...values].toSorted((left, right) => compareCodePoints(left, right));
}

/**
 * Projects oriented semantic edge members onto physical `"out"` (`from -> to`)
 * and `"in"` (`to -> from`) edge-kind sets for a traversal direction.
 */
export function resolveOrientedEdgeKinds(
  members: readonly SemanticEdgeMember[],
  direction: TraversalDirection,
): OrientedEdgeKinds {
  const all = new Set<string>();
  const forward = new Set<string>();
  const reverse = new Set<string>();

  for (const member of members) {
    all.add(member.edgeKind);
    switch (direction) {
      case "out": {
        if (member.reversed) {
          reverse.add(member.edgeKind);
        } else {
          forward.add(member.edgeKind);
        }
        break;
      }
      case "in": {
        if (member.reversed) {
          forward.add(member.edgeKind);
        } else {
          reverse.add(member.edgeKind);
        }
        break;
      }
      case "both": {
        forward.add(member.edgeKind);
        reverse.add(member.edgeKind);
        break;
      }
    }
  }

  return {
    forwardEdgeKinds: sortKindSet(forward),
    reverseEdgeKinds: sortKindSet(reverse),
    allEdgeKinds: sortKindSet(all),
  };
}

/** Copies only explicitly supplied semantic overrides for option forwarding. */
export function pickSemanticOptions(
  options: SemanticAlgorithmOptions,
): SemanticAlgorithmOptions {
  return {
    ...(options.expandOntology === undefined ?
      {}
    : { expandOntology: options.expandOntology }),
    ...(options.resolveIdentity === undefined ?
      {}
    : { resolveIdentity: options.resolveIdentity }),
  };
}
