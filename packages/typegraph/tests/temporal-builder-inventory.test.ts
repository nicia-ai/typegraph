/**
 * The stamping-site inventory, ratcheted over source text (invariant I5).
 *
 * "No write path stamps a validity bound it did not judge" is a claim about a
 * SET of call sites, and no behavioral test can state it: an additional site
 * added tomorrow with its own `?? timestamp` would leave every existing test
 * green while re-opening issue #407 on whatever path it serves. The claim is
 * structural, so the guard is too.
 *
 * Three parts, each an EQUALITY rather than a denylist, because a denylist only
 * catches the spellings someone already thought of:
 *
 *  (a) INVENTORY — the number of owner call sites in each writer file is exactly
 *      what this file declares. Reverting a site drops a count; adding one
 *      raises it.
 *  (b) LEAK CHECK — inside those files, every non-comment line that names the
 *      column either contains an owner call or is on a declared allowlist of
 *      read/forward lines. This is what catches a site that binds the column
 *      WITHOUT calling an owner, which is precisely how the duplicate resolver
 *      in `trusted-import.ts` survived the last two rounds of review.
 *  (c) FILE SET — the set of files under `src/backend/**` that name the column at
 *      all equals the sixteen declared here, each with the role that earns it. (a)
 *      and (b) only see five files; a NEW file that binds `valid_from` would be
 *      invisible to them, and I5 is quantified over the whole directory.
 *
 * The rule this defends is A2': a write that stamps a lower bound its caller did
 * not state stores the write instant, unless that instant would leave the window
 * readable at no coordinate, in which case it stores none. One owner
 * (`resolveStampedValidityLowerBound`) decides it everywhere; one pass-through
 * owner (`resolveStatedValidityLowerBound`) serves the single site that writes a
 * bound the caller DID state and therefore chooses nothing.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import ts from "typescript";
import { describe, expect, it } from "vitest";

import {
  assignSymbolOrdinals,
  diffLegacyLineInventory,
  diffSymbolInventory,
  enclosingSymbolPath,
  enclosingSymbolPathAtOffset,
  formatLegacyLineKey,
  formatSymbolSiteKey,
  type LegacyLineSiteKey,
  normalizeAstNodeText,
  normalizeTextFragment,
  type SymbolSiteSpec,
} from "./guards/ast-symbol-key";

const BACKEND_DIR = fileURLToPath(new URL("../src/backend/", import.meta.url));

const STAMPING_OWNER = "resolveStampedValidityLowerBound";
const STATED_OWNER = "resolveStatedValidityLowerBound";

/**
 * Verbatim base regex from the pre-G0 line scanner. Kept running as a separate,
 * independent legacy check alongside the AST scan (with no deduplication): any
 * non-comment line matching `legacyPattern` without an owner call on the same
 * line is keyed as `(file, enclosing symbol path, full normalized line text)`
 * and must match `LEGACY_LEAK_ALLOWLIST` exactly, even when the AST scan
 * accepts the site.
 */
const legacyPattern = /validFrom|valid_from/;

/** Every way the column can be named in source: the property and the column. */
const COLUMN_MENTION = legacyPattern;

/**
 * The writer files, with the exact number of call sites of each owner.
 *
 * `operations/nodes.ts` has ten stamping sites: `buildUpdateNode`'s
 * `clearDeleted` leg RESETS the window rather than retaining it, so it chooses a
 * bound exactly as an insert does — and it is reachable unguarded from a `create`
 * whose id names an existing tombstone. The insert-if-absent fast path is a
 * separate INSERT builder and therefore owns its stamped lower bound too. The
 * three schema-fenced INSERT builders and the atomic batch builder retain that
 * same ownership because their admission predicates do not choose the write
 * instant.
 *
 * `operations/edges.ts` has eight and ONE pass-through: the multi-row durable
 * convergence builder is a separate writer and owns one stamped lower-bound
 * site for all of its input rows. An edge resurrection that names no
 * `validFrom` retains the stored window instead of stamping, so its
 * window-writing leg only runs when the caller stated a bound.
 */
const WRITER_INVENTORY = {
  "drizzle/postgres.ts": { stamping: 1, stated: 0 },
  "drizzle/operations/nodes.ts": { stamping: 10, stated: 0 },
  "drizzle/operations/node-projections.ts": { stamping: 1, stated: 0 },
  "drizzle/operations/edges.ts": { stamping: 8, stated: 1 },
  "drizzle/operations/edge-claims.ts": { stamping: 1, stated: 0 },
  "drizzle/trusted-import.ts": { stamping: 4, stated: 0 },
} as const satisfies Readonly<
  Record<string, Readonly<{ stamping: number; stated: number }>>
>;

type LeakAllowlistEntry = SymbolSiteSpec & Readonly<{ reason: string }>;

type LegacyLeakAllowlistEntry = LegacyLineSiteKey &
  Readonly<{ reason: string }>;

/**
 * AST mentions of `validFrom`/`valid_from` inside writer files outside an
 * owner call (`resolveStampedValidityLowerBound` /
 * `resolveStatedValidityLowerBound`), keyed by `(file, symbol, kind, ordinal)`
 * so reformatting or moving lines inside a function preserves the pin while
 * adding, removing, or moving a mention across symbols fails both directions.
 */
const LEAK_ALLOWLIST: readonly LeakAllowlistEntry[] = [
  // drizzle/postgres.ts
  {
    file: "drizzle/postgres.ts",
    symbol: "createPostgresOperationGroups/build/upsertHeterogeneousNodes",
    kind: "sql:valid_from",
    ordinal: 1,
    fingerprint:
      "(graph_id, kind, id, props, version, valid_from, valid_to, created_at, updated_at)",
    reason: "Heterogeneous CTE column list naming valid_from positionally.",
  },
  {
    file: "drizzle/postgres.ts",
    symbol: "createPostgresOperationGroups/build/upsertHeterogeneousNodes",
    kind: "sql:valid_from",
    ordinal: 2,
    fingerprint:
      'valid_from = CASE WHEN "target".deleted_at IS NULL THEN "target".valid_from ELSE EXCLUDED.valid_from END,',
    reason: "Heterogeneous CTE ON CONFLICT target column assignment.",
  },
  {
    file: "drizzle/postgres.ts",
    symbol: "createPostgresOperationGroups/build/upsertHeterogeneousNodes",
    kind: "sql:valid_from",
    ordinal: 3,
    fingerprint:
      'valid_from = CASE WHEN "target".deleted_at IS NULL THEN "target".valid_from ELSE EXCLUDED.valid_from END,',
    reason: "Heterogeneous CTE live-row valid_from preservation branch.",
  },
  {
    file: "drizzle/postgres.ts",
    symbol: "createPostgresOperationGroups/build/upsertHeterogeneousNodes",
    kind: "sql:valid_from",
    ordinal: 4,
    fingerprint:
      'valid_from = CASE WHEN "target".deleted_at IS NULL THEN "target".valid_from ELSE EXCLUDED.valid_from END,',
    reason: "Heterogeneous CTE resurrected-row EXCLUDED.valid_from forwarding.",
  },
  // drizzle/operations/nodes.ts
  {
    file: "drizzle/operations/nodes.ts",
    symbol: "atomicNodeCreatePostimage",
    kind: "ident:validFrom",
    ordinal: 1,
    fingerprint:
      "validFrom: resolveStampedValidityLowerBound(params.validFrom, params.validTo, timestamp)",
    reason:
      "Postimage property name receiving resolveStampedValidityLowerBound.",
  },
  {
    file: "drizzle/operations/nodes.ts",
    symbol: "buildInsertNodesBatchWithSchemaFence",
    kind: "ident:validFrom",
    ordinal: 1,
    fingerprint: "nodes.validFrom",
    reason: "Compare-and-set column list argument (nodes.validFrom).",
  },
  {
    file: "drizzle/operations/nodes.ts",
    symbol: "buildInsertNodesBatchWithSchemaFence",
    kind: "ident:validFrom",
    ordinal: 2,
    fingerprint:
      "castBoundValueForColumn(nodes.validFrom, sqlNull(resolveStampedValidityLowerBound(nodeParams.validFrom, nodeParams.validTo, timestamp)))",
    reason: "castBoundValueForColumn column reference paired with owner call.",
  },
  {
    file: "drizzle/operations/nodes.ts",
    symbol: "buildAtomicNodeWriteBatchWithSchemaFence",
    kind: "ident:validFrom",
    ordinal: 1,
    fingerprint: "nodes.validFrom",
    reason: "Compare-and-set column list argument (nodes.validFrom).",
  },
  {
    file: "drizzle/operations/nodes.ts",
    symbol: "buildAtomicNodeWriteBatchWithSchemaFence",
    kind: "ident:validFrom",
    ordinal: 2,
    fingerprint:
      "castBoundValueForColumn(nodes.validFrom, sqlNull(postimage.validFrom))",
    reason: "castBoundValueForColumn column reference forwarding postimage.",
  },
  {
    file: "drizzle/operations/nodes.ts",
    symbol: "buildAtomicNodeWriteBatchWithSchemaFence",
    kind: "ident:validFrom",
    ordinal: 3,
    fingerprint: "sqlNull(postimage.validFrom)",
    reason: "Forwards postimage.validFrom already stamped by owner.",
  },
  {
    file: "drizzle/operations/nodes.ts",
    symbol: "buildAtomicNodeWriteBatchWithSchemaFence",
    kind: "ident:validFrom",
    ordinal: 4,
    fingerprint: "qualifiedColumn(targetAlias, nodes.validFrom)",
    reason:
      "Atomic upsert incumbent read (qualifiedColumn(targetAlias, nodes.validFrom)).",
  },
  {
    file: "drizzle/operations/nodes.ts",
    symbol: "buildAtomicNodeWriteBatchWithSchemaFence",
    kind: "ident:validFrom",
    ordinal: 5,
    fingerprint: "quotedColumn(nodes.validFrom)",
    reason: "Atomic upsert assignment target (quotedColumn(nodes.validFrom)).",
  },
  {
    file: "drizzle/operations/nodes.ts",
    symbol: "buildAtomicNodeWriteBatchWithSchemaFence",
    kind: "ident:validFrom",
    ordinal: 6,
    fingerprint: "excluded(nodes.validFrom)",
    reason:
      "Atomic upsert excluded-row forwarding (excluded(nodes.validFrom)).",
  },
  {
    file: "drizzle/operations/nodes.ts",
    symbol: "buildAtomicNodeWriteBatchWithSchemaFence",
    kind: "ident:validFrom",
    ordinal: 7,
    fingerprint: "quotedColumn(nodes.validFrom)",
    reason:
      "Second atomic upsert assignment target (quotedColumn(nodes.validFrom)).",
  },
  {
    file: "drizzle/operations/nodes.ts",
    symbol: "buildAtomicNodeWriteBatchWithSchemaFence",
    kind: "ident:validFrom",
    ordinal: 8,
    fingerprint: "excluded(nodes.validFrom)",
    reason:
      "Second atomic upsert excluded-row forwarding (excluded(nodes.validFrom)).",
  },
  {
    file: "drizzle/operations/nodes.ts",
    symbol: "buildUpdateNode",
    kind: "ident:validFrom",
    ordinal: 1,
    fingerprint: "quotedColumn(nodes.validFrom)",
    reason: "Update SET target column reference paired with owner call.",
  },
  {
    file: "drizzle/operations/nodes.ts",
    symbol: "buildUpdateNode",
    kind: "ident:validFrom",
    ordinal: 2,
    fingerprint:
      "expectedValidFromPredicate(nodes.validFrom, params.expectedValidFrom)",
    reason: "Compare-and-set fence column argument (nodes.validFrom).",
  },
  // drizzle/operations/edges.ts
  {
    file: "drizzle/operations/edges.ts",
    symbol: "atomicEdgeUpdatePostimage",
    kind: "ident:valid_from",
    ordinal: 1,
    fingerprint: "existing.valid_from",
    reason: "Forwards existing.valid_from from the guarded update preimage.",
  },
  {
    file: "drizzle/operations/edges.ts",
    symbol: "buildAtomicConvergeEdges",
    kind: "ident:validFrom",
    ordinal: 1,
    fingerprint: "edges.validFrom",
    reason: "Column list reference (edges.validFrom).",
  },
  {
    file: "drizzle/operations/edges.ts",
    symbol: "buildAtomicConvergeEdges",
    kind: "ident:validFrom",
    ordinal: 2,
    fingerprint:
      "castBoundValueForColumn(edges.validFrom, sqlNull(resolveStampedValidityLowerBound(params.validFrom, params.validTo, timestamp)))",
    reason: "castBoundValueForColumn column reference paired with owner call.",
  },
  {
    file: "drizzle/operations/edges.ts",
    symbol: "buildInsertEdgesBatchWithSchemaFenceStatement",
    kind: "ident:validFrom",
    ordinal: 1,
    fingerprint: "edges.validFrom",
    reason: "Column list reference (edges.validFrom).",
  },
  {
    file: "drizzle/operations/edges.ts",
    symbol: "buildInsertEdgesBatchWithSchemaFenceStatement",
    kind: "ident:validFrom",
    ordinal: 2,
    fingerprint:
      "castBoundValueForColumn(edges.validFrom, sqlNull(postimage.storedLowerBound))",
    reason: "castBoundValueForColumn column reference forwarding postimage.",
  },
  {
    file: "drizzle/operations/edges.ts",
    symbol: "buildUpdateEdge",
    kind: "ident:validFrom",
    ordinal: 1,
    fingerprint: "params.validFrom !== undefined",
    reason:
      "Gate checking params.validFrom !== undefined before pass-through owner.",
  },
  {
    file: "drizzle/operations/edges.ts",
    symbol: "buildUpdateEdge",
    kind: "ident:validFrom",
    ordinal: 2,
    fingerprint: "quotedColumn(edges.validFrom)",
    reason: "Update SET target column reference paired with stated owner call.",
  },
  {
    file: "drizzle/operations/edges.ts",
    symbol: "buildUpdateEdge",
    kind: "ident:validFrom",
    ordinal: 3,
    fingerprint:
      "expectedValidFromPredicate(edges.validFrom, params.expectedValidFrom)",
    reason: "Compare-and-set fence column argument (edges.validFrom).",
  },
  {
    file: "drizzle/operations/edges.ts",
    symbol: "buildAtomicEdgeResolvedUpdateBatch",
    kind: "ident:validFrom",
    ordinal: 1,
    fingerprint:
      "expectedValidFromPredicate(edges.validFrom, existing.valid_from ?? EXPECTED_SQL_NULL)",
    reason: "expectedValidFromPredicate column reference comparing preimage.",
  },
  {
    file: "drizzle/operations/edges.ts",
    symbol: "buildAtomicEdgeResolvedUpdateBatch",
    kind: "ident:valid_from",
    ordinal: 1,
    fingerprint: "existing.valid_from ?? EXPECTED_SQL_NULL",
    reason: "expectedValidFromPredicate existing.valid_from preimage read.",
  },
  {
    file: "drizzle/operations/edges.ts",
    symbol: "buildAssertAtomicEdgeMutationPostimages",
    kind: "ident:validFrom",
    ordinal: 1,
    fingerprint:
      "castBoundValueForColumn(edges.validFrom, sqlNull(first.storedLowerBound))",
    reason: "castBoundValueForColumn column reference forwarding preimage.",
  },
  // drizzle/trusted-import.ts
  {
    file: "drizzle/trusted-import.ts",
    symbol: "createSqliteTrustedImportSession",
    kind: "sql:valid_from",
    ordinal: 1,
    fingerprint:
      "(graph_id, kind, id, props, version, valid_from, valid_to, created_at, updated_at)",
    reason: "SQLite node INSERT column list.",
  },
  {
    file: "drizzle/trusted-import.ts",
    symbol: "createSqliteTrustedImportSession",
    kind: "sql:valid_from",
    ordinal: 2,
    fingerprint:
      "(graph_id, id, kind, from_kind, from_id, to_kind, to_id, props, match_identity_name, match_identity_key, valid_from, valid_to, created_at, updated_at)",
    reason: "SQLite edge INSERT column list.",
  },
  {
    file: "drizzle/trusted-import.ts",
    symbol: "createPostgresTrustedImportSession",
    kind: "sql:valid_from",
    ordinal: 1,
    fingerprint:
      "(graph_id, kind, id, props, version, valid_from, valid_to, created_at, updated_at)",
    reason: "Postgres node INSERT column list.",
  },
  {
    file: "drizzle/trusted-import.ts",
    symbol: "createPostgresTrustedImportSession",
    kind: "sql:valid_from",
    ordinal: 2,
    fingerprint:
      "SELECT graph_id, kind, id, props::jsonb, 1, valid_from, valid_to, created_at, created_at",
    reason: "Postgres node SELECT projection naming valid_from.",
  },
  {
    file: "drizzle/trusted-import.ts",
    symbol: "createPostgresTrustedImportSession",
    kind: "sql:valid_from",
    ordinal: 3,
    fingerprint:
      ") AS imported(graph_id, kind, id, props, valid_from, valid_to, created_at)`;",
    reason: "Postgres node UNNEST alias column list.",
  },
  {
    file: "drizzle/trusted-import.ts",
    symbol: "createPostgresTrustedImportSession",
    kind: "sql:valid_from",
    ordinal: 4,
    fingerprint:
      "(graph_id, id, kind, from_kind, from_id, to_kind, to_id, props, match_identity_name, match_identity_key, valid_from, valid_to, created_at, updated_at)",
    reason: "Postgres edge INSERT column list.",
  },
  {
    file: "drizzle/trusted-import.ts",
    symbol: "createPostgresTrustedImportSession",
    kind: "sql:valid_from",
    ordinal: 5,
    fingerprint:
      "match_identity_name, match_identity_key, valid_from, valid_to, created_at, created_at",
    reason: "Postgres edge SELECT projection naming valid_from.",
  },
  {
    file: "drizzle/trusted-import.ts",
    symbol: "createPostgresTrustedImportSession",
    kind: "sql:valid_from",
    ordinal: 6,
    fingerprint:
      "match_identity_name, match_identity_key, valid_from, valid_to, created_at",
    reason: "Postgres edge UNNEST alias column list.",
  },
];

/**
 * Independent legacy line-scanner allowlist, keyed by `(file, enclosing symbol
 * path, full normalized line text)`. Compared verbatim against every
 * non-comment line matching `legacyPattern` without an owner call on that line
 * — never deduplicated against AST hits.
 */
const LEGACY_LEAK_ALLOWLIST: readonly LegacyLeakAllowlistEntry[] = [
  // drizzle/postgres.ts
  {
    file: "drizzle/postgres.ts",
    symbol: "createPostgresOperationGroups/build/upsertHeterogeneousNodes",
    line: "(graph_id, kind, id, props, version, valid_from, valid_to, created_at, updated_at)",
    reason: "Heterogeneous CTE column list naming valid_from positionally.",
  },
  {
    file: "drizzle/postgres.ts",
    symbol: "createPostgresOperationGroups/build/upsertHeterogeneousNodes",
    line: 'valid_from = CASE WHEN "target".deleted_at IS NULL THEN "target".valid_from ELSE EXCLUDED.valid_from END,',
    reason:
      "Heterogeneous CTE ON CONFLICT valid_from preservation and EXCLUDED forwarding.",
  },
  // drizzle/operations/nodes.ts
  {
    file: "drizzle/operations/nodes.ts",
    symbol: "buildInsertNodesBatchWithSchemaFence",
    line: "nodes.validFrom,",
    reason: "Compare-and-set column list argument (nodes.validFrom).",
  },
  {
    file: "drizzle/operations/nodes.ts",
    symbol: "buildAtomicNodeWriteBatchWithSchemaFence",
    line: "nodes.validFrom,",
    reason: "Compare-and-set column list argument (nodes.validFrom).",
  },
  {
    file: "drizzle/operations/nodes.ts",
    symbol: "buildAtomicNodeWriteBatchWithSchemaFence",
    line: "${castBoundValueForColumn(nodes.validFrom, sqlNull(postimage.validFrom))},",
    reason: "castBoundValueForColumn forwarding postimage already stamped.",
  },
  {
    file: "drizzle/operations/nodes.ts",
    symbol: "buildAtomicNodeWriteBatchWithSchemaFence",
    line: "const currentValidFrom = qualifiedColumn(targetAlias, nodes.validFrom);",
    reason: "Atomic upsert incumbent valid_from read.",
  },
  {
    file: "drizzle/operations/nodes.ts",
    symbol: "buildAtomicNodeWriteBatchWithSchemaFence",
    line: "${quotedColumn(nodes.validFrom)} = CASE",
    reason: "Atomic upsert resurrection assignment header.",
  },
  {
    file: "drizzle/operations/nodes.ts",
    symbol: "buildAtomicNodeWriteBatchWithSchemaFence",
    line: "ELSE ${excluded(nodes.validFrom)}",
    reason: "Atomic upsert resurrection excluded-row forwarding.",
  },
  {
    file: "drizzle/operations/nodes.ts",
    symbol: "buildAtomicNodeWriteBatchWithSchemaFence",
    line: "${quotedColumn(nodes.validFrom)} = CASE",
    reason: "Atomic upsert replacement assignment header.",
  },
  {
    file: "drizzle/operations/nodes.ts",
    symbol: "buildAtomicNodeWriteBatchWithSchemaFence",
    line: "ELSE ${excluded(nodes.validFrom)}",
    reason: "Atomic upsert replacement excluded-row forwarding.",
  },
  {
    file: "drizzle/operations/nodes.ts",
    symbol: "buildUpdateNode",
    line: "nodes.validFrom,",
    reason: "Compare-and-set fence column argument (nodes.validFrom).",
  },
  // drizzle/operations/edges.ts
  {
    file: "drizzle/operations/edges.ts",
    symbol: "atomicEdgeUpdatePostimage",
    line: "storedLowerBound: existing.valid_from,",
    reason: "Forwards existing.valid_from from the guarded update preimage.",
  },
  {
    file: "drizzle/operations/edges.ts",
    symbol: "buildAtomicConvergeEdges",
    line: "edges.validFrom,",
    reason: "Column list reference (edges.validFrom).",
  },
  {
    file: "drizzle/operations/edges.ts",
    symbol: "buildInsertEdgesBatchWithSchemaFenceStatement",
    line: "edges.validFrom,",
    reason: "Column list reference (edges.validFrom).",
  },
  {
    file: "drizzle/operations/edges.ts",
    symbol: "buildInsertEdgesBatchWithSchemaFenceStatement",
    line: "${castBoundValueForColumn(edges.validFrom, sqlNull(postimage.storedLowerBound))},",
    reason: "castBoundValueForColumn forwarding postimage storedLowerBound.",
  },
  {
    file: "drizzle/operations/edges.ts",
    symbol: "buildUpdateEdge",
    line: "if (params.clearDeleted && params.validFrom !== undefined) {",
    reason:
      "Gate checking params.validFrom !== undefined before pass-through owner.",
  },
  {
    file: "drizzle/operations/edges.ts",
    symbol: "buildUpdateEdge",
    line: "edges.validFrom,",
    reason: "Compare-and-set fence column argument (edges.validFrom).",
  },
  {
    file: "drizzle/operations/edges.ts",
    symbol: "buildAtomicEdgeResolvedUpdateBatch",
    line: "${expectedValidFromPredicate(edges.validFrom, existing.valid_from ?? EXPECTED_SQL_NULL)}",
    reason: "expectedValidFromPredicate comparing edges.validFrom preimage.",
  },
  {
    file: "drizzle/operations/edges.ts",
    symbol: "buildAssertAtomicEdgeMutationPostimages",
    line: "${castBoundValueForColumn(edges.validFrom, sqlNull(first.storedLowerBound))},",
    reason: "castBoundValueForColumn forwarding preimage storedLowerBound.",
  },
  // drizzle/trusted-import.ts
  {
    file: "drizzle/trusted-import.ts",
    symbol: "createSqliteTrustedImportSession",
    line: "(graph_id, kind, id, props, version, valid_from, valid_to, created_at, updated_at)",
    reason: "SQLite node INSERT column list.",
  },
  {
    file: "drizzle/trusted-import.ts",
    symbol: "createSqliteTrustedImportSession",
    line: "(graph_id, id, kind, from_kind, from_id, to_kind, to_id, props, match_identity_name, match_identity_key, valid_from, valid_to, created_at, updated_at)",
    reason: "SQLite edge INSERT column list.",
  },
  {
    file: "drizzle/trusted-import.ts",
    symbol: "createPostgresTrustedImportSession",
    line: "(graph_id, kind, id, props, version, valid_from, valid_to, created_at, updated_at)",
    reason: "Postgres node INSERT column list.",
  },
  {
    file: "drizzle/trusted-import.ts",
    symbol: "createPostgresTrustedImportSession",
    line: "SELECT graph_id, kind, id, props::jsonb, 1, valid_from, valid_to, created_at, created_at",
    reason: "Postgres node SELECT projection naming valid_from.",
  },
  {
    file: "drizzle/trusted-import.ts",
    symbol: "createPostgresTrustedImportSession",
    line: ") AS imported(graph_id, kind, id, props, valid_from, valid_to, created_at)`;",
    reason: "Postgres node UNNEST alias column list.",
  },
  {
    file: "drizzle/trusted-import.ts",
    symbol: "createPostgresTrustedImportSession",
    line: "(graph_id, id, kind, from_kind, from_id, to_kind, to_id, props, match_identity_name, match_identity_key, valid_from, valid_to, created_at, updated_at)",
    reason: "Postgres edge INSERT column list.",
  },
  {
    file: "drizzle/trusted-import.ts",
    symbol: "createPostgresTrustedImportSession",
    line: "match_identity_name, match_identity_key, valid_from, valid_to, created_at, created_at",
    reason: "Postgres edge SELECT projection naming valid_from.",
  },
  {
    file: "drizzle/trusted-import.ts",
    symbol: "createPostgresTrustedImportSession",
    line: "match_identity_name, match_identity_key, valid_from, valid_to, created_at",
    reason: "Postgres edge UNNEST alias column list.",
  },
];

/**
 * Every file under `src/backend/**` that names the column, and why it may.
 * Equality: a new one fails this test whether or not it writes anything.
 */
const BACKEND_COLUMN_FILES: Readonly<Record<string, string>> = {
  "drizzle/postgres.ts": "writer — exact-session heterogeneous node upsert CTE",
  "drizzle/operations/edge-claims.ts":
    "writer — fused cardinality claim and edge insert",
  "drizzle/operations/nodes.ts": "writer — ten stamping sites",
  "drizzle/operations/node-projections.ts":
    "writer — one planned node insert after unified admission gating",
  "drizzle/operations/edges.ts":
    "writer — eight stamping sites, one pass-through",
  "drizzle/trusted-import.ts":
    "writer — four stamping sites (native per-dialect INSERT)",
  "drizzle/operations/shared.ts":
    "expectedValidFromPredicate — the NULL-safe fence; currentWindowPredicate — the constraint-fence audit's current-window liveness filter",
  "drizzle/operations/collections.ts": "read predicate",
  "live-node-candidates.ts": "read predicate (search currency)",
  "drizzle/operations/hybrid.ts": "projection into the hybrid-search statement",
  "row-mappers.ts": "row mapper — NULL to undefined",
  "drizzle/schema/sqlite.ts": "column declaration",
  "drizzle/schema/postgres.ts": "column declaration",
  "migrate-recorded-time.ts": "copy list naming the column",
  // Not a stamping site: the repair only CLEARS a bound
  // that was already stored inverted (`SET valid_from = NULL`), so it chooses
  // no instant and has nothing to route through an owner.
  "repair-validity-windows.ts":
    "offline repair — clears an inverted stored bound",
  "types.ts": "parameter types",
};

function backendSource(relativePath: string): string {
  return readFileSync(path.join(BACKEND_DIR, relativePath), "utf8");
}

/**
 * The source with comments removed, so a mention inside a doc block or a `//`
 * note is not mistaken for a call site — and, just as important, so a call site
 * cannot be forged by writing one inside a comment.
 */
function withoutComments(source: string): string {
  return source.replaceAll(/\/\*[\s\S]*?\*\//g, "").replaceAll(/\/\/.*$/gm, "");
}

function withoutCommentsPreservingLines(source: string): string {
  return source
    .replaceAll(/\/\*[\s\S]*?\*\//g, (match) => match.replaceAll(/[^\n]/g, ""))
    .replaceAll(/\/\/.*$/gm, "");
}

function countCalls(source: string, owner: string): number {
  return withoutComments(source).split(`${owner}(`).length - 1;
}

const OWNER_CALLEES = new Set([STAMPING_OWNER, STATED_OWNER]);
const COLUMN_TOKEN_PATTERN = /validFrom|valid_from/g;

function isInsideOwnerCall(node: ts.Node): boolean {
  let current: ts.Node = node;
  while (!ts.isSourceFile(current)) {
    current = current.parent;
    if (ts.isFunctionLike(current)) return false;
    if (
      ts.isCallExpression(current) &&
      ts.isIdentifier(current.expression) &&
      OWNER_CALLEES.has(current.expression.text)
    ) {
      return true;
    }
  }
  return false;
}

function identifierMentionFingerprint(
  node: ts.Node,
  sourceFile: ts.SourceFile,
): string {
  let target: ts.Node = node;
  if (ts.isPropertyAccessExpression(node.parent) && node.parent.name === node) {
    target = node.parent;
    if (
      ts.isBinaryExpression(target.parent) ||
      ts.isCallExpression(target.parent)
    ) {
      target = target.parent;
    }
  } else if (
    ts.isPropertyAssignment(node.parent) &&
    node.parent.name === node
  ) {
    target = node.parent;
  }
  return normalizeAstNodeText(target, sourceFile);
}

type RawMentionSite = Omit<SymbolSiteSpec, "ordinal"> &
  Readonly<{ lineNumber: number }>;

type LegacyMentionSite = LegacyLineSiteKey & Readonly<{ lineNumber: number }>;

function scanNonOwnerColumnMentionsAst(
  relativePath: string,
  source: string,
): readonly (SymbolSiteSpec & Readonly<{ lineNumber: number }>)[] {
  const sourceFile = ts.createSourceFile(
    relativePath,
    source,
    ts.ScriptTarget.Latest,
    /* setParentNodes */ true,
    ts.ScriptKind.TS,
  );
  const lines = source.split("\n");
  const rawSites: RawMentionSite[] = [];

  function visit(node: ts.Node): void {
    if (
      (ts.isIdentifier(node) || ts.isPrivateIdentifier(node)) &&
      COLUMN_MENTION.test(node.text)
    ) {
      if (!isInsideOwnerCall(node)) {
        const lineNumber =
          sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile))
            .line + 1;
        rawSites.push({
          file: relativePath,
          symbol: enclosingSymbolPath(node, sourceFile),
          kind: `ident:${node.text}`,
          fingerprint: identifierMentionFingerprint(node, sourceFile),
          lineNumber,
        });
      }
    } else if (
      (ts.isStringLiteral(node) ||
        ts.isNoSubstitutionTemplateLiteral(node) ||
        ts.isTemplateHead(node) ||
        ts.isTemplateMiddleOrTemplateTail(node)) &&
      !isInsideOwnerCall(node)
    ) {
      const start = node.getStart(sourceFile);
      const slice = source.slice(start, node.end);
      for (const match of slice.matchAll(COLUMN_TOKEN_PATTERN)) {
        const { line } = sourceFile.getLineAndCharacterOfPosition(
          start + match.index,
        );
        rawSites.push({
          file: relativePath,
          symbol: enclosingSymbolPath(node, sourceFile),
          kind: `sql:${match[0]}`,
          fingerprint: normalizeTextFragment(lines[line] ?? ""),
          lineNumber: line + 1,
        });
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return assignSymbolOrdinals(rawSites);
}

function scanNonOwnerColumnMentionsLegacy(
  relativePath: string,
  source: string,
): readonly LegacyMentionSite[] {
  const sourceFile = ts.createSourceFile(
    relativePath,
    source,
    ts.ScriptTarget.Latest,
    /* setParentNodes */ true,
    ts.ScriptKind.TS,
  );
  const rawLines = source.split("\n");
  const strippedLines = withoutCommentsPreservingLines(source).split("\n");
  const sites: LegacyMentionSite[] = [];
  let lineStartOffset = 0;

  for (const [index, strippedLine] of strippedLines.entries()) {
    const rawLine = rawLines[index] ?? "";
    const trimmed = strippedLine.trim();
    if (
      legacyPattern.test(trimmed) &&
      !trimmed.includes(`${STAMPING_OWNER}(`) &&
      !trimmed.includes(`${STATED_OWNER}(`)
    ) {
      const rawMatch = legacyPattern.exec(rawLine);
      const offset = lineStartOffset + (rawMatch?.index ?? 0);
      sites.push({
        file: relativePath,
        symbol: enclosingSymbolPathAtOffset(sourceFile, offset),
        line: normalizeTextFragment(trimmed),
        lineNumber: index + 1,
      });
    }
    lineStartOffset += rawLine.length + 1;
  }
  return sites;
}

/** Every `.ts` file under `src/backend/**`, relative to that directory. */
function backendFiles(directory: string, prefix: string): readonly string[] {
  return readdirSync(directory).flatMap((entry) => {
    const absolute = path.join(directory, entry);
    const relative = prefix === "" ? entry : `${prefix}/${entry}`;
    if (statSync(absolute).isDirectory())
      return backendFiles(absolute, relative);
    return entry.endsWith(".ts") ? [relative] : [];
  });
}

describe("the stamping-site inventory (I5)", () => {
  it("has exactly the declared number of owner call sites per writer file", () => {
    const counted = Object.fromEntries(
      Object.keys(WRITER_INVENTORY).map((relativePath) => {
        const source = backendSource(relativePath);
        return [
          relativePath,
          {
            stamping: countCalls(source, STAMPING_OWNER),
            stated: countCalls(source, STATED_OWNER),
          },
        ];
      }),
    );
    // Equality over the whole map, so a site MOVING between files fails too.
    expect(counted).toStrictEqual({ ...WRITER_INVENTORY });
  });

  it("routes every line that names the column through an owner or a declared read", () => {
    const astFound = Object.keys(WRITER_INVENTORY).flatMap((relativePath) =>
      scanNonOwnerColumnMentionsAst(relativePath, backendSource(relativePath)),
    );
    const astDiff = diffSymbolInventory(astFound, LEAK_ALLOWLIST);
    expect(
      astDiff.undeclared.map(
        (site) =>
          `${formatSymbolSiteKey(site)} (${site.file}:${site.lineNumber})`,
      ),
    ).toEqual([]);
    expect(astDiff.stale.map((entry) => formatSymbolSiteKey(entry))).toEqual(
      [],
    );

    const legacyFound = Object.keys(WRITER_INVENTORY).flatMap((relativePath) =>
      scanNonOwnerColumnMentionsLegacy(
        relativePath,
        backendSource(relativePath),
      ),
    );
    const legacyDiff = diffLegacyLineInventory(
      legacyFound,
      LEGACY_LEAK_ALLOWLIST,
    );
    expect(
      legacyDiff.undeclared.map(
        (site) =>
          `${formatLegacyLineKey(site)} (${site.file}:${site.lineNumber})`,
      ),
    ).toEqual([]);
    expect(legacyDiff.stale.map((entry) => formatLegacyLineKey(entry))).toEqual(
      [],
    );
  });

  it("names the column in exactly the declared files under src/backend", () => {
    const mentioning = backendFiles(BACKEND_DIR, "")
      .filter((relativePath) =>
        COLUMN_MENTION.test(backendSource(relativePath)),
      )
      .toSorted();
    expect(mentioning).toStrictEqual(
      Object.keys(BACKEND_COLUMN_FILES).toSorted(),
    );
  });

  it("declares a role for every file it admits", () => {
    // The role strings are the point of the previous assertion: a file added to
    // the set without one would pass set equality while documenting nothing.
    for (const role of Object.values(BACKEND_COLUMN_FILES)) {
      expect(role.length).toBeGreaterThan(0);
    }
    expect(Object.keys(BACKEND_COLUMN_FILES)).toHaveLength(16);
  });

  it("catches substring column identifiers and closures nested inside owner calls", () => {
    const fixture = [
      "function sneaky(validFromFallback: string, row: { valid_from_copy: string }) {",
      "  const copy = row.valid_from_copy;",
      "  resolveStampedValidityLowerBound(undefined, undefined, () => validFromFallback);",
      "  return copy;",
      "}",
    ].join("\n");
    const found = scanNonOwnerColumnMentionsAst("drizzle/fixture.ts", fixture);
    expect(found.length).toBeGreaterThanOrEqual(4);
  });

  it("unions legacy regex hits so shapes skipped by the AST scan still fail", () => {
    // A multi-line owner call puts `params.validFrom` on a line without the
    // owner call name; the AST considers it inside the owner call, while the
    // independent legacy line scanner flags it.
    const multilineOwnerCall = [
      "function write(params: Params, ts: string) {",
      "  return resolveStampedValidityLowerBound(",
      "    params.validFrom,",
      "    params.validTo,",
      "    ts,",
      "  );",
      "}",
    ].join("\n");
    expect(
      scanNonOwnerColumnMentionsAst("drizzle/fixture.ts", multilineOwnerCall),
    ).toEqual([]);
    const legacyHits = scanNonOwnerColumnMentionsLegacy(
      "drizzle/fixture.ts",
      multilineOwnerCall,
    );
    expect(legacyHits).toHaveLength(1);
    expect(legacyHits[0]?.symbol).toBe("write");
    expect(legacyHits[0]?.line).toBe("params.validFrom,");

    // A RegExp literal mentioning `valid_from` is also caught by the legacy check.
    const regexMention = "const re = /valid_from/;";
    expect(
      scanNonOwnerColumnMentionsAst("drizzle/fixture.ts", regexMention),
    ).toEqual([]);
    expect(
      scanNonOwnerColumnMentionsLegacy("drizzle/fixture.ts", regexMention),
    ).toHaveLength(1);
  });

  it("rejects SQL-line edits around allowlisted AST mentions through the independent legacy check", () => {
    const nodesFile = "drizzle/operations/nodes.ts";
    const nodesSource = backendSource(nodesFile);
    const nodesAstAllowlist = LEAK_ALLOWLIST.filter(
      (entry) => entry.file === nodesFile,
    );
    const nodesLegacyAllowlist = LEGACY_LEAK_ALLOWLIST.filter(
      (entry) => entry.file === nodesFile,
    );

    // 1. Mutating `} = CASE` -> `} = COALESCE(NULL) + CASE` leaves the AST
    //    `quotedColumn(nodes.validFrom)` fingerprint unchanged, but the
    //    independent legacy line check catches the altered SQL line.
    const coalesceMutant = nodesSource.replace(
      "${quotedColumn(nodes.validFrom)} = CASE",
      "${quotedColumn(nodes.validFrom)} = COALESCE(NULL) + CASE",
    );
    expect(coalesceMutant).not.toBe(nodesSource);
    expect(
      diffSymbolInventory(
        scanNonOwnerColumnMentionsAst(nodesFile, coalesceMutant),
        nodesAstAllowlist,
      ),
    ).toEqual({ undeclared: [], stale: [] });
    const coalesceLegacyDiff = diffLegacyLineInventory(
      scanNonOwnerColumnMentionsLegacy(nodesFile, coalesceMutant),
      nodesLegacyAllowlist,
    );
    expect(coalesceLegacyDiff.undeclared).toHaveLength(1);
    expect(coalesceLegacyDiff.undeclared[0]?.line).toContain(
      "COALESCE(NULL) + CASE",
    );
    expect(coalesceLegacyDiff.stale).toHaveLength(1);

    // 2. Wrapping `CASE ... END` -> `CASE WHEN TRUE THEN NULL ELSE CASE ... END END`
    //    in nodes.ts leaves AST mentions intact but fails the legacy check.
    const wrappedCaseNodes = nodesSource.replace(
      /\$\{quotedColumn\(nodes\.validFrom\)\} = CASE([\s\S]*?)END,/,
      "${quotedColumn(nodes.validFrom)} = CASE WHEN TRUE THEN NULL ELSE CASE$1END END,",
    );
    expect(wrappedCaseNodes).not.toBe(nodesSource);
    expect(
      diffSymbolInventory(
        scanNonOwnerColumnMentionsAst(nodesFile, wrappedCaseNodes),
        nodesAstAllowlist,
      ),
    ).toEqual({ undeclared: [], stale: [] });
    const wrappedNodesLegacyDiff = diffLegacyLineInventory(
      scanNonOwnerColumnMentionsLegacy(nodesFile, wrappedCaseNodes),
      nodesLegacyAllowlist,
    );
    expect(wrappedNodesLegacyDiff.undeclared).toHaveLength(1);
    expect(wrappedNodesLegacyDiff.undeclared[0]?.line).toContain(
      "CASE WHEN TRUE THEN NULL ELSE CASE",
    );
    expect(wrappedNodesLegacyDiff.stale).toHaveLength(1);

    // 3. Same `CASE ... END` wrapper on postgres.ts single-line SQL assignment.
    const postgresFile = "drizzle/postgres.ts";
    const postgresSource = backendSource(postgresFile);
    const wrappedCasePostgres = postgresSource.replace(
      /valid_from = (CASE WHEN "target"\.deleted_at IS NULL THEN "target"\.valid_from ELSE EXCLUDED\.valid_from END),/,
      "valid_from = CASE WHEN TRUE THEN NULL ELSE $1 END,",
    );
    expect(wrappedCasePostgres).not.toBe(postgresSource);
    const wrappedPostgresLegacyDiff = diffLegacyLineInventory(
      scanNonOwnerColumnMentionsLegacy(postgresFile, wrappedCasePostgres),
      LEGACY_LEAK_ALLOWLIST.filter((entry) => entry.file === postgresFile),
    );
    expect(wrappedPostgresLegacyDiff.undeclared).toHaveLength(1);
    expect(wrappedPostgresLegacyDiff.stale).toHaveLength(1);
  });
});
