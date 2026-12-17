import {
  fillPlaceholders,
  type Placeholder,
  SQL,
  sql,
  type SQLWrapper,
} from "drizzle-orm";

import type { UpdateNodeParams } from "../../types";
import { CACHED_DISPATCH_SQL_TEXT } from "../execution/types";
import { buildGetNode, buildUpdateNode, nodeUpdateShape } from "./nodes";
import type { Tables } from "./shared";

type StatementFamily = "getNode" | "getActiveSchema" | "updateNode";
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

/** Direct compilation uses the cached text; composition asks the builder for SQL. */
class BoundNodeWriteSql extends SQL {
  constructor(
    template: StatementTemplate,
    values: Readonly<Record<string, unknown>>,
    buildBound: () => SQL,
  ) {
    super([lazyBoundQuery(buildBound)]);
    this.template = template;
    this.values = values;
  }

  private readonly template: StatementTemplate;
  private readonly values: Readonly<Record<string, unknown>>;
  private fallbackToDrizzle = false;

  get [CACHED_DISPATCH_SQL_TEXT](): string {
    return this.template.sql;
  }

  override append(query: SQL): this {
    this.fallbackToDrizzle = true;
    return super.append(query);
  }

  override inlineParams(): this {
    this.fallbackToDrizzle = true;
    return super.inlineParams();
  }

  override toQuery(config: Parameters<SQL["toQuery"]>[0]): ReturnType<SQL["toQuery"]> {
    if (this.fallbackToDrizzle) return super.toQuery(config);
    // Each strategy's cache is tied to the one compiler and dialect that built it.
    // Drizzle maps this list without mutating it, despite its mutable type.
    const params = fillPlaceholders(this.template.placeholders as unknown[], this.values);
    if (this.template.typings === undefined)
      return { sql: this.template.sql, params };
    return { sql: this.template.sql, params, typings: this.template.typings };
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

/** Each operation strategy owns a bounded cache for its tables and dialect. */
export function createPrecompiledNodeWriteStatements(
  tables: Tables,
  compile: (query: SQL) => Readonly<{ sql: string; params: readonly unknown[]; typings?: ReturnType<SQL["toQuery"]>["typings"] }>,
  buildActiveSchema: (graphId: string, placeholder?: Placeholder) => SQL,
): Readonly<{
  getNode: (graphId: string, kind: string, id: string) => SQL;
  getActiveSchema: (graphId: string) => SQL;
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
      template("getNode", "", () => buildGetNode(tables, graphId, kind, id, NODE_READ_PLACEHOLDERS)),
      { graphId, kind, id },
      () => buildGetNode(tables, graphId, kind, id),
    );
  }

  function getActiveSchema(graphId: string): SQL {
    return new BoundNodeWriteSql(
      template("getActiveSchema", "", () => buildActiveSchema(graphId, SCHEMA_READ_PLACEHOLDER)),
      { graphId },
      () => buildActiveSchema(graphId),
    );
  }

  function updateNode(params: UpdateNodeParams, timestamp: string): SQL {
    const shape = nodeUpdateShape(params, timestamp);
    return new BoundNodeWriteSql(
      template("updateNode", shape.key, () => buildUpdateNode(tables, params, timestamp, NODE_WRITE_PLACEHOLDERS, shape)),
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

  return { getNode, getActiveSchema, updateNode };
}
