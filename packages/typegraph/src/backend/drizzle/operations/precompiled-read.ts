import { type SQL } from "drizzle-orm";

import type {
  CountEdgesByKindParams,
  CountNodesByKindParams,
  FindEdgesByKindParams,
  FindEdgesConnectedToParams,
  FindNodesByKindParams,
  SqlDialect,
} from "../../types";
import { type StatementCompiler } from "./bound-statement";
import {
  buildCountEdgesByKind,
  buildCountNodesByKind,
  buildFindEdgesByKind,
  buildFindNodesByKind,
} from "./collections";
import {
  buildFindEdgesConnectedTo,
  buildGetEdge,
  buildGetEdges,
  buildLockEdges,
} from "./edges";
import { buildGetNodes, buildLockNodes } from "./nodes";
import type { NodeRowLockClauses, RowLockClause, Tables } from "./shared";
import {
  type BoundValue,
  createStatementTemplates,
} from "./statement-templates";

/** Bounds each strategy's templates. */
const MAX_READ_TEMPLATES = 256;

/**
 * The longest id list whose statement is kept. An id-list read has one shape
 * per list length and its template grows with that length, so lists up to the
 * backend's bind limit would retain hundreds of megabytes. Below this bound the
 * list reads cannot fill the cache between them, so they never evict the
 * by-kind and endpoint reads. A longer list is rendered for its one call.
 */
const MAX_TEMPLATED_IDS = 64;

type ReadFamily =
  | "getNodes"
  | "lockNodes"
  | "getEdge"
  | "getEdges"
  | "lockEdges"
  | "findNodes"
  | "findEdges"
  | "connectedEdges"
  | "countNodes"
  | "countEdges";

/** The fields that select a statement's text instead of being bound into it. */
type TextField = "temporalMode" | "excludeDeleted" | "orderBy";
type TextParams = Pick<FindEdgesByKindParams, TextField>;

type PrecompiledReadBuilders = Readonly<{
  buildGetNodes: (graphId: string, kind: string, ids: readonly string[]) => SQL;
  buildLockNodes: (
    graphId: string,
    kind: string,
    ids: readonly string[],
    rowLock: RowLockClause,
  ) => SQL;
  buildGetEdge: (graphId: string, id: string) => SQL;
  buildGetEdges: (graphId: string, ids: readonly string[]) => SQL;
  buildLockEdges: (graphId: string, ids: readonly string[]) => SQL;
  buildFindNodesByKind: (params: FindNodesByKindParams) => SQL;
  buildFindEdgesByKind: (params: FindEdgesByKindParams) => SQL;
  buildFindEdgesConnectedTo: (params: FindEdgesConnectedToParams) => SQL;
  buildCountNodesByKind: (params: CountNodesByKindParams) => SQL;
  buildCountEdgesByKind: (params: CountEdgesByKindParams) => SQL;
}>;

// `satisfies` makes a field added to a read's params a type error here until
// it is either bound or added to TextField, so none can be silently ignored.
type BoundFieldsOf<Params> = Readonly<
  Record<Exclude<keyof Params, TextField>, true>
>;

const FIND_NODES_BOUND_FIELDS = Object.keys({
  graphId: true,
  kind: true,
  asOf: true,
  after: true,
  limit: true,
  offset: true,
} satisfies BoundFieldsOf<FindNodesByKindParams>);

const FIND_EDGES_BOUND_FIELDS = Object.keys({
  graphId: true,
  kind: true,
  asOf: true,
  fromKind: true,
  fromId: true,
  toKind: true,
  toId: true,
  after: true,
  limit: true,
  offset: true,
} satisfies BoundFieldsOf<FindEdgesByKindParams>);

const COUNT_NODES_BOUND_FIELDS = Object.keys({
  graphId: true,
  kind: true,
  asOf: true,
  limit: true,
} satisfies BoundFieldsOf<CountNodesByKindParams>);

const COUNT_EDGES_BOUND_FIELDS = Object.keys({
  graphId: true,
  kind: true,
  asOf: true,
  fromKind: true,
  fromId: true,
  toKind: true,
  toId: true,
  limit: true,
} satisfies BoundFieldsOf<CountEdgesByKindParams>);

/**
 * The bundled point, id-set and by-kind reads, each rendered once per
 * statement shape instead of once per call (see
 * {@link createStatementTemplates}).
 *
 * `rowLocks` are the strategy's own lock clauses, whose text without aliases
 * is fixed, so the lock's purpose is its whole part of the shape. A caller
 * that passes another lock gets the statement built for that call.
 */
export function createPrecompiledReads(
  tables: Tables,
  dialect: SqlDialect,
  compile: StatementCompiler,
  rowLocks: NodeRowLockClauses,
): PrecompiledReadBuilders {
  const { bindValues, bindFields } = createStatementTemplates(
    compile,
    MAX_READ_TEMPLATES,
  );

  function bindParams<Params extends TextParams>(
    family: ReadFamily,
    boundFields: readonly string[],
    params: Params,
    build: (params: Params) => SQL,
  ): SQL {
    const source = params as unknown as Readonly<
      Record<string, BoundValue | undefined>
    >;
    const { temporalMode, excludeDeleted, orderBy } = params;
    return bindFields(
      `${family}:${temporalMode}:${excludeDeleted}:${orderBy}:`,
      Object.fromEntries(boundFields.map((field) => [field, source[field]])),
      (bound) =>
        // The caller's params with each present bound field replaced.
        build({
          temporalMode,
          excludeDeleted,
          orderBy,
          ...bound,
        } as unknown as Params),
    );
  }

  return {
    buildGetNodes(graphId, kind, ids) {
      if (ids.length > MAX_TEMPLATED_IDS)
        return buildGetNodes(tables, graphId, kind, ids);
      return bindValues(
        `${"getNodes" satisfies ReadFamily}:${ids.length}`,
        [graphId, kind, ...ids],
        ([boundGraphId, boundKind, ...boundIds]) =>
          buildGetNodes(tables, boundGraphId, boundKind, boundIds),
      );
    },
    buildLockNodes(graphId, kind, ids, rowLock) {
      const purpose = Object.entries(rowLocks).find(
        ([, ownLock]) => ownLock === rowLock,
      )?.[0];
      if (purpose === undefined || ids.length > MAX_TEMPLATED_IDS)
        return buildLockNodes(tables, dialect, graphId, kind, ids, rowLock);
      return bindValues(
        `${"lockNodes" satisfies ReadFamily}:${purpose}:${ids.length}`,
        [graphId, kind, ...ids],
        ([boundGraphId, boundKind, ...boundIds]) =>
          buildLockNodes(
            tables,
            dialect,
            boundGraphId,
            boundKind,
            boundIds,
            rowLock,
          ),
      );
    },
    buildGetEdge(graphId, id) {
      return bindValues(
        "getEdge" satisfies ReadFamily,
        [graphId, id],
        ([boundGraphId, boundId]) =>
          buildGetEdge(tables, boundGraphId, boundId),
      );
    },
    buildGetEdges(graphId, ids) {
      if (ids.length > MAX_TEMPLATED_IDS)
        return buildGetEdges(tables, graphId, ids);
      return bindValues(
        `${"getEdges" satisfies ReadFamily}:${ids.length}`,
        [graphId, ...ids],
        ([boundGraphId, ...boundIds]) =>
          buildGetEdges(tables, boundGraphId, boundIds),
      );
    },
    buildLockEdges(graphId, ids) {
      if (ids.length > MAX_TEMPLATED_IDS)
        return buildLockEdges(tables, dialect, graphId, ids, rowLocks.update);
      return bindValues(
        `${"lockEdges" satisfies ReadFamily}:${ids.length}`,
        [graphId, ...ids],
        ([boundGraphId, ...boundIds]) =>
          buildLockEdges(
            tables,
            dialect,
            boundGraphId,
            boundIds,
            rowLocks.update,
          ),
      );
    },
    buildFindNodesByKind(params) {
      return bindParams("findNodes", FIND_NODES_BOUND_FIELDS, params, (bound) =>
        buildFindNodesByKind(tables, bound),
      );
    },
    buildFindEdgesByKind(params) {
      return bindParams("findEdges", FIND_EDGES_BOUND_FIELDS, params, (bound) =>
        buildFindEdgesByKind(tables, bound),
      );
    },
    buildFindEdgesConnectedTo({ graphId, nodeKind, nodeId }) {
      return bindFields(
        "connectedEdges" satisfies ReadFamily,
        { graphId, nodeKind, nodeId },
        (bound) => buildFindEdgesConnectedTo(tables, bound),
      );
    },
    buildCountNodesByKind(params) {
      return bindParams(
        "countNodes",
        COUNT_NODES_BOUND_FIELDS,
        params,
        (bound) => buildCountNodesByKind(tables, bound),
      );
    },
    buildCountEdgesByKind(params) {
      return bindParams(
        "countEdges",
        COUNT_EDGES_BOUND_FIELDS,
        params,
        (bound) => buildCountEdgesByKind(tables, bound),
      );
    },
  };
}
