import { ConfigurationError } from "../errors";
import { dateInstantText } from "../utils/date";
import { typeGraphGlobalSymbol } from "../utils/global-symbol";
import {
  bindSqlValue,
  getSqlDialectProfile,
  inlineSqlStringLiteral,
} from "./dialect/profile";
import { type SqlDialect } from "./dialect/types";
import { copySqlIntents } from "./sql-intent";

/** Nominal identity shared by every package entrypoint. */
const SQL_FRAGMENT_BRAND: unique symbol = typeGraphGlobalSymbol("sql-fragment");
const SQL_PLACEHOLDER_BRAND: unique symbol =
  typeGraphGlobalSymbol("sql-placeholder");

export type SqlTextChunk = Readonly<{
  kind: "text";
  value: string;
}>;

export type SqlParameterChunk = Readonly<{
  kind: "parameter";
  value: unknown;
}>;

export type SqlIdentifierChunk = Readonly<{
  kind: "identifier";
  value: string;
}>;

export type SqlPlaceholderChunk = Readonly<{
  kind: "placeholder";
  value: Placeholder;
}>;

/** One immutable unit in a database-independent SQL fragment. */
export type SqlChunk =
  SqlTextChunk | SqlParameterChunk | SqlIdentifierChunk | SqlPlaceholderChunk;

/**
 * An immutable, database-independent SQL expression.
 *
 * Fragments contain syntax and bound values as separate nodes. A database
 * adapter renders the same fragment with its native placeholder convention at
 * the final execution boundary.
 */
export type SqlFragment = Readonly<{
  [SQL_FRAGMENT_BRAND]: true;
  append: (fragment: SqlFragment) => SqlFragment;
  chunks: readonly SqlChunk[];
}>;

/** A named value resolved when a prepared statement is executed. */
export class Placeholder {
  readonly [SQL_PLACEHOLDER_BRAND] = true as const;
  readonly name: string;

  constructor(name: string) {
    this.name = name;
    Object.freeze(this);
  }
}

class SqlFragmentValue implements SqlFragment {
  readonly [SQL_FRAGMENT_BRAND] = true as const;

  readonly chunks: readonly SqlChunk[];

  constructor(chunks: readonly SqlChunk[]) {
    this.chunks = Object.freeze([...chunks]);
    Object.freeze(this);
  }

  append(fragment: SqlFragment): SqlFragment {
    return createFragment(
      [...this.chunks, ...getChunks(fragment)],
      [this, fragment],
    );
  }
}

function createFragment(
  chunks: readonly SqlChunk[],
  intentSources: readonly SqlFragment[] = [],
): SqlFragment {
  const fragment = new SqlFragmentValue(chunks);
  copySqlIntents(fragment, intentSources);
  return fragment;
}

function getChunks(fragment: SqlFragment): readonly SqlChunk[] {
  if (!isSqlFragment(fragment)) {
    throw new ConfigurationError(
      "Expected a SQL fragment created by TypeGraph's sql helper",
    );
  }
  return fragment.chunks;
}

/** Returns whether a value is a TypeGraph-owned SQL fragment. */
export function isSqlFragment(value: unknown): value is SqlFragment {
  return (
    typeof value === "object" &&
    value !== null &&
    SQL_FRAGMENT_BRAND in value &&
    value[SQL_FRAGMENT_BRAND] === true &&
    // A bound template derives its chunks on demand; asking for them here
    // would build the list on every dispatch that never reads it.
    (value instanceof BoundTemplateFragment ||
      ("chunks" in value &&
        Array.isArray(value.chunks) &&
        "append" in value &&
        typeof value.append === "function"))
  );
}

/** Returns whether a value is a TypeGraph named SQL placeholder. */
export function isSqlPlaceholder(value: unknown): value is Placeholder {
  return (
    typeof value === "object" &&
    value !== null &&
    SQL_PLACEHOLDER_BRAND in value &&
    value[SQL_PLACEHOLDER_BRAND] === true &&
    "name" in value &&
    typeof value.name === "string"
  );
}

/** @internal Enforces exhaustive handling at every fragment boundary. */
export function throwUnsupportedSqlChunk(chunk: never): never {
  throw new ConfigurationError("Unsupported SQL fragment chunk", { chunk });
}

function textNode(value: string): SqlTextChunk {
  return Object.freeze({ kind: "text", value });
}

function parameterNode(value: unknown): SqlParameterChunk {
  return Object.freeze({ kind: "parameter", value });
}

function identifierNode(value: string): SqlIdentifierChunk {
  return Object.freeze({ kind: "identifier", value });
}

function placeholderNode(value: Placeholder): SqlPlaceholderChunk {
  return Object.freeze({ kind: "placeholder", value });
}

/**
 * Appends a fragment's chunks one at a time. Never `push(...chunks)`: a
 * fragment holding a large `VALUES` list has more chunks than an engine
 * accepts as call arguments, and the spread overflows the stack.
 */
function appendChunks(chunks: SqlChunk[], fragment: SqlFragment): void {
  for (const chunk of getChunks(fragment)) chunks.push(chunk);
}

/**
 * The most terms one compound SELECT (`UNION ALL` chain) may join on every
 * engine: SQLite's default `SQLITE_LIMIT_COMPOUND_SELECT`. A statement built
 * from caller-sized input splits its terms at this cap as well as at the
 * bound-parameter budget.
 */
export const PORTABLE_COMPOUND_SELECT_TERMS_LIMIT = 500;

/** How many bound parameters a fragment renders, placeholders included. */
export function countSqlParameters(fragment: SqlFragment): number {
  let count = 0;
  for (const chunk of getChunks(fragment)) {
    if (chunk.kind === "parameter" || chunk.kind === "placeholder") count += 1;
  }
  return count;
}

/**
 * The same statement with its parameters, in the order they render, replaced
 * by `values`. A placeholder counts as a parameter, on either side.
 */
export function rebindSqlParameters(
  fragment: SqlFragment,
  values: readonly unknown[],
): SqlFragment {
  const chunks: SqlChunk[] = [];
  let index = 0;
  for (const chunk of getChunks(fragment)) {
    if (chunk.kind === "parameter" || chunk.kind === "placeholder") {
      interpolate(chunks, [], values[index]);
      index += 1;
    } else {
      chunks.push(chunk);
    }
  }
  return createFragment(chunks, [fragment]);
}

function interpolate(
  chunks: SqlChunk[],
  intentSources: SqlFragment[],
  value: unknown,
): void {
  if (isSqlFragment(value)) {
    appendChunks(chunks, value);
    intentSources.push(value);
  } else if (isSqlPlaceholder(value)) {
    chunks.push(placeholderNode(value));
  } else {
    chunks.push(parameterNode(value));
  }
}

const TUPLE_START = textNode("(");
const TUPLE_SEPARATOR = textNode(", ");
const TUPLE_END = textNode(")");

/** A VALUES tuple with the tag's interpolation rules and one fragment per row. */
export function sqlValueTuple(values: readonly unknown[]): SqlFragment {
  const chunks: SqlChunk[] = [TUPLE_START];
  const intentSources: SqlFragment[] = [];
  for (const [index, value] of values.entries()) {
    if (index > 0) chunks.push(TUPLE_SEPARATOR);
    interpolate(chunks, intentSources, value);
  }
  chunks.push(TUPLE_END);
  return createFragment(chunks, intentSources);
}

function templateSql(
  strings: TemplateStringsArray,
  ...values: readonly unknown[]
): SqlFragment {
  const chunks: SqlChunk[] = [];
  const intentSources: SqlFragment[] = [];

  for (const [index, text] of strings.entries()) {
    if (text.length > 0) chunks.push(textNode(text));

    if (index >= values.length) continue;
    interpolate(chunks, intentSources, values[index]);
  }

  return createFragment(chunks, intentSources);
}

function rawSql(value: string): SqlFragment {
  return createFragment(value.length === 0 ? [] : [textNode(value)]);
}

function identifierSql(value: string): SqlFragment {
  return createFragment([identifierNode(value)]);
}

function joinSql(
  fragments: readonly SqlFragment[],
  separator: SqlFragment = EMPTY_SQL,
): SqlFragment {
  const chunks: SqlChunk[] = [];
  const intentSources: SqlFragment[] = [separator];

  for (const [index, fragment] of fragments.entries()) {
    if (index > 0) appendChunks(chunks, separator);
    appendChunks(chunks, fragment);
    intentSources.push(fragment);
  }

  return createFragment(chunks, intentSources);
}

function placeholderSql(name: string): SqlFragment {
  return createFragment([placeholderNode(new Placeholder(name))]);
}

const EMPTY_SQL = createFragment([]);

/** TypeGraph's database-independent SQL template and composition helpers. */
export type SqlTag = Readonly<{
  empty: () => SqlFragment;
  identifier: (value: string) => SqlFragment;
  join: (
    fragments: readonly SqlFragment[],
    separator?: SqlFragment,
  ) => SqlFragment;
  placeholder: (name: string) => SqlFragment;
  raw: (value: string) => SqlFragment;
}> &
  ((
    strings: TemplateStringsArray,
    ...values: readonly unknown[]
  ) => SqlFragment);

/** TypeGraph's database-independent SQL template and composition helpers. */
export const sql: SqlTag = Object.assign(templateSql, {
  empty: function empty(): SqlFragment {
    return EMPTY_SQL;
  },
  identifier: identifierSql,
  join: joinSql,
  placeholder: placeholderSql,
  raw: rawSql,
});

/** A rendered statement and its ordered bound parameters. */
export type RenderedSql = Readonly<{
  sql: string;
  params: readonly unknown[];
}>;

function quotedIdentifier(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`;
}

function resolvedPlaceholder(
  placeholder: Placeholder,
  bindings: Readonly<Record<string, unknown>> | undefined,
  dialect: SqlDialect,
): unknown {
  if (bindings === undefined) return placeholder;

  if (!Object.hasOwn(bindings, placeholder.name)) {
    throw new ConfigurationError(
      `Missing binding for parameter "${placeholder.name}"`,
      { parameterName: placeholder.name },
    );
  }
  return bindSqlValue(bindings[placeholder.name], dialect);
}

/** Fill scalar slots while keeping the fragment composable until execution. */
export function bindSqlFragment(
  template: SqlFragment,
  bindings: Readonly<Record<string, unknown>>,
  dialect: SqlDialect,
): SqlFragment {
  return createFragment(
    template.chunks.map((chunk) =>
      chunk.kind === "placeholder" ?
        parameterNode(resolvedPlaceholder(chunk.value, bindings, dialect))
      : chunk,
    ),
    [template],
  );
}

/** One dialect's rendering of a template: text, and what each position binds. */
type RenderedTemplate = Readonly<{
  sql: string;
  /** A slot index to fill, or the constant the template itself bound. */
  positions: readonly Readonly<
    { slot: number } | { slot: undefined; constant: unknown }
  >[];
}>;

/**
 * A fragment built once whose values are supplied per execution.
 *
 * Each slot names, where the template writes it, how its value is read from
 * the input. The value order is therefore fixed by the statement text and a
 * caller cannot spell a second, disagreeing one. The rendered text is kept per
 * dialect, so binding an input again neither rebuilds nor re-renders the
 * statement.
 */
export type SqlTemplate<Input> = Readonly<{
  bind: (input: Input) => SqlFragment;
}>;

/** Writes one per-execution value into a template under construction. */
export type SqlTemplateSlot<Input> = (
  read: (input: Input) => unknown,
) => SqlFragment;

type TemplateState = Readonly<{
  fragment: SqlFragment;
  slots: ReadonlyMap<Placeholder, number>;
  rendered: Map<SqlDialect, RenderedTemplate>;
}>;

function renderedTemplate(
  template: TemplateState,
  dialect: SqlDialect,
): RenderedTemplate {
  const cached = template.rendered.get(dialect);
  if (cached !== undefined) return cached;
  const { sql: text, params } = renderSql(template.fragment, dialect);
  const rendered: RenderedTemplate = {
    sql: text,
    positions: params.map((parameter) => {
      const slot =
        isSqlPlaceholder(parameter) ? template.slots.get(parameter) : undefined;
      return slot === undefined ? { slot, constant: parameter } : { slot };
    }),
  };
  template.rendered.set(dialect, rendered);
  return rendered;
}

/** What Node's `util.inspect` calls, named without importing `node:util`. */
// eslint-disable-next-line no-restricted-syntax -- Node's symbol, not one TypeGraph registers.
const NODE_INSPECT = Symbol.for("nodejs.util.inspect.custom");

/**
 * A template with its values. An adapter renders it from the template's kept
 * text. Any other consumer reads `chunks`, which spell the same statement.
 */
class BoundTemplateFragment implements SqlFragment {
  readonly [SQL_FRAGMENT_BRAND] = true as const;
  readonly #template: TemplateState;
  readonly #values: readonly unknown[];
  #chunks: readonly SqlChunk[] | undefined;

  constructor(template: TemplateState, values: readonly unknown[]) {
    this.#template = template;
    this.#values = values;
    Object.freeze(this);
  }

  get chunks(): readonly SqlChunk[] {
    this.#chunks ??= Object.freeze(
      this.#template.fragment.chunks.map((chunk) => {
        if (chunk.kind !== "placeholder") return chunk;
        const slot = this.#template.slots.get(chunk.value);
        return slot === undefined ? chunk : parameterNode(this.#values[slot]);
      }),
    );
    return this.#chunks;
  }

  /** Logged or serialized, it shows its statement as any other fragment does. */
  toJSON(): Readonly<{ chunks: readonly SqlChunk[] }> {
    return { chunks: this.chunks };
  }

  [NODE_INSPECT](): Readonly<{ chunks: readonly SqlChunk[] }> {
    return this.toJSON();
  }

  append(fragment: SqlFragment): SqlFragment {
    return createFragment(
      [...this.chunks, ...getChunks(fragment)],
      [this, fragment],
    );
  }

  render(
    dialect: SqlDialect,
    bindings: Readonly<Record<string, unknown>> | undefined,
  ): RenderedSql {
    const { sql: text, positions } = renderedTemplate(this.#template, dialect);
    return Object.freeze({
      sql: text,
      params: Object.freeze(
        positions.map((position) => {
          if (position.slot !== undefined)
            return bindSqlValue(this.#values[position.slot], dialect);
          return isSqlPlaceholder(position.constant) ?
              resolvedPlaceholder(position.constant, bindings, dialect)
            : position.constant;
        }),
      ),
    });
  }
}

/** Builds a statement once, with a slot wherever an execution supplies a value. */
export function createSqlTemplate<Input>(
  build: (slot: SqlTemplateSlot<Input>) => SqlFragment,
): SqlTemplate<Input> {
  const readers: ((input: Input) => unknown)[] = [];
  const slots = new Map<Placeholder, number>();
  const fragment = build((read) => {
    const placeholder = new Placeholder(`template_slot_${readers.length}`);
    slots.set(placeholder, readers.length);
    readers.push(read);
    return createFragment([placeholderNode(placeholder)]);
  });
  const template: TemplateState = { fragment, slots, rendered: new Map() };
  return Object.freeze({
    bind: (input: Input) =>
      new BoundTemplateFragment(
        template,
        readers.map((read) => read(input)),
      ),
  });
}

/**
 * Renders a fragment for a database adapter.
 *
 * Named placeholders remain in `params` when `bindings` is omitted, allowing
 * a prepared template to resolve them later. Passing `bindings` resolves every
 * placeholder eagerly.
 */
export function renderSql(
  fragment: SqlFragment,
  dialect: SqlDialect,
  bindings?: Readonly<Record<string, unknown>>,
): RenderedSql {
  if (fragment instanceof BoundTemplateFragment)
    return fragment.render(dialect, bindings);
  const parts: string[] = [];
  const params: unknown[] = [];
  const profile = getSqlDialectProfile(dialect);

  for (const node of getChunks(fragment)) {
    switch (node.kind) {
      case "text": {
        parts.push(node.value);
        break;
      }
      case "identifier": {
        parts.push(quotedIdentifier(node.value));
        break;
      }
      case "parameter": {
        params.push(bindSqlValue(node.value, dialect));
        parts.push(profile.placeholder(params.length));
        break;
      }
      case "placeholder": {
        params.push(resolvedPlaceholder(node.value, bindings, dialect));
        parts.push(profile.placeholder(params.length));
        break;
      }
      default: {
        throwUnsupportedSqlChunk(node);
      }
    }
  }

  return Object.freeze({
    sql: parts.join(""),
    params: Object.freeze(params),
  });
}

/** Renders a fragment using SQLite's `?` placeholders. */
export function renderSqlite(
  fragment: SqlFragment,
  bindings?: Readonly<Record<string, unknown>>,
): RenderedSql {
  return renderSql(fragment, "sqlite", bindings);
}

/** Renders a fragment using PostgreSQL's numbered placeholders. */
export function renderPostgres(
  fragment: SqlFragment,
  bindings?: Readonly<Record<string, unknown>>,
): RenderedSql {
  return renderSql(fragment, "postgres", bindings);
}

function inlineLiteral(value: unknown, dialect: SqlDialect): string {
  if (value === undefined || value === null) return "NULL";
  if (typeof value === "string") return inlineSqlStringLiteral(value, dialect);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new ConfigurationError("Cannot inline a non-finite SQL number", {
        value,
      });
    }
    return String(value);
  }
  if (typeof value === "bigint") return String(value);
  if (typeof value === "boolean") {
    return getSqlDialectProfile(dialect).booleanLiteralString(value);
  }
  if (value instanceof Date) {
    return inlineSqlStringLiteral(dateInstantText(value), dialect);
  }

  throw new ConfigurationError("Cannot inline this SQL parameter value", {
    value,
  });
}

/**
 * Renders a fragment with safe scalar literals instead of bound parameters.
 *
 * This is intentionally limited to DDL paths whose drivers cannot bind values.
 * Application queries should always use {@link renderSql}.
 */
export function renderSqlInline(
  fragment: SqlFragment,
  dialect: SqlDialect,
): string {
  const parts: string[] = [];

  for (const node of getChunks(fragment)) {
    switch (node.kind) {
      case "text": {
        parts.push(node.value);
        break;
      }
      case "identifier": {
        parts.push(quotedIdentifier(node.value));
        break;
      }
      case "parameter": {
        parts.push(inlineLiteral(node.value, dialect));
        break;
      }
      case "placeholder": {
        throw new ConfigurationError(
          `Cannot inline unresolved SQL placeholder "${node.value.name}"`,
          { parameterName: node.value.name },
        );
      }
      default: {
        throwUnsupportedSqlChunk(node);
      }
    }
  }

  return parts.join("");
}
