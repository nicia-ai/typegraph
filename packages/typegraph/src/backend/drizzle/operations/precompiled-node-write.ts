import {
  fillPlaceholders,
  is,
  type Placeholder,
  SQL,
  sql,
  type SQLWrapper,
  StringChunk,
} from "drizzle-orm";

import type {
  InsertNodeParams,
  SchemaWriteFenceParams,
  UpdateNodeParams,
} from "../../types";
import { CACHED_DISPATCH_SQL_TEXT, leadingSqlText } from "../execution/types";
import {
  buildGetNode,
  buildInsertNodeFromValues,
  buildInsertNodeWithSchemaFenceFromValues,
  buildUpdateNode,
  type NodeInsertValues,
  nodeInsertValues,
  nodeUpdateShape,
} from "./nodes";
import type { Tables } from "./shared";

type StatementFamily =
  | "getNode"
  | "getActiveSchema"
  | "getActiveSchemaVersion"
  | "insertNode"
  | "insertNodeWithFence"
  | "updateNode";
type StatementTemplate = Readonly<{
  sql: string;
  placeholders: readonly unknown[];
  typings?: ReturnType<SQL["toQuery"]>["typings"];
}>;

const NODE_READ_PLACEHOLDERS = {
  graphId: sql.placeholder("graphId"),
  kind: sql.placeholder("kind"),
  id: sql.placeholder("id"),
} as const;
const SCHEMA_READ_PLACEHOLDER = sql.placeholder("graphId");
const NODE_WRITE_PLACEHOLDERS = {
  props: sql.placeholder("props"),
  timestamp: sql.placeholder("timestamp"),
  lowerBound: sql.placeholder("lowerBound"),
  validTo: sql.placeholder("validTo"),
  graphId: sql.placeholder("graphId"),
  kind: sql.placeholder("kind"),
  id: sql.placeholder("id"),
  expectedValidFrom: sql.placeholder("expectedValidFrom"),
  expectedVersion: sql.placeholder("expectedVersion"),
  expectedProps: sql.placeholder("expectedProps"),
} as const;
const SCHEMA_FENCE_PLACEHOLDERS = {
  graphId: sql.placeholder("schemaGraphId"),
  expectedVersion: sql.placeholder("schemaVersion"),
} as const;

/** Direct compilation uses the cached text; composition asks the builder for SQL. */
class BoundNodeWriteSql extends SQL {
  constructor(
    template: StatementTemplate,
    values: Readonly<Record<string, unknown>>,
    buildBound: () => SQL,
    isTemplateCurrent?: () => boolean,
  ) {
    super([lazyBoundQuery(buildBound)]);
    this.template = template;
    this.values = values;
    this.buildBound = buildBound;
    this.isTemplateCurrent = isTemplateCurrent;
  }

  private readonly template: StatementTemplate;
  private readonly values: Readonly<Record<string, unknown>>;
  private readonly buildBound: () => SQL;
  private readonly isTemplateCurrent: (() => boolean) | undefined;
  private fallbackToDrizzle = false;

  get [CACHED_DISPATCH_SQL_TEXT](): string {
    return this.canReuseTemplate() ?
        this.template.sql
      : leadingSqlText(this.buildBound());
  }

  override append(query: SQL): this {
    this.fallbackToDrizzle = true;
    return super.append(query);
  }

  override inlineParams(): this {
    this.fallbackToDrizzle = true;
    return super.inlineParams();
  }

  override toQuery(
    config: Parameters<SQL["toQuery"]>[0],
  ): ReturnType<SQL["toQuery"]> {
    if (
      config.inlineParams === true ||
      config.paramStartIndex !== undefined ||
      !this.canReuseTemplate()
    )
      return super.toQuery(config);
    // Each strategy's cache is tied to the one compiler and dialect that built it.
    // Drizzle maps this list without mutating it, despite its mutable type.
    const params = fillPlaceholders(
      this.template.placeholders as unknown[],
      this.values,
    );
    if (this.template.typings === undefined)
      return { sql: this.template.sql, params };
    return { sql: this.template.sql, params, typings: this.template.typings };
  }

  private canReuseTemplate(): boolean {
    return !this.fallbackToDrizzle && (this.isTemplateCurrent?.() ?? true);
  }
}

function lazyBoundQuery(buildBound: () => SQL): SQLWrapper {
  return {
    getSQL() {
      return buildBound();
    },
    shouldOmitSQLParens() {
      return true;
    },
  };
}

function insertValidityShape(values: NodeInsertValues): string {
  return `${values.lowerBound === undefined}:${values.validTo === undefined}`;
}

/** Only the two static clauses selected by the bundled adapters are cached. */
function cachedSchemaLockText(clause: SQL): "" | "FOR SHARE" | undefined {
  if (clause.queryChunks.length !== 1) return undefined;
  const chunk = clause.queryChunks[0];
  if (!is(chunk, StringChunk) || chunk.value.length !== 1) return undefined;
  const text = chunk.value[0];
  return text === "" || text === "FOR SHARE" ? text : undefined;
}

/** Each operation strategy owns a bounded cache for its tables and dialect. */
export function createPrecompiledNodeWriteStatements(
  tables: Tables,
  compile: (query: SQL) => Readonly<{
    sql: string;
    params: readonly unknown[];
    typings?: ReturnType<SQL["toQuery"]>["typings"];
  }>,
  buildActiveSchema: (graphId: string, placeholder?: Placeholder) => SQL,
  buildActiveSchemaVersion: (graphId: string, placeholder?: Placeholder) => SQL,
): Readonly<{
  getNode: (graphId: string, kind: string, id: string) => SQL;
  getActiveSchema: (graphId: string) => SQL;
  getActiveSchemaVersion: (graphId: string) => SQL;
  insertNode: (params: InsertNodeParams, timestamp: string) => SQL;
  insertNodeWithSchemaFence: (
    params: InsertNodeParams,
    timestamp: string,
    schemaFence: SchemaWriteFenceParams,
    schemaLockClause: SQL,
  ) => SQL;
  updateNode: (params: UpdateNodeParams, timestamp: string) => SQL;
}> {
  const templates = new Map<string, StatementTemplate>();

  function template(
    family: StatementFamily,
    shape: string,
    build: () => SQL,
  ): StatementTemplate {
    const key = `${family}:${shape}`;
    const cached = templates.get(key);
    if (cached !== undefined) return cached;
    const query = build();
    const compiled = compile(query);
    const created = {
      sql: compiled.sql,
      placeholders: compiled.params,
      typings: compiled.typings,
    };
    templates.set(key, created);
    return created;
  }

  function getNode(graphId: string, kind: string, id: string): SQL {
    return new BoundNodeWriteSql(
      template("getNode", "", () =>
        buildGetNode(tables, graphId, kind, id, NODE_READ_PLACEHOLDERS),
      ),
      { graphId, kind, id },
      () => buildGetNode(tables, graphId, kind, id),
    );
  }

  function getActiveSchema(graphId: string): SQL {
    return new BoundNodeWriteSql(
      template("getActiveSchema", "", () =>
        buildActiveSchema(graphId, SCHEMA_READ_PLACEHOLDER),
      ),
      { graphId },
      () => buildActiveSchema(graphId),
    );
  }

  function getActiveSchemaVersion(graphId: string): SQL {
    return new BoundNodeWriteSql(
      template("getActiveSchemaVersion", "", () =>
        buildActiveSchemaVersion(graphId, SCHEMA_READ_PLACEHOLDER),
      ),
      { graphId },
      () => buildActiveSchemaVersion(graphId),
    );
  }

  function insertNode(params: InsertNodeParams, timestamp: string): SQL {
    const values = nodeInsertValues(params, timestamp);
    const buildBound = () => buildInsertNodeFromValues(tables, values);
    // A custom toJSON may omit the value entirely, which is not a parameter.
    if (values.props === undefined) return buildBound();
    return new BoundNodeWriteSql(
      template("insertNode", insertValidityShape(values), () =>
        buildInsertNodeFromValues(tables, values, NODE_WRITE_PLACEHOLDERS),
      ),
      values,
      buildBound,
    );
  }

  function insertNodeWithSchemaFence(
    params: InsertNodeParams,
    timestamp: string,
    schemaFence: SchemaWriteFenceParams,
    schemaLockClause: SQL,
  ): SQL {
    const values = nodeInsertValues(params, timestamp);
    const { graphId: schemaGraphId, expectedVersion: schemaVersion } =
      schemaFence;
    const buildBound = () =>
      buildInsertNodeWithSchemaFenceFromValues(
        tables,
        values,
        { graphId: schemaGraphId, expectedVersion: schemaVersion },
        schemaLockClause,
      );
    const lockText = cachedSchemaLockText(schemaLockClause);
    if (lockText === undefined || values.props === undefined)
      return buildBound();
    return new BoundNodeWriteSql(
      template(
        "insertNodeWithFence",
        `${lockText}:${insertValidityShape(values)}`,
        () =>
          buildInsertNodeWithSchemaFenceFromValues(
            tables,
            values,
            SCHEMA_FENCE_PLACEHOLDERS,
            schemaLockClause,
            NODE_WRITE_PLACEHOLDERS,
          ),
      ),
      {
        ...values,
        schemaGraphId,
        schemaVersion,
      },
      buildBound,
      () => cachedSchemaLockText(schemaLockClause) === lockText,
    );
  }

  function updateNode(params: UpdateNodeParams, timestamp: string): SQL {
    const shape = nodeUpdateShape(params, timestamp);
    return new BoundNodeWriteSql(
      template("updateNode", shape.key, () =>
        buildUpdateNode(
          tables,
          params,
          timestamp,
          NODE_WRITE_PLACEHOLDERS,
          shape,
        ),
      ),
      {
        props: JSON.stringify(params.props),
        timestamp,
        lowerBound: shape.stampedLowerBound,
        validTo: params.validTo,
        graphId: params.graphId,
        kind: params.kind,
        id: params.id,
        expectedValidFrom: params.expectedValidFrom,
        expectedVersion: params.expectedVersion,
        expectedProps: params.expectedProps,
      },
      () => buildUpdateNode(tables, params, timestamp, undefined, shape),
    );
  }

  return {
    getNode,
    getActiveSchema,
    getActiveSchemaVersion,
    insertNode,
    insertNodeWithSchemaFence,
    updateNode,
  };
}
