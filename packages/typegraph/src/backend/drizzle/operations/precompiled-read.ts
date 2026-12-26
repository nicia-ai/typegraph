import { type SQL } from "drizzle-orm";

import type {
  CountEdgesByKindParams,
  CountNodesByKindParams,
  FindEdgesByKindParams,
  FindNodesByKindParams,
} from "../../types";
import { type StatementCompiler } from "./bound-statement";
import {
  buildCountEdgesByKind,
  buildCountNodesByKind,
  buildFindEdgesByKind,
  buildFindNodesByKind,
} from "./collections";
import { buildGetEdge, buildGetEdges } from "./edges";
import { buildGetNodes } from "./nodes";
import type { Tables } from "./shared";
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
 * two list reads cannot fill the cache between them, so they never evict the
 * by-kind and endpoint reads. A longer list is rendered for its one call.
 */
const MAX_TEMPLATED_IDS = 64;

type ReadFamily =
  | "getNodes"
  | "getEdge"
  | "getEdges"
  | "findNodes"
  | "findEdges"
  | "countNodes"
  | "countEdges";

/** The fields that select a statement's text instead of being bound into it. */
type TextField = "temporalMode" | "excludeDeleted" | "orderBy";
type TextParams = Pick<FindEdgesByKindParams, TextField>;

type PrecompiledReadBuilders = Readonly<{
  buildGetNodes: (graphId: string, kind: string, ids: readonly string[]) => SQL;
  buildGetEdge: (graphId: string, id: string) => SQL;
  buildGetEdges: (graphId: string, ids: readonly string[]) => SQL;
  buildFindNodesByKind: (params: FindNodesByKindParams) => SQL;
  buildFindEdgesByKind: (params: FindEdgesByKindParams) => SQL;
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
 */
export function createPrecompiledReads(
  tables: Tables,
  compile: StatementCompiler,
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
