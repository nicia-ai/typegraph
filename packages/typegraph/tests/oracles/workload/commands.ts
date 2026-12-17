/** JSON-safe public-API programs. An oracle can consume Workload and Observation
 * without importing TypeGraph or fast-check. Keep this vocabulary shared by
 * release, reference-model, replay, and serial-order oracles.
 */
import fc from "fast-check";

type NodeKind = "Article" | "User";
type EdgeKind = "authored" | "related";
export type AtomicStep =
  | Readonly<{
      kind: "createNode";
      node: NodeKind;
      id: string;
      key: string;
      label: string;
    }>
  | Readonly<{ kind: "updateNode"; node: NodeKind; id: string; label: string }>
  | Readonly<{ kind: "deleteNode"; node: NodeKind; id: string }>
  | Readonly<{
      kind: "createEdge";
      edge: EdgeKind;
      id: string;
      from: string;
      to: string;
      label: string;
    }>
  | Readonly<{ kind: "updateEdge"; edge: EdgeKind; id: string; label: string }>
  | Readonly<{ kind: "deleteEdge"; edge: EdgeKind; id: string }>;
export type Step =
  | AtomicStep
  | Readonly<{
      kind: "transaction";
      outcome: "commit" | "rollback";
      steps: readonly AtomicStep[];
    }>;
export type Workload = Readonly<{
  dialect: "sqlite" | "pglite";
  history: boolean;
  steps: readonly Step[];
}>;
type Verdict = Readonly<{ nested?: readonly Verdict[] }> &
  (
    | Readonly<{
        value: unknown;
      }>
    | Readonly<{ error: Readonly<{ name: string; code?: string }> }>
  );
export type Observation = Readonly<{
  results: readonly Verdict[];
  state: Readonly<{ nodes: readonly unknown[]; edges: readonly unknown[] }>;
  statements: readonly number[];
}>;
export type Oracle = (
  workload: Workload,
  current: Observation,
  reference: Observation,
) => void | Promise<void>;

interface Builder {
  steps: Step[];
}
type Runner = Record<string, never>;

class AppendStep implements fc.AsyncCommand<Builder, Runner> {
  constructor(readonly step: Step) {}

  check(): boolean {
    return true;
  }
  run(builder: Builder): Promise<void> {
    builder.steps.push(this.step);
    return Promise.resolve();
  }
  toString(): string {
    return JSON.stringify(this.step);
  }
}

const id = fc.constantFrom("user-0", "user-1", "article-0", "article-1");
const edgeId = fc.constantFrom("edge-0", "edge-1");
const label = fc.constantFrom("alpha", "beta", "gamma");
const node = fc.constantFrom("Article", "User" as const);
const edge = fc.constantFrom("authored", "related" as const);

const atomic: fc.Arbitrary<AtomicStep> = fc.oneof(
  fc.record({ kind: fc.constant("createNode"), node, id, key: label, label }),
  fc.record({ kind: fc.constant("updateNode"), node, id, label }),
  fc.record({ kind: fc.constant("deleteNode"), node, id }),
  fc.record({
    kind: fc.constant("createEdge"),
    edge,
    id: edgeId,
    from: id,
    to: id,
    label,
  }),
  fc.record({ kind: fc.constant("updateEdge"), edge, id: edgeId, label }),
  fc.record({ kind: fc.constant("deleteEdge"), edge, id: edgeId }),
);

const transaction = fc.record({
  kind: fc.constant("transaction"),
  outcome: fc.constantFrom("commit", "rollback" as const),
  steps: fc.array(atomic, { minLength: 1, maxLength: 3 }),
});

/** A seed program makes every mandatory operation and both transaction outcomes
 * reachable even at the smoke budget. Include a conflicting unique key.
 */
const SEED_STEPS: Step[] = [
  { kind: "createNode", node: "User", id: "user-0", key: "u0", label: "alpha" },
  { kind: "createNode", node: "User", id: "user-1", key: "u1", label: "beta" },
  { kind: "createNode", node: "User", id: "user-2", key: "u1", label: "alpha" },
  {
    kind: "createNode",
    node: "Article",
    id: "article-0",
    key: "a0",
    label: "alpha",
  },
  {
    kind: "createNode",
    node: "Article",
    id: "article-1",
    key: "a1",
    label: "beta",
  },
  {
    kind: "createEdge",
    edge: "authored",
    id: "edge-0",
    from: "user-0",
    to: "article-0",
    label: "alpha",
  },
  {
    kind: "createEdge",
    edge: "related",
    id: "edge-1",
    from: "article-0",
    to: "article-1",
    label: "beta",
  },
  { kind: "updateNode", node: "Article", id: "article-0", label: "gamma" },
  { kind: "updateEdge", edge: "related", id: "edge-1", label: "gamma" },
  {
    kind: "transaction",
    outcome: "commit",
    steps: [
      { kind: "updateNode", node: "User", id: "user-1", label: "gamma" },
      { kind: "updateEdge", edge: "authored", id: "edge-0", label: "beta" },
    ],
  },
  {
    kind: "transaction",
    outcome: "rollback",
    steps: [
      { kind: "updateNode", node: "Article", id: "article-1", label: "gamma" },
      { kind: "deleteEdge", edge: "related", id: "edge-1" },
    ],
  },
  { kind: "deleteEdge", edge: "related", id: "edge-1" },
  { kind: "deleteNode", node: "Article", id: "article-1" },
];

// Generate the full prefix every time, but let fast-check drop unrelated
// setup operations when shrinking a failure, including failures in the prefix.
class SeedSteps extends fc.Arbitrary<Step[]> {
  private readonly subsets = fc.subarray(SEED_STEPS);

  generate(): fc.Value<Step[]> {
    return new fc.Value(SEED_STEPS, undefined);
  }

  canShrinkWithoutContext(value: unknown): value is Step[] {
    return this.subsets.canShrinkWithoutContext(value);
  }

  shrink(value: Step[], context: unknown) {
    return this.subsets.shrink(value, context);
  }
}

/** Materialize inside fc.asyncProperty so the command shrinker sees execution.
 * Replay the resulting steps with runWorkload and a reference implementation,
 * then pass both observations to an Oracle. An assertion drives shrinking.
 */
export function workloadCommands(maxCommands: number) {
  return fc.tuple(
    fc.commands(
      [
        atomic.map((step) => new AppendStep(step)),
        transaction.map((step) => new AppendStep(step)),
      ],
      { maxCommands, size: "max" },
    ),
    new SeedSteps(),
  );
}

export async function materializeCommands([commands, prefix]: readonly [
  Iterable<fc.AsyncCommand<Builder, Runner>>,
  readonly Step[],
]): Promise<readonly Step[]> {
  const builder: Builder = { steps: [] };
  await fc.asyncModelRun(() => ({ model: builder, real: {} }), commands);
  return [...prefix, ...builder.steps];
}
