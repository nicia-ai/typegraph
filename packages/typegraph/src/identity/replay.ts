/**
 * The replay algorithm: pairs every identity transition with the class
 * membership before and after it, reconstructed through the SAME historical
 * reader `asOfRecorded` reads use, at the SAME coordinate
 * (`recordedDiagonalCoordinate`): a step's `after` is what
 * `store.asOfRecorded(step.transition.recorded)` answers, under the graph's
 * current schema. See `historicalIdentityReconstructionCtes`
 * (historical-sql.ts), which every membership answer below is produced by,
 * through `loadHistoricalClasses` (service-read.ts). The transition log
 * itself supplies boundaries and explanations ONLY; it is never consulted for
 * membership.
 */
import { type GraphAllocationOwner } from "../core/allocation-owner";
import { type GraphDef } from "../core/define-graph";
import {
  createRecordedInstant,
  RECORDED_FIRST_REVISION,
  recordedDiagonalCoordinate,
  type RecordedInstant,
  recordedInstantOwner,
  recordedInstantRevision,
  recordedInstantWallTime,
  type RestoredRecordedInstant,
} from "../core/temporal";
import {
  IdentityReplayError,
  type IdentityTransitionLogOperation,
  ValidationError,
} from "../errors";
import { readGraphAllocationOwner } from "../store/allocation-owner";
import { type OperationEntry } from "../store/operation-scope";
import { hasPendingIdentityTransitionNotes } from "../store/recorded-capture";
import { groupBy } from "../utils/array";
import { requireDefined } from "../utils/presence";
import {
  readEverRecordedReferences,
  readIdentityEvidenceNeighbours,
} from "./lineage-evidence";
import { identityActiveKinds } from "./service-components";
import {
  type HistoricalClass,
  loadCurrentStructuralClasses,
  loadHistoricalClasses,
  publicNodeRef,
  refKey,
  registeredPlainRef,
} from "./service-read";
import {
  type IdentityCallContext,
  type IdentityServiceContext,
} from "./service-types";
import { type PlainNodeRef } from "./sql-target";
import {
  countRestoredIdentityTransitions,
  erasedTransitionCut,
  type IdentityDecisionProvenance,
  type IdentityTransitionCause,
  type IdentityTransitionCursor,
  type IdentityTransitionCut,
  type IdentityTransitionRetention,
  type IdentityTransitionRow,
  isRestoredTransitionRow,
  readIdentityTransitionRetention,
  readIdentityTransitions,
  requireIdentityTransitionLog,
  requireOwnedTransitionLogRevision,
  transitionClassRef,
  transitionPriorClassRef,
} from "./transition-log";
import {
  type IdentityAssertionId,
  type IdentityNodeReference,
  type IdentityNodeRefInput,
} from "./types";

/** Default and maximum boundary counts a single `replay` PAGE returns. */
export const IDENTITY_REPLAY_DEFAULT_LIMIT = 200;
export const IDENTITY_REPLAY_MAX_LIMIT = 2000;

/** A transition this graph's own history capture recorded. */
export type RecordedIdentityTransition<G extends GraphDef> = Readonly<{
  transitionId: string;
  cause: IdentityTransitionCause;
  recorded: RecordedInstant;
  validAt: string;
  class: IdentityNodeReference<G>;
  priorClass?: IdentityNodeReference<G> | undefined;
  assertionIds: readonly IdentityAssertionId[];
  decision?: IdentityDecisionProvenance | undefined;
  restored?: undefined;
}>;

/** What every transition carries whoever recorded it. */
type IdentityTransitionFields<G extends GraphDef> = Omit<
  RecordedIdentityTransition<G>,
  "recorded" | "restored"
>;

/**
 * A transition an ARCHIVAL RESTORE inserted into the graph being read, rather
 * than this graph's own history capture recording it — the public face of the
 * internal marker `isRestoredTransitionRow` reads. An audit surface uses it to
 * tell an imported explanation from a locally replayable event: `replay`
 * deliberately excludes every restored transition from `steps` (a restored
 * row's revision was minted by the SOURCE graph's clock and interleaves
 * arbitrarily with this graph's, so no before/after could be reconstructed for
 * it honestly), while `transitionsOf` returns it like any other.
 *
 * `recorded` is therefore a {@link RestoredRecordedInstant}, not a
 * {@link RecordedInstant}. `restored.at` is the destination graph's WALL
 * CLOCK at restore time: a restore records history, it does not relive it, so
 * it never advances this graph's recorded revision counter and there is no
 * revision on this graph's own axis to pair the timestamp with. The only
 * revision-shaped signal a restore leaves behind is the cut its archive
 * carried, on the source's axis (the `restored-retention-truncated`
 * completeness reason).
 */
export type RestoredIdentityTransition<G extends GraphDef> = Omit<
  RecordedIdentityTransition<G>,
  "recorded" | "restored"
> &
  Readonly<{
    recorded: RestoredRecordedInstant;
    restored: Readonly<{ at: string }>;
  }>;

/** One entry of a `transitionsOf` page; `restored` tells the two apart. */
export type IdentityTransition<G extends GraphDef> =
  RecordedIdentityTransition<G> | RestoredIdentityTransition<G>;

/**
 * One paired boundary from {@link identityReplay}. Its transition is always
 * one this graph recorded: `identityReplay` builds `steps` only from native
 * rows, because a restored row's revision is minted by the source graph's
 * clock and cannot be paired with a before/after reconstructed on THIS
 * graph's historical reader (see {@link RestoredIdentityTransition}).
 */
export type IdentityReplayStep<G extends GraphDef> = Readonly<{
  transition: RecordedIdentityTransition<G>;
  before: readonly IdentityNodeReference<G>[];
  after: readonly IdentityNodeReference<G>[];
}>;

declare const TRANSITION_PAGE_CURSOR_BRAND: unique symbol;

/**
 * The continuation cursor a paged transition read hands back: it names the
 * first BOUNDARY the page did not include, and is `undefined` when the page
 * reached the end of the lineage. Pass it back as `options.cursor` to read the
 * next page; the boundary it names opens that page exactly once.
 *
 * A cursor is NOT a recorded instant. It is minted from one, including one a
 * restored row's SOURCE graph allocated (see {@link RestoredIdentityTransition}),
 * so it must never reach `store.asOfRecorded`, which anchors a historical read
 * on THIS graph's own recorded axis. To keep the two apart at runtime as well
 * as in the type system, its string form carries a prefix no recorded instant
 * has: `fromRecorded` / `toRecorded` refuse it, and `cursor` refuses a bare
 * recorded instant.
 *
 * A cursor is also bound to the reference whose lineage it pages, and to the
 * graph that minted it. A position in one reference's lineage says nothing
 * about another's, so a cursor handed to a read for a different reference is
 * refused rather than silently skipping every boundary of that reference
 * below the revision it names; a cursor another graph minted is refused by
 * the same ownership check `asOfRecorded` applies to an anchor, since its
 * revision is a position on that graph's axis, not this one's.
 */
export type TransitionPageCursor = string & {
  readonly [TRANSITION_PAGE_CURSOR_BRAND]: "TransitionPageCursor";
};

const TRANSITION_PAGE_CURSOR_PREFIX = "tpc1:";
const TRANSITION_PAGE_CURSOR_SEPARATOR = ":";

function transitionPageCursor(
  reference: PlainNodeRef,
  revision: number,
  recordedAt: string,
  owner: GraphAllocationOwner | undefined,
): TransitionPageCursor {
  // `encodeURIComponent` escapes the separator, so a kind or id containing it
  // can never shift where the instant begins.
  return [
    `${TRANSITION_PAGE_CURSOR_PREFIX}${encodeURIComponent(reference.kind)}`,
    encodeURIComponent(reference.id),
    createRecordedInstant(revision, recordedAt, owner),
  ].join(TRANSITION_PAGE_CURSOR_SEPARATOR) as TransitionPageCursor;
}

function isTransitionPageCursorShaped(value: string): boolean {
  return value.startsWith(TRANSITION_PAGE_CURSOR_PREFIX);
}

function invalidCursorError(message: string): ValidationError {
  return new ValidationError(
    `cursor must be a page cursor returned as nextCursor by a previous transitionsOf / replay page for the same reference. ${message}`,
    { issues: [{ path: "cursor", message }] },
  );
}

function decodeCursorReference(
  encodedKind: string,
  encodedId: string,
): PlainNodeRef {
  try {
    return {
      kind: decodeURIComponent(encodedKind),
      id: decodeURIComponent(encodedId),
    };
  } catch (error) {
    if (error instanceof URIError)
      throw invalidCursorError("Malformed transition page cursor.");
    throw error;
  }
}

/**
 * The revision a cursor names, for a read of `reference`'s lineage on the
 * graph `owner` identifies. Refuses anything that was not minted as a
 * cursor, a cursor minted for another reference, and one another graph
 * minted.
 */
function requireCursorRevision(
  cursor: string,
  reference: PlainNodeRef,
  owner: GraphAllocationOwner | undefined,
  graphId: string,
): number {
  if (!isTransitionPageCursorShaped(cursor))
    throw invalidCursorError(
      "Not a transition page cursor. A recorded instant belongs in fromRecorded / toRecorded.",
    );
  const body = cursor.slice(TRANSITION_PAGE_CURSOR_PREFIX.length);
  const kindEnd = body.indexOf(TRANSITION_PAGE_CURSOR_SEPARATOR);
  const idEnd = body.indexOf(TRANSITION_PAGE_CURSOR_SEPARATOR, kindEnd + 1);
  if (kindEnd === -1 || idEnd === -1)
    throw invalidCursorError("Malformed transition page cursor.");
  const cursorReference = decodeCursorReference(
    body.slice(0, kindEnd),
    body.slice(kindEnd + 1, idEnd),
  );
  if (refKey(cursorReference) !== refKey(reference))
    throw invalidCursorError(
      `This cursor pages the lineage of ${cursorReference.kind}/${cursorReference.id}, not ${reference.kind}/${reference.id}.`,
    );
  return requireOwnedTransitionLogRevision(
    body.slice(idEnd + 1),
    "cursor",
    owner,
    graphId,
  );
}

/**
 * A window bound is a recorded instant this graph allocated; a page cursor
 * handed to one is a misuse with a specific remedy.
 */
function requireWindowRevision(
  value: string,
  surface: "fromRecorded" | "toRecorded",
  owner: GraphAllocationOwner | undefined,
  graphId: string,
): number {
  if (isTransitionPageCursorShaped(value))
    throw new ValidationError(
      `${surface} must be a recorded instant, not a page cursor.`,
      {
        issues: [
          {
            path: surface,
            message:
              "Got a transition page cursor. Pass nextCursor as options.cursor.",
          },
        ],
      },
    );
  return requireOwnedTransitionLogRevision(value, surface, owner, graphId);
}

/**
 * One reason a `transitionsOf` / `replay` page is not the whole answer for
 * the reference it was asked about. Several can hold at once.
 *
 * - `more-pages`: `limit` capped the page; `nextCursor` reads the next one.
 * - `retention-truncated`: a prune removed this graph's own history below
 *   `before`, and the requested range reaches below it. `before` is the
 *   instant the prune was made at, so passing it as `fromRecorded` reads the
 *   range the prune left whole.
 * - `restored-retention-truncated`: an archival restore brought in a log the
 *   source graph had already pruned below `before`, and the requested range
 *   reaches below it. `before` is on the SOURCE graph's axis, typed
 *   {@link RestoredRecordedInstant} like a restored row's `recorded`, and is
 *   compared against the range by raw revision, the same comparison the
 *   window applies to restored rows. Graph-wide, like the source graph's own
 *   watermark: the restore cannot say which lineages the source pruned.
 * - `erased`: `store.erase()` removed recorded history up to `floor`, and the
 *   requested range does not start after it. The removed assertions and log
 *   entries are missing from the page, and members that only an erased node
 *   linked are shown apart. Graph-wide: nothing says which lineages an erased
 *   node was part of. A range that starts after `floor` is whole.
 * - `unattributed-restored`: the graph holds `count` transitions an archival
 *   restore brought in that lineage discovery could neither tie to the
 *   reference nor rule out. Discovery follows this graph's own recorded
 *   evidence, and a restore carries none for what happened on the source
 *   graph before the archive was taken, so a member that had already left its
 *   class there cannot be traced to the restored rows that explain it. The
 *   count is graph-wide, so it is the same on every page.
 * - `uncaptured-members`: `count` members of the reference's CURRENT class
 *   (of more than one member) arrived through writes history capture did not
 *   see: changes committed before `history: true` was enabled, or writes that
 *   bypassed capture. Either the member's node has no recorded version or no
 *   recorded evidence ties it to the reference, so the log cannot explain
 *   how it joined, and transitions that involved it can be missing from the
 *   page. The count is about the current class, so it is the same on every
 *   page. Not reported alongside `pending-transaction-notes`, whose
 *   uncommitted changes capture has not recorded yet either.
 * - `restored-not-reconstructed` (`replay` only): `count` restored
 *   transitions on this page belong to the lineage but are not `steps`,
 *   because no before/after can be reconstructed on this graph for a
 *   revision the source graph allocated. `transitionsOf` returns them.
 * - `pending-transaction-notes` (`tx.identity` only): the transaction this
 *   read runs in has made identity changes to this graph whose transitions
 *   are buffered until it commits, so the log this read answers from does
 *   not hold them yet. Graph-wide: it does not say whether those changes
 *   touched this reference's lineage.
 */
export type IdentityHistoryIncompleteReason =
  | Readonly<{ reason: "more-pages"; nextCursor: TransitionPageCursor }>
  | Readonly<{ reason: "retention-truncated"; before: RecordedInstant }>
  | Readonly<{
      reason: "restored-retention-truncated";
      before: RestoredRecordedInstant;
    }>
  | Readonly<{ reason: "erased"; floor: RecordedInstant }>
  | Readonly<{ reason: "unattributed-restored"; count: number }>
  | Readonly<{ reason: "uncaptured-members"; count: number }>
  | Readonly<{ reason: "restored-not-reconstructed"; count: number }>
  | Readonly<{ reason: "pending-transaction-notes" }>;

/**
 * Whether a `transitionsOf` / `replay` page is the whole answer the
 * transition log can give: the one place to check before treating a short or
 * empty page as "nothing else happened". The log holds only what history
 * capture saw. `uncaptured-members` reports the current members it never
 * saw; a change made before capture was enabled that the current class no
 * longer shows, or that involved a node before capture first recorded it,
 * leaves nothing to detect. Every step is reconstructed under the graph's current schema
 * whatever this says; that is a property of replay, not of a page.
 */
export type IdentityHistoryCompleteness =
  | Readonly<{ status: "complete" }>
  | Readonly<{
      status: "partial";
      reasons: readonly IdentityHistoryIncompleteReason[];
    }>;

export type IdentityReplay<G extends GraphDef> = Readonly<{
  steps: readonly IdentityReplayStep<G>[];
  /**
   * Set when `limit` capped this page; pass it as `cursor` for the next one.
   * Addresses the TRANSITION LOG only — like
   * {@link RestoredIdentityTransition}'s `recorded`, this can name a revision a
   * restored row's SOURCE graph allocated, not this graph. Never pass it to
   * `store.asOfRecorded`; pass it only as `cursor`.
   */
  nextCursor?: TransitionPageCursor | undefined;
  completeness: IdentityHistoryCompleteness;
}>;

/** One page of {@link identityTransitionsOf}'s answer. */
export type IdentityTransitionHistory<G extends GraphDef> = Readonly<{
  transitions: readonly IdentityTransition<G>[];
  /**
   * Set when `limit` capped this page; pass it as `cursor` for the next one.
   * Addresses the TRANSITION LOG only — like
   * {@link RestoredIdentityTransition}'s `recorded`, this can name a revision a
   * restored row's SOURCE graph allocated, not this graph. Never pass it to
   * `store.asOfRecorded`; pass it only as `cursor`.
   */
  nextCursor?: TransitionPageCursor | undefined;
  completeness: IdentityHistoryCompleteness;
}>;

/**
 * `fromRecorded` / `toRecorded` bound the recorded window (inclusive). Each
 * must be an instant this graph allocated, checked by the ownership rule
 * `asOfRecorded` applies; a restored row's `recorded`, another graph's
 * instant, or a legacy unowned one is refused.
 * `cursor` continues a paged read from the `nextCursor` a previous page
 * returned. The cursor is a position within the windowed lineage, so it
 * composes with the window by intersection: the page starts at the later of
 * `fromRecorded` and the cursor, and ends at `toRecorded`. A cursor combined
 * with a different window than the one it came from is therefore well
 * defined, never an error.
 */
export type IdentityReplayOptions = Readonly<{
  fromRecorded?: RecordedInstant | undefined;
  toRecorded?: RecordedInstant | undefined;
  cursor?: TransitionPageCursor | undefined;
  limit?: number | undefined;
}>;

function transitionFields<G extends GraphDef>(
  row: IdentityTransitionRow,
): IdentityTransitionFields<G> {
  const priorClassRef = transitionPriorClassRef(row);
  return {
    transitionId: row.transition_id,
    cause: row.cause,
    validAt: row.valid_at,
    class: publicNodeRef<G>(transitionClassRef(row)),
    priorClass:
      priorClassRef === undefined ? undefined : publicNodeRef<G>(priorClassRef),
    assertionIds: row.assertion_ids as readonly IdentityAssertionId[],
    decision: row.decision,
  };
}

/**
 * A native row's instant, bound to this graph's allocation owner so a read
 * anchored on it is authorized.
 */
function recordedTransition<G extends GraphDef>(
  row: IdentityTransitionRow,
  owner: GraphAllocationOwner | undefined,
): RecordedIdentityTransition<G> {
  return {
    ...transitionFields<G>(row),
    recorded: createRecordedInstant(
      row.recorded_revision,
      row.recorded_at,
      owner,
    ),
  };
}

/**
 * A position on a SOURCE graph's recorded axis, in the unowned form no
 * historical read on this graph accepts.
 */
function restoredRecordedInstant(
  revision: number,
  recordedAt: string,
): RestoredRecordedInstant {
  return createRecordedInstant(
    revision,
    recordedAt,
  ) as string as RestoredRecordedInstant;
}

function publicTransition<G extends GraphDef>(
  row: IdentityTransitionRow,
  owner: GraphAllocationOwner | undefined,
): IdentityTransition<G> {
  if (!isRestoredTransitionRow(row)) return recordedTransition<G>(row, owner);
  return {
    ...transitionFields<G>(row),
    recorded: restoredRecordedInstant(row.recorded_revision, row.recorded_at),
    restored: { at: row.restored_at },
  };
}

/**
 * Resolves `ref`'s CURRENT class (one closure probe), canonical first. The
 * canonical is one of the seeds of the lineage WALK (see
 * {@link lineageWalkStart}) — never the historical reconstruction.
 * Every transition note names the class canonical — never an arbitrary
 * member — as its `class` / `priorClass` columns, so `walkClassLineage` must
 * be seeded from the canonical, not from `ref` itself: in a k-member class,
 * k-1 members are non-canonical and no note ever names them, so seeding the
 * walk with one of them finds nothing.
 *
 * `reconstructAt`, by contrast, keeps reconstructing against the CALLER's
 * original `ref` throughout `identityReplay` — never this resolved canonical.
 * The canonical is a label that can itself postdate part of the walked
 * lineage (the member that ends up canonical need not be the oldest one), so
 * reconstructing at an early boundary through it can ask about a node that
 * did not exist yet and get back an empty class where the caller's own `ref`
 * already had one. `historicalIdentityReconstructionCtes` resolves the same
 * class from any live member, canonical or not, so anchoring on the ORIGINAL
 * `ref` — which is guaranteed to exist for every boundary the walk from its
 * own canonical discovers — is both correct and what the brute-force
 * oracle (`store.asOfRecorded(r).identity.membersOf(seed)`, using that same
 * original `ref`) is checked against.
 */
async function currentClassMembers<G extends GraphDef>(
  ctx: IdentityCallContext<G>,
  ref: PlainNodeRef,
): Promise<readonly PlainNodeRef[]> {
  const classes = await loadCurrentStructuralClasses(
    ctx.backend,
    ctx.schema,
    ctx.graphId,
    [ref],
  );
  return requireDefined(classes.get(refKey(ref)));
}

/**
 * Every reference `ref` was ever tied to by recorded identity evidence — the
 * fixed point of {@link readIdentityEvidenceNeighbours} from `ref` itself.
 *
 * This is what makes a DEPARTED member's lineage discoverable. Once a member
 * leaves its class its current canonical is itself, and its own departure is
 * noted against the surviving class's canonical (`diffClosureTransitions`'s
 * "absent from the new state" branch), so {@link currentClassMembers}'s canonical
 * alone seeds a walk that matches nothing. The evidence that once put the
 * member in the class still names it, and every canonical its classes ever
 * carried is reachable through that evidence, so seeding the walk with this
 * set reaches the notes the current closure can no longer point at.
 *
 * Bounded by the same ceiling as the walk it seeds, for the same reason: the
 * alternative to refusing is an unbounded read.
 */
async function everConnectedReferences<G extends GraphDef>(
  ctx: IdentityCallContext<G>,
  ref: PlainNodeRef,
): Promise<readonly PlainNodeRef[]> {
  const connected = new Map<string, PlainNodeRef>([[refKey(ref), ref]]);
  let frontier: readonly PlainNodeRef[] = [ref];
  while (frontier.length > 0) {
    const neighbours = await readIdentityEvidenceNeighbours(
      ctx.backend,
      ctx.schema,
      ctx.graphId,
      frontier,
      ctx.sameIdAcrossKinds,
    );
    const discovered = new Map<string, PlainNodeRef>();
    for (const neighbour of neighbours) {
      const key = refKey(neighbour);
      if (!connected.has(key)) discovered.set(key, neighbour);
    }
    for (const [key, neighbour] of discovered) connected.set(key, neighbour);
    if (connected.size > IDENTITY_REPLAY_WALK_ROW_CEILING) {
      throw identityReplayWalkIncompleteError(IDENTITY_REPLAY_WALK_ROW_CEILING);
    }
    frontier = [...discovered.values()];
  }
  return [...connected.values()];
}

type LineageWalkStart = Readonly<{
  seeds: readonly PlainNodeRef[];
  uncapturedMembers: number;
}>;

/**
 * Where the lineage walk begins: `ref`'s current class canonical (see
 * {@link currentClassMembers}) together with everything recorded evidence
 * ever tied `ref` to (see {@link everConnectedReferences}). The ONE owner of
 * "where does a lineage walk begin", so `transitionsOf` and `replay` cannot
 * discover different lineages for the same reference.
 *
 * It also counts the current class members history capture has no record
 * of ({@link uncapturedClassMembers}).
 */
async function lineageWalkStart<G extends GraphDef>(
  ctx: IdentityCallContext<G>,
  ref: PlainNodeRef,
): Promise<LineageWalkStart> {
  const members = await currentClassMembers(ctx, ref);
  const connected = await everConnectedReferences(ctx, ref);
  return {
    seeds: [requireDefined(members[0]), ...connected],
    uncapturedMembers: await uncapturedClassMembers(ctx, members, connected),
  };
}

/**
 * How many members of a class of more than one member history capture has
 * no record of (`0` when it has a record of all of them, and for a singleton,
 * whose membership needs no explaining).
 *
 * A member is unrecorded when its node has no recorded version, so the
 * historical reader that decides which transitions belong to the reference
 * cannot place it in any class, or when no recorded evidence connects it to
 * the reference. Every member of a class is tied to every other by `same`
 * assertions and same-id peers; capture records each of those it sees, and
 * {@link everConnectedReferences} follows every recorded one, so a member it
 * does not reach joined through evidence capture never saw. Either way the
 * member arrived through a write capture did not see: one committed before
 * `history: true` was enabled, or one that bypassed capture.
 */
async function uncapturedClassMembers<G extends GraphDef>(
  ctx: IdentityCallContext<G>,
  members: readonly PlainNodeRef[],
  connected: readonly PlainNodeRef[],
): Promise<number> {
  if (members.length < 2) return 0;
  const recorded = await readEverRecordedReferences(
    ctx.backend,
    ctx.schema,
    ctx.graphId,
    members,
  );
  const recordedKeys = new Set(recorded.map((member) => refKey(member)));
  const connectedKeys = new Set(
    connected.map((reference) => refKey(reference)),
  );
  return members.filter(
    (member) =>
      !recordedKeys.has(refKey(member)) || !connectedKeys.has(refKey(member)),
  ).length;
}

/**
 * How many restored transitions the walk could neither attribute to the
 * lineage nor rule out of it (`0` when there are none).
 *
 * A restored row names class canonicals on the SOURCE graph's timeline. The
 * evidence the walk is seeded from is this graph's own recorded relations,
 * which hold nothing about what happened on the source before the restore, so
 * a restored row the walk did not reach may still belong to this reference —
 * a member that had already left its class when the archive was taken leaves
 * no trace here to find it by. That cannot be told apart from a row that is
 * simply about another class, so it is reported rather than silently omitted.
 */
async function unattributedRestoredTransitions<G extends GraphDef>(
  ctx: IdentityCallContext<G>,
  discovered: readonly IdentityTransitionRow[],
): Promise<number> {
  const restored = await countRestoredIdentityTransitions(
    ctx.backend,
    ctx.schema,
    ctx.graphId,
  );
  const attributed = discovered.filter((row) =>
    isRestoredTransitionRow(row),
  ).length;
  return Math.max(restored - attributed, 0);
}

/**
 * Page size for each ROUND-TRIP the seed-lineage walk issues while reading
 * one round to exhaustion (see {@link walkClassLineage}): generous enough
 * that a typical lineage's round completes in a single page, but never the
 * caller's `limit`, which caps the PAGE assembled from the fully-converged
 * result below.
 */
const IDENTITY_REPLAY_WALK_PAGE_SIZE = 100_000;

/**
 * Safety backstop on the fixed-point walk's TOTAL accumulated row count,
 * across every round and every page within a round combined. This is not a
 * bound on any lineage's legitimate size — a real lineage, however large,
 * pages through {@link IDENTITY_REPLAY_WALK_PAGE_SIZE}-sized reads via the
 * `after` keyset cursor with no destructive remedy required, up to this
 * ceiling. Reached only by a pathologically large or corrupted transition
 * log, where the alternative is an unbounded read; see
 * `identityReplayWalkIncompleteError`.
 */
const IDENTITY_REPLAY_WALK_ROW_CEILING = 2_000_000;

/**
 * The fixed-point class-lineage walk: starting from
 * {@link lineageWalkStart}'s seeds, repeatedly reads every transition touching the
 * known set of class keys (forward AND reverse — a note's `class` or
 * `priorClass`), adding any newly discovered keys, until a round adds
 * nothing new.
 *
 * DISCOVERY IS UNBOUNDED BY THE CALLER'S WINDOW, deliberately: the seed set
 * has to reach every class name the node ever carried before any window can
 * be applied to the result. A class key enters the set only by appearing on
 * some note, and the note that names it can sit anywhere on the recorded
 * axis — typically ABOVE the requested window, since the walk starts from
 * the node's CURRENT canonical and works backwards through `priorClass`
 * hops. Scoping the read by the caller's `fromRecorded`/`toRecorded` cut
 * exactly those hops and silently returned an empty lineage for a window
 * whose transitions were sitting in the log: B and C merge at revision 1, A
 * joins and becomes canonical at revision 2, and a walk bounded at revision
 * 1 never sees the revision-2 note that would have taught it B's name.
 * `readIdentityTransitions` therefore takes no revision bounds at all
 * (transition-log.ts) — the window is applied once, by
 * {@link windowedRows}, to the converged result.
 *
 * DISCOVERY IS ALSO UNBOUNDED BY ROW COUNT, deliberately: each round pages
 * to exhaustion through `readIdentityTransitions`'s `after` keyset cursor
 * rather than capping at a fixed ceiling, so a class lineage with more rows
 * than any one page holds still converges correctly — it costs more round
 * trips, never an incomplete or refused read. Only
 * {@link IDENTITY_REPLAY_WALK_ROW_CEILING}, a backstop against a
 * pathologically large or corrupted log, can still refuse.
 */
async function walkClassLineage<G extends GraphDef>(
  ctx: IdentityCallContext<G>,
  walkSeeds: readonly PlainNodeRef[],
): Promise<readonly IdentityTransitionRow[]> {
  const seeds = new Map<string, PlainNodeRef>(
    walkSeeds.map((seed) => [refKey(seed), seed]),
  );
  let totalRowsRead = 0;
  for (;;) {
    const scopeReferences = [...seeds.values()];
    const roundRows: IdentityTransitionRow[] = [];
    let after: IdentityTransitionCursor | undefined;
    for (;;) {
      const page = await readIdentityTransitions(
        ctx.backend,
        ctx.schema,
        ctx.graphId,
        {
          classRefs: scopeReferences,
          limit: IDENTITY_REPLAY_WALK_PAGE_SIZE,
          ...(after === undefined ? {} : { after }),
        },
      );
      roundRows.push(...page);
      totalRowsRead += page.length;
      if (totalRowsRead > IDENTITY_REPLAY_WALK_ROW_CEILING) {
        throw identityReplayWalkIncompleteError(
          IDENTITY_REPLAY_WALK_ROW_CEILING,
        );
      }
      if (page.length < IDENTITY_REPLAY_WALK_PAGE_SIZE) break;
      const lastOfPage = requireDefined(page.at(-1));
      after = {
        recordedRevision: lastOfPage.recorded_revision,
        transitionId: lastOfPage.transition_id,
      };
    }
    let grew = false;
    for (const row of roundRows) {
      const classRef = transitionClassRef(row);
      const priorClassRef = transitionPriorClassRef(row);
      if (!seeds.has(refKey(classRef))) {
        seeds.set(refKey(classRef), classRef);
        grew = true;
      }
      if (priorClassRef !== undefined && !seeds.has(refKey(priorClassRef))) {
        seeds.set(refKey(priorClassRef), priorClassRef);
        grew = true;
      }
    }
    if (!grew) return roundRows;
  }
}

/**
 * How a reconstruction reads identity: under which same-id profile and over
 * which node kinds. The graph's CURRENT reading is what a recorded view uses;
 * {@link membershipReadings} adds the readings an earlier schema could have
 * used.
 */
type IdentityReading = Readonly<{
  sameIdAcrossKinds: "fold" | "ignore";
  kinds: ReadonlySet<string>;
}>;

function currentReading<G extends GraphDef>(
  ctx: IdentityCallContext<G>,
): IdentityReading {
  return {
    sameIdAcrossKinds: ctx.sameIdAcrossKinds,
    kinds: identityActiveKinds(ctx.registry),
  };
}

/**
 * Reconstructs the visible class membership of `seed` at `recordedAsOf`, on
 * the diagonal `store.asOfRecorded` reads: the anchor's revision, seen from
 * the valid instant the anchor carries. That shared coordinate
 * ({@link recordedDiagonalCoordinate}) is what makes a step's `after` and
 * `store.asOfRecorded(step.transition.recorded).identity.membersOf` one read,
 * and what keeps a step's answer fixed: a validity window that was still
 * open when the step was recorded stays open in the step, however long after
 * it lapses the replay is asked for.
 *
 * Unless a `reading` is given, the class is read under the graph's CURRENT
 * identity profile and node kinds, exactly as a recorded view is. A step
 * recorded before a `sameIdAcrossKinds` flip or a kind removal is therefore
 * shown as the current schema reads that revision, not as the schema then in
 * force did.
 */
async function reconstructAt<G extends GraphDef>(
  ctx: IdentityCallContext<G>,
  seed: PlainNodeRef,
  recordedAsOf: RecordedInstant,
  reading: IdentityReading = currentReading(ctx),
): Promise<HistoricalClass> {
  const classes = await loadHistoricalClasses(
    ctx.backend,
    ctx.schema,
    ctx.graphId,
    [seed],
    recordedDiagonalCoordinate(recordedAsOf),
    reading.sameIdAcrossKinds,
    reading.kinds,
  );
  return requireDefined(classes.get(refKey(seed)));
}

const NO_HISTORICAL_CLASS: HistoricalClass = {
  structural: [],
  visible: [],
  foldEligible: [],
};

/**
 * The membership immediately BEFORE the commit recorded at `boundary`: one
 * revision earlier, seen from the same valid instant, so the only thing that
 * differs between a step's `before` and `after` is that one commit. Nothing
 * was recorded before revision 1.
 */
async function reconstructBefore<G extends GraphDef>(
  ctx: IdentityCallContext<G>,
  seed: PlainNodeRef,
  boundary: RecordedInstant,
  reading?: IdentityReading,
): Promise<HistoricalClass> {
  const priorRevision = recordedInstantRevision(boundary) - 1;
  if (priorRevision < RECORDED_FIRST_REVISION) return NO_HISTORICAL_CLASS;
  return reconstructAt(
    ctx,
    seed,
    createRecordedInstant(
      priorRevision,
      recordedInstantWallTime(boundary),
      recordedInstantOwner(boundary),
    ),
    reading,
  );
}

/** `seed`'s class on either side of one native boundary. */
type BoundaryClasses = Readonly<{
  before: HistoricalClass;
  after: HistoricalClass;
}>;

/**
 * The readings a row's membership is judged under, current reading first.
 *
 * A note names a class under the schema in force when it was written, and a
 * kind drop or a same-id profile change is exactly what makes today's reading
 * unable to see that class: the dropped kind's members are not in it, and a
 * cross-kind pair is no longer one class. Judging such a note by today's
 * reading alone would discard the history that explains how the member got
 * where it is. The log itself says which schema changes touched this lineage,
 * so the readings are widened by exactly that: every kind a note names (not
 * only the registered ones), and, when a schema transition was noted, the
 * other same-id profile.
 */
function membershipReadings<G extends GraphDef>(
  ctx: IdentityCallContext<G>,
  lineage: readonly IdentityTransitionRow[],
): readonly IdentityReading[] {
  const current = currentReading(ctx);
  const namedKinds = new Set(current.kinds);
  for (const row of lineage) {
    namedKinds.add(row.class_kind);
    if (row.prior_class_kind !== undefined)
      namedKinds.add(row.prior_class_kind);
  }
  const profiles: readonly ("fold" | "ignore")[] =
    lineage.some((row) => row.cause === "schema-transition") ?
      ["fold", "ignore"]
    : [current.sameIdAcrossKinds];
  const widened = profiles
    .map((sameIdAcrossKinds) => ({ sameIdAcrossKinds, kinds: namedKinds }))
    .filter(
      (reading) =>
        reading.sameIdAcrossKinds !== current.sameIdAcrossKinds ||
        reading.kinds.size !== current.kinds.size,
    );
  return [current, ...widened];
}

/**
 * Whether a native transition row explains a change to the class `seed`
 * belonged to on either side of its boundary: its `class` or `priorClass`
 * canonical is a member of that class just before or at the boundary, under
 * any of the {@link membershipReadings}.
 *
 * The lineage walk reaches every class `seed`'s evidence ever touched,
 * including classes it has since left, so a row it finds is about `seed` only
 * while `seed` was in that class. Membership is the STRUCTURAL class (every
 * member the reconstruction reaches, visible or not), because a note names
 * its class's closure canonical, which can be a member whose own validity
 * window has not opened or has already closed at the boundary.
 */
function namesBoundaryClass(
  row: IdentityTransitionRow,
  members: ReadonlySet<string>,
): boolean {
  const priorClassRef = transitionPriorClassRef(row);
  return (
    members.has(refKey(transitionClassRef(row))) ||
    (priorClassRef !== undefined && members.has(refKey(priorClassRef)))
  );
}

/** Every reference `seed`'s class held on either side of a boundary under `reading`. */
async function structuralMembersAround<G extends GraphDef>(
  ctx: IdentityCallContext<G>,
  seed: PlainNodeRef,
  recordedAsOf: RecordedInstant,
  reading: IdentityReading,
): Promise<readonly PlainNodeRef[]> {
  const [before, after] = [
    await reconstructBefore(ctx, seed, recordedAsOf, reading),
    await reconstructAt(ctx, seed, recordedAsOf, reading),
  ];
  return [...before.structural, ...after.structural];
}

function invalidReplayLimitError(
  requirement: string,
  resolved: number,
): ValidationError {
  return new ValidationError(`replay limit must be ${requirement}.`, {
    issues: [{ path: "limit", message: `Got ${String(resolved)}.` }],
  });
}

/**
 * The typed refusal `walkClassLineage` throws when
 * {@link IDENTITY_REPLAY_WALK_ROW_CEILING} is exceeded. Exported (module
 * path only, not through a package barrel — mirrors how `readIdentityTransitions`
 * is imported "by module path directly" in transition-log.ts's own tests) so
 * a unit test can assert its `code`, `ceiling` detail, and suggestion string
 * directly, without constructing a lineage large enough to trigger it for
 * real.
 */
export function identityReplayWalkIncompleteError(
  ceiling: number,
): IdentityReplayError {
  return new IdentityReplayError(
    "Identity replay's lineage walk accumulated more transition rows than its internal safety ceiling allows, so completeness cannot be guaranteed.",
    { code: "IDENTITY_REPLAY_WALK_INCOMPLETE", ceiling },
    {
      suggestion:
        "Prune older transitions with pruneIdentityTransitions. Narrowing fromRecorded/toRecorded does not help: lineage discovery reads the whole log on purpose, so that a window can never hide the notes that name a class.",
    },
  );
}

/**
 * A page size must be a whole number of at least one. The lower bound is not
 * decoration: {@link pageBoundaries} cuts the page at `boundaries[limit]`, so
 * `limit: 0` would hand back an empty page whose `nextCursor` names the very
 * first boundary — re-issuing with that cursor returns the identical empty
 * page forever, and the documented `while (cursor !== undefined)` paging loop
 * never terminates. A fractional limit indexes past a boundary that is not
 * there and escapes as a bare `TypeError` from `requireDefined`.
 */
function resolveLimit(limit: number | undefined): number {
  const resolved = limit ?? IDENTITY_REPLAY_DEFAULT_LIMIT;
  if (!Number.isInteger(resolved) || resolved < 1)
    throw invalidReplayLimitError("an integer of at least 1", resolved);
  if (resolved > IDENTITY_REPLAY_MAX_LIMIT)
    throw invalidReplayLimitError(
      `at most ${String(IDENTITY_REPLAY_MAX_LIMIT)}`,
      resolved,
    );
  return resolved;
}

function laterRevision(
  left: number | undefined,
  right: number | undefined,
): number | undefined {
  if (left === undefined || right === undefined) return left ?? right;
  return Math.max(left, right);
}

/** The rows of each boundary (distinct recorded revision), ascending, each group in arrival order. */
function groupByBoundary(
  rows: readonly IdentityTransitionRow[],
): readonly (readonly IdentityTransitionRow[])[] {
  return [...groupBy(rows, (row) => row.recorded_revision).entries()]
    .toSorted(([left], [right]) => left - right)
    .map(([, group]) => group);
}

/** Applies the caller's recorded window to the fully-discovered lineage — the ONE place `fromRecorded`/`toRecorded` narrow anything, since discovery itself must stay unbounded (see {@link walkClassLineage}). */
function windowedRows(
  rows: readonly IdentityTransitionRow[],
  fromRevision: number | undefined,
  toRevision: number | undefined,
): readonly IdentityTransitionRow[] {
  return rows.filter(
    (row) =>
      (fromRevision === undefined || row.recorded_revision >= fromRevision) &&
      (toRevision === undefined || row.recorded_revision <= toRevision),
  );
}

/**
 * One boundary of a page: the rows kept at one recorded revision and, when any
 * of them is native, the seed's class on either side of it.
 */
type MemberBoundary = Readonly<{
  rows: readonly IdentityTransitionRow[];
  classes?: BoundaryClasses | undefined;
}>;

type MemberBoundaryPage = Readonly<{
  boundaries: readonly MemberBoundary[];
  nextCursor?: TransitionPageCursor | undefined;
}>;

/**
 * Keeps, of one boundary's rows, the ones that belong to `seed`'s own history:
 * a native row only while `seed` was a member of the class it names (see
 * {@link namesBoundaryClass}), and every restored row. A restored row names a
 * class on the SOURCE graph's timeline, which this graph cannot reconstruct,
 * so it stays governed by discovery alone and is reported through
 * `completeness` (`unattributed-restored`) when discovery cannot vouch for it.
 */
async function memberBoundary<G extends GraphDef>(
  ctx: IdentityCallContext<G>,
  seed: PlainNodeRef,
  readings: readonly IdentityReading[],
  rows: readonly IdentityTransitionRow[],
  owner: GraphAllocationOwner | undefined,
): Promise<MemberBoundary> {
  const firstNative = rows.find((row) => !isRestoredTransitionRow(row));
  if (firstNative === undefined) return { rows };
  // Every native row of one boundary was flushed by one commit and carries
  // its recorded instant.
  const recordedAsOf = createRecordedInstant(
    firstNative.recorded_revision,
    firstNative.recorded_at,
    owner,
  );
  const classes: BoundaryClasses = {
    before: await reconstructBefore(ctx, seed, recordedAsOf),
    after: await reconstructAt(ctx, seed, recordedAsOf),
  };
  const members = new Set(
    [...classes.before.structural, ...classes.after.structural].map((member) =>
      refKey(member),
    ),
  );
  for (const reading of readings.slice(1)) {
    for (const member of await structuralMembersAround(
      ctx,
      seed,
      recordedAsOf,
      reading,
    ))
      members.add(refKey(member));
  }
  const kept = rows.filter(
    (row) => isRestoredTransitionRow(row) || namesBoundaryClass(row, members),
  );
  return {
    rows: kept,
    ...(kept.some((row) => !isRestoredTransitionRow(row)) ? { classes } : {}),
  };
}

/**
 * Cuts the windowed lineage into one page of at most `limit` BOUNDARIES
 * (distinct recorded revisions) of `seed`'s own history, not `limit` rows — a
 * page counts boundaries, and every note sharing a boundary shares one replay
 * step, so a row-counted page could split a single step's rows across two
 * pages. A boundary none of whose rows belongs to `seed` (see
 * {@link memberBoundary}) is skipped, and does not count.
 *
 * Boundaries are judged in order and only until the page is full, so a page
 * reconstructs the boundaries it returns plus the ones it skipped on the way,
 * never the whole lineage. `nextCursor` names the first kept boundary this
 * page did NOT include, so a caller pages by re-issuing the identical call
 * with `cursor: nextCursor` (the cursor's boundary is inclusive). One owner for
 * both `transitionsOf` and `replay`: they page identically, or a caller
 * pairing an explanation from one with a membership step from the other would
 * see the two disagree about where the page ended.
 */
async function pageMemberBoundaries<G extends GraphDef>(
  ctx: IdentityCallContext<G>,
  seed: PlainNodeRef,
  readings: readonly IdentityReading[],
  rows: readonly IdentityTransitionRow[],
  limit: number,
  owner: GraphAllocationOwner | undefined,
): Promise<MemberBoundaryPage> {
  const boundaries: MemberBoundary[] = [];
  for (const group of groupByBoundary(rows)) {
    const boundary = await memberBoundary(ctx, seed, readings, group, owner);
    const first = boundary.rows[0];
    if (first === undefined) continue;
    if (boundaries.length === limit) {
      return {
        boundaries,
        nextCursor: transitionPageCursor(
          seed,
          first.recorded_revision,
          first.recorded_at,
          owner,
        ),
      };
    }
    boundaries.push(boundary);
  }
  return { boundaries };
}

function identityReplayHistoryTruncatedError(
  requestedFrom: string | undefined,
  requestedTo: string,
  prunedBefore: RecordedInstant,
): IdentityReplayError {
  return new IdentityReplayError(
    "The requested replay range lies entirely below the retention watermark: its history has been pruned.",
    {
      code: "IDENTITY_REPLAY_HISTORY_TRUNCATED",
      ...(requestedFrom === undefined ? {} : { requestedFrom }),
      requestedTo,
      prunedBefore,
    },
    {
      suggestion:
        "Request a range at or after the watermark, or omit fromRecorded to see everything retained.",
    },
  );
}

/**
 * The facts a page's {@link IdentityHistoryCompleteness} is decided from, as
 * the read gathered them. A count of `0` and an absent value both mean "does
 * not apply".
 */
type HistoryCompletenessFacts = Readonly<{
  nextCursor?: TransitionPageCursor | undefined;
  truncatedBefore?: RecordedInstant | undefined;
  restoredTruncatedBefore?: RestoredRecordedInstant | undefined;
  erasureFloor?: RecordedInstant | undefined;
  unattributedRestored: number;
  uncapturedMembers: number;
  restoredNotReconstructed: number;
  pendingTransactionNotes: boolean;
}>;

/**
 * The ONE owner of a page's completeness, so `transitionsOf` and `replay`
 * cannot report the same facts differently. Reasons are listed in a fixed
 * order: pagination, retention, erasure, then what discovery, capture and
 * reconstruction could not account for, then the enclosing transaction.
 */
function historyCompleteness(
  facts: HistoryCompletenessFacts,
): IdentityHistoryCompleteness {
  const reasons: IdentityHistoryIncompleteReason[] = [];
  if (facts.nextCursor !== undefined)
    reasons.push({ reason: "more-pages", nextCursor: facts.nextCursor });
  if (facts.truncatedBefore !== undefined)
    reasons.push({
      reason: "retention-truncated",
      before: facts.truncatedBefore,
    });
  if (facts.restoredTruncatedBefore !== undefined)
    reasons.push({
      reason: "restored-retention-truncated",
      before: facts.restoredTruncatedBefore,
    });
  if (facts.erasureFloor !== undefined)
    reasons.push({ reason: "erased", floor: facts.erasureFloor });
  if (facts.unattributedRestored > 0)
    reasons.push({
      reason: "unattributed-restored",
      count: facts.unattributedRestored,
    });
  // A transaction's own uncommitted changes reach the recorded relations only
  // when it commits, so while it holds pending notes a member it joined
  // would count as uncaptured; the pending reason already covers that page.
  if (facts.uncapturedMembers > 0 && !facts.pendingTransactionNotes)
    reasons.push({
      reason: "uncaptured-members",
      count: facts.uncapturedMembers,
    });
  if (facts.restoredNotReconstructed > 0)
    reasons.push({
      reason: "restored-not-reconstructed",
      count: facts.restoredNotReconstructed,
    });
  if (facts.pendingTransactionNotes)
    reasons.push({ reason: "pending-transaction-notes" });
  return reasons.length === 0 ?
      { status: "complete" }
    : { status: "partial", reasons };
}

/**
 * Whether a cut removed history the page's range reaches: rows below the cut
 * are gone, so a range starting below it is affected, and one starting at or
 * above it (a later cursor page, or a `fromRecorded` there) is not. Nothing
 * is ever recorded below the first revision, so a cut there removed nothing.
 */
function cutReachesRange(
  cut: IdentityTransitionCut | undefined,
  fromRevision: number | undefined,
): cut is IdentityTransitionCut {
  return (
    cut !== undefined &&
    cut.revision > (fromRevision ?? RECORDED_FIRST_REVISION)
  );
}

/** A cut on this graph's own axis as the instant it was made at, bound to this graph. */
function nativeCutInstant(
  cut: Readonly<{ revision: number; recordedAt: string }>,
  owner: GraphAllocationOwner | undefined,
): RecordedInstant {
  return createRecordedInstant(cut.revision, cut.recordedAt, owner);
}

type WalkedTransitions = Readonly<{
  /** This graph's allocation owner, which every instant the page reports is bound to. */
  owner: GraphAllocationOwner | undefined;
  toRevision: number | undefined;
  retention: IdentityTransitionRetention;
  boundaries: readonly MemberBoundary[];
  completenessFacts: Omit<HistoryCompletenessFacts, "restoredNotReconstructed">;
}>;

/**
 * What a `transitionsOf` or `replay` call asks for once its statement-free
 * refusals have passed: the registered reference the walk is seeded from and
 * the page size. Produced by {@link identityTransitionWalkRequest} BEFORE the
 * call enters its operation, so a refused call enters nothing.
 */
export type IdentityTransitionWalkRequest = Readonly<{
  seed: PlainNodeRef;
  limit: number;
}>;

/**
 * The refusals of a `transitionsOf` or `replay` call that need no
 * statement: `history: true`, the requested limit, and the reference's kind.
 * The facade calls it before it enters the call's operation.
 */
export function identityTransitionWalkRequest<G extends GraphDef>(
  ctx: Pick<
    IdentityServiceContext<G>,
    "graphId" | "historyEnabled" | "recordedTimeOwnership" | "registry"
  >,
  ref: IdentityNodeRefInput<G>,
  options: IdentityReplayOptions | undefined,
  operation: IdentityTransitionLogOperation,
): IdentityTransitionWalkRequest {
  requireIdentityTransitionLog(ctx, operation);
  const limit = resolveLimit(options?.limit);
  const seed = registeredPlainRef(ctx, ref);
  return { seed, limit };
}

/**
 * The shared setup both `identityTransitionsOf` and `identityReplay` need
 * before they diverge, once {@link identityTransitionWalkRequest} has
 * enforced `history: true` and resolved the limit: resolve the requested
 * revision bounds (each refused unless this graph allocated it), seed and
 * run the lineage walk, narrow the converged
 * result to the requested window, cut one page of at most `limit` boundaries
 * of the reference's own history from it, and gather the facts the page's
 * completeness is decided from. Classes are reconstructed against the
 * caller's ORIGINAL reference (not the resolved class canonical) — see
 * `reconstructAt`'s docblock for why the two must not be conflated.
 *
 * The three stages are ordered and cannot be reshuffled: discovery must run
 * unbounded, the window applies to what discovery found, and the page is cut
 * from what the window kept.
 */
async function walkedTransitionsFor<G extends GraphDef>(
  ctx: IdentityCallContext<G>,
  // The operation the call entered; `ctx.backend` is its handle.
  entry: OperationEntry,
  request: IdentityTransitionWalkRequest,
  options: IdentityReplayOptions | undefined,
): Promise<WalkedTransitions> {
  const { seed, limit } = request;
  const owner = await readGraphAllocationOwner(
    ctx.backend,
    ctx.schema,
    ctx.graphId,
  );
  const windowFromRevision =
    options?.fromRecorded === undefined ?
      undefined
    : requireWindowRevision(
        options.fromRecorded,
        "fromRecorded",
        owner,
        ctx.graphId,
      );
  const toRevision =
    options?.toRecorded === undefined ?
      undefined
    : requireWindowRevision(
        options.toRecorded,
        "toRecorded",
        owner,
        ctx.graphId,
      );
  const cursorRevision =
    options?.cursor === undefined ?
      undefined
    : requireCursorRevision(options.cursor, seed, owner, ctx.graphId);
  const fromRevision = laterRevision(windowFromRevision, cursorRevision);
  const start = await lineageWalkStart(ctx, seed);
  const discovered = await walkClassLineage(ctx, start.seeds);
  const unattributedRestored = await unattributedRestoredTransitions(
    ctx,
    discovered,
  );
  const page = await pageMemberBoundaries(
    ctx,
    seed,
    membershipReadings(ctx, discovered),
    windowedRows(discovered, fromRevision, toRevision),
    limit,
    owner,
  );
  // Last: a prune or an erasure that removed rows one of the statements above
  // did not see has committed its cut by now.
  const retention = await readIdentityTransitionRetention(
    ctx.backend,
    ctx.schema,
    ctx.graphId,
  );
  return {
    owner,
    toRevision,
    retention,
    boundaries: page.boundaries,
    completenessFacts: {
      nextCursor: page.nextCursor,
      truncatedBefore:
        cutReachesRange(retention.pruned, fromRevision) ?
          nativeCutInstant(retention.pruned, owner)
        : undefined,
      restoredTruncatedBefore:
        cutReachesRange(retention.restoredPruned, fromRevision) ?
          restoredRecordedInstant(
            retention.restoredPruned.revision,
            retention.restoredPruned.recordedAt,
          )
        : undefined,
      erasureFloor:
        (
          retention.erased !== undefined &&
          cutReachesRange(erasedTransitionCut(retention), fromRevision)
        ) ?
          nativeCutInstant(retention.erased, owner)
        : undefined,
      unattributedRestored,
      uncapturedMembers: start.uncapturedMembers,
      pendingTransactionNotes: hasPendingIdentityTransitionNotes(
        entry,
        ctx.graphId,
      ),
    },
  };
}

/**
 * Every transition that changed `ref`'s own identity class — the class it was
 * a member of on either side of the transition — ascending by recorded
 * revision, in pages of at most `limit` boundaries. A class `ref` has left
 * keeps a history of its own, and none of it is reported here. A range below
 * the retention watermark is reported through `completeness`, never refused.
 * `store.identity.transitionsOf` is a thin wrapper over this.
 */
export async function identityTransitionsOf<G extends GraphDef>(
  ctx: IdentityCallContext<G>,
  entry: OperationEntry,
  request: IdentityTransitionWalkRequest,
  options?: IdentityReplayOptions,
): Promise<IdentityTransitionHistory<G>> {
  const { owner, boundaries, completenessFacts } = await walkedTransitionsFor(
    ctx,
    entry,
    request,
    options,
  );
  const { nextCursor } = completenessFacts;
  return {
    transitions: boundaries.flatMap((boundary) =>
      boundary.rows.map((row) => publicTransition<G>(row, owner)),
    ),
    ...(nextCursor === undefined ? {} : { nextCursor }),
    completeness: historyCompleteness({
      ...completenessFacts,
      restoredNotReconstructed: 0,
    }),
  };
}

/**
 * The full replay algorithm: every transition `identityTransitionsOf` reports,
 * each paired with the class membership immediately before and after it.
 * Both are reconstructed for every boundary — `after` at the boundary's own
 * revision, `before` one revision earlier — and neither is carried over from
 * the previous boundary. A class can change between two boundaries without a
 * note under the schema then in force (a same-id node created while the graph
 * ignored same ids, read back after it folds them), and carrying `after`
 * forward would pin that change on the next transition. They are the same
 * reconstruction that decided the boundary belongs to `ref`
 * ({@link memberBoundary}), so the membership a step shows and the decision to
 * show it cannot disagree. `store.identity.replay` is a thin wrapper over this.
 *
 * Paged by boundary exactly as `transitionsOf` is: `nextCursor` names the first
 * boundary this page stopped short of. Because the page is cut BEFORE
 * restored rows are excluded, `steps` can be shorter than `limit` boundaries
 * on a page whose lineage mixes restored and native rows — the page boundary
 * stays identical between the two methods, which is what lets a caller pair
 * a `transitionsOf` explanation with a `replay` step page for page. How many
 * restored rows a page left out is its `restored-not-reconstructed`
 * completeness reason.
 */
export async function identityReplay<G extends GraphDef>(
  ctx: IdentityCallContext<G>,
  entry: OperationEntry,
  request: IdentityTransitionWalkRequest,
  options?: IdentityReplayOptions,
): Promise<IdentityReplay<G>> {
  const { owner, toRevision, retention, boundaries, completenessFacts } =
    await walkedTransitionsFor(ctx, entry, request, options);

  // "Entirely below the watermark" is a property of the REQUESTED range, not
  // of what came back: only a range bounded on both ends (`toRecorded` given)
  // can lie wholly in pruned territory — an open-ended range always reaches
  // up to "now", which the watermark can never exceed. Only this graph's own
  // cut can refuse: a restored cut is about restored rows, which replay never
  // pairs with a step.
  const { pruned } = retention;
  if (
    pruned !== undefined &&
    toRevision !== undefined &&
    toRevision < pruned.revision
  ) {
    throw identityReplayHistoryTruncatedError(
      options?.fromRecorded,
      requireDefined(options?.toRecorded),
      nativeCutInstant(pruned, owner),
    );
  }

  // Restored rows carry the SOURCE graph's own revision number, which
  // interleaves arbitrarily with this graph's — a numeric watermark
  // comparison cannot tell "a foreign row that happens to sit above the
  // floor" from "this graph's own later history" apart (see
  // `isRestoredTransitionRow`'s docblock, and the retention watermark's own
  // "cannot vouch below N" contract, which is coarser and orthogonal). Steps
  // are therefore built ONLY from this graph's own (never restored) rows;
  // `transitionsOf` (no such filter) remains the complete answer for "what
  // changed and why". A boundary holding only restored rows carries no
  // reconstruction, so no step is ever built at a revision this graph did not
  // allocate.
  const steps: IdentityReplayStep<G>[] = [];
  for (const { rows, classes } of boundaries) {
    if (classes === undefined) continue;
    const before = classes.before.visible.map((member) =>
      publicNodeRef<G>(member),
    );
    const after = classes.after.visible.map((member) =>
      publicNodeRef<G>(member),
    );
    for (const row of rows) {
      if (isRestoredTransitionRow(row)) continue;
      steps.push({
        transition: recordedTransition<G>(row, owner),
        before,
        after,
      });
    }
  }
  const pageRows = boundaries.reduce(
    (total, boundary) => total + boundary.rows.length,
    0,
  );
  const restoredNotReconstructed = pageRows - steps.length;

  const { nextCursor } = completenessFacts;
  return {
    steps,
    ...(nextCursor === undefined ? {} : { nextCursor }),
    completeness: historyCompleteness({
      ...completenessFacts,
      restoredNotReconstructed,
    }),
  };
}
