import { is, Placeholder, type SQL, sql } from "drizzle-orm";

import { CompilerInvariantError } from "../../../errors";
import { getOrCreateLru } from "../../../utils/lru";
import type {
  CountEdgesByKindParams,
  CountNodesByKindParams,
  FindEdgesByKindParams,
  FindNodesByKindParams,
} from "../../types";
import {
  BoundStatementSql,
  type StatementCompiler,
  type StatementText,
} from "./bound-statement";
import {
  buildCountEdgesByKind,
  buildCountNodesByKind,
  buildFindEdgesByKind,
  buildFindNodesByKind,
} from "./collections";
import { buildGetEdge, buildGetEdges } from "./edges";
import { buildGetNodes } from "./nodes";
import type { Tables } from "./shared";

/**
 * Bounds each strategy's templates. An id-list read has one shape per list
 * length, so its shapes are as many as the backend's chunk size.
 */
const MAX_READ_TEMPLATES = 256;

type ReadFamily =
  | "getNodes"
  | "getEdge"
  | "getEdges"
  | "findNodes"
  | "findEdges"
  | "countNodes"
  | "countEdges";

/** A value every driver binds as itself, so its slot cannot change the SQL text. */
type BoundValue = string | number;
/** What a builder receives: the values, or the placeholders standing in for them. */
type Bindable<Values extends readonly BoundValue[]> = Readonly<{
  [Index in keyof Values]: Values[Index] | Placeholder;
}>;

/** `slots[i]` is the index of the value the statement's parameter `i` binds. */
type ReadTemplate = StatementText & Readonly<{ slots: readonly number[] }>;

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

function isBoundValue(value: unknown): value is BoundValue {
  return typeof value === "string" || typeof value === "number";
}

function placeholderSlot(parameter: unknown): number {
  if (!is(parameter, Placeholder)) {
    throw new CompilerInvariantError(
      "A precompiled read binds a value that is not one of its inputs.",
    );
  }
  return Number(parameter.name);
}

/**
 * The bundled point, id-set and by-kind reads, each rendered once per
 * statement shape instead of once per call. The portable builders stay the
 * only place their SQL is written: a template is what they return for
 * placeholders. Each operation strategy owns one cache for its tables and
 * dialect. A value outside {@link BoundValue}, which only an untyped caller
 * can pass, could change the text, so that call uses the portable builder.
 */
export function createPrecompiledReads(
  tables: Tables,
  compile: StatementCompiler,
): PrecompiledReadBuilders {
  const templates = new Map<string, ReadTemplate>();

  function bindValues<const Values extends readonly BoundValue[]>(
    shape: string,
    values: Values,
    build: (values: Bindable<Values>) => SQL,
  ): SQL {
    if (!values.every((value) => isBoundValue(value))) return build(values);
    const template = getOrCreateLru(
      templates,
      shape,
      MAX_READ_TEMPLATES,
      () => {
        const placeholders = values.map((_, index) =>
          sql.placeholder(String(index)),
        );
        const { params, ...text } = compile(
          build(placeholders as unknown as Bindable<Values>),
        );
        return {
          ...text,
          slots: params.map((parameter) => placeholderSlot(parameter)),
        };
      },
    );
    return new BoundStatementSql(
      template,
      () => template.slots.map((slot) => values[slot]),
      () => build(values),
    );
  }

  function bindParams<Params extends TextParams>(
    family: ReadFamily,
    boundFields: readonly string[],
    params: Params,
    build: (params: Params) => SQL,
  ): SQL {
    const source = params as Readonly<Record<string, unknown>>;
    const fields: string[] = [];
    const values: BoundValue[] = [];
    for (const field of boundFields) {
      const value = source[field];
      if (value === undefined) continue;
      fields.push(field);
      values.push(value as BoundValue);
    }
    const { temporalMode, excludeDeleted, orderBy } = params;
    return bindValues(
      `${family}:${temporalMode}:${excludeDeleted}:${orderBy}:${fields.join(",")}`,
      values,
      (bound) =>
        // The caller's params with each present bound field replaced.
        build({
          temporalMode,
          excludeDeleted,
          orderBy,
          ...Object.fromEntries(
            fields.map((field, index) => [field, bound[index]]),
          ),
        } as unknown as Params),
    );
  }

  return {
    buildGetNodes(graphId, kind, ids) {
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
