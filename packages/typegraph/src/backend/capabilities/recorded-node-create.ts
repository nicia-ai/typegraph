/**
 * A node create that commits itself and its history in one statement.
 *
 * The Store owns what a recorded commit writes and which locks it takes; the
 * backend owns the node insert. The Store hands its half over as a program:
 * the relations to compute before the insert, the one the insert draws its row
 * from, and the relations that read the inserted row. The backend places its
 * insert between them, and inserts nothing when the id is taken.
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
  InsertNodeParams,
  NodeRow,
  SchemaWriteFenceParams,
} from "../types";

/** The values a program's named placeholders stand for beside its constants. */
export type RecordedNodeCreateValues = Readonly<{
  /** The kind and id of the node to insert. */
  kind: string;
  id: string;
  /** The instant the insert stamps the row with. */
  timestamp: string;
  historyId: string;
}>;

/**
 * Static SQL: every bound value is a placeholder, named in `constants` or in
 * {@link RecordedNodeCreateValues}.
 */
export type RecordedNodeCreateProgram = Readonly<{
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
  /** Comma-separated `WITH` entries, which read `inserted`. */
  after: SqlFragment;
}>;

export type RecordedNodeCreateInput = Readonly<{
  params: InsertNodeParams;
  schemaFence: SchemaWriteFenceParams;
  historyId: string;
  program: RecordedNodeCreateProgram;
}>;

export type RecordedNodeCreateExecutor = Readonly<{
  /**
   * Whether a statement can succeed on this database, as far as earlier ones
   * showed. False spares a caller the attempt; the statement decides for itself.
   */
  isAvailable: () => boolean;
  /** Resolves to no row exactly when the statement declined, writing nothing. */
  create: (input: RecordedNodeCreateInput) => Promise<NodeRow | undefined>;
}>;

const EXECUTORS = nativeTransactionRegistry.recordedNodeCreateExecutors;

/** @internal Called only by bundled factories, for the root they return. */
export function registerRecordedNodeCreate(
  root: object,
  executor: RecordedNodeCreateExecutor,
): void {
  EXECUTORS.set(root, executor);
}

/** @internal For a bundled factory that wraps its root to manage its client. */
export function carryRecordedNodeCreate(managed: object, root: object): void {
  const executor = EXECUTORS.get(root);
  if (executor !== undefined) EXECUTORS.set(managed, executor);
}

/** The executor of this exact root, when its engine has one. */
export function recordedNodeCreateExecutor(
  target: object,
): RecordedNodeCreateExecutor | undefined {
  return EXECUTORS.get(target);
}
