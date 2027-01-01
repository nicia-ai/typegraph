/** A UTF-16 surrogate without its pair: text no database stores or returns. */
const LONE_SURROGATE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/** What a dialect's text can hold (`DialectCapabilities.textAdmitsNul`). */
export type TextBinding = Readonly<{ textAdmitsNul: boolean }>;

/**
 * Whether the database receives `value` unchanged: no lone surrogate on any
 * dialect (a driver re-encodes it, or sends bytes PostgreSQL refuses as
 * invalid UTF-8), and no NUL where the text cannot hold one. The one owner of
 * that decision for a string.
 */
export function bindsTextUnchanged(value: string, text: TextBinding): boolean {
  return (
    !LONE_SURROGATE.test(value) &&
    (text.textAdmitsNul || !value.includes("\u0000"))
  );
}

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
