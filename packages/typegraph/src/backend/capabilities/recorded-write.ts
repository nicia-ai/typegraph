/**
 * A create or an update of a node or an edge, a batch of node creates, or an
 * edge's soft delete, that commits itself and its history in one statement.
 *
 * The Store owns what a recorded commit writes and which locks it takes; the
 * backend owns the write of the row. The Store hands its half over as a
 * program: the relations to compute before that write, the one that admits it,
 * and the relations that read the row it wrote. The backend places its write
 * between them, and writes nothing when a create's id is taken, an edge's
 * endpoint is not live, or an update's row is not the one it was planned from.
 *
 * Only the exact root a bundled factory returned carries an executor, for the
 * reason `isBundledRootAutocommitEligible` gives: the statement commits
 * itself, so a wrapper must not be able to add work around it unseen.
 *
 * Specified by specs/RecordedAutocommit.tla and specs/RecordedUpdate.tla.
 */
import type { SqlFragment } from "../../query/sql-fragment";
import { nativeTransactionRegistry } from "../native-transaction-registry";
import type {
  CompareAndSetNodeParams,
  EdgeRow,
  InsertEdgeParams,
  InsertNodeParams,
  NodeInsertClaim,
  NodeInsertProjection,
  NodeRow,
  RowProps,
  SchemaWriteFenceParams,
  UpdateNodeParams,
} from "../types";
import type { AtomicEdgeResolvedUpdateEntry } from "./atomic-mutation-program";

/** The values a program's named placeholders stand for beside its constants. */
export type RecordedWriteValues = Readonly<{
  /** The kind and id of the row to write. */
  kind: string;
  id: string;
  /** The instant the write stamps the row with. */
  timestamp: string;
  historyId: string;
}>;

/** What the backend names the relations of a uniqueness claim. */
export type RecordedWriteClaimRelations = Readonly<{
  /** The key the create asks for. */
  wanted: string;
  /** The same, once the row is inserted. */
  input: string;
  /** The key's holder after the claim. */
  holder: string;
  /**
   * The inserted row once it holds its key, and no row when another live node
   * does. `after` must fail the statement when the insert has a row and this
   * has none, because the insert and the claim are then already made.
   */
  claimed: string;
}>;

/** What the backend names the relations of a node's search and embedding rows. */
export type RecordedWriteProjectionRelations = Readonly<{
  /** One for each projection of the write, in its order. */
  written: readonly string[];
  /**
   * The row the projections were drawn from, once all of them are written.
   * `after` reads it, so an index is maintained before the clock is locked.
   */
  projected: string;
}>;

/**
 * Static SQL: every bound value is a placeholder, named in `constants` or in
 * {@link RecordedWriteValues}.
 */
export type RecordedWriteProgram = Readonly<{
  /** Names the program's text. Two programs share a key only if they share it. */
  key: string;
  constants: Readonly<Record<string, string | number>>;
  /** What the backend names the relation with one row while its schema fence holds. */
  fence: string;
  /** Comma-separated `WITH` entries, which read `fence`. */
  before: SqlFragment;
  /** The entry of `before` with one row when the row may be written, else none. */
  admission: string;
  /** What the backend names the relation holding the row it wrote. */
  written: string;
  /**
   * The relation of `before` with the rows of a batch of creates, over the
   * columns of a history row, `history_id` among them. It reads them from the
   * placeholder `rows`, the text of a JSON array.
   */
  batch: string | undefined;
  /** Present in the program of a create that owes a uniqueness claim. */
  claim: RecordedWriteClaimRelations | undefined;
  /** Present in the program of a write that owes projections. */
  projections: RecordedWriteProjectionRelations | undefined;
  /**
   * Comma-separated `WITH` entries, which read `written` and the last of it,
   * `claim.claimed` and `projections.projected` that the program has.
   */
  after: SqlFragment;
}>;

/** The uniqueness claim a create owes. */
export type RecordedNodeCreateClaim = Pick<
  NodeInsertClaim,
  "axis" | "constraintName" | "key"
>;

export type RecordedNodeCreateInput = Readonly<{
  params: InsertNodeParams;
  schemaFence: SchemaWriteFenceParams;
  historyId: string;
  /** Present exactly when `program.claim` is. */
  claim: RecordedNodeCreateClaim | undefined;
  /** As many as `program.projections` names. The id must be a generated one. */
  projections: readonly NodeInsertProjection[];
  program: RecordedWriteProgram;
}>;

/** Creates under one revision, all of which are written or none. */
export type RecordedNodeBatchCreateInput = Readonly<{
  /** One or more, no two with one kind and id. */
  creates: readonly Readonly<{ params: InsertNodeParams; historyId: string }>[];
  schemaFence: SchemaWriteFenceParams;
  program: RecordedWriteProgram;
}>;

export type RecordedEdgeCreateInput = Readonly<{
  params: InsertEdgeParams;
  schemaFence: SchemaWriteFenceParams;
  historyId: string;
  program: RecordedWriteProgram;
}>;

/** A replacement of the props of the live row the update was planned from. */
export type RecordedNodeUpdateParams = Readonly<
  Pick<UpdateNodeParams, "graphId" | "kind" | "id" | "props"> &
    Required<Pick<UpdateNodeParams, "expectedVersion" | "expectedProps">>
>;

export type RecordedNodeUpdateInput = Readonly<{
  params: RecordedNodeUpdateParams;
  schemaFence: SchemaWriteFenceParams;
  historyId: string;
  /** As many as `program.projections` names. */
  projections: readonly NodeInsertProjection[];
  program: RecordedWriteProgram;
}>;

/** A change of the live edge it was planned from: its props, or its deletion. */
export type RecordedEdgeRevision =
  | (Readonly<{ action: "update" }> & AtomicEdgeResolvedUpdateEntry)
  | Readonly<{ action: "delete"; existing: EdgeRow }>;

export type RecordedEdgeUpdateInput = Readonly<{
  revision: RecordedEdgeRevision;
  schemaFence: SchemaWriteFenceParams;
  historyId: string;
  program: RecordedWriteProgram;
}>;

/**
 * The history half of a delete of nodes, which is two statements in one
 * transaction. Static SQL, whose placeholders are `constants` and, in `after`,
 * the delete's `timestamp`. See specs/NodeDelete.tla.
 */
export type RecordedNodeDeleteProgram = Readonly<{
  constants: Readonly<Record<string, string | number>>;
  /** As in {@link RecordedWriteProgram}, for the first statement. */
  fence: string;
  before: SqlFragment;
  admission: string;
  /**
   * What the backend names a relation of the second statement: the rows with
   * the delete's time among those it was asked for, with a `history_id` each.
   */
  deleted: string;
  /** Comma-separated `WITH` entries of the second statement, which read `deleted`. */
  after: SqlFragment;
}>;

/**
 * The most nodes one delete may name. The statements bind an id several times,
 * and an engine takes a limited number of values.
 */
export const RECORDED_NODE_DELETE_MAX = 5000;

export type RecordedNodeDeleteInput = Readonly<{
  graphId: string;
  kind: string;
  /** One to {@link RECORDED_NODE_DELETE_MAX} distinct ids, in code-point order. */
  deletes: readonly Readonly<{ id: string; historyId: string }>[];
  schemaFence: SchemaWriteFenceParams;
  program: RecordedNodeDeleteProgram;
}>;

/**
 * What a compare-and-set finds before it writes: the row that meets its
 * expectations with the props its patch gives it, or no such row. It is
 * undecided under a schema version that is no longer the active one, and when
 * the read needs more bind parameters than the backend allows.
 */
export type CompareAndSetRead =
  | Readonly<{ kind: "found"; existing: NodeRow; props: RowProps }>
  | Readonly<{ kind: "unmatched" }>
  | Readonly<{ kind: "undecided" }>;

export type RecordedWriteExecutor = Readonly<{
  /**
   * Whether a statement can succeed on this database, as far as earlier ones
   * showed. False spares a caller the attempt; the statement decides for itself.
   */
  isAvailable: () => boolean;
  /** These resolve to no row exactly when the statement declined, writing nothing. */
  createNode: (input: RecordedNodeCreateInput) => Promise<NodeRow | undefined>;
  /** The rows in any order. */
  createNodes: (
    input: RecordedNodeBatchCreateInput,
  ) => Promise<readonly NodeRow[] | undefined>;
  /**
   * Soft-deletes the live nodes among those named, with their uniqueness
   * claims, and resolves to their number. It declines, too, when a live edge
   * names one of them.
   */
  deleteNodes: (input: RecordedNodeDeleteInput) => Promise<number | undefined>;
  createEdge: (input: RecordedEdgeCreateInput) => Promise<EdgeRow | undefined>;
  /** Reads for a compare-and-set, by the predicates and the patch of its write. */
  readCompareAndSet: (
    params: CompareAndSetNodeParams,
    schemaFence: SchemaWriteFenceParams,
  ) => Promise<CompareAndSetRead>;
  reviseNode: (input: RecordedNodeUpdateInput) => Promise<NodeRow | undefined>;
  reviseEdge: (input: RecordedEdgeUpdateInput) => Promise<EdgeRow | undefined>;
}>;

const EXECUTORS = nativeTransactionRegistry.recordedWriteExecutors;

/** @internal Called only by bundled factories, for the root they return. */
export function registerRecordedWrite(
  root: object,
  executor: RecordedWriteExecutor,
): void {
  EXECUTORS.set(root, executor);
}

/** @internal For a bundled factory that wraps its root to manage its client. */
export function carryRecordedWrite(managed: object, root: object): void {
  const executor = EXECUTORS.get(root);
  if (executor !== undefined) EXECUTORS.set(managed, executor);
}

/** The executor of this exact root, when its engine has one. */
export function recordedWriteExecutor(
  target: object,
): RecordedWriteExecutor | undefined {
  return EXECUTORS.get(target);
}
