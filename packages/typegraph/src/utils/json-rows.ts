/**
 * Rows sent to PostgreSQL as one JSON parameter, which
 * `json_populate_recordset` reads over a table's row type. The statement then
 * has one text, and one plan, for any number of rows.
 */
import { toWellFormedText } from "./well-formed-text";

/**
 * The most text the rows of one statement may come to. An engine and a
 * JavaScript string both stop at several hundred megabytes, and rows of this
 * size gain nothing from being in one statement.
 */
export const JSON_ROWS_TEXT_MAX = 64 * 1024 * 1024;

/** A value, or the text of a JSON document to embed as it is. */
export type JsonRowValue =
  string | number | null | undefined | Readonly<{ json: string }>;

export type JsonRowColumn = readonly [column: string, value: JsonRowValue];

/**
 * A row as a JSON object over column names, which need no escaping. A column
 * left out reads as NULL.
 */
export function jsonRow(columns: readonly JsonRowColumn[]): string {
  const members = columns.flatMap(([column, value]) =>
    value === undefined || value === null ?
      []
    : [`"${column}":${jsonValueText(value)}`],
  );
  return `{${members.join(",")}}`;
}

function jsonValueText(value: NonNullable<JsonRowValue>): string {
  if (typeof value === "object") return value.json;
  return JSON.stringify(
    typeof value === "string" ? toWellFormedText(value) : value,
  );
}

/** `rows`, each from {@link jsonRow}, as the text of one array. */
export function jsonRows(rows: readonly string[]): string {
  return `[${rows.join(",")}]`;
}

/** Whether rows of this much text may go into one statement. */
export function fitsOneStatement(rows: readonly string[]): boolean {
  let textLength = 0;
  for (const row of rows) textLength += row.length;
  return textLength <= JSON_ROWS_TEXT_MAX;
}
