/**
 * The one place that decides, per graph-entity write member, whether a
 * captured backend call actually changed a row — rather than merely having
 * been called. TypeGraph-owned recorded-time capture and the engine-native
 * mutation witness both need this exact decision (insertNodeIfAbsent's
 * `undefined` result is not a write, a `compareAndSetNode`/`updateNodeSet`
 * whose `rows` come back empty coalesced to nothing, and so on), so both
 * read it through this shared override table instead of re-deriving it — a second,
 * independent spelling of "did this member write" is exactly the kind of
 * drift `AGENTS.md`'s "one predicate, one owner" rule exists to prevent.
 *
 * `recordedWriteOverrides` covers every member in
 * `RECORDED_REQUIRED_WRITE_METHODS` ∪ `RECORDED_OPTIONAL_WRITE_METHODS`
 * (`./write-surface.ts`) except `commands`, which
 * {@link recordedCommandOverride} covers separately because it is a
 * nested port rather than a plain method. `_writeTouchOverlayMatchesChecklist`
 * below pins the returned member set to that same checklist at compile
 * time, so a write surface changed in one place cannot silently narrow the
 * set both consumers wrap.
 *
 * Locking, session-liveness assertion, and image collection are consumer
 * concerns, not this module's: `hooks` lets a caller run something before
 * each write (recorded-time capture supplies `assertOpen` + the per-graph
 * advisory lock; the engine-native mutation witness supplies nothing, since
 * it neither writes a recorded relation nor needs the lock capture takes to
 * protect one), and `sink` is where the write's outcome is reported
 * (capture's sink builds history after-images; the witness's sink is a
 * single boolean flip).
 */
import { assertCommandResultMatchesCommand } from "../../backend/command-contract";
import type { CaptureOverrideTable } from "../../backend/kernel/api";
import { markAdmittedOverride } from "../../backend/no-change-receipt";
import {
  type DeleteEdgesBatchParams,
  type EdgeRow,
  type GraphCommand,
  type GraphCommandExecutionContext,
  type GraphCommandResult,
  type HardDeleteNodeParams,
  type HardDeleteNodesBatchParams,
  type HardDeleteNodesBatchResult,
  type HeterogeneousNodeUpsertParams,
  type InsertEdgeParams,
  type InsertNodeParams,
  type NodeRow,
  type SchemaWriteFenceParams,
  type UpdateEdgeParams,
  type UpdateNodeParams,
} from "../../backend/types";
import { type IdentityAssertionStorageRow } from "../../identity/storage-types";
import { requireDefined } from "../../utils/presence";
import { type Assert, type Equal } from "../../utils/type-assert";
import {
  installSessionCaptureOverrides,
  type TransactionSession,
} from "../operation-scope";
import {
  registerSavepointState,
  releaseSavepointState,
} from "../savepoint-state";
import type {
  RECORDED_OPTIONAL_WRITE_METHODS,
  RECORDED_REQUIRED_WRITE_METHODS,
} from "./write-surface";

/**
 * Where a write member's outcome is reported. See the module doc comment.
 * `touchIdentity` is not called by anything in this module — identity
 * assertions run through `withRecordedIdentityMutationTarget`
 * (`../recorded-capture.ts`), a wholly separate seam from
 * `recordedWriteOverrides`'s overlay — but both consumers of this sink
 * (capture and the engine-native mutation witness) report identity touches
 * through the same object, so a caller reading "did this transaction write"
 * off one sink sees node, edge, AND identity writes rather than only two of
 * the three.
 */
export type WriteTouchSink = Readonly<{
  touchNode: (
    graphId: string,
    kind: string,
    id: string,
    afterImage?: NodeRow,
  ) => void;
  touchEdge: (graphId: string, id: string, afterImage?: EdgeRow) => void;
  touchIdentity: (
    graphId: string,
    id: string,
    afterImage?: IdentityAssertionStorageRow,
  ) => void;
}>;

/**
 * What a consumer needs to run before a write reaches the wrapped backend
 * (recorded-time capture's session-open assertion and per-graph advisory
 * lock), and how to resolve `hardDeleteNode`'s connected-edge cascade (capture
 * queries it to touch the edges a hard delete implicitly removes; the
 * mutation witness has no need of the ids themselves, only that a mutation
 * happened, so it omits this hook). Every field is optional and a no-op when
 * omitted.
 */
export type WriteMemberHooks = Readonly<{
  beforeOne?: (graphId: string) => Promise<void>;
  beforeMany?: (
    params: readonly Readonly<{ graphId: string }>[],
  ) => Promise<void>;
  connectedEdgeIdsForHardDelete?: (
    params: HardDeleteNodeParams,
  ) => Promise<readonly string[]>;
}>;

declare const NODE_IDENTITY_KEY_BRAND: unique symbol;
declare const EDGE_IDENTITY_KEY_BRAND: unique symbol;

type NodeIdentityKey = string &
  Readonly<{ [NODE_IDENTITY_KEY_BRAND]: "node-identity-key" }>;
type EdgeIdentityKey = string &
  Readonly<{ [EDGE_IDENTITY_KEY_BRAND]: "edge-identity-key" }>;

type NodeIdentityParams = Pick<InsertNodeParams, "graphId" | "kind" | "id">;
type NodeIdentityRow = Pick<NodeRow, "graph_id" | "kind" | "id">;
type EdgeIdentityParams = Pick<InsertEdgeParams, "graphId" | "id">;
type EdgeIdentityRow = Pick<EdgeRow, "graph_id" | "id">;

function nodeIdentityKey(
  graphId: string,
  kind: string,
  id: string,
): NodeIdentityKey {
  return `${graphId}\u0000${kind}\u0000${id}` as NodeIdentityKey;
}

function nodeParamsIdentityKey(params: NodeIdentityParams): NodeIdentityKey {
  return nodeIdentityKey(params.graphId, params.kind, params.id);
}

function nodeRowIdentityKey(row: NodeIdentityRow): NodeIdentityKey {
  return nodeIdentityKey(row.graph_id, row.kind, row.id);
}

function edgeIdentityKey(graphId: string, id: string): EdgeIdentityKey {
  return `${graphId}\u0000${id}` as EdgeIdentityKey;
}

function edgeParamsIdentityKey(params: EdgeIdentityParams): EdgeIdentityKey {
  return edgeIdentityKey(params.graphId, params.id);
}

function edgeRowIdentityKey(row: EdgeIdentityRow): EdgeIdentityKey {
  return edgeIdentityKey(row.graph_id, row.id);
}

/** The capture table's graph-entity write overrides. */
type RecordedWriteOverrides = Required<
  Pick<
    CaptureOverrideTable,
    | "insertNode"
    | "updateNode"
    | "deleteNode"
    | "hardDeleteNode"
    | "insertEdge"
    | "updateEdge"
    | "deleteEdge"
    | "hardDeleteEdge"
  >
> &
  Pick<
    CaptureOverrideTable,
    | "insertNodeIfAbsent"
    | "insertNodeIfAbsentWithSchemaFence"
    | "insertNodeWithSchemaFence"
    | "insertNodeNoReturn"
    | "insertNodesBatch"
    | "insertNodesBatchReturning"
    | "updateResolvedNodesBatch"
    | "updateNodeSet"
    | "upsertHeterogeneousNodes"
    | "compareAndSetNode"
    | "insertEdgeNoReturn"
    | "insertEdgesBatch"
    | "insertEdgesBatchReturning"
    | "insertEdgesDurableBatchReturning"
    | "deleteEdgesBatch"
    | "hardDeleteEdgesBatch"
    | "hardDeleteNodesBatch"
  >;

export type RecordedCaptureOverrides = RecordedWriteOverrides &
  Required<Pick<CaptureOverrideTable, "commands.execute">>;

// Pins `RecordedWriteOverrides` to the write-surface checklist minus
// `commands` (covered by `recordedCommandOverride`): if either side gains
// or loses a member without the other, this fails to compile rather than
// silently leaving one consumer of this table short a member.
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- compile-time assertion
type _writeTouchOverlayMatchesChecklist = Assert<
  Equal<
    keyof RecordedWriteOverrides,
    Exclude<
      | (typeof RECORDED_REQUIRED_WRITE_METHODS)[number]
      | (typeof RECORDED_OPTIONAL_WRITE_METHODS)[number],
      "commands"
    >
  >
>;

/**
 * `wrapper`, admitted to carry the receipts `delegate` mints. Only for a
 * wrapper that makes the one `delegate` call with the arguments it was given
 * and, when that call changed nothing, touches nothing either: its lock hook
 * changes no table, and its sink records only a call that wrote a row. A
 * caught refusal through a recorded member then keeps the transaction exactly
 * as the bundled member's own refusal would.
 */
function admittedOverride<Override extends object>(
  override: Override,
): Override {
  markAdmittedOverride(override);
  return override;
}

type WriteTouchBinding = Readonly<{
  sink: WriteTouchSink;
  hooks: WriteMemberHooks;
}>;

type WriteTouchResolver = (next: object) => WriteTouchBinding;

function resolveWriteTouchBinding(
  sink: WriteTouchSink | WriteTouchResolver,
  hooks: WriteMemberHooks,
): WriteTouchResolver {
  if (typeof sink === "function") return sink;
  const fixed: WriteTouchBinding = { sink, hooks };
  return () => fixed;
}

/**
 * Builds the graph-entity write member override table both recorded-time capture and
 * the engine-native mutation witness install on a transaction backend. See
 * the module doc comment for the division of responsibility between this
 * function, `sink`, and `hooks`.
 */
function recordedWriteOverrides(
  sink: WriteTouchSink | WriteTouchResolver,
  hooks: WriteMemberHooks = {},
): RecordedWriteOverrides {
  const binding = resolveWriteTouchBinding(sink, hooks);
  return {
    insertNode: admittedOverride<
      NonNullable<CaptureOverrideTable["insertNode"]>
    >(async function insertNodeMember(next, params: InsertNodeParams) {
      const resolved = binding(next);
      await resolved.hooks.beforeOne?.(params.graphId);
      const row = await next(params);
      resolved.sink.touchNode(params.graphId, params.kind, params.id, row);
      return row;
    }),

    insertNodeIfAbsent: admittedOverride<
      NonNullable<CaptureOverrideTable["insertNodeIfAbsent"]>
    >(async function insertNodeIfAbsentMember(
      next,
      params: InsertNodeParams,
    ): Promise<NodeRow | undefined> {
      const resolved = binding(next);
      await resolved.hooks.beforeOne?.(params.graphId);
      const row = await next(params);
      if (row !== undefined) {
        resolved.sink.touchNode(params.graphId, params.kind, params.id, row);
      }
      return row;
    }),

    insertNodeIfAbsentWithSchemaFence: admittedOverride<
      NonNullable<CaptureOverrideTable["insertNodeIfAbsentWithSchemaFence"]>
    >(async function insertNodeIfAbsentWithSchemaFenceMember(
      next,
      params: InsertNodeParams,
      schemaFence: SchemaWriteFenceParams,
    ): Promise<NodeRow | undefined> {
      const resolved = binding(next);
      await resolved.hooks.beforeOne?.(params.graphId);
      const row = await next(params, schemaFence);
      if (row !== undefined) {
        resolved.sink.touchNode(params.graphId, params.kind, params.id, row);
      }
      return row;
    }),

    insertNodeWithSchemaFence: admittedOverride<
      NonNullable<CaptureOverrideTable["insertNodeWithSchemaFence"]>
    >(async function insertNodeWithSchemaFenceMember(
      next,
      params: InsertNodeParams,
      schemaFence: SchemaWriteFenceParams,
    ): Promise<NodeRow | undefined> {
      const resolved = binding(next);
      await resolved.hooks.beforeOne?.(params.graphId);
      const row = await next(params, schemaFence);
      if (row !== undefined) {
        resolved.sink.touchNode(params.graphId, params.kind, params.id, row);
      }
      return row;
    }),

    insertNodeNoReturn: admittedOverride<
      NonNullable<CaptureOverrideTable["insertNodeNoReturn"]>
    >(async function insertNodeNoReturnMember(
      next,
      params: InsertNodeParams,
    ): Promise<void> {
      const resolved = binding(next);
      await resolved.hooks.beforeOne?.(params.graphId);
      await next(params);
      resolved.sink.touchNode(params.graphId, params.kind, params.id);
    }),

    insertNodesBatch: admittedOverride<
      NonNullable<CaptureOverrideTable["insertNodesBatch"]>
    >(async function insertNodesBatchMember(
      next,
      params: readonly InsertNodeParams[],
    ): Promise<void> {
      const resolved = binding(next);
      await resolved.hooks.beforeMany?.(params);
      if (params.length === 0) return;
      await next(params);
      for (const node of params) {
        resolved.sink.touchNode(node.graphId, node.kind, node.id);
      }
    }),

    insertNodesBatchReturning: admittedOverride<
      NonNullable<CaptureOverrideTable["insertNodesBatchReturning"]>
    >(async function insertNodesBatchReturningMember(
      next,
      params: readonly InsertNodeParams[],
    ): Promise<readonly NodeRow[]> {
      const resolved = binding(next);
      await resolved.hooks.beforeMany?.(params);
      if (params.length === 0) return [];
      const rows = await next(params);
      const rowsByIdentity = new Map(
        rows.map((row) => [nodeRowIdentityKey(row), row] as const),
      );
      for (const node of params) {
        resolved.sink.touchNode(
          node.graphId,
          node.kind,
          node.id,
          rowsByIdentity.get(nodeParamsIdentityKey(node)),
        );
      }
      return rows;
    }),

    updateNode: admittedOverride<
      NonNullable<CaptureOverrideTable["updateNode"]>
    >(async function updateNodeMember(
      next,
      params: UpdateNodeParams,
    ): Promise<NodeRow> {
      const resolved = binding(next);
      await resolved.hooks.beforeOne?.(params.graphId);
      const row = await next(params);
      resolved.sink.touchNode(params.graphId, params.kind, params.id, row);
      return row;
    }),

    async upsertHeterogeneousNodes(
      next,
      params: HeterogeneousNodeUpsertParams,
    ): Promise<readonly NodeRow[]> {
      const resolved = binding(next);
      await resolved.hooks.beforeOne?.(params.schemaFence.graphId);
      const rows = await next(params);
      for (const row of rows) {
        resolved.sink.touchNode(row.graph_id, row.kind, row.id, row);
      }
      return rows;
    },

    async updateResolvedNodesBatch(next, params) {
      if (params.entries.length === 0) return [];
      const resolved = binding(next);
      const first = requireDefined(params.entries[0]);
      await resolved.hooks.beforeOne?.(first.graphId);
      const rows = await next(params);
      for (const row of rows) {
        resolved.sink.touchNode(row.graph_id, row.kind, row.id, row);
      }
      return rows;
    },

    async updateNodeSet(next, params) {
      const resolved = binding(next);
      await resolved.hooks.beforeOne?.(params.graphId);
      const result = await next(params);
      for (const row of result.rows) {
        resolved.sink.touchNode(row.graph_id, row.kind, row.id, row);
      }
      return result;
    },

    async compareAndSetNode(next, params) {
      const resolved = binding(next);
      await resolved.hooks.beforeOne?.(params.graphId);
      const result = await next(params);
      for (const row of result.rows) {
        resolved.sink.touchNode(row.graph_id, row.kind, row.id, row);
      }
      return result;
    },

    async deleteNode(next, params) {
      const resolved = binding(next);
      await resolved.hooks.beforeOne?.(params.graphId);
      await next(params);
      resolved.sink.touchNode(params.graphId, params.kind, params.id);
    },

    async hardDeleteNode(next, params) {
      const resolved = binding(next);
      await resolved.hooks.beforeOne?.(params.graphId);
      const connectedEdgeIds =
        (await resolved.hooks.connectedEdgeIdsForHardDelete?.(params)) ?? [];
      await next(params);
      resolved.sink.touchNode(params.graphId, params.kind, params.id);
      for (const edgeId of connectedEdgeIds) {
        resolved.sink.touchEdge(params.graphId, edgeId);
      }
    },

    // The batch reports what it removed, so — unlike `hardDeleteNode` — no
    // connected-edge read precedes it: the removed incident edges are touched
    // from its own result.
    async hardDeleteNodesBatch(
      next,
      params: HardDeleteNodesBatchParams,
    ): Promise<HardDeleteNodesBatchResult> {
      const resolved = binding(next);
      await resolved.hooks.beforeOne?.(params.graphId);
      const removed = await next(params);
      for (const id of removed.removedNodeIds) {
        resolved.sink.touchNode(params.graphId, params.kind, id);
      }
      for (const id of removed.removedEdgeIds) {
        resolved.sink.touchEdge(params.graphId, id);
      }
      return removed;
    },

    insertEdge: admittedOverride<
      NonNullable<CaptureOverrideTable["insertEdge"]>
    >(async function insertEdgeMember(next, params: InsertEdgeParams) {
      const resolved = binding(next);
      await resolved.hooks.beforeOne?.(params.graphId);
      const row = await next(params);
      resolved.sink.touchEdge(params.graphId, params.id, row);
      return row;
    }),

    insertEdgeNoReturn: admittedOverride<
      NonNullable<CaptureOverrideTable["insertEdgeNoReturn"]>
    >(async function insertEdgeNoReturnMember(
      next,
      params: InsertEdgeParams,
    ): Promise<void> {
      const resolved = binding(next);
      await resolved.hooks.beforeOne?.(params.graphId);
      await next(params);
      resolved.sink.touchEdge(params.graphId, params.id);
    }),

    insertEdgesBatch: admittedOverride<
      NonNullable<CaptureOverrideTable["insertEdgesBatch"]>
    >(async function insertEdgesBatchMember(
      next,
      params: readonly InsertEdgeParams[],
    ): Promise<void> {
      const resolved = binding(next);
      await resolved.hooks.beforeMany?.(params);
      if (params.length === 0) return;
      await next(params);
      for (const edge of params) {
        resolved.sink.touchEdge(edge.graphId, edge.id);
      }
    }),

    insertEdgesBatchReturning: admittedOverride<
      NonNullable<CaptureOverrideTable["insertEdgesBatchReturning"]>
    >(async function insertEdgesBatchReturningMember(
      next,
      params: readonly InsertEdgeParams[],
    ): Promise<readonly EdgeRow[]> {
      const resolved = binding(next);
      await resolved.hooks.beforeMany?.(params);
      if (params.length === 0) return [];
      const rows = await next(params);
      const rowsByIdentity = new Map(
        rows.map((row) => [edgeRowIdentityKey(row), row] as const),
      );
      for (const edge of params) {
        resolved.sink.touchEdge(
          edge.graphId,
          edge.id,
          rowsByIdentity.get(edgeParamsIdentityKey(edge)),
        );
      }
      return rows;
    }),

    async insertEdgesDurableBatchReturning(
      next,
      params: readonly InsertEdgeParams[],
    ): Promise<readonly EdgeRow[]> {
      const resolved = binding(next);
      await resolved.hooks.beforeMany?.(params);
      const rows = await next(params);
      for (const row of rows) {
        resolved.sink.touchEdge(row.graph_id, row.id, row);
      }
      return rows;
    },

    updateEdge: admittedOverride<
      NonNullable<CaptureOverrideTable["updateEdge"]>
    >(async function updateEdgeMember(
      next,
      params: UpdateEdgeParams,
    ): Promise<EdgeRow> {
      const resolved = binding(next);
      await resolved.hooks.beforeOne?.(params.graphId);
      const row = await next(params);
      resolved.sink.touchEdge(params.graphId, params.id, row);
      return row;
    }),

    async deleteEdge(next, params) {
      const resolved = binding(next);
      await resolved.hooks.beforeOne?.(params.graphId);
      await next(params);
      resolved.sink.touchEdge(params.graphId, params.id);
    },

    async hardDeleteEdge(next, params) {
      const resolved = binding(next);
      await resolved.hooks.beforeOne?.(params.graphId);
      const removed = await next(params);
      resolved.sink.touchEdge(params.graphId, params.id);
      return removed;
    },

    async deleteEdgesBatch(
      next,
      params: DeleteEdgesBatchParams,
    ): Promise<void> {
      const resolved = binding(next);
      await resolved.hooks.beforeOne?.(params.graphId);
      await next(params);
      for (const id of params.ids) {
        resolved.sink.touchEdge(params.graphId, id);
      }
    },

    async hardDeleteEdgesBatch(
      next,
      params: DeleteEdgesBatchParams,
    ): Promise<readonly string[]> {
      const resolved = binding(next);
      await resolved.hooks.beforeOne?.(params.graphId);
      const removedIds = await next(params);
      for (const id of params.ids) {
        resolved.sink.touchEdge(params.graphId, id);
      }
      return removedIds;
    },
  };
}

/**
 * Builds the `commands` port override both consumers install alongside
 * {@link recordedWriteOverrides} — a nested port rather than a plain
 * method, so it cannot join that function's returned object literal.
 */
function recordedCommandOverride(
  sink: WriteTouchSink | WriteTouchResolver,
  hooks: WriteMemberHooks = {},
): NonNullable<CaptureOverrideTable["commands.execute"]> {
  const binding = resolveWriteTouchBinding(sink, hooks);
  return admittedOverride<
    NonNullable<CaptureOverrideTable["commands.execute"]>
  >(async function executeRecordedCommand(
    next,
    command: GraphCommand,
    context: GraphCommandExecutionContext,
  ): Promise<GraphCommandResult> {
    const resolved = binding(next);
    await resolved.hooks.beforeOne?.(command.plan.params.graphId);
    const result = await next(command, context);
    assertCommandResultMatchesCommand(command, result);
    if (result.outcome === "created") {
      if (result.entity === "node") {
        resolved.sink.touchNode(
          command.plan.params.graphId,
          command.plan.params.kind,
          command.plan.params.id,
          result.row,
        );
      } else {
        resolved.sink.touchEdge(
          command.plan.params.graphId,
          command.plan.params.id,
          result.row,
        );
      }
    }
    return result;
  });
}

export function recordedCaptureOverrides(
  sink: WriteTouchSink | WriteTouchResolver,
  hooks: WriteMemberHooks = {},
): RecordedCaptureOverrides {
  return {
    ...recordedWriteOverrides(sink, hooks),
    "commands.execute": recordedCommandOverride(sink, hooks),
  };
}

/**
 * An engine-native transaction's counterpart to a TypeGraph-owned capture
 * session: `install` installs the same write-member override table
 * {@link recordedWriteOverrides} builds for capture, but its sink flips
 * one boolean instead of collecting after-images, and it takes no
 * `WriteMemberHooks` — engine-native writes no recorded relation, so there
 * is neither a session to keep open nor an advisory lock to take. `mutated`
 * answers `true` once any wrapped member has genuinely changed a row; it is
 * the source of truth an engine-native store reads before minting
 * `TransactionReceipt.recorded`, rather than a collection-level write-INTENT
 * count reaching the collection surface — a delete of a missing row, an
 * `insertNodeIfAbsent` that found the row, or a coalesced unchanged upsert
 * all reach the collection surface without a single row having changed.
 *
 * `install`'s table alone only observes the graph-entity write surface
 * {@link recordedWriteOverrides} covers — a real identity assertion needs
 * the returned `sink` separately registered against the SAME session
 * through `registerRecordedIdentityMutationWitness`
 * (`../recorded-capture.ts`), the identical binding seam TypeGraph-owned
 * capture registers its own session-backed sink through for
 * `withRecordedIdentityMutationTarget`. A transaction whose only effect is a
 * raw `tx.sql` statement still leaves `mutated` `false` even though the
 * engine's own revision advanced underneath it — neither this sink nor
 * identity's binding observes raw SQL, the same gap
 * `TransactionReceiptRecorder`'s old write-intent counters always had. See
 * `apps/docs/src/content/docs/queries/temporal.md`'s engine-native paragraph
 * for the same boundary stated for readers.
 *
 * The session installer uses `deriveBackend`, not `deriveTransactionSessionBackend`,
 * so a source session that declared session-scoped atomic-batch authority
 * (`capabilities.execution.atomicBatch === "session"`) loses it on the
 * captured session surface. This is deliberate, not an oversight: an atomic batch
 * program executes as one opaque unit the backend runs without calling back
 * into any of the overlay's individual write members, so a write issued
 * through it would commit unobserved — silently invalidating `mutated`
 * rather than merely losing a performance optimization. Withdrawing the
 * capability keeps every write inside a receipted engine-native transaction
 * routed through a member this witness can see.
 */
export function createMutationWitness(): Readonly<{
  install: (owner: TransactionSession) => void;
  /**
   * Withdraws what `install` registered on `owner`'s native transaction, once
   * the transaction context it wrapped has ended: a native transaction state
   * can outlive one adoption of it (`native-transaction-state.ts`).
   */
  release: (owner: TransactionSession) => void;
  readonly mutated: boolean;
  /** The sink `install` installs, for `registerRecordedIdentityMutationWitness`
   * to register against the same wrapped target so an identity assertion
   * also flips `mutated`. */
  readonly sink: WriteTouchSink;
}> {
  let mutated = false;
  const sink: WriteTouchSink = {
    touchNode: () => {
      mutated = true;
    },
    touchEdge: () => {
      mutated = true;
    },
    touchIdentity: () => {
      mutated = true;
    },
  };
  const checkpoint = () => {
    const before = mutated;
    return () => {
      mutated = before;
    };
  };
  return {
    install(owner: TransactionSession): void {
      registerSavepointState(owner.native, checkpoint);
      installSessionCaptureOverrides(owner, recordedCaptureOverrides(sink));
    },
    release(owner: TransactionSession): void {
      releaseSavepointState(owner.native, checkpoint);
    },
    get mutated(): boolean {
      return mutated;
    },
    sink,
  };
}
