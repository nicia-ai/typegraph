import { type RecordedTimeOwnership } from "../backend/capabilities/recorded-time-ownership";
import { type StatementSource } from "../backend/statements";
import { type GraphBackend, type TransactionBackend } from "../backend/types";
import { type GraphDef } from "../core/define-graph";
import { type ReadCoordinate } from "../core/temporal";
import { type SqlSchema } from "../query/compiler/schema";
import { type KindRegistry } from "../registry/kind-registry";
import { type PlainNodeRef } from "./sql-target";
import { type IdentityNode } from "./types";

export type IdentityServiceContext<G extends GraphDef> = Readonly<{
  graph: G;
  graphId: string;
  schemaVersion: number | undefined;
  registry: KindRegistry;
  /**
   * The handle attached to the service context: read before entering an
   * operation for capability checks (`createIdentityReadFacade` checks
   * `capabilities.windowFunctions`) rather than as a statement target.
   * `runIdentityMutation` opens write frames on its explicit `entry`, never
   * from `ctx.backend`; statements run against {@link IdentityTarget}.
   */
  backend: GraphBackend | TransactionBackend;
  schema: SqlSchema;
  /** Whether TypeGraph itself captures recorded history — and so keeps the identity transition log. */
  historyEnabled: boolean;
  /** Who owns recorded time; names the reason a replay-family refusal gives when {@link historyEnabled} is false. */
  recordedTimeOwnership: RecordedTimeOwnership;
  revisionTrackingEnabled: boolean;
  sameIdAcrossKinds: "fold" | "ignore";
  coordinate?: ReadCoordinate;
  loadNodes: (
    references: readonly PlainNodeRef[],
    coordinate?: ReadCoordinate,
  ) => Promise<readonly (IdentityNode<G> | undefined)[]>;
}>;

/**
 * The context ONE identity call runs under: {@link IdentityServiceContext}
 * whose `backend` is the statement source that call's statements go through
 * and whose `loadNodes` reads through that same target. Built per call, after
 * the call's refusals, from the call's statement target; never retained past
 * it.
 *
 * {@link IdentityServiceContext} keeps its shape (pinned in
 * `operation-scope-ratchet`), while call-scoped identity helpers take this
 * type so `ctx.backend` carries a {@link StatementSource}.
 */
export type IdentityCallContext<G extends GraphDef> = Omit<
  IdentityServiceContext<G>,
  "backend"
> &
  Readonly<{ backend: StatementSource }>;

export type IdentityTransferAssertion = Readonly<{
  id: string;
  relation: "same" | "different";
  a: PlainNodeRef;
  b: PlainNodeRef;
  validFrom: string;
  validTo?: string | undefined;
  endedBy?: PlainNodeRef | undefined;
}>;

export type IdentityImportSummary = Readonly<{
  created: number;
  skipped: number;
}>;

export type IdentityInterchangeReadOptions = Readonly<{
  nodeKinds?: readonly string[];
  includeDeleted?: boolean;
}>;

export type IdentityAssertionPageOptions = IdentityInterchangeReadOptions &
  Readonly<{
    /** Exclusive assertion-id cursor. */
    after?: string;
    limit: number;
  }>;

export type IdentityAssertionPage = Readonly<{
  assertions: readonly IdentityTransferAssertion[];
  /** Cursor of the last database row scanned, including filtered-out rows. */
  nextAfter?: string;
  /** Whether the database returned fewer rows than the requested scan limit. */
  done: boolean;
}>;
