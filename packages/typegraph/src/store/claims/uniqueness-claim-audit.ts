/**
 * Which uniqueness claims no longer fence the value their holder stores, and
 * the claim writes that would restore the fence.
 *
 * A claim fences a value only while its key bytes are the ones a create of
 * that value derives, because the claim relation's primary key is what makes
 * two claimants collide. A claim an earlier release keyed in another form (a
 * date under its unquoted ISO text) holds the value under bytes no create
 * derives, so a create of the value is admitted beside it. Scanning the claim
 * relation alone cannot see this: the old claim and the duplicate's claim sit
 * on two different rows. Each holder's key is therefore derived again from the
 * row it stores, through the one key owner every write uses
 * ({@link nodeClaimEntries} → `uniqueConstraintKey`), and compared with the
 * claims it holds.
 *
 * ## What the plan may change
 *
 * A claim write is planned only where the audit can prove which holder, and
 * which stored value, the claim it writes or releases represents. A claim
 * represents its holder's stored value when it sits at an axis the holder's
 * constraint probes and its key is the key the holder derives today or the
 * key an earlier release derived from the same stored row
 * ({@link storedRowLegacyConstraintKey}). Three writes follow:
 *
 *  - a live holder without a live claim of its derived key takes one
 *    (`nodeUniquenessClaimMissing`). Nothing it already holds is released: a
 *    claim representing its value fences that value in whatever form, and a
 *    claim representing nothing it can prove is reported and left. A holder
 *    that holds such an unexplained live claim and no live claim
 *    representing its value takes nothing either
 *    ({@link holdsOnlyUnexplainedLiveClaims}): such a claim is evidence that
 *    another declaration keyed the value, so the derived key is not proven to
 *    be the one that fences it. Beside a claim that represents the value, an
 *    unexplained claim is a leftover and does not block the take. A take
 *    that replaces another node's released claim is listed
 *    (`releasedClaimsTakenOver`), since that node is no longer resurrected
 *    by it;
 *  - a soft-deleted holder's live claim representing its value is released
 *    (`nodeUniquenessClaimStale`), which keeps the row for resurrection;
 *  - a soft-deleted holder whose released claim encodes its value only in an
 *    older form takes a released claim of its derived key
 *    (`nodeUniquenessClaimMissing`, `released`), so
 *    `getOrCreateByConstraint()` resurrects it as the older key would have,
 *    provided no claim already answers that lookup ({@link releasedClaimNamesHolder})
 *    and no other node's claim sits at the owed key.
 *
 * Everything else is reported with the reason it is not written: a value two
 * live holders store (`duplicate`), an owed key another claim the plan does
 * not release occupies (`occupied`), a claim the audit cannot prove
 * represents its holder's value or a resurrection it cannot prove
 * (`unproven`), or a key the claim column cannot store as given
 * (`unstorable`). A dry run and an applying run read this one plan, so they
 * agree on every entry.
 *
 * This module plans; it writes nothing. `verifyConstraintFences` reports the
 * plan's findings and `repairUniquenessClaims` applies its writes
 * (`./uniqueness-claim-repair.ts`).
 *
 * Reads run through `execute` against the backend's own `tableNames` (the
 * claim relation) and `findNodesByKind` (every node row of a constrained kind,
 * live and soft-deleted, in keyset pages). The claims are read before the
 * nodes: a write that commits between the two reads then shows its row with
 * or without its claims, never claims whose row the audit has not read, so a
 * fresh claim is never mistaken for one whose holder is gone.
 */
import { type z } from "zod";

import { rowPropsToObject } from "../../backend/types";
import {
  captureWherePredicate,
  storedRowLegacyConstraintKey,
} from "../../constraints";
import {
  claimKeysAreRepresentationStable,
  type ClaimKeyStabilityJudge,
  createClaimKeyStabilityJudge,
} from "../../constraints/claim-key";
import { type GraphDef } from "../../core/define-graph";
import { type UniqueConstraint } from "../../core/types";
import {
  createSqlSchema,
  type SqlTableNames,
} from "../../query/compiler/schema";
import { sql } from "../../query/sql-fragment";
import { asCompiledRowsSql } from "../../query/sql-intent";
import { type KindRegistry } from "../../registry/kind-registry";
import { isUnprojectableSchemaProjection } from "../../schema/serializer";
import { type SerializedSchema } from "../../schema/types";
import { groupBy } from "../../utils/array";
import { compareStrings } from "../../utils/compare";
import { encodeTupleKey } from "../../utils/tuple-key";
import { type StatementBackend } from "../operation-scope";
import { pageNodesByKind } from "../row-fetch";
import {
  type ClaimOwner,
  claimOwnerKey,
  type ClaimTarget,
  DISJOINT_CONSTRAINT_NAME,
  isSameClaimOwner,
  uniquenessProbeKinds,
} from "./axis";
import {
  isUniquenessClaimEntry,
  nodeClaimEntries,
  nodeClaimKeySchema,
} from "./node-claims";
import { releasedClaimNamesHolder } from "./released-claim";
import { sameRowClaimsCompete } from "./resolved-node-claims";

/** Rows per claim-relation page. */
const CLAIM_PAGE_SIZE = 1000;
/** Node rows per `findNodesByKind` page. */
const NODE_PAGE_SIZE = 500;
/** An unpaired UTF-16 surrogate (in `u` mode a paired one is one code point). */
const LONE_SURROGATE = /\p{Cs}/u;

/**
 * A live claim that fences no value its holder stores today: a claim of a
 * soft-deleted holder, a claim whose `where` predicate no longer holds, or a
 * claim whose key represents no rendering of its live holder's value. A live
 * claim whose holder row is gone is reported in the same family.
 */
export type UniquenessClaimStaleFinding = Readonly<{
  family: "nodeUniquenessClaimStale";
  /** The stored claim row: its axis and key as they sit in the relation. */
  target: ClaimTarget;
  owner: ClaimOwner;
  /**
   * The key the owner derives for this constraint today, or `undefined` when
   * it owes no live claim (soft-deleted, gone, or its `where` fails).
   */
  expectedKey: string | undefined;
}>;

/**
 * A claim a holder owes and does not hold: a live holder with no live claim
 * of the key it derives (so a create of its value is admitted), or, with
 * `released: true`, a soft-deleted holder whose released claim encodes its
 * value only in an older form, so `getOrCreateByConstraint()` cannot find it
 * to resurrect it.
 */
export type UniquenessClaimMissingFinding = Readonly<{
  family: "nodeUniquenessClaimMissing";
  /** The claim owed: the constraint's axis and the key the owner derives. */
  target: ClaimTarget;
  owner: ClaimOwner;
  /** `true` when the holder is soft-deleted and the owed claim is a released one. */
  released: boolean;
}>;

/** A stale or missing claim. */
export type UniquenessClaimFinding =
  UniquenessClaimStaleFinding | UniquenessClaimMissingFinding;

/**
 * Two or more live nodes that store the same value under one constraint,
 * whatever claims they hold: the duplicates an old-form claim let in.
 */
export type UniquenessValueDuplicate = Readonly<{
  family: "nodeUniqueness";
  /** The claim every holder derives: the constraint's axis and the value's key. */
  target: ClaimTarget;
  owners: readonly ClaimOwner[];
}>;

/**
 * Why the repair leaves a finding as it is:
 *
 * - `duplicate`: two or more live nodes store one value under the
 *   constraint, at the finding's axis. Which of them keeps the value is the
 *   operator's decision.
 * - `occupied`: the owed claim's key is held by a live claim the repair
 *   cannot prove fences nothing (a claim whose holder row is gone, or one
 *   another node holds under a value it no longer stores).
 * - `unproven`: the repair cannot prove which stored value the claim
 *   represents, so it cannot prove a release fences nothing; or a live
 *   holder already holds a live claim that neither the key it derives nor
 *   the key its stored row derived before explains, which is evidence that
 *   another declaration (another collation, another reading of the field)
 *   keyed it, so the derived key may not be the one that fences the value;
 *   or it cannot tell which of several soft-deleted holders a get-or-create
 *   would have resurrected, including when another node's released claim
 *   already sits at the key a tombstone is owed, since which of the two
 *   created the value first is not in the rows.
 * - `unstorable`: the owed key is not well-formed text (it holds a lone
 *   UTF-16 surrogate), so the claim column stores it in another form and the
 *   written claim would never match the key derived again.
 * - `declarationUnattested`: nothing persisted establishes that this Store's
 *   declaration of the constraint is the one that wrote its data
 *   ({@link UniquenessWriterAttestationReason}), and the caller did not
 *   state that it is (`attestDeclarationWrote`). It is decided per kind:
 *   the kind's persisted schema does not describe its fields, which any one
 *   undescribable field on the kind causes, whatever the constraint's own
 *   fields are; or the graph has no persisted schema. The finding is otherwise
 *   repairable; `attestationRequired` names the constraint.
 */
export type UniquenessClaimBlockReason =
  | "duplicate"
  | "occupied"
  | "unproven"
  | "unstorable"
  | "declarationUnattested";

/** One unique constraint, by the kind that declares it and its name. */
export type UniqueConstraintRef = Readonly<{
  kind: string;
  constraintName: string;
}>;

/**
 * Why nothing persisted establishes which declaration of a constraint wrote
 * its data, so a repair writes for it only on the operator's statement:
 *
 * - `persistedSchemaUndescribed`: the kind's persisted schema does not
 *   describe its fields. Any one field JSON Schema cannot spell (a
 *   `z.date()`, a bigint, a custom schema, …) anywhere on the kind stores
 *   the whole kind as a placeholder that records none of its field types, so
 *   every judged constraint of the kind carries this reason, one over a
 *   `z.string()` field included. A declaration of a field as a date and one
 *   as a string (or a union, a bigint, a custom schema) then share one
 *   schema hash, and the key this Store derives (a date's quoted ISO text)
 *   is not proven to be the key the writer claimed (the string's unquoted
 *   text). A kind the persisted document does not list carries it too.
 * - `noPersistedSchema`: the graph has no persisted schema at all, so no
 *   declaration of the field is recorded.
 */
export type UniquenessWriterAttestationReason =
  "persistedSchemaUndescribed" | "noPersistedSchema";

/** A constraint whose repair rests on the operator's statement, and why. */
export type UniquenessWriterAttestation = UniqueConstraintRef &
  Readonly<{ reason: UniquenessWriterAttestationReason }>;

/**
 * What establishes which declaration wrote each judged constraint's data:
 * the kinds whose persisted schema records their field types, and the
 * constraints the caller states this Store's declaration wrote.
 */
export type UniquenessClaimWriterEvidence = Readonly<{
  /**
   * The kinds the persisted schema lists with a projection that describes
   * their fields. Every other kind, whether the document stores it as the
   * unprojectable placeholder or does not list it, is not established.
   */
  describedKinds: ReadonlySet<string>;
  /** The constraints the caller attests (`attestDeclarationWrote`). */
  attested: readonly UniqueConstraintRef[];
}>;

/**
 * The kinds of a persisted schema document whose stored projection describes
 * their fields, so the document records each field's type: every listed kind
 * but those stored as the unprojectable placeholder
 * ({@link isUnprojectableSchemaProjection}).
 */
export function persistedSchemaDescribedKinds(
  schema: SerializedSchema,
): ReadonlySet<string> {
  return new Set(
    Object.entries(schema.nodes)
      .filter(([, node]) => !isUnprojectableSchemaProjection(node.properties))
      .map(([kind]) => kind),
  );
}

/**
 * THE judgement of whether a repair of `kind`'s constraints needs the
 * operator's statement of which declaration wrote their data, and why;
 * `undefined` when the persisted schema establishes it. The judgement is per
 * kind: on a bound Store every judged constraint of a kind the persisted
 * schema does not describe needs it, a string-keyed one included, whichever
 * of the kind's fields left its schema undescribed. A kind the persisted
 * document does not list is not established either, so it needs the
 * statement too.
 */
export function writerAttestationReason(
  ctx: Pick<UniquenessClaimAuditContext, "declaration" | "writerEvidence">,
  kind: string,
): UniquenessWriterAttestationReason | undefined {
  switch (ctx.declaration.status) {
    case "unpersisted": {
      return "noPersistedSchema";
    }
    case "active": {
      return ctx.writerEvidence.describedKinds.has(kind) ?
          undefined
        : "persistedSchemaUndescribed";
    }
    case "mismatch": {
      return undefined;
    }
  }
}

/**
 * A released claim a planned take replaces: `owner` held it released, and
 * `by` takes its row live. When it named `owner`, `getOrCreateByConstraint()`
 * resurrected `owner` by it, and no longer does once `by` holds the key.
 */
export type UniquenessReleasedClaimTakeover = Readonly<{
  /** The released claim row the take replaces. */
  target: ClaimTarget;
  owner: ClaimOwner;
  by: ClaimOwner;
}>;

/** One claim row of the relation. */
type StoredUniquenessClaim = Readonly<{
  axis: string;
  constraintName: string;
  key: string;
  owner: ClaimOwner;
  released: boolean;
}>;

/**
 * One claim write the repair performs: release one live claim row, or take a
 * claim (live, or released at once) for an owner, through the claim relation's
 * own insert, which takes a released row over.
 */
export type UniquenessClaimWrite =
  | Readonly<{
      op: "release";
      owner: ClaimOwner;
      axis: string;
      constraintName: string;
      key: string;
    }>
  | Readonly<{
      op: "take";
      owner: ClaimOwner;
      axis: string;
      constraintName: string;
      key: string;
      released: boolean;
    }>;

/** One finding, and whether the repair writes it or why it does not. */
export type PlannedUniquenessClaimFinding = Readonly<{
  finding: UniquenessClaimFinding;
  outcome:
    | Readonly<{ kind: "repair"; write: UniquenessClaimWrite }>
    | Readonly<{ kind: "blocked"; reason: UniquenessClaimBlockReason }>;
}>;

/**
 * A unique constraint whose keys the audit does not judge: one of its fields,
 * or the field its `where` clause tests, can key a value two ways (an object,
 * a `.default()`, a check at any depth not proven to return its value, …),
 * or its kind's object schema can rewrite them ({@link claimKeysAreRepresentationStable}),
 * or the backend keeps its claims in a layout the audit cannot read.
 */
export type UnauditedUniqueConstraint = Readonly<{
  kind: string;
  constraintName: string;
}>;

/**
 * Whether the declarations the audit plans from are the ones that govern the
 * database:
 *
 * - `active`: the Store is bound to the persisted active schema version and
 *   its declarations hash to it;
 * - `unpersisted`: the graph has no persisted schema, so the Store's own
 *   declarations are the only ones there are;
 * - `mismatch`: a schema is persisted and the Store is not bound to it (a
 *   Store built without `createStoreWithSchema`, one a later schema version
 *   left behind, or one whose declarations hash differently). Nothing is
 *   judged: claims another declaration keyed would read as stale.
 */
export type UniquenessClaimDeclaration =
  | Readonly<{ status: "active"; schemaVersion: number }>
  | Readonly<{ status: "unpersisted" }>
  | Readonly<{ status: "mismatch"; schemaVersion: number }>;

/** What the audit found and what a repair would do about it. */
export type UniquenessClaimPlan = Readonly<{
  findings: readonly PlannedUniquenessClaimFinding[];
  duplicates: readonly UniquenessValueDuplicate[];
  /** Live claims whose holder row is gone: reported, never released. */
  unowned: readonly UniquenessClaimStaleFinding[];
  unaudited: readonly UnauditedUniqueConstraint[];
  /** Every released claim a planned take replaces. */
  releasedClaimsTakenOver: readonly UniquenessReleasedClaimTakeover[];
  /**
   * The constraints with a finding the plan would repair but for the
   * operator's statement, which the caller did not give: each such finding
   * is blocked `declarationUnattested`.
   */
  attestationRequired: readonly UniquenessWriterAttestation[];
  /**
   * The constraints with a finding the plan repairs only because the caller
   * stated this Store's declaration wrote their data.
   */
  attestedByOperator: readonly UniquenessWriterAttestation[];
  /**
   * Every node whose row the planned writes depend on: each holder a write
   * names, and each owner of a released row a write takes over. An applying
   * run locks them before it audits again.
   */
  lockOwners: readonly ClaimOwner[];
}>;

/** The graph, its registry, and where to read. */
export type UniquenessClaimAuditContext = Readonly<{
  graph: GraphDef;
  registry: KindRegistry;
  graphId: string;
  /** The root backend, or the operation handle of the write that repairs. */
  backend: StatementBackend;
  /**
   * The physical table names the ROOT backend declares, resolved once by the
   * caller so a dry run and the applying run (whose statements go through a
   * transaction handle) decide alike. `undefined` means the backend declares
   * none, and may keep its claims in another layout: nothing is judged.
   */
  tableNames: SqlTableNames | undefined;
  /** Whether `graph` is the declaration that governs the database. */
  declaration: UniquenessClaimDeclaration;
  /** What establishes which declaration wrote each constraint's data. */
  writerEvidence: UniquenessClaimWriterEvidence;
}>;

type StoredClaimRow = Readonly<{
  node_kind: string;
  constraint_name: string;
  key: string;
  node_id: string;
  concrete_kind: string;
  released: number | string;
}>;

/** THE identity of a constraint at its axis — what a duplicate blocks. */
function constraintGroup(constraintName: string, axis: string): string {
  return encodeTupleKey([constraintName, axis]);
}

/** THE identity of one claim row: the relation's primary key within a graph. */
function claimRowIdentity(
  axis: string,
  constraintName: string,
  key: string,
): string {
  return encodeTupleKey([axis, constraintName, key]);
}

/** Every uniqueness claim of the graph, live and released, in keyset pages. */
async function readStoredClaims(
  ctx: UniquenessClaimAuditContext,
  tableNames: SqlTableNames,
): Promise<readonly StoredUniquenessClaim[]> {
  const table = sql.identifier(createSqlSchema(tableNames).tables.uniques);
  const claims: StoredUniquenessClaim[] = [];
  let cursor: StoredUniquenessClaim | undefined;
  for (;;) {
    const after =
      cursor === undefined ?
        sql.empty()
      : sql`AND (node_kind, constraint_name, key) > (${cursor.axis}, ${cursor.constraintName}, ${cursor.key})`;
    const rows = await ctx.backend.execute<StoredClaimRow>(
      asCompiledRowsSql(sql`
        SELECT node_kind, constraint_name, key, node_id, concrete_kind,
          CASE WHEN deleted_at IS NULL THEN 0 ELSE 1 END AS released
        FROM ${table}
        WHERE graph_id = ${ctx.graphId}
          AND constraint_name <> ${DISJOINT_CONSTRAINT_NAME}
          ${after}
        ORDER BY node_kind, constraint_name, key
        LIMIT ${CLAIM_PAGE_SIZE}
      `),
    );
    for (const row of rows) {
      cursor = {
        axis: row.node_kind,
        constraintName: row.constraint_name,
        key: row.key,
        owner: { concreteKind: row.concrete_kind, nodeId: row.node_id },
        released: Number(row.released) === 1,
      };
      claims.push(cursor);
    }
    if (rows.length < CLAIM_PAGE_SIZE) return claims;
  }
}

/** One holder's state under one judged constraint. */
type HolderItem = Readonly<{
  owner: ClaimOwner;
  live: boolean;
  constraintName: string;
  /** The constraint's claim axis for the owner's kind. */
  axis: string;
  probeAxes: readonly string[];
  group: string;
  /** The key the owner derives today, when its `where` holds. */
  derivedKey: string | undefined;
  /** The key an earlier release derived from the same stored row. */
  legacyKey: string | undefined;
  /** The claims the owner holds under the constraint, at any axis. */
  held: readonly StoredUniquenessClaim[];
}>;

/** A live node storing a value under one constraint, as a create would claim it. */
type LiveHolder = Readonly<{
  owner: ClaimOwner;
  axis: string;
  probeAxes: readonly string[];
  constraintName: string;
  key: string;
}>;

/** A value duplicate, with the constraint groups it blocks. */
type BlockingDuplicate = UniquenessValueDuplicate &
  Readonly<{ groups: readonly string[] }>;

/**
 * The value duplicates among the live holders of one `(constraint, key)`: each
 * set of two or more owners connected by competition. A duplicate names the
 * widest-probing member's claim row and blocks the constraint at every
 * member's axis.
 *
 * Holders with one claim axis and one probe set all compete with each other,
 * so competition is decided between those classes, of which a graph has at
 * most one per kind: linear in the holders however many store one value.
 */
function valueDuplicates(
  graphId: string,
  holders: readonly LiveHolder[],
): readonly BlockingDuplicate[] {
  const classes = [
    ...groupBy(holders, (holder) =>
      encodeTupleKey([holder.axis, ...holder.probeAxes]),
    ).values(),
  ];
  const component = classes.map((_, index) => index);
  const root = (index: number): number => {
    let current = index;
    while (component[current] !== current) {
      current = component[current] ?? current;
    }
    return current;
  };
  for (const [leftIndex, [left]] of classes.entries()) {
    for (const [offset, [right]] of classes.slice(leftIndex + 1).entries()) {
      if (left === undefined || right === undefined) continue;
      const competes = sameRowClaimsCompete(
        { entry: { axis: left.axis }, probeKinds: left.probeAxes },
        { entry: { axis: right.axis }, probeKinds: right.probeAxes },
      );
      if (competes) component[root(leftIndex + 1 + offset)] = root(leftIndex);
    }
  }
  const members = groupBy(classes.entries(), ([index]) => root(index));
  return [...members.values()].flatMap((entries) => {
    const group = entries.flatMap(([, members]) => members);
    const owners = [
      ...new Map(
        group.map((holder) => [claimOwnerKey(holder.owner), holder.owner]),
      ).values(),
    ];
    if (owners.length < 2) return [];
    const widest = group.toSorted(
      (left, right) =>
        right.probeAxes.length - left.probeAxes.length ||
        compareStrings(left.axis, right.axis),
    )[0];
    if (widest === undefined) return [];
    return [
      {
        family: "nodeUniqueness" as const,
        target: {
          relation: "uniques" as const,
          graphId,
          axis: widest.axis,
          constraintName: widest.constraintName,
          key: widest.key,
        },
        owners: owners.toSorted(
          (left, right) =>
            compareStrings(left.concreteKind, right.concreteKind) ||
            compareStrings(left.nodeId, right.nodeId),
        ),
        groups: [
          ...new Set(
            group.map((holder) =>
              constraintGroup(holder.constraintName, holder.axis),
            ),
          ),
        ],
      },
    ];
  });
}

/**
 * The constraints of a kind whose keys the audit can judge: those whose every
 * field, and the field their `where` clause tests, keys each value one way
 * whichever rendering reaches the key owner, on a kind whose object schema
 * cannot rewrite them (`claimKeysAreRepresentationStable`, through the
 * audit's one judge). Elsewhere a create's claim and the key the stored row
 * derives legitimately differ, so comparing them would call a valid claim
 * stale, or take one no create owed.
 */
function judgedConstraints(
  isStable: ClaimKeyStabilityJudge,
  schema: z.ZodType,
  constraints: readonly UniqueConstraint[],
): Readonly<{
  judged: readonly UniqueConstraint[];
  unjudged: readonly UniqueConstraint[];
}> {
  // The `where` field decides whether a claim is owed at all, from the same
  // two renderings: a non-finite default reads non-null at a create and
  // `null` from storage, so it must be judged like a key field.
  const judgedFields = (constraint: UniqueConstraint): readonly string[] => {
    const whereField =
      constraint.where === undefined ?
        undefined
      : captureWherePredicate(constraint.where)?.field;
    return whereField === undefined ?
        constraint.fields
      : [...constraint.fields, whereField];
  };
  const stable = (constraint: UniqueConstraint): boolean =>
    claimKeysAreRepresentationStable(
      isStable,
      schema,
      judgedFields(constraint),
    );
  return {
    judged: constraints.filter((constraint) => stable(constraint)),
    unjudged: constraints.filter((constraint) => !stable(constraint)),
  };
}

/**
 * Whether `item`'s holder's live claims at the axes its constraint probes
 * contradict its derived key: it holds one that neither the key it derives
 * nor the key its stored row derived before explains (a claim some other
 * declaration of the constraint keyed: another collation, another reading of
 * the field, a default the row does not store), and none that either key
 * explains. Its derived key is then not proven to be the key that fences its
 * value. A holder that also holds a claim representing its stored value is
 * not contradicted: that claim proves the value is this declaration's, and
 * the unexplained one is a leftover reported on its own.
 */
function holdsOnlyUnexplainedLiveClaims(item: HolderItem): boolean {
  const live = item.held.filter(
    (claim) => !claim.released && item.probeAxes.includes(claim.axis),
  );
  return (
    live.some((claim) => !representsHeldValue(item, claim)) &&
    !live.some((claim) => representsHeldValue(item, claim))
  );
}

/** Whether `claim` represents the value `item`'s holder stores. */
function representsHeldValue(
  item: HolderItem,
  claim: StoredUniquenessClaim,
): boolean {
  return (
    item.probeAxes.includes(claim.axis) &&
    (claim.key === item.derivedKey || claim.key === item.legacyKey)
  );
}

/** An empty plan: nothing judged. */
function emptyPlan(
  unaudited: readonly UnauditedUniqueConstraint[],
): UniquenessClaimPlan {
  return {
    findings: [],
    duplicates: [],
    unowned: [],
    unaudited,
    releasedClaimsTakenOver: [],
    attestationRequired: [],
    attestedByOperator: [],
    lockOwners: [],
  };
}

/** THE identity of a constraint reference, for set membership. */
export function constraintRefKey(ref: UniqueConstraintRef): string {
  return encodeTupleKey([ref.kind, ref.constraintName]);
}

/** Attestations in kind, then constraint-name order. */
function sortedAttestations(
  attestations: ReadonlyMap<string, UniquenessWriterAttestation>,
): readonly UniquenessWriterAttestation[] {
  return [...attestations.values()].toSorted(
    (left, right) =>
      compareStrings(left.kind, right.kind) ||
      compareStrings(left.constraintName, right.constraintName),
  );
}

/**
 * Whether the claim column stores `key` as given: well-formed text. A lone
 * UTF-16 surrogate is written as U+FFFD, so a claim taken under such a key
 * never again matches the key derived from its holder.
 */
function claimKeyIsStorable(key: string): boolean {
  return !LONE_SURROGATE.test(key);
}

function claimTarget(
  graphId: string,
  position: Readonly<{ axis: string; constraintName: string; key: string }>,
): ClaimTarget {
  return {
    relation: "uniques",
    graphId,
    axis: position.axis,
    constraintName: position.constraintName,
    key: position.key,
  };
}

/** What the audit read: every claim, and every holder row of a judged kind. */
type AuditReads = Readonly<{
  claimsByRow: ReadonlyMap<string, StoredUniquenessClaim>;
  claimsByOwner: ReadonlyMap<string, readonly StoredUniquenessClaim[]>;
  /** Each read holder's kind and stored props, by owner key. */
  holders: ReadonlyMap<
    string,
    Readonly<{ kind: string; props: Record<string, unknown> | undefined }>
  >;
  items: readonly HolderItem[];
}>;

async function readAudit(
  ctx: UniquenessClaimAuditContext,
  tableNames: SqlTableNames,
  judgedByKind: ReadonlyMap<string, readonly UniqueConstraint[]>,
): Promise<AuditReads> {
  const claims = await readStoredClaims(ctx, tableNames);
  const claimsByOwner = groupBy(claims, (claim) => claimOwnerKey(claim.owner));
  const claimsByRow = new Map(
    claims.map((claim) => [
      claimRowIdentity(claim.axis, claim.constraintName, claim.key),
      claim,
    ]),
  );
  const holders = new Map<
    string,
    Readonly<{ kind: string; props: Record<string, unknown> | undefined }>
  >();
  const items: HolderItem[] = [];
  for (const [kind, constraints] of judgedByKind) {
    const pages = pageNodesByKind(
      ctx.backend,
      { graphId: ctx.graphId, kind, excludeDeleted: false },
      NODE_PAGE_SIZE,
    );
    for await (const page of pages) {
      for (const row of page) {
        const owner: ClaimOwner = { concreteKind: kind, nodeId: row.id };
        const ownerKey = claimOwnerKey(owner);
        const props = rowPropsToObject(row.props);
        const owned = claimsByOwner.get(ownerKey) ?? [];
        // A row's props are kept only where a released claim may be judged
        // against them (a soft-deleted holder, or one holding a released
        // claim); every other holder keeps its identity alone.
        const judgedAgainst =
          row.deleted_at !== undefined || owned.some((claim) => claim.released);
        holders.set(ownerKey, {
          kind,
          props: judgedAgainst ? props : undefined,
        });
        const derivedKeys = new Map(
          nodeClaimEntries(
            ctx.registry,
            kind,
            row.id,
            props,
            constraints,
            "create",
          )
            .filter((entry) => isUniquenessClaimEntry(entry))
            .map((entry) => [entry.constraintName, entry.key] as const),
        );
        for (const constraint of constraints) {
          const probeAxes = uniquenessProbeKinds(
            kind,
            constraint.scope,
            ctx.registry,
          );
          const axis = probeAxes[0] ?? kind;
          items.push({
            owner,
            live: row.deleted_at === undefined,
            constraintName: constraint.name,
            axis,
            probeAxes,
            group: constraintGroup(constraint.name, axis),
            derivedKey: derivedKeys.get(constraint.name),
            legacyKey: storedRowLegacyConstraintKey(constraint, props),
            held: owned.filter(
              (claim) => claim.constraintName === constraint.name,
            ),
          });
        }
      }
    }
  }
  return { claimsByRow, claimsByOwner, holders, items };
}

/**
 * Whether a released claim row names its owner, by the lookup's own test
 * ({@link releasedClaimNamesHolder}): `true`, `false`, or `undefined` when
 * the owner is a node of a kind whose keys the audit does not judge, whose
 * row it therefore has not read.
 */
function releasedRowAnswers(
  ctx: UniquenessClaimAuditContext,
  reads: AuditReads,
  judgedByKind: ReadonlyMap<string, readonly UniqueConstraint[]>,
  claim: StoredUniquenessClaim,
): boolean | undefined {
  const holder = reads.holders.get(claimOwnerKey(claim.owner));
  if (holder !== undefined) {
    return holder.props === undefined ?
        undefined
      : releasedClaimNamesHolder(ctx.graph, ctx.registry, claim, {
          kind: holder.kind,
          props: holder.props,
        });
  }
  // A judged kind's rows are all read: an unread owner is gone.
  if (judgedByKind.has(claim.owner.concreteKind)) return false;
  const declares =
    Object.hasOwn(ctx.graph.nodes, claim.owner.concreteKind) &&
    (ctx.graph.nodes[claim.owner.concreteKind]?.unique ?? []).some(
      (constraint) => constraint.name === claim.constraintName,
    );
  return declares ? undefined : false;
}

/**
 * Every axis a get-or-create lookup reads when it probes `axis` for
 * `constraintName`: the probe set of each kind declaring the constraint whose
 * probe set includes `axis`. A claim written at `axis` is a candidate for
 * all of those lookups, so whether one already answers must be asked on all
 * of their axes, not only on the writing kind's own.
 */
function lookupAxesReaching(
  ctx: UniquenessClaimAuditContext,
  constraintName: string,
  axis: string,
): readonly string[] {
  const axes = new Set<string>([axis]);
  for (const [kind, registration] of Object.entries(ctx.graph.nodes)) {
    for (const constraint of registration.unique ?? []) {
      if (constraint.name !== constraintName) continue;
      const probes = uniquenessProbeKinds(kind, constraint.scope, ctx.registry);
      if (!probes.includes(axis)) continue;
      for (const probe of probes) axes.add(probe);
    }
  }
  return [...axes].toSorted((left, right) => compareStrings(left, right));
}

/**
 * Which unique constraints the audit judges, kind by kind, and which it
 * leaves unaudited. One judgement judges each schema node once, and an
 * applying repair judges once for both of its audits.
 */
export type UniqueConstraintJudgement = Readonly<{
  /** Every unique constraint the graph declares, judged or not. */
  declared: readonly UnauditedUniqueConstraint[];
  judgedByKind: ReadonlyMap<string, readonly UniqueConstraint[]>;
  unaudited: readonly UnauditedUniqueConstraint[];
}>;

/** THE judgement of which constraints an audit of `ctx`'s graph judges. */
export function judgeUniqueConstraints(
  ctx: Pick<UniquenessClaimAuditContext, "graph" | "registry">,
): UniqueConstraintJudgement {
  const isStable = createClaimKeyStabilityJudge();
  const declaringKinds = Object.entries(ctx.graph.nodes)
    .filter(([, registration]) => (registration.unique ?? []).length > 0)
    .toSorted(([left], [right]) => compareStrings(left, right));
  const unaudited: UnauditedUniqueConstraint[] = [];
  const judgedByKind = new Map<string, readonly UniqueConstraint[]>();
  for (const [kind, registration] of declaringKinds) {
    const { judged, unjudged } = judgedConstraints(
      isStable,
      nodeClaimKeySchema(ctx.registry, kind),
      registration.unique ?? [],
    );
    unaudited.push(
      ...unjudged.map((constraint) => ({
        kind,
        constraintName: constraint.name,
      })),
    );
    if (judged.length > 0) judgedByKind.set(kind, judged);
  }
  const declared = declaringKinds.flatMap(([kind, registration]) =>
    (registration.unique ?? []).map((constraint) => ({
      kind,
      constraintName: constraint.name,
    })),
  );
  return { declared, judgedByKind, unaudited };
}

/**
 * THE audit: every stale claim, every missing claim, and every value two live
 * holders store under one constraint, for every kind that declares a unique
 * constraint whose keys it can judge, each with the write that repairs it or
 * the reason none does. A graph that declares none reads nothing.
 * `judgement` is {@link judgeUniqueConstraints} of `ctx`, passed by a caller
 * that audits one declaration more than once.
 */
export async function planUniquenessClaimRepair(
  ctx: UniquenessClaimAuditContext,
  judgement?: UniqueConstraintJudgement,
): Promise<UniquenessClaimPlan> {
  if (ctx.declaration.status === "mismatch") return emptyPlan([]);
  const { declared, judgedByKind, unaudited } =
    judgement ?? judgeUniqueConstraints(ctx);
  if (judgedByKind.size === 0) return emptyPlan(unaudited);
  // The claim relation is read by its physical name. A backend that declares
  // none may keep its claims in another layout, so nothing is judged there.
  const { tableNames } = ctx;
  if (tableNames === undefined) {
    return emptyPlan(declared);
  }

  const reads = await readAudit(ctx, tableNames, judgedByKind);
  const { graphId } = ctx;

  // Value duplicates, and the constraint groups they block.
  const liveHolders: LiveHolder[] = reads.items.flatMap((item) =>
    item.live && item.derivedKey !== undefined ?
      [
        {
          owner: item.owner,
          axis: item.axis,
          probeAxes: item.probeAxes,
          constraintName: item.constraintName,
          key: item.derivedKey,
        },
      ]
    : [],
  );
  const liveByValue = groupBy(liveHolders, (holder) =>
    encodeTupleKey([holder.constraintName, holder.key]),
  );
  const duplicates = [...liveByValue.values()].flatMap((holders) =>
    valueDuplicates(graphId, holders),
  );
  const blockedGroups = new Set(
    duplicates.flatMap((duplicate) => duplicate.groups),
  );

  const findings: PlannedUniquenessClaimFinding[] = [];
  const lockOwners = new Map<string, ClaimOwner>();
  const lock = (owner: ClaimOwner): void => {
    lockOwners.set(claimOwnerKey(owner), owner);
  };
  const blocked = (
    finding: UniquenessClaimFinding,
    reason: UniquenessClaimBlockReason,
  ): void => {
    findings.push({ finding, outcome: { kind: "blocked", reason } });
  };
  const repaired = (
    finding: UniquenessClaimFinding,
    write: UniquenessClaimWrite,
  ): void => {
    findings.push({ finding, outcome: { kind: "repair", write } });
  };
  // A finding the plan would repair waits, when nothing persisted establishes
  // which declaration wrote the constraint's data, on the caller's statement.
  const attested = new Set(
    ctx.writerEvidence.attested.map((ref) => constraintRefKey(ref)),
  );
  const attestationRequired = new Map<string, UniquenessWriterAttestation>();
  const attestedByOperator = new Map<string, UniquenessWriterAttestation>();
  /** Whether `item`'s repair may proceed; records the statement it rests on. */
  const writerEstablished = (
    item: HolderItem,
    finding: UniquenessClaimFinding,
  ): boolean => {
    const kind = item.owner.concreteKind;
    const reason = writerAttestationReason(ctx, kind);
    if (reason === undefined) return true;
    const ref = { kind, constraintName: item.constraintName };
    const key = constraintRefKey(ref);
    if (attested.has(key)) {
      attestedByOperator.set(key, { ...ref, reason });
      return true;
    }
    attestationRequired.set(key, { ...ref, reason });
    blocked(finding, "declarationUnattested");
    return false;
  };

  // 1. Stale live claims. A soft-deleted holder's claim of its own value is
  // released; every other stale claim is reported and left.
  const releasedRows = new Set<string>();
  for (const item of reads.items) {
    for (const claim of item.held) {
      if (claim.released) continue;
      const represents = representsHeldValue(item, claim);
      if (item.live && represents) continue;
      const finding: UniquenessClaimStaleFinding = {
        family: "nodeUniquenessClaimStale",
        target: claimTarget(graphId, claim),
        owner: item.owner,
        expectedKey: item.live ? item.derivedKey : undefined,
      };
      if (!represents) {
        blocked(finding, "unproven");
      } else if (blockedGroups.has(item.group)) {
        blocked(finding, "duplicate");
      } else if (writerEstablished(item, finding)) {
        repaired(finding, {
          op: "release",
          owner: item.owner,
          axis: claim.axis,
          constraintName: claim.constraintName,
          key: claim.key,
        });
        releasedRows.add(
          claimRowIdentity(claim.axis, claim.constraintName, claim.key),
        );
        lock(item.owner);
      }
    }
  }

  // The live claim at a row once the plan's releases have run.
  const liveAfterReleases = (
    row: string,
  ): StoredUniquenessClaim | undefined => {
    const claim = reads.claimsByRow.get(row);
    return claim !== undefined && !claim.released && !releasedRows.has(row) ?
        claim
      : undefined;
  };

  // 2. Live holders without a live claim of their key.
  const takenLiveRows = new Set<string>();
  const releasedClaimsTakenOver: UniquenessReleasedClaimTakeover[] = [];
  for (const item of reads.items) {
    const { derivedKey } = item;
    if (!item.live || derivedKey === undefined) continue;
    const fenced = item.held.some(
      (claim) =>
        !claim.released &&
        claim.key === derivedKey &&
        item.probeAxes.includes(claim.axis),
    );
    if (fenced) continue;
    const position = {
      axis: item.axis,
      constraintName: item.constraintName,
      key: derivedKey,
    };
    const finding: UniquenessClaimMissingFinding = {
      family: "nodeUniquenessClaimMissing",
      target: claimTarget(graphId, position),
      owner: item.owner,
      released: false,
    };
    if (blockedGroups.has(item.group)) {
      blocked(finding, "duplicate");
      continue;
    }
    if (!claimKeyIsStorable(derivedKey)) {
      blocked(finding, "unstorable");
      continue;
    }
    if (holdsOnlyUnexplainedLiveClaims(item)) {
      blocked(finding, "unproven");
      continue;
    }
    const occupied = item.probeAxes.some((probeAxis) => {
      const holder = liveAfterReleases(
        claimRowIdentity(probeAxis, item.constraintName, derivedKey),
      );
      return (
        holder !== undefined && !isSameClaimOwner(holder.owner, item.owner)
      );
    });
    if (occupied) {
      blocked(finding, "occupied");
      continue;
    }
    if (!writerEstablished(item, finding)) continue;
    const row = claimRowIdentity(item.axis, item.constraintName, derivedKey);
    // Not occupied, so a row here is released once the plan's releases run.
    const takenOver = reads.claimsByRow.get(row);
    if (takenOver !== undefined) {
      lock(takenOver.owner);
      if (!isSameClaimOwner(takenOver.owner, item.owner)) {
        releasedClaimsTakenOver.push({
          target: claimTarget(graphId, takenOver),
          owner: takenOver.owner,
          by: item.owner,
        });
      }
    }
    lock(item.owner);
    takenLiveRows.add(row);
    repaired(finding, {
      op: "take",
      ...position,
      owner: item.owner,
      released: false,
    });
  }

  // 3. Soft-deleted holders whose released claim encodes their value only in
  // an older form, and whom no claim answers a get-or-create of the value.
  const owed: Readonly<{
    item: HolderItem;
    finding: UniquenessClaimMissingFinding;
  }>[] = [];
  for (const item of reads.items) {
    const { derivedKey, legacyKey } = item;
    if (item.live || derivedKey === undefined || legacyKey === undefined) {
      continue;
    }
    if (legacyKey === derivedKey) continue;
    const evidence = item.held.some(
      (claim) => claim.key === legacyKey && item.probeAxes.includes(claim.axis),
    );
    if (!evidence) continue;
    const rowAt = (probeAxis: string): string =>
      claimRowIdentity(probeAxis, item.constraintName, derivedKey);
    const isLive = (row: string): boolean =>
      takenLiveRows.has(row) || liveAfterReleases(row) !== undefined;
    const answersAt = (row: string): readonly (boolean | undefined)[] => {
      const claim = reads.claimsByRow.get(row);
      return claim === undefined ?
          []
        : [releasedRowAnswers(ctx, reads, judgedByKind, claim)];
    };
    // The holder's own lookup: a live claim answers it first, whoever holds
    // it, and a released claim that names its holder answers it already.
    const ownRows = item.probeAxes.map((probeAxis) => rowAt(probeAxis));
    if (ownRows.some((row) => isLive(row))) continue;
    const answers = new Set(ownRows.flatMap((row) => answersAt(row)));
    if (answers.has(true)) continue;
    // Every other lookup that probes the axis the claim would sit at (another
    // kind declaring the constraint at a wider scope) would read the new claim
    // too. Where one of them is already answered, or may be, the claim would
    // change whom it resurrects.
    const otherRows = lookupAxesReaching(ctx, item.constraintName, item.axis)
      .filter((probeAxis) => !item.probeAxes.includes(probeAxis))
      .map((probeAxis) => rowAt(probeAxis));
    const otherLookupAnswered = otherRows.some(
      (row) => isLive(row) || answersAt(row).some((answer) => answer !== false),
    );
    // Another node's released claim at the owed row answers no lookup of
    // the value (else the holder's own lookup would be answered), but the
    // take would replace it, and which of the two created the value first is
    // not in the rows.
    const occupant = reads.claimsByRow.get(rowAt(item.axis));
    const replacesAnother =
      occupant !== undefined && !isSameClaimOwner(occupant.owner, item.owner);
    const position = {
      axis: item.axis,
      constraintName: item.constraintName,
      key: derivedKey,
    };
    const finding: UniquenessClaimMissingFinding = {
      family: "nodeUniquenessClaimMissing",
      target: claimTarget(graphId, position),
      owner: item.owner,
      released: true,
    };
    if (blockedGroups.has(item.group)) {
      blocked(finding, "duplicate");
    } else if (!claimKeyIsStorable(derivedKey)) {
      blocked(finding, "unstorable");
    } else if (
      answers.has(undefined) ||
      otherLookupAnswered ||
      replacesAnother
    ) {
      blocked(finding, "unproven");
    } else {
      owed.push({ item, finding });
    }
  }
  // Two soft-deleted holders owed one value where one lookup would read both
  // claims (their axes compete, or a third kind declaring the constraint at
  // a wider scope probes both): which one a get-or-create would have
  // resurrected is not provable.
  const owedByValue = groupBy(owed, ({ item }) =>
    encodeTupleKey([item.constraintName, item.derivedKey ?? ""]),
  );
  for (const candidates of owedByValue.values()) {
    for (const { item, finding } of candidates) {
      const readTogether = lookupAxesReaching(
        ctx,
        item.constraintName,
        item.axis,
      );
      const contested = candidates.some(
        (other) =>
          other.item !== item &&
          (sameRowClaimsCompete(
            { entry: { axis: item.axis }, probeKinds: item.probeAxes },
            {
              entry: { axis: other.item.axis },
              probeKinds: other.item.probeAxes,
            },
          ) ||
            readTogether.includes(other.item.axis)),
      );
      if (contested) {
        blocked(finding, "unproven");
        continue;
      }
      if (!writerEstablished(item, finding)) continue;
      // No other node's claim sits at the owed row (`replacesAnother`), so
      // the take replaces nothing but, at most, the holder's own row.
      lock(item.owner);
      repaired(finding, {
        op: "take",
        owner: item.owner,
        axis: finding.target.axis,
        constraintName: item.constraintName,
        key: finding.target.key,
        released: true,
      });
    }
  }

  // Claims whose holder row no longer exists: reported, never released. No
  // lock excludes a create that reuses the id while a repair runs, and a
  // release would drop that create's claim.
  const unowned: UniquenessClaimStaleFinding[] = [];
  for (const [ownerKey, owned] of reads.claimsByOwner) {
    if (reads.holders.has(ownerKey)) continue;
    const owner = owned[0]?.owner;
    if (owner === undefined) continue;
    const constraintNames = new Set(
      (judgedByKind.get(owner.concreteKind) ?? []).map(
        (constraint) => constraint.name,
      ),
    );
    for (const claim of owned) {
      if (claim.released || !constraintNames.has(claim.constraintName)) {
        continue;
      }
      unowned.push({
        family: "nodeUniquenessClaimStale",
        target: claimTarget(graphId, claim),
        owner,
        expectedKey: undefined,
      });
    }
  }

  return {
    findings,
    duplicates: duplicates.map((duplicate): UniquenessValueDuplicate => ({
      family: duplicate.family,
      target: duplicate.target,
      owners: duplicate.owners,
    })),
    unowned,
    unaudited,
    releasedClaimsTakenOver,
    attestationRequired: sortedAttestations(attestationRequired),
    attestedByOperator: sortedAttestations(attestedByOperator),
    lockOwners: [...lockOwners.values()],
  };
}
