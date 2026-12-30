/** A UTF-16 surrogate without its pair: text no database stores or returns. */
export const LONE_SURROGATE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

const EVERY_LONE_SURROGATE = new RegExp(LONE_SURROGATE, "g");

/**
 * `value` as a database receives it when a driver binds it: UTF-8 has no form
 * for a lone surrogate, so encoding it writes the replacement character. JSON
 * escapes one instead, and PostgreSQL refuses the escape, so text put into a
 * JSON parameter goes through this first.
 */
export function toWellFormedText(value: string): string {
  return LONE_SURROGATE.test(value) ?
      value.replaceAll(EVERY_LONE_SURROGATE, "\uFFFD")
    : value;
}
