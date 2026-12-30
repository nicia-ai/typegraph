import { type Placeholder, type SQL } from "drizzle-orm";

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
import {
  bindIds,
  type BoundIds,
  type NodeRowLockClauses,
  type RowLockClause,
  type Tables,
} from "./shared";
import {
  type Bindable,
  type BoundValue,
  createStatementTemplates,
} from "./statement-templates";

/** Bounds each strategy's templates. */
const MAX_READ_TEMPLATES = 256;

/**
 * The longest list of separately bound ids whose statement is kept. Such a
 * read has one shape per list length and its template grows with that length,
 * so lists up to the backend's bind limit would retain hundreds of megabytes.
 * Below this bound the list reads cannot fill the cache between them, so they
 * never evict the by-kind and endpoint reads. A longer list is rendered for its
 * one call.
 */
const MAX_TEMPLATED_IDS = 64;

type IdReadFamily =
  "getNodes" | "getEdges" | "lockEdges" | `lockNodes:${string}`;

type ReadFamily =
  | "getEdge"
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

  /** An id-set read, whose text depends on how many ids are bound apart. */
  function bindIdRead<Scope extends Readonly<Record<string, string>>>(
    family: IdReadFamily,
    scope: Scope,
    ids: readonly string[],
    build: (scope: Bindable<Scope>, ids: BoundIds) => SQL,
  ): SQL {
    const bound = bindIds(ids, dialect);
    if ("textArray" in bound)
      return bindFields(
        family,
        { ...scope, textArray: bound.textArray },
        ({ textArray, ...boundScope }) =>
          build(boundScope as unknown as Bindable<Scope>, { textArray }),
      );
    if (ids.length > MAX_TEMPLATED_IDS) return build(scope, bound);
    const names = Object.keys(scope);
    return bindValues(
      `${family}:${ids.length}`,
      [...Object.values(scope), ...ids],
      (values: readonly (string | Placeholder)[]) =>
        build(
          Object.fromEntries(
            names.map((name, index) => [name, values[index]]),
          ) as Bindable<Scope>,
          { separate: values.slice(names.length) },
        ),
    );
  }

  return {
    buildGetNodes(graphId, kind, ids) {
      return bindIdRead("getNodes", { graphId, kind }, ids, (bound, boundIds) =>
        buildGetNodes(tables, bound.graphId, bound.kind, boundIds),
      );
    },
    buildLockNodes(graphId, kind, ids, rowLock) {
      const purpose = Object.entries(rowLocks).find(
        ([, ownLock]) => ownLock === rowLock,
      )?.[0];
      if (purpose === undefined)
        return buildLockNodes(
          tables,
          dialect,
          graphId,
          kind,
          bindIds(ids, dialect),
          rowLock,
        );
      return bindIdRead(
        `lockNodes:${purpose}`,
        { graphId, kind },
        ids,
        (bound, boundIds) =>
          buildLockNodes(
            tables,
            dialect,
            bound.graphId,
            bound.kind,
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
      return bindIdRead("getEdges", { graphId }, ids, (bound, boundIds) =>
        buildGetEdges(tables, bound.graphId, boundIds),
      );
    },
    buildLockEdges(graphId, ids) {
      return bindIdRead("lockEdges", { graphId }, ids, (bound, boundIds) =>
        buildLockEdges(
          tables,
          dialect,
          bound.graphId,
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
