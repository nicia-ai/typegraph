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
  type RecordedEdgeRevision,
  type RecordedNodeCreateClaim,
  type RecordedNodeUpdateParams,
  recordedWriteExecutor,
} from "../../backend/capabilities/recorded-write";
import type {
  EdgeRow,
  GraphBackend,
  InsertEdgeParams,
  InsertNodeParams,
  NodeInsertProjection,
  NodeRow,
  SchemaWriteFenceParams,
} from "../../backend/types";
import type { SqlSchema } from "../../query/compiler/schema";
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
  createEdge: (
    params: InsertEdgeParams,
    schemaFence: SchemaWriteFenceParams,
  ) => Promise<EdgeRow | undefined>;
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
  async function settle<Row>(
    entity: RecordedWriteEntity,
    written: Promise<Row | undefined>,
  ): Promise<Row | undefined> {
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
          program: programs({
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
          program: programs({ action: "createBatch", entity: "node" }),
        }),
      ),
    createEdge: (params, schemaFence) =>
      settle(
        "edge",
        executor.createEdge({
          params,
          schemaFence,
          historyId: generateId(),
          program: programs({ action: "create", entity: "edge" }),
        }),
      ),
    reviseNode: (params, schemaFence, projections) =>
      settle(
        "node",
        executor.reviseNode({
          params,
          schemaFence,
          historyId: generateId(),
          projections,
          program: programs({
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
          program: programs({ action: "update", entity: "edge" }),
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
