/**
 * The one place that decides, per graph-entity write member, whether a
 * wrapped backend call actually changed a row — rather than merely having
 * been called. TypeGraph-owned recorded-time capture and the engine-native
 * mutation witness both need this exact decision (insertNodeIfAbsent's
 * `undefined` result is not a write, a `compareAndSetNode`/`updateNodeSet`
 * whose `rows` come back empty coalesced to nothing, and so on), so both
 * read it through this shared wrapper instead of re-deriving it — a second,
 * independent spelling of "did this member write" is exactly the kind of
 * drift `AGENTS.md`'s "one predicate, one owner" rule exists to prevent.
 *
 * `buildRecordedWriteMembers` covers every member in
 * `RECORDED_REQUIRED_WRITE_METHODS` ∪ `RECORDED_OPTIONAL_WRITE_METHODS`
 * (`./write-surface.ts`) except `commands`, which
 * {@link buildRecordedCommandsPort} covers separately because it is a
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
import { deriveBackend } from "../../backend/derive-backend";
import { registerAdmittedMember } from "../../backend/no-change-receipt";
import {
  type DeleteEdgesBatchParams,
  type EdgeRow,
  type GraphCommand,
  type GraphCommandExecutionContext,
  type GraphCommandPort,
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
  edgeInsertDispatch,
  nodeInsertDispatch,
  runInsertBatch,
  runInsertBatchReturning,
  runInsertNoReturn,
} from "../insert-dispatch";
import {
  type OperationBackend,
  sessionSurfaceMembers,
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
 * `buildRecordedWriteMembers`'s overlay — but both consumers of this sink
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

/** The member set {@link buildRecordedWriteMembers} returns. */
export type RecordedWriteMembersOverlay = Pick<
  OperationBackend,
  | "insertNode"
  | "updateNode"
  | "deleteNode"
  | "hardDeleteNode"
  | "insertEdge"
  | "updateEdge"
  | "deleteEdge"
  | "hardDeleteEdge"
> &
  Partial<
    Pick<
      OperationBackend,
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
    >
  >;

// Pins `RecordedWriteMembersOverlay` to the write-surface checklist minus
// `commands` (covered by `buildRecordedCommandsPort`): if either side gains
// or loses a member without the other, this fails to compile rather than
// silently leaving one consumer of this wrapper short a member.
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- compile-time assertion
type _writeTouchOverlayMatchesChecklist = Assert<
  Equal<
    keyof RecordedWriteMembersOverlay,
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
function admitted<Wrapper extends object>(
  wrapper: Wrapper,
  delegate: object,
): Wrapper {
  registerAdmittedMember(wrapper, delegate);
  return wrapper;
}

/**
 * Builds the graph-entity write member overlay both recorded-time capture and
 * the engine-native mutation witness install on a transaction backend. See
 * the module doc comment for the division of responsibility between this
 * function, `sink`, and `hooks`.
 */
export function buildRecordedWriteMembers(
  target: OperationBackend,
  sink: WriteTouchSink,
  hooks: WriteMemberHooks = {},
): RecordedWriteMembersOverlay {
  const nodeDispatch = nodeInsertDispatch(target);
  const edgeDispatch = edgeInsertDispatch(target);

  const {
    insertNode,
    insertNodeIfAbsent,
    insertNodeIfAbsentWithSchemaFence,
    insertNodeWithSchemaFence,
    insertNodeNoReturn,
    insertNodesBatch,
    insertNodesBatchReturning,
    updateNode,
    insertEdge,
    insertEdgeNoReturn,
    insertEdgesBatch,
    insertEdgesBatchReturning,
    updateEdge,
  } = target;

  return {
    insertNode: admitted(async function insertNodeMember(
      params: InsertNodeParams,
    ) {
      await hooks.beforeOne?.(params.graphId);
      const row = await insertNode(params);
      sink.touchNode(params.graphId, params.kind, params.id, row);
      return row;
    }, insertNode),

    ...(insertNodeIfAbsent === undefined ?
      {}
    : {
        insertNodeIfAbsent: admitted(async function insertNodeIfAbsentMember(
          params: InsertNodeParams,
        ): Promise<NodeRow | undefined> {
          await hooks.beforeOne?.(params.graphId);
          const row = await insertNodeIfAbsent(params);
          if (row !== undefined) {
            sink.touchNode(params.graphId, params.kind, params.id, row);
          }
          return row;
        }, insertNodeIfAbsent),
      }),

    ...(insertNodeIfAbsentWithSchemaFence === undefined ?
      {}
    : {
        insertNodeIfAbsentWithSchemaFence: admitted(
          async function insertNodeIfAbsentWithSchemaFenceMember(
            params: InsertNodeParams,
            schemaFence: SchemaWriteFenceParams,
          ): Promise<NodeRow | undefined> {
            await hooks.beforeOne?.(params.graphId);
            const row = await insertNodeIfAbsentWithSchemaFence(
              params,
              schemaFence,
            );
            if (row !== undefined) {
              sink.touchNode(params.graphId, params.kind, params.id, row);
            }
            return row;
          },
          insertNodeIfAbsentWithSchemaFence,
        ),
      }),

    ...(insertNodeWithSchemaFence === undefined ?
      {}
    : {
        insertNodeWithSchemaFence: admitted(
          async function insertNodeWithSchemaFenceMember(
            params: InsertNodeParams,
            schemaFence: SchemaWriteFenceParams,
          ): Promise<NodeRow | undefined> {
            await hooks.beforeOne?.(params.graphId);
            const row = await insertNodeWithSchemaFence(params, schemaFence);
            if (row !== undefined) {
              sink.touchNode(params.graphId, params.kind, params.id, row);
            }
            return row;
          },
          insertNodeWithSchemaFence,
        ),
      }),

    ...(insertNodeNoReturn === undefined ?
      {}
    : {
        insertNodeNoReturn: admitted(async function insertNodeNoReturnMember(
          params: InsertNodeParams,
        ): Promise<void> {
          await hooks.beforeOne?.(params.graphId);
          await runInsertNoReturn(nodeDispatch, params);
          sink.touchNode(params.graphId, params.kind, params.id);
        }, insertNodeNoReturn),
      }),

    ...(insertNodesBatch === undefined ?
      {}
    : {
        insertNodesBatch: admitted(async function insertNodesBatchMember(
          params: readonly InsertNodeParams[],
        ): Promise<void> {
          await hooks.beforeMany?.(params);
          await runInsertBatch(nodeDispatch, params);
          for (const node of params) {
            sink.touchNode(node.graphId, node.kind, node.id);
          }
        }, insertNodesBatch),
      }),

    ...(insertNodesBatchReturning === undefined ?
      {}
    : {
        insertNodesBatchReturning: admitted(
          async function insertNodesBatchReturningMember(
            params: readonly InsertNodeParams[],
          ): Promise<readonly NodeRow[]> {
            await hooks.beforeMany?.(params);
            const rows = await runInsertBatchReturning(nodeDispatch, params);
            const rowsByIdentity = new Map(
              rows.map((row) => [nodeRowIdentityKey(row), row] as const),
            );
            for (const node of params) {
              sink.touchNode(
                node.graphId,
                node.kind,
                node.id,
                rowsByIdentity.get(nodeParamsIdentityKey(node)),
              );
            }
            return rows;
          },
          insertNodesBatchReturning,
        ),
      }),

    updateNode: admitted(async function updateNodeMember(
      params: UpdateNodeParams,
    ): Promise<NodeRow> {
      await hooks.beforeOne?.(params.graphId);
      const row = await updateNode(params);
      sink.touchNode(params.graphId, params.kind, params.id, row);
      return row;
    }, updateNode),

    ...(target.upsertHeterogeneousNodes === undefined ?
      {}
    : {
        async upsertHeterogeneousNodes(
          params: HeterogeneousNodeUpsertParams,
        ): Promise<readonly NodeRow[]> {
          await hooks.beforeOne?.(params.schemaFence.graphId);
          const rows = await requireDefined(target.upsertHeterogeneousNodes)(
            params,
          );
          for (const row of rows) {
            sink.touchNode(row.graph_id, row.kind, row.id, row);
          }
          return rows;
        },
      }),

    ...(target.updateResolvedNodesBatch === undefined ?
      {}
    : {
        async updateResolvedNodesBatch(params) {
          if (params.entries.length === 0) return [];
          const first = requireDefined(params.entries[0]);
          await hooks.beforeOne?.(first.graphId);
          const rows = await requireDefined(target.updateResolvedNodesBatch)(
            params,
          );
          for (const row of rows) {
            sink.touchNode(row.graph_id, row.kind, row.id, row);
          }
          return rows;
        },
      }),

    ...(target.updateNodeSet === undefined ?
      {}
    : {
        async updateNodeSet(params) {
          await hooks.beforeOne?.(params.graphId);
          const result = await requireDefined(target.updateNodeSet)(params);
          for (const row of result.rows) {
            sink.touchNode(row.graph_id, row.kind, row.id, row);
          }
          return result;
        },
      }),

    ...(target.compareAndSetNode === undefined ?
      {}
    : {
        async compareAndSetNode(params) {
          await hooks.beforeOne?.(params.graphId);
          const result = await requireDefined(target.compareAndSetNode)(params);
          for (const row of result.rows) {
            sink.touchNode(row.graph_id, row.kind, row.id, row);
          }
          return result;
        },
      }),

    async deleteNode(params) {
      await hooks.beforeOne?.(params.graphId);
      await target.deleteNode(params);
      sink.touchNode(params.graphId, params.kind, params.id);
    },

    async hardDeleteNode(params) {
      await hooks.beforeOne?.(params.graphId);
      const connectedEdgeIds =
        (await hooks.connectedEdgeIdsForHardDelete?.(params)) ?? [];
      await target.hardDeleteNode(params);
      sink.touchNode(params.graphId, params.kind, params.id);
      for (const edgeId of connectedEdgeIds) {
        sink.touchEdge(params.graphId, edgeId);
      }
    },

    // The batch reports what it removed, so — unlike `hardDeleteNode` — no
    // connected-edge read precedes it: the removed incident edges are touched
    // from its own result.
    ...(target.hardDeleteNodesBatch === undefined ?
      {}
    : {
        async hardDeleteNodesBatch(
          params: HardDeleteNodesBatchParams,
        ): Promise<HardDeleteNodesBatchResult> {
          await hooks.beforeOne?.(params.graphId);
          const removed = await requireDefined(target.hardDeleteNodesBatch)(
            params,
          );
          for (const id of removed.removedNodeIds) {
            sink.touchNode(params.graphId, params.kind, id);
          }
          for (const id of removed.removedEdgeIds) {
            sink.touchEdge(params.graphId, id);
          }
          return removed;
        },
      }),

    insertEdge: admitted(async function insertEdgeMember(
      params: InsertEdgeParams,
    ) {
      await hooks.beforeOne?.(params.graphId);
      const row = await insertEdge(params);
      sink.touchEdge(params.graphId, params.id, row);
      return row;
    }, insertEdge),

    ...(insertEdgeNoReturn === undefined ?
      {}
    : {
        insertEdgeNoReturn: admitted(async function insertEdgeNoReturnMember(
          params: InsertEdgeParams,
        ): Promise<void> {
          await hooks.beforeOne?.(params.graphId);
          await runInsertNoReturn(edgeDispatch, params);
          sink.touchEdge(params.graphId, params.id);
        }, insertEdgeNoReturn),
      }),

    ...(insertEdgesBatch === undefined ?
      {}
    : {
        insertEdgesBatch: admitted(async function insertEdgesBatchMember(
          params: readonly InsertEdgeParams[],
        ): Promise<void> {
          await hooks.beforeMany?.(params);
          await runInsertBatch(edgeDispatch, params);
          for (const edge of params) {
            sink.touchEdge(edge.graphId, edge.id);
          }
        }, insertEdgesBatch),
      }),

    ...(insertEdgesBatchReturning === undefined ?
      {}
    : {
        insertEdgesBatchReturning: admitted(
          async function insertEdgesBatchReturningMember(
            params: readonly InsertEdgeParams[],
          ): Promise<readonly EdgeRow[]> {
            await hooks.beforeMany?.(params);
            const rows = await runInsertBatchReturning(edgeDispatch, params);
            const rowsByIdentity = new Map(
              rows.map((row) => [edgeRowIdentityKey(row), row] as const),
            );
            for (const edge of params) {
              sink.touchEdge(
                edge.graphId,
                edge.id,
                rowsByIdentity.get(edgeParamsIdentityKey(edge)),
              );
            }
            return rows;
          },
          insertEdgesBatchReturning,
        ),
      }),

    ...(target.insertEdgesDurableBatchReturning === undefined ?
      {}
    : {
        async insertEdgesDurableBatchReturning(
          params: readonly InsertEdgeParams[],
        ): Promise<readonly EdgeRow[]> {
          await hooks.beforeMany?.(params);
          const rows = await requireDefined(
            target.insertEdgesDurableBatchReturning,
          )(params);
          for (const row of rows) {
            sink.touchEdge(row.graph_id, row.id, row);
          }
          return rows;
        },
      }),

    updateEdge: admitted(async function updateEdgeMember(
      params: UpdateEdgeParams,
    ): Promise<EdgeRow> {
      await hooks.beforeOne?.(params.graphId);
      const row = await updateEdge(params);
      sink.touchEdge(params.graphId, params.id, row);
      return row;
    }, updateEdge),

    async deleteEdge(params) {
      await hooks.beforeOne?.(params.graphId);
      await target.deleteEdge(params);
      sink.touchEdge(params.graphId, params.id);
    },

    async hardDeleteEdge(params) {
      await hooks.beforeOne?.(params.graphId);
      const removed = await target.hardDeleteEdge(params);
      sink.touchEdge(params.graphId, params.id);
      return removed;
    },

    ...(target.deleteEdgesBatch === undefined ?
      {}
    : {
        async deleteEdgesBatch(params: DeleteEdgesBatchParams): Promise<void> {
          await hooks.beforeOne?.(params.graphId);
          await requireDefined(target.deleteEdgesBatch)(params);
          for (const id of params.ids) {
            sink.touchEdge(params.graphId, id);
          }
        },
      }),

    ...(target.hardDeleteEdgesBatch === undefined ?
      {}
    : {
        async hardDeleteEdgesBatch(
          params: DeleteEdgesBatchParams,
        ): Promise<readonly string[]> {
          await hooks.beforeOne?.(params.graphId);
          const removedIds = await requireDefined(target.hardDeleteEdgesBatch)(
            params,
          );
          for (const id of params.ids) {
            sink.touchEdge(params.graphId, id);
          }
          return removedIds;
        },
      }),
  };
}

/**
 * Builds the `commands` port override both consumers install alongside
 * {@link buildRecordedWriteMembers} — a nested port rather than a plain
 * method, so it cannot join that function's returned object literal.
 */
export function buildRecordedCommandsPort(
  target: OperationBackend,
  sink: WriteTouchSink,
  hooks: WriteMemberHooks = {},
): GraphCommandPort {
  const { session, execute } = target.commands;
  return {
    session,
    execute: admitted(async function executeRecordedCommand(
      command: GraphCommand,
      context: GraphCommandExecutionContext,
    ): Promise<GraphCommandResult> {
      await hooks.beforeOne?.(command.plan.params.graphId);
      const result = await execute(command, context);
      assertCommandResultMatchesCommand(command, result);
      if (result.outcome === "created") {
        if (result.entity === "node") {
          sink.touchNode(
            command.plan.params.graphId,
            command.plan.params.kind,
            command.plan.params.id,
            result.row,
          );
        } else {
          sink.touchEdge(
            command.plan.params.graphId,
            command.plan.params.id,
            result.row,
          );
        }
      }
      return result;
    }, execute),
  };
}

/**
 * An engine-native transaction's counterpart to a TypeGraph-owned capture
 * session: `wrap` installs the same write-member overlay
 * {@link buildRecordedWriteMembers} builds for capture, but its sink flips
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
 * `wrap`'s overlay alone only observes the graph-entity write surface
 * {@link buildRecordedWriteMembers} covers — a real identity assertion needs
 * the returned `sink` separately registered against the SAME wrapped target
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
 * `wrap` uses {@link deriveBackend}, not `deriveTransactionSessionBackend`,
 * so a source session that declared session-scoped atomic-batch authority
 * (`capabilities.execution.atomicBatch === "session"`) loses it on the
 * wrapped object. This is deliberate, not an oversight: an atomic batch
 * program executes as one opaque unit the backend runs without calling back
 * into any of the overlay's individual write members, so a write issued
 * through it would commit unobserved — silently invalidating `mutated`
 * rather than merely losing a performance optimization. Withdrawing the
 * capability keeps every write inside a receipted engine-native transaction
 * routed through a member this witness can see.
 */
export function createMutationWitness(): Readonly<{
  wrap: (
    target: OperationBackend,
    owner: TransactionSession,
  ) => OperationBackend;
  /**
   * Withdraws what `wrap` registered on `owner`'s native transaction, once
   * the transaction context it wrapped has ended: a native transaction state
   * can outlive one adoption of it (`native-transaction-state.ts`).
   */
  release: (owner: TransactionSession) => void;
  readonly mutated: boolean;
  /** The sink `wrap` installs, for `registerRecordedIdentityMutationWitness`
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
    wrap(
      target: OperationBackend,
      owner: TransactionSession,
    ): OperationBackend {
      registerSavepointState(owner.native, checkpoint);
      return deriveBackend(
        target,
        sessionSurfaceMembers(owner, {
          capabilities: target.capabilities,
          ...buildRecordedWriteMembers(target, sink),
          commands: buildRecordedCommandsPort(target, sink),
        }),
      );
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
