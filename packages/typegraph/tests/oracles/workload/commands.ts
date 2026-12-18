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
  | Readonly<{
      kind: "updateNode";
      node: NodeKind;
      id: string;
      label: string;
      key?: string | undefined;
      expectedLabel?: string | undefined;
    }>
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
type NestedStep =
  | AtomicStep
  | Readonly<{ kind: "outer"; step: AtomicStep }>
  | Readonly<{ kind: "outerTransaction"; step: AtomicStep }>;
export type Step =
  | AtomicStep
  | Readonly<{
      kind: "transaction";
      outcome: "commit" | "rollback";
      steps: readonly NestedStep[];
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
    | Readonly<{
        error: Readonly<{
          name: string;
          code?: string;
          message?: string;
          details?: unknown;
        }>;
      }>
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

function appendStep(step: Step): fc.AsyncCommand<Builder, Runner> {
  return {
    check: () => true,
    run(builder) {
      builder.steps.push(step);
      return Promise.resolve();
    },
    toString: () => JSON.stringify(step),
  };
}

const user = fc.constantFrom("user-0", "user-1", "user-2", "user-3");
const article = fc.constantFrom(
  "article-0",
  "article-1",
  "article-2",
  "article-3",
);
const edgeId = fc.constantFrom(
  "edge-0",
  "edge-1",
  "edge-2",
  "edge-3",
  "edge-4",
  "edge-5",
);
const label = fc.constantFrom("alpha", "beta", "gamma");
const optionalLabel = fc.oneof(
  { weight: 4, arbitrary: fc.constant(undefined) },
  { weight: 1, arbitrary: label },
);
const edge = fc.constantFrom("authored", "related" as const);
const nodeRef = fc.oneof(
  fc.record({ node: fc.constant("User"), id: user }),
  fc.record({ node: fc.constant("Article"), id: article }),
);

// Favor live endpoints while retaining missing and wrong-kind references.
function endpoint(
  live: string,
  matching: fc.Arbitrary<string>,
  wrong: fc.Arbitrary<string>,
) {
  return fc.oneof(
    { weight: 6, arbitrary: fc.constant(live) },
    { weight: 3, arbitrary: matching },
    { weight: 1, arbitrary: wrong },
  );
}
const articleEndpoint = endpoint("article-0", article, user);
const createEdge = edge.chain((kind) =>
  fc.record({
    kind: fc.constant("createEdge"),
    edge: fc.constant(kind),
    id: edgeId,
    from:
      kind === "authored" ? endpoint("user-0", user, article) : articleEndpoint,
    to: articleEndpoint,
    label,
  }),
);

export const atomic: fc.Arbitrary<AtomicStep> = fc.oneof(
  fc
    .record({
      kind: fc.constant("createNode"),
      ref: nodeRef,
      key: label,
      label,
    })
    .map(({ ref, ...step }) => ({ ...step, ...ref })),
  fc
    .record({
      kind: fc.constant("updateNode"),
      ref: nodeRef,
      label,
      key: optionalLabel,
      expectedLabel: optionalLabel,
    })
    .map(({ ref, ...step }) => ({ ...step, ...ref })),
  nodeRef.map((ref) => ({ kind: "deleteNode" as const, ...ref })),
  createEdge,
  fc.record({ kind: fc.constant("updateEdge"), edge, id: edgeId, label }),
  fc.record({ kind: fc.constant("deleteEdge"), edge, id: edgeId }),
);

const nested = fc.oneof(
  { weight: 38, arbitrary: atomic },
  {
    weight: 1,
    arbitrary: fc.record({ kind: fc.constant("outer"), step: atomic }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant("outerTransaction"),
      step: atomic,
    }),
  },
);
/** A seed program makes every mandatory operation and both transaction outcomes
 * reachable even at the smoke budget. Include a conflicting unique key.
 */
export const SEED_STEPS: Step[] = [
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
export function workloadCommands(
  maxCommands: number,
  dialect: Workload["dialect"],
) {
  return fc.tuple(workloadTail(maxCommands, dialect), new SeedSteps());
}

export function workloadTail(
  maxCommands: number,
  dialect: Workload["dialect"],
) {
  // Parity defect in 0.76.0 and the current build: on single-connection
  // PGlite, awaiting a root collection call or store.transaction inside a
  // transaction callback never settles and wedges the store. SQLite throws
  // ConfigurationError (SERIALIZED_QUEUE_REENTRANT_SUBMISSION). Exclude
  // these calls on PGlite because the oracle cannot compare a hang.
  const transaction = fc.record({
    kind: fc.constant("transaction"),
    outcome: fc.constantFrom("commit", "rollback" as const),
    steps: fc.array(dialect === "sqlite" ? nested : atomic, {
      minLength: 1,
      maxLength: 3,
    }),
  });

  return fc.commands(
    [
      atomic.map((step) => appendStep(step)),
      transaction.map((step) => appendStep(step)),
    ],
    { maxCommands, size: "max" },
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
