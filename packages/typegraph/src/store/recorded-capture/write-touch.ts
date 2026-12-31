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
import {
  bindTransactionSurfaceViewMembers,
  createTransactionSurfaceView,
  markFastBundledCommandPort,
  registerBundledSurface,
  registerCommandPortDelegate,
} from "../../backend/bundled-member-trust";
import { assertCommandResultMatchesCommand } from "../../backend/command-contract";
import {
  backendKeys,
  deferBackendMembers,
  DEFERRED_BACKEND_MEMBER,
  deriveBackend,
} from "../../backend/derive-backend";
import {
  bundledHeldBindingMemberChecker,
  bundledHeldBindingShape,
  createDefinedMemberChecker,
  isUnmutatedBundledLazyBackend,
  unmutatedBundledLazyBackendShape,
} from "../../backend/lazy-backend";
import { unwrapTransactionGate } from "../../backend/transaction-gate";
import {
  type EdgeRow,
  type GraphCommand,
  type GraphCommandExecutionContext,
  type GraphCommandPort,
  type GraphCommandResult,
  type HardDeleteNodeParams,
  type InsertEdgeParams,
  type InsertNodeParams,
  type NodeRow,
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
  createOperationLayer,
  type OperationBackend,
  sessionSurfaceMembers,
  type TransactionSession,
} from "../operation-scope";
import {
  registerSavepointState,
  releaseSavepointState,
} from "../savepoint-state";
import { rawWriteGuards } from "./guards";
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
  /**
   * Reports an edge a hard delete may have removed, with the kind it was
   * removed under where the write knows it. The id is then free to come back
   * under another kind, so a sink that needs the kind of the row that was there
   * before the transaction cannot take it from the row it finds afterwards.
   */
  touchRemovedEdge: (
    graphId: string,
    id: string,
    kind: string | undefined,
  ) => void;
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
  connectedEdgesForHardDelete?: (
    params: HardDeleteNodeParams,
  ) => Promise<readonly Pick<EdgeRow, "id" | "kind">[]>;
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
      | "updateEdgePropsBatch"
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
 * The transaction a write member acts for: the backend its statements go to,
 * where its outcome is reported, and what runs before it. Every write member
 * below takes this as its first argument; none reads it from anywhere else.
 */
export type RecordedWriteState = Readonly<{
  target: OperationBackend;
  sink: WriteTouchSink;
  hooks: WriteMemberHooks;
}>;

type RecordedWriteMemberKey = keyof RecordedWriteMembersOverlay;

type RecordedWriteMember<Key extends RecordedWriteMemberKey> = (
  state: RecordedWriteState,
  ...args: Parameters<NonNullable<RecordedWriteMembersOverlay[Key]>>
) => ReturnType<NonNullable<RecordedWriteMembersOverlay[Key]>>;

type RecordedWriteMemberFunctions = Readonly<{
  [Key in RecordedWriteMemberKey]-?: RecordedWriteMember<Key>;
}>;

/**
 * THE per-member decision of whether a wrapped write changed a row, one
 * function per member of the write-surface checklist. Each takes the state
 * of the transaction it acts for as a parameter and holds none: the
 * long-lived surface ({@link createRecordedWriteSurface}) and the per-write
 * overlay ({@link buildRecordedWriteMembers}) both pass a state to these same
 * functions, so the decision has one spelling whichever design runs it.
 */
export const RECORDED_WRITE_MEMBER_FUNCTIONS: RecordedWriteMemberFunctions =
  Object.freeze({
    async insertNode({ target, sink, hooks }, params) {
      if (hooks.beforeOne !== undefined) await hooks.beforeOne(params.graphId);
      const row = await target.insertNode(params);
      sink.touchNode(params.graphId, params.kind, params.id, row);
      return row;
    },

    async insertNodeIfAbsent({ target, sink, hooks }, params) {
      if (hooks.beforeOne !== undefined) await hooks.beforeOne(params.graphId);
      const row = await requireDefined(target.insertNodeIfAbsent)(params);
      if (row !== undefined) {
        sink.touchNode(params.graphId, params.kind, params.id, row);
      }
      return row;
    },

    async insertNodeIfAbsentWithSchemaFence(
      { target, sink, hooks },
      params,
      schemaFence,
    ) {
      if (hooks.beforeOne !== undefined) await hooks.beforeOne(params.graphId);
      const row = await requireDefined(
        target.insertNodeIfAbsentWithSchemaFence,
      )(params, schemaFence);
      if (row !== undefined) {
        sink.touchNode(params.graphId, params.kind, params.id, row);
      }
      return row;
    },

    async insertNodeWithSchemaFence(
      { target, sink, hooks },
      params,
      schemaFence,
    ) {
      if (hooks.beforeOne !== undefined) await hooks.beforeOne(params.graphId);
      const row = await requireDefined(target.insertNodeWithSchemaFence)(
        params,
        schemaFence,
      );
      if (row !== undefined) {
        sink.touchNode(params.graphId, params.kind, params.id, row);
      }
      return row;
    },

    async insertNodeNoReturn({ target, sink, hooks }, params) {
      if (hooks.beforeOne !== undefined) await hooks.beforeOne(params.graphId);
      await runInsertNoReturn(nodeInsertDispatch(target), params);
      sink.touchNode(params.graphId, params.kind, params.id);
    },

    async insertNodesBatch({ target, sink, hooks }, params) {
      if (hooks.beforeMany !== undefined) await hooks.beforeMany(params);
      await runInsertBatch(nodeInsertDispatch(target), params);
      for (const node of params) {
        sink.touchNode(node.graphId, node.kind, node.id);
      }
    },

    async insertNodesBatchReturning({ target, sink, hooks }, params) {
      if (hooks.beforeMany !== undefined) await hooks.beforeMany(params);
      const rows = await runInsertBatchReturning(
        nodeInsertDispatch(target),
        params,
      );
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

    async updateNode({ target, sink, hooks }, params) {
      if (hooks.beforeOne !== undefined) await hooks.beforeOne(params.graphId);
      const row = await target.updateNode(params);
      sink.touchNode(params.graphId, params.kind, params.id, row);
      return row;
    },

    async upsertHeterogeneousNodes({ target, sink, hooks }, params) {
      if (hooks.beforeOne !== undefined) {
        await hooks.beforeOne(params.schemaFence.graphId);
      }
      const rows = await requireDefined(target.upsertHeterogeneousNodes)(
        params,
      );
      for (const row of rows) {
        sink.touchNode(row.graph_id, row.kind, row.id, row);
      }
      return rows;
    },

    async updateResolvedNodesBatch({ target, sink, hooks }, params) {
      if (params.entries.length === 0) return [];
      const first = requireDefined(params.entries[0]);
      if (hooks.beforeOne !== undefined) await hooks.beforeOne(first.graphId);
      const rows = await requireDefined(target.updateResolvedNodesBatch)(
        params,
      );
      for (const row of rows) {
        sink.touchNode(row.graph_id, row.kind, row.id, row);
      }
      return rows;
    },

    async updateNodeSet({ target, sink, hooks }, params) {
      if (hooks.beforeOne !== undefined) await hooks.beforeOne(params.graphId);
      const result = await requireDefined(target.updateNodeSet)(params);
      for (const row of result.rows) {
        sink.touchNode(row.graph_id, row.kind, row.id, row);
      }
      return result;
    },

    async compareAndSetNode({ target, sink, hooks }, params) {
      if (hooks.beforeOne !== undefined) await hooks.beforeOne(params.graphId);
      const result = await requireDefined(target.compareAndSetNode)(params);
      for (const row of result.rows) {
        sink.touchNode(row.graph_id, row.kind, row.id, row);
      }
      return result;
    },

    async deleteNode({ target, sink, hooks }, params) {
      if (hooks.beforeOne !== undefined) await hooks.beforeOne(params.graphId);
      await target.deleteNode(params);
      sink.touchNode(params.graphId, params.kind, params.id);
    },

    async hardDeleteNode({ target, sink, hooks }, params) {
      if (hooks.beforeOne !== undefined) await hooks.beforeOne(params.graphId);
      const connectedEdges =
        (await hooks.connectedEdgesForHardDelete?.(params)) ?? [];
      await target.hardDeleteNode(params);
      sink.touchNode(params.graphId, params.kind, params.id);
      for (const edge of connectedEdges) {
        sink.touchRemovedEdge(params.graphId, edge.id, edge.kind);
      }
    },

    // The batch reports what it removed, so — unlike `hardDeleteNode` — no
    // connected-edge read precedes it: the removed incident edges are touched
    // from its own result.
    async hardDeleteNodesBatch({ target, sink, hooks }, params) {
      if (hooks.beforeOne !== undefined) await hooks.beforeOne(params.graphId);
      const removed = await requireDefined(target.hardDeleteNodesBatch)(params);
      for (const id of removed.removedNodeIds) {
        sink.touchNode(params.graphId, params.kind, id);
      }
      for (const id of removed.removedEdgeIds) {
        sink.touchRemovedEdge(params.graphId, id, undefined);
      }
      return removed;
    },

    async insertEdge({ target, sink, hooks }, params) {
      if (hooks.beforeOne !== undefined) await hooks.beforeOne(params.graphId);
      const row = await target.insertEdge(params);
      sink.touchEdge(params.graphId, params.id, row);
      return row;
    },

    async insertEdgeNoReturn({ target, sink, hooks }, params) {
      if (hooks.beforeOne !== undefined) await hooks.beforeOne(params.graphId);
      await runInsertNoReturn(edgeInsertDispatch(target), params);
      sink.touchEdge(params.graphId, params.id);
    },

    async insertEdgesBatch({ target, sink, hooks }, params) {
      if (hooks.beforeMany !== undefined) await hooks.beforeMany(params);
      await runInsertBatch(edgeInsertDispatch(target), params);
      for (const edge of params) {
        sink.touchEdge(edge.graphId, edge.id);
      }
    },

    async insertEdgesBatchReturning({ target, sink, hooks }, params) {
      if (hooks.beforeMany !== undefined) await hooks.beforeMany(params);
      const rows = await runInsertBatchReturning(
        edgeInsertDispatch(target),
        params,
      );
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

    async insertEdgesDurableBatchReturning({ target, sink, hooks }, params) {
      if (hooks.beforeMany !== undefined) await hooks.beforeMany(params);
      const rows = await requireDefined(
        target.insertEdgesDurableBatchReturning,
      )(params);
      for (const row of rows) {
        sink.touchEdge(row.graph_id, row.id, row);
      }
      return rows;
    },

    async updateEdge({ target, sink, hooks }, params) {
      if (hooks.beforeOne !== undefined) await hooks.beforeOne(params.graphId);
      const row = await target.updateEdge(params);
      sink.touchEdge(params.graphId, params.id, row);
      return row;
    },

    async deleteEdge({ target, sink, hooks }, params) {
      if (hooks.beforeOne !== undefined) await hooks.beforeOne(params.graphId);
      await target.deleteEdge(params);
      sink.touchEdge(params.graphId, params.id);
    },

    async hardDeleteEdge({ target, sink, hooks }, params) {
      if (hooks.beforeOne !== undefined) await hooks.beforeOne(params.graphId);
      const removed = await target.hardDeleteEdge(params);
      sink.touchRemovedEdge(params.graphId, params.id, params.kind);
      return removed;
    },

    async updateEdgePropsBatch({ target, sink, hooks }, params) {
      if (params.entries.length === 0) return [];
      if (hooks.beforeOne !== undefined) await hooks.beforeOne(params.graphId);
      const rows = await requireDefined(target.updateEdgePropsBatch)(params);
      for (const row of rows) {
        sink.touchEdge(row.graph_id, row.id, row);
      }
      return rows;
    },

    async deleteEdgesBatch({ target, sink, hooks }, params) {
      if (hooks.beforeOne !== undefined) await hooks.beforeOne(params.graphId);
      await requireDefined(target.deleteEdgesBatch)(params);
      for (const id of params.ids) {
        sink.touchEdge(params.graphId, id);
      }
    },

    async hardDeleteEdgesBatch({ target, sink, hooks }, params) {
      if (hooks.beforeOne !== undefined) await hooks.beforeOne(params.graphId);
      const removedIds = await requireDefined(target.hardDeleteEdgesBatch)(
        params,
      );
      for (const id of params.ids) {
        sink.touchRemovedEdge(params.graphId, id, params.kind);
      }
      return removedIds;
    },
  } satisfies RecordedWriteMemberFunctions);

/** The members every write surface has. */
const REQUIRED_WRITE_MEMBER_KEYS = [
  "insertNode",
  "updateNode",
  "deleteNode",
  "hardDeleteNode",
  "insertEdge",
  "updateEdge",
  "deleteEdge",
  "hardDeleteEdge",
] as const satisfies readonly RecordedWriteMemberKey[];

/**
 * The optional members, each with how its presence on the target is read: a
 * lazy backend's defined-member check, which materializes nothing, or the
 * member itself, read by name so the bundle member access scan counts it.
 */
const OPTIONAL_WRITE_MEMBER_PRESENCE = [
  ["insertNodeIfAbsent", "defined"],
  [
    "insertNodeIfAbsentWithSchemaFence",
    (target) => target.insertNodeIfAbsentWithSchemaFence !== undefined,
  ],
  [
    "insertNodeWithSchemaFence",
    (target) => target.insertNodeWithSchemaFence !== undefined,
  ],
  ["insertNodeNoReturn", "defined"],
  ["insertNodesBatch", "defined"],
  ["insertNodesBatchReturning", "defined"],
  [
    "upsertHeterogeneousNodes",
    (target) => target.upsertHeterogeneousNodes !== undefined,
  ],
  ["updateResolvedNodesBatch", "defined"],
  ["updateNodeSet", "defined"],
  ["compareAndSetNode", "defined"],
  ["hardDeleteNodesBatch", "defined"],
  ["insertEdgeNoReturn", "defined"],
  ["insertEdgesBatch", "defined"],
  ["insertEdgesBatchReturning", "defined"],
  ["insertEdgesDurableBatchReturning", "defined"],
  ["updateEdgePropsBatch", "defined"],
  ["deleteEdgesBatch", "defined"],
  ["hardDeleteEdgesBatch", "defined"],
] as const satisfies readonly (readonly [
  RecordedWriteMemberKey,
  "defined" | ((target: OperationBackend) => boolean),
])[];

// Every overlay member is either required or optional, exactly once.
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- compile-time assertion
type _writeMemberKeysAreTheOverlay = Assert<
  Equal<
    | (typeof REQUIRED_WRITE_MEMBER_KEYS)[number]
    | (typeof OPTIONAL_WRITE_MEMBER_PRESENCE)[number][0],
    RecordedWriteMemberKey
  >
>;

/**
 * THE decision of which write members an overlay over `target` carries: every
 * required member, and each optional member `target` has. A member `target`
 * lacks stays absent from the overlay, so a caller reads the same absence
 * through it.
 */
export function recordedWriteMemberKeys(
  target: OperationBackend,
  heldSourceHasMember?: (key: string) => boolean,
): readonly RecordedWriteMemberKey[] {
  const hasMember = heldSourceHasMember ?? createDefinedMemberChecker(target);
  const keys: RecordedWriteMemberKey[] = [...REQUIRED_WRITE_MEMBER_KEYS];
  for (const [key, presence] of OPTIONAL_WRITE_MEMBER_PRESENCE) {
    const present =
      heldSourceHasMember !== undefined || presence === "defined" ?
        hasMember(key)
      : presence(target);
    if (present) keys.push(key);
  }
  return keys;
}

/**
 * Builds the graph-entity write member overlay both recorded-time capture and
 * the engine-native mutation witness install on a transaction backend, per
 * write: each member is {@link RECORDED_WRITE_MEMBER_FUNCTIONS}'s, closed over
 * this one state. See the module doc comment for the division of
 * responsibility between this function, `sink`, and `hooks`.
 */
export function buildRecordedWriteMembers(
  keys: readonly RecordedWriteMemberKey[],
  target: OperationBackend,
  sink: WriteTouchSink,
  hooks: WriteMemberHooks = {},
): RecordedWriteMembersOverlay {
  const state: RecordedWriteState = { target, sink, hooks };
  return Object.fromEntries(
    keys.map((key) => {
      const member = RECORDED_WRITE_MEMBER_FUNCTIONS[key] as (
        state: RecordedWriteState,
        first: never,
        second: never,
      ) => Promise<unknown>;
      return [
        key,
        (first: never, second: never) => member(state, first, second),
      ];
    }),
  ) as RecordedWriteMembersOverlay;
}

/** THE recorded `commands.execute`: the command, then what it created. */
export async function executeRecordedCommand(
  { target, sink, hooks }: RecordedWriteState,
  command: GraphCommand,
  context: GraphCommandExecutionContext,
): Promise<GraphCommandResult> {
  await hooks.beforeOne?.(command.plan.params.graphId);
  const result = await target.commands.execute(command, context);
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
}

/** The session a recorded command port is bound to: its target's. */
export function recordedCommandSession({
  target,
}: RecordedWriteState): GraphCommandPort["session"] {
  return target.commands.session;
}

/**
 * Builds the `commands` port override both consumers install alongside
 * {@link buildRecordedWriteMembers}, per write — a nested port rather than a
 * plain method, so it cannot join that function's returned object literal.
 */
export function buildRecordedCommandsPort(
  target: OperationBackend,
  sink: WriteTouchSink,
  hooks: WriteMemberHooks = {},
): GraphCommandPort {
  const state: RecordedWriteState = { target, sink, hooks };
  const port: GraphCommandPort = {
    get session() {
      return recordedCommandSession(state);
    },
    execute: (command, context) =>
      executeRecordedCommand(state, command, context),
  };
  if (isUnmutatedBundledLazyBackend(target)) {
    return markFastBundledCommandPort(port);
  } else {
    Object.freeze(port);
    registerCommandPortDelegate(port, () => target.commands);
  }
  return port;
}

/**
 * The long-lived recorded write surface of one Store over one unmutated
 * bundled base: the write members its transactions' targets carry, and the
 * recorded command port's functions. It holds no transaction and cannot
 * dispatch: every function takes a {@link RecordedWriteState}, which only a
 * view of it supplies.
 */
export type RecordedWriteSurface = Readonly<{
  session: (state: RecordedWriteState) => GraphCommandPort["session"];
  execute: typeof executeRecordedCommand;
  /** Exactly the write members the base's transactions carry. */
  members: Readonly<Partial<RecordedWriteMemberFunctions>>;
  /**
   * The overlay a transaction installs, as a template: every key it carries,
   * in order, with the base's raw-write guards (which act for no
   * transaction) and a placeholder for each value a view supplies. Cloning
   * it gives each transaction's overlay one fixed shape.
   */
  overlay: Readonly<Record<string, unknown>>;
}>;

/**
 * Holds a Store's recorded write surfaces, one per bundled base shape, for
 * the Store's lifetime. A Store creates one slot and passes it to each
 * capture scope it opens.
 */
export type RecordedWriteSurfaceSlot = Readonly<{
  surfaces: Map<object, RecordedWriteSurface>;
}>;

export function createRecordedWriteSurfaceSlot(): RecordedWriteSurfaceSlot {
  return { surfaces: new Map() };
}

/**
 * The surface for `target`'s base, built and minted on first use. Only an
 * unmutated bundled lazy base qualifies. The Store can pass the exact held
 * binding it opened the session with so the gate uses that base's shape.
 * Other targets keep their per-write overlay.
 */
export function resolveRecordedWriteSurface(
  slot: RecordedWriteSurfaceSlot,
  target: OperationBackend,
  heldBinding?: object,
): RecordedWriteSurface | undefined {
  const shape =
    heldBinding === undefined ? unmutatedBundledLazyBackendShape(target)
    : unwrapTransactionGate(target) === heldBinding ?
      bundledHeldBindingShape(heldBinding, target)
    : undefined;
  if (shape === undefined) return undefined;
  const existing = slot.surfaces.get(shape);
  if (existing !== undefined) return existing;
  const keys = recordedWriteMemberKeys(
    target,
    heldBinding === undefined ? undefined : (
      requireDefined(bundledHeldBindingMemberChecker(heldBinding, target))
    ),
  );
  // Built from entries, not by keyed stores: an object filled one keyed store
  // at a time past a handful of members drops to V8's dictionary mode, and
  // every transaction would then clone and read a slow object.
  const members = Object.fromEntries(
    keys.map((key) => [key, RECORDED_WRITE_MEMBER_FUNCTIONS[key]] as const),
  ) as Partial<RecordedWriteMemberFunctions>;
  const guards = rawWriteGuards(target, "tx.backend");
  const overlay = Object.fromEntries<unknown>([
    ["capabilities", undefined],
    ...backendKeys(guards).map((key) => [key, guards[key]] as const),
    ...keys.map((key) => [key, DEFERRED_BACKEND_MEMBER] as const),
    ["commands", undefined],
  ]);
  const surface = registerBundledSurface({
    session: recordedCommandSession,
    execute: executeRecordedCommand,
    members: Object.freeze(members),
    overlay: Object.freeze(overlay),
  });
  slot.surfaces.set(shape, surface);
  return surface;
}

function createRecordedCommandView(
  surface: RecordedWriteSurface,
  state: RecordedWriteState,
): object {
  return createTransactionSurfaceView(surface, state);
}

/**
 * A collection write carries its issuer and pending effects explicitly. Issue
 * just the requested mutation, with the same outcome logic as the public view.
 * Only commands need a trusted command port. Its session comes from the
 * issuing gate when the port is first requested.
 */
export function issueRecordedMembers(
  surface: RecordedWriteSurface,
  state: RecordedWriteState,
): RecordedOverlayMembers {
  const slots: Record<string, unknown> = {
    ...surface.overlay,
    ["capabilities"]: state.target.capabilities,
  };
  deferBackendMembers(
    slots,
    (key) => {
      const execute = requireDefined(
        surface.members[key as RecordedWriteMemberKey],
      );
      slots[key] = (first: never, second: never) =>
        execute(state, first, second);
    },
    () => createRecordedCommandView(surface, state),
  );
  return slots as RecordedOverlayMembers;
}

/** The overlay members a recorded transaction backend installs. */
export type RecordedOverlayMembers = Pick<
  OperationBackend,
  "capabilities" | "commands"
> &
  Pick<Partial<OperationBackend>, "executeStatement" | "executeDdl"> &
  RecordedWriteMembersOverlay;

/**
 * One transaction's view of `surface`, and the overlay members it hands out:
 * the recorded command port is the view, and each write member acts through
 * it, with `state`, and nothing else.
 */
export function buildRecordedWriteView(
  surface: RecordedWriteSurface,
  state: RecordedWriteState,
  commandBinding: "deferred" | "snapshot" = "snapshot",
): RecordedOverlayMembers {
  const view = createRecordedCommandView(surface, state);
  const overlayMembers: Record<string, unknown> = {
    ...surface.overlay,
    ["capabilities"]: state.target.capabilities,
    ["commands"]: view,
  };
  const bind = bindTransactionSurfaceViewMembers(view, overlayMembers);
  if (bind !== undefined) {
    const commandView = commandBinding === "deferred" ? () => view : undefined;
    deferBackendMembers(overlayMembers, bind, commandView);
  }
  return overlayMembers as RecordedOverlayMembers;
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
    touchRemovedEdge: () => {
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
      const keys = recordedWriteMemberKeys(target);
      registerSavepointState(owner.native, checkpoint);
      return createOperationLayer(target, (delegate) =>
        deriveBackend(
          delegate,
          sessionSurfaceMembers(owner, {
            capabilities: delegate.capabilities,
            ...buildRecordedWriteMembers(keys, delegate, sink),
            commands: buildRecordedCommandsPort(delegate, sink),
          }),
        ),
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
