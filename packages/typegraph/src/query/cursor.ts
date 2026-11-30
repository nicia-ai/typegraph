/**
 * Cursor encoding/decoding for keyset pagination.
 *
 * Cursors are opaque URL-safe base64-encoded JSON containing:
 * - Column values at cursor position
 * - Direction indicator
 * - Version for forward compatibility
 */

import {
  CompilerInvariantError,
  ConfigurationError,
  UnsupportedPredicateError,
  ValidationError,
} from "../errors";
import { canonicalDatabaseTimestampText } from "../utils/date";
import { sha256HexSync } from "../utils/hash";
import {
  type FieldRef,
  type NumericRelevanceSortSource,
  type OrderSpec,
  type QueryAst,
  type ValueType,
} from "./ast";
import {
  assertComparedOperand,
  isTimestampFieldReference,
  systemColumnSelectedPath,
} from "./builder/order-by-field";
import { type CompileQueryOptions } from "./compiler/index";
import { getNodeKindsForAlias } from "./compiler/predicate-utils";
import {
  extractFulltextMatchPredicates,
  extractVectorSimilarityPredicates,
} from "./compiler/predicates";
import { type RelevanceSortKey } from "./compiler/relevance-order";
import {
  resolveEmbeddingFieldPath,
  resolveFulltextLanguage,
  resolveFulltextStrategy,
  resolveHybridFusion,
  resolveSearchCandidateScope,
  resolveVectorSearchBranches,
} from "./compiler/resolved-search";
import { type DialectCapabilities } from "./dialect/types";
import { resolveJsonPointer } from "./json-pointer";

// ============================================================
// Types
// ============================================================

const CURSOR_VERSION = 1;

/**
 * Internal cursor data structure.
 */
export type CursorData = Readonly<{
  /** Version for forward compatibility */
  v: number;
  /** Direction: 'f' = forward, 'b' = backward */
  d: "f" | "b";
  /** ORDER BY column values at cursor position */
  vals: readonly unknown[];
  /** Column identifiers for validation */
  cols: readonly string[];
  /**
   * The search a full-text, vector or hybrid query's cursor positions
   * ({@link searchCursorFingerprint}); absent on any other query's cursor.
   */
  s?: string;
}>;

// ============================================================
// Encoding / Decoding
// ============================================================

/**
 * Encodes cursor data to a URL-safe base64 string.
 */
export function encodeCursor(data: CursorData): string {
  // `btoa` takes Latin-1 only. A character above U+00FF (an id or sort value
  // in another script) is written as its JSON `\u` escape, which decodes to
  // the same string; every cursor that encoded before keeps its bytes.
  // Matched one UTF-16 code unit at a time, so a surrogate pair becomes two
  // escapes, as JSON spells it.
  const json = JSON.stringify(data).replaceAll(
    /[\u0100-\uFFFF]/g,
    (unit) =>
      String.raw`\u${(unit.codePointAt(0) ?? 0).toString(16).padStart(4, "0")}`,
  );
  // Use URL-safe base64: replace + with -, / with _, remove padding
  return btoa(json)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

/**
 * Decodes a cursor string to cursor data.
 *
 * @throws ValidationError if cursor is invalid or incompatible
 */
export function decodeCursor(cursor: string): CursorData {
  try {
    // Restore standard base64
    let base64 = cursor.replaceAll("-", "+").replaceAll("_", "/");
    // Add padding if needed
    while (base64.length % 4) {
      base64 += "=";
    }
    const json = atob(base64);
    const raw = JSON.parse(json) as Record<string, unknown>;

    if (typeof raw["v"] !== "number" || raw["v"] > CURSOR_VERSION) {
      throw new ValidationError(
        `Unsupported cursor version: ${String(raw["v"])}. Maximum supported: ${CURSOR_VERSION}`,
        {
          issues: [
            {
              path: "cursor",
              message: `Cursor version ${String(raw["v"])} is not supported`,
            },
          ],
        },
        {
          suggestion: `This cursor was created with a newer version. Re-fetch the data to get a compatible cursor.`,
        },
      );
    }

    if (raw["d"] !== "f" && raw["d"] !== "b") {
      throw new ValidationError(
        `Invalid cursor direction: ${String(raw["d"])}`,
        {
          issues: [
            {
              path: "cursor",
              message: `Direction must be "f" (forward) or "b" (backward)`,
            },
          ],
        },
      );
    }

    if (!Array.isArray(raw["vals"]) || !Array.isArray(raw["cols"])) {
      throw new ValidationError("Invalid cursor structure", {
        issues: [
          {
            path: "cursor",
            message: "Cursor must contain vals and cols arrays",
          },
        ],
      });
    }

    // A column is the id `buildColumnId` wrote; anything else (an object
    // whose conversion to text throws, say) was not issued by a terminal.
    if (!raw["cols"].every((column: unknown) => typeof column === "string")) {
      throw new ValidationError("Invalid cursor structure", {
        issues: [{ path: "cursor", message: "Cursor columns must be strings" }],
      });
    }

    if (raw["vals"].length !== raw["cols"].length) {
      throw new ValidationError("Cursor column count mismatch", {
        issues: [
          {
            path: "cursor",
            message: `vals (${raw["vals"].length}) and cols (${raw["cols"].length}) must have same length`,
          },
        ],
      });
    }

    const search = raw["s"];
    if (search !== undefined && typeof search !== "string") {
      throw new ValidationError("Invalid cursor structure", {
        issues: [{ path: "cursor", message: "Cursor search must be a string" }],
      });
    }

    return {
      v: raw["v"],
      d: raw["d"],
      vals: raw["vals"] as readonly unknown[],
      cols: raw["cols"],
      ...(search === undefined ? {} : { s: search }),
    };
  } catch (error) {
    if (error instanceof ValidationError) {
      throw error;
    }
    throw new ValidationError(
      "Invalid cursor format",
      {
        issues: [{ path: "cursor", message: "Failed to decode cursor" }],
      },
      { cause: error },
    );
  }
}

/**
 * Whether two cursors position the same row: the same columns, values and
 * search, whatever direction each was issued for. A page's `nextCursor` and
 * `prevCursor` for one row differ only in their direction tag, and either can
 * be passed as `after` or `before`, so the encoded text alone does not
 * identify the position. `position` reads a cursor's position: a query's
 * own cursor validation, which returns each value in the canonical form its
 * comparison binds (a Boolean SQLite's `batchOnce()` carried as `1`, a
 * timestamp PostgreSQL's carried with an offset), so two terminals'
 * spellings of one position compare equal. Without one, the decoded values
 * are compared as they are spelled. Both cursors must decode.
 */
export function cursorsPositionSameRow(
  left: string,
  right: string,
  position: (cursor: string) => CursorData = decodeCursor,
): boolean {
  return (
    cursorPositionText(position(left)) === cursorPositionText(position(right))
  );
}

function cursorPositionText(data: CursorData): string {
  return JSON.stringify([data.cols, data.vals, data.s ?? ""]);
}

// ============================================================
// Cursor Building
// ============================================================

/**
 * Builds a column identifier from an order spec.
 *
 * Format: "alias.fieldName" for property fields, "alias.path[0]..." for system fields.
 * Handles two field ref formats:
 * 1. New format: path=["props"], jsonPointer="/name"
 * 2. Legacy format: path=["props", "name"]
 *
 * In both cases, outputs flattened format "p.name" to match the flattened API.
 */
export function buildColumnId(spec: OrderSpec): string {
  const { alias, path, jsonPointer } = requireCursorField(spec.field);

  // New format: path=["props"] with jsonPointer="/fieldName"
  // jsonPointer is a branded string like "/name" or "/nested/field"
  if (path.length === 1 && path[0] === "props" && jsonPointer) {
    const parts = (jsonPointer as string).split("/").filter(Boolean);
    return `${alias}.${parts.join(".")}`;
  }

  // Legacy format: path=["props", "fieldName", ...] without jsonPointer
  if (path.length >= 2 && path[0] === "props") {
    return `${alias}.${path.slice(1).join(".")}`;
  }

  // System fields (id, kind) or other paths
  return `${alias}.${path.join(".")}`;
}

/**
 * Extracts the value for a cursor column from a result row.
 *
 * The row can be in two formats:
 * 1. Raw database row with flat column names
 * 2. Mapped result with alias-keyed nested data
 *
 * For mapped results, we navigate through the path and then jsonPointer. An
 * ordered system column is read where a selectable node or edge holds it
 * ({@link systemColumnSelectedPath}): `created_at` is `meta.createdAt` there,
 * not a top-level key.
 */
export function extractCursorValue(
  row: Record<string, unknown>,
  spec: OrderSpec,
): unknown {
  const field = requireCursorField(spec.field);
  const { alias, path, jsonPointer } = field;

  // Try alias-keyed format first (mapped results)
  let current: unknown = row[alias];
  if (current !== undefined) {
    // Follow path first (e.g., ["props"])
    for (const segment of selectableFieldPath(field)) {
      if (current === null || current === undefined) return undefined;
      if (typeof current !== "object") return undefined;

      const record = current as Record<string, unknown>;
      if (segment === "props" && !Object.hasOwn(record, segment)) {
        continue;
      }

      current = record[segment];
    }

    // Then follow jsonPointer if present (e.g., "/name")
    if (jsonPointer) {
      return resolveJsonPointer(current, jsonPointer);
    }

    return current;
  }

  // Fallback: try direct path lookup for raw rows
  current = row;
  for (const segment of path) {
    if (current === null || current === undefined) return undefined;
    if (typeof current !== "object") return undefined;
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

/** The path of `field` on a selectable node or edge. */
function selectableFieldPath(field: FieldRef): readonly string[] {
  const [column] = field.path;
  if (
    field.jsonPointer === undefined &&
    field.path.length === 1 &&
    column !== undefined
  ) {
    return systemColumnSelectedPath(column) ?? field.path;
  }
  return field.path;
}

/**
 * Builds a cursor from a result row and order specifications.
 *
 * @param row - The result row (mapped with alias-keyed data)
 * @param orderSpecs - The ORDER BY specifications
 * @param direction - Pagination direction
 * @returns Encoded cursor string
 */
export function buildCursorFromRow(
  row: Record<string, unknown>,
  orderSpecs: readonly OrderSpec[],
  direction: "f" | "b",
): string {
  const vals = orderSpecs.map((spec) => extractCursorValue(row, spec));
  const cols = orderSpecs.map((spec) => buildColumnId(spec));

  return encodeCursor({
    v: CURSOR_VERSION,
    d: direction,
    vals,
    cols,
  });
}

/**
 * The magnitude from which JavaScript writes an integral number to JSON as
 * text no 64-bit integer holds, which SQLite reads back as a REAL.
 */
const INT64_MAGNITUDE_BOUND = 2 ** 63;

/**
 * Whether a cursor can carry the field key `value` a page's row returned as
 * the value that row's key sorts by. Where the engine reads an integral
 * JSON number as a 64-bit integer (`jsonIntegersReadAsInt64`), an integer
 * past `Number.MAX_SAFE_INTEGER` and within a 64-bit integer cannot: the
 * row's key may be an integer no JavaScript number equals (`10 ** 17 + 16`
 * is stored as `100000000000000020`), and a cursor carrying the double
 * would reselect the row going forward and skip it going backward. Any
 * other value is carried as the row returned it.
 */
export function cursorCarriesFieldKeyExactly(
  value: unknown,
  capabilities: Pick<DialectCapabilities, "jsonIntegersReadAsInt64">,
): boolean {
  if (!capabilities.jsonIntegersReadAsInt64) return true;
  if (typeof value !== "number" || Number.isSafeInteger(value)) return true;
  return !(Number.isInteger(value) && Math.abs(value) < INT64_MAGNITUDE_BOUND);
}

/** The codes of the refusals to issue a cursor for a row's key. */
const CURSOR_KEY_REFUSAL_CODES: ReadonlySet<unknown> = new Set([
  "CURSOR_KEY_UNREPRESENTABLE",
  "SEARCH_CURSOR_KEY_UNAVAILABLE",
]);

/**
 * Whether `error` is the refusal to issue a cursor for a row whose key no
 * cursor carries: `CURSOR_KEY_UNREPRESENTABLE`
 * ({@link requireCursorFieldKeysCarriedExactly}) or
 * `SEARCH_CURSOR_KEY_UNAVAILABLE` ({@link buildKeysetCursor}). Cursor
 * validation refuses a cursor carrying such a key, so no cursor a page is
 * read past positions that row.
 */
export function isCursorKeyRefusal(error: unknown): boolean {
  return (
    error instanceof ConfigurationError &&
    CURSOR_KEY_REFUSAL_CODES.has(error.details["code"])
  );
}

/**
 * The exact text a statement projected of each field key it sorts by, where
 * it projects one (a full-text, vector or hybrid statement's number keys,
 * `carriesFieldCursorKeyExactText`), and the dialect's test of whether a
 * cursor carrying the key's JavaScript number binds exactly that value
 * (`DialectAdapter.numberCursorKey.carries`).
 */
export type CursorFieldKeyExactTexts = Readonly<{
  /** One per field key, `undefined` or NULL where none was projected. */
  texts: readonly unknown[];
  carries: (value: number, exactText: string) => boolean;
}>;

/**
 * Refuses, with a `ConfigurationError` whose `details.code` is
 * `CURSOR_KEY_UNREPRESENTABLE`, to issue a cursor for a row whose field key
 * a cursor cannot carry ({@link cursorCarriesFieldKeyExactly}, or, where the
 * statement projected the key's exact text, `exact.carries`), or nests
 * deeper than a cursor's validation walks ({@link isBindableCursorText}),
 * before the page that would return it is returned: the cursor's
 * validation would refuse the first and the last, and a cursor carrying a
 * number that is not the stored key would repeat or skip the rows tied on
 * it. `values` are the field keys' values, one per `orderSpecs` entry.
 */
export function requireCursorFieldKeysCarriedExactly(
  values: readonly unknown[],
  orderSpecs: readonly OrderSpec[],
  capabilities: Pick<DialectCapabilities, "jsonIntegersReadAsInt64">,
  exact?: CursorFieldKeyExactTexts,
): void {
  for (const [index, spec] of orderSpecs.entries()) {
    const value = values[index];
    const columnId = buildColumnId(spec);
    const exactText = exact?.texts[index];
    if (
      exact !== undefined &&
      typeof value === "number" &&
      typeof exactText === "string" &&
      !exact.carries(value, exactText)
    )
      throw new ConfigurationError(
        `Cursor pagination cannot position a row whose ${columnId} key is ${exactText}: ` +
          `a JavaScript number reads it as ${String(value)}, which the database compares as another value, ` +
          "so the next page would repeat or skip the rows tied on it.",
        { code: "CURSOR_KEY_UNREPRESENTABLE", column: columnId },
        {
          suggestion:
            "Store numbers a JavaScript number holds exactly, or page by a key that holds none.",
        },
      );
    // The text a database returned binds unchanged; what the cursor's
    // validation would refuse of it is a value nested too deep to walk.
    if (!isBindableCursorText(value, { textAdmitsNul: true }))
      throw new ConfigurationError(
        `Cursor pagination cannot position a row whose ${columnId} key nests arrays or objects more than ${CURSOR_VALUE_MAX_NESTING} deep.`,
        { code: "CURSOR_KEY_UNREPRESENTABLE", column: columnId },
        { suggestion: "Page by a key that is not nested this deep." },
      );
    if (cursorCarriesFieldKeyExactly(value, capabilities)) continue;
    throw new ConfigurationError(
      `Cursor pagination cannot position a row whose ${columnId} key is ${String(value)}: ` +
        "the database holds an integer past Number.MAX_SAFE_INTEGER as a 64-bit integer, " +
        "which a JavaScript number cannot carry, so the next page would repeat or skip the row.",
      { code: "CURSOR_KEY_UNREPRESENTABLE", column: columnId },
      {
        suggestion:
          "Store integers past Number.MAX_SAFE_INTEGER as strings, or page by a key that holds none.",
      },
    );
  }
}

/** Builds a cursor when the ordered values were projected independently. */
export function buildCursorFromValues(
  values: readonly unknown[],
  orderSpecs: readonly OrderSpec[],
  direction: "f" | "b",
): string {
  return encodeCursor({
    v: CURSOR_VERSION,
    d: direction,
    vals: values,
    cols: orderSpecs.map((spec) => buildColumnId(spec)),
  });
}

/**
 * Validates that cursor columns match the query's ORDER BY columns, and
 * returns the cursor with each value in its field's canonical form
 * ({@link canonicalCursorFieldValue}), the form its position compares.
 *
 * @throws ValidationError if columns don't match
 */
export function validateCursorColumns(
  cursorData: CursorData,
  orderSpecs: readonly OrderSpec[],
  text: CursorFieldBinding,
): CursorData {
  validateCursorColumnIds(
    cursorData,
    orderSpecs.map((spec) => buildColumnId(spec)),
  );
  return {
    ...cursorData,
    vals: orderSpecs.map((spec, index) =>
      requireCursorFieldValue(
        cursorData.vals[index],
        spec,
        buildColumnId(spec),
        text,
      ),
    ),
  };
}

/**
 * What a dialect's text can hold (`DialectCapabilities.textAdmitsNul`): the
 * text a cursor carries is bound only when the database can hold it.
 */
type CursorTextBinding = Readonly<{ textAdmitsNul: boolean }>;

/**
 * What a dialect can hold of a cursor's field keys: its text
 * ({@link CursorTextBinding}), and whether a JavaScript number past
 * `Number.MAX_SAFE_INTEGER` can carry an integer key
 * ({@link cursorCarriesFieldKeyExactly}), which no terminal issues a cursor
 * for, so a cursor holding one is refused as one not issued for the query.
 */
export type CursorFieldBinding = CursorTextBinding &
  Pick<DialectCapabilities, "jsonIntegersReadAsInt64">;

/**
 * The deepest nesting of arrays and objects a cursor's key value may hold,
 * far deeper than any key a query sorts by, and shallow enough to walk
 * without exhausting the stack.
 */
const CURSOR_VALUE_MAX_NESTING = 1000;

/** A UTF-16 surrogate without its pair: text no database stores or returns. */
const LONE_SURROGATE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/**
 * Whether every string in `value` (itself, or one inside an array or object
 * a key of unknown type carries) is text the database binds unchanged: no
 * lone surrogate on any dialect (a driver re-encodes it, or sends bytes
 * PostgreSQL refuses as invalid UTF-8, and no database returns one, so no
 * terminal issued it), and no NUL where the dialect's text cannot hold one.
 * An array or object nested more than {@link CURSOR_VALUE_MAX_NESTING}
 * deep is not: walking it further could exhaust the stack, so a cursor
 * carrying one is refused rather than escaping validation as a
 * `RangeError`, and no terminal issues one
 * ({@link requireCursorFieldKeysCarriedExactly}).
 * The one owner of a cursor's text bindability, for field and relevance keys.
 */
function isBindableCursorText(
  value: unknown,
  text: CursorTextBinding,
  nesting = 0,
): boolean {
  if (typeof value === "string")
    return (
      !LONE_SURROGATE.test(value) &&
      (text.textAdmitsNul || !value.includes("\u0000"))
    );
  if (typeof value !== "object" || value === null) return true;
  if (nesting >= CURSOR_VALUE_MAX_NESTING) return false;
  if (Array.isArray(value))
    return value.every((entry: unknown) =>
      isBindableCursorText(entry, text, nesting + 1),
    );
  return Object.entries(value).every(
    ([key, entry]) =>
      isBindableCursorText(key, text) &&
      isBindableCursorText(entry, text, nesting + 1),
  );
}

/**
 * The value a cursor carries for a key over `spec`'s field, in the form its
 * position compares, or `undefined` when the cursor cannot have been issued
 * for this field: NULL, or a JSON scalar of the field's value type (any JSON
 * value for a field of unknown type, which may hold one) that the field's
 * operand contract accepts (`assertComparedOperand`, the check a predicate's
 * operand gets: a 32-bit integer for `version`, a canonical UTC instant for a
 * timestamp). Accepts every form a terminal has issued, read back as the
 * canonical value every dialect binds: SQLite's `batchOnce()` carries a
 * boolean as `0`/`1` (read as `false`/`true`), and PostgreSQL's carries a
 * timestamp with the session's offset, and a driver may render one in its
 * own form (read as its canonical UTC text, `canonicalDatabaseTimestampText`). A cursor holding anything else was not
 * issued for this query, and comparing it would be a database error (a text
 * compared as a PostgreSQL number or timestamp) or a position among values
 * of another type.
 */
function canonicalCursorFieldValue(
  value: unknown,
  spec: OrderSpec,
): Readonly<{ value: unknown }> | undefined {
  if (value === null) return { value };
  if (spec.field.__type !== "field_ref") return { value };
  const reference = spec.field;
  const canonical = canonicalCursorFieldScalar(value, reference);
  if (canonical === undefined) return undefined;
  try {
    assertComparedOperand(reference, canonical.value);
  } catch (error) {
    // The contract's refusals: an operand of the wrong form
    // (ValidationError) or one backends compare differently
    // (UnsupportedPredicateError).
    if (
      error instanceof ValidationError ||
      error instanceof UnsupportedPredicateError
    )
      return undefined;
    throw error;
  }
  return canonical;
}

/**
 * The declared value type of the sort position `field` names, as the query
 * resolved it when it was ordered (`resolveAliasOrderSpec` for a node or an
 * edge property and a system column, `missingRowIdentityOrder` for the row
 * identity it appends). The one lookup both reads of a cursor key make: the
 * terminal that decodes the key a row returned into the value its cursor
 * carries, and the validation that holds a cursor's value to the position
 * ({@link canonicalCursorFieldValue}). A system column always declares one;
 * a property declares `"unknown"` only where its kinds share no declared
 * type, so it may hold any JSON value. Relevance keys are not field
 * positions (a search's cursor carries them as the text its dialect
 * rendered), and an ordering by a database expression is refused before a
 * cursor reads it (`requireCursorField`).
 */
export function cursorKeyValueType(field: FieldRef): ValueType {
  if (field.path[0] === "props") return field.valueType ?? "unknown";
  if (field.valueType === undefined)
    throw new CompilerInvariantError(
      `The sort position ${field.alias}.${field.path.join(".")} declares no value type`,
      { phase: "cursor-key-type" },
    );
  return field.valueType;
}

/**
 * The value of `reference`'s JSON type that `value` is, in its canonical
 * form, or `undefined` when it is a value of another type.
 */
function canonicalCursorFieldScalar(
  value: unknown,
  reference: FieldRef,
): Readonly<{ value: unknown }> | undefined {
  switch (cursorKeyValueType(reference)) {
    case "string":
    case "date": {
      if (typeof value !== "string") return undefined;
      if (!isTimestampFieldReference(reference)) return { value };
      const offsetCanonical = canonicalDatabaseTimestampText(value);
      return { value: offsetCanonical ?? value };
    }
    case "number": {
      return typeof value === "number" && Number.isFinite(value) ?
          { value }
        : undefined;
    }
    case "boolean": {
      if (typeof value === "boolean") return { value };
      if (value === 0 || value === 1) return { value: value === 1 };
      return undefined;
    }
    case "array":
    case "object":
    case "embedding":
    case "unknown": {
      return { value };
    }
  }
}

function requireCursorFieldValue(
  value: unknown,
  spec: OrderSpec,
  columnId: string,
  binding: CursorFieldBinding,
): unknown {
  const canonical = canonicalCursorFieldValue(value, spec);
  if (
    canonical !== undefined &&
    isBindableCursorText(canonical.value, binding) &&
    cursorCarriesFieldKeyExactly(canonical.value, binding)
  )
    return canonical.value;
  throw new ValidationError(
    `Cursor value for column ${columnId} is not a value of its field`,
    {
      issues: [
        {
          path: "cursor",
          message: `Cursor value for column ${columnId} is not a value of its field`,
        },
      ],
    },
    {
      suggestion:
        "This cursor was not issued for this query. Start again without a cursor.",
    },
  );
}

function validateCursorColumnIds(
  cursorData: CursorData,
  expectedCols: readonly string[],
): void {
  if (cursorData.vals.length !== cursorData.cols.length) {
    throw new ValidationError(
      `Cursor has ${cursorData.vals.length} values for ${cursorData.cols.length} columns`,
      {
        issues: [
          {
            path: "cursor",
            message: "Cursor values do not match its columns",
          },
        ],
      },
      {
        suggestion:
          "This cursor was not issued for this query. Start again without a cursor.",
      },
    );
  }
  if (cursorData.cols.length !== expectedCols.length) {
    throw new ValidationError(
      `Cursor has ${cursorData.cols.length} columns but query has ${expectedCols.length} ORDER BY columns`,
      {
        issues: [
          {
            path: "cursor",
            message: `Column count mismatch: cursor has ${cursorData.cols.length}, query has ${expectedCols.length}`,
          },
        ],
      },
      {
        suggestion: `The cursor was created with a different ORDER BY. Re-fetch with consistent ordering.`,
      },
    );
  }

  for (const [index, expectedCol] of expectedCols.entries()) {
    if (cursorData.cols[index] !== expectedCol) {
      throw new ValidationError(
        `Cursor column mismatch at position ${index}: expected "${expectedCol}", got "${cursorData.cols[index]}"`,
        {
          issues: [
            {
              path: "cursor",
              message: `Column ${index}: expected "${expectedCol}", got "${cursorData.cols[index]}"`,
            },
          ],
        },
        {
          suggestion: `The cursor was created with a different ORDER BY. Re-fetch with consistent ordering.`,
        },
      );
    }
  }
}

/** Cursor encoding currently requires identifiable fields, not computed values. */
export function requireCursorField(field: OrderSpec["field"]): FieldRef {
  if (field.__type !== "field_ref")
    throw new ConfigurationError(
      "Cursor pagination does not support database-expression ordering.",
    );
  return field;
}

// ============================================================
// Keyset cursors over relevance-ordered (search) queries
// ============================================================

/**
 * One key of a keyset cursor: a field the row's order reads, or one of the
 * relevance sort keys a full-text, vector or hybrid statement orders by.
 */
export type KeysetKey =
  | Readonly<{ kind: "field"; spec: OrderSpec }>
  | Readonly<{ kind: "relevance"; key: RelevanceSortKey }>;

/**
 * What a full-text, vector or hybrid query's cursor is bound to: the search it
 * positions ({@link searchCursorFingerprint}) and how its dialect binds the
 * text a numeric relevance key is carried as
 * (`DialectAdapter.relevanceCursorKey.bind`).
 */
export type SearchCursorBinding = CursorTextBinding &
  Readonly<{
    fingerprint: string;
    bindRelevanceKey: (
      text: string,
      source: NumericRelevanceSortSource,
    ) => string | number | undefined;
  }>;

/**
 * The length of a search cursor's fingerprint: a 128-bit SHA-256 prefix, so
 * two distinct searches never in practice accept each other's cursors (a
 * 32-bit hash did: two query texts collided).
 */
const SEARCH_CURSOR_FINGERPRINT_BYTES = 16;

/** The code of the refusal of a cursor that does not position this query. */
export const SEARCH_CURSOR_MISMATCH = "SEARCH_CURSOR_MISMATCH";

/**
 * Identifies the search a full-text, vector or hybrid query runs, as it is
 * resolved for the graph and backend that run it: everything that decides its
 * candidates and their relevance values. That is the graph id; the dialect
 * that scores it; for each full-text predicate its target alias, the kinds it
 * searches, query text, mode, `k`, minimum score, the strategy that ranks it
 * and the language it is parsed in (the requested one, else the kinds'
 * shared declared language, with each kind's declared language); for each
 * vector predicate its target alias and kinds, field, embedding, `k`, minimum
 * score, approximate retrieval and strategy, and per searched kind the metric
 * it scores by (the requested one, else the one the kind's slot declares),
 * the slot's dimensions and index type and whether the engine form serves
 * it; and the hybrid fusion constants, defaults applied. The search CTEs
 * compile from the same resolutions (`resolved-search.ts`). A cursor records
 * it, and a cursor recorded for another search is refused: its relevance
 * values are positions in another ranking. A hybrid score fuses each match's
 * ordinal in each leg, so it depends on the candidate set the legs rank: a
 * hybrid search's fingerprint also records what decides that set for each
 * alias a leg searches (`resolveSearchCandidateScope`: the start, the
 * traversals leading to the searched alias, the predicates their aliases hold, the temporal mode and
 * the recorded-time read). A full-text rank and a vector distance do not
 * depend on it, so a full-text or vector search's other filters are not part
 * of its fingerprint, as they are not part of a non-search cursor.
 */
export function searchCursorFingerprint(
  ast: QueryAst,
  graphId: string,
  options: CompileQueryOptions,
): string {
  const dialect = options.dialect ?? "sqlite";
  const fulltextStrategy = resolveFulltextStrategy(
    dialect,
    options.fulltextStrategy,
  );
  const fulltext = extractFulltextMatchPredicates(ast.predicates).map(
    (predicate) => {
      const nodeKinds = getNodeKindsForAlias(ast, predicate.field.alias);
      return [
        "fulltext",
        predicate.field.alias,
        nodeKinds,
        predicate.query,
        predicate.mode,
        predicate.limit,
        predicate.minScore,
        fulltextStrategy?.name,
        resolveFulltextLanguage(
          predicate.language,
          options.fulltextLanguages,
          nodeKinds,
        ),
        nodeKinds.map((kind) => options.fulltextLanguages?.get(kind)),
      ];
    },
  );
  const { vectorStrategy } = options;
  const vector = extractVectorSimilarityPredicates(ast.predicates).map(
    (predicate) => {
      const nodeKinds = getNodeKindsForAlias(ast, predicate.field.alias);
      const fieldPath = resolveEmbeddingFieldPath(predicate.field);
      const branches =
        vectorStrategy === undefined ?
          []
        : resolveVectorSearchBranches({
            nodeKinds,
            fieldPath,
            requestedMetric: predicate.metric,
            approximate: predicate.approximate,
            vectorSlots: options.vectorSlots,
            vectorStrategy,
          }).map((branch) => [
            branch.kind,
            branch.metric,
            branch.slot.dimensions,
            branch.slot.indexType,
            branch.engineForm,
          ]);
      return [
        "vector",
        predicate.field.alias,
        nodeKinds,
        fieldPath,
        predicate.queryEmbedding,
        predicate.limit,
        predicate.minScore,
        predicate.approximate ?? false,
        vectorStrategy?.name,
        branches,
      ];
    },
  );
  // A hybrid score fuses each leg's ordinals, so it depends on the candidate
  // set of every alias a leg ranks, whether the legs share one alias or not.
  const searchedAliases = [
    ...new Set(
      [
        ...extractFulltextMatchPredicates(ast.predicates),
        ...extractVectorSimilarityPredicates(ast.predicates),
      ].map((predicate) => predicate.field.alias),
    ),
  ].toSorted();
  const hybrid =
    fulltext.length > 0 && vector.length > 0 ?
      [
        Object.values(resolveHybridFusion(ast.fusion)),
        searchedAliases.map((alias) => [
          alias,
          resolveSearchCandidateScope(ast, alias),
        ]),
      ]
    : [];
  return sha256HexSync(
    JSON.stringify(
      [graphId, dialect, fulltext, vector, hybrid],
      fingerprintJsonValue,
    ),
    SEARCH_CURSOR_FINGERPRINT_BYTES,
  );
}

/**
 * The JSON a fingerprint records of a value `JSON.stringify` would drop or
 * refuse: a bigint as tagged text, a map or a set as its entries. A symbol
 * (an expression's scope identity) carries no content and is dropped.
 */
function fingerprintJsonValue(_key: string, value: unknown): unknown {
  if (typeof value === "bigint") return { bigint: value.toString() };
  if (value instanceof Map) return { map: [...value.entries()] };
  if (value instanceof Set) return { set: [...value.values()] };
  return value;
}

/** The column identifier a cursor records for one keyset key. */
function keysetColumnId(key: KeysetKey): string {
  return key.kind === "field" ?
      buildColumnId(key.spec)
    : `@relevance.${key.key.source}`;
}

/**
 * Builds the cursor of a keyset that leads with, or interleaves, relevance
 * keys. `fieldValues` hold the field keys' values in keyset order and
 * `relevanceValues` the relevance keys' values in keyset order, as the
 * statement's cursor-key columns returned them.
 */
export function buildKeysetCursor(
  input: Readonly<{
    keys: readonly KeysetKey[];
    fieldValues: readonly unknown[];
    relevanceValues: readonly unknown[];
    direction: "f" | "b";
    search: SearchCursorBinding;
  }>,
): string {
  const fieldValues = input.fieldValues.values();
  const relevanceValues = input.relevanceValues.values();
  const vals = input.keys.map((key) => {
    if (key.kind === "field") return fieldValues.next().value;
    const value: unknown = relevanceValues.next().value;
    if (relevanceKeyBinding(key.key, value, input.search) === undefined) {
      throw new ConfigurationError(
        `Cursor pagination cannot position a row whose ${key.key.source} relevance key is ${String(value)}: ` +
          "the database returned no exact text a cursor can carry for it (on PostgreSQL, extra_float_digits is below 1, " +
          "or a custom full-text strategy's rank is outside the double range).",
        { code: "SEARCH_CURSOR_KEY_UNAVAILABLE", operation: "paginate" },
        {
          suggestion:
            "Keep PostgreSQL's extra_float_digits at its default of 1 or above for the sessions that page searches, and keep a custom full-text rank within the double range.",
        },
      );
    }
    return value;
  });
  return encodeCursor({
    v: CURSOR_VERSION,
    d: input.direction,
    vals,
    cols: input.keys.map((key) => keysetColumnId(key)),
    s: input.search.fingerprint,
  });
}

/**
 * The value a cursor's comparison binds for a relevance key the cursor carries
 * as `value`, `null` for a NULL key, or `undefined` when `value` is not a
 * key this dialect renders or a value its key type cannot hold.
 * The hybrid node-id tiebreak is text compared as text; a numeric key is the
 * text `DialectAdapter.relevanceCursorKey.select` rendered, bound by its
 * `bind`.
 */
function relevanceKeyBinding(
  key: RelevanceSortKey,
  value: unknown,
  search: SearchCursorBinding,
): string | number | null | undefined {
  // A NULL key (a cosine distance to a zero embedding) is carried as NULL and
  // positioned in the key's null placement.
  // eslint-disable-next-line unicorn/no-null -- a cursor's JSON carries a NULL key as null
  if (value === null) return null;
  if (typeof value !== "string") return undefined;
  if (key.source === "hybrid_node_id")
    return isBindableCursorText(value, search) ? value : undefined;
  return search.bindRelevanceKey(value, key.source);
}

/**
 * The values a validated search cursor's keyset position compares against,
 * in keyset order: a field key's value as the cursor carries it, a relevance
 * key's as its dialect binds it ({@link relevanceKeyBinding}).
 */
export function keysetPositionValues(
  cursorData: CursorData,
  keys: readonly KeysetKey[],
  search: SearchCursorBinding,
): readonly unknown[] {
  return keys.map((key, index) => {
    const value = cursorData.vals[index];
    if (key.kind === "field") return value;
    const bound = relevanceKeyBinding(key.key, value, search);
    if (bound === undefined)
      refuseSearchCursor(
        `This cursor's ${key.key.source} relevance key is not a value this backend issued.`,
      );
    return bound;
  });
}

function refuseSearchCursor(message: string): never {
  throw new ValidationError(
    message,
    {
      issues: [{ path: "cursor", code: SEARCH_CURSOR_MISMATCH, message }],
    },
    {
      suggestion:
        "Start again without a cursor: a search query's cursor positions only the search it was issued for, and cursors issued for search queries before relevance-ordered keysets are not accepted.",
    },
  );
}

/**
 * Validates that `cursorData` positions this query's keyset. For a full-text,
 * vector or hybrid query (`search` given), the cursor must have been issued
 * for the same search, carry every relevance key the keyset leads with, and
 * hold each relevance value in the type this dialect carries it in. A cursor
 * that does not is refused with a `ValidationError` whose issue code is
 * {@link SEARCH_CURSOR_MISMATCH}: a cursor issued before this check existed, by
 * another search, by a query that is not a search, or by another dialect. A
 * query that is not a search refuses a search's cursor the same way. Field
 * columns are then checked as for any cursor ({@link validateCursorColumns}),
 * and the cursor is returned with them in their canonical form.
 *
 * @throws ValidationError if the cursor does not position this keyset
 */
export function validateKeysetCursor(
  cursorData: CursorData,
  keys: readonly KeysetKey[],
  search: SearchCursorBinding | undefined,
  text: CursorFieldBinding,
): CursorData {
  if (search === undefined) {
    if (cursorData.s !== undefined)
      refuseSearchCursor(
        "This cursor was issued for a full-text, vector or hybrid query and cannot position a query without one.",
      );
  } else if (cursorData.s === undefined) {
    refuseSearchCursor(
      "This cursor does not position a full-text, vector or hybrid query: it was issued for a query without a search, or before search cursors carried their relevance keys.",
    );
  } else if (cursorData.s !== search.fingerprint) {
    refuseSearchCursor(
      "This cursor was issued for a different search (query text, embedding, k, minimum score, metric or fusion).",
    );
  }
  validateCursorColumnIds(
    cursorData,
    keys.map((key) => keysetColumnId(key)),
  );
  const canonical: CursorData = {
    ...cursorData,
    vals: keys.map((key, index) =>
      key.kind === "field" ?
        requireCursorFieldValue(
          cursorData.vals[index],
          key.spec,
          keysetColumnId(key),
          text,
        )
      : cursorData.vals[index],
    ),
  };
  if (search !== undefined) keysetPositionValues(canonical, keys, search);
  return canonical;
}
