import { fillPlaceholders, type Placeholder, type SQL, sql } from "drizzle-orm";

import type {
  DeleteNodeParams,
  HardDeleteNodeParams,
  InsertNodeParams,
  SchemaWriteFenceParams,
  UpdateNodeParams,
} from "../../types";
import {
  BoundStatementSql,
  type StatementCompiler,
  type StatementText,
} from "./bound-statement";
import {
  buildDeleteNode,
  buildGetNode,
  buildHardDeleteNode,
  buildInsertNodeFromValues,
  buildInsertNodeWithSchemaFenceFromValues,
  buildUpdateNode,
  type NodeInsertValues,
  nodeInsertValues,
  nodeUpdateShape,
} from "./nodes";
import type { Tables } from "./shared";
import { staticSchemaLockText } from "./statement-templates";

type StatementFamily =
  | "deleteNode"
  | "hardDeleteNode"
  | "getNode"
  | "getActiveSchema"
  | "getActiveSchemaVersion"
  | "insertNode"
  | "insertNodeWithFence"
  | "updateNode";
type StatementTemplate = StatementText &
  Readonly<{ placeholders: readonly unknown[] }>;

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

/** Binds `template` to `values`, falling back to `buildBound` when composed. */
function bindTemplate(
  template: StatementTemplate,
  values: Readonly<Record<string, unknown>>,
  buildBound: () => SQL,
  isTemplateCurrent?: () => boolean,
): SQL {
  return new BoundStatementSql(
    template,
    // Drizzle maps this list without mutating it, despite its mutable type.
    () => fillPlaceholders(template.placeholders as unknown[], values),
    buildBound,
    isTemplateCurrent,
  );
}

function insertValidityShape(values: NodeInsertValues): string {
  return `${values.lowerBound === undefined}:${values.validTo === undefined}`;
}

/** Each operation strategy owns a bounded cache for its tables and dialect. */
export function createPrecompiledNodeWriteStatements(
  tables: Tables,
  compile: StatementCompiler,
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
  deleteNode: (params: DeleteNodeParams, timestamp: string) => SQL;
  hardDeleteNode: (params: HardDeleteNodeParams) => SQL;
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
    return bindTemplate(
      template("getNode", "", () =>
        buildGetNode(tables, graphId, kind, id, NODE_READ_PLACEHOLDERS),
      ),
      { graphId, kind, id },
      () => buildGetNode(tables, graphId, kind, id),
    );
  }

  function getActiveSchema(graphId: string): SQL {
    return bindTemplate(
      template("getActiveSchema", "", () =>
        buildActiveSchema(graphId, SCHEMA_READ_PLACEHOLDER),
      ),
      { graphId },
      () => buildActiveSchema(graphId),
    );
  }

  function getActiveSchemaVersion(graphId: string): SQL {
    return bindTemplate(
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
    return bindTemplate(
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
    const lockText = staticSchemaLockText(schemaLockClause);
    if (lockText === undefined || values.props === undefined)
      return buildBound();
    return bindTemplate(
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
      () => staticSchemaLockText(schemaLockClause) === lockText,
    );
  }

  function updateNode(params: UpdateNodeParams, timestamp: string): SQL {
    const shape = nodeUpdateShape(params, timestamp);
    return bindTemplate(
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

  function deleteNode(params: DeleteNodeParams, timestamp: string): SQL {
    const { graphId, kind, id } = params;
    return bindTemplate(
      template("deleteNode", "", () =>
        buildDeleteNode(
          tables,
          NODE_WRITE_PLACEHOLDERS,
          NODE_WRITE_PLACEHOLDERS.timestamp,
        ),
      ),
      { graphId, kind, id, timestamp },
      () => buildDeleteNode(tables, params, timestamp),
    );
  }

  function hardDeleteNode(params: HardDeleteNodeParams): SQL {
    const { graphId, kind, id } = params;
    return bindTemplate(
      template("hardDeleteNode", "", () =>
        buildHardDeleteNode(tables, NODE_WRITE_PLACEHOLDERS),
      ),
      { graphId, kind, id },
      () => buildHardDeleteNode(tables, params),
    );
  }

  return {
    getNode,
    getActiveSchema,
    getActiveSchemaVersion,
    insertNode,
    insertNodeWithSchemaFence,
    updateNode,
    deleteNode,
    hardDeleteNode,
  };
}
