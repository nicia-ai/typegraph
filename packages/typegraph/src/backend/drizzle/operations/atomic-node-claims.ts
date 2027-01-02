import { getTableName, type SQL, sql } from "drizzle-orm";

import { CompilerInvariantError } from "../../../errors";
import {
  type ClaimOwnerColumnNames,
  claimOwnerMatchesSql,
} from "../../../store/claims/axis";
import { compareCodePoints } from "../../../utils/compare";
import type {
  AtomicNodeBatchEntry,
  AtomicNodePostimageEntry,
} from "../../capabilities/atomic-mutation-program";
import type { NodeRowLockTarget } from "../../capabilities/node-row-lock-plan";
import {
  statementFormsOf,
  type StatementTarget,
} from "../../capabilities/statement-forms";
import type {
  InsertNodeParams,
  NodeInsertClaim,
  SchemaWriteFenceParams,
  SqlDialect,
} from "../../types";
import {
  checkedOnRow,
  existingColumn as existingColumnFor,
  quotedColumn,
  rowsOf,
  type Tables,
} from "./shared";

/** One node batch member, carrying its stable ordinal into claim SQL. */
export type AtomicNodeClaimEntry<
  TEntry extends AtomicNodePostimageEntry = AtomicNodeBatchEntry,
> = Readonly<{
  memberOrdinal: number;
  claimOrdinal: number;
  entry: TEntry;
  claim: NodeInsertClaim;
}>;

/** The owner pair returned by the claim upsert for each target. */
export type AtomicNodeClaimOwnerRow = Readonly<{
  node_kind: string;
  constraint_name: string;
  key: string;
  node_id: string;
  concrete_kind: string;
}>;

/**
 * `owners` deduplicated and grouped by kind, kinds and ids each in code-point
 * order: the order every node-row lock takes its rows in.
 */
export function atomicNodeOwnerRowLockGroups(
  owners: readonly NodeRowLockTarget[],
): readonly Readonly<{ kind: string; ids: readonly string[] }>[] {
  const idsByKind = new Map<string, Set<string>>();
  for (const owner of owners) {
    const ids = idsByKind.get(owner.kind) ?? new Set<string>();
    ids.add(owner.id);
    idsByKind.set(owner.kind, ids);
  }
  return [...idsByKind]
    .toSorted(([left], [right]) => compareCodePoints(left, right))
    .map(([kind, ids]) => ({
      kind,
      ids: [...ids].toSorted((left, right) => compareCodePoints(left, right)),
    }));
}

const CLAIM_INPUT_ALIAS = "atomic_node_claim_input";
export const SCHEMA_FENCE_ALIAS = "atomic_node_claim_schema_fence";
const UNUSED_CLAIM_ALIAS = "atomic_node_unused_claim";
const LOCKED_OWNER_ROWS_ALIAS = "atomic_node_claim_locked_owner_rows";

const CLAIM_INPUT_COLUMNS = [
  "graph_id",
  "axis",
  "constraint_name",
  "key",
  "node_id",
  "concrete_kind",
] as const;

function drizzleSqlTag(
  strings: TemplateStringsArray,
  ...expressions: readonly SQL[]
): SQL {
  return sql(strings, ...expressions);
}

function ownerColumnNames(uniques: Tables["uniques"]): ClaimOwnerColumnNames {
  return {
    nodeId: uniques.nodeId.name,
    concreteKind: uniques.concreteKind.name,
  };
}

/** Binds the uniques table name into `operations/shared.ts`'s `existingColumn`, this file's one caller of that owner. */
function existingColumn(
  tables: Tables,
  dialect: SqlDialect,
  columnName: string,
): SQL {
  return existingColumnFor(dialect, getTableName(tables.uniques), columnName);
}

function excludedColumn(columnName: string): SQL {
  return sql`excluded.${quotedColumn({ name: columnName })}`;
}

function assertClaimEntries(
  entries: readonly AtomicNodeClaimEntry<AtomicNodePostimageEntry>[],
  schemaFence: SchemaWriteFenceParams,
): void {
  if (entries.length === 0) {
    throw new CompilerInvariantError(
      "An atomic node claim statement needs at least one claim.",
    );
  }

  const ordinals = entries.map(
    (item) => `${item.memberOrdinal}:${item.claimOrdinal}`,
  );
  if (
    entries.some(
      (item) =>
        !Number.isSafeInteger(item.memberOrdinal) ||
        item.memberOrdinal < 0 ||
        !Number.isSafeInteger(item.claimOrdinal) ||
        item.claimOrdinal < 0,
    ) ||
    new Set(ordinals).size !== ordinals.length
  ) {
    throw new CompilerInvariantError(
      "Atomic node claim coordinates must be unique non-negative safe integers.",
    );
  }

  const first = entries[0];
  for (const item of entries) {
    const { entry } = item;
    const claim = item.claim;
    const uniquenessSupported =
      claim.verdict.kind === "uniqueness" &&
      claim.verdict.probeAxes.length > 0 &&
      claim.verdict.probeAxes[0] === claim.axis;
    const disjointnessSupported =
      claim.verdict.kind === "disjointness" &&
      claim.key === entry.params.id &&
      claim.verdict.conflictingKinds.length > 0;
    if (
      claim.placement !== "pre-insert" ||
      (!uniquenessSupported && !disjointnessSupported) ||
      entry.params.graphId !== schemaFence.graphId
    ) {
      throw new CompilerInvariantError(
        "Atomic node claims require a supported pre-insert claim.",
        {
          memberOrdinal: item.memberOrdinal,
          claimOrdinal: item.claimOrdinal,
        },
      );
    }
    if (
      first !== undefined &&
      entry.params.graphId !== first.entry.params.graphId
    ) {
      throw new CompilerInvariantError(
        "Atomic node claim entries must belong to one graph.",
        {
          memberOrdinal: item.memberOrdinal,
          claimOrdinal: item.claimOrdinal,
        },
      );
    }
  }
}

function ordinalLiteral(value: number): SQL {
  return sql.raw(String(value));
}

/** Complete legacy-storage conflict reads for one normalized claim set. */
function claimConflictQueries(
  tables: Tables,
  entries: readonly AtomicNodeClaimEntry<AtomicNodePostimageEntry>[],
  schemaFence: SchemaWriteFenceParams,
): readonly SQL[] {
  return entries.flatMap((item) => {
    const { claim, entry } = item;
    const base = sql`
      ${ordinalLiteral(item.memberOrdinal)} AS member_ordinal,
      ${ordinalLiteral(item.claimOrdinal)} AS claim_ordinal
    `;
    if (claim.verdict.kind === "uniqueness") {
      return claim.verdict.probeAxes.flatMap((probeAxis, probeOrdinal) =>
        probeAxis === claim.axis ?
          []
        : [
            sql`
              SELECT
                ${base},
                ${ordinalLiteral(probeOrdinal)} AS probe_ordinal,
                ${probeAxis} AS axis,
                ${claim.constraintName} AS constraint_name,
                ${claim.key} AS key,
                ${tables.uniques.nodeId} AS holder_id,
                ${tables.uniques.concreteKind} AS holder_kind
              FROM ${tables.uniques}
              WHERE ${tables.uniques.graphId} = ${schemaFence.graphId}
                AND ${tables.uniques.nodeKind} = ${probeAxis}
                AND ${tables.uniques.constraintName} = ${claim.constraintName}
                AND ${tables.uniques.key} = ${claim.key}
                AND ${tables.uniques.deletedAt} IS NULL
                AND NOT (
                  ${tables.uniques.nodeId} = ${entry.params.id}
                  AND ${tables.uniques.concreteKind} = ${entry.params.kind}
                )
            `,
          ],
      );
    }
    return claim.verdict.conflictingKinds.map(
      (conflictingKind, probeOrdinal) => sql`
        SELECT
          ${base},
          ${ordinalLiteral(probeOrdinal)} AS probe_ordinal,
          ${claim.axis} AS axis,
          ${claim.constraintName} AS constraint_name,
          ${claim.key} AS key,
          ${tables.nodes.id} AS holder_id,
          ${tables.nodes.kind} AS holder_kind
        FROM ${tables.nodes}
        WHERE ${tables.nodes.graphId} = ${schemaFence.graphId}
          AND ${tables.nodes.kind} = ${conflictingKind}
          AND ${tables.nodes.id} = ${claim.key}
          AND ${tables.nodes.deletedAt} IS NULL
      `,
    );
  });
}

function claimOf(
  item: AtomicNodeClaimEntry<AtomicNodePostimageEntry>,
): NodeInsertClaim {
  return item.claim;
}

function paramsOf(
  item: AtomicNodeClaimEntry<AtomicNodePostimageEntry>,
): InsertNodeParams {
  return item.entry.params;
}

function claimInputCte(
  tables: Tables,
  statementTarget: StatementTarget,
  entries: readonly AtomicNodeClaimEntry<AtomicNodePostimageEntry>[],
  alias: string,
): SQL {
  const { uniques } = tables;
  const columns = sql.join(
    CLAIM_INPUT_COLUMNS.map((column) => sql.identifier(column)),
    sql`, `,
  );
  const rows = rowsOf(
    {
      table: uniques,
      columns: [
        uniques.graphId,
        uniques.nodeKind,
        uniques.constraintName,
        uniques.key,
        uniques.nodeId,
        uniques.concreteKind,
      ],
      rows: () =>
        entries.map((item) => {
          const params = paramsOf(item);
          const claim = claimOf(item);
          return [
            params.graphId,
            claim.axis,
            claim.constraintName,
            claim.key,
            params.id,
            params.kind,
          ];
        }),
    },
    statementTarget,
  );
  return sql`${sql.identifier(alias)} (${columns}) AS (${rows})`;
}

export function schemaFenceCte(
  tables: Tables,
  schemaFence: SchemaWriteFenceParams,
  schemaLockClause: SQL,
): SQL {
  const { schemaVersions } = tables;
  return sql`
    ${sql.identifier(SCHEMA_FENCE_ALIAS)} AS (
      SELECT ${schemaVersions.version}
      FROM ${schemaVersions}
      WHERE ${schemaVersions.graphId} = ${schemaFence.graphId}
        AND ${schemaVersions.version} = ${schemaFence.expectedVersion}
        AND ${schemaVersions.isActive} = TRUE
      ${schemaLockClause}
    )
  `;
}

function claimOwnerMatches(tables: Tables, dialect: SqlDialect): SQL {
  const uniques = tables.uniques;
  return claimOwnerMatchesSql(
    drizzleSqlTag,
    (columnName) => existingColumn(tables, dialect, columnName),
    (columnName) => excludedColumn(columnName),
    ownerColumnNames(uniques),
  );
}

/**
 * Builds the schema-fenced batch upsert for the narrow atomic node shape.
 *
 * The returned rows expose the target and the final owner pair for every input
 * claim. A foreign live owner is deliberately left untouched, exactly as the
 * ordinary uniqueness upsert does; the caller compares the returned owner pair
 * with the proposal and translates the refusal.
 *
 * `ownerRowLocks`, when stated, are `SELECT`s locking node rows
 * (`buildLockNodeIds`, one per kind, in kind order), run after the schema
 * fence and before this statement inserts or updates any claim row. Stated on
 * an atomic create's FIRST claim statement where the engine takes row locks,
 * for every caller-supplied id, so the create takes an existing row (a
 * tombstone its node statement would resurrect) before its claims: the order
 * a resurrecting update takes them in, whose planning read holds the row and
 * which then claims. An id with no row locks nothing and costs one index probe.
 */
export function buildAtomicNodeClaimUpsertWithSchemaFence(
  tables: Tables,
  statementTarget: StatementTarget,
  entries: readonly AtomicNodeClaimEntry<AtomicNodePostimageEntry>[],
  schemaFence: SchemaWriteFenceParams,
  schemaLockClause: SQL,
  ownerRowLocks: readonly SQL[] = [],
): SQL {
  const { dialect } = statementFormsOf(statementTarget);
  assertClaimEntries(entries, schemaFence);
  const { uniques } = tables;
  const columns = sql.raw(
    `"${uniques.graphId.name}", "${uniques.nodeKind.name}", "${uniques.constraintName.name}", "${uniques.key.name}", "${uniques.nodeId.name}", "${uniques.concreteKind.name}", "${uniques.deletedAt.name}"`,
  );
  const conflictColumns = sql.raw(
    `"${uniques.graphId.name}", "${uniques.nodeKind.name}", "${uniques.constraintName.name}", "${uniques.key.name}"`,
  );
  const existing = (column: Readonly<{ name: string }>): SQL =>
    existingColumn(tables, dialect, column.name);
  const ownerMatches = claimOwnerMatches(tables, dialect);
  const input = sql.identifier(CLAIM_INPUT_ALIAS);
  const inputColumn = (name: string): SQL =>
    sql`${input}.${quotedColumn({ name })}`;

  const ownerRowCtes = ownerRowLocks.map((lock, index) => ({
    alias: sql.identifier(`${LOCKED_OWNER_ROWS_ALIAS}_${index}`),
    lock,
  }));
  // Uncorrelated, row-independent conditions: the planner evaluates them once,
  // as one-time filters in order, before the input scan produces (and so
  // claims) any row — the schema fence first, then each kind's node rows, the
  // one lock order every write takes. Counting consumes each CTE whole, so
  // every row it names is locked.
  const holdsOwnerRows =
    ownerRowCtes.length === 0 ?
      sql`TRUE`
    : sql`EXISTS (SELECT 1 FROM ${sql.identifier(SCHEMA_FENCE_ALIAS)})${sql.join(
        ownerRowCtes.map(
          ({ alias }) => sql` AND (SELECT COUNT(*) FROM ${alias}) >= 0`,
        ),
      )}`;
  const ownerRowCteList = sql.join(
    ownerRowCtes.map(({ alias, lock }) => sql`, ${alias} AS (${lock})`),
  );

  return sql`
    WITH
      ${schemaFenceCte(tables, schemaFence, schemaLockClause)}${ownerRowCteList},
      ${claimInputCte(tables, statementTarget, entries, CLAIM_INPUT_ALIAS)}
    INSERT INTO ${uniques} (${columns})
    SELECT
      ${inputColumn("graph_id")},
      ${inputColumn("axis")},
      ${inputColumn("constraint_name")},
      ${inputColumn("key")},
      ${inputColumn("node_id")},
      ${inputColumn("concrete_kind")},
      NULL
    FROM ${input}
    CROSS JOIN ${sql.identifier(SCHEMA_FENCE_ALIAS)}
    WHERE ${holdsOwnerRows}
    ON CONFLICT (${conflictColumns})
    DO UPDATE SET
      ${quotedColumn(uniques.nodeId)} = CASE
        WHEN ${ownerMatches} THEN ${excludedColumn(uniques.nodeId.name)}
        WHEN ${existing(uniques.deletedAt)} IS NOT NULL THEN ${excludedColumn(uniques.nodeId.name)}
        ELSE ${existing(uniques.nodeId)}
      END,
      ${quotedColumn(uniques.concreteKind)} = CASE
        WHEN ${ownerMatches} THEN ${excludedColumn(uniques.concreteKind.name)}
        WHEN ${existing(uniques.deletedAt)} IS NOT NULL THEN ${excludedColumn(uniques.concreteKind.name)}
        ELSE ${existing(uniques.concreteKind)}
      END,
      ${quotedColumn(uniques.deletedAt)} = CASE
        WHEN ${ownerMatches} THEN NULL
        WHEN ${existing(uniques.deletedAt)} IS NOT NULL THEN NULL
        ELSE ${existing(uniques.deletedAt)}
      END
    RETURNING
      ${quotedColumn(uniques.nodeKind)} AS node_kind,
      ${quotedColumn(uniques.constraintName)} AS constraint_name,
      ${quotedColumn(uniques.key)} AS key,
      ${quotedColumn(uniques.nodeId)} AS node_id,
      ${quotedColumn(uniques.concreteKind)} AS concrete_kind
  `;
}

/**
 * Builds a schema-fenced predicate suitable for a node INSERT's `WHERE` or
 * gate CTE. It is true only when the fence exists and every exact claim target
 * is live and owned by the proposed `(concrete_kind, node_id)` pair.
 *
 * Each claim is found by its whole primary key in a scalar subquery, and its
 * owner and liveness are judged on the row found. As conditions of a join
 * they made PostgreSQL expect no rows of a table without statistics, and
 * compare every listed claim with every claim of the table.
 */
export function buildAtomicNodeClaimGatePredicateWithSchemaFence(
  tables: Tables,
  statementTarget: StatementTarget,
  entries: readonly AtomicNodeClaimEntry<AtomicNodePostimageEntry>[],
  schemaFence: SchemaWriteFenceParams,
  schemaLockClause: SQL,
): SQL {
  assertClaimEntries(entries, schemaFence);
  const { uniques } = tables;
  const input = sql.identifier(CLAIM_INPUT_ALIAS);
  const inputColumn = (name: string): SQL =>
    sql`${input}.${quotedColumn({ name })}`;
  const target = sql.identifier("candidate_claim");
  const targetColumn = (column: Readonly<{ name: string }>): SQL =>
    sql`${target}.${quotedColumn(column)}`;
  const legacyConflicts = claimConflictQueries(tables, entries, schemaFence);
  const legacyGate =
    legacyConflicts.length === 0 ?
      sql``
    : sql`AND NOT EXISTS (${sql.join([...legacyConflicts], sql` UNION ALL `)})`;

  return sql`
    EXISTS (
      WITH
        ${schemaFenceCte(tables, schemaFence, schemaLockClause)},
        ${claimInputCte(tables, statementTarget, entries, CLAIM_INPUT_ALIAS)}
      SELECT 1
      FROM ${sql.identifier(SCHEMA_FENCE_ALIAS)}
      WHERE NOT EXISTS (
        SELECT 1
        FROM ${input}
        WHERE COALESCE((
          SELECT CASE
            WHEN ${targetColumn(uniques.nodeId)} = ${inputColumn("node_id")}
              AND ${targetColumn(uniques.concreteKind)} = ${inputColumn("concrete_kind")}
              AND ${targetColumn(uniques.deletedAt)} IS NULL
            THEN 1 ELSE 0 END
          FROM ${uniques} AS ${target}
          WHERE ${targetColumn(uniques.graphId)} = ${inputColumn("graph_id")}
            AND ${targetColumn(uniques.nodeKind)} = ${inputColumn("axis")}
            AND ${targetColumn(uniques.constraintName)} = ${inputColumn("constraint_name")}
            AND ${targetColumn(uniques.key)} = ${inputColumn("key")}
        ), 0) = 0
      )
      ${legacyGate}
    )
  `;
}

/**
 * Builds precise claim cleanup for a failed generated node write. Only the
 * exact target rows owned by the proposal are removed, and only when the
 * proposed node is not live. A stale schema fence makes this a no-op.
 *
 * The listed nodes are checked first, so that a batch whose nodes were all
 * written has no claim to look for. They are found by graph and id, which only the id
 * index serves; with the kind among the conditions, PostgreSQL can choose an
 * index that reads the whole kind while a table has no statistics.
 */
export function buildAtomicNodeClaimCleanupWithSchemaFence(
  tables: Tables,
  statementTarget: StatementTarget,
  entries: readonly AtomicNodeClaimEntry<AtomicNodePostimageEntry>[],
  schemaFence: SchemaWriteFenceParams,
  schemaLockClause: SQL,
): SQL {
  assertClaimEntries(entries, schemaFence);
  const { nodes, uniques } = tables;
  const input = sql.identifier(CLAIM_INPUT_ALIAS);
  const inputColumn = (name: string): SQL =>
    sql`${input}.${quotedColumn({ name })}`;
  const unused = sql.identifier(UNUSED_CLAIM_ALIAS);
  const unusedColumn = (name: string): SQL =>
    sql`${unused}.${quotedColumn({ name })}`;
  const target = sql.identifier("claim_to_delete");
  const targetColumn = (column: Readonly<{ name: string }>): SQL =>
    sql`${target}.${quotedColumn(column)}`;

  return sql`
    WITH
      ${schemaFenceCte(tables, schemaFence, schemaLockClause)},
      ${claimInputCte(tables, statementTarget, entries, CLAIM_INPUT_ALIAS)},
      ${unused} AS MATERIALIZED (
        SELECT * FROM ${input}
        WHERE (
          SELECT COALESCE(MAX(CASE
            WHEN ${nodes.kind} = ${inputColumn("concrete_kind")}
              AND ${nodes.deletedAt} IS NULL
            THEN 1 ELSE 0 END), 0)
          FROM ${nodes}
          WHERE ${nodes.graphId} = ${inputColumn("graph_id")}
            AND ${nodes.id} = ${inputColumn("node_id")}
        ) = 0
      )
    DELETE FROM ${uniques} AS ${target}
    WHERE EXISTS (SELECT 1 FROM ${sql.identifier(SCHEMA_FENCE_ALIAS)})
      AND EXISTS (
        SELECT 1
        FROM ${unused}
        WHERE ${targetColumn(uniques.graphId)} = ${unusedColumn("graph_id")}
          AND ${targetColumn(uniques.nodeKind)} = ${unusedColumn("axis")}
          AND ${targetColumn(uniques.constraintName)} = ${unusedColumn("constraint_name")}
          AND ${targetColumn(uniques.key)} = ${unusedColumn("key")}
          AND ${targetColumn(uniques.nodeId)} = ${unusedColumn("node_id")}
          AND ${targetColumn(uniques.concreteKind)} = ${unusedColumn("concrete_kind")}
      )
  `;
}

/**
 * Releases every claim owned by nodes tombstoned by this exact atomic delete.
 *
 * Owner-based cleanup deliberately avoids reconstructing uniqueness keys from
 * preimages. The timestamp predicate binds the side effect to rows changed by
 * this program; a stale fence or an already-deleted input therefore removes no
 * claim.
 *
 * The id list finds the claims, and each claim's node is then checked on its
 * row. PostgreSQL must not turn that check into a join: it expects few claims
 * or few nodes with this deletion time, and repeats the whole list, or every
 * claim of the kind, for each row of the other side.
 */
export function buildAtomicDeletedNodeClaimReleaseWithSchemaFence(
  tables: Tables,
  input: Readonly<{
    graphId: string;
    kind: string;
    ids: readonly string[];
    timestamp: string;
  }>,
  schemaFence: SchemaWriteFenceParams,
  schemaLockClause: SQL,
): SQL {
  const { nodes, uniques } = tables;
  const owner = sql.identifier("atomic_deleted_claim_owner");
  const ownerColumn = (column: Readonly<{ name: string }>): SQL =>
    sql`${owner}.${quotedColumn(column)}`;
  return sql`
    WITH ${schemaFenceCte(tables, schemaFence, schemaLockClause)}
    UPDATE ${uniques} AS ${owner}
    SET ${quotedColumn(uniques.deletedAt)} = ${input.timestamp}
    WHERE EXISTS (SELECT 1 FROM ${sql.identifier(SCHEMA_FENCE_ALIAS)})
      AND ${ownerColumn(uniques.graphId)} = ${input.graphId}
      AND ${ownerColumn(uniques.concreteKind)} = ${input.kind}
      AND ${ownerColumn(uniques.deletedAt)} IS NULL
      AND ${ownerColumn(uniques.nodeId)} IN (${sql.join(
        input.ids.map((id) => sql`${id}`),
        sql`, `,
      )})
      AND ${checkedOnRow(sql`
        EXISTS (
                SELECT 1
                FROM ${nodes}
                WHERE ${nodes.graphId} = ${ownerColumn(uniques.graphId)}
                  AND ${nodes.kind} = ${ownerColumn(uniques.concreteKind)}
                  AND ${nodes.id} = ${ownerColumn(uniques.nodeId)}
                  AND ${checkedOnRow(sql`${nodes.deletedAt} = ${input.timestamp}`)}
              )
      `)}
  `;
}

const KEPT_CLAIM_ALIAS = "atomic_node_kept_claim";

/**
 * Soft-releases every live claim owned by a blind-replacement member, except
 * the claims `kept` names.
 *
 * Replacement has no preimage by contract, so it cannot diff old and new
 * claim keys; releasing by exact owner makes omission and key changes complete
 * without an extra read. The submission releases twice. Before its claims it
 * keeps nothing, which frees a key one member gives up for another member of
 * the same submission to take. After its row statements it keeps the claims
 * it took, and that pass is what makes the release complete under PostgreSQL
 * READ COMMITTED, where a statement reads from the snapshot it started with:
 * the first pass can wait on a claim row a concurrent update of the same node
 * is releasing, and when that update commits it rechecks only the rows it was
 * already waiting on, so the claim the update took in their place was never in
 * its snapshot. The row statement waits on that update's row lock, so the
 * second pass starts from a snapshot that sees everything it committed. The
 * claim gate and the terminal postimage assertion keep both passes in the same
 * all-or-nothing submission as the row replacement.
 */
export function buildAtomicNodeReplacementClaimReleaseWithSchemaFence(
  tables: Tables,
  statementTarget: StatementTarget,
  input: Readonly<{
    graphId: string;
    kind: string;
    ids: readonly string[];
    timestamp: string;
    kept: readonly AtomicNodeClaimEntry<AtomicNodePostimageEntry>[];
    /**
     * A `SELECT` locking the owners' node rows (`buildLockNodeIds`), run
     * before this release touches any claim row. Stated on the replacement's
     * FIRST statement where the engine takes row locks, so the replacement
     * takes each node row before its claims, the order every other writer of
     * the row takes them in (a node update's planning read, a delete's lock).
     */
    ownerRowLock?: SQL;
  }>,
  schemaFence: SchemaWriteFenceParams,
  schemaLockClause: SQL,
): SQL {
  const { uniques } = tables;
  const kept = sql.identifier(KEPT_CLAIM_ALIAS);
  const keptColumn = (name: string): SQL =>
    sql`${kept}.${quotedColumn({ name })}`;
  const keptCte =
    input.kept.length === 0 ?
      sql.empty()
    : sql`, ${claimInputCte(tables, statementTarget, input.kept, KEPT_CLAIM_ALIAS)}`;
  const keepsClaim =
    input.kept.length === 0 ?
      sql.empty()
    : sql`
      AND NOT EXISTS (
        SELECT 1 FROM ${kept}
        WHERE ${keptColumn("node_id")} = ${uniques.nodeId}
          AND ${keptColumn("axis")} = ${uniques.nodeKind}
          AND ${keptColumn("constraint_name")} = ${uniques.constraintName}
          AND ${keptColumn("key")} = ${uniques.key}
      )
    `;
  const ownerRows = sql.identifier(LOCKED_OWNER_ROWS_ALIAS);
  const ownerRowsCte =
    input.ownerRowLock === undefined ?
      sql.empty()
    : sql`, ${ownerRows} AS (${input.ownerRowLock})`;
  // An uncorrelated, row-independent condition: the planner evaluates it once,
  // as a one-time filter, before the scan returns (and so locks) any claim
  // row, and counting consumes the whole CTE, so every owner row is locked.
  const holdsOwnerRows =
    input.ownerRowLock === undefined ?
      sql.empty()
    : sql`
      AND (SELECT COUNT(*) FROM ${ownerRows}) >= 0
    `;
  return sql`
    WITH ${schemaFenceCte(tables, schemaFence, schemaLockClause)}${ownerRowsCte}${keptCte}
    UPDATE ${uniques}
    SET ${quotedColumn(uniques.deletedAt)} = ${input.timestamp}
    WHERE EXISTS (SELECT 1 FROM ${sql.identifier(SCHEMA_FENCE_ALIAS)})${holdsOwnerRows}
      AND ${uniques.graphId} = ${input.graphId}
      AND ${uniques.concreteKind} = ${input.kind}
      AND ${uniques.deletedAt} IS NULL
      AND ${uniques.nodeId} IN (${sql.join(
        input.ids.map((id) => sql`${id}`),
        sql`, `,
      )})${keepsClaim}
  `;
}
