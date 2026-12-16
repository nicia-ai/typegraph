import { CompilerInvariantError } from "../../../errors";
import { sql, type SqlFragment } from "../../../query/sql-fragment";
import type { UpdateNodeParams } from "../../types";
import { buildGetNode, buildUpdateNode } from "./nodes";
import { nodeUpdateStampedLowerBound, type Tables } from "./shared";

type StatementFamily = "getNode" | "getActiveSchema" | "updateNode";
type StatementTemplate = Readonly<{
  strings: TemplateStringsArray;
  parameterCount: number;
}>;

/** The cache belongs to one operation strategy and therefore one tables object. */
export function createPrecompiledNodeWriteStatements(
  tables: Tables,
  compile: (query: ReturnType<typeof buildGetNode>) => Readonly<{
    sql: string;
    params: readonly unknown[];
  }>,
  buildActiveSchema: (graphId: string) => ReturnType<typeof buildGetNode>,
): Readonly<{
  getNode: (graphId: string, kind: string, id: string) => SqlFragment;
  getActiveSchema: (graphId: string) => SqlFragment;
  updateNode: (params: UpdateNodeParams, timestamp: string) => SqlFragment;
}> {
  const templates = new Map<string, StatementTemplate>();

  function template(
    family: StatementFamily,
    shape: string,
    build: () => ReturnType<typeof buildGetNode>,
  ): StatementTemplate {
    const key = `${family}:${shape}`;
    const cached = templates.get(key);
    if (cached !== undefined) return cached;
    const compiled = compile(build());
    const parts = splitParameters(compiled.sql);
    if (parts.length !== compiled.params.length + 1)
      throw new CompilerInvariantError("Node-write SQL parameter layout changed");
    const created = {
      strings: templateStrings(parts),
      parameterCount: compiled.params.length,
    };
    templates.set(key, created);
    return created;
  }

  function getNode(graphId: string, kind: string, id: string): SqlFragment {
    return bind(
      template("getNode", "", () => buildGetNode(tables, graphId, kind, id)),
      [graphId, kind, id],
    );
  }

  function getActiveSchema(graphId: string): SqlFragment {
    return bind(
      template("getActiveSchema", "", () => buildActiveSchema(graphId)),
      [graphId],
    );
  }

  function updateNode(
    params: UpdateNodeParams,
    timestamp: string,
  ): SqlFragment {
    const lowerBound =
      params.clearDeleted ? nodeUpdateStampedLowerBound(params, timestamp) : undefined;
    const validToLeg =
      params.clearDeleted ? "resurrection"
      : params.clearValidTo === true ? "clear"
      : params.validTo === undefined ? "keep"
      : "set";
    const shape = [
      params.incrementVersion ? "1" : "0",
      validToLeg,
      lowerBound === undefined ? "null" : "bound",
      params.validTo === undefined ? "null" : "bound",
      params.expectedValidFrom === undefined ? "absent"
      : params.expectedValidFrom === null ? "null"
      : "bound",
      params.expectedVersion === undefined ? "0" : "1",
      params.expectedProps === undefined ? "0" : "1",
    ].join(":");
    const values: unknown[] = [JSON.stringify(params.props), timestamp];
    if (params.clearDeleted) {
      if (lowerBound !== undefined) values.push(lowerBound);
      if (params.validTo !== undefined) values.push(params.validTo);
    } else if (validToLeg === "set") {
      values.push(params.validTo);
    }
    values.push(params.graphId, params.kind, params.id);
    if (typeof params.expectedValidFrom === "string")
      values.push(params.expectedValidFrom);
    if (params.expectedVersion !== undefined) values.push(params.expectedVersion);
    if (params.expectedProps !== undefined) values.push(params.expectedProps);
    return bind(
      template("updateNode", shape, () =>
        buildUpdateNode(tables, params, timestamp),
      ),
      values,
    );
  }

  return { getNode, getActiveSchema, updateNode };
}

/** Split only real bind markers, skipping quoted custom relation names. */
function splitParameters(text: string): readonly string[] {
  const parts: string[] = [];
  let start = 0;
  let position = 0;
  let quoted = false;
  while (position < text.length) {
    const character = text[position];
    if (character === '"') {
      if (quoted && text[position + 1] === '"') {
        position += 2;
        continue;
      }
      quoted = !quoted;
    } else if (!quoted) {
      const marker =
        character === "?" ? 1
        : character === "$" ? /^\$\d+/.exec(text.slice(position))?.[0].length ?? 0
        : 0;
      if (marker > 0) {
        parts.push(text.slice(start, position));
        position += marker;
        start = position;
        continue;
      }
    }
    position += 1;
  }
  parts.push(text.slice(start));
  return parts;
}

function templateStrings(parts: readonly string[]): TemplateStringsArray {
  return Object.freeze(
    Object.defineProperty([...parts], "raw", { value: Object.freeze([...parts]) }),
  ) as TemplateStringsArray;
}

function bind(
  template: StatementTemplate,
  values: readonly unknown[],
): SqlFragment {
  if (values.length !== template.parameterCount)
    throw new CompilerInvariantError("Node-write SQL binding layout changed");
  return sql(template.strings, ...values);
}
