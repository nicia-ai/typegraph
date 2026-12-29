/**
 * A node or edge create that commits itself and its history in one statement.
 *
 * The Store owns what a recorded commit writes and which locks it takes; the
 * backend owns the insert. The Store hands its half over as a program:
 * the relations to compute before the insert, the one the insert draws its row
 * from, and the relations that read the inserted row. The backend places its
 * insert between them, and inserts nothing when the id is taken or an edge's
 * endpoint is not live.
 *
 * Only the exact root a bundled factory returned carries an executor, for the
 * reason `isBundledRootAutocommitEligible` gives: the statement commits
 * itself, so a wrapper must not be able to add work around it unseen.
 *
 * Specified by specs/RecordedAutocommit.tla.
 */
import type { SqlFragment } from "../../query/sql-fragment";
import { nativeTransactionRegistry } from "../native-transaction-registry";
import type {
  EdgeRow,
  InsertEdgeParams,
  InsertNodeParams,
  NodeInsertClaim,
  NodeInsertProjection,
  NodeRow,
  SchemaWriteFenceParams,
} from "../types";

/** The values a program's named placeholders stand for beside its constants. */
export type RecordedCreateValues = Readonly<{
  /** The kind and id of the row to insert. */
  kind: string;
  id: string;
  /** The instant the insert stamps the row with. */
  timestamp: string;
  historyId: string;
}>;

/** What the backend names the relations of a uniqueness claim. */
export type RecordedCreateClaimRelations = Readonly<{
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
export type RecordedCreateProjectionRelations = Readonly<{
  /** One for each projection of the create, in its order. */
  written: readonly string[];
  /**
   * The row the projections were drawn from, once all of them are written.
   * `after` reads it, so an index is maintained before the clock is locked.
   */
  projected: string;
}>;

/**
 * Static SQL: every bound value is a placeholder, named in `constants` or in
 * {@link RecordedCreateValues}.
 */
export type RecordedCreateProgram = Readonly<{
  /** Names the program's text. Two programs share a key only if they share it. */
  key: string;
  constants: Readonly<Record<string, string | number>>;
  /** What the backend names the relation with one row while its schema fence holds. */
  fence: string;
  /** Comma-separated `WITH` entries, which read `fence`. */
  before: SqlFragment;
  /** The entry of `before` with one row when the create may write, else none. */
  admission: string;
  /** What the backend names the relation holding the row it inserted. */
  inserted: string;
  /** Present in the program of a create that owes a uniqueness claim. */
  claim: RecordedCreateClaimRelations | undefined;
  /** Present in the program of a create that owes projections. */
  projections: RecordedCreateProjectionRelations | undefined;
  /**
   * Comma-separated `WITH` entries, which read `inserted` and the last of it,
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
  program: RecordedCreateProgram;
}>;

export type RecordedEdgeCreateInput = Readonly<{
  params: InsertEdgeParams;
  schemaFence: SchemaWriteFenceParams;
  historyId: string;
  program: RecordedCreateProgram;
}>;

export type RecordedCreateExecutor = Readonly<{
  /**
   * Whether a statement can succeed on this database, as far as earlier ones
   * showed. False spares a caller the attempt; the statement decides for itself.
   */
  isAvailable: () => boolean;
  /** These resolve to no row exactly when the statement declined, writing nothing. */
  createNode: (input: RecordedNodeCreateInput) => Promise<NodeRow | undefined>;
  createEdge: (input: RecordedEdgeCreateInput) => Promise<EdgeRow | undefined>;
}>;

const EXECUTORS = nativeTransactionRegistry.recordedCreateExecutors;

/** @internal Called only by bundled factories, for the root they return. */
export function registerRecordedCreate(
  root: object,
  executor: RecordedCreateExecutor,
): void {
  EXECUTORS.set(root, executor);
}

/** @internal For a bundled factory that wraps its root to manage its client. */
export function carryRecordedCreate(managed: object, root: object): void {
  const executor = EXECUTORS.get(root);
  if (executor !== undefined) EXECUTORS.set(managed, executor);
}

/** The executor of this exact root, when its engine has one. */
export function recordedCreateExecutor(
  target: object,
): RecordedCreateExecutor | undefined {
  return EXECUTORS.get(target);
}
