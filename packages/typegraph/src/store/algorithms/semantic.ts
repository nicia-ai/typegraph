import type { TemporalMode } from "../../core/types";
import { ConfigurationError } from "../../errors";
import type { TraversalExpansion } from "../../query/ast";
import {
  assertPermittedExpansionAxis,
  DEFAULT_ALIAS_EXPANSION_AXES,
  type DefaultAliasExpansionAxis,
} from "../../query/builder/alias-expansion";
import {
  expandEdgeKinds,
  isValidTraversalExpansion,
  type KindRegistry,
  TRAVERSAL_EXPANSION_MODES,
} from "../../registry/kind-registry";
import { compareCodePoints } from "../../utils/compare";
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
 * Validates that an edge `expand` mode is one of `"none" | "implying" | "inverse" | "all"`.
 * Refuses unrecognized values (such as a swapped node-expansion axis like `"subclasses"`)
 * with `ConfigurationError`.
 */
function assertValidTraversalExpansion(
  expand: string | undefined,
  surface: string,
): TraversalExpansion {
  if (expand === undefined) return "none";
  if (isValidTraversalExpansion(expand)) return expand;
  throw new ConfigurationError(
    `Unknown ${surface} expand mode "${expand}".`,
    { code: "ALGORITHM_EDGE_EXPANSION_INVALID", expand, surface },
    {
      suggestion: `Pass one of ${TRAVERSAL_EXPANSION_MODES.map((mode) => `"${mode}"`).join(", ")}.`,
    },
  );
}

/**
 * Validates that requested semantic options (`expand`, `expansion`, `resolveIdentity`)
 * are well-formed and supported at the resolved temporal coordinate.
 *
 * - `expand` must be one of `"none" | "implying" | "inverse" | "all"`.
 * - `expansion` must be one of `"exact" | "subclasses"` (refusing `"narrower"`),
 *   and `"subclasses"` is refused when `nodeKinds` is omitted.
 * - `resolveIdentity` relies on live `identityClosure`, which materializes only
 *   the `"current"` coordinate's equivalence classes; historical `"asOf"`,
 *   `"includeEnded"`, `"includeTombstones"`, and `recordedAsOf` coordinates are
 *   refused explicitly rather than ignored.
 */
export function assertSemanticOptionsSupported(
  ctx: Readonly<{ defaultTemporalMode: TemporalMode }>,
  options: SemanticAlgorithmOptions &
    Readonly<{
      nodeKinds?: readonly string[] | undefined;
      expansion?: DefaultAliasExpansionAxis | undefined;
      temporalMode?: TemporalMode | undefined;
      asOf?: string | undefined;
      recordedAsOf?: unknown;
    }>,
  algorithm: string,
): void {
  assertValidTraversalExpansion(options.expand, algorithm);

  if (options.expansion !== undefined) {
    assertPermittedExpansionAxis(
      options.expansion,
      DEFAULT_ALIAS_EXPANSION_AXES,
      algorithm,
    );
    if (options.expansion === "subclasses" && options.nodeKinds === undefined) {
      throw new ConfigurationError(
        `${algorithm} with expansion: "subclasses" requires nodeKinds.`,
        { code: "ALGORITHM_EXPANSION_REQUIRES_NODE_KINDS", algorithm },
        {
          suggestion:
            'Pass nodeKinds alongside expansion: "subclasses", or omit expansion to analyze all node kinds.',
        },
      );
    }
  }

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
        asOf: options.asOf,
      },
      {
        suggestion:
          'Use temporalMode: "current" without asOf when resolveIdentity is enabled.',
      },
    );
  }
}

/**
 * Resolves `nodeKinds` according to `expansion` (`"exact"` default, or
 * `"subclasses"` to include `subClassOf` / `equivalentTo` descendants).
 * Refuses `"narrower"`, unknown axes, and `"subclasses"` without `nodeKinds`.
 */
export function resolveSemanticNodeKinds(
  ctx: Readonly<{ registry: KindRegistry }>,
  nodeKinds: readonly string[] | undefined,
  expansion: DefaultAliasExpansionAxis | undefined,
  surface = "algorithm",
): readonly string[] | undefined {
  if (expansion !== undefined) {
    assertPermittedExpansionAxis(
      expansion,
      DEFAULT_ALIAS_EXPANSION_AXES,
      surface,
    );
    if (expansion === "subclasses" && nodeKinds === undefined) {
      throw new ConfigurationError(
        `${surface} with expansion: "subclasses" requires nodeKinds.`,
        { code: "ALGORITHM_EXPANSION_REQUIRES_NODE_KINDS", surface },
        {
          suggestion:
            'Pass nodeKinds alongside expansion: "subclasses", or omit expansion to analyze all node kinds.',
        },
      );
    }
  }
  if (nodeKinds === undefined) return undefined;
  if (expansion !== "subclasses") {
    return [...new Set(nodeKinds)];
  }
  const expanded = new Set<string>();
  for (const kind of nodeKinds) {
    for (const descendant of ctx.registry.expandSubClasses(kind)) {
      expanded.add(descendant);
    }
  }
  return [...expanded].toSorted((left, right) =>
    compareCodePoints(left, right),
  );
}

/**
 * Resolves logical `edges` to oriented physical edge members using
 * `KindRegistry.expandEdgeKinds` — the single owner shared with
 * `QueryBuilder.traverse()`.
 */
export function resolveSemanticEdgeMembers(
  ctx: Readonly<{ registry: KindRegistry }>,
  edges: readonly string[],
  expand: TraversalExpansion | undefined,
  surface = "algorithm",
): readonly SemanticEdgeMember[] {
  const mode = assertValidTraversalExpansion(expand, surface);
  const { edgeKinds, inverseEdgeKinds } = expandEdgeKinds(
    ctx.registry,
    edges,
    mode,
  );
  const members: SemanticEdgeMember[] = [
    ...edgeKinds.map((edgeKind) => ({ edgeKind, reversed: false })),
    ...inverseEdgeKinds.map((edgeKind) => ({ edgeKind, reversed: true })),
  ];
  return members.toSorted(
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
  options: SemanticAlgorithmOptions &
    Readonly<{ expansion?: DefaultAliasExpansionAxis | undefined }>,
): SemanticAlgorithmOptions &
  Readonly<{ expansion?: DefaultAliasExpansionAxis | undefined }> {
  return {
    ...(options.expand === undefined ? {} : { expand: options.expand }),
    ...(options.expansion === undefined ?
      {}
    : { expansion: options.expansion }),
    ...(options.resolveIdentity === undefined ?
      {}
    : { resolveIdentity: options.resolveIdentity }),
  };
}
