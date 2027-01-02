/**
 * The only sanctioned surface that mutates graph state.
 *
 * Every method is a FUSED unit — the primary row plus every sidecar that row
 * obliges — so "a new write path forgot a sidecar" stops being expressible:
 * there is no row-only primitive for a migrated module to call, because the
 * raw backend members are banned outside the step and sidecar modules the
 * session composes.
 *
 * ## Names
 *
 * Deliberately disjoint from `WRITE_MEMBER_KEYS`. The lint rule that certifies
 * this migration is `no-restricted-syntax`, which is receiver-blind: a session
 * method named `insertNode` would be flagged by the very rule that enforces
 * the seam. Renaming is chosen over a type-aware rule because the alternative
 * is a custom rule package plus type information on the lint program — real
 * infrastructure, bought only to permit a name collision we do not need.
 *
 * ## The type grows per batch, and that is load-bearing
 *
 * A method exists only once the step module it delegates to exists. B0 shipped
 * the eight node methods whose delegates (`node-write-pipeline.ts`'s four
 * steps, `insert-dispatch.ts`'s four insert shapes) were already here; B1b
 * added `reviseNodeSet` in the same commit as `applyNodeSetUpdate`, and B2
 * added the seven edge methods in the same commit as `edge-write-pipeline.ts`.
 * That schedule is what lets this module spell NO banned member call at any
 * commit — which is why it needs no lint exemption on the day it lands or on
 * any day after.
 *
 * ## Four insert shapes, not three
 *
 * `insert-dispatch.ts` exposes `one`, `oneNoReturn`, `batch` and
 * `batchReturning`, and all four are live today. `createNodes` maps to the
 * RETURNING batch; `createNodesNoReturn` maps to the no-return batch.
 * Collapsing the two would make the migrating call sites emit
 * `insertNodesBatchReturning` where they emit `insertNodesBatch` today — a
 * statement change the no-behavior-change invariant forbids.
 */
import { type z } from "zod";

import { isTrustedBundledCommandPort } from "../../backend/bundled-member-trust";
import { type UNIQUE_SIDECAR_BATCH } from "../../backend/capabilities/bundle-registry";
import {
  isDecidedByItsOwnClaimRow,
  supportsNodeCreatePlan,
  supportsNodeInsertProjections,
} from "../../backend/capabilities/node-insert-projections";
import {
  type BundleVerdictOf,
  type ClaimsVerdictThunk,
} from "../../backend/capabilities/resolve";
import { executeAuthoritativeGraphCommand } from "../../backend/command-contract";
import { deriveBackend } from "../../backend/derive-backend";
import type { UpdateNodeSetResult } from "../../backend/types";
import {
  type BackendIdentity,
  type ClaimEdgeCardinalityParams,
  type DurableEdgeBatchMembers,
  type EdgeCreateCommand,
  type EdgeCreateCommandResult,
  type EdgeRow,
  type FulltextOperationBackend,
  type GraphBackend,
  type GraphEntityReadBackend,
  type InsertEdgeParams,
  type InsertNodeParams,
  isLiveNodeRowPresent,
  type LiveNodeRow,
  type NodeCreateCommand,
  type NodeInsertProjection,
  type NodeRow,
  type QueryExecutionBackend,
  type RawQueryExecutionBackend,
  type RawStatementExecutionBackend,
  type ResolvedNodeUpdateBatchEntry,
  type SchemaReadBackend,
  type SchemaWriteFenceParams,
  type SqlCompilationBackend,
  type TombstonedNodeRow,
  type UniqueConstraintBackend,
  type UpdateEdgePropsBatchParams,
  type VectorOperationBackend,
} from "../../backend/types";
import { type GraphDef } from "../../core/define-graph";
import { type DeleteBehavior, type UniqueConstraint } from "../../core/types";
import {
  CompilerInvariantError,
  ConfigurationError,
  UnsupportedBackendCapabilityError,
} from "../../errors";
import { type KindRegistry } from "../../registry/kind-registry";
import { type Assert, type Equal } from "../../utils/type-assert";
import {
  claimEdgeCardinalities,
  claimEdgeCardinalityBatch,
} from "../claims/edge-claims";
import {
  alreadyAppliedRowWrite,
  checkUniquenessConstraints,
  createUniquenessContext,
  keepsEveryNodeClaim,
  type NodeClaimItem,
  type NodeClaimMove,
  type NodeClaimReservation,
  type NodeClaimTransition,
  type NodeCreateClaimPlan,
  planNodeCreateClaims,
  refuseNodeCreateClaimError,
  releaseReservedNodeClaims,
  withNodeCreateClaims,
  withNodeCreateClaimsBatch,
} from "../claims/node-claims";
import { removesNodeEmbedding } from "../embedding-sync";
import {
  edgeInsertDispatch,
  nodeInsertDispatch,
  runInsertBatch,
  runInsertBatchReturning,
  runInsertIfAbsent,
  runInsertNoReturn,
} from "../insert-dispatch";
import {
  type OperationEntry,
  type OperationScoped,
  scopeWriteFrameTarget,
  type StatementBackend,
  type StoreTransactionBackend,
} from "../operation-scope";
import type { RecordedAutocommit } from "../recorded-capture/autocommit";
import { type GraphWriteLock } from "../recorded-capture/clock";
import { AutocommitWriteRequiresTransaction } from "./autocommit-single-statement";
import {
  applyEdgeHardDelete,
  applyEdgeHardDeleteBatch,
  applyEdgeSoftDelete,
  applyEdgeSoftDeleteBatch,
  applyEdgeUpdate,
  applyHeldEdgePropsUpdate,
  type EdgeDeleteWork,
  type EdgeHardDeleteWork,
  type EdgeUpdateWork,
} from "./edge-write-pipeline";
import { nodeRowPrecondition } from "./node-row-precondition";
import {
  applyNodeHardDelete,
  applyNodeHardDeleteBatch,
  applyNodeInsertSyncFans,
  applyNodeInsertSyncFansBatch,
  applyNodeResurrect,
  applyNodeSetUpdate,
  applyNodeSoftDelete,
  applyNodeUpdate,
  applyResolvedNodeUpdateBatch,
  createNodeWriteContext,
  deleteEdgesById,
  hasPortableProjection,
  NODE_SET_UPDATE_SAVEPOINT,
  type NodeDeleteMode,
  type NodeDeletePolicy,
  type NodeHardDeleteBatchWork,
  type NodeSetUpdateResult,
  type NodeSetUpdateWork,
  type NodeUpdateTarget,
  refuseNodeSetUpdateTarget,
  refuseNodeSetUpdateUnit,
  resolveNodeInsertProjections,
} from "./node-write-pipeline";
import {
  applyWriteFences,
  createWriteParamsDraft,
  EDGE_UPDATE_FENCE_APPLIERS,
  type EdgeUpdateFences,
  NODE_SET_UPDATE_FENCE_APPLIERS,
  NODE_UPDATE_FENCE_APPLIERS,
  type NodeSetUpdateFences,
  type NodeUpdateFences,
} from "./write-fences";
import { type WriteMemberKey } from "./write-members";
import { type RowWorkKind } from "./write-plan";
import {
  type FrameRevisionAdvance,
  runWritesAsRollbackUnit,
  type WriteTransactionContext,
  type WriteTransactionMode,
} from "./write-transaction";

/**
 * The backend handle row work receives: a FACET COMPOSITION of the read
 * surfaces, never `Omit<GraphBackend | TransactionBackend, …>`.
 *
 * `Omit` over a union does not distribute — `keyof (A | B)` is the
 * INTERSECTION of the key sets — so an `Omit` here would silently collapse to
 * the members both alternatives have, and every top-level-only member would
 * vanish without anyone saying so. `TransactionBackend` and
 * `TransactionReadBackend` are the existing precedents for stating the
 * composition explicitly.
 *
 * This is a TYPE-ONLY projection. At runtime the executor hands row work the
 * very object `runInWriteTransaction` gave it: a runtime projection would
 * allocate per write and would destroy the `"transaction" in target`
 * discrimination the layers above depend on.
 */
export type WriteTarget = Readonly<
  BackendIdentity &
    GraphEntityReadBackend &
    SchemaReadBackend &
    QueryExecutionBackend &
    SqlCompilationBackend &
    RawQueryExecutionBackend &
    RawStatementExecutionBackend &
    DurableEdgeBatchMembers &
    Pick<
      GraphBackend,
      | "insertNodeIfAbsent"
      | "insertNodeIfAbsentWithSchemaFence"
      | "insertNodeWithSchemaFence"
      | "commands"
      | "lockNodes"
      | "lockEdges"
    > &
    Pick<
      UniqueConstraintBackend,
      "checkUnique" | "checkUniqueBatch" | "findUniqueHolders"
    > &
    Pick<
      GraphBackend,
      | "claimEdgeCardinality"
      | "claimEdgeCardinalityGuarded"
      | "claimEdgeCardinalityBatch"
      | "purgeEdgeClaims"
      | "hardDeleteUniquesByConcreteKind"
    > &
    Pick<VectorOperationBackend, "vectorSearch"> &
    Pick<FulltextOperationBackend, "fulltextSearch">
>;

/**
 * THE COUNTED HOLE: widens the row-work projection back to the full backend
 * union.
 *
 * It existed because the migration moved call sites one module at a time while
 * their preparation helpers, constraint probes, uniqueness probes and identity
 * hooks were still typed `GraphBackend | TransactionBackend`; re-typing all of
 * those in the same batch that moved the call sites would have made every batch
 * a whole-module retype. So the widening was EXPLICIT, NAMED and COUNTED, and
 * the ratchet drove the count down as those signatures were re-typed. An `as`
 * cast at each site would have been the same unsoundness with no counter.
 *
 * Four call sites remain for three structural reasons, not migration debt. The
 * planned node and edge create paths inspect the exact row-work receiver before
 * allowing it to carry a schema fence; the node projection fallback must retain
 * the root-vs-transaction discriminator; and `nestedManagedWriteTarget` is the
 * single owner of nested managed-write re-entry. The ratchet records these
 * reasoned escapes rather than pretending a zero that would weaken receiver
 * validation or change nested writes' fence and revision-clock behavior.
 */
export function unfencedTarget(
  target: OperationScoped<WriteTarget>,
): StatementBackend;
export function unfencedTarget(
  target: WriteTarget,
): GraphBackend | StoreTransactionBackend;
export function unfencedTarget(
  target: WriteTarget,
): GraphBackend | StoreTransactionBackend {
  return target;
}

/**
 * What row work hands a whole managed write it re-enters the executor with:
 * the entry its own frame runs under, so the nested write joins the frame's
 * transaction session rather than opening its own. Keeping this as one seam
 * prevents each fallback consumer from minting its own widening escape.
 */
export function nestedManagedWriteTarget(
  frame: OperationEntry,
): OperationEntry {
  return frame;
}

/** Refuses a portable row-plus-projection write without a transaction. */
function refusePortableNodeProjections(
  target: WriteTarget,
  params: InsertNodeParams,
): never {
  if (target.capabilities.execution.interactiveTransactions) {
    throw new AutocommitWriteRequiresTransaction();
  }
  throw new ConfigurationError(
    "This backend cannot fall back from a fused node projection command without a transaction.",
    {
      code: "NODE_PROJECTION_TRANSACTION_REQUIRED",
      graphId: params.graphId,
      kind: params.kind,
    },
  );
}

/** The graph-scoped state every session method's step modules need. */
export type WriteSessionContext = Readonly<{
  graph: GraphDef;
  graphId: string;
  registry: KindRegistry;
  /**
   * The `claims` bundle's memoized, at-most-once verdict thunk (ruling B7
   * refinement 2). Called at the site that needs it — never hoisted into
   * store construction, which would resolve it eagerly and break a
   * contradictory-declaration backend's ability to construct a store at all.
   */
  claimsVerdict: ClaimsVerdictThunk;
  /**
   * The `uniqueSidecarBatch` bundle's verdict (ruling B8 spec item 2),
   * resolved once at store construction (or once per import call) and
   * threaded here for `createNodeWriteContext` — never re-resolved.
   */
  uniqueSidecarBatch: BundleVerdictOf<typeof UNIQUE_SIDECAR_BATCH>;
}>;

/** The derived data a node insert obliges, alongside the row itself. */
type NodeInsertSideEffects = Readonly<{
  kind: string;
  id: string;
  schema: z.ZodType;
  props: Record<string, unknown>;
  uniqueConstraints: readonly UniqueConstraint[];
}>;

/**
 * One node insert: the row params, the claims the row owes, and the sidecar
 * inputs, as ONE value. They travel together because they are applied together;
 * a caller cannot hand over the row and keep either half to itself.
 *
 * The claim item is the DECLARATION the claim seam reads its entries from — not
 * the entries themselves — because the seam owns both "what claims does this row
 * owe" and "when is each due", and a caller that could hand over a prepared
 * entry list could hand over a shorter one.
 */
export type NodeCreateWork = Readonly<{
  params: InsertNodeParams;
  idGenerated?: boolean | undefined;
  allowNonTransactionalClaims?: boolean;
  claim: NodeClaimItem;
  /** The preparation-time claim decision, shared by fused and fallback paths. */
  claimPlan: NodeCreateClaimPlan;
  sideEffects: NodeInsertSideEffects;
  projections: readonly NodeInsertProjection[];
}>;

/** Refuses an insert-if-absent unit that would silently drop a node claim. */
function assertClaimFreeInsertIfAbsentWork(
  ctx: Pick<WriteSessionContext, "graph" | "graphId" | "registry">,
  work: NodeCreateWork,
): void {
  const derivedPlan = planNodeCreateClaims(ctx, work.claim);
  if (
    derivedPlan.claims.length === 0 &&
    work.claimPlan.entries.length === 0 &&
    work.claimPlan.claims.length === 0 &&
    work.claimPlan.verdicts.length === 0
  ) {
    return;
  }
  throw new CompilerInvariantError(
    "A node insert-if-absent unit cannot carry claims.",
    {
      graphId: work.params.graphId,
      kind: work.params.kind,
      id: work.params.id,
      derivedClaimCount: derivedPlan.claims.length,
      plannedClaimCount: work.claimPlan.claims.length,
    },
  );
}

/**
 * One node update. The validity lower-bound predicate is NOT here: it is the
 * write's fence, passed separately and required, so an update that forgot to
 * carry the bound its verdict read cannot be spelled.
 */
type NodeUpdateWork = Readonly<{
  schema: z.ZodType;
  /** The props to write and the claims they move; `nodeClaimTransition`. */
  claimTransition: NodeClaimTransition;
  validFrom?: string | null;
  /**
   * The window end this update states, and the flag that clears one. Declared as
   * two independent optionals rather than as `BackendValidityEndMutation`'s
   * discriminated pair, because `applyNodeUpdate` — not this record — is what
   * resolves them into the mutually exclusive params, and the store's callers
   * build them with conditional spreads a union cannot narrow.
   */
  validTo?: string;
  clearValidTo?: true;
}> &
  NodeUpdateTarget;

/** One node soft delete, including the delete behavior its edges obey. */
type NodeDeleteWork = Readonly<{
  existing: LiveNodeRow;
  schema: z.ZodType;
  uniqueConstraints: readonly UniqueConstraint[];
  onDelete: DeleteBehavior | undefined;
}>;

/** One node hard delete. */
type NodeHardDeleteWork = Readonly<{
  kind: string;
  id: string;
  schema: z.ZodType;
  onDelete: DeleteBehavior | undefined;
}>;

/** One node resurrection: reopen a tombstone with its stored props. */
type NodeResurrectWork = Readonly<{
  existing: TombstonedNodeRow;
  schema: z.ZodType;
  uniqueConstraints: readonly UniqueConstraint[];
}>;

type ResolvedNodeUpdateBatchWork = Readonly<{
  schema: z.ZodType<Record<string, unknown>>;
  uniqueConstraints: readonly UniqueConstraint[];
  /** The claims each entry moves, by id, for those that move any. */
  claimMoves: ReadonlyMap<string, NodeClaimMove>;
  /** Whether the caller has already judged every claim the set takes. */
  claimsJudged?: boolean;
  entries: readonly ResolvedNodeUpdateBatchEntry[];
}>;

/**
 * One edge insert: the row params and the cardinality claims the row owes.
 *
 * An edge write obliges no DERIVED data — no uniqueness entries, no fulltext, no
 * embeddings — but a constrained kind owes a claim per declared axis, and each
 * claim is what fences the axis its declaration spans. The list is empty when
 * the kind reserves nothing — an unconstrained kind on both axes, or a
 * born-ended row whose axis does not count it — which is what
 * `edgeCardinalityClaims` decides; the caller states the decision and this
 * surface applies it at its PRE-INSERT placement.
 *
 * The update and delete work records live in `edge-write-pipeline.ts` instead,
 * beside the steps that consume them; these four methods have no step module of
 * their own (they delegate to `insert-dispatch.ts`), so their work record lives
 * here with them.
 */
export type EdgeInsertWork = Readonly<{
  params: InsertEdgeParams;
  /** Every axis this row reserves, in claim order. Empty when it reserves none. */
  claims: readonly ClaimEdgeCardinalityParams[];
}>;

/**
 * The claims a batch of edge inserts owes, in the order the batch writer sorts.
 */
function edgeBatchClaims(
  work: readonly EdgeInsertWork[],
): readonly ClaimEdgeCardinalityParams[] {
  return work.flatMap((item) => item.claims);
}

export type NodeWriteSession = Readonly<{
  // ---- B0: delegates to node-write-pipeline.ts + insert-dispatch.ts
  createNode: (work: NodeCreateWork) => Promise<NodeRow>;
  /** A conflict-safe insert for a no-claim create; undefined means occupied. */
  createNodeIfAbsent: (work: NodeCreateWork) => Promise<NodeRow | undefined>;
  createNodeIfAbsentWithSchemaFence: (
    work: NodeCreateWork,
    schemaFence: SchemaWriteFenceParams,
  ) => Promise<NodeRow | undefined>;
  createRecordedNode: (
    work: NodeCreateWork,
    schemaFence: SchemaWriteFenceParams,
    autocommit: RecordedAutocommit,
  ) => Promise<NodeRow | undefined>;
  createNodeWithSchemaFence: (
    work: NodeCreateWork,
    schemaFence: SchemaWriteFenceParams,
  ) => Promise<NodeRow | undefined>;
  createNodeNoReturn: (work: NodeCreateWork) => Promise<void>;
  /**
   * `reserved`, here and below, are claims of other nodes this transaction
   * writes next, taken with the creates' own in one order.
   */
  createNodes: (
    work: readonly NodeCreateWork[],
    reserved: readonly NodeClaimReservation[],
  ) => Promise<readonly NodeRow[]>;
  createNodesNoReturn: (
    work: readonly NodeCreateWork[],
    reserved: readonly NodeClaimReservation[],
  ) => Promise<void>;
  /** Takes the claims of a set of nodes before the first of them is written. */
  reserveNodeClaims: (
    reserved: readonly NodeClaimReservation[],
  ) => Promise<void>;
  /** Gives back reserved claims that the nodes, as written, do not owe. */
  releaseReservedNodeClaims: (
    reserved: readonly NodeClaimReservation[],
  ) => Promise<void>;
  reviseNode: (
    work: NodeUpdateWork,
    fences: NodeUpdateFences,
  ) => Promise<NodeRow>;
  reviseRecordedNode: (
    work: NodeUpdateWork,
    schemaFence: SchemaWriteFenceParams,
    autocommit: RecordedAutocommit,
  ) => Promise<NodeRow | undefined>;
  retireNode: (
    work: NodeDeleteWork,
    policy?: NodeDeletePolicy,
  ) => Promise<void>;
  purgeNode: (
    work: NodeHardDeleteWork,
    policy?: NodeDeletePolicy,
  ) => Promise<void>;
  /**
   * Hard-deletes a run of one kind's nodes whose delete-behavior verdicts the
   * caller already reached, set-wise (`node-operations.ts`'s batch hard
   * delete). Only for nodes that need no composition cascade and no identity
   * detach: neither is applied here.
   */
  purgeNodes: (work: NodeHardDeleteBatchWork) => Promise<void>;
  reviveNode: (work: NodeResurrectWork) => Promise<NodeRow>;
  /**
   * Deletes a set of composition edges by id, in `mode` — the composition
   * cascade's explicit cleanup of the edges it consumed
   * (`node-operations.ts`'s `applyCompositionCascade`), which every member's
   * own delete-behavior enforcement was told to skip via
   * `NodeDeletePolicy.consumedEdgeIds`. Row work has no direct edge-write
   * member to call (only the session may write), so this is that write's
   * one seam.
   */
  deleteCompositionEdges: (
    edgeIds: readonly string[],
    mode: NodeDeleteMode,
  ) => Promise<void>;

  // ---- B1b: delegates to node-write-pipeline.ts's applyNodeSetUpdate
  reviseNodeSet: (
    work: NodeSetUpdateWork,
    fences: NodeSetUpdateFences,
    execute?: () => Promise<UpdateNodeSetResult>,
  ) => Promise<NodeSetUpdateResult>;
  reviseResolvedNodes: (
    work: ResolvedNodeUpdateBatchWork,
  ) => Promise<readonly NodeRow[] | undefined>;
}>;

export type EdgeWriteSession = Readonly<{
  // ---- B2: delegates to edge-write-pipeline.ts + insert-dispatch.ts
  createEdge: (work: EdgeInsertWork) => Promise<EdgeRow>;
  /**
   * Executes one prepared endpoint-checked create command. An unsupported
   * result is an explicit signal for the caller to run the portable fallback.
   */
  createEdgeWithPlan: (
    command: EdgeCreateCommand,
  ) => Promise<EdgeCreateCommandResult>;
  createRecordedEdge: (
    work: EdgeInsertWork,
    schemaFence: SchemaWriteFenceParams,
    autocommit: RecordedAutocommit,
  ) => Promise<EdgeRow | undefined>;
  createEdgeNoReturn: (work: EdgeInsertWork) => Promise<void>;
  createEdges: (work: readonly EdgeInsertWork[]) => Promise<readonly EdgeRow[]>;
  createEdgesDurable?: (
    work: readonly EdgeInsertWork[],
  ) => Promise<readonly EdgeRow[]>;
  createEdgesNoReturn: (work: readonly EdgeInsertWork[]) => Promise<void>;
  reviseEdge: (
    work: EdgeUpdateWork,
    fences: EdgeUpdateFences,
  ) => Promise<EdgeRow>;
  /**
   * Replaces the props of a set of edges whose rows this transaction holds.
   * `undefined` when the backend has no statement for it: nothing was written.
   */
  reviseHeldEdgeProps: (
    kind: string,
    entries: UpdateEdgePropsBatchParams["entries"],
  ) => Promise<ReadonlyMap<string, EdgeRow> | undefined>;
  reviseRecordedEdge: (
    work: EdgeUpdateWork,
    existing: EdgeRow,
    schemaFence: SchemaWriteFenceParams,
    autocommit: RecordedAutocommit,
  ) => Promise<EdgeRow | undefined>;
  retireEdge: (work: EdgeDeleteWork) => Promise<void>;
  retireRecordedEdge: (
    existing: EdgeRow,
    schemaFence: SchemaWriteFenceParams,
    autocommit: RecordedAutocommit,
  ) => Promise<EdgeRow | undefined>;
  /** Applies one already-resolved soft-delete set through the batch port. */
  retireEdges: (work: readonly EdgeDeleteWork[]) => Promise<void>;
  purgeEdge: (work: EdgeHardDeleteWork) => Promise<void>;
  /** Applies one already-resolved hard-delete set through the batch port. */
  purgeEdges: (work: readonly EdgeHardDeleteWork[]) => Promise<void>;
}>;

export type WriteSession = NodeWriteSession & EdgeWriteSession;

export type WriteSessionFor<K extends RowWorkKind> = {
  node: NodeWriteSession;
  edge: EdgeWriteSession;
  mixed: WriteSession;
}[K];

/**
 * Import can answer reads from pending writes in the same slice. Only the
 * frame can decorate its writable target, so uniqueness checks see pending
 * keys while the mutation still reaches the original transaction.
 */
type WriteTargetReadOverlay = Partial<WriteTarget>;

export type OverlaidSessionMint<Session = WriteSession> = (
  reads: WriteTargetReadOverlay,
) => Session;

/**
 * Everything a row program may use on one admitted attempt. The read
 * projection and the session refer to the same receiver. Only the session
 * can issue row mutations. A retry creates a fresh instance after fencing.
 */
export type WriteAttempt<K extends RowWorkKind> = Readonly<{
  session: WriteSessionFor<K>;
  target: OperationScoped<WriteTarget>;
  lock: GraphWriteLock;
  transactionMode: WriteTransactionMode;
  frame: OperationEntry;
  revisionAdvance: FrameRevisionAdvance | undefined;
  overlaidSession: OverlaidSessionMint<WriteSessionFor<K>>;
}>;

// No session method may collide with a banned backend member name: the lint
// rule is syntactic and receiver-blind, so a collision would make the rule
// flag the migration's own call sites.
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- compile-time assertion
type _sessionNamesAreDisjointFromTheBan = Assert<
  Equal<Extract<keyof WriteSession, WriteMemberKey>, never>
>;

async function areEdgeEndpointsLive(
  target: WriteTarget,
  graphId: string,
  fromKind: string,
  fromId: string,
  toKind: string,
  toId: string,
): Promise<boolean> {
  if (!isLiveNodeRowPresent(await target.getNode(graphId, fromKind, fromId))) {
    return false;
  }
  if (fromKind === toKind && fromId === toId) return true;
  return isLiveNodeRowPresent(await target.getNode(graphId, toKind, toId));
}

/**
 * Mints the session for one write frame.
 *
 * `target` is the raw transaction target the executor was handed — the same
 * object row work sees through {@link WriteTarget} — because the step modules
 * this composes take the raw union and probe optional members on it. `lock` is
 * the compile-time evidence that the per-graph write-lock discipline was
 * satisfied before any row work; the session performs no locking of its own.
 * `transactionMode` is the boundary the executor opened the frame at, which a
 * write that runs as one rollback unit (`reviseNodeSet`) takes its unit from,
 * and `revisionAdvance` the frame's revision-clock advance, which such a
 * write runs as the last step inside its unit.
 */
export function createWriteSession(
  ctx: WriteSessionContext &
    Pick<WriteTransactionContext, "statementExecution">,
  target: StatementBackend,
  lock: GraphWriteLock,
  frame: OperationEntry,
  transactionMode: WriteTransactionMode,
  revisionAdvance: FrameRevisionAdvance | undefined,
): WriteAttempt<"mixed"> {
  return new WriteFrameSession(
    ctx,
    target,
    lock,
    frame,
    transactionMode,
    revisionAdvance,
  );
}

class WriteFrameSession implements WriteSession, WriteAttempt<"mixed"> {
  readonly #ctx: WriteSessionContext &
    Pick<WriteTransactionContext, "statementExecution">;
  readonly #target: StatementBackend;
  readonly #frame: OperationEntry;
  readonly #transactionMode: WriteTransactionMode;
  readonly #revisionAdvance: FrameRevisionAdvance | undefined;
  readonly #writeContext: ReturnType<typeof createNodeWriteContext>;
  #nodeDispatch: ReturnType<typeof nodeInsertDispatch> | undefined;
  #edgeDispatch: ReturnType<typeof edgeInsertDispatch> | undefined;
  #boundCreateEdgesDurable:
    NonNullable<EdgeWriteSession["createEdgesDurable"]> | undefined;

  constructor(
    ctx: WriteSessionContext &
      Pick<WriteTransactionContext, "statementExecution">,
    target: StatementBackend,
    lock: GraphWriteLock,
    frame: OperationEntry,
    transactionMode: WriteTransactionMode,
    revisionAdvance: FrameRevisionAdvance | undefined,
  ) {
    this.#ctx = ctx;
    this.#target = target;
    this.#frame = frame;
    this.#transactionMode = transactionMode;
    this.#revisionAdvance = revisionAdvance;
    this.#writeContext = createNodeWriteContext(ctx, lock, frame);
  }

  get session(): WriteSession {
    return this;
  }

  get target(): OperationScoped<WriteTarget> {
    return scopeWriteFrameTarget(this.#target);
  }

  get lock(): GraphWriteLock {
    return this.#writeContext.lock;
  }

  get frame(): OperationEntry {
    return this.#frame;
  }

  get transactionMode(): WriteTransactionMode {
    return this.#transactionMode;
  }

  get revisionAdvance(): FrameRevisionAdvance | undefined {
    return this.#revisionAdvance;
  }

  // Only import asks for this capability. A detached mint remains pinned
  // to the same receiver, lock and revision boundary as the original step.
  get overlaidSession(): OverlaidSessionMint {
    return (reads) =>
      createWriteSession(
        this.#ctx,
        deriveBackend(this.#target, reads),
        this.lock,
        this.#frame,
        this.#transactionMode,
        this.#revisionAdvance,
      ).session;
  }

  #getNodeDispatch(): ReturnType<typeof nodeInsertDispatch> {
    return (this.#nodeDispatch ??= nodeInsertDispatch(this.#target, "single"));
  }

  #getEdgeDispatch(): ReturnType<typeof edgeInsertDispatch> {
    return (this.#edgeDispatch ??= edgeInsertDispatch(this.#target));
  }

  // Only the no-transaction branch proves that the portable insert has
  // no projection work. A declined command alone establishes nothing.
  #assertPortableCreate(
    work: readonly NodeCreateWork[],
  ): "check-projections" | "no-projections" {
    if (this.#transactionMode !== "none") return "check-projections";
    const target = this.#target;
    const first = work[0];
    if (first === undefined) return "no-projections";
    if (work.some((item) => hasPortableProjection(item.sideEffects))) {
      refusePortableNodeProjections(target, first.params);
    }
    // Existing claim-fence admission owns pre-insert claim refusals.
    const claims = first.claimPlan.entries;
    const postInsertClaims =
      claims.length > 0 &&
      claims.every((claim) => claim.placement === "post-insert");
    if (work.length <= 1 && !postInsertClaims) return "no-projections";
    if (target.capabilities.execution.interactiveTransactions)
      throw new AutocommitWriteRequiresTransaction();
    throw new UnsupportedBackendCapabilityError(
      "node.create",
      "interactive transactions",
      { graphId: first.params.graphId, kind: first.params.kind },
    );
  }

  // The pinned coordination order, spelled once per insert shape:
  // pre-insert claims, the row, post-insert claims, the sync fans. The claim
  // seam owns the two groups and the compensation between them; this surface
  // owns only "the row write it gates is THIS one".
  async createNode(work: NodeCreateWork): Promise<NodeRow> {
    const target = this.#target;
    const claimPlan = work.claimPlan;
    const insertPlanFused = supportsNodeCreatePlan(target, {
      params: work.params,
      idGenerated: work.idGenerated ?? false,
      mode: { kind: "ordinary" },
      claims: claimPlan.claims,
      projections: work.projections,
      allowNonTransactionalClaims: work.allowNonTransactionalClaims,
    });
    // Only an affirmative outcome can discharge the portable obligations.
    // Ordinary writes acquire no command port and create no result wrapper.
    if (!insertPlanFused) {
      const row = await this.#insertPortableNode(work);
      await applyNodeInsertSyncFans(
        this.#writeContext,
        work.sideEffects,
        target,
      );
      return row;
    }
    if (
      work.claim.constraints.length > 0 &&
      !isTrustedBundledCommandPort(target.commands)
    ) {
      await checkUniquenessConstraints(
        {
          graph: this.#ctx.graph,
          graphId: this.#ctx.graphId,
          registry: this.#ctx.registry,
          backend: target,
        },
        work.claim.kind,
        work.claim.id,
        work.claim.props,
        work.claim.constraints,
      );
    }
    let row: NodeRow;
    try {
      const command: NodeCreateCommand = {
        kind: "node.create",
        plan: {
          entity: "node",
          params: work.params,
          idGenerated: work.idGenerated ?? false,
          mode: { kind: "ordinary" },
          claims: claimPlan.claims,
          projections: work.projections,
        },
      };
      const result = await executeAuthoritativeGraphCommand(
        target.commands,
        command,
      );
      if (result.outcome === "unsupported") {
        row = await this.#insertPortableNode(work);
      } else if (result.outcome === "created") {
        if (work.projections.length > 0) return result.row;
        row = result.row;
      } else {
        throw new CompilerInvariantError(
          "An ordinary planned node insert did not return a node row.",
          {
            graphId: work.params.graphId,
            kind: work.params.kind,
            id: work.params.id,
          },
        );
      }
    } catch (error) {
      refuseNodeCreateClaimError(error, claimPlan);
    }
    await applyNodeInsertSyncFans(this.#writeContext, work.sideEffects, target);
    return row;
  }

  #insertPortableNode(work: NodeCreateWork): Promise<NodeRow> {
    this.#assertPortableCreate([work]);
    return withNodeCreateClaims(
      this.#writeContext,
      work.claim,
      this.#target,
      () => {
        // A returned row needs only this detached member. Resolving the optional
        // no-return and if-absent members would construct unused transaction ports.
        const { insertNode } = this.#target;
        return insertNode(work.params);
      },
    );
  }

  async createNodeIfAbsent(work: NodeCreateWork): Promise<NodeRow | undefined> {
    assertClaimFreeInsertIfAbsentWork(this.#ctx, work);
    this.#assertPortableCreate([work]);
    const row = await runInsertIfAbsent(this.#getNodeDispatch(), work.params);
    if (row === undefined) return;
    await applyNodeInsertSyncFans(
      this.#writeContext,
      work.sideEffects,
      this.#target,
    );
    return row;
  }

  async createNodeIfAbsentWithSchemaFence(
    work: NodeCreateWork,
    schemaFence: SchemaWriteFenceParams,
  ): Promise<NodeRow | undefined> {
    const target = this.#target;
    assertClaimFreeInsertIfAbsentWork(this.#ctx, work);
    const insert = target.insertNodeIfAbsentWithSchemaFence;
    if (insert === undefined) return;
    this.#assertPortableCreate([work]);
    const row = await insert(work.params, schemaFence);
    if (row === undefined) return;
    await applyNodeInsertSyncFans(this.#writeContext, work.sideEffects, target);
    return row;
  }

  async createNodeWithSchemaFence(
    work: NodeCreateWork,
    schemaFence: SchemaWriteFenceParams,
  ): Promise<NodeRow | undefined> {
    const target = this.#target;
    if (work.claimPlan.claims.length > 0) {
      return this.#createClaimedNodeWithSchemaFence(work, schemaFence);
    }
    const projectionFusionEligible = supportsNodeInsertProjections(
      target,
      work.projections,
    );
    const inserted = await (async (): Promise<
      Readonly<{ row: NodeRow | undefined; checkProjections: boolean }>
    > => {
      const insertPortableNode = async () => {
        const insert = target.insertNodeWithSchemaFence;
        if (insert === undefined)
          return { row: undefined, checkProjections: false };
        const projectionWork = this.#assertPortableCreate([work]);
        const row = await insert(work.params, schemaFence);
        return {
          row,
          checkProjections: projectionWork === "check-projections",
        };
      };
      if (projectionFusionEligible) {
        const command: NodeCreateCommand = {
          kind: "node.create",
          plan: {
            entity: "node",
            params: work.params,
            idGenerated: work.idGenerated ?? false,
            mode: { kind: "schema-fenced", schemaFence },
            claims: [],
            projections: work.projections,
          },
        };
        return withNodeCreateClaims(
          this.#writeContext,
          work.claim,
          target,
          async () => {
            const result = await executeAuthoritativeGraphCommand(
              target.commands,
              command,
            );
            if (result.outcome === "rejected") {
              return { row: undefined, checkProjections: false };
            }
            if (result.outcome === "unsupported") {
              return insertPortableNode();
            }
            return { row: result.row, checkProjections: false };
          },
        );
      }
      return insertPortableNode();
    })();
    const { row, checkProjections } = inserted;
    if (row !== undefined && checkProjections)
      await applyNodeInsertSyncFans(
        this.#writeContext,
        work.sideEffects,
        target,
      );
    return row;
  }

  /**
   * The fence, the row and its history in one statement that commits itself.
   * It carries nothing else but one uniqueness claim its own row decides, and
   * the search and embedding rows of a generated id, so other work is a wrong
   * admission, refused before anything is written. Those rows are resolved here,
   * so a caller cannot leave one out.
   */
  async createRecordedNode(
    work: NodeCreateWork,
    schemaFence: SchemaWriteFenceParams,
    autocommit: RecordedAutocommit,
  ): Promise<NodeRow | undefined> {
    const { claims, entries } = work.claimPlan;
    const { schema, props } = work.sideEffects;
    const [claim] = claims;
    if (
      this.#transactionMode !== "none" ||
      this.#target !== autocommit.root ||
      entries.length !== claims.length ||
      claims.length > 1 ||
      (claim !== undefined &&
        !isDecidedByItsOwnClaimRow(claim, work.params.kind)) ||
      (work.idGenerated !== true && hasPortableProjection(work.sideEffects))
    ) {
      throw new CompilerInvariantError(
        "A create that records its own history was given work its statement does not carry.",
        { graphId: work.params.graphId, kind: work.params.kind },
      );
    }
    return autocommit.createNode(
      work.params,
      schemaFence,
      claim,
      resolveNodeInsertProjections(schema, props),
    );
  }

  /**
   * The fence, the claim and the row in one command. A command that cannot
   * carry all three has written nothing, so the transactional attempt, which
   * takes them one at a time, starts clean.
   */
  async #createClaimedNodeWithSchemaFence(
    work: NodeCreateWork,
    schemaFence: SchemaWriteFenceParams,
  ): Promise<NodeRow | undefined> {
    const target = this.#target;
    const plan = {
      entity: "node",
      params: work.params,
      idGenerated: work.idGenerated ?? false,
      mode: { kind: "schema-fenced", schemaFence },
      claims: work.claimPlan.claims,
      projections: work.projections,
    } as const;
    if (
      !supportsNodeCreatePlan(target, {
        ...plan,
        allowNonTransactionalClaims: true,
      })
    ) {
      throw new AutocommitWriteRequiresTransaction();
    }
    try {
      const result = await executeAuthoritativeGraphCommand(target.commands, {
        kind: "node.create",
        plan,
      });
      if (result.outcome === "unsupported") {
        throw new AutocommitWriteRequiresTransaction();
      }
      return result.outcome === "created" ? result.row : undefined;
    } catch (error) {
      refuseNodeCreateClaimError(error, work.claimPlan);
    }
  }

  async createNodeNoReturn(work: NodeCreateWork): Promise<void> {
    const target = this.#target;
    this.#assertPortableCreate([work]);
    await withNodeCreateClaims(this.#writeContext, work.claim, target, () =>
      runInsertNoReturn(this.#getNodeDispatch(), work.params),
    );
    await applyNodeInsertSyncFans(this.#writeContext, work.sideEffects, target);
  }

  async reserveNodeClaims(
    reserved: readonly NodeClaimReservation[],
  ): Promise<void> {
    await withNodeCreateClaimsBatch(
      this.#writeContext,
      [],
      this.#target,
      alreadyAppliedRowWrite,
      reserved,
    );
  }

  releaseReservedNodeClaims(
    reserved: readonly NodeClaimReservation[],
  ): Promise<void> {
    return releaseReservedNodeClaims(
      createUniquenessContext(this.#writeContext, this.#target),
      reserved,
    );
  }

  async createNodes(
    work: readonly NodeCreateWork[],
    reserved: readonly NodeClaimReservation[],
  ): Promise<readonly NodeRow[]> {
    const target = this.#target;
    this.#assertPortableCreate(work);
    const rows = await withNodeCreateClaimsBatch(
      this.#writeContext,
      work.map((item) => item.claim),
      target,
      () =>
        runInsertBatchReturning(
          nodeInsertDispatch(target),
          work.map((item) => item.params),
        ),
      reserved,
    );
    await applyNodeInsertSyncFansBatch(
      this.#writeContext,
      work.map((item) => item.sideEffects),
      target,
    );
    return rows;
  }

  async createNodesNoReturn(
    work: readonly NodeCreateWork[],
    reserved: readonly NodeClaimReservation[],
  ): Promise<void> {
    const target = this.#target;
    this.#assertPortableCreate(work);
    await withNodeCreateClaimsBatch(
      this.#writeContext,
      work.map((item) => item.claim),
      target,
      () =>
        runInsertBatch(
          nodeInsertDispatch(target),
          work.map((item) => item.params),
        ),
      reserved,
    );
    await applyNodeInsertSyncFansBatch(
      this.#writeContext,
      work.map((item) => item.sideEffects),
      target,
    );
  }

  reviseNode(work: NodeUpdateWork, fences: NodeUpdateFences): Promise<NodeRow> {
    const draft = createWriteParamsDraft();
    applyWriteFences(NODE_UPDATE_FENCE_APPLIERS, fences, draft);
    return applyNodeUpdate(
      this.#writeContext,
      { ...work, ...draft },
      this.#target,
    );
  }

  /**
   * The update in the one statement that commits it with its history, or
   * nothing when it declined. It carries new props and the search and embedding
   * rows they are projected to, so it declines, before anything is sent, props
   * that move a uniqueness claim or leave an embedding to remove.
   */
  async reviseRecordedNode(
    work: NodeUpdateWork,
    schemaFence: SchemaWriteFenceParams,
    autocommit: RecordedAutocommit,
  ): Promise<NodeRow | undefined> {
    const { existing, schema, claimTransition } = work;
    const { graphId, registry } = this.#writeContext;
    const { kind, id } = existing;
    if (
      this.#transactionMode !== "none" ||
      this.#target !== autocommit.root ||
      work.clearDeleted === true ||
      work.validFrom !== undefined ||
      work.validTo !== undefined ||
      work.clearValidTo !== undefined
    ) {
      throw new CompilerInvariantError(
        "An update that records its own history was given work its statement does not carry.",
        { graphId, kind },
      );
    }
    const { props } = claimTransition;
    if (
      !keepsEveryNodeClaim(registry, claimTransition) ||
      removesNodeEmbedding(schema, props)
    ) {
      return;
    }
    return autocommit.reviseNode(
      {
        graphId,
        kind,
        id,
        props,
        ...nodeRowPrecondition(this.#target, existing),
      },
      schemaFence,
      resolveNodeInsertProjections(schema, props),
    );
  }

  retireNode(work: NodeDeleteWork, policy?: NodeDeletePolicy): Promise<void> {
    return applyNodeSoftDelete(this.#writeContext, work, this.#target, policy);
  }

  purgeNode(
    work: NodeHardDeleteWork,
    policy?: NodeDeletePolicy,
  ): Promise<void> {
    return applyNodeHardDelete(this.#writeContext, work, this.#target, policy);
  }

  purgeNodes(work: NodeHardDeleteBatchWork): Promise<void> {
    return applyNodeHardDeleteBatch(this.#writeContext, work, this.#target);
  }

  reviveNode(work: NodeResurrectWork): Promise<NodeRow> {
    return applyNodeResurrect(this.#writeContext, work, this.#target);
  }

  deleteCompositionEdges(
    edgeIds: readonly string[],
    mode: NodeDeleteMode,
  ): Promise<void> {
    return deleteEdgesById(this.#writeContext, this.#target, mode, edgeIds);
  }

  reviseNodeSet(
    work: NodeSetUpdateWork,
    fences: NodeSetUpdateFences,
    execute?: () => Promise<UpdateNodeSetResult>,
  ): Promise<NodeSetUpdateResult> {
    const target = this.#target;
    const revisionAdvance = this.#revisionAdvance;
    // The fences are applied for their REFUSAL, not for their contribution:
    // this kind's one applier throws for a stated bound and writes nothing
    // for an empty one, so a draft that survives the call is provably empty
    // and there is no predicate to thread into the statement. Skipping the
    // call would be this layer re-deciding what the applier decides.
    applyWriteFences(
      NODE_SET_UPDATE_FENCE_APPLIERS,
      fences,
      createWriteParamsDraft(),
    );
    const executeUpdate =
      execute ?? refuseNodeSetUpdateTarget(this.#writeContext, work, target);
    return applyNodeSetUpdate(
      this.#writeContext,
      work,
      target,
      executeUpdate,
      (writes) =>
        runWritesAsRollbackUnit(
          this.#ctx,
          this.#frame,
          target,
          this.#transactionMode,
          NODE_SET_UPDATE_SAVEPOINT,
          async () => {
            const result = await writes();
            // The frame's clock advance is the unit's last step: a failure
            // there rolls back the rows it would have stamped.
            if (result.affectedCount > 0) await revisionAdvance?.();
            return result;
          },
          (state) => refuseNodeSetUpdateUnit(work.kind, state),
        ),
    );
  }

  reviseResolvedNodes(
    work: ResolvedNodeUpdateBatchWork,
  ): Promise<readonly NodeRow[] | undefined> {
    return applyResolvedNodeUpdateBatch(this.#writeContext, work, this.#target);
  }

  // An edge write obliges no DERIVED data, so these apply no sync fans — but a
  // constrained kind owes its cardinality claim, at the same PRE-INSERT
  // placement a node's scope-spanning claim takes and for the same reason: the
  // probe that authorised the insert read a population no key fences. The
  // batch issues ONE sorted statement (`claimEdgeCardinalityBatch` orders by
  // `compareClaimTargets`), so a batch and a peer batch take their row locks
  // in the same order.
  async createEdge(work: EdgeInsertWork): Promise<EdgeRow> {
    await claimEdgeCardinalities(
      this.#target,
      this.#ctx.claimsVerdict(),
      work.claims,
    );
    return this.#getEdgeDispatch().one(work.params);
  }

  /** {@link createRecordedNode} for an edge, which can owe no claim. */
  async createRecordedEdge(
    work: EdgeInsertWork,
    schemaFence: SchemaWriteFenceParams,
    autocommit: RecordedAutocommit,
  ): Promise<EdgeRow | undefined> {
    const { params, claims } = work;
    if (
      this.#transactionMode !== "none" ||
      this.#target !== autocommit.root ||
      claims.length > 0 ||
      params.matchIdentity !== undefined
    ) {
      throw new CompilerInvariantError(
        "A create that records its own history was given work its statement does not carry.",
        { graphId: params.graphId, kind: params.kind },
      );
    }
    return autocommit.createEdge(params, schemaFence);
  }

  /** {@link reviseRecordedNode} for an edge, which has only its props to change. */
  async reviseRecordedEdge(
    work: EdgeUpdateWork,
    existing: EdgeRow,
    schemaFence: SchemaWriteFenceParams,
    autocommit: RecordedAutocommit,
  ): Promise<EdgeRow | undefined> {
    if (
      this.#transactionMode !== "none" ||
      this.#target !== autocommit.root ||
      work.clearDeleted === true ||
      work.validFrom !== undefined ||
      work.validTo !== undefined ||
      work.clearValidTo !== undefined ||
      work.claims.length > 0
    ) {
      throw new CompilerInvariantError(
        "An update that records its own history was given work its statement does not carry.",
        { graphId: existing.graph_id, kind: existing.kind },
      );
    }
    return autocommit.reviseEdge(
      { action: "update", existing, props: work.props },
      schemaFence,
    );
  }

  async createEdgeWithPlan(
    command: EdgeCreateCommand,
  ): Promise<EdgeCreateCommandResult> {
    const target = this.#target;
    const result = await executeAuthoritativeGraphCommand(
      target.commands,
      command,
    );
    // Membership, not exact-arity identity: a two-axis declaration's
    // `unsupported` result still names only `"cardinalityClaim"` dimensions
    // (repeated per unmet claim), and `.every` over that non-empty tuple
    // recognizes it exactly as it recognized the one-axis case before this
    // port ever fused more than one claim.
    const claims = command.plan.cardinalityClaims ?? [];
    if (
      result.outcome === "unsupported" &&
      result.dimensions.every(
        (dimension) => dimension === "cardinalityClaim",
      ) &&
      command.plan.schemaFence === undefined &&
      claims.length > 0
    ) {
      if (this.#transactionMode !== "opened") {
        const { graphId, fromKind, fromId, toKind, toId } = command.plan.params;
        if (
          !(await areEdgeEndpointsLive(
            target,
            graphId,
            fromKind,
            fromId,
            toKind,
            toId,
          ))
        ) {
          return { outcome: "rejected", entity: "edge", reason: "unknown" };
        }
      }
      await claimEdgeCardinalities(target, this.#ctx.claimsVerdict(), claims);
      const retryCommand: EdgeCreateCommand = {
        kind: "edge.create",
        plan: {
          entity: "edge",
          params: command.plan.params,
        },
      };
      const retryResult = await executeAuthoritativeGraphCommand(
        target.commands,
        retryCommand,
      );
      return retryResult;
    }
    return result;
  }

  async createEdgeNoReturn(work: EdgeInsertWork): Promise<void> {
    await claimEdgeCardinalities(
      this.#target,
      this.#ctx.claimsVerdict(),
      work.claims,
    );
    await runInsertNoReturn(this.#getEdgeDispatch(), work.params);
  }

  async createEdges(
    work: readonly EdgeInsertWork[],
  ): Promise<readonly EdgeRow[]> {
    await claimEdgeCardinalityBatch(
      this.#target,
      this.#ctx.claimsVerdict(),
      edgeBatchClaims(work),
    );
    return runInsertBatchReturning(
      this.#getEdgeDispatch(),
      work.map((item) => item.params),
    );
  }

  // Import and edge batches extract this optional member before calling it.
  // Bind it only on demand, and keep repeated reads stable within the frame.
  get createEdgesDurable(): NonNullable<
    EdgeWriteSession["createEdgesDurable"]
  > {
    return (this.#boundCreateEdgesDurable ??=
      this.#createEdgesDurable.bind(this));
  }

  async #createEdgesDurable(
    work: readonly EdgeInsertWork[],
  ): Promise<readonly EdgeRow[]> {
    const target = this.#target;
    const insert = target.insertEdgesDurableBatchReturning;
    if (insert === undefined) {
      throw new ConfigurationError(
        "This backend does not implement the durable edge identity batch command.",
        {
          capability: "durableEdgeMatchIdentity",
          operation: "insertEdgesDurableBatchReturning",
        },
      );
    }
    await claimEdgeCardinalityBatch(
      target,
      this.#ctx.claimsVerdict(),
      edgeBatchClaims(work),
    );
    return insert(work.map((item) => item.params));
  }

  async createEdgesNoReturn(work: readonly EdgeInsertWork[]): Promise<void> {
    await claimEdgeCardinalityBatch(
      this.#target,
      this.#ctx.claimsVerdict(),
      edgeBatchClaims(work),
    );
    await runInsertBatch(
      this.#getEdgeDispatch(),
      work.map((item) => item.params),
    );
  }

  reviseEdge(work: EdgeUpdateWork, fences: EdgeUpdateFences): Promise<EdgeRow> {
    const draft = createWriteParamsDraft();
    applyWriteFences(EDGE_UPDATE_FENCE_APPLIERS, fences, draft);
    return applyEdgeUpdate(
      this.#writeContext,
      { ...work, ...draft },
      this.#target,
    );
  }

  reviseHeldEdgeProps(
    kind: string,
    entries: UpdateEdgePropsBatchParams["entries"],
  ): Promise<ReadonlyMap<string, EdgeRow> | undefined> {
    return applyHeldEdgePropsUpdate(
      this.#writeContext,
      kind,
      entries,
      this.#target,
    );
  }

  /** The soft delete in the one statement that commits it with its history. */
  async retireRecordedEdge(
    existing: EdgeRow,
    schemaFence: SchemaWriteFenceParams,
    autocommit: RecordedAutocommit,
  ): Promise<EdgeRow | undefined> {
    if (this.#transactionMode !== "none" || this.#target !== autocommit.root) {
      throw new CompilerInvariantError(
        "A delete that records its own history was given a transaction.",
        { graphId: existing.graph_id, kind: existing.kind },
      );
    }
    return autocommit.reviseEdge({ action: "delete", existing }, schemaFence);
  }

  retireEdge(work: EdgeDeleteWork): Promise<void> {
    return applyEdgeSoftDelete(this.#writeContext, work, this.#target);
  }

  retireEdges(work: readonly EdgeDeleteWork[]): Promise<void> {
    return applyEdgeSoftDeleteBatch(this.#writeContext, work, this.#target);
  }

  purgeEdge(work: EdgeHardDeleteWork): Promise<void> {
    return applyEdgeHardDelete(this.#writeContext, work, this.#target);
  }

  purgeEdges(work: readonly EdgeHardDeleteWork[]): Promise<void> {
    return applyEdgeHardDeleteBatch(this.#writeContext, work, this.#target);
  }
}
