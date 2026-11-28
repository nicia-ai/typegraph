/**
 * Which uniqueness claims no longer fence the value their holder stores.
 *
 * A claim fences a value only while its key bytes are the ones a create of
 * that value derives, because the claim relation's primary key is what makes
 * two claimants collide. A claim an earlier release keyed in another form (an
 * object in its `.default()` literal's key order, a date under its unquoted
 * ISO text) holds the same value under bytes no create derives, so a create
 * of the value is admitted beside it, and an update that moves no key leaves
 * it alone. Scanning the claim relation alone cannot see this: the stale
 * claim and the duplicate's claim sit on two different rows. Each holder's
 * key is therefore derived again from the row it stores, through the one key
 * owner every write uses ({@link nodeClaimEntries} → `uniqueConstraintKey`),
 * and compared with the claims it holds.
 *
 * This module plans; it writes nothing. `verifyConstraintFences` reports the
 * plan's findings and `repairUniquenessClaims` applies them
 * (`./uniqueness-claim-repair.ts`), so the audit and the repair cannot
 * disagree about what is stale.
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
import { claimKeyIsRepresentationStable } from "../../constraints/claim-key";
import { type GraphDef } from "../../core/define-graph";
import { objectSchemaShape } from "../../core/kind-schema";
import { type UniqueConstraint } from "../../core/types";
import {
  createSqlSchema,
  type SqlTableNames,
} from "../../query/compiler/schema";
import { sql } from "../../query/sql-fragment";
import { asCompiledRowsSql } from "../../query/sql-intent";
import { type KindRegistry } from "../../registry/kind-registry";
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
import { sameRowClaimsCompete } from "./resolved-node-claims";

/** Rows per claim-relation page. */
const CLAIM_PAGE_SIZE = 1000;
/** Node rows per `findNodesByKind` page. */
const NODE_PAGE_SIZE = 500;

/**
 * A live claim whose key is not the one its owner derives today: an old-form
 * key, a claim of a soft-deleted holder, a claim whose `where` predicate no
 * longer holds, or a claim whose holder row is gone. It reserves its bytes
 * for nothing a create derives.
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
 * `released: true`, a soft-deleted holder whose released claim was keyed in
 * another form, so `getOrCreateByConstraint()` cannot find it to resurrect it.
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

/** The holder's state, as the planned work needs it. */
type HolderState = "live" | "deleted";

/**
 * The claim work one owner's constraint needs. `group` names the constraint
 * at its axis: a duplicate in a group blocks every item of the group.
 */
export type UniquenessClaimWork = Readonly<{
  owner: ClaimOwner;
  constraintName: string;
  group: string;
  /** The constraint's claim axis for the owner's kind. */
  axis: string;
  holder: HolderState;
  /** The key the owner derives, when its `where` holds. */
  derivedKey: string | undefined;
  /** The live claims to release. */
  stale: readonly StoredUniquenessClaim[];
  /** The claim to take, live or released, when one is owed. */
  missing: "live" | "released" | undefined;
}>;

/**
 * A unique constraint whose keys the audit does not judge: one of its fields
 * can key a value two ways ({@link claimKeyIsRepresentationStable}).
 */
export type UnauditedUniqueConstraint = Readonly<{
  kind: string;
  constraintName: string;
}>;

/** What the audit found and what a repair would do about it. */
export type UniquenessClaimPlan = Readonly<{
  work: readonly UniquenessClaimWork[];
  /** Each with the constraint groups it blocks. */
  duplicates: readonly (UniquenessValueDuplicate & {
    groups: readonly string[];
  })[];
  /** Live claims whose holder row is gone: reported, never released. */
  unowned: readonly UniquenessClaimStaleFinding[];
  unaudited: readonly UnauditedUniqueConstraint[];
}>;

/** One row of the claim relation. */
type StoredUniquenessClaim = Readonly<{
  axis: string;
  constraintName: string;
  key: string;
  owner: ClaimOwner;
  released: boolean;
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

/** A soft-deleted holder competing to own a released claim nobody holds. */
type ReleasedCandidate = Readonly<{
  itemIndex: number;
  deletedAt: string;
  axis: string;
  probeAxes: readonly string[];
}>;

/** Mutable while the audit builds it; frozen into {@link UniquenessClaimWork}. */
type WorkDraft = {
  -readonly [K in keyof UniquenessClaimWork]: UniquenessClaimWork[K];
};

/** A live node storing a value under one constraint, as a create would claim it. */
type LiveHolder = Readonly<{
  owner: ClaimOwner;
  axis: string;
  probeAxes: readonly string[];
  constraintName: string;
  key: string;
}>;

/** Whether two holders of one value would refuse each other's create. */
function holdersCompete(left: LiveHolder, right: LiveHolder): boolean {
  return (
    !isSameClaimOwner(left.owner, right.owner) &&
    sameRowClaimsCompete(
      { entry: { axis: left.axis }, probeKinds: left.probeAxes },
      { entry: { axis: right.axis }, probeKinds: right.probeAxes },
    )
  );
}

/**
 * The value duplicates among the live holders of one `(constraint, key)`: each
 * set of two or more owners connected by competition. A duplicate names the
 * widest-probing member's claim row and blocks the constraint at every
 * member's axis.
 */
function valueDuplicates(
  graphId: string,
  holders: readonly LiveHolder[],
): UniquenessClaimPlan["duplicates"] {
  const component = holders.map((_, index) => index);
  const root = (index: number): number => {
    let current = index;
    while (component[current] !== current)
      current = component[current] ?? current;
    return current;
  };
  for (const [leftIndex, left] of holders.entries()) {
    for (const [offset, right] of holders.slice(leftIndex + 1).entries()) {
      if (!holdersCompete(left, right)) continue;
      component[root(leftIndex + 1 + offset)] = root(leftIndex);
    }
  }
  const members = groupBy(holders.entries(), ([index]) => root(index));
  return [...members.values()].flatMap((entries) => {
    const group = entries.map(([, holder]) => holder);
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
 * field keys each value one way whichever rendering reaches the key owner
 * ({@link claimKeyIsRepresentationStable}). Elsewhere a create's claim and the
 * key the stored row derives legitimately differ, so comparing them would
 * call a valid claim stale.
 */
function judgedConstraints(
  schema: z.ZodType,
  constraints: readonly UniqueConstraint[],
): Readonly<{
  judged: readonly UniqueConstraint[];
  unjudged: readonly UniqueConstraint[];
}> {
  const shape = objectSchemaShape(schema) ?? {};
  const stable = (constraint: UniqueConstraint): boolean =>
    constraint.fields.every((field) => {
      const fieldSchema = shape[field];
      return (
        fieldSchema !== undefined && claimKeyIsRepresentationStable(fieldSchema)
      );
    });
  return {
    judged: constraints.filter((constraint) => stable(constraint)),
    unjudged: constraints.filter((constraint) => !stable(constraint)),
  };
}

/**
 * THE audit: every stale claim, every missing claim, and every value two live
 * holders store under one constraint, for every kind that declares a unique
 * constraint whose keys it can judge. A graph that declares none reads
 * nothing.
 */
export async function planUniquenessClaimRepair(
  ctx: UniquenessClaimAuditContext,
): Promise<UniquenessClaimPlan> {
  const declaringKinds = Object.entries(ctx.graph.nodes)
    .filter(([, registration]) => (registration.unique ?? []).length > 0)
    .toSorted(([left], [right]) => compareStrings(left, right));
  const unaudited: UnauditedUniqueConstraint[] = [];
  const judgedByKind = new Map<string, readonly UniqueConstraint[]>();
  for (const [kind, registration] of declaringKinds) {
    const { judged, unjudged } = judgedConstraints(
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
  if (judgedByKind.size === 0) {
    return { work: [], duplicates: [], unowned: [], unaudited };
  }
  // The claim relation is read by its physical name. A backend that declares
  // none may keep its claims in another layout, so nothing is judged there.
  const { tableNames } = ctx;
  if (tableNames === undefined) {
    return {
      work: [],
      duplicates: [],
      unowned: [],
      unaudited: declaringKinds.flatMap(([kind, registration]) =>
        (registration.unique ?? []).map((constraint) => ({
          kind,
          constraintName: constraint.name,
        })),
      ),
    };
  }

  const claims = await readStoredClaims(ctx, tableNames);
  const claimsByOwner = groupBy(claims, (claim) => claimOwnerKey(claim.owner));
  const claimRows = new Set(
    claims.map((claim) =>
      claimRowIdentity(claim.axis, claim.constraintName, claim.key),
    ),
  );
  const readOwners = new Set<string>();
  const work: WorkDraft[] = [];
  const liveHolders: LiveHolder[] = [];
  const releasedCandidates = new Map<string, ReleasedCandidate>();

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
        readOwners.add(ownerKey);
        const deletedAt = row.deleted_at;
        const live = deletedAt === undefined;
        const derivedKeys = new Map(
          nodeClaimEntries(
            ctx.registry,
            kind,
            row.id,
            rowPropsToObject(row.props),
            constraints,
            "create",
          )
            .filter((entry) => isUniquenessClaimEntry(entry))
            .map((entry) => [entry.constraintName, entry.key] as const),
        );
        const owned = claimsByOwner.get(ownerKey) ?? [];
        for (const constraint of constraints) {
          const probeAxes = uniquenessProbeKinds(
            kind,
            constraint.scope,
            ctx.registry,
          );
          const axis = probeAxes[0] ?? kind;
          const derivedKey = derivedKeys.get(constraint.name);
          const held = owned.filter(
            (claim) => claim.constraintName === constraint.name,
          );
          const stale = held.filter(
            (claim) => !claim.released && (!live || claim.key !== derivedKey),
          );
          let missing: WorkDraft["missing"];
          if (live && derivedKey !== undefined) {
            liveHolders.push({
              owner,
              axis,
              probeAxes,
              constraintName: constraint.name,
              key: derivedKey,
            });
            const fenced = held.some(
              (claim) =>
                !claim.released &&
                claim.key === derivedKey &&
                probeAxes.includes(claim.axis),
            );
            if (!fenced) missing = "live";
          }
          // A soft-deleted holder whose claims were keyed in another form,
          // and whose value's key no row holds: `getOrCreateByConstraint()`
          // would find it through a released claim of that key, had a delete
          // released one. When several such holders store one value, the
          // last deleted takes it, as a later delete's release would have.
          const releasedOwed =
            deletedAt !== undefined &&
            derivedKey !== undefined &&
            held.some((claim) => claim.key !== derivedKey) &&
            !probeAxes.some((probeAxis) =>
              claimRows.has(
                claimRowIdentity(probeAxis, constraint.name, derivedKey),
              ),
            );
          if (releasedOwed) {
            const valueIdentity = claimRowIdentity(
              axis,
              constraint.name,
              derivedKey,
            );
            const incumbent = releasedCandidates.get(valueIdentity);
            if (
              incumbent === undefined ||
              compareStrings(deletedAt, incumbent.deletedAt) > 0
            ) {
              releasedCandidates.set(valueIdentity, {
                itemIndex: work.length,
                deletedAt,
                axis,
                probeAxes,
              });
            }
          }
          work.push({
            owner,
            constraintName: constraint.name,
            group: constraintGroup(constraint.name, axis),
            axis,
            holder: live ? "live" : "deleted",
            derivedKey,
            stale,
            missing,
          });
        }
      }
    }
  }

  // A live holder of the value takes its claim, so no soft-deleted holder of
  // a competing row is owed a released one.
  const liveByRow = groupBy(liveHolders, (holder) =>
    encodeTupleKey([holder.constraintName, holder.key]),
  );
  for (const candidate of releasedCandidates.values()) {
    const item = work[candidate.itemIndex];
    if (item?.derivedKey === undefined) continue;
    const competing = (
      liveByRow.get(encodeTupleKey([item.constraintName, item.derivedKey])) ??
      []
    ).some((holder) =>
      sameRowClaimsCompete(
        { entry: { axis: holder.axis }, probeKinds: holder.probeAxes },
        { entry: { axis: candidate.axis }, probeKinds: candidate.probeAxes },
      ),
    );
    if (!competing) item.missing = "released";
  }

  // Claims whose holder row no longer exists: reported, never released. No
  // lock excludes a create that reuses the id while a repair runs, and a
  // release by owner would drop that create's claim.
  const unowned: UniquenessClaimStaleFinding[] = [];
  for (const [ownerKey, owned] of claimsByOwner) {
    if (readOwners.has(ownerKey)) continue;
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
        target: {
          relation: "uniques",
          graphId: ctx.graphId,
          axis: claim.axis,
          constraintName: claim.constraintName,
          key: claim.key,
        },
        owner,
        expectedKey: undefined,
      });
    }
  }

  return {
    work: work.filter(
      (item) => item.stale.length > 0 || item.missing !== undefined,
    ),
    duplicates: [...liveByRow.values()].flatMap((holders) =>
      valueDuplicates(ctx.graphId, holders),
    ),
    unowned,
    unaudited,
  };
}

/** The findings one work item reports, unsorted. */
export function uniquenessClaimFindings(
  graphId: string,
  item: UniquenessClaimWork,
): readonly UniquenessClaimFinding[] {
  const stale = item.stale.map((claim): UniquenessClaimStaleFinding => ({
    family: "nodeUniquenessClaimStale",
    target: {
      relation: "uniques",
      graphId,
      axis: claim.axis,
      constraintName: claim.constraintName,
      key: claim.key,
    },
    owner: item.owner,
    expectedKey: item.holder === "live" ? item.derivedKey : undefined,
  }));
  if (item.missing === undefined || item.derivedKey === undefined) return stale;
  return [
    ...stale,
    {
      family: "nodeUniquenessClaimMissing",
      target: {
        relation: "uniques",
        graphId,
        axis: item.axis,
        constraintName: item.constraintName,
        key: item.derivedKey,
      },
      owner: item.owner,
      released: item.missing === "released",
    },
  ];
}
