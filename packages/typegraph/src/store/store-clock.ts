import type { RecordedTimeSession } from "../backend/capabilities/recorded-time";
import { requireRecordedTime } from "../backend/capabilities/recorded-time";
import { gatewaySessionBackend } from "../backend/transaction-gateway";
import type { OptionalTransactionExecution } from "../backend/types";
import type { GraphDef } from "../core/define-graph";
import {
  createEngineRecordedInstant,
  type RecordedInstant,
} from "../core/temporal";
import { ConfigurationError } from "../errors";
import {
  type GraphAllocationOwnerRead,
  readGraphAllocationOwnerSession,
} from "./allocation-owner";
import type { StatementBackend } from "./operation-scope";
import type { RecordedAnchorLogContext } from "./recorded-anchor-log";
import {
  ensureRevisionOrigin,
  type RecordedFlushInstants,
  withRecordedRelationsPrecondition,
} from "./recorded-capture";
import { graphId, sqlSchema } from "./store-introspect";
import type { StoreState } from "./store-state";

export function recordedAnchorLogContext<
  G extends GraphDef,
  TNativeTransaction,
>(state: StoreState<G, TNativeTransaction>): RecordedAnchorLogContext {
  return {
    backend: state.baseBackend,
    schema: sqlSchema(state),
    graphId: graphId(state),
    captureEnabled: state.captureEnabled,
  };
}

/**
 * Reads `session`'s own recorded-time revision and mints the `e1:`
 * {@link RecordedInstant} for it — the ONE place that calls
 * `recordedTime.revisionNow`, consulted by {@link recordedNow} and
 * {@link revisionNow} (both on the root backend, so they read the current
 * COMMITTED revision) and by the two transaction-commit sites that stamp
 * `TransactionReceipt.recorded` (on the still-open committing transaction
 * handle, so they read that transaction's PENDING revision — see
 * `EngineRecordedTimeMembers.revisionNow`'s own doc comment for why that
 * is the correct value to stamp into a receipt). One owner for "what
 * instant does this transaction get," beside `flush()`'s own
 * TypeGraph-capture answer.
 */
export async function engineRecordedInstant<
  G extends GraphDef,
  TNativeTransaction,
>(
  state: StoreState<G, TNativeTransaction>,
  session: RecordedTimeSession,
): Promise<RecordedInstant> {
  const recordedTime = requireRecordedTime(
    state.baseBackend,
    "engine-native recorded time",
  );
  // The engine answers for the session object it is handed: the session
  // backend itself, never a write-gateway layer over it.
  const revision = await recordedTime.revisionNow(
    gatewaySessionBackend(session),
  );
  return createEngineRecordedInstant(revision.revision, revision.recordedAt);
}

/**
 * The engine-native counterpart to a capture flush's
 * {@link RecordedFlushInstants}: one entry, for this store's one graph.
 * The ONE owner of that shape on this path, called by both transaction
 * sites that stamp `TransactionReceipt.recorded` under engine-native
 * ownership, so neither can spell the map differently from the other.
 * `identityTransitions` is a measured `0`: the identity transition log is
 * written only by a TypeGraph capture session's flush, and engine-native
 * ownership runs none.
 */
export async function engineRecordedFlushInstants<
  G extends GraphDef,
  TNativeTransaction,
>(
  state: StoreState<G, TNativeTransaction>,
  session: RecordedTimeSession,
): Promise<RecordedFlushInstants> {
  return new Map([
    [
      graphId(state),
      {
        recordedAt: await engineRecordedInstant(state, session),
        identityTransitions: 0,
      },
    ],
  ]);
}

/**
 * Returns the durable random namespace for this graph's revision clock. A
 * tracked base token combines it with {@link revisionNow}, preventing a
 * branch from one independent store from matching a coincident timestamp in
 * another store.
 *
 * Reads the origin row fresh on every call rather than caching it on this
 * `Store` instance: two `Store` objects can legitimately observe the same
 * graph (a second live `Store` opened over the same backend/graphId), and
 * only one of them runs `clear()`'s origin rotation at a time. A cached
 * copy on the OTHER instance would keep answering with the pre-rotation
 * nonce until that instance happened to be recreated — `computeBaseVersion`
 * would then mint a stale anchor from it, and every merge into that
 * instance would fail at commit for no reason visible to the caller.
 * `ensureRevisionOrigin`'s own `INSERT … ON CONFLICT DO NOTHING` already
 * makes concurrent first-time minting safe without a per-Store memo.
 *
 * @internal
 */
export async function ensureAllocationOrigin<
  G extends GraphDef,
  TNativeTransaction,
>(state: StoreState<G, TNativeTransaction>): Promise<string> {
  if (!state.revisionTrackingEnabled) {
    throw new ConfigurationError(
      "allocationOwner() requires revisionTracking: true or history: true.",
      { code: "ALLOCATION_OWNER_REQUIRES_TRACKING", graphId: graphId(state) },
    );
  }
  return ensureRevisionOrigin(
    state.baseBackend,
    state.recordedRevisionOrigins,
    sqlSchema(state),
    graphId(state),
  );
}

export async function readRecordedReadOwner<
  G extends GraphDef,
  TNativeTransaction,
>(
  state: StoreState<G, TNativeTransaction>,
  target: StatementBackend,
  execution?: OptionalTransactionExecution,
): Promise<GraphAllocationOwnerRead> {
  const binding = state.recordedReadBinding;
  if (binding?.kind === "external" && binding.owner !== undefined)
    return { owner: await binding.owner(target), sharesSnapshot: false };
  return withRecordedRelationsPrecondition(
    readGraphAllocationOwnerSession(
      target,
      binding?.schema ?? sqlSchema(state),
      graphId(state),
      execution ?? { mode: "sequential" },
    ),
    { dialect: state.backend.dialect, surface: "allocation-owner" },
  );
}
