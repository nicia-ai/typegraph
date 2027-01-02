/**
 * Every `WriteSession` method applies the FULL sidecar set its row work
 * obliges.
 *
 * This is the invariant that makes the session worth having: a fused method
 * cannot write a primary row and skip the derived data that row obliges,
 * because there is no row-only primitive to call and every method is checked
 * here. The table is exhaustive by TYPE — `Record<keyof WriteSession, Case>` —
 * so the batch that adds a method to the session cannot compile until it adds
 * that method's row, and the matrix grows with the surface instead of trailing
 * it.
 *
 * The sidecars a node write owes:
 *
 *  - CLAIMS in the `uniques` relation (`insertUnique*` / `deleteUnique`),
 *  - fulltext (`upsertFulltext*` / `deleteFulltext`),
 *  - embeddings (`upsertEmbedding*` / `deleteEmbedding`), and
 *  - for the delete legs, the DELETE-BEHAVIOR EDGE CASCADE
 *    (`deleteEdgesBatch` / `hardDeleteEdgesBatch`), which is a sidecar family
 *    that lives one module away from the others and is easy to forget exactly
 *    because of that.
 *
 * An edge write obliges no DERIVED data, but a CONSTRAINED edge kind owes a claim
 * in the `edge_claims` relation, which is why the edge rows run against a
 * `cardinality: "unique"` kind: an unconstrained kind would let every edge row
 * pass with an empty sidecar list and the claim placements would be guarded by
 * nothing. The rows that legitimately owe nothing say so with an empty list, and
 * that empty list is a CLAIM, not an omission, so it is asserted as one: a case
 * that declares no sidecars must issue its row statement and NOTHING else off
 * the watched set.
 *
 * Observed as backend member CALLS through the same counting-wrapper idiom
 * `bulk-create-batching.test.ts` uses: what is under test is which statements
 * the fused unit issues, not what the rows end up looking like.
 *
 * Named mutation, one per method: delete that method's sidecar call from
 * `write-session.ts` (`applyNodeInsertSideEffects` from `createNode`,
 * `applyNodeInsertSideEffectsBatch` from `createNodes`, the
 * `enforceNodeDeleteBehavior`-bearing `applyNodeSoftDelete` from `retireNode`,
 * …) and exactly that method's case fails. The edge methods have no sidecar
 * call to delete, so theirs is the row write itself: make `retireEdge`
 * delegate to `applyEdgeHardDelete`, or `createEdges` to `runInsertBatch`, and
 * exactly that method's case fails.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  createStoreWithSchema,
  defineEdge,
  defineGraph,
  defineNode,
} from "../src";
import {
  createClaimsVerdictThunk,
  uniqueSidecarBatchVerdict,
} from "../src/backend/capabilities/resolve";
import {
  deriveBackend,
  type ExactBackendOverlay,
} from "../src/backend/derive-backend";
import { createLocalSqliteBackend } from "../src/backend/sqlite/local";
import {
  type EdgeCreateCommand,
  type GraphBackend,
  type GraphCommand,
  type GraphCommandExecutionContext,
  type LiveNodeRow,
  type NodeRow,
  rowPropsToJsonText,
  rowPropsToObject,
  type TombstonedNodeRow,
  type TransactionBackend,
} from "../src/backend/types";
import { embedding } from "../src/core/embedding";
import { searchable } from "../src/core/searchable";
import { CompilerInvariantError } from "../src/errors-entry";
import { createSqlSchema } from "../src/query/compiler/schema";
import { sql } from "../src/query/sql-fragment";
import { asCompiledSelectSql } from "../src/query/sql-intent";
import { buildKindRegistry } from "../src/registry";
import {
  edgeCardinalityAxisReferences,
  edgeCardinalityClaims,
} from "../src/store/claims/edge-claims";
import {
  nodeClaimTransition,
  planNodeCreateClaims,
} from "../src/store/claims/node-claims";
import type { EdgeUpdateWork } from "../src/store/operations/edge-write-pipeline";
import {
  executeWriteProgram,
  type HookedWritePlanContext,
  runWritePlan,
  type WritePlanContext,
} from "../src/store/operations/write-executor";
import {
  edgeWritePlan,
  nodeWritePlan,
  type WritePlan,
} from "../src/store/operations/write-plan";
import {
  type EdgeInsertWork,
  type NodeCreateWork,
  type WriteSession,
} from "../src/store/operations/write-session";
import type { RecordedAutocommit } from "../src/store/recorded-capture/autocommit";
import type { OperationHookContext } from "../src/store/types";
import { requireDefined } from "../src/utils/presence";

const GRAPH_ID = "session_sidecar_completeness";

function createEdgeWithPlan(session: WriteSession): Promise<unknown> {
  const work: EdgeInsertWork = {
    params: {
      graphId: GRAPH_ID,
      kind: "links",
      id: "edge-fast-fused",
      fromKind: "Doc",
      fromId: "fused",
      toKind: "Doc",
      toId: "fused-b",
      props: {},
    },
    claims: [],
  };
  const command: EdgeCreateCommand = {
    kind: "edge.create",
    plan: { entity: "edge", params: work.params },
  };
  return session.createEdgeWithPlan(command);
}

const Document = defineNode("Doc", {
  schema: z.object({
    title: searchable(),
    email: z.string(),
    vector: embedding(4),
  }),
});

const links = defineEdge("links", { schema: z.object({}) });
/**
 * A CONSTRAINED edge kind, so the edge rows exercise the claim their cardinality
 * owes. `unique` keys on the endpoint PAIR, which is what lets one batch create
 * two claiming edges from the same source without contending with itself.
 */
const owns = defineEdge("owns", { schema: z.object({}) });

const graph = defineGraph({
  id: GRAPH_ID,
  nodes: {
    Doc: {
      type: Document,
      unique: [
        {
          name: "doc_email",
          fields: ["email"],
          scope: "kind",
          collation: "binary",
        },
      ],
    },
  },
  edges: {
    links: { type: links, from: [Document], to: [Document] },
    owns: {
      type: owns,
      from: [Document],
      to: [Document],
      cardinality: "unique",
    },
  },
});

const registry = buildKindRegistry(graph);
const uniqueConstraints = requireDefined(graph.nodes.Doc.unique);
const schema = Document.schema;

/** Every backend member a node write's sidecars can reach. */
const WATCHED_MEMBERS = [
  "insertUnique",
  "insertUniqueBatch",
  "deleteUnique",
  "releaseUniquesByOwner",
  "hardDeleteUniquesByNodeIds",
  "hardDeleteUniquesByConstraints",
  "hardDeleteUniquesByConcreteKind",
  "claimEdgeCardinality",
  "claimEdgeCardinalityGuarded",
  "claimEdgeCardinalityBatch",
  "purgeEdgeClaims",
  "upsertFulltext",
  "upsertFulltextBatch",
  "deleteFulltext",
  "upsertEmbedding",
  "upsertEmbeddingBatch",
  "deleteEmbedding",
  "deleteEmbeddingBatch",
  "insertEdge",
  "commands",
  "insertEdgeNoReturn",
  "insertEdgesBatch",
  "insertEdgesBatchReturning",
  "insertEdgesDurableBatchReturning",
  "updateEdge",
  "updateEdgePropsBatch",
  "deleteEdge",
  "deleteEdgesBatch",
  "hardDeleteEdge",
  "hardDeleteEdgesBatch",
  "insertNode",
  "insertNodeIfAbsent",
  "insertNodeIfAbsentWithSchemaFence",
  "insertNodeWithSchemaFence",
  "insertNodeNoReturn",
  "insertNodesBatch",
  "insertNodesBatchReturning",
  "updateNode",
  "updateResolvedNodesBatch",
  "updateNodeSet",
  "deleteNode",
  "hardDeleteNode",
  "hardDeleteNodesBatch",
] as const;

type WatchedMember = (typeof WATCHED_MEMBERS)[number];
type CallCounts = Record<WatchedMember, number>;

function emptyCounts(): CallCounts {
  return Object.fromEntries(
    WATCHED_MEMBERS.map((member) => [member, 0]),
  ) as CallCounts;
}

/**
 * Counts calls on the backend AND on every transaction-scoped backend it hands
 * out: the session runs inside the write transaction, so counting only the
 * outer object would see nothing.
 */
function withCallCounts(backend: GraphBackend): Readonly<{
  backend: GraphBackend;
  counts: CallCounts;
  /** Every watched call in the order it was issued — see `preRow` / `postRow`. */
  sequence: WatchedMember[];
}> {
  const counts = emptyCounts();
  const sequence: WatchedMember[] = [];

  function wrapMethods<T extends GraphBackend | TransactionBackend>(
    target: T,
  ): T {
    const overlay: Record<string, unknown> = {};
    for (const member of WATCHED_MEMBERS) {
      const original = (target as Record<string, unknown>)[member];
      if (typeof original !== "function") continue;
      overlay[member] = (...args: unknown[]) => {
        counts[member] += 1;
        sequence.push(member);
        return (original as (...a: unknown[]) => unknown).apply(target, args);
      };
    }
    // Restated: every counted member forwards its arguments unchanged, so the
    // node row writes still apply the read-row predicate the target declares.
    overlay["capabilities"] = target.capabilities;
    overlay["commands"] = {
      session: target.commands.session,
      execute(command: GraphCommand, context: GraphCommandExecutionContext) {
        counts.commands += 1;
        sequence.push("commands");
        return target.commands.execute(command, context);
      },
    };
    // Derived, never spread: a fixture built by copying a backend is the #435
    // defect written into the double the store under test then runs against.
    // The cast states what a keyed loop cannot show the compiler — every overlay
    // member IS the target's own function with a counter in front of it.
    return deriveBackend(target, overlay as ExactBackendOverlay<T, Partial<T>>);
  }

  return {
    backend: deriveBackend(wrapMethods(backend), {
      transaction: (fn, options) =>
        backend.transaction((target) => fn(wrapMethods(target)), options),
    }),
    counts,
    sequence,
  };
}

function refuse(): Promise<never> {
  return Promise.reject(new Error("not the write under test"));
}

/** A recorded autocommit that expects none but the given calls. */
function recordingOnly(
  root: GraphBackend,
  expected: Partial<RecordedAutocommit>,
): RecordedAutocommit {
  return {
    root,
    isAvailable: () => true,
    createNode: refuse,
    createNodes: refuse,
    deleteNodes: refuse,
    createEdge: refuse,
    readCompareAndSet: refuse,
    reviseNode: refuse,
    reviseEdge: refuse,
    ...expected,
  };
}

function writeContext(backend: GraphBackend): WritePlanContext {
  return {
    graph,
    graphId: GRAPH_ID,
    registry,
    schemaVersion: undefined,
    historyEnabled: false,
    revisionTrackingEnabled: false,
    revisionSchema: createSqlSchema(),
    claimsVerdict: createClaimsVerdictThunk(backend),
    uniqueSidecarBatch: uniqueSidecarBatchVerdict(backend),
  };
}

function documentProps(id: string): Record<string, unknown> {
  return {
    title: `title ${id}`,
    email: `${id}@example.com`,
    vector: [1, 2, 3, 4],
  };
}

function createWork(id: string): NodeCreateWork {
  const claim = {
    kind: "Doc",
    id,
    props: documentProps(id),
    constraints: uniqueConstraints,
  } as const;
  return {
    params: { graphId: GRAPH_ID, kind: "Doc", id, props: documentProps(id) },
    claim,
    claimPlan: planNodeCreateClaims(
      { graph, graphId: GRAPH_ID, registry },
      claim,
    ),
    sideEffects: {
      kind: "Doc",
      id,
      schema,
      props: documentProps(id),
      uniqueConstraints,
    },
    projections: [],
  };
}

function claimFreeCreateWork(id: string): NodeCreateWork {
  const work = createWork(id);
  const claim = { ...work.claim, constraints: [] };
  return {
    ...work,
    claim,
    claimPlan: planNodeCreateClaims(
      { graph, graphId: GRAPH_ID, registry },
      claim,
    ),
  };
}

const HOOK_CONTEXT: OperationHookContext = {
  operationId: "recorded-write",
  graphId: GRAPH_ID,
  startedAt: new Date(0),
  operation: "create",
  entity: "node",
  kind: "Doc",
  id: "recorded",
};

/** Work of a kind that owes no claim, no fulltext and no embedding. */
function bareCreateWork(id: string): NodeCreateWork {
  const work = claimFreeCreateWork(id);
  return {
    ...work,
    sideEffects: {
      ...work.sideEffects,
      schema: z.object({ title: z.string() }),
      uniqueConstraints: [],
    },
  };
}

function edgeInsertWork(
  id: string,
  fromId: string,
  toId: string,
): EdgeInsertWork {
  const params = {
    graphId: GRAPH_ID,
    id,
    kind: "owns",
    fromKind: "Doc",
    fromId,
    toKind: "Doc",
    toId,
    props: {},
  };
  // Built exactly as the production paths build it — through the claim decider —
  // so a change to what a `unique` kind claims moves this fixture too.
  return {
    params,
    claims: edgeCardinalityClaims(
      edgeCardinalityAxisReferences({ cardinality: "unique" }),
      params,
    ),
  };
}

/** The fixture every case starts from: one live node, one connected edge. */
async function seed(
  backend: GraphBackend,
  id: string,
): Promise<Readonly<{ row: NodeRow }>> {
  await backend.insertNode({
    graphId: GRAPH_ID,
    kind: "Doc",
    id,
    props: documentProps(id),
  });
  // A second endpoint, so a batch case can create two `unique` edges from one
  // source without the two contending for the same claim row.
  await backend.insertNode({
    graphId: GRAPH_ID,
    kind: "Doc",
    id: `${id}-b`,
    props: documentProps(`${id}-b`),
  });
  await backend.insertEdge({
    graphId: GRAPH_ID,
    kind: "links",
    id: `edge-${id}`,
    fromKind: "Doc",
    fromId: id,
    toKind: "Doc",
    toId: id,
    props: {},
  });
  return {
    row: requireDefined(await backend.getNode(GRAPH_ID, "Doc", id)),
  };
}

async function tombstone(
  backend: GraphBackend,
  id: string,
): Promise<TombstonedNodeRow> {
  await backend.deleteNode({ graphId: GRAPH_ID, kind: "Doc", id });
  const row = requireDefined(await backend.getNode(GRAPH_ID, "Doc", id));
  if (row.deleted_at === undefined) throw new Error("Expected a tombstone.");
  return row as TombstonedNodeRow;
}

function liveRow(row: NodeRow): LiveNodeRow {
  if (row.deleted_at !== undefined) throw new Error("Expected a live row.");
  return row as LiveNodeRow;
}

type Case = Readonly<{
  /** Prepares fixture rows and returns the row work to run. */
  run: (
    raw: GraphBackend,
  ) => Promise<(session: WriteSession) => Promise<unknown>>;
  /**
   * Members this method MUST reach, each at least once. An EMPTY list is the
   * claim "this write obliges no derived data" and is asserted as such: see the
   * exclusivity check in the runner.
   */
  sidecars: readonly WatchedMember[];
  /** The primary row statement, asserted so a no-op case cannot pass. */
  row: WatchedMember;
  /**
   * Sidecars that must be issued BEFORE the row — the claim placements. A claim
   * issued after the row it gates is not a fence, so its POSITION is as
   * load-bearing as its presence, and presence alone is what `sidecars` checks.
   */
  preRow?: readonly WatchedMember[];
  /**
   * CLAIM writes that must follow the row: a claim whose own key is the fence
   * may be issued after the row it fences, and those are the entries here.
   */
  postRowClaims?: readonly WatchedMember[];
  /**
   * SYNC FANS, which must follow the row AND every post-row claim: derived data
   * with no claim to make, which must not be written for a row that never landed
   * nor before the reservation the row depends on. The two fans are issued
   * concurrently, so their order relative to EACH OTHER is deliberately not
   * asserted — only their position relative to the row and the claims.
   */
  postRowFans?: readonly WatchedMember[];
  /**
   * The plan this row work runs under. It selects no behavior here — neither
   * the constraint probe nor identity participation is under test — but a node
   * case running an edge plan (or the reverse) would misdescribe the write.
   */
  plan: WritePlan;
}>;

const NODE_PLAN = nodeWritePlan(undefined, false);
const EDGE_PLAN = edgeWritePlan(undefined);

/**
 * The methods whose one statement carries the sidecars itself, so none is a
 * member call. Their own tests below check what they hand it and refuse.
 */
type SelfRecordingMethod =
  | "createRecordedNode"
  | "createRecordedEdge"
  | "reviseRecordedNode"
  | "reviseRecordedEdge"
  | "retireRecordedEdge";

/**
 * These take and give back the claims of rows that other methods write; checked
 * by `tests/backends/postgres/claim-acquisition-order.test.ts` and
 * `tests/backends/integration/node-restore-batch.ts`.
 */
type ClaimOnlyMethod = "reserveNodeClaims" | "releaseReservedNodeClaims";

/**
 * Exhaustive over the session by type: a method with no case here does not
 * compile.
 */
const CASES: Record<
  Exclude<keyof WriteSession, SelfRecordingMethod | ClaimOnlyMethod>,
  Case
> = {
  createNode: {
    run: () =>
      Promise.resolve((session) => session.createNode(createWork("a"))),
    sidecars: ["insertUnique", "upsertFulltext", "upsertEmbedding"],
    row: "insertNode",
    // The fixture's constraint is `scope: "kind"`, whose own primary key IS the
    // fence, so its claim keeps the POST-insert placement it ships with. The
    // PRE-insert placement — a scope spanning kinds, where the claim is the only
    // fence — is pinned in `write-plan-statement-order.test.ts`, against real
    // SQL and a `kindWithSubClasses` scope.
    postRowClaims: ["insertUnique"],
    postRowFans: ["upsertFulltext", "upsertEmbedding"],
    plan: NODE_PLAN,
  },
  createNodeIfAbsent: {
    run: () =>
      Promise.resolve((session) =>
        session.createNodeIfAbsent(claimFreeCreateWork("a")),
      ),
    sidecars: ["upsertFulltext", "upsertEmbedding"],
    row: "insertNodeIfAbsent",
    postRowFans: ["upsertFulltext", "upsertEmbedding"],
    plan: NODE_PLAN,
  },
  createNodeIfAbsentWithSchemaFence: {
    run: () =>
      Promise.resolve((session) =>
        session.createNodeIfAbsentWithSchemaFence(
          claimFreeCreateWork("schema-a"),
          {
            expectedVersion: 1,
            graphId: GRAPH_ID,
          },
        ),
      ),
    sidecars: ["upsertFulltext", "upsertEmbedding"],
    row: "insertNodeIfAbsentWithSchemaFence",
    postRowFans: ["upsertFulltext", "upsertEmbedding"],
    plan: NODE_PLAN,
  },
  createNodeWithSchemaFence: {
    run: () =>
      Promise.resolve((session) =>
        session.createNodeWithSchemaFence(claimFreeCreateWork("schema-b"), {
          expectedVersion: 1,
          graphId: GRAPH_ID,
        }),
      ),
    sidecars: ["upsertFulltext", "upsertEmbedding"],
    row: "insertNodeWithSchemaFence",
    postRowFans: ["upsertFulltext", "upsertEmbedding"],
    plan: NODE_PLAN,
  },
  createNodeNoReturn: {
    run: () =>
      Promise.resolve((session) => session.createNodeNoReturn(createWork("b"))),
    sidecars: ["insertUnique", "upsertFulltext", "upsertEmbedding"],
    row: "insertNodeNoReturn",
    postRowClaims: ["insertUnique"],
    postRowFans: ["upsertFulltext", "upsertEmbedding"],
    plan: NODE_PLAN,
  },
  createNodes: {
    run: () =>
      Promise.resolve((session) =>
        session.createNodes([createWork("c"), createWork("d")], []),
      ),
    sidecars: [
      "insertUniqueBatch",
      "upsertFulltextBatch",
      "upsertEmbeddingBatch",
    ],
    row: "insertNodesBatchReturning",
    postRowClaims: ["insertUniqueBatch"],
    postRowFans: ["upsertFulltextBatch", "upsertEmbeddingBatch"],
    plan: NODE_PLAN,
  },
  createNodesNoReturn: {
    run: () =>
      Promise.resolve((session) =>
        session.createNodesNoReturn([createWork("e"), createWork("f")], []),
      ),
    sidecars: [
      "insertUniqueBatch",
      "upsertFulltextBatch",
      "upsertEmbeddingBatch",
    ],
    row: "insertNodesBatch",
    postRowClaims: ["insertUniqueBatch"],
    postRowFans: ["upsertFulltextBatch", "upsertEmbeddingBatch"],
    plan: NODE_PLAN,
  },
  reviseNode: {
    run: async (raw) => {
      const { row } = await seed(raw, "g");
      return (session) =>
        session.reviseNode(
          {
            existing: liveRow(row),
            schema,
            // A CHANGED unique key: the new key is reserved and the owner's
            // other claims are released by owner.
            claimTransition: nodeClaimTransition(
              row,
              rowPropsToObject(row.props),
              {
                ...documentProps("g"),
                title: "revised",
                email: "g-revised@example.com",
              },
              uniqueConstraints,
            ),
          },
          { validityLowerBound: {} },
        );
    },
    sidecars: [
      "insertUnique",
      "releaseUniquesByOwner",
      "upsertFulltext",
      "upsertEmbedding",
    ],
    row: "updateNode",
    plan: NODE_PLAN,
  },
  retireNode: {
    run: async (raw) => {
      const { row } = await seed(raw, "h");
      return (session) =>
        session.retireNode({
          existing: liveRow(row),
          schema,
          uniqueConstraints,
          onDelete: "cascade",
        });
    },
    // The edge cascade is the sidecar family that lives one module away.
    sidecars: [
      "deleteEdgesBatch",
      "releaseUniquesByOwner",
      "deleteFulltext",
      "deleteEmbedding",
    ],
    row: "deleteNode",
    plan: NODE_PLAN,
  },
  purgeNode: {
    run: async (raw) => {
      await seed(raw, "i");
      // eslint-disable-next-line unicorn/consistent-function-scoping -- every case returns its row work the same way; hoisting this one would make the table read as if it were different.
      return (session) =>
        session.purgeNode({
          kind: "Doc",
          id: "i",
          schema,
          onDelete: "cascade",
        });
    },
    sidecars: ["hardDeleteEdgesBatch", "deleteEmbedding"],
    row: "hardDeleteNode",
    plan: NODE_PLAN,
  },
  purgeNodes: {
    run: async (raw) => {
      await seed(raw, "pn");
      // eslint-disable-next-line unicorn/consistent-function-scoping -- every case returns its row work the same way; hoisting this one would make the table read as if it were different.
      return (session) =>
        session.purgeNodes({
          kind: "Doc",
          schema,
          ids: ["pn"],
          // The verdict the caller judged: the seeded self-loop.
          removedEdgeIds: ["edge-pn"],
        });
    },
    // The verdict's edges, then the rows (with their uniqueness and fulltext
    // rows) in one batch, then the embeddings in one batch per field.
    sidecars: ["hardDeleteEdgesBatch", "deleteEmbeddingBatch"],
    row: "hardDeleteNodesBatch",
    plan: NODE_PLAN,
  },
  reviveNode: {
    run: async (raw) => {
      await seed(raw, "j");
      const row = await tombstone(raw, "j");
      return (session) =>
        session.reviveNode({ existing: row, schema, uniqueConstraints });
    },
    sidecars: ["insertUnique", "upsertFulltext", "upsertEmbedding"],
    row: "updateNode",
    plan: NODE_PLAN,
  },
  deleteCompositionEdges: {
    run: async (raw) => {
      // A CONSTRAINED kind, exactly as `purgeEdge`'s fixture: the claim
      // release is a statement this case can observe, which an
      // unconstrained kind's edge would not exercise.
      await raw.insertNode({
        graphId: GRAPH_ID,
        kind: "Doc",
        id: "cascade-edges",
        props: documentProps("cascade-edges"),
      });
      await raw.insertNode({
        graphId: GRAPH_ID,
        kind: "Doc",
        id: "cascade-edges-b",
        props: documentProps("cascade-edges-b"),
      });
      await raw.insertEdge({
        graphId: GRAPH_ID,
        kind: "owns",
        id: "edge-owns-cascade",
        fromKind: "Doc",
        fromId: "cascade-edges",
        toKind: "Doc",
        toId: "cascade-edges-b",
        props: {},
      });
      // eslint-disable-next-line unicorn/consistent-function-scoping -- every case returns its row work the same way; hoisting this one would make the table read as if it were different.
      return (session) =>
        session.deleteCompositionEdges(["edge-owns-cascade"], "hard");
    },
    // The composition cascade's explicit consumed-edge cleanup routes
    // through the SAME batched delete `retireNode` / `purgeNode` use, even
    // for a single edge id.
    sidecars: ["purgeEdgeClaims"],
    row: "hardDeleteEdgesBatch",
    postRowClaims: ["purgeEdgeClaims"],
    plan: EDGE_PLAN,
  },
  reviseNodeSet: {
    run: async (raw) => {
      await seed(raw, "k");
      const candidates = asCompiledSelectSql(sql`
        SELECT id AS n_id
        FROM ${createSqlSchema(raw.tableNames).nodesTable}
        WHERE graph_id = ${GRAPH_ID} AND kind = 'Doc' AND id = 'k'
      `);
      return (session) =>
        session.reviseNodeSet(
          {
            operation: "updateWhere",
            kind: "Doc",
            schema,
            uniqueConstraints,
            // A CHANGED unique key, for the same reason as `reviseNode`: the
            // set update drops every affected node's entries key-blind and
            // rebuilds them from the after-images.
            patch: {
              title: "set-revised",
              email: "k-revised@example.com",
            },
            unsetProperties: [],
            candidateIds: candidates,
            candidateIdColumn: "n_id",
          },
          { validityLowerBound: {} },
        );
    },
    sidecars: [
      "hardDeleteUniquesByNodeIds",
      "insertUniqueBatch",
      "upsertFulltextBatch",
      "upsertEmbeddingBatch",
    ],
    row: "updateNodeSet",
    // The set update writes its row FIRST — the after-images its claims are
    // computed from are not knowable before the statement runs — so every claim
    // here is a post-row one, and the fans still follow them.
    postRowClaims: ["hardDeleteUniquesByNodeIds", "insertUniqueBatch"],
    postRowFans: ["upsertFulltextBatch", "upsertEmbeddingBatch"],
    plan: NODE_PLAN,
  },
  reviseResolvedNodes: {
    run: async (raw) => {
      const { row } = await seed(raw, "resolved");
      return (session) =>
        session.reviseResolvedNodes({
          schema,
          uniqueConstraints,
          claimMoves: new Map([
            [row.id, { constraints: uniqueConstraints, whole: true }],
          ]),
          entries: [
            {
              graphId: GRAPH_ID,
              kind: "Doc",
              id: row.id,
              props: {
                ...documentProps("resolved"),
                title: "resolved-revised",
                email: "resolved-revised@example.com",
              },
              expectedVersion: row.version,
              expectedProps: rowPropsToJsonText(row.props),
            },
          ],
        });
    },
    sidecars: [
      "hardDeleteUniquesByNodeIds",
      "insertUniqueBatch",
      "upsertFulltextBatch",
      "upsertEmbeddingBatch",
    ],
    row: "updateResolvedNodesBatch",
    postRowClaims: ["hardDeleteUniquesByNodeIds", "insertUniqueBatch"],
    postRowFans: ["upsertFulltextBatch", "upsertEmbeddingBatch"],
    plan: NODE_PLAN,
  },
  createEdge: {
    run: async (raw) => {
      await seed(raw, "l");
      const work = edgeInsertWork("edge-new-l", "l", "l-b");
      return (session) => session.createEdge(work);
    },
    sidecars: ["claimEdgeCardinalityGuarded"],
    row: "insertEdge",
    preRow: ["claimEdgeCardinalityGuarded"],
    plan: EDGE_PLAN,
  },
  createEdgeWithPlan: {
    run: async (raw) => {
      await seed(raw, "fused");
      return createEdgeWithPlan;
    },
    sidecars: [],
    row: "commands",
    plan: EDGE_PLAN,
  },
  createEdgeNoReturn: {
    run: async (raw) => {
      await seed(raw, "m");
      const work = edgeInsertWork("edge-new-m", "m", "m-b");
      return (session) => session.createEdgeNoReturn(work);
    },
    sidecars: ["claimEdgeCardinalityGuarded"],
    row: "insertEdgeNoReturn",
    preRow: ["claimEdgeCardinalityGuarded"],
    plan: EDGE_PLAN,
  },
  createEdges: {
    run: async (raw) => {
      await seed(raw, "n");
      const work = [
        edgeInsertWork("edge-new-n1", "n", "n"),
        edgeInsertWork("edge-new-n2", "n", "n-b"),
      ];
      return (session) => session.createEdges(work);
    },
    sidecars: ["claimEdgeCardinalityBatch"],
    row: "insertEdgesBatchReturning",
    preRow: ["claimEdgeCardinalityBatch"],
    plan: EDGE_PLAN,
  },
  createEdgesDurable: {
    run: async (raw) => {
      await seed(raw, "durable");
      const work = [
        edgeInsertWork("edge-new-durable-1", "durable", "durable"),
        edgeInsertWork("edge-new-durable-2", "durable", "durable-b"),
      ].map((item) => ({
        ...item,
        params: {
          ...item.params,
          matchIdentity: { name: "owns-endpoints", key: item.params.id },
        },
      }));
      return (session) => requireDefined(session.createEdgesDurable)(work);
    },
    sidecars: ["claimEdgeCardinalityBatch"],
    row: "insertEdgesDurableBatchReturning",
    preRow: ["claimEdgeCardinalityBatch"],
    plan: EDGE_PLAN,
  },
  createEdgesNoReturn: {
    run: async (raw) => {
      await seed(raw, "o");
      const work = [
        edgeInsertWork("edge-new-o1", "o", "o"),
        edgeInsertWork("edge-new-o2", "o", "o-b"),
      ];
      return (session) => session.createEdgesNoReturn(work);
    },
    sidecars: ["claimEdgeCardinalityBatch"],
    row: "insertEdgesBatch",
    preRow: ["claimEdgeCardinalityBatch"],
    plan: EDGE_PLAN,
  },
  reviseEdge: {
    run: async (raw) => {
      await seed(raw, "p");
      const work = { id: "edge-p", props: {}, claims: [] };
      return (session) =>
        session.reviseEdge(work, {
          validityLowerBound: {},
          // An in-place props update re-admits the row to no counted population,
          // so it reads no stored end and asserts none.
          validityUpperBound: {},
          storedProps: {},
          // The kind the seeded row carries: an edge update always asserts the
          // identity it resolved the row under, and the applier carries it
          // into the statement's own `WHERE`.
          edgeIdentity: { kind: "links" },
        });
    },
    sidecars: [],
    row: "updateEdge",
    plan: EDGE_PLAN,
  },
  reviseHeldEdgeProps: {
    run: async (raw) => {
      await seed(raw, "p-batch-1");
      await seed(raw, "p-batch-2");
      // eslint-disable-next-line unicorn/consistent-function-scoping -- every case returns its row work beside the fixture it closes over.
      return (session) =>
        session.reviseHeldEdgeProps("links", [
          { id: "edge-p-batch-1", props: {} },
          { id: "edge-p-batch-2", props: {} },
        ]);
    },
    sidecars: [],
    row: "updateEdgePropsBatch",
    plan: EDGE_PLAN,
  },
  retireEdge: {
    run: async (raw) => {
      await seed(raw, "q");
      const work = { id: "edge-q", kind: "links" };
      return (session) => session.retireEdge(work);
    },
    sidecars: [],
    row: "deleteEdge",
    plan: EDGE_PLAN,
  },
  retireEdges: {
    run: async (raw) => {
      await seed(raw, "q-batch-1");
      await seed(raw, "q-batch-2");
      // eslint-disable-next-line unicorn/consistent-function-scoping -- every case returns its row work beside the fixture it closes over.
      return (session) =>
        session.retireEdges([
          { id: "edge-q-batch-1", kind: "links" },
          { id: "edge-q-batch-2", kind: "links" },
        ]);
    },
    sidecars: [],
    row: "deleteEdgesBatch",
    plan: EDGE_PLAN,
  },
  purgeEdge: {
    run: async (raw) => {
      await seed(raw, "r");
      // A CONSTRAINED kind, so the claim release is a statement this case can
      // observe: an unconstrained kind holds no claim and pays nothing for one.
      const work = await (async () => {
        await raw.insertEdge({
          graphId: GRAPH_ID,
          kind: "owns",
          id: "edge-owns-r",
          fromKind: "Doc",
          fromId: "r",
          toKind: "Doc",
          toId: "r-b",
          props: {},
        });
        return { id: "edge-owns-r", kind: "owns", holdsCardinalityClaim: true };
      })();
      return (session) => session.purgeEdge(work);
    },
    sidecars: ["purgeEdgeClaims"],
    row: "hardDeleteEdge",
    postRowClaims: ["purgeEdgeClaims"],
    plan: EDGE_PLAN,
  },
  purgeEdges: {
    run: async (raw) => {
      await seed(raw, "s-batch-1");
      await seed(raw, "s-batch-2");
      // A CONSTRAINED kind, as `purgeEdge`'s fixture: the set's ONE claim
      // release is a statement this case can observe.
      for (const suffix of ["s-batch-1", "s-batch-2"]) {
        await raw.insertEdge({
          graphId: GRAPH_ID,
          kind: "owns",
          id: `edge-owns-${suffix}`,
          fromKind: "Doc",
          fromId: suffix,
          toKind: "Doc",
          toId: `${suffix}-b`,
          props: {},
        });
      }
      // eslint-disable-next-line unicorn/consistent-function-scoping -- every case returns its row work beside the fixture it closes over.
      return (session) =>
        session.purgeEdges([
          {
            id: "edge-owns-s-batch-1",
            kind: "owns",
            holdsCardinalityClaim: true,
          },
          {
            id: "edge-owns-s-batch-2",
            kind: "owns",
            holdsCardinalityClaim: true,
          },
        ]);
    },
    sidecars: ["purgeEdgeClaims"],
    row: "hardDeleteEdgesBatch",
    postRowClaims: ["purgeEdgeClaims"],
    plan: EDGE_PLAN,
  },
};

describe("write session sidecar completeness", () => {
  it.each(["ordinary", "schema-fenced"] as const)(
    "refuses a %s insert-if-absent unit that carries claims",
    async (mode) => {
      const { backend: raw } = createLocalSqliteBackend();
      try {
        await createStoreWithSchema(graph, raw);
        const { backend, counts } = withCallCounts(raw);

        await expect(
          runWritePlan(
            writeContext(backend),
            NODE_PLAN,
            backend,
            ({ session }) =>
              mode === "ordinary" ?
                session.createNodeIfAbsent(createWork(`claimed-${mode}`))
              : session.createNodeIfAbsentWithSchemaFence(
                  createWork(`claimed-${mode}`),
                  { expectedVersion: 1, graphId: GRAPH_ID },
                ),
          ),
        ).rejects.toBeInstanceOf(CompilerInvariantError);
        expect(counts.insertNodeIfAbsent).toBe(0);
        expect(counts.insertNodeIfAbsentWithSchemaFence).toBe(0);
      } finally {
        await raw.close();
      }
    },
  );

  it.each([
    ["an open transaction", {}, "managed"],
    ["a window", { validTo: "2999-01-01T00:00:00.000Z" }, "autocommit"],
    [
      "a claim",
      { claims: edgeInsertWork("recorded-edge", "a", "b").claims },
      "autocommit",
    ],
  ] as const)(
    "refuses a self-recording edge update given %s",
    async (_owed, owed, boundary) => {
      const { backend: raw } = createLocalSqliteBackend();
      try {
        await createStoreWithSchema(graph, raw);
        for (const id of ["a", "b"]) await seed(raw, id);
        const { params } = edgeInsertWork("recorded-edge", "a", "b");
        const row = await raw.insertEdge(params);
        const sent: unknown[] = [];
        const autocommit = recordingOnly(raw, {
          reviseEdge: (update) => {
            sent.push(update);
            return Promise.resolve(undefined);
          },
        });
        const context: HookedWritePlanContext = {
          ...writeContext(raw),
          withOperationHooks: (_hook, run) => run(),
        };
        const props = { note: "revised" };
        const update = (
          stated: Partial<EdgeUpdateWork>,
          kind: "autocommit" | "managed",
        ): Promise<unknown> =>
          executeWriteProgram(
            context,
            kind === "managed" ?
              { kind, entry: raw, opContext: undefined }
            : { kind, entry: raw, transactional: raw, opContext: HOOK_CONTEXT },
            EDGE_PLAN,
            ({ session }) =>
              session.reviseRecordedEdge(
                { id: row.id, props, claims: [], ...stated },
                row,
                { expectedVersion: 1, graphId: GRAPH_ID },
                autocommit,
              ),
            undefined,
          );

        await expect(update(owed, boundary)).rejects.toBeInstanceOf(
          CompilerInvariantError,
        );
        expect(sent).toEqual([]);

        await update({}, "autocommit");
        const revised = { action: "update", existing: row, props };
        expect(sent).toEqual([revised]);

        const retire = (kind: "autocommit" | "managed"): Promise<unknown> =>
          executeWriteProgram(
            context,
            kind === "managed" ?
              { kind, entry: raw, opContext: undefined }
            : { kind, entry: raw, transactional: raw, opContext: HOOK_CONTEXT },
            EDGE_PLAN,
            ({ session }) =>
              session.retireRecordedEdge(
                row,
                { expectedVersion: 1, graphId: GRAPH_ID },
                autocommit,
              ),
            undefined,
          );
        await expect(retire("managed")).rejects.toBeInstanceOf(
          CompilerInvariantError,
        );
        expect(sent).toEqual([revised]);
        await retire("autocommit");
        expect(sent).toEqual([revised, { action: "delete", existing: row }]);
      } finally {
        await raw.close();
      }
    },
  );

  it.each([
    ["a claim", true, "autocommit"],
    ["an open transaction", false, "managed"],
  ] as const)(
    "refuses a self-recording edge create given %s",
    async (_owed, owesClaim, kind) => {
      const { backend: raw } = createLocalSqliteBackend();
      try {
        await createStoreWithSchema(graph, raw);
        const created: string[] = [];
        const autocommit = recordingOnly(raw, {
          createEdge: (params) => {
            created.push(params.id);
            return Promise.resolve(undefined);
          },
        });
        const context: HookedWritePlanContext = {
          ...writeContext(raw),
          withOperationHooks: (_hook, run) => run(),
        };
        const create = (
          item: EdgeInsertWork,
          boundary: "autocommit" | "managed",
        ): Promise<unknown> =>
          executeWriteProgram(
            context,
            boundary === "managed" ?
              { kind: boundary, entry: raw, opContext: undefined }
            : {
                kind: boundary,
                entry: raw,
                transactional: raw,
                opContext: HOOK_CONTEXT,
              },
            EDGE_PLAN,
            ({ session }) =>
              session.createRecordedEdge(
                item,
                { expectedVersion: 1, graphId: GRAPH_ID },
                autocommit,
              ),
            undefined,
          );
        const { claims, ...bare } = edgeInsertWork("recorded-edge", "a", "b");
        expect(claims).not.toEqual([]);

        await expect(
          create({ ...bare, claims: owesClaim ? claims : [] }, kind),
        ).rejects.toBeInstanceOf(CompilerInvariantError);
        expect(created).toEqual([]);

        await create({ ...bare, claims: [] }, "autocommit");
        expect(created).toEqual(["recorded-edge"]);
      } finally {
        await raw.close();
      }
    },
  );

  it.each([
    ["a claim", () => createWork("recorded-claim"), "autocommit"],
    [
      "projections of an id its caller chose",
      () => claimFreeCreateWork("recorded-fan"),
      "autocommit",
    ],
    ["an open transaction", () => bareCreateWork("recorded-tx"), "managed"],
  ] as const)(
    "refuses a self-recording create given %s",
    async (_owed, work, boundary) => {
      const { backend: raw } = createLocalSqliteBackend();
      try {
        await createStoreWithSchema(graph, raw);
        const created: string[] = [];
        const projected: string[] = [];
        const autocommit = recordingOnly(raw, {
          createNode: (params, _fence, _claim, projections) => {
            created.push(params.id);
            projected.push(...projections.map(({ kind }) => kind));
            return Promise.resolve(raw.insertNode(params));
          },
        });
        const context: HookedWritePlanContext = {
          ...writeContext(raw),
          withOperationHooks: (_hook, run) => run(),
        };
        const create = (
          item: NodeCreateWork,
          kind: "autocommit" | "managed",
        ): Promise<unknown> =>
          executeWriteProgram(
            context,
            kind === "managed" ?
              { kind, entry: raw, opContext: undefined }
            : { kind, entry: raw, transactional: raw, opContext: HOOK_CONTEXT },
            NODE_PLAN,
            ({ session }) =>
              session.createRecordedNode(
                item,
                { expectedVersion: 1, graphId: GRAPH_ID },
                autocommit,
              ),
            undefined,
          );

        await expect(create(work(), boundary)).rejects.toBeInstanceOf(
          CompilerInvariantError,
        );
        expect(created).toEqual([]);

        // The same call with nothing owed and no transaction is carried out.
        await create(bareCreateWork("recorded-bare"), "autocommit");
        expect(created).toEqual(["recorded-bare"]);
        expect(projected).toEqual([]);

        // The fixture's `projections` is empty: what the row owes is resolved
        // from its schema, not taken from the caller.
        await create(
          { ...claimFreeCreateWork("recorded-own"), idGenerated: true },
          "autocommit",
        );
        expect(projected.toSorted()).toEqual(["embedding", "fulltext"]);
      } finally {
        await raw.close();
      }
    },
  );

  it("hands a self-recording update what it owes, and declines what it cannot carry", async () => {
    const { backend: raw } = createLocalSqliteBackend();
    try {
      await createStoreWithSchema(graph, raw);
      const { row } = await seed(raw, "recorded-update");
      const sent: (readonly string[])[] = [];
      const autocommit = recordingOnly(raw, {
        reviseNode: (params, _fence, projections) => {
          expect(params).toMatchObject({
            expectedVersion: row.version,
            expectedProps: rowPropsToJsonText(row.props),
          });
          sent.push(projections.map(({ kind }) => kind).toSorted());
          return Promise.resolve(row);
        },
      });
      const context: HookedWritePlanContext = {
        ...writeContext(raw),
        withOperationHooks: (_hook, run) => run(),
      };
      const update = (
        changes: Record<string, unknown>,
        kind: "autocommit" | "managed" = "autocommit",
        stated: Readonly<{ validTo?: string }> = {},
      ): Promise<unknown> =>
        executeWriteProgram(
          context,
          kind === "managed" ?
            { kind, entry: raw, opContext: undefined }
          : { kind, entry: raw, transactional: raw, opContext: HOOK_CONTEXT },
          NODE_PLAN,
          ({ session }) =>
            session.reviseRecordedNode(
              {
                existing: liveRow(row),
                schema,
                claimTransition: nodeClaimTransition(
                  row,
                  rowPropsToObject(row.props),
                  { ...documentProps("recorded-update"), ...changes },
                  uniqueConstraints,
                ),
                ...stated,
              },
              { expectedVersion: 1, graphId: GRAPH_ID },
              autocommit,
            ),
          undefined,
        );

      await expect(update({}, "managed")).rejects.toBeInstanceOf(
        CompilerInvariantError,
      );
      await expect(
        update({}, "autocommit", { validTo: "2999-01-01T00:00:00.000Z" }),
      ).rejects.toBeInstanceOf(CompilerInvariantError);
      expect(await update({ email: "moved@example.com" })).toBeUndefined();
      expect(await update({ vector: undefined })).toBeUndefined();
      expect(sent).toEqual([]);

      expect(await update({ title: "revised" })).toEqual(row);
      expect(sent).toEqual([["embedding", "fulltext"]]);
    } finally {
      await raw.close();
    }
  });

  for (const [method, testCase] of Object.entries(CASES)) {
    it(`${method} applies every sidecar its row work obliges`, async () => {
      const { backend: raw } = createLocalSqliteBackend();
      try {
        // Fulltext and vector storage are provisioned at boot, not by a write:
        // the session under test issues the sidecar statements, it does not
        // create their tables.
        await createStoreWithSchema(graph, raw);
        const rowWork = await testCase.run(raw);
        const { backend, counts, sequence } = withCallCounts(raw);

        await runWritePlan(
          writeContext(backend),
          testCase.plan,
          backend,
          ({ session }) =>
            // `CASES` is heterogeneous by plan family. `Object.entries` erases
            // the correlation between each plan and its row-work session, while
            // the exhaustive table above establishes that correlation per entry.
            rowWork(session as WriteSession),
        );

        const missing = [testCase.row, ...testCase.sidecars].filter(
          (member) => counts[member] === 0,
        );
        expect(missing).toEqual([]);

        // A method that declares NO sidecars is claiming something, not
        // omitting something — an edge write obliges no derived data — so the
        // empty list is asserted rather than trusted: nothing but the row
        // statement may reach the backend. A method that DOES declare sidecars
        // is checked by the list above; this adds nothing for it.
        const undeclared =
          testCase.sidecars.length === 0 ?
            WATCHED_MEMBERS.filter(
              (member) => member !== testCase.row && counts[member] > 0,
            )
          : [];
        expect(undeclared).toEqual([]);

        // …and each declared sidecar sits on the side of the row its PLACEMENT
        // says it does. A claim issued after the row it gates is not a fence,
        // and derived data written before the row can describe a row that never
        // landed, so position is a separate assertion from presence.
        const rowAt = sequence.indexOf(testCase.row);
        const postRowClaims = testCase.postRowClaims ?? [];
        const postRowFans = testCase.postRowFans ?? [];
        const at = (member: WatchedMember): number => sequence.indexOf(member);
        const misplaced = [
          ...(testCase.preRow ?? []).filter((member) => at(member) > rowAt),
          ...[...postRowClaims, ...postRowFans].filter(
            (member) => at(member) < rowAt,
          ),
          // A fan before any claim the same write owes would be derived data
          // written against a reservation nobody had taken yet.
          ...postRowFans.filter((fan) =>
            postRowClaims.some((claim) => at(fan) < at(claim)),
          ),
        ];
        expect(misplaced).toEqual([]);
      } finally {
        await raw.close();
      }
    });
  }
});
