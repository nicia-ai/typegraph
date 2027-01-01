/**
 * THE translation of PostgreSQL's "value too long for this index" failures
 * into an {@link IndexRowTooLargeError} that names the declaration behind the
 * index. Every store write, import and index build reports them through here.
 */
import { resolveGraphRelationNames } from "../backend/graph-relations";
import type { GraphBackend } from "../backend/types";
import type { KindEntity } from "../core/types";
import { IndexRowTooLargeError, type IndexRowTooLargeIndex } from "../errors";
import { type JsonPointer, parseJsonPointer } from "../query/json-pointer";
import { schemaIntrospectorFor } from "../query/schema-introspector";
import type { KindRegistry } from "../registry/kind-registry";
import { requireDefined } from "../utils/presence";
import { classifyIndexRowTooLarge } from "../utils/sql-errors";
import { indexCoversKind, longKeyProperties } from "./compiler";
import { findRelationalIndexPhysicalName } from "./physical-name";
import type { IndexDeclaration, RelationalIndexDeclaration } from "./types";

const DOCS_URL =
  "https://typegraph.dev/performance/indexes#long-text-in-b-tree-indexes-on-postgresql";

type DeclaredIndex = Readonly<{
  declaration: RelationalIndexDeclaration;
  physicalName: string;
  fields: readonly JsonPointer[];
}>;

/** The kinds a failed write wrote, by entity. */
type WrittenKinds = Readonly<Partial<Record<KindEntity, readonly string[]>>>;

type WriteContext = Readonly<{
  backend: GraphBackend;
  declarations: readonly IndexDeclaration[] | undefined;
  registry: KindRegistry;
  written: WrittenKinds;
}>;

/** {@link explainIndexRowTooLarge} bound to one store's backend and graph. */
export type ExplainWriteFailure = (
  error: unknown,
  written: WrittenKinds,
) => unknown;

/**
 * The {@link IndexRowTooLargeError} for a store write that failed with
 * `error`, or `error` itself when it is anything else, including a refusal by
 * one of TypeGraph's own indexes (a long id, for example).
 *
 * `written` lists the kinds the call names. A call can write other entities on
 * the side (the edge of a `partOf`), so an entity it does not list is unknown,
 * not unwritten.
 */
export function explainIndexRowTooLarge(
  error: unknown,
  context: WriteContext,
): unknown {
  if (error instanceof IndexRowTooLargeError) return error;
  const report = classifyIndexRowTooLarge(error);
  if (report === undefined) return error;
  const { backend, written } = context;
  const declared = declaredBtreeIndexes(backend, context.declarations ?? []);

  if (report.index === undefined) {
    const candidates = candidateIndexes(declared, context);
    if (candidates.length === 0) return error;
    return writeError(error, undefined, candidates, context);
  }
  const named = declared.filter(
    ({ physicalName }) => physicalName === report.index,
  );
  if (named.length > 0) {
    return writeError(error, report.index, named, context);
  }
  return isUndeclaredIndex(backend, report.index, report.table) ?
      undeclaredIndexError(error, report.index, report.table, written)
    : error;
}

/**
 * The {@link IndexRowTooLargeError} for a build of `declaration`'s index that
 * an existing row refused, or `error` itself when it is anything else.
 */
export function explainIndexBuildRowTooLarge(
  error: unknown,
  backend: GraphBackend,
  declaration: RelationalIndexDeclaration,
  physicalName: string,
): unknown {
  if (classifyIndexRowTooLarge(error) === undefined) return error;
  const index: DeclaredIndex = {
    declaration,
    physicalName,
    fields: longKeyProperties(declaration),
  };
  const limited = isLimitedToOwnKind(backend, index);
  return new IndexRowTooLargeError(
    `PostgreSQL could not build ${describeIndex(index)}: an existing row holds a value that is too long for a B-tree index.` +
      (limited ? "" : (
        ` The index covers rows of every kind, so the row can belong to a kind other than "${declaration.kind}".`
      )),
    {
      operation: "build",
      reportedIndex: physicalName,
      indexes: [indexDetails(index)],
      writtenKinds: [],
    },
    {
      cause: error,
      suggestion: joinSentences([
        ...(limited ?
          []
        : [
            `For a long value of another kind, ${limitAdvice(declaration)}, then call store.materializeIndexes() again.`,
          ]),
        ownKindAdvice(declaration.kind, limited),
      ]),
    },
  );
}

function declaredBtreeIndexes(
  backend: GraphBackend,
  declarations: readonly IndexDeclaration[],
): readonly DeclaredIndex[] {
  return declarations.flatMap((declaration) => {
    if (declaration.entity === "vector" || declaration.method !== undefined)
      return [];
    const physicalName = findRelationalIndexPhysicalName(backend, declaration);
    return physicalName === undefined ?
        []
      : [{ declaration, physicalName, fields: longKeyProperties(declaration) }];
  });
}

/**
 * The declared indexes that can have refused a write PostgreSQL blamed on no
 * index, the likeliest group only: those that cover a kind the call names,
 * else those that leave it out (the index in the database can predate its
 * `where`), else those on an entity the call can only have written on the side.
 */
function candidateIndexes(
  declared: readonly DeclaredIndex[],
  { backend, registry, written }: WriteContext,
): readonly DeclaredIndex[] {
  const introspector = schemaIntrospectorFor(registry);
  const mayStore = (
    entity: KindEntity,
    kind: string,
    pointer: JsonPointer,
  ): boolean => {
    const property = requireDefined(parseJsonPointer(pointer)[0]);
    return entity === "node" ?
        introspector.hasDeclaredField([kind], property) ||
          !introspector.hasClosedPropertySet([kind])
      : introspector.hasDeclaredEdgeField([kind], property) ||
          !introspector.hasClosedEdgePropertySet([kind]);
  };
  const long = declared.filter(({ fields }) => fields.length > 0);
  const storable = long.filter(({ declaration, fields }) =>
    (written[declaration.entity] ?? []).some((kind) =>
      fields.some((field) => mayStore(declaration.entity, kind, field)),
    ),
  );
  const covering = storable.filter(({ declaration }) =>
    (written[declaration.entity] ?? []).some((kind) =>
      indexCoversKind(declaration, backend.dialect, kind),
    ),
  );
  if (covering.length > 0) return covering;
  if (storable.length > 0) return storable;
  return long.filter(
    ({ declaration }) => written[declaration.entity] === undefined,
  );
}

function writeError(
  cause: unknown,
  reportedIndex: string | undefined,
  indexes: readonly DeclaredIndex[],
  {
    backend,
    written,
  }: Readonly<{ backend: GraphBackend; written: WrittenKinds }>,
): IndexRowTooLargeError {
  const writtenKinds = allWrittenKinds(written);
  const list = indexes.map((index) => describeIndex(index)).join("; ");
  const message =
    reportedIndex === undefined ?
      `PostgreSQL refused the write because a value is too long for a B-tree index. It did not name the index. Declared indexes that may have refused it: ${list}. It can also be an index that is not listed, such as the one behind a unique constraint.`
    : `PostgreSQL refused the write because a value is too long for ${list}.`;
  const foreign = indexes.filter(({ declaration }) =>
    mayBeForeign(declaration, written),
  );
  const own = indexes.filter(({ declaration }) => {
    const kinds = written[declaration.entity];
    return kinds === undefined || kinds.includes(declaration.kind);
  });
  const sharedNote =
    foreign.length === 0 ? ""
    : own.length === 0 ?
      ` The value belongs to another kind${quotedKinds(writtenKinds)}: an index covers the rows of every kind unless it is limited.`
    : " An index covers the rows of every kind unless it is limited, so the value can belong to a kind that does not declare the index.";

  return new IndexRowTooLargeError(
    message + sharedNote,
    {
      operation: "write",
      ...(reportedIndex === undefined ? {} : { reportedIndex }),
      indexes: indexes.map((index) => indexDetails(index)),
      writtenKinds,
    },
    {
      cause,
      suggestion: joinSentences([
        ...(foreign.length > 1 ?
          [
            `For a long value of another kind, limit the index to the kind that declares it with where: (w) => w.kind.eq("<kind>"), or remove it. A changed declaration does not change an index that exists: run DROP INDEX CONCURRENTLY outside a transaction, then call store.materializeIndexes().`,
          ]
        : foreign.map((index) => foreignKindAdvice(backend, index, written))),
        ...[...new Set(own.map(({ declaration }) => declaration.kind))].map(
          (kind) => ownKindAdvice(kind, foreign.length === 0),
        ),
      ]),
    },
  );
}

/**
 * A refusal by an index on the shared node or edge table that this graph does
 * not declare. TypeGraph's own indexes, primary keys included, are all named
 * after their table and are left out: no declaration is behind them.
 */
function isUndeclaredIndex(
  backend: GraphBackend,
  index: string,
  table: string | undefined,
): table is string {
  const { nodes, edges } = resolveGraphRelationNames(backend.tableNames);
  return (table === nodes || table === edges) && !index.startsWith(`${table}_`);
}

function undeclaredIndexError(
  cause: unknown,
  index: string,
  table: string | undefined,
  written: WrittenKinds,
): IndexRowTooLargeError {
  return new IndexRowTooLargeError(
    `PostgreSQL refused the write because a value is too long for index "${index}" on table "${table}". This graph does not declare that index. Another graph in the same tables may declare it, or an earlier version of this one.`,
    {
      operation: "write",
      reportedIndex: index,
      indexes: [],
      writtenKinds: allWrittenKinds(written),
    },
    {
      cause,
      suggestion: joinSentences([
        `If nothing uses the index, run ${dropStatement(index)} outside a transaction. Otherwise limit it to the kind it serves, where it is declared.`,
      ]),
    },
  );
}

function mayBeForeign(
  declaration: RelationalIndexDeclaration,
  written: WrittenKinds,
): boolean {
  const kinds = written[declaration.entity];
  return kinds === undefined || kinds.some((kind) => kind !== declaration.kind);
}

function isLimitedToOwnKind(
  backend: GraphBackend,
  { declaration }: DeclaredIndex,
): boolean {
  // A name no kind has: only a limit that names its kinds leaves it out.
  return !indexCoversKind(declaration, backend.dialect, "");
}

function foreignKindAdvice(
  backend: GraphBackend,
  index: DeclaredIndex,
  written: WrittenKinds,
): string {
  const { declaration, physicalName } = index;
  const rebuild = `run ${dropStatement(physicalName)} outside a transaction, then call store.materializeIndexes()`;
  const foreignKinds = (written[declaration.entity] ?? []).filter(
    (kind) => kind !== declaration.kind,
  );
  const excluded =
    foreignKinds.length === 0 ?
      isLimitedToOwnKind(backend, index)
    : foreignKinds.every(
        (kind) => !indexCoversKind(declaration, backend.dialect, kind),
      );
  return excluded ?
      `The declaration of "${physicalName}" already leaves other kinds out, so the index in the database is older than it. To rebuild it, ${rebuild}.`
    : `For a long value of another kind, ${limitAdvice(declaration)}. A changed declaration does not change an index that exists: ${rebuild}.`;
}

function limitAdvice(declaration: RelationalIndexDeclaration): string {
  const condition = `w.kind.eq(${JSON.stringify(declaration.kind)})`;
  return declaration.where === undefined ?
      `limit the index with where: (w) => ${condition}, or remove it`
    : `add ${condition} to the where of the index, or remove the index`;
}

function ownKindAdvice(kind: string, certain: boolean): string {
  const subject =
    certain ?
      `A B-tree index cannot hold a value of "${kind}" this long.`
    : `If the value belongs to "${kind}" itself, a B-tree index cannot hold it.`;
  return `${subject} Replace the index with full-text search (searchable()) or, for substring matching, method: "trigram". For equality, index a short property such as a hash of the text.`;
}

function joinSentences(sentences: readonly string[]): string {
  return [...sentences, `See ${DOCS_URL}`].join(" ");
}

function dropStatement(physicalName: string): string {
  return `DROP INDEX CONCURRENTLY "${physicalName.replaceAll('"', '""')}"`;
}

function describeIndex({
  declaration,
  physicalName,
  fields,
}: DeclaredIndex): string {
  const properties = fields
    .map((field) => `"${parseJsonPointer(field).join(".")}"`)
    .join(", ");
  const label = fields.length === 1 ? "property" : "properties";
  return (
    `index "${physicalName}", declared on ${declaration.entity} kind "${declaration.kind}"` +
    (fields.length === 0 ? "" : ` (${label} ${properties})`)
  );
}

function indexDetails({
  declaration,
  physicalName,
  fields,
}: DeclaredIndex): IndexRowTooLargeIndex {
  return {
    physicalName,
    indexName: declaration.name,
    entity: declaration.entity,
    kind: declaration.kind,
    fields,
  };
}

function allWrittenKinds(written: WrittenKinds): readonly string[] {
  return [...new Set([...(written.node ?? []), ...(written.edge ?? [])])];
}

function quotedKinds(kinds: readonly string[]): string {
  return kinds.length === 0 ?
      ""
    : ` (${kinds.map((kind) => `"${kind}"`).join(", ")})`;
}
