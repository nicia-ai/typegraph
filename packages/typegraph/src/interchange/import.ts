/**
 * Graph data import functionality.
 *
 * Imports nodes and edges from the interchange format into a store,
 * with configurable conflict resolution and validation.
 *
 * ## A write asserts EVERY component its verdict read
 *
 * `onConflict: "update"` is a read-then-write pair: this module PROBES the
 * stored row, decides from what it finds, and then writes. Under PostgreSQL
 * READ COMMITTED a concurrent `hardDelete` + recreate re-resolves the probed key
 * between those two statements, so any part of the verdict that is not restated
 * in the UPDATE's own `WHERE` is a decision that can land on a row it was never
 * computed for — and the import reports success, because the write did affect a
 * row. The failure is invisible and only appears under a race, which is why it
 * has taken three rounds to enumerate:
 *
 *  - the edge's KIND — the probe is keyed on `(graph_id, id)` alone, so the row
 *    under an id may be a different edge entirely;
 *  - the edge's ENDPOINTS — kind is not an identity, and an upsert that resolved
 *    an edge BY its endpoints must say so;
 *  - the effective `valid_from` of BOTH entities — {@link
 *    validateUpdateValidityWindow} decides from the stored lower bound, so a
 *    recreate carrying a different one turns that verdict into a write that
 *    ignores the document's `validFrom` or persists `valid_to < valid_from`.
 *
 * The rest of what these legs read, and where each is asserted:
 *
 *  - the row EXISTS (the `getNode` / `getEdge` probe): restated as the
 *    `(graph_id, kind, id)` / `(graph_id, id)` predicate every UPDATE carries.
 *  - the row is LIVE (`isLiveNodeRow` / `deleted_at === undefined`, which is what
 *    routes a tombstone to `skipped` instead of to the update): restated as the
 *    `deleted_at IS NULL` conjunction on the non-resurrecting UPDATE leg. Import
 *    never resurrects, so it never builds the `IS NOT NULL` leg.
 *  - `onConflict: "skip"` / `"error"`: verdict-independent by construction —
 *    they write nothing.
 *  - the row's PROPS, read as the `oldProps` side of the uniqueness diff: the
 *    ONE input with no portable SQL predicate behind it (a props blob is TEXT on
 *    SQLite and `jsonb` on PostgreSQL, and neither comparison is stable under
 *    key reordering). It is bounded rather than asserted: the sidecar writes now
 *    run AFTER the primary update returns a row (see `applyNodeUpdate`), so a
 *    verdict-invalidating recreate that changes the lower bound takes the
 *    sidecars with it. The residual window is a recreate that reproduces the
 *    probed `valid_from` exactly while changing props — noted here so the next
 *    round starts from the list rather than from the symptom.
 */
import type { z } from "zod";

import { bindExtraIfReachable } from "../backend/capabilities/bind";
import type {
  STATEMENT_EXECUTION,
  UNIQUE_SIDECAR_BATCH,
} from "../backend/capabilities/bundle-registry";
import { BATCH_POINT_READ } from "../backend/capabilities/bundle-registry";
import {
  batchPointReadVerdict,
  type BundleVerdictOf,
  createClaimsVerdictThunk,
  statementExecutionVerdict,
  uniqueSidecarBatchVerdict,
} from "../backend/capabilities/resolve";
import {
  resolveWriteFencePlan,
  serializesWriters,
} from "../backend/capabilities/write-fence";
import { assertEdgeMatchIdentityBackendSupport } from "../backend/edge-match-identity";
import { serializedStreamRefusal } from "../backend/serialized-stream-refusal";
import { isSavepointlessSession } from "../backend/session-savepoint";
import {
  acquireSerializedStreamLease,
  type SnapshotExportContention,
  snapshotExportContention,
} from "../backend/transaction-resource";
import {
  type EdgeRow,
  type GraphBackend,
  type InsertEdgeParams,
  isLiveNodeRow,
  type LiveNodeRow,
  rowPropsToObject,
} from "../backend/types";
import { validateEdgeEndpoints } from "../constraints";
import {
  getEdgeKinds,
  getNodeKinds,
  type GraphDef,
} from "../core/define-graph";
import { type KindSchema, objectSchemaShape } from "../core/kind-schema";
import {
  type EdgeRegistration,
  type NodeRegistration,
  type UniqueConstraint,
} from "../core/types";
import {
  CardinalityError,
  CompositionError,
  CompositionExistenceError,
  ConfigurationError,
  DatabaseOperationError,
  DisjointError,
  EdgeAcyclicityError,
  EdgeMatchIdentityConflictError,
  IdentityContradictionError,
  IdentityEndpointValidityError,
  IMMUTABLE_VALIDITY_LOWER_BOUND_CODE,
  INVERTED_VALIDITY_WINDOW_CODE,
  NodeNotFoundError,
  UniquenessError,
  ValidationError,
} from "../errors";
import {
  unstorableDateIssue,
  unstorableDateIssueOf,
  zodIssuesToValidationIssues,
} from "../errors/validation";
import {
  createIdentityTransitionShapeCheck,
  IDENTITY_IMPORT_FAILED_ASSERTION,
  IDENTITY_IMPORT_PROGRESS,
  isIdentityTransitionRestore,
} from "../identity/service";
import { identityTransitionLogUnavailableError } from "../identity/transition-log";
import { explainIndexRowTooLarge } from "../indexes/row-too-large";
import { type SqlSchema } from "../query/compiler/schema";
import { orientCompositionEndpoints } from "../registry/composition-relation";
import { type KindRegistry } from "../registry/kind-registry";
import { canonicalEqual } from "../schema/canonical";
import {
  acyclicityProbeContext,
  assertEdgeRelationsAcyclic,
  edgeKindIsInAcyclicRelation,
} from "../store/acyclicity";
import { edgeInsertClaims } from "../store/claims/composition-claims";
import {
  assertCompositionWindowsDisjoint,
  compositionMoveGapVerdict,
} from "../store/claims/composition-windows";
import {
  edgeCardinalityAxisReferences,
  type EdgeCardinalityDeclarations,
  edgeCardinalitySpec,
} from "../store/claims/edge-claims";
import {
  checkUniquenessConstraints,
  type NodeClaimItem,
  nodeClaimTransition,
  planNodeCreateClaims,
} from "../store/claims/node-claims";
import {
  checkDisjointnessConstraint,
  checkEdgeCardinalityConstraints,
  graphOwesClaims,
  graphOwesLockOnlyFence,
} from "../store/constraints";
import { classifyDurableEdgeBatchOutcomes } from "../store/durable-edge-batch";
import {
  edgeMatchIdentityUpdateRefusal,
  resolveEdgeMatchIdentityStorage,
} from "../store/edge-match-key";
import {
  isOperationDoomed,
  mayContinue,
  type OperationEntry,
  operationMayReachUntrustedMember,
} from "../store/operation-scope";
import { compositionRowEndpoints } from "../store/operations/composition-cascade";
import {
  assertCompositionExistencePreserved,
  COMPOSITION_ATTACHMENT_PAGE_SIZE,
  compositionEdgeAttachesPart,
  compositionWindowRefusal,
  compositionWindowSubject,
  declaresRequiredCompositionParts,
  edgeWriteEndsOpenWindow,
  readCompositionAttachmentsForPage,
  readCompositionPartStandings,
} from "../store/operations/composition-create";
import { createEdgeBatchValidationBackend } from "../store/operations/edge-batch-validation";
import {
  createNodeBatchValidationSeams,
  type NodeCreateDraft,
  primeBatchValidationCaches,
} from "../store/operations/node-operations";
import {
  holdNodeRowsByKind,
  lockNodeRow,
  lockNodeRows,
} from "../store/operations/node-row-locks";
import {
  assertNodeUpdatePreconditionSupported,
  nodeUpdateClaimReads,
} from "../store/operations/node-row-precondition";
import { runWritePlan } from "../store/operations/write-executor";
import { mixedWritePlan } from "../store/operations/write-plan";
import {
  type EdgeInsertWork,
  type NodeCreateWork,
  type OverlaidSessionMint,
  type WriteSession,
  type WriteTarget,
} from "../store/operations/write-session";
import {
  constraintFenceRefusal,
  type WriteTransactionMode,
} from "../store/operations/write-transaction";
import {
  collectRecordedIdentityTransitionNotes,
  runRecordedTransactionSavepoint,
} from "../store/recorded-capture";
import { type GraphWriteLock } from "../store/recorded-capture/clock";
import {
  storeBackend,
  storeCaptureEnabled,
  storeRuntime,
} from "../store/runtime-port";
import { type Store } from "../store/store";
import { reviveStoredDateProps } from "../store/stored-date-revival";
import { type CompositionNodeRef } from "../store/types";
import { keptPropertyRefusal } from "../store/update-image";
import { chunk } from "../utils/array";
import { compareCodePoints } from "../utils/compare";
import {
  assertOrderedValidityWindow,
  assertWritableValidityWindow,
  nowIso,
  validateOptionalCanonicalIsoDate,
  type ValidityLowerBoundFence,
} from "../utils/date";
import { createDataKeyedBag, hasOwnKey } from "../utils/object";
import { requireDefined } from "../utils/presence";
import {
  renderStoredValue,
  type StoredRendering,
  storedRendering,
} from "../utils/stored-rendering";
import { encodeTupleKey, nodeRefKey } from "../utils/tuple-key";
import {
  type IngestionImportTarget,
  resolveIngestionImportTarget,
} from "./ingestion-import-target";
import { parseInterchangeOptions } from "./options";
import { exportStreamBackend } from "./stream-source";
import {
  type GraphData,
  type GraphDataHeader,
  GraphDataHeaderSchema,
  type GraphInterchangeChunk,
  type IdentityInterchangeMode,
  type ImportError,
  type ImportOptions,
  ImportOptionsSchema,
  type ImportResult,
  type InterchangeEdge,
  type InterchangeIdentityAssertion,
  type InterchangeIdentityRetention,
  InterchangeIdentitySchema,
  type InterchangeIdentityTransition,
  type InterchangeNode,
  type ResolvedImportOptions,
  type UnknownPropertyStrategy,
} from "./types";

// ============================================================
// Import Function
// ============================================================

/** A normal Store or an opaque ingestion branch that interchange may stage. */
export type ImportTarget<G extends GraphDef> =
  Store<G> | IngestionImportTarget<G>;

/**
 * Import graph data into a store or opaque ingestion branch.
 *
 * Nodes are imported first to satisfy edge reference validation.
 * The import runs within a transaction for atomicity when supported.
 *
 * Edges are applied in one order at every `batchSize`: rows naming an existing
 * edge first, then the composition moves the document states (an update
 * ending a part's attachment paired with a create attaching it again),
 * applied together as one set with each move both-or-neither, then new edges.
 * `batchSize` changes round trips, never the committed state.
 *
 * Refused with a typed {@link ConfigurationError} when the target writes through
 * a serialized database connection another long-lived interchange operation
 * holds — the same refusal, codes and `details.heldBy` / `details.requested` as
 * {@link importGraphStream}. Hand-rolling a stream as `for await (const chunk of
 * exportGraphStream(source)) await importGraph(target, ...)` on one such
 * connection is therefore refused on the first chunk instead of nesting a write
 * transaction inside the export's open snapshot.
 *
 * Also refused, with `CONSTRAINT_WRITE_FENCE_UNSUPPORTED`, when the backend
 * reports `execution.interactiveTransactions: false` AND the graph owes a claim that must be written
 * before the row it gates — any unique constraint of any scope, any node kind
 * with a `disjointWith` partner, or any edge kind whose cardinality is not
 * `many`. An import writes those reservations like every other writer and takes
 * no per-graph lock, so without a transaction a failure between a reservation
 * and its row would leave a key blocked with no repair path. The verdict is per
 * GRAPH rather than per payload, and it is reached before the first row: a
 * streamed import cannot commit part of itself and only then discover it could
 * not be fenced.
 *
 * @param target - The graph store or ingestion branch to import into
 * @param data - Graph data in interchange format
 * @param options - Import configuration
 * @returns Import statistics and any errors
 *
 * @example
 * ```typescript
 * const result = await importGraph(store, data, {
 *   onConflict: "update",
 *   onUnknownProperty: "strip",
 * });
 *
 * console.log(`Created ${result.nodes.created} nodes`);
 * ```
 */
export async function importGraph<G extends GraphDef>(
  target: ImportTarget<G>,
  data: GraphData,
  rawOptions: ImportOptions,
): Promise<ImportResult> {
  const resolved = resolveIngestionImportTarget<G>(target);
  // A Store another copy of TypeGraph built is imported into by that copy:
  // the write transaction, its savepoints and capture session are its own.
  if (resolved.copy === "another-copy") {
    return resolved.interchange.importGraph(data, rawOptions);
  }
  const store = resolved.store;
  // Parse ONCE at the public boundary: schema defaults (batchSize, ...)
  // only exist after parsing, and every internal stage reads them
  // directly.
  const options = parseInterchangeOptions(
    "importGraph",
    ImportOptionsSchema,
    rawOptions,
  );
  return withImportStreamLease(store, () =>
    importGraphData(store, data, options),
  );
}

/**
 * Claims the target connection's exclusive stream lease for the whole of `run`,
 * or refuses with the holder named.
 *
 * GRANULARITY: an in-memory import is not one long-lived transaction — it is a
 * write transaction followed by a best-effort statistics refresh — but it IS one
 * long-lived operation on the connection, and it faces exactly the hazard the
 * streaming guard exists for: an export snapshot holding the single connection
 * this import must write on, or opening midway through it. A lease for the whole
 * call is the simplest claim that covers every write the call makes, so that is
 * what it takes.
 *
 * Claimed at each PUBLIC boundary that writes a whole import — this function's
 * own {@link importGraph} and `trustedImportGraphStream` — and nowhere else.
 * {@link importGraphStream} already holds the lease for its chunk loop and calls
 * {@link importGraphData} directly, so a per-chunk import is never refused by
 * the stream that issued it.
 */
export async function withImportStreamLease<G extends GraphDef, T>(
  store: Store<G>,
  run: () => Promise<T>,
): Promise<T> {
  const lease = acquireSerializedStreamLease(
    storeBackend(store),
    "import-stream",
  );
  if (!lease.acquired) {
    throw serializedStreamRefusal({
      graphId: store.graphId,
      requested: "import-stream",
      heldBy: lease.heldBy,
    });
  }
  try {
    return await run();
  } finally {
    lease.release();
  }
}

/**
 * The one write frame every import leg works inside, replacing the raw backend
 * and the `GraphWriteLock` token the legs used to be threaded separately.
 *
 * `session` is the only surface that mutates graph state — a node create here
 * carries its uniqueness, fulltext and embedding rows because the session
 * fuses them, not because this module remembered to call the sidecars after
 * the insert. `target` is the read projection the same frame hands out, and
 * every preparation helper, constraint probe and identity statement this
 * module reaches now takes that projection rather than the backend union — so
 * no leg here widens it back.
 *
 * `overlaidSession` is needed by exactly one leg — the batched node slice,
 * whose in-slice update must plan its uniqueness against the pending-aware
 * overlay — and rides on the frame rather than being threaded to that leg
 * alone, because it is a property of the frame, not of the leg. It takes the
 * READS to answer; the executor owns decorating its own target with them.
 */
/**
 * One required-existence part THIS import created, owing a live whole by the
 * time the import commits.
 */
type PendingRequiredPart = Readonly<{ kind: string; id: string }>;

/**
 * Every required part this import created, by `makeNodeKey`. Nothing clears
 * an entry while the payload is processed: whether a part ends up attached
 * is one question, asked once, of the committed rows
 * ({@link assertImportedRequiredPartsAttached}).
 */
type PendingRequiredParts = Map<string, PendingRequiredPart>;

/** The result counters a committed row was counted under. */
interface CommittedWriteCounts {
  created: number;
  updated: number;
}

/**
 * What an import must remember to undo a required part it has to refuse: the
 * parts themselves, and how each row this import wrote was counted, so a
 * purge takes exactly those counts back — a part created and then updated by
 * a later duplicate row, an edge the purge removes with it — and no edge that
 * predates the import is ever counted as one it wrote. Empty for a graph that
 * declares no required part, which never purges.
 */
type RequiredPartLedger = Readonly<{
  /** Whether the graph declares any required-existence part, fixed per attempt. */
  declaresRequiredParts: boolean;
  /**
   * Parts no row of the payload and no row of the target can attach, by
   * `makeNodeKey`, decided before the first write
   * ({@link readUnattachableRequiredParts}). A row that would create one is
   * refused unwritten.
   */
  unattachableParts: ReadonlySet<string>;
  pendingParts: PendingRequiredParts;
  /** Update rows this import applied to a pending part, by `makeNodeKey`. */
  partUpdates: Map<string, number>;
  /** How each edge this import wrote was counted, by edge id. */
  edgeWrites: Map<string, CommittedWriteCounts>;
}>;

type ImportWriteFrame = Readonly<{
  session: WriteSession;
  /** The operation the write frame runs under; `target` is its handle. */
  operation: OperationEntry;
  target: WriteTarget;
  allocateEdgeSavepoint: () => string;
  transactionMode: WriteTransactionMode;
  overlaidSession: OverlaidSessionMint;
  /** Threaded `batchPointRead` verdict — resolved once, from `backend`. */
  batchPointRead: BundleVerdictOf<typeof BATCH_POINT_READ>;
  /** Threaded `uniqueSidecarBatch` verdict — resolved once, from `backend`. */
  uniqueSidecarBatch: BundleVerdictOf<typeof UNIQUE_SIDECAR_BATCH>;
  /** Threaded `statementExecution` verdict — resolved once, from `backend`. */
  statementExecution: BundleVerdictOf<typeof STATEMENT_EXECUTION>;
  /**
   * The write-transaction's lock evidence — real coordination only when
   * `graphOwesLockOnlyFence` made this chunk take the per-graph lock (an
   * acyclic edge kind is declared). Threaded here so `processEdgeSlice` can
   * run the combined post-flush acyclicity probe under the same evidence a
   * managed store write would use.
   */
  lock: GraphWriteLock;
  /** The code-level graph, for `acyclicRelationForEdgeKind`. */
  graph: GraphDef;
  schema: SqlSchema;
  /**
   * The identity half of a node update that states `validTo`, bound to this
   * frame's target — the store's own window-end owner, reached through the
   * runtime port.
   */
  applyNodeWindowEnd: (
    input: Readonly<{ kind: string; id: string; validTo?: string }>,
  ) => Promise<void>;
  /**
   * Endpoint liveness verdicts this attempt already read, by node key. An
   * attempt is one write plan: inside its transaction the endpoint locks the
   * reads took are still held, so a later slice can reuse the verdict.
   */
  endpointLiveness: Map<string, boolean>;
  /**
   * Whether other writers can contend for endpoint rows — false when the
   * target's declared write fence serializes writers, where a skipped live
   * node needs no locked re-read.
   */
  endpointLocksContend: boolean;
}>;

/** Restores one import update attempt before its caller classifies a refusal. */
async function runImportUpdateAttempt<Value>(
  frame: Pick<
    ImportWriteFrame,
    | "operation"
    | "target"
    | "allocateEdgeSavepoint"
    | "transactionMode"
    | "statementExecution"
  >,
  work: () => Promise<Value>,
): Promise<Value> {
  if (
    frame.transactionMode === "none" ||
    !frame.statementExecution.supported ||
    isSavepointlessSession(frame.target) ||
    !operationMayReachUntrustedMember(frame.operation)
  ) {
    return work();
  }
  const outcome = await runRecordedTransactionSavepoint<
    | Readonly<{ kind: "resolved"; value: Value }>
    | Readonly<{ kind: "rejected"; error: unknown }>
  >(
    frame.operation,
    frame.target,
    frame.statementExecution,
    frame.allocateEdgeSavepoint(),
    async () => {
      try {
        const value = await work();
        return { action: "release", value: { kind: "resolved", value } };
      } catch (error) {
        return {
          action: "rollback",
          value: { kind: "rejected", error },
          cause: error,
        };
      }
    },
    "s4-attempt",
  );
  if (outcome.kind === "rejected") throw outcome.error;
  return outcome.value;
}

/**
 * How a node the import accounted for became a valid edge endpoint:
 * `"written"` — created or updated by this attempt, inside its own write
 * transaction; `"skippedLive"` — an existing live row the import left alone.
 */
type ImportedNodeOrigin = "written" | "skippedLive";

/** The nodes this attempt accounted for, by node key. */
type ImportedNodes = Map<string, ImportedNodeOrigin>;

/**
 * The counters, error list, and imported-id set one import write-plan attempt
 * accumulates. Never shared across attempts: a rolled-back commit's growth in
 * these must not leak into the attempt that succeeds. Exported for the same
 * declaration-file reason as {@link NodeSchemaEntry} — it is
 * {@link runImportWritePlanAttempt}'s return type, and that function is
 * test-only.
 */

export type ImportAttemptState = Readonly<{
  result: ImportResult;
  errors: ImportError[];
  importedNodeIds: ImportedNodes;
}>;

/** Fresh, empty attempt state. Called once at the top of every attempt. */
function createImportAttemptState(): ImportAttemptState {
  return {
    result: emptyImportResult(),
    errors: [],
    importedNodeIds: new Map<string, ImportedNodeOrigin>(),
  };
}

/**
 * The inputs one import write-plan attempt needs that stay fixed across every
 * attempt a retry owner might drive it through: schema maps, the resolved
 * capability verdicts, and the target-independent pieces of the import
 * request. None of it is mutated by an attempt, and the verdicts specifically
 * must stay bound to the root `backend` they were resolved from — re-deriving
 * them from a transaction target would answer a different question than the
 * one `importGraphData` already asked once at its own root.
 */
export type ImportAttemptInputs<G extends GraphDef> = Readonly<{
  graphId: string;
  graph: G;
  schema: SqlSchema;
  registry: KindRegistry;
  data: GraphData;
  nodeSchemas: ReadonlyMap<string, NodeSchemaEntry>;
  edgeSchemas: ReadonlyMap<string, EdgeSchemaEntry>;
  options: ResolvedImportOptions;
  runtime: ReturnType<typeof storeRuntime<G>>;
  batchPointRead: BundleVerdictOf<typeof BATCH_POINT_READ>;
  uniqueSidecarBatch: BundleVerdictOf<typeof UNIQUE_SIDECAR_BATCH>;
  statementExecution: BundleVerdictOf<typeof STATEMENT_EXECUTION>;
}>;

/**
 * One row-work attempt of an import's write plan — the function
 * `importGraphData` hands to `runWritePlan` as its `rowWork`. Builds fresh
 * attempt state via {@link createImportAttemptState}, threads it through node,
 * identity-fold, and edge processing, and returns it, so a rolled-back
 * attempt leaves nothing behind for a later one to read.
 *
 * `importGraphData` reaches this function through `runWritePlan`, whose
 * `runInWriteTransaction` replays the whole attempt through `runRetriedUnit`
 * when the store owns a unit its fence can refuse — an import into a graph
 * with an acyclic or composition relation (the frame's lock-only reason), in
 * a transaction TypeGraph opened on a keyed fence — and for any import on an
 * `"optimistic-retry"` backend. A replay calls
 * this function again on the new transaction, which is why it never reuses
 * state across attempts.
 *
 * Exported for `tests/transaction-retry.test.ts` ONLY, which drives this
 * function directly through `runRetriedUnit` and a fault-injected backend to
 * prove attempt state is fresh every time. No published entrypoint
 * re-exports it.
 */
export async function runImportWritePlanAttempt<G extends GraphDef>(
  inputs: ImportAttemptInputs<G>,
  session: WriteSession,
  // The operation the import's write frame runs under: its recorded control
  // statements and identity writes go through it.
  operation: OperationEntry,
  target: WriteTarget,
  overlaidSession: OverlaidSessionMint,
  transactionMode: WriteTransactionMode,
  lock: GraphWriteLock,
): Promise<ImportAttemptState> {
  const { result, errors, importedNodeIds } = createImportAttemptState();
  // Every required-existence part THIS import creates, keyed by
  // `makeNodeKey`, and every edge it writes. Frame-scoped, like
  // `pendingMatchIdentityOwners`: nodes are written before any edge is even
  // seen (`processNodes` then `processEdges`), so whether a part ended up
  // attached can only be decided once the whole edge set is written — except
  // for a part nothing can attach, which is settled here, before any row.
  const declaresRequiredParts = declaresRequiredCompositionParts(
    inputs.registry,
  );
  const requiredPartLedger: RequiredPartLedger = {
    declaresRequiredParts,
    unattachableParts:
      declaresRequiredParts ?
        await readUnattachableRequiredParts(
          target,
          inputs.graphId,
          inputs.registry,
          inputs.data,
        )
      : new Set(),
    pendingParts: new Map(),
    partUpdates: new Map(),
    edgeWrites: new Map(),
  };
  let nextEdgeSavepointId = 0;
  const frame: ImportWriteFrame = {
    session,
    operation,
    target,
    allocateEdgeSavepoint: () =>
      `typegraph_import_edge_row_${++nextEdgeSavepointId}`,
    transactionMode,
    overlaidSession,
    batchPointRead: inputs.batchPointRead,
    uniqueSidecarBatch: inputs.uniqueSidecarBatch,
    statementExecution: inputs.statementExecution,
    lock,
    graph: inputs.graph,
    schema: inputs.schema,
    applyNodeWindowEnd: (input) =>
      inputs.runtime.applyImportedNodeWindowEnd(operation, input),
    endpointLiveness: new Map<string, boolean>(),
    endpointLocksContend: !serializesWriters(resolveWriteFencePlan(target)),
  };
  await processNodes(
    frame,
    inputs.graphId,
    inputs.registry,
    inputs.data.nodes,
    inputs.nodeSchemas,
    inputs.options,
    result,
    errors,
    importedNodeIds,
    requiredPartLedger,
  );
  await inputs.runtime.foldImportedIdentityNodes(
    operation,
    inputs.data.nodes
      .filter((node) => importedNodeIds.has(makeNodeKey(node.kind, node.id)))
      .map((node) => ({ kind: node.kind, id: node.id })),
  );
  await processEdges(
    frame,
    inputs.graphId,
    inputs.registry,
    inputs.data.edges,
    inputs.edgeSchemas,
    inputs.nodeSchemas,
    inputs.options,
    result,
    errors,
    importedNodeIds,
    requiredPartLedger,
    // Every required part this import created is judged once every edge in
    // the payload is written — inside the edge phase, because a composition
    // move set must re-judge its own parts after this one. Runs AFTER
    // `foldImportedIdentityNodes` above (which needs the full node batch) — a
    // part purged here undoes that fold itself, through
    // `runtime.detachDeletedImportedIdentityNode`, rather than never having
    // been folded in the first place.
    () =>
      assertImportedRequiredPartsAttached(
        frame,
        inputs.graphId,
        inputs.registry,
        inputs.runtime,
        requiredPartLedger,
        result,
        importedNodeIds,
        errors,
      ),
  );
  if (inputs.data.identity !== undefined) {
    await importIdentitySection(
      inputs.runtime,
      operation,
      inputs.graphId,
      inputs.data.identity,
      result,
      errors,
    );
  }
  return { result, errors, importedNodeIds };
}

function distinctKinds(
  rows: readonly Readonly<{ kind: string }>[],
): readonly string[] {
  return [...new Set(rows.map(({ kind }) => kind))];
}

async function importGraphData<G extends GraphDef>(
  store: Store<G>,
  data: GraphData,
  options: ResolvedImportOptions,
): Promise<ImportResult> {
  // Reject an identity payload aimed at an identity-disabled graph, and
  // runtime-validate the (bounded) identity section, BEFORE any entity write —
  // see assertIdentityImportSupported / validateIdentitySection.
  assertIdentityImportSupported(store, data.identity !== undefined);
  validateIdentitySection(data.identity);
  if (data.identity !== undefined) {
    assertStateIdentityCarriesNoHistory(
      data.identity.mode,
      (data.identity.transitions?.length ?? 0) > 0,
      data.identity.retention,
    );
    createIdentityTransitionShapeCheck()(data.identity.transitions ?? []);
  }
  assertIdentityTransitionsRestoreSupported(
    store,
    (data.identity?.transitions?.length ?? 0) > 0,
    data.identity?.retention,
  );

  const graph = store.graph;
  const graphId = store.graphId;
  const backend = storeBackend(store);
  const runtime = storeRuntime(store);
  const registry = store.registry;
  // Resolved ONCE against the caller-visible ROOT backend, then threaded into
  // the write-plan context and every transaction frame (ruling B8 spec item
  // 2). Never re-resolve against a transaction target: the verdict answers
  // what the backend promises, while the binder separately proves that the
  // actual port can serve that promise and fails loud on a mismatch.
  const batchPointRead = batchPointReadVerdict(backend);
  const uniqueSidecarBatch = uniqueSidecarBatchVerdict(backend);
  const statementExecution = statementExecutionVerdict(backend);

  // Fenced or refused, before any write. An import writes claim rows like every
  // other writer, but it takes no per-graph lock and it is not covered by
  // `runInWriteTransaction`'s refusal, because it declares no
  // `fencesConstraintProbe` (that option also decides the lock, and a per-graph
  // mutex held for a whole bulk load is a different decision — see
  // `graphOwesClaims`). So it asks the same question directly. The subject is
  // the graph rather than the payload deliberately: `importGraphStream` imports
  // per chunk and cannot see the whole payload, and refusing on chunk k with
  // k-1 chunks committed is a worse answer than refusing up front.
  const owedClaimReason = graphOwesClaims(graph, registry);
  const claimRefusal =
    owedClaimReason === undefined ? undefined : (
      constraintFenceRefusal({ graphId }, backend, owedClaimReason)
    );
  if (claimRefusal !== undefined) throw claimRefusal;

  // The lock-only question is separate from the claim question above and can
  // answer differently: acyclicity (`lockOnly`) has no claim row to
  // substitute for the per-graph lock import otherwise takes none of, so a
  // graph with an acyclic edge kind and no claim-backed constraint at all
  // would sail past the check above and reach a transactionless backend
  // unfenced. Answered per graph, before the first chunk, same as the claim
  // question — see `graphOwesLockOnlyFence`.
  const owedLockOnlyReason = graphOwesLockOnlyFence(graph, registry);
  const lockOnlyRefusal =
    owedLockOnlyReason === undefined ? undefined : (
      constraintFenceRefusal({ graphId }, backend, owedLockOnlyReason)
    );
  if (lockOnlyRefusal !== undefined) throw lockOnlyRefusal;

  // An `onConflict: "update"` import updates existing rows of the kinds it
  // names, and an update of a kind with uniqueness claims runs only where the
  // read it is planned from is held (`assertNodeUpdatePreconditionSupported`):
  // refused here, before the first chunk, rather than per row once a chunk
  // has committed. Per graph, for the reason the claim question above is.
  if (options.onConflict === "update") {
    for (const [kind, registration] of Object.entries(graph.nodes)) {
      const claimReads = nodeUpdateClaimReads(
        graphId,
        registry,
        kind,
        registration.unique ?? [],
      );
      if (claimReads !== undefined) {
        assertNodeUpdatePreconditionSupported(backend, claimReads);
      }
    }
  }

  // Build lookup maps for schema validation
  const nodeSchemas = buildNodeSchemaMap(graph);
  const edgeSchemas = buildEdgeSchemaMap(graph);
  for (const [kind, entry] of edgeSchemas) {
    assertEdgeMatchIdentityBackendSupport(
      entry.registration.matchIdentity,
      backend.capabilities,
      kind,
    );
  }

  // Fixed across every attempt a single write-plan callback runs; built once,
  // never mutated, and threaded into runImportWritePlanAttempt so the same
  // schema maps, verdicts, and request pieces reach whichever attempt(s) run.
  const attemptInputs: ImportAttemptInputs<G> = {
    graphId,
    graph,
    schema: store.revisionSchema,
    registry,
    data,
    nodeSchemas,
    edgeSchemas,
    options,
    runtime,
    batchPointRead,
    uniqueSidecarBatch,
    statementExecution,
  };

  // One transaction on a transactional backend; runs directly otherwise, with
  // the per-graph write lock taken before any row work — see runWritePlan and
  // the runInWriteTransaction contract underneath it, the shared
  // lock-before-rows discipline every writer follows. That contract may replay
  // the attempt on a new transaction — see runImportWritePlanAttempt's doc
  // comment.
  const { result, errors } = await runWritePlan(
    {
      graph,
      graphId,
      registry,
      // Interning (`createClaimsVerdictThunk`'s `WeakMap`) makes this the SAME
      // thunk object the store's own operations use for this backend — a
      // second, independent memoization for the same backend is exactly what
      // interning exists to rule out.
      claimsVerdict: createClaimsVerdictThunk(backend),
      uniqueSidecarBatch,
      statementExecution,
      schemaVersion: store.introspect().schemaVersion,
      // `storeCaptureEnabled`, not the public `historyEnabled` getter: this
      // feeds the write pipeline's `ctx.historyEnabled`, which decides
      // whether node/edge-operations write to TypeGraph's own recorded
      // relations — engine-native `history: true` never does, even though
      // the public getter now answers `true` for it too.
      historyEnabled: storeCaptureEnabled(store),
      revisionTrackingEnabled: store.revisionTrackingEnabled,
      revisionSchema: store.revisionSchema,
      // HOW this caller takes position 3. `lockIdentityImportTarget` is
      // `lockIdentityGraph` on an identity graph and a no-op otherwise, so the
      // participation below is unconditional and the acquirer owns the
      // "identity is configured" test, exactly as before the migration.
      identityLock: (target) => runtime.lockIdentityImportTarget(target),
    },
    // An import writes node rows AND edge rows in one frame, so it declares the
    // mixed family explicitly instead of receiving either narrower session.
    // The constraint probe is the lock-only reason ONLY (never the claim
    // reason above): a claim-backed axis is fenced by its reservation row,
    // never by this lock, so passing it here would take a lock this import
    // has never needed and does not document taking. `undefined` when the
    // graph declares no acyclic edge kind, matching every prior release's
    // behavior byte-for-byte.
    mixedWritePlan(owedLockOnlyReason, true),
    backend,
    ({
      session,
      target,
      overlaidSession,
      lock,
      transactionMode,
      frame: operation,
    }) =>
      runImportWritePlanAttempt(
        attemptInputs,
        session,
        operation,
        target,
        overlaidSession,
        transactionMode,
        lock,
      ),
  ).catch((error: unknown) => {
    throw explainIndexRowTooLarge(error, {
      backend,
      declarations: graph.indexes,
      registry,
      written: {
        node: distinctKinds(data.nodes),
        edge: distinctKinds(data.edges),
      },
    });
  });

  // A bulk load runs against stale planner statistics until ANALYZE runs
  // (documented regressions: 0.5ms → 5ms traversals on Postgres, 0.9ms →
  // 23ms fulltext on SQLite), so a mutating import refreshes them once,
  // after the transaction commits.
  //
  // Best-effort: by this point the import is committed, so a failed
  // statistics refresh must not convert the completed (non-atomic on some
  // backends, non-retryable) import into a thrown failure — it degrades to
  // a warning, and the caller can run `store.refreshStatistics()`.
  await refreshStatisticsAfterImport(store, options, result, "importGraph");

  return {
    ...result,
    success: errors.length === 0,
    errors,
  };
}

/**
 * Imports a header-first stream of bounded interchange chunks.
 *
 * Each chunk is committed through the same implementation as an in-memory
 * {@link importGraph}, so validation and conflict semantics stay identical; the
 * chunk calls skip only that function's own lease claim, which this loop already
 * holds on their behalf.
 * Chunks are individually atomic on transactional backends; a consumer needing
 * all-or-nothing behavior can import into a disposable working-copy backend and
 * publish it only after this function succeeds.
 *
 * Nodes must precede edges. Once a node chunk commits, edge validation reads the
 * target store rather than retaining every imported node id in memory.
 *
 * Every rule {@link importGraph} applies to "the document" applies here to one
 * chunk: its evaluation order and the pairing of a composition move's two
 * rows into one unit. A move whose rows land in different chunks is therefore
 * not paired, and an earlier chunk stays committed when a later one is
 * refused. Chunk boundaries are the caller's, so keep a move's rows in one
 * chunk when it must be atomic.
 *
 * Refused with a typed {@link ConfigurationError}
 * (`IMPORT_STREAM_REQUIRED_COMPOSITION_UNSUPPORTED`) before any chunk is read
 * when the target graph declares a required-existence composition part kind:
 * a part and the edge attaching it arrive in different chunks, so only
 * {@link importGraph}'s single transaction can check the part's attachment.
 *
 * Refused with a typed {@link ConfigurationError} when the target writes through
 * a serialized database connection that another long-lived interchange stream
 * already holds — either because this stream came from a snapshot export on that
 * connection, or because ANY export snapshot or streaming import holds it when
 * the first chunk arrives (which covers a stream the caller has wrapped). The
 * error's `details.heldBy` names the holder's kind and `details.code` the
 * condition: `INTERCHANGE_SHARED_SERIALIZED_BACKEND_SNAPSHOT` (or
 * `INTERCHANGE_SAME_SQLITE_BACKEND_SNAPSHOT`) behind an export snapshot,
 * `INTERCHANGE_SERIALIZED_IMPORT_IN_PROGRESS` behind another import.
 *
 * Once accepted, the import holds that connection's one stream lease for the
 * whole call — every chunk AND the trailing statistics refresh, which is a
 * write like any other — so any export snapshot or second import that tries to
 * start while a write of this import is still to come is the side refused, and
 * this import keeps running instead of stalling against a transaction it can
 * never write past.
 *
 * Connections we cannot observe are not detected: two clients dialed at one
 * server, or two SQLite handles on one file, are independent and are not
 * refused. Neither is a connection whose driver we cannot positively identify as
 * single-connection — see the residual gap documented in
 * `backend/transaction-resource.ts`.
 */
export async function importGraphStream<G extends GraphDef>(
  target: ImportTarget<G>,
  chunks: AsyncIterable<GraphInterchangeChunk>,
  rawOptions: ImportOptions,
): Promise<ImportResult> {
  const resolved = resolveIngestionImportTarget<G>(target);
  // As in `importGraph`: that copy also holds the connection lease and each
  // chunk transaction.
  if (resolved.copy === "another-copy") {
    return resolved.interchange.importGraphStream(chunks, rawOptions);
  }
  const store = resolved.store;
  const options = parseInterchangeOptions(
    "importGraphStream",
    ImportOptionsSchema,
    rawOptions,
  );
  const targetBackend = storeBackend(store);
  const refusal = streamedImportRefusal(store, exportStreamBackend(chunks));
  if (refusal?.reason === "requiredComposition") {
    throw streamedRequiredCompositionRefusal(store.graphId);
  }
  if (refusal?.reason === "exportContention") {
    throw serializedStreamRefusal({
      graphId: store.graphId,
      requested: "import-stream",
      heldBy: "export-snapshot",
      detector: refusal.detector,
    });
  }
  const result = emptyImportResult();
  let header: GraphDataHeader | undefined;
  let receivedEdges = false;
  let receivedIdentity = false;
  let receivedIdentityTransitions = false;
  // One shape check for the whole stream, so every transitions chunk is held
  // to the same order and id uniqueness a single document is, across chunk
  // boundaries.
  const checkTransitionShape = createIdentityTransitionShapeCheck();
  let releaseImportLease: (() => void) | undefined;

  try {
    for await (const chunk of chunks) {
      // The pre-flight check above needs the stream to still identify its source
      // backend, which any user wrapper (a delegating generator, `Readable.from`,
      // a tee) erases. By the time the FIRST chunk arrives the export's snapshot
      // transaction is already open and the registry says so itself, so a wrapped
      // stream fails the same way an unwrapped one does instead of stalling
      // behind a transaction that cannot end until this loop does.
      //
      // The claim is EXCLUSIVE and its check-and-register is one synchronous
      // section inside `acquireSerializedStreamLease`, so the two long-lived
      // streams can never both conclude the connection was free — and the
      // holder it reports may be an export snapshot OR another streaming
      // import, which nests its chunk transactions inside this one's just as
      // fatally. Whoever gets here second is refused; an export starting
      // mid-import is refused by `exportGraphStream` claiming the same lease, so
      // an import whose earlier chunks are already committed is never aborted
      // for someone else's stream. Nothing between the claim and the assignment
      // can throw, so the `finally` below owns every release path.
      if (releaseImportLease === undefined) {
        const lease = acquireSerializedStreamLease(
          targetBackend,
          "import-stream",
        );
        if (!lease.acquired) {
          throw serializedStreamRefusal({
            graphId: store.graphId,
            requested: "import-stream",
            heldBy: lease.heldBy,
          });
        }
        releaseImportLease = lease.release;
      }
      switch (chunk.type) {
        case "header": {
          if (header !== undefined) {
            throw new Error(
              "Graph interchange stream emitted more than one header.",
            );
          }
          // The header is bounded, so validate it at the runtime stream
          // boundary. In particular, an invalid identity profile/mode must not
          // slip through merely because the stream's identity assertion chunk is
          // empty.
          validateStreamHeader(chunk.header);
          // Reject an identity-bearing header aimed at an identity-disabled
          // graph before any chunk is processed, matching importGraph's guard.
          assertIdentityImportSupported(
            store,
            chunk.header.identity !== undefined,
          );
          // Same guard as importGraph's upfront check, using the header's
          // `hasTransitions` announcement in place of the array itself — the
          // "identity-transitions" chunk always arrives last, after nodes,
          // edges and identity assertions have already been written.
          if (chunk.header.identity !== undefined) {
            assertStateIdentityCarriesNoHistory(
              chunk.header.identity.mode,
              chunk.header.identity.hasTransitions === true,
              chunk.header.identity.retention,
            );
          }
          assertIdentityTransitionsRestoreSupported(
            store,
            chunk.header.identity?.hasTransitions === true,
            chunk.header.identity?.retention,
          );
          header = chunk.header;
          break;
        }
        case "nodes": {
          if (header === undefined) {
            throw new Error(
              "Graph interchange stream must start with a header.",
            );
          }
          if (
            receivedEdges ||
            receivedIdentity ||
            receivedIdentityTransitions
          ) {
            const after =
              receivedEdges ? "edges"
              : receivedIdentity ? "identity assertions"
              : "identity transitions";
            throw new Error(
              `Graph interchange stream cannot emit nodes after ${after}.`,
            );
          }
          if (chunk.nodes.length === 0) break;
          mergeImportResult(
            result,
            await importGraphData(
              store,
              graphDataForChunk(header, chunk.nodes, [], []),
              {
                ...options,
                refreshStatistics: false,
              },
            ),
          );
          throwIfStreamChunkFailed(result, options);
          break;
        }
        case "edges": {
          if (header === undefined) {
            throw new Error(
              "Graph interchange stream must start with a header.",
            );
          }
          if (receivedIdentity || receivedIdentityTransitions) {
            throw new Error(
              "Graph interchange stream cannot emit edges after identity assertions.",
            );
          }
          receivedEdges = true;
          if (chunk.edges.length === 0) break;
          mergeImportResult(
            result,
            await importGraphData(
              store,
              graphDataForChunk(header, [], chunk.edges, []),
              {
                ...options,
                refreshStatistics: false,
              },
            ),
          );
          throwIfStreamChunkFailed(result, options);
          break;
        }
        case "identity": {
          if (header === undefined) {
            throw new Error(
              "Graph interchange stream must start with a header.",
            );
          }
          if (header.identity === undefined) {
            throw new Error(
              "Graph interchange stream emitted identity rows without an identity header.",
            );
          }
          if (receivedIdentityTransitions) {
            throw new Error(
              "Graph interchange stream cannot emit identity assertions after identity transitions.",
            );
          }
          receivedIdentity = true;
          if (chunk.assertions.length === 0) break;
          mergeImportResult(
            result,
            await importGraphData(
              store,
              graphDataForChunk(header, [], [], chunk.assertions),
              { ...options, refreshStatistics: false },
            ),
          );
          throwIfStreamChunkFailed(result, options);
          break;
        }
        case "identity-transitions": {
          if (header === undefined) {
            throw new Error(
              "Graph interchange stream must start with a header.",
            );
          }
          if (header.identity === undefined) {
            throw new Error(
              "Graph interchange stream emitted identity transitions without an identity header.",
            );
          }
          // The header is the only place a stream announces a restore before
          // its first write — the history-off refusal depends on it — so
          // transitions it never announced are refused rather than restored.
          if (
            !streamHeaderAnnouncesRestore(header) &&
            chunk.transitions.length > 0
          ) {
            throw new Error(
              "Graph interchange stream emitted identity transitions its header did not announce (identity.hasTransitions).",
            );
          }
          checkTransitionShape(chunk.transitions);
          receivedIdentityTransitions = true;
          mergeImportResult(
            result,
            await importGraphData(
              store,
              graphDataForChunk(header, [], [], [], chunk.transitions),
              { ...options, refreshStatistics: false },
            ),
          );
          throwIfStreamChunkFailed(result, options);
          break;
        }
      }
    }
    if (header === undefined) {
      throw new Error(
        "Graph interchange stream ended before emitting a header.",
      );
    }
    if (streamHeaderAnnouncesRestore(header) && !receivedIdentityTransitions) {
      throw streamTransitionsMissingError();
    }
    // The trailing ANALYZE is a WRITE on the target connection, exactly like
    // the chunks were, so it belongs inside the lease rather than after it.
    // Releasing at the end of the chunk loop instead left this write outside
    // every guard: on a serialized connection an export snapshot opening in
    // that window takes the one connection ANALYZE has to run on and does not
    // give it back until the export ends, and the refresh's best-effort
    // handling swallowed the result as a warning. The lease now spans every
    // write this call makes — the same span `withImportStreamLease` gives
    // `importGraph`, whose refresh has always been inside it.
    await refreshStatisticsAfterImport(
      store,
      options,
      result,
      "importGraphStream",
    );
  } finally {
    // One release for every exit — the loop's, the missing-header throw, and
    // the refresh's — so "the lease lives exactly as long as the writes" holds
    // on the error paths too.
    releaseImportLease?.();
  }
  return { ...result, success: result.errors.length === 0 };
}

export function summarizeImportErrors(errors: readonly ImportError[]): string {
  return errors
    .map(
      (entry) =>
        `${entry.entityType} ${entry.kind} ${entry.id}: ${entry.error}`,
    )
    .join("; ");
}

function throwIfStreamChunkFailed(
  result: ImportResult,
  options: ResolvedImportOptions,
): void {
  if (options.onStreamChunkError === "continue" || result.errors.length === 0) {
    return;
  }
  throw new Error(
    "Graph interchange stream aborted after a chunk reported import errors. " +
      `Reported errors: ${summarizeImportErrors(result.errors)}. ` +
      'Earlier chunks remain committed; use onStreamChunkError: "continue" for best-effort ingestion.',
  );
}

/**
 * Why {@link importGraphStream} would refuse to stream into `store` from an
 * export read through `sourceBackend`, or `undefined` when it can stream. The
 * one owner of that decision: the streamed import raises it before reading a
 * chunk, and a caller choosing between the streamed and the materialized
 * import (`graph-merge`'s clone) asks it first.
 *
 * - `"requiredComposition"`: the graph declares required-existence parts.
 *   Every chunk commits on its own and a part's attaching edge arrives in a
 *   later chunk than the part, so the required-existence check is exact only
 *   inside ONE transaction, which `importGraph` provides.
 * - `"exportContention"`: the export would hold the connection the import
 *   writes through, as decided by `snapshotExportContention` (which abstains
 *   under `execution.interactiveTransactions: false`, where nothing is held
 *   open and refusing would refuse work that succeeds).
 */
export function streamedImportRefusal<G extends GraphDef>(
  store: Store<G>,
  sourceBackend: GraphBackend | undefined,
):
  | Readonly<{ reason: "requiredComposition" }>
  | Readonly<{ reason: "exportContention"; detector: SnapshotExportContention }>
  | undefined {
  if (declaresRequiredCompositionParts(store.registry)) {
    return { reason: "requiredComposition" };
  }
  const detector =
    sourceBackend === undefined ? undefined : (
      snapshotExportContention(sourceBackend, storeBackend(store))
    );
  return detector === undefined ? undefined : (
      { reason: "exportContention", detector }
    );
}

function streamedRequiredCompositionRefusal(
  graphId: string,
): ConfigurationError {
  return new ConfigurationError(
    "Streamed import cannot validate required-existence composition parts: each chunk commits separately, so a part would commit before the edge that attaches it.",
    {
      code: "IMPORT_STREAM_REQUIRED_COMPOSITION_UNSUPPORTED",
      graphId,
    },
    {
      suggestion:
        "Use importGraph(), which writes every node and edge in one transaction and checks each required part's attachment there.",
    },
  );
}

/**
 * Rejects an identity payload aimed at an identity-disabled graph BEFORE any
 * entity write. The internal identity import coordinator raises the same
 * typed `ConfigurationError` (code `IDENTITY_IMPORT_REQUIRES_PROFILE`), but only
 * after `processNodes`/`processEdges` have run — a partial write on a
 * non-transactional backend — and only for a NON-empty assertions array (an
 * empty envelope short-circuits and silently succeeds there). This guard fires
 * first and regardless of assertion count.
 */
function assertIdentityImportSupported<G extends GraphDef>(
  store: Store<G>,
  hasIdentitySection: boolean,
): void {
  if (hasIdentitySection && store.graph.identity === undefined) {
    throw new ConfigurationError(
      "Cannot import identity assertions into an identity-disabled graph.",
      { code: "IDENTITY_IMPORT_REQUIRES_PROFILE", graphId: store.graphId },
    );
  }
}

/**
 * Rejects an archival transitions/retention payload aimed at a store that
 * keeps no TypeGraph transition log (history off, or engine-native recorded
 * time) BEFORE any entity write. Whether a payload is a restore at all is
 * {@link isIdentityTransitionRestore}'s decision — the same one the restore
 * itself takes — so a document this guard lets through is never refused later
 * for being a restore.
 *
 * `importIdentityTransitionsAtTarget` (`store.ts`) raises the same
 * `IdentityReplayError` (both gate on TypeGraph capture, never the public
 * `historyEnabled` getter, which is also true for engine-native history) as
 * a backstop,
 * but only from the LAST import section — after nodes, edges and identity
 * assertions have already committed durably on a non-transactional target,
 * or after they have queued inside a transaction that a later error would
 * still have to unwind. This guard runs first: from
 * {@link importGraphData}'s upfront validation for the atomic path (which
 * already has the full `transitions` array in hand), and from
 * `importGraphStream`'s "header" chunk arm for the streaming path (which
 * does not — by protocol the `identity-transitions` chunk is always last,
 * so the header's `hasTransitions` announcement is the only pre-write
 * signal available).
 */
function assertIdentityTransitionsRestoreSupported<G extends GraphDef>(
  store: Store<G>,
  hasTransitions: boolean,
  retention: Readonly<{ prunedBeforeRevision: number }> | undefined,
): void {
  if (
    isIdentityTransitionRestore(
      hasTransitions,
      retention?.prunedBeforeRevision,
    ) &&
    !storeCaptureEnabled(store)
  ) {
    throw identityTransitionLogUnavailableError(
      store.graphId,
      store.recordedTimeOwnership,
      "archival transition restore",
    );
  }
}

/**
 * A `state` identity section carries current truth only, never explanation:
 * one naming transitions or a retention watermark is a shape defect, refused
 * before the import's first write (and, for a stream, at its header) rather
 * than after the node and edge writes, where a backend without a transaction
 * would already have committed them.
 */
function assertStateIdentityCarriesNoHistory(
  mode: IdentityInterchangeMode,
  hasTransitions: boolean,
  retention: InterchangeIdentityRetention | undefined,
): void {
  if (mode !== "state") return;
  if (hasTransitions) {
    throw new ValidationError(
      "State identity import cannot carry archival transitions.",
      {
        issues: [
          {
            path: "identity.transitions",
            message: 'transitions is only valid for mode: "archival".',
            code: "IDENTITY_STATE_IMPORT_TRANSITIONS",
          },
        ],
      },
    );
  }
  if (retention !== undefined) {
    throw new ValidationError(
      "State identity import cannot carry a retention watermark.",
      {
        issues: [
          {
            path: "identity.retention",
            message: 'retention is only valid for mode: "archival".',
            code: "IDENTITY_STATE_IMPORT_RETENTION",
          },
        ],
      },
    );
  }
}

/** Whether a stream header announces an archival transition restore its last chunk must carry. */
function streamHeaderAnnouncesRestore(header: GraphDataHeader): boolean {
  return (
    header.identity !== undefined &&
    isIdentityTransitionRestore(
      header.identity.hasTransitions === true,
      header.identity.retention?.prunedBeforeRevision,
    )
  );
}

/**
 * The refusal for a stream whose header announced a transition restore but
 * that ended without the `identity-transitions` chunk carrying it: a
 * truncated stream, or a writer that left out the trailing chunk. Accepting
 * it would drop the transitions and the retention cut the header promised. Raised at the end of the stream, after the earlier chunks
 * committed, because only the end shows the chunk is missing.
 */
function streamTransitionsMissingError(): ValidationError {
  return new ValidationError(
    "Graph interchange stream ended without the identity transitions its header announced (identity.hasTransitions / identity.retention).",
    {
      issues: [
        {
          path: "identity.transitions",
          message:
            "The header announced an archival transition restore, but no identity-transitions chunk arrived.",
          code: "IDENTITY_IMPORT_STREAM_TRANSITIONS_MISSING",
        },
      ],
    },
  );
}

/**
 * Runtime-validates just the identity section of an otherwise pre-typed
 * `GraphData`. {@link importGraph} deliberately trusts the type for the
 * (potentially graph-sized) node and edge arrays to preserve its per-row
 * performance, but a JS caller can still smuggle an out-of-domain `relation` or
 * a non-canonical timestamp straight into SQL — which SQLite accepts and
 * PostgreSQL rejects, a backend-parity divergence. The identity section is
 * bounded, so parsing only it closes that gap without the whole-envelope cost.
 */
function validateIdentitySection(identity: GraphData["identity"]): void {
  if (identity === undefined) return;
  const parsed = InterchangeIdentitySchema.safeParse(identity);
  if (parsed.success) return;
  throw new ValidationError(
    `Invalid identity interchange section: ${parsed.error.message}`,
    {
      issues: zodIssuesToValidationIssues(parsed.error),
    },
    { cause: parsed.error },
  );
}

/**
 * An identity assertion is neither a node nor an edge, so it carries its own
 * `entityType`. The identity analogue of a node or edge kind is the relation
 * asserted, and the entity id is the assertion id. A failure that cannot be
 * attributed to a document assertion — which the coordinator's own error
 * details should always allow — falls back to naming the target graph, so the
 * entry still reaches the caller rather than being dropped or rethrown.
 */
const IDENTITY_IMPORT_ERROR_ENTITY_TYPE = "identity";
const IDENTITY_IMPORT_ERROR_PATH = "identity.assertions";
const UNATTRIBUTED_IDENTITY_ERROR_KIND = "assertion";
const IDENTITY_IMPORT_ID_CONFLICT_CODE = "IDENTITY_IMPORT_ID_CONFLICT";

function identityImportError(
  assertion: InterchangeIdentityAssertion | undefined,
  graphId: string,
  message: string,
): ImportError {
  const path =
    assertion === undefined ?
      IDENTITY_IMPORT_ERROR_PATH
    : `${IDENTITY_IMPORT_ERROR_PATH}[${assertion.id}]`;
  return {
    entityType: IDENTITY_IMPORT_ERROR_ENTITY_TYPE,
    kind: assertion?.relation ?? UNATTRIBUTED_IDENTITY_ERROR_KIND,
    id: assertion?.id ?? graphId,
    error: `${path}: ${message}`,
  };
}

function isIdConflictError(error: unknown): error is ConfigurationError {
  return (
    error instanceof ConfigurationError &&
    error.details["code"] === IDENTITY_IMPORT_ID_CONFLICT_CODE
  );
}

function touchesRef(
  assertion: InterchangeIdentityAssertion,
  ref: Readonly<{ kind: string; id: string }>,
): boolean {
  return (
    (assertion.a.kind === ref.kind && assertion.a.id === ref.id) ||
    (assertion.b.kind === ref.kind && assertion.b.id === ref.id)
  );
}

/**
 * Converts a per-document identity failure into an {@link ImportError}, or
 * returns `undefined` for anything that is not one — a configuration or
 * programming fault must still propagate.
 */
function asIdentityImportError(
  assertions: readonly InterchangeIdentityAssertion[],
  graphId: string,
  error: unknown,
): ImportError | undefined {
  // The coordinator tags the error with the id of the assertion it was
  // APPLYING — exact attribution. The endpoint heuristics below are only the
  // fallback for an untagged error: they pick the first assertion touching
  // the endpoints, which is wrong whenever an earlier assertion over the same
  // pair succeeded.
  const tagged = taggedAssertion(assertions, error);
  if (error instanceof NodeNotFoundError) {
    const ref = error.details;
    const assertion =
      tagged ?? assertions.find((candidate) => touchesRef(candidate, ref));
    return identityImportError(assertion, graphId, error.message);
  }
  if (error instanceof IdentityContradictionError) {
    const { a, b } = error.details;
    const assertion =
      tagged ??
      assertions.find(
        (candidate) => touchesRef(candidate, a) && touchesRef(candidate, b),
      );
    return identityImportError(assertion, graphId, error.message);
  }
  if (isIdConflictError(error)) {
    const assertion = assertions.find(
      (candidate) => candidate.id === error.details["assertionId"],
    );
    return identityImportError(assertion, graphId, error.message);
  }
  if (isIdentityAssertionValidationError(error)) {
    const issue = error.details.issues[0];
    const message =
      issue === undefined ?
        error.message
      : `${error.message} (${issue.message})`;
    return identityImportError(
      assertions.find((candidate) => candidate.id === issue?.assertionId),
      graphId,
      message,
    );
  }
  return undefined;
}

/**
 * The assertion the coordinator tagged onto the error via
 * `IDENTITY_IMPORT_FAILED_ASSERTION` — exact, structural attribution for any
 * error shape.
 */
function taggedAssertion(
  assertions: readonly InterchangeIdentityAssertion[],
  error: unknown,
): InterchangeIdentityAssertion | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const id = (error as Record<PropertyKey, unknown>)[
    IDENTITY_IMPORT_FAILED_ASSERTION
  ];
  if (typeof id !== "string") return undefined;
  return assertions.find((candidate) => candidate.id === id);
}

/**
 * A `ValidationError` the identity import coordinator raised about assertion
 * CONTENT (ended rows in state mode, out-of-bounds validity windows, unknown
 * kinds, unnormalized pairs, self-assertions). Every issue it emits is pathed
 * at `identity.assertions` and carries the offending assertion's id
 * structurally in `assertionId` — attribution never parses the
 * human-readable message. A validation error shaped any other way is a
 * document-shape or programming fault and must still propagate.
 */
function isIdentityAssertionValidationError(
  error: unknown,
): error is ValidationError {
  return (
    error instanceof ValidationError &&
    error.details.issues.length > 0 &&
    error.details.issues.every(
      (issue) =>
        issue.path === "identity.assertions" && issue.assertionId !== undefined,
    )
  );
}

/**
 * Applies the identity section, recording a per-document failure in
 * `result.errors` instead of aborting the whole import.
 *
 * {@link importGraph} promises `{ success: false, errors }` for content the
 * target rejects, and the node and edge paths honor that by recording the
 * offending row and moving on. The identity coordinator instead throws, so a
 * missing endpoint, a contradiction against the target graph, or a reused
 * assertion id escaped the transaction and turned a rejected assertion into a
 * thrown import — discarding the valid node and edge work alongside it.
 *
 * Assertions the coordinator applied before the failing one stay committed,
 * exactly as rows accepted before a failing node do. The tagged error carries
 * the coordinator's completed counts so the returned result describes those
 * durable partial effects accurately.
 */
async function importIdentitySection<G extends GraphDef>(
  runtime: ReturnType<typeof storeRuntime<G>>,
  operation: OperationEntry,
  graphId: string,
  identity: NonNullable<GraphData["identity"]>,
  result: ImportResult,
  errors: ImportError[],
): Promise<void> {
  try {
    const summary = await runtime.importIdentityAssertionsAtTarget(
      operation,
      identity.assertions,
      identity.mode,
    );
    result.identity.created += summary.created;
    result.identity.skipped += summary.skipped;
  } catch (error) {
    const entry = asIdentityImportError(identity.assertions, graphId, error);
    if (entry === undefined) throw error;
    const progress = identityImportProgress(error);
    result.identity.created += progress.created;
    result.identity.skipped += progress.skipped;
    errors.push(entry);
  }
  await importIdentityTransitionsSection(runtime, operation, identity);
}

/**
 * Restores an archival payload's `transitions` section, if any — a verbatim
 * restore (see "Archival transitions and the retention watermark" in the
 * identity documentation): no closure repair, no renumbering, nothing reported back on
 * {@link ImportResult} (there is no live-conflict dimension to count, unlike
 * assertions). Never reached for `state` mode, which carries current truth
 * only: {@link assertStateIdentityCarriesNoHistory} refused a `state` payload
 * naming transitions or a watermark before the first write.
 */
async function importIdentityTransitionsSection<G extends GraphDef>(
  runtime: ReturnType<typeof storeRuntime<G>>,
  operation: OperationEntry,
  identity: NonNullable<GraphData["identity"]>,
): Promise<void> {
  const { transitions = [], retention } = identity;
  if (
    !isIdentityTransitionRestore(
      transitions.length > 0,
      retention?.prunedBeforeRevision,
    )
  )
    return;
  await runtime.importIdentityTransitionsAtTarget(
    operation,
    transitions,
    retention === undefined ? undefined : (
      {
        revision: retention.prunedBeforeRevision,
        recordedAt: retention.prunedBeforeRecordedAt,
      }
    ),
  );
}

function identityImportProgress(
  error: unknown,
): Readonly<{ created: number; skipped: number }> {
  if (typeof error !== "object" || error === null) {
    return { created: 0, skipped: 0 };
  }
  const progress = (error as Record<PropertyKey, unknown>)[
    IDENTITY_IMPORT_PROGRESS
  ];
  if (
    typeof progress !== "object" ||
    progress === null ||
    !("created" in progress) ||
    typeof progress.created !== "number" ||
    !("skipped" in progress) ||
    typeof progress.skipped !== "number"
  ) {
    return { created: 0, skipped: 0 };
  }
  return { created: progress.created, skipped: progress.skipped };
}

function validateStreamHeader(header: GraphDataHeader): void {
  const parsed = GraphDataHeaderSchema.safeParse(header);
  if (parsed.success) return;
  throw new ValidationError(
    `Invalid graph interchange stream header: ${parsed.error.message}`,
    {
      issues: zodIssuesToValidationIssues(parsed.error),
    },
    { cause: parsed.error },
  );
}

function emptyImportResult(): ImportResult {
  return {
    success: true,
    nodes: { created: 0, updated: 0, skipped: 0 },
    edges: { created: 0, updated: 0, skipped: 0 },
    identity: { created: 0, skipped: 0 },
    errors: [],
  };
}

function graphDataForChunk(
  header: GraphDataHeader,
  nodes: GraphData["nodes"],
  edges: GraphData["edges"],
  assertions: readonly InterchangeIdentityAssertion[],
  // Present ONLY for the "identity-transitions" chunk — its absence (as
  // opposed to an empty array) is what tells `importIdentityTransitionsSection`
  // this reconstructed document carries no transitions section at all, so the
  // nodes/edges/identity(assertions) chunk calls never redundantly re-write
  // the retention watermark. `header.identity.retention`, when the source
  // carried one, is likewise omitted on those same three chunk calls (it is
  // only ever attached alongside `transitions` below) for the same reason:
  // left in, every chunk would reconstruct a `retention`-bearing identity
  // section and re-invoke the watermark write once per chunk instead of once
  // for the whole stream.
  transitions?: readonly InterchangeIdentityTransition[],
): GraphData {
  const { identity, ...headerWithoutIdentity } = header;
  return {
    ...headerWithoutIdentity,
    nodes,
    edges,
    // `identity.hasTransitions` is a streaming-header-only announcement (see
    // `InterchangeIdentityHeaderSchema`) with no place on the reconstructed
    // per-chunk document — deliberately dropped, not spread through.
    ...(identity === undefined ?
      {}
    : {
        identity: {
          profile: identity.profile,
          mode: identity.mode,
          assertions: [...assertions],
          ...(transitions === undefined ?
            {}
          : {
              transitions: [...transitions],
              ...(identity.retention === undefined ?
                {}
              : { retention: identity.retention }),
            }),
        },
      }),
  };
}
function mergeImportResult(target: ImportResult, source: ImportResult): void {
  target.nodes.created += source.nodes.created;
  target.nodes.updated += source.nodes.updated;
  target.nodes.skipped += source.nodes.skipped;
  target.edges.created += source.edges.created;
  target.edges.updated += source.edges.updated;
  target.edges.skipped += source.edges.skipped;
  target.identity.created += source.identity.created;
  target.identity.skipped += source.identity.skipped;
  target.errors.push(...source.errors);
}

/**
 * Refreshes planner statistics after a mutating import.
 *
 * CALLED UNDER THE TARGET CONNECTION'S STREAM LEASE by every surface: ANALYZE
 * is a write, and a write that runs outside the lease can be stranded by an
 * export snapshot that takes the one connection it needs. `importGraph` holds
 * the lease through {@link withImportStreamLease} for its whole call;
 * `importGraphStream` holds its chunk-loop lease across this call too.
 *
 * Best-effort: by this point the import is committed, so a failed statistics
 * refresh must not convert the completed (non-atomic on some backends,
 * non-retryable) import into a thrown failure — it degrades to a warning, and
 * the caller can run `store.refreshStatistics()`.
 */
async function refreshStatisticsAfterImport<G extends GraphDef>(
  store: Store<G>,
  options: ResolvedImportOptions,
  result: ImportResult,
  surface: "importGraph" | "importGraphStream",
): Promise<void> {
  const mutationCount =
    result.nodes.created +
    result.nodes.updated +
    result.edges.created +
    result.edges.updated +
    result.identity.created;
  if ((options.refreshStatistics ?? true) && mutationCount > 0) {
    try {
      await store.refreshStatistics();
    } catch (error) {
      if (
        typeof console !== "undefined" &&
        typeof console.warn === "function"
      ) {
        console.warn(
          `[typegraph] ${surface} committed its rows but the follow-up ` +
            "statistics refresh failed; run store.refreshStatistics() to " +
            "give the planner fresh statistics.",
          error,
        );
      }
    }
  }
}

// ============================================================
// Schema Maps
// ============================================================

/**
 * Exported so it can appear (structurally, via {@link ImportAttemptInputs}) in
 * the declaration file for the test-only {@link runImportWritePlanAttempt} —
 * not otherwise part of any published entrypoint.
 */
export type NodeSchemaEntry = Readonly<{
  registration: NodeRegistration;
  schema: KindSchema;
}>;

/** See {@link NodeSchemaEntry}. */
export type EdgeSchemaEntry = Readonly<{
  registration: EdgeRegistration;
  schema: KindSchema;
}>;

/**
 * Exported alongside {@link runImportWritePlanAttempt} so
 * `tests/transaction-retry.test.ts` can build a real
 * {@link ImportAttemptInputs} without hand-rolling the registration shape a
 * schema-map entry carries. Not otherwise part of any published entrypoint.
 */
export function buildNodeSchemaMap(
  graph: GraphDef,
): ReadonlyMap<string, NodeSchemaEntry> {
  const map = new Map<string, NodeSchemaEntry>();

  for (const kindName of getNodeKinds(graph)) {
    const registration = graph.nodes[kindName];
    if (registration === undefined) continue;
    map.set(kindName, {
      registration,
      schema: registration.type.schema,
    });
  }

  return map;
}

/** See {@link buildNodeSchemaMap}. */
export function buildEdgeSchemaMap(
  graph: GraphDef,
): ReadonlyMap<string, EdgeSchemaEntry> {
  const map = new Map<string, EdgeSchemaEntry>();

  for (const kindName of getEdgeKinds(graph)) {
    const registration = graph.edges[kindName] as EdgeRegistration;
    map.set(kindName, {
      registration,
      schema: registration.type.schema,
    });
  }

  return map;
}

// ============================================================
// Node Processing
// ============================================================

/**
 * The required-existence parts in `data` that nothing can attach: no
 * composition edge in the payload names the part, and the target holds no
 * current attachment for it. Whatever the rest of the import writes, such a
 * part ends with no whole, so it is decided before the first row instead of
 * after the last edge — a row that is never written is never a row another
 * row of the same import collides with.
 *
 * Deliberately narrower than "will be refused". A part some payload edge
 * names, or the target already attaches, is judged on the written rows
 * ({@link assertImportedRequiredPartsAttached}): whether that edge attaches
 * it depends on rows this import has yet to write.
 */
async function readUnattachableRequiredParts(
  target: WriteTarget,
  graphId: string,
  registry: KindRegistry,
  data: GraphData,
): Promise<ReadonlySet<string>> {
  const namedByPayloadEdge = new Set<string>();
  for (const edge of data.edges) {
    const partSide = registry.compositionPartSide(edge.kind);
    if (partSide === undefined) continue;
    const { part } = orientCompositionEndpoints(partSide, edge.from, edge.to);
    namedByPayloadEdge.add(makeNodeKey(part.kind, part.id));
  }
  const candidates = new Map<string, PendingRequiredPart>();
  for (const node of data.nodes) {
    if (registry.compositionExistence(node.kind) !== "required") continue;
    const key = makeNodeKey(node.kind, node.id);
    if (namedByPayloadEdge.has(key)) continue;
    candidates.set(key, { kind: node.kind, id: node.id });
  }
  const unattachable = new Set<string>();
  const parts = [...candidates.values()];
  for (const page of chunk(parts, COMPOSITION_ATTACHMENT_PAGE_SIZE)) {
    const attachments = await readCompositionAttachmentsForPage(
      registry,
      target,
      graphId,
      page,
    );
    for (const part of page) {
      if (attachments.has(nodeRefKey(part))) continue;
      unattachable.add(makeNodeKey(part.kind, part.id));
    }
  }
  return unattachable;
}

/**
 * The refusal for a row that would CREATE a part
 * {@link readUnattachableRequiredParts} settled as unattachable — asked by
 * both create legs at the point each has found no existing row, and before
 * either probes a constraint on the part's behalf. A row for a part already
 * on the target is not a create and is not refused here.
 */
function unattachableRequiredPartRefusal(
  ledger: RequiredPartLedger,
  node: InterchangeNode,
): ProcessResult | undefined {
  if (!ledger.unattachableParts.has(makeNodeKey(node.kind, node.id))) {
    return undefined;
  }
  return {
    status: "error",
    error: unattachedRequiredPartMessage({ kind: node.kind, id: node.id }),
  };
}

/** The message a required part refused before its create, for want of any composition edge to attach it, is reported with. */
function unattachedRequiredPartMessage(part: PendingRequiredPart): string {
  return new CompositionExistenceError({
    partKind: part.kind,
    partId: part.id,
    situation: "create",
  }).message;
}

/**
 * The message a required part this import created and then removed is
 * reported with. It was written, but once every edge in the payload was it
 * still held no live whole: its composition edge was refused, ended, or named
 * a whole that is not live, or the whole holding it was itself removed. The
 * create-situation text ("no `partOf` was given") would name only the first
 * of those, and a payload that carried the edge would read it as wrong.
 */
function purgedRequiredPartMessage(part: PendingRequiredPart): string {
  return `${part.kind} "${part.id}" was removed: its kind requires a whole (\`existence: "required"\`), and once every edge in the payload was written it held no live whole — its composition edge was refused, ended, or named a whole that is not live, or the whole that held it was removed.`;
}

async function processNodes(
  frame: ImportWriteFrame,
  graphId: string,
  registry: KindRegistry,
  nodes: readonly InterchangeNode[],
  schemas: ReadonlyMap<string, NodeSchemaEntry>,
  options: ResolvedImportOptions,
  result: ImportResult,
  errors: ImportError[],
  importedNodeIds: ImportedNodes,
  requiredPartLedger: RequiredPartLedger,
): Promise<void> {
  const batchSize = options.batchSize;

  // Under `onConflict: "update"` each slice's prime holds the rows that slice
  // updates (`primeBatchValidationCaches`), after the slices ahead of it took
  // their claims. An update holding a later slice's row while it waits on one
  // of those keys would close a cycle with this import, so a document of more
  // than one slice holds every row it names first, before the first slice
  // claims anything, in the one order every node writer takes rows in
  // (`holdNodeRowsByKind`). The slices' primes then re-read rows this
  // transaction holds.
  if (options.onConflict === "update" && nodes.length > batchSize) {
    const idsByKind = new Map<string, Map<string, undefined>>();
    for (const node of nodes) {
      const ids = idsByKind.get(node.kind) ?? new Map<string, undefined>();
      ids.set(node.id, undefined);
      idsByKind.set(node.kind, ids);
    }
    await holdNodeRowsByKind(
      frame.operation,
      graphId,
      idsByKind,
      frame.batchPointRead,
    );
  }

  for (let index = 0; index < nodes.length; index += batchSize) {
    const batch = nodes.slice(index, index + batchSize);
    await processNodeSlice(
      frame,
      graphId,
      registry,
      batch,
      schemas,
      options,
      result,
      errors,
      importedNodeIds,
      requiredPartLedger,
    );
  }
}

function recordNodeOutcome(
  node: InterchangeNode,
  outcome: ProcessResult,
  result: ImportResult,
  errors: ImportError[],
  importedNodeIds: ImportedNodes,
): void {
  switch (outcome.status) {
    case "created": {
      result.nodes.created++;
      importedNodeIds.set(makeNodeKey(node.kind, node.id), "written");
      break;
    }
    case "updated": {
      result.nodes.updated++;
      importedNodeIds.set(makeNodeKey(node.kind, node.id), "written");
      break;
    }
    case "skipped": {
      result.nodes.skipped++;
      // A live skipped row is still a valid edge endpoint; a tombstone
      // is not.
      if (outcome.liveTarget) {
        importedNodeIds.set(makeNodeKey(node.kind, node.id), "skippedLive");
      }
      break;
    }
    case "error": {
      errors.push({
        entityType: "node",
        kind: node.kind,
        id: node.id,
        error: outcome.error,
      });
      break;
    }
  }
}

type NodeImportCandidate = Readonly<{
  node: InterchangeNode;
  schemaEntry: NodeSchemaEntry;
  props: Record<string, unknown>;
  draft: NodeCreateDraft;
}>;

/**
 * Processes one batchSize slice of nodes with batched round trips:
 * one `getNodes` per kind for existence, one `checkUniqueBatch` per
 * (constraint, kind) for uniqueness pre-checks (both priming the shared
 * batch validation caches), then one fused batch create for the accepted
 * rows — the multi-row insert and its batched side effects, in that order,
 * as one session call. Per-row semantics are unchanged — conflicts route by
 * `onConflict`, a uniqueness conflict is a per-row error entry, and rows
 * repeating an id already seen in the slice defer to the per-row path after
 * the flush (so they observe the first occurrence's row exactly as the
 * sequential implementation did).
 */
async function processNodeSlice(
  frame: ImportWriteFrame,
  graphId: string,
  registry: KindRegistry,
  batch: readonly InterchangeNode[],
  schemas: ReadonlyMap<string, NodeSchemaEntry>,
  options: ResolvedImportOptions,
  result: ImportResult,
  errors: ImportError[],
  importedNodeIds: ImportedNodes,
  requiredPartLedger: RequiredPartLedger,
): Promise<void> {
  const record = (node: InterchangeNode, outcome: ProcessResult): void => {
    recordNodeOutcome(node, outcome, result, errors, importedNodeIds);
    // A freshly created required-existence part owes a live whole before
    // this import commits — tracked here, judged by
    // `assertImportedRequiredPartsAttached` once every edge is written.
    if (registry.compositionExistence(node.kind) !== "required") return;
    const key = makeNodeKey(node.kind, node.id);
    if (outcome.status === "created") {
      requiredPartLedger.pendingParts.set(key, {
        kind: node.kind,
        id: node.id,
      });
    } else if (
      outcome.status === "updated" &&
      requiredPartLedger.pendingParts.has(key)
    ) {
      // A later row for a part this import created: counted as an update,
      // and taken back with the part if the part is refused.
      requiredPartLedger.partUpdates.set(
        key,
        (requiredPartLedger.partUpdates.get(key) ?? 0) + 1,
      );
    }
  };

  // Pass 1 (synchronous): kind + property + validity validation, and
  // in-slice duplicate deferral.
  const candidates: NodeImportCandidate[] = [];
  const deferred: InterchangeNode[] = [];
  const seenKeys = new Set<string>();
  for (const node of batch) {
    const schemaEntry = schemas.get(node.kind);
    if (!schemaEntry) {
      record(node, {
        status: "error",
        error: `Unknown node kind: ${node.kind}`,
      });
      continue;
    }
    const propsResult = validateImportProperties(
      node.properties,
      schemaEntry.schema,
      options.onUnknownProperty,
    );
    if (!propsResult.success) {
      record(node, { status: "error", error: propsResult.error });
      continue;
    }
    const validityError = validateValidityWindow(node);
    if (validityError !== undefined) {
      record(node, { status: "error", error: validityError });
      continue;
    }
    const key = makeNodeKey(node.kind, node.id);
    if (seenKeys.has(key)) {
      deferred.push(node);
      continue;
    }
    seenKeys.add(key);
    candidates.push({
      node,
      schemaEntry,
      props: propsResult.data,
      draft: {
        kind: node.kind,
        id: node.id,
        // Interchange rows always carry an explicit id.
        idProvided: true,
        nodeKind: schemaEntry.registration.type,
        uniqueConstraints: schemaEntry.registration.unique ?? [],
        validatedProps: propsResult.data,
        // NodeCreateDraft.validFrom is string | undefined (never null) — it
        // only feeds batch validation-cache priming, which never inspects
        // it, so normalizing the explicit-NULL sentinel away here is inert.
        // The actual insert (buildImportInsertParams) reads node.validFrom
        // directly and preserves the null.
        validFrom: node.validFrom ?? undefined,
        validTo: node.validTo,
      },
    });
  }

  // Prime the validation caches with batched reads, then route each row
  // against memory in input order.
  const {
    reads,
    reader: validationBackend,
    registerPendingNode,
    registerPendingUniqueEntries,
    registerAppliedNodeUpdate,
    reconcileRefusedNodeUpdate,
    forgetAttemptedNodeClaims,
    seedNodeRow,
    seedUniqueRow,
  } = createNodeBatchValidationSeams(graphId, registry, frame.target);
  await primeBatchValidationCaches(
    {
      graphId,
      registry,
      batchPointRead: frame.batchPointRead,
      uniqueSidecarBatch: frame.uniqueSidecarBatch,
    },
    candidates.map((candidate) => candidate.draft),
    frame.target,
    { seedNodeRow, seedUniqueRow },
    // Under `onConflict: "update"` a primed existing row is the row its
    // update is planned from, so the prime is that update's locked read.
    options.onConflict === "update" ? "update" : "create",
  );

  // The in-slice update leg runs on a session over the pending-aware overlay,
  // not on the frame's own: `reviseNode` plans its uniqueness through the same
  // handle it writes with, and that plan must see a value an unflushed create
  // EARLIER in this slice already reserved — so the row degrades to a per-row
  // error exactly as the sequential path does, rather than claiming the key on
  // the real backend and colliding with that create at flush (which would
  // throw and roll back the whole import). The overlay overrides reads only;
  // every write it is handed still lands on the real backend. The frame is
  // handed the same read spec this slice reads through, so the two views
  // cannot answer differently.
  const overlaidSession = frame.overlaidSession(reads);
  const accepted: NodeImportCandidate[] = [];
  for (const candidate of candidates) {
    const { node, schemaEntry, props } = candidate;
    const uniqueConstraints = schemaEntry.registration.unique ?? [];
    const existing = await validationBackend.getNode(
      graphId,
      node.kind,
      node.id,
    );

    if (existing) {
      switch (options.onConflict) {
        case "skip": {
          record(node, {
            status: "skipped",
            liveTarget: isLiveNodeRow(existing),
          });
          break;
        }
        case "error": {
          record(node, {
            status: "error",
            error: `Node already exists: ${node.kind}:${node.id}`,
          });
          break;
        }
        case "update": {
          if (!isLiveNodeRow(existing)) {
            // Import never resurrects a tombstone — see processNode.
            record(node, { status: "skipped", liveTarget: false });
            break;
          }
          const updateWindow = validateUpdateValidityWindow(
            node,
            existing.valid_from,
          );
          if (!updateWindow.ok) {
            record(node, { status: "error", error: updateWindow.error });
            break;
          }
          const update = await runImportUpdateAttempt(frame, () =>
            updateImportedNode(overlaidSession, node, {
              existing,
              schema: schemaEntry.registration.type.schema,
              validatedProps: props,
              uniqueConstraints,
              windowFence: updateWindow.value,
              windowEndFrame: frame,
            }),
          ).catch((error: unknown) => {
            if (
              mayContinue(frame.operation) &&
              error instanceof DatabaseOperationError &&
              error.details.reason === "no_row_returned"
            ) {
              return { outcome: "refused" as const, error: error.message };
            }
            throw error;
          });
          // Whatever the outcome, the real backend's uniqueness rows may no
          // longer match what the slice primed for this row; reconcile the
          // shared prime caches so a later create in this slice sees the
          // reservations as they stand (matching the sequential path, which
          // reads them afresh). A refusal wrote nothing, but the claim that
          // refused it may be another session's, primed here as free.
          switch (update.outcome) {
            case "updated": {
              registerAppliedNodeUpdate(
                node.kind,
                node.id,
                rowPropsToObject(existing.props),
                props,
                uniqueConstraints,
              );
              break;
            }
            case "target-changed": {
              await reconcileRefusedNodeUpdate(
                node.kind,
                node.id,
                rowPropsToObject(existing.props),
                uniqueConstraints,
              );
              break;
            }
            case "refused": {
              forgetAttemptedNodeClaims(
                node.kind,
                node.id,
                props,
                uniqueConstraints,
              );
              break;
            }
          }
          record(
            node,
            update.outcome === "updated" ?
              { status: "updated" }
            : { status: "error", error: update.error },
          );
          break;
        }
      }
      continue;
    }

    const unattachable = unattachableRequiredPartRefusal(
      requiredPartLedger,
      node,
    );
    if (unattachable !== undefined) {
      record(node, unattachable);
      continue;
    }

    // Both declared node constraints are probed here, per row, against the
    // pending-aware overlay — so an in-slice pair (a `Person` and a `Company`
    // sharing an id, two rows apart) is seen through `pendingNodes` and refuses
    // the SECOND row while the first commits. The claim behind these probes is
    // the fence for a concurrent violation, and that one aborts the import;
    // this is the half that must not.
    const constraintResult = await catchDeclaredConstraintRefusal(async () => {
      await checkUniquenessConstraints(
        { graph: frame.graph, graphId, registry, backend: validationBackend },
        node.kind,
        node.id,
        props,
        uniqueConstraints,
      );
      await checkDisjointnessConstraint(
        { graphId, registry, backend: validationBackend },
        node.kind,
        node.id,
      );
    });
    if (!constraintResult.ok) {
      record(node, { status: "error", error: constraintResult.error });
      continue;
    }

    registerPendingNode(buildImportInsertParams(graphId, node, props));
    registerPendingUniqueEntries(node.kind, node.id, props, uniqueConstraints);
    accepted.push(candidate);
  }

  // Flush the accepted creates as ONE fused unit: the claim groups at their
  // declared placements, the multi-row insert, then the batched sync fans
  // (fulltext, embeddings). The session simply makes the group unbreakable. The
  // pre-insert claims are what make an import fenced at all — this writer takes
  // no per-graph lock, so a claim whose axis spans kinds is the only thing that
  // can refuse a peer, and it has to be issued BEFORE the rows it gates or a
  // refused batch would leave the violating rows behind for a caller that
  // recovers per row. The NO-RETURN batch shape, because import discards the
  // rows and the returning shape would emit a different statement.
  if (accepted.length > 0) {
    await frame.session.createNodesNoReturn(
      accepted.map((candidate) =>
        importNodeCreateWork(
          frame.graph,
          graphId,
          registry,
          candidate.node,
          candidate.schemaEntry.registration,
          candidate.props,
        ),
      ),
      [],
    );
    for (const candidate of accepted) {
      record(candidate.node, { status: "created" });
    }
  }

  // In-slice duplicate ids run per-row AFTER the flush so they observe the
  // first occurrence's committed row, exactly as the sequential path did.
  for (const node of deferred) {
    record(
      node,
      await processNode(
        frame,
        graphId,
        registry,
        node,
        schemas,
        options,
        requiredPartLedger,
      ),
    );
  }
}

function buildImportInsertParams(
  graphId: string,
  node: InterchangeNode,
  props: Record<string, unknown>,
): Parameters<GraphBackend["insertNode"]>[0] {
  return {
    graphId,
    kind: node.kind,
    id: node.id,
    props,
    ...(node.validFrom !== undefined && { validFrom: node.validFrom }),
    ...(node.validTo !== undefined && { validTo: node.validTo }),
  };
}

/**
 * The fused create unit for one imported node: the row params, the claims the
 * row owes, and the derived data it obliges, built together.
 *
 * ONE owner for all three, shared by the batched slice and the per-row fallback.
 * Before the migration each path spelled its own insert params, its own claim
 * seam call and its own side-effect record, which is the shape in which they
 * drift — and the shape in which a path forgets one of them entirely.
 */
function importNodeCreateWork(
  graph: GraphDef,
  graphId: string,
  registry: KindRegistry,
  node: InterchangeNode,
  registration: NodeRegistration,
  props: Record<string, unknown>,
): NodeCreateWork {
  const claim = {
    kind: node.kind,
    id: node.id,
    props,
    constraints: registration.unique ?? [],
  } satisfies NodeClaimItem;
  return {
    params: buildImportInsertParams(graphId, node, props),
    claim,
    claimPlan: planNodeCreateClaims({ graph, graphId, registry }, claim),
    sideEffects: {
      kind: node.kind,
      id: node.id,
      schema: registration.type.schema,
      props,
      uniqueConstraints: registration.unique ?? [],
    },
    projections: [],
  };
}

type ProcessResult =
  | { status: "created" }
  | { status: "updated" }
  /**
   * `liveTarget` distinguishes "skipped because a LIVE row already exists"
   * (a valid edge endpoint) from "skipped because the row is a tombstone"
   * (which must NOT be recorded as available — a live edge pointing at a
   * soft-deleted node violates the endpoint-liveness invariant the
   * collection API enforces).
   */
  | { status: "skipped"; liveTarget: boolean }
  | { status: "error"; error: string };

/**
 * What a guard hands back when its refusal is a PER-ROW fact: either the value
 * the guard produced, or the message recorded against that row while the import
 * keeps going. Shared by the declared-constraint guard and the window guard so
 * the two per-row recoveries have one shape.
 */
type PerRowGuardResult<T> =
  Readonly<{ ok: true; value: T }> | Readonly<{ ok: false; error: string }>;

/**
 * Runs `fn` and reports a DECLARED-CONSTRAINT refusal as a per-row result
 * instead of letting it abort the whole import. Any other error still
 * propagates.
 *
 * The subject is the family of refusals a declared constraint produces —
 * uniqueness, disjointness, edge cardinality and durable edge identity —
 * rather than one class of it.
 * A guard named for a single class is an invitation to forget the next family
 * that arrives, which is exactly how the disjointness gap this closes came
 * about: import gained a claim that could refuse a disjoint row and no per-row
 * recovery that recognized the refusal, so a violation would have aborted the
 * whole batch where the contract promises a refused ROW.
 */
async function catchDeclaredConstraintRefusal<T>(
  fn: () => T | Promise<T>,
): Promise<PerRowGuardResult<T>> {
  try {
    return { ok: true, value: await fn() };
  } catch (error) {
    if (isDeclaredConstraintRefusal(error)) {
      return { ok: false, error: error.message };
    }
    throw error;
  }
}

function isDeclaredConstraintRefusal(
  error: unknown,
): error is
  | UniquenessError
  | DisjointError
  | CardinalityError
  | CompositionError
  | CompositionExistenceError
  | EdgeMatchIdentityConflictError
  | EdgeAcyclicityError {
  return (
    error instanceof UniquenessError ||
    error instanceof DisjointError ||
    error instanceof CardinalityError ||
    error instanceof CompositionError ||
    error instanceof CompositionExistenceError ||
    error instanceof EdgeMatchIdentityConflictError ||
    error instanceof EdgeAcyclicityError
  );
}

function isEdgeMatchIdentityValueRefusal(
  error: unknown,
): error is ConfigurationError {
  if (!(error instanceof ConfigurationError)) return false;
  const code = error.details["code"];
  return (
    code === "EDGE_MATCH_IDENTITY_KEY_TOO_LARGE" ||
    code === "EDGE_MATCH_IDENTITY_VALUE_NOT_SCALAR"
  );
}

type EdgeCreateGuardResult<T> =
  | Readonly<{ ok: true; value: T }>
  | Readonly<{ ok: false; error: string; cause: Error }>;

type EdgeCreateGuardAttempt<T> = Readonly<{
  result: EdgeCreateGuardResult<T>;
  rollbackProtection: "savepoint" | "none";
}>;

/** Converts one row's durable-identity refusal into an import result. */
async function catchEdgeCreateRefusal<T>(
  fn: () => T | Promise<T>,
): Promise<EdgeCreateGuardResult<T>> {
  try {
    return { ok: true, value: await fn() };
  } catch (error) {
    if (
      isDeclaredConstraintRefusal(error) ||
      isEdgeMatchIdentityValueRefusal(error)
    ) {
      return { ok: false, error: error.message, cause: error };
    }
    throw error;
  }
}

/**
 * Runs the one edge statement whose database refusal is a per-row outcome.
 * PostgreSQL marks the surrounding transaction failed after its unique-index
 * error, so the failed statement must be isolated behind a savepoint. Pure
 * preparation and validation stay outside this helper: they cannot poison the
 * transaction and need no extra round trips.
 */
async function catchEdgeCreateRefusalWithSavepoint<T>(
  frame: Pick<
    ImportWriteFrame,
    | "operation"
    | "target"
    | "allocateEdgeSavepoint"
    | "transactionMode"
    | "statementExecution"
  >,
  fn: () => T | Promise<T>,
  options?: Readonly<{ allowDoomedBatchRefusal?: boolean }>,
): Promise<EdgeCreateGuardAttempt<T>> {
  const { target } = frame;
  if (frame.transactionMode === "none") {
    return {
      result: await catchEdgeCreateRefusal(fn),
      rollbackProtection: "none",
    };
  }
  if (!frame.statementExecution.supported || isSavepointlessSession(target)) {
    // Preserve compatibility for transactional backends without savepoints or
    // raw statement execution. A successful row remains successful; a refusal
    // after an unrolled-back effect or on a doomed transaction always throws
    // (except for durable-batch callers that immediately throw
    // `IMPORT_EDGE_BATCH_RETRY_REQUIRES_SAVEPOINT` on `rollbackProtection: "none"`).
    try {
      return {
        result: { ok: true, value: await fn() },
        rollbackProtection: "none",
      };
    } catch (error) {
      if (
        (options?.allowDoomedBatchRefusal === true ||
          !isOperationDoomed(frame.operation)) &&
        isEdgeMatchIdentityValueRefusal(error)
      ) {
        return {
          result: { ok: false, error: error.message, cause: error },
          rollbackProtection: "none",
        };
      }
      throw error;
    }
  }
  const statementExecution = frame.statementExecution;
  const result = await runRecordedTransactionSavepoint<
    EdgeCreateGuardResult<T>
  >(
    frame.operation,
    target,
    statementExecution,
    frame.allocateEdgeSavepoint(),
    async () => {
      const guarded = await catchEdgeCreateRefusal(fn);
      return guarded.ok ?
          { action: "release", value: guarded }
        : { action: "rollback", value: guarded, cause: guarded.cause };
    },
  );
  return { result, rollbackProtection: "savepoint" };
}

/**
 * The stable prefix on every per-row refusal caused by an import UPDATE whose
 * target stopped matching the row this import made its decision from.
 *
 * The node counterpart of {@link EDGE_IDENTITY_CONFLICT_CODE}. Nodes need no
 * identity code — their probe is kind-scoped and they have no endpoints — but
 * they do share the temporal half of the class: the update verdict is computed
 * from the PROBED row's `valid_from`, and a concurrent hard delete + recreate
 * can replace it between the probe and the write.
 */
const NODE_UPDATE_TARGET_CHANGED_CODE =
  "INTERCHANGE_NODE_UPDATE_TARGET_CHANGED";

/**
 * What one import node update did. `target-changed` is the row having moved
 * after the import read it (its write matched nothing), told apart from every
 * other per-row refusal because the row then holds what another session
 * wrote, not what this import read: a caller holding state primed from the
 * read must reconcile it.
 */
type ImportedNodeUpdate =
  | Readonly<{ outcome: "updated" }>
  | Readonly<{ outcome: "refused"; error: string }>
  | Readonly<{ outcome: "target-changed"; error: string }>;

/** The slice of an import write frame a node update that states `validTo` reads. */
type NodeWindowEndFrame = Pick<
  ImportWriteFrame,
  | "operation"
  | "target"
  | "allocateEdgeSavepoint"
  | "transactionMode"
  | "statementExecution"
  | "applyNodeWindowEnd"
>;

/**
 * Runs one node update's row write under the identity half of the window end
 * its document states, so the two stand or fall together.
 *
 * The identity half runs first, as every store update runs it: a `validTo` may
 * not end a node's window under an identity assertion that would outlive it,
 * and an end that does land is a membership boundary the transition log
 * records. A store update that refuses aborts its transaction, taking that
 * note with it. An import row that refuses is a per-row error and the
 * transaction goes on, so a row that states an end and then fails (a
 * uniqueness refusal the row's own claim raises, a target that changed) would
 * otherwise leave a `window-end` transition for an end that never landed. The
 * pair therefore runs behind a savepoint where one is available, which
 * restores the recorded state it noted along with the SQL. Without a
 * savepoint, a refused row withdraws the note directly.
 *
 * A row that states no end has no identity half and takes no savepoint.
 */
async function updateNodeUnderWindowEnd(
  frame: NodeWindowEndFrame,
  node: InterchangeNode,
  write: (protectedBySavepoint: boolean) => Promise<string | undefined>,
): Promise<string | undefined> {
  const applyWindowEnd = (): Promise<void> =>
    frame.applyNodeWindowEnd({
      kind: node.kind,
      id: node.id,
      ...(node.validTo !== undefined && { validTo: node.validTo }),
    });
  if (
    node.validTo === undefined ||
    frame.transactionMode === "none" ||
    !frame.statementExecution.supported ||
    isSavepointlessSession(frame.target)
  ) {
    const withdrawWindowEndNote = await collectRecordedIdentityTransitionNotes(
      frame.operation,
      frame.target,
      applyWindowEnd,
    );
    try {
      const rowError = await write(false);
      if (rowError !== undefined) withdrawWindowEndNote();
      return rowError;
    } catch (error) {
      withdrawWindowEndNote();
      throw error;
    }
  }
  return runRecordedTransactionSavepoint<string | undefined>(
    frame.operation,
    frame.target,
    frame.statementExecution,
    frame.allocateEdgeSavepoint(),
    async () => {
      await applyWindowEnd();
      const rowError = await write(true);
      return rowError === undefined ?
          { action: "release", value: undefined }
        : { action: "rollback", value: rowError, cause: new Error(rowError) };
    },
  );
}

/**
 * Updates an existing node under the effective validity lower bound this import
 * checked it carries, and reports a write that landed on nothing as a per-row
 * error.
 *
 * THE SINGLE OWNER of the node update leg, called by both the batched slice and
 * the sequential fallback, so the assertion cannot be threaded through one and
 * forgotten on the other.
 *
 * The `windowFence` is what makes the import's own window check
 * ({@link validateUpdateValidityWindow}) binding rather than advisory. When that
 * check reads the STORED `valid_from` — because the document stated a lower
 * bound to compare against it, or a lone `validTo` to invert against it — it
 * hands back an `expectedValidFrom` predicate, and a read-then-write pair keyed
 * on `(graph_id, kind, id)` alone would otherwise re-resolve that key between the
 * two under PostgreSQL READ COMMITTED: a concurrent hard delete + recreate could
 * leave the write applying a verdict computed for a row that no longer exists —
 * the document's `validFrom` silently ignored, or a `valid_to` persisted below
 * the new row's `valid_from`. The fence puts the bound in the UPDATE's own
 * `WHERE`.
 *
 * A document naming NEITHER bound gets an empty fence, and that is the point: its
 * verdict never looked at the row's lower bound, so a recreate that moved the
 * bound changed nothing this write decided, and refusing the props update would
 * refuse a write the equivalent `store.nodes.*.update` performs. The
 * `deleted_at IS NULL` fence of the live-row update still applies.
 */
async function updateImportedNode(
  session: WriteSession,
  node: InterchangeNode,
  args: Readonly<{
    existing: LiveNodeRow;
    schema: z.ZodType;
    validatedProps: Record<string, unknown>;
    uniqueConstraints: readonly UniqueConstraint[];
    windowFence: ValidityLowerBoundFence;
    windowEndFrame: NodeWindowEndFrame;
  }>,
): Promise<ImportedNodeUpdate> {
  const rewritten = rewrittenStoredProperties(
    { entityType: "node", kind: node.kind, id: node.id },
    args.schema,
    node.properties,
    args.existing.props,
    args.validatedProps,
  );
  if (rewritten !== undefined) return { outcome: "refused", error: rewritten };
  try {
    // The widened guard wraps a WRITE here, not a probe, so what it recovers
    // from is worth stating: `reviseNode` raises neither a `DisjointError` nor a
    // `CardinalityError` — an in-place update cannot change a node's kind, so it
    // re-derives no disjointness verdict, and it writes no edges — and the update
    // path's claim set carries uniqueness entries only. Widening the guard
    // therefore changes nothing here today; it is listed because a changed
    // contract re-audits its consumers.
    const rowError = await updateNodeUnderWindowEnd(
      args.windowEndFrame,
      node,
      async (protectedBySavepoint) => {
        try {
          // The fence is an ARGUMENT the method requires, not a spread the call
          // site may forget: the guard's verdict travels to the statement that
          // honors it, and an empty fence (`{}`) is the stated decision to
          // assert nothing rather than an omission.
          await session.reviseNode(
            {
              existing: args.existing,
              schema: args.schema,
              claimTransition: nodeClaimTransition(
                args.existing,
                rowPropsToObject(args.existing.props),
                args.validatedProps,
                args.uniqueConstraints,
              ),
              ...(node.validTo !== undefined && { validTo: node.validTo }),
            },
            { validityLowerBound: args.windowFence },
          );
          return;
        } catch (error) {
          if (
            isDeclaredConstraintRefusal(error) &&
            (protectedBySavepoint ||
              !isOperationDoomed(args.windowEndFrame.operation))
          ) {
            return error.message;
          }
          throw error;
        }
      },
    );
    return rowError === undefined ?
        { outcome: "updated" }
      : { outcome: "refused", error: rowError };
  } catch (error) {
    if (error instanceof IdentityEndpointValidityError) {
      return { outcome: "refused", error: error.message };
    }
    if (
      isOperationDoomed(args.windowEndFrame.operation) ||
      !(error instanceof DatabaseOperationError) ||
      error.details.reason !== "no_row_returned"
    ) {
      throw error;
    }
    return {
      outcome: "target-changed",
      error:
        `${NODE_UPDATE_TARGET_CHANGED_CODE}: Node "${node.kind}:${node.id}" was ` +
        "not updated: no live node matching the id, the version and props it " +
        "was read with, and the validity bound this import checked remained " +
        "when the write ran, so the row changed or was removed after it was " +
        "checked. Re-export the source and retry.",
    };
  }
}

/**
 * The stable prefix on every per-row refusal caused by an incoming edge naming
 * an id that a DIFFERENT edge already occupies, so a caller can recognize the
 * condition without parsing prose — the same `CODE: message` idiom the validity
 * window refusals use.
 *
 * ONE code for the whole immutable-identity class — kind AND endpoints — rather
 * than a second code for endpoint mismatches. The condition is a single fact
 * ("the row under this id is not the edge this document describes"), the
 * recovery is a single action ("give it a distinct id, or import it under the
 * identity the stored row carries"), and a caller that had to match two prefixes
 * to catch one condition would eventually match only one. The message names
 * which components differ; the prefix says what class of thing went wrong.
 *
 * The token still reads `…_KIND_CONFLICT` because it is a PUBLISHED, branchable
 * prefix (documented in `interchange.md`) and renaming it would silently break
 * every caller filtering on it; the constant is named for what it now covers.
 */
const EDGE_IDENTITY_CONFLICT_CODE = "INTERCHANGE_EDGE_KIND_CONFLICT";

/** The immutable identity of a stored edge, as the probe reports it. */
type StoredEdgeIdentity = Readonly<{
  kind: string;
  from_kind: string;
  from_id: string;
  to_kind: string;
  to_id: string;
}>;

/**
 * Whether an existing row is actually the edge this document is describing.
 *
 * THE SINGLE OWNER of that decision, consulted by both edge-import paths (the
 * batched slice and the per-row fallback) before ANY conflict strategy runs.
 *
 * Edge ids are graph-global while every interchange edge states a kind AND both
 * endpoints, and the existence probe (`getEdge` / `getEdges`) is keyed on
 * `(graph_id, id)` alone — so an incoming edge whose id is already taken by a
 * DIFFERENT edge finds that row and, without this check, was treated as the same
 * edge by all three strategies: `update` wrote the incoming props onto the other
 * row with nothing in `result.errors`, and `skip` counted the document's edge as
 * already present when nothing matching was ever there. Both are silent, and the
 * id is unique per graph, so the incoming edge cannot be created under it
 * either. Reporting is the only honest outcome.
 *
 * Compares the FULL immutable identity — kind and all four endpoint components —
 * not kind alone. Kind is not an identity: an id already held by an edge of the
 * same kind pointing somewhere else is just as much "not this edge", and a
 * kind-only comparison reported `updated: 1` while overwriting that row's props
 * and silently retaining its old endpoints (endpoints are immutable, so the
 * document's stated `from`/`to` were simply discarded). Every component is
 * checked because every component is immutable for a given row.
 *
 * Deliberately checked ABOVE the `onConflict` switch rather than inside each
 * arm: the question "is this the same edge?" is prior to "what do we do about
 * the same edge?", and answering it per-arm is how two of the three arms came
 * to answer it differently.
 *
 * Nodes need no equivalent: their probe is `getNode(graphId, kind, id)`, which
 * is kind-scoped, and a node has no endpoints — so a cross-kind id collision
 * simply reads as absent there.
 */
function edgeIdentityConflict(
  edge: InterchangeEdge,
  existing: StoredEdgeIdentity,
): string | undefined {
  const differences = [
    ...(existing.kind === edge.kind ?
      []
    : [`kind "${existing.kind}" (document states "${edge.kind}")`]),
    ...((
      existing.from_kind === edge.from.kind && existing.from_id === edge.from.id
    ) ?
      []
    : [
        `from "${existing.from_kind}:${existing.from_id}" (document states ` +
          `"${edge.from.kind}:${edge.from.id}")`,
      ]),
    ...(existing.to_kind === edge.to.kind && existing.to_id === edge.to.id ?
      []
    : [
        `to "${existing.to_kind}:${existing.to_id}" (document states ` +
          `"${edge.to.kind}:${edge.to.id}")`,
      ]),
  ];
  if (differences.length === 0) return undefined;
  return (
    `${EDGE_IDENTITY_CONFLICT_CODE}: Edge "${edge.id}" already exists with a ` +
    `different immutable identity — ${differences.join("; ")}. Edge ids are ` +
    "unique per graph, so the incoming edge can neither update nor be created " +
    "under that id. Give it a distinct id, or import it under the identity the " +
    "stored row already carries."
  );
}

/**
 * Updates an existing edge under the full immutable identity the caller checked
 * it carries, and reports a write that landed on nothing as a per-row error.
 *
 * All five identity components are stated so the predicate lives in the UPDATE's
 * own `WHERE` — the contract on {@link UpdateEdgeParams}, and the only placement
 * a concurrent hard-delete-and-recreate cannot slip past, because a
 * read-then-write pair keyed on `(graph_id, id)` alone re-resolves that id
 * between the probe and the write under PostgreSQL READ COMMITTED. Omitting them
 * made the import's own identity check advisory: correct until raced.
 *
 * The endpoints move together with `kind` rather than being left out because
 * they are "less likely" to be raced: the window is the same window, and this
 * import HAS checked all five against a row it read, which is exactly the
 * precondition {@link UpdateEdgeParams} states for asserting them.
 *
 * The effective `valid_from` joins them for a DIFFERENT reason, and the doc on
 * {@link UpdateEdgeParams.expectedValidFrom} spells it out: the five identity
 * components are asserted because they are immutable, the bound because it is
 * NOT. {@link validateUpdateValidityWindow} decides from the row's stored
 * `valid_from` — whether the document may state a lower bound this update will
 * not apply, and whether its `validTo` sits above the bound the row keeps — so a
 * recreate that satisfies all five identity components while carrying a
 * different bound would still land a verdict computed for a row that is gone.
 *
 * Which is why the bound arrives as the guard's own `windowFence` rather than as
 * a value this function re-derives: it is present exactly when the verdict read
 * it. A document naming neither `validFrom` nor `validTo` read nothing, so it is
 * fenced on identity alone and a recreate that only moved the bound no longer
 * refuses its props update.
 *
 * When the predicate does match nothing, the backend reports it as a
 * `no_row_returned` {@link DatabaseOperationError}. By then this import has
 * already checked the identity against a row it read, so reaching here means the
 * target changed underneath us — a per-row fact about one edge, not a reason to
 * abort an import whose earlier rows are already written.
 */
async function updateImportedEdge(
  frame: ImportWriteFrame,
  graphId: string,
  registry: KindRegistry,
  edge: InterchangeEdge,
  existing: EdgeRow,
  props: Readonly<Record<string, unknown>>,
  windowFence: ValidityLowerBoundFence,
  move?: CompositionMoveHalf,
): Promise<string | undefined> {
  // The same refusal a store edge update raises before it ends an open
  // window: a document's `validTo` must not detach a live required part —
  // unless this update is the first half of a move that attaches the part
  // again before the frame's savepoint is released.
  if (edgeWriteEndsOpenWindow(existing, edge.validTo)) {
    try {
      await assertCompositionExistencePreserved(
        {
          graphId,
          registry,
          lock: frame.lock,
          ...(move === undefined ?
            {}
          : { reattachedPart: move.reattachedPart }),
        },
        existing,
        frame.target,
      );
    } catch (error) {
      if (!(error instanceof CompositionExistenceError)) throw error;
      return `${error.code}: ${error.message}`;
    }
  }
  // A document's later `validTo` on an already-ended row widens its window.
  try {
    await assertCompositionWindowsDisjoint(
      { graphId, registry, lock: frame.lock },
      frame.target,
      {
        revisions: [
          {
            before: existing,
            after: { ...existing, valid_to: edge.validTo ?? existing.valid_to },
          },
        ],
      },
    );
  } catch (error) {
    if (!(error instanceof CompositionError)) throw error;
    return `${error.code}: ${error.message}`;
  }
  const { session } = frame;
  try {
    // Both halves of the predicate are stated as FENCES — required keys of the
    // method's fence record, applied into the statement's own `WHERE` by their
    // appliers — rather than assembled into the params here. The five identity
    // components because they are immutable and this import checked them; the
    // stored lower bound because the window guard read it.
    await runImportUpdateAttempt(frame, () =>
      session.reviseEdge(
        {
          id: edge.id,
          props,
          ...(edge.validTo !== undefined && { validTo: edge.validTo }),
          // Import re-admits no row to a counted population here (see below),
          // so it owes no claim.
          claims: [],
        },
        {
          validityLowerBound: windowFence,
          // Import re-admits no row to a counted population — it never resurrects
          // and never clears an end — so it reads no stored `valid_to` and asserts
          // none. `{}` is the stated decision, not an omission.
          validityUpperBound: {},
          // The document's props replace the stored ones whole, so nothing was
          // merged over the props this import read.
          storedProps: {},
          edgeIdentity: {
            kind: edge.kind,
            fromKind: edge.from.kind,
            fromId: edge.from.id,
            toKind: edge.to.kind,
            toId: edge.to.id,
          },
        },
      ),
    );
    return undefined;
  } catch (error) {
    if (
      !mayContinue(frame.operation) ||
      !(error instanceof DatabaseOperationError) ||
      error.details.reason !== "no_row_returned"
    ) {
      throw error;
    }
    return (
      `${EDGE_IDENTITY_CONFLICT_CODE}: Edge "${edge.id}" of kind "${edge.kind}" ` +
      `from "${edge.from.kind}:${edge.from.id}" to "${edge.to.kind}:${edge.to.id}" ` +
      "was not updated: no live edge matching the identity and the validity " +
      "bound this import checked remained when the write ran, so the row " +
      "changed or was removed after it was checked. Re-export the source and " +
      "retry."
    );
  }
}

/**
 * Applies the shared durable-identity update decision to interchange's
 * per-row result contract. Import validates props before reaching this seam,
 * so the before/after comparison is exactly the comparison a collection
 * update makes immediately before its write.
 */
function importedEdgeIdentityUpdateError(
  registration: EdgeRegistration,
  edge: InterchangeEdge,
  existing: NonNullable<Awaited<ReturnType<GraphBackend["getEdge"]>>>,
  props: Readonly<Record<string, unknown>>,
): string | undefined {
  return edgeMatchIdentityUpdateRefusal({
    identity: registration.matchIdentity,
    kind: edge.kind,
    id: edge.id,
    beforeProps: rowPropsToObject(existing.props),
    afterProps: props,
  })?.message;
}

/**
 * Runs a window guard and reports its refusal as a per-row error message
 * (recorded in the import result) instead of throwing, so one malformed row does
 * not abort the whole import. On success the guard's own verdict comes back, so
 * a write leg fences on what the guard decided rather than on a second spelling
 * of it. A window refusal that carries a stable issue code —
 * {@link INVERTED_VALIDITY_WINDOW_CODE} or
 * {@link IMMUTABLE_VALIDITY_LOWER_BOUND_CODE} — is prefixed with it, so the
 * refusal is recognizable without parsing prose.
 */
function windowResultOf<T>(assert: () => T): PerRowGuardResult<T> {
  try {
    return { ok: true, value: assert() };
  } catch (error) {
    if (error instanceof ValidationError) {
      const coded = error.details.issues.find(
        (issue) =>
          issue.code === INVERTED_VALIDITY_WINDOW_CODE ||
          issue.code === IMMUTABLE_VALIDITY_LOWER_BOUND_CODE,
      );
      if (coded !== undefined) {
        return { ok: false, error: `${coded.code}: ${error.message}` };
      }
    }
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/** {@link windowResultOf} for a guard whose only output is its refusal. */
function windowErrorOf(assert: () => void): string | undefined {
  const result = windowResultOf(assert);
  return result.ok ? undefined : result.error;
}

/**
 * Validates an entity's validity window against the two contracts `create` /
 * `update` enforce: canonical fixed-width UTC ISO-8601 timestamps, so no import
 * write path can persist a `valid_from` / `valid_to` that later mis-sorts as
 * text against an `asOf` read coordinate, and non-negative window WIDTH, so no
 * import document can persist a row that stopped being true before it started.
 * Import writes straight to the backend rather than through the store
 * operations layer, so it carries its own copy of both — this is the only place
 * the guarantee exists for an imported row.
 *
 * The interchange schema enforces the timestamp contract at the parse boundary,
 * but `importGraph` accepts a pre-typed `GraphData` and does not re-parse it, so
 * this is also the guarantee for callers that bypass the schema.
 *
 * This is the INSERT-shaped half, judged before the existence probe so a
 * malformed document is refused whether or not the row already exists. The
 * update legs additionally call {@link validateUpdateValidityWindow}, which
 * needs the row.
 */
function validateValidityWindow(
  entity: Readonly<{
    kind: string;
    id: string;
    validFrom?: string | null | undefined;
    validTo?: string | undefined;
  }>,
): string | undefined {
  return windowErrorOf(() => {
    // null is a confirmed open-left window (see InterchangeNodeSchema's
    // validFrom doc), not a value to format-check — treat it like
    // "not provided" here, same as the canonical-date validator does.
    validateOptionalCanonicalIsoDate(
      entity.validFrom ?? undefined,
      "validFrom",
    );
    validateOptionalCanonicalIsoDate(entity.validTo, "validTo");
    // On an INSERT only a stated pair is judged — a lone historical validTo
    // means "born already ended", exactly as it does on `create` (see
    // assertWritableValidityWindow) — and that is the WHOLE rule, not a partial
    // one: the insert path this feeds stamps NO lower bound for such a row
    // (`resolveStampedValidityLowerBound`), so a document accepted here cannot
    // become a row readable at no coordinate. `null` is a confirmed open-left
    // window and is not a lower bound at all.
    assertOrderedValidityWindow(
      `${entity.kind} "${entity.id}"`,
      entity.validFrom ?? undefined,
      entity.validTo,
    );
  });
}

/**
 * The composition window rule (`assertCompositionWindowCurrent`) for one
 * document edge, as the per-row error import reports: a composition edge may
 * not start or end later than the import's own clock. Judged on the
 * document's stated bounds, so it covers the insert and both update legs
 * alike — neither applies a bound the document does not state.
 */
function importedCompositionWindowError(
  registry: KindRegistry,
  edge: InterchangeEdge,
): string | undefined {
  const subject = compositionWindowSubject(registry, {
    kind: edge.kind,
    id: edge.id,
    fromKind: edge.from.kind,
    fromId: edge.from.id,
    toKind: edge.to.kind,
    toId: edge.to.id,
  });
  if (subject === undefined) return undefined;
  const refusal = compositionWindowRefusal(
    subject,
    { validFrom: edge.validFrom, validTo: edge.validTo },
    nowIso(),
  );
  return refusal === undefined ? undefined : (
      `${refusal.code}: ${refusal.message}`
    );
}

/**
 * The UPDATE-shaped half, for `onConflict: "update"` against a row that already
 * exists. All four update legs — batched and sequential, nodes and edges — send
 * the document's `validTo` to an in-place update of a LIVE row while its stored
 * `valid_from` stays put, so the document's end is held to that bound exactly as
 * `store.nodes.*.update` holds a caller's. Without this an import could still
 * write the inverted row the direct update path refuses, and the insert-shaped
 * check above cannot see it: such a document may state no `validFrom` at all.
 *
 * The document's `validFrom` is judged here for the same reason: import never
 * sends it on an update, so a document stating a bound that differs from the
 * row's is stating one the write will not apply. That is refused per row —
 * `onConflict: "update"` re-importing a document whose rows were created at a
 * different instant now reports those rows instead of silently updating their
 * props under a bound it ignored. `null` is a confirmed open-left window rather
 * than a stated bound (see `InterchangeNodeSchema`'s `validFrom`) and asserts
 * nothing.
 *
 * Returns the guard's own {@link ValidityLowerBoundFence}, which all four update
 * legs carry verbatim into their write. Import used to assert the probed
 * `valid_from` unconditionally instead — a second spelling of a decision the
 * verdict owns — which refused a props-only document (one naming neither bound)
 * whenever a concurrent recreate moved a bound this verdict never looked at.
 */
function validateUpdateValidityWindow(
  entity: Readonly<{
    kind: string;
    id: string;
    validFrom?: string | null | undefined;
    validTo?: string | undefined;
  }>,
  storedValidFrom: string | undefined,
): PerRowGuardResult<ValidityLowerBoundFence> {
  const verdict = windowResultOf(() =>
    assertWritableValidityWindow(
      `${entity.kind} "${entity.id}"`,
      entity.validFrom ?? undefined,
      {
        effectiveValidFrom: storedValidFrom,
        appliesStatedValidFrom: false,
        // Import updates a LIVE row in place, so the effective bound is always
        // the one the row already stores.
        effectiveBoundIsStored: true,
      },
      entity.validTo,
    ),
  );
  return verdict.ok ?
      { ok: true, value: verdict.value.storedLowerBoundFence }
    : verdict;
}

async function processNode(
  frame: ImportWriteFrame,
  graphId: string,
  registry: KindRegistry,
  node: InterchangeNode,
  schemas: ReadonlyMap<string, NodeSchemaEntry>,
  options: ResolvedImportOptions,
  requiredPartLedger: RequiredPartLedger,
): Promise<ProcessResult> {
  // Validate kind exists
  const schemaEntry = schemas.get(node.kind);
  if (!schemaEntry) {
    return { status: "error", error: `Unknown node kind: ${node.kind}` };
  }

  // Validate and transform properties
  const propsResult = validateImportProperties(
    node.properties,
    schemaEntry.schema,
    options.onUnknownProperty,
  );

  if (!propsResult.success) {
    return { status: "error", error: propsResult.error };
  }

  const validityError = validateValidityWindow(node);
  if (validityError !== undefined) {
    return { status: "error", error: validityError };
  }

  const { registration } = schemaEntry;
  const uniqueConstraints = registration.unique ?? [];

  // Check if node already exists. Under `onConflict: "update"` this is the
  // update's planning read, locked until the import's transaction ends.
  const existing =
    options.onConflict === "update" ?
      await lockNodeRow(frame.target, graphId, node.kind, node.id, "update")
    : await frame.target.getNode(graphId, node.kind, node.id);

  if (existing) {
    switch (options.onConflict) {
      case "skip": {
        return { status: "skipped", liveTarget: isLiveNodeRow(existing) };
      }
      case "error": {
        return {
          status: "error",
          error: `Node already exists: ${node.kind}:${node.id}`,
        };
      }
      case "update": {
        if (!isLiveNodeRow(existing)) {
          // A soft-deleted node is not updatable: import never resurrects a
          // tombstone, and running the live-row update pipeline here would
          // recreate uniqueness/embedding/fulltext rows for a node that
          // stays invisible — a uniqueness reservation held by a tombstoned
          // node would block live creates of the same value.
          return { status: "skipped", liveTarget: false };
        }
        const updateWindow = validateUpdateValidityWindow(
          node,
          existing.valid_from,
        );
        if (!updateWindow.ok) {
          return { status: "error", error: updateWindow.error };
        }
        // Route through the write session so the update maintains uniqueness
        // entries, embeddings, and fulltext — the collection API's integrity,
        // which a raw backend.updateNode would skip. Both per-row recoveries
        // below are safe to catch and commit past because every
        // `UniquenessError` `reviseNode` can raise comes from its plan or its
        // claim, both of which precede the row write (and the claim compensates
        // itself), and a write that landed on nothing wrote nothing by
        // definition.
        // This path keeps no cache to reconcile: every row reads afresh.
        const update = await updateImportedNode(frame.session, node, {
          existing,
          schema: registration.type.schema,
          validatedProps: propsResult.data,
          uniqueConstraints,
          windowFence: updateWindow.value,
          windowEndFrame: frame,
        });
        return update.outcome === "updated" ?
            { status: "updated" }
          : { status: "error", error: update.error };
      }
    }
  }

  const unattachable = unattachableRequiredPartRefusal(
    requiredPartLedger,
    node,
  );
  if (unattachable !== undefined) return unattachable;

  // Create new node. Pre-check both declared node constraints (as the
  // collection create does) so a conflict is a per-row error rather than an
  // orphaned node row, then create through the session, which applies the claims
  // and the sync fans a raw insert would bypass. No pending state is needed
  // here: this path writes each row as it goes, so the next row's probe reads
  // the previous one from the same transaction.
  const constraintResult = await catchDeclaredConstraintRefusal(async () => {
    await checkUniquenessConstraints(
      { graph: frame.graph, graphId, registry, backend: frame.target },
      node.kind,
      node.id,
      propsResult.data,
      uniqueConstraints,
    );
    await checkDisjointnessConstraint(
      { graphId, registry, backend: frame.target },
      node.kind,
      node.id,
    );
  });
  if (!constraintResult.ok) {
    return { status: "error", error: constraintResult.error };
  }

  // The RETURNING single-insert shape, whose row this path discards, because
  // that is the statement this leg emitted before the migration.
  await frame.session.createNode(
    importNodeCreateWork(
      frame.graph,
      graphId,
      registry,
      node,
      registration,
      propsResult.data,
    ),
  );

  return { status: "created" };
}

// ============================================================
// Edge Processing
// ============================================================

/**
 * The import's one endpoint-liveness verdict, shared by the set-oriented slice
 * and the deferred per-row path: the keys of `endpoints` that are live.
 *
 * A node this attempt wrote is live without a read — a created row is
 * invisible to every other transaction, and an updated one is held by the
 * import's own row lock, which a delete's lock waits on. So is a live node the
 * import skipped, where the target's write fence serializes writers. Every
 * other endpoint is read under the edge-endpoint lock (see
 * `node-row-locks.ts`), one statement per kind in code-point kind order, and
 * stays locked to the end of the attempt's transaction: a concurrent delete of
 * it either waits for this import and sees its edges, or makes the read wait
 * and see its tombstone. A verdict read once is reused by later slices of the
 * same attempt.
 */
async function readLiveImportEndpoints(
  frame: ImportWriteFrame,
  graphId: string,
  endpoints: readonly Readonly<{ kind: string; id: string }>[],
  importedNodeIds: ImportedNodes,
): Promise<Set<string>> {
  const liveKeys = new Set<string>();
  const idsByKind = new Map<string, Set<string>>();
  for (const endpoint of endpoints) {
    const key = makeNodeKey(endpoint.kind, endpoint.id);
    const origin = importedNodeIds.get(key);
    if (
      origin === "written" ||
      (origin === "skippedLive" && !frame.endpointLocksContend)
    ) {
      liveKeys.add(key);
      continue;
    }
    const known = frame.endpointLiveness.get(key);
    if (known !== undefined) {
      if (known) liveKeys.add(key);
      continue;
    }
    const ids = idsByKind.get(endpoint.kind) ?? new Set<string>();
    ids.add(endpoint.id);
    idsByKind.set(endpoint.kind, ids);
  }
  for (const kind of [...idsByKind.keys()].toSorted((left, right) =>
    compareCodePoints(left, right),
  )) {
    const ids = [...requireDefined(idsByKind.get(kind))];
    const rows = await lockNodeRows(
      frame.target,
      graphId,
      kind,
      ids,
      "edgeEndpoint",
    );
    const live = new Set(
      rows.filter((row) => isLiveNodeRow(row)).map((row) => row.id),
    );
    for (const id of ids) {
      const key = makeNodeKey(kind, id);
      frame.endpointLiveness.set(key, live.has(id));
      if (live.has(id)) liveKeys.add(key);
    }
  }
  return liveKeys;
}

/**
 * Imports the payload's edges under ONE evaluation order, the same for every
 * `batchSize`: every row that names an EXISTING edge is disposed of (skipped,
 * refused or updated) before any row creates one.
 *
 * The order is a payload-level decision because rows depend on each other. An
 * update that ends a `oneActive` window frees the slot a create in the same
 * document takes, so the create must see the end whatever slice either row
 * lands in. Import only ever ends or tightens a window — it never resurrects
 * a row or clears an end — so disposing of existing rows first can only free
 * room for a create, never take it away. `batchSize` therefore decides round
 * trips and nothing else.
 *
 * The phases, each in document order:
 *
 * 1. Classify ({@link classifyEdges}): validate every row, read its
 *    endpoints' liveness, and probe whether its id exists. Validation refusals
 *    are recorded here.
 * 2. Dispose of every row naming an existing edge
 *    ({@link applyExistingEdgeDisposition}), and every later row repeating
 *    such an id — except the halves of a composition move.
 * 3. Apply every composition move the payload states as one set
 *    ({@link applyCompositionMoveSet}): the pairs ({@link pairCompositionMoves}),
 *    every end before any attach, each move both-or-neither.
 * 4. Create every other new edge ({@link createEdgeSlice}), in `batchSize`
 *    slices.
 * 5. Apply every later row repeating an id phase 4 created: it observes the
 *    row the first occurrence wrote, as a second import would.
 * 6. Judge the required parts this import created (`settleRequiredParts`,
 *    {@link assertImportedRequiredPartsAttached}).
 * 7. Judge the state phases 2–6 left ({@link settleEdgeRounds}): every moved
 *    part ({@link judgeMovedParts}), and every part whose attachment a row
 *    can end while another row attaches it again outside a move, from the
 *    writes phases 2 and 5 applied ({@link compositionReattachments},
 *    {@link judgeReattachments}). A move that failed is taken out of the set,
 *    and the last applied end whose part no row attached again is refused
 *    rather than written alone; phases 2–6 then run again behind a savepoint
 *    until the judgement passes.
 *
 * `result.errors` lists refusals in that phase order, so a create refused
 * because of an update is reported after the update.
 */
async function processEdges(
  frame: ImportWriteFrame,
  graphId: string,
  registry: KindRegistry,
  edges: readonly InterchangeEdge[],
  edgeSchemas: ReadonlyMap<string, EdgeSchemaEntry>,
  nodeSchemas: ReadonlyMap<string, NodeSchemaEntry>,
  options: ResolvedImportOptions,
  result: ImportResult,
  errors: ImportError[],
  importedNodeIds: ImportedNodes,
  requiredPartLedger: RequiredPartLedger,
  settleRequiredParts: () => Promise<void>,
): Promise<void> {
  const record = edgeOutcomeRecorder(result, errors, requiredPartLedger);
  const classified = await classifyEdges(
    frame,
    graphId,
    registry,
    edges,
    edgeSchemas,
    nodeSchemas,
    options,
    importedNodeIds,
    record,
  );

  // A required part's move whose windows leave a gap is refused whole before
  // anything is written; every other move is written with the bounds it was
  // judged with.
  const { moves, gaps } = judgeCompositionMoveGaps(
    registry,
    pairCompositionMoves(registry, classified, options).toSorted(
      (left, right) =>
        (compositionMoveRows(left)[0]?.index ?? 0) -
        (compositionMoveRows(right)[0]?.index ?? 0),
    ),
  );
  const pairedEdgeIds = new Set(
    moves.flatMap((move) => [move.end.edge.id, move.attach.edge.id]),
  );
  const unpaired = classified.rows.filter(
    (row) => !pairedEdgeIds.has(row.edge.id),
  );
  const existingRows: (ClassifiedEdgeRow | DocumentEdgeRow)[] = [
    ...unpaired.filter((row) => row.existing !== undefined),
    ...classified.repeatsOfExisting,
  ].toSorted((left, right) => left.index - right.index);
  const allCreates = unpaired.filter((row) => row.existing === undefined);
  const firstWaiting = firstCreateAfterSlotRepeat(
    registry,
    allCreates,
    classified.repeatsOfCreated,
  );
  const waits = (row: ClassifiedEdgeRow): boolean =>
    firstWaiting !== undefined && row.index >= firstWaiting;
  const creates = allCreates.filter((row) => !waits(row));
  // The repeats of created ids, and the creates that wait for one of them, in
  // document order: each run of consecutive waiting creates is one group,
  // written in `batchSize` slices as phase 4 writes its creates.
  const lastRows: readonly (CreateRun | DocumentEdgeRow)[] =
    groupConsecutiveCreates(
      [
        ...classified.repeatsOfCreated,
        ...allCreates.filter((row) => waits(row)),
      ].toSorted((left, right) => left.index - right.index),
    );

  // The rows ending a part's attachment that this import refuses because no
  // row attaching the part again is applied, by document position. What the
  // classification already settles is refused before anything is written;
  // the rest is judged from the writes each round applies.
  const strandedEnds = new Map<number, ProcessResult>();
  const refuseEnd = (stranded: StrandedEnd): void => {
    strandedEnds.set(stranded.end.index, strandedEndRefusal(stranded));
  };
  const undecided: CompositionReattachment[] = [];
  for (const reattachment of compositionReattachments(
    registry,
    classified,
    options,
    moves,
  )) {
    switch (judgeReattachmentBeforeWrites(registry, classified, reattachment)) {
      case "stranded": {
        const { part, ends, attaches } = reattachment;
        const reattaching = reattachingRowsBesides(
          attaches,
          new Set(ends.map((end) => end.edge.id)),
        );
        for (const end of ends) {
          refuseEnd({ part, end, attaches: reattaching });
        }
        break;
      }
      case "undecided": {
        undecided.push(reattachment);
        break;
      }
      case "reattached": {
        break;
      }
    }
  }

  // `failedMoves` only grows from the moves refused before any write.
  const failedMoves = new Map<CompositionMove, CompositionMoveFailure>(gaps);
  const writeRound = async (): Promise<EdgeRoundRefusals> => {
    // Every write of a row naming an id that may already be written, in
    // write order, for the judgement of what each one did.
    const writes = new Map<number, AppliedEdgeWrite>();
    const apply = (write: AppliedEdgeWrite): void => {
      writes.set(write.row.index, write);
      record(write.row.edge, write.outcome);
    };
    for (const row of existingRows) {
      const refusal = strandedEnds.get(row.index);
      if (refusal !== undefined) {
        apply({ row, outcome: refusal, before: undefined });
        continue;
      }
      if ("existing" in row) {
        const existing = requireDefined(row.existing);
        apply({
          row,
          outcome: await applyExistingEdgeDisposition(
            frame,
            graphId,
            registry,
            row,
            existing,
            options,
          ),
          before: existing,
        });
        continue;
      }
      apply(
        await processEdge(
          frame,
          graphId,
          registry,
          row,
          edgeSchemas,
          nodeSchemas,
          options,
          importedNodeIds,
        ),
      );
    }
    const landedMoves = await applyCompositionMoveSet(
      frame,
      graphId,
      registry,
      moves,
      options,
      failedMoves,
      record,
    );
    // A slice flush makes its accepted keys visible to later database reads,
    // but candidates in the same slice have not been written yet. Keep the
    // durable owner keys accepted by this import so two rows in one payload
    // receive the same first-wins, per-row disposition as two rows in
    // separate imports.
    const pendingMatchIdentityOwners = new Set<string>();
    for (const slice of chunk(creates, options.batchSize)) {
      await createEdgeSlice(
        frame,
        graphId,
        registry,
        slice,
        record,
        pendingMatchIdentityOwners,
      );
    }
    for (const repeat of lastRows) {
      if ("creates" in repeat) {
        // Creates waiting for a repeat that frees a part's slot, written
        // through the same slice path as every other create.
        for (const slice of chunk(repeat.creates, options.batchSize)) {
          await createEdgeSlice(
            frame,
            graphId,
            registry,
            slice,
            record,
            pendingMatchIdentityOwners,
          );
        }
        continue;
      }
      const refusal = strandedEnds.get(repeat.index);
      apply(
        refusal === undefined ?
          await processEdge(
            frame,
            graphId,
            registry,
            repeat,
            edgeSchemas,
            nodeSchemas,
            options,
            importedNodeIds,
          )
        : { row: repeat, outcome: refusal, before: undefined },
      );
    }
    await settleRequiredParts();
    return {
      moves: await judgeMovedParts(frame, graphId, registry, landedMoves),
      strandedEnds: await judgeReattachments(
        frame,
        graphId,
        registry,
        undecided,
        writes,
      ),
    };
  };

  if (moves.length === 0 && undecided.length === 0) {
    // Nothing a round's judgement could refuse: one pass, no savepoint.
    await writeRound();
    return;
  }
  await settleEdgeRounds(
    frame,
    graphId,
    () =>
      snapshotEdgeAttemptState(
        frame,
        result,
        errors,
        importedNodeIds,
        requiredPartLedger,
      ),
    writeRound,
    (refusals) => {
      for (const [move, failure] of refusals.moves) {
        failedMoves.set(move, failure);
      }
      for (const stranded of refusals.strandedEnds) refuseEnd(stranded);
    },
  );
}

/**
 * The end-of-import existence assertion: every required-existence part this
 * import created must hang from a live whole once every node AND every edge
 * of the payload is written. Parts that do not are refused per row and their
 * node rows removed in the same transaction — no orphan survives.
 *
 * Every pending part is judged, through the one owner the
 * `compositionExistence` audit reads ({@link readCompositionPartStandings}):
 * an accepted composition edge is not evidence on its own. An edge whose
 * window does not attach its part (an ended `oneActive` window), or whose
 * whole is absent or tombstoned (a ghost endpoint admitted under
 * `validateReferences: false`), leaves the part exactly as unattached as no
 * edge at all, and is refused the same way.
 *
 * The assertion runs to a FIXED POINT. Purging a part removes every edge
 * touching it, including the composition edge that attached a required part
 * BENEATH it which an earlier pass already accepted; those descendants are
 * judged again, and again refused if nothing else holds them up.
 *
 * A refused part's row is removed through the session's ordinary hard-delete
 * step (the row was created THIS import, so `session.purgeNode`'s uniqueness
 * release and embedding cleanup are exactly what an ordinary `hardDelete`
 * would run). Its delete-behavior enforcement is explicitly turned OFF
 * (`enforceDeleteBehavior: false`): `hardDeleteNode`
 * (`src/backend/drizzle/operation-backend-core.ts`) unconditionally deletes
 * every edge connected to the node before deleting the node row itself, so
 * nothing is left dangling, and passing the default policy here would let a
 * part's ordinary edge throw `RestrictedDeleteError` PAST this function,
 * aborting the whole import instead of refusing this one row.
 *
 * The part row is new, but an edge touching it need not be: an earlier load
 * with `validateReferences: false` can have written an edge ahead of the
 * endpoint it names. Such an edge is removed with the part like any other.
 *
 * The result describes what is committed. The purged node comes off
 * `result.nodes.created`, and off `result.nodes.updated` once for each later
 * row of this import that updated it. EVERY edge the purge removed is
 * reported as its own per-row error, whether or not this import wrote it,
 * and comes off `result.edges.created` / `result.edges.updated` exactly as
 * often as this import counted it there.
 *
 * This runs AFTER `foldImportedIdentityNodes` already folded the batch's new
 * node references into identity — a purged part's identity membership is
 * undone here, through `runtime.detachDeletedImportedIdentityNode`, the same
 * `identity.detachDeleted(..., "hard")` `executeNodeHardDelete`
 * (`src/store/operations/node-operations.ts`) issues for an ordinary hard
 * delete. That call, too, is inside the `try`: an identity-layer failure on
 * an already-purged row must not abort every other accepted row either.
 */
async function assertImportedRequiredPartsAttached<G extends GraphDef>(
  frame: ImportWriteFrame,
  graphId: string,
  registry: KindRegistry,
  runtime: ReturnType<typeof storeRuntime<G>>,
  ledger: RequiredPartLedger,
  result: ImportResult,
  importedNodeIds: ImportedNodes,
  errors: ImportError[],
): Promise<void> {
  // Accepted parts by the whole that holds them, so a whole purged later
  // re-queues exactly the parts its purge detached.
  const acceptedByWhole = new Map<string, PendingRequiredPart[]>();
  let candidates: readonly PendingRequiredPart[] = [
    ...ledger.pendingParts.values(),
  ];
  while (candidates.length > 0) {
    const purgedKeys: string[] = [];
    for (const page of chunk(candidates, COMPOSITION_ATTACHMENT_PAGE_SIZE)) {
      const standings = await readCompositionPartStandings(
        registry,
        frame.target,
        graphId,
        page,
        frame.batchPointRead,
      );
      for (const { part, whole } of standings) {
        if (whole !== undefined) {
          const wholeKey = makeNodeKey(whole.kind, whole.id);
          const held = acceptedByWhole.get(wholeKey) ?? [];
          acceptedByWhole.set(wholeKey, held);
          held.push(part);
          continue;
        }
        const purged = await purgeUnattachedRequiredPart(
          frame,
          graphId,
          runtime,
          part,
          ledger,
          result,
          importedNodeIds,
          errors,
        );
        if (purged) purgedKeys.push(makeNodeKey(part.kind, part.id));
      }
    }
    candidates = purgedKeys.flatMap((key) => {
      const detached = acceptedByWhole.get(key) ?? [];
      acceptedByWhole.delete(key);
      return detached;
    });
  }
}

/**
 * Runs one required part's purge as a unit, resolving what it threw, if
 * anything. The purge is several statements (uniqueness entries, fulltext,
 * incident edges and their claims, the node row, embeddings), so a failure
 * part-way has already removed some of what the part owns: behind a
 * savepoint it is rolled back whole and becomes the row's own error. Where no
 * savepoint can undo it (no transaction, or a backend without raw statement
 * execution) the failure is not a row outcome and propagates, failing the
 * import rather than committing a partial purge.
 */
async function purgeAsUnit(
  frame: Pick<
    ImportWriteFrame,
    | "operation"
    | "target"
    | "allocateEdgeSavepoint"
    | "transactionMode"
    | "statementExecution"
  >,
  purge: () => Promise<void>,
): Promise<PurgeOutcome> {
  if (frame.transactionMode === "none" || !frame.statementExecution.supported) {
    await purge();
    return PURGED;
  }
  return runRecordedTransactionSavepoint<PurgeOutcome>(
    frame.operation,
    frame.target,
    frame.statementExecution,
    frame.allocateEdgeSavepoint(),
    async () => {
      try {
        await purge();
        return { action: "release", value: PURGED };
      } catch (error: unknown) {
        return {
          action: "rollback",
          value: { purged: false, error },
          cause: error,
        };
      }
    },
  );
}

/** What {@link purgeAsUnit} did: purged, or rolled back with what it threw. */
type PurgeOutcome =
  Readonly<{ purged: true }> | Readonly<{ purged: false; error: unknown }>;

const PURGED: PurgeOutcome = { purged: true };

/**
 * Removes one refused required part and settles the import's result for it.
 * Returns whether the row was removed; a failed purge is rolled back whole
 * ({@link purgeAsUnit}), reported as that row's own error, and leaves the
 * counts alone.
 *
 * Once the row is gone its identity detach is owed, not optional: a failure
 * there is not this row's outcome but a graph whose closure still names a
 * deleted node, so it propagates and fails the import, exactly as a store
 * delete whose detach fails does. Catching it here would also report the part
 * as kept while its row and edges were already removed.
 */
async function purgeUnattachedRequiredPart<G extends GraphDef>(
  frame: ImportWriteFrame,
  graphId: string,
  runtime: ReturnType<typeof storeRuntime<G>>,
  part: PendingRequiredPart,
  ledger: RequiredPartLedger,
  result: ImportResult,
  importedNodeIds: ImportedNodes,
  errors: ImportError[],
): Promise<boolean> {
  const registration = frame.graph.nodes[part.kind];
  if (registration === undefined) return false;
  // Read BEFORE the purge, which removes them with the node: every edge
  // touching the part, whichever import wrote it.
  const removedEdges = await frame.target.findEdgesConnectedTo({
    graphId,
    nodeKind: part.kind,
    nodeId: part.id,
  });
  const purge = await purgeAsUnit(frame, () =>
    frame.session.purgeNode(
      {
        kind: part.kind,
        id: part.id,
        schema: registration.type.schema,
        onDelete: registration.onDelete,
      },
      { enforceDeleteBehavior: false },
    ),
  );
  if (!purge.purged) {
    errors.push({
      entityType: "node",
      kind: part.kind,
      id: part.id,
      error:
        purge.error instanceof Error ?
          purge.error.message
        : `Failed to purge unattached required-existence part: ${String(purge.error)}`,
    });
    return false;
  }
  await runtime.detachDeletedImportedIdentityNode(frame.operation, {
    kind: part.kind,
    id: part.id,
  });
  const partKey = makeNodeKey(part.kind, part.id);
  result.nodes.created--;
  result.nodes.updated -= ledger.partUpdates.get(partKey) ?? 0;
  importedNodeIds.delete(partKey);
  ledger.pendingParts.delete(partKey);
  ledger.partUpdates.delete(partKey);
  errors.push({
    entityType: "node",
    kind: part.kind,
    id: part.id,
    error: purgedRequiredPartMessage(part),
  });
  for (const edge of removedEdges) {
    const written = ledger.edgeWrites.get(edge.id);
    result.edges.created -= written?.created ?? 0;
    result.edges.updated -= written?.updated ?? 0;
    ledger.edgeWrites.delete(edge.id);
    // An edge this import never created was on the target before it ran —
    // written ahead of its endpoint under `validateReferences: false`. It
    // goes with the part all the same, so it is named all the same.
    const origin =
      (written?.created ?? 0) > 0 ?
        ""
      : " The edge was on the target before this import; re-import it together with the part and the part's composition edge.";
    errors.push({
      entityType: "edge",
      kind: edge.kind,
      id: edge.id,
      error: `Edge "${edge.id}" was removed with its endpoint ${part.kind} "${part.id}", a required-existence part this import could not attach to a live whole.${origin}`,
    });
  }
  return true;
}

function recordEdgeOutcome(
  edge: InterchangeEdge,
  outcome: ProcessResult,
  result: ImportResult,
  errors: ImportError[],
): void {
  switch (outcome.status) {
    case "created": {
      result.edges.created++;
      break;
    }
    case "updated": {
      result.edges.updated++;
      break;
    }
    case "skipped": {
      result.edges.skipped++;
      break;
    }
    case "error": {
      errors.push({
        entityType: "edge",
        kind: edge.kind,
        id: edge.id,
        error: outcome.error,
      });
      break;
    }
  }
}

type EdgeImportCandidate = Readonly<{
  edge: InterchangeEdge;
  props: Record<string, unknown>;
}>;

type PreparedEdgeImportCreate = Readonly<{
  candidate: EdgeImportCandidate;
  params: InsertEdgeParams;
  declarations: EdgeCardinalityDeclarations;
  work: EdgeInsertWork;
}>;

/**
 * THE insert params and insert work one accepted edge candidate carries, built
 * once and read by every consumer: the in-slice cardinality registration, the
 * probe, the claim, and the flush. The candidate loop needs them before the flush does — that is what
 * lets an in-slice collision refuse the ROW — so they cannot be materialized
 * only at the flush the way the pre-fence path did.
 */
function prepareEdgeImportCreate(
  registry: KindRegistry,
  graphId: string,
  candidate: EdgeImportCandidate,
  registration: EdgeRegistration,
): PreparedEdgeImportCreate {
  const { edge, props } = candidate;
  const matchIdentity = resolveEdgeMatchIdentityStorage(
    registration.matchIdentity,
    {
      fromKind: edge.from.kind,
      fromId: edge.from.id,
      toKind: edge.to.kind,
      toId: edge.to.id,
      props,
    },
    { graphId, edgeKind: edge.kind },
  );
  const params: InsertEdgeParams = {
    graphId,
    id: edge.id,
    kind: edge.kind,
    fromKind: edge.from.kind,
    fromId: edge.from.id,
    toKind: edge.to.kind,
    toId: edge.to.id,
    props,
    ...(matchIdentity === undefined ? {} : { matchIdentity }),
    ...(edge.validFrom !== undefined && { validFrom: edge.validFrom }),
    ...(edge.validTo !== undefined && { validTo: edge.validTo }),
  };
  return {
    candidate,
    params,
    declarations: registration,
    work: importEdgeInsertWork(registry, params, registration),
  };
}

function pendingEdgeMatchIdentityOwnerKey(
  params: InsertEdgeParams,
): string | undefined {
  const identity = params.matchIdentity;
  return identity === undefined ? undefined : (
      edgeMatchIdentityOwnerKey(
        params.graphId,
        params.kind,
        identity.name,
        identity.key,
      )
    );
}

function edgeMatchIdentityOwnerKey(
  graphId: string,
  kind: string,
  identityName: string,
  identityKey: string,
): string {
  return encodeTupleKey([graphId, kind, identityName, identityKey]);
}

/**
 * Reads the durable identity owners that can conflict with this slice through
 * the import transaction itself. Bundled backends answer in one set-oriented
 * read; a custom backend without that optional member keeps correctness through
 * exact endpoint-pair reads instead of letting a unique-index error abort the
 * complete slice.
 */
async function readEdgeMatchIdentityOwnerKeys(
  target: WriteTarget,
  preparedCreates: readonly PreparedEdgeImportCreate[],
): Promise<ReadonlySet<string>> {
  const durableCandidates = preparedCreates.filter(
    (prepared) => prepared.params.matchIdentity !== undefined,
  );
  if (durableCandidates.length === 0) return new Set<string>();
  const graphId = requireDefined(durableCandidates[0]).params.graphId;

  const rows: EdgeRow[] = [];
  const setRead = target.findEdgesByHeterogeneousEndpointSet;
  if (setRead === undefined) {
    const exactPairs = new Map<
      string,
      Readonly<{
        kind: string;
        fromKind: string;
        fromId: string;
        toKind: string;
        toId: string;
      }>
    >();
    for (const { candidate } of durableCandidates) {
      const { edge } = candidate;
      exactPairs.set(
        encodeTupleKey([
          edge.kind,
          edge.from.kind,
          edge.from.id,
          edge.to.kind,
          edge.to.id,
        ]),
        {
          kind: edge.kind,
          fromKind: edge.from.kind,
          fromId: edge.from.id,
          toKind: edge.to.kind,
          toId: edge.to.id,
        },
      );
    }
    for (const pair of exactPairs.values()) {
      rows.push(
        ...(await target.findEdgesByKind({
          graphId,
          ...pair,
          excludeDeleted: false,
          temporalMode: "includeTombstones",
        })),
      );
    }
  } else {
    const endpointPairs = new Map<
      string,
      Readonly<{
        kind: string;
        id: string;
        opposite: Readonly<{ kind: string; id: string }>;
      }>
    >();
    const edgeKinds = new Set<string>();
    for (const { candidate } of durableCandidates) {
      endpointPairs.set(
        encodeTupleKey([
          candidate.edge.from.kind,
          candidate.edge.from.id,
          candidate.edge.to.kind,
          candidate.edge.to.id,
        ]),
        {
          kind: candidate.edge.from.kind,
          id: candidate.edge.from.id,
          opposite: candidate.edge.to,
        },
      );
      edgeKinds.add(candidate.edge.kind);
    }
    rows.push(
      ...(await setRead({
        graphId,
        side: "from",
        endpoints: [...endpointPairs.values()],
        edgeKinds: [...edgeKinds],
        excludeDeleted: false,
        temporalMode: "includeTombstones",
      })),
    );
  }

  const ownerKeys = new Set<string>();
  for (const row of rows) {
    if (
      row.match_identity_name === undefined ||
      row.match_identity_key === undefined
    ) {
      continue;
    }
    ownerKeys.add(
      edgeMatchIdentityOwnerKey(
        graphId,
        row.kind,
        row.match_identity_name,
        row.match_identity_key,
      ),
    );
  }
  return ownerKeys;
}

/**
 * The heterogeneous endpoint read is an optimization, not a required
 * capability of import. A backend can expose it yet refuse a particular
 * request when the selected edge-kind list leaves no bind budget. Only that
 * declared refusal may fall back to the cardinality seam's singleton probes;
 * all other failures remain real import failures.
 */
function isHeterogeneousReadBindBudgetRefusal(error: unknown): boolean {
  return (
    error instanceof ConfigurationError &&
    error.details["code"] === "EDGE_HETEROGENEOUS_READ_BIND_BUDGET_EXCEEDED"
  );
}

/** Records one edge row's outcome in the import result. */
type RecordEdgeOutcome = (
  edge: InterchangeEdge,
  outcome: ProcessResult,
) => void;

/**
 * The one recorder every edge phase reports through: the result counters and
 * error list, plus — for a graph that can purge a required part — how each
 * written edge was counted, so a purge takes back exactly those counts.
 */
function edgeOutcomeRecorder(
  result: ImportResult,
  errors: ImportError[],
  requiredPartLedger: RequiredPartLedger,
): RecordEdgeOutcome {
  // Only a graph that can purge a part ever reads how its edges were counted.
  const tracksEdgeWrites = requiredPartLedger.declaresRequiredParts;
  return (edge, outcome) => {
    recordEdgeOutcome(edge, outcome, result, errors);
    if (
      !tracksEdgeWrites ||
      (outcome.status !== "created" && outcome.status !== "updated")
    ) {
      return;
    }
    const counts = requiredPartLedger.edgeWrites.get(edge.id) ?? {
      created: 0,
      updated: 0,
    };
    counts[outcome.status] += 1;
    requiredPartLedger.edgeWrites.set(edge.id, counts);
  };
}

/**
 * One edge row the classification accepted: valid, with live endpoints when
 * references are validated, and the FIRST row of the document naming its id.
 */
type ClassifiedEdgeRow = Readonly<{
  /** Position in the document; every phase applies its rows in this order. */
  index: number;
  edge: InterchangeEdge;
  props: Record<string, unknown>;
  registration: EdgeRegistration;
  /** The row the existence probe found under this id; `undefined` creates. */
  existing: EdgeRow | undefined;
}>;

/** A row of the document, by its position in it. */
type DocumentEdgeRow = Readonly<{ index: number; edge: InterchangeEdge }>;

type ClassifiedEdges = Readonly<{
  rows: readonly ClassifiedEdgeRow[];
  /**
   * Rows the classification refused — invalid, or naming an endpoint that is
   * not live — in document order. Their refusals are already recorded; they
   * are kept only so a row ending a part's attachment is not written alone
   * when the row that would attach the part again was refused here
   * ({@link compositionReattachments}).
   */
  refused: readonly DocumentEdgeRow[];
  /** Repeats of an id that existed on the target when it was probed. */
  repeatsOfExisting: readonly DocumentEdgeRow[];
  /** Repeats of an id this import creates, in document order. */
  repeatsOfCreated: readonly DocumentEdgeRow[];
  /**
   * The row the existence probe found under each id it found, including the
   * id of a row the classification then refused.
   */
  stored: ReadonlyMap<string, EdgeRow>;
}>;

/**
 * The checks a row passes before anything is read for it: a known kind and
 * endpoint kinds, endpoints the kind accepts (subclass-aware, as the
 * collection API judges them), valid properties, and a well-formed validity
 * window that no composition rule refuses. The one owner both the classifying
 * pass and the per-row path call, so a row is refused for the same reason
 * whichever path reaches it.
 */
function validateEdgeRow(
  registry: KindRegistry,
  edge: InterchangeEdge,
  edgeSchemas: ReadonlyMap<string, EdgeSchemaEntry>,
  nodeSchemas: ReadonlyMap<string, NodeSchemaEntry>,
  options: ResolvedImportOptions,
):
  | Readonly<{
      ok: true;
      props: Record<string, unknown>;
      registration: EdgeRegistration;
    }>
  | Readonly<{ ok: false; error: string }> {
  const schemaEntry = edgeSchemas.get(edge.kind);
  if (!schemaEntry) {
    return { ok: false, error: `Unknown edge kind: ${edge.kind}` };
  }
  if (!nodeSchemas.has(edge.from.kind)) {
    return { ok: false, error: `Unknown from node kind: ${edge.from.kind}` };
  }
  if (!nodeSchemas.has(edge.to.kind)) {
    return { ok: false, error: `Unknown to node kind: ${edge.to.kind}` };
  }
  const endpointError = validateEdgeEndpoints(
    edge.kind,
    edge.from.kind,
    edge.to.kind,
    schemaEntry.registration,
    registry,
  );
  if (endpointError !== undefined) {
    return { ok: false, error: endpointError.message };
  }
  const propsResult = validateImportProperties(
    edge.properties,
    schemaEntry.schema,
    options.onUnknownProperty,
  );
  if (!propsResult.success) {
    return { ok: false, error: propsResult.error };
  }
  const validityError =
    validateValidityWindow(edge) ??
    importedCompositionWindowError(registry, edge);
  if (validityError !== undefined) {
    return { ok: false, error: validityError };
  }
  return {
    ok: true,
    props: propsResult.data,
    registration: schemaEntry.registration,
  };
}

/**
 * The refusal for a row naming an endpoint that is not live, or `undefined`
 * when both are — under `validateReferences: false`, always `undefined`.
 */
function missingEndpointError(
  edge: InterchangeEdge,
  liveEndpointKeys: ReadonlySet<string>,
): string | undefined {
  if (!liveEndpointKeys.has(makeNodeKey(edge.from.kind, edge.from.id))) {
    return `From node not found: ${edge.from.kind}:${edge.from.id}`;
  }
  if (!liveEndpointKeys.has(makeNodeKey(edge.to.kind, edge.to.id))) {
    return `To node not found: ${edge.to.kind}:${edge.to.id}`;
  }
  return undefined;
}

/**
 * The classifying pass of {@link processEdges}: every row is validated, its
 * endpoints' liveness read, and its id probed, one `batchSize` slice at a time
 * with batched round trips — one locked endpoint read per kind, one `getEdges`
 * for existence. Nothing is written.
 *
 * The FIRST valid row naming an id is that id's row; a later row naming it is
 * a repeat, applied after the row it repeats so it observes that row's
 * outcome, whichever slice either lands in. Repeats are classified by what the
 * probe found under their id, which is why every first row is probed — a
 * row refused for a missing endpoint included.
 */
async function classifyEdges(
  frame: ImportWriteFrame,
  graphId: string,
  registry: KindRegistry,
  edges: readonly InterchangeEdge[],
  edgeSchemas: ReadonlyMap<string, EdgeSchemaEntry>,
  nodeSchemas: ReadonlyMap<string, NodeSchemaEntry>,
  options: ResolvedImportOptions,
  importedNodeIds: ImportedNodes,
  record: RecordEdgeOutcome,
): Promise<ClassifiedEdges> {
  const rows: ClassifiedEdgeRow[] = [];
  const repeats: DocumentEdgeRow[] = [];
  const refused: DocumentEdgeRow[] = [];
  const stored = new Map<string, EdgeRow>();
  const existedAtProbe = new Map<string, boolean>();
  const boundGetEdges = bindExtraIfReachable(
    frame.target,
    frame.batchPointRead.extras.getEdges,
    BATCH_POINT_READ.id,
  );

  for (let start = 0; start < edges.length; start += options.batchSize) {
    const candidates: Omit<ClassifiedEdgeRow, "existing">[] = [];
    for (const [offset, edge] of edges
      .slice(start, start + options.batchSize)
      .entries()) {
      const index = start + offset;
      const validation = validateEdgeRow(
        registry,
        edge,
        edgeSchemas,
        nodeSchemas,
        options,
      );
      if (!validation.ok) {
        record(edge, { status: "error", error: validation.error });
        refused.push({ index, edge });
        continue;
      }
      if (existedAtProbe.has(edge.id)) {
        repeats.push({ index, edge });
        continue;
      }
      // Claimed before the probe answers, so a repeat later in this same
      // slice is recognized as one.
      existedAtProbe.set(edge.id, false);
      candidates.push({
        index,
        edge,
        props: validation.props,
        registration: validation.registration,
      });
    }
    if (candidates.length === 0) continue;

    const liveEndpointKeys =
      options.validateReferences ?
        await readLiveImportEndpoints(
          frame,
          graphId,
          candidates.flatMap(({ edge }) => [edge.from, edge.to]),
          importedNodeIds,
        )
      : undefined;

    // Batch the existence reads. Falls back to per-row getEdge when the
    // backend lacks getEdges.
    const existingById = new Map<string, EdgeRow>();
    if (boundGetEdges === undefined) {
      for (const { edge } of candidates) {
        const row = await frame.target.getEdge(graphId, edge.id);
        if (row !== undefined) existingById.set(edge.id, row);
      }
    } else {
      for (const row of await boundGetEdges.getEdges(
        graphId,
        candidates.map(({ edge }) => edge.id),
      )) {
        existingById.set(row.id, row);
      }
    }

    for (const candidate of candidates) {
      const { edge } = candidate;
      const existing = existingById.get(edge.id);
      existedAtProbe.set(edge.id, existing !== undefined);
      if (existing !== undefined) stored.set(edge.id, existing);
      const endpointError =
        liveEndpointKeys === undefined ? undefined : (
          missingEndpointError(edge, liveEndpointKeys)
        );
      if (endpointError !== undefined) {
        record(edge, { status: "error", error: endpointError });
        refused.push({ index: candidate.index, edge });
        continue;
      }
      rows.push({ ...candidate, existing });
    }
  }

  return {
    rows,
    refused: refused.toSorted((left, right) => left.index - right.index),
    repeatsOfExisting: repeats.filter(
      ({ edge }) => existedAtProbe.get(edge.id) === true,
    ),
    repeatsOfCreated: repeats.filter(
      ({ edge }) => existedAtProbe.get(edge.id) !== true,
    ),
    stored,
  };
}

/**
 * What `onConflict` does with a row whose id names an edge that already
 * exists. THE single owner of the existing-row leg, reached by the payload's
 * phase of existing rows and by the per-row path alike.
 *
 * A row occupying the id under a different immutable identity is not this
 * edge, and is refused before any strategy runs ({@link edgeIdentityConflict}).
 */
async function applyExistingEdgeDisposition(
  frame: ImportWriteFrame,
  graphId: string,
  registry: KindRegistry,
  row: Readonly<{
    edge: InterchangeEdge;
    props: Record<string, unknown>;
    registration: EdgeRegistration;
  }>,
  existing: EdgeRow,
  options: ResolvedImportOptions,
  move?: CompositionMoveHalf,
): Promise<ProcessResult> {
  const { edge, props, registration } = row;
  const identityConflict = edgeIdentityConflict(edge, existing);
  if (identityConflict !== undefined) {
    return { status: "error", error: identityConflict };
  }
  switch (options.onConflict) {
    case "skip": {
      return {
        status: "skipped",
        liveTarget: existing.deleted_at === undefined,
      };
    }
    case "error": {
      return { status: "error", error: `Edge already exists: ${edge.id}` };
    }
    case "update": {
      // Same contract as nodes: import never resurrects a tombstone, and the
      // backend's update targets live rows only.
      if (existing.deleted_at !== undefined) {
        return { status: "skipped", liveTarget: false };
      }
      const rewritten = rewrittenStoredProperties(
        { entityType: "edge", kind: edge.kind, id: edge.id },
        registration.type.schema,
        edge.properties,
        existing.props,
        props,
      );
      if (rewritten !== undefined) {
        return { status: "error", error: rewritten };
      }
      const identityUpdateError = importedEdgeIdentityUpdateError(
        registration,
        edge,
        existing,
        props,
      );
      if (identityUpdateError !== undefined) {
        return { status: "error", error: identityUpdateError };
      }
      const updateWindow = validateUpdateValidityWindow(
        edge,
        existing.valid_from,
      );
      if (!updateWindow.ok) {
        return { status: "error", error: updateWindow.error };
      }
      const updateError = await updateImportedEdge(
        frame,
        graphId,
        registry,
        edge,
        existing,
        props,
        updateWindow.value,
        move,
      );
      return updateError === undefined ?
          { status: "updated" }
        : { status: "error", error: updateError };
    }
  }
}

/**
 * The evidence an update is the first half of a composition move: the part
 * the same move set attaches again ({@link applyCompositionMoveSet}). Stated as
 * the part rather than as a "skip the check" flag, so the exemption it earns
 * (`assertCompositionExistencePreserved`'s `reattachedPart`) covers that part
 * and no other.
 */
type CompositionMoveHalf = Readonly<{ reattachedPart: CompositionNodeRef }>;

/**
 * One composition move the payload states, applied as a unit: an update `end`
 * whose `validTo` ends the open window attaching `part` to its current whole,
 * and a create `attach` attaching the same part again. A `oneActive` move
 * exports as exactly this pair of rows.
 */
type CompositionMove = Readonly<{
  part: CompositionNodeRef;
  whole: CompositionNodeRef;
  end: ClassifiedEdgeRow & Readonly<{ existing: EdgeRow }>;
  attach: ClassifiedEdgeRow;
}>;

/** The rows a move writes, in document order. */
function compositionMoveRows(
  move: CompositionMove,
): readonly ClassifiedEdgeRow[] {
  return [move.end, move.attach].toSorted(
    (left, right) => left.index - right.index,
  );
}

/**
 * The document position from which creates are written with the repeats of
 * ids this import creates, in document order, or `undefined` when every
 * create keeps its phase.
 *
 * A repeat applies after every create (it must observe the row it repeats),
 * so without this a create later in the document than a repeat that ends the
 * part's attachment would be judged against the still-open attachment. The
 * first create that must wait is the first create of a composition row whose
 * part a repeat EARLIER in the document gives a composition row a different
 * window ({@link repeatChangesWindow}): the part's rows share one slot, and
 * only such a repeat can free it. A repeat that restates the window it
 * repeats frees nothing, so it moves no create.
 *
 * Every create from that one on waits with it, so the creates keep their
 * document order among themselves: a create that competes with a waiting one
 * — for a part's slot, a whole's `targetCardinality` slot, an acyclic
 * relation or a match identity — cannot take it first by keeping an earlier
 * phase. Every create before it keeps its phase. Decided over the whole
 * payload, so it is the same at every `batchSize`.
 */
function firstCreateAfterSlotRepeat(
  registry: KindRegistry,
  creates: readonly ClassifiedEdgeRow[],
  repeatsOfCreated: readonly DocumentEdgeRow[],
): number | undefined {
  const partKeyOf = (edge: InterchangeEdge): string | undefined => {
    const partSide = registry.compositionPartSide(edge.kind);
    if (partSide === undefined) return undefined;
    const { part } = orientCompositionEndpoints(partSide, edge.from, edge.to);
    return makeNodeKey(part.kind, part.id);
  };
  const occurrences = [...creates, ...repeatsOfCreated].toSorted(
    (left, right) => left.index - right.index,
  );
  const firstFreeingRepeatByPart = new Map<string, number>();
  for (const repeat of repeatsOfCreated) {
    const partKey = partKeyOf(repeat.edge);
    if (partKey === undefined) continue;
    if (!repeatChangesWindow(repeat, occurrences)) continue;
    const first = firstFreeingRepeatByPart.get(partKey);
    if (first === undefined || repeat.index < first) {
      firstFreeingRepeatByPart.set(partKey, repeat.index);
    }
  }
  return creates
    .toSorted((left, right) => left.index - right.index)
    .find((row) => {
      const partKey = partKeyOf(row.edge);
      if (partKey === undefined) return false;
      const firstFreeingRepeat = firstFreeingRepeatByPart.get(partKey);
      return firstFreeingRepeat !== undefined && firstFreeingRepeat < row.index;
    })?.index;
}

/** Consecutive creates of the document, written together in slices. */
type CreateRun = Readonly<{ creates: readonly ClassifiedEdgeRow[] }>;

/**
 * `rows`, in their order, with each run of consecutive creates (a row with a
 * `registration`) gathered into one {@link CreateRun}.
 */
function groupConsecutiveCreates(
  rows: readonly (ClassifiedEdgeRow | DocumentEdgeRow)[],
): readonly (CreateRun | DocumentEdgeRow)[] {
  const grouped: (CreateRun | DocumentEdgeRow)[] = [];
  for (const row of rows) {
    if (!("registration" in row)) {
      grouped.push(row);
      continue;
    }
    const last = grouped.at(-1);
    if (last !== undefined && "creates" in last) {
      grouped[grouped.length - 1] = { creates: [...last.creates, row] };
    } else {
      grouped.push({ creates: [row] });
    }
  }
  return grouped;
}

/**
 * Whether a repeat of an id this import creates writes a different window than
 * the occurrence of the id it follows in the document. An update applies only
 * the document's `validTo` (a stated `validFrom` must match the row's), so a
 * repeat stating the same `validTo` leaves the row's window as it found it. A
 * repeat whose earlier occurrence is not among `occurrences` (it is a move's
 * row, or was refused) is taken to change it.
 */
function repeatChangesWindow(
  repeat: DocumentEdgeRow,
  occurrences: readonly DocumentEdgeRow[],
): boolean {
  const previous = occurrences.findLast(
    (occurrence) =>
      occurrence.index < repeat.index && occurrence.edge.id === repeat.edge.id,
  );
  return (
    previous === undefined || previous.edge.validTo !== repeat.edge.validTo
  );
}

/**
 * The composition move pairs the payload states, decided over the WHOLE
 * payload so the two rows pair up whatever slices they land in. A part pairs
 * when the payload holds exactly one row ending its current attachment and
 * exactly one row creating an attachment for it; any other shape is not one
 * move and each row is applied on its own.
 *
 * "Ends" is judged by {@link rowEndsAttachment}. So a `population: "one"` row
 * never pairs — an ended `one` binding still holds its part, and ending it
 * makes no room. A row whose id the document repeats never pairs either: the
 * repeat is applied after it and could undo the move.
 *
 * A part that ends its attachment without pairing is still never left with
 * no whole by a row that was meant to attach it again: that is judged for
 * every such part, whatever stage refuses the attach
 * ({@link compositionReattachments}).
 */
function pairCompositionMoves(
  registry: KindRegistry,
  classified: ClassifiedEdges,
  options: ResolvedImportOptions,
): readonly CompositionMove[] {
  if (options.onConflict !== "update") return [];
  const repeatedIds = new Set(
    [...classified.repeatsOfExisting, ...classified.repeatsOfCreated].map(
      ({ edge }) => edge.id,
    ),
  );
  const parts = new Map<string, CompositionNodeRef>();
  const wholes = new Map<string, CompositionNodeRef>();
  const ends = new Map<string, (ClassifiedEdgeRow & { existing: EdgeRow })[]>();
  const attaches = new Map<string, ClassifiedEdgeRow[]>();
  for (const row of classified.rows) {
    const { edge, existing } = row;
    if (repeatedIds.has(edge.id)) continue;
    const partSide = registry.compositionPartSide(edge.kind);
    if (partSide === undefined) continue;
    const { part, whole } = orientCompositionEndpoints(
      partSide,
      edge.from,
      edge.to,
    );
    const partKey = makeNodeKey(part.kind, part.id);
    if (existing === undefined) {
      if (!importedRowAttachesPart(registry, part, edge)) continue;
      parts.set(partKey, part);
      wholes.set(partKey, whole);
      attaches.set(partKey, [...(attaches.get(partKey) ?? []), row]);
      continue;
    }
    if (!rowEndsAttachment(registry, part, edge, existing)) continue;
    parts.set(partKey, part);
    ends.set(partKey, [...(ends.get(partKey) ?? []), { ...row, existing }]);
  }

  const pairs: CompositionMove[] = [];
  for (const [partKey, [end, ...otherEnds]] of ends) {
    const [attach, ...otherAttaches] = attaches.get(partKey) ?? [];
    if (end === undefined || otherEnds.length > 0) continue;
    if (attach === undefined || otherAttaches.length > 0) continue;
    pairs.push({
      part: requireDefined(parts.get(partKey)),
      whole: requireDefined(wholes.get(partKey)),
      end,
      attach,
    });
  }
  return pairs;
}

/**
 * A window a row's write can land on: the row stored under its id, or a row
 * another row of the document writes under that id.
 */
type WindowBeforeWrite = StoredEdgeIdentity &
  Pick<EdgeRow, "deleted_at" | "valid_to">;

/**
 * Whether writing document row `edge` over `before` ENDS the window attaching
 * `part`, judged by the readers every composition writer shares: the row is
 * the same edge ({@link edgeIdentityConflict}), the write ends an open window
 * ({@link edgeWriteEndsOpenWindow}), and the row attaches its part before the
 * write and not after it ({@link compositionEdgeAttachesPart}). The one owner
 * of "this row ends the part's attachment" for the move pairs, for the rows
 * that can end one ({@link compositionReattachments}) and for the writes that
 * did ({@link writeEndedAttachment}).
 */
function rowEndsAttachment(
  registry: KindRegistry,
  part: CompositionNodeRef,
  edge: InterchangeEdge,
  before: WindowBeforeWrite,
): boolean {
  return (
    before.deleted_at === undefined &&
    edgeIdentityConflict(edge, before) === undefined &&
    edgeWriteEndsOpenWindow(before, edge.validTo) &&
    compositionEdgeAttachesPart(registry, part.kind, before) &&
    !compositionEdgeAttachesPart(registry, part.kind, {
      ...before,
      valid_to: edge.validTo,
    })
  );
}

/**
 * A part some row of the document can stop attaching, outside a move pair,
 * and the rows that would attach it. Writing an end while none of the rows
 * meant to attach the part again lands would leave an optional part with no
 * whole, which import could never repair, since it never clears an end.
 */
type CompositionReattachment = Readonly<{
  part: CompositionNodeRef;
  /**
   * Every row whose write can end the part's attachment, in document order:
   * a superset of the rows that do, which only the applied writes settle
   * ({@link judgeReattachments}).
   */
  ends: readonly DocumentEdgeRow[];
  /** Every row that would attach the part, in document order. */
  attaches: readonly ReattachingRow[];
}>;

type ReattachingRow = DocumentEdgeRow &
  Readonly<{
    whole: CompositionNodeRef;
    /**
     * Whether the row attaches the part, as far as the classification
     * settles it before anything is written: `false` for a row it refused,
     * the standing of the stored row for a row naming an existing edge
     * (import never reopens an ended row, restores a deleted one or takes
     * over another edge's id), and `undefined` for a row still to be created.
     */
    attachesBeforeWrites: boolean | undefined;
  }>;

/**
 * One row's write in a round of edge writes, with the row stored under its
 * id that the write itself read and was applied over — the evidence of what
 * the row did, rather than what the document planned for it.
 */
type AppliedEdgeWrite = Readonly<{
  row: DocumentEdgeRow;
  outcome: ProcessResult;
  /**
   * The row the write read under its id: `undefined` when none was stored
   * there, or when the row was refused before its write read anything.
   */
  before: EdgeRow | undefined;
}>;

/**
 * An end refused because no row attached its part again: the end row, and
 * the rows that were meant to attach the part again, which name it in the
 * refusal ({@link strandedEndRefusal}).
 */
type StrandedEnd = Readonly<{
  part: CompositionNodeRef;
  end: DocumentEdgeRow;
  attaches: readonly ReattachingRow[];
}>;

/**
 * Every part some row of the document can stop attaching, outside a move
 * pair, that a row of the document would attach
 * ({@link CompositionReattachment}). Every row counts, whatever stage applies
 * or refuses it — a first occurrence, a repeat, or a row the classification
 * refused — so a refusal at any stage feeds the same verdict
 * ({@link partReattached}).
 *
 * A row can end the part's attachment when it writes over an id whose window
 * can attach the part when it lands ({@link rowEndsAttachment}): the stored
 * row under the id, or, for an id nothing stores, the window any other row the
 * document writes under that id opens. That is every window the id can hold,
 * whichever of its rows the classification or a later stage refuses, so no
 * end is missed; whether one did end the attachment is judged from the
 * applied writes ({@link judgeReattachments}). A paired part is the move
 * set's to judge ({@link judgeMovedParts}).
 */
function compositionReattachments(
  registry: KindRegistry,
  classified: ClassifiedEdges,
  options: ResolvedImportOptions,
  moves: readonly CompositionMove[],
): readonly CompositionReattachment[] {
  if (options.onConflict !== "update") return [];
  const movedParts = new Set(
    moves.map((move) => makeNodeKey(move.part.kind, move.part.id)),
  );
  const refusedIndexes = new Set(classified.refused.map((row) => row.index));
  const createIndexes = new Set(
    classified.rows
      .filter((row) => row.existing === undefined)
      .map((row) => row.index),
  );

  const oriented = [
    ...classified.rows,
    ...classified.refused,
    ...classified.repeatsOfExisting,
    ...classified.repeatsOfCreated,
  ]
    .toSorted((left, right) => left.index - right.index)
    .flatMap((row) => {
      const partSide = registry.compositionPartSide(row.edge.kind);
      if (partSide === undefined) return [];
      const { part, whole } = orientCompositionEndpoints(
        partSide,
        row.edge.from,
        row.edge.to,
      );
      const partKey = makeNodeKey(part.kind, part.id);
      if (movedParts.has(partKey)) return [];
      return [
        { row: { index: row.index, edge: row.edge }, part, whole, partKey },
      ];
    });

  const writtenById = new Map<string, DocumentEdgeRow[]>();
  for (const { row } of oriented) {
    if (refusedIndexes.has(row.index)) continue;
    writtenById.set(row.edge.id, [
      ...(writtenById.get(row.edge.id) ?? []),
      row,
    ]);
  }
  // Import never reopens a stored row, so a stored id only ever holds the
  // stored window or one it ended; an id nothing stores holds what one of
  // its rows creates.
  const windowsUnder = (id: string): readonly WindowBeforeWrite[] => {
    const stored = classified.stored.get(id);
    if (stored !== undefined) return [stored];
    return (writtenById.get(id) ?? []).map(({ edge }) => ({
      kind: edge.kind,
      from_kind: edge.from.kind,
      from_id: edge.from.id,
      to_kind: edge.to.kind,
      to_id: edge.to.id,
      deleted_at: undefined,
      valid_to: edge.validTo,
    }));
  };

  const ends = new Map<
    string,
    Readonly<{ part: CompositionNodeRef; rows: DocumentEdgeRow[] }>
  >();
  for (const { row, part, partKey } of oriented) {
    if (refusedIndexes.has(row.index) || createIndexes.has(row.index)) {
      continue;
    }
    if (
      !windowsUnder(row.edge.id).some((before) =>
        rowEndsAttachment(registry, part, row.edge, before),
      )
    ) {
      continue;
    }
    const entry = ends.get(partKey) ?? { part, rows: [] };
    entry.rows.push(row);
    ends.set(partKey, entry);
  }

  const attaches = new Map<string, ReattachingRow[]>();
  for (const { row, part, whole, partKey } of oriented) {
    // Only a part some row ends is a known composition part, the one kind
    // `importedRowAttachesPart` can judge.
    if (
      !ends.has(partKey) ||
      !importedRowAttachesPart(registry, part, row.edge)
    ) {
      continue;
    }
    const stored = classified.stored.get(row.edge.id);
    const attachesBeforeWrites =
      refusedIndexes.has(row.index) ? false
      : stored === undefined ? undefined
      : storedRowAttachesPart(registry, part, stored);
    attaches.set(partKey, [
      ...(attaches.get(partKey) ?? []),
      { ...row, whole, attachesBeforeWrites },
    ]);
  }

  return [...ends].flatMap(([partKey, { part, rows: endRows }]) => {
    const reattaching = attaches.get(partKey);
    return reattaching === undefined ?
        []
      : [{ part, ends: endRows, attaches: reattaching }];
  });
}

/**
 * THE verdict on whether a part whose attachment the document ends is
 * attached again by one of the rows that would attach it, from what is known
 * of each of those rows: `true` once one of them attaches it, `false` once
 * none of them can, and `undefined` while one is still to be written. An end
 * whose part is not attached again is refused rather than written alone
 * ({@link strandedEndRefusal}) — before any write when the classification
 * already settles it ({@link judgeReattachmentBeforeWrites}), and otherwise
 * once the writes a round applied are known ({@link judgeReattachments}).
 */
function partReattached(
  attaches: readonly (boolean | undefined)[],
): boolean | undefined {
  if (attaches.includes(true)) return true;
  return attaches.includes(undefined) ? undefined : false;
}

/**
 * The rows meant to attach the part AGAIN once the edges under `endedIds` are
 * ended: every attaching row but those naming an ended edge, which are that
 * edge, not a row attaching the part anywhere else. The one owner of that
 * exclusion for the judgement before writes and the one after them.
 */
function reattachingRowsBesides(
  attaches: readonly ReattachingRow[],
  endedIds: ReadonlySet<string>,
): readonly ReattachingRow[] {
  return attaches.filter((attach) => !endedIds.has(attach.edge.id));
}

/**
 * What the classification alone settles about a reattachment, before
 * anything is written: `"stranded"` when every row that can end the part's
 * attachment ends the one stored edge attaching it and none of the rows
 * meant to attach it again can be applied, so every end the writes would
 * apply is one no row repairs; `"reattached"` when one of those rows names a
 * stored edge that attaches the part, which no row can end since its id is
 * not among the ends; and `"undecided"` otherwise, left to the applied writes
 * ({@link judgeReattachments}).
 */
function judgeReattachmentBeforeWrites(
  registry: KindRegistry,
  classified: ClassifiedEdges,
  reattachment: CompositionReattachment,
): "stranded" | "reattached" | "undecided" {
  const { part, ends, attaches } = reattachment;
  const endedIds = new Set(ends.map((end) => end.edge.id));
  const reattaching = reattachingRowsBesides(attaches, endedIds);
  if (reattaching.length === 0) return "undecided";
  const verdict = partReattached(
    reattaching.map((attach) => attach.attachesBeforeWrites),
  );
  if (verdict === true) return "reattached";
  const [endedId, ...otherIds] = endedIds;
  const endsOneStoredAttachment =
    endedId !== undefined &&
    otherIds.length === 0 &&
    storedRowAttachesPart(registry, part, classified.stored.get(endedId));
  return verdict === false && endsOneStoredAttachment ?
      "stranded"
    : "undecided";
}

/**
 * Whether `write` ended the window attaching `part`: the write was applied
 * as an update, over a row it read that attached the part, and the row's
 * window no longer does ({@link rowEndsAttachment}). A refused row, a create
 * — history or not — and an update of a window already ended end nothing.
 */
function writeEndedAttachment(
  registry: KindRegistry,
  part: CompositionNodeRef,
  write: AppliedEdgeWrite,
): boolean {
  return (
    write.outcome.status === "updated" &&
    write.before !== undefined &&
    rowEndsAttachment(registry, part, write.row.edge, write.before)
  );
}

/**
 * The ends, among `reattachments`, that this round wrote while no row
 * attached the part again ({@link partReattached}), judged from the writes
 * the round applied (`writes`, by document position, in write order) and the
 * state it left, read in one batched point read of every row they name.
 *
 * For each part: the ends that were applied ({@link writeEndedAttachment});
 * the rows meant to attach the part again once those edges are ended
 * ({@link reattachingRowsBesides}); and, when there are some and none of
 * them attaches the part, the end applied LAST, which left the part with no
 * whole. Refusing it and running the round again judges the part anew, so an
 * earlier end the part is still not attached after is refused in turn. A part
 * whose end was refused on its own (a required part's detach, say), or whose
 * applied ends the document states alone, is not returned.
 */
async function judgeReattachments(
  frame: ImportWriteFrame,
  graphId: string,
  registry: KindRegistry,
  reattachments: readonly CompositionReattachment[],
  writes: ReadonlyMap<number, AppliedEdgeWrite>,
): Promise<readonly StrandedEnd[]> {
  const judged = reattachments.flatMap((reattachment) => {
    const endIndexes = new Set(reattachment.ends.map((end) => end.index));
    const applied = [...writes.values()].filter(
      (write) =>
        endIndexes.has(write.row.index) &&
        writeEndedAttachment(registry, reattachment.part, write),
    );
    const last = applied.at(-1);
    if (last === undefined) return [];
    const reattaching = reattachingRowsBesides(
      reattachment.attaches,
      new Set(applied.map((write) => write.row.edge.id)),
    );
    return reattaching.length === 0 ?
        []
      : [{ part: reattachment.part, end: last.row, attaches: reattaching }];
  });
  if (judged.length === 0) return [];
  const written = await readEdgesById(frame, graphId, [
    ...new Set(
      judged.flatMap(({ attaches }) => attaches.map((row) => row.edge.id)),
    ),
  ]);
  return judged.filter(
    ({ part, attaches }) =>
      partReattached(
        attaches.map((attach) =>
          storedRowAttachesPart(registry, part, written.get(attach.edge.id)),
        ),
      ) === false,
  );
}

/** Whether `row` is a live composition row whose part endpoint is `part`. */
function isLivePartRow(
  registry: KindRegistry,
  part: CompositionNodeRef,
  row: EdgeRow,
): boolean {
  const partSide = registry.compositionPartSide(row.kind);
  if (partSide === undefined || row.deleted_at !== undefined) return false;
  const endpoints = compositionRowEndpoints(partSide, row);
  return endpoints.part.kind === part.kind && endpoints.part.id === part.id;
}

/** Whether stored `row` currently attaches `part`. */
function storedRowAttachesPart(
  registry: KindRegistry,
  part: CompositionNodeRef,
  row: EdgeRow | undefined,
): boolean {
  return (
    row !== undefined &&
    isLivePartRow(registry, part, row) &&
    compositionEdgeAttachesPart(registry, part.kind, row)
  );
}

/**
 * The per-row refusal of an end whose part no row attached again
 * ({@link partReattached}).
 */
function strandedEndRefusal(stranded: StrandedEnd): ProcessResult {
  const { part, end, attaches } = stranded;
  const attach = requireDefined(attaches[0]);
  const attachIds = [...new Set(attaches.map((row) => row.edge.id))];
  const named = attachIds.map((id) => `"${id}"`).join(", ");
  return compositionMoveIncomplete(
    end.edge.id,
    part,
    attach.whole,
    end.edge.id,
    attach.edge.id,
    `no row attaching the part again was applied (${attachIds.length === 1 ? "edge" : "edges"} ${named}): a row is not applied when it is refused, or when its id names a stored edge import never reopens, restores or takes over — an ended edge, a deleted one, or another edge; see each row's own outcome`,
  );
}

/** Whether a document row of a composition kind attaches its part once written. */
function importedRowAttachesPart(
  registry: KindRegistry,
  part: CompositionNodeRef,
  edge: InterchangeEdge,
): boolean {
  return compositionEdgeAttachesPart(registry, part.kind, {
    kind: edge.kind,
    deleted_at: undefined,
    valid_to: edge.validTo,
  });
}

/**
 * The stable prefix on the per-row error of a move row that was not applied
 * because the move it belongs to could not land whole — a move is applied
 * whole or not at all.
 */
const COMPOSITION_MOVE_INCOMPLETE_CODE =
  "INTERCHANGE_COMPOSITION_MOVE_INCOMPLETE";

/**
 * Why a move was taken out of its move set: one of its rows was refused (with
 * that row's own outcome), the move as a whole was refused before anything
 * was written (a required part's move whose windows leave a gap, with the
 * refusal both rows report), or the state the set left behind does not hold
 * the moved part where the move put it.
 */
type CompositionMoveFailure =
  | Readonly<{
      cause: "refused";
      row: ClassifiedEdgeRow;
      outcome: ProcessResult;
    }>
  | Readonly<{ cause: "gap"; outcome: ProcessResult }>
  | Readonly<{ cause: "unattached" }>;

/**
 * The per-row outcomes a move that failed is reported with: a refused row
 * carries its own refusal, a move refused as a whole reports its refusal on
 * every row, and every other row of the move names the move and why it could
 * not land.
 */
function compositionMoveFailureOutcomes(
  move: CompositionMove,
  failure: CompositionMoveFailure,
): readonly Readonly<{ row: ClassifiedEdgeRow; outcome: ProcessResult }>[] {
  const { part, whole: destination, end, attach } = move;
  return compositionMoveRows(move).map((row) => {
    if (failure.cause === "gap") return { row, outcome: failure.outcome };
    if (failure.cause === "refused" && row === failure.row) {
      return { row, outcome: failure.outcome };
    }
    const reason =
      failure.cause === "refused" ?
        `edge "${failure.row.edge.id}" was refused; see its own error`
      : `once the import's other rows were written the part did not hold that whole — the whole was removed by this import (a required part it could not attach) or is not live`;
    return {
      row,
      outcome: compositionMoveIncomplete(
        row.edge.id,
        part,
        destination,
        end.edge.id,
        attach.edge.id,
        reason,
      ),
    };
  });
}

/**
 * The one spelling of `INTERCHANGE_COMPOSITION_MOVE_INCOMPLETE`: row `edgeId`
 * of a move was not applied because the move could not land whole.
 */
function compositionMoveIncomplete(
  edgeId: string,
  part: CompositionNodeRef,
  destination: CompositionNodeRef,
  endEdgeId: string,
  attachEdgeId: string,
  reason: string,
): ProcessResult {
  return {
    status: "error",
    error: `${COMPOSITION_MOVE_INCOMPLETE_CODE}: Edge "${edgeId}" was not applied: it is part of a move of ${part.kind} "${part.id}" to ${destination.kind} "${destination.id}" — edge "${endEdgeId}" ends the part's current attachment and edge "${attachEdgeId}" attaches it again, and a move is applied whole or not at all; ${reason}.`,
  };
}

/**
 * Every move judged by the rule that a required part's move abuts
 * ({@link compositionMoveGapVerdict}), once, before anything is written:
 * `gaps` holds each refused move with the refusal both of its rows report,
 * so neither row of such a move is ever applied, and `moves` is every move
 * as it is to be written. An attach that states no `validFrom` is judged by
 * the lower bound an insert would stamp at this one instant, and an accepted
 * move's attach states that bound, so the row is written with the bound the
 * judgement accepted rather than a later clock read, which could open a gap
 * after an end at the judged instant.
 */
function judgeCompositionMoveGaps(
  registry: KindRegistry,
  judged: readonly CompositionMove[],
): Readonly<{
  moves: readonly CompositionMove[];
  gaps: ReadonlyMap<CompositionMove, CompositionMoveFailure>;
}> {
  const operationInstant = nowIso();
  const moves: CompositionMove[] = [];
  const gaps = new Map<CompositionMove, CompositionMoveFailure>();
  for (const move of judged) {
    const { part, end, attach } = move;
    const verdict = compositionMoveGapVerdict(
      registry,
      {
        part,
        ended: { ...end.existing, valid_to: end.edge.validTo },
        attach: {
          id: attach.edge.id,
          kind: attach.edge.kind,
          from_kind: attach.edge.from.kind,
          from_id: attach.edge.from.id,
          to_kind: attach.edge.to.kind,
          to_id: attach.edge.to.id,
          valid_to: attach.edge.validTo,
          statedValidFrom: attach.edge.validFrom,
        },
      },
      operationInstant,
    );
    if (verdict.verdict === "refused") {
      const { refusal } = verdict;
      moves.push(move);
      gaps.set(move, {
        cause: "gap",
        outcome: {
          status: "error",
          error: `${refusal.code}: ${refusal.message}`,
        },
      });
      continue;
    }
    const { stampedValidFrom } = verdict;
    moves.push(
      stampedValidFrom === undefined ? move : (
        {
          ...move,
          attach: {
            ...attach,
            edge: { ...attach.edge, validFrom: stampedValidFrom },
          },
        }
      ),
    );
  }
  return { moves, gaps };
}

/**
 * The in-memory state an import attempt accumulates while its edges are
 * written: the counters, the error list, the node bookkeeping, the
 * required-part ledger and the endpoint verdicts. Captured before a move set's
 * savepoint so a rolled-back round leaves nothing behind for the next one.
 */
function snapshotEdgeAttemptState(
  frame: ImportWriteFrame,
  result: ImportResult,
  errors: ImportError[],
  importedNodeIds: ImportedNodes,
  ledger: RequiredPartLedger,
): () => void {
  const counts = structuredClone({ nodes: result.nodes, edges: result.edges });
  const errorCount = errors.length;
  const nodes = new Map(importedNodeIds);
  const pendingParts = new Map(ledger.pendingParts);
  const partUpdates = new Map(ledger.partUpdates);
  const edgeWrites = new Map(
    [...ledger.edgeWrites].map(
      ([id, written]) => [id, { ...written }] as const,
    ),
  );
  const endpointLiveness = new Map(frame.endpointLiveness);
  const restoreMap = <K, V>(target: Map<K, V>, saved: ReadonlyMap<K, V>) => {
    target.clear();
    for (const [key, value] of saved) target.set(key, value);
  };
  return () => {
    Object.assign(result.nodes, counts.nodes);
    Object.assign(result.edges, counts.edges);
    errors.length = errorCount;
    restoreMap(importedNodeIds, nodes);
    restoreMap(ledger.pendingParts, pendingParts);
    restoreMap(ledger.partUpdates, partUpdates);
    restoreMap(ledger.edgeWrites, edgeWrites);
    restoreMap(frame.endpointLiveness, endpointLiveness);
  };
}

/**
 * What the judgement of one round of edge writes refuses
 * ({@link settleEdgeRounds}): the moves that left their part without the
 * whole they gave it, and the ends written while no row attached their part
 * again.
 */
type EdgeRoundRefusals = Readonly<{
  moves: ReadonlyMap<CompositionMove, CompositionMoveFailure>;
  strandedEnds: readonly StrandedEnd[];
}>;

function refusesAnything(refusals: EdgeRoundRefusals): boolean {
  return refusals.moves.size > 0 || refusals.strandedEnds.length > 0;
}

/**
 * Runs `round` — every edge write after classification, then the judgement
 * of the state it leaves — to a monotone fixed point. Each round runs behind
 * its own savepoint; a round whose judgement refuses something is rolled
 * back, `restore` takes back what it recorded in memory, `refuse` hands its
 * refusals to the next round, and the round runs again. What a round refuses
 * only grows — a failed move stays out of the set and a stranded end stays
 * refused — so the loop ends, and it repeats a full round only for a refusal
 * no earlier stage could make before writing.
 *
 * A backend whose transaction offers no savepoint cannot take a round back: a
 * round whose judgement refuses something aborts the import with a typed
 * {@link ConfigurationError} (`IMPORT_COMPOSITION_MOVE_REQUIRES_SAVEPOINT`)
 * rather than committing half a move or an end written alone.
 */
async function settleEdgeRounds(
  frame: ImportWriteFrame,
  graphId: string,
  snapshot: () => () => void,
  round: () => Promise<EdgeRoundRefusals>,
  refuse: (refusals: EdgeRoundRefusals) => void,
): Promise<void> {
  for (;;) {
    const restore = snapshot();
    if (!frame.statementExecution.supported) {
      // Every write of the round stands, and nothing can take one back here.
      if (refusesAnything(await round())) {
        throw compositionMoveRequiresSavepoint(graphId);
      }
      return;
    }
    const refusals = await runRecordedTransactionSavepoint<EdgeRoundRefusals>(
      frame.operation,
      frame.target,
      frame.statementExecution,
      frame.allocateEdgeSavepoint(),
      async () => {
        const judged = await round();
        return refusesAnything(judged) ?
            {
              action: "rollback",
              value: judged,
              cause: new Error(
                `${judged.moves.size} composition move(s) of this import left a part without the whole they gave it, and ${judged.strandedEnds.length} end(s) of a part's attachment were written while no row attached the part again.`,
              ),
            }
          : { action: "release", value: judged };
      },
    );
    if (!refusesAnything(refusals)) return;
    restore();
    refuse(refusals);
  }
}

/**
 * Applies the payload's composition moves as ONE set, records each of their
 * rows' outcomes, and returns the moves that landed, for
 * {@link judgeMovedParts} to judge once the rest of the round is written.
 *
 * The set is the shape `bulkReparent` writes and a graph merge applies: every
 * move's end before any move's attach, so moves that depend on each other
 * land together — two parts exchanging a slot a realizing edge bounds, or a
 * hierarchy that inverts (a part moves under one that leaves it) — whatever
 * order the document lists them in. Each move's end runs under its own part's
 * `reattachedPart` exemption; the required-existence rule the exemption
 * postpones is asserted afterwards, for every part a move touched, AFTER the
 * purge ({@link judgeMovedParts}): the purge can remove a whole a move
 * attached its part to, and that part was not created by this import, so
 * nothing else would judge it.
 *
 * Each move is still both-or-neither, through a monotone fixed point in two
 * levels. The moves themselves are settled first, on their own
 * ({@link settleCompositionMoves}): a stage that refuses a move whose other
 * half already landed rolls the moves back and runs them again without it,
 * until they land together. A moved part the round's judgement then finds
 * without its new whole fails its move, and the round runs again without it
 * ({@link settleEdgeRounds}). `failed` only grows, across rounds too. A failed
 * move's rows are reported per row and nothing of it is written.
 */
async function applyCompositionMoveSet(
  frame: ImportWriteFrame,
  graphId: string,
  registry: KindRegistry,
  moves: readonly CompositionMove[],
  options: ResolvedImportOptions,
  failed: Map<CompositionMove, CompositionMoveFailure>,
  record: RecordEdgeOutcome,
): Promise<readonly CompositionMove[]> {
  if (moves.length === 0) return [];
  const landed = await settleCompositionMoves(
    frame,
    graphId,
    registry,
    moves,
    options,
    failed,
  );
  for (const move of moves) {
    const failure = failed.get(move);
    const outcomes =
      failure === undefined ?
        compositionMoveRows(move).map((row) => ({
          row,
          outcome: {
            status: row.existing === undefined ? "created" : "updated",
          } as const,
        }))
      : compositionMoveFailureOutcomes(move, failure);
    for (const { row, outcome } of outcomes) record(row.edge, outcome);
  }
  return landed;
}

function compositionMoveRequiresSavepoint(graphId: string): ConfigurationError {
  return new ConfigurationError(
    "A composition move of this import, or the end of a part's attachment whose re-attaching row was not applied, was refused after part of the import's edges were written, and this backend's transaction offers no savepoint to take that write back.",
    { code: "IMPORT_COMPOSITION_MOVE_REQUIRES_SAVEPOINT", graphId },
    {
      suggestion:
        "Use a transactional backend whose root capability verdict and transaction port both provide statement execution, so TypeGraph can roll a refused move back to its savepoint.",
    },
  );
}

/**
 * Writes every move not in `failed` until they land together, adding each move
 * that cannot to `failed`, and returns the moves that landed. Each pass runs
 * {@link applyCompositionMoves} behind its own savepoint. A pass whose refused
 * moves wrote nothing of their own — an end refused — is final: no other move
 * can have depended on a write that never
 * happened. A pass that refused the attach of a pair whose end landed is rolled
 * back, and the next pass runs without that pair: its end may have freed what
 * another move's attach took.
 */
async function settleCompositionMoves(
  frame: ImportWriteFrame,
  graphId: string,
  registry: KindRegistry,
  moves: readonly CompositionMove[],
  options: ResolvedImportOptions,
  failed: Map<CompositionMove, CompositionMoveFailure>,
): Promise<readonly CompositionMove[]> {
  for (;;) {
    const active = moves.filter((move) => !failed.has(move));
    const pass = async (): Promise<CompositionMovePass> =>
      applyCompositionMoves(frame, graphId, registry, active, options);
    const outcome =
      frame.statementExecution.supported ?
        await runRecordedTransactionSavepoint<CompositionMovePass>(
          frame.operation,
          frame.target,
          frame.statementExecution,
          frame.allocateEdgeSavepoint(),
          async () => {
            const applied = await pass();
            return applied.halfWritten ?
                {
                  action: "rollback",
                  value: applied,
                  cause: new Error(
                    "A composition move's attach was refused after its end was written.",
                  ),
                }
              : { action: "release", value: applied };
          },
        )
      : await pass();
    for (const [move, failure] of outcome.failures) failed.set(move, failure);
    if (!outcome.halfWritten) {
      return active.filter((move) => !outcome.failures.has(move));
    }
    if (!frame.statementExecution.supported) {
      throw compositionMoveRequiresSavepoint(graphId);
    }
  }
}

type CompositionMovePass = Readonly<{
  failures: ReadonlyMap<CompositionMove, CompositionMoveFailure>;
  /** Whether a refused move had already written part of itself. */
  halfWritten: boolean;
}>;

/**
 * One pass of a move set's writes: every move's end, then the attach of every
 * move whose end landed.
 */
async function applyCompositionMoves(
  frame: ImportWriteFrame,
  graphId: string,
  registry: KindRegistry,
  moves: readonly CompositionMove[],
  options: ResolvedImportOptions,
): Promise<CompositionMovePass> {
  const failures = new Map<CompositionMove, CompositionMoveFailure>();
  let halfWritten = false;

  for (const move of moves) {
    const outcome = await applyExistingEdgeDisposition(
      frame,
      graphId,
      registry,
      move.end,
      move.end.existing,
      options,
      { reattachedPart: move.part },
    );
    if (outcome.status !== "updated") {
      failures.set(move, { cause: "refused", row: move.end, outcome });
    }
  }

  for (const move of moves) {
    if (failures.has(move)) continue;
    const outcome = await createClassifiedEdge(
      frame,
      graphId,
      registry,
      move.attach,
    );
    if (outcome.status !== "created") {
      failures.set(move, { cause: "refused", row: move.attach, outcome });
      halfWritten = true;
    }
  }
  return { failures, halfWritten };
}

/**
 * The required-existence judgement a move set owes, on the state the whole
 * round left: every moved part still holds the edge its move wrote — the
 * purge removes every edge of a whole it deletes — and a required part's whole
 * is live, read through the owner the `compositionExistence` audit uses
 * ({@link readCompositionPartStandings}). A part that does not fails its move.
 * Both reads are set-oriented: one paged standings read, and the new edges in
 * one batched point read where the backend offers it.
 */
async function judgeMovedParts(
  frame: ImportWriteFrame,
  graphId: string,
  registry: KindRegistry,
  moves: readonly CompositionMove[],
): Promise<ReadonlyMap<CompositionMove, CompositionMoveFailure>> {
  const failures = new Map<CompositionMove, CompositionMoveFailure>();
  const required = moves.filter(
    (move) => registry.compositionExistence(move.part.kind) === "required",
  );
  const liveWholes = new Map<string, boolean>();
  for (const page of chunk(required, COMPOSITION_ATTACHMENT_PAGE_SIZE)) {
    for (const standing of await readCompositionPartStandings(
      registry,
      frame.target,
      graphId,
      page.map((move) => move.part),
      frame.batchPointRead,
    )) {
      liveWholes.set(
        makeNodeKey(standing.part.kind, standing.part.id),
        standing.whole !== undefined,
      );
    }
  }
  const written = await readEdgesById(
    frame,
    graphId,
    moves.map((move) => move.attach.edge.id),
  );
  for (const move of moves) {
    const edge = written.get(move.attach.edge.id);
    const holdsWhole =
      edge !== undefined &&
      edge.deleted_at === undefined &&
      liveWholes.get(makeNodeKey(move.part.kind, move.part.id)) !== false;
    if (!holdsWhole) failures.set(move, { cause: "unattached" });
  }
  return failures;
}

/**
 * The stored rows under `ids`, through the batched point read where the
 * backend offers it and one `getEdge` per id where it does not — the same
 * read the classifying pass probes existence with.
 */
async function readEdgesById(
  frame: ImportWriteFrame,
  graphId: string,
  ids: readonly string[],
): Promise<ReadonlyMap<string, EdgeRow>> {
  const rows = new Map<string, EdgeRow>();
  if (ids.length === 0) return rows;
  const boundGetEdges = bindExtraIfReachable(
    frame.target,
    frame.batchPointRead.extras.getEdges,
    BATCH_POINT_READ.id,
  );
  if (boundGetEdges === undefined) {
    for (const id of ids) {
      const row = await frame.target.getEdge(graphId, id);
      if (row !== undefined) rows.set(id, row);
    }
    return rows;
  }
  for (const row of await boundGetEdges.getEdges(graphId, ids)) {
    rows.set(row.id, row);
  }
  return rows;
}

/** Prepares and writes one new edge row on its own ({@link createEdgeRow}). */
async function createClassifiedEdge(
  frame: ImportWriteFrame,
  graphId: string,
  registry: KindRegistry,
  row: Readonly<{
    edge: InterchangeEdge;
    props: Record<string, unknown>;
    registration: EdgeRegistration;
  }>,
): Promise<ProcessResult> {
  const preparation = await catchEdgeCreateRefusal(() =>
    prepareEdgeImportCreate(registry, graphId, row, row.registration),
  );
  if (!preparation.ok) {
    return { status: "error", error: preparation.error };
  }
  return createEdgeRow(frame, graphId, registry, preparation.value);
}

/**
 * Creates one slice of new edges with batched round trips: one durable-owner
 * endpoint read when needed, one primed cardinality read, and one multi-row
 * insert for the accepted rows. A row of an acyclic kind (every composition
 * kind among them) is written one at a time after the flush, in document
 * order ({@link createEdgeRow}).
 */
async function createEdgeSlice(
  frame: ImportWriteFrame,
  graphId: string,
  registry: KindRegistry,
  slice: readonly ClassifiedEdgeRow[],
  record: RecordEdgeOutcome,
  pendingMatchIdentityOwners: Set<string>,
): Promise<void> {
  // The store's own in-batch cardinality accounting, constructed once per
  // slice against the REAL backend — the same wrapper `prepareEdgeBatchCreates`
  // uses, not a second implementation. Per slice rather than per import is
  // correct because each slice flushes its accepted inserts before the next one
  // runs, so slice k+1's probe reads slice k's rows from the backend; the
  // pending state only has to cover rows decided but not yet written.
  const {
    backend: cardinalityValidationBackend,
    registerPendingEdgeForCardinality,
    seedCardinalityRows,
  } = createEdgeBatchValidationBackend(frame.target);

  const preparedCreates: PreparedEdgeImportCreate[] = [];
  for (const row of slice) {
    const preparation = await catchEdgeCreateRefusal(() =>
      prepareEdgeImportCreate(registry, graphId, row, row.registration),
    );
    if (!preparation.ok) {
      record(row.edge, { status: "error", error: preparation.error });
      continue;
    }
    preparedCreates.push(preparation.value);
  }

  for (const ownerKey of await readEdgeMatchIdentityOwnerKeys(
    frame.target,
    preparedCreates,
  )) {
    pendingMatchIdentityOwners.add(ownerKey);
  }

  // Cardinality probes are logically per row, but their database reads are
  // independent until the pending overlay records an accepted row. Prime all
  // source axes and exact pairs with one heterogeneous endpoint read so a
  // large import pays one set-oriented round trip instead of one count/exists
  // statement per distinct source or pair. A backend without this optional
  // read keeps the existing cached singleton fallback in the validation seam.
  const cardinalityCounts = new Map<
    string,
    Parameters<GraphBackend["countEdgesAtEndpoint"]>[0]
  >();
  const uniquePairs = new Map<
    string,
    Parameters<GraphBackend["edgeExistsBetween"]>[0]
  >();
  const sourceEndpoints = new Map<
    string,
    Readonly<{ kind: string; id: string }>
  >();
  const edgeKinds = new Set<string>();
  for (const { candidate, declarations } of preparedCreates) {
    const { edge } = candidate;
    for (const ref of edgeCardinalityAxisReferences(declarations)) {
      const spec = edgeCardinalitySpec(ref);
      // The priming read is from-side. A target count cannot be seeded from
      // it; that axis keeps the per-row probe.
      if (spec.keyShape === "to") continue;
      edgeKinds.add(edge.kind);
      const sourceKey = encodeTupleKey([edge.from.kind, edge.from.id]);
      sourceEndpoints.set(sourceKey, {
        kind: edge.from.kind,
        id: edge.from.id,
      });
      if (spec.keyShape === "fromAndTo") {
        const params = {
          graphId,
          edgeKind: edge.kind,
          fromKind: edge.from.kind,
          fromId: edge.from.id,
          toKind: edge.to.kind,
          toId: edge.to.id,
        } satisfies Parameters<GraphBackend["edgeExistsBetween"]>[0];
        uniquePairs.set(
          encodeTupleKey([
            params.edgeKind,
            params.fromKind,
            params.fromId,
            params.toKind,
            params.toId,
          ]),
          params,
        );
        continue;
      }
      const params = {
        graphId,
        edgeKind: edge.kind,
        endpoint: spec.keyShape,
        endpointKind: edge.from.kind,
        endpointId: edge.from.id,
        activeOnly: spec.holderLiveness === "liveAndActive",
      } satisfies Parameters<GraphBackend["countEdgesAtEndpoint"]>[0];
      cardinalityCounts.set(
        encodeTupleKey([
          params.edgeKind,
          params.endpoint,
          params.endpointKind,
          params.endpointId,
          params.activeOnly ? "1" : "0",
        ]),
        params,
      );
    }
  }
  const setRead = frame.target.findEdgesByHeterogeneousEndpointSet;
  if (setRead !== undefined && sourceEndpoints.size > 0 && edgeKinds.size > 0) {
    try {
      const rows = await setRead({
        graphId,
        side: "from",
        endpoints: [...sourceEndpoints.values()],
        edgeKinds: [...edgeKinds],
        excludeDeleted: false,
        temporalMode: "includeTombstones",
      });
      seedCardinalityRows(
        [...cardinalityCounts.values()],
        [...uniquePairs.values()],
        rows,
      );
    } catch (error) {
      if (!isHeterogeneousReadBindBudgetRefusal(error)) throw error;
      // Leave the caches empty. The validation wrapper will issue its normal
      // per-axis/per-pair probes, preserving correctness for a backend whose
      // heterogeneous request cannot fit its bind budget.
    }
  }

  const accepted: PreparedEdgeImportCreate[] = [];
  const sequential: PreparedEdgeImportCreate[] = [];
  for (const prepared of preparedCreates) {
    const { candidate, params, declarations, work } = prepared;
    const { edge } = candidate;

    // Acyclic-kind rows never join the batched flush below: the
    // in-batch overlay `cardinalityValidationBackend` intercepts
    // `countEdgesFrom` / `edgeExistsBetween`, not a recursive `execute`
    // statement, so it cannot account for an in-batch cycle. Each is written
    // one at a time after the flush instead ({@link createEdgeRow}), where the
    // row lands inside the transaction before the next row's probe runs and
    // the database itself carries the in-batch state.
    if (edgeKindIsInAcyclicRelation(frame.graph, registry, edge.kind)) {
      sequential.push(prepared);
      continue;
    }

    // The cardinality probe, per row and against the pending-aware overlay, so
    // two edges declaring the same axis from/to one node IN ONE SLICE refuse
    // the second row instead of both passing and colliding at the batch claim
    // — which runs once for the whole slice, outside every per-row recovery.
    const cardinalityResult = await catchDeclaredConstraintRefusal(() =>
      checkEdgeCardinalityConstraints(
        { graphId, registry, backend: cardinalityValidationBackend },
        work.claims,
      ),
    );
    if (!cardinalityResult.ok) {
      record(edge, { status: "error", error: cardinalityResult.error });
      continue;
    }

    const pendingIdentityKey = pendingEdgeMatchIdentityOwnerKey(params);
    if (
      pendingIdentityKey !== undefined &&
      pendingMatchIdentityOwners.has(pendingIdentityKey)
    ) {
      record(edge, {
        status: "error",
        error: new EdgeMatchIdentityConflictError({
          attempted: [
            {
              id: edge.id,
              identityName: requireDefined(params.matchIdentity).name,
              kind: edge.kind,
            },
          ],
        }).message,
      });
      continue;
    }
    registerPendingEdgeForCardinality(params, declarations);
    if (pendingIdentityKey !== undefined) {
      pendingMatchIdentityOwners.add(pendingIdentityKey);
    }

    accepted.push(prepared);
  }

  if (accepted.length > 0) {
    // The NO-RETURN batch shape. `insert-dispatch.ts` — reached through the
    // session — owns "does this backend have the batch member, and what does it
    // fall back to", which is the predicate this leg used to spell for itself,
    // and the session issues ONE sorted claim for the slice before any row is
    // written. This import takes no per-graph lock, so the claim is the ONLY
    // thing that can refuse a concurrent writer of the same axis; a refusal
    // there aborts the import, which is the honest outcome when the graph
    // changed under a bulk load and is why the per-row probe above exists for
    // everything that is not concurrent.
    const acceptedWork = accepted.map((prepared) => prepared.work);
    const retryAcceptedIndividually = async (): Promise<void> => {
      for (const prepared of accepted) {
        const { result: rowResult } = await catchEdgeCreateRefusalWithSavepoint(
          frame,
          () => frame.session.createEdge(prepared.work),
        );
        if (rowResult.ok) {
          record(prepared.candidate.edge, { status: "created" });
        } else {
          record(prepared.candidate.edge, {
            status: "error",
            error: rowResult.error,
          });
        }
      }
    };
    const durableIdentityCount = accepted.filter(
      ({ params }) => params.matchIdentity !== undefined,
    ).length;
    const hasDurableIdentity = durableIdentityCount > 0;
    const hasClaims = acceptedWork.some(({ claims }) => claims.length > 0);
    if (
      hasDurableIdentity &&
      durableIdentityCount === accepted.length &&
      !hasClaims &&
      frame.target.insertEdgesDurableBatchReturning !== undefined
    ) {
      const rows = await requireDefined(frame.session.createEdgesDurable)(
        acceptedWork,
      );
      const outcomes = classifyDurableEdgeBatchOutcomes(
        accepted.map((prepared) => prepared.params),
        rows,
      );
      for (const [index, prepared] of accepted.entries()) {
        if (requireDefined(outcomes[index]) === "conflict") {
          record(prepared.candidate.edge, {
            status: "error",
            error: new EdgeMatchIdentityConflictError({
              attempted: [
                {
                  id: prepared.params.id,
                  identityName: requireDefined(prepared.params.matchIdentity)
                    .name,
                  kind: prepared.params.kind,
                },
              ],
            }).message,
          });
        } else {
          record(prepared.candidate.edge, { status: "created" });
        }
      }
    } else if (hasDurableIdentity) {
      const batchAttempt = await catchEdgeCreateRefusalWithSavepoint(
        frame,
        async () => frame.session.createEdgesNoReturn(acceptedWork),
        { allowDoomedBatchRefusal: true },
      );
      const batchResult = batchAttempt.result;
      if (batchResult.ok) {
        for (const { candidate } of accepted) {
          record(candidate.edge, { status: "created" });
        }
      } else {
        if (batchAttempt.rollbackProtection !== "savepoint") {
          throw new ConfigurationError(
            "An imported durable edge batch cannot be retried row by row without savepoint rollback protection.",
            {
              code: "IMPORT_EDGE_BATCH_RETRY_REQUIRES_SAVEPOINT",
              graphId,
            },
            {
              suggestion:
                "Use a transactional backend whose root capability verdict and transaction port both provide statement execution, so TypeGraph can roll back the refused batch before attributing its rows individually.",
            },
          );
        }
        // A database-arbitrated refusal can identify only the batch, not the
        // losing row. The slice savepoint has restored every row and claim, so
        // retry one at a time and let each row's savepoint produce honest
        // created/error accounting.
        await retryAcceptedIndividually();
      }
    } else {
      await frame.session.createEdgesNoReturn(acceptedWork);
      for (const { candidate } of accepted) {
        record(candidate.edge, { status: "created" });
      }
    }
  }

  for (const prepared of sequential) {
    record(
      prepared.candidate.edge,
      await createEdgeRow(frame, graphId, registry, prepared),
    );
  }
}

/**
 * Writes one new edge on its own: the cardinality probe and the composition
 * window decision against the rows already stored, then the insert and — for
 * an acyclic kind — the acyclicity probe, inside one savepoint-guarded
 * attempt. This path writes each edge as it goes, so the next row's probe
 * reads the previous one from the same transaction and needs no pending
 * state.
 */
async function createEdgeRow(
  frame: ImportWriteFrame,
  graphId: string,
  registry: KindRegistry,
  prepared: PreparedEdgeImportCreate,
): Promise<ProcessResult> {
  const { params, work } = prepared;
  // Probe first (for the error text), then create through the session, which
  // claims before it writes — the same order the collection create uses.
  const cardinalityResult = await catchDeclaredConstraintRefusal(() =>
    checkEdgeCardinalityConstraints(
      { graphId, registry, backend: frame.target },
      work.claims,
    ),
  );
  if (!cardinalityResult.ok) {
    return { status: "error", error: cardinalityResult.error };
  }

  // The composition window decision, against the rows already stored — this
  // path writes each edge as it goes, so a document's earlier history rows of
  // the same part are among them, and an archive whose history does not
  // overlap restores whatever order it lists the rows in.
  try {
    await assertCompositionWindowsDisjoint(
      { graphId, registry, lock: frame.lock },
      frame.target,
      { inserts: [params] },
    );
  } catch (error) {
    if (!(error instanceof CompositionError)) throw error;
    return { status: "error", error: `${error.code}: ${error.message}` };
  }

  // Acyclicity is checked AFTER the row lands, inside the same
  // savepoint-guarded attempt as the insert: import writes each row as it
  // goes, so this row's own probe already sees the previous rows in this
  // same transaction, and a cycle rolls back to the savepoint and is reported
  // as this row's per-row error rather than aborting the whole chunk.
  const { result: createResult } = await catchEdgeCreateRefusalWithSavepoint(
    frame,
    async () => {
      const row = await frame.session.createEdge(work);
      if (edgeKindIsInAcyclicRelation(frame.graph, registry, params.kind)) {
        await assertEdgeRelationsAcyclic(
          acyclicityProbeContext({
            graphId,
            graph: frame.graph,
            registry,
            schema: frame.schema,
            target: frame.target,
            lock: frame.lock,
            operation: "importGraph",
          }),
          [
            {
              edgeId: params.id,
              edgeKind: params.kind,
              fromKind: params.fromKind,
              fromId: params.fromId,
              toKind: params.toKind,
              toId: params.toId,
              validTo: params.validTo,
            },
          ],
        );
      }
      return row;
    },
  );
  if (!createResult.ok) {
    return { status: "error", error: createResult.error };
  }
  return { status: "created" };
}

/**
 * Applies one row on its own, from validation through its write — the path a
 * repeated id takes, so the repeat observes whatever the row before it left —
 * and returns the write with the row it read under the id.
 */
async function processEdge(
  frame: ImportWriteFrame,
  graphId: string,
  registry: KindRegistry,
  documentRow: DocumentEdgeRow,
  edgeSchemas: ReadonlyMap<string, EdgeSchemaEntry>,
  nodeSchemas: ReadonlyMap<string, NodeSchemaEntry>,
  options: ResolvedImportOptions,
  importedNodeIds: ImportedNodes,
): Promise<AppliedEdgeWrite> {
  const { edge } = documentRow;
  const refused = (error: string): AppliedEdgeWrite => ({
    row: documentRow,
    outcome: { status: "error", error },
    before: undefined,
  });
  const validation = validateEdgeRow(
    registry,
    edge,
    edgeSchemas,
    nodeSchemas,
    options,
  );
  if (!validation.ok) return refused(validation.error);
  const row = {
    edge,
    props: validation.props,
    registration: validation.registration,
  };

  if (options.validateReferences) {
    const endpointError = missingEndpointError(
      edge,
      await readLiveImportEndpoints(
        frame,
        graphId,
        [edge.from, edge.to],
        importedNodeIds,
      ),
    );
    if (endpointError !== undefined) return refused(endpointError);
  }

  const existing = await frame.target.getEdge(graphId, edge.id);
  return {
    row: documentRow,
    outcome:
      existing === undefined ?
        await createClassifiedEdge(frame, graphId, registry, row)
      : await applyExistingEdgeDisposition(
          frame,
          graphId,
          registry,
          row,
          existing,
          options,
        ),
    before: existing,
  };
}

/**
 * The insert unit for one imported edge: the row params and every cardinality
 * claim the row owes.
 *
 * ONE owner, shared by the batched slice and the per-row fallback, for the same
 * reason {@link importNodeCreateWork} is one: two spellings of the same row are
 * two spellings that can drift. The claims are built here and ISSUED by the
 * session, which is the only handle in this module that reaches a write member.
 */
function importEdgeInsertWork(
  registry: KindRegistry,
  params: InsertEdgeParams,
  declarations: EdgeCardinalityDeclarations,
): EdgeInsertWork {
  return {
    params,
    claims: edgeInsertClaims(registry, declarations, params),
  };
}

// ============================================================
// Property Validation
// ============================================================

/**
 * The props an import strategy persists, in their stored rendering
 * (`renderStoredValue`, the representation the store's own writes take from
 * `validateStoredProps`): every `Date` in them is the ISO text of the
 * instant it held, read once, and that text is what the row stores and what
 * its uniqueness claims are keyed from. They are refused when they hold a
 * `Date` no backend can store as a date, by the decision the store's own
 * writes make. `persisted` is the rendering of what the strategy writes —
 * the parsed props, or under `onUnknownProperty: "allow"` the original ones
 * verbatim, rendered before the schema runs — and `parsed` is the schema's
 * reading of them when they are not that reading themselves (`undefined`
 * otherwise), so a year-0000 `Date` stated in memory and one a coercing
 * schema produces from text are both refused. Once
 * stored, such a value made every date predicate, ordering or typed read of
 * the property fail on PostgreSQL.
 */
function storableImportProperties(
  persisted: StoredRendering,
  parsed: unknown,
):
  | { success: true; data: Record<string, unknown> }
  | { success: false; error: string } {
  const issue =
    persisted.unstorableDate === undefined ?
      parsed === undefined ?
        undefined
      : unstorableDateIssue(parsed)
    : unstorableDateIssueOf(persisted.unstorableDate);
  if (issue !== undefined) {
    return { success: false, error: `${issue.path}: ${issue.message}` };
  }
  return { success: true, data: persisted.value as Record<string, unknown> };
}

/** {@link storableImportProperties} for props that are the schema's output. */
function storableParsedProperties(
  parsed: Record<string, unknown>,
):
  | { success: true; data: Record<string, unknown> }
  | { success: false; error: string } {
  return storableImportProperties(renderStoredValue(parsed), undefined);
}

export function validateImportProperties(
  documentProperties: Record<string, unknown>,
  schema: KindSchema,
  unknownStrategy: UnknownPropertyStrategy,
):
  | { success: true; data: Record<string, unknown> }
  | { success: false; error: string } {
  try {
    // An interchange document carries props in their STORED form — what
    // `exportGraph` read from the row — so a `z.date()` property holds the
    // ISO text the store wrote for its `Date`. Revive that text with the one
    // decision every re-validating write makes before parsing; any other
    // value, including non-canonical date text, is parsed (and refused) as
    // stated. A revived `Date` renders back to the same text
    // (`storableImportProperties`), so every strategy below persists the
    // document's text unchanged.
    const properties = reviveStoredDateProps(schema, documentProperties);

    // Get the schema's known keys
    const shape = objectSchemaShape(schema) ?? {};
    const knownKeys = new Set(Object.keys(shape));

    // Check for unknown properties
    const unknownKeys = Object.keys(properties).filter(
      (key) => !knownKeys.has(key),
    );

    if (unknownKeys.length > 0) {
      switch (unknownStrategy) {
        case "error": {
          return {
            success: false,
            error: `Unknown properties: ${unknownKeys.join(", ")}`,
          };
        }
        case "strip": {
          // Remove unknown properties
          // Data-keyed: `knownKeys` are schema-declared property names.
          const stripped = createDataKeyedBag<unknown>();
          for (const key of knownKeys) {
            if (hasOwnKey(properties, key)) {
              stripped[key] = properties[key];
            }
          }
          // Validate stripped properties
          const result = schema.safeParse(stripped);
          if (!result.success) {
            return {
              success: false,
              error: formatZodError(result.error),
            };
          }
          return storableParsedProperties(result.data);
        }
        case "allow": {
          // Validate the known fields, then return the ORIGINAL properties
          // verbatim — unknown keys preserved, known values byte-for-byte —
          // in their stored rendering: a revived stored date, or a `Date`
          // the in-memory document states, persists as the ISO text of its
          // instant, and its uniqueness claim is keyed from that text, as the
          // store's own writes key it.
          // Exported data already carries post-transform values, so
          // re-applying schema transforms here would corrupt every
          // export→import round trip whose transforms are not idempotent.
          // "allow" is the fidelity-preserving strategy; "strip" (and the
          // create path) remain the normalizing ones.
          // Rendered before the schema runs: the parse runs the schema's
          // code on the revived `Date`s, and an `.overwrite()` that rewrites
          // one in place would otherwise reach the text persisted.
          const persisted = renderStoredValue(properties);
          const result = schema.safeParse(properties);
          if (!result.success) {
            return {
              success: false,
              error: formatZodError(result.error),
            };
          }
          return storableImportProperties(persisted, result.data);
        }
      }
    }

    // No unknown properties - standard validation
    const result = schema.safeParse(properties);
    if (!result.success) {
      return { success: false, error: formatZodError(result.error) };
    }

    return storableParsedProperties(result.data);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { success: false, error: `Validation error: ${message}` };
  }
}

/**
 * The error of an `onConflict: "update"` row whose schema would rewrite a
 * value the row already holds, or `undefined`. A document states the whole
 * row, in the stored form an export reads, so a property it states with the
 * value already stored is one it does not change. It is held to the rule a
 * store update holds the properties it does not state to
 * ({@link keptPropertyRefusal}).
 */
function rewrittenStoredProperties(
  row: Readonly<{ entityType: "node" | "edge"; kind: string; id: string }>,
  schema: z.ZodType,
  documentProperties: Readonly<Record<string, unknown>>,
  storedProps: EdgeRow["props"],
  image: Readonly<Record<string, unknown>>,
): string | undefined {
  const stored = rowPropsToObject(storedProps);
  return keptPropertyRefusal({
    schema,
    stored,
    image,
    kept: Object.keys(stored).filter(
      (property) =>
        hasOwnKey(documentProperties, property) &&
        canonicalEqual(
          storedRendering(documentProperties[property]),
          stored[property],
        ),
    ),
    context: row,
  })?.message;
}

function formatZodError(error: z.ZodError): string {
  return error.issues
    .map((issue) => {
      const path = issue.path.join(".");
      return path ? `${path}: ${issue.message}` : issue.message;
    })
    .join("; ");
}

// ============================================================
// Helpers
// ============================================================

function makeNodeKey(kind: string, id: string): string {
  return encodeTupleKey([kind, id]);
}
