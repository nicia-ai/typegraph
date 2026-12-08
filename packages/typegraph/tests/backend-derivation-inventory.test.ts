/**
 * THE INVENTORY RATCHET for derived-backend construction in `src/**`.
 *
 * The invariant it enforces: **every place the library builds a backend from
 * another backend is written down, with the reason it exists.** The lint block
 * in `eslint.config.mjs` bans the raw spellings (`{ ...backend }`,
 * `Object.assign`, a rest destructure) and the seam carries the
 * serialized-resource verdict, so a NEW derivation is correct by construction —
 * but it is also invisible. A wrapper nobody reviewed is how the class came
 * back the first time: the hooked query backend was built by spread, dropped
 * the mark, and the import guard then let a read-and-write-through-one-
 * connection stream proceed into a deadlock.
 *
 * So the seam call sites are enumerated here, in both directions: a call with
 * no entry fails, and an entry matching no call fails. Adding a derivation is
 * one line of inventory and one sentence of reason — the cost is deliberate,
 * because the sentence is the review.
 *
 * ## Honest statement of its limits
 *
 * - **It sees CALLS, not derivations.** A backend built some other way — a
 *   class wrapping another backend, a `Proxy` written by hand — is not a call
 *   to any of these five functions and does not appear. The lint block is what
 *   covers the spread/assign/destructure spellings; this covers the sanctioned
 *   one. Neither covers a bespoke wrapper, which is why the runtime provenance
 *   assertions in the cross-backend suite exist as the third net.
 * - **It is scoped to `src/**`.** Test doubles derive backends constantly and
 *   are ratcheted by count instead (`backend-derivation-population.test.ts`).
 * - **The key is `file` + source line, not a line number**, so unrelated edits
 *   above a call do not invalidate its entry. Two identical call lines in one
 *   file therefore share an entry; there are none today, and the failure mode
 *   is a missed stale-entry report rather than a missed new call.
 *
 * Parsed with the TypeScript parser rather than matched with a regex: a
 * multi-line generic call (`deriveBackend<\n  TransactionBackend,\n>(`) is a
 * real shape in this tree, and a scanner that cannot see one reports zero for
 * it and passes.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import ts from "typescript";
import { describe, expect, it } from "vitest";

import {
  assignSymbolOrdinals,
  diffSymbolInventory,
  enclosingSymbolPath,
  formatSymbolSiteKey,
  normalizeAstNodeText,
} from "./guards/ast-symbol-key";

const SOURCE_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../src",
);

/**
 * The construction seam's exported constructors — every function in
 * `src/backend/derive-backend.ts` that returns a backend built from another
 * backend, and therefore every function that carries the audit.
 */
const SEAM_CONSTRUCTORS = [
  "decorateBackend",
  "deriveBackend",
  "deriveTransactionSessionBackend",
  "deriveTransactionSessionBackendByMember",
  "projectBackend",
  "projectBackendWithout",
  "projectGraphBackend",
  "wrapWithManagedClose",
] as const;

const SEAM_QUERIES = [
  "backendDerivationChain",
  "backendDerivationRoot",
  "backendKeys",
  "isBackendDerivedFrom",
] as const;

const SEAM_REGISTRATIONS = ["registerInheritedBackendBrand"] as const;

type SeamConstructor = (typeof SEAM_CONSTRUCTORS)[number];

/** A declared derivation site: where it is, and why it exists. */
type InventoryEntry = Readonly<{
  /** Path relative to `packages/typegraph/src`. */
  file: string;
  /** Enclosing AST symbol path (outermost to innermost, `/`-joined). */
  symbol: string;
  /** Seam constructor name invoked at this site. */
  kind: SeamConstructor;
  /** 1-based ordinal within `(file, symbol, kind)` in source order. */
  ordinal: number;
  /** Complete normalized call source fingerprint (comments stripped, whitespace collapsed). */
  fingerprint: string;
  /** What this wrapper is for. Mandatory. */
  reason: string;
}>;

const INVENTORY: readonly InventoryEntry[] = [
  {
    file: "backend/drizzle/engine/root-call-admission.ts",
    symbol: "holdBindingMembers",
    kind: "deriveTransactionSessionBackend",
    ordinal: 1,
    fingerprint: "deriveTransactionSessionBackend(backend, overlay as Backend)",
    reason:
      "The transaction backend an adapter's adoptTransaction returns, with each member held as running at its bound handle from its call until it settles; deriving keeps its session, resource and native-transaction records.",
  },
  {
    file: "backend/transaction-gateway.ts",
    symbol: "deriveTransactionGateway",
    kind: "deriveTransactionSessionBackendByMember",
    ordinal: 1,
    fingerprint:
      "deriveTransactionSessionBackendByMember(base, (key, value) => gatewayMember(session, key, value, undefined))",
    reason:
      "The write gateway's session layer: every member, nested port function and atomic executor of a transaction session is classified (read, control, effect) at one wrapper; deriving per member keeps the session declaration, the atomic-session evidence and every resource proof without wrapping members no call reaches.",
  },
  {
    file: "backend/transaction-gateway.ts",
    symbol: "bindGatewayCharge",
    kind: "deriveTransactionSessionBackendByMember",
    ordinal: 1,
    fingerprint:
      "deriveTransactionSessionBackendByMember(session.base as T, (key, value) => gatewayMember(session, key, value, charge, beforeDispatch), gateway)",
    reason:
      "The write gateway's call layer, minted lazily per root call over the session layer: the same session, each settled effect-bearing dispatch charged to the root call's own counter rather than to the session its sibling calls share.",
  },
  {
    file: "store/operation-scope.ts",
    symbol: "overlayStatementOperation",
    kind: "deriveBackend",
    ordinal: 1,
    fingerprint:
      "deriveBackend(operation, overrideTableMembers(operation, table, restates))",
    reason:
      "A root call's operation with an override table in front of the root (the statement facade's withOverrides): deriving keeps the root's connection, resource and audit records, and attenuates capabilities for the overridden keys unless the table restates them.",
  },
  {
    file: "store/operation-scope.ts",
    symbol: "overlayOperation",
    kind: "deriveBackend",
    ordinal: 1,
    fingerprint:
      "deriveBackend(base, overrideTableMembers(base, table, restates, isCaptureOverrideTable(table) ? operationSession(operation) : undefined))",
    reason:
      "A transaction operation with an override table in front of its handle (the statement facade's withOverrides): a derivation of the call's own handle whose statements stay charged to the call.",
  },
  {
    file: "store/operation-scope.ts",
    symbol: "installSessionCaptureOverrides",
    kind: "deriveBackend",
    ordinal: 1,
    fingerprint:
      "deriveBackend(held, overrideTableMembers(held, table, true, isCaptureOverrideTable(table) ? session : undefined))",
    reason:
      "A session capture table installed on the session's surface (recorded capture, the mutation witness): the derivation remains on the session, which openBoundTransactionSession never reassigns, restating capabilities.",
  },
  {
    file: "store/execution-lifetime.ts",
    symbol: "scopeBackendExecution",
    kind: "deriveBackend",
    ordinal: 1,
    fingerprint: "deriveBackend(sourceBackend, guardedMembers as T)",
    reason:
      "The evolved callback guards every execution member while preserving its transaction/resource provenance, and its session's recorded binding takes the same lifetime.",
  },
  {
    file: "backend/drizzle/engine/create-sql-backend.ts",
    symbol: "buildCallerSerializedBackend",
    kind: "deriveBackend",
    ordinal: 1,
    fingerprint:
      "deriveBackend(backend, buildQueuedWriteUnits(backend, queue))",
    reason:
      "A caller-serialized root decorates its own write members and transaction openers with the per-backend serialized queue; deriving keeps every mark and proof the assembled root already carries.",
  },
  {
    file: "backend/drizzle/engine/create-sql-backend.ts",
    symbol: "createSqlBackend",
    kind: "deriveBackend",
    ordinal: 1,
    fingerprint:
      "deriveBackend(serializedBackend, buildRootCallAdmissionOverlay(serializedBackend, transactionRoot))",
    reason:
      "An engine built over a caller's transaction admits every member as a call of that transaction; deriving keeps every mark and proof the assembled root already carries, the native-transaction record among them.",
  },
  {
    file: "backend/derive-backend.ts",
    symbol: "decorateBackend",
    kind: "deriveBackend",
    ordinal: 1,
    fingerprint: "deriveBackend(base, overrides)",
    reason:
      "The public custom-backend decorator delegates to the same internal construction seam so provenance lineage and every carried backend proof have one owner.",
  },
  {
    file: "backend/derive-backend.ts",
    symbol: "projectBackendWithout",
    kind: "projectBackend",
    ordinal: 1,
    fingerprint: "projectBackend(base, retained)",
    reason:
      "The seam composing itself: narrowing by omission is a projection of every retained key, so it inherits the carry rather than repeating it.",
  },
  {
    file: "backend/derive-backend.ts",
    symbol: "projectGraphBackend",
    kind: "projectBackend",
    ordinal: 1,
    fingerprint:
      "projectBackend<GraphBackend, ProjectedGraphBackendKey>(base, GRAPH_BACKEND_PROJECTION_KEYS)",
    reason:
      "The seam composing itself: the portable port projection is the key allowlist applied through the one copying constructor.",
  },
  {
    file: "backend/derive-backend.ts",
    symbol: "wrapWithManagedClose",
    kind: "deriveBackend",
    ordinal: 1,
    fingerprint: "deriveBackend(backend, closeOverlay)",
    reason:
      "The seam composing itself: managed close is an overlay of one member, so the idempotent `close` decorates rather than copies.",
  },
  {
    file: "backend/kernel/surface.ts",

    symbol: "sessionSurface",
    kind: "deriveTransactionSessionBackend",
    ordinal: 1,
    fingerprint:
      "deriveTransactionSessionBackend<TransactionBackend>(backend, members)",
    reason:
      "the kernel's session surface, built once per session; §15 ruling 2 / N15",
  },
  {
    file: "backend/drizzle/postgres.ts",
    symbol:
      "buildPostgresEngineProfileInternal/lateMembers/runSchemaWriteTransaction/attempt",
    kind: "deriveBackend",
    ordinal: 1,
    fingerprint:
      "deriveBackend(txBackend, { executeSchemaDdl(ddl: string): Promise<void> { releaseNativeTransaction(tx); return txBackend.executeSchemaDdl(ddl); } })",
    reason:
      "The control-releasing view of a schema-write transaction, handed to a preflight and to a public schemaWriteTransaction callback: executeSchemaDdl is overridden to release control of the transaction first (that port forwards arbitrary SQL); every other member, and the transaction's connection, stays the same.",
  },
  {
    file: "backend/drizzle/postgres.ts",
    symbol: "buildPostgresEngineProfileInternal/lateMembers/trustedImport",
    kind: "deriveBackend",
    ordinal: 1,
    fingerprint:
      "deriveBackend(tx, { executeRaw<T>(sqlText: string, params: readonly unknown[]): Promise<readonly T[]> { return executeCompiled<T>({ params, sql: sqlText }); } })",
    reason:
      "Trusted import runs its bulk path against the caller's transaction with the temporary-write members overridden; the rest of the transaction backend must stay reachable.",
  },
  {
    file: "backend/drizzle/postgres-working-copy.ts",
    symbol: "fixedSchemaBackend",
    kind: "deriveBackend",
    ordinal: 1,
    fingerprint:
      'deriveBackend(backend, { commitSchemaVersion: () => Promise.reject(fixedSchemaError("commitSchemaVersion")), setActiveVersion: () => Promise.reject(fixedSchemaError("setActiveVersion")), ...(backend.commitSchemaVersionIfKindsEmpty === undefined ? {} : { commitSchemaVersionIfKindsEmpty: () => Promise.reject(fixedSchemaError("commitSchemaVersionIfKindsEmpty")) }), ...(backend.commitSchemaVersionWithPreflight === undefined ? {} : { commitSchemaVersionWithPreflight: () => Promise.reject(fixedSchemaError("commitSchemaVersionWithPreflight")) }), ...(backend.setActiveVersionWithPreflight === undefined ? {} : { setActiveVersionWithPreflight: () => Promise.reject(fixedSchemaError("setActiveVersionWithPreflight")) }), ...(backend.instantiateGraphTemplate === undefined ? {} : { instantiateGraphTemplate: () => Promise.reject(fixedSchemaError("instantiateGraphTemplate")) }), ...(backend.registerGraphTemplate === undefined ? {} : { registerGraphTemplate: () => Promise.reject(fixedSchemaError("registerGraphTemplate")) }), ...(backend.schemaWriteTransaction === undefined ? {} : { schemaWriteTransaction: () => Promise.reject(fixedSchemaError("schemaWriteTransaction")) }) })',
    reason:
      "A table-backed working copy guards its exact allocated backend before exposing it as a Store while retaining the backend's transaction and resource identity.",
  },
  {
    file: "backend/drizzle/postgres-working-copy.ts",
    symbol: "withoutBootstrapDdl",
    kind: "deriveBackend",
    ordinal: 1,
    fingerprint:
      "deriveBackend(backend, { bootstrapTables: () => Promise.resolve() })",
    reason:
      "The allocator installs owned tables before Store bootstrap; this derived backend suppresses only repeat bootstrap while retaining the allocated connection and its backend proofs.",
  },
  {
    file: "backend/drizzle/postgres-working-copy.ts",
    symbol: "createPostgresWorkingCopyManager/makeBackend",
    kind: "wrapWithManagedClose",
    ordinal: 1,
    fingerprint:
      "wrapWithManagedClose(withoutBootstrapDdl(connected), () => dropAllocation(ledger, allocationId))",
    reason:
      "A makeBackend allocation closes its derived connection and then discards the empty, schema-mutable table set it owns, including vector tables created after allocation.",
  },
  {
    file: "backend/drizzle/postgres-working-copy.ts",
    symbol: "createPostgresWorkingCopyManager/ephemeral/create",
    kind: "wrapWithManagedClose",
    ordinal: 1,
    fingerprint:
      "wrapWithManagedClose(created.backend, () => dropAllocation(created.ledger, allocationId))",
    reason:
      "An ephemeral working copy closes its derived connection and then discards only the tables owned by its allocation.",
  },
  {
    file: "backend/postgres/pglite.ts",
    symbol: "createLocalPgliteBackend",
    kind: "wrapWithManagedClose",
    ordinal: 1,
    fingerprint:
      "wrapWithManagedClose(backend, async () => { await client.close(); })",
    reason:
      "The batteries-included PGlite factory owns the instance it created, so closing the backend must also close it — once, however many times close is called.",
  },
  {
    file: "backend/sqlite/local.ts",
    symbol: "createLocalSqliteBackend",
    kind: "wrapWithManagedClose",
    ordinal: 1,
    fingerprint: "wrapWithManagedClose(backend, () => { sqlite.close(); })",
    reason:
      "The batteries-included better-sqlite3 factory owns the handle it opened, so closing the backend must also close it.",
  },
  {
    file: "graph-merge/working-copy.ts",
    symbol: "forkedWorkingCopyStrategy/create",
    kind: "wrapWithManagedClose",
    ordinal: 1,
    fingerprint:
      "wrapWithManagedClose(connectedBackend, async () => { await fork.dispose?.(); })",
    reason:
      "A forked working copy owns both the connection `connect()` opened and the host-level fork it opened it on, so closing the working copy's backend must release both — once, however many times close is called.",
  },
  {
    file: "store/history-store-backend.ts",
    symbol: "createHistoryStoreBackendProjection",
    kind: "projectBackend",
    ordinal: 1,
    fingerprint: "projectBackend(backend, HISTORY_STORE_BACKEND_KEYS)",
    reason:
      "A history store exposes a deliberately narrower port than a live one; the allowlist is what makes the narrowing a decision rather than an omission.",
  },
  {
    file: "store/operations/edge-batch-validation.ts",
    symbol: "createEdgeBatchValidationBackend",
    kind: "deriveBackend",
    ordinal: 1,
    fingerprint:
      "deriveBackend(backend, { lockNodes: lockNodesCached, countEdgesAtEndpoint: countEdgesAtEndpointCached, edgeExistsBetween: edgeExistsBetweenCached } satisfies Partial<WriteTarget>)",
    reason:
      "In-batch cardinality accounting reads through the caller's write target, so the reads it issues must see that target's uncommitted rows.",
  },
  {
    file: "store/operations/edge-batch-validation.ts",
    symbol: "createRetiringEdgeValidationBackend",
    kind: "deriveBackend",
    ordinal: 1,
    fingerprint:
      'deriveBackend(target, { countEdgesAtEndpoint: async (params: CountEdgesAtEndpointParams): Promise<number> => { const count = await dispatch(target, "countEdgesAtEndpoint", params); const leaving = retiring.filter((edge) => retireLeavesCount(params, edge)); return count - leaving.length; } } satisfies Partial<WriteTarget>)',
    reason:
      "A reparent prepares its replacement edge before retiring the incumbent, so its cardinality reads go through the frame's own target with the retiring row already subtracted from the counts it holds.",
  },
  {
    file: "store/operations/edge-batch-validation.ts",
    symbol: "createEdgeTransitionValidationBackend",
    kind: "deriveBackend",
    ordinal: 1,
    fingerprint:
      'deriveBackend(target, { countEdgesAtEndpoint: async (params: CountEdgesAtEndpointParams): Promise<number> => { const storedCount = await dispatch(target, "countEdgesAtEndpoint", params); const pendingDelta = [...transitions.values()].reduce((delta, { stored, after }) => delta - ((stored !== undefined && countEdgesAtEndpointIncludes(params, stored)) ? 1 : 0) + (countEdgesAtEndpointIncludes(params, after) ? 1 : 0), 0); return storedCount + pendingDelta; }, edgeExistsBetween: async (params): Promise<boolean> => { for (const { after } of transitions.values()) { if (after.graph_id === params.graphId && after.kind === params.edgeKind && after.from_kind === params.fromKind && after.from_id === params.fromId && after.to_kind === params.toKind && after.to_id === params.toId && after.deleted_at === undefined) { return true; } } return dispatch(target, "edgeExistsBetween", params); } } satisfies Partial<WriteTarget>)',
    reason:
      "A batch decides every update, resurrection and window reopen before its first write, so each later item's cardinality and existence reads go through the frame's own target with the earlier items' transitions already applied to the counts.",
  },
  {
    file: "store/operations/node-operations.ts",
    symbol: "createNodeBatchValidationSeams",
    kind: "deriveBackend",
    ordinal: 1,
    fingerprint: "deriveBackend(backend, reads)",
    reason:
      "Node constraint validation reads through the caller's write target, so the reads it issues must see that target's uncommitted rows. The same read spec is ALSO handed to the write executor, which decorates its own frame target with it; both applications are the one overlay this seam publishes.",
  },
  {
    file: "store/operations/write-executor.ts",
    symbol: "planFrame/mintOverlaidSession",
    kind: "deriveBackend",
    ordinal: 1,
    fingerprint: "deriveBackend(target, reads)",
    reason:
      "The write frame owns the ONE decoration row work may ask for: a second session over a read overlay of THIS frame's target, so a fused step's uniqueness pre-check sees the pending state its own slice created while the write still lands on the real backend.",
  },
  {
    file: "store/recorded-capture.ts",
    symbol: "createRecordedBackend",
    kind: "projectGraphBackend",
    ordinal: 1,
    fingerprint: "projectGraphBackend(backend)",
    reason:
      "The capture decorator overrides members on a projection rather than on the source, because a store backend may be frozen and a Proxy cannot answer for a frozen own property.",
  },
  {
    file: "store/recorded-capture.ts",
    symbol: "createRecordedBackend",
    kind: "deriveBackend",
    ordinal: 1,
    fingerprint:
      'deriveBackend(projectedBackend, { capabilities: projectedBackend.capabilities, ...overrideTableMembers(backend, rawWriteGuardOverrides("backend"), false), async insertNode(params) { return capture((target) => target.insertNode(params)); }, ...(backend.insertNodeIfAbsent === undefined ? {} : { async insertNodeIfAbsent(params: InsertNodeParams): Promise<NodeRow | undefined> { return capture((target) => requireDefined(target.insertNodeIfAbsent)(params)); } }), ...(backend.insertNodeIfAbsentWithSchemaFence === undefined ? {} : { async insertNodeIfAbsentWithSchemaFence(params: InsertNodeParams, schemaFence: SchemaWriteFenceParams): Promise<NodeRow | undefined> { return capture((target) => requireDefined(target.insertNodeIfAbsentWithSchemaFence)(params, schemaFence)); } }), ...(backend.insertNodeWithSchemaFence === undefined ? {} : { async insertNodeWithSchemaFence(params: InsertNodeParams, schemaFence: SchemaWriteFenceParams): Promise<NodeRow | undefined> { return capture((target) => requireDefined(target.insertNodeWithSchemaFence)(params, schemaFence)); } }), commands: { session: "root", execute: async (command: GraphCommand, context: GraphCommandExecutionContext): Promise<GraphCommandResult> => { assertGraphCommandExecutionContext(context); if (context.session !== "root") { throw new CompilerInvariantError("A recorded root command received a transaction execution context.", { contextSession: context.session }); } const result = await capture((target) => executeGraphCommand(target, command)); return result; } }, ...(backend.insertNodeNoReturn === undefined ? {} : { async insertNodeNoReturn(params: InsertNodeParams): Promise<void> { await capture((target) => runInsertNoReturn(nodeInsertDispatch(target), params)); } }), ...(backend.insertNodesBatch === undefined ? {} : { async insertNodesBatch(params: readonly InsertNodeParams[]): Promise<void> { await capture((target) => runInsertBatch(nodeInsertDispatch(target), params)); } }), ...(backend.insertNodesBatchReturning === undefined ? {} : { async insertNodesBatchReturning(params: readonly InsertNodeParams[]): Promise<readonly NodeRow[]> { return capture((target) => runInsertBatchReturning(nodeInsertDispatch(target), params)); } }), async updateNode(params) { return capture((target) => target.updateNode(params)); }, ...(backend.upsertHeterogeneousNodes === undefined ? {} : { async upsertHeterogeneousNodes(params: HeterogeneousNodeUpsertParams): Promise<readonly NodeRow[]> { return capture((target) => { const upsert = target.upsertHeterogeneousNodes; if (upsert === undefined) { throw new ConfigurationError("Recorded heterogeneous node upsert capability disappeared inside a transaction.", { operation: "upsertHeterogeneousNodes" }); } return upsert(params); }); } }), ...(backend.updateResolvedNodesBatch === undefined ? {} : { async updateResolvedNodesBatch(params) { return capture((target) => { const updateResolvedNodesBatch = target.updateResolvedNodesBatch; if (updateResolvedNodesBatch === undefined) { throw new ConfigurationError("Recorded resolved node update batch capability disappeared inside a transaction", { operation: "updateResolvedNodesBatch" }); } return updateResolvedNodesBatch(params); }); } }), ...(backend.updateNodeSet === undefined ? {} : { async updateNodeSet(params) { return capture((target) => { const updateNodeSet = target.updateNodeSet; if (updateNodeSet === undefined) { throw new ConfigurationError("Recorded updateNodeSet capability disappeared inside a transaction", { operation: "updateNodeSet" }); } return updateNodeSet(params); }); } }), ...(backend.compareAndSetNode === undefined ? {} : { async compareAndSetNode(params) { return capture((target) => { const compareAndSetNode = target.compareAndSetNode; if (compareAndSetNode === undefined) { throw new ConfigurationError("Recorded compareAndSetNode capability disappeared inside a transaction", { operation: "compareAndSetNode" }); } return compareAndSetNode(params); }); } }), async deleteNode(params) { await capture((target) => target.deleteNode(params)); }, async hardDeleteNode(params) { await capture((target) => target.hardDeleteNode(params)); }, ...(backend.hardDeleteNodesBatch === undefined ? {} : { async hardDeleteNodesBatch(params: HardDeleteNodesBatchParams): Promise<HardDeleteNodesBatchResult> { return capture((target) => requireDefined(target.hardDeleteNodesBatch)(params)); } }), async insertEdge(params) { return capture((target) => target.insertEdge(params)); }, ...(backend.insertEdgeNoReturn === undefined ? {} : { async insertEdgeNoReturn(params: InsertEdgeParams): Promise<void> { await capture((target) => runInsertNoReturn(edgeInsertDispatch(target), params)); } }), ...(backend.insertEdgesBatch === undefined ? {} : { async insertEdgesBatch(params: readonly InsertEdgeParams[]): Promise<void> { await capture((target) => runInsertBatch(edgeInsertDispatch(target), params)); } }), ...(backend.insertEdgesBatchReturning === undefined ? {} : { async insertEdgesBatchReturning(params: readonly InsertEdgeParams[]): Promise<readonly EdgeRow[]> { return capture((target) => runInsertBatchReturning(edgeInsertDispatch(target), params)); } }), ...(backend.insertEdgesDurableBatchReturning === undefined ? {} : { async insertEdgesDurableBatchReturning(params: readonly InsertEdgeParams[]): Promise<readonly EdgeRow[]> { return capture((target) => requireDefined(target.insertEdgesDurableBatchReturning)(params)); } }), async updateEdge(params) { return capture((target) => target.updateEdge(params)); }, async deleteEdge(params) { await capture((target) => target.deleteEdge(params)); }, async hardDeleteEdge(params) { return capture((target) => target.hardDeleteEdge(params)); }, ...(backend.deleteEdgesBatch === undefined ? {} : { async deleteEdgesBatch(params: DeleteEdgesBatchParams): Promise<void> { await capture((target) => requireDefined(target.deleteEdgesBatch)(params)); } }), ...(backend.hardDeleteEdgesBatch === undefined ? {} : { async hardDeleteEdgesBatch(params: DeleteEdgesBatchParams): Promise<readonly string[]> { return capture((target) => requireDefined(target.hardDeleteEdgesBatch)(params)); } }), transaction: withSessionOpener((fn, options) => runRecordedTransaction((session) => fn(sessionSurface(session)), options), (fn, options) => runRecordedTransaction((session) => fn(session), options)) })',
    reason:
      "The capture backend itself: write members forward through the recorded-write path, every other member through the projection.",
  },
  {
    file: "store/recorded-read-service.ts",
    symbol: "createRecordedReadBackend",
    kind: "projectGraphBackend",
    ordinal: 1,
    fingerprint: "projectGraphBackend(backend)",
    reason:
      "Same re-boxing as recorded capture: the recorded-read binding decorates a fresh projection so a frozen source stays decoratable.",
  },
  {
    file: "store/recorded-read-service.ts",
    symbol: "createRecordedReadBackend/runRecordedReadTransaction",
    kind: "deriveBackend",
    ordinal: 1,
    fingerprint:
      "deriveBackend(target, recordedReadExecutionMembers(target, surface, pinned ? undefined : assertOrigin))",
    reason:
      "Recorded algorithms inherit the actual transaction resource while checking allocation ownership around every session read.",
  },
  {
    file: "store/recorded-read-service.ts",
    symbol: "createRecordedReadBackend",
    kind: "deriveBackend",
    ordinal: 1,
    fingerprint:
      "deriveBackend(projectedBackend, { ...recordedReadExecutionMembers(backend, surface, assertOrigin), transaction: withSessionOpener((fn, options) => runRecordedReadTransaction((_session, guarded) => fn(guarded), options), (fn, options) => runRecordedReadTransaction((session) => fn(session), options)) })",
    reason:
      "Recorded reads rewrite the read members to target the recorded relation at a coordinate; the write members forward untouched.",
  },
  {
    file: "store/store.ts",
    symbol: "StoreImplementation/#createHookedQueryBackend",
    kind: "projectGraphBackend",
    ordinal: 1,
    fingerprint: "projectGraphBackend(backend as GraphBackend)",
    reason:
      "The hooked query backend decorates a projection because store backends are frozen — and this is the site whose spread construction dropped the mark in #435.",
  },
  {
    file: "store/store.ts",
    symbol: "StoreImplementation/#createHookedQueryBackend",
    kind: "deriveBackend",
    ordinal: 1,
    fingerprint:
      "deriveBackend(projected, { execute: <T>(query: CompiledRowsSql): Promise<readonly T[]> => { const compiled = compileSql === undefined ? renderSql(query, backend.dialect) : compileSql(query); return this.#withQueryHooks(compiled.sql, compiled.params, () => backend.execute<T>(query), attempt); }, ...(executeRaw === undefined ? {} : { executeRaw: <T>(sqlText: string, params: readonly unknown[]): Promise<readonly T[]> => this.#withQueryHooks(sqlText, params, () => executeRaw<T>(sqlText, params), attempt) }) })",
    reason:
      "The hooked query backend: `execute`/`executeRaw` are wrapped in the query hooks, and the object must still answer the serialized-connection question its source answers.",
  },
  {
    file: "store/store.ts",
    symbol: "AdapterStoreImplementation/constructor",
    kind: "projectGraphBackend",
    ordinal: 1,
    fingerprint: "projectGraphBackend(storeRuntime(this).backend)",
    reason:
      "`store.backend` is the portable port a caller may hold, frozen so a consumer cannot decorate the store's own backend in place.",
  },
];

/** A seam call found in the tree. */
type FoundSite = Readonly<{
  file: string;
  symbol: string;
  kind: SeamConstructor;
  ordinal: number;
  fingerprint: string;
  lineNumber: number;
  line: string;
  constructor: SeamConstructor;
}>;

function isSeamConstructor(name: string): name is SeamConstructor {
  return (SEAM_CONSTRUCTORS as readonly string[]).includes(name);
}

/**
 * The called function's name, when the callee is a plain identifier —
 * `deriveBackend(...)` or `deriveBackend<T>(...)`. A method call
 * (`something.deriveBackend()`) is deliberately not a seam call.
 */
function calleeName(call: ts.CallExpression): string | undefined {
  return ts.isIdentifier(call.expression) ? call.expression.text : undefined;
}

/**
 * Every seam call in `source`, as `{file, lineNumber, line, constructor}`.
 *
 * Exported shape note: the source text is a parameter rather than a path so the
 * scanner can be exercised against a fixture, which is the only way to know it
 * still matches anything at all.
 */
function scanForSeamCalls(file: string, source: string): readonly FoundSite[] {
  const parsed = ts.createSourceFile(
    file,
    source,
    ts.ScriptTarget.Latest,
    /* setParentNodes */ true,
    ts.ScriptKind.TS,
  );
  const lines = source.split("\n");
  const rawSites: Omit<FoundSite, "ordinal">[] = [];

  function visit(node: ts.Node): void {
    if (ts.isCallExpression(node)) {
      const name = calleeName(node);
      if (name !== undefined && isSeamConstructor(name)) {
        const { line } = parsed.getLineAndCharacterOfPosition(
          node.expression.getStart(parsed),
        );
        rawSites.push({
          file,
          symbol: enclosingSymbolPath(node, parsed),
          kind: name,
          fingerprint: normalizeAstNodeText(node, parsed),
          lineNumber: line + 1,
          line: (lines[line] ?? "").trim(),
          constructor: name,
        });
      }
    }
    ts.forEachChild(node, (child) => {
      visit(child);
    });
  }

  visit(parsed);
  return assignSymbolOrdinals(rawSites);
}

function collectTypeScriptFiles(directory: string): readonly string[] {
  const found: string[] = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      found.push(...collectTypeScriptFiles(full));
    } else if (entry.name.endsWith(".ts")) {
      found.push(full);
    }
  }
  return found;
}

function scanSourceTree(): readonly FoundSite[] {
  return collectTypeScriptFiles(SOURCE_ROOT).flatMap((file) =>
    scanForSeamCalls(
      path.relative(SOURCE_ROOT, file).replaceAll(path.sep, "/"),
      fs.readFileSync(file, "utf8"),
    ),
  );
}

describe("derived-backend inventory ratchet", () => {
  const sites = scanSourceTree();
  const diff = diffSymbolInventory(sites, INVENTORY);

  it("has no derived-backend construction in src outside the inventory", () => {
    const reported = diff.undeclared.map(
      (site) =>
        `${formatSymbolSiteKey(site)} (${site.file}:${site.lineNumber})  ${site.line}`,
    );
    if (reported.length > 0) {
      throw new Error(
        `A backend is derived from another backend at a site the inventory does not declare:\n\n${reported.join("\n")}\n\n` +
          `Every wrapper over a backend inherits that backend's connection: the guards that refuse an export/import pair on one serialized connection read the verdict the seam carries. Add an entry to INVENTORY in this file with a one-line reason saying what the wrapper is for — the reason is the review.`,
      );
    }
    expect(reported).toEqual([]);
  });

  it("has no stale inventory entry", () => {
    // An inventory that outlives the code it describes is worse than none: the
    // next reader trusts a list that no longer matches the tree.
    const reported = diff.stale.map((entry) => formatSymbolSiteKey(entry));
    if (reported.length > 0) {
      throw new Error(
        `These inventory entries match no call in src — the code moved or the derivation was removed. Delete them:\n\n${reported.join("\n")}`,
      );
    }
    expect(reported).toEqual([]);
  });

  it("finds a seam call the source tree does not currently contain", () => {
    // The scanner is load-bearing: one that matched nothing would pass both
    // assertions above with an inventory of 18 stale entries and no tree
    // coverage at all. So it is run against shapes chosen to break a
    // line-oriented matcher — a multi-line generic call and a call whose
    // callee name merely PREFIXES a seam name.
    const fixture = [
      "const decorated = deriveBackend(base, { execute });",
      "const narrowed = projectBackendWithout(base, ['executeRaw']);",
      "const wide = projectBackend<",
      "  GraphBackend,",
      "  ProjectedGraphBackendKey",
      ">(base, KEYS);",
      "const untouched = deriveBackendFromNothing(base);",
      "const method = registry.deriveBackend(base, {});",
    ].join("\n");

    const found = scanForSeamCalls("fixture.ts", fixture);

    expect(
      found.map((site) => `${String(site.lineNumber)}:${site.constructor}`),
    ).toEqual([
      "1:deriveBackend",
      "2:projectBackendWithout",
      "3:projectBackend",
    ]);
    // The reported line is the call's OWN line, which is what the inventory
    // keys on.
    expect(found[2]?.line).toBe("const wide = projectBackend<");
  });

  it("declares every seam constructor the seam exports", () => {
    // A constructor added to `derive-backend.ts` and not to SEAM_CONSTRUCTORS
    // is a whole class of derivation this ratchet stops seeing, silently.
    const seamSource = fs.readFileSync(
      path.join(SOURCE_ROOT, "backend/derive-backend.ts"),
      "utf8",
    );
    const parsed = ts.createSourceFile(
      "derive-backend.ts",
      seamSource,
      ts.ScriptTarget.Latest,
      false,
      ts.ScriptKind.TS,
    );
    const exportedFunctions = parsed.statements
      .filter(
        (statement): statement is ts.FunctionDeclaration =>
          ts.isFunctionDeclaration(statement) &&
          statement.body !== undefined &&
          (statement.modifiers ?? []).some(
            (modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword,
          ),
      )
      .flatMap((statement) =>
        statement.name === undefined ? [] : [statement.name.text],
      );

    expect(exportedFunctions.toSorted()).toEqual(
      [...SEAM_CONSTRUCTORS, ...SEAM_QUERIES, ...SEAM_REGISTRATIONS].toSorted(),
    );
  });

  it("requires a reason on every inventory entry", () => {
    const missing = INVENTORY.filter(
      (entry) => entry.reason.trim().length < 20,
    );
    expect(missing.map((entry) => entry.file)).toEqual([]);
  });

  it("fingerprints full argument values and callback bodies while surviving moves and reformats", () => {
    const baseline = [
      "function withoutBootstrapDdl(backend: GraphBackend) {",
      "  return deriveBackend(backend, { bootstrapTables: () => Promise.resolve() });",
      "}",
    ].join("\n");
    const declared = scanForSeamCalls(
      "backend/drizzle/postgres-working-copy.ts",
      baseline,
    ).map((site) => ({ ...site, reason: "fixture" }));

    // Moving down and reformatting across lines with comments preserves the pin.
    const movedAndReformatted = [
      "function withoutBootstrapDdl(backend: GraphBackend) {",
      "  // unrelated comment",
      "  const kept = backend;",
      "  void kept;",
      "  return deriveBackend(",
      "    backend,",
      "    {",
      "      /* keep comments out of the fingerprint */",
      "      bootstrapTables: () =>",
      "        Promise.resolve(),",
      "    },",
      "  );",
      "}",
    ].join("\n");
    const reformattedDiff = diffSymbolInventory(
      scanForSeamCalls(
        "backend/drizzle/postgres-working-copy.ts",
        movedAndReformatted,
      ),
      declared,
    );
    expect(reformattedDiff.undeclared).toEqual([]);
    expect(reformattedDiff.stale).toEqual([]);

    // Changing a callback body inside an object-literal property value trips the pin.
    const mutated = [
      "function withoutBootstrapDdl(backend: GraphBackend) {",
      "  return deriveBackend(backend, { bootstrapTables: () => Promise.reject() });",
      "}",
    ].join("\n");
    const mutatedDiff = diffSymbolInventory(
      scanForSeamCalls("backend/drizzle/postgres-working-copy.ts", mutated),
      declared,
    );
    expect(mutatedDiff.undeclared).toHaveLength(1);
    expect(mutatedDiff.stale).toHaveLength(1);
  });
});
