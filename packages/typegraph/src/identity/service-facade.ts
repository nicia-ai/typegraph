import { dispatch, operationFacts } from "../backend/statements";
import { type GraphDef } from "../core/define-graph";
import {
  ConfigurationError,
  IdentityContradictionError,
  type IdentityContradictionErrorDetails,
} from "../errors";
import { type SqlSchema } from "../query/compiler/schema";
import { getDialect } from "../query/dialect";
import { sql } from "../query/sql-fragment";
import { asCompiledSelectSql } from "../query/sql-intent";
import { markNativeTransactionLowerOrderLock } from "../store/native-transaction-state";
import {
  enterCall,
  enterOperation,
  type EntryScope,
  type OperationEntry,
  operationEntryBackend,
  operationEntrySession,
  runSettledCall,
  type StatementBackend,
} from "../store/operation-scope";
import { runInWriteTransaction } from "../store/operations/write-transaction";
import {
  type IdentityTransitionNoteFunction,
  withRecordedIdentityMutationTarget,
} from "../store/recorded-capture";
import type { IdentityWriteCounterName } from "../store/transaction-receipt";
import { chunk } from "../utils/array";
import { compareCodePoints } from "../utils/compare";
import { nowIso } from "../utils/date";
import { requireDefined } from "../utils/presence";
import { settleAll } from "../utils/settle-all";
import { identityAssertionSemanticKey } from "./assertion-key";
import {
  decodeIdentityClassCursor,
  encodeIdentityClassCursor,
} from "./class-cursor";
import {
  IDENTITY_ASSERTION_COLUMNS,
  identityNodeSnapshotSource,
  identityNodeVisibilitySql,
  identitySqlCoordinate,
} from "./historical-sql";
import {
  identityReplay,
  identityTransitionsOf,
  identityTransitionWalkRequest,
} from "./replay";
import {
  normalizeIdentityAssertionRow,
  type RawIdentityAssertionRow,
} from "./row-codec";
import { isSeparated } from "./separation";
import type { DifferentAssertionIndex } from "./service-components";
import {
  classHasDisjointKinds,
  closureMismatchError,
  identityActiveKinds,
  indexDifferentAssertion,
  kindSetsHaveDisjointKinds,
  mergeDifferentAssertionRoots,
  requireLiveEndpoints,
  UnionFind,
} from "./service-components";
import {
  assertPair,
  buildAssertionRow,
  type ClassTransitionNoteContext,
  createIdentityWindowValidator,
  currentAssertionForPair,
  currentClassKey,
  type IdentityAssertionRequest,
  identityAssertionRequest,
  identityAssertionRequests,
  insertAssertionRows,
  noteClassTransitions,
  replaceAffectedClosure,
  replaceSeparationForReferences,
} from "./service-mutation";
import type { Backend, IdentityTouch } from "./service-read";
import {
  assertionResult,
  clampValidTo,
  compareReferences,
  containsRef,
  isCurrentClosureCoordinate,
  loadAssertionsTouching,
  loadCurrentStructuralClassComponents,
  loadCurrentStructuralClasses,
  loadCurrentVisibleMembers,
  loadHistoricalClasses,
  loadSpanningDifferentAssertion,
  lockIdentityGraph,
  normalizePair,
  publicAssertion,
  publicNodeRef,
  refKey,
  registeredPlainRef,
  visibleMembersAtCoordinate,
} from "./service-read";
import {
  type IdentityCallContext,
  type IdentityTransferAssertion,
} from "./service-types";
import type { IdentityStatementSource } from "./sql-target";
import {
  executeIdentityStatement,
  identityChunkSize,
  MAX_REFERENCE_CHUNK_SIZE,
  type PlainNodeRef,
} from "./sql-target";
import { type IdentityAssertionStorageRow } from "./storage-types";
import {
  type IdentityAssertionResult,
  type IdentityClassPage,
  type IdentityClassPageOptions,
  type IdentityFacade,
  type IdentityReadFacade,
  type IdentityRelation,
  type IdentitySamePathStep,
} from "./types";
import { resolveIdentityValidityWindow } from "./validity-window";

function assertionSemanticKey(
  relation: IdentityRelation,
  a: PlainNodeRef,
  b: PlainNodeRef,
): string {
  return identityAssertionSemanticKey(relation, a, b);
}

async function bulkAssertPairs<G extends GraphDef>(
  ctx: IdentityCallContext<G>,
  target: IdentityStatementSource,
  relation: IdentityRelation,
  requests: readonly IdentityAssertionRequest[],
  touch: IdentityTouch,
  noteTransition: IdentityTransitionNoteFunction,
): Promise<readonly IdentityAssertionResult<G>[]> {
  if (requests.length === 0) return [];
  const normalizedPairs = requests.map((request) => request.pair);
  const endpoints = normalizedPairs.flatMap(([a, b]) => [a, b]);
  await requireLiveEndpoints(target, ctx.schema, ctx.graphId, endpoints);

  const classes = await loadCurrentStructuralClassComponents(
    target,
    ctx.schema,
    ctx.graphId,
    endpoints,
  );
  const structuralByKey = new Map<string, PlainNodeRef>();
  for (const members of classes.values()) {
    for (const member of members) structuralByKey.set(refKey(member), member);
  }
  const structuralNodes = [...structuralByKey.values()];
  const persistedAssertions = await loadAssertionsTouching(
    target,
    ctx.schema,
    ctx.graphId,
    structuralNodes,
    undefined,
  );
  const bySemanticKey = new Map(
    persistedAssertions.map((assertion) => [
      assertionSemanticKey(
        assertion.rel,
        { kind: assertion.a_kind, id: assertion.a_id },
        { kind: assertion.b_kind, id: assertion.b_id },
      ),
      assertion,
    ]),
  );

  // Build the union-find ONCE (structural nodes + same-id groups + persisted
  // same-assertions), then union each accepted same pair into it. Per-root kind
  // sets make disjointness independent of class cardinality, and the symmetric
  // different-root index avoids rescanning every persisted assertion per pair.
  const unionFind = new UnionFind();
  const allReferences = new Map<string, PlainNodeRef>();
  const byId = new Map<string, PlainNodeRef[]>();
  for (const ref of structuralNodes) {
    unionFind.add(ref);
    allReferences.set(refKey(ref), ref);
    const group = byId.get(ref.id) ?? [];
    group.push(ref);
    byId.set(ref.id, group);
  }
  if (ctx.sameIdAcrossKinds === "fold") {
    for (const group of byId.values()) {
      const first = group[0];
      if (first === undefined) continue;
      for (const member of group.slice(1)) unionFind.union(first, member);
    }
  }
  for (const assertion of persistedAssertions) {
    const endpointA = { kind: assertion.a_kind, id: assertion.a_id };
    const endpointB = { kind: assertion.b_kind, id: assertion.b_id };
    if (assertion.rel === "same") {
      unionFind.union(endpointA, endpointB);
    } else {
      unionFind.add(endpointA);
      unionFind.add(endpointB);
    }
    allReferences.set(refKey(endpointA), endpointA);
    allReferences.set(refKey(endpointB), endpointB);
  }
  const kindsByRoot = new Map<string, Set<string>>();
  for (const ref of allReferences.values()) {
    const root = unionFind.root(ref);
    const kinds = kindsByRoot.get(root) ?? new Set<string>();
    kinds.add(ref.kind);
    kindsByRoot.set(root, kinds);
  }
  const differentByRoot: DifferentAssertionIndex = new Map();
  for (const assertion of persistedAssertions) {
    if (assertion.rel !== "different") continue;
    const rootA = unionFind.root({
      kind: assertion.a_kind,
      id: assertion.a_id,
    });
    const rootB = unionFind.root({
      kind: assertion.b_kind,
      id: assertion.b_id,
    });
    indexDifferentAssertion(differentByRoot, rootA, rootB, assertion);
  }

  const createdRows: IdentityAssertionStorageRow[] = [];
  const results: IdentityAssertionResult<G>[] = [];
  const closureReferences: PlainNodeRef[] = [];
  const timestamp = nowIso();
  const operation: IdentityContradictionErrorDetails["operation"] =
    relation === "same" ? "assertSame" : "assertDifferent";

  for (const [a, b] of normalizedPairs) {
    const semanticKey = assertionSemanticKey(relation, a, b);
    const existing = bySemanticKey.get(semanticKey);
    if (existing !== undefined) {
      results.push(assertionResult(publicAssertion(existing), "existing"));
      continue;
    }
    const rootA = unionFind.root(a);
    const rootB = unionFind.root(b);
    if (relation === "different") {
      if (rootA === rootB) {
        throw new IdentityContradictionError({
          operation,
          a,
          b,
          reason: "same-class",
        });
      }
    } else {
      const spanning = differentByRoot.get(rootA)?.get(rootB);
      if (spanning !== undefined) {
        throw new IdentityContradictionError({
          operation,
          a,
          b,
          reason: "different-assertion",
          conflictingAssertionId: spanning.id,
        });
      }
      const disjointKinds = kindSetsHaveDisjointKinds(
        ctx.registry,
        kindsByRoot.get(rootA) ?? new Set([a.kind]),
        kindsByRoot.get(rootB) ?? new Set([b.kind]),
      );
      if (disjointKinds !== undefined) {
        throw new IdentityContradictionError({
          operation,
          a,
          b,
          reason: "disjoint-kinds",
          conflictingKinds: disjointKinds,
        });
      }
    }
    const row = buildAssertionRow(ctx.graphId, relation, a, b, timestamp);
    createdRows.push(row);
    bySemanticKey.set(semanticKey, row);
    results.push(assertionResult(publicAssertion(row), "created"));
    if (relation === "same") {
      closureReferences.push(a, b);
      if (rootA !== rootB) {
        unionFind.union(a, b);
        const survivingRoot = unionFind.root(a);
        const retiredRoot = survivingRoot === rootA ? rootB : rootA;
        const survivingKinds =
          kindsByRoot.get(survivingRoot) ?? new Set<string>();
        const retiredKinds = kindsByRoot.get(retiredRoot);
        if (retiredKinds !== undefined) {
          for (const kind of retiredKinds) survivingKinds.add(kind);
        }
        kindsByRoot.delete(retiredRoot);
        kindsByRoot.set(survivingRoot, survivingKinds);
        mergeDifferentAssertionRoots(
          differentByRoot,
          survivingRoot,
          retiredRoot,
        );
      }
    }
  }

  await insertAssertionRows(target, ctx.schema, createdRows);
  for (const row of createdRows) touch(ctx.graphId, row.id, row);
  if (closureReferences.length > 0) {
    const transitions = await replaceAffectedClosure(
      target,
      ctx.schema,
      ctx.graphId,
      closureReferences,
      ctx.sameIdAcrossKinds,
    );
    noteClassTransitions(ctx.graphId, noteTransition, transitions, {
      cause: "assert",
      assertions: createdRows,
      validAt: timestamp,
    });
  } else {
    await replaceSeparationForReferences(
      target,
      ctx.schema,
      ctx.graphId,
      createdRows.flatMap((row) => [
        { kind: row.a_kind, id: row.a_id },
        { kind: row.b_kind, id: row.b_id },
      ]),
    );
  }
  return results;
}

async function bulkAssertWindowedPairs<G extends GraphDef>(
  ctx: IdentityCallContext<G>,
  target: IdentityStatementSource,
  relation: IdentityRelation,
  requests: readonly IdentityAssertionRequest[],
  touch: IdentityTouch,
  noteTransition: IdentityTransitionNoteFunction,
  operationInstant: string,
): Promise<readonly IdentityAssertionResult<G>[]> {
  const windowRequests = requests.map((request) => ({
    references: request.pair,
    window: resolveIdentityValidityWindow(request.window, operationInstant),
  }));
  const windowValidator = await createIdentityWindowValidator(
    ctx,
    target,
    windowRequests,
    operationInstant,
  );
  const results: IdentityAssertionResult<G>[] = [];
  for (const request of requests) {
    results.push(
      await assertPair(
        ctx,
        target,
        relation,
        request,
        touch,
        noteTransition,
        operationInstant,
        windowValidator,
      ),
    );
  }
  return results;
}

async function findCurrentAssertionById(
  target: IdentityStatementSource,
  schema: SqlSchema,
  graphId: string,
  id: string,
): Promise<IdentityAssertionStorageRow | undefined> {
  const rows = await dispatch<RawIdentityAssertionRow>(
    target,
    "execute",
    asCompiledSelectSql(sql`
      SELECT ${IDENTITY_ASSERTION_COLUMNS}
      FROM ${schema.identityAssertionsTable}
      WHERE graph_id = ${graphId}
        AND id = ${id}
        AND valid_to IS NULL
        AND deleted_at IS NULL
      LIMIT 1
    `),
  );
  return rows[0] === undefined ?
      undefined
    : normalizeIdentityAssertionRow(rows[0]);
}

/**
 * Ends the currently-open assertion with the given id, returning the ended
 * pre-image (so callers reuse its endpoints for closure repair instead of
 * re-reading the same row) or `undefined` when no open row matched.
 */
async function retractById(
  ctx: IdentityCallContext<GraphDef>,
  target: IdentityStatementSource,
  id: string,
  touch: IdentityTouch,
): Promise<IdentityAssertionStorageRow | undefined> {
  const existing = await findCurrentAssertionById(
    target,
    ctx.schema,
    ctx.graphId,
    id,
  );
  if (existing === undefined) return undefined;
  const now = nowIso();
  const validTo = clampValidTo(now, existing.valid_from);
  const ended = { ...existing, valid_to: validTo, updated_at: now };
  await executeIdentityStatement(
    target,
    sql`
      UPDATE ${ctx.schema.identityAssertionsTable}
      SET valid_to = ${validTo}, updated_at = ${now}
      WHERE graph_id = ${ctx.graphId}
        AND id = ${id}
        AND valid_to IS NULL
    `,
  );
  touch(ctx.graphId, id, ended);
  return ended;
}

async function retractCurrentAssertions(
  ctx: IdentityCallContext<GraphDef>,
  target: IdentityStatementSource,
  ids: readonly string[],
  touch: IdentityTouch,
  resolveValidTo: (
    row: IdentityAssertionStorageRow,
    operationInstant: string,
  ) => string,
): Promise<readonly IdentityAssertionStorageRow[]> {
  const uniqueIds = [...new Set(ids)];
  if (uniqueIds.length === 0) return [];
  const current: IdentityAssertionStorageRow[] = [];
  const readChunkSize = identityChunkSize(target, {
    fixedParameters: 1,
    maxItems: MAX_REFERENCE_CHUNK_SIZE,
    parametersPerItem: 1,
  });
  for (const idChunk of chunk(uniqueIds, readChunkSize)) {
    const placeholders = sql.join(
      idChunk.map((id) => sql`${id}`),
      sql`, `,
    );
    const rows = await dispatch<RawIdentityAssertionRow>(
      target,
      "execute",
      asCompiledSelectSql(sql`
        SELECT ${IDENTITY_ASSERTION_COLUMNS}
        FROM ${ctx.schema.identityAssertionsTable}
        WHERE graph_id = ${ctx.graphId}
          AND id IN (${placeholders})
          AND valid_to IS NULL
          AND deleted_at IS NULL
      `),
    );
    current.push(...rows.map((row) => normalizeIdentityAssertionRow(row)));
  }
  if (current.length === 0) return [];
  const operationInstant = nowIso();
  // A single UPDATE cannot clamp per-row against each row's own valid_from, so
  // group ids by the valid_to they need. Ordinary API retractions share the
  // operation clock; merge retractions preserve each reviewed plan boundary.
  const byValidTo = new Map<string, string[]>();
  const endedById = new Map<string, string>();
  for (const row of current) {
    const validTo = resolveValidTo(row, operationInstant);
    endedById.set(row.id, validTo);
    const group = byValidTo.get(validTo) ?? [];
    group.push(row.id);
    byValidTo.set(validTo, group);
  }
  const updateChunkSize = identityChunkSize(target, {
    fixedParameters: 3,
    maxItems: MAX_REFERENCE_CHUNK_SIZE,
    parametersPerItem: 1,
  });
  for (const [validTo, ids] of byValidTo) {
    for (const idChunk of chunk(ids, updateChunkSize)) {
      const placeholders = sql.join(
        idChunk.map((id) => sql`${id}`),
        sql`, `,
      );
      await executeIdentityStatement(
        target,
        sql`
          UPDATE ${ctx.schema.identityAssertionsTable}
          SET valid_to = ${validTo}, updated_at = ${operationInstant}
          WHERE graph_id = ${ctx.graphId}
            AND id IN (${placeholders})
            AND valid_to IS NULL
        `,
      );
    }
  }
  const currentById = new Map(current.map((row) => [row.id, row]));
  const ended = uniqueIds.flatMap((id) => {
    const row = currentById.get(id);
    if (row === undefined) return [];
    return [
      {
        ...row,
        valid_to: requireDefined(endedById.get(row.id)),
        updated_at: operationInstant,
      },
    ];
  });
  for (const row of ended) {
    touch(ctx.graphId, row.id, { ...row });
  }
  return ended;
}

async function retractByIds(
  ctx: IdentityCallContext<GraphDef>,
  target: IdentityStatementSource,
  ids: readonly string[],
  touch: IdentityTouch,
): Promise<readonly IdentityAssertionStorageRow[]> {
  return retractCurrentAssertions(
    ctx,
    target,
    ids,
    touch,
    (row, operationInstant) => clampValidTo(operationInstant, row.valid_from),
  );
}

/** Ends merge assertions at the exact valid-time boundaries in the reviewed plan. */
export async function retractPlannedAssertions(
  ctx: IdentityCallContext<GraphDef>,
  target: IdentityStatementSource,
  retractions: readonly IdentityTransferAssertion[],
  touch: IdentityTouch,
): Promise<readonly IdentityAssertionStorageRow[]> {
  const retractionById = new Map(
    retractions.map((retraction) => [retraction.id, retraction]),
  );
  return retractCurrentAssertions(
    ctx,
    target,
    retractions.map((retraction) => retraction.id),
    touch,
    (row, operationInstant) => {
      const retraction = requireDefined(retractionById.get(row.id));
      if (retraction.validTo === undefined) {
        throw new ConfigurationError(
          `Identity merge retraction ${retraction.id} is missing validTo.`,
          {
            code: "IDENTITY_MERGE_RETRACTION_REQUIRES_END",
            assertionId: retraction.id,
          },
        );
      }
      return requireDefined(
        resolveIdentityValidityWindow(
          { validFrom: row.valid_from, validTo: retraction.validTo },
          operationInstant,
        ).validTo,
      );
    },
  );
}

/** The body of an identity mutation: its statements go through `target`. */
type IdentityMutationBody<T> = (
  target: Backend,
  touch: IdentityTouch,
  markWritten: () => void,
  noteTransition: IdentityTransitionNoteFunction,
  // The operation the mutation's write frame runs under: a nested identity
  // write the body issues runs in it too.
  frame: OperationEntry,
) => Promise<T>;

export async function runIdentityMutation<G extends GraphDef, T>(
  ctx: IdentityCallContext<G>,
  fn: IdentityMutationBody<T>,
  // Where the mutation enters the write executor: the pooled root, or the
  // operation of a transaction session the caller entered for this call. The
  // caller decides it; nothing here derives it from `ctx.backend`.
  entry: OperationEntry,
): Promise<T> {
  // Track whether the mutation actually touched a row: a successful no-op
  // (retracting an unknown id, an idempotent reassert) must not advance the
  // durable revision clock on revision-tracking stores. `markWritten` is for
  // sub-operations that record their capture touches through their OWN
  // recorded binding (the interchange import does) — the wrapped touch never
  // sees those rows, so the sub-operation must mark the write explicitly or
  // the clock stays unmoved and base@V tokens go stale.
  //
  // A mutable box, not a bare `let`: `runInWriteTransaction` replays this
  // whole call's body as one attempt under the `"optimistic-retry"` tier
  // (a `row`-mechanism write fence with `conflict: "commit-time"`), so a
  // flag declared OUTSIDE the callback below would carry a failed attempt's
  // verdict into the next one. Resetting `touchedBox.touched` at the top of
  // the callback — itself called fresh once per attempt — keeps `didWrite`
  // reading only the committed (or currently running) attempt's own verdict.
  const touchedBox = { touched: false };
  return runInWriteTransaction(
    {
      graphId: ctx.graphId,
      schemaVersion: ctx.schemaVersion,
      historyEnabled: ctx.historyEnabled,
      revisionTrackingEnabled: ctx.revisionTrackingEnabled,
      revisionSchema: ctx.schema,
    },
    entry,
    async (_operation, _lock, _transactionMode, frame) => {
      const target = operationEntryBackend(frame);
      touchedBox.touched = false;
      markNativeTransactionLowerOrderLock(
        operationEntrySession(frame)?.native,
        ctx.graphId,
      );
      await lockIdentityGraph(target, ctx.graphId);
      return withRecordedIdentityMutationTarget(
        frame,
        target,
        (rawTarget, touch, noteTransition) =>
          fn(
            rawTarget,
            (graphId, id, afterImage) => {
              touchedBox.touched = true;
              touch(graphId, id, afterImage);
            },
            () => {
              touchedBox.touched = true;
            },
            (graphId, note) => {
              touchedBox.touched = true;
              noteTransition(graphId, note);
            },
            frame,
          ),
      );
    },
    { didWrite: () => touchedBox.touched },
  );
}

type CurrentIdentityClassPageRow = Readonly<{
  page_index: number | string;
  representative_kind: string;
  representative_id: string;
  member_kind: string | null;
  member_id: string | null;
}>;

async function loadCurrentIdentityClassPage<G extends GraphDef>(
  ctx: IdentityCallContext<G>,
  allKinds: readonly string[],
  kinds: readonly string[],
  limit: number,
  after: PlainNodeRef | undefined,
): Promise<IdentityClassPage<G>> {
  const coordinate = identitySqlCoordinate(ctx.coordinate, nowIso());
  const dialect = getDialect(operationFacts(ctx.backend).dialect);
  const kindValues = sql.join(
    kinds.map((kind) => sql`${kind}`),
    sql`, `,
  );
  const registeredKindValues = sql.join(
    allKinds.map((kind) => sql`${kind}`),
    sql`, `,
  );
  const nodeSource = identityNodeSnapshotSource(
    ctx.schema,
    ctx.graphId,
    coordinate,
  );
  const afterPredicate =
    after === undefined ?
      sql``
    : sql`
      AND (
        ${dialect.binaryText(sql`representative_kind`)} > ${dialect.binaryText(sql`${after.kind}`)}
        OR (
          ${dialect.binaryText(sql`representative_kind`)} = ${dialect.binaryText(sql`${after.kind}`)}
          AND ${dialect.binaryText(sql`representative_id`)} > ${dialect.binaryText(sql`${after.id}`)}
        )
      )
    `;
  const pageLimit = limit === Number.MAX_SAFE_INTEGER ? limit : limit + 1;
  // Ranking, kind eligibility, and page expansion all consume class_members.
  // Without MATERIALIZED, SQLite may inline its node scan into the correlated
  // eligibility check for every representative.
  const rows = await dispatch<CurrentIdentityClassPageRow>(
    ctx.backend,
    "execute",
    asCompiledSelectSql(sql`
      WITH node_snapshot AS (${nodeSource}), visible_nodes AS (
        SELECT n.kind, n.id
        FROM node_snapshot n
        WHERE n.kind IN (${registeredKindValues})
          AND ${identityNodeVisibilitySql(coordinate, "n")}
      ), class_members AS MATERIALIZED (
        SELECT
          COALESCE(anchor.class_kind, visible.kind) AS class_kind,
          COALESCE(anchor.class_id, visible.id) AS class_id,
          visible.kind AS member_kind,
          visible.id AS member_id
        FROM visible_nodes visible
        LEFT JOIN ${ctx.schema.identityClosureTable} anchor
          ON anchor.graph_id = ${ctx.graphId}
         AND anchor.member_kind = visible.kind
         AND anchor.member_id = visible.id
      ), ranked_members AS (
        SELECT
          class_kind, class_id, member_kind, member_id,
          ROW_NUMBER() OVER (
            PARTITION BY class_kind, class_id
            ORDER BY ${dialect.binaryText(sql`member_kind`)},
                     ${dialect.binaryText(sql`member_id`)}
          ) AS representative_rank
        FROM class_members
      ), representatives AS (
        SELECT
          ranked.class_kind, ranked.class_id,
          ranked.member_kind AS representative_kind,
          ranked.member_id AS representative_id
        FROM ranked_members ranked
        WHERE ranked.representative_rank = 1
          AND EXISTS (
            SELECT 1
            FROM class_members requested_member
            WHERE requested_member.class_kind = ranked.class_kind
              AND requested_member.class_id = ranked.class_id
              AND requested_member.member_kind IN (${kindValues})
          )
      ), eligible AS (
        SELECT * FROM representatives
        WHERE 1 = 1 ${afterPredicate}
      ), page_candidates AS (
        SELECT
          eligible.*,
          ROW_NUMBER() OVER (
            ORDER BY ${dialect.binaryText(sql`representative_kind`)},
                     ${dialect.binaryText(sql`representative_id`)}
          ) AS page_index
        FROM eligible
        ORDER BY ${dialect.binaryText(sql`representative_kind`)},
                 ${dialect.binaryText(sql`representative_id`)}
        LIMIT ${pageLimit}
      )
      SELECT
        page.page_index,
        page.representative_kind,
        page.representative_id,
        CASE WHEN page.page_index <= ${limit} THEN member.member_kind ELSE NULL END AS member_kind,
        CASE WHEN page.page_index <= ${limit} THEN member.member_id ELSE NULL END AS member_id
      FROM page_candidates page
      LEFT JOIN class_members member
        ON page.page_index <= ${limit}
       AND member.class_kind = page.class_kind
       AND member.class_id = page.class_id
      ORDER BY page.page_index,
               ${dialect.binaryText(sql`member.member_kind`)},
               ${dialect.binaryText(sql`member.member_id`)}
    `),
  );
  const membersByPage = new Map<number, PlainNodeRef[]>();
  const representativesByPage = new Map<number, PlainNodeRef>();
  let hasMore = false;
  for (const row of rows) {
    const pageIndex = Number(row.page_index);
    if (pageIndex > limit) {
      hasMore = true;
      continue;
    }
    representativesByPage.set(pageIndex, {
      kind: row.representative_kind,
      id: row.representative_id,
    });
    if (row.member_kind === null || row.member_id === null) continue;
    const members = membersByPage.get(pageIndex) ?? [];
    members.push({ kind: row.member_kind, id: row.member_id });
    membersByPage.set(pageIndex, members);
  }
  const pageClasses = [...representativesByPage]
    .toSorted(([left], [right]) => left - right)
    .map(([pageIndex, representative]) => {
      const members = requireDefined(membersByPage.get(pageIndex));
      return {
        representative: publicNodeRef<G>(representative),
        members: members.map((member) => publicNodeRef<G>(member)),
      };
    });
  const last = pageClasses.at(-1)?.representative;
  return {
    classes: pageClasses,
    ...(hasMore && last !== undefined ?
      {
        nextCursor: encodeIdentityClassCursor(
          {
            graphId: ctx.graphId,
            coordinate: ctx.coordinate,
            kinds,
          },
          last,
        ),
      }
    : {}),
  };
}

/**
 * Where an identity facade's calls enter, and the context each call runs
 * under. The Store builds one for each facade it offers: the root facade, a
 * pinned view's read facade, and the facade of each transaction context.
 */
export type IdentityFacadeSource<G extends GraphDef> = Readonly<{
  /**
   * What a call reads BEFORE it enters its operation: its refusals, its
   * capability checks and its SQL compilation. Never a statement target.
   */
  context: IdentityCallContext<G>;
  /**
   * The pooled root backend, or the session of the transaction the facade
   * belongs to: each call enters one operation of it.
   */
  scope: EntryScope;
  /** The context of one call whose statements go through `backend`. */
  callContext: (backend: StatementBackend) => IdentityCallContext<G>;
  /**
   * Optional pre-mutation hook run on the entered operation's backend before
   * reading schema fence metadata or acquiring locks (used by transaction
   * contexts to reconcile clear state after native savepoint rollbacks).
   */
  beforeMutation?: (target: StatementBackend) => Promise<void>;
}>;

/** One facade call, entered: where it enters, and the context it runs under. */
type IdentityCall<G extends GraphDef> = Readonly<{
  entry: OperationEntry;
  ctx: IdentityCallContext<G>;
}>;

/**
 * THE entry of one identity facade read call: one operation of the facade's
 * session (the root itself for a root facade), counted as running on the
 * session until `run` settles, and the context whose statements go through
 * it. Called once per public call, after the call's statement-free refusals,
 * so a refused call enters nothing; everything the call composes runs under
 * the one operation it entered. A read is a call: refused while another
 * call's savepoint unit is open, and in flight, so a unit another call tries
 * to open meanwhile is refused.
 */
async function runIdentityRead<G extends GraphDef, T>(
  source: IdentityFacadeSource<G>,
  run: (call: IdentityCall<G>) => Promise<T>,
): Promise<T> {
  const entry = enterCall(enterOperation(source.scope));
  return runSettledCall(entry, () =>
    run({ entry, ctx: source.callContext(operationEntryBackend(entry)) }),
  );
}

export function createIdentityReadFacade<G extends GraphDef>(
  source: IdentityFacadeSource<G>,
): IdentityReadFacade<G> {
  const ctx = source.context;
  const activeKinds = identityActiveKinds(ctx.registry);
  return {
    async classes(options: IdentityClassPageOptions) {
      if (!Number.isSafeInteger(options.limit) || options.limit < 1)
        throw new ConfigurationError(
          "identity.classes limit must be a positive safe integer.",
        );
      const allKinds = [...activeKinds];
      const kinds = options.kinds ?? allKinds;
      for (const kind of kinds) {
        if (!ctx.registry.nodeKinds.has(kind))
          throw new ConfigurationError(
            `identity.classes received unregistered node kind ${kind}.`,
          );
      }
      let after: PlainNodeRef | undefined;
      if (options.cursor !== undefined) {
        after = decodeIdentityClassCursor(options.cursor, {
          graphId: ctx.graphId,
          coordinate: ctx.coordinate,
          kinds,
        });
      }
      if (kinds.length === 0) return { classes: [] };
      if (
        ctx.coordinate === undefined ||
        isCurrentClosureCoordinate(ctx.coordinate)
      ) {
        if (!operationFacts(ctx.backend).capabilities.windowFunctions)
          throw new ConfigurationError(
            "identity.classes current page requires SQL window functions, but this backend profile declares windowFunctions: false.",
            {
              capability: "windowFunctions",
              operation: "identity.classes current page",
              windowFunctions: false,
            },
            {
              suggestion:
                "Use a backend profile that supports SQL window functions, or avoid this query shape.",
            },
          );
        return runIdentityRead(source, (identityCall) =>
          loadCurrentIdentityClassPage(
            identityCall.ctx,
            allKinds,
            kinds,
            options.limit,
            after,
          ),
        );
      }
      // Narrowed above to a historical coordinate; a closure does not keep a
      // property's narrowing.
      const historicalCoordinate = ctx.coordinate;
      return runIdentityRead(source, async (identityCall) => {
        const call = identityCall.ctx;
        const coordinate = identitySqlCoordinate(
          historicalCoordinate,
          nowIso(),
        );
        const kindValues = sql.join(
          allKinds.map((kind) => sql`${kind}`),
          sql`, `,
        );
        const nodeSource = identityNodeSnapshotSource(
          ctx.schema,
          ctx.graphId,
          coordinate,
        );
        const rows = await dispatch<PlainNodeRef>(
          call.backend,
          "execute",
          asCompiledSelectSql(sql`
            WITH node_snapshot AS (${nodeSource})
            SELECT n.kind, n.id
            FROM node_snapshot n
            WHERE n.kind IN (${kindValues})
              AND ${identityNodeVisibilitySql(coordinate, "n")}
            ORDER BY n.kind, n.id
          `),
        );
        const seeds = rows.map((row) => ({ kind: row.kind, id: row.id }));
        const grouped = new Map<string, Map<string, PlainNodeRef>>();
        const historical = await loadHistoricalClasses(
          call.backend,
          ctx.schema,
          ctx.graphId,
          seeds,
          historicalCoordinate,
          ctx.sameIdAcrossKinds,
          activeKinds,
        );
        for (const value of historical.values()) {
          const members = value.visible;
          if (members.length === 0) continue;
          if (!members.some((member) => kinds.includes(member.kind))) continue;
          const representative = members[0];
          if (representative === undefined) continue;
          const key = refKey(representative);
          if (grouped.has(key)) continue;
          grouped.set(
            key,
            new Map(members.map((member) => [refKey(member), member])),
          );
        }
        const sorted = [...grouped.values()]
          .map((members) =>
            [...members.values()].toSorted((left, right) =>
              compareReferences(left, right),
            ),
          )
          .toSorted((left, right) =>
            compareReferences(
              requireDefined(left[0]),
              requireDefined(right[0]),
            ),
          );
        const remaining = sorted.filter((members) => {
          const first = requireDefined(members[0]);
          return after === undefined || compareReferences(first, after) > 0;
        });
        const selected = remaining.slice(0, options.limit);
        const classes = selected.map((members) => ({
          representative: publicNodeRef<G>(requireDefined(members[0])),
          members: members.map((member) => publicNodeRef<G>(member)),
        }));
        const last = selected.at(-1)?.[0];
        return {
          classes,
          ...(remaining.length > selected.length && last !== undefined ?
            {
              nextCursor: encodeIdentityClassCursor(
                {
                  graphId: ctx.graphId,
                  coordinate: ctx.coordinate,
                  kinds,
                },
                last,
              ),
            }
          : {}),
        };
      });
    },
    async representativeOf(input) {
      const ref = registeredPlainRef(ctx, input);
      return runIdentityRead(source, async (identityCall) => {
        const members = await visibleMembersAtCoordinate(
          identityCall.ctx,
          ref,
          activeKinds,
        );
        return members[0] === undefined ? undefined : publicNodeRef(members[0]);
      });
    },

    async membersOf(input) {
      const ref = registeredPlainRef(ctx, input);
      return runIdentityRead(source, async (identityCall) => {
        const members = await visibleMembersAtCoordinate(
          identityCall.ctx,
          ref,
          activeKinds,
        );
        return members.map((member) => publicNodeRef<G>(member));
      });
    },

    async nodesOf(input) {
      const ref = registeredPlainRef(ctx, input);
      return runIdentityRead(source, async (identityCall) => {
        const call = identityCall.ctx;
        const members = await visibleMembersAtCoordinate(
          call,
          ref,
          activeKinds,
        );
        const nodes = await call.loadNodes(members, call.coordinate);
        return nodes.filter((node) => node !== undefined);
      });
    },

    async areSame(firstInput, secondInput) {
      const first = registeredPlainRef(ctx, firstInput);
      const second = registeredPlainRef(ctx, secondInput);
      return runIdentityRead(source, async (identityCall) => {
        const members = await visibleMembersAtCoordinate(
          identityCall.ctx,
          first,
          activeKinds,
        );
        return containsRef(members, second);
      });
    },

    async areDifferent(firstInput, secondInput) {
      const first = registeredPlainRef(ctx, firstInput);
      const second = registeredPlainRef(ctx, secondInput);
      return runIdentityRead(source, async (identityCall) => {
        const call = identityCall.ctx;
        const { coordinate } = ctx;
        if (
          coordinate === undefined ||
          isCurrentClosureCoordinate(coordinate)
        ) {
          const [firstVisible, secondVisible] = await settleAll([
            () =>
              loadCurrentVisibleMembers(
                call.backend,
                ctx.schema,
                ctx.graphId,
                first,
              ),
            () =>
              loadCurrentVisibleMembers(
                call.backend,
                ctx.schema,
                ctx.graphId,
                second,
              ),
          ]);
          if (firstVisible.length === 0 || secondVisible.length === 0)
            return false;
          const classes = await loadCurrentStructuralClasses(
            call.backend,
            ctx.schema,
            ctx.graphId,
            [first, second],
          );
          const firstClass = requireDefined(classes.get(refKey(first)));
          const secondClass = requireDefined(classes.get(refKey(second)));
          // A boolean is the whole answer here, and the separation relation holds
          // exactly that boolean for a pair of current classes — no assertion has
          // to be named, so the ledger is not read at all.
          const separated = await isSeparated(
            call.backend,
            ctx.schema,
            ctx.graphId,
            currentClassKey(firstClass),
            currentClassKey(secondClass),
            ctx.registry,
          );
          return (
            separated ||
            classHasDisjointKinds(ctx.registry, firstClass, secondClass) !==
              undefined
          );
        }
        const classes = await loadHistoricalClasses(
          call.backend,
          ctx.schema,
          ctx.graphId,
          [first, second],
          coordinate,
          ctx.sameIdAcrossKinds,
          activeKinds,
        );
        const firstClass = requireDefined(classes.get(refKey(first)));
        const secondClass = requireDefined(classes.get(refKey(second)));
        if (firstClass.visible.length === 0 || secondClass.visible.length === 0)
          return false;
        const different = await loadSpanningDifferentAssertion(
          call.backend,
          ctx.schema,
          ctx.graphId,
          firstClass.structural,
          secondClass.structural,
          ctx.coordinate,
        );
        return (
          different !== undefined ||
          classHasDisjointKinds(
            ctx.registry,
            firstClass.structural,
            secondClass.structural,
          ) !== undefined
        );
      });
    },

    async assertionsOf(input) {
      const ref = registeredPlainRef(ctx, input);
      return runIdentityRead(source, async (identityCall) => {
        const call = identityCall.ctx;
        const members = await visibleMembersAtCoordinate(
          call,
          ref,
          activeKinds,
        );
        if (members.length === 0) return [];
        const assertions = await loadAssertionsTouching(
          call.backend,
          ctx.schema,
          ctx.graphId,
          [ref],
          ctx.coordinate,
        );
        return assertions
          .filter(
            (assertion) =>
              (assertion.a_kind === ref.kind && assertion.a_id === ref.id) ||
              (assertion.b_kind === ref.kind && assertion.b_id === ref.id),
          )
          .toSorted((left, right) => compareCodePoints(left.id, right.id))
          .map((assertion) => publicAssertion<G>(assertion));
      });
    },

    async explainSame(firstInput, secondInput) {
      const first = registeredPlainRef(ctx, firstInput);
      const second = registeredPlainRef(ctx, secondInput);
      return runIdentityRead(source, async (identityCall) => {
        const call = identityCall.ctx;
        let structuralMembers: readonly PlainNodeRef[];
        let foldEligibleMembers: readonly PlainNodeRef[];
        if (
          ctx.coordinate === undefined ||
          isCurrentClosureCoordinate(ctx.coordinate)
        ) {
          const visibleMembers = await visibleMembersAtCoordinate(
            call,
            first,
            activeKinds,
          );
          if (!containsRef(visibleMembers, second)) return;
          if (refKey(first) === refKey(second)) return [];
          const classes = await loadCurrentStructuralClassComponents(
            call.backend,
            ctx.schema,
            ctx.graphId,
            [first],
          );
          structuralMembers = [...classes.values()].find((members) =>
            containsRef(members, first),
          ) ?? [first];
          foldEligibleMembers = structuralMembers;
        } else {
          const classes = await loadHistoricalClasses(
            call.backend,
            ctx.schema,
            ctx.graphId,
            [first],
            ctx.coordinate,
            ctx.sameIdAcrossKinds,
            activeKinds,
          );
          const historicalClass = requireDefined(classes.get(refKey(first)));
          if (!containsRef(historicalClass.visible, second)) return;
          if (refKey(first) === refKey(second)) return [];
          structuralMembers = historicalClass.structural;
          foldEligibleMembers = historicalClass.foldEligible;
        }
        if (!containsRef(structuralMembers, second))
          throw closureMismatchError(
            ctx.graphId,
            { first, second, invariant: "class member missing from structure" },
            (
              ctx.coordinate === undefined ||
                isCurrentClosureCoordinate(ctx.coordinate)
            ) ?
              "current"
            : "historical",
          );
        const classKeys = new Set(
          structuralMembers.map((member) => refKey(member)),
        );
        const classAssertions = await loadAssertionsTouching(
          call.backend,
          ctx.schema,
          ctx.graphId,
          structuralMembers,
          ctx.coordinate,
          "same",
        );

        type Previous = Readonly<{
          ref: PlainNodeRef;
          step: IdentitySamePathStep<G>;
        }>;
        const structuralById = new Map<string, PlainNodeRef[]>();
        for (const ref of foldEligibleMembers) {
          const group = structuralById.get(ref.id) ?? [];
          group.push(ref);
          structuralById.set(ref.id, group);
        }
        const assertionEdges = classAssertions
          .filter(
            (assertion) =>
              assertion.rel === "same" &&
              classKeys.has(
                refKey({ kind: assertion.a_kind, id: assertion.a_id }),
              ) &&
              classKeys.has(
                refKey({ kind: assertion.b_kind, id: assertion.b_id }),
              ),
          )
          .map((assertion) => ({
            a: { kind: assertion.a_kind, id: assertion.a_id },
            b: { kind: assertion.b_kind, id: assertion.b_id },
            assertion,
          }));
        const assertionAdjacency = new Map<
          string,
          { ref: PlainNodeRef; via: Previous["step"]["via"] }[]
        >();
        for (const edge of assertionEdges) {
          const edgeValue = publicAssertion<G>(edge.assertion);
          const neighborsA = assertionAdjacency.get(refKey(edge.a)) ?? [];
          neighborsA.push({
            ref: edge.b,
            via: { type: "assertion", assertion: edgeValue },
          });
          assertionAdjacency.set(refKey(edge.a), neighborsA);
          const neighborsB = assertionAdjacency.get(refKey(edge.b)) ?? [];
          neighborsB.push({
            ref: edge.a,
            via: { type: "assertion", assertion: edgeValue },
          });
          assertionAdjacency.set(refKey(edge.b), neighborsB);
        }
        for (const members of structuralById.values()) {
          members.sort((left, right) => compareReferences(left, right));
        }
        const visited = new Set([refKey(first)]);
        const previous = new Map<string, Previous>();
        const queue = [first];
        for (
          let index = 0;
          index < queue.length && !visited.has(refKey(second));
          index += 1
        ) {
          const current = queue[index];
          if (current === undefined) continue;
          const neighbors: readonly Readonly<{
            ref: PlainNodeRef;
            via: Previous["step"]["via"];
          }>[] = [
            ...(assertionAdjacency.get(refKey(current)) ?? []),
            ...(ctx.sameIdAcrossKinds === "fold" ?
              (structuralById.get(current.id) ?? [])
                .filter((member) => member.kind !== current.kind)
                .map((member) => ({
                  ref: member,
                  via: { type: "same-id-fold" as const },
                }))
            : []),
          ];
          const orderedNeighbors = [...neighbors].toSorted((left, right) => {
            const refOrder = compareReferences(left.ref, right.ref);
            if (refOrder !== 0) return refOrder;
            if (left.via.type === "same-id-fold") return -1;
            if (right.via.type === "same-id-fold") return 1;
            return compareCodePoints(
              left.via.assertion.id,
              right.via.assertion.id,
            );
          });
          for (const neighbor of orderedNeighbors) {
            const key = refKey(neighbor.ref);
            if (visited.has(key)) continue;
            visited.add(key);
            previous.set(key, {
              ref: current,
              step: {
                from: publicNodeRef<G>(current),
                to: publicNodeRef<G>(neighbor.ref),
                via: neighbor.via,
              },
            });
            queue.push(neighbor.ref);
          }
        }
        const path: IdentitySamePathStep<G>[] = [];
        let cursor = refKey(second);
        while (cursor !== refKey(first)) {
          const entry = previous.get(cursor);
          if (entry === undefined)
            throw closureMismatchError(
              ctx.graphId,
              { first, second, invariant: "same-class pair has no proof" },
              (
                ctx.coordinate === undefined ||
                  isCurrentClosureCoordinate(ctx.coordinate)
              ) ?
                "current"
              : "historical",
            );
          path.push(entry.step);
          cursor = refKey(entry.ref);
        }
        return path.toReversed();
      });
    },
  };
}

/**
 * Splits ended assertions by which derived relation their repair belongs to: a
 * `same` retraction splits identity classes (closure repair, which carries the
 * separation repair with it), a `different` retraction removes a separation.
 */
function partitionRetractedEndpoints(
  retracted: readonly IdentityAssertionStorageRow[],
): Readonly<{
  closureReferences: readonly PlainNodeRef[];
  separationReferences: readonly PlainNodeRef[];
}> {
  const closureReferences: PlainNodeRef[] = [];
  const separationReferences: PlainNodeRef[] = [];
  for (const ended of retracted) {
    const endpoints = [
      { kind: ended.a_kind, id: ended.a_id },
      { kind: ended.b_kind, id: ended.b_id },
    ];
    if (ended.rel === "same") {
      closureReferences.push(...endpoints);
    } else {
      separationReferences.push(...endpoints);
    }
  }
  return { closureReferences, separationReferences };
}

/**
 * What a retraction's closure notes carry beyond the ended rows' own ids: the
 * cause vocabulary stays owned by {@link noteClassTransitions}, never
 * re-spelled here (this module must not reach the transition log itself).
 */
type RetractionAftermathNote = Omit<ClassTransitionNoteContext, "assertions">;

/**
 * The AFTERMATH of a retraction, for every path that ends identity assertions:
 * repair the derived relations the ended rows governed — the closure for a
 * `same`, the separation for a `different` — and note the closure transitions
 * the repair produced under one cause.
 *
 * One owner, so a new repair, a different `validAt` source, or a note on the
 * separation side cannot be added to some retraction paths and missed by the
 * rest. Every caller hands the rows it actually ended, and each note names
 * the ended `same` rows that held its own class together — never the whole
 * batch, and never a `different` row, which splits nothing.
 */
export async function applyRetractionAftermath<G extends GraphDef>(
  ctx: IdentityCallContext<G>,
  target: IdentityStatementSource,
  retracted: readonly IdentityAssertionStorageRow[],
  noteTransition: IdentityTransitionNoteFunction,
  common: RetractionAftermathNote,
): Promise<void> {
  const { closureReferences, separationReferences } =
    partitionRetractedEndpoints(retracted);
  if (closureReferences.length > 0) {
    const transitions = await replaceAffectedClosure(
      target,
      ctx.schema,
      ctx.graphId,
      closureReferences,
      ctx.sameIdAcrossKinds,
    );
    noteClassTransitions(ctx.graphId, noteTransition, transitions, {
      cause: common.cause,
      assertions: retracted,
      validAt: common.validAt,
    });
  }
  await replaceSeparationForReferences(
    target,
    ctx.schema,
    ctx.graphId,
    separationReferences,
  );
}

/**
 * Records `count` identity writes under `counter` into the receipt chain of
 * the transaction surface a facade belongs to.
 */
export type IdentityWriteRecorder = (
  counter: IdentityWriteCounterName,
  count: number,
) => void;

function countOne(): number {
  return 1;
}

function countResults(result: readonly unknown[]): number {
  return result.length;
}

/**
 * The identity facade over `source`. Each call, a read or a mutation, enters
 * one operation of `source.scope` (see {@link runIdentityRead}); a facade a
 * transaction context offers therefore shares the write executor's
 * per-session state with the node and edge writes of that transaction.
 */
export function createIdentityFacade<G extends GraphDef>(
  source: IdentityFacadeSource<G>,
  recordWrite?: IdentityWriteRecorder,
): IdentityFacade<G> {
  const ctx = source.context;
  /**
   * One mutation call: its operation, entered and counted as running on its
   * session until it settles, runs `fn` in the write executor, and records
   * the call's `count(result)` writes under `counter` through
   * `recordWrite` once it has succeeded, inside the call: a savepoint unit
   * another call opens can never checkpoint a receipt between the write and
   * its count.
   */
  async function mutate<T>(
    counter: IdentityWriteCounterName,
    count: (result: T) => number,
    fn: IdentityMutationBody<T>,
  ): Promise<T> {
    const entry = enterCall(enterOperation(source.scope));
    return runSettledCall(entry, async () => {
      await source.beforeMutation?.(operationEntryBackend(entry));
      const result = await runIdentityMutation(
        source.callContext(operationEntryBackend(entry)),
        fn,
        entry,
      );
      recordWrite?.(counter, count(result));
      return result;
    });
  }
  return {
    ...createIdentityReadFacade(source),

    async assertSame(a, b, window) {
      const request = identityAssertionRequest(ctx, "same", a, b, window);
      return mutate(
        "sameAssertions",
        countOne,
        (target, touch, _markWritten, noteTransition) => {
          const operationInstant = nowIso();
          return assertPair(
            ctx,
            target,
            "same",
            request,
            touch,
            noteTransition,
            operationInstant,
          );
        },
      );
    },

    async assertDifferent(a, b, window) {
      const request = identityAssertionRequest(ctx, "different", a, b, window);
      return mutate(
        "differentAssertions",
        countOne,
        (target, touch, _markWritten, noteTransition) => {
          const operationInstant = nowIso();
          return assertPair(
            ctx,
            target,
            "different",
            request,
            touch,
            noteTransition,
            operationInstant,
          );
        },
      );
    },

    async bulkAssertSame(pairs) {
      const requests = identityAssertionRequests(ctx, "same", pairs);
      // Counts the pairs the facade snapshotted (one result per pair), never
      // a second read of the caller's array, which may be mutated meanwhile.
      return mutate(
        "sameAssertions",
        countResults,
        (target, touch, _markWritten, noteTransition) => {
          if (requests.every((request) => request.window === undefined)) {
            return bulkAssertPairs(
              ctx,
              target,
              "same",
              requests,
              touch,
              noteTransition,
            );
          }
          return bulkAssertWindowedPairs(
            ctx,
            target,
            "same",
            requests,
            touch,
            noteTransition,
            nowIso(),
          );
        },
      );
    },

    async bulkAssertDifferent(pairs) {
      const requests = identityAssertionRequests(ctx, "different", pairs);
      return mutate(
        "differentAssertions",
        countResults,
        (target, touch, _markWritten, noteTransition) => {
          if (requests.every((request) => request.window === undefined)) {
            return bulkAssertPairs(
              ctx,
              target,
              "different",
              requests,
              touch,
              noteTransition,
            );
          }
          return bulkAssertWindowedPairs(
            ctx,
            target,
            "different",
            requests,
            touch,
            noteTransition,
            nowIso(),
          );
        },
      );
    },

    retractAssertion(id) {
      return mutate(
        "retractions",
        countOne,
        async (target, touch, _markWritten, noteTransition) => {
          const operationInstant = nowIso();
          const ended = await retractById(ctx, target, id, touch);
          if (ended === undefined) return;
          await applyRetractionAftermath(ctx, target, [ended], noteTransition, {
            cause: "retract",
            validAt: operationInstant,
          });
          return publicAssertion<G>(ended);
        },
      );
    },

    async retractSameAssertion(firstInput, secondInput) {
      // Statement-free refusals first: a refused retraction enters nothing.
      const [a, b] = normalizePair(
        registeredPlainRef(ctx, firstInput),
        registeredPlainRef(ctx, secondInput),
      );
      return mutate(
        "retractions",
        countOne,
        async (target, touch, _markWritten, noteTransition) => {
          const operationInstant = nowIso();
          const existing = await currentAssertionForPair(
            target,
            ctx.schema,
            ctx.graphId,
            "same",
            a,
            b,
          );
          if (existing === undefined) return;
          const ended = await retractById(ctx, target, existing.id, touch);
          // The row the lookup found, never `ended`: the closure must be
          // repaired even for an id another writer ended first, and both carry
          // the same endpoints.
          await applyRetractionAftermath(
            ctx,
            target,
            [existing],
            noteTransition,
            { cause: "retract", validAt: operationInstant },
          );
          return ended === undefined ? undefined : publicAssertion<G>(ended);
        },
      );
    },

    async retractDifferentAssertion(firstInput, secondInput) {
      // Statement-free refusals first: a refused retraction enters nothing.
      const [a, b] = normalizePair(
        registeredPlainRef(ctx, firstInput),
        registeredPlainRef(ctx, secondInput),
      );
      return mutate(
        "retractions",
        countOne,
        async (target, touch, _markWritten, noteTransition) => {
          const operationInstant = nowIso();
          const existing = await currentAssertionForPair(
            target,
            ctx.schema,
            ctx.graphId,
            "different",
            a,
            b,
          );
          if (existing === undefined) return;
          const ended = await retractById(ctx, target, existing.id, touch);
          await applyRetractionAftermath(
            ctx,
            target,
            [existing],
            noteTransition,
            { cause: "retract", validAt: operationInstant },
          );
          return ended === undefined ? undefined : publicAssertion<G>(ended);
        },
      );
    },

    bulkRetractAssertions(ids) {
      // Pinned at call time: the caller may mutate `ids` while it runs.
      const count = ids.length;
      return mutate(
        "retractions",
        () => count,
        async (target, touch, _markWritten, noteTransition) => {
          const operationInstant = nowIso();
          const retracted = await retractByIds(ctx, target, ids, touch);
          await applyRetractionAftermath(
            ctx,
            target,
            retracted,
            noteTransition,
            {
              cause: "retract",
              validAt: operationInstant,
            },
          );
          return retracted.map((assertion) => publicAssertion<G>(assertion));
        },
      );
    },

    async transitionsOf(ref, options) {
      const request = identityTransitionWalkRequest(
        ctx,
        ref,
        options,
        "transitionsOf",
      );
      return runIdentityRead(source, (call) =>
        identityTransitionsOf(call.ctx, call.entry, request, options),
      );
    },

    async replay(ref, options) {
      const request = identityTransitionWalkRequest(
        ctx,
        ref,
        options,
        "replay",
      );
      return runIdentityRead(source, (call) =>
        identityReplay(call.ctx, call.entry, request, options),
      );
    },
  };
}
