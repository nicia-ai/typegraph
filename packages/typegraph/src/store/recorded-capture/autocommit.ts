/**
 * Creates of a history store that commit their history in their own statement.
 *
 * The capture backend is a decoration, and a write through it opens a
 * transaction to flush what it captured. The path here goes past it, to the
 * root it decorates, with a statement that records what it writes. A statement
 * that declines has written nothing, and the create runs again through the
 * capture backend.
 */
import {
  type RecordedNodeCreateClaim,
  recordedNodeCreateExecutor,
} from "../../backend/capabilities/recorded-node-create";
import type {
  GraphBackend,
  InsertNodeParams,
  NodeRow,
  SchemaWriteFenceParams,
} from "../../backend/types";
import type { SqlSchema } from "../../query/compiler/schema";
import { generateId } from "../../utils/id";
import { withRecordedRelationsPrecondition } from "../../utils/sql-errors";
import { recordedNodeCreateProgramsFor } from "./clock";
import { isRecordedCreateWithoutRevision } from "./commit-statements";

export type RecordedAutocommit = Readonly<{
  /** The backend the statements run on, which captures nothing by itself. */
  root: GraphBackend;
  isAvailable: () => boolean;
  /** Resolves to no row when the statement declined, having written nothing. */
  createNode: (
    params: InsertNodeParams,
    schemaFence: SchemaWriteFenceParams,
    claim: RecordedNodeCreateClaim | undefined,
  ) => Promise<NodeRow | undefined>;
}>;

const RECORDED_AUTOCOMMITS = new WeakMap<object, RecordedAutocommit>();

/** Gives `recorded`, the capture backend over `root`, its autocommit path. */
export function bindRecordedAutocommit(
  recorded: GraphBackend,
  root: GraphBackend,
  schema: SqlSchema,
  graphId: string,
): void {
  const executor = recordedNodeCreateExecutor(root);
  if (executor === undefined) return;
  const programs = recordedNodeCreateProgramsFor(root, schema, graphId);
  if (programs === undefined) return;
  const { plain, claiming } = programs;
  RECORDED_AUTOCOMMITS.set(recorded, {
    root,
    isAvailable: executor.isAvailable,
    createNode: async (params, schemaFence, claim) => {
      try {
        return await withRecordedRelationsPrecondition(
          executor.create({
            params,
            schemaFence,
            historyId: generateId(),
            claim,
            program: claim === undefined ? plain : claiming,
          }),
          { dialect: root.dialect, surface: "recorded-allocation" },
        );
      } catch (error) {
        if (isRecordedCreateWithoutRevision(error, schema)) return;
        throw error;
      }
    },
  });
}

/** The autocommit path of this exact capture backend, while it is of use. */
export function recordedAutocommitOf(
  backend: object,
): RecordedAutocommit | undefined {
  const autocommit = RECORDED_AUTOCOMMITS.get(backend);
  return autocommit?.isAvailable() === true ? autocommit : undefined;
}
