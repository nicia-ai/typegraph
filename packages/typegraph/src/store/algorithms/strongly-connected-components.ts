import type { GraphDef } from "../../core/define-graph";
import { requireDefined } from "../../utils/presence";
import type { AlgorithmContext } from "./context";
import {
  compareKindThenId,
  isCyclicComponent,
  loadDirectedWorkingGraph,
  partitionDirectedWorkingGraph,
  type WorkingNode,
} from "./directed-working-graph";
import type {
  InternalStronglyConnectedComponentsOptions,
  StronglyConnectedComponentMembership,
} from "./types";

const ALGORITHM = "stronglyConnectedComponents";

export async function executeStronglyConnectedComponents<G extends GraphDef>(
  ctx: AlgorithmContext,
  options: InternalStronglyConnectedComponentsOptions<G>,
): Promise<readonly StronglyConnectedComponentMembership[]> {
  const nodes = await loadDirectedWorkingGraph(ctx, options, ALGORITHM);
  const memberships = partitionDirectedWorkingGraph(nodes).flatMap((members) =>
    describeMemberships(members, options.cyclesOnly === true),
  );
  return memberships.toSorted(
    (left, right) =>
      compareKindThenId(
        left.componentKind,
        left.componentId,
        right.componentKind,
        right.componentId,
      ) || compareKindThenId(left.kind, left.id, right.kind, right.id),
  );
}

function describeMemberships(
  members: readonly WorkingNode[],
  cyclesOnly: boolean,
): readonly StronglyConnectedComponentMembership[] {
  const hasCycle = isCyclicComponent(members);
  if (cyclesOnly && !hasCycle) return [];

  let representative = requireDefined(members[0]).identity;
  for (const { identity } of members) {
    if (
      compareKindThenId(
        identity.kind,
        identity.id,
        representative.kind,
        representative.id,
      ) < 0
    ) {
      representative = identity;
    }
  }
  return members.map(({ identity }) => ({
    ...identity,
    componentId: representative.id,
    componentKind: representative.kind,
    componentSize: members.length,
    hasCycle,
  }));
}
