import { deriveBackend, projectGraphBackend } from "../backend/derive-backend";
import {
  type EdgeRow,
  type GraphBackend,
  type NodeRow,
  type OptionalTransactionExecution,
  type TransactionOptions,
} from "../backend/types";
import {
  parseRecordedInstant,
  type ReadCoordinate,
  type RecordedInstantParts,
} from "../core/temporal";
import {
  type AnyEdgeType,
  type AnyNodeType,
  type EdgeId,
  type NodeId,
} from "../core/types";
import { ConfigurationError, ValidationError } from "../errors";
import { sqlValueList } from "../query/compiler/predicate-utils";
import {
  carriedRecordedOrigin,
  recordedOriginColumn,
  withOriginColumn,
} from "../query/compiler/recorded-origin";
import {
  type RecordedReadBinding,
  recordedReadSqlSchema,
  requireRecordedReadBinding,
  type SqlSchema,
} from "../query/compiler/schema";
import {
  compileTemporalFilter,
  currentReadInstant,
} from "../query/compiler/temporal";
import { decodeCursor, encodeCursor } from "../query/cursor";
import { sql, type SqlFragment } from "../query/sql-fragment";
import {
  asCompiledReadRowsSql,
  type CompiledRowsSql,
} from "../query/sql-intent";
import { chunk } from "../utils/array";
import { requireDefined } from "../utils/presence";
import { settleAll } from "../utils/settle-all";
import { withRecordedRelationsPrecondition } from "../utils/sql-errors";
import { type GraphAllocationOwnerRead } from "./allocation-owner";
import {
  createOperationLayer,
  enterOperation,
  narrowSessionSurface,
  openRootTransaction,
  type OperationBackend,
  type StatementBackend,
  type TransactionSession,
  withSessionOpener,
} from "./operation-scope";
import { readRecordedAdjacency } from "./recorded-adjacency";
import {
  assertRecordedAnchorOrigin,
  type RecordedAnchorOwner,
  recordedAnchorOwner,
  requireRecordedAnchorOwner,
} from "./recorded-anchor-origin";
import { recordedBindParamBudget } from "./recorded-capture/relations";
import { rowToEdge, rowToNode } from "./row-mappers";
import {
  type Edge,
  type Node,
  type RecordedAdjacencyOptions,
  type RecordedAdjacencyPage,
  type RecordedScanOptions,
  type RecordedScanPage,
} from "./types";

const RECORDED_POINT_READ_FIXED_BIND_PARAMS = 8;
const RECORDED_SCAN_LIMIT = 1000;

type RecordedReadServiceParams = Readonly<{
  graphId: string;
  backend: GraphBackend;
  recordedReadBinding: RecordedReadBinding | undefined;
  revisionOriginSession: (
    target: StatementBackend,
    execution: OptionalTransactionExecution,
  ) => Promise<GraphAllocationOwnerRead>;
  mapRecordedNodeRow: (row: Record<string, unknown>) => NodeRow;
  mapRecordedEdgeRow: (row: Record<string, unknown>) => EdgeRow;
}>;

/** The check that a read's rows were written under its anchor's origin. */
type OriginCheck = Readonly<{
  before: (target: StatementBackend) => Promise<void>;
  /** `rows` is what the read returned, which may carry the origin itself. */
  after: (target: StatementBackend, rows: readonly unknown[]) => Promise<void>;
}>;

type RecordedGetByIdsParams<T extends Readonly<{ id: string }>> = Readonly<{
  entity: "node" | "edge";
  table: SqlFragment;
  alias: string;
  kind: string;
  ids: readonly string[];
  coordinate: ReadCoordinate;
  toEntity: (row: Record<string, unknown>) => T;
}>;

type RecordedScanParams<T extends Readonly<{ id: string }>> = Readonly<{
  entity: "node" | "edge";
  table: SqlFragment;
  alias: string;
  kind: string;
  coordinate: ReadCoordinate;
  options: RecordedScanOptions | undefined;
  toEntity: (row: Record<string, unknown>) => T;
}>;

export type RecordedReadService = Readonly<{
  adjacency: (
    root: Readonly<{ kind: string; id: string }>,
    coordinate: ReadCoordinate,
    edgeKinds: readonly string[],
    options?: RecordedAdjacencyOptions,
  ) => Promise<
    RecordedAdjacencyPage<
      Readonly<{ edge: Edge; neighbor: Readonly<{ kind: string; id: string }> }>
    >
  >;
  backendForCoordinate: (
    coordinate: ReadCoordinate,
    surface: string,
  ) => GraphBackend;
  nodeGetById: <N extends AnyNodeType>(
    kind: string,
    id: NodeId<N>,
    coordinate: ReadCoordinate,
  ) => Promise<Node<N> | undefined>;
  nodeGetByIds: <N extends AnyNodeType>(
    kind: string,
    ids: readonly NodeId<N>[],
    coordinate: ReadCoordinate,
  ) => Promise<readonly (Node<N> | undefined)[]>;
  nodeScan: <N extends AnyNodeType>(
    kind: string,
    coordinate: ReadCoordinate,
    options?: RecordedScanOptions,
  ) => Promise<RecordedScanPage<Node<N>>>;
  edgeGetById: <E extends AnyEdgeType>(
    kind: string,
    id: EdgeId<E>,
    coordinate: ReadCoordinate,
  ) => Promise<Edge<E> | undefined>;
  edgeGetByIds: <E extends AnyEdgeType>(
    kind: string,
    ids: readonly EdgeId<E>[],
    coordinate: ReadCoordinate,
  ) => Promise<readonly (Edge<E> | undefined)[]>;
  edgeScan: <E extends AnyEdgeType>(
    kind: string,
    coordinate: ReadCoordinate,
    options?: RecordedScanOptions,
  ) => Promise<RecordedScanPage<Edge<E>>>;
}>;

/**
 * Per-chunk id count for a recorded point read: the backend's real
 * bound-parameter ceiling less the statement's fixed binds, so Postgres point
 * reads page thousands of ids per round-trip instead of a dialect-blind 900.
 */
function recordedPointReadIdChunk(backend: GraphBackend): number {
  const budget = recordedBindParamBudget(backend);
  return Math.max(1, budget - RECORDED_POINT_READ_FIXED_BIND_PARAMS);
}

function recordedRelationErrorDetails(
  backend: Pick<GraphBackend, "dialect">,
  surface: string,
): Readonly<{ dialect: GraphBackend["dialect"]; surface: string }> {
  return { dialect: backend.dialect, surface };
}

function withRelationsPrecondition<T>(
  backend: Pick<GraphBackend, "dialect">,
  promise: Promise<T>,
  surface: string,
): Promise<T> {
  return withRecordedRelationsPrecondition(
    promise,
    recordedRelationErrorDetails(backend, surface),
  );
}

// Snapshot the optional member once per binding. A projected call keeps that
// shape but must dispatch through its own delegate.
function supportsRawExecution(backend: StatementBackend): boolean {
  return backend.executeRaw !== undefined;
}

function recordedReadExecutionMembers(
  backend: StatementBackend,
  surface: string,
  origin?: OriginCheck,
  hasRaw = supportsRawExecution(backend),
): Pick<StatementBackend, "execute" | "executeRaw"> {
  return {
    execute: async <T>(query: CompiledRowsSql): Promise<readonly T[]> => {
      await origin?.before(backend);
      const rows = await withRelationsPrecondition(
        backend,
        backend.execute<T>(query),
        surface,
      );
      await origin?.after(backend, rows);
      return rows;
    },
    ...(hasRaw ?
      {
        executeRaw: async <T>(
          text: string,
          params: readonly unknown[],
        ): Promise<readonly T[]> => {
          await origin?.before(backend);
          const rows = await withRelationsPrecondition(
            backend,
            requireDefined(backend.executeRaw)<T>(text, params),
            surface,
          );
          await origin?.after(backend, rows);
          return rows;
        },
      }
    : {}),
  };
}

function createRecordedReadBackend(
  backend: GraphBackend,
  surface: string,
  origin: OriginCheck,
  assertSnapshotOrigin: (target: StatementBackend) => Promise<boolean>,
): GraphBackend {
  /**
   * The overlay's transaction: it opens the transaction with its one session
   * (`openRootTransaction`, the capture overlay's beneath a history Store),
   * runs its origin checks as one operation of it, narrows the session to the
   * guarded surface, and hands `fn` that session and surface. A caller that
   * opens through `openRootTransaction` (an iterative algorithm) receives the
   * session itself and opens no second one over the surface.
   */
  async function runRecordedReadTransaction<T>(
    fn: (session: TransactionSession, guarded: OperationBackend) => Promise<T>,
    options: TransactionOptions | undefined,
  ): Promise<T> {
    await origin.before(backend);
    const result = await openRootTransaction(
      backend,
      async (session) => {
        const target = enterOperation(session).backend;
        // The owner read resolves snapshot evidence on THIS target. A confirmed
        // snapshot covers every subsequent read until this callback ends;
        // the root check below still rejects retirement outside that snapshot.
        const pinned = await assertSnapshotOrigin(target);
        const hasRaw = supportsRawExecution(target);
        const guarded = createOperationLayer(target, (delegate) =>
          deriveBackend(
            delegate,
            recordedReadExecutionMembers(
              delegate,
              surface,
              pinned ? undefined : origin,
              hasRaw,
            ),
          ),
        );
        return fn(narrowSessionSurface(session, guarded), guarded);
      },
      options,
    );
    await origin.after(backend, []);
    return result;
  }

  const projectedBackend = projectGraphBackend(backend);
  return deriveBackend(projectedBackend, {
    ...recordedReadExecutionMembers(backend, surface, origin),
    transaction: withSessionOpener(
      (fn, options) =>
        runRecordedReadTransaction((_session, guarded) => fn(guarded), options),
      (fn, options) =>
        runRecordedReadTransaction((session) => fn(session), options),
    ),
  });
}

/**
 * The recorded revision a point read or scan reconstructs at, parsed once
 * from the coordinate's `recorded.asOf` — the single place a missing
 * recorded pin is refused, consulted by {@link createRecordedReadService}'s
 * callers before they resolve the recorded schema. The temporal filter below
 * re-derives the same instant through {@link compileTemporalFilter}'s own
 * parse rather than repeating the refusal here, since by the time it runs
 * this function has already guaranteed the coordinate carries one.
 */
function requireRecordedRevision(
  coordinate: ReadCoordinate,
): RecordedInstantParts {
  const recordedAsOf = coordinate.recorded?.asOf;
  if (recordedAsOf === undefined) {
    throw new ConfigurationError(
      "Recorded point reads require a recorded-time coordinate.",
      { code: "RECORDED_POINT_READ_MISSING_COORDINATE" },
    );
  }
  return parseRecordedInstant(recordedAsOf, "coordinate.recorded.asOf");
}

function recordedTemporalFilter(
  coordinate: ReadCoordinate,
  tableAlias: string,
  recordedReadBinding: RecordedReadBinding,
): SqlFragment {
  return compileTemporalFilter({
    mode: coordinate.valid.mode,
    asOf: coordinate.valid.asOf,
    recordedAsOf: coordinate.recorded?.asOf,
    tableAlias,
    currentTimestamp: currentReadInstant(),
    recordedReadBinding,
  });
}

/** The columns of a recorded row, and the origin it was read under. */
function recordedRowColumns(
  binding: RecordedReadBinding,
  aliasSql: SqlFragment,
  graphId: string,
): SqlFragment {
  return withOriginColumn(
    sql`${aliasSql}.*`,
    recordedOriginColumn(binding, graphId),
  );
}

/**
 * The ORDER BY a recorded point read applies, letting `recordedGetByIds`
 * detect an overlapping-interval anomaly deterministically. Meaningful only
 * for a binding whose source carries the `recorded_from`/`recorded_to`
 * interval (`binding.carriesInterval`) — a TypeGraph-relation-backed source
 * returns every revision of a matching row, and `recorded_from` is what
 * separates them; a binding without that interval already scopes its source
 * to exactly one revision, so there is no such column to order by and no
 * anomaly the ordering could surface — `recordedGetByIds`'s per-id duplicate
 * check still catches a genuine violation regardless of row order.
 */
function recordedPointReadOrderBy(
  binding: RecordedReadBinding,
  aliasSql: SqlFragment,
): SqlFragment {
  return binding.carriesInterval ?
      sql`ORDER BY ${aliasSql}.recorded_from`
    : sql``;
}

/**
 * The ORDER BY a recorded scan applies. `id ASC` drives pagination and
 * dedup on every binding; the `recorded_from ASC` tiebreaker exists only to
 * make a same-id anomaly's row order deterministic under a binding whose
 * source carries the recorded-time interval — see
 * {@link recordedPointReadOrderBy}.
 */
function recordedScanOrderBy(
  binding: RecordedReadBinding,
  aliasSql: SqlFragment,
): SqlFragment {
  return binding.carriesInterval ?
      sql`ORDER BY ${aliasSql}.id ASC, ${aliasSql}.recorded_from ASC`
    : sql`ORDER BY ${aliasSql}.id ASC`;
}

function recordedRelationInvariantError(
  params: Readonly<{
    graphId: string;
    entity: "node" | "edge";
    kind: string;
    id: string;
    coordinate: ReadCoordinate;
  }>,
): ConfigurationError {
  return new ConfigurationError(
    "Recorded relation invariant violation: more than one recorded row matched the requested read.",
    {
      code: "RECORDED_RELATION_INVARIANT_VIOLATION",
      graphId: params.graphId,
      entity: params.entity,
      kind: params.kind,
      id: params.id,
      validMode: params.coordinate.valid.mode,
      validAsOf: params.coordinate.valid.asOf,
      recordedAsOf: params.coordinate.recorded?.asOf,
    },
    {
      suggestion:
        "Repair overlapping recorded_from/recorded_to intervals for this entity before using recorded-time reads.",
    },
  );
}

function validateRecordedScanLimit(limit: number | undefined): number {
  if (limit === undefined) return RECORDED_SCAN_LIMIT;
  if (!Number.isInteger(limit) || limit <= 0 || limit > RECORDED_SCAN_LIMIT) {
    throw new ValidationError(
      `Recorded scan limit must be an integer between 1 and ${RECORDED_SCAN_LIMIT}, got: ${String(limit)}`,
      {
        issues: [
          {
            path: "limit",
            message: `Must be an integer between 1 and ${RECORDED_SCAN_LIMIT}.`,
          },
        ],
      },
    );
  }
  return limit;
}

function recordedScanCursorScope(
  graphId: string,
  entity: "node" | "edge",
  kind: string,
  coordinate: ReadCoordinate,
): string {
  return JSON.stringify([
    "recorded-scan",
    graphId,
    entity,
    kind,
    coordinate.valid.mode,
    coordinate.valid.asOf,
    coordinate.recorded?.asOf,
  ]);
}

function invalidRecordedScanCursor(): ValidationError {
  return new ValidationError(
    "Recorded scan cursor does not match this graph, collection, or temporal coordinate.",
    {
      issues: [
        {
          path: "after",
          message:
            "Use a cursor returned by the same recorded collection scan.",
        },
      ],
    },
  );
}

function decodeRecordedScanCursor(
  cursor: string,
  expectedScope: string,
): string {
  const decoded = decodeCursor(cursor);
  if (
    decoded.d !== "f" ||
    decoded.cols.length !== 1 ||
    decoded.cols[0] !== expectedScope ||
    decoded.vals.length !== 1 ||
    typeof decoded.vals[0] !== "string"
  ) {
    throw invalidRecordedScanCursor();
  }
  return decoded.vals[0];
}

function encodeRecordedScanCursor(id: string, scope: string): string {
  return encodeCursor({ v: 1, d: "f", vals: [id], cols: [scope] });
}

export function createRecordedReadService(
  params: RecordedReadServiceParams,
): RecordedReadService {
  const {
    graphId,
    backend,
    recordedReadBinding,
    mapRecordedNodeRow,
    mapRecordedEdgeRow,
  } = params;

  async function revisionOrigin(
    target: StatementBackend = backend,
  ): Promise<RecordedAnchorOwner | undefined> {
    const read = await params.revisionOriginSession(target, {
      mode: "sequential",
    });
    return read.owner;
  }

  /** The owner `rows` were read under, asked for when they do not carry it. */
  async function ownerOfRows(
    target: StatementBackend,
    rows: readonly unknown[],
  ): Promise<RecordedAnchorOwner | undefined> {
    const evidence = carriedRecordedOrigin(rows);
    if (!evidence.carried || recordedReadBinding?.kind !== "typegraph-capture")
      return revisionOrigin(target);
    return evidence.origin === undefined ?
        undefined
      : recordedAnchorOwner(recordedReadBinding.schema, evidence.origin);
  }

  /**
   * The origin check of the reads at `coordinate` (`specs/RecordedRead.tla`).
   * TypeGraph's own origin is a random value that never returns once it was
   * retired, so one that is current after a read was current during it: such a
   * read is checked once, against the origin its rows carry or else by asking.
   * An external owner is whatever its adapter says, so it is asked on both
   * sides of the read.
   */
  function originCheck(coordinate: ReadCoordinate): OriginCheck {
    // Refuses an anchor that names no owner when the read runs.
    function ownedRevision(): RecordedInstantParts | undefined {
      const parts = requireRecordedRevision(coordinate);
      return requireRecordedAnchorOwner(parts, graphId) === undefined ?
          undefined
        : parts;
    }
    return {
      async before(target) {
        const parts = ownedRevision();
        if (
          parts === undefined ||
          recordedReadBinding?.kind === "typegraph-capture"
        )
          return;
        const owner = await revisionOrigin(target);
        assertRecordedAnchorOrigin(parts, owner, graphId);
      },
      async after(target, rows) {
        const parts = ownedRevision();
        if (parts === undefined) return;
        const owner = await ownerOfRows(target, rows);
        assertRecordedAnchorOrigin(parts, owner, graphId);
      },
    };
  }

  /**
   * Resolves the recorded relation schema for `revision` — built fresh per
   * coordinate since {@link RecordedReadSource.source} takes the revision
   * (an engine-native binding could fold it into the source expression
   * itself), and refuses the same way every recorded read refuses a missing
   * binding.
   */
  function schemaForRecordedRead(
    surface: string,
    revision: RecordedInstantParts,
  ): SqlSchema {
    return recordedReadSqlSchema(
      requireRecordedReadBinding(recordedReadBinding, surface),
      revision,
    );
  }

  async function recordedGetByIds<T extends Readonly<{ id: string }>>(
    read: RecordedGetByIdsParams<T>,
  ): Promise<readonly (T | undefined)[]> {
    const { table, alias, kind, ids, coordinate, toEntity, entity } = read;
    const origin = originCheck(coordinate);
    await origin.before(backend);
    if (ids.length === 0) {
      await origin.after(backend, []);
      return [];
    }

    const uniqueIds = [...new Set(ids)];
    const aliasSql = sql.raw(alias);
    const binding = requireRecordedReadBinding(
      recordedReadBinding,
      "recorded-point-read",
    );
    const temporalFilter = recordedTemporalFilter(coordinate, alias, binding);
    const orderBy = recordedPointReadOrderBy(binding, aliasSql);
    const columns = recordedRowColumns(binding, aliasSql, graphId);
    const chunkResults = await withRelationsPrecondition(
      backend,
      settleAll(
        chunk(uniqueIds, recordedPointReadIdChunk(backend)).map(
          (idChunk) => () =>
            backend.execute<Record<string, unknown>>(
              asCompiledReadRowsSql(sql`
                SELECT ${columns} FROM ${table} ${aliasSql}
                WHERE ${aliasSql}.graph_id = ${graphId}
                  AND ${aliasSql}.kind = ${kind}
                  AND ${aliasSql}.id IN (${sqlValueList(idChunk)})
                  AND ${temporalFilter}
                ${orderBy}
              `),
            ),
        ),
      ),
      "recorded-point-read",
    );

    // Asking once after every chunk was read answers for all of them.
    const unproven = chunkResults.find(
      (rows) => !carriedRecordedOrigin(rows).carried,
    );
    for (const rows of unproven === undefined ? chunkResults : [unproven])
      await origin.after(backend, rows);
    const byId = new Map<string, T>();
    for (const rows of chunkResults) {
      for (const row of rows) {
        const entityRow = toEntity(row);
        if (byId.has(entityRow.id)) {
          throw recordedRelationInvariantError({
            graphId,
            entity,
            kind,
            id: entityRow.id,
            coordinate,
          });
        }
        byId.set(entityRow.id, entityRow);
      }
    }
    return ids.map((id) => byId.get(id));
  }

  async function recordedScan<T extends Readonly<{ id: string }>>(
    scan: RecordedScanParams<T>,
  ): Promise<RecordedScanPage<T>> {
    const { table, alias, kind, coordinate, options, toEntity, entity } = scan;
    const origin = originCheck(coordinate);
    await origin.before(backend);
    const limit = validateRecordedScanLimit(options?.limit);
    const scope = recordedScanCursorScope(graphId, entity, kind, coordinate);
    const after =
      options?.after === undefined ?
        undefined
      : decodeRecordedScanCursor(options.after, scope);
    const aliasSql = sql.raw(alias);
    const binding = requireRecordedReadBinding(
      recordedReadBinding,
      "recorded-scan",
    );
    const temporalFilter = recordedTemporalFilter(coordinate, alias, binding);
    const orderBy = recordedScanOrderBy(binding, aliasSql);
    const columns = recordedRowColumns(binding, aliasSql, graphId);
    const rows = await withRelationsPrecondition(
      backend,
      backend.execute<Record<string, unknown>>(
        asCompiledReadRowsSql(sql`
          SELECT ${columns} FROM ${table} ${aliasSql}
          WHERE ${aliasSql}.graph_id = ${graphId}
            AND ${aliasSql}.kind = ${kind}
            ${after === undefined ? sql.raw("") : sql`AND ${aliasSql}.id > ${after}`}
            AND ${temporalFilter}
          ${orderBy}
          LIMIT ${limit + 1}
        `),
      ),
      "recorded-scan",
    );
    await origin.after(backend, rows);
    const entities = rows.map((row) => toEntity(row));
    for (let index = 1; index < entities.length; index += 1) {
      const previous = requireDefined(entities[index - 1]);
      const current = requireDefined(entities[index]);
      if (previous.id !== current.id) continue;
      throw recordedRelationInvariantError({
        graphId,
        entity,
        kind,
        id: current.id,
        coordinate,
      });
    }

    const hasNextPage = entities.length > limit;
    const data = hasNextPage ? entities.slice(0, limit) : entities;
    return {
      data,
      nextCursor:
        hasNextPage ?
          encodeRecordedScanCursor(requireDefined(data.at(-1)).id, scope)
        : undefined,
      hasNextPage,
    };
  }

  function nodeGetByIds<N extends AnyNodeType>(
    kind: string,
    ids: readonly NodeId<N>[],
    coordinate: ReadCoordinate,
  ): Promise<readonly (Node<N> | undefined)[]> {
    const schema = schemaForRecordedRead(
      "recorded-point-read",
      requireRecordedRevision(coordinate),
    );
    return recordedGetByIds({
      entity: "node",
      table: schema.nodesTable,
      alias: "n",
      kind,
      ids,
      coordinate,
      toEntity: (row) => rowToNode(mapRecordedNodeRow(row)) as Node<N>,
    });
  }

  function edgeGetByIds<E extends AnyEdgeType>(
    kind: string,
    ids: readonly EdgeId<E>[],
    coordinate: ReadCoordinate,
  ): Promise<readonly (Edge<E> | undefined)[]> {
    const schema = schemaForRecordedRead(
      "recorded-point-read",
      requireRecordedRevision(coordinate),
    );
    return recordedGetByIds({
      entity: "edge",
      table: schema.edgesTable,
      alias: "e",
      kind,
      ids,
      coordinate,
      toEntity: (row) => rowToEdge(mapRecordedEdgeRow(row)) as Edge<E>,
    });
  }

  function nodeScan<N extends AnyNodeType>(
    kind: string,
    coordinate: ReadCoordinate,
    options?: RecordedScanOptions,
  ): Promise<RecordedScanPage<Node<N>>> {
    const schema = schemaForRecordedRead(
      "recorded-scan",
      requireRecordedRevision(coordinate),
    );
    return recordedScan({
      entity: "node",
      table: schema.nodesTable,
      alias: "n",
      kind,
      coordinate,
      options,
      toEntity: (row) => rowToNode(mapRecordedNodeRow(row)) as Node<N>,
    });
  }

  function edgeScan<E extends AnyEdgeType>(
    kind: string,
    coordinate: ReadCoordinate,
    options?: RecordedScanOptions,
  ): Promise<RecordedScanPage<Edge<E>>> {
    const schema = schemaForRecordedRead(
      "recorded-scan",
      requireRecordedRevision(coordinate),
    );
    return recordedScan({
      entity: "edge",
      table: schema.edgesTable,
      alias: "e",
      kind,
      coordinate,
      options,
      toEntity: (row) => rowToEdge(mapRecordedEdgeRow(row)) as Edge<E>,
    });
  }

  return {
    adjacency: (root, coordinate, edgeKinds, options) =>
      readRecordedAdjacency({
        graphId,
        backend,
        binding: recordedReadBinding,
        origin: revisionOrigin,
        root,
        coordinate,
        edgeKinds,
        options,
        toEdge: (row) => rowToEdge(mapRecordedEdgeRow(row)),
      }),
    backendForCoordinate(
      coordinate: ReadCoordinate,
      surface: string,
    ): GraphBackend {
      if (coordinate.recorded === undefined) return backend;
      requireRecordedReadBinding(recordedReadBinding, surface);
      return createRecordedReadBackend(
        backend,
        surface,
        originCheck(coordinate),
        async (target) => {
          const parts = requireRecordedRevision(coordinate);
          if (requireRecordedAnchorOwner(parts, graphId) === undefined)
            return false;
          // This callback is entered by backend.transaction(), so the mode
          // records that execution boundary. Snapshot reuse additionally needs
          // the actual target's transaction port and snapshot evidence.
          const read = await params.revisionOriginSession(target, {
            mode: "interactive-transaction",
          });
          assertRecordedAnchorOrigin(parts, read.owner, graphId);
          return read.sharesSnapshot;
        },
      );
    },

    async nodeGetById<N extends AnyNodeType>(
      kind: string,
      id: NodeId<N>,
      coordinate: ReadCoordinate,
    ): Promise<Node<N> | undefined> {
      const results = await nodeGetByIds(kind, [id], coordinate);
      return results[0];
    },

    nodeGetByIds,
    nodeScan,

    async edgeGetById<E extends AnyEdgeType>(
      kind: string,
      id: EdgeId<E>,
      coordinate: ReadCoordinate,
    ): Promise<Edge<E> | undefined> {
      const results = await edgeGetByIds(kind, [id], coordinate);
      return results[0];
    },

    edgeGetByIds,
    edgeScan,
  };
}
