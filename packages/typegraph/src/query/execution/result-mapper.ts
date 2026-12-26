/**
 * Result mapping utilities for query execution.
 *
 * Transforms raw database rows into typed SelectContext and result objects.
 */
import {
  normalizeRequiredRowTimestamp,
  normalizeRowTimestamp,
} from "../../backend/row-mappers";
import { type AnyNodeType } from "../../core/types";
import { ConfigurationError } from "../../errors";
import { normalizePath } from "../../utils";
import { omitReservedEntries, setOwnEntry } from "../../utils/object";
import { stripKindQualifiedPathTokens } from "../../utils/path";
import { requireDefined } from "../../utils/presence";
import { type Traversal } from "../ast";
import type {
  AliasMap,
  EdgeAliasMap,
  QualifiedRecursivePath,
  QueryBuilderState,
  RecursiveAliasMap,
  SelectableEdge,
  SelectableNode,
  SelectContext,
} from "../builder/types";
import { recursivePathTokenShape } from "../compiler/recursive-path-token";
import { type SqlDialect } from "../dialect/types";

/**
 * A variable-length traversal's path column, plus whether its tokens carry the
 * `kind || SEP || id` wrapper the compiler emits for cycle detection.
 */
type PathColumn = Readonly<{
  alias: string;
  kindQualified: boolean;
  format: "ids" | "qualified";
  optional: boolean;
}>;

function collectPathColumns(state: QueryBuilderState): readonly PathColumn[] {
  const scope = {
    start: { alias: state.startAlias, kinds: state.startKinds },
    traversals: state.traversals,
  };
  const columns: PathColumn[] = [];
  for (const traversal of state.traversals) {
    const pathAlias = traversal.variableLength?.pathAlias;
    if (pathAlias !== undefined) {
      columns.push({
        alias: pathAlias,
        kindQualified:
          recursivePathTokenShape(scope, traversal) === "kind_qualified",
        format:
          traversal.variableLength?.pathFormat === "qualified" ?
            "qualified"
          : "ids",
        optional: traversal.optional,
      });
    }
  }
  return columns;
}

/**
 * Materializes path columns into the array of bare node IDs the public
 * traversal contract promises.
 *
 * SQLite returns pipe-delimited strings and PostgreSQL native arrays, so the
 * shape is normalized here. A walk that can visit more than one kind carries
 * composite `kind || SEP || id` tokens (the compiler needs them so same-id
 * nodes of different kinds stay distinct for cycle detection); those are
 * stripped here so every walk produces bare-id path output on both dialects.
 *
 * This is the single seam where paths become caller-visible arrays — every
 * execution path (execute, prepared, paginated, selective) funnels through it,
 * so stripping exactly once here is safe.
 */
export function transformPathColumns(
  rows: readonly Record<string, unknown>[],
  state: QueryBuilderState,
  _dialect: SqlDialect,
): readonly Record<string, unknown>[] {
  const pathColumns = collectPathColumns(state);
  if (pathColumns.length === 0) return rows;

  const result: Record<string, unknown>[] = [];
  let changed = false;
  for (const row of rows) {
    let transformed: Record<string, unknown> | undefined;
    for (const { alias, format, kindQualified, optional } of pathColumns) {
      const value = row[alias];
      if (value === undefined) continue;
      if (optional && value === null) {
        transformed ??= { ...row };
        transformed[alias] = undefined;
        continue;
      }
      if (format === "qualified") {
        const path = decodeQualifiedRecursivePath(value, alias);
        transformed ??= { ...row };
        transformed[alias] = path;
        continue;
      }
      const normalized = normalizePath(value);
      const path =
        kindQualified ? stripKindQualifiedPathTokens(normalized) : normalized;
      // normalizePath returns native arrays by reference, so an already-shaped
      // path that needs no stripping leaves the row untouched.
      if (path === value) continue;
      transformed ??= { ...row };
      transformed[alias] = path;
    }
    if (transformed === undefined) {
      result.push(row);
    } else {
      changed = true;
      result.push(transformed);
    }
  }
  // Preserve reference identity when no rows were transformed
  return changed ? result : rows;
}

function decodeQualifiedRecursivePath(
  value: unknown,
  alias: string,
): QualifiedRecursivePath {
  const parsed: unknown =
    typeof value === "string" ? parseQualifiedPathJson(value, alias) : value;
  if (
    !Array.isArray(parsed) ||
    parsed.length < 2 ||
    (parsed.length - 2) % 5 !== 0
  )
    throw new ConfigurationError(
      `Invalid qualified recursive path in column "${alias}"`,
    );
  if (!parsed.every((entry) => typeof entry === "string"))
    throw new ConfigurationError(
      `Invalid qualified recursive path in column "${alias}"`,
    );
  const tokens = parsed as readonly string[];
  const path: QualifiedRecursivePath[number][] = [
    {
      type: "node",
      kind: requireDefined(tokens[0]),
      id: requireDefined(tokens[1]),
    },
  ];
  for (let index = 2; index < tokens.length; index += 5) {
    const direction = tokens[index + 2];
    if (direction !== "out" && direction !== "in")
      throw new ConfigurationError(
        `Invalid qualified recursive path direction in column "${alias}"`,
      );
    path.push(
      {
        type: "edge",
        kind: requireDefined(tokens[index]),
        id: requireDefined(tokens[index + 1]),
        direction,
      },
      {
        type: "node",
        kind: requireDefined(tokens[index + 3]),
        id: requireDefined(tokens[index + 4]),
      },
    );
  }
  return path;
}

function parseQualifiedPathJson(value: string, alias: string): unknown {
  try {
    return JSON.parse(value);
  } catch (error) {
    throw new ConfigurationError(
      `Invalid qualified recursive path JSON in column "${alias}"`,
      { alias },
      {
        cause: error,
      },
    );
  }
}

// Reserved keys that cannot be overwritten by user props
const RESERVED_NODE_KEYS: ReadonlySet<string> = new Set(["id", "kind", "meta"]);
const RESERVED_EDGE_KEYS: ReadonlySet<string> = new Set([
  "id",
  "kind",
  "fromId",
  "toId",
  "meta",
]);

/** Reads one alias's node or edge out of a raw result row. */
type AliasReader<T> = (row: Readonly<Record<string, unknown>>) => T;

type MetaColumns = Readonly<{
  validFrom: string;
  validTo: string;
  createdAt: string;
  updatedAt: string;
  deletedAt: string;
}>;

function metaColumns(alias: string): MetaColumns {
  return {
    validFrom: `${alias}_valid_from`,
    validTo: `${alias}_valid_to`,
    createdAt: `${alias}_created_at`,
    updatedAt: `${alias}_updated_at`,
    deletedAt: `${alias}_deleted_at`,
  };
}

function readProps(value: unknown): Record<string, unknown> {
  return typeof value === "string" ?
      (JSON.parse(value) as Record<string, unknown>)
    : ((value as Record<string, unknown> | undefined) ?? {});
}

/**
 * Compiles the reader of a SelectableNode projected under `alias`.
 *
 * The column names belong to the statement, not to a row, so they are built
 * once here and the returned reader only looks them up.
 *
 * Props are spread at top level, metadata goes under `meta`.
 * Reserved keys (id, kind, meta) in props are filtered out to prevent collisions.
 * Null values from database are normalized to undefined.
 */
function createNodeReader(
  alias: string,
): AliasReader<SelectableNode<AnyNodeType>> {
  const idColumn = `${alias}_id`;
  const kindColumn = `${alias}_kind`;
  const propsColumn = `${alias}_props`;
  const versionColumn = `${alias}_version`;
  const meta = metaColumns(alias);

  return (row) => {
    const rawProps = readProps(row[propsColumn]);
    const node: Record<string, unknown> = {
      id: row[idColumn],
      kind: row[kindColumn],
      meta: {
        version: row[versionColumn],
        validFrom: normalizeRowTimestamp(row[meta.validFrom], meta.validFrom),
        validTo: normalizeRowTimestamp(row[meta.validTo], meta.validTo),
        createdAt: normalizeRequiredRowTimestamp(
          row[meta.createdAt],
          meta.createdAt,
        ),
        updatedAt: normalizeRequiredRowTimestamp(
          row[meta.updatedAt],
          meta.updatedAt,
        ),
        deletedAt: normalizeRowTimestamp(row[meta.deletedAt], meta.deletedAt),
      },
      ...omitReservedEntries(rawProps, RESERVED_NODE_KEYS),
    };
    return node as SelectableNode<AnyNodeType>;
  };
}

/** Builds the SelectableNode one row carries for `alias`. */
export function buildSelectableNode(
  row: Record<string, unknown>,
  alias: string,
): SelectableNode<AnyNodeType> {
  return createNodeReader(alias)(row);
}

/**
 * Compiles the reader of a SelectableEdge projected under `alias`.
 *
 * Props are spread at top level, metadata goes under `meta`.
 * Reserved keys (id, kind, fromId, toId, meta) in props are filtered out to prevent collisions.
 * Null values from database are normalized to undefined.
 */
function createEdgeReader(alias: string): AliasReader<SelectableEdge> {
  const idColumn = `${alias}_id`;
  const kindColumn = `${alias}_kind`;
  const fromIdColumn = `${alias}_from_id`;
  const toIdColumn = `${alias}_to_id`;
  const propsColumn = `${alias}_props`;
  const meta = metaColumns(alias);

  return (row) => {
    const rawProps = readProps(row[propsColumn]);
    const edge: Record<string, unknown> = {
      id: row[idColumn],
      kind: row[kindColumn],
      fromId: row[fromIdColumn],
      toId: row[toIdColumn],
      meta: {
        validFrom: normalizeRowTimestamp(row[meta.validFrom], meta.validFrom),
        validTo: normalizeRowTimestamp(row[meta.validTo], meta.validTo),
        createdAt: normalizeRequiredRowTimestamp(
          row[meta.createdAt],
          meta.createdAt,
        ),
        updatedAt: normalizeRequiredRowTimestamp(
          row[meta.updatedAt],
          meta.updatedAt,
        ),
        deletedAt: normalizeRowTimestamp(row[meta.deletedAt], meta.deletedAt),
      },
      ...omitReservedEntries(rawProps, RESERVED_EDGE_KEYS),
    };
    return edge as SelectableEdge;
  };
}

/**
 * `read`, answering `undefined` for a row whose LEFT JOIN found nothing under
 * `alias`.
 */
function whenPresent<T>(
  alias: string,
  read: AliasReader<T>,
): AliasReader<T | undefined> {
  const idColumn = `${alias}_id`;
  return (row) => {
    const id = row[idColumn];
    return id === null || id === undefined ? undefined : read(row);
  };
}

/** Reads a recursive depth/path column; an unmatched optional one is absent. */
function createRecursiveValueReader(
  column: string,
  optional: boolean,
): AliasReader<unknown> {
  return (row) => {
    const value = row[column];
    return optional && value === null ? undefined : value;
  };
}

type ContextEntry = Readonly<{ name: string; read: AliasReader<unknown> }>;

/**
 * Compiles the reader of one statement's select context: the start node, then
 * each traversal's node, edge and recursive depth/path. Fixed by the
 * statement's aliases, so one reader serves all of its rows.
 */
function createContextReader(
  startAlias: string,
  traversals: readonly Traversal[],
): AliasReader<Record<string, unknown>> {
  const entries: ContextEntry[] = [
    { name: startAlias, read: createNodeReader(startAlias) },
  ];
  for (const traversal of traversals) {
    const { nodeAlias, edgeAlias, optional, variableLength } = traversal;
    const readNode = createNodeReader(nodeAlias);
    entries.push(
      {
        name: nodeAlias,
        read: optional ? whenPresent(nodeAlias, readNode) : readNode,
      },
      {
        name: edgeAlias,
        read: whenPresent(edgeAlias, createEdgeReader(edgeAlias)),
      },
    );
    for (const name of [
      variableLength?.depthAlias,
      variableLength?.pathAlias,
    ]) {
      if (name === undefined) continue;
      entries.push({ name, read: createRecursiveValueReader(name, optional) });
    }
  }

  // Data-keyed: alias names are chosen by the caller's query, and the
  // kind-name pattern admits `__proto__`. The caller's `select` callback
  // receives the context and may return it verbatim, so it is an ordinary
  // object.
  return (row) => {
    const context: Record<string, unknown> = {};
    for (const entry of entries) {
      setOwnEntry(context, entry.name, entry.read(row));
    }
    return context;
  };
}

/**
 * Builds a SelectContext from a raw database row.
 * Includes node aliases, edge aliases, and recursive metadata (depth/path).
 */
export function buildSelectContext<
  Aliases extends AliasMap,
  EdgeAliases extends EdgeAliasMap,
  // eslint-disable-next-line @typescript-eslint/no-empty-object-type -- Empty when no recursive aliases
  RecursiveAliases extends RecursiveAliasMap = {},
>(
  row: Record<string, unknown>,
  startAlias: string,
  traversals: readonly Traversal[],
): SelectContext<Aliases, EdgeAliases, RecursiveAliases> {
  return createContextReader(startAlias, traversals)(row) as SelectContext<
    Aliases,
    EdgeAliases,
    RecursiveAliases
  >;
}

/**
 * Maps raw database rows to typed results using a select function.
 */
export function mapResults<
  Aliases extends AliasMap,
  EdgeAliases extends EdgeAliasMap,
  R,
  // eslint-disable-next-line @typescript-eslint/no-empty-object-type -- Empty when no recursive aliases
  RA extends RecursiveAliasMap = {},
>(
  rows: readonly Record<string, unknown>[],
  startAlias: string,
  traversals: readonly Traversal[],
  selectFunction: (context: SelectContext<Aliases, EdgeAliases, RA>) => R,
): readonly R[] {
  if (rows.length === 0) return [];
  const readContext = createContextReader(startAlias, traversals);
  return rows.map((row) =>
    selectFunction(readContext(row) as SelectContext<Aliases, EdgeAliases, RA>),
  );
}
