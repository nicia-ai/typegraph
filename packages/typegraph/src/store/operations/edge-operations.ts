/**
 * Edge Operations for Store
 *
 * Handles edge CRUD operations: create, update, delete.
 *
 * ## Invariants this module owns
 *
 * **An edge write lands only on a row satisfying every identity component it
 * ASSERTED.** Each write issued on behalf of a kind-scoped collection —
 * `update`, soft `delete`, `hardDelete`, the batch soft and hard deletes — carries the
 * identity it asserted INSIDE the write statement's own `WHERE` (see
 * {@link UpdateEdgeParams}'s `kind` / `fromKind` / `fromId` / `toKind` /
 * `toId`). The identity the operation checked and the row the statement mutates
 * are therefore resolved by one predicate in one statement, on every backend
 * and at every isolation level: nothing another session does between the check
 * and the write can re-point that id at a row failing an assertion this write
 * made. An assertion that does not match affects zero rows, and the caller
 * hears the same `EDGE_IDENTITY_MISMATCH` / not-found refusal it would have
 * heard from the check.
 *
 * The scope of the claim is exactly "what it asserted", and no wider. An upsert
 * that resolved an edge BY its endpoints asserts them and predicates on them,
 * so a same-kind `hardDelete` + recreate pointing somewhere else is refused.
 * A plain `update` on a kind-scoped collection asserts only kind — it resolved
 * the edge by id and never looked at where it points — so a same-kind recreate
 * with different endpoints is a row it is content to write, and predicating on
 * endpoints it never checked would refuse legitimate writes instead. The node
 * delete cascade asserts nothing at all: it removes every connected edge
 * whatever its kind, and is deliberately left identity-blind.
 *
 * **A declared constraint's probe and the write it guards commit under one
 * per-graph mutual exclusion, on every backend.** Cardinality (`one` /
 * `unique` / `oneActive`) is enforced by an application probe that no database
 * key backs — the edges table's only uniqueness is its `(graph_id, id)` primary
 * key — and `getOrCreateByEndpoints` converges on a match key no key backs
 * either. Those writes therefore take the per-graph write fence for the whole
 * probe-and-write transaction (see
 * {@link file://./write-transaction.ts runInWriteTransaction}'s
 * `fencesConstraintProbe`), which SQLite already supplies through
 * `BEGIN IMMEDIATE` and PostgreSQL supplies through the per-graph advisory
 * lock — previously taken only when history or revision tracking was on, and so
 * absent from a default PostgreSQL store. An UNCONSTRAINED edge write
 * (cardinality `many`, no convergence probe) states that it needs no fence and
 * pays for none.
 *
 * **A write asserts every component its verdict READ.** The identity claim
 * above is one instance of a wider rule, and the rule is what keeps this module
 * honest: `performEdgeUpdate` probes the row, decides from what it finds, and
 * then writes, so anything the decision consumed and the statement does not
 * restate is a decision that can land on a row it was never computed for.
 * Enumerated, with where each is asserted:
 *
 *  - `kind` and the four endpoint components — asserted, per the paragraph
 *    above, exactly to the extent the caller claimed them.
 *  - `deleted_at` (live vs tombstoned, which selects the leg) — asserted as
 *    `deleted_at IS NULL` on the in-place leg. Deliberately NOT asserted on the
 *    resurrecting leg: `buildUpdateEdge`'s `clearDeleted` branch carries no
 *    tombstone predicate, so an upsert whose peer revived the row first still
 *    applies its window instead of failing. That is a convergence choice, not
 *    an oversight — the losing writer owns the properties either way.
 *  - `valid_from` — asserted via `expectedValidFrom` WHEN the window verdict
 *    read it ({@link ValidityWindowVerdict}), which is when the caller stated a
 *    `validFrom` to compare or a lone `validTo` to invert against the row's
 *    bound. A caller that states no window reads no bound and is fenced by
 *    nothing extra, on the same "only what it asserted" principle as endpoints.
 *  - `props`: the merge base for the caller's partial update. The row is held
 *    from the read to the write where the backend can hold it, so a concurrent
 *    update waits; otherwise the props that were read are asserted. Both are
 *    decided by {@link readEdgePlanningRow}, and {@link performEdgeUpdateConverging}
 *    re-reads and re-merges when an assertion catches a moved row.
 *  - `valid_to` when deciding whether an ended/deleted edge re-enters the active
 *    `oneActive` population — asserted only for that decision; other
 *    cardinalities do not turn an unconditional clear into a stale-value CAS.
 */
import { isTrustedBundledMember } from "../../backend/bundled-member-trust";
import {
  AtomicEdgeBatchCardinalityRefusalError,
  AtomicEdgeBatchEndpointRefusalError,
  AtomicEdgeConvergenceTombstoneRefusalError,
  type AtomicEdgeDeleteBatchExecutor,
  AtomicEdgeDeleteIdentityRefusalError,
  type AtomicEdgeResolvedUpdateBatchExecutor,
} from "../../backend/capabilities/atomic-mutation-program";
import { isBundledRootAutocommitEligible } from "../../backend/capabilities/autocommit-single-statement";
import { bindExtraIfReachable } from "../../backend/capabilities/bind";
import {
  BATCH_POINT_READ,
  type STATEMENT_EXECUTION,
  type UNIQUE_SIDECAR_BATCH,
} from "../../backend/capabilities/bundle-registry";
import {
  type BundleVerdictOf,
  type ClaimsVerdictThunk,
} from "../../backend/capabilities/resolve";
import { isSchemaFencedInsertEligible } from "../../backend/capabilities/schema-fenced-insert";
import {
  resolveWriteFencePlan,
  serializesWriters,
  type WriteFenceTarget,
} from "../../backend/capabilities/write-fence";
import {
  assertGraphCommandConvergenceIsolation,
  executeAuthoritativeGraphCommand,
} from "../../backend/command-contract";
import { assertEdgeMatchIdentityBackendSupport } from "../../backend/edge-match-identity";
import { isSavepointlessSession } from "../../backend/session-savepoint";
import {
  type ClaimEdgeCardinalityParams,
  type EdgeConvergeCreateCommand,
  type EdgeCreateCommand,
  type EdgeRow as BackendEdgeRow,
  type GraphBackend,
  type GraphReadBackend,
  type InsertEdgeParams,
  type NodeRow,
  readOptionsForTransactionOpen,
  rowPropsToJsonText,
  rowPropsToObject,
} from "../../backend/types";
import { validateEdgeEndpoints } from "../../constraints";
import { type GraphDef } from "../../core/define-graph";
import { objectSchemaShape } from "../../core/kind-schema";
import {
  assertNonEmptyId,
  type KindEntity,
  type TemporalMode,
} from "../../core/types";
import {
  CardinalityError,
  CompilerInvariantError,
  ConfigurationError,
  DatabaseOperationError,
  EdgeMatchIdentityConflictError,
  EdgeNotFoundError,
  KindNotFoundError,
  UnsupportedBackendCapabilityError,
  ValidationError,
} from "../../errors";
import {
  parseStoredEdgeProps,
  validateStoredEdgeProps,
} from "../../errors/validation";
import { type ExplainWriteFailure } from "../../indexes/row-too-large";
import { type SqlSchema } from "../../query/compiler/schema";
import { type KindRegistry } from "../../registry/kind-registry";
import { canonicalEqual } from "../../schema/canonical";
import { chunk } from "../../utils/array";
import { compareCodePoints } from "../../utils/compare";
import {
  assertOrderedValidityWindow,
  assertWritableValidityWindow,
  nowIso,
  preservesImmutableLowerBound,
  resolveStampedValidityLowerBound,
  resolveStatedValidityLowerBound,
  validateOptionalCanonicalIsoDate,
  validateStatedValidityLowerBound,
} from "../../utils/date";
import { generateId } from "../../utils/id";
import { hasOwnKey, readOwnProperty } from "../../utils/object";
import { requireDefined } from "../../utils/presence";
import { settleAll } from "../../utils/settle-all";
import { storedRendering } from "../../utils/stored-rendering";
import { encodeTupleKey, nodeRefKey } from "../../utils/tuple-key";
import {
  type AcyclicityProbeContext,
  acyclicityProbeContext as buildAcyclicityProbeContext,
  acyclicRelationCountsRow,
  acyclicRelationMembership,
  assertEdgeRelationsAcyclic,
  assertUnwrittenEdgeRelationsAcyclic,
  edgeKindIsInAcyclicRelation,
  type ProposedRelationEdge,
} from "../acyclicity";
import { targetIdentity } from "../claims/axis";
import {
  compositionReentryClaim,
  edgeInsertClaims,
  edgeKindOwesAnyClaim,
} from "../claims/composition-claims";
import {
  assertCompositionWindowsDisjoint,
  type CompositionWindowTransition,
  type CompositionWindowVerdict,
  type CompositionWindowWrites,
} from "../claims/composition-windows";
import {
  activeOnlyAxisReferences,
  claimEdgeCardinalities,
  claimRefusalFor,
  type EdgeCardinalityAxisRef,
  edgeCardinalityAxisReferences,
  edgeCardinalityClaimMode,
  edgeCardinalityClaims,
  edgeCardinalityClaimTarget,
  type EdgeCardinalityDeclarations,
  type EdgeClaimSubject,
  isClaimRefusal,
  sortedByClaimTarget,
} from "../claims/edge-claims";
import {
  shouldCoalesceUpsert,
  type UpsertDirtyCheck,
} from "../collections/coalesce";
import {
  type EdgeCreateBatchOptions,
  type EdgeUpsertUpdateBatchEntry,
  type UpsertUpdateEdgeInput,
} from "../collections/edge-collection";
import {
  checkEdgeCardinalityConstraints,
  type ConstraintContext,
  type ConstraintFenceReason,
  edgeDetachNeedsConstraintFence,
  edgeKindCardinalityDeclarations,
  edgeKindFenceReason,
  edgeWindowEndNeedsConstraintFence,
} from "../constraints";
import { classifyDurableEdgeBatchOutcomes } from "../durable-edge-batch";
import { getEdgeRowsByIds } from "../edge-fetch";
import {
  buildEdgeMatchKey,
  canonicalPersistedJsonValue,
  edgeMatchIdentityUpdateRefusal,
  normalizePersistedEdgeMatchProps,
  resolveEdgeMatchIdentityStorage,
} from "../edge-match-key";
import {
  mayContinue,
  type OperationEntry,
  operationEntryBackend,
  operationMayReachUntrustedMember,
  type StatementBackend,
} from "../operation-scope";
import { runRecordedTransactionSavepoint } from "../recorded-capture";
import type { RecordedAutocommit } from "../recorded-capture/autocommit";
import {
  type GraphWriteLock,
  graphWriteLockCoordinationFor,
} from "../recorded-capture/clock";
import {
  appliedResolvedMutationSet,
  type ResolvedMutationSetAttempt,
  ResolvedMutationSetMoved,
  unsupportedResolvedMutationSet,
} from "../resolved-mutation-set";
import { type EdgeRow, rowToEdge } from "../row-mappers";
import {
  type CompositionNodeRef,
  type CreateEdgeInput,
  type Edge,
  type GetOrCreateAction,
  type IfExistsMode,
  type OperationHookContext,
  type OperationOutcomeFacts,
} from "../types";
import { patchFromCreateInput, resolveUpdateImage } from "../update-image";
import {
  assertClearValidToSupported,
  assertValidityEndMutation,
  validityEndAfterMutation,
} from "../validity-end";
import {
  createAlreadyExistsError,
  withAlreadyExistsTranslation,
} from "./already-exists";
import {
  assertAtomicDeleteSchemaFenceMatched,
  type AtomicEdgeBatchExecutor,
  reportAtomicProgramFailure,
  resolveAtomicEdgeBatchExecutor,
  resolveAtomicEdgeConvergenceExecutor,
  resolveAtomicEdgeDeleteBatchExecutor,
  resolveAtomicEdgeResolvedMutationSetExecutor,
  resolveAtomicEdgeResolvedUpdateBatchExecutor,
} from "./atomic-mutation-program";
import {
  AutocommitWriteRequiresTransaction,
  canFuseSchemaFenceInFirstWrite,
  isAutocommitSingleStatementWrite,
  recordedAutocommitForEdgeCreate,
  recordedAutocommitForEdgeDelete,
  recordedAutocommitForEdgeUpdate,
} from "./autocommit-single-statement";
import {
  assertCompositionExistencePreserved,
  assertCompositionWindowCurrent,
  assertEndpointRowLive,
  compositionWindowSubject,
  edgeWriteEndsOpenWindow,
  type ResolvedCompositionMoveInstant,
} from "./composition-create";
import {
  createEdgeBatchValidationBackend,
  createEdgeTransitionValidationBackend,
} from "./edge-batch-validation";
import {
  assertEdgeIdentityMatches,
  type EdgeIdentityExpectation,
  edgeIdentityFromRow,
} from "./edge-identity";
import {
  EdgeUpdateTargetMoved,
  withUnmatchedEdgeUpdateRefusal,
} from "./edge-write-fences";
import {
  type EdgeHardDeleteWork,
  type EdgeUpdateWork,
} from "./edge-write-pipeline";
import { lockNodeRows, lockNodeRowsById } from "./node-row-locks";
import {
  atomicResolvedUpdateAttemptBudget,
  executeWriteProgram,
  requireTransactionForContendedUpdate,
  runAtomicProgramWithHooks,
  runHookedWritePlan,
  runWritePlan,
  runWritePlanPreferringProgram,
  writeResultAlwaysChanges,
} from "./write-executor";
import { type EdgeUpdateFences, type StoredPropsFence } from "./write-fences";
import { edgeBatchWritePlan, edgeWritePlan } from "./write-plan";
import {
  type EdgeInsertWork,
  type EdgeWriteSession,
  nestedManagedWriteTarget,
  unfencedTarget,
  type WriteAttempt,
  type WriteTarget,
} from "./write-session";
import {
  diagnoseFusedSchemaFenceNoRow,
  hasLeasedSchemaFence,
  lockSchemaVersionForStoreWrite,
  memoizeLeasedSchemaFence,
  runBulkHardDeleteWrites,
  runFrameWriteCall,
  runInWriteEntryTransaction,
  type WriteTransactionMode,
} from "./write-transaction";

// ============================================================
// Types
// ============================================================

/**
 * Context for edge operations.
 */
export type EdgeOperationContext<G extends GraphDef> = Readonly<{
  graph: G;
  graphId: string;
  schemaVersion: number | undefined;
  historyEnabled: boolean;
  revisionTrackingEnabled: boolean;
  coalesceUnchangedUpsertsEnabled: boolean;
  revisionSchema: SqlSchema;
  registry: KindRegistry;
  /**
   * The `claims` bundle's memoized, at-most-once verdict thunk — threaded
   * through to `createEdgeWriteContext` by
   * `runWritePlan`'s session mint, and called at the write-session sites that
   * issue or release an edge-cardinality claim.
   */
  claimsVerdict: ClaimsVerdictThunk;
  /** Threaded from `store.ts`'s `#batchPointRead` — never re-resolved here. */
  batchPointRead: BundleVerdictOf<typeof BATCH_POINT_READ>;
  /**
   * Threaded from `store.ts`'s `#uniqueSidecarBatch` — the edge side never
   * consults it (uniqueness sidecars are a node-only concern), but the field
   * is structurally required: `runWritePlan` mints ONE shared write session
   * from this context for both node and edge write contexts, and the
   * session's `WriteSessionContext` parameter carries the field.
   */
  uniqueSidecarBatch: BundleVerdictOf<typeof UNIQUE_SIDECAR_BATCH>;
  /** Threaded from `store.ts`; exact transaction targets bind separately. */
  statementExecution: BundleVerdictOf<typeof STATEMENT_EXECUTION>;
  /** `explainIndexRowTooLarge` bound to the store's indexes. */
  explainWriteFailure: ExplainWriteFailure;
  createOperationContext: (
    operation: "create" | "update" | "delete",
    entity: KindEntity,
    kind: string,
    id: string,
  ) => OperationHookContext;
  withOperationHooks: <T>(
    ctx: OperationHookContext,
    fn: () => Promise<T>,
    didWrite?: (result: T) => boolean,
    operationFacts?: (result: T) => OperationOutcomeFacts | undefined,
  ) => Promise<T>;
}>;

// ============================================================
// Helper Functions
// ============================================================

// Own-key membership, matching `store.getEdgePropsSchema` and the collections
// proxy: kind names are arbitrary identifiers, so a `toString`-named kind that
// is NOT registered would otherwise read the inherited function as its
// registration and fail with a `TypeError` off `registration.type` instead of
// the `KindNotFoundError` this guard exists to raise.
function getEdgeRegistration<G extends GraphDef>(graph: G, kind: string) {
  if (!hasOwnKey(graph.edges, kind)) throw new KindNotFoundError(kind, "edge");
  const registration = graph.edges[kind];
  if (registration === undefined) throw new KindNotFoundError(kind, "edge");
  return registration;
}

/**
 * One edge create after every read it owes has passed and before its insert
 * runs: the row params and the declarations that decide its claims. Held
 * across other statements by a frame that sequences its reads first (the
 * get-or-create update leg, `node-operations.ts`) and consumed only by
 * {@link edgeInsertWork}.
 */
export type EdgeCreatePrepared = Readonly<{
  insertParams: InsertEdgeParams;
  declarations: EdgeCardinalityDeclarations;
}>;

/**
 * One prepared create as the session's insert unit: the row params and every
 * claim the row owes — its declared cardinality axes, plus the composition
 * claim when its edge kind realizes a `partOf`/`hasPart` pair.
 *
 * ONE owner, shared by the single create and both batch shapes. The claim set
 * is a pure function of the declarations this preparation resolved (and the
 * registry, for composition), so deciding it here keeps the decision beside
 * the verdict it follows from; the session issues it, because a claim write
 * is a backend member only the seam may spell.
 */
export function edgeInsertWork<G extends GraphDef>(
  ctx: EdgeOperationContext<G>,
  prepared: EdgeCreatePrepared,
): EdgeInsertWork {
  const claims = edgeInsertClaims(
    ctx.registry,
    prepared.declarations,
    prepared.insertParams,
  );
  return {
    params: prepared.insertParams,
    claims,
  };
}

function buildInsertEdgeParams(
  graphId: string,
  id: string,
  kind: string,
  fromKind: string,
  fromId: string,
  toKind: string,
  toId: string,
  props: Record<string, unknown>,
  validFrom: string | null | undefined,
  validTo: string | undefined,
  matchIdentity?: Readonly<{ name: string; key: string }>,
): InsertEdgeParams {
  const insertParams: {
    graphId: string;
    id: string;
    kind: string;
    fromKind: string;
    fromId: string;
    toKind: string;
    toId: string;
    props: Record<string, unknown>;
    validFrom?: string | null;
    validTo?: string;
    matchIdentity?: Readonly<{ name: string; key: string }>;
  } = {
    graphId,
    id,
    kind,
    fromKind,
    fromId,
    toKind,
    toId,
    props,
  };
  if (validFrom !== undefined) insertParams.validFrom = validFrom;
  if (validTo !== undefined) insertParams.validTo = validTo;
  if (matchIdentity !== undefined) insertParams.matchIdentity = matchIdentity;
  return insertParams;
}

/**
 * What an edge create's preparation owes on its endpoint rows:
 *
 * - `"read"` — read them now, before any other database decision. The
 *   default.
 * - `"inWrite"` — a later statement of this create carries the
 *   live-endpoint predicate (the fused INSERT, the durable converge
 *   command, a native batch program), so nothing is read now; a cardinality
 *   refusal reached before that statement reads them first
 *   ({@link refuseCardinalityAfterEndpoints}).
 * - `"provenByFrame"` — the enclosing write frame writes or has already
 *   proven the endpoint rows (a composition edge beside the part it
 *   creates), so there is nothing to read and no refusal to outrank.
 */
export type EdgeEndpointCheck = "read" | "inWrite" | "provenByFrame";

export async function validateAndPrepareEdgeCreate<G extends GraphDef>(
  ctx: EdgeOperationContext<G>,
  input: CreateEdgeInput,
  id: string,
  backend: WriteTarget,
  options?: Readonly<{
    endpoints?: EdgeEndpointCheck;
    validateCardinality?: boolean;
    /**
     * Whether this call owes the two lock-only decisions a row makes about
     * the relations it joins: the acyclicity probe when the edge kind is in
     * an acyclic relation, and the composition window decision
     * (`assertCompositionWindowsDisjoint`) when it realizes a composition
     * pair. Defaults to `true`; callers that already covered both earlier in
     * the same write frame (or that decide the whole prepared set once before
     * inserting, as batch create does — {@link assertBatchEdgeRelations},
     * {@link assertPreparedEdgeCreateRelations}) pass `false` so neither is
     * decided twice for one write. `lock` is required whenever either
     * decision actually runs — see `fenceLockOnlyDecision`'s
     * isolation-freshness guard.
     */
    validateRelations?: boolean;
    lock?: GraphWriteLock;
    /** A `reparent`'s instant; see {@link assertCompositionEdgeWindowCurrent}. */
    moveInstant?: ResolvedCompositionMoveInstant | undefined;
    /**
     * The verdict of an enclosing frame that already judged this create's
     * composition window together with its whole write set (a batch writing
     * its rows one at a time); see `CompositionWindowVerdict`.
     */
    decidedCompositionWindows?: CompositionWindowVerdict | undefined;
  }>,
): Promise<EdgeCreatePrepared> {
  const kind = input.kind;
  const fromKind = input.fromKind;
  const toKind = input.toKind;

  // Validate kind exists and get registration
  const registration = getEdgeRegistration(ctx.graph, kind);
  const edgeKind = registration.type;
  assertNonEmptyId(id, "id", {
    entityType: "edge",
    kind,
  });
  assertEdgeMatchIdentityBackendSupport(
    registration.matchIdentity,
    backend.capabilities,
    kind,
  );

  // Validate endpoint types
  const endpointError = validateEdgeEndpoints(
    kind,
    fromKind,
    toKind,
    registration,
    ctx.registry,
  );
  if (endpointError) throw endpointError;

  const endpointCheck = options?.endpoints ?? "read";
  if (endpointCheck === "read") {
    await assertLiveEdgeEndpoints(
      ctx,
      kind,
      fromKind,
      input.fromId,
      toKind,
      input.toId,
      backend,
    );
  }

  // Validate props with full context
  const validatedProps = validateStoredEdgeProps(edgeKind.schema, input.props, {
    kind,
    operation: "create",
  });
  const matchIdentity = resolveEdgeMatchIdentityStorage(
    registration.matchIdentity,
    {
      fromKind,
      fromId: input.fromId,
      toKind,
      toId: input.toId,
      props: validatedProps,
    },
    { graphId: ctx.graphId, edgeKind: kind },
  );

  // Validate temporal fields
  const validFrom = validateStatedValidityLowerBound(
    input.validFrom,
    "validFrom",
  );
  const validTo = validateOptionalCanonicalIsoDate(input.validTo, "validTo");
  // A stated pair must be ordered, and on an insert that is the COMPLETE rule.
  // A lone historical validTo is NOT an error — it means "born already ended"
  // (see assertWritableValidityWindow), and the insert stores no lower bound for
  // it rather than one past the stated end, so there is no effective bound left
  // for this layer to judge. Both create paths (single and batch) prepare
  // through here, so this is the only insert-side check needed.
  assertOrderedValidityWindow(`edge "${id}"`, validFrom, validTo);
  assertCompositionEdgeWindowCurrent(
    ctx,
    { kind, id, fromKind, fromId: input.fromId, toKind, toId: input.toId },
    { validFrom, validTo },
    options?.moveInstant,
  );

  // Check cardinality constraints
  const declarations: EdgeCardinalityDeclarations = registration;
  const constraintContext: ConstraintContext = {
    graphId: ctx.graphId,
    registry: ctx.registry,
    backend,
  };
  if (options?.validateCardinality ?? true) {
    await refuseCardinalityAfterEndpoints(
      ctx,
      endpointCheck === "inWrite" ? [input] : [],
      backend,
      () =>
        checkEdgeCardinalityConstraints(
          constraintContext,
          edgeInsertClaims(ctx.registry, declarations, {
            graphId: ctx.graphId,
            id,
            kind,
            fromKind,
            fromId: input.fromId,
            toKind,
            toId: input.toId,
            ...(validTo === undefined ? {} : { validTo }),
          }),
        ),
    );
  }

  // Check acyclicity. Independent of `validateCardinality`: unlike
  // cardinality, acyclicity has no database key that could back it
  // (`CONSTRAINT_FENCE_BACKING.edgeAcyclicity === "lockOnly"`), so a
  // guarded-claim or durable-identity create that skips the cardinality
  // READ still owes this probe when the kind participates in an acyclic
  // relation (`edgeAcyclic`, the one owner of this decision — not this
  // registration's own `acyclic` key, which a composed member can lack
  // while still belonging to the relation).
  if ((options?.validateRelations ?? true) && edgeAcyclic(ctx, kind)) {
    const lock = requireDefined(
      options?.lock,
      "an acyclic edge create reached validateAndPrepareEdgeCreate with no write lock",
    );
    await assertEdgeRelationsAcyclic(
      acyclicityProbeContext(ctx, backend, lock, "edges.create"),
      [
        {
          edgeId: id,
          edgeKind: kind,
          fromKind,
          fromId: input.fromId,
          toKind,
          toId: input.toId,
          validTo,
        },
      ],
    );
  }

  const insertParams = buildInsertEdgeParams(
    ctx.graphId,
    id,
    kind,
    fromKind,
    input.fromId,
    toKind,
    input.toId,
    validatedProps,
    validFrom,
    validTo,
    matchIdentity,
  );
  if (
    (options?.validateRelations ?? true) &&
    ctx.registry.isCompositionEdge(kind)
  ) {
    await assertFrameCompositionWindows(
      ctx,
      backend,
      requireDefined(
        options?.lock,
        "a composition edge create reached validateAndPrepareEdgeCreate with no write lock",
      ),
      { inserts: [insertParams] },
      options?.decidedCompositionWindows,
    );
  }

  return { declarations, insertParams };
}

/**
 * THE refusal order between an edge write's endpoints and its cardinality
 * (issue #946): a non-live endpoint is reported before any cardinality
 * answer. A cardinality refusal is about a relation the write may not join
 * when one of its endpoints is not live, so it is never the answer then.
 *
 * `probe` is the decision that may refuse with a claim refusal
 * (`isClaimRefusal`); `endpoints` are the edges it decides for whose
 * endpoints nothing has read yet. A path that read them first (`"read"`, a
 * resurrection) or whose frame proves them (`"provenByFrame"`) passes none:
 * the order already holds. Every other path passes them, and they are read
 * only once `probe` has refused, so a successful write spends no read here:
 *
 * - a durable-identity create probes cardinality before its converge
 *   command, which holds the endpoint predicate
 *   ({@link validateAndPrepareEdgeCreate} with `"inWrite"`);
 * - a port without the fused claim insert (both SQLite drivers, and any
 *   multi-claim plan) has the session issue the claim statements before the
 *   endpoint-guarded INSERT, where the fused PostgreSQL statement evaluates
 *   both at once and reports a failed endpoint predicate as no row;
 * - a native batch's preparation refuses a row repeating an axis an earlier
 *   row claimed before the program that reads the endpoints runs
 *   ({@link prepareAtomicEdgeBatchCreates}); it passes every row, and the
 *   first dead endpoint in input order wins;
 * - a bulk create or insert can refuse a taken axis before deciding the
 *   endpoints of another input, in portable preparation or native claim
 *   refusal diagnosis. Both paths pass the entire batch;
 * - a window reopen re-probes the active-only axes it re-enters
 *   ({@link prepareEdgeUpdate}) and reads no endpoints otherwise.
 *
 * The read takes NO row lock ({@link diagnoseEdgeEndpointsLive}): its answer
 * only chooses which error to throw, and a lock here would be one the
 * success path does not take at this point. A refused claim statement keeps
 * the incumbent's claim row locked to the end of the transaction, and a hard
 * delete of the endpoint holds the endpoint `FOR UPDATE` and then purges
 * that claim row; a locked endpoint read after the claim would wait on the
 * delete while the delete waits on the claim, and PostgreSQL would abort one
 * of them as a deadlock. An endpoint whose delete has not committed reads as
 * live, so the claim refusal stands.
 */
async function refuseCardinalityAfterEndpoints<G extends GraphDef, T>(
  ctx: EdgeOperationContext<G>,
  endpoints: readonly EdgeEndpointInput[],
  backend: WriteTarget,
  probe: () => Promise<T>,
): Promise<T> {
  try {
    return await probe();
  } catch (error) {
    if (endpoints.length > 0 && isClaimRefusal(error)) {
      await diagnoseEdgeEndpointsLive(ctx, endpoints, backend);
    }
    throw error;
  }
}

/**
 * Gives endpoint refusals their public ordering: source wins when both inputs
 * are unavailable. The fused INSERT uses this only after its predicate
 * produced no row, so it never spends the reads on a successful create.
 *
 * Both endpoints are read under the edge-endpoint lock, held to the end of the
 * write transaction, so a concurrent delete of either endpoint either waits
 * for this write and sees its edge, or makes this read wait and see its
 * tombstone. They are locked in (kind, id) code-point order — one statement
 * when they share a kind — the order every delete lock statement takes its
 * rows in; the verdicts are still checked source first.
 */
async function assertLiveEdgeEndpoints<G extends GraphDef>(
  ctx: EdgeOperationContext<G>,
  edgeKindName: string,
  fromKind: string,
  fromId: string,
  toKind: string,
  toId: string,
  backend: WriteTarget,
): Promise<void> {
  const kinds =
    fromKind === toKind ?
      [fromKind]
    : [fromKind, toKind].toSorted((left, right) =>
        compareCodePoints(left, right),
      );
  const rowsByKey = new Map<string, NodeRow>();
  for (const kind of kinds) {
    const ids = [
      ...(kind === fromKind ? [fromId] : []),
      ...(kind === toKind ? [toId] : []),
    ];
    for (const row of await lockNodeRows(
      backend,
      ctx.graphId,
      kind,
      ids,
      "edgeEndpoint",
    )) {
      rowsByKey.set(edgeEndpointRowKey(kind, row.id), row);
    }
  }
  assertEndpointRowLive(
    edgeKindName,
    "from",
    fromKind,
    fromId,
    rowsByKey.get(edgeEndpointRowKey(fromKind, fromId)),
  );
  assertEndpointRowLive(
    edgeKindName,
    "to",
    toKind,
    toId,
    rowsByKey.get(edgeEndpointRowKey(toKind, toId)),
  );
}

// ============================================================
// Edge Operations
// ============================================================

/**
 * The cardinality declarations an edge create must honor —
 * {@link file://../constraints.ts edgeKindCardinalityDeclarations} read off
 * this module's context. The same declarations {@link edgeWriteFenceReason}
 * folds and {@link edgeCardinalityAxisReferences} probes, so "does this create
 * probe anything" and "what does it probe" are read from one place, source AND
 * target alike. A kind this graph does not define answers the empty
 * declaration.
 */
function edgeCardinalityDeclarations<G extends GraphDef>(
  ctx: EdgeOperationContext<G>,
  kind: string,
): EdgeCardinalityDeclarations {
  return edgeKindCardinalityDeclarations(ctx.graph, kind);
}

/**
 * Whether this edge kind participates in an acyclic relation. A kind this
 * graph does not define answers `false`, matching
 * {@link edgeCardinalityDeclarations}'s unknown-kind default.
 */
function edgeAcyclic<G extends GraphDef>(
  ctx: EdgeOperationContext<G>,
  kind: string,
): boolean {
  return edgeKindIsInAcyclicRelation(ctx.graph, ctx.registry, kind);
}

/**
 * Refuses a composition edge window that starts or ends later than now —
 * `assertCompositionWindowCurrent`'s rule, applied to an edge write of any
 * kind (a non-composition kind passes untouched). Read-free, so every create
 * and update reaches it before the frame's first statement.
 *
 * "Now" is one clock read, except on the two writes of a `reparent` /
 * `bulkReparent` — the replacement's create and the incumbent's window end —
 * which are judged at the move instant `resolveCompositionMoveInstant`
 * decided (the {@link ResolvedCompositionMoveInstant} brand admits no other
 * value). That instant was already judged by the move's own rules, and it can
 * exceed the clock only as the `validFrom` of the stored window the move
 * ends; a fresh read would refuse that clamp, and would refuse a defaulted
 * instant outright if the clock stepped back between the read and the write.
 */
function assertCompositionEdgeWindowCurrent<G extends GraphDef>(
  ctx: EdgeOperationContext<G>,
  edge: Readonly<{
    kind: string;
    id: string;
    fromKind: string;
    fromId: string;
    toKind: string;
    toId: string;
  }>,
  window: Readonly<{
    validFrom?: string | null | undefined;
    validTo?: string | undefined;
  }>,
  moveInstant: ResolvedCompositionMoveInstant | undefined,
): void {
  const subject = compositionWindowSubject(ctx.registry, edge);
  if (subject === undefined) return;
  assertCompositionWindowCurrent(subject, window, moveInstant ?? nowIso());
}

/**
 * The composition window decision of one write frame
 * (`assertCompositionWindowsDisjoint`), read off this module's context:
 * `writes` is every composition-row write the frame makes, decided together
 * before its first statement. A frame writing no composition row decides
 * nothing and reads nothing. `decided` is an enclosing frame's verdict over
 * a write set these writes belong to; see `CompositionWindowVerdict`.
 */
function assertFrameCompositionWindows<G extends GraphDef>(
  ctx: EdgeOperationContext<G>,
  target: WriteTarget,
  lock: GraphWriteLock,
  writes: CompositionWindowWrites,
  decided?: CompositionWindowVerdict,
): Promise<CompositionWindowVerdict> {
  return assertCompositionWindowsDisjoint(
    { graphId: ctx.graphId, registry: ctx.registry, lock },
    target,
    writes,
    decided,
  );
}

/** The window transitions a prepared update set leaves, in write order. */
function edgeUpdateTransitions(
  entries: readonly Readonly<{ prepared: EdgeUpdatePrepared }>[],
): readonly CompositionWindowTransition[] {
  return entries.map(({ prepared }) => ({
    before: prepared.rowBefore,
    after: prepared.rowAfter,
  }));
}

/**
 * Whether clearing an ended row's `validTo` puts an edge of this kind back
 * into the acyclic relation its writes are probed against: true exactly when
 * that relation counts only open rows of the kind (a composition kind's
 * ended rows are history). A static fact of the kind, so a write plan can
 * state its fence dimension before it reads any row; the row-level verdict
 * the probe acts on is {@link edgeUpdateReentersAcyclicRelation}.
 */
function windowReopenReentersAcyclicRelation<G extends GraphDef>(
  ctx: EdgeOperationContext<G>,
  kind: string,
): boolean {
  return (
    acyclicRelationMembership(ctx.graph, ctx.registry, kind) === "openRows"
  );
}

/**
 * Whether an edge update moves its row from outside its acyclic relation to
 * inside it — a resurrection, or a reopened window of an `"openRows"`
 * member — and so owes the acyclicity probe and fence a create owes. Judged
 * through `acyclicRelationCountsRow` on the stored and the resulting state,
 * so a resurrection that leaves the row ended re-admits nothing.
 */
function edgeUpdateReentersAcyclicRelation<G extends GraphDef>(
  ctx: EdgeOperationContext<G>,
  existing: Pick<BackendEdgeRow, "kind" | "deleted_at" | "valid_to">,
  effectiveValidTo: string | undefined,
): boolean {
  const wasMember =
    existing.deleted_at === undefined &&
    acyclicRelationCountsRow(ctx.graph, ctx.registry, {
      edgeKind: existing.kind,
      validTo: existing.valid_to,
    });
  return (
    !wasMember &&
    acyclicRelationCountsRow(ctx.graph, ctx.registry, {
      edgeKind: existing.kind,
      validTo: effectiveValidTo,
    })
  );
}

/**
 * THE constraint-fence reason an edge write of this kind owes —
 * {@link file://../constraints.ts edgeKindFenceReason} read off this
 * module's context. `acyclic` is omitted by a create, which always re-admits
 * its row to the acyclicity population; a resurrect or a window reopen states
 * the dimension it actually decides.
 */
function edgeWriteFenceReason<G extends GraphDef>(
  ctx: EdgeOperationContext<G>,
  kind: string,
  acyclic: boolean,
): ConstraintFenceReason | undefined {
  return edgeKindFenceReason(ctx.graph, ctx.registry, kind, acyclic);
}

/**
 * The fence ({@link file://../constraints.ts edgeWindowEndNeedsConstraintFence})
 * an edge update owes for the window end it states: the detach probe, and on
 * a `oneActive` composition pair the window decision. A plan reads nothing,
 * so whether that end closes a currently OPEN window
 * (`edgeWriteEndsOpenWindow`) or widens an ended one is unknown here: any
 * stated end of a fenced kind pays, a restated one included.
 */
function edgeWindowEndFenceReason<G extends GraphDef>(
  ctx: EdgeOperationContext<G>,
  kind: string,
  validTo: string | undefined,
): ConstraintFenceReason | undefined {
  return validTo === undefined ? undefined : (
      edgeWindowEndNeedsConstraintFence(ctx.registry, kind)
    );
}

/** {@link edgeWriteFenceReason} for a create of `kind`, which re-admits it to its acyclic relation. */
function edgeCreateFenceReason<G extends GraphDef>(
  ctx: EdgeOperationContext<G>,
  kind: string,
): ConstraintFenceReason | undefined {
  return edgeWriteFenceReason(ctx, kind, edgeAcyclic(ctx, kind));
}

/** {@link edgeCreateFenceReason} for each distinct kind, in first-seen order. */
function edgeCreateFenceReasons<G extends GraphDef>(
  ctx: EdgeOperationContext<G>,
  kinds: readonly string[],
): readonly (ConstraintFenceReason | undefined)[] {
  return [...new Set(kinds)].map((kind) => edgeCreateFenceReason(ctx, kind));
}

/**
 * The `AcyclicityProbeContext` every acyclicity assertion in this module
 * builds — three call sites share this exact shape (`edges.create`,
 * `edges.bulkCreate`, `edges.resurrect`), reading `graph`/`schema` from `ctx`
 * and deriving `dialect` from whichever write target the call is fenced
 * against.
 */
function acyclicityProbeContext<G extends GraphDef>(
  ctx: EdgeOperationContext<G>,
  target: WriteTarget,
  lock: GraphWriteLock,
  operation: string,
): AcyclicityProbeContext {
  return buildAcyclicityProbeContext({
    graphId: ctx.graphId,
    graph: ctx.graph,
    registry: ctx.registry,
    schema: ctx.revisionSchema,
    target,
    lock,
    operation,
  });
}

/**
 * The convergence key a `getOrCreateByEndpoints` create leg must find ABSENT
 * inside its own fenced transaction before it inserts.
 *
 * `getOrCreateByEndpoints` promises at most one edge per match key, and no
 * database key backs that promise — the edges table is unique on
 * `(graph_id, id)` only, and the match key can include `matchOn` prop values.
 * The only way the promise survives two concurrent callers is for the lookup
 * that decides "create" and the INSERT it authorizes to happen under one
 * per-graph mutual exclusion, so the create leg re-runs the lookup here, inside
 * the fence, and returns the incumbent rather than inserting a duplicate.
 */
type EdgeConvergenceGuard = Readonly<{
  matchOn: readonly string[];
  props: Record<string, unknown>;
}>;

type EdgeCreateInternalResult =
  | Readonly<{ outcome: "created"; edge: Edge | undefined }>
  | Readonly<{ outcome: "found"; edge: Edge; row: BackendEdgeRow }>;

function createdEdgeResult(edge: Edge | undefined): EdgeCreateInternalResult {
  return { outcome: "created", edge };
}

function foundEdgeResult(row: BackendEdgeRow): EdgeCreateInternalResult {
  return { outcome: "found", edge: rowToEdge(row), row };
}

function edgeCreateDidWrite(result: EdgeCreateInternalResult): boolean {
  return result.outcome === "created";
}

/** A dispatcher-selected edge no longer carries the requested match key. */
class EdgeMatchKeyMoved extends Error {
  constructor(kind: string, id: string) {
    super(
      `The ${kind} edge "${id}" no longer has the requested match key; ` +
        "re-resolving it. This is internal and is never returned to a caller.",
    );
    this.name = "EdgeMatchKeyMoved";
  }
}

/**
 * Reads the transaction target's candidate rows. Both portable convergence
 * paths use this one lookup so they keep identical live-over-tombstone
 * selection.
 */
async function findConvergenceMatch(
  target: Pick<GraphReadBackend, "findEdgesByKind">,
  graphId: string,
  kind: string,
  input: Pick<CreateEdgeInput, "fromKind" | "fromId" | "toKind" | "toId">,
  convergeOn: EdgeConvergenceGuard,
): Promise<BackendEdgeRow | undefined> {
  const candidateRows = await target.findEdgesByKind({
    graphId,
    kind,
    fromKind: input.fromKind,
    fromId: input.fromId,
    toKind: input.toKind,
    toId: input.toId,
    excludeDeleted: false,
    temporalMode: "includeTombstones",
  });
  const { liveRow, deletedRow } = findMatchingEdge(
    candidateRows,
    convergeOn.matchOn,
    convergeOn.props,
  );
  const matchedRow = liveRow ?? deletedRow;
  return matchedRow;
}

function hasDurableEdgeIdentity(
  row: BackendEdgeRow | undefined,
  identity: Readonly<{ name: string; key: string }>,
  kind: string,
): boolean {
  return (
    row?.kind === kind &&
    row.match_identity_name === identity.name &&
    row.match_identity_key === identity.key
  );
}

/**
 * A durable direct create with the incumbent's explicit id is intentionally
 * omitted by the identity upsert's `DO UPDATE ... WHERE` clause. That keeps a
 * same-id incumbent distinguishable from a newly inserted row, but the
 * resulting empty RETURNING set is otherwise indistinguishable from a failed
 * endpoint predicate. Compare the existing id row, including tombstones, to
 * preserve the public durable-identity conflict contract.
 */
function durableIdentityIdConflict(
  row: BackendEdgeRow | undefined,
  id: string,
  identity: Readonly<{ name: string; key: string }>,
  kind: string,
): EdgeMatchIdentityConflictError | undefined {
  if (hasDurableEdgeIdentity(row, identity, kind)) {
    return new EdgeMatchIdentityConflictError({
      attempted: [{ id, identityName: identity.name, kind }],
    });
  }
  return undefined;
}

type EdgeCreateInternalOptions = Readonly<{
  returnRow?: boolean;
  convergeOn?: EdgeConvergenceGuard;
  /** Batch callers deliberately skip per-item operation hooks. */
  skipHooks?: boolean;
  /**
   * The batch's composition window verdict, which this row-by-row create
   * consumes instead of judging its window against the batch's
   * intermediate state; see `CompositionWindowVerdict`.
   */
  decidedCompositionWindows?: CompositionWindowVerdict;
}>;

/**
 * Executes an edge create operation.
 */
async function executeEdgeCreateInternal<G extends GraphDef>(
  ctx: EdgeOperationContext<G>,
  input: CreateEdgeInput,
  entry: OperationEntry,
  options?: EdgeCreateInternalOptions,
): Promise<EdgeCreateInternalResult> {
  const backend = operationEntryBackend(entry);
  const kind = input.kind;
  const id = input.id ?? generateId();
  const registration = getEdgeRegistration(ctx.graph, kind);
  // Refuse on the caller-visible backend before a write plan can replace it
  // with a transaction target whose capability declaration came from the
  // underlying adapter. A derived backend is allowed to narrow capabilities;
  // opening its delegated transaction must not silently widen them again.
  assertEdgeMatchIdentityBackendSupport(
    registration.matchIdentity,
    backend.capabilities,
    kind,
  );
  const opContext = ctx.createOperationContext("create", "edge", kind, id);
  const shouldReturnRow = options?.returnRow ?? true;
  const convergeOn = options?.convergeOn;
  const durableConvergence =
    convergeOn !== undefined && registration.matchIdentity !== undefined;
  const declarations = edgeCardinalityDeclarations(ctx, kind);
  const fenceReason = edgeCreateFenceReason(ctx, kind);
  const candidate =
    hasOwnKey(ctx.graph.edges, kind) ?
      ({
        backend,
        schemaVersion: ctx.schemaVersion,
        historyEnabled: ctx.historyEnabled,
        revisionTrackingEnabled: ctx.revisionTrackingEnabled,
        kindRegistered: true,
        convergesDynamically: convergeOn !== undefined && !durableConvergence,
        constrained: fenceReason !== undefined,
      } as const)
    : undefined;
  const schemaFenceInFirstWrite =
    candidate !== undefined &&
    canFuseSchemaFenceInFirstWrite({ kind: "edge", candidate });
  // The database key that decides a match identity has its own command.
  const recordedAutocommit =
    candidate !== undefined && registration.matchIdentity === undefined ?
      recordedAutocommitForEdgeCreate(candidate)
    : undefined;
  const autocommitBackend =
    recordedAutocommit?.root ??
    ((
      candidate !== undefined &&
      isBundledRootAutocommitEligible(backend) &&
      isAutocommitSingleStatementWrite({ kind: "edge", candidate })
    ) ?
      backend
    : undefined);
  const autocommitSingleStatement = autocommitBackend !== undefined;
  const plan = edgeWritePlan(
    convergeOn === undefined || durableConvergence ?
      fenceReason
    : "edgeMatchKeyConvergence",
  );

  return executeWriteProgram(
    ctx,
    autocommitBackend === undefined ?
      {
        kind: "managed",
        entry,
        opContext: options?.skipHooks === true ? undefined : opContext,
      }
    : {
        kind: "autocommit",
        entry: autocommitBackend,
        transactional:
          recordedAutocommit === undefined ? autocommitBackend : entry,
        opContext,
      },
    plan,
    executeEdgeCreateRows<G>,
    {
      ctx,
      input,
      id,
      kind,
      shouldReturnRow,
      schemaFenceInFirstWrite,
      autocommitSingleStatement,
      recordedAutocommit,
      options,
      registration,
      convergeOn,
      declarations,
    },
    { schemaFenceInFirstWrite, didWrite: edgeCreateDidWrite },
  );
}

async function executeEdgeCreateRows<G extends GraphDef>(
  { session, target, lock, transactionMode, frame }: WriteAttempt<"edge">,
  {
    ctx,
    input,
    id,
    kind,
    shouldReturnRow,
    schemaFenceInFirstWrite,
    autocommitSingleStatement,
    recordedAutocommit,
    options,
    registration,
    convergeOn,
    declarations,
  }: Readonly<{
    ctx: EdgeOperationContext<G>;
    input: CreateEdgeInput;
    id: string;
    kind: string;
    shouldReturnRow: boolean;
    schemaFenceInFirstWrite: boolean;
    autocommitSingleStatement: boolean;
    /** How a history store's statement records what it creates. */
    recordedAutocommit: RecordedAutocommit | undefined;
    options: EdgeCreateInternalOptions | undefined;
    registration: ReturnType<typeof getEdgeRegistration<G>>;
    convergeOn: EdgeConvergenceGuard | undefined;
    declarations: EdgeCardinalityDeclarations;
  }>,
): Promise<EdgeCreateInternalResult> {
  // See node create's matching receiver check: a custom transaction
  // wrapper may replace the marked outer backend with an unmarked target.
  // Fall back to the ordinary fence before any row work in that case.
  const targetBackend = unfencedTarget(target);
  const fuseSchemaFenceInFirstWrite =
    schemaFenceInFirstWrite &&
    isSchemaFencedInsertEligible(targetBackend) &&
    !hasLeasedSchemaFence(ctx, frame);
  if (schemaFenceInFirstWrite && !fuseSchemaFenceInFirstWrite) {
    await lockSchemaVersionForStoreWrite(ctx, frame);
  }
  const diagnoseFusedCreateNoRow = async (
    validateCardinality: boolean,
  ): Promise<EdgeCreatePrepared> => {
    if (fuseSchemaFenceInFirstWrite) {
      await diagnoseFusedSchemaFenceNoRow(ctx, targetBackend);
      const directInteractiveAutocommit =
        autocommitSingleStatement &&
        transactionMode === "none" &&
        targetBackend.capabilities.execution.interactiveTransactions;
      if (directInteractiveAutocommit) {
        throw new AutocommitWriteRequiresTransaction();
      }
      if (transactionMode !== "none") {
        // Transaction-backed fallback probes need the portable schema fence;
        // the transaction already supplies atomicity.
        await lockSchemaVersionForStoreWrite(ctx, frame);
      }
      const prepared = await validateAndPrepareEdgeCreate(
        ctx,
        input,
        id,
        target,
        {
          endpoints: "read",
          validateCardinality,
          // Already probed by the always-run first call below, under the
          // same lock this diagnostic reruns after; a second probe here
          // would just repeat the same read.
          validateRelations: false,
        },
      );
      if (transactionMode === "none") {
        // A noninteractive root has no safe plain-write fallback. Probe
        // endpoints first for the typed missing-endpoint error, then fail
        // closed at the schema fence before any unfenced INSERT.
        await lockSchemaVersionForStoreWrite(ctx, frame);
      }
      return prepared;
    }
    return validateAndPrepareEdgeCreate(ctx, input, id, target, {
      endpoints: "read",
      validateCardinality,
      validateRelations: false,
    });
  };

  const constrainedAxisCount =
    edgeCardinalityAxisReferences(declarations).length;
  // The guarded single-statement fast path carries exactly one claim
  // (`buildInsertEdgeIfEndpointsLiveWithCardinalityClaim` reserves exactly
  // one axis row) — a kind declaring BOTH axes always takes the portable
  // claim-then-insert path, on every engine, per the fused command port's
  // arity contract (`ManagedEdgeCreatePlan.cardinalityClaims`).
  const claimMode = edgeCardinalityClaimMode(target, ctx.claimsVerdict());
  const usesGuardedCardinalityClaim =
    constrainedAxisCount === 1 &&
    claimMode.kind === "guarded" &&
    isTrustedBundledMember("claimEdgeCardinalityGuarded", claimMode.claim);
  const usesFusedCardinalityInsert = usesGuardedCardinalityClaim;
  // A constrained convergence has to see an incumbent match before it
  // derives a cardinality refusal. Otherwise a stale root dispatcher turns a
  // matching winner into an avoidable failed create attempt, rather than the
  // promised `found` result. Guarded claims own their own refusal at the row
  // write; every other constrained create validates after the convergence
  // lookup has ruled out an incumbent match.
  const delaysCardinalityProbe =
    convergeOn !== undefined && !usesGuardedCardinalityClaim;
  // The convergence command (or its fallback) runs under this transaction's
  // graph fence. Once it reports no match, endpoint existence is the only
  // remaining pre-insert read, so let the existing endpoint-predicate INSERT
  // remove those two RTTs even though this create leg carries a convergence
  // guard.
  const canFuseEndpointCheck =
    constrainedAxisCount === 0 || usesGuardedCardinalityClaim;
  const durableIdentityArbitratedCreate =
    registration.matchIdentity !== undefined;
  // A durable-identity create takes its cardinality claim after the
  // converge command has written the row, so nothing downstream can refuse
  // it before the write: the probe has to run here. (A converging one
  // probes after its incumbent lookup below instead, because a found match
  // is not a create.)
  const probesCardinalityBeforeWrite =
    durableIdentityArbitratedCreate ?
      convergeOn === undefined
    : !usesGuardedCardinalityClaim && !delaysCardinalityProbe;
  let prepared = await validateAndPrepareEdgeCreate(ctx, input, id, target, {
    endpoints:
      convergeOn === undefined && !canFuseEndpointCheck ? "read" : "inWrite",
    validateCardinality: probesCardinalityBeforeWrite,
    // Always run here, unlike cardinality: this is the one call every
    // create path reaches before any insert branch (fused, durable, or
    // plain), and acyclicity has no database key that could enforce it
    // the way a guarded cardinality claim or a durable-identity command
    // does. Every later re-validate call in this frame passes `false`.
    validateRelations: true,
    lock,
    decidedCompositionWindows: options?.decidedCompositionWindows,
  });

  if (recordedAutocommit !== undefined && transactionMode === "none") {
    const recorded = await session.createRecordedEdge(
      edgeInsertWork(ctx, prepared),
      {
        graphId: ctx.graphId,
        expectedVersion: requireDefined(ctx.schemaVersion),
      },
      recordedAutocommit,
    );
    // Whatever made it decline, the transaction decides from what is current.
    if (recorded === undefined) throw new AutocommitWriteRequiresTransaction();
    return createdEdgeResult(rowToEdge(recorded));
  }

  // The occupied-id read includes tombstones, which can still own a durable
  // match identity. Keep its row for the conflict check below.
  const occupiedIdRow =
    (
      input.id !== undefined &&
      convergeOn === undefined &&
      !(autocommitSingleStatement && transactionMode === "none")
    ) ?
      await target.getEdge(ctx.graphId, input.id)
    : undefined;
  if (occupiedIdRow !== undefined && input.id !== undefined) {
    if (canFuseEndpointCheck || !probesCardinalityBeforeWrite) {
      await validateAndPrepareEdgeCreate(ctx, input, id, target, {
        endpoints: "read",
        validateCardinality: constrainedAxisCount > 0,
        validateRelations: false,
      });
    }
    const matchIdentity = prepared.insertParams.matchIdentity;
    if (durableIdentityArbitratedCreate && matchIdentity !== undefined) {
      const idConflict = durableIdentityIdConflict(
        occupiedIdRow,
        input.id,
        matchIdentity,
        kind,
      );
      if (idConflict !== undefined) {
        throw idConflict;
      }
      const candidates = await target.findEdgesByKind({
        graphId: ctx.graphId,
        kind,
        fromKind: prepared.insertParams.fromKind,
        fromId: prepared.insertParams.fromId,
        toKind: prepared.insertParams.toKind,
        toId: prepared.insertParams.toId,
      });
      if (
        candidates.some((row) =>
          hasDurableEdgeIdentity(row, matchIdentity, kind),
        )
      ) {
        throw new EdgeMatchIdentityConflictError({
          attempted: [{ id, identityName: matchIdentity.name, kind }],
        });
      }
    }
    throw createAlreadyExistsError("edge", input.kind, input.id);
  }

  // A converging create owns both the match-key read and the endpoint
  // predicate in one semantic backend command. A matched row becomes the
  // explicit `found` result consumed by the hook/revision decision and the
  // outer convergence loop. No caller re-derives that decision, and no
  // expected found result travels through error hooks or a cache-backed root
  // re-read.
  //
  // Keep the old fenced lookup as an explicit fallback for dynamic matching
  // on a backend that does not implement this command yet. Durable identity
  // cannot take that fallback: its write plan delegates arbitration to the
  // database key and therefore owns no graph lock. A port that declares the
  // durable capability but refuses its command must fail closed instead of
  // racing a lookup with an uncoordinated insert.
  // A durable identity is the database's arbiter for every create shape,
  // including constrained kinds. Cardinality claims are a separate
  // application-owned axis; the graph fence already held by this plan
  // makes the probe and the durable command one serialized decision. Do not
  // skip the identity command merely because this row also owes a claim:
  // doing so lets a missing identity index turn a constrained create into a
  // successful duplicate.
  if (convergeOn !== undefined || durableIdentityArbitratedCreate) {
    if (
      durableIdentityArbitratedCreate &&
      convergeOn !== undefined &&
      constrainedAxisCount > 0
    ) {
      // A get-or-create that already has its endpoint/match winner must
      // resolve that winner before the cardinality probe: cardinality is a
      // create-only decision, and rejecting the found leg would regress
      // resurrection/found semantics. The graph fence makes this lookup and
      // the following durable command one serialized decision.
      const matchedRow = await findConvergenceMatch(
        target,
        ctx.graphId,
        kind,
        input,
        convergeOn,
      );
      if (matchedRow !== undefined) {
        return foundEdgeResult(matchedRow);
      }
      prepared = await validateAndPrepareEdgeCreate(ctx, input, id, target, {
        endpoints: canFuseEndpointCheck ? "inWrite" : "read",
        validateCardinality: true,
        validateRelations: false,
      });
    }
    const work = edgeInsertWork(ctx, prepared);
    const durableMatchIdentity = work.params.matchIdentity;
    if (work.claims.length === 0 || durableMatchIdentity !== undefined) {
      const command: EdgeConvergeCreateCommand = {
        kind: "edge.converge-create",
        plan: {
          entity: "edge",
          params: work.params,
          ...(fuseSchemaFenceInFirstWrite ?
            {
              schemaFence: {
                graphId: ctx.graphId,
                expectedVersion: requireDefined(ctx.schemaVersion),
              },
            }
          : {}),
        },
        match:
          durableMatchIdentity === undefined ?
            { kind: "dynamic", ...requireDefined(convergeOn) }
          : { kind: "durable", identity: durableMatchIdentity },
      };
      const result =
        lock.coordination === undefined && command.match.kind === "dynamic" ?
          {
            outcome: "unsupported" as const,
            entity: "edge" as const,
            dimensions: ["convergence"] as const,
          }
        : await withAlreadyExistsTranslation("edge", () => {
            const commands = target.commands;
            const coordination = graphWriteLockCoordinationFor(
              target,
              ctx.graphId,
              lock,
              commands,
            );
            return executeAuthoritativeGraphCommand(
              commands,
              command,
              coordination ?? "none",
            );
          });
      if (result.outcome === "created") {
        // Durable identity and cardinality are separate authorities. The
        // converge command owns the former; retain the latter's claim row
        // in the same transaction after the edge exists. The cardinality
        // probe already ran before the command under this frame's graph
        // fence, so a refusal here means a writer that bypassed the fence —
        // the only case left to the surrounding frame's rollback.
        if (durableMatchIdentity !== undefined && work.claims.length > 0) {
          await claimEdgeCardinalities(
            target,
            ctx.claimsVerdict(),
            work.claims,
          );
        }
        return createdEdgeResult(rowToEdge(result.row));
      }
      if (result.outcome === "found") {
        if (command.match.kind === "dynamic") {
          assertEdgeMatchKey(
            result.row,
            command.match.matchOn,
            command.match.props,
          );
        }
        if (convergeOn === undefined) {
          if (command.match.kind !== "durable") {
            throw new CompilerInvariantError(
              "A direct durable edge create constructed a dynamic convergence command.",
              { kind, id },
            );
          }
          throw new EdgeMatchIdentityConflictError({
            attempted: [
              {
                id,
                identityName: command.match.identity.name,
                kind,
              },
            ],
          });
        }
        return foundEdgeResult(result.row);
      }
      if (result.outcome === "unsupported") {
        if (command.match.kind === "durable") {
          throw new ConfigurationError(
            "Backend declares durable edge match identity support but refuses the convergence command.",
            {
              code: "DURABLE_EDGE_MATCH_IDENTITY_COMMAND_UNSUPPORTED",
              capability: "durableEdgeMatchIdentity",
              graphId: ctx.graphId,
              edgeKind: kind,
            },
            {
              suggestion:
                "Implement edge.converge-create atomically or declare durableEdgeMatchIdentity as unsupported.",
            },
          );
        }
        const matchedRow = await findConvergenceMatch(
          target,
          ctx.graphId,
          kind,
          input,
          requireDefined(convergeOn),
        );
        if (matchedRow !== undefined) {
          return foundEdgeResult(matchedRow);
        }
      }
      if (
        result.outcome === "rejected" &&
        command.match.kind === "durable" &&
        convergeOn === undefined
      ) {
        const identityConflict = durableIdentityIdConflict(
          await target.getEdge(ctx.graphId, id),
          id,
          command.match.identity,
          kind,
        );
        if (identityConflict !== undefined) {
          // The same-id incumbent probe has already established the
          // durable-arbiter refusal. Preserve the established endpoint
          // validation ordering, but do not enter the fallback path: once
          // endpoints pass, the typed conflict is already authoritative.
          await diagnoseFusedSchemaFenceNoRow(ctx, targetBackend);
          await validateAndPrepareEdgeCreate(ctx, input, id, target, {
            endpoints: "read",
            validateCardinality: false,
            // This call exists only to raise the typed endpoint error
            // before the already-decided identity conflict is thrown; no
            // insert follows, so an acyclicity probe would be pure waste
            // and could even mask the identity conflict with a cycle
            // refusal.
            validateRelations: false,
          });
          throw identityConflict;
        }
      }
      // A rejected fused statement returned no row because an endpoint
      // predicate or schema fence did not hold. This is deliberately not a
      // create refusal by itself: the ordinary fused write/diagnostic path
      // below owns the typed errors and permits a concurrently revived
      // endpoint.
    } else if (convergeOn !== undefined) {
      // The current one-statement convergence builder does not own a
      // cardinality claim. Do the portable lookup before its cardinality
      // verdict instead of issuing a command known to return unsupported.
      const matchedRow = await findConvergenceMatch(
        target,
        ctx.graphId,
        kind,
        input,
        convergeOn,
      );
      if (matchedRow !== undefined) {
        return foundEdgeResult(matchedRow);
      }
    }

    if (delaysCardinalityProbe) {
      // Re-establish endpoint liveness on the portable path. When the next
      // row write can fuse that predicate, it remains in the INSERT instead.
      prepared = await validateAndPrepareEdgeCreate(ctx, input, id, target, {
        endpoints: canFuseEndpointCheck ? "inWrite" : "read",
        validateCardinality: true,
        validateRelations: false,
      });
    }
  }

  // A plain, generated-id `many` edge owes no cardinality claim and no
  // sidecar. Its only pre-insert database reads were endpoint existence
  // probes, so first-party backends can make their live-node predicates
  // part of the INSERT ... SELECT itself. Do not infer an endpoint error
  // from an empty RETURNING result: retry the ordinary ordered validation
  // below, which preserves source-before-target typed refusals and handles
  // a concurrent endpoint revival before we report anything.
  if (canFuseEndpointCheck) {
    const fusedWork = edgeInsertWork(ctx, prepared);
    const fusedCommand: EdgeCreateCommand = {
      kind: "edge.create",
      plan: {
        entity: "edge",
        params: fusedWork.params,
        ...(fuseSchemaFenceInFirstWrite ?
          {
            schemaFence: {
              graphId: ctx.graphId,
              expectedVersion: requireDefined(ctx.schemaVersion),
            },
          }
        : {}),
        ...(usesFusedCardinalityInsert && fusedWork.claims.length > 0 ?
          { cardinalityClaims: fusedWork.claims }
        : {}),
      },
    };
    // A port without the fused claim insert claims before its
    // endpoint-guarded INSERT has run, so a claim refusal from it has not
    // seen the endpoints; the order owner checks them first.
    const fusedResult = await refuseCardinalityAfterEndpoints(
      ctx,
      [input],
      target,
      () =>
        withAlreadyExistsTranslation("edge", () =>
          session.createEdgeWithPlan(fusedCommand),
        ),
    );
    if (fusedResult.outcome === "created") {
      if (fuseSchemaFenceInFirstWrite) {
        memoizeLeasedSchemaFence(ctx, frame);
      }
      return createdEdgeResult(rowToEdge(fusedResult.row));
    }

    // A fused refusal has no row, so the ordered fallback owns the full
    // portable cardinality diagnostic regardless of claim mode.
    prepared = await diagnoseFusedCreateNoRow(true);
  }

  // An edge create has no existence probe at all — its id is either
  // caller-supplied or freshly generated — so the engine's refusal is the ONLY
  // report that the id is taken. Translated here, that report is the same
  // already-exists error a node create raises. The translation spans the fused
  // unit — the claim and the row — which is inert for the claim half: a
  // contended claim raises a `CardinalityError`, never a duplicate-key insert
  // report.
  //
  // The claim is DECIDED here (a pure function of the cardinality this
  // preparation resolved) and ISSUED by the session, before the row it gates:
  // the probe above read a population no key fences, so the claim row is what
  // stops a concurrent writer that read the same population from also
  // committing, and a refusal there has written no edge row.
  const work = edgeInsertWork(ctx, prepared);
  const row = await withAlreadyExistsTranslation("edge", async () => {
    if (shouldReturnRow) return session.createEdge(work);
    await session.createEdgeNoReturn(work);
    return;
  });

  return createdEdgeResult(row === undefined ? undefined : rowToEdge(row));
}

/**
 * Executes an edge create operation and returns the created edge.
 */
export async function executeEdgeCreate<G extends GraphDef>(
  ctx: EdgeOperationContext<G>,
  input: CreateEdgeInput,
  entry: OperationEntry,
): Promise<Edge> {
  const result = await executeEdgeCreateInternal(ctx, input, entry, {
    returnRow: true,
  });
  if (result.outcome !== "created") {
    throw new CompilerInvariantError(
      "A direct edge create unexpectedly returned a convergence incumbent.",
      { kind: input.kind, id: input.id },
    );
  }
  if (result.edge === undefined) {
    throw new DatabaseOperationError(
      "Edge create failed: expected created edge row",
      { operation: "insert", entity: "edge" },
    );
  }
  return result.edge;
}

/**
 * Executes an edge create operation without returning the created edge payload.
 */
export async function executeEdgeCreateNoReturn<G extends GraphDef>(
  ctx: EdgeOperationContext<G>,
  input: CreateEdgeInput,
  entry: OperationEntry,
): Promise<void> {
  await executeEdgeCreateInternal(ctx, input, entry, { returnRow: false });
}

/**
 * Batch-primes an edge batch's endpoint validation cache with one
 * `getNodes` round trip per distinct (kind) referenced across every
 * from/to endpoint in the batch, instead of a `getNode` probe per edge.
 * Mirrors `primeBatchValidationCaches`'s node-existence priming.
 */
type BoundBatchNodeRead = (
  kind: string,
  ids: readonly string[],
) => ReturnType<NonNullable<GraphBackend["getNodes"]>>;

function bindBatchNodeRead<G extends GraphDef>(
  ctx: EdgeOperationContext<G>,
  backend: WriteTarget,
): BoundBatchNodeRead | undefined {
  const bound = bindExtraIfReachable(
    backend,
    ctx.batchPointRead.extras.getNodes,
    BATCH_POINT_READ.id,
  );
  if (bound === undefined) return;
  return (kind, ids) => bound.getNodes(ctx.graphId, kind, ids);
}

async function primeEdgeBatchValidationCache<G extends GraphDef>(
  ctx: EdgeOperationContext<G>,
  inputs: readonly CreateEdgeInput[],
  backend: WriteTarget,
  seedEndpointRow: (
    graphId: string,
    kind: string,
    id: string,
    row: Awaited<ReturnType<GraphBackend["getNode"]>>,
  ) => void,
): Promise<void> {
  const idsByKind = collectEdgeEndpointIdsByKind(inputs);

  // Kinds in sorted order, ids sorted by the lock owner: one acquisition order
  // across batches whose endpoint sets overlap.
  for (const kind of [...idsByKind.keys()].toSorted((left, right) =>
    compareCodePoints(left, right),
  )) {
    const orderedIds = [...requireDefined(idsByKind.get(kind))];
    const rowsById = await lockNodeRowsById(
      backend,
      ctx.graphId,
      kind,
      orderedIds,
      "edgeEndpoint",
    );
    for (const id of orderedIds) {
      seedEndpointRow(ctx.graphId, kind, id, rowsById.get(id));
    }
  }
}

/**
 * Shared batch preparation for edge creates: primes the endpoint
 * validation cache with one `getNodes` call per referenced kind, then
 * validates every input against the primed cache in order (so later
 * inputs see earlier ones' pending cardinality/uniqueness registrations).
 * Shared between the non-returning and RETURNING batch paths so both get
 * the same batched-prefetch treatment.
 */
async function prepareEdgeBatchCreates<G extends GraphDef>(
  ctx: EdgeOperationContext<G>,
  inputs: readonly CreateEdgeInput[],
  backend: WriteTarget,
): Promise<{
  preparedCreates: EdgeCreatePrepared[];
  batchInsertWork: EdgeInsertWork[];
}> {
  const {
    backend: validationBackend,
    registerPendingEdgeForCardinality,
    seedEndpointRow,
  } = createEdgeBatchValidationBackend(backend);

  await primeEdgeBatchValidationCache(ctx, inputs, backend, seedEndpointRow);

  const preparedCreates: EdgeCreatePrepared[] = [];
  await refuseCardinalityAfterEndpoints(ctx, inputs, backend, async () => {
    for (const input of inputs) {
      const id = input.id ?? generateId();
      const prepared = await validateAndPrepareEdgeCreate(
        ctx,
        input,
        id,
        validationBackend,
        // A per-row probe here would see only stored state and miss a cycle
        // two rows of this batch close through each other. The batch create
        // callers below probe the whole prepared set once, as an overlay on
        // the stored relation, before their insert.
        { validateRelations: false },
      );
      preparedCreates.push(prepared);
      registerPendingEdgeForCardinality(
        prepared.insertParams,
        prepared.declarations,
      );
    }
  });

  await assertSuppliedEdgeIdsAvailable(ctx, inputs, backend);

  // The batch's insert UNITS: each row's params paired with the claim it owes.
  // The session issues ONE sorted claim statement for the group — after this
  // preparation loop, never inside it, so no claim is taken for a row the loop
  // may still refuse, and every batch takes its claim row locks in
  // `compareClaimTargets` order rather than input order.
  const batchInsertWork = preparedCreates.map((prepared) =>
    edgeInsertWork(ctx, prepared),
  );

  return { preparedCreates, batchInsertWork };
}

/**
 * Prepares the closed input to the native edge batch program without issuing
 * reads. The SQL program owns endpoint, schema-fence, durable-identity and
 * cardinality enforcement at the authoritative write boundary. The only
 * client-side constraint decision is the closed input's own duplicate axes,
 * which need no database state and must refuse before dispatch.
 */
type AtomicEdgeBatchPreparation = Readonly<{
  claims: readonly ClaimEdgeCardinalityParams[];
  preparedCreates: readonly EdgeCreatePrepared[];
}>;

async function prepareAtomicEdgeBatchCreates<G extends GraphDef>(
  ctx: EdgeOperationContext<G>,
  inputs: readonly CreateEdgeInput[],
  backend: WriteTarget,
  options?: Readonly<{ suppliedIdsVerifiedAbsent?: boolean }>,
): Promise<AtomicEdgeBatchPreparation> {
  const preparedCreates: EdgeCreatePrepared[] = [];
  const claims: ClaimEdgeCardinalityParams[] = [];
  const claimedTargets = new Map<string, string>();
  // Rows repeating an axis an earlier row claimed, first one first. Refused
  // only after every row is prepared, and through the order owner: the
  // native program, which reads the endpoints, never runs for this batch, so
  // a dead endpoint anywhere in it must still outrank the repeat.
  const repeatRefusals: ReturnType<typeof claimRefusalFor>[] = [];
  for (const input of inputs) {
    const prepared = await validateAndPrepareEdgeCreate(
      ctx,
      input,
      input.id ?? generateId(),
      backend,
      {
        endpoints: "inWrite",
        validateCardinality: false,
        // Never reached for an acyclic kind: `resolveAtomicEdgeBatchExecutor`
        // declines eligibility whenever any input's kind is acyclic, so this
        // native-program preparation never sees one. Stated explicitly
        // rather than left to the `true` default, which would need a lock
        // this preparation does not have.
        validateRelations: false,
      },
    );
    preparedCreates.push(prepared);
    for (const claim of edgeInsertWork(ctx, prepared).claims) {
      const targetKey = targetIdentity(edgeCardinalityClaimTarget(claim));
      const incumbentEdgeId = claimedTargets.get(targetKey);
      if (incumbentEdgeId !== undefined) {
        repeatRefusals.push(claimRefusalFor(claim, incumbentEdgeId));
        continue;
      }
      claimedTargets.set(targetKey, claim.edgeId);
      claims.push(claim);
    }
  }
  const [repeatRefusal] = repeatRefusals;
  if (repeatRefusal !== undefined) {
    await refuseCardinalityAfterEndpoints(ctx, inputs, backend, () =>
      Promise.reject(repeatRefusal),
    );
  }
  if (options?.suppliedIdsVerifiedAbsent !== true) {
    await assertSuppliedEdgeIdsAvailable(ctx, inputs, backend);
  }
  return { claims: sortedByClaimTarget(claims), preparedCreates };
}

/**
 * Diagnoses an atomic-program refusal in public input order. The native SQL
 * deliberately turns a missing endpoint into a statement error so every
 * chunk rolls back; these reads recover the precise source-before-target
 * refusal only on that exceptional path.
 */
type EdgeEndpointInput = Readonly<{
  kind: string;
  fromKind: string;
  fromId: string;
  toKind: string;
  toId: string;
}>;

/** Bounds concurrent scalar custom-backend reads on an exceptional path. */
const ATOMIC_EDGE_SCALAR_DIAGNOSTIC_WINDOW_SIZE = 32;

function edgeEndpointRowKey(kind: string, id: string): string {
  return nodeRefKey({ kind, id });
}

function collectEdgeEndpointIdsByKind(
  inputs: readonly Pick<
    EdgeEndpointInput,
    "fromKind" | "fromId" | "toKind" | "toId"
  >[],
): ReadonlyMap<string, ReadonlySet<string>> {
  const idsByKind = new Map<string, Set<string>>();
  for (const input of inputs) {
    for (const [kind, id] of [
      [input.fromKind, input.fromId],
      [input.toKind, input.toId],
    ] as const) {
      const ids = idsByKind.get(kind) ?? new Set<string>();
      ids.add(id);
      idsByKind.set(kind, ids);
    }
  }
  return idsByKind;
}

/**
 * Reads every endpoint a bundled batch named in one set-oriented request per
 * kind. A custom backend without the batch-point-read extra gets
 * bounded-concurrency scalar windows that still cover the complete input:
 * refusal diagnosis must never trade semantic coverage for fan-out control.
 */
async function readAtomicEdgeBatchEndpointRows<G extends GraphDef>(
  ctx: EdgeOperationContext<G>,
  inputs: readonly EdgeEndpointInput[],
  backend: WriteTarget,
  readNodes: BoundBatchNodeRead | undefined,
): Promise<
  Readonly<{
    rowsByEndpoint: ReadonlyMap<
      string,
      Awaited<ReturnType<GraphBackend["getNode"]>>
    >;
  }>
> {
  const idsByKind = collectEdgeEndpointIdsByKind(inputs);

  const rowsByEndpoint = new Map<
    string,
    Awaited<ReturnType<GraphBackend["getNode"]>>
  >();
  await settleAll(
    [...idsByKind].map(([kind, ids]) => async () => {
      const orderedIds = [...ids];
      if (readNodes !== undefined) {
        const rows = await readNodes(kind, orderedIds);
        const rowsById = new Map(rows.map((row) => [row.id, row]));
        for (const id of orderedIds) {
          rowsByEndpoint.set(edgeEndpointRowKey(kind, id), rowsById.get(id));
        }
        return;
      }
      const rows = await settleAll(
        orderedIds.map((id) => () => backend.getNode(ctx.graphId, kind, id)),
      );
      for (const [index, id] of orderedIds.entries()) {
        rowsByEndpoint.set(edgeEndpointRowKey(kind, id), rows[index]);
      }
    }),
  );
  return { rowsByEndpoint };
}

function assertEndpointRowsLive(
  inputs: readonly EdgeEndpointInput[],
  rowsByEndpoint: ReadonlyMap<
    string,
    Awaited<ReturnType<GraphBackend["getNode"]>>
  >,
): void {
  for (const input of inputs) {
    assertEndpointRowLive(
      input.kind,
      "from",
      input.fromKind,
      input.fromId,
      rowsByEndpoint.get(edgeEndpointRowKey(input.fromKind, input.fromId)),
    );
    assertEndpointRowLive(
      input.kind,
      "to",
      input.toKind,
      input.toId,
      rowsByEndpoint.get(edgeEndpointRowKey(input.toKind, input.toId)),
    );
  }
}

/**
 * Throws the typed endpoint refusal for the first input, in input order and
 * source before target, whose endpoint is not live. Reads WITHOUT a row lock:
 * every caller uses the answer only to choose an error after its write was
 * refused, so it must not take a lock the write did not take (see
 * {@link refuseCardinalityAfterEndpoints}).
 */
async function diagnoseEdgeEndpointsLive<G extends GraphDef>(
  ctx: EdgeOperationContext<G>,
  inputs: readonly EdgeEndpointInput[],
  backend: WriteTarget,
): Promise<void> {
  const readNodes = bindBatchNodeRead(ctx, backend);
  const windows =
    readNodes === undefined ?
      chunk(inputs, ATOMIC_EDGE_SCALAR_DIAGNOSTIC_WINDOW_SIZE)
    : [inputs];
  for (const window of windows) {
    const { rowsByEndpoint } = await readAtomicEdgeBatchEndpointRows(
      ctx,
      window,
      backend,
      readNodes,
    );
    assertEndpointRowsLive(window, rowsByEndpoint);
  }
}

/** Owns the typed terminal when a rolled-back endpoint refusal went stale. */
async function diagnoseAtomicEdgeBatchEndpointRefusal<G extends GraphDef>(
  ctx: EdgeOperationContext<G>,
  inputs: readonly EdgeEndpointInput[],
  backend: WriteTarget,
  cause: unknown,
): Promise<never> {
  await diagnoseEdgeEndpointsLive(ctx, inputs, backend);
  throw new DatabaseOperationError(
    "Atomic edge batch refused endpoint liveness, but no current missing " +
      "endpoint could be diagnosed. Endpoint state may have changed after " +
      "the atomic program rolled back.",
    { operation: "insert", entity: "edge" },
    { cause },
  );
}

async function assertAtomicEdgeBatchCardinality<G extends GraphDef>(
  ctx: EdgeOperationContext<G>,
  preparedCreates: readonly EdgeCreatePrepared[],
  backend: WriteTarget,
): Promise<void> {
  const constraintContext: ConstraintContext = {
    graphId: ctx.graphId,
    registry: ctx.registry,
    backend,
  };
  for (const window of chunk(
    preparedCreates,
    ATOMIC_EDGE_SCALAR_DIAGNOSTIC_WINDOW_SIZE,
  )) {
    const errors = await settleAll(
      window.map((prepared) => async () => {
        try {
          await checkEdgeCardinalityConstraints(
            constraintContext,
            edgeInsertWork(ctx, prepared).claims,
          );
          return;
        } catch (error) {
          return error;
        }
      }),
    );
    for (const error of errors) {
      if (error !== undefined) throw error;
    }
  }
}

async function runAtomicEdgeBatchProgram<G extends GraphDef>(
  ctx: EdgeOperationContext<G>,
  inputs: readonly CreateEdgeInput[],
  preparation: AtomicEdgeBatchPreparation,
  entry: OperationEntry,
  atomicExecutor: AtomicEdgeBatchExecutor,
  resultMode: "count",
): Promise<number>;
async function runAtomicEdgeBatchProgram<G extends GraphDef>(
  ctx: EdgeOperationContext<G>,
  inputs: readonly CreateEdgeInput[],
  preparation: AtomicEdgeBatchPreparation,
  entry: OperationEntry,
  atomicExecutor: AtomicEdgeBatchExecutor,
  resultMode: "rows",
): Promise<readonly BackendEdgeRow[]>;
/** Owns native refusal diagnosis and result completeness for both batch APIs. */
async function runAtomicEdgeBatchProgram<G extends GraphDef>(
  ctx: EdgeOperationContext<G>,
  inputs: readonly CreateEdgeInput[],
  preparation: AtomicEdgeBatchPreparation,
  entry: OperationEntry,
  atomicExecutor: AtomicEdgeBatchExecutor,
  resultMode: "count" | "rows",
): Promise<number | readonly BackendEdgeRow[]> {
  const backend = operationEntryBackend(entry);
  const params = preparation.preparedCreates.map(
    (prepared) => prepared.insertParams,
  );
  const schemaFence = {
    graphId: ctx.graphId,
    expectedVersion: requireDefined(ctx.schemaVersion),
  };
  const result = await withAlreadyExistsTranslation("edge", async () => {
    try {
      if (resultMode === "count") {
        return await atomicExecutor({
          claims: preparation.claims,
          params,
          resultMode,
          schemaFence,
        });
      }
      return await atomicExecutor({
        claims: preparation.claims,
        params,
        resultMode,
        schemaFence,
      });
    } catch (error) {
      if (error instanceof AtomicEdgeBatchEndpointRefusalError) {
        await diagnoseAtomicEdgeBatchEndpointRefusal(
          ctx,
          inputs,
          backend,
          error.cause,
        );
      }
      if (error instanceof AtomicEdgeBatchCardinalityRefusalError) {
        await refuseCardinalityAfterEndpoints(ctx, inputs, backend, () =>
          assertAtomicEdgeBatchCardinality(
            ctx,
            preparation.preparedCreates,
            backend,
          ),
        );
        throw new DatabaseOperationError(
          "Atomic edge batch refused a cardinality claim, but no current " +
            "competing edge could be diagnosed.",
          {
            operation: "insert",
            entity: "edge",
          },
          { cause: error.cause },
        );
      }
      throw reportAtomicProgramFailure(
        backend,
        resultMode === "count" ? "edge.bulkInsert" : "edge.bulkCreate",
        error,
      );
    }
  });
  const insertedCount = typeof result === "number" ? result : result.length;
  if (insertedCount === 0) {
    await diagnoseFusedSchemaFenceNoRow(ctx, backend);
    await diagnoseEdgeEndpointsLive(ctx, inputs, backend);
  }
  if (insertedCount !== inputs.length) {
    throw new DatabaseOperationError(
      `Atomic edge batch insert returned ${insertedCount} rows, expected ${inputs.length}`,
      {
        operation: "insert",
        entity: "edge",
        attempted: params.map((item) => ({ kind: item.kind, id: item.id })),
      },
    );
  }
  memoizeLeasedSchemaFence(ctx, entry);
  return result;
}

/** Identity-conflicted rows are omitted by the authoritative batch RETURNING. */
function assertDurableBatchRows(
  work: readonly EdgeInsertWork[],
  rows: readonly BackendEdgeRow[],
): void {
  const outcomes = classifyDurableEdgeBatchOutcomes(
    work.map((item) => item.params),
    rows,
  );
  const attempted = work.flatMap((item, index) => {
    if (requireDefined(outcomes[index]) === "conflict") {
      return [
        {
          id: item.params.id,
          identityName: requireDefined(item.params.matchIdentity).name,
          kind: item.params.kind,
        },
      ];
    }
    return [];
  });
  if (attempted.length > 0) {
    throw new EdgeMatchIdentityConflictError({ attempted });
  }
}

/**
 * Validates every caller-supplied ID in an edge batch before executor
 * selection or any database read, so both the native/fused and portable paths
 * throw the same `ValidationError` regardless of earlier endpoint failures.
 */
function assertBatchSuppliedEdgeIds(inputs: readonly CreateEdgeInput[]): void {
  const seen = new Set<string>();
  for (const input of inputs) {
    if (input.id !== undefined) {
      assertNonEmptyId(input.id, "id", {
        entityType: "edge",
        kind: input.kind,
      });
      if (seen.has(input.id)) {
        throw createAlreadyExistsError("edge", input.kind, input.id);
      }
      seen.add(input.id);
    }
  }
}

/**
 * Probes caller-supplied edge IDs before any claim or edge write so an
 * already-taken ID refuses without modifying tables or aborting a transaction.
 * Generated-id inputs skip this check completely.
 */
async function assertSuppliedEdgeIdsAvailable<G extends GraphDef>(
  ctx: EdgeOperationContext<G>,
  inputs: readonly CreateEdgeInput[],
  backend: WriteTarget,
): Promise<void> {
  const supplied: { id: string; kind: string }[] = [];
  for (const input of inputs) {
    if (
      input.id !== undefined &&
      getEdgeRegistration(ctx.graph, input.kind).matchIdentity === undefined
    ) {
      supplied.push({ id: input.id, kind: input.kind });
    }
  }
  if (supplied.length === 0) return;
  if (supplied.length === 1) {
    const [only] = supplied;
    if (
      only !== undefined &&
      (await backend.getEdge(ctx.graphId, only.id)) !== undefined
    ) {
      await diagnoseEdgeEndpointsLive(ctx, inputs, backend);
      throw createAlreadyExistsError("edge", only.kind, only.id);
    }
    return;
  }
  const existing = await getEdgeRowsByIds(
    backend,
    ctx.batchPointRead,
    ctx.graphId,
    supplied.map((input) => input.id),
  );
  for (const input of supplied) {
    if (existing.has(input.id)) {
      await diagnoseEdgeEndpointsLive(ctx, inputs, backend);
      throw createAlreadyExistsError("edge", input.kind, input.id);
    }
  }
}

/**
 * Executes batched edge creates without returning inserted edge payloads.
 *
 * Note: `withOperationHooks` is intentionally skipped for batch throughput.
 * Per-item hooks would negate the performance benefit of batching.
 */
export async function executeEdgeCreateNoReturnBatch<G extends GraphDef>(
  ctx: EdgeOperationContext<G>,
  inputs: readonly CreateEdgeInput[],
  entry: OperationEntry,
): Promise<void> {
  const backend = operationEntryBackend(entry);
  if (inputs.length === 0) {
    return;
  }
  assertBatchSuppliedEdgeIds(inputs);

  const atomicExecutor = resolveAtomicEdgeBatchExecutor({
    backend,
    graph: ctx.graph,
    registry: ctx.registry,
    inputs,
    schemaVersion: ctx.schemaVersion,
    historyEnabled: ctx.historyEnabled,
    revisionTrackingEnabled: ctx.revisionTrackingEnabled,
  });
  if (atomicExecutor !== undefined) {
    const preparation = await prepareAtomicEdgeBatchCreates(
      ctx,
      inputs,
      backend,
    );
    await runAtomicEdgeBatchProgram(
      ctx,
      inputs,
      preparation,
      entry,
      atomicExecutor,
      "count",
    );
    return;
  }

  await runWritePlan(
    ctx,
    edgeBatchWritePlan(
      edgeCreateFenceReasons(
        ctx,
        inputs.map((input) => input.kind),
      ),
    ),
    entry,
    async ({ session, target, lock, frame }) => {
      const { batchInsertWork } = await prepareEdgeBatchCreates(
        ctx,
        inputs,
        target,
      );
      const durableWork = batchInsertWork.filter(
        (item) => item.params.matchIdentity !== undefined,
      );
      if (durableWork.length > 0) {
        if (
          durableWork.length !== batchInsertWork.length ||
          target.insertEdgesDurableBatchReturning === undefined
        ) {
          // The row-by-row legs below would probe each row against stored
          // state only, so the batch is decided whole first: a refusal must
          // precede the first row written, not follow it. Each leg consumes
          // the batch's composition window verdict rather than judging its
          // row against the rows written before it.
          const decidedCompositionWindows = await assertBatchEdgeRelations(
            ctx,
            target,
            lock,
            batchInsertWork,
          );
          for (const input of batchFallbackInputs(inputs, batchInsertWork)) {
            await executeEdgeCreateInternal(
              ctx,
              input,
              nestedManagedWriteTarget(frame),
              {
                returnRow: false,
                skipHooks: true,
                decidedCompositionWindows,
              },
            );
          }
          return;
        }
        await assertBatchEdgeRelations(ctx, target, lock, batchInsertWork);
        const rows = await withAlreadyExistsTranslation("edge", () =>
          requireDefined(session.createEdgesDurable)(batchInsertWork),
        );
        assertDurableBatchRows(batchInsertWork, rows);
        return;
      }
      await assertBatchEdgeRelations(ctx, target, lock, batchInsertWork);
      await withAlreadyExistsTranslation("edge", () =>
        session.createEdgesNoReturn(batchInsertWork),
      );
    },
  );
}

/**
 * The inputs a batch's row-by-row fallback creates: each caller input under
 * the id its batch preparation assigned, so the row written is the row the
 * batch decided — its composition window verdict names rows by id.
 */
function batchFallbackInputs(
  inputs: readonly CreateEdgeInput[],
  batchInsertWork: readonly EdgeInsertWork[],
): readonly CreateEdgeInput[] {
  return inputs.map((input, index) => ({
    ...input,
    id: requireDefined(
      batchInsertWork[index],
      "a batch input has no prepared insert",
    ).params.id,
  }));
}

/**
 * Executes batched edge creates and returns the inserted edge payloads.
 *
 * Uses batch validation caching and a single multi-row INSERT with RETURNING
 * when the backend supports it. Falls back to sequential inserts otherwise.
 *
 * Note: `withOperationHooks` is intentionally skipped for batch throughput.
 * Per-item hooks would negate the performance benefit of batching.
 */
export async function executeEdgeCreateBatch<G extends GraphDef>(
  ctx: EdgeOperationContext<G>,
  inputs: readonly CreateEdgeInput[],
  entry: OperationEntry,
  options?: EdgeCreateBatchOptions,
): Promise<readonly Edge[]> {
  const { edges } = await executeDecidedEdgeCreateBatch(
    ctx,
    inputs,
    entry,
    options,
  );
  return edges;
}

/** A batch create's edges, and the composition window verdict it reached. */
type DecidedEdgeCreateBatch = Readonly<{
  edges: readonly Edge[];
  /**
   * The decision over the batch's inserts and its paired updates' after
   * states — what the caller's later update legs consume
   * (`CompositionWindowVerdict`). Absent when the native program wrote the
   * batch, which admits no composition edge kind.
   */
  compositionWindows: CompositionWindowVerdict | undefined;
}>;

/**
 * {@link executeEdgeCreateBatch}, also returning the composition window
 * verdict the batch reached, for a caller that writes the batch's paired
 * updates afterwards one leg at a time.
 */
async function executeDecidedEdgeCreateBatch<G extends GraphDef>(
  ctx: EdgeOperationContext<G>,
  inputs: readonly CreateEdgeInput[],
  entry: OperationEntry,
  options?: EdgeCreateBatchOptions,
): Promise<DecidedEdgeCreateBatch> {
  const backend = operationEntryBackend(entry);
  if (inputs.length === 0) {
    return { edges: [], compositionWindows: undefined };
  }
  assertBatchSuppliedEdgeIds(inputs);

  const pairedUpdates = options?.pairedUpdates ?? [];
  // The native program issues its inserts in the statement that decides
  // them, leaving no point at which the paired updates could be decided
  // first, so a batch that has any takes the portable frame.
  const atomicExecutor =
    pairedUpdates.length > 0 ?
      undefined
    : resolveAtomicEdgeBatchExecutor({
        backend,
        graph: ctx.graph,
        registry: ctx.registry,
        inputs,
        schemaVersion: ctx.schemaVersion,
        historyEnabled: ctx.historyEnabled,
        revisionTrackingEnabled: ctx.revisionTrackingEnabled,
      });
  if (atomicExecutor !== undefined) {
    const preparation = await prepareAtomicEdgeBatchCreates(
      ctx,
      inputs,
      backend,
    );
    const rows = await runAtomicEdgeBatchProgram(
      ctx,
      inputs,
      preparation,
      entry,
      atomicExecutor,
      "rows",
    );
    return {
      edges: rows.map((row) => rowToEdge(row)),
      compositionWindows: undefined,
    };
  }

  return runWritePlan(
    ctx,
    // The paired updates are decided under this frame's fence, so it fences
    // for their kinds as a create of each would.
    edgeBatchWritePlan(
      edgeCreateFenceReasons(ctx, [
        ...inputs.map((input) => input.kind),
        ...pairedUpdates.map((entry) => entry.input.identity.kind),
      ]),
    ),
    entry,
    async ({ session, target, lock, frame }) => {
      const { batchInsertWork } = await prepareEdgeBatchCreates(
        ctx,
        inputs,
        target,
      );
      const paired = {
        updates: pairedUpdates,
        transitions:
          pairedUpdates.length === 0 ?
            []
          : edgeUpdateTransitions(
              await prepareEdgeUpdateSet(ctx, pairedUpdates, target, lock, {
                storedRows: storedRowsOfUpdateEntries(pairedUpdates),
                pendingCreates: batchInsertWork.map((work) => work.params),
              }),
            ),
      };

      const durableWork = batchInsertWork.filter(
        (item) => item.params.matchIdentity !== undefined,
      );
      if (durableWork.length > 0) {
        if (
          durableWork.length !== batchInsertWork.length ||
          target.insertEdgesDurableBatchReturning === undefined
        ) {
          // See the non-returning fallback: decide the whole batch (and the
          // updates paired with it) before its first row is written, and let
          // each leg consume that decision. The paired updates land after
          // every leg, so a leg judging its own window would read rows they
          // have not shrunk yet.
          const decidedCompositionWindows = await assertBatchEdgeRelations(
            ctx,
            target,
            lock,
            batchInsertWork,
            paired,
          );
          const fallbackRows: Edge[] = [];
          for (const input of batchFallbackInputs(inputs, batchInsertWork)) {
            const result = await executeEdgeCreateInternal(
              ctx,
              input,
              nestedManagedWriteTarget(frame),
              { returnRow: true, skipHooks: true, decidedCompositionWindows },
            );
            if (result.outcome !== "created") {
              throw new CompilerInvariantError(
                "A bulk direct edge create unexpectedly returned a convergence incumbent.",
                { kind: input.kind, id: input.id },
              );
            }
            if (result.edge === undefined) {
              throw new DatabaseOperationError(
                "Edge create failed: expected created edge row",
                { operation: "insert", entity: "edge" },
              );
            }
            fallbackRows.push(result.edge);
          }
          return {
            edges: fallbackRows,
            compositionWindows: decidedCompositionWindows,
          };
        }
        const compositionWindows = await assertBatchEdgeRelations(
          ctx,
          target,
          lock,
          batchInsertWork,
          paired,
        );
        const rows = await withAlreadyExistsTranslation("edge", () =>
          requireDefined(session.createEdgesDurable)(batchInsertWork),
        );
        assertDurableBatchRows(batchInsertWork, rows);
        return { edges: rows.map((row) => rowToEdge(row)), compositionWindows };
      }

      const compositionWindows = await assertBatchEdgeRelations(
        ctx,
        target,
        lock,
        batchInsertWork,
        paired,
      );
      const rows = await withAlreadyExistsTranslation("edge", () =>
        session.createEdges(batchInsertWork),
      );

      return { edges: rows.map((row) => rowToEdge(row)), compositionWindows };
    },
  );
}

/**
 * One insert's row params as the acyclicity probe's proposed edge — the one
 * spelling shared by every batch probe, whether its rows arrive as a
 * batch's insert units ({@link proposedRelationEdgesFromInsertWork}) or as
 * prepared creates ({@link assertPreparedEdgeCreateRelations}).
 */
function proposedRelationEdgeFromInsertParams(
  params: InsertEdgeParams,
): ProposedRelationEdge {
  return {
    edgeId: params.id,
    edgeKind: params.kind,
    fromKind: params.fromKind,
    fromId: params.fromId,
    toKind: params.toKind,
    toId: params.toId,
    validTo: params.validTo,
  };
}

/** The proposed edges a batch create's acyclicity probe answers for. */
function proposedRelationEdgesFromInsertWork(
  batchInsertWork: readonly EdgeInsertWork[],
): readonly ProposedRelationEdge[] {
  return batchInsertWork.map((work) =>
    proposedRelationEdgeFromInsertParams(work.params),
  );
}

/**
 * The relation decisions for a set of prepared edge creates — ONE acyclicity
 * probe and ONE composition window decision — run BEFORE any of them is
 * inserted, for a caller outside this module that issues its own inserts: the
 * node batch create's composition preparation
 * (`prepareBatchCompositionCreateEdges`, `node-operations.ts`) and a
 * reparent's moves (`prepareCompositionAttachmentMoves`), which prepare each
 * composition edge with `validateRelations: false` and reach this once for
 * the whole set, ahead of the frame's first statement.
 *
 * Probes the prepared set as an overlay on the stored relation
 * (`assertUnwrittenEdgeRelationsAcyclic`), so a cycle closed entirely by the
 * set's own rows is refused before anything is written. The probe drops
 * rows whose kind is in no acyclic relation and issues no statement for an
 * empty remainder, so a batch of composition edges is probed in exactly one
 * walk per relation, and a graph that declares no acyclic relation pays
 * nothing.
 *
 * `retiring` names the stored rows the same frame retires first (a move's
 * incumbents): `edgeIds` leaves the acyclic relation, and `transitions`
 * states each one's after-state for the window decision, which judges the
 * inserts and the retires as the state the frame leaves.
 */
export async function assertPreparedEdgeCreateRelations<G extends GraphDef>(
  ctx: EdgeOperationContext<G>,
  target: WriteTarget,
  lock: GraphWriteLock,
  operation: string,
  prepared: readonly EdgeCreatePrepared[],
  retiring?: Readonly<{
    acyclicRelationExits: readonly string[];
    transitions: readonly CompositionWindowTransition[];
  }>,
): Promise<void> {
  await assertUnwrittenEdgeRelationsAcyclic(
    acyclicityProbeContext(ctx, target, lock, operation),
    prepared.map((create) =>
      proposedRelationEdgeFromInsertParams(create.insertParams),
    ),
    retiring?.acyclicRelationExits ?? [],
  );
  await assertFrameCompositionWindows(ctx, target, lock, {
    inserts: prepared.map((create) => create.insertParams),
    revisions: retiring?.transitions ?? [],
  });
}

/**
 * The edges a set of upsert updates re-admits to an acyclic relation, in the
 * state each update leaves them: a resurrection of a tombstoned row, and a
 * reopened window of a kind whose relation counts only open rows
 * ({@link edgeUpdateReentersAcyclicRelation}). A plain update never changes
 * the relation's membership, so it proposes nothing.
 *
 * Judged from the row each entry carries. A resurrection always carries it
 * (it is the first occurrence of its id in the batch); a reopen that repeats
 * an id carries none, and its own write's probe (`prepareEdgeUpdate`), which
 * sees every earlier row of the batch, remains the check for it.
 */
function proposedRelationEdgesFromReentries<G extends GraphDef>(
  ctx: EdgeOperationContext<G>,
  entries: readonly EdgeUpsertUpdateBatchEntry[],
): readonly ProposedRelationEdge[] {
  return entries.flatMap((entry) => {
    const existing =
      entry.clearDeleted ?
        requireDefined(
          entry.existing,
          "a resurrecting edge update reached the acyclicity probe without its stored row",
        )
      : entry.existing;
    // A plain update of a tombstone is refused by its own write; it
    // re-admits nothing to probe.
    if (
      existing === undefined ||
      (!entry.clearDeleted && existing.deleted_at !== undefined)
    ) {
      return [];
    }
    const { effectiveValidTo } = resolveEdgeUpdateWindow(
      entry.input,
      existing.valid_to,
      entry.clearDeleted,
    );
    if (!edgeUpdateReentersAcyclicRelation(ctx, existing, effectiveValidTo)) {
      return [];
    }
    return [
      {
        edgeId: existing.id,
        edgeKind: existing.kind,
        fromKind: existing.from_kind,
        fromId: existing.from_id,
        toKind: existing.to_kind,
        toId: existing.to_id,
        validTo: effectiveValidTo,
      },
    ];
  });
}

/**
 * The batch relation decisions: one combined recursive acyclicity walk over
 * the stored relation overlaid with every row this batch is about to insert,
 * and with the resurrections of `pairedUpdates` the caller writes right after
 * it; and one composition window decision over the same inserts and the
 * after-state `pairedTransitions` of those updates (`prepareEdgeUpdateSet`'s
 * projections), so the batch is judged as the state the frame leaves.
 *
 * Run BEFORE the insert, so a refusal precedes the batch's first write: a
 * caller that catches the refusal inside an enclosing transaction and commits
 * has written none of the refused rows. The overlay is what makes an in-batch
 * cycle (`a→b` and `b→a` in one `bulkCreate`), or two overlapping history
 * rows of one part in one `bulkInsert`, visible without the rows being
 * stored.
 */
async function assertBatchEdgeRelations<G extends GraphDef>(
  ctx: EdgeOperationContext<G>,
  target: WriteTarget,
  lock: GraphWriteLock,
  batchInsertWork: readonly EdgeInsertWork[],
  paired?: Readonly<{
    updates: readonly EdgeUpsertUpdateBatchEntry[];
    transitions: readonly CompositionWindowTransition[];
  }>,
): Promise<CompositionWindowVerdict> {
  await assertUnwrittenEdgeRelationsAcyclic(
    acyclicityProbeContext(ctx, target, lock, "edges.bulkCreate"),
    [
      ...proposedRelationEdgesFromInsertWork(batchInsertWork),
      ...proposedRelationEdgesFromReentries(ctx, paired?.updates ?? []),
    ],
  );
  return assertFrameCompositionWindows(ctx, target, lock, {
    inserts: batchInsertWork.map((work) => work.params),
    revisions: paired?.transitions ?? [],
  });
}

/**
 * The acyclicity probe for a set of re-admitting updates (resurrections and
 * reopened windows) a caller writes one row at a time: the whole set as one
 * overlay, run before the first of them is written. Each row's own probe
 * (`performEdgeUpdate`) sees only stored state, so on its own a refusal at
 * the Nth re-admission would follow N-1 stored ones, and two re-admissions
 * closing a cycle through each other would pass both probes.
 */
async function assertResurrectionsAcyclic<G extends GraphDef>(
  ctx: EdgeOperationContext<G>,
  target: WriteTarget,
  lock: GraphWriteLock,
  entries: readonly EdgeUpsertUpdateBatchEntry[],
): Promise<void> {
  await assertUnwrittenEdgeRelationsAcyclic(
    acyclicityProbeContext(ctx, target, lock, "edges.resurrect"),
    proposedRelationEdgesFromReentries(ctx, entries),
  );
}

/**
 * The exact props an edge update would persist: the caller's partial input
 * merged over the current props and run through the edge kind's Zod schema.
 * Operates on PARSED props so the write path and the coalesce dirty-check
 * (which may compare against a batch-local running value, never a row) share
 * one validation. Endpoints are the edge's identity and are not part of an
 * upsert-by-id update, so only props are involved.
 */
function computeEdgeUpdate<G extends GraphDef>(
  ctx: EdgeOperationContext<G>,
  kind: string,
  id: string,
  existingProps: Record<string, unknown>,
  inputProps: Partial<Record<string, unknown>>,
): Record<string, unknown> {
  const registration = getEdgeRegistration(ctx.graph, kind);
  const schema = registration.type.schema;
  const validatedProps = resolveUpdateImage({
    schema,
    stored: existingProps,
    patch: inputProps,
    context: { entityType: "edge", kind, id },
  });
  const identityRefusal = edgeMatchIdentityUpdateRefusal({
    identity: registration.matchIdentity,
    kind,
    id,
    beforeProps: existingProps,
    afterProps: validatedProps,
  });
  if (identityRefusal !== undefined) throw identityRefusal;
  return validatedProps;
}

/**
 * Row-based wrapper over {@link computeEdgeUpdate} for the write path.
 */
function resolveEdgeUpdateProps<G extends GraphDef>(
  ctx: EdgeOperationContext<G>,
  existing: Pick<EdgeRow, "kind" | "id" | "props">,
  inputProps: Partial<Record<string, unknown>>,
): Readonly<{
  existingProps: Record<string, unknown>;
  validatedProps: Record<string, unknown>;
}> {
  const existingProps = rowPropsToObject(existing.props);
  const validatedProps = computeEdgeUpdate(
    ctx,
    existing.kind,
    existing.id,
    existingProps,
    inputProps,
  );
  return { existingProps, validatedProps };
}

/**
 * The edge coalesce dirty-check: returns the props an upsert would persist and
 * whether they equal `existingProps`. `existingProps` is the PARSED current
 * props — the edge's, or the batch-local running value for a repeated id.
 */
export function edgeUpsertDirtyCheck<G extends GraphDef>(
  ctx: EdgeOperationContext<G>,
  kind: string,
  id: string,
  existingProps: Record<string, unknown>,
  inputProps: Record<string, unknown>,
): UpsertDirtyCheck {
  const validatedProps = computeEdgeUpdate(
    ctx,
    kind,
    id,
    existingProps,
    inputProps,
  );
  return {
    validatedProps,
    unchanged: canonicalEqual(validatedProps, existingProps),
  };
}

/**
 * The window one edge update states, and the end it leaves on its row: the
 * lower bound the write applies (only a resurrection, or an in-place update
 * that refuses rather than preserves a differing bound, applies one), the
 * stated `validTo`, and the row's `validTo` after the write. A resurrection
 * that names a lower bound rewrites both bounds, so its end is exactly the
 * stated one; every other update keeps the stored end unless it states or
 * clears one.
 *
 * The one owner of that arithmetic: the update's own preparation and the
 * batch acyclicity overlay ({@link proposedRelationEdgesFromReentries}) read
 * the same resulting end, so the overlay probes the row the update writes.
 */
function resolveEdgeUpdateWindow(
  input: UpsertUpdateEdgeInput,
  existingValidTo: string | undefined,
  clearDeleted: boolean,
): Readonly<{
  appliedValidFrom: string | null | undefined;
  validTo: string | undefined;
  effectiveValidTo: string | undefined;
}> {
  const statedValidFrom = validateStatedValidityLowerBound(
    input.validFrom,
    "validFrom",
  );
  const preservesLiveLowerBound =
    !clearDeleted && preservesImmutableLowerBound(input.onImmutableLowerBound);
  const appliedValidFrom =
    preservesLiveLowerBound ? undefined : statedValidFrom;
  const validTo = validateOptionalCanonicalIsoDate(input.validTo, "validTo");
  const effectiveValidTo =
    clearDeleted && appliedValidFrom !== undefined ?
      validTo
    : validityEndAfterMutation(
        input.clearValidTo === true ? { clearValidTo: true }
        : validTo === undefined ? {}
        : { validTo },
        existingValidTo,
      );
  return { appliedValidFrom, validTo, effectiveValidTo };
}

/**
 * Shared edge-update body: re-reads the edge inside the transaction, merges
 * and validates props, and writes. A plain update requires a live edge; a
 * resurrecting upsert (`clearDeleted`) may target a tombstoned one.
 */
type EdgeUpdateOptions = Readonly<{
  clearDeleted?: boolean;
  matchOn?: readonly string[];
  matchProps?: Record<string, unknown>;
  /** See {@link assertCompositionExistencePreserved}'s `reattachedPart`. */
  reattachedPart?: CompositionNodeRef;
  /** A `reparent`'s window end; see {@link assertCompositionEdgeWindowCurrent}. */
  moveInstant?: ResolvedCompositionMoveInstant;
  /**
   * The verdict of an enclosing frame that already judged this update's
   * window together with every other write it makes (an update set, or a
   * batch that writes its legs one at a time). Judging the row alone against
   * stored rows its siblings have not written yet would decide a state the
   * frame never leaves; see `CompositionWindowVerdict`.
   */
  decidedCompositionWindows?: CompositionWindowVerdict | undefined;
}>;

/**
 * One edge update with every verdict reached and no statement issued.
 *
 * `rowAfter` is the row as the write leaves it — the merged props, the
 * effective window and liveness the verdicts above were reached for — which a
 * frame preparing several writes judges the next one against
 * ({@link prepareEdgeUpdateSet}).
 */
type EdgeUpdatePrepared = Readonly<{
  work: EdgeUpdateWork;
  fences: EdgeUpdateFences;
  /** The row the update was judged against: stored, or an earlier write's projection. */
  rowBefore: BackendEdgeRow;
  rowAfter: BackendEdgeRow;
}>;

/**
 * # Edge planning reads
 *
 * The one owner of an edge update's planning read: the row its merged
 * props, its window verdict and its re-entry claims are all derived from.
 *
 * Under PostgreSQL READ COMMITTED another session can commit a write to the
 * row between that read and the UPDATE. An UPDATE that states only the edge's
 * identity then replaces that session's props with a merge over props the row
 * no longer holds. So a planning read is either
 *
 * - **held**: no other session can write the row until this write's
 *   transaction ends. The bundled PostgreSQL backends hold it with
 *   {@link GraphBackend.lockEdges}; an engine whose declared write fence admits
 *   one writer at a time (SQLite) holds the writer slot before the read. A
 *   contended update waits its turn here.
 * - or **not held**, and the UPDATE states the props it read
 *   ({@link edgePropsFence}): if the row holds others by then it matches
 *   nothing, and the caller reads the row again.
 *
 * ## Lock order
 *
 * A node delete locks its node row and then writes the node's edges. An edge
 * write that will lock an endpoint must therefore not already hold the edge
 * row, so it reads without holding first ({@link EdgePlanningReadMode}). Its
 * endpoints are locked by the time a moved row makes it read again, and that
 * second read is held.
 */
type EdgeRowReadMembers = Pick<
  GraphBackend,
  "getEdge" | "getEdges" | "lockEdges" | "capabilities"
> &
  WriteFenceTarget;

/** Whether a planning read may take the row lock (see the lock order above). */
type EdgePlanningReadMode = "hold" | "without-row-lock";

/** One edge row an update is planned from, and whether it can still change. */
type EdgePlanningRow = Readonly<{
  row: BackendEdgeRow | undefined;
  held: boolean;
}>;

/** {@link EdgePlanningRow} for a set read together, keyed by id. */
type EdgePlanningRows = Readonly<{
  rows: ReadonlyMap<string, BackendEdgeRow>;
  held: boolean;
}>;

/**
 * Whether this write's transaction already excludes every other writer, so any
 * row it read inside the transaction is held.
 */
function writerSlotHoldsEdgeReads(target: EdgeRowReadMembers): boolean {
  return (
    target.capabilities.execution.interactiveTransactions &&
    serializesWriters(resolveWriteFencePlan(target))
  );
}

/** The row-locking read, where `target` has one and a transaction to hold it. */
function rowLockingRead(
  target: EdgeRowReadMembers,
  mode: EdgePlanningReadMode,
): NonNullable<GraphBackend["lockEdges"]> | undefined {
  if (
    mode !== "hold" ||
    !target.capabilities.execution.interactiveTransactions ||
    writerSlotHoldsEdgeReads(target)
  ) {
    return undefined;
  }
  return target.lockEdges;
}

/**
 * Reads one edge row, live or tombstoned, to plan an update from.
 *
 * A locking read that waited on a row another transaction hard-deleted returns
 * nothing even when that transaction created the id again, because the new row
 * is outside the waiting statement's snapshot. Such a miss is read once more
 * before the edge is reported absent.
 */
async function readEdgePlanningRow(
  target: EdgeRowReadMembers,
  graphId: string,
  id: string,
  mode: EdgePlanningReadMode,
): Promise<EdgePlanningRow> {
  const lockEdges = rowLockingRead(target, mode);
  if (lockEdges === undefined) {
    return {
      row: await target.getEdge(graphId, id),
      held: writerSlotHoldsEdgeReads(target),
    };
  }
  const [row] = await lockEdges(graphId, [id]);
  if (row !== undefined) return { row, held: true };
  const [recreated] = await lockEdges(graphId, [id]);
  return { row: recreated, held: true };
}

/**
 * {@link readEdgePlanningRow} for a set, locked in code-point order of `id` so
 * two writers of overlapping sets cannot each hold a row the other waits for.
 * An id missing from the result was not found by this read.
 */
async function readEdgePlanningRows(
  target: EdgeRowReadMembers,
  batchPointRead: BundleVerdictOf<typeof BATCH_POINT_READ>,
  graphId: string,
  ids: readonly string[],
  mode: EdgePlanningReadMode,
): Promise<EdgePlanningRows> {
  const lockEdges = rowLockingRead(target, mode);
  if (lockEdges === undefined) {
    return {
      rows: await getEdgeRowsByIds(target, batchPointRead, graphId, ids),
      held: writerSlotHoldsEdgeReads(target),
    };
  }
  const rows = await lockEdges(graphId, ids);
  return { rows: new Map(rows.map((row) => [row.id, row])), held: true };
}

/** What an UPDATE planned from `existing` states of the props it read. */
function edgePropsFence(
  existing: BackendEdgeRow,
  held: boolean,
): StoredPropsFence {
  return held ? {} : { expectedProps: rowPropsToJsonText(existing.props) };
}

/**
 * How an update's FIRST planning read may read its row. An update that
 * revives the edge locks its endpoints, and one that reopens its window may
 * lock them to diagnose a refusal, so neither holds the edge row before
 * them (see the lock order above).
 */
function edgePlanningReadMode(
  input: Pick<UpsertUpdateEdgeInput, "clearValidTo">,
  options: Pick<EdgeUpdateOptions, "clearDeleted"> | undefined,
): EdgePlanningReadMode {
  return options?.clearDeleted === true || input.clearValidTo === true ?
      "without-row-lock"
    : "hold";
}

/**
 * The READ half of {@link performEdgeUpdate}: every refusal the update can
 * reach before its statement — the row's presence and identity, the merged
 * props, the validity window, re-entry cardinality and acyclicity, and the
 * composition-existence rule. Callable on its own by a frame that must reach
 * an update's verdict before OTHER statements of its own
 * ({@link assertCompositionEdgeWindowEndable}).
 */
async function prepareEdgeUpdate<G extends GraphDef>(
  ctx: EdgeOperationContext<G>,
  input: UpsertUpdateEdgeInput,
  target: WriteTarget,
  options?: EdgeUpdateOptions,
  planned?: EdgePlanningRow,
  lock?: GraphWriteLock,
): Promise<EdgeUpdatePrepared> {
  const id = input.id;

  assertValidityEndMutation(input, {
    entityType: "edge",
    kind: input.identity.kind,
    id,
  });

  const { row: existing, held } =
    planned?.row === undefined ?
      await readEdgePlanningRow(
        target,
        ctx.graphId,
        id,
        edgePlanningReadMode(input, options),
      )
    : planned;
  if (!existing || (!options?.clearDeleted && existing.deleted_at)) {
    throw new EdgeNotFoundError(input.identity.kind, id);
  }
  assertEdgeIdentityMatches(
    id,
    input.identity,
    edgeIdentityFromRow(existing),
    "update",
  );
  if (options?.matchOn !== undefined && options.matchProps !== undefined) {
    assertEdgeMatchKey(existing, options.matchOn, options.matchProps);
  }

  const { validatedProps } = resolveEdgeUpdateProps(ctx, existing, input.props);

  const { appliedValidFrom, validTo, effectiveValidTo } =
    resolveEdgeUpdateWindow(
      input,
      existing.valid_to,
      options?.clearDeleted === true,
    );
  assertCompositionEdgeWindowCurrent(
    ctx,
    {
      kind: existing.kind,
      id,
      fromKind: existing.from_kind,
      fromId: existing.from_id,
      toKind: existing.to_kind,
      toId: existing.to_id,
    },
    { validFrom: appliedValidFrom, validTo },
    options?.moveInstant,
  );
  const declarations = edgeCardinalityDeclarations(ctx, input.identity.kind);
  const reentersLivePopulation =
    options?.clearDeleted === true && existing.deleted_at !== undefined;
  if (options?.clearDeleted === true) {
    // A resurrection makes a live edge exactly as a create does, so it owes
    // the create's endpoint verdict — under the same lock — before it revives
    // a row whose endpoint may have been deleted while it was tombstoned.
    // Gated on the intent, not on the re-read: the resurrecting UPDATE has no
    // `deleted_at` predicate, so a row a concurrent writer revived before the
    // re-read can be tombstoned again by an endpoint delete before this
    // write, and this write would revive it onto the deleted endpoint. The
    // endpoint lock taken here makes that delete wait for this write.
    await assertLiveEdgeEndpoints(
      ctx,
      input.identity.kind,
      existing.from_kind,
      existing.from_id,
      existing.to_kind,
      existing.to_id,
      target,
    );
  }
  // `let` earns its place: the claims are decided inside the re-entry branch
  // and consumed by the work record built after it, and there is no
  // expression form that keeps the branch's two other statements (probe,
  // then decide) together.
  let reentryClaims: readonly ClaimEdgeCardinalityParams[] = [];
  // Any declared axis that counts only the ACTIVE population reopens on a
  // cleared `validTo` even without a delete transition — the axis's claim
  // row becomes takeable the moment the row ends, exactly as
  // `claimsWhenBornEnded` governs at create time.
  const reentersActivePopulation =
    activeOnlyAxisReferences(declarations).length > 0 &&
    effectiveValidTo === undefined &&
    (existing.deleted_at !== undefined || existing.valid_to !== undefined);
  if (reentersLivePopulation || reentersActivePopulation) {
    // A resurrection (`reentersLivePopulation`) vacated EVERY declared axis —
    // `deleted_at` excludes this row from every counted population, active-only
    // or not — so it re-probes and re-claims the full declaration, same as a
    // create. A pure window reopen with no delete transition
    // (`reentersActivePopulation` alone) is narrower: a non-active-only axis
    // (`one`/`unique`, `holderLiveness: "live"`) never released its claim while
    // this row stayed live and undeleted, so it must be EXCLUDED here, not
    // re-probed — the probe below has no edge id to exclude the proposed
    // holder by (unlike the SQL takeover statement's
    // `competingLiveEdgePredicate`, which excludes it), so probing an axis
    // this row already holds would count the row against itself and refuse a
    // reopen nothing else contends for.
    const reentryAxisReferences: readonly EdgeCardinalityAxisRef[] =
      reentersLivePopulation ?
        edgeCardinalityAxisReferences(declarations)
      : activeOnlyAxisReferences(declarations);
    // Re-entry re-admits this edge to every population {@link
    // reentryAxisReferences} above decided it left, so it claims exactly
    // those axes — and probes exactly those claims, BEFORE the update that
    // re-admits it. Both legs claim: a resurrect (`clearDeleted`) and a
    // reopened `oneActive`-shaped window (#469) put the same row back into
    // the same counted population, and a fence that covered only the first
    // would leave the second unfenced. Decided here, ISSUED by the step that
    // owns the row write, so the pair cannot be separated.
    const reentrySubject: EdgeClaimSubject = {
      graphId: ctx.graphId,
      id,
      kind: input.identity.kind,
      fromKind: existing.from_kind,
      fromId: existing.from_id,
      toKind: existing.to_kind,
      toId: existing.to_id,
      ...(effectiveValidTo === undefined ? {} : { validTo: effectiveValidTo }),
    };
    // Composition re-enters this row's part reservation under the
    // SAME gate the ordinary axes above already applied: a resurrect
    // re-takes it unconditionally, a bare active-only window reopen only
    // when composition's own population is itself `oneActive` — see
    // `compositionReentryClaim`'s docblock for why that mirrors
    // `reentryAxisReferences` rather than `edgeInsertClaims`'s unconditional
    // create-time fold.
    const compositionEntry = compositionReentryClaim(
      ctx.registry,
      reentrySubject,
      reentersLivePopulation,
    );
    const reentryOrdinaryClaims = edgeCardinalityClaims(
      reentryAxisReferences,
      reentrySubject,
    );
    reentryClaims = sortedByClaimTarget(
      compositionEntry === undefined ?
        reentryOrdinaryClaims
      : [...reentryOrdinaryClaims, compositionEntry],
    );
    // A resurrection read the endpoints above, before this probe. A pure
    // window reopen reads none, so a refusal of its re-entry consults the
    // order owner exactly as a create's does.
    const probedClaims = reentryClaims;
    await refuseCardinalityAfterEndpoints(
      ctx,
      options?.clearDeleted === true ?
        []
      : [
          {
            kind: input.identity.kind,
            fromKind: existing.from_kind,
            fromId: existing.from_id,
            toKind: existing.to_kind,
            toId: existing.to_id,
          },
        ],
      target,
      () =>
        checkEdgeCardinalityConstraints(
          {
            graphId: ctx.graphId,
            registry: ctx.registry,
            backend: target,
          },
          probedClaims,
        ),
    );
  }
  // An acyclic relation re-admits this row when the update moves it from
  // outside the relation to inside it: a resurrection that leaves it a
  // member, or — for a relation that counts only open rows, the composition
  // union's `oneActive` kinds — a reopened window. A reopen of a kind whose
  // relation counts every row never left it, so it owes nothing here.
  const reentersAcyclicRelation = edgeUpdateReentersAcyclicRelation(
    ctx,
    existing,
    effectiveValidTo,
  );
  if (reentersAcyclicRelation) {
    await assertEdgeRelationsAcyclic(
      acyclicityProbeContext(
        ctx,
        target,
        requireDefined(
          lock,
          "an edge update re-admitting a row to an acyclic relation reached performEdgeUpdate with no write lock",
        ),
        options?.clearDeleted === true ? "edges.resurrect" : "edges.update",
      ),
      [
        {
          edgeId: id,
          edgeKind: existing.kind,
          fromKind: existing.from_kind,
          fromId: existing.from_id,
          toKind: existing.to_kind,
          toId: existing.to_id,
          validTo: effectiveValidTo,
        },
      ],
    );
  }
  // The row's stored lower bound is the effective one on EVERY edge update,
  // in-place or resurrecting: an edge RETAINS `valid_from` unless the
  // resurrection names a new one (see UpdateEdgeParams), so a lone `validTo`
  // is always measured against the bound the row already carries. This is the
  // ordering hole the edge write path used to have; nodes have always been
  // checked here, and the two now agree.
  //
  // Resurrecting an edge straight into the ENDED state stays available — that is
  // what `getOrCreateByEndpoints` does to an ended employment, counting it
  // against cardinality as inactive — but the end it names must not precede the
  // window it is ending. Reviving a row into a window that closed before the row
  // began means restating the start, so pass `validFrom` alongside `validTo`.
  //
  // A stated `validFrom` is STORED only on the resurrecting leg, which
  // `buildUpdateEdge` selects on `clearDeleted` ALONE — its UPDATE carries no
  // `deleted_at` predicate, so the leg is taken (and the bound applied) even
  // where a concurrent writer revived the row between the caller's probe and
  // this re-read. A plain in-place update stores no lower bound at all, so one
  // that differs from the bound the row holds is refused rather than accepted
  // and dropped.
  const windowVerdict = assertWritableValidityWindow(
    `edge "${id}"`,
    appliedValidFrom,
    {
      effectiveValidFrom: existing.valid_from,
      appliesStatedValidFrom: options?.clearDeleted === true,
      // Unlike the node side, an edge RETAINS `valid_from` through a
      // resurrection that does not name a new one, so the effective bound is the
      // row's stored one on BOTH legs and there is no carve-out to make.
      effectiveBoundIsStored: true,
    },
    validTo,
  );

  // The write's FENCES: everything the statement asserts because a verdict
  // above READ it, separated from the props this update intends to change.
  //
  // `kind` makes the UPDATE self-verifying: the re-read above computed the
  // merged props and the effective window, and the same predicate that
  // validated its identity is carried into the statement, so the row this
  // writes is provably the row that was judged.
  //
  // Every component `input.identity` ASSERTS is carried, not just kind: an
  // upsert that resolved this edge by its endpoints asserted them, and a
  // same-kind recreate with different endpoints would satisfy a kind-only
  // predicate. The expectation object is the single source for both the
  // pre-write check and the statement, so the two cannot assert different
  // things.
  //
  // The lower bound is carried on exactly the same terms: present only when
  // the verdict consulted it, because a component the caller made no claim
  // about must not become a predicate that refuses legitimate writes. The
  // window END follows the same rule: only a reopen that judged the row's
  // stored `valid_to` asserts it.
  const fences: EdgeUpdateFences = {
    validityLowerBound: windowVerdict.storedLowerBoundFence,
    validityUpperBound:
      (
        (reentersActivePopulation || reentersAcyclicRelation) &&
        existing.valid_to !== undefined
      ) ?
        { expectedValidTo: existing.valid_to }
      : {},
    storedProps: edgePropsFence(existing, held),
    edgeIdentity: input.identity,
  };

  // `appliedValidFrom` reaches the backend only through a resurrecting write
  // (see UpdateEdgeParams): a live edge's lower bound is history and stays put.
  const work: EdgeUpdateWork = {
    id,
    props: validatedProps,
    ...(appliedValidFrom !== undefined && { validFrom: appliedValidFrom }),
    // `validTo` and `clearValidTo` are mutually exclusive in the params, so the
    // work states exactly one of them.
    ...(input.clearValidTo === true ? { clearValidTo: true as const }
    : validTo === undefined ? {}
    : { validTo }),
    ...(options?.clearDeleted === true && { clearDeleted: true }),
    claims: reentryClaims,
  };

  if (edgeWriteEndsOpenWindow(existing, work.validTo)) {
    await assertCompositionExistencePreserved(
      {
        graphId: ctx.graphId,
        registry: ctx.registry,
        lock: requireDefined(
          lock,
          "a composition-existence-checked edge window-end reached performEdgeUpdate with no write lock",
        ),
        ...(options?.reattachedPart === undefined ?
          {}
        : { reattachedPart: options.reattachedPart }),
      },
      existing,
      target,
    );
  }

  // A resurrection that names a lower bound restates the window; every other
  // update keeps the stored bound (see `buildUpdateEdge`).
  const rowAfter: BackendEdgeRow = {
    ...existing,
    props: validatedProps,
    valid_from:
      options?.clearDeleted === true && appliedValidFrom !== undefined ?
        resolveStatedValidityLowerBound(appliedValidFrom)
      : existing.valid_from,
    valid_to: effectiveValidTo,
    deleted_at:
      options?.clearDeleted === true ? undefined : existing.deleted_at,
  };

  return { work, fences, rowBefore: existing, rowAfter };
}

async function performEdgeUpdate<G extends GraphDef>(
  ctx: EdgeOperationContext<G>,
  input: UpsertUpdateEdgeInput,
  session: EdgeWriteSession,
  target: WriteTarget,
  options?: EdgeUpdateOptions,
  planned?: EdgePlanningRow,
  lock?: GraphWriteLock,
): Promise<Edge> {
  const prepared = await prepareEdgeUpdate(
    ctx,
    input,
    target,
    options,
    planned,
    lock,
  );
  if (ctx.registry.isCompositionEdge(prepared.rowAfter.kind)) {
    await assertFrameCompositionWindows(
      ctx,
      target,
      requireDefined(
        lock,
        "a composition edge update reached performEdgeUpdate with no write lock",
      ),
      { revisions: edgeUpdateTransitions([{ prepared }]) },
      options?.decidedCompositionWindows,
    );
  }
  return writePreparedEdgeUpdate(ctx, input, prepared, session, target);
}

/** The WRITE half of {@link performEdgeUpdate}: one prepared update's statement. */
async function writePreparedEdgeUpdate<G extends GraphDef>(
  ctx: EdgeOperationContext<G>,
  input: UpsertUpdateEdgeInput,
  { work, fences }: EdgeUpdatePrepared,
  session: EdgeWriteSession,
  target: WriteTarget,
): Promise<Edge> {
  const row = await withUnmatchedEdgeUpdateRefusal(
    ctx.graphId,
    target,
    input.id,
    input.identity,
    work.clearDeleted === true,
    () => session.reviseEdge(work, fences),
  );

  return rowToEdge(row);
}

/**
 * How many probe-and-write rounds an edge update gets before it stops trying to
 * converge. See {@link NODE_UPDATE_ATTEMPTS}' counterpart reasoning: one retry
 * absorbs a single concurrent recreate, and the bound stops a peer that keeps
 * replacing the row from livelocking this writer.
 */
const EDGE_UPDATE_ATTEMPTS = 2;

/**
 * One edge update attempt inside its own recorded savepoint, for a call that
 * may reach an untrusted member: the unit restores the attempt's writes
 * before a retry. A call that reaches only trusted members runs the attempt
 * directly.
 */
async function performProtectedEdgeUpdateAttempt<G extends GraphDef>(
  ctx: EdgeOperationContext<G>,
  input: UpsertUpdateEdgeInput,
  session: EdgeWriteSession,
  target: WriteTarget,
  attemptFrame: OperationEntry,
  statementExecution: Parameters<typeof runRecordedTransactionSavepoint>[2],
  attempt: number,
  options: EdgeUpdateOptions | undefined,
  planned: EdgePlanningRow | undefined,
  lock: GraphWriteLock | undefined,
): Promise<Edge> {
  let preparedForDiagnosis: EdgeUpdatePrepared | undefined;
  try {
    return await runRecordedTransactionSavepoint(
      attemptFrame,
      target,
      statementExecution,
      `tg_edge_update_attempt_${attempt}`,
      async () => {
        const prepared = await prepareEdgeUpdate(
          ctx,
          input,
          target,
          options,
          planned,
          lock,
        );
        preparedForDiagnosis = prepared;
        if (ctx.registry.isCompositionEdge(prepared.rowAfter.kind)) {
          await assertFrameCompositionWindows(
            ctx,
            target,
            requireDefined(lock),
            { revisions: edgeUpdateTransitions([{ prepared }]) },
            options?.decidedCompositionWindows,
          );
        }
        const row = await session.reviseEdge(prepared.work, prepared.fences);
        return { action: "release", value: rowToEdge(row) };
      },
      "s4-attempt",
    );
  } catch (error) {
    const prepared = preparedForDiagnosis;
    if (prepared === undefined) throw error;
    const row = await withUnmatchedEdgeUpdateRefusal(
      ctx.graphId,
      target,
      input.id,
      input.identity,
      prepared.work.clearDeleted === true,
      () => {
        throw error;
      },
    );
    return rowToEdge(row);
  }
}

/**
 * Runs {@link performEdgeUpdate} and CONVERGES on the row that is actually
 * there when the state it asserted stopped matching.
 *
 * The retry re-reads, re-merges the caller's partial props over the CURRENT
 * props, and re-judges the window against the CURRENT bound — so a stated
 * window that no longer fits is refused with the same typed `ValidationError`
 * the first attempt would have raised, and one that still fits is applied to
 * the row that really exists. Refusing instead would make the fence a behavior
 * regression for every writer that loses a benign race.
 *
 * The second read holds the row wherever the backend can, so it is the last one
 * a peer can invalidate.
 *
 * Only a moved row retries. A vanished row, a tombstoned row, and
 * an id that now resolves to a different edge are all terminal verdicts that
 * {@link withUnmatchedEdgeUpdateRefusal} has already turned into the typed
 * errors this operation has always thrown.
 */
async function performEdgeUpdateConverging<G extends GraphDef>(
  ctx: EdgeOperationContext<G>,
  input: UpsertUpdateEdgeInput,
  session: EdgeWriteSession,
  target: WriteTarget,
  options?: EdgeUpdateOptions,
  resolvedExisting?: BackendEdgeRow,
  lock?: GraphWriteLock,
  frame?: OperationEntry,
): Promise<Edge> {
  // A rolled-back savepoint gives back the endpoint locks its attempt took, so
  // an attempt protected by one keeps reading in its first read's mode.
  const protectUntrustedAttempt =
    frame !== undefined &&
    operationMayReachUntrustedMember(frame) &&
    !isSavepointlessSession(target) &&
    ctx.statementExecution.supported;
  for (let attempt = 1; attempt <= EDGE_UPDATE_ATTEMPTS; attempt += 1) {
    const planned =
      attempt > 1 ?
        await readEdgePlanningRow(
          target,
          ctx.graphId,
          input.id,
          protectUntrustedAttempt ?
            edgePlanningReadMode(input, options)
          : "hold",
        )
      : resolvedExisting === undefined ? undefined
      : {
          row: resolvedExisting,
          held: writerSlotHoldsEdgeReads(target),
        };
    try {
      if (!protectUntrustedAttempt) {
        return await performEdgeUpdate(
          ctx,
          input,
          session,
          target,
          options,
          planned,
          lock,
        );
      }
      return await performProtectedEdgeUpdateAttempt(
        ctx,
        input,
        session,
        target,
        requireDefined(frame),
        ctx.statementExecution,
        attempt,
        options,
        planned,
        lock,
      );
    } catch (error) {
      if (frame !== undefined && !mayContinue(frame)) throw error;
      if (!(error instanceof EdgeUpdateTargetMoved)) throw error;
      if (attempt === EDGE_UPDATE_ATTEMPTS) {
        throw unstableEdgeUpdateTargetError(input.id, error);
      }
    }
  }
  // Unreachable: the loop either returns or throws on its last attempt.
  throw new EdgeNotFoundError(input.identity.kind, input.id);
}

/** The refusal an update whose row kept moving under it ends with. */
function unstableEdgeUpdateTargetError(
  id: string,
  cause: EdgeUpdateTargetMoved,
): DatabaseOperationError {
  return new DatabaseOperationError(
    `Edge update for "${id}" could not be applied to a stable row after ${EDGE_UPDATE_ATTEMPTS} attempts: the row was replaced between each read and its write. A concurrent writer is replacing this edge faster than it can be read; serialize the writers, or retry.`,
    { operation: "update", entity: "edge" },
    { cause },
  );
}

/** The update options one batch entry carries into the shared update body. */
function edgeUpdateBatchEntryOptions(
  entry: EdgeUpsertUpdateBatchEntry,
): EdgeUpdateOptions | undefined {
  return entry.clearDeleted ? { clearDeleted: true } : undefined;
}

/**
 * One entry of a prepared update set: its prepared write, and whether it was
 * prepared against the row as STORED. An entry prepared against a row an
 * earlier write of the same frame leaves (a repeated id, or a row the frame
 * inserts first) was judged on that projection, so its write re-prepares
 * against the row actually there by then rather than carrying fences read off
 * the projection.
 */
type EdgeUpdateSetEntry = Readonly<{
  prepared: EdgeUpdatePrepared;
  preparedAgainstStoredRow: boolean;
}>;

/**
 * The stored rows a set of update entries already carries — each read inside
 * the transaction that writes it, by the caller that resolved the entry.
 */
function storedRowsOfUpdateEntries(
  entries: readonly EdgeUpsertUpdateBatchEntry[],
): EdgePlanningRows {
  return {
    rows: new Map(
      entries.flatMap((entry) =>
        entry.existing === undefined ? [] : [[entry.input.id, entry.existing]],
      ),
    ),
    held: false,
  };
}

/**
 * The row an insert this frame is about to issue will leave, as the update
 * set's projections read it. The lower bound is the one the insert stamps
 * ({@link resolveStampedValidityLowerBound}), taken at this frame's clock — an
 * instant the insert's own stamp can only follow.
 */
function edgeRowOfPendingInsert(params: InsertEdgeParams): BackendEdgeRow {
  const instant = nowIso();
  return {
    graph_id: params.graphId,
    id: params.id,
    kind: params.kind,
    from_kind: params.fromKind,
    from_id: params.fromId,
    to_kind: params.toKind,
    to_id: params.toId,
    props: params.props,
    ...(params.matchIdentity !== undefined && {
      match_identity_name: params.matchIdentity.name,
      match_identity_key: params.matchIdentity.key,
    }),
    valid_from: resolveStampedValidityLowerBound(
      params.validFrom,
      params.validTo,
      instant,
    ),
    valid_to: params.validTo,
    created_at: instant,
    updated_at: instant,
    deleted_at: undefined,
  };
}

/**
 * The READ half of a SET of edge updates a frame writes one row at a time:
 * every entry prepared ({@link prepareEdgeUpdate}) before the first is
 * written, so a refusal any entry reaches precedes the frame's first
 * statement. A caller that catches it inside an enclosing
 * `store.transaction(...)`, where there is no nested frame to roll back, is
 * left with none of the set's writes.
 *
 * The set is judged as the state it produces, in write order. Each entry is
 * prepared against the row the earlier writes leave: its stored row, the
 * `rowAfter` of the last earlier entry for the same id, or the row one of
 * `pendingCreates` (inserts this frame issues BEFORE the updates) will write.
 * Its cardinality and composition probes read counts that already reflect
 * every earlier entry and every pending insert
 * ({@link createEdgeTransitionValidationBackend}). Acyclicity stays the set's
 * own probe over every resurrection ({@link assertResurrectionsAcyclic}, or
 * the create batch's `pairedUpdates`): an entry's own probe reads stored
 * state only.
 *
 * `storedRows` are rows read inside this frame's transaction; an entry whose
 * id has none is read from `target`, without holding it, because its id may
 * sort before a row the set already holds.
 */
async function prepareEdgeUpdateSet<G extends GraphDef>(
  ctx: EdgeOperationContext<G>,
  entries: readonly EdgeUpsertUpdateBatchEntry[],
  target: WriteTarget,
  lock: GraphWriteLock,
  sources: Readonly<{
    storedRows?: EdgePlanningRows;
    pendingCreates?: readonly InsertEdgeParams[];
  }> = {},
): Promise<readonly EdgeUpdateSetEntry[]> {
  const { backend: validationTarget, registerEdgeTransition } =
    createEdgeTransitionValidationBackend(target);
  const projected = new Map<string, BackendEdgeRow>();
  for (const params of sources.pendingCreates ?? []) {
    const row = edgeRowOfPendingInsert(params);
    registerEdgeTransition(undefined, row);
    projected.set(row.id, row);
  }

  const prepared: EdgeUpdateSetEntry[] = [];
  for (const entry of entries) {
    const id = entry.input.id;
    const projection = projected.get(id);
    const read = sources.storedRows?.rows.get(id);
    const planned =
      projection === undefined ?
        read === undefined ?
          await readEdgePlanningRow(target, ctx.graphId, id, "without-row-lock")
        : { row: read, held: sources.storedRows?.held === true }
      : { row: projection, held: true };
    const update = await prepareEdgeUpdate(
      ctx,
      entry.input,
      validationTarget,
      edgeUpdateBatchEntryOptions(entry),
      planned,
      lock,
    );
    registerEdgeTransition(
      projection === undefined ? planned.row : undefined,
      update.rowAfter,
    );
    projected.set(id, update.rowAfter);
    prepared.push({
      prepared: update,
      preparedAgainstStoredRow: projection === undefined,
    });
  }
  return prepared;
}

/**
 * One entry of an edge update set inside its own recorded savepoint, for a
 * call that may reach an untrusted member.
 */
async function performProtectedEdgeUpdateSetAttempt<G extends GraphDef>(
  ctx: EdgeOperationContext<G>,
  session: EdgeWriteSession,
  target: WriteTarget,
  lock: GraphWriteLock,
  frame: OperationEntry,
  statementExecution: Parameters<typeof runRecordedTransactionSavepoint>[2],
  entry: EdgeUpsertUpdateBatchEntry,
  preparedEntry: EdgeUpdateSetEntry,
  decidedCompositionWindows: CompositionWindowVerdict,
  attemptIndex: number,
): Promise<Edge> {
  const { prepared: update, preparedAgainstStoredRow } = preparedEntry;
  let preparedForDiagnosis: EdgeUpdatePrepared | undefined;
  try {
    return await runRecordedTransactionSavepoint(
      frame,
      target,
      statementExecution,
      `tg_edge_update_set_attempt_${attemptIndex}`,
      async () => {
        const attemptPrepared =
          preparedAgainstStoredRow ? update : (
            await prepareEdgeUpdate(
              ctx,
              entry.input,
              target,
              {
                ...edgeUpdateBatchEntryOptions(entry),
                decidedCompositionWindows,
              },
              undefined,
              lock,
            )
          );
        preparedForDiagnosis = attemptPrepared;
        if (
          !preparedAgainstStoredRow &&
          ctx.registry.isCompositionEdge(attemptPrepared.rowAfter.kind)
        ) {
          await assertFrameCompositionWindows(
            ctx,
            target,
            lock,
            {
              revisions: edgeUpdateTransitions([{ prepared: attemptPrepared }]),
            },
            decidedCompositionWindows,
          );
        }
        const row = await session.reviseEdge(
          attemptPrepared.work,
          attemptPrepared.fences,
        );
        return { action: "release", value: rowToEdge(row) };
      },
      "s4-attempt",
    );
  } catch (error) {
    const attemptPrepared = preparedForDiagnosis;
    if (attemptPrepared === undefined) throw error;
    const row = await withUnmatchedEdgeUpdateRefusal(
      ctx.graphId,
      target,
      entry.input.id,
      entry.input.identity,
      attemptPrepared.work.clearDeleted === true,
      () => {
        throw error;
      },
    );
    return rowToEdge(row);
  }
}

/**
 * Whether a prepared set is several edges of one kind that only get new props,
 * so that one statement can write all of it. An entry that repeats an id was
 * planned from an earlier entry's result and needs that entry written first.
 */
function replacesHeldPropsOnly(
  entries: readonly EdgeUpsertUpdateBatchEntry[],
  prepared: readonly EdgeUpdateSetEntry[],
): boolean {
  const kind = entries[0]?.input.identity.kind;
  return (
    entries.length > 1 &&
    entries.every(
      (entry) => replacesPropsOnly(entry) && entry.input.identity.kind === kind,
    ) &&
    prepared.every(
      ({ prepared: { work }, preparedAgainstStoredRow }) =>
        preparedAgainstStoredRow && work.claims.length === 0,
    )
  );
}

/**
 * Writes a set of edge updates, every one of them prepared before the first
 * is written ({@link prepareEdgeUpdateSet}), and CONVERGES as
 * {@link performEdgeUpdateConverging} does for one: when a row's asserted
 * window stopped matching, the entries not yet written are prepared again —
 * all of them, before the next write — against the rows actually there, and
 * the set carries on from the moved entry. Each entry gets the one retry the
 * single-row path gives it.
 */
async function writeEdgeUpdateSet<G extends GraphDef>(
  ctx: EdgeOperationContext<G>,
  entries: readonly EdgeUpsertUpdateBatchEntry[],
  session: EdgeWriteSession,
  target: WriteTarget,
  lock: GraphWriteLock,
  storedRows: EdgePlanningRows | undefined,
  frame: OperationEntry,
): Promise<readonly Edge[]> {
  const edges: Edge[] = [];
  const protectUntrustedAttempt =
    operationMayReachUntrustedMember(frame) &&
    !isSavepointlessSession(target) &&
    ctx.statementExecution.supported;
  const movedEntries = new Set<number>();
  // `let` earns its place: once a row moved, the rows read before the first
  // write no longer describe the entries still to be written.
  let rows = storedRows;
  while (edges.length < entries.length) {
    const written = edges.length;
    const remaining = entries.slice(written);
    const prepared = await prepareEdgeUpdateSet(ctx, remaining, target, lock, {
      ...(rows === undefined ? {} : { storedRows: rows }),
    });
    const decidedCompositionWindows = await assertFrameCompositionWindows(
      ctx,
      target,
      lock,
      { revisions: edgeUpdateTransitions(prepared) },
    );
    if (rows?.held === true && replacesHeldPropsOnly(remaining, prepared)) {
      const { identity } = requireDefined(remaining[0]).input;
      const updated = await session.reviseHeldEdgeProps(
        identity.kind,
        prepared.map(({ prepared: { work } }) => ({
          id: work.id,
          props: work.props,
        })),
      );
      if (updated !== undefined) {
        for (const { input } of remaining)
          edges.push(rowToEdge(requireDefined(updated.get(input.id))));
        return edges;
      }
    }
    try {
      for (const [offset, entry] of remaining.entries()) {
        const { prepared: update, preparedAgainstStoredRow } = requireDefined(
          prepared[offset],
        );
        edges.push(
          protectUntrustedAttempt ?
            await performProtectedEdgeUpdateSetAttempt(
              ctx,
              session,
              target,
              lock,
              frame,
              ctx.statementExecution,
              entry,
              requireDefined(prepared[offset]),
              decidedCompositionWindows,
              written + offset,
            )
          : preparedAgainstStoredRow ?
            await writePreparedEdgeUpdate(
              ctx,
              entry.input,
              update,
              session,
              target,
            )
          : await performEdgeUpdate(
              ctx,
              entry.input,
              session,
              target,
              {
                ...edgeUpdateBatchEntryOptions(entry),
                decidedCompositionWindows,
              },
              undefined,
              lock,
            ),
        );
      }
    } catch (error) {
      if (!mayContinue(frame)) throw error;
      if (!(error instanceof EdgeUpdateTargetMoved)) throw error;
      const movedIndex = edges.length;
      if (movedEntries.has(movedIndex)) {
        throw unstableEdgeUpdateTargetError(
          requireDefined(entries[movedIndex]).input.id,
          error,
        );
      }
      movedEntries.add(movedIndex);
      // The preparation above locked the endpoints of every entry that revives
      // its edge, so the rows still to be written can be held now.
      rows = await readEdgePlanningRows(
        target,
        ctx.batchPointRead,
        ctx.graphId,
        [...new Set(entries.slice(movedIndex).map((moved) => moved.input.id))],
        "hold",
      );
    }
  }
  return edges;
}

/**
 * Ends one composition edge's open validity window, inside a frame that is
 * about to attach the same part to a new whole — `reparent`'s retire for a
 * `population: "oneActive"` pair (`executeNodeReparent`,
 * `node-operations.ts`).
 *
 * Runs the ORDINARY edge-update body, so the window end takes exactly the
 * props merge, validity-window verdict, identity fence, claim re-entry, and
 * capture an explicit `store.edges.<kind>.update(id, {}, { validTo })` would
 * take. `reattachedPart` is the reparent's own evidence that this part is
 * not being detached at all (see `assertCompositionExistencePreserved`), so
 * the required-existence refusal is APPLIED with the frame's real end state
 * rather than bypassed. The window ends at `moveInstant`, which the window
 * rule also judges it at ({@link assertCompositionEdgeWindowCurrent}).
 */
export async function endCompositionEdgeWindow<G extends GraphDef>(
  ctx: EdgeOperationContext<G>,
  edge: BackendEdgeRow,
  reattachedPart: CompositionNodeRef,
  moveInstant: ResolvedCompositionMoveInstant,
  session: EdgeWriteSession,
  target: WriteTarget,
  lock: GraphWriteLock,
): Promise<void> {
  await performEdgeUpdateConverging(
    ctx,
    compositionEdgeWindowEndInput(edge, moveInstant),
    session,
    target,
    { reattachedPart, moveInstant },
    edge,
    lock,
  );
}

/** The update {@link endCompositionEdgeWindow} issues, spelled once. */
function compositionEdgeWindowEndInput(
  edge: BackendEdgeRow,
  validTo: string,
): UpsertUpdateEdgeInput {
  return { id: edge.id, identity: { kind: edge.kind }, props: {}, validTo };
}

/**
 * The READ half of {@link endCompositionEdgeWindow}: every refusal that
 * window end can reach (the stored props against the edge schema, a move
 * instant that precedes the window it ends, the required-existence rule),
 * with no statement issued. A frame retiring SEVERAL incumbents calls this
 * for each before its first write, so a refusal on a later one leaves the
 * earlier ones where they were.
 */
export async function assertCompositionEdgeWindowEndable<G extends GraphDef>(
  ctx: EdgeOperationContext<G>,
  edge: BackendEdgeRow,
  reattachedPart: CompositionNodeRef,
  moveInstant: ResolvedCompositionMoveInstant,
  target: WriteTarget,
  lock: GraphWriteLock,
): Promise<void> {
  await prepareEdgeUpdate(
    ctx,
    compositionEdgeWindowEndInput(edge, moveInstant),
    target,
    { reattachedPart, moveInstant },
    { row: edge, held: false },
    lock,
  );
}

/** Whether an update replaces a live edge's props and states nothing else. */
function replacesPropsOnly({
  input,
  clearDeleted,
}: Pick<EdgeUpsertUpdateBatchEntry, "input" | "clearDeleted">): boolean {
  return (
    !clearDeleted &&
    input.validFrom === undefined &&
    input.validTo === undefined &&
    input.clearValidTo !== true
  );
}

function resolveAtomicEdgeUpdateExecutor<G extends GraphDef>(
  ctx: EdgeOperationContext<G>,
  entries: readonly EdgeUpsertUpdateBatchEntry[],
  backend: StatementBackend,
): AtomicEdgeResolvedUpdateBatchExecutor | undefined {
  const first = entries[0];
  if (first === undefined) return;
  const distinctIds = new Set(entries.map((entry) => entry.input.id));
  if (
    distinctIds.size !== entries.length ||
    !entries.every((entry) => replacesPropsOnly(entry))
  ) {
    return;
  }
  return resolveAtomicEdgeResolvedUpdateBatchExecutor({
    backend,
    graph: ctx.graph,
    registry: ctx.registry,
    schemaVersion: ctx.schemaVersion,
    historyEnabled: ctx.historyEnabled,
    revisionTrackingEnabled: ctx.revisionTrackingEnabled,
    kind: first.input.identity.kind,
    entryCount: entries.length,
  });
}

/** Executes an edge update operation. */
export async function executeEdgeUpdate<G extends GraphDef>(
  ctx: EdgeOperationContext<G>,
  input: {
    id: string;
    identity: EdgeIdentityExpectation;
    props: Partial<Record<string, unknown>>;
    validTo?: string;
    clearValidTo?: true;
  },
  entry: OperationEntry,
): Promise<Edge> {
  const backend = operationEntryBackend(entry);
  const id = input.id;

  // Read outside execution: the hook context needs the edge kind, and an
  // absent edge must not fire hooks or submit a write. Eligible plain updates
  // bind this preimage to one guarded atomic program. The portable body
  // re-reads inside its transaction, so a concurrent delete between this gate
  // and the write lock is still handled correctly.
  const gate = await backend.getEdge(ctx.graphId, id);
  if (!gate || gate.deleted_at) {
    throw new EdgeNotFoundError(input.identity.kind, id);
  }
  assertEdgeIdentityMatches(
    id,
    input.identity,
    edgeIdentityFromRow(gate),
    "update",
  );

  const opContext = ctx.createOperationContext("update", "edge", gate.kind, id);

  if (input.clearValidTo === true) {
    assertClearValidToSupported(backend, "edge");
  }
  const atomicEntry = {
    input,
    clearDeleted: false,
    existing: gate,
  } satisfies EdgeUpsertUpdateBatchEntry;
  const atomicExecutor = resolveAtomicEdgeUpdateExecutor(
    ctx,
    [atomicEntry],
    backend,
  );
  const recordedAutocommit = recordedAutocommitForEdgeUpdate({
    backend,
    schemaVersion: ctx.schemaVersion,
    historyEnabled: ctx.historyEnabled,
    replacesPropsOnly: replacesPropsOnly(atomicEntry),
    composition: ctx.registry.isCompositionEdge(gate.kind),
  });
  // An in-place props update on a live edge re-derives no constraint verdict.
  // Clearing an end DOES when it re-admits the row to a counted population:
  // an active-only cardinality axis's, on either side, or an acyclic
  // relation that counts only open rows (a composition kind's). Stating an
  // end does when it can separate a required part from its whole.
  const plan = edgeBatchWritePlan([
    (
      input.clearValidTo === true &&
      (activeOnlyAxisReferences(edgeCardinalityDeclarations(ctx, gate.kind))
        .length > 0 ||
        windowReopenReentersAcyclicRelation(ctx, gate.kind))
    ) ?
      edgeWriteFenceReason(
        ctx,
        gate.kind,
        windowReopenReentersAcyclicRelation(ctx, gate.kind),
      )
    : undefined,
    edgeWindowEndFenceReason(ctx, gate.kind, input.validTo),
  ]);
  const work = { ctx, input, gate, recordedAutocommit };
  if (recordedAutocommit !== undefined) {
    return executeWriteProgram(
      ctx,
      {
        kind: "autocommit",
        entry: recordedAutocommit.root,
        transactional: entry,
        opContext,
      },
      plan,
      executeEdgeUpdateRow<G>,
      work,
      { didWrite: writeResultAlwaysChanges },
    );
  }
  return runWritePlanPreferringProgram(
    ctx,
    { entry, opContext },
    atomicExecutor === undefined ? undefined : (
      async () => {
        const edges = await executeAtomicEdgeResolvedUpdates(
          ctx,
          [atomicEntry],
          entry,
          atomicExecutor,
        );
        return requireDefined(edges[0]);
      }
    ),
    plan,
    (attempt) => executeEdgeUpdateRow(attempt, work),
    { didWrite: writeResultAlwaysChanges },
  );
}

/**
 * Replaces the row that was read outside any transaction, in the statement that
 * records the change. A row that has changed since is left to a transaction,
 * which decides from what is current.
 */
async function recordEdgeUpdate<G extends GraphDef>(
  ctx: EdgeOperationContext<G>,
  input: UpsertUpdateEdgeInput,
  existing: BackendEdgeRow,
  { session, target, frame }: WriteAttempt<"edge">,
  autocommit: RecordedAutocommit,
): Promise<Edge> {
  const { work } = await prepareEdgeUpdate(ctx, input, target, undefined, {
    row: existing,
    held: false,
  });
  const revised = await session.reviseRecordedEdge(
    work,
    existing,
    {
      graphId: ctx.graphId,
      expectedVersion: requireDefined(ctx.schemaVersion),
    },
    autocommit,
  );
  if (revised === undefined) throw new AutocommitWriteRequiresTransaction();
  memoizeLeasedSchemaFence(ctx, frame);
  return rowToEdge(revised);
}

async function executeEdgeUpdateRow<G extends GraphDef>(
  attempt: WriteAttempt<"edge">,
  {
    ctx,
    input,
    gate,
    recordedAutocommit,
  }: Readonly<{
    ctx: EdgeOperationContext<G>;
    input: UpsertUpdateEdgeInput;
    /** The live row the operation read before it began. */
    gate: BackendEdgeRow;
    /** How a history store's statement records the update. */
    recordedAutocommit: RecordedAutocommit | undefined;
  }>,
): Promise<Edge> {
  const { session, target, lock, frame, transactionMode } = attempt;
  if (recordedAutocommit !== undefined && transactionMode === "none") {
    return recordEdgeUpdate(ctx, input, gate, attempt, recordedAutocommit);
  }
  return performEdgeUpdateConverging(
    ctx,
    input,
    session,
    target,
    undefined,
    undefined,
    lock,
    frame,
  );
}

type EdgeUpsertUpdateOutcome = Readonly<{
  edge: Edge;
  wrote: boolean;
}>;

/**
 * Executes the endpoint-aware edge upsert update and reports whether it wrote.
 *
 * The ordinary id-upsert callers need only the edge, while endpoint
 * get-or-create also owes callers an honest action (`found` when an identical
 * replay was coalesced, `updated` only when an UPDATE ran). Keeping the verdict
 * here makes the dirty-check read and the write it may elide share the same
 * transaction and graph-write fence.
 */
async function executeEdgeUpsertUpdateWithOutcome<G extends GraphDef>(
  ctx: EdgeOperationContext<G>,
  input: UpsertUpdateEdgeInput,
  entry: OperationEntry,
  options?: Readonly<{
    clearDeleted?: boolean;
    coalesceUnchanged?: boolean;
    coalesceCandidate?: BackendEdgeRow;
    matchOn?: readonly string[];
    matchProps?: Record<string, unknown>;
    /** See {@link EdgeUpdateOptions}' `decidedCompositionWindows`. */
    decidedCompositionWindows?: CompositionWindowVerdict | undefined;
  }>,
): Promise<EdgeUpsertUpdateOutcome> {
  const backend = operationEntryBackend(entry);
  if (input.clearValidTo === true) {
    assertClearValidToSupported(backend, "edge");
  }
  return runWritePlan(
    ctx,
    // An in-place props update re-derives no constraint verdict: endpoints
    // are immutable, so cardinality cannot change under it. A coalescing upsert
    // converges on a match key no database key backs; a resurrect or a cleared
    // end re-admits the row to the counted population its cardinality
    // constrains. A stated end can separate a required part from its whole.
    edgeBatchWritePlan([
      options?.coalesceUnchanged === true ? "edgeMatchKeyConvergence"
      : input.clearValidTo === true || options?.clearDeleted === true ?
        // A resurrection re-admits the row to its acyclic relation; a cleared
        // end does so only for a relation that counts open rows alone.
        edgeWriteFenceReason(
          ctx,
          input.identity.kind,
          options?.clearDeleted === true ?
            edgeAcyclic(ctx, input.identity.kind)
          : windowReopenReentersAcyclicRelation(ctx, input.identity.kind),
        )
      : undefined,
      edgeWindowEndFenceReason(ctx, input.identity.kind, input.validTo),
    ]),
    entry,
    async ({ session, target, lock, frame }) => {
      if (options?.coalesceUnchanged === true && !options.clearDeleted) {
        const existing =
          options.matchOn !== undefined && options.matchProps !== undefined ?
            await target.getEdge(ctx.graphId, input.id)
          : (options.coalesceCandidate ??
            (await target.getEdge(ctx.graphId, input.id)));
        if (existing !== undefined && existing.deleted_at === undefined) {
          assertEdgeIdentityMatches(
            input.id,
            input.identity,
            edgeIdentityFromRow(existing),
            "update",
          );
          if (
            options.matchOn !== undefined &&
            options.matchProps !== undefined
          ) {
            assertEdgeMatchKey(existing, options.matchOn, options.matchProps);
          }
          if (edgeUpsertCoalesces(ctx, existing, input)) {
            return { edge: rowToEdge(existing), wrote: false };
          }
        }
      }

      const edge = await performEdgeUpdateConverging(
        ctx,
        input,
        session,
        target,
        options,
        undefined,
        lock,
        frame,
      );
      return { edge, wrote: true };
    },
    {
      didWrite: (outcome) => outcome.wrote,
    },
  );
}

/**
 * Whether a coalescing upsert of `input` over the live row `existing` writes
 * nothing: the props it would persist equal the stored ones and it states no
 * window change. Read by the upsert itself and by a batch that decides, before
 * its first write, which of its upserts will write at all.
 */
function edgeUpsertCoalesces<G extends GraphDef>(
  ctx: EdgeOperationContext<G>,
  existing: BackendEdgeRow,
  input: UpsertUpdateEdgeInput,
): boolean {
  return shouldCoalesceUpsert(existing, input, () =>
    edgeUpsertDirtyCheck(
      ctx,
      existing.kind,
      existing.id,
      rowPropsToObject(existing.props),
      input.props,
    ),
  );
}

/**
 * Executes an edge update for upsert — bypasses the soft-delete check
 * and optionally clears `deleted_at`.
 */
export async function executeEdgeUpsertUpdate<G extends GraphDef>(
  ctx: EdgeOperationContext<G>,
  input: UpsertUpdateEdgeInput,
  entry: OperationEntry,
  options?: Readonly<{
    clearDeleted?: boolean;
    matchOn?: readonly string[];
    matchProps?: Record<string, unknown>;
    /** See {@link EdgeUpdateOptions}' `decidedCompositionWindows`. */
    decidedCompositionWindows?: CompositionWindowVerdict | undefined;
  }>,
): Promise<Edge> {
  const outcome = await executeEdgeUpsertUpdateWithOutcome(
    ctx,
    input,
    entry,
    options,
  );
  return outcome.edge;
}

/**
 * Executes an already-resolved set of edge upsert updates under one write plan.
 * The collection owns ordering and repeated-id resolution; this boundary keeps
 * the complete set under one graph fence and one write session.
 */
export async function executeEdgeResolvedMutationSet<G extends GraphDef>(
  ctx: EdgeOperationContext<G>,
  creates: readonly CreateEdgeInput[],
  updates: readonly EdgeUpsertUpdateBatchEntry[],
  entry: OperationEntry,
): Promise<
  ResolvedMutationSetAttempt<
    Readonly<{ created: readonly Edge[]; updated: readonly Edge[] }>
  >
> {
  const backend = operationEntryBackend(entry);
  if (creates.length === 0 || updates.length === 0) {
    return unsupportedResolvedMutationSet();
  }
  const firstUpdate = requireDefined(updates[0]);
  const executor = resolveAtomicEdgeResolvedMutationSetExecutor({
    backend,
    graph: ctx.graph,
    registry: ctx.registry,
    schemaVersion: ctx.schemaVersion,
    historyEnabled: ctx.historyEnabled,
    revisionTrackingEnabled: ctx.revisionTrackingEnabled,
    kind: firstUpdate.input.identity.kind,
    creates,
    updateCount: updates.length,
  });
  if (executor === undefined) return unsupportedResolvedMutationSet();
  const ids = new Set([
    ...creates.map((input) => requireDefined(input.id)),
    ...updates.map((entry) => entry.input.id),
  ]);
  if (ids.size !== creates.length + updates.length) {
    return unsupportedResolvedMutationSet();
  }
  if (
    updates.some(
      (entry) =>
        entry.clearDeleted ||
        entry.existing === undefined ||
        entry.input.validFrom !== undefined ||
        entry.input.validTo !== undefined ||
        entry.input.clearValidTo === true,
    )
  ) {
    return unsupportedResolvedMutationSet();
  }

  // The eligibility owner above excludes every edge kind that can owe a
  // cardinality claim. Preparation normalizes that proven shape; a claim here
  // is contradictory evidence between the classifier and claim planner, not a
  // late unsupported verdict that may silently enter another execution path.
  assertBatchSuppliedEdgeIds(creates);
  const preparation = await prepareAtomicEdgeBatchCreates(
    ctx,
    creates,
    backend,
    { suppliedIdsVerifiedAbsent: true },
  );
  if (preparation.claims.length > 0) {
    throw new CompilerInvariantError(
      "An eligible resolved edge mutation set produced unsupported cardinality claims.",
    );
  }
  const createParams = preparation.preparedCreates.map(
    (prepared) => prepared.insertParams,
  );
  const resolvedUpdates = updates.map((entry) => {
    const existing = requireDefined(entry.existing);
    assertEdgeIdentityMatches(
      entry.input.id,
      entry.input.identity,
      edgeIdentityFromRow(existing),
      "update",
    );
    const { validatedProps } = resolveEdgeUpdateProps(
      ctx,
      existing,
      entry.input.props,
    );
    return { existing, props: validatedProps };
  });
  const result = await withAlreadyExistsTranslation("edge", async () => {
    try {
      return await executor({
        kind: "resolved-set",
        creates: createParams,
        updates: resolvedUpdates,
        schemaFence: {
          graphId: ctx.graphId,
          expectedVersion: requireDefined(ctx.schemaVersion),
        },
      });
    } catch (error) {
      if (error instanceof AtomicEdgeBatchEndpointRefusalError) {
        await diagnoseAtomicEdgeBatchEndpointRefusal(
          ctx,
          creates,
          backend,
          error.cause,
        );
      }
      throw reportAtomicProgramFailure(backend, "edge.bulkUpsertById", error);
    }
  });
  if (result.created.length === 0 && result.updated.length === 0) {
    await diagnoseFusedSchemaFenceNoRow(ctx, backend);
    throw new ResolvedMutationSetMoved("edge", executor);
  }
  if (
    result.created.length !== creates.length ||
    result.updated.length !== updates.length
  ) {
    throw new CompilerInvariantError(
      "Atomic resolved edge mutation set returned a partial result.",
    );
  }
  memoizeLeasedSchemaFence(ctx, entry);
  const createdById = new Map(result.created.map((row) => [row.id, row]));
  const updatedById = new Map(result.updated.map((row) => [row.id, row]));
  return appliedResolvedMutationSet({
    created: creates.map((input) =>
      rowToEdge(requireDefined(createdById.get(requireDefined(input.id)))),
    ),
    updated: updates.map((entry) =>
      rowToEdge(requireDefined(updatedById.get(entry.input.id))),
    ),
  });
}

export async function executeEdgeUpsertUpdateBatch<G extends GraphDef>(
  ctx: EdgeOperationContext<G>,
  entries: readonly EdgeUpsertUpdateBatchEntry[],
  entry: OperationEntry,
): Promise<readonly Edge[]> {
  const backend = operationEntryBackend(entry);
  if (entries.length === 0) return [];
  for (const entry of entries) {
    if (entry.input.clearValidTo === true) {
      assertClearValidToSupported(backend, "edge");
    }
  }

  const first = requireDefined(entries[0]);
  const distinctIds = new Set(entries.map((entry) => entry.input.id));
  const atomicExecutor = resolveAtomicEdgeUpdateExecutor(ctx, entries, backend);
  const needsConstraintFence = entries.some(
    (entry) => entry.clearDeleted || entry.input.clearValidTo === true,
  );
  const needsAcyclicityFence = entries.some((entry) =>
    entry.clearDeleted ?
      edgeAcyclic(ctx, entry.input.identity.kind)
    : entry.input.clearValidTo === true &&
      windowReopenReentersAcyclicRelation(ctx, entry.input.identity.kind),
  );
  return runWritePlanPreferringProgram(
    ctx,
    { entry, opContext: undefined },
    atomicExecutor === undefined ? undefined : (
      () =>
        executeAtomicEdgeResolvedUpdates(ctx, entries, entry, atomicExecutor)
    ),
    edgeBatchWritePlan([
      needsConstraintFence ?
        edgeWriteFenceReason(
          ctx,
          first.input.identity.kind,
          needsAcyclicityFence,
        )
      : undefined,
      ...entries.map((entry) =>
        edgeWindowEndFenceReason(
          ctx,
          entry.input.identity.kind,
          entry.input.validTo,
        ),
      ),
    ]),
    async ({ session, target, lock, frame }) => {
      // The set's planning read. One entry that may lock an endpoint keeps the
      // whole set from holding edge rows first (`edgePlanningReadMode`).
      const resolvedRows =
        target.capabilities.execution.interactiveTransactions ?
          await readEdgePlanningRows(
            target,
            ctx.batchPointRead,
            ctx.graphId,
            [...distinctIds],
            (
              entries.every(
                (entry) => edgePlanningReadMode(entry.input, entry) === "hold",
              )
            ) ?
              "hold"
            : "without-row-lock",
          )
        : undefined;
      await assertResurrectionsAcyclic(ctx, target, lock, entries);
      return writeEdgeUpdateSet(
        ctx,
        entries,
        session,
        target,
        lock,
        resolvedRows,
        frame,
      );
    },
    { didWrite: writeResultAlwaysChanges },
  );
}

async function executeAtomicEdgeResolvedUpdates<G extends GraphDef>(
  ctx: EdgeOperationContext<G>,
  entries: readonly EdgeUpsertUpdateBatchEntry[],
  entry: OperationEntry,
  atomicExecutor: AtomicEdgeResolvedUpdateBatchExecutor,
): Promise<readonly Edge[]> {
  const backend = operationEntryBackend(entry);
  const maxAttempts = atomicResolvedUpdateAttemptBudget(
    backend,
    entries.length,
    EDGE_UPDATE_ATTEMPTS,
  );
  const first = requireDefined(entries[0]);
  const distinctIds = new Set(entries.map((entry) => entry.input.id));
  const supplied = entries.flatMap((entry) =>
    entry.existing === undefined ? [] : [entry.existing],
  );
  const fetched =
    supplied.length === entries.length ?
      undefined
    : await getEdgeRowsByIds(backend, ctx.batchPointRead, ctx.graphId, [
        ...distinctIds,
      ]);
  let existing = fetched === undefined ? supplied : [...fetched.values()];
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const byId = new Map(existing.map((row) => [row.id, row]));
    const missing = entries.find((entry) => {
      const row = byId.get(entry.input.id);
      return row === undefined || row.deleted_at !== undefined;
    });
    if (missing !== undefined) {
      // This update-only partition was resolved from live rows. Once a
      // refreshed preimage is absent or tombstoned, the requested update
      // target no longer exists; do not reinterpret it as a create or fall
      // through to a transactionless portable write.
      throw new EdgeNotFoundError(first.input.identity.kind, missing.input.id);
    }
    const resolved = entries.map((entry) => {
      const row = requireDefined(byId.get(entry.input.id));
      assertEdgeIdentityMatches(
        entry.input.id,
        entry.input.identity,
        edgeIdentityFromRow(row),
        "update",
      );
      const { validatedProps } = resolveEdgeUpdateProps(
        ctx,
        row,
        entry.input.props,
      );
      return { existing: row, props: validatedProps };
    });
    const rows = await atomicExecutor({
      entries: resolved,
      schemaFence: {
        graphId: ctx.graphId,
        expectedVersion: requireDefined(ctx.schemaVersion),
      },
    });
    if (rows.length === entries.length) {
      memoizeLeasedSchemaFence(ctx, entry);
      const returned = new Map(rows.map((row) => [row.id, row]));
      return entries.map((entry) =>
        rowToEdge(requireDefined(returned.get(entry.input.id))),
      );
    }
    if (rows.length > 0) {
      throw new CompilerInvariantError(
        "Atomic resolved edge update returned a partial result.",
        { expected: entries.length, actual: rows.length },
      );
    }
    // The write plan takes the schema fence itself, so a stale schema is
    // diagnosed there when the operation goes on in a transaction.
    if (attempt === maxAttempts) requireTransactionForContendedUpdate(backend);
    await diagnoseFusedSchemaFenceNoRow(ctx, backend);
    if (attempt === maxAttempts) {
      throw new DatabaseOperationError(
        `Atomic edge update could not be applied to stable rows after ${maxAttempts} attempts.`,
        {
          operation: "update",
          entity: "edge",
          attempted: entries.map((entry) => ({
            kind: entry.input.identity.kind,
            id: entry.input.id,
          })),
        },
      );
    }
    const refreshed = await getEdgeRowsByIds(
      backend,
      ctx.batchPointRead,
      ctx.graphId,
      [...distinctIds],
    );
    existing = [...refreshed.values()];
  }
  throw new CompilerInvariantError(
    "Atomic resolved edge update exhausted its retry loop.",
  );
}

/**
 * The row a single edge delete's detach verdict
 * (`assertCompositionExistencePreserved`) is judged from.
 *
 * The gate row was read before the frame took the fence, so for a kind whose
 * detach decides required-part existence
 * ({@link file://../constraints.ts edgeDetachNeedsConstraintFence}) it can be
 * stale by the time the fence is held: a concurrent writer may have reopened
 * an ended window and restored the part in between. That row is re-read on the
 * frame's own target. Every other kind's delete decides nothing from the row,
 * and keeps the gate. A row gone, or now holding another kind under the id,
 * answers `undefined`: the delete then matches no row of `expectedKind` and
 * detaches nothing.
 */
async function readEdgeDetachVerdictRow<G extends GraphDef>(
  ctx: EdgeOperationContext<G>,
  target: WriteTarget,
  gate: BackendEdgeRow,
  expectedKind: string,
): Promise<BackendEdgeRow | undefined> {
  if (
    edgeDetachNeedsConstraintFence(ctx.registry, expectedKind) === undefined
  ) {
    return gate;
  }
  const current = await target.getEdge(ctx.graphId, gate.id);
  return current?.kind === expectedKind ? current : undefined;
}

/**
 * Executes an edge delete operation.
 */
export async function executeEdgeDelete<G extends GraphDef>(
  ctx: EdgeOperationContext<G>,
  expectedKind: string,
  id: string,
  entry: OperationEntry,
): Promise<void> {
  const backend = operationEntryBackend(entry);
  // Gate outside execution so an absent/tombstoned edge never fires hooks or
  // submits a write; the gate row also supplies and verifies the hook kind.
  // Eligible deletes then carry that kind into one atomic program. Other
  // shapes retain the ordinary transaction path.
  const gate = await backend.getEdge(ctx.graphId, id);
  if (!gate) return;
  assertEdgeIdentityMatches(
    id,
    { kind: expectedKind },
    edgeIdentityFromRow(gate),
    "delete",
  );
  if (gate.deleted_at) return;

  const opContext = ctx.createOperationContext("delete", "edge", gate.kind, id);

  const atomicExecutor = resolveAtomicEdgeDeleteBatchExecutor({
    backend,
    graph: ctx.graph,
    registry: ctx.registry,
    expectedKind,
    ids: [id],
    schemaVersion: ctx.schemaVersion,
    historyEnabled: ctx.historyEnabled,
    revisionTrackingEnabled: ctx.revisionTrackingEnabled,
  });
  if (atomicExecutor !== undefined) {
    await runAtomicProgramWithHooks(
      ctx,
      opContext,
      () =>
        executeAtomicEdgeDeletes(
          ctx,
          expectedKind,
          [id],
          backend,
          atomicExecutor,
        ),
      (affectedCount) => affectedCount > 0,
    );
    return;
  }

  // A soft delete decides nothing a concurrent write could invalidate —
  // except whether it separates a live required part from its whole.
  const detachFence = edgeDetachNeedsConstraintFence(
    ctx.registry,
    expectedKind,
  );
  const recordedAutocommit = recordedAutocommitForEdgeDelete({
    backend,
    schemaVersion: ctx.schemaVersion,
    historyEnabled: ctx.historyEnabled,
    detaches: detachFence !== undefined,
  });
  return executeWriteProgram(
    ctx,
    recordedAutocommit === undefined ?
      { kind: "managed", entry, opContext }
    : {
        kind: "autocommit",
        entry: recordedAutocommit.root,
        transactional: entry,
        opContext,
      },
    edgeWritePlan(detachFence),
    async ({ session, target, lock, frame, transactionMode }) => {
      if (recordedAutocommit !== undefined && transactionMode === "none") {
        const retired = await session.retireRecordedEdge(
          gate,
          {
            graphId: ctx.graphId,
            expectedVersion: requireDefined(ctx.schemaVersion),
          },
          recordedAutocommit,
        );
        // A row that has changed since the gate is left to a transaction.
        if (retired === undefined) {
          throw new AutocommitWriteRequiresTransaction();
        }
        memoizeLeasedSchemaFence(ctx, frame);
        return;
      }
      // The statement found the edge changed. When it is gone there is nothing
      // to delete, and deleting nothing would still record a revision. The row
      // is held, so what is found here is what the DELETE meets.
      if (recordedAutocommit !== undefined) {
        const { row: current } = await readEdgePlanningRow(
          target,
          ctx.graphId,
          id,
          "hold",
        );
        if (
          current?.kind !== expectedKind ||
          current.deleted_at !== undefined
        ) {
          return;
        }
      }
      // The DELETE itself carries no in-transaction re-read: a concurrent
      // writer that tombstones this edge, or hard-deletes it and recreates
      // the id under another kind, leaves it matching zero rows. Only the
      // detach verdict reads the row again, and only where it decides.
      const judged = await readEdgeDetachVerdictRow(
        ctx,
        target,
        gate,
        expectedKind,
      );
      if (judged !== undefined) {
        await assertCompositionExistencePreserved(
          { graphId: ctx.graphId, registry: ctx.registry, lock },
          judged,
          target,
        );
      }
      await session.retireEdge({ id, kind: expectedKind });
    },
    undefined,
  );
}

/**
 * Soft-deletes a batch without per-item operation hooks.
 *
 * The edge kind is checked from the authoritative row inside the transaction;
 * accepting an ID owned by another collection would violate collection
 * isolation even though edge IDs are graph-global.
 */
export async function executeEdgeDeleteBatch<G extends GraphDef>(
  ctx: EdgeOperationContext<G>,
  expectedKind: string,
  ids: readonly string[],
  entry: OperationEntry,
): Promise<void> {
  const backend = operationEntryBackend(entry);
  const atomicExecutor = resolveAtomicEdgeDeleteBatchExecutor({
    backend,
    graph: ctx.graph,
    registry: ctx.registry,
    expectedKind,
    ids,
    schemaVersion: ctx.schemaVersion,
    historyEnabled: ctx.historyEnabled,
    revisionTrackingEnabled: ctx.revisionTrackingEnabled,
  });
  if (atomicExecutor !== undefined) {
    await executeAtomicEdgeDeletes(
      ctx,
      expectedKind,
      ids,
      backend,
      atomicExecutor,
    );
    return;
  }

  await runWritePlan(
    ctx,
    edgeWritePlan(edgeDetachNeedsConstraintFence(ctx.registry, expectedKind)),
    entry,
    async ({ session, target, lock }) => {
      const rowsById = await getEdgeRowsByIds(
        target,
        ctx.batchPointRead,
        ctx.graphId,
        ids,
      );
      const retirements: { id: string; kind: string }[] = [];
      const scheduledIds = new Set<string>();
      for (const id of ids) {
        const current = rowsById.get(id);
        if (!current) continue;
        assertEdgeIdentityMatches(
          id,
          { kind: expectedKind },
          edgeIdentityFromRow(current),
          "delete",
        );
        if (current.deleted_at) continue;
        if (scheduledIds.has(id)) continue;
        scheduledIds.add(id);
        // Per member — see `executeEdgeDelete`'s identical check.
        await assertCompositionExistencePreserved(
          { graphId: ctx.graphId, registry: ctx.registry, lock },
          current,
          target,
        );
        retirements.push({ id, kind: expectedKind });
      }
      // Resolution and execution share the same transaction target. The batch
      // read is the identity gate; update operations cannot change an edge's
      // kind or id, so the id-keyed batch update applies exactly that closed
      // set while preserving the former absent/tombstoned skip semantics.
      await session.retireEdges(retirements);
      return retirements.length;
    },
    { didWrite: (affectedCount) => affectedCount > 0 },
  );
}

async function executeAtomicEdgeDeletes<G extends GraphDef>(
  ctx: EdgeOperationContext<G>,
  expectedKind: string,
  ids: readonly string[],
  backend: StatementBackend,
  atomicExecutor: AtomicEdgeDeleteBatchExecutor,
): Promise<number> {
  try {
    const result = await atomicExecutor({
      graphId: ctx.graphId,
      expectedKind,
      ids,
      schemaFence: {
        graphId: ctx.graphId,
        expectedVersion: requireDefined(ctx.schemaVersion),
      },
    });
    await assertAtomicDeleteSchemaFenceMatched(
      result.schemaFenceMatched,
      ctx,
      backend,
      "edge",
    );
    return result.affectedCount;
  } catch (error) {
    if (!(error instanceof AtomicEdgeDeleteIdentityRefusalError)) throw error;
    const rowsById = await getEdgeRowsByIds(
      backend,
      ctx.batchPointRead,
      ctx.graphId,
      ids,
    );
    for (const id of ids) {
      const current = rowsById.get(id);
      if (current === undefined) continue;
      assertEdgeIdentityMatches(
        id,
        { kind: expectedKind },
        edgeIdentityFromRow(current),
        "delete",
      );
    }
    throw new DatabaseOperationError(
      "Atomic edge delete refused an identity mismatch, but no current " +
        "foreign collection row could be diagnosed. The row identity may " +
        "have changed concurrently after the atomic program aborted.",
      { operation: "delete", entity: "edge" },
      { cause: error.cause },
    );
  }
}

/**
 * Executes an edge hard delete operation (permanent removal).
 *
 * Unlike soft delete, this permanently removes the edge from the database.
 */
export async function executeEdgeHardDelete<G extends GraphDef>(
  ctx: EdgeOperationContext<G>,
  expectedKind: string,
  id: string,
  entry: OperationEntry,
): Promise<void> {
  const backend = operationEntryBackend(entry);
  // Gate outside the transaction so an absent edge never opens an empty one;
  // hooks wrap the transaction (see executeEdgeDelete).
  const gate = await backend.getEdge(ctx.graphId, id);
  if (!gate) return;
  assertEdgeIdentityMatches(
    id,
    { kind: expectedKind },
    edgeIdentityFromRow(gate),
    "hardDelete",
  );

  const opContext = ctx.createOperationContext("delete", "edge", gate.kind, id);

  return runHookedWritePlan(
    ctx,
    opContext,
    edgeWritePlan(edgeDetachNeedsConstraintFence(ctx.registry, expectedKind)),
    entry,
    async ({ session, target, lock, transactionMode }) => {
      const holdsCardinalityClaim = edgeHardDeleteReleasesClaim(
        ctx,
        expectedKind,
      );
      if (transactionMode === "none" && holdsCardinalityClaim) {
        throw new UnsupportedBackendCapabilityError(
          "edge.hardDelete",
          "interactive transactions",
          { kind: expectedKind, graphId: ctx.graphId },
        );
      }
      // See executeEdgeDelete's identical check.
      const judged = await readEdgeDetachVerdictRow(
        ctx,
        target,
        gate,
        expectedKind,
      );
      if (judged !== undefined) {
        await assertCompositionExistencePreserved(
          { graphId: ctx.graphId, registry: ctx.registry, lock },
          judged,
          target,
        );
      }
      // No in-transaction re-read: see executeEdgeDelete. The DELETE carries the
      // expected kind, so an id concurrently re-pointed at another kind's edge
      // matches zero rows instead of destroying that other edge.
      await session.purgeEdge({
        id,
        kind: expectedKind,
        holdsCardinalityClaim,
      });
    },
  );
}

/**
 * Whether hard-deleting an edge of `kind` owes a claim release.
 *
 * Housekeeping, not a fence: a hard-deleted edge's claim is already takeable —
 * its liveness predicate reads a row that no longer exists — so dropping the
 * claim row only keeps the relation from growing by one row per hard-deleted
 * constrained edge. An unconstrained kind holds no claim and pays no statement
 * for one, the same rule its create follows.
 */
function edgeHardDeleteReleasesClaim<G extends GraphDef>(
  ctx: EdgeOperationContext<G>,
  kind: string,
): boolean {
  return edgeKindOwesAnyClaim(
    ctx.registry,
    edgeCardinalityDeclarations(ctx, kind),
    kind,
  );
}

/**
 * Hard-deletes a batch of one collection's edges as ONE write frame: exactly
 * the state {@link executeEdgeHardDelete} leaves when called once per id
 * inside one transaction, without per-item operation hooks.
 *
 * Resolution happens before any write, on the frame's own target: the batch
 * point read is the identity gate (absent ids are skipped; an id owned by
 * another edge kind refuses the whole batch with the same
 * `EDGE_IDENTITY_MISMATCH` refusal), and each resolved row is judged by the
 * required-part existence check single `hardDelete` applies. Only then does
 * the resolved set reach the backend, as one kind-asserting statement per
 * bind-budget chunk, so a refusal anywhere leaves nothing deleted and an id
 * concurrently re-pointed at another kind matches zero rows.
 *
 * The one per-row statement left is that existence check's part read, and it
 * is paid only for a composition edge kind whose part kind is `"required"` and
 * only for a row that still attaches its part.
 */
export async function executeEdgeHardDeleteBatch<G extends GraphDef>(
  ctx: EdgeOperationContext<G>,
  expectedKind: string,
  ids: readonly string[],
  entry: OperationEntry,
): Promise<void> {
  // Reserve an eligible savepoint unit before the gate read.
  await runFrameWriteCall(ctx, entry, () =>
    hardDeleteEdgeBatch(ctx, expectedKind, ids, entry),
  );
}

/** {@link executeEdgeHardDeleteBatch} once its unit is held. */
async function hardDeleteEdgeBatch<G extends GraphDef>(
  ctx: EdgeOperationContext<G>,
  expectedKind: string,
  ids: readonly string[],
  entry: OperationEntry,
): Promise<void> {
  const holdsCardinalityClaim = edgeHardDeleteReleasesClaim(ctx, expectedKind);
  await runWritePlan(
    ctx,
    edgeWritePlan(edgeDetachNeedsConstraintFence(ctx.registry, expectedKind)),
    entry,
    async ({
      session,
      target,
      lock,
      transactionMode,
      frame,
      revisionAdvance,
    }) => {
      const rowsById = await getEdgeRowsByIds(
        target,
        ctx.batchPointRead,
        ctx.graphId,
        ids,
      );
      const purges: EdgeHardDeleteWork[] = [];
      const scheduledIds = new Set<string>();
      for (const id of ids) {
        const current = rowsById.get(id);
        if (!current) continue;
        assertEdgeIdentityMatches(
          id,
          { kind: expectedKind },
          edgeIdentityFromRow(current),
          "hardDelete",
        );
        if (scheduledIds.has(id)) continue;
        scheduledIds.add(id);
        await assertCompositionExistencePreserved(
          { graphId: ctx.graphId, registry: ctx.registry, lock },
          current,
          target,
        );
        purges.push({ id, kind: expectedKind, holdsCardinalityClaim });
      }
      // Every refusal is behind us; what is left is the rows and their claim
      // releases, which a caller catching a failure among them inside its own
      // transaction must not keep half of.
      if (purges.length === 0) return 0;
      const onlyPurge = purges[0];
      if (
        transactionMode === "none" &&
        purges.length === 1 &&
        onlyPurge !== undefined &&
        !holdsCardinalityClaim &&
        !ctx.revisionTrackingEnabled
      ) {
        await session.purgeEdge(onlyPurge);
        return 1;
      }
      await runBulkHardDeleteWrites(
        ctx,
        frame,
        transactionMode,
        "edge.bulkHardDelete",
        expectedKind,
        async () => {
          await session.purgeEdges(purges);
          await revisionAdvance?.();
        },
      );
      return purges.length;
    },
    {
      advanceRevisionInsideUnit: true,
      didWrite: (affectedCount) => affectedCount > 0,
    },
  );
}

// ============================================================
// Get-Or-Create Operations
// ============================================================

/**
 * Validates that all `matchOn` fields exist in the edge schema shape.
 * Throws a ValidationError for invalid fields.
 */
function validateMatchOnFields(
  schema: unknown,
  matchOn: readonly string[],
  edgeKind: string,
): void {
  if (matchOn.length === 0) return;
  const shape = objectSchemaShape(schema);
  if (shape === undefined) {
    throw new ValidationError(
      `Edge kind "${edgeKind}" has no schema shape to validate matchOn fields against`,
      {
        kind: edgeKind,
        operation: "create",
        issues: matchOn.map((field) => ({
          path: field,
          message: `Field "${field}" does not exist in edge schema`,
        })),
      },
    );
  }

  const invalidFields = matchOn.filter((field) => !hasOwnKey(shape, field));
  if (invalidFields.length > 0) {
    throw new ValidationError(
      `Invalid matchOn fields for edge kind "${edgeKind}": ${invalidFields.join(", ")}`,
      {
        kind: edgeKind,
        operation: "create",
        issues: invalidFields.map((field) => ({
          path: field,
          message: `Field "${field}" does not exist in edge schema`,
        })),
      },
    );
  }
}

/** Resolves the one match-field set an edge kind is allowed to converge on. */
function resolveEdgeMatchFields(
  edgeKind: string,
  declared: readonly string[] | undefined,
  requested: readonly string[] | undefined,
): readonly string[] {
  if (declared === undefined) return requested ?? [];
  if (requested === undefined) return declared;
  const canonicalRequested = [...requested].toSorted();
  if (
    canonicalRequested.length === declared.length &&
    canonicalRequested.every((field, index) => field === declared[index])
  ) {
    return declared;
  }
  throw new ConfigurationError(
    `Edge kind "${edgeKind}" declares match identity fields [${declared.join(", ")}], but getOrCreateByEndpoints requested [${canonicalRequested.join(", ")}].`,
    { edgeKind, declared, requested: canonicalRequested },
  );
}

/**
 * Endpoint-only key for grouping findEdgesByKind queries.
 */
function buildEndpointPairKey(
  fromKind: string,
  fromId: string,
  toKind: string,
  toId: string,
): string {
  return encodeTupleKey([fromKind, fromId, toKind, toId]);
}

type EdgeMatch = Readonly<{
  liveRow: BackendEdgeRow | undefined;
  deletedRow: BackendEdgeRow | undefined;
}>;

/**
 * Finds the best matching edge from candidate rows.
 * Partitions into live vs deleted; prefers live.
 */
function findMatchingEdge(
  rows: readonly BackendEdgeRow[],
  matchOn: readonly string[],
  inputProps: Record<string, unknown>,
): EdgeMatch {
  let liveRow: BackendEdgeRow | undefined;
  let deletedRow: BackendEdgeRow | undefined;

  for (const row of rows) {
    if (matchOn.length > 0) {
      const rowProps = rowPropsToObject(row.props);
      const matches = matchOn.every(
        (field) =>
          canonicalPersistedJsonValue(readOwnProperty(rowProps, field)) ===
          canonicalPersistedJsonValue(readOwnProperty(inputProps, field)),
      );
      if (!matches) continue;
    }

    if (row.deleted_at === undefined) {
      liveRow ??= row;
    } else {
      deletedRow ??= row;
    }

    if (liveRow !== undefined) break;
  }

  return { liveRow, deletedRow };
}

/** Rechecks a dispatcher-selected row against the authoritative match key. */
function assertEdgeMatchKey(
  row: BackendEdgeRow,
  matchOn: readonly string[],
  matchProps: Record<string, unknown>,
): void {
  const match = findMatchingEdge([row], matchOn, matchProps);
  if (match.liveRow === undefined && match.deletedRow === undefined) {
    throw new EdgeMatchKeyMoved(row.kind, row.id);
  }
}

/**
 * Executes a single findByEndpoints operation.
 *
 * Looks up an edge by endpoints and optional matchOn fields, honoring the
 * temporal coordinate in `options` (mode / asOf / excludeDeleted) the same way
 * `findFrom` / `findTo` do. Returns the matching edge, or undefined. By default
 * soft-deleted and out-of-window edges are excluded; under `includeTombstones`
 * (excludeDeleted = false) a soft-deleted edge can be returned.
 */
export async function executeEdgeFindByEndpoints<G extends GraphDef>(
  ctx: EdgeOperationContext<G>,
  kind: string,
  fromKind: string,
  fromId: string,
  toKind: string,
  toId: string,
  backend: GraphReadBackend,
  options?: Readonly<{
    matchOn?: readonly string[];
    props?: Record<string, unknown>;
    excludeDeleted?: boolean;
    temporalMode?: TemporalMode;
    asOf?: string;
  }>,
): Promise<Edge | undefined> {
  const matchOn = options?.matchOn ?? [];
  // The caller's props, unvalidated: rendered here (each `Date` as the text
  // of its instant, read once) as a write stores them, so the match compares
  // what a row holds and no `Date` is serialised through a method of its own.
  const matchProps = normalizePersistedEdgeMatchProps(
    storedRendering(options?.props ?? {}) as Record<string, unknown>,
  );

  const registration = getEdgeRegistration(ctx.graph, kind);
  const edgeKind = registration.type;

  if (matchOn.length > 0) {
    validateMatchOnFields(edgeKind.schema, matchOn, kind);
  }

  const candidateRows = await backend.findEdgesByKind({
    graphId: ctx.graphId,
    kind,
    fromKind,
    fromId,
    toKind,
    toId,
    excludeDeleted: options?.excludeDeleted ?? true,
    ...(options?.temporalMode !== undefined && {
      temporalMode: options.temporalMode,
    }),
    ...(options?.asOf !== undefined && { asOf: options.asOf }),
  });

  if (candidateRows.length === 0) return undefined;

  if (matchOn.length === 0) return rowToEdge(requireDefined(candidateRows[0]));

  const { liveRow } = findMatchingEdge(candidateRows, matchOn, matchProps);
  return liveRow === undefined ? undefined : rowToEdge(liveRow);
}

function defersEndpointWindowOrdering(
  ifExists: IfExistsMode,
  onImmutableLowerBound: "preserve" | "refuse" | undefined,
): boolean {
  return (
    ifExists === "update" && preservesImmutableLowerBound(onImmutableLowerBound)
  );
}

/** Refuses a clear request on the endpoint mode whose matched-row contract is read-only. */
function assertEndpointClearCanApply(
  ifExists: IfExistsMode,
  clearValidTo: true | undefined,
  kind: string,
): void {
  if (ifExists !== "return" || clearValidTo !== true) return;
  throw new ConfigurationError(
    `clearValidTo requires ifExists: "update" for getOrCreateByEndpoints on edge kind "${kind}"; ifExists: "return" never mutates a matching edge.`,
    {
      code: "CLEAR_VALID_TO_REQUIRES_UPDATE",
      kind,
      ifExists,
    },
  );
}

/**
 * Executes a single getOrCreateByEndpoints operation.
 */
export async function executeEdgeGetOrCreateByEndpoints<G extends GraphDef>(
  ctx: EdgeOperationContext<G>,
  kind: string,
  fromKind: string,
  fromId: string,
  toKind: string,
  toId: string,
  props: Record<string, unknown>,
  entry: OperationEntry,
  options?: Readonly<{
    matchOn?: readonly string[];
    ifExists?: IfExistsMode;
    validFrom?: string | null;
    validTo?: string;
    clearValidTo?: true;
    onImmutableLowerBound?: "preserve" | "refuse";
  }>,
): Promise<Readonly<{ edge: Edge; action: GetOrCreateAction }>> {
  const backend = operationEntryBackend(entry);
  const ifExists = options?.ifExists ?? "return";

  const registration = getEdgeRegistration(ctx.graph, kind);
  const edgeKind = registration.type;
  const matchOn = resolveEdgeMatchFields(
    kind,
    registration.matchIdentity?.fields,
    options?.matchOn,
  );

  assertValidityEndMutation(options ?? {}, { entityType: "edge", kind });
  if (options?.clearValidTo === true) {
    assertClearValidToSupported(backend, "edge");
  }

  // Validate props
  // `updateProps` is what the create and update legs below take: the caller's
  // own input, because each parses what it is given through the kind's schema
  // (a transform of this parse's output would be applied twice) and stores its
  // own rendering. Match keys take the stored rendering.
  const { stored: validatedProps, output } = parseStoredEdgeProps(
    edgeKind.schema,
    props,
    { kind, operation: "create" },
  );
  const updateProps = patchFromCreateInput(props, output);
  const matchProps = normalizePersistedEdgeMatchProps(validatedProps);

  // Validate matchOn fields
  validateMatchOnFields(edgeKind.schema, matchOn, kind);

  // Canonical form is validated before the read probe so malformed input is
  // always refused. Strict writes and return-mode calls also judge the stated
  // pair here. A preserve-mode update defers ordering until its write leg has
  // resolved whether it will create/resurrect (and apply the stated start) or
  // update a live row (and retain the stored start).
  const validFrom = validateStatedValidityLowerBound(
    options?.validFrom,
    "validFrom",
  );
  const validTo = validateOptionalCanonicalIsoDate(options?.validTo, "validTo");
  if (!defersEndpointWindowOrdering(ifExists, options?.onImmutableLowerBound)) {
    assertOrderedValidityWindow(
      `${kind} edge between ${fromKind} "${fromId}" and ${toKind} "${toId}"`,
      validFrom,
      validTo,
    );
  }

  const findCandidates = async (
    target: StatementBackend,
  ): Promise<readonly BackendEdgeRow[]> =>
    target.findEdgesByKind({
      graphId: ctx.graphId,
      kind,
      fromKind,
      fromId,
      toKind,
      toId,
      excludeDeleted: false,
      temporalMode: "includeTombstones",
    });

  async function findCandidatesInTransaction(): Promise<
    readonly BackendEdgeRow[]
  > {
    return runInWriteEntryTransaction(
      entry,
      (frame) => findCandidates(operationEntryBackend(frame)),
      readOptionsForTransactionOpen(backend, { accessMode: "read_only" }),
    );
  }

  // The return-mode probe is also the dispatcher read for a create. Retain its
  // result, including whether it came from a transaction, so a stale positive
  // disproved by the authoritative read does not repeat either lookup before
  // the create transaction performs its own convergence check.
  let initialCandidateRead:
    | Readonly<{
        rows: readonly BackendEdgeRow[];
        authoritative: boolean;
      }>
    | undefined;

  // A root read is only a dispatcher hint. Confirm a positive result through
  // the transaction target before returning it; a cache may replay a stale
  // positive just as it may replay a stale empty result.
  if (ifExists === "return" && registration.matchIdentity === undefined) {
    const probeRows = await findCandidates(backend);
    const { liveRow: probedLiveRow, deletedRow: probedDeletedRow } =
      findMatchingEdge(probeRows, matchOn, matchProps);
    if (probedLiveRow !== undefined) {
      const currentRows = await findCandidatesInTransaction();
      const { liveRow: currentLiveRow } = findMatchingEdge(
        currentRows,
        matchOn,
        matchProps,
      );
      if (currentLiveRow !== undefined) {
        assertEndpointClearCanApply(ifExists, options?.clearValidTo, kind);
        return { edge: rowToEdge(currentLiveRow), action: "found" };
      }
      initialCandidateRead = {
        rows: currentRows,
        authoritative: true,
      };
    } else if (probedDeletedRow === undefined) {
      initialCandidateRead = {
        rows: probeRows,
        authoritative: false,
      };
    }
  }

  // No enclosing transaction: each write leg opens its own (hooked, for the
  // create leg) transaction. An outer transaction here would make the nested
  // operation run directly inside it and fire its success hooks before THIS
  // wrapper's COMMIT — the durability contract hooks promise would be false.
  //
  // The lookup below is therefore only a DISPATCHER: it chooses a leg, and the
  // two legs that DERIVE a verdict re-derive it under the per-graph fence their
  // transaction holds. The create leg runs the convergence command inside
  // that transaction (`convergeOn`) and aborts rather than inserting a second
  // edge for a match key a competitor just claimed; the resurrect leg re-checks
  // cardinality in-transaction. The `found` leg writes nothing and derives
  // nothing, and the `updated` leg writes to an id it resolved here — its
  // in-transaction re-read and its endpoint-predicated UPDATE are what make
  // that write land on the row this lookup meant, not a re-derivation of the
  // dispatcher's choice.
  async function resolveMatchedRow(
    matchedRow: BackendEdgeRow,
    isDeleted: boolean,
  ): Promise<Readonly<{ edge: Edge; action: GetOrCreateAction }>> {
    if (!isDeleted) {
      if (ifExists === "return") {
        assertEndpointClearCanApply(ifExists, options?.clearValidTo, kind);
        return { edge: rowToEdge(matchedRow), action: "found" };
      }
      const outcome = await executeEdgeUpsertUpdateWithOutcome(
        ctx,
        {
          id: matchedRow.id,
          identity: { kind, fromKind, fromId, toKind, toId },
          props: updateProps,
          ...(validFrom !== undefined && { validFrom }),
          ...(validTo !== undefined && { validTo }),
          ...(options?.clearValidTo === true && {
            clearValidTo: true as const,
          }),
          ...(options?.onImmutableLowerBound !== undefined && {
            onImmutableLowerBound: options.onImmutableLowerBound,
          }),
        },
        entry,
        {
          coalesceUnchanged:
            ctx.coalesceUnchangedUpsertsEnabled &&
            shouldCoalesceUpsert(matchedRow, options, () =>
              edgeUpsertDirtyCheck(
                ctx,
                matchedRow.kind,
                matchedRow.id,
                rowPropsToObject(matchedRow.props),
                updateProps,
              ),
            ),
          matchOn,
          matchProps,
        },
      );
      return {
        edge: outcome.edge,
        action: outcome.wrote ? "updated" : "found",
      };
    }

    const edge = await executeEdgeUpsertUpdate(
      ctx,
      {
        id: matchedRow.id,
        identity: { kind, fromKind, toKind, fromId, toId },
        props: updateProps,
        ...(validFrom !== undefined && { validFrom }),
        ...(validTo !== undefined && { validTo }),
        ...(options?.clearValidTo === true && { clearValidTo: true as const }),
        ...(options?.onImmutableLowerBound !== undefined && {
          onImmutableLowerBound: options.onImmutableLowerBound,
        }),
      },
      entry,
      { clearDeleted: true, matchOn, matchProps },
    );
    return { edge, action: "resurrected" };
  }

  async function attempt(
    forceTransactionRead: boolean,
  ): Promise<Readonly<{ edge: Edge; action: GetOrCreateAction }>> {
    if (registration.matchIdentity !== undefined && !forceTransactionRead) {
      const createResult = await executeEdgeCreateInternal(
        ctx,
        {
          kind,
          fromKind,
          fromId,
          toKind,
          toId,
          props: updateProps,
          ...(validFrom !== undefined && { validFrom }),
          ...(validTo !== undefined && { validTo }),
        },
        entry,
        {
          returnRow: true,
          convergeOn: { matchOn, props: matchProps },
        },
      );
      if (createResult.outcome === "found") {
        return resolveMatchedRow(
          createResult.row,
          createResult.row.deleted_at !== undefined,
        );
      }
      if (createResult.edge === undefined) {
        throw new DatabaseOperationError(
          "Durable edge convergence returned no row.",
          { operation: "insert", entity: "edge" },
        );
      }
      return { edge: createResult.edge, action: "created" };
    }

    const retainedRead = initialCandidateRead;
    initialCandidateRead = undefined;
    const candidateRead =
      retainedRead ??
      (forceTransactionRead ?
        {
          rows: await findCandidatesInTransaction(),
          authoritative: true,
        }
      : {
          rows: await findCandidates(backend),
          authoritative: false,
        });

    let { liveRow, deletedRow } = findMatchingEdge(
      candidateRead.rows,
      matchOn,
      matchProps,
    );

    // A root match is a dispatcher hint only. Use the transaction-scoped row
    // before selecting an update/resurrection id, since cached root reads may
    // be stale in either direction.
    if (
      !candidateRead.authoritative &&
      (liveRow !== undefined || deletedRow !== undefined)
    ) {
      const currentRows = await findCandidatesInTransaction();
      ({ liveRow, deletedRow } = findMatchingEdge(
        currentRows,
        matchOn,
        matchProps,
      ));
    }

    // No match → create new edge
    if (liveRow === undefined && deletedRow === undefined) {
      const input: CreateEdgeInput = {
        kind,
        fromKind,
        fromId,
        toKind,
        toId,
        props: updateProps,
        ...(validFrom !== undefined && { validFrom }),
        ...(validTo !== undefined && { validTo }),
      };
      const createResult = await executeEdgeCreateInternal(ctx, input, entry, {
        returnRow: true,
        convergeOn: { matchOn, props: matchProps },
      });
      if (createResult.outcome === "found") {
        return resolveMatchedRow(
          createResult.row,
          createResult.row.deleted_at !== undefined,
        );
      }
      if (createResult.edge === undefined) {
        throw new DatabaseOperationError(
          "Edge create failed: expected created edge row",
          { operation: "insert", entity: "edge" },
        );
      }
      return { edge: createResult.edge, action: "created" };
    }

    if (liveRow !== undefined) return resolveMatchedRow(liveRow, false);
    if (deletedRow === undefined) {
      throw new Error("Expected deletedRow to be defined");
    }
    return resolveMatchedRow(deletedRow, true);
  }

  // Convergence loop. Under the fence a losing writer learns about the winner
  // from its own in-transaction convergence command rather than from a
  // constraint violation, so the ordinary path uses the row the transaction
  // just observed. The `CardinalityError` arm remains the
  // backstop for the paths the fence cannot cover — a competitor whose write is
  // not a `getOrCreateByEndpoints` at all.
  //
  // ATTEMPT_LIMIT bounds a pathological ping-pong (a competitor that creates
  // and hard-deletes the same match key repeatedly) rather than spinning.
  const ATTEMPT_LIMIT = 3;
  let forceTransactionRead = false;
  for (let remaining = ATTEMPT_LIMIT; remaining > 0; remaining -= 1) {
    try {
      return await attempt(forceTransactionRead);
    } catch (error) {
      if (
        error instanceof EdgeMatchKeyMoved ||
        error instanceof EdgeNotFoundError
      ) {
        if (remaining === 1) {
          throw new DatabaseOperationError(
            `getOrCreateByEndpoints for ${kind} between ${fromKind} "${fromId}" ` +
              `and ${toKind} "${toId}" could not resolve a stable matching edge ` +
              `after ${String(ATTEMPT_LIMIT)} attempts; a concurrent writer ` +
              "keeps changing or deleting it. Retry the operation.",
            { operation: "insert", entity: "edge" },
            { cause: error },
          );
        }
        forceTransactionRead = true;
        continue;
      }
      if (error instanceof EdgeMatchIdentityConflictError) {
        if (remaining === 1) {
          throw new DatabaseOperationError(
            `getOrCreateByEndpoints for ${kind} between ${fromKind} "${fromId}" ` +
              `and ${toKind} "${toId}" could not resolve the durable identity ` +
              `owner after ${String(ATTEMPT_LIMIT)} attempts. Retry the operation.`,
            { operation: "insert", entity: "edge" },
            { cause: error },
          );
        }
        forceTransactionRead = true;
        continue;
      }
      if (error instanceof CardinalityError && remaining > 1) continue;
      throw error;
    }
  }
  // Unreachable: the loop either returns or throws on its final iteration.
  throw new DatabaseOperationError(
    "getOrCreateByEndpoints convergence loop exited without a verdict",
    { operation: "insert", entity: "edge" },
  );
}

/**
 * Executes a bulk getOrCreateByEndpoints operation.
 */
export async function executeEdgeBulkGetOrCreateByEndpoints<G extends GraphDef>(
  ctx: EdgeOperationContext<G>,
  kind: string,
  items: readonly Readonly<{
    fromKind: string;
    fromId: string;
    toKind: string;
    toId: string;
    props: Record<string, unknown>;
    validFrom?: string | null;
    validTo?: string;
    clearValidTo?: true;
    onImmutableLowerBound?: "preserve" | "refuse";
  }>[],
  entry: OperationEntry,
  options?: Readonly<{
    matchOn?: readonly string[];
    ifExists?: IfExistsMode;
  }>,
): Promise<Readonly<{ edge: Edge; action: GetOrCreateAction }>[]> {
  const backend = operationEntryBackend(entry);
  if (items.length === 0) return [];

  const ifExists = options?.ifExists ?? "return";

  const registration = getEdgeRegistration(ctx.graph, kind);
  const edgeKind = registration.type;
  assertEdgeMatchIdentityBackendSupport(
    registration.matchIdentity,
    backend.capabilities,
    kind,
  );
  const matchOn = resolveEdgeMatchFields(
    kind,
    registration.matchIdentity?.fields,
    options?.matchOn,
  );

  // Validate matchOn fields once
  validateMatchOnFields(edgeKind.schema, matchOn, kind);

  // Step 1: Validate all props and compute composite keys
  const validated: {
    fromKind: string;
    fromId: string;
    toKind: string;
    toId: string;
    validatedProps: Record<string, unknown>;
    updateProps: Record<string, unknown>;
    matchProps: Record<string, unknown>;
    compositeKey: string;
    endpointKey: string;
    validFrom?: string | null;
    validTo?: string;
    clearValidTo?: true;
    onImmutableLowerBound?: "preserve" | "refuse";
  }[] = [];

  for (const item of items) {
    assertValidityEndMutation(item, { entityType: "edge", kind });
    if (item.clearValidTo === true) {
      assertClearValidToSupported(backend, "edge");
    }
    const { stored: validatedProps, output } = parseStoredEdgeProps(
      edgeKind.schema,
      item.props,
      { kind, operation: "create" },
    );
    const updateProps = patchFromCreateInput(item.props, output);
    const matchProps = normalizePersistedEdgeMatchProps(validatedProps);
    const validFrom = validateStatedValidityLowerBound(
      item.validFrom,
      "validFrom",
    );
    const validTo = validateOptionalCanonicalIsoDate(item.validTo, "validTo");
    // As in the single-item path, canonical form is always judged up front.
    // Preserve-mode updates defer ordering until the target row is resolved.
    if (!defersEndpointWindowOrdering(ifExists, item.onImmutableLowerBound)) {
      assertOrderedValidityWindow(
        `${kind} edge between ${item.fromKind} "${item.fromId}" and ${item.toKind} "${item.toId}"`,
        validFrom,
        validTo,
      );
    }

    const compositeKey = buildEdgeMatchKey({
      fromKind: item.fromKind,
      fromId: item.fromId,
      toKind: item.toKind,
      toId: item.toId,
      props: matchProps,
      matchOn,
    });
    const endpointKey = buildEndpointPairKey(
      item.fromKind,
      item.fromId,
      item.toKind,
      item.toId,
    );

    validated.push({
      fromKind: item.fromKind,
      fromId: item.fromId,
      toKind: item.toKind,
      toId: item.toId,
      validatedProps,
      updateProps,
      matchProps,
      compositeKey,
      endpointKey,
      ...(validFrom !== undefined && { validFrom }),
      ...(validTo !== undefined && { validTo }),
      ...(item.clearValidTo === true && { clearValidTo: true as const }),
      ...(item.onImmutableLowerBound !== undefined && {
        onImmutableLowerBound: item.onImmutableLowerBound,
      }),
    });
  }

  interface Result {
    readonly edge: Edge;
    readonly action: GetOrCreateAction;
  }

  // Durable many-cardinality batches have a database arbiter for their match
  // key. Dispatch this closed program before the collection can wrap the call
  // in a caller transaction; otherwise the exact-root proof is hidden behind
  // a derived transaction target and the operation falls back to the old
  // read/transaction/one-row-at-a-time path.
  const atomicConvergenceExecutor = resolveAtomicEdgeConvergenceExecutor({
    backend,
    graph: ctx.graph,
    registry: ctx.registry,
    schemaVersion: ctx.schemaVersion,
    historyEnabled: ctx.historyEnabled,
    revisionTrackingEnabled: ctx.revisionTrackingEnabled,
    kind,
    matchOn,
    inputs: items,
    uniqueEntryCount: new Set(validated.map((entry) => entry.compositeKey))
      .size,
    ifExists,
  });
  if (atomicConvergenceExecutor !== undefined) {
    const nativeEntries: {
      index: number;
      compositeKey: string;
      params: InsertEdgeParams;
      match: { kind: "durable"; identity: { name: string; key: string } };
    }[] = [];
    const firstByCompositeKey = new Set<string>();
    for (const [index, entry] of validated.entries()) {
      if (firstByCompositeKey.has(entry.compositeKey)) continue;
      firstByCompositeKey.add(entry.compositeKey);
      const endpointError = validateEdgeEndpoints(
        kind,
        entry.fromKind,
        entry.toKind,
        registration,
        ctx.registry,
      );
      if (endpointError) throw endpointError;
      const matchIdentity = resolveEdgeMatchIdentityStorage(
        registration.matchIdentity,
        {
          fromKind: entry.fromKind,
          fromId: entry.fromId,
          toKind: entry.toKind,
          toId: entry.toId,
          props: entry.validatedProps,
        },
        { graphId: ctx.graphId, edgeKind: kind },
      );
      if (matchIdentity === undefined) {
        throw new CompilerInvariantError(
          "Atomic edge convergence requires durable match identity storage.",
          { kind, index },
        );
      }
      const params = buildInsertEdgeParams(
        ctx.graphId,
        generateId(),
        kind,
        entry.fromKind,
        entry.fromId,
        entry.toKind,
        entry.toId,
        entry.validatedProps,
        undefined,
        undefined,
        matchIdentity,
      );
      nativeEntries.push({
        index,
        compositeKey: entry.compositeKey,
        params,
        match: { kind: "durable", identity: matchIdentity },
      });
    }

    const schemaFence = {
      graphId: ctx.graphId,
      expectedVersion: requireDefined(ctx.schemaVersion),
    };
    let nativeResults:
      | readonly {
          readonly row: BackendEdgeRow;
          readonly outcome: "created" | "found";
        }[]
      | undefined;
    try {
      nativeResults = await atomicConvergenceExecutor({
        kind: "durable-convergence",
        entries: nativeEntries.map((entry) => ({
          params: entry.params,
          match: entry.match,
        })),
        schemaFence,
      });
    } catch (error) {
      if (error instanceof AtomicEdgeBatchEndpointRefusalError) {
        await diagnoseAtomicEdgeBatchEndpointRefusal(
          ctx,
          nativeEntries.map((entry) => entry.params),
          backend,
          error.cause,
        );
      }
      if (error instanceof AtomicEdgeConvergenceTombstoneRefusalError) {
        nativeResults = undefined;
      } else {
        throw reportAtomicProgramFailure(
          backend,
          "edge.bulkGetOrCreateByEndpoints",
          error,
        );
      }
    }
    if (nativeResults !== undefined) {
      if (nativeResults.length !== nativeEntries.length) {
        await diagnoseFusedSchemaFenceNoRow(ctx, backend);
        throw new DatabaseOperationError(
          `Atomic edge convergence returned ${nativeResults.length} results, expected ${nativeEntries.length}.`,
          { operation: "insert", entity: "edge" },
        );
      }
      const results: Result[] = Array.from({ length: items.length });
      const resultByCompositeKey = new Map<string, Result>();
      for (const [nativeIndex, nativeResult] of nativeResults.entries()) {
        const nativeEntry = requireDefined(nativeEntries[nativeIndex]);
        const result = {
          edge: rowToEdge(nativeResult.row),
          action: nativeResult.outcome,
        } satisfies Result;
        results[nativeEntry.index] = result;
        resultByCompositeKey.set(nativeEntry.compositeKey, result);
      }
      for (const [index, entry] of validated.entries()) {
        if (results[index] !== undefined) continue;
        const result = resultByCompositeKey.get(entry.compositeKey);
        if (result === undefined) {
          throw new CompilerInvariantError(
            "Atomic edge convergence omitted an input result.",
            { index, compositeKey: entry.compositeKey },
          );
        }
        results[index] = { edge: result.edge, action: "found" };
      }
      return results;
    }
    // The native program rolled back before any logical write. A
    // transaction-capable fallback below owns schema-aware resurrection;
    // transactionless roots refuse because they cannot preserve whole-call
    // atomicity while running that merge in application code.
  }

  // Step 2: Group by unique endpoint pair
  const uniqueEndpoints = new Map<
    string,
    { fromKind: string; fromId: string; toKind: string; toId: string }
  >();
  for (const entry of validated) {
    if (!uniqueEndpoints.has(entry.endpointKey)) {
      uniqueEndpoints.set(entry.endpointKey, {
        fromKind: entry.fromKind,
        fromId: entry.fromId,
        toKind: entry.toKind,
        toId: entry.toId,
      });
    }
  }

  // Fetch all candidate rows, grouped by endpoint pair. Shared by the
  // outside-transaction probe (reading the root backend) and the
  // transactional body (re-reading through the transaction target).
  async function fetchRowsByEndpoint(
    reader: GraphReadBackend,
  ): Promise<ReadonlyMap<string, readonly BackendEdgeRow[]>> {
    const rowsByEndpoint = new Map<string, readonly BackendEdgeRow[]>();
    const setRead = reader.findEdgesByHeterogeneousEndpointSet;
    if (setRead !== undefined) {
      for (const endpointKey of uniqueEndpoints.keys()) {
        rowsByEndpoint.set(endpointKey, []);
      }
      const sourceEndpoints = new Map<
        string,
        Readonly<{
          kind: string;
          id: string;
          opposite: Readonly<{ kind: string; id: string }>;
        }>
      >();
      for (const endpoint of uniqueEndpoints.values()) {
        sourceEndpoints.set(
          buildEndpointPairKey(
            endpoint.fromKind,
            endpoint.fromId,
            endpoint.toKind,
            endpoint.toId,
          ),
          {
            kind: endpoint.fromKind,
            id: endpoint.fromId,
            opposite: { kind: endpoint.toKind, id: endpoint.toId },
          },
        );
      }
      const rows = await setRead({
        graphId: ctx.graphId,
        side: "from",
        endpoints: [...sourceEndpoints.values()],
        edgeKinds: [kind],
        excludeDeleted: false,
        temporalMode: "includeTombstones",
      });
      const mutableRows = new Map<string, BackendEdgeRow[]>();
      for (const row of rows) {
        const endpointKey = buildEndpointPairKey(
          row.from_kind,
          row.from_id,
          row.to_kind,
          row.to_id,
        );
        if (!uniqueEndpoints.has(endpointKey)) continue;
        const bucket = mutableRows.get(endpointKey) ?? [];
        bucket.push(row);
        mutableRows.set(endpointKey, bucket);
      }
      for (const [endpointKey, endpointRows] of mutableRows) {
        rowsByEndpoint.set(endpointKey, endpointRows);
      }
      return rowsByEndpoint;
    }
    for (const [endpointKey, endpoint] of uniqueEndpoints) {
      const rows = await reader.findEdgesByKind({
        graphId: ctx.graphId,
        kind,
        fromKind: endpoint.fromKind,
        fromId: endpoint.fromId,
        toKind: endpoint.toKind,
        toId: endpoint.toId,
        excludeDeleted: false,
        temporalMode: "includeTombstones",
      });
      rowsByEndpoint.set(endpointKey, rows);
    }
    return rowsByEndpoint;
  }

  interface CreateEntry {
    index: number;
    input: CreateEdgeInput;
  }
  interface FetchEntry {
    index: number;
    row: BackendEdgeRow;
    isDeleted: boolean;
    validatedProps: Record<string, unknown>;
    /** The schema's output, which the create and update legs re-parse. */
    updateProps: Record<string, unknown>;
    fromKind: string;
    fromId: string;
    toKind: string;
    toId: string;
    /**
     * STORED only on a RESURRECTION, which rewrites both endpoints. It is
     * forwarded on the live-update leg too, where the write guard refuses a
     * bound that differs from the one the row already holds.
     */
    validFrom?: string | null;
    validTo?: string;
    clearValidTo?: true;
    onImmutableLowerBound?: "preserve" | "refuse";
  }
  interface DuplicateEntry {
    index: number;
    sourceIndex: number;
  }
  // Step 3: Partition into toCreate, toFetch, and duplicates
  function partitionEntries(
    rowsByEndpoint: ReadonlyMap<string, readonly BackendEdgeRow[]>,
  ): Readonly<{
    toCreate: CreateEntry[];
    toFetch: FetchEntry[];
    duplicateOf: DuplicateEntry[];
  }> {
    const toCreate: CreateEntry[] = [];
    const toFetch: FetchEntry[] = [];
    const duplicateOf: DuplicateEntry[] = [];
    const seenKeys = new Map<string, number>();

    for (const [index, entry] of validated.entries()) {
      // Check within-batch duplicate
      const previousIndex = seenKeys.get(entry.compositeKey);
      if (previousIndex !== undefined) {
        // A duplicate is a found/no-write result, so there is no stored target
        // window against which preserve mode can defer this decision. Keep the
        // existing return-mode contract: its stated pair must be ordered.
        if (preservesImmutableLowerBound(entry.onImmutableLowerBound)) {
          assertOrderedValidityWindow(
            `${kind} edge between ${entry.fromKind} "${entry.fromId}" and ${entry.toKind} "${entry.toId}"`,
            entry.validFrom,
            entry.validTo,
          );
        }
        duplicateOf.push({ index, sourceIndex: previousIndex });
        continue;
      }
      seenKeys.set(entry.compositeKey, index);

      const candidateRows = rowsByEndpoint.get(entry.endpointKey) ?? [];
      const { liveRow, deletedRow } = findMatchingEdge(
        candidateRows,
        matchOn,
        entry.matchProps,
      );

      if (liveRow === undefined && deletedRow === undefined) {
        toCreate.push({
          index,
          input: {
            kind,
            fromKind: entry.fromKind,
            fromId: entry.fromId,
            toKind: entry.toKind,
            toId: entry.toId,
            props: entry.updateProps,
            ...(entry.validFrom !== undefined && {
              validFrom: entry.validFrom,
            }),
            ...(entry.validTo !== undefined && { validTo: entry.validTo }),
          },
        });
      } else {
        // At least one of liveRow/deletedRow is defined (both-undefined handled above)
        const bestRow = liveRow ?? deletedRow;
        if (bestRow === undefined) {
          throw new Error("Expected at least one of liveRow or deletedRow");
        }
        toFetch.push({
          index,
          row: bestRow,
          isDeleted: liveRow === undefined,
          validatedProps: entry.validatedProps,
          updateProps: entry.updateProps,
          fromKind: entry.fromKind,
          fromId: entry.fromId,
          toKind: entry.toKind,
          toId: entry.toId,
          ...(entry.validFrom !== undefined && {
            validFrom: entry.validFrom,
          }),
          ...(entry.validTo !== undefined && { validTo: entry.validTo }),
          ...(entry.clearValidTo === true && {
            clearValidTo: true as const,
          }),
          ...(entry.onImmutableLowerBound !== undefined && {
            onImmutableLowerBound: entry.onImmutableLowerBound,
          }),
        });
      }
    }

    return { toCreate, toFetch, duplicateOf };
  }

  function restoreAllFoundResults(
    partition: ReturnType<typeof partitionEntries>,
  ): Result[] | undefined {
    if (
      partition.toCreate.length > 0 ||
      partition.toFetch.some((entry) => entry.isDeleted)
    ) {
      return;
    }

    const found: Result[] = Array.from({ length: items.length });
    for (const entry of partition.toFetch) {
      assertEndpointClearCanApply(ifExists, entry.clearValidTo, kind);
      found[entry.index] = { edge: rowToEdge(entry.row), action: "found" };
    }
    for (const { index, sourceIndex } of partition.duplicateOf) {
      found[index] = {
        edge: requireDefined(found[sourceIndex]).edge,
        action: "found",
      };
    }
    return found;
  }

  // An all-live `ifExists: "return"` result is a read-only observation: it
  // writes nothing and therefore needs no write fence or transaction-owned
  // create-vs-fetch decision. A caching transport can return a stale positive,
  // but that has the same semantics as any other read through that transport;
  // only a partition that may write is re-derived inside the fenced session.
  if (ifExists === "return") {
    const found = restoreAllFoundResults(
      partitionEntries(await fetchRowsByEndpoint(backend)),
    );
    if (found !== undefined) return found;
  }

  // The upsert-update a fetched match owes: the one spelling shared by the
  // create batch's paired probe and the update legs below.
  function updateEntryFor(entry: FetchEntry): EdgeUpsertUpdateBatchEntry {
    return {
      input: {
        id: entry.row.id,
        identity: {
          kind,
          fromKind: entry.fromKind,
          fromId: entry.fromId,
          toKind: entry.toKind,
          toId: entry.toId,
        },
        props: entry.updateProps,
        ...(entry.validFrom !== undefined && {
          validFrom: entry.validFrom,
        }),
        ...(entry.validTo !== undefined && { validTo: entry.validTo }),
        ...(entry.clearValidTo === true && {
          clearValidTo: true as const,
        }),
        ...(entry.onImmutableLowerBound !== undefined && {
          onImmutableLowerBound: entry.onImmutableLowerBound,
        }),
      },
      clearDeleted: entry.isDeleted,
      existing: entry.row,
    };
  }

  // The partition that decides create-vs-fetch is re-derived from `target`
  // INSIDE the fenced transaction, so the batch's lookup and its writes commit
  // under one per-graph mutual exclusion — the bulk analogue of the single-item
  // path's `convergeOn` guard, and the reason the bulk path needs no in-loop
  // race handling of its own.
  function runBatch(
    progress: BulkGetOrCreateProgress,
  ): Promise<Readonly<{ results: Result[]; writes: number }>> {
    return runWritePlan(
      ctx,
      // A bulk getOrCreate always converges on a match key no database key
      // backs, whatever its cardinality — the same reason the single-item path
      // fences unconditionally.
      edgeWritePlan("edgeMatchKeyConvergence"),
      entry,
      async ({ target, lock, transactionMode, frame }) => {
        progress.transactionMode = transactionMode;
        // ## The one widening the migration cannot remove
        //
        // The nested legs are whole managed writes of their own: each opens its
        // OWN plan in THIS frame's transaction session, which is why they take
        // the frame's entry rather than the session this frame minted. Re-entering the
        // executor is not decoration — the nested frame re-takes the schema
        // fence and, on a revision-tracking store, advances the revision clock —
        // so inlining their row work here to avoid the widening would change
        // emitted statements and revision numbers, which the no-behavior-change
        // invariant forbids. Every other escape is gone; this one is the
        // ratchet's stated floor, not migration debt.
        const nestedFrame = nestedManagedWriteTarget(frame);
        const { toCreate, toFetch, duplicateOf } = partitionEntries(
          await fetchRowsByEndpoint(target),
        );
        const results: Result[] = Array.from({ length: items.length });
        let writes = 0;

        // The update legs of step 5, decided here because step 4 hands them
        // to the create batch, which decides them before its first insert.
        // The batch helper owns the same update/resurrection semantics as the
        // single entry path, including validity-window checks and cardinality
        // fencing. It can also select the native resolved-update program for a
        // live, no-window batch. Coalescing is intentionally kept on the
        // outcome path: the batch helper has no per-entry dirty-check
        // candidate, so routing that shape through it would turn a found
        // replay into an update.
        const updateEntries = toFetch.map((entry) => updateEntryFor(entry));
        const batchEntryIndexes =
          ifExists === "update" ?
            toFetch.map((_entry, index) => index)
          : toFetch.flatMap((entry, index) => (entry.isDeleted ? [index] : []));
        const canBatchUpdates =
          !ctx.coalesceUnchangedUpsertsEnabled && batchEntryIndexes.length > 0;
        // Every update leg that will write: a coalescing leg whose upsert
        // changes nothing writes nothing, and owes no verdict.
        const owedUpdates =
          canBatchUpdates ?
            batchEntryIndexes.map((index) =>
              requireDefined(updateEntries[index]),
            )
          : toFetch.flatMap((entry, index) => {
              const update = requireDefined(updateEntries[index]);
              if (entry.isDeleted) return [update];
              if (ifExists !== "update") return [];
              return (
                  ctx.coalesceUnchangedUpsertsEnabled &&
                    edgeUpsertCoalesces(ctx, entry.row, update.input)
                ) ?
                  []
                : [update];
            });

        // The composition window decision the update legs below consume: the
        // create batch's (over its inserts and these legs together) or step
        // 5's set decision. A leg it does not cover judges itself.
        let decidedCompositionWindows: CompositionWindowVerdict | undefined;

        // Step 4: Execute creates in batch
        if (toCreate.length > 0) {
          // The batch insertion path deliberately remains one multi-row write,
          // rather than expanding into one convergence command per item. It
          // still derives create-vs-found from the fenced snapshot, so enforce
          // the same freshness contract as the single-item command before the
          // first create. Existing-only batches never reach this gate.
          if (lock.coordination !== undefined) {
            const commands = target.commands;
            assertGraphCommandConvergenceIsolation(
              commands,
              ctx.graphId,
              requireDefined(
                graphWriteLockCoordinationFor(
                  target,
                  ctx.graphId,
                  lock,
                  commands,
                ),
              ),
            );
          }
          const createInputs = toCreate.map((entry) => entry.input);
          const createBatch = await executeDecidedEdgeCreateBatch(
            ctx,
            createInputs,
            nestedFrame,
            { pairedUpdates: owedUpdates },
          );
          const createdEdges = createBatch.edges;
          decidedCompositionWindows = createBatch.compositionWindows;
          for (const [batchIndex, entry] of toCreate.entries()) {
            results[entry.index] = {
              edge: requireDefined(createdEdges[batchIndex]),
              action: "created",
            };
          }
          writes += toCreate.length;
          progress.wrote = true;
        }

        // Step 5: Handle existing edges (update/skip/resurrect). The update
        // half writes row by row, so once it starts a refusal can follow a
        // row it wrote.
        if (owedUpdates.length > 0) progress.wrote = true;
        if (canBatchUpdates) {
          const updated = await executeEdgeUpsertUpdateBatch(
            ctx,
            batchEntryIndexes.map((index) =>
              requireDefined(updateEntries[index]),
            ),
            nestedFrame,
          );
          for (const [updateIndex, entryIndex] of batchEntryIndexes.entries()) {
            const entry = requireDefined(toFetch[entryIndex]);
            const edge = requireDefined(updated[updateIndex]);
            results[entry.index] = {
              edge,
              action: entry.isDeleted ? "resurrected" : "updated",
            };
            writes += 1;
          }

          // The write batch contains only rows that need mutation. A live
          // `ifExists: "return"` match deliberately stays out of that batch,
          // but it still owns a result slot in the caller's input order.
          // Complete those read-only outcomes here, at the same seam that
          // correlates the mutated postimages, before duplicate resolution
          // consumes any source result.
          if (ifExists === "return") {
            for (const entry of toFetch) {
              if (entry.isDeleted) continue;
              assertEndpointClearCanApply(ifExists, entry.clearValidTo, kind);
              results[entry.index] = {
                edge: rowToEdge(entry.row),
                action: "found",
              };
            }
          }
        } else {
          // These legs write one row at a time, each in a write plan of its
          // own that reaches only its own verdicts before its statement, and
          // probes acyclicity against stored state only: decide them as one
          // set before the first (the create batch already did, when step 4
          // ran), and probe their resurrections and reopens as one set. Each
          // leg consumes the set's composition window verdict: judged alone,
          // a leg written early would read rows a later leg has not changed
          // yet, and could refuse the state the batch leaves.
          if (toCreate.length === 0 && owedUpdates.length > 1) {
            const owedSet = await prepareEdgeUpdateSet(
              ctx,
              owedUpdates,
              target,
              lock,
              { storedRows: storedRowsOfUpdateEntries(owedUpdates) },
            );
            decidedCompositionWindows = await assertFrameCompositionWindows(
              ctx,
              target,
              lock,
              { revisions: edgeUpdateTransitions(owedSet) },
            );
          }
          await assertResurrectionsAcyclic(
            ctx,
            target,
            lock,
            updateEntries.filter(
              (entry) => entry.clearDeleted || ifExists === "update",
            ),
          );
          for (const [entryIndex, entry] of toFetch.entries()) {
            const input = requireDefined(updateEntries[entryIndex]).input;
            if (entry.isDeleted) {
              // As in the single-item path: a resurrection forwards
              // `validFrom` so a stated lower bound restates the revived row's
              // whole window, and its cardinality re-check runs inside the
              // resurrecting write.
              const edge = await executeEdgeUpsertUpdate(
                ctx,
                input,
                nestedFrame,
                { clearDeleted: true, decidedCompositionWindows },
              );
              results[entry.index] = { edge, action: "resurrected" };
              writes += 1;
            } else if (ifExists === "update") {
              // As in the single-item path: `validFrom` is forwarded so the
              // shared write guard refuses a bound the in-place update cannot
              // store, rather than dropping it here.
              const outcome = await executeEdgeUpsertUpdateWithOutcome(
                ctx,
                input,
                nestedFrame,
                {
                  coalesceUnchanged: ctx.coalesceUnchangedUpsertsEnabled,
                  coalesceCandidate: entry.row,
                  decidedCompositionWindows,
                },
              );
              results[entry.index] = {
                edge: outcome.edge,
                action: outcome.wrote ? "updated" : "found",
              };
              if (outcome.wrote) writes += 1;
            } else {
              assertEndpointClearCanApply(ifExists, entry.clearValidTo, kind);
              results[entry.index] = {
                edge: rowToEdge(entry.row),
                action: "found",
              };
            }
          }
        }

        // Step 6: Resolve within-batch duplicates
        for (const { index, sourceIndex } of duplicateOf) {
          const sourceResult = requireDefined(results[sourceIndex]);
          if (sourceResult.action === "found") {
            assertEndpointClearCanApply(
              ifExists,
              items[index]?.clearValidTo,
              kind,
            );
          }
          results[index] = { edge: sourceResult.edge, action: "found" };
        }

        return { results, writes };
      },
      { didWrite: (outcome) => outcome.writes > 0 },
    );
  }

  async function runBatchResults(
    progress: BulkGetOrCreateProgress,
  ): Promise<Result[]> {
    const outcome = await runBatch(progress);
    return outcome.results;
  }

  // The single-item path's `CardinalityError` retry, which this path lacked: a
  // competing winner failed the WHOLE batch instead of converging. With the
  // fence the batch's own lookup sees the winner, so this is the backstop for
  // the paths the fence cannot cover (a non-transactional backend, or a
  // competitor that is not a `getOrCreateByEndpoints`) — one retry, matching
  // the single-item path rather than inventing a second policy.
  //
  // The retry re-runs the whole batch, so it runs only where nothing the
  // failed attempt wrote survives it: the frame opened its own transaction
  // (the refusal rolled it back), or the attempt wrote nothing. Inside a
  // caller's transaction, or on a backend without one, an attempt refused
  // after a leg wrote keeps that write, and re-running would apply it twice.
  const progress: BulkGetOrCreateProgress = {
    transactionMode: undefined,
    wrote: false,
  };
  try {
    return await runBatchResults(progress);
  } catch (error) {
    if (!(error instanceof CardinalityError)) throw error;
    if (progress.wrote && progress.transactionMode !== "opened") throw error;
    return runBatchResults({ transactionMode: undefined, wrote: false });
  }
}

/**
 * What one attempt of a bulk `getOrCreateByEndpoints` has done so far, read by
 * its convergence retry: the transaction boundary its frame ran in, and
 * whether a write of the attempt may have landed — the create batch returned
 * (it writes all of its rows or none), or the row-by-row update half began.
 */
interface BulkGetOrCreateProgress {
  transactionMode: WriteTransactionMode | undefined;
  wrote: boolean;
}
