import { is, Placeholder, type SQL, sql, StringChunk } from "drizzle-orm";

import { CompilerInvariantError } from "../../../errors";
import { getOrCreateLru } from "../../../utils/lru";
import {
  BoundStatementSql,
  type StatementCompiler,
  type StatementText,
} from "./bound-statement";

/** A value every driver binds as itself, so its slot cannot change the SQL text. */
export type BoundValue = string | number;

/** What a builder receives: the values, or the placeholders standing in for them. */
export type Bindable<Values> = Readonly<{
  [Name in keyof Values]: Values[Name] | Placeholder;
}>;

/** `slots[i]` is the index of the value the statement's parameter `i` binds. */
type StatementTemplate = StatementText & Readonly<{ slots: readonly number[] }>;

/** The named values of one statement. An absent one is part of its shape. */
type StatementFields = Readonly<Record<string, BoundValue | undefined>>;

export type StatementTemplates = Readonly<{
  /**
   * The statement `build` returns for `values`, rendered once per `shape`.
   * `shape` must name everything that decides the text, the number of values
   * included.
   */
  bindValues: <const Values extends readonly BoundValue[]>(
    shape: string,
    values: Values,
    build: (values: Bindable<Values>) => SQL,
    isTextCurrent?: () => boolean,
  ) => SQL;
  /**
   * {@link StatementTemplates.bindValues} over named values. Which of them are
   * present is added to the shape, so `shape` names only what else decides the
   * text. `build` receives every present field and no absent one.
   */
  bindFields: <Fields extends StatementFields>(
    shape: string,
    fields: Fields,
    build: (fields: Bindable<Fields>) => SQL,
    isTextCurrent?: () => boolean,
  ) => SQL;
}>;

function isBoundValue(value: unknown): value is BoundValue {
  return typeof value === "string" || typeof value === "number";
}

function placeholderSlot(parameter: unknown): number {
  if (!is(parameter, Placeholder)) {
    throw new CompilerInvariantError(
      "A statement template binds a value that is not one of its inputs.",
    );
  }
  return Number(parameter.name);
}

/**
 * Statements rendered once per shape instead of once per call.
 *
 * The portable builder stays the only place a statement's SQL is written: a
 * template is what the builder returns for placeholders, and the call's own
 * SQL is what it returns for the values. Each operation strategy owns its
 * templates, for its tables and dialect. A value outside {@link BoundValue},
 * which only an untyped caller can pass, could change the text, so that call
 * uses the builder.
 */
export function createStatementTemplates(
  compile: StatementCompiler,
  maxTemplates: number,
): StatementTemplates {
  const templates = new Map<string, StatementTemplate>();

  function bindValues<const Values extends readonly BoundValue[]>(
    shape: string,
    values: Values,
    build: (values: Bindable<Values>) => SQL,
    isTextCurrent?: () => boolean,
  ): SQL {
    if (!values.every((value) => isBoundValue(value))) return build(values);
    const template = getOrCreateLru(templates, shape, maxTemplates, () => {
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
    });
    return new BoundStatementSql(
      template,
      () => template.slots.map((slot) => values[slot]),
      () => build(values),
      isTextCurrent,
    );
  }

  function bindFields<Fields extends StatementFields>(
    shape: string,
    fields: Fields,
    build: (fields: Bindable<Fields>) => SQL,
    isTextCurrent?: () => boolean,
  ): SQL {
    const names: string[] = [];
    const values: BoundValue[] = [];
    let fieldShape = shape;
    for (const name of Object.keys(fields)) {
      const value = fields[name];
      if (value === undefined) continue;
      names.push(name);
      values.push(value);
      fieldShape += `,${name}`;
    }
    return bindValues(
      fieldShape,
      values,
      (bound) =>
        build(
          Object.fromEntries(
            names.map((name, index) => [name, bound[index]]),
          ) as Bindable<Fields>,
        ),
      isTextCurrent,
    );
  }

  return { bindValues, bindFields };
}

/**
 * The text of a schema-fence lock clause that may take part in a shape: one of
 * the two static clauses the bundled adapters select. Drizzle's SQL is
 * mutable, so a statement keyed by it also re-reads it before reusing text.
 */
export function staticSchemaLockText(
  clause: SQL,
): "" | "FOR SHARE" | undefined {
  if (clause.queryChunks.length !== 1) return undefined;
  const chunk = clause.queryChunks[0];
  if (!is(chunk, StringChunk) || chunk.value.length !== 1) return undefined;
  const text = chunk.value[0];
  return text === "" || text === "FOR SHARE" ? text : undefined;
}
