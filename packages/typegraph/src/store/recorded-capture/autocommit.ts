/**
 * Writes of a history store that commit their history in their own statement.
 *
 * The capture backend is a decoration, and a write through it opens a
 * transaction to flush what it captured. The path here goes past it, to the
 * root it decorates, with a statement that records what it writes. A statement
 * that declines has written nothing, and the operation runs again through the
 * capture backend.
 */
import {
  type CompareAndSetRead,
  RECORDED_NODE_DELETE_MAX,
  type RecordedEdgeRevision,
  type RecordedNodeCreateClaim,
  type RecordedNodeUpdateParams,
  recordedWriteExecutor,
} from "../../backend/capabilities/recorded-write";
import type {
  CompareAndSetNodeParams,
  EdgeRow,
  GraphBackend,
  InsertEdgeParams,
  InsertNodeParams,
  NodeInsertProjection,
  NodeRow,
  SchemaWriteFenceParams,
} from "../../backend/types";
import type { SqlSchema } from "../../query/compiler/schema";
import { compareCodePoints } from "../../utils/compare";
import { generateId } from "../../utils/id";
import { withRecordedRelationsPrecondition } from "../../utils/sql-errors";
import { recordedWriteProgramsFor } from "./clock";
import {
  isRecordedWriteWithoutRevision,
  type RecordedWriteEntity,
} from "./commit-statements";

export type RecordedAutocommit = Readonly<{
  /** The backend the statements run on, which captures nothing by itself. */
  root: GraphBackend;
  isAvailable: () => boolean;
  /** These resolve to no row when the statement declined, having written nothing. */
  createNode: (
    params: InsertNodeParams,
    schemaFence: SchemaWriteFenceParams,
    claim: RecordedNodeCreateClaim | undefined,
    projections: readonly NodeInsertProjection[],
  ) => Promise<NodeRow | undefined>;
  /** One or more rows, no two with one kind and id. They return in any order. */
  createNodes: (
    params: readonly InsertNodeParams[],
    schemaFence: SchemaWriteFenceParams,
  ) => Promise<readonly NodeRow[] | undefined>;
  /**
   * Resolves to how many of the nodes were live and are deleted now, and to
   * nothing also when a live edge names one of them.
   */
  deleteNodes: (
    kind: string,
    ids: readonly string[],
    schemaFence: SchemaWriteFenceParams,
  ) => Promise<number | undefined>;
  createEdge: (
    params: InsertEdgeParams,
    schemaFence: SchemaWriteFenceParams,
  ) => Promise<EdgeRow | undefined>;
  /** Reads what {@link RecordedAutocommit.reviseNode} is to write. */
  readCompareAndSet: (
    params: CompareAndSetNodeParams,
    schemaFence: SchemaWriteFenceParams,
  ) => Promise<CompareAndSetRead>;
  reviseNode: (
    params: RecordedNodeUpdateParams,
    schemaFence: SchemaWriteFenceParams,
    projections: readonly NodeInsertProjection[],
  ) => Promise<NodeRow | undefined>;
  reviseEdge: (
    revision: RecordedEdgeRevision,
    schemaFence: SchemaWriteFenceParams,
  ) => Promise<EdgeRow | undefined>;
}>;

const RECORDED_AUTOCOMMITS = new WeakMap<object, RecordedAutocommit>();

/** Gives `recorded`, the capture backend over `root`, its autocommit path. */
export function bindRecordedAutocommit(
  recorded: GraphBackend,
  root: GraphBackend,
  schema: SqlSchema,
  graphId: string,
): void {
  const executor = recordedWriteExecutor(root);
  if (executor === undefined) return;
  const programs = recordedWriteProgramsFor(root, schema, graphId);
  if (programs === undefined) return;
  // Resolves to no row when the statement failed on a race, too: the engine has
  // then taken back all it wrote.
  async function settle<Written>(
    entity: RecordedWriteEntity,
    written: Promise<Written | undefined>,
  ): Promise<Written | undefined> {
    try {
      return await withRecordedRelationsPrecondition(written, {
        dialect: root.dialect,
        surface: "recorded-allocation",
      });
    } catch (error) {
      if (isRecordedWriteWithoutRevision(error, schema, entity)) return;
      throw error;
    }
  }
  RECORDED_AUTOCOMMITS.set(recorded, {
    root,
    isAvailable: executor.isAvailable,
    createNode: (params, schemaFence, claim, projections) =>
      settle(
        "node",
        executor.createNode({
          params,
          schemaFence,
          historyId: generateId(),
          claim,
          projections,
          program: programs.write({
            action: "create",
            entity: "node",
            claims: claim !== undefined,
            projections: projections.length,
          }),
        }),
      ),
    createNodes: (creates, schemaFence) =>
      settle(
        "node",
        executor.createNodes({
          creates: creates.map((params) => ({
            params,
            historyId: generateId(),
          })),
          schemaFence,
          program: programs.write({ action: "createBatch", entity: "node" }),
        }),
      ),
    async deleteNodes(kind, ids, schemaFence) {
      const orderedIds = [...new Set(ids)].toSorted((left, right) =>
        compareCodePoints(left, right),
      );
      if (orderedIds.length === 0) return 0;
      if (orderedIds.length > RECORDED_NODE_DELETE_MAX) return;
      return settle(
        "node",
        executor.deleteNodes({
          graphId,
          kind,
          deletes: orderedIds.map((id) => ({ id, historyId: generateId() })),
          schemaFence,
          program: programs.nodeDelete(),
        }),
      );
    },
    createEdge: (params, schemaFence) =>
      settle(
        "edge",
        executor.createEdge({
          params,
          schemaFence,
          historyId: generateId(),
          program: programs.write({ action: "create", entity: "edge" }),
        }),
      ),
    readCompareAndSet: executor.readCompareAndSet,
    reviseNode: (params, schemaFence, projections) =>
      settle(
        "node",
        executor.reviseNode({
          params,
          schemaFence,
          historyId: generateId(),
          projections,
          program: programs.write({
            action: "update",
            entity: "node",
            projections: projections.length,
          }),
        }),
      ),
    reviseEdge: (revision, schemaFence) =>
      settle(
        "edge",
        executor.reviseEdge({
          revision,
          schemaFence,
          historyId: generateId(),
          program: programs.write({ action: "update", entity: "edge" }),
        }),
      ),
  });
}

/** The autocommit path of this exact capture backend, while it is of use. */
export function recordedAutocommitOf(
  backend: object,
): RecordedAutocommit | undefined {
  const autocommit = RECORDED_AUTOCOMMITS.get(backend);
  return autocommit?.isAvailable() === true ? autocommit : undefined;
}
